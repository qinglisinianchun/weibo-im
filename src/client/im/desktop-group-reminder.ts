import type { DesktopGroupReminder } from "@/types/im";

function key(accountId: string, groupId: string) {
  return "weibo-im:desktop-group-reminder:" + JSON.stringify([accountId, groupId]);
}

export function readDesktopReminder(accountId: string, groupId: string): DesktopGroupReminder | undefined {
  try {
    const raw = localStorage.getItem(key(accountId, groupId));
    if (!raw) return;
    const value = JSON.parse(raw);
    if (value && ["enabled", "mentions", "redPackets", "airborne"].every(k => typeof value[k] === "boolean") &&
      Array.isArray(value.keywords) && value.keywords.every((w: unknown) => typeof w === "string" && w.trim()) &&
      Array.isArray(value.members) && value.members.every((m: DesktopGroupReminder["members"][number]) =>
        m && typeof m.id === "string" && typeof m.name === "string")) return value;
  } catch { /* Storage can be unavailable in a non-desktop session. */ }
}

export function writeDesktopReminder(accountId: string, groupId: string, rule: DesktopGroupReminder) {
  localStorage.setItem(key(accountId, groupId), JSON.stringify(rule));
}
