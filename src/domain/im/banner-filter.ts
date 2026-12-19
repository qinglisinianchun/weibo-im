import { recallTombstoneText } from "./message-kind";
import type { WeiboMessage } from "@/types/im";

export const bannerCategories = {
  safety: ["321/101", "群反诈提醒"],
  badge: ["321/101", "群标识获得或蝉联"],
  first: ["321/101", "今日首个发言"],
  level: ["321/101", "群等级提升"],
  achievement: ["321/101", "成就解锁"],
  receipt: ["321/101", "红包领取结果"],
  luck: ["321/101", "红包最佳手气"],
  join: ["322/101", "成员加入"],
  approved: ["322/101", "审核通过入群"],
  invite: ["320/101", "邀请入群"],
  admin: ["337/101", "任命管理员"],
  guidelines: ["100/101", "群公共空间规则"],
} as const;

export interface BannerClass {
  key: string;
  code: string;
  label: string;
  kind: "known" | "template" | "number";
}
export interface BannerFilter {
  enabled: boolean;
  keys: string[];
}
export interface BannerExample extends BannerClass { examples: string[] }
export const emptyBannerFilter: BannerFilter = { enabled: false, keys: [] };

export function knownBanner(id: keyof typeof bannerCategories): BannerClass {
  const [code, label] = bannerCategories[id];
  return { key: "known:" + id, kind: "known", code, label };
}

type BannerEnvelope = Pick<WeiboMessage, "type" | "sub_type" | "media_type" | "recall_status" | "text" | "content" | "is_redenvelope">;

export function protectedBanner(message: BannerEnvelope): boolean {
  // All three intact packet notices in the test group also carry recall_status=1.
  const packetNotice = message.type === 321 && message.sub_type === 101 && message.media_type === 13 && message.is_redenvelope === 1;
  return message.type === 344 || !!recallTombstoneText(message) || (message.recall_status === 1 && !packetNotice);
}

export function filterableBanner(message: WeiboMessage): BannerClass | undefined {
  if (!message.banner || message.kind === "recalled" || message.isRecalled || protectedBanner(message)) return;
  return message.banner;
}

export function hidesBanner(filter: BannerFilter | undefined, message: WeiboMessage): boolean {
  if (!filter?.enabled || !filter.keys.length) return false;
  if (message.type === 344 || message.isRecalled || message.kind === "recalled") return false;
  if (message.summaryOnly) return true;
  const banner = filterableBanner(message);
  return !!banner && filter.keys.includes(banner.key);
}

/** A hidden summary needs full history before the pane can temporarily reveal it. */
export function canRevealMessage(filter: BannerFilter | undefined, message: WeiboMessage): boolean {
  return !message.summaryOnly || !hidesBanner(filter, message);
}
