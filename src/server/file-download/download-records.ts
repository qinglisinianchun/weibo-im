import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  confirmDownload,
  deleteDownloadedFile,
  getDownloadedFile,
  stageDownload,
  type DownloadedFileRecord,
} from "@/server/store";
import { InvalidParamsError, WeiboApiError } from "@/server/weibo/errors";
import { validateFileUrl } from "./validator";
import { downloadDirectory, downloadFile, saveDownloadedFile, type SavedFile } from "./service";
import { saveAs } from "./save-as";
import { isSelectedDownload } from "@/server/store/downloads";
import { fileIdentity } from "./file-identity";

export interface DownloadIdentity {
  accountId?: string;
  messageId: string;
  attachmentUrl: string;
}

export interface DownloadedAttachment {
  selected?: true;
  byteLength: number;
  contentType: string;
  filename: string;
}

export interface FileManagerCommand {
  command: string;
  args: string[];
}

type CommandRunner = (command: string, args: string[]) => Promise<void>;
interface SpawnedFileManager {
  kill(): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null) => void): this;
  once(event: "spawn", listener: () => void): this;
  unref(): void;
}
type FileManagerStarter = (
  command: string,
  args: string[],
  options: { shell: false; stdio: "ignore"; windowsHide: true }
) => SpawnedFileManager;

const activeDownloads = new Map<string, Promise<DownloadedFileRecord>>();
export const FILE_MANAGER_HANDOFF_MS = 2_000;

function validateIdentity(identity: DownloadIdentity): void {
  if (
    typeof identity.messageId !== "string" ||
    identity.messageId.length === 0 ||
    identity.messageId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(identity.messageId)
  ) {
    throw new InvalidParamsError("Invalid messageId");
  }
  validateFileUrl(identity.attachmentUrl);
}

function publicAttachment(record: DownloadedFileRecord): DownloadedAttachment {
  return {
    ...(isSelectedDownload(record) && { selected: true }),
    byteLength: record.byteLength,
    contentType: record.contentType,
    filename: record.filename,
  };
}

function isExpectedDownloadPath(record: DownloadedFileRecord, directory: string): boolean {
  if (isSelectedDownload(record)) return true;
  const root = path.resolve(directory);
  return path.basename(record.filename) === record.filename &&
    path.resolve(record.localPath) === path.join(root, record.filename);
}

/**
 * Returns a record only while its exact collision-resolved path is still a regular file.
 * The store checks new registrations. Preserve path-only checks for legacy rows.
 */
export async function findValidDownload(
  identity: DownloadIdentity,
  directory = downloadDirectory()
): Promise<DownloadedFileRecord | null> {
  validateIdentity(identity);
  const record = getDownloadedFile(identity.messageId, identity.attachmentUrl);
  if (!record) return null;

  let valid = isExpectedDownloadPath(record, directory);
  if (valid && record.operationId === null) {
    try {
      const metadata = await lstat(record.localPath);
      valid = metadata.isFile() && !metadata.isSymbolicLink();
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    deleteDownloadedFile(record);
    return null;
  }
  return record;
}

async function performDownload(
  identity: DownloadIdentity,
  sessionCookie?: string | null,
  directory = downloadDirectory()
): Promise<DownloadedFileRecord> {
  const existing = await findValidDownload(identity, directory);
  if (existing) return existing;

  const downloaded = await downloadFile(identity.attachmentUrl, sessionCookie);
  const saved = await saveDownloadedFile(downloaded, directory);
  return registerDownload(identity, saved, downloaded.contentType, randomUUID());
}

function registerDownload(
  identity: DownloadIdentity,
  saved: SavedFile,
  contentType: string,
  operationId: string,
  superseded?: DownloadedFileRecord | null,
) {
  try {
    const fingerprint = fileIdentity(saved.identity);
    if (!fingerprint) throw new Error("File identity unavailable");
    const record = {
      ...identity,
      byteLength: saved.byteLength,
      contentType,
      filename: saved.filename,
      localPath: saved.localPath,
      savedAt: Date.now(),
      operationId,
      fileIdentity: fingerprint,
    };
    stageDownload(record, superseded);
    confirmDownload(record, identity.accountId);
    // Check for swaps during the second commit exactly as a fresh process would.
    // If the conditional delete is blocked, readers still reject the mismatch.
    const published = getDownloadedFile(identity.messageId, identity.attachmentUrl);
    if (published?.operationId !== record.operationId) {
      throw new Error("Download changed during confirmation");
    }
    return published;
  } catch {
    if (operationId.startsWith("save-as:")) {
      throw new WeiboApiError("Cannot register selected file", 500, "FILE_TARGET_RECORD_ERROR");
    }
    throw new WeiboApiError("无法保存下载记录，文件可能已在下载目录中，请检查后重试", 500, "FILE_RECORD_ERROR");
  }
}

const activeDialogs = new Map<string, Promise<DownloadedAttachment | null>>();

export function downloadAs(identity: DownloadIdentity, suggestion: string, acquireCookie: () => string) {
  validateIdentity(identity);
  const key = JSON.stringify([identity.accountId, identity.messageId, identity.attachmentUrl]);
  const active = activeDialogs.get(key);
  if (active) return active;
  let superseded: DownloadedFileRecord | null;
  const operation = saveAs(suggestion, async () => {
    superseded = getDownloadedFile(identity.messageId, identity.attachmentUrl);
    const downloaded = await downloadFile(identity.attachmentUrl, acquireCookie());
    acquireCookie();
    return downloaded;
  }).then(result => {
    if (!result) return null;
    return publicAttachment(registerDownload(
      identity, result.saved, result.contentType, `save-as:${randomUUID()}`, superseded,
    ));
  }).finally(() => activeDialogs.delete(key));
  activeDialogs.set(key, operation);
  return operation;
}

/** Coalesces rapid duplicate requests for one message attachment before any bytes are written. */
export function downloadRecordedAttachment(
  identity: DownloadIdentity,
  sessionCookie?: string | null,
  directory = downloadDirectory()
): Promise<DownloadedFileRecord> {
  validateIdentity(identity);
  const key = JSON.stringify([identity.accountId, identity.messageId, identity.attachmentUrl]);
  const active = activeDownloads.get(key);
  if (active) return active;

  const operation = performDownload(identity, sessionCookie, directory)
    .finally(() => activeDownloads.delete(key));
  activeDownloads.set(key, operation);
  return operation;
}

export function fileManagerCommand(
  localPath: string,
  platform: NodeJS.Platform = process.platform
): FileManagerCommand {
  if (platform === "darwin") {
    return { command: "open", args: ["-R", localPath] };
  }
  if (platform === "win32") {
    // Explorer requires /select,<path> as one argument. execFile performs Windows argument quoting,
    // so spaces, CJK text, ampersands and parentheses remain data and never enter a command shell.
    return { command: "explorer.exe", args: [`/select,${localPath}`] };
  }
  throw new WeiboApiError("当前系统不支持在文件管理器中定位", 501, "FILE_REVEAL_UNSUPPORTED");
}

/**
 * Waits for an immediate launch failure/non-zero exit, but not for a reused Explorer/Finder
 * process to end. Once the bounded handoff window passes, the OS file manager owns its lifecycle.
 */
export function runFileManager(
  command: string,
  args: string[],
  options: {
    handoffMs?: number;
    start?: FileManagerStarter;
  } = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    let child: SpawnedFileManager;
    let spawned = false;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    };
    const handoffMs = options.handoffMs ?? FILE_MANAGER_HANDOFF_MS;
    const deadline = setTimeout(() => {
      if (!spawned) {
        child.kill();
        finish(new Error("File manager did not start in time"));
        return;
      }
      // Explorer can reuse its existing process and Finder can remain alive. Neither lifecycle is
      // the HTTP request's lifecycle once the executable has accepted the fixed argument vector.
      child.unref();
      finish();
    }, handoffMs);

    try {
      child = (options.start ?? ((nextCommand, nextArgs, nextOptions) =>
        spawn(nextCommand, nextArgs, nextOptions)))(command, args, {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error: unknown) {
      finish(error instanceof Error ? error : new Error("File manager failed to start"));
      return;
    }
    child.once("spawn", () => { spawned = true; });
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      finish(code === 0 ? undefined : new Error(`File manager exited with status ${code ?? "unknown"}`));
    });
  });
}

/**
 * Reveals only a server-recorded attachment. The HTTP client can name a message and URL but can
 * never choose a command or filesystem path.
 */
export async function revealRecordedAttachment(
  identity: DownloadIdentity,
  options: {
    directory?: string;
    platform?: NodeJS.Platform;
    run?: CommandRunner;
  } = {}
): Promise<DownloadedAttachment> {
  const directory = options.directory ?? downloadDirectory();
  const record = await findValidDownload(identity, directory);
  if (!record) {
    throw new WeiboApiError("文件已被移动或删除，请重新下载", 404, "FILE_NOT_FOUND");
  }

  const invocation = fileManagerCommand(record.localPath, options.platform);
  try {
    await (options.run ?? runFileManager)(invocation.command, invocation.args);
  } catch {
    // Cover the check-to-open race: if the file disappeared while Finder/Explorer was starting,
    // invalidate the record and give the UI a recoverable Download state.
    const stillPresent = await findValidDownload(identity, directory);
    if (!stillPresent) {
      throw new WeiboApiError("文件已被移动或删除，请重新下载", 404, "FILE_NOT_FOUND");
    }
    throw new WeiboApiError(
      "无法在系统文件管理器中定位该文件，请稍后重试",
      500,
      "FILE_REVEAL_ERROR"
    );
  }
  // A successful handoff still leaves a narrow filesystem race. Re-check once more before the
  // WebView is allowed to retain its Open state; Explorer/Finder may accept the request even when
  // the path disappeared at the same instant.
  const revealed = await findValidDownload(identity, directory);
  if (!revealed) {
    throw new WeiboApiError("文件已被移动或删除，请重新下载", 404, "FILE_NOT_FOUND");
  }
  return publicAttachment(revealed);
}

export function toDownloadedAttachment(record: DownloadedFileRecord): DownloadedAttachment {
  return publicAttachment(record);
}
