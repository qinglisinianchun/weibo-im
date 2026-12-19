import type { DatabaseSync } from "node:sqlite";
import { getDatabase, runInTransaction } from "@/server/store/db";
import { matchesQuoteSender } from "@/server/weibo/normalize";
import { mergeRange } from "@/server/store/ranges";
import { columns, portableAddress, readRecord, recordQuote, scanRows } from "./snapshot";
import { isDeepStrictEqual } from "node:util";
import type { ChatRecord, Manifest } from "./protocol";
import type { Operation } from "./archive";
import { mediaSegments, storedMedia } from "./media";

export interface MergeSummary {
  added: number;
  updated: number;
  unchanged: number;
  conflicts: number;
  examples: string[];
}

function sender(r: ChatRecord) {
  const m = r.original ?? r.message;
  return m.from_uid || m.sender_id || m.from_user?.id || m.sender?.id;
}

function evidence(record: ChatRecord) {
  const body = record.original ?? record.message;
  const quote = recordQuote(record);
  const text = record.text || ((!record.recalled || record.original) && (body.text || body.content));
  return { quote, text };
}

/** Fill missing evidence in a complete or summary observation of the same message. */
function fillFields(preferred: Record<string, unknown>, fallback: Record<string, unknown>) {
  const merged = { ...preferred };
  for (const [key, value] of Object.entries(fallback)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const current = merged[key];
    if (current == null || current === "" || (Array.isArray(current) && !current.length)) merged[key] = value;
    else if (
      ["fids", "pic_infos", "url_objects"].includes(key) &&
      Array.isArray(current) &&
      Array.isArray(value)
    ) {
      // Slot identities have been checked before merging. Preserve later slots and fields
      // omitted by a sparse observation, even when it includes the first gallery item.
      merged[key] = Array.from({ length: Math.max(current.length, value.length) }, (_, i) => {
        const item = current[i],
          other = value[i];
        if (item && other && typeof item === "object" && typeof other === "object")
          return fillFields(item, other);
        return item ?? other;
      });
    } else if (
      typeof current === "object" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(current) &&
      !Array.isArray(value)
    ) {
      merged[key] = fillFields(current as Record<string, unknown>, value as Record<string, unknown>);
    }
  }
  return merged;
}

function mergeJson(local: string | null, incoming: ChatRecord["original"], preferIncoming: boolean) {
  if (!incoming) return local;
  if (!local) return JSON.stringify(incoming);
  const previous = JSON.parse(local);
  const next = preferIncoming ? fillFields(incoming, previous) : fillFields(previous, incoming);
  return isDeepStrictEqual(previous, next) ? local : JSON.stringify(next);
}

type Segment = ReturnType<typeof mediaSegments>[number];
function attachmentIdentity(segment: Segment) {
  switch (segment.kind) {
    case "file":
      return portableAddress(segment.url);
    case "video":
      return segment.fid;
    case "link-card":
      return portableAddress(segment.url);
    case "image":
      return segment.source.kind === "pid" ? segment.source.pid : portableAddress(segment.source.url);
  }
}

function sameAttachment(left: Segment, right: Segment) {
  if (left.kind !== right.kind) return false;
  if (left.kind === "image" && right.kind === "image") {
    const leftId = left.source.kind === "pid" ? left.source.pid : left.pictureId;
    const rightId = right.source.kind === "pid" ? right.source.pid : right.pictureId;
    if (leftId && rightId) return leftId === rightId;
    if (left.source.kind === "url" && right.source.kind === "url") {
      const urls = (s: typeof left.source & { kind: "url" }) =>
        [s.url, s.originalUrl, s.previewUrl].filter((u): u is string => !!u).map(portableAddress);
      const leftUrls = urls(left.source);
      return urls(right.source).some((url) => leftUrls.includes(url));
    }
  }
  return attachmentIdentity(left) === attachmentIdentity(right);
}

function disagreement(a: ChatRecord, b: ChatRecord) {
  const left = evidence(a),
    right = evidence(b);
  if (left.quote && right.quote && left.quote !== right.quote) return "引用目标不同";
  if (
    sender(a) &&
    sender(b) &&
    sender(a) !== sender(b) &&
    (a.recalled === b.recalled || (a.recalled ? a.original : b.original))
  )
    return "发送者不同";
  const links = (r: ChatRecord) => (r.original ?? r.message).url_objects ?? [];
  const other = links(b);
  for (const [index, card] of links(a).entries()) {
    const next = other[index];
    if (!next) continue;
    const addresses = (item: typeof card) =>
      [
        item.url_ori,
        item.info?.url_short,
        item.info?.url_long,
        item.object?.object?.target_url,
        item.object?.object?.url,
      ].map((url) => url && portableAddress(url));
    const leftUrls = addresses(card),
      rightUrls = addresses(next);
    if (
      leftUrls.some((url, i) => url && rightUrls[i] && url !== rightUrls[i]) ||
      (!leftUrls.some((url) => url && rightUrls.includes(url)) && !isDeepStrictEqual(card, next))
    )
      return "链接标识或目标不同";
  }
  if (!a.summaryOnly && !b.summaryOnly) {
    if (a.recalled === b.recalled && a.time !== b.time) return "消息时间不同";
    if (left.text && right.text && left.text !== right.text) return "保存的原文不同";
  }
  const before = mediaSegments(a),
    after = mediaSegments(b);
  if (before.some((segment, i) => after[i] && !sameAttachment(segment, after[i]))) return "附件标识不同";
  return null;
}

/** Preview and commit use the same decision against the current target; a preview never alters it. */
export function mergeArchive(
  stage: DatabaseSync,
  manifest: Manifest,
  write: boolean,
  op: Operation,
): MergeSummary {
  const account = manifest.account;
  const db = getDatabase();
  const find = db.prepare(
    `select ${columns} from messages where account_id=? and conversation_key=? and message_id=?`,
  );
  const put = db.prepare(`insert into messages(account_id,conversation_key,message_id,message_ord,time,
    raw_json,original_json,quote_source_id,preserved_text,preserved_image,is_recalled,summary_only,first_seen_at,last_seen_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?) on conflict(account_id,conversation_key,message_id) do update set
    time=excluded.time,raw_json=excluded.raw_json,original_json=excluded.original_json,quote_source_id=excluded.quote_source_id,
    preserved_text=excluded.preserved_text,preserved_image=excluded.preserved_image,is_recalled=excluded.is_recalled,
    summary_only=excluded.summary_only,first_seen_at=excluded.first_seen_at,last_seen_at=excluded.last_seen_at`);
  const findReceipt = db.prepare(`select source_id, verified from outgoing_quote_receipts
    where account_id=? and conversation_key=? and message_id=?`);
  const restoreReceipt = db.prepare(`insert into outgoing_quote_receipts
    (account_id,conversation_key,message_id,source_id,sender_id,verified) values (?,?,?,?,?,1)
    on conflict(account_id,conversation_key,message_id) do update set verified=1
    where source_id=excluded.source_id and sender_id=excluded.sender_id`);
  const ownId = account.slice("uid:".length);
  const putAttachment = db.prepare(
    "insert or replace into backup_attachments(account_id,conversation_key,message_id,slot,quality,digest,mime,name) values(?,?,?,?,?,?,?,?)",
  );
  const existsBlob = db.prepare("select 1 from backup_blobs where account_id=? and digest=?");
  const putBlob = db.prepare("insert into backup_blobs(account_id,digest,bytes) values(?,?,?)");
  const digests = new Map(manifest.entries.map((entry) => [entry.path, entry.sha256]));
  if (!write) stage.exec("delete from conflicts");
  const known = stage.prepare("select reason from conflicts where thread=? and id=?");
  const remember = !write && stage.prepare("insert into conflicts values(?,?,?)");
  const saveIssue = db.prepare(`insert into backup_record_issues values(?,?,?,?,?)
    on conflict(account_id,conversation_key,message_id) do update set
    core=max(core,excluded.core),preview=max(preview,excluded.preview)`);
  const saveOwner = db.prepare("insert or replace into backup_media_identity values(?,?,?,?,?,?)");
  return runInTransaction(() => {
    const result: MergeSummary = { added: 0, updated: 0, unchanged: 0, conflicts: 0, examples: [] };
    for (const row of scanRows(stage.prepare("select thread,doc from records"))) {
      const key = String(row.thread);
      const incoming: ChatRecord = JSON.parse(String(row.doc));
      const skipped = write && known.get(key, incoming.id);
      if (skipped) {
        result.conflicts++;
        if (!result.examples.includes(String(skipped.reason))) result.examples.push(String(skipped.reason));
        continue;
      }
      const old = find.get(account, key, incoming.id);
      const prior = old && readRecord(old);
      let conflict = prior && disagreement(prior, incoming);
      if (old && (!prior || prior.issues?.includes("core"))) conflict = "本机旧记录无法完整核实";
      const quote = (prior && recordQuote(prior)) ?? recordQuote(incoming);
      // Retain the provenance of verified receipts across v1 export/import. A protocol target
      // in either archive or local history takes priority, even if the receipt disagrees.
      const incomingReceipt = !quote && incoming.outgoingQuote;
      let changedReceipt = false;
      if (incomingReceipt) {
        const observed = findReceipt.get(account, key, incoming.id);
        if (observed && observed.source_id !== incomingReceipt) conflict = "发送回执中的引用目标不同";
        if (
          matchesQuoteSender(incoming.message, ownId) === false ||
          (prior && matchesQuoteSender(prior.message, ownId) === false)
        )
          conflict = "回执与消息发送者不同";
        changedReceipt = !observed?.verified;
      }
      const occupied = new Set<number>();
      const savedFiles =
        prior && incoming.attachments.length ? storedMedia(db, account, key, prior, occupied) : undefined;
      const changes = [];
      const owners = [];
      let next = 0;
      for (const media of incoming.attachments) {
        const saved = savedFiles?.get(media.slot);
        const digest = media.path && digests.get(media.path);
        if (saved?.quality === media.quality && saved.digest !== digest) conflict = "同一附件内容不同";
        if (
          saved?.quality === "original" ||
          (saved?.digest && (!media.path || (saved.digest === digest && saved.quality === media.quality)))
        )
          continue;
        let slot = saved ? Number(saved.slot) : media.slot;
        if (!saved && occupied.has(slot)) {
          while (occupied.has(next)) next++;
          slot = next;
        }
        occupied.add(slot);
        if (media.identity) owners.push({ slot, identity: media.identity, reason: media.reason });
        if (media.path && digest) changes.push({ media, digest, path: media.path, slot });
      }
      if (conflict) {
        result.conflicts++;
        if (!result.examples.includes(conflict)) result.examples.push(conflict);
        if (write) throw new Error("目标数据出现新冲突，请重新预览。此次导入已回滚。");
        if (remember) remember.run(key, incoming.id, conflict);
        continue;
      }
      if (write && incoming.issues?.length)
        saveIssue.run(
          account,
          key,
          incoming.id,
          Number(incoming.issues.includes("core")),
          Number(incoming.issues.includes("preview")),
        );
      if (write) {
        for (const owner of owners)
          saveOwner.run(account, key, incoming.id, owner.slot, owner.identity, owner.reason ?? null);
        for (const { media, digest, path, slot } of changes) {
          if (!existsBlob.get(account, digest)) {
            const blob = stage.prepare("select bytes from blobs where path=?").get(path)!;
            putBlob.run(account, digest, blob.bytes);
          }
          putAttachment.run(account, key, incoming.id, slot, media.quality, digest, media.mime, media.name);
        }
      }
      const useIncoming =
        !prior ||
        (!prior.recalled && incoming.recalled) ||
        (prior.recalled === incoming.recalled &&
          ((prior.summaryOnly && !incoming.summaryOnly) ||
            (prior.summaryOnly === incoming.summaryOnly && incoming.lastSeen > prior.lastSeen)));
      const current = useIncoming ? incoming : prior!;
      // Keep the withdrawal envelope separate from the archived pre-withdrawal body.
      const localRaw = old ? String(old.raw_json) : null;
      const raw =
        prior && prior.recalled !== incoming.recalled
          ? useIncoming
            ? JSON.stringify(incoming.message)
            : localRaw!
          : mergeJson(localRaw, incoming.message, useIncoming)!;
      const original = mergeJson(
        (old?.original_json as string | null) ??
          (prior && !prior.recalled && incoming.recalled ? localRaw : null),
        incoming.original ?? (prior?.recalled && !incoming.recalled ? incoming.message : null),
        false,
      );
      const body =
        prior?.summaryOnly && !incoming.summaryOnly
          ? (incoming.text ?? prior.text)
          : (prior?.text ?? incoming.text);
      const image = prior?.image ?? incoming.image;
      const first = Math.min(incoming.firstSeen, prior?.firstSeen ?? Infinity);
      const last = Math.max(incoming.lastSeen, prior?.lastSeen ?? 0);
      const changed =
        !old ||
        raw !== old.raw_json ||
        original !== old.original_json ||
        quote !== old.quote_source_id ||
        body !== old.preserved_text ||
        image !== old.preserved_image ||
        first !== old.first_seen_at ||
        last !== old.last_seen_at ||
        current.time !== old.time ||
        Number(current.recalled) !== old.is_recalled ||
        Number(current.summaryOnly) !== old.summary_only;
      if (!old) result.added++;
      else if (changed || changes.length || changedReceipt) result.updated++;
      else result.unchanged++;
      if (write && changed)
        put.run(
          account,
          key,
          incoming.id,
          BigInt(incoming.id),
          current.time,
          raw,
          original,
          quote,
          body,
          image,
          Number(current.recalled),
          Number(current.summaryOnly),
          first,
          last,
        );
      if (write && changedReceipt && incomingReceipt)
        restoreReceipt.run(account, key, incoming.id, incomingReceipt, ownId);
    }
    if (write) {
      const omit = db.prepare("insert or ignore into backup_omissions values(?,?,?)");
      for (const item of manifest.omissions ?? []) omit.run(account, item.key, item.reason);
      for (const thread of manifest.conversations) {
        db.prepare("insert or ignore into backup_conversations values(?,?,?)").run(
          account,
          thread.key,
          thread.name,
        );
        for (const r of thread.ranges)
          mergeRange(account, thread.key, {
            minOrd: BigInt(r.first),
            maxOrd: BigInt(r.last),
            reachedStart: r.reachedStart,
          });
      }
    }
    op.check();
    return result;
  });
}
