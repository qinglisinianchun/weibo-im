import { getDatabase, runInTransaction } from "./db";
import { asBigInt, asNumber } from "./ord";
import { searchFileDatabase, type SearchQuery } from "./search-worker";
import { projectedQuoteColumn } from "./outgoing-quotes";

export interface StoredMessageRow {
  summaryOnly: boolean;
  messageId: string;
  ord: bigint;
  time: number;
  rawJson: string;
  originalJson: string | null;
  quoteSourceId: string | null;
  preservedText: string | null;
  preservedImage: string | null;
  isRecalled: boolean;
}

export interface StoredMessageHit extends StoredMessageRow {
  conversationKey: string;
}

export interface StoredWindowRow extends StoredMessageRow {
  lastSeenAt: number;
}

export interface MessageUpsert {
  messageId: string;
  ord: bigint;
  time: number;
  rawJson: string;
  isRecalled: boolean;
  /** First non-recalled body; persisted once and never overwritten (ADR-0003 D5). */
  bodyText: string | null;
  /** First non-recalled image url; persisted once and never overwritten. */
  imageUrl: string | null;
  quoteSourceId?: string;
}

const SELECT_COLUMNS =
  `message_id, message_ord, time, raw_json, original_json, ${projectedQuoteColumn}, preserved_text, preserved_image, is_recalled, summary_only`;

interface RawMessageRecord {
  summary_only: bigint | number;
  message_id: string;
  message_ord: bigint | number;
  time: bigint | number;
  raw_json: string;
  original_json: string | null;
  quote_source_id: string | null;
  preserved_text: string | null;
  preserved_image: string | null;
  is_recalled: bigint | number;
}

export interface RawSearchRecord extends RawMessageRecord {
  conversation_key: string;
}

function toStoredRow(record: RawMessageRecord): StoredMessageRow {
  return {
    summaryOnly: Boolean(record.summary_only),
    messageId: record.message_id,
    ord: asBigInt(record.message_ord),
    time: asNumber(record.time),
    rawJson: record.raw_json,
    originalJson: record.original_json,
    quoteSourceId: record.quote_source_id,
    preservedText: record.preserved_text,
    preservedImage: record.preserved_image,
    isRecalled: asNumber(record.is_recalled) === 1,
  };
}

const UPSERT_SQL = `
insert into messages (
  account_id, conversation_key, message_id, message_ord, time, raw_json,
  preserved_text, preserved_image, is_recalled, first_seen_at, last_seen_at, quote_source_id, summary_only
) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
on conflict (account_id, conversation_key, message_id) do update set
  message_ord = excluded.message_ord,
  summary_only = case when messages.is_recalled = 1 and excluded.is_recalled = 0
    then messages.summary_only else excluded.summary_only end,
  quote_source_id = coalesce(messages.quote_source_id, excluded.quote_source_id),
  time = excluded.time,
  raw_json = case when messages.is_recalled = 1 and excluded.is_recalled = 0
    then messages.raw_json else excluded.raw_json end,
  original_json = coalesce(messages.original_json, case
    when excluded.is_recalled = 1 and messages.is_recalled = 0 then messages.raw_json
    when messages.is_recalled = 1 and excluded.is_recalled = 0 then excluded.raw_json end),
  preserved_text = case
    when messages.summary_only=1 and messages.is_recalled=0 and excluded.summary_only=0 and excluded.is_recalled=0
      then excluded.preserved_text
    when messages.preserved_text is null and excluded.is_recalled = 0 then excluded.preserved_text
    else messages.preserved_text end,
  preserved_image = case
    when messages.summary_only=1 and messages.is_recalled=0 and excluded.summary_only=0 and excluded.is_recalled=0
      then excluded.preserved_image
    when messages.preserved_image is null and excluded.is_recalled = 0 then excluded.preserved_image
    else messages.preserved_image end,
  is_recalled = case when messages.is_recalled = 1 then 1 else excluded.is_recalled end,
  last_seen_at = excluded.last_seen_at
`;

export function upsertMessages(
  accountId: string,
  conversationKey: string,
  records: MessageUpsert[],
  nowSeconds: number,
  summaryOnly = false
): void {
  if (records.length === 0) {
    return;
  }
  runInTransaction(() => {
    const statement = getDatabase().prepare(UPSERT_SQL);
    for (const record of records) {
      const recalledFlag = record.isRecalled ? 1 : 0;
      statement.run(
        accountId,
        conversationKey,
        record.messageId,
        record.ord,
        record.time,
        record.rawJson,
        record.isRecalled ? null : record.bodyText,
        record.isRecalled ? null : record.imageUrl,
        recalledFlag,
        nowSeconds,
        nowSeconds,
        record.quoteSourceId ?? null,
        summaryOnly ? 1 : 0
      );
    }
  });
}


export function storedMessage(account: string, key: string, id: string) {
  const query = getDatabase().prepare(`select ${SELECT_COLUMNS} from messages
    where account_id=? and conversation_key=? and message_id=?`);
  query.setReadBigInts(true);
  const row = query.get(account, key, id) as unknown as RawMessageRecord | undefined;
  return row && toStoredRow(row);
}

/** A contact-list observation can add a missing body or recall but never replace a full history record. */
export function upsertMessageSnapshot(accountId: string, key: string, record: MessageUpsert, now: number): boolean {
  const prior = getDatabase().prepare(
    "select is_recalled, original_json is not null as archived from messages where account_id = ? and conversation_key = ? and message_id = ?"
  ).get(accountId, key, record.messageId);
  if (prior && (record.isRecalled ? prior.is_recalled : !prior.is_recalled || prior.archived)) {
    if (record.quoteSourceId) getDatabase().prepare(
      "update messages set quote_source_id=? where account_id=? and conversation_key=? and message_id=? and quote_source_id is null"
    ).run(record.quoteSourceId, accountId, key, record.messageId);
    return false;
  }
  upsertMessages(accountId, key, [record], now, true);
  return !prior;
}

/**
 * The `count` newest rows strictly below `beforeOrd` (or the newest rows overall), returned in
 * ADR-0001 read order: `(time, message_ord)` ascending.
 */
/** A seek in either direction, bounded by a single proven interval. */
export function selectNeighbors(accountId: string, key: string, anchor: bigint,
  bound: bigint, direction: "older" | "newer", count: number): StoredMessageRow[] {
  const older = direction === "older";
  const query = getDatabase().prepare(`select ${SELECT_COLUMNS} from messages
    where account_id=? and conversation_key=? and message_ord ${older ? "<" : ">"} ?
      and message_ord ${older ? ">=" : "<="} ?
    order by message_ord ${older ? "desc" : "asc"} limit ?`);
  query.setReadBigInts(true);
  const rows = query.all(accountId, key, anchor, bound, count) as unknown as RawMessageRecord[];
  return (older ? rows.reverse() : rows).map(toStoredRow);
}

export function selectMessageWindow(
  accountId: string,
  conversationKey: string,
  beforeOrd: bigint | null,
  count: number
): StoredWindowRow[] {
  const database = getDatabase();
  const statement =
    beforeOrd === null
      ? database.prepare(
          `select ${SELECT_COLUMNS}, last_seen_at from messages
           where account_id = ? and conversation_key = ?
           order by message_ord desc limit ?`
        )
      : database.prepare(
          `select ${SELECT_COLUMNS}, last_seen_at from messages
           where account_id = ? and conversation_key = ? and message_ord < ?
           order by message_ord desc limit ?`
        );
  statement.setReadBigInts(true);
  const records = (
    beforeOrd === null
      ? statement.all(accountId, conversationKey, count)
      : statement.all(accountId, conversationKey, beforeOrd, count)
  ) as unknown as (RawMessageRecord & { last_seen_at: number | bigint })[];

  const rows = records.map(record => ({ ...toStoredRow(record), lastSeenAt: asNumber(record.last_seen_at) }));
  rows.sort((first, second) => {
    if (first.time !== second.time) {
      return first.time - second.time;
    }
    return first.ord < second.ord ? -1 : first.ord > second.ord ? 1 : 0;
  });
  return rows;
}

export function countMessagesBelow(
  accountId: string,
  conversationKey: string,
  ord: bigint
): number {
  const statement = getDatabase().prepare(
    `select count(*) as total from messages
     where account_id = ? and conversation_key = ? and message_ord < ?`
  );
  const row = statement.get(accountId, conversationKey, ord) as { total: number | bigint };
  return asNumber(row.total);
}

/** Rows the store already holds inside `[fromOrd, beforeOrd)`; drives the older-page coverage test. */
export function countMessagesInWindow(
  accountId: string,
  conversationKey: string,
  fromOrd: bigint,
  beforeOrd: bigint
): number {
  const statement = getDatabase().prepare(
    `select count(*) as total from messages
     where account_id = ? and conversation_key = ?
       and message_ord >= ? and message_ord < ?`
  );
  const row = statement.get(accountId, conversationKey, fromOrd, beforeOrd) as {
    total: number | bigint;
  };
  return asNumber(row.total);
}

/** Whether the store has ever seen this identity; gates using a caller cursor as a range bound. */
export function hasMessage(
  accountId: string,
  conversationKey: string,
  messageId: string
): boolean {
  const row = getDatabase()
    .prepare(
      `select 1 as present from messages
       where account_id = ? and conversation_key = ? and message_id = ? limit 1`
    )
    .get(accountId, conversationKey, messageId) as { present: number } | undefined;
  return row !== undefined;
}

export function activeMessageRaw(accountId: string, key: string, id: string): string | undefined {
  const row = getDatabase().prepare(
    "select raw_json from messages where account_id = ? and conversation_key = ? and message_id = ? and is_recalled = 0"
  ).get(accountId, key, id);
  return typeof row?.raw_json === "string" ? row.raw_json : undefined;
}

export function countMessages(accountId: string, conversationKey: string): number {
  const statement = getDatabase().prepare(
    "select count(*) as total from messages where account_id = ? and conversation_key = ?"
  );
  const row = statement.get(accountId, conversationKey) as { total: number | bigint };
  return asNumber(row.total);
}

/** Values are bound separately so search text is literal, including SQL LIKE metacharacters. */
function buildSearchQuery(
  accountId: string,
  query: string,
  conversationKey: string | null,
  count: number,
  senderId: string | null = null,
  offset: number = 0
): SearchQuery {
  const bindings: (string | number)[] = [accountId];
  const clauses: string[] = [
    "account_id = ?",
    `(summary_only=0 or is_recalled=1 or not exists (
      select 1 from group_banner_filters f where f.account_id=messages.account_id
        and messages.conversation_key='group:' || f.group_id
        and json_extract(f.settings,'$.enabled')=1 and json_array_length(f.settings,'$.keys')>0
    ))`,
    "preserved_text is not null",
  ];
  if (conversationKey) {
    clauses.push("conversation_key = ?");
    bindings.push(conversationKey);
  }
  if (query.length > 0) {
    clauses.push("preserved_text like ? escape '\\'");
    bindings.push(`%${query.replace(/[\\%_]/g, (character) => `\\${character}`)}%`);
  }
  if (senderId) {
    // Group records carry the sender in `from_uid`; direct messages use `sender_id`.
    clauses.push(
      "cast(coalesce(json_extract(raw_json,'$.from_uid'), json_extract(raw_json,'$.sender_id')) as text) = ?"
    );
    bindings.push(senderId);
  }
  bindings.push(count);
  if (offset > 0) {
    bindings.push(offset);
  }
  return {
    sql: `select conversation_key, ${SELECT_COLUMNS} from messages
          where ${clauses.join(" and ")}
          order by time desc, message_ord desc limit ?${offset > 0 ? " offset ?" : ""}`,
    bindings,
  };
}

function querySearchRows({ sql, bindings }: SearchQuery): RawSearchRecord[] {
  const statement = getDatabase().prepare(sql);
  statement.setReadBigInts(true);
  return statement.all(...bindings) as unknown as RawSearchRecord[];
}

function toSearchHit(record: RawSearchRecord): StoredMessageHit {
  return { ...toStoredRow(record), conversationKey: record.conversation_key };
}

/**
 * Local substring search over preserved text, including a body captured before recall.
 * An empty query is allowed when a sender narrows the scan; the route rejects both being empty.
 */
export function searchPreservedText(
  accountId: string,
  query: string,
  conversationKey: string | null,
  count: number,
  senderId: string | null = null,
  offset: number = 0
): StoredMessageHit[] {
  return querySearchRows(buildSearchQuery(accountId, query, conversationKey, count, senderId, offset)).map(toSearchHit);
}

/** Search every earlier local interval, including disconnected history. A capped result
 * cannot prove uniqueness. Include recalled and partial duplicates as negative evidence. */
export async function quoteTextMatches(account: string, key: string, before: string, bodies: string[], divider: string) {
  const limit = 32;
  // One result per message even when several forms match. The caller validates
  // the reply envelope and final divider before accepting any suffix hit.
  const matches = (column: string) => `(${column}=needle.value or
    (substr(${column},1,1)='「' and substr(${column},-length(? || needle.value))=? || needle.value))`;
  const query = {
    sql: `select conversation_key, ${SELECT_COLUMNS} from messages
      where account_id=? and conversation_key=? and message_ord < cast(? as integer)
        and exists (select 1 from json_each(?) as needle where
          ${matches("preserved_text")} or
          ${matches("coalesce(nullif(json_extract(raw_json,'$.content'),''),json_extract(raw_json,'$.text'))")})
        limit ?`,
    bindings: [account, key, before, JSON.stringify(bodies), divider, divider, divider, divider, limit + 1],
  };
  const rows = await (searchFileDatabase(query) ?? querySearchRows(query));
  return rows.length > limit ? [] : rows.map(toStoredRow);
}

/** File-backed searches run on a dedicated SQLite worker so a large scan cannot stall API/SSE. */
export async function searchPreservedTextAsync(
  accountId: string,
  query: string,
  conversationKey: string | null,
  count: number,
  senderId: string | null = null,
  offset: number = 0
): Promise<StoredMessageHit[]> {
  const searchQuery = buildSearchQuery(accountId, query, conversationKey, count, senderId, offset);
  const rows = await (searchFileDatabase(searchQuery) ?? querySearchRows(searchQuery));
  return rows.map(toSearchHit);
}

export interface SpeakerRecord {
  id: string;
  name: string;
  count: number;
}

interface RawSpeakerRow {
  uid: string | null;
  name: string | null;
  total: number | bigint;
}

function speakerQuery(accountId: string, conversationKey: string | null, limit: number): SearchQuery {
  const bindings: (string | number)[] = [accountId];
  let scope = "";
  if (conversationKey) {
    scope = "and conversation_key = ?";
    bindings.push(conversationKey);
  }
  bindings.push(limit);
  return {
    sql: `select cast(coalesce(json_extract(raw_json,'$.from_uid'), json_extract(raw_json,'$.sender_id')) as text) as uid,
                 max(coalesce(
                   nullif(json_extract(raw_json,'$.from_user.screen_name'), ''),
                   nullif(json_extract(raw_json,'$.sender_screen_name'), ''),
                   ''
                 )) as name,
                 count(*) as total
            from messages
           where account_id = ? ${scope}
             and json_valid(raw_json)
             and coalesce(json_extract(raw_json,'$.from_uid'), json_extract(raw_json,'$.sender_id')) is not null
           group by 1
           order by total desc, uid asc
           limit ?`,
    bindings,
  };
}

function toSpeakerRecords(rows: RawSpeakerRow[]): SpeakerRecord[] {
  return rows
    .filter((row) => row.uid !== null && String(row.uid).length > 0)
    .map((row) => ({
      id: String(row.uid),
      name: (row.name ?? "").trim(),
      count: asNumber(row.total),
    }));
}

/** Distinct senders in the stored history, most frequent first — the speaker filter's options. */
export function searchSpeakers(accountId: string, conversationKey: string | null, limit = 200): SpeakerRecord[] {
  const query = speakerQuery(accountId, conversationKey, limit);
  const statement = getDatabase().prepare(query.sql);
  statement.setReadBigInts(true);
  return toSpeakerRecords(statement.all(...query.bindings) as unknown as RawSpeakerRow[]);
}

export async function searchSpeakersAsync(accountId: string, conversationKey: string | null, limit = 200): Promise<SpeakerRecord[]> {
  const query = speakerQuery(accountId, conversationKey, limit);
  const pending = searchFileDatabase(query);
  if (pending) {
    return toSpeakerRecords((await pending) as unknown as RawSpeakerRow[]);
  }
  const statement = getDatabase().prepare(query.sql);
  statement.setReadBigInts(true);
  return toSpeakerRecords(statement.all(...query.bindings) as unknown as RawSpeakerRow[]);
}
