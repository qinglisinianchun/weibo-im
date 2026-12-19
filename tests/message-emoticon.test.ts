import { describe, expect, it } from "vitest";
import { parseMessageTextRuns } from "@/domain/im/emoticon";
import { buildMessageBody, messageBodyPlainText } from "@/domain/im/message-body";

describe("Weibo message emoticons", () => {
  it("maps the reported upstream marker to the same expression asset as official IM", () => {
    const body = "合成消息前文[/ee809b.png]   @全体成员";

    expect(buildMessageBody({ content: body })).toEqual([
      {
        kind: "text",
        text: body,
        runs: [
          { kind: "text", text: "合成消息前文" },
          {
            kind: "emoticon",
            marker: "[/ee809b.png]",
            url: "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/ee809b.png",
          },
          { kind: "text", text: "   @全体成员" },
        ],
      },
    ]);
  });

  it("preserves mixed text, newlines and multiple emoticons in source order", () => {
    expect(parseMessageTextRuns("第一行[/abc123.png]\n[/DEF456.png]结尾")).toEqual([
      { kind: "text", text: "第一行" },
      {
        kind: "emoticon",
        marker: "[/abc123.png]",
        url: "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/abc123.png",
      },
      { kind: "text", text: "\n" },
      {
        kind: "emoticon",
        marker: "[/DEF456.png]",
        url: "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/DEF456.png",
      },
      { kind: "text", text: "结尾" },
    ]);
  });

  it("leaves unknown or malformed marker spellings as readable text", () => {
    for (const body of [
      "未知[/not_an_asset.png]标记",
      "未知[/abc123.gif]标记",
      "未知[abc123.png]标记",
      "未知[/abc-123.png]标记",
    ]) {
      expect(parseMessageTextRuns(body)).toEqual([{ kind: "text", text: body }]);
      expect(buildMessageBody({ content: body })).toEqual([{ kind: "text", text: body }]);
    }
  });

  it("keeps the original body readable for search and previews", () => {
    const body = "前文[/ee809b.png]后文";
    expect(messageBodyPlainText(buildMessageBody({ content: body }))).toBe(body);
  });

  it("links nicknames and web URLs while preserving punctuation, email and group-wide mentions", () => {
    const body = "mail@example.org 回复@小明-123：见\nhttps://example.org/a_(b)，@所有人";
    expect(parseMessageTextRuns(body)).toEqual([
      { kind: "text", text: "mail@example.org 回复" },
      { kind: "link", text: "@小明-123", url: "https://weibo.com/n/" + encodeURIComponent("小明-123") },
      { kind: "text", text: "：见\n" },
      { kind: "link", text: "https://example.org/a_(b)", url: "https://example.org/a_(b)" },
      { kind: "text", text: "，@所有人" },
    ]);
  });

  it("resolves catalogued names and keeps unknown bracketed text literal", () => {
    expect(parseMessageTextRuns("[太开心][example-missing-token]")).toEqual([
      { kind: "emoticon", marker: "[太开心]", url: expect.stringMatching(/^https:\/\//) },
      { kind: "text", text: "[example-missing-token]" },
    ]);
  });

  it("uses the longest known speaker before unspaced prose and retains an unknown full handle", () => {
    const text = "@读书小组长看起来你利用Agent。 @Alice22";
    const runs = parseMessageTextRuns(text, ["读书小组长", "读书小组", "Alice"]);
    expect(runs).toEqual([
      { kind: "link", text: "@读书小组长", url: "https://weibo.com/n/" + encodeURIComponent("读书小组长") },
      { kind: "text", text: "看起来你利用Agent。 " },
      { kind: "link", text: "@Alice22", url: "https://weibo.com/n/Alice22" },
    ]);
    expect(messageBodyPlainText(buildMessageBody({ content: text }, ["读书小组长"]))).toBe(text);
  });

  it("does not change attachment or link-card ordering", () => {
    const segments = buildMessageBody({
      content: "前文[/ee809b.png]后文",
      fids: ["fid_picture"],
      url_objects: [{ url_ori: "https://t.cn/example" }],
    });

    expect(segments.map((segment) => segment.kind)).toEqual(["text", "image", "link-card"]);
  });
});
