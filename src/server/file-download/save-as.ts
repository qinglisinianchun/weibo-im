import { linkSync, lstatSync, type BigIntStats } from "node:fs";
import { link, lstat, mkdtemp, open, rename, rmdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { replaceDownloadedFile } from "@/server/store/downloads";
import { WeiboApiError } from "@/server/weibo/errors";
import { fileIdentity } from "./file-identity";
import { saveDialog } from "./save-dialog";
import type { DownloadedFile, SavedFile } from "./service";

function changed(): never {
  throw new WeiboApiError("Destination changed", 409, "FILE_TARGET_CHANGED");
}

function regularFile(stats: BigIntStats) {
  if (!stats.isFile() || stats.nlink !== BigInt(1) || !fileIdentity(stats)) changed();
  return stats;
}

async function currentFile(target: string) {
  try {
    return regularFile(await lstat(target, { bigint: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function matches(before: BigIntStats, after: BigIntStats | null) {
  return after && fileIdentity(before) === fileIdentity(after) &&
    before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function suggestion(name: string) {
  const safe = name.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, "_").trim().replace(/[. ]+$/, "");
  return safe && safe.length <= 180 && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe) ? safe : "attachment";
}

async function writeNew(target: string, bytes: Uint8Array, onCreate?: (opened: BigIntStats) => void) {
  const handle = await open(target, "wx", 0o600);
  try {
    onCreate?.(regularFile(await handle.stat({ bigint: true })));
    await handle.writeFile(bytes);
    await handle.sync();
    const done = regularFile(await handle.stat({ bigint: true }));
    if (done.size !== BigInt(bytes.byteLength)) changed();
    return done;
  } finally {
    await handle.close();
  }
}

// Only remove known entries in the private staging directory. The public
// destination may change at any point and is never an unlink target.
async function removePrivate(file: string, expected: BigIntStats) {
  if (fileIdentity(await lstat(file, { bigint: true })) === fileIdentity(expected)) await unlink(file);
}

async function replaceFile(target: string, previous: BigIntStats, bytes: Uint8Array) {
  const folder = await mkdtemp(path.join(path.dirname(target), "Weibo-Recovery-"));
  const staged = path.join(folder, "download");
  const held = path.join(folder, "previous");
  let created: BigIntStats | undefined;
  try {
    const written = await writeNew(staged, bytes, opened => { created = opened; });
    // Check hard-link support before moving anything. Publishing with link
    // fails if a different file arrives in the gap, unlike rename-over.
    const probe = path.join(folder, "probe");
    await link(staged, probe);
    await removePrivate(probe, written);
    const source = await currentFile(staged);
    if (!source || fileIdentity(source) !== fileIdentity(written) || source.size !== written.size) changed();
    if (!matches(previous, await currentFile(target))) changed();
    await rename(target, held);
    try {
      const moved = regularFile(await lstat(held, { bigint: true }));
      if (fileIdentity(moved) !== fileIdentity(previous) ||
          moved.size !== previous.size || moved.mtimeNs !== previous.mtimeNs) changed();
      replaceDownloadedFile(target, fileIdentity(previous)!, () => {
        linkSync(staged, target);
        const published = lstatSync(target, { bigint: true });
        if (fileIdentity(published) !== fileIdentity(written) || published.size !== written.size) changed();
      });
    } catch (error) {
      try {
        const original = regularFile(await lstat(held, { bigint: true }));
        await link(held, target);
        await removePrivate(held, original);
      } catch {
        // An occupied name must win. Keep both files and tell the user where
        // to recover the displaced one instead of overwriting either.
        throw new WeiboApiError("Previous file in recovery folder", 409, "FILE_RECOVERY");
      }
      throw error;
    }
    await removePrivate(held, previous);
    return written;
  } finally {
    if (created) await removePrivate(staged, created).catch(() => {});
    await rmdir(folder).catch(() => {});
  }
}

export async function saveAs(
  suggested: string,
  acquire: () => Promise<DownloadedFile>,
): Promise<{ saved: SavedFile; contentType: string } | null> {
  const target = await saveDialog("choose", suggestion(suggested));
  if (target === null) return null;
  if (typeof target !== "string" || !path.isAbsolute(target) || !path.basename(target)) changed();
  if (process.platform === "win32" && (!/^[a-z]:\\/i.test(target) || target.slice(2).includes(":"))) changed();

  try {
    const parent = async () => fileIdentity(await stat(path.dirname(target), { bigint: true }));
    const directory = await parent();
    if (!directory) changed();
    const previous = await currentFile(target);
    // A native picker returns a name, not the file it asked about. Confirm
    // against a known identity before authorizing replacement.
    if (previous && await saveDialog("replace", target) !== true) return null;
    const file = await acquire();
    if (await parent() !== directory) changed();
    const done = previous ? await replaceFile(target, previous, file.bytes) : await writeNew(target, file.bytes);
    const current = await currentFile(target);
    if (!current || fileIdentity(done) !== fileIdentity(current) || current.size !== done.size ||
        await parent() !== directory) changed();
    return {
      saved: { localPath: target, filename: path.basename(target), byteLength: file.bytes.byteLength, identity: done },
      contentType: file.contentType,
    };
  } catch (error) {
    if (error instanceof WeiboApiError) throw error;
    throw new WeiboApiError("Cannot save selected file", 500, "FILE_TARGET_ERROR");
  }
}
