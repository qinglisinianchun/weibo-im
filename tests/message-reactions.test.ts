import { describe, expect, it } from "vitest";
import { mergeMessages } from "@/domain/im/message";
import { getWeiboEmotionUrl } from "@/domain/im/weibo-emotions";
import { normalizeMessage } from "@/server/weibo/normalize";
import { validateImageUrl } from "@/server/image-proxy/validator";

describe("Weibo reactions", () => {
  it("keeps valid aggregate counts in order, including unknown and selected reactions", () => {
    const message = normalizeMessage({ id: "123", attitude_info: { attitudes: [
      { name: "good", count: 2, selected: 1 },
      { name: "New reaction", count: 1 },
      { name: "Removed", count: 0 }, { name: "", count: 1 },
      { name: "Invalid", count: 1.5 }, null,
    ] } });
    expect(message.reactions).toEqual([
      { name: "good", count: 2, selected: true }, { name: "New reaction", count: 1 },
    ]);
  });

  it("clears the last reaction when the next same-ID snapshot omits attitude_info", () => {
    const record = { id: "123", time: 1 };
    const first = normalizeMessage({ ...record, attitude_info: { attitudes: [{ name: "good", count: 1 }] } });
    const next = JSON.parse(JSON.stringify(normalizeMessage(record)));
    expect(mergeMessages([first], [next])[0].reactions).toEqual([]);
  });

  it("accepts only catalogued expression images on the public emotion host", () => {
    const good = getWeiboEmotionUrl("good");
    expect(good).toBe("https://face.t.sinajs.cn/t4/appstyle/expression/ext/normal/7e/201810_good_mobile.png");
    expect(validateImageUrl(good!).category).toBe("public-avatar");
    expect(() => validateImageUrl(good! + "?unexpected")).toThrow();
    expect(() => validateImageUrl(good!.replace("good_mobile.png", "unknown.png"))).toThrow();
    expect(getWeiboEmotionUrl("constructor")).toBeUndefined();
  });
});
