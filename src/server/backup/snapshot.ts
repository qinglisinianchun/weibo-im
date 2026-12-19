import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import {
  id,
  messageBody,
  recordSchema,
  rangeSchema,
  keySchema,
  type ChatRecord,
  type Thread,
  type RecordIssue,
} from "./protocol";
import { quoteSourceId } from "@/server/weibo/normalize";
import { verifiedReceiptSource } from "@/server/store/outgoing-quotes";

export const columns = `message_id, time, raw_json, original_json, quote_source_id, ${verifiedReceiptSource} as receipt_source_id, preserved_text,
  preserved_image, is_recalled, summary_only, first_seen_at, last_seen_at`;

type Body = ChatRecord["message"];

// Node 22.15 can finalize the statement while its iterator is still reading rows.
// Keep the owner alive exactly as long as the cursor, without buffering the result.
const cursorOwners = new WeakMap<object, StatementSync>();
export function scanRows(statement: StatementSync, ...params: SQLInputValue[]) {
  const cursor = statement.iterate(...params);
  cursorOwners.set(cursor, statement);
  return cursor;
}

function decode(json: unknown) {
  try {
    return JSON.parse(String(json), (key, value, context?: { source?: string }) => {
      if (
        typeof value === "number" &&
        !Number.isSafeInteger(value) &&
        /^(?:id|mid|.*_id|from_uid|source_mid)$/.test(key) &&
        context?.source &&
        /^\d+$/.test(context.source)
      )
        return context.source;
      return value;
    });
  } catch {
    return null;
  }
}

// Repair leaves in place on a private decoded copy. Missing required children
// invalidate their enclosing preview or reaction, never the surrounding card.
export function recoverBody(raw: unknown, expected: string, issues: Set<RecordIssue>): Body | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    issues.add("core");
    return null;
  }
  const input = raw as Record<string, unknown>;
  const actual = input.id || input.mid;
  if (actual != null && String(actual) !== expected) {
    issues.add("core");
    return null;
  }
  if (!actual) {
    input.id = expected;
    issues.add("core");
  }
  if (typeof input.id === "number" && !Number.isSafeInteger(input.id)) input.id = expected;
  for (let pass = 0; pass < 5; pass++) {
    const parsed = messageBody.safeParse(input);
    if (parsed.success) return parsed.data;
    const compact = new Set<unknown[]>();
    for (const issue of parsed.error.issues) {
      const path = issue.path;
      if (!path.length) continue;
      const parents: Record<PropertyKey, unknown>[] = [];
      let value: unknown = input;
      for (const key of path) {
        if (!value || typeof value !== "object") break;
        const parent = value as Record<PropertyKey, unknown>;
        parents.push(parent);
        value = parent[key];
      }
      if (parents.length !== path.length) continue;
      let index = path.length - 1;
      const field = path[index];
      const parent = parents[index];
      if (
        issue.code === "invalid_type" &&
        issue.expected === "number" &&
        typeof value === "string" &&
        /^[+-]?\d+$/.test(value.trim()) &&
        Number.isSafeInteger(Number(value))
      ) {
        parent[field] = Number(value);
        continue;
      }
      if (field === "selected" && typeof value === "boolean") {
        parent[field] = Number(value);
        continue;
      }
      if (field === "verified" && [0, 1, "0", "1", "true", "false"].includes(value as string)) {
        parent[field] = ["1", "true"].includes(String(value));
        continue;
      }
      const required =
        (field === "url" && path[index - 1] === "image") ||
        (path.includes("attitudes") && (field === "name" || field === "count"));
      if (required) index--;
      if (
        required ||
        (value != null &&
          !(
            value === "" &&
            issue.code === "invalid_type" &&
            (issue.expected === "object" || issue.expected === "array")
          ))
      ) {
        const preview = path.some((k) =>
          [
            "image",
            "title",
            "description",
            "summary",
            "display_name",
            "author",
            "status",
            "verified",
            "verified_type",
            "avatar_large",
            "profile_image_url",
            "attitude_info",
            "video_pic_fid",
          ].includes(String(k)),
        );
        issues.add(preview ? "preview" : "core");
      }
      const owner = parents[index];
      if (Array.isArray(owner)) compact.add(owner);
      delete owner[path[index]];
    }
    for (const list of compact) {
      const kept = list.filter((item) => item != null);
      list.splice(0, list.length, ...kept);
    }
  }
  issues.add("core");
  return null;
}

export function recordQuote(record: ChatRecord) {
  return record.quote || quoteSourceId(record.original ?? record.message) || null;
}

// Look up local bytes with the original address. Remove transport credentials
// from the portable representation, including links embedded in captions.
const temporaryParameter =
  /^(?:access_token|refresh_token|gsid|cookie|subp?|st|auth(?:orization|_key)?|ticket|token|signature|x-amz-.+|x-oss-.+)$/i;

function stripParameters(value: string, inline: boolean) {
  if (!/^(?:https?:)?\/\//i.test(value)) return value;
  if (!URL.canParse(value, "https://invalid.invalid")) return "";
  // Keep the spelling of paths and non-authentication parameters, including
  // unescaped Unicode. Use URLSearchParams only to decode parameter names.
  const address = value.replace(/^((?:https?:)?\/\/)[^/?#]*@/i, "$1");
  const fragment = address.indexOf("#");
  const prefix = fragment < 0 ? address : address.slice(0, fragment);
  function clean(section: string, isFragment: boolean, last: boolean) {
    const query = section.indexOf("?");
    if (query < 0 && !isFragment) return section;
    const parts = section.slice(query + 1).split("&");
    let caption = "";
    const kept = parts.filter((part, index) => {
      const name = new URLSearchParams(part).keys().next().value;
      if (!name || !temporaryParameter.test(name)) return true;
      if (inline && last && index === parts.length - 1) {
        const content = part.slice(part.indexOf("=") + 1);
        // Tokens use ASCII. Preserve adjacent prose when no whitespace separates it.
        caption = content.match(/^[\x21-\x7e]+([^\x00-\x7f].*)$/u)?.[1] ?? "";
      }
      return false;
    });
    const base = query < 0 ? "" : section.slice(0, query);
    const delimiter = query < 0 || !kept.length ? "" : "?";
    return base + delimiter + kept.join("&") + caption;
  }
  const tail = fragment < 0 ? "" : clean(address.slice(fragment + 1), true, true);
  return clean(prefix, false, fragment < 0) + (tail ? "#" + tail : "");
}

export function portableAddress(value: string) {
  return stripParameters(value, false);
}

function portableText(text: string) {
  // A filename may contain unescaped punctuation. Stop at the next link,
  // rather than guessing where a CJK path ends before inspecting its query.
  return text.replace(/https?:\/\/(?:(?!https?:\/\/)[^\s<>"])+/giu, (url) => {
    const suffix = url.match(/[.,;!?)]+$/)?.[0] ?? "";
    const address = url.slice(0, url.length - suffix.length);
    return (stripParameters(address, true) || address) + suffix;
  });
}
export function portableRecord(record: ChatRecord): ChatRecord {
  return JSON.parse(
    JSON.stringify(record, (key, value) => {
      if (typeof value !== "string") return value;
      if (/^(image|imageUrl|avatar_large|.*_pic|.*url.*)$/i.test(key)) {
        if (/^(file:|[a-z]:[\\/]|\\\\|\/(?!\/))/i.test(value.trim())) return key === "image" ? null : "";
        return portableAddress(value.trim());
      }
      return /^(text|content|summary|description|title)$/.test(key) ? portableText(value) : value;
    }),
  );
}

export function readRecord(row: Record<string, SQLOutputValue>): ChatRecord | null {
  const key = String(row.message_id);
  if (!id.safeParse(key).success) return null;
  const issues = new Set<RecordIssue>();
  if (row.lost_core) issues.add("core");
  if (row.lost_preview) issues.add("preview");
  const message = recoverBody(decode(row.raw_json), key, issues);
  const original = row.original_json == null ? null : recoverBody(decode(row.original_json), key, issues);
  const text =
    typeof row.preserved_text === "string" && row.preserved_text.length <= 1024 ** 2
      ? row.preserved_text
      : null;
  const image =
    typeof row.preserved_image === "string" && row.preserved_image.length <= 1024 ** 2
      ? row.preserved_image
      : null;
  if (
    (row.preserved_text != null && !text && row.preserved_text !== "") ||
    (row.preserved_image != null && image === null)
  )
    issues.add("core");
  if (
    !message &&
    !original &&
    !text &&
    !image &&
    !row.is_recalled &&
    !row.quote_source_id &&
    !row.receipt_source_id
  )
    return null;
  function reference(value: unknown) {
    if (value == null) return null;
    if (id.safeParse(value).success && value !== key && value !== "0") return String(value);
    issues.add("core");
    return null;
  }
  const quote = reference(row.quote_source_id);
  const outgoingQuote = reference(row.receipt_source_id);
  let time = Number(row.time);
  if (!Number.isSafeInteger(time) || time < 0) {
    const fallback = message?.time ?? original?.time;
    if (fallback == null || !/^\d+$/.test(String(fallback))) return null;
    time = Number(fallback);
    issues.add("core");
  }
  const first = Number(row.first_seen_at),
    last = Number(row.last_seen_at);
  const validSeen = Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 0 && last >= first;
  if (!validSeen) issues.add("preview");
  const result = recordSchema.safeParse({
    id: key,
    time,
    message: message ?? { id: key, ...(!row.is_recalled && text && { text }) },
    original,
    quote,
    ...(outgoingQuote && { outgoingQuote }),
    text,
    image,
    recalled: !!row.is_recalled,
    summaryOnly: !!row.summary_only,
    firstSeen: validSeen ? first : time,
    lastSeen: validSeen ? last : time,
    attachments: [],
    ...(issues.size && { issues: [...issues] }),
  });
  return result.success ? result.data : null;
}

export function listThreads(
  db: DatabaseSync,
  account: string,
  omit: (reason: "threads" | "metadata" | "skipped", key: string, id?: string) => void,
): Thread[] {
  const keys = db
    .prepare(
      `select conversation_key as k from messages where account_id=?
    union select conversation_key from message_ranges where account_id=?
    union select conversation_key from contacts where account_id=?
    union select conversation_key from backup_conversations where account_id=? order by 1`,
    )
    .all(account, account, account, account);
  const names = db.prepare(`select coalesce(
    (select case when json_valid(raw_json) then coalesce(json_extract(raw_json,'$.user.name'),json_extract(raw_json,'$.user.screen_name')) end
     from contacts where account_id=? and conversation_key=?),
    (select name from backup_conversations where account_id=? and conversation_key=?)) as name,
    exists(select 1 from contacts where account_id=? and conversation_key=? and not json_valid(raw_json)) as invalid`);
  const spans = db.prepare(`select cast(min_ord as text) as first, cast(max_ord as text) as last,
    reached_start from message_ranges where account_id=? and conversation_key=? order by min_ord`);
  const threads: Thread[] = [];
  for (const row of keys) {
    const key = String(row.k);
    if (!keySchema.safeParse(key).success) {
      omit("threads", key);
      const messages = db.prepare("select message_id from messages where account_id=? and conversation_key=?");
      for (const message of scanRows(messages, account, key))
        omit("skipped", key, String(message.message_id));
      continue;
    }
    const info = names.get(account, key, account, key, account, key);
    const name = info?.name || key;
    const valid = typeof name === "string" && name.length <= 4096;
    if (!valid || info?.invalid) omit("metadata", key);
    const ranges = [];
    for (const s of spans.all(account, key)) {
      const range = rangeSchema.safeParse({
        first: String(s.first),
        last: String(s.last),
        reachedStart: !!s.reached_start,
      });
      if (range.success) ranges.push(range.data);
      else omit("metadata", key);
    }
    threads.push({ key, name: valid ? name : key, pages: [], ranges });
  }
  return threads;
}
