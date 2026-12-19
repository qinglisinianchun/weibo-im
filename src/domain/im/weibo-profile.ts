import type { WeiboMessage } from "@/types/im";
import { getMessageSenderId } from "./message";

/**
 * Canonical web profile URL for a numeric Weibo UID, or null when there is no usable id
 * (system notices, malformed records). Only digits are accepted so a profile link can never
 * leave weibo.com or smuggle a different path.
 */
export function weiboProfileUrl(userId: string | number | null | undefined): string | null {
  if (userId === null || userId === undefined) return null;
  const id = String(userId).trim();
  if (!/^[1-9]\d{0,19}$/.test(id)) return null;
  return "https://weibo.com/u/" + id;
}

/** The sender's Weibo profile, for opening from their avatar in the chat stream. */
export function senderProfileUrl(message: WeiboMessage): string | null {
  return weiboProfileUrl(getMessageSenderId(message));
}
