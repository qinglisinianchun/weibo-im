import { open, mkdir } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { decodeAttachment, requestAttachment } from "./raw-response";
import { FILE_TOO_LARGE_MESSAGE, MAX_FILE_BYTES } from "@/domain/im/file-download";
import {
  type ValidatedFileTarget,
  validateFileRedirectUrl,
  validateFileUrl,
} from "./validator";
import {
  SessionMissingError,
  UpstreamNetworkError,
  UpstreamProtocolError,
  UpstreamTimeoutError,
  WeiboApiError,
} from "../weibo/errors";

export interface DownloadedFile {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
}

export interface FileMetadata {
  byteLength: number | null;
  contentType: string;
  filename: string;
}

export interface SavedFile {
  byteLength: number;
  filename: string;
  /** Server-only destination. Route responses deliberately omit it. */
  localPath: string;
  /** Captured from the open handle, never by reopening the destination. */
  identity: { dev: bigint; ino: bigint; birthtimeNs: bigint };
}

export { MAX_FILE_BYTES };
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const INCOMPLETE_FILE_MESSAGE = "\u6587\u4ef6\u4e0d\u5b8c\u6574\uff0c\u8bf7\u91cd\u8bd5";

function fallbackFilename(target: URL): string {
  const fid = target.searchParams.get("fid")?.replace(/[^a-zA-Z0-9_-]/g, "");
  return fid ? `weibo-file-${fid}` : "weibo-file";
}

/** Prevent a hostile upstream header from choosing a path, an empty name, or a response header. */
export function safeFilename(contentDisposition: string | null, fallback: string): string {
  const encoded = contentDisposition?.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  const plain = contentDisposition?.match(/filename\s*=\s*(?:"([^"]*)"|([^;\s]*))/i);
  const decodePercentEncoding = (value: string, maximumPasses: number): string => {
    let decoded = value;
    for (let pass = 0; pass < maximumPasses && /%[0-9a-f]{2}/i.test(decoded); pass += 1) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        return "";
      }
    }
    return decoded;
  };

  // RFC 5987 `filename*` is encoded once. Weibo has also emitted both a percent-encoded legacy
  // `filename=` value and a double-encoded `filename*`; accepting at most two passes handles those
  // observed forms without turning this parser into an unbounded decoder.
  let candidate = encoded ? decodePercentEncoding(encoded, 2) : "";
  if (!candidate) {
    const legacy = plain?.[1] ?? plain?.[2] ?? "";
    candidate = decodePercentEncoding(legacy, 1) || legacy;
  }
  candidate = candidate.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "").trim();
  return candidate.length > 0 && candidate.length <= 180 ? candidate : fallback;
}

async function fetchFile(target: ValidatedFileTarget, sessionCookie?: string | null): Promise<IncomingMessage> {
  const headers: Record<string, string> = {
    Referer: "https://api.weibo.com/chat",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Safari/537.36",
    Accept: "application/octet-stream,*/*;q=0.8",
    "Accept-Encoding": "br, gzip, deflate",
  };
  if (target.category === "authenticated-file" && sessionCookie) {
    headers.Cookie = sessionCookie;
  }
  const signal = AbortSignal.timeout(15_000);
  try {
    return await requestAttachment(target, { headers, signal });
  } catch (error: unknown) {
    if (signal.aborted) throw new UpstreamTimeoutError();
    throw new UpstreamNetworkError(error instanceof Error ? error.message : "File fetch failed");
  }
}

async function readBoundedFile(opened: OpenedFileResponse): Promise<Uint8Array> {
  const { response, byteLength: declaredLength } = opened;
  const chunks: Buffer[] = [];
  let byteLength = 0;
  try {
    for await (const chunk of response) {
      byteLength += chunk.byteLength;
      if (byteLength > MAX_FILE_BYTES) {
        throw new UpstreamProtocolError(FILE_TOO_LARGE_MESSAGE);
      }
      chunks.push(chunk);
    }
  } catch (error: unknown) {
    if (error instanceof WeiboApiError) throw error;
    throw new UpstreamNetworkError("File response stream failed");
  }
  if (!response.complete || (declaredLength !== null && byteLength !== declaredLength)) {
    throw new UpstreamProtocolError(INCOMPLETE_FILE_MESSAGE);
  }

  const encoded = Buffer.concat(chunks, byteLength);
  chunks.length = 0;
  let bytes: Buffer;
  try {
    bytes = await decodeAttachment(encoded, response.headers["content-encoding"], MAX_FILE_BYTES);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new UpstreamProtocolError(FILE_TOO_LARGE_MESSAGE);
    }
    throw new UpstreamProtocolError(INCOMPLETE_FILE_MESSAGE);
  }
  if (bytes.byteLength === 0) throw new UpstreamProtocolError("Downloaded file is empty");
  return bytes;
}

interface OpenedFileResponse extends FileMetadata {
  response: IncomingMessage;
}

function declaredFileLength(response: IncomingMessage): number | null {
  const header = response.headers["content-length"];
  if (header === undefined) return null;
  const byteLength = Number(header);
  if (!/^\d+$/.test(header) || !Number.isSafeInteger(byteLength)) {
    throw new UpstreamProtocolError("Remote file size is invalid");
  }
  if (byteLength > MAX_FILE_BYTES) {
    throw new UpstreamProtocolError(FILE_TOO_LARGE_MESSAGE);
  }
  return byteLength;
}

/** Opens only an attachment and follows at most three validated public-CDN redirects. */
async function openFileResponse(
  rawUrl: string,
  sessionCookie?: string | null
): Promise<OpenedFileResponse> {
  if (!sessionCookie || sessionCookie.trim().length === 0) {
    throw new SessionMissingError("Authentication required for file download");
  }

  const initialTarget = validateFileUrl(rawUrl);
  const fallback = fallbackFilename(initialTarget.url);
  let currentTarget = initialTarget;
  let remainingRedirects = MAX_REDIRECT_HOPS;
  let response: IncomingMessage;
  let contentDisposition: string | null = null;

  for (;;) {
    response = await fetchFile(currentTarget, sessionCookie);
    contentDisposition = response.headers["content-disposition"] || contentDisposition;
    if (!REDIRECT_STATUSES.has(response.statusCode ?? 0)) break;
    if (remainingRedirects-- === 0) {
      response.destroy();
      throw new UpstreamNetworkError("File download followed too many redirects");
    }
    const location = response.headers.location;
    if (!location) {
      response.destroy();
      throw new UpstreamProtocolError("Redirect without a location header");
    }
    try {
      currentTarget = validateFileRedirectUrl(new URL(location, currentTarget.url).toString());
    } catch {
      response.destroy();
      throw new UpstreamNetworkError("Redirect target is not a permitted file host");
    }
    response.destroy();
  }

  if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    throw new UpstreamNetworkError(`Remote file fetch returned HTTP status ${response.statusCode}`);
  }
  const contentType = (response.headers["content-type"] || "application/octet-stream")
    .toLowerCase().split(";", 1)[0].trim();
  // Attachment requests never send Range. Only the separate playback path accepts partial content.
  if (response.statusCode !== 200 || response.headers["content-range"] !== undefined || contentType === "multipart/byteranges") {
    response.destroy();
    throw new UpstreamProtocolError(INCOMPLETE_FILE_MESSAGE);
  }
  if (contentType === "text/html" || contentType === "application/xhtml+xml") {
    response.destroy();
    throw new UpstreamProtocolError("Remote response is not a downloadable file");
  }

  let byteLength: number | null;
  try {
    byteLength = declaredFileLength(response);
  } catch (error: unknown) {
    response.destroy();
    throw error;
  }

  return {
    response,
    byteLength,
    contentType: contentType || "application/octet-stream",
    filename: safeFilename(contentDisposition, fallback),
  };
}

/** Reads trusted filename and size headers without retaining the attachment body. */
export async function inspectFile(
  rawUrl: string,
  sessionCookie?: string | null
): Promise<FileMetadata> {
  const opened = await openFileResponse(rawUrl, sessionCookie);
  opened.response.destroy();
  return {
    byteLength: opened.byteLength,
    contentType: opened.contentType,
    filename: opened.filename,
  };
}

/** Downloads the validated attachment into bounded server memory. */
export async function downloadFile(
  rawUrl: string,
  sessionCookie?: string | null
): Promise<DownloadedFile> {
  const opened = await openFileResponse(rawUrl, sessionCookie);

  return {
    bytes: await readBoundedFile(opened),
    contentType: opened.contentType,
    filename: opened.filename,
  };
}

export function downloadDirectory(): string {
  return process.env.WEIBO_IM_DOWNLOAD_DIR?.trim() || path.join(homedir(), "Downloads");
}

export function backupDownloadDirectory(): string {
  return process.env.WEIBO_IM_DOWNLOAD_DIR?.trim() || process.env.WEIBO_DESKTOP_DOWNLOAD_DIR?.trim() || downloadDirectory();
}

function collisionFilename(filename: string, attempt: number): string {
  if (attempt === 0) return filename;
  const extension = path.extname(filename);
  const stem = filename.slice(0, filename.length - extension.length) || "weibo-file";
  return `${stem} (${attempt})${extension}`;
}

/** Persists bytes before reporting success; existing downloads are never overwritten. */
export async function saveDownloadedFile(
  file: DownloadedFile,
  directory = downloadDirectory()
): Promise<SavedFile> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new WeiboApiError("无法创建下载文件夹", 500, "FILE_SAVE_ERROR");
  }

  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const filename = collisionFilename(file.filename, attempt);
    const destination = path.join(directory, filename);
    let handle;
    try {
      handle = await open(destination, "wx", 0o600);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new WeiboApiError("无法在下载文件夹创建文件", 500, "FILE_SAVE_ERROR");
    }

    try {
      try {
        await handle.writeFile(file.bytes);
        await handle.sync();
        const { dev, ino, birthtimeNs, size } = await handle.stat({ bigint: true });
        if (size !== BigInt(file.bytes.byteLength)) throw new Error("Incomplete file write");
        return {
          byteLength: file.bytes.byteLength, filename, localPath: destination,
          identity: { dev, ino, birthtimeNs },
        };
      } finally {
        await handle.close();
      }
    } catch {
      // Exclusive creation protects the handle, not the name. A replacement can arrive
      // even between a successful identity check and unlink, so leave the path alone.
      throw new WeiboApiError("写入失败，下载目录可能留有不完整文件，请重试", 500, "FILE_SAVE_ERROR");
    }
  }

  throw new WeiboApiError("下载文件夹中同名文件过多", 500, "FILE_SAVE_ERROR");
}
