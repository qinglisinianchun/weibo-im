import type { ConversationKey, FavoriteView } from "@/types/api";
import type { WeiboMessage } from "@/types/im";
import { getMessageBodyText } from "@/domain/im/message-content";
import { getMessageId, getMessageSenderId, getMessageSenderName } from "@/domain/im/message";
import { getDatabase } from "@/server/store/db";
import { deleteFavorite, listFavorites, upsertFavorite, type FavoriteRecord } from "@/server/store/favorites";
import { storedMessage } from "@/server/store/messages";
import { InvalidParamsError } from "@/server/weibo/errors";
import type { ServerSession } from "@/server/weibo/session";
import { visibleMessage } from "./read-through";

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * The conversation title lives in the mirrored contacts snapshot. Fall back to the numeric key so
 * a bookmarked chat that has since dropped out of the contact list still has a readable label.
 */
function conversationDisplayName(accountId: string, conversationKey: string): string {
  const row = getDatabase()
    .prepare("select raw_json from contacts where account_id = ? and conversation_key = ?")
    .get(accountId, conversationKey) as { raw_json?: string } | undefined;
  if (row?.raw_json) {
    try {
      const raw = JSON.parse(row.raw_json) as { user?: { name?: unknown; screen_name?: unknown } };
      const name = raw.user?.name ?? raw.user?.screen_name;
      if (typeof name === "string" && name.trim().length > 0) {
        return name.trim();
      }
    } catch {
      // A malformed mirror row must not block bookmarking.
    }
  }
  const id = conversationKey.slice(conversationKey.indexOf(":") + 1);
  return (conversationKey.startsWith("group:") ? "群聊 " : "私信 ") + id;
}

function snapshotFromMessage(message: WeiboMessage, session: ServerSession): WeiboMessage {
  const id = getMessageId(message);
  const self = message.isSelf ?? getMessageSenderId(message) === session.ownUserId;
  return {
    ...message,
    id: message.id ?? id,
    isSelf: self,
  };
}

function favoriteText(message: WeiboMessage): string {
  const body = getMessageBodyText(message);
  if (body.trim().length > 0) {
    return body;
  }
  return message.content || message.text || "[非文本消息]";
}

function toView(record: FavoriteRecord): FavoriteView {
  let message: WeiboMessage;
  try {
    message = JSON.parse(record.messageJson) as WeiboMessage;
  } catch {
    message = {
      id: record.messageId,
      content: record.text,
      sender_screen_name: record.senderName,
      isSelf: false,
    };
  }
  return {
    conversationKey: record.conversationKey as ConversationKey,
    messageId: record.messageId,
    conversationName: record.conversationName,
    senderName: record.senderName,
    text: record.text,
    favoritedAt: record.favoritedAt,
    message,
  };
}

export function listFavoriteViews(session: ServerSession): FavoriteView[] {
  return listFavorites(session.accountId).map(toView);
}

/**
 * Capture the current reading of a stored message. A message handed in by the client is only a
 * fallback for rows the store has not seen (a summary-only contact entry).
 */
export function addFavoriteView(
  session: ServerSession,
  conversationKey: ConversationKey,
  messageId: string,
  clientMessage?: WeiboMessage | null
): FavoriteView {
  let message: WeiboMessage | null = null;
  const row = storedMessage(session.accountId, conversationKey, messageId);
  if (row) {
    message = visibleMessage(row, session.ownUserId);
  }
  if (!message && clientMessage && getMessageId(clientMessage) === messageId) {
    message = clientMessage;
  }
  if (!message) {
    throw new InvalidParamsError("找不到这条消息的本地记录，无法收藏");
  }
  const snapshot = snapshotFromMessage(message, session);
  const record: FavoriteRecord = {
    conversationKey,
    messageId,
    conversationName: conversationDisplayName(session.accountId, conversationKey),
    senderId: getMessageSenderId(snapshot),
    senderName: snapshot.isSelf ? "我" : getMessageSenderName(snapshot) || "群成员",
    text: favoriteText(snapshot),
    messageJson: JSON.stringify(snapshot),
    favoritedAt: nowSeconds(),
  };
  upsertFavorite(session.accountId, record);
  return toView(record);
}

export function removeFavorite(session: ServerSession, conversationKey: ConversationKey, messageId: string): void {
  deleteFavorite(session.accountId, conversationKey, messageId);
}
