import { getDatabase } from "./db";

export interface FavoriteRecord {
  conversationKey: string;
  messageId: string;
  conversationName: string;
  senderId: string | null;
  senderName: string;
  text: string;
  /** Normalized `WeiboMessage` captured when the message was favorited. */
  messageJson: string;
  favoritedAt: number;
}

interface RawFavoriteRow {
  conversation_key: string;
  message_id: string;
  conversation_name: string;
  sender_id: string | null;
  sender_name: string;
  text: string;
  message_json: string;
  favorited_at: number | bigint;
}

function toFavoriteRecord(row: RawFavoriteRow): FavoriteRecord {
  return {
    conversationKey: row.conversation_key,
    messageId: row.message_id,
    conversationName: row.conversation_name,
    senderId: row.sender_id,
    senderName: row.sender_name,
    text: row.text,
    messageJson: row.message_json,
    favoritedAt: Number(row.favorited_at),
  };
}

export function listFavorites(accountId: string): FavoriteRecord[] {
  const rows = getDatabase()
    .prepare(
      `select conversation_key, message_id, conversation_name, sender_id, sender_name,
              text, message_json, favorited_at
         from favorites where account_id = ?
         order by favorited_at desc, message_id desc`
    )
    .all(accountId) as unknown as RawFavoriteRow[];
  return rows.map(toFavoriteRecord);
}

export function upsertFavorite(accountId: string, record: FavoriteRecord): void {
  getDatabase()
    .prepare(
      `insert into favorites (
         account_id, conversation_key, message_id, conversation_name, sender_id, sender_name,
         text, message_json, favorited_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (account_id, conversation_key, message_id) do update set
         conversation_name = excluded.conversation_name,
         sender_id = excluded.sender_id,
         sender_name = excluded.sender_name,
         text = excluded.text,
         message_json = excluded.message_json,
         favorited_at = excluded.favorited_at`
    )
    .run(
      accountId,
      record.conversationKey,
      record.messageId,
      record.conversationName,
      record.senderId,
      record.senderName,
      record.text,
      record.messageJson,
      record.favoritedAt
    );
}

export function deleteFavorite(accountId: string, conversationKey: string, messageId: string): boolean {
  const result = getDatabase()
    .prepare("delete from favorites where account_id = ? and conversation_key = ? and message_id = ?")
    .run(accountId, conversationKey, messageId);
  return Number(result.changes) > 0;
}
