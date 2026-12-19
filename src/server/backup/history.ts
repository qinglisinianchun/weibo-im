import { getDatabase } from "@/server/store/db";
import { rasterContentType } from "@/domain/im/image-format";
import { backupDownloadDirectory, saveDownloadedFile } from "@/server/file-download/service";
import { type OfflineAttachment } from "@/types/im";
import { columns, readRecord, recordQuote, portableAddress } from "./snapshot";
import { storedMedia } from "./media";

export function historyThreads(account: string) {
  return getDatabase()
    .prepare(
      `select conversation_key as key, name from backup_conversations
    where account_id=? order by name, conversation_key`,
    )
    .all(account) as unknown as { key: string; name: string }[];
}

export function offlineAttachments(account: string, key: string, ids: string[]) {
  const result = new Map<string, OfflineAttachment[]>();
  if (!ids.length) return result;
  const db = getDatabase();
  const rows = db
    .prepare(
      `select ${columns} from messages
    where account_id=? and conversation_key=? and message_id in (select value from json_each(?))
      and exists(select 1 from backup_attachments a where a.account_id=messages.account_id and
        a.conversation_key=messages.conversation_key and a.message_id=messages.message_id)`,
    )
    .all(account, key, JSON.stringify(ids));
  for (const row of rows) {
    const record = readRecord(row);
    if (!record) continue;
    const files: OfflineAttachment[] = [];
    for (const [slot, file] of storedMedia(db, account, key, record)) {
      if (file.digest)
        files.push({
          slot,
          name: String(file.name),
          mime: String(file.mime),
          digest: String(file.digest),
          thumbnail: file.quality === "thumbnail",
          account,
        });
    }
    result.set(
      record.id,
      files.sort((a, b) => a.slot - b.slot),
    );
  }
  return result;
}

export function historyPage(
  account: string,
  filter: { thread: string | null; target: string | null; before: string | null; query: string },
) {
  const db = getDatabase();
  const thread = filter.thread;
  const where = [
    "account_id=?",
    "exists(select 1 from backup_conversations c where c.account_id=messages.account_id and c.conversation_key=messages.conversation_key)",
  ];
  const args: (string | bigint)[] = [account];
  if (thread) {
    where.push("conversation_key=?");
    args.push(thread);
  }
  if (filter.query) {
    where.push(
      `instr(lower(coalesce(preserved_text,'') || char(10) ||
        case when json_valid(original_json) then coalesce(json_extract(original_json,'$.text'),json_extract(original_json,'$.content'),'') else '' end ||
        char(10) || case when json_valid(raw_json) then coalesce(json_extract(raw_json,'$.text'),json_extract(raw_json,'$.content'),'') else '' end),lower(?))>0`,
    );
    args.push(filter.query);
  }
  if (filter.target) {
    if (
      !thread ||
      !db
        .prepare("select 1 from messages where account_id=? and conversation_key=? and message_id=?")
        .get(account, thread, filter.target)
    )
      throw new Error("本地历史中没有这条原消息");
    where.push("message_ord<=?");
    args.push(BigInt(filter.target));
  }
  // Stable pagination within an immutable primary key, even when two conversations reuse an ID.
  const offset = Number(filter.before || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("无效的历史页码");
  const rows = db
    .prepare(
      `select conversation_key, ${columns} from messages where ${where.join(" and ")}
    order by message_ord desc,conversation_key limit 51 offset ?`,
    )
    .all(...args, offset);
  const page = rows.slice(0, 50);
  const groups = new Map<string, string[]>();
  for (const row of page) {
    const key = String(row.conversation_key);
    const ids = groups.get(key) ?? [];
    ids.push(String(row.message_id));
    groups.set(key, ids);
  }
  const attachments = new Map(
    Array.from(groups, ([key, ids]) => [key, offlineAttachments(account, key, ids)]),
  );
  const items = page.flatMap((row) => {
    const r = readRecord(row);
    if (!r) return [];
    const key = String(row.conversation_key),
      body = r.original ?? r.message;
    const links = (body.url_objects ?? []).flatMap((card) => {
      const article = card.object?.object;
      const url = [
        article?.target_url,
        card.info?.url_long,
        article?.url,
        card.url_ori,
        card.info?.url_short,
      ].find((value) => value && /^https?:\/\//i.test(value) && URL.canParse(value));
      return url ? [{ url: portableAddress(url), title: card.info?.title || article?.display_name }] : [];
    });
    return {
      key,
      id: r.id,
      time: r.time,
      text: r.text || body.text || body.content || "",
      sender:
        body.sender_screen_name ||
        body.from_user?.name ||
        body.sender?.name ||
        body.from_uid ||
        body.sender_id ||
        "",
      recalled: r.recalled,
      summaryOnly: r.summaryOnly,
      links,
      quoteText: body.source_msg?.text || body.source_msg?.content,
      quote: recordQuote(r) ?? r.outgoingQuote ?? null,
      attachments: attachments.get(key)?.get(r.id) ?? [],
    };
  });
  return { items, next: rows.length > 50 ? String(offset + page.length) : null };
}
export type HistoryPage = ReturnType<typeof historyPage>;

function blob(account: string, digest: string) {
  const row = getDatabase()
    .prepare("select bytes from backup_blobs where account_id=? and digest=?")
    .get(account, digest);
  if (!row) throw new Error("本机没有该附件");
  return row.bytes as Uint8Array;
}
export function offlineResource(account: string, digest: string, range: string | null = null) {
  const db = getDatabase();
  const meta = db
    .prepare(
      "select length(bytes) as size,substr(bytes,1,32) as head from backup_blobs where account_id=? and digest=?",
    )
    .get(account, digest);
  if (!meta) throw new Error("本机没有该附件");
  const bytes = meta.head as Uint8Array;
  const size = Number(meta.size);
  const type =
    rasterContentType(bytes) ||
    (bytes.length > 12 && Buffer.from(bytes.subarray(4, 8)).toString() === "ftyp"
      ? "video/mp4"
      : "application/octet-stream");
  const match = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match && !match[1] ? Math.max(0, size - Number(match[2])) : Number((match && match[1]) || 0);
  const end = match && match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (range && (!match || (!match[1] && !match[2]) || start > end || start >= size))
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const content = range
    ? (db
        .prepare("select substr(bytes,?,?) as part from backup_blobs where account_id=? and digest=?")
        .get(start + 1, end - start + 1, account, digest)!.part as Uint8Array)
    : blob(account, digest);
  return new Response(new Blob([Buffer.from(content)], { type }), {
    status: range ? 206 : 200,
    headers: {
      "Accept-Ranges": "bytes",
      "Content-Length": String(content.length),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      "Content-Type": type,
      "Content-Disposition": type === "application/octet-stream" ? "attachment" : "inline",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, no-store",
    },
  });
}
export async function saveResource(account: string, digest: string) {
  const row = getDatabase()
    .prepare("select name from backup_attachments where account_id=? and digest=? limit 1")
    .get(account, digest);
  if (!row) throw new Error("找不到本地附件");
  // Only the display label comes from the package. The destination is always a new Downloads file.
  let filename = String(row.name)
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
    .replace(/[. ]+$/g, "");
  while (Buffer.byteLength(filename) > 200) filename = filename.slice(0, -1);
  if (!filename || /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(filename))
    filename = "attachment-" + filename;
  const saved = await saveDownloadedFile(
    {
      bytes: blob(account, digest),
      contentType: "application/octet-stream",
      filename,
    },
    backupDownloadDirectory(),
  );
  return { filename: saved.filename };
}
