import { lstatSync, type BigIntStats } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileIdentity } from "@/server/file-download/file-identity";
import { getDatabase, resolveDatabasePath, runInTransaction } from "./db";
import { storeGlobals } from "./globals";

export type DownloadedFileRecord = {
  messageId: string;
  attachmentUrl: string;
  localPath: string;
  filename: string;
  byteLength: number;
  contentType: string;
  savedAt: number;
  operationId: string | null;
  fileIdentity: string | null;
};

export type NewDownload = DownloadedFileRecord & { operationId: string; fileIdentity: string };

export function isSelectedDownload(record: DownloadedFileRecord): boolean {
  return !!record.operationId?.startsWith("save-as:") && !!record.fileIdentity &&
    path.isAbsolute(record.localPath) && path.basename(record.localPath) === record.filename;
}

// Retire path-only legacy rows as well as any previous owner of the replaced file.
export function replaceDownloadedFile(target: string, identity: string, publish: () => void): void {
  runInTransaction(() => {
    const db = getDatabase();
    db.prepare("delete from pending_downloads where file_identity = ?").run(identity);
    db.prepare("delete from downloaded_files where file_identity = ? or local_path = ?").run(identity, target);
    // A failed exclusive link must roll back both the download and its backup owner.
    publish();
  });
}

function readPublished(
  db: DatabaseSync, messageId: string, attachmentUrl: string, owner?: string
): DownloadedFileRecord | null {
  const row = db.prepare(`
    select message_id as messageId, attachment_url as attachmentUrl,
      local_path as localPath, filename, byte_length as byteLength,
      content_type as contentType, saved_at as savedAt,
      operation_id as operationId, file_identity as fileIdentity
    from downloaded_files left join backup_download_owners using(message_id, attachment_url)
    where message_id = ? and attachment_url = ? and (? is null or account_id = ?)
  `).get(messageId, attachmentUrl, owner ?? null, owner ?? null);
  return (row as DownloadedFileRecord | undefined) ?? null;
}

function rejectionKey(record: DownloadedFileRecord): string {
  // A paused backup can resume after a newer operation was rejected for the same URL.
  return JSON.stringify([resolveDatabasePath(), record.messageId, record.attachmentUrl, record.operationId]);
}

function rejectReplacement(record: DownloadedFileRecord): void {
  if (!record.operationId) return;
  const rejected = storeGlobals().rejectedDownloadOperations ??= new Set();
  const key = rejectionKey(record);
  rejected.add(key);
  try {
    // Backups read through a separate, read-only WAL snapshot. Invalidate through
    // the writer with an operation predicate, never through the snapshot itself.
    deleteDownloadedFile(record);
    rejected.delete(key);
  } catch (error) {
    // SQLITE_BUSY or SQLITE_LOCKED: keep rejecting this generation until a
    // subsequent lookup can retire it, even if its old inode has returned.
    const code = (error as { errcode?: number }).errcode;
    if (code === undefined || ![5, 6].includes(code & 255)) throw error;
  }
}

/** Recheck the open backup handle too: a swap can follow the initial path lookup. */
export function matchesDownloadFile(record: DownloadedFileRecord, current: BigIntStats, invalidate = true): boolean {
  if (!record.operationId || !record.fileIdentity) return false;
  const identity = fileIdentity(current);
  if (!current.isFile() || (identity !== null && identity !== record.fileIdentity)) {
    if (invalidate) rejectReplacement(record);
    return false;
  }
  return identity !== null && current.size === BigInt(record.byteLength);
}

function matchesRegistration(record: DownloadedFileRecord, invalidate = false): boolean {
  if (record.operationId === null && record.fileIdentity === null) return true;
  if (!record.operationId || !record.fileIdentity) return false;
  if (storeGlobals().rejectedDownloadOperations?.has(rejectionKey(record))) {
    if (invalidate) rejectReplacement(record);
    return false;
  }
  let current;
  try {
    current = lstatSync(record.localPath, { bigint: true });
  } catch {
    return false;
  }
  return matchesDownloadFile(record, current, invalidate);
}

/** COMMIT cannot lock a directory entry. Even a published row needs its identity
 * checked on every read, including other processes and read-only backup snapshots. */
export function getDownloadedFile(
  messageId: string, attachmentUrl: string, db = getDatabase(), owner?: string
): DownloadedFileRecord | null {
  const record = readPublished(db, messageId, attachmentUrl, owner);
  if (!record) return null;
  // A snapshot may still contain a registration already retired by a later read.
  if (record.operationId && db !== getDatabase() &&
      readPublished(getDatabase(), messageId, attachmentUrl, owner)?.operationId !== record.operationId) {
    return null;
  }
  return matchesRegistration(record, true) ? record : null;
}

export function stageDownload(record: NewDownload, superseded?: DownloadedFileRecord | null): void {
  runInTransaction(() => {
    const db = getDatabase();
    // Take the write lock before inspecting the previous registration. Supersede
    // interrupted attempts, never a successful download from another process.
    db.prepare(`
      insert into pending_downloads (message_id, attachment_url, operation_id, file_identity, local_path)
      values (?, ?, ?, ?, ?)
      on conflict (message_id, attachment_url) do update set
        operation_id=excluded.operation_id, file_identity=excluded.file_identity, local_path=excluded.local_path
    `).run(record.messageId, record.attachmentUrl, record.operationId, record.fileIdentity, record.localPath);
    // An explicit Save As can supersede only the exact registration seen
    // before the transfer, never a more recent success.
    if (superseded && superseded.messageId === record.messageId && superseded.attachmentUrl === record.attachmentUrl) {
      deleteDownloadedFile(superseded);
    }
    const existing = readPublished(db, record.messageId, record.attachmentUrl);
    if (existing) {
      if (matchesRegistration(existing)) throw new Error("Another download already succeeded");
      deleteDownloadedFile(existing);
    }
    if (!matchesRegistration(record)) throw new Error("Download destination changed");
  });
}

export function confirmDownload(record: NewDownload, owner?: string): void {
  runInTransaction(() => {
    const db = getDatabase();
    const claimed = db.prepare(`
      delete from pending_downloads where message_id=? and attachment_url=?
        and operation_id=? and file_identity=? and local_path=?
    `).run(record.messageId, record.attachmentUrl, record.operationId, record.fileIdentity, record.localPath);
    if (!claimed.changes) throw new Error("Download attempt superseded");
    db.prepare(`
      insert into downloaded_files (
        message_id, attachment_url, local_path, filename, byte_length, content_type,
        saved_at, operation_id, file_identity
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.messageId, record.attachmentUrl, record.localPath, record.filename, record.byteLength,
      record.contentType, record.savedAt, record.operationId, record.fileIdentity
    );
    if (owner) db.prepare("insert into backup_download_owners values (?,?,?)")
      .run(record.messageId, record.attachmentUrl, owner);
    if (!matchesRegistration(record)) throw new Error("Download destination changed");
  });
}

/** Neither stale reads nor late failures may invalidate another operation. */
export function deleteDownloadedFile(record: DownloadedFileRecord): void {
  getDatabase().prepare(`
    delete from downloaded_files where message_id=? and attachment_url=?
      and operation_id is ? and local_path=? and saved_at=?
  `).run(record.messageId, record.attachmentUrl, record.operationId, record.localPath, record.savedAt);
}
