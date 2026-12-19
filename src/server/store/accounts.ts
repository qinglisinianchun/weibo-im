import { getDatabase, runInTransaction } from "./db";
import { asBigInt, asNumber } from "./ord";
import { mergeRange } from "./ranges";
import { rememberQuoteSource } from "./migrations/quote-sources";

/**
 * Rows written before accounts were identified by UID are namespaced `cookie:<sha256>`, one
 * namespace per sign-in. The app has a single user, so every such namespace is this account's
 * history; the first session that knows its UID adopts all of them (ADR-0003 §account-identity).
 * A range predicate rather than `like` keeps every probe on the primary-key index.
 */
const COOKIE_NAMESPACES = "account_id >= 'cookie:' and account_id < 'cookie;'";

/**
 * Same-message conflicts keep the most recently seen record, the earliest first sighting, any
 * preserved body or image, and a recall once observed — the invariants `upsertMessages` keeps.
 */
const ADOPT_MESSAGES_SQL = `
insert into messages (
  account_id, conversation_key, message_id, message_ord, time, raw_json,
  preserved_text, preserved_image, is_recalled, first_seen_at, last_seen_at, original_json, quote_source_id
)
select ?, conversation_key, message_id, message_ord, time, raw_json,
  preserved_text, preserved_image, is_recalled, first_seen_at, last_seen_at, original_json, quote_source_id
from messages where ${COOKIE_NAMESPACES}
order by last_seen_at asc
on conflict (account_id, conversation_key, message_id) do update set
  time = case when excluded.last_seen_at >= messages.last_seen_at
    then excluded.time else messages.time end,
  raw_json = case when excluded.last_seen_at >= messages.last_seen_at
    then excluded.raw_json else messages.raw_json end,
  preserved_text = coalesce(messages.preserved_text, excluded.preserved_text),
  quote_source_id = coalesce(messages.quote_source_id, excluded.quote_source_id),
  preserved_image = coalesce(messages.preserved_image, excluded.preserved_image),
  original_json = coalesce(messages.original_json, excluded.original_json, case
    when excluded.is_recalled = 1 and messages.is_recalled = 0 then messages.raw_json
    when messages.is_recalled = 1 and excluded.is_recalled = 0 then excluded.raw_json end),
  is_recalled = max(messages.is_recalled, excluded.is_recalled),
  first_seen_at = min(messages.first_seen_at, excluded.first_seen_at),
  last_seen_at = max(messages.last_seen_at, excluded.last_seen_at)
`;

/** The contact list is a mirror of one upstream snapshot, so only the newest one is kept. */
const ADOPT_CONTACTS_SQL = `
insert into contacts (
  account_id, conversation_key, raw_json, unread_count,
  last_message_id, last_message_ord, updated_at, position
)
select ?, conversation_key, raw_json, unread_count,
  last_message_id, last_message_ord, updated_at, position
from contacts
where account_id = (
  select account_id from contacts where ${COOKIE_NAMESPACES}
  order by updated_at desc limit 1
)
and not exists (select 1 from contacts where account_id = ?)
`;

interface LegacyRangeRecord {
  conversation_key: string;
  min_ord: bigint | number;
  max_ord: bigint | number;
  reached_start: bigint | number;
}

function hasCookieNamespaces(): boolean {
  const database = getDatabase();
  return ["messages", "message_ranges", "contacts", "pending_quote_sources"].some((table) =>
    database.prepare(`select 1 from ${table} where ${COOKIE_NAMESPACES} limit 1`).get() !== undefined
  );
}

/** Idempotent; after adoption only indexed namespace probes remain. */
export function adoptCookieNamespaces(accountId: string): void {
  if (!hasCookieNamespaces()) {
    return;
  }
  runInTransaction(() => {
    const database = getDatabase();
    database.prepare(ADOPT_MESSAGES_SQL).run(accountId);
    for (const row of database.prepare(`select conversation_key,message_id,source_id from pending_quote_sources
      where ${COOKIE_NAMESPACES}`).all()) {
      rememberQuoteSource(database, accountId, String(row.conversation_key), String(row.message_id), String(row.source_id));
    }

    // Each legacy interval was complete for its namespace and the messages are now one set, so
    // overlapping intervals merge; disjoint ones stay apart because the gap between them is unknown.
    const ranges = database.prepare(
      `select conversation_key, min_ord, max_ord, reached_start from message_ranges
       where ${COOKIE_NAMESPACES}`
    );
    ranges.setReadBigInts(true);
    for (const record of ranges.all() as unknown as LegacyRangeRecord[]) {
      mergeRange(accountId, record.conversation_key, {
        minOrd: asBigInt(record.min_ord),
        maxOrd: asBigInt(record.max_ord),
        reachedStart: asNumber(record.reached_start) === 1,
      });
    }

    database.prepare(ADOPT_CONTACTS_SQL).run(accountId, accountId);
    database.prepare(`update backup_download_owners set account_id=? where ${COOKIE_NAMESPACES}`).run(accountId);

    for (const table of ["messages", "message_ranges", "contacts", "pending_quote_sources"]) {
      database.prepare(`delete from ${table} where ${COOKIE_NAMESPACES}`).run();
    }
  });
}
