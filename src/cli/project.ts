import { getContactConversationKey } from "@/domain/im/conversation";
import {
  getMessageId,
  getMessageSenderId,
  getMessageSenderName,
  getMessageTimestamp,
  isMessageRecalled,
  resolveImageUrl,
} from "@/domain/im/message";
import type { WeiboContact, WeiboMessage } from "@/types/im";
import { toIsoTimestamp } from "./format";

/**
 * The CLI publishes a flat projection instead of the raw upstream records: the raw shape
 * carries avatar URLs, protocol flags and nested duplicates that an agent has to guess at.
 * Field names here are the CLI's own contract.
 */
export interface CliMessage {
  id: string;
  time: number;
  timeIso: string | null;
  sender: string;
  senderId: string | null;
  isSelf: boolean;
  text: string;
  recalled: boolean;
  imageUrl: string | null;
}

export interface CliContact {
  key: string;
  kind: "group" | "dm";
  id: string;
  name: string;
  unread: number;
  muted: boolean;
  mention: boolean;
  pinned: boolean;
  lastMessage: CliMessage | null;
}

export function projectMessage(message: WeiboMessage): CliMessage {
  const timestamp = getMessageTimestamp(message);
  return {
    id: getMessageId(message),
    time: timestamp,
    timeIso: toIsoTimestamp(timestamp),
    sender: getMessageSenderName(message),
    senderId: getMessageSenderId(message),
    isSelf: Boolean(message.isSelf),
    text: message.text ?? message.content ?? "",
    recalled: isMessageRecalled(message),
    imageUrl: resolveImageUrl(message) ?? null,
  };
}

export function projectContact(contact: WeiboContact): CliContact {
  const isGroup = contact.user.type === 2;
  const lastMessage = contact.message ? projectMessage(contact.message) : null;
  return {
    key: getContactConversationKey(contact),
    kind: isGroup ? "group" : "dm",
    id: String(contact.user.id),
    name: contact.user.name || contact.user.screen_name || "",
    unread: contact.unread_count || 0,
    muted: contact.isMuted ?? contact.user.remindSetting === 1,
    mention: Boolean(contact.hasMention),
    pinned: Boolean(contact.is_top),
    lastMessage: lastMessage !== null && lastMessage.id.length > 0 ? lastMessage : null,
  };
}
