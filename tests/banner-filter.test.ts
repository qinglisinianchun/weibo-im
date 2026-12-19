import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBannerFilter, filterableBanner, hidesBanner } from "@/domain/im/banner-filter";
import { applyBannerFilters, bannerPanel, saveBannerFilter } from "@/server/im/banner-filter";
import { resetStoreForTests, upsertMessages } from "@/server/store";
import { normalizeMessage } from "@/server/weibo/normalize";
import { fetchBannerHistory } from "@/server/weibo/service";
import type { WeiboContact } from "@/types/im";

vi.mock("@/server/weibo/service", () => ({ fetchBannerHistory: vi.fn() }));
const session = { accountId: "uid:10", ownUserId: "10", cookie: "" };
const banner = { id: "101", type: 321, sub_type: 101, from_uid: 22, template: "{{nick.DATA}} 是本轮最佳手气", data: { nick: { value: "甲" } } };
const rule = { enabled: true, keys: ["known:luck"] };
const contact: WeiboContact = { user: { id: "31", name: "测试", type: 2, verified: false, profile_image_url: "" },
  message: normalizeMessage(banner), unread_count: 1 };

beforeEach(() => { resetStoreForTests(); vi.mocked(fetchBannerHistory).mockReset(); });

describe("群横幅过滤", () => {
  it("keeps intact red packet notices eligible for a confirmed number rule, while protecting recalls", () => {
    const packet = { id: "555", type: 321, sub_type: 101, recall_status: 1, media_type: 13, is_redenvelope: 1 };
    const number = { enabled: true, keys: ["number:321/101"] };
    expect(hidesBanner(number, normalizeMessage(packet))).toBe(true);
    for (const patch of [{ type: 344 }, { is_redenvelope: 0 }, { media_type: 0 }, { content: "甲撤回了一条消息" }]) {
      expect(filterableBanner(normalizeMessage({ ...packet, ...patch }))).toBeUndefined();
    }
    expect(hidesBanner(number, normalizeMessage(banner))).toBe(false);
  });

  it("keeps older examples across pages with equal numeric order and 64-bit IDs", () => {
    const boundary = BigInt("9007199254740993");
    const messages = Array.from({ length: 128 }, (_, i) => {
      const id = String(boundary + BigInt(i));
      return { ...banner, id, content: "手气 " + i };
    });
    messages.push({ ...banner, id: "0" + boundary, template: "另一个模板", content: "跨页示例" });
    upsertMessages(session.accountId, "group:31", messages.map(m => ({
      messageId: m.id, ord: BigInt(m.id), time: 1, rawJson: JSON.stringify(m), isRecalled: false,
      bodyText: m.content, imageUrl: null,
    })), 1);
    const { choices } = bannerPanel(session.accountId, "31");
    expect(choices.find(c => c.kind === "template")?.examples).toEqual(["跨页示例"]);
    expect(choices.find(c => c.key === "known:luck")?.examples).toEqual(["手气 127", "手气 126", "手气 125"]);
  });

  it("filters both personal collection results independently of luck, packet notices and future templates", () => {
    const base = "你领取了{{nick.DATA}}的{{title.DATA}}";
    const receipt = { ...banner, template: base, data: { nick: { value: "甲" }, title: { value: "群红包" } } };
    const receiptRule = { enabled: true, keys: ["known:receipt"] };
    for (const template of [base, base + "，红包已领完"]) {
      const message = normalizeMessage({ ...receipt, template });
      expect(hidesBanner(receiptRule, message)).toBe(true);
      expect(hidesBanner({ enabled: true, keys: ["number:321/101"] }, message)).toBe(false);
    }
    const otherLuck = normalizeMessage({ ...banner, template: "你是本轮最佳手气，土豪快去{{title.DATA}}", data: { title: { value: "发红包" } } });
    expect(hidesBanner(rule, otherLuck)).toBe(true);
    for (const message of [otherLuck, normalizeMessage(banner), normalizeMessage({ ...receipt, template: base + "！" }),
      normalizeMessage({ ...banner, template: undefined, media_type: 13, is_redenvelope: 1 })]) {
      expect(hidesBanner(receiptRule, message)).toBe(false);
    }
  });

  it("uses the complete template and parameter structure without depending on nicknames", () => {
    expect(hidesBanner(rule, normalizeMessage(banner))).toBe(true);
    const first = normalizeMessage({ ...banner, template: "新模板 {{nick.DATA}}" });
    const second = normalizeMessage({ ...banner, template: "新模板 {{nick.DATA}}", data: JSON.stringify({ nick: { value: "乙" } }) });
    const another = normalizeMessage({ ...banner, template: "新模板 {{nick.DATA}}", data: { nick: { value: "乙", scheme: "x" } } });
    const numeric = { enabled: true, keys: ["number:321/101"] };
    expect(first.banner?.key).toEqual(second.banner?.key);
    expect(another.banner?.key).not.toBe(first.banner?.key);
    expect([first, second, normalizeMessage(banner)].some(m => hidesBanner(numeric, m))).toBe(false);
    expect(hidesBanner(numeric, normalizeMessage({ ...banner, template: undefined, data: undefined }))).toBe(true);
    expect(filterableBanner({ ...first, type: 344 })).toBeUndefined();
    expect(filterableBanner({ ...first, isRecalled: true })).toBeUndefined();
    expect(normalizeMessage({ content: "感谢", type: 321 }).banner).toBeUndefined();
  });

  it("limits badges to arrivals since last_read_mid and reuses a verified result across refreshes", async () => {
    saveBannerFilter(session.accountId, "31", rule, emptyBannerFilter);
    vi.mocked(fetchBannerHistory).mockResolvedValue({ messages: [banner], readMid: BigInt(100) });
    const [onlyBanner] = await applyBannerFilters(session, [contact]);
    expect(onlyBanner.unread_count).toBe(0);
    expect(hidesBanner(onlyBanner.bannerFilter, onlyBanner.message)).toBe(true);
    await applyBannerFilters(session, [contact]);
    expect(fetchBannerHistory).toHaveBeenCalledTimes(1);
    const chat = { id: "102", type: 321, content: "正文", from_uid: 22 };
    vi.mocked(fetchBannerHistory).mockResolvedValue({ messages: [{ ...chat, id: "99" }, banner, chat], readMid: BigInt(100) });
    const mixed = { ...contact, unread_count: 2, message: normalizeMessage(chat) };
    expect((await applyBannerFilters(session, [mixed]))[0].unread_count).toBe(1);
    expect(bannerPanel("uid:20", "31").filter).toEqual(emptyBannerFilter);
    expect(bannerPanel(session.accountId, "32").filter).toEqual(emptyBannerFilter);
    saveBannerFilter(session.accountId, "31", { ...rule, enabled: false }, rule);
    expect((await applyBannerFilters(session, [mixed]))[0].unread_count).toBe(2);
  });
});

it("leaves a partial contacts snapshot pending until the same MID appears in group history", async () => {
  saveBannerFilter(session.accountId, "31", rule, emptyBannerFilter);
  const partial = { ...contact, message: { id: banner.id, content: "摘要正文" } };
  vi.mocked(fetchBannerHistory).mockResolvedValue({ messages: [{ ...banner, id: "100" }], readMid: BigInt(100) });
  const [waiting] = await applyBannerFilters(session, [partial]);
  expect(waiting.unread_count).toBe(0);
  expect(waiting.message.summaryOnly).toBe(true);
  expect(hidesBanner(waiting.bannerFilter, waiting.message)).toBe(true);
  vi.mocked(fetchBannerHistory).mockResolvedValue({ messages: [banner], readMid: BigInt(100) });
  const [ready] = await applyBannerFilters(session, [partial]);
  expect(ready.message.summaryOnly).toBeUndefined();
  expect(ready.message.banner?.key).toBe("known:luck");
  expect(ready.unread_count).toBe(0);
});
