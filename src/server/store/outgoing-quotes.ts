import type { DatabaseSync } from "node:sqlite";
import { matchesQuoteSender } from "@/server/weibo/normalize";

// Direct protocol evidence always wins. A send receipt supplies a fallback after this
// particular reply is observed from the signed-in sender in the same account and conversation.
export const verifiedReceiptSource = `(
  select r.source_id from outgoing_quote_receipts r where r.account_id=messages.account_id
    and r.conversation_key=messages.conversation_key and r.message_id=messages.message_id and r.verified=1
 )`;
export const projectedQuoteColumn = `coalesce(messages.quote_source_id, ${verifiedReceiptSource}) as quote_source_id`;

export function migrateOutgoingQuotes(db: DatabaseSync) {
  db.exec(`create table if not exists outgoing_quote_receipts (
    account_id text not null, conversation_key text not null, message_id text not null,
    source_id text not null, sender_id text not null, verified integer not null,
    primary key(account_id, conversation_key, message_id)
  )`);
  const scope = "account_id=new.account_id and conversation_key=new.conversation_key and message_id=new.message_id";
  const senderPaths = `json_each('["$.from_uid","$.sender_id","$.from_user.id","$.sender.id"]') as path`;
  const hintType = "json_type(new.raw_json,path.value)";
  const hintId = "cast(json_extract(new.raw_json,path.value) as text)";
  for (const [name, event] of [["insert", "insert"], ["update", "update of raw_json,quote_source_id"]]) {
    db.exec(`create trigger if not exists verify_quote_receipt_${name} after ${event} on messages
      when exists (select 1 from outgoing_quote_receipts where ${scope})
      begin
        delete from outgoing_quote_receipts where ${scope} and (new.quote_source_id is not null or
          exists (select 1 from ${senderPaths} where ${hintType} is not null
            and (${hintType} not in ('integer','text') or ${hintId} <> sender_id)));
        update outgoing_quote_receipts set verified=1 where ${scope} and verified=0 and
          exists (select 1 from ${senderPaths} where ${hintId}=sender_id);
      end`);
  }
}

export function rememberOutgoingQuote(
  db: DatabaseSync, account: string, key: string, reply: string, source: string, sender: string,
): boolean {
  const scope = [account, key, reply];
  const row = db.prepare(`select raw_json,quote_source_id from messages
    where account_id=? and conversation_key=? and message_id=?`).get(...scope);
  const authorMatches = row && matchesQuoteSender(JSON.parse(String(row.raw_json)), sender);
  if (authorMatches === false) return false;
  const protocolSource = row?.quote_source_id ?? db.prepare(`select source_id from pending_quote_sources
    where account_id=? and conversation_key=? and message_id=?`).get(...scope)?.source_id;
  if (protocolSource != null) return protocolSource === source;
  const receipt = db.prepare(`insert into outgoing_quote_receipts
    (account_id,conversation_key,message_id,source_id,sender_id,verified) values (?,?,?,?,?,?)
    on conflict(account_id,conversation_key,message_id) do nothing`).run(...scope, source, sender, authorMatches ? 1 : 0);
  if (receipt.changes) return true;
  const prior = db.prepare(`select source_id,sender_id from outgoing_quote_receipts
    where account_id=? and conversation_key=? and message_id=?`).get(...scope);
  return prior?.source_id === source && prior.sender_id === sender;
}
