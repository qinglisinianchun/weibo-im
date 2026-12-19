import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { proxyImage } from "../image-proxy/service";
import { UpstreamProtocolError, WeiboApiError } from "../weibo/errors";
import { getDatabase } from "../store/db";
import { saveDownloadedFile } from "./service";

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/apng": "png",
  "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/tiff": "tiff",
  "image/avif": "avif", "image/heic": "heic", "image/heif": "heif",
};

async function originalImage(url: string, cookie?: string) {
  const response = await proxyImage(url, cookie);
  const contentType = response.headers.get("content-type") || "";
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new UpstreamProtocolError("Downloaded image is empty");
  const fid = new URL(url).searchParams.get("fid");
  const stem = fid && /^[a-zA-Z0-9_-]{1,100}$/.test(fid) ? `weibo-image-${fid}` : "weibo-image";
  const filename = `${stem}.${IMAGE_EXTENSIONS[contentType] || "img"}`;
  return { filename, contentType, bytes };
}

export async function saveOriginalImage(url: string, cookie?: string, checkAccount?: () => void, owner?: { account: string; source: string }): Promise<string> {
  const image = await originalImage(url, cookie);
  checkAccount?.();
  const saved = await saveDownloadedFile(image);
  if (owner) {
    checkAccount?.();
    getDatabase().prepare(`insert or replace into backup_saved_images(account_id, source, filename, mime, digest)
      values(?,?,?,?,?)`).run(owner.account, owner.source, saved.filename, image.contentType, createHash("sha256").update(image.bytes).digest("hex"));
  }
  return saved.filename;
}

let previewDirectory: Promise<string> | undefined;

export async function openOriginalImage(url: string, cookie?: string, checkAccount?: () => void): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new WeiboApiError("当前系统不支持使用「预览」打开原图", 501, "IMAGE_OPEN_UNSUPPORTED");
  }
  const image = await originalImage(url, cookie);
  checkAccount?.();
  const extension = IMAGE_EXTENSIONS[image.contentType];
  if (!extension) throw new UpstreamProtocolError("「预览」不支持此图片格式");

  // A private per-process directory also keeps image bytes out of Downloads and URL strings out of filenames.
  previewDirectory ??= mkdtemp(path.join(tmpdir(), "weibo-im-preview-")).catch(error => {
    previewDirectory = undefined;
    throw error;
  });
  const directory = await previewDirectory;
  const digest = createHash("sha256").update(image.bytes).digest("hex");
  // The OS creates both paths at runtime in a private temporary directory.
  const destination = path.join(/* turbopackIgnore: true */ directory, `${digest}.${extension}`);
  const temporary = path.join(/* turbopackIgnore: true */ directory, `${randomUUID()}.part`);
  try {
    await writeFile(temporary, image.bytes, { mode: 0o600, flag: "wx" });
    // Concurrent opens publish complete, identical bytes at the same path.
    await rename(temporary, destination);
    if (process.platform === "win32") {
      await promisify(execFile)("rundll32.exe", ["url.dll,FileProtocolHandler", destination], { windowsHide: true });
    } else {
      await promisify(execFile)("/usr/bin/open", ["-b", "com.apple.Preview", destination]);
    }
  } catch {
    throw new WeiboApiError("无法在「预览」中打开原图", 500, "IMAGE_OPEN_FAILED");
  } finally {
    await rm(temporary, { force: true });
  }
}
