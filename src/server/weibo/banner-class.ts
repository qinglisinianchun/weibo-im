import { createHash } from "node:crypto";
import { knownBanner, protectedBanner, type BannerClass, type bannerCategories } from "@/domain/im/banner-filter";
import type { RawWeiboMsg } from "./normalize";

type Category = keyof typeof bannerCategories;
const templates = new Map<string, Category>([
  ["涉及资金问题请务必提高警惕，谨防诈骗。{{cases.DATA}}", "safety"],
  ["恭喜{{nick.DATA}}今日获得“{{title.DATA}}”标识", "badge"],
  ["恭喜{{nick.DATA}}获得“{{title.DATA}}”标识", "badge"],
  ["恭喜{{nick.DATA}}今日蝉联“{{title.DATA}}”标识", "badge"],
  ["恭喜{{nick.DATA}}本期获得“{{title.DATA}}”标识", "badge"],
  ["快来第一个发言，争夺今日的“{{title.DATA}}”标识", "first"],
  ["今日第一个发言，恭喜你获得“{{title.DATA}}”标识", "first"],
  ["恭喜 {{user.DATA}} 升级至{{level.DATA}}", "level"],
  ["恭喜 {{user.DATA}} 首位升级至{{level.DATA}}", "level"],
  ["恭喜你升级至{{level.DATA}}", "level"],
  ["恭喜你解锁“{{rank.DATA}}”成就", "achievement"],
  ["{{nick.DATA}} 是本轮最佳手气", "luck"],
  ["你是本轮最佳手气，土豪快去{{title.DATA}}", "luck"],
  ["你领取了{{nick.DATA}}的{{title.DATA}}", "receipt"],
  ["你领取了{{nick.DATA}}的{{title.DATA}}，红包已领完", "receipt"],
  ["{{operator.DATA}} 同意 {{join.DATA}} 加入群", "approved"],
  ["{{name.DATA}} 加入了群", "join"],
  ["{{invite.DATA}} 邀请 {{userA.DATA}}、{{userB.DATA}} 加入了群", "invite"],
  ["{{owner.DATA}} 将 {{admin.DATA}} 设为管理员", "admin"],
  ["尊敬的用户，群聊是网络公共空间。您发布的内容须遵守相关法律法规和社区规则，请严格遵守相关规定，共建文明网络空间。{{link.DATA}}", "guidelines"],
]);

function parameters(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// Sort object keys and represent array elements by their distinct shapes. A nickname, URL,
// amount or number of repeated elements must never become part of a persisted rule identity.
function shape(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(["array", [...new Set(value.map(shape))].sort()]);
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;
  return JSON.stringify(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => [k, shape(v)]));
}

export function classifyBanner(raw: RawWeiboMsg): BannerClass | undefined {
  if (raw.sub_type !== 101 || !Number.isInteger(raw.type) || protectedBanner(raw)) return;
  const code = String(raw.type) + "/" + raw.sub_type;
  const template = raw.template ?? raw.content_template;
  if (typeof template === "string" && template.length) {
    const data = parameters(raw.data ?? raw.content_data);
    const category = templates.get(template);
    if (category && data) {
      const known = knownBanner(category);
      const fields = [...new Set(Array.from(template.matchAll(/\{\{(\w+)\.DATA\}\}/g), match => match[1]))].sort();
      if (known.code === code && JSON.stringify(fields) === JSON.stringify(Object.keys(data).sort())) return known;
    }
    const signature = createHash("sha256").update(JSON.stringify([template, shape(data)])).digest("hex");
    return { key: "template:" + code + ":" + signature, kind: "template", code, label: "未识别模板" };
  }
  return { key: "number:" + code, kind: "number", code, label: "未识别横幅" };
}
