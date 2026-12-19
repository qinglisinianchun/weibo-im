import type { DatabaseSync } from "node:sqlite";
import { quoteSourceId, type RawWeiboMsg } from "@/server/weibo/normalize";

/** A relation-only observation cannot create a displayable row or prove timeline coverage. */
export function rememberQuoteSource(db: DatabaseSync, account: string, key: string, id: string, source: string) {
  const row = db.prepare("update messages set quote_source_id=coalesce(quote_source_id,?) where account_id=? and conversation_key=? and message_id=?")
    .run(source, account, key, id);
  if (!row.changes) {
    db.prepare("insert or ignore into pending_quote_sources(account_id,conversation_key,message_id,source_id) values(?,?,?,?)")
      .run(account, key, id, source);
  }
}

export function migrateQuoteSources(db: DatabaseSync) {
  db.exec(`create table if not exists pending_quote_sources (
    account_id text not null, conversation_key text not null, message_id text not null, source_id text not null,
    primary key(account_id, conversation_key, message_id)
  );
  create trigger if not exists consume_pending_quote after insert on messages
  when exists (select 1 from pending_quote_sources where account_id=new.account_id
    and conversation_key=new.conversation_key and message_id=new.message_id)
  begin
    update messages set quote_source_id=(select source_id from pending_quote_sources where
      account_id=new.account_id and conversation_key=new.conversation_key and message_id=new.message_id)
      where account_id=new.account_id and conversation_key=new.conversation_key and message_id=new.message_id;
    delete from pending_quote_sources where account_id=new.account_id and conversation_key=new.conversation_key
      and message_id=new.message_id;
  end;`);
  // Earlier versions projected some relations at read time only. Capture them before a
  // sparse refresh overwrites the remaining protocol evidence.
  const old = db.prepare(`select account_id, conversation_key, message_id, raw_json, original_json from messages
    where quote_source_id is null and (instr(raw_json,'source_') or instr(original_json,'source_'))`);
  for (const row of old.iterate()) {
    for (const raw of [row.original_json, row.raw_json]) {
      const source = typeof raw === "string" && parseSource(raw);
      if (source) {
        rememberQuoteSource(db, String(row.account_id), String(row.conversation_key), String(row.message_id), source);
        break;
      }
    }
  }
  const contacts = db.prepare("select account_id,conversation_key,last_message_id,raw_json from contacts where last_message_id is not null and json_valid(raw_json) and instr(raw_json,'source_')");
  for (const row of contacts.iterate()) {
    const message: RawWeiboMsg | undefined = JSON.parse(String(row.raw_json))?.message;
    const source = message && quoteSourceId(message);
    if (source && String(message.id ?? message.mid) === row.last_message_id) {
      rememberQuoteSource(db, String(row.account_id), String(row.conversation_key), String(row.last_message_id), source);
    }
  }
}

function parseSource(raw: string) {
  try { return quoteSourceId(JSON.parse(raw) ?? {}); }
  catch { return undefined; }
}
