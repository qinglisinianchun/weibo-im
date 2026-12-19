import { describe, expect, it } from "vitest";
import { senderProfileUrl, weiboProfileUrl } from "@/domain/im/weibo-profile";
import type { WeiboMessage } from "@/types/im";

describe("Weibo profile links", () => {
  it("builds a canonical profile URL for numeric UIDs only", () => {
    expect(weiboProfileUrl("1176117365")).toBe("https://weibo.com/u/1176117365");
    expect(weiboProfileUrl(1401527553)).toBe("https://weibo.com/u/1401527553");
    expect(weiboProfileUrl(" 1401527553 ")).toBe("https://weibo.com/u/1401527553");
    expect(weiboProfileUrl("")).toBeNull();
    expect(weiboProfileUrl(null)).toBeNull();
    expect(weiboProfileUrl(undefined)).toBeNull();
    expect(weiboProfileUrl("abc")).toBeNull();
    expect(weiboProfileUrl("../evil")).toBeNull();
    expect(weiboProfileUrl("0")).toBeNull();
  });

  it("resolves the sender from group and direct message shapes", () => {
    const group = { id: "1", from_uid: 1176117365 } as WeiboMessage;
    expect(senderProfileUrl(group)).toBe("https://weibo.com/u/1176117365");
    const direct = { id: "2", sender_id: 1401527553 } as WeiboMessage;
    expect(senderProfileUrl(direct)).toBe("https://weibo.com/u/1401527553");
    const nested = { id: "3", from_user: { id: "7900922268" } } as unknown as WeiboMessage;
    expect(senderProfileUrl(nested)).toBe("https://weibo.com/u/7900922268");
    expect(senderProfileUrl({ id: "4" } as WeiboMessage)).toBeNull();
  });
});
