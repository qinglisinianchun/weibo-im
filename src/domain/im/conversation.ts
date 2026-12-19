import type { ConversationKey } from "@/types/api";
import type { WeiboContact, WeiboMessage, IMFilterType } from "@/types/im";
import { parseMessageContent } from "./message-content";
import { getRecallNotice, VIDEO_MEDIA_TYPE } from "./message";
import { areStructurallyEqual } from "./structural-equality";

export function makeConversationKey(isGroup: boolean, id: string | number): ConversationKey {
  return isGroup ? `group:${id}` : `dm:${id}`;
}

export function parseConversationKey(conversationKey: string): { isGroup: boolean; id: string } {
  const parts = conversationKey.split(":");
  const isGroup = parts[0] === "group";
  const id = parts.slice(1).join(":");
  return { isGroup, id };
}

export function getContactConversationKey(contact: WeiboContact): ConversationKey {
  const isGroup = contact.user.type === 2;
  return makeConversationKey(isGroup, contact.user.id);
}

/** The inbox also contains virtual folders. Only people and groups have message histories. */
export function isArchivableContactType(type: number | undefined): boolean {
  return type === undefined || type === 1 || type === 2;
}

export function getConversationTestId(isGroup: boolean, id: string | number): string {
  return isGroup ? ("conversation-group-" + String(id)) : ("conversation-dm-" + String(id));
}

export function getConversationPreview(message?: WeiboMessage): string {
  const notice = message && getRecallNotice(message);
  if (notice) return notice;
  const text = (message?.text || message?.content || "").trim();
  if (message?.media_type === VIDEO_MEDIA_TYPE && !text) return "分享视频";
  if (!message?.url_objects?.length || (text && !/^(?:https?:\/\/)?t\.cn\/[a-z\d]+$/i.test(text))) {
    return text;
  }
  const card = parseMessageContent(message).find(segment => segment.kind === "link-card");
  const title = card?.title.trim();
  return title && !/^(?:https?:\/\/|t\.cn\/)\S+$/i.test(title) ? title : "发来了一条链接消息";
}

/**
 * Reuse contacts whose serializable content did not change across a refresh.
 *
 * HTTP necessarily creates fresh objects. Preserving the old objects (and the whole array when
 * order and content are unchanged) gives React subscribers a reliable no-op signal, while a real
 * change still replaces only the affected row.
 */
export function reconcileContacts(
  existingContacts: WeiboContact[],
  incomingContacts: WeiboContact[]
): WeiboContact[] {
  const existingByKey = new Map(
    existingContacts.map(contact => [getContactConversationKey(contact), contact])
  );
  let changed = existingContacts.length !== incomingContacts.length;

  const reconciled = incomingContacts.map((incoming, index) => {
    const existing = existingByKey.get(getContactConversationKey(incoming));
    if (existing && areStructurallyEqual(existing, incoming)) {
      if (existingContacts[index] !== existing) {
        changed = true;
      }
      return existing;
    }
    changed = true;
    return incoming;
  });

  return changed ? reconciled : existingContacts;
}

export function filterContacts(
  contacts: WeiboContact[],
  filter: IMFilterType,
  searchQuery: string
): WeiboContact[] {
  const trimmedQuery = searchQuery.trim().toLowerCase();

  return contacts.filter((contact) => {
    if (trimmedQuery.length > 0) {
      const contactName = (contact.user.name || contact.user.screen_name || "").toLowerCase();
      const messageText = contact.message && !getRecallNotice(contact.message)
        ? (contact.message.text || contact.message.content || "").toLowerCase() : "";
      const matchesName = contactName.includes(trimmedQuery);
      const matchesMessage = messageText.includes(trimmedQuery) ||
        getConversationPreview(contact.message).toLowerCase().includes(trimmedQuery);
      if (!matchesName && !matchesMessage) {
        return false;
      }
    }

    if (filter === "unread") {
      return (contact.unread_count || 0) > 0 || Boolean(contact.hasMention);
    }
    if (filter === "group") {
      return contact.user.type === 2;
    }
    if (filter === "dm") {
      return contact.user.type === 1 || contact.user.type === undefined;
    }
    return true;
  });
}
