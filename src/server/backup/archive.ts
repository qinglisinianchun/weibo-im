import { DatabaseSync } from "node:sqlite";
import { open, stat } from "node:fs/promises";
import {
  Reader,
  Uint8ArrayReader,
  ZipWriter,
  ZipReader,
  ERR_INVALID_PASSWORD,
  type FileEntry,
} from "@zip.js/zip.js";
import { getDatabase, resolveDatabasePath } from "@/server/store/db";
import type { ServerSession } from "@/server/weibo/session";
import { version } from "../../../package.json";
import {
  limits,
  FORMAT,
  VERSION,
  manifestSchema,
  emptyLosses,
  recordSchema,
  type Losses,
  type MediaReason,
  pageSchema,
  type Manifest,
  type ChatRecord,
} from "./protocol";
import { listThreads, columns, readRecord, portableRecord, recoverBody, scanRows } from "./snapshot";
import {
  hash,
  mediaSegments,
  legacySegments,
  mediaIdentity,
  missingAttachment,
  readMedia,
  storedMedia,
} from "./media";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";

function countLosses(report: Losses, record: ChatRecord) {
  for (const issue of new Set(record.issues)) report[issue]++;
  for (const file of record.attachments) if (file.reason) report[file.reason]++;
}

type Omission = NonNullable<Manifest["omissions"]>[number];
function omissionKey(reason: Omission["reason"], thread: string, id?: string) {
  return hash(Buffer.from(JSON.stringify([reason, thread, id])));
}

export interface Operation {
  signal: AbortSignal;
  check(): void;
  progress(label: string): void;
}
const codec = { useWebWorkers: false, useCompressionStream: true };
function invalid(reason: string): never {
  throw new Error(reason);
}

export async function exportArchive(
  destination: string,
  session: ServerSession,
  password: string,
  fill: boolean,
  op: Operation,
) {
  getDatabase();
  const db = new DatabaseSync(resolveDatabasePath(), { readOnly: true });
  const output = await open(destination, "wx", 0o600).catch((error) => {
    db.close();
    throw error;
  });
  let stored = 0;
  const zip = new ZipWriter(
    new WritableStream<Uint8Array>({
      async write(chunk) {
        stored += chunk.length;
        if (stored > limits.archive) invalid("备份超过支持的文件大小");
        await output.writeFile(chunk);
      },
    }),
    { ...codec, password: password || undefined, encryptionStrength: 3 },
  );
  try {
    db.exec("begin");
    const losses = emptyLosses();
    const omissions = new Map<string, Omission["reason"]>();
    const previous = db.prepare("select key,reason from backup_omissions where account_id=?");
    for (const row of scanRows(previous, session.accountId))
      omissions.set(String(row.key), row.reason as Omission["reason"]);
    const omit = (reason: Omission["reason"], key: string, id?: string) =>
      omissions.set(omissionKey(reason, key, id), reason);
    const manifest: Manifest = {
      losses,
      format: FORMAT,
      version: VERSION,
      account: session.accountId,
      exportedAt: new Date().toISOString(),
      source: { platform: process.platform, version },
      count: 0,
      coverage: { original: 0, thumbnail: 0, missing: 0 },
      entries: [],
      conversations: listThreads(db, session.accountId, omit),
    };
    const resources = new Map<string, string>();
    let total = 0;
    async function add(name: string, bytes: Uint8Array, digest: string, level: number) {
      op.check();
      total += bytes.length;
      if (manifest.entries.length + 1 >= limits.entries || total > limits.archive)
        invalid("备份超过支持的大小或文件数量");
      if (name.endsWith(".json") && bytes.length > limits.json) invalid("备份中的 JSON 分片过大");
      await zip.add(name, new Uint8ArrayReader(bytes), { level, signal: op.signal });
      manifest.entries.push({ path: name, sha256: digest, bytes: bytes.length });
    }
    let pageIndex = 0;
    let firstTime: number | null = null,
      lastTime: number | null = null;
    const rows = db.prepare(
      `select ${columns}, i.core lost_core, i.preview lost_preview from messages
       left join backup_record_issues i using(account_id, conversation_key, message_id)
       where account_id=? and conversation_key=? order by message_ord`,
    );
    rows.setReadBigInts(true);
    for (const thread of manifest.conversations) {
      let batch: ChatRecord[] = [];
      let pageBytes = 0;
      async function flush() {
        if (!batch.length) return;
        const name = `conversations/${pageIndex++}.json`;
        const page = pageSchema.parse({
          account: session.accountId,
          conversation: thread.key,
          messages: batch,
        });
        const bytes = Buffer.from(JSON.stringify(page));
        await add(name, bytes, hash(bytes), 6);
        thread.pages.push(name);
        batch = [];
        pageBytes = 0;
        op.progress(`已打包 ${manifest.count} 条消息`);
      }
      for (const row of scanRows(rows, session.accountId, thread.key)) {
        op.check();
        const message = readRecord(row);
        if (!message) {
          omit("skipped", thread.key, String(row.message_id));
          continue;
        }
        const portable = portableRecord(message);
        const segments = mediaSegments(message);
        const publicSegments = mediaSegments(portable);
        if (publicSegments.length !== segments.length) {
          message.issues = [...new Set([...(message.issues ?? []), "core" as const])];
          segments.splice(0, segments.length, ...publicSegments);
        }
        if (segments.length > 1024) {
          segments.length = 1024;
          message.issues = [...new Set([...(message.issues ?? []), "core" as const])];
        }
        // Reserve the maximum metadata cost before writing any unreferenced resource.
        if (Buffer.byteLength(JSON.stringify(portable)) + segments.length * 3072 > limits.json - 512) {
          omit("skipped", thread.key, message.id);
          continue;
        }
        firstTime = Math.min(firstTime ?? message.time, message.time);
        lastTime = Math.max(lastTime ?? message.time, message.time);
        const files = segments.length ? storedMedia(db, session.accountId, thread.key, message) : new Map();
        for (const [slot, segment] of segments.entries()) {
          const problem: { reason?: MediaReason } = {};
          let file = await readMedia(db, session, thread.key, message, slot, segment, fill, problem, files);
          op.check();
          if (!file && (fill || problem.reason === "unreadable")) {
            file = await readMedia(db, session, thread.key, message, slot, segment, fill, problem, files);
            op.check();
          }
          if (file && (!file.bytes.length || file.bytes.length > limits.resource)) {
            problem.reason = file.bytes.length ? "oversize" : "unreadable";
            file = undefined;
          }
          const att = missingAttachment(slot);
          att.identity = mediaIdentity(thread.key, message.id, publicSegments[slot]);
          if (file) {
            const digest = hash(file.bytes);
            let name = resources.get(digest);
            if (!name) {
              name = `resources/${resources.size}`;
              await add(name, file.bytes, digest, 0);
              resources.set(digest, name);
            }
            Object.assign(att, {
              path: name,
              quality: file.quality,
              mime: file.mime.slice(0, 128),
              name: file.name.split(/[\\/]/).pop()!.slice(0, 255),
            });
            if (file.quality === "thumbnail") att.reason = "thumbnail";
          } else
            att.reason =
              problem.reason === "oversize" ? "oversize" : fill ? "unavailable" : problem.reason || "offline";
          message.attachments.push(att);
          manifest.coverage[att.quality]++;
        }
        countLosses(losses, message);
        portable.attachments = message.attachments;
        portable.issues = message.issues;
        const size = Buffer.byteLength(JSON.stringify(portable)) + 1;
        if (batch.length >= limits.messagesPerPage || pageBytes + size > limits.json - 512) await flush();
        batch.push(portable);
        pageBytes += size;
        manifest.count++;
      }
      await flush();
    }
    manifest.period = { first: firstTime, last: lastTime };
    manifest.omissions = Array.from(omissions, ([key, reason]) => ({ key, reason }));
    for (const reason of omissions.values()) losses[reason]++;
    const data = Buffer.from(JSON.stringify(manifestSchema.parse(manifest)));
    if (data.length > limits.json || total + data.length > limits.archive) invalid("备份清单超过大小限制");
    op.check();
    await zip.add("manifest.json", new Uint8ArrayReader(data), { level: 6, signal: op.signal });
    await zip.close();
    await output.sync();
    return manifest;
  } finally {
    db.close();
    await output.close();
  }
}

const rawPage = pageSchema.extend({
  messages: z.array(z.record(z.string(), z.unknown())).max(limits.messagesPerPage),
});

function legacyRecord(row: Record<string, unknown>) {
  const issues = new Set<"preview" | "core">();
  const key = String(row.id);
  const message = recoverBody(row.message, key, issues);
  const original = row.original == null ? null : recoverBody(row.original, key, issues);
  if (!message && !original && !row.text && !row.image && !row.recalled) return null;
  let time = row.time;
  if (!Number.isSafeInteger(time) || Number(time) < 0) {
    const fallback = [time, message?.time, original?.time].find(
      (t) => /^\d+$/.test(String(t)) && Number.isSafeInteger(Number(t)),
    );
    if (fallback == null) return null;
    time = Number(fallback);
    if (String(time) !== row.time) issues.add("core");
  }
  const parsed = recordSchema.safeParse({
    ...row,
    time,
    message: message ?? { id: key },
    original,
    issues: issues.size ? [...issues] : undefined,
  });
  return parsed.success ? parsed.data : null;
}

export function openStaging(filename: string) {
  const db = new DatabaseSync(filename);
  db.exec(`create table records (thread text, id text, doc text not null, primary key(thread,id));
    create table conflicts (thread text, id text, reason text, primary key(thread,id));
    create table blobs (path text primary key, digest text not null, bytes blob not null);`);
  return db;
}

async function extract(entry: FileEntry, password: string, op: Operation) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        bytes += chunk.length;
        if (bytes > entry.uncompressedSize) invalid("解压大小超出清单");
        chunks.push(chunk);
      },
    }),
    {
      ...codec,
      password: password || undefined,
      signal: op.signal,
      checkSignature: true,
      checkOverlappingEntry: true,
      strictness: "strict",
    },
  );
  if (bytes !== entry.uncompressedSize) invalid("备份文件不完整");
  return Buffer.concat(chunks, bytes);
}

export async function validateArchive(
  filename: string,
  db: DatabaseSync,
  account: string,
  password: string,
  op: Operation,
) {
  const size = (await stat(filename)).size;
  if (size > limits.archive) invalid("备份文件过大");
  const file = await open(filename, "r");
  class DiskReader extends Reader<string> {
    size = size;
    async readUint8Array(offset: number, length: number) {
      if (length > 32 * 1024 ** 2 || offset < 0 || length < 0 || offset + length > size)
        invalid("ZIP 目录或偏移无效");
      const data = Buffer.alloc(length);
      let used = 0;
      while (used < length) {
        const read = await file.read(data, used, length - used, offset + used);
        if (!read.bytesRead) invalid("备份文件不完整");
        used += read.bytesRead;
      }
      return data;
    }
  }
  const zip = new ZipReader(new DiskReader(filename), { ...codec, strictness: "strict" });
  try {
    const entries = new Map<string, FileEntry>();
    const directories = new Set<string>();
    let budget = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      op.check();
      if (entries.size + directories.size >= limits.entries) invalid("备份含过多条目");
      // Many standard ZIP tools emit the two parent directory markers explicitly.
      if (
        entry.directory &&
        /^(conversations|resources)\/$/.test(entry.filename) &&
        Buffer.from(entry.rawFilename).toString("utf8") === entry.filename &&
        !entry.symlink &&
        !entry.uncompressedSize &&
        !entry.compressedSize &&
        !directories.has(entry.filename)
      ) {
        directories.add(entry.filename);
        continue;
      }
      if (
        entry.directory ||
        entry.symlink ||
        !/^(manifest\.json|conversations\/[0-9]+\.json|resources\/[0-9]+)$/.test(entry.filename) ||
        Buffer.from(entry.rawFilename).toString("utf8") !== entry.filename ||
        entries.has(entry.filename) ||
        entries.size >= limits.entries
      )
        invalid("备份含非法路径、重复或过多文件");
      if (entry.zipCrypto || (entry.encrypted && entry.extraFieldAES?.strength !== 3))
        invalid("备份的加密方式不受支持");
      if (
        entry.uncompressedSize > (entry.filename.endsWith(".json") ? limits.json : limits.resource) ||
        (budget += entry.uncompressedSize) > limits.archive
      )
        invalid("备份解压后超过大小限制");
      entries.set(entry.filename, entry);
    }
    const header = entries.get("manifest.json") ?? invalid("缺少备份清单");
    for (const entry of entries.values())
      if (entry.encrypted !== header.encrypted) invalid("备份存在混合加密条目");
    if (header.encrypted && !password) invalid("此备份需要密码");
    const raw = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(await extract(header, password, op)),
    );
    if (raw?.format !== FORMAT) invalid("不是微博聊天备份");
    if (raw.version !== VERSION && raw.version !== 1)
      invalid("不支持此备份协议，当前支持 v1 和 v2，请升级客户端");
    const manifest = manifestSchema.parse(raw);
    const losses = emptyLosses();
    const omitted = new Set<string>();
    if (manifest.version === VERSION && (!manifest.losses || !manifest.omissions))
      invalid("缺少备份异常摘要");
    for (const item of manifest.omissions ?? []) {
      if (omitted.has(item.key)) invalid("重复的异常记录");
      omitted.add(item.key);
      losses[item.reason]++;
    }
    if (manifest.account !== account) invalid("备份账号与当前账号不一致");
    const descriptions = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    if (descriptions.size !== manifest.entries.length || descriptions.size + 1 !== entries.size)
      invalid("备份文件列表不一致");
    const seen = new Set<string>();
    const threads = new Set<string>();
    const usedResources = new Set<string>();
    let firstTime: number | null = null,
      lastTime: number | null = null;
    const coverage = { original: 0, thumbnail: 0, missing: 0 };
    async function checked(name: string) {
      op.check();
      const entry = entries.get(name),
        spec = descriptions.get(name);
      if (!entry || !spec || seen.has(name) || entry.uncompressedSize !== spec.bytes)
        invalid("清单与文件不一致");
      seen.add(name);
      const data = await extract(entry, password, op);
      if (hash(data) !== spec.sha256) invalid("备份文件校验失败");
      return data;
    }
    db.exec("begin");
    const insert = db.prepare("insert into records values(?,?,?)");
    let count = 0;
    let unknownTime = false;
    for (const thread of manifest.conversations) {
      if (threads.has(thread.key)) invalid("重复的会话");
      threads.add(thread.key);
      for (const name of thread.pages) {
        const page = rawPage.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await checked(name))),
        );
        if (page.account !== account || page.conversation !== thread.key) invalid("消息的账号或会话不匹配");
        for (const rawRecord of page.messages) {
          count++;
          const msg = manifest.version === 1 ? legacyRecord(rawRecord) : recordSchema.parse(rawRecord);
          if (!msg) {
            if (!Array.isArray(rawRecord.attachments) || rawRecord.attachments.length)
              invalid("无法确认旧附件归属");
            const key = omissionKey("skipped", thread.key, String(rawRecord.id ?? count));
            if (omitted.has(key)) invalid("重复的消息");
            omitted.add(key);
            (manifest.omissions ??= []).push({ key, reason: "skipped" });
            losses.skipped++;
          }
          const time = msg?.time ?? rawRecord.time;
          if (typeof time !== "number" || !Number.isSafeInteger(time) || time < 0) {
            unknownTime = true;
            continue;
          }
          firstTime = Math.min(firstTime ?? time, time);
          lastTime = Math.max(lastTime ?? time, time);
          if (!msg) continue;
          const segments = mediaSegments(msg);
          const legacy = manifest.version === 1 ? legacySegments(msg) : null;
          const expected = legacy ?? segments;
          if (
            msg.attachments.length !== Math.min(1024, expected.length) ||
            msg.attachments.some((a) => a.slot >= Math.min(1024, expected.length))
          )
            invalid("消息附件清单不一致");
          const claimed = new Set<number>();
          for (const att of msg.attachments) {
            if (att.path) usedResources.add(att.path);
            coverage[att.quality]++;
            const identity = mediaIdentity(thread.key, msg.id, expected[att.slot]);
            if (legacy) {
              const slot = segments.findIndex(
                (s, i) => !claimed.has(i) && mediaIdentity(thread.key, msg.id, s) === identity,
              );
              if (slot < 0 && att.path) invalid("无法确认旧附件归属");
              att.slot = slot;
              claimed.add(slot);
              att.identity = identity;
              att.reason =
                att.quality === "original"
                  ? undefined
                  : att.quality === "thumbnail"
                    ? "thumbnail"
                    : "offline";
            } else if (
              att.identity !== identity ||
              (att.quality === "original") !== !att.reason ||
              (att.quality === "thumbnail") !== (att.reason === "thumbnail")
            )
              invalid("附件归属或缺失原因不一致");
          }
          if (legacy) msg.attachments = msg.attachments.filter((a) => a.slot >= 0);
          countLosses(losses, msg);
          insert.run(thread.key, msg.id, JSON.stringify(portableRecord(msg)));
        }
        op.progress(`已校验 ${count} 条消息`);
      }
    }
    for (const resource of usedResources) {
      const data = await checked(resource);
      db.prepare("insert into blobs values(?,?,?)").run(resource, descriptions.get(resource)!.sha256, data);
    }
    if (
      manifest.period &&
      (unknownTime
        ? (firstTime !== null && (manifest.period.first === null || manifest.period.first > firstTime)) ||
          (lastTime !== null && (manifest.period.last === null || manifest.period.last < lastTime))
        : manifest.period.first !== firstTime || manifest.period.last !== lastTime)
    )
      invalid("消息时间范围与清单不符");
    if (unknownTime) manifest.period = { first: firstTime, last: lastTime };
    if (
      seen.size !== descriptions.size ||
      count !== manifest.count ||
      Object.keys(coverage).some(
        (k) => coverage[k as keyof typeof coverage] !== manifest.coverage[k as keyof typeof coverage],
      )
    )
      invalid("清单统计或引用不一致");
    if (manifest.version === VERSION && !isDeepStrictEqual(manifest.losses, losses))
      invalid("异常摘要与记录不一致");
    manifest.losses = losses;
    if (manifest.version === 1)
      manifest.count = Number(db.prepare("select count(*) n from records").get()!.n);
    db.exec("commit");
    return manifest;
  } catch (error) {
    try {
      db.exec("rollback");
    } catch {
      /* Validation may have failed before staging started. */
    }
    if (error instanceof Error && error.message === ERR_INVALID_PASSWORD)
      throw new Error("密码错误，无法打开备份");
    throw error;
  } finally {
    await zip.close();
    await file.close();
  }
}
