import type { GroupNotice } from "@/types/im";

/** The Android client associates significant_msgs with their message by mid. The numeric
 * category in a notification setting belongs to a different protocol field. */
export function readGroupNotices(input: unknown, source: "history" | "contacts", groupId: string) {
  const notices: Record<string, GroupNotice> = {};
  if (!Array.isArray(input)) return notices;
  for (const entry of input) {
    if (!entry || (source === "contacts" && entry.type !== "groupchat")) continue;
    if (entry.gid != null && String(entry.gid) !== groupId) continue;
    if (typeof entry.mid === "number" && !Number.isSafeInteger(entry.mid)) continue;
    const mid = String(entry.mid ?? "");
    if (!/^[1-9]\d*$/.test(mid) || typeof entry.title !== "string") continue;
    const rawTitle: string = entry.title;
    const title = rawTitle.trim().replace(/^(?:\[(.+)\]|【(.+)】|［(.+)］)$/, (_, a, b, c) => a || b || c);
    if (title === "特别提醒" || title === "红包通知" || title === "空降通知") notices[mid] = title;
  }
  return notices;
}

export function nativeAirborneNotice(message: { subtype?: unknown; group_chat_message_type?: unknown }): GroupNotice | undefined {
  return message.subtype === 9 && Number(message.group_chat_message_type) !== 348 ? "空降通知" : undefined;
}
