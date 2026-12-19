import { getMessageSenderId } from "./message";
import type { DesktopGroupReminder, WeiboContact, WeiboMessage } from "@/types/im";

export type GroupMode = "all" | "custom" | "mute";
export type GroupRules = {
  mode: GroupMode;
  special: boolean;
  redPackets: boolean;
  airborne: boolean;
  mentions: boolean;
};

const switches = { "2": "mentions", "4": "airborne", "5": "redPackets", "6": "special" } as const;

export function defaultGroupRules(muted: boolean): GroupRules {
  return { mode: muted ? "mute" : "all", special: true, redPackets: false, airborne: false, mentions: false };
}

export function officialReminderUrl(id: string) {
  const params = new URLSearchParams({ id: "4265682188", page: "pages/significantWordPlus/significantWordPlus", gid: id });
  return "https://m.weibo.cn/c/wbox?" + params;
}

export function availableGroupTypes(validateType: unknown, owner: unknown, affiliation: unknown, ownId: string): string[] {
  const types = ["5", "6"];
  const first = Array.isArray(affiliation) ? affiliation[0] : undefined;
  if (Number(validateType) !== 4 && !first) return types;
  const affiliatedId = String(first?.id ?? "");
  if (String(owner) === ownId || affiliatedId === ownId) types.unshift("2");
  if (affiliatedId !== ownId) types.unshift("4");
  return types;
}

export function knownGroupSetting(setting: string): boolean {
  return ["", "0", "1", "3"].includes(setting) || setting.split(",").some(token => Object.hasOwn(switches, token));
}

export function sameGroupSetting(a: string, b: string): boolean {
  const canonical = (s: string) => [...new Set((s || "0").split(","))].sort().join(",");
  return canonical(a) === canonical(b);
}

export function applyGroupSetting(rules: GroupRules, setting: string): GroupRules {
  if (!setting || setting === "0") return { ...rules, mode: "all" };
  if (setting === "1" || setting === "3" || !knownGroupSetting(setting)) return { ...rules, mode: "mute" };
  const types = new Set(setting.split(","));
  return { ...rules, mode: "custom", mentions: types.has("2"), airborne: types.has("4"),
    redPackets: types.has("5"), special: types.has("6") };
}

export function encodeGroupSetting(rules: GroupRules, original: string, availableTypes: string[]): string {
  if (rules.mode === "all") return "0";
  if (rules.mode === "mute") return original === "3" ? "3" : "1";
  const hidden = original.split(",").filter(token => token && !["0","1","3"].includes(token) && !availableTypes.includes(token));
  const enabled = Object.entries(switches).filter(([token, key]) => availableTypes.includes(token) && rules[key]).map(([token]) => token);
  return [...new Set([...hidden, ...enabled])].sort().join(",") || "1";
}

export function emptyDesktopReminder(): DesktopGroupReminder {
  return { enabled: false, members: [], keywords: [], mentions: false, redPackets: false, airborne: false };
}

export function matchesDesktopReminder(rule: DesktopGroupReminder | undefined, message: WeiboMessage): boolean {
  if (!rule?.enabled || message.isSelf || message.isRecalled || (message.kind && message.kind !== "chat")) return false;
  const sender = getMessageSenderId(message);
  if (!sender) return false;
  const text = (message.content || message.text || "").toLowerCase();
  return rule.members.some(member => member.id === sender) ||
    rule.keywords.some(word => word.length > 0 && text.includes(word.toLowerCase()));
}

export function contactGroupRules(contact: WeiboContact): GroupRules | null {
  if (contact.user.type !== 2) return null;
  const local = contact.desktopReminder;
  if (local) return { mode: local.enabled ? "custom" : "all", special: false, redPackets: local.redPackets, mentions: local.mentions, airborne: local.airborne };
  if (contact.groupNotificationSetting === undefined) return null;
  return applyGroupSetting(defaultGroupRules(false), contact.groupNotificationSetting);
}

export function desktopReminderDraft(contact: WeiboContact): DesktopGroupReminder {
  if (contact.desktopReminder) return contact.desktopReminder;
  const rules = contactGroupRules(contact);
  const muted = rules ? rules.mode !== "all" : !!contact.isMuted;
  return { ...emptyDesktopReminder(), enabled: muted, mentions: muted && (rules?.mode !== "custom" || rules.mentions),
    redPackets: !!rules?.redPackets, airborne: !!rules?.airborne };
}

export function groupException(rules: GroupRules, message: WeiboMessage): "特别提醒" | "红包通知" | "空降通知" | null {
  if (rules.mode !== "custom" || (message.kind && message.kind !== "chat")) return null;
  if (rules.special && message.groupNotice === "特别提醒") return "特别提醒";
  if (rules.airborne && message.groupNotice === "空降通知") return "空降通知";
  if (rules.redPackets && message.groupNotice === "红包通知") return "红包通知";
  if (rules.redPackets && message.url_objects?.some(card => {
    const link = card.object?.object?.url;
    if (!link) return false;
    try {
      const url = new URL(link);
      return ["https:", "http:"].includes(url.protocol) && url.hostname === "hongbao.weibo.com";
    } catch { return false; }
  })) return "红包通知";
  return null;
}
