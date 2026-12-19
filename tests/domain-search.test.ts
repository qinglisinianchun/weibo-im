import { describe, it, expect } from "vitest";
import { collectLoadedSpeakers, searchLoadedMessages, highlightRanges } from "@/domain/im/search";
import { PINNED_SPEAKERS, rankSpeakerChoices } from "@/domain/im/pinned-speakers";
import { WeiboMessage } from "@/types/im";
import { getConversationPreview } from "@/domain/im/conversation";

const message = (id: string, text: string, time = 10): WeiboMessage => ({ id, time, text });

describe("In-conversation message search", () => {
  it("uses the withdrawal notice in the visible search and the conversation preview", () => {
    const archived: WeiboMessage = {
      id: "19", type: 344, sub_type: 101, recall_status: 0,
      text: "Archived text", recallNotice: "成员甲 撤回了一条消息",
    };
    expect(getConversationPreview(archived)).toBe(archived.recallNotice);
    expect(searchLoadedMessages([archived], "Archived")).toHaveLength(0);
    expect(searchLoadedMessages([archived], "撤回")).toHaveLength(1);
    const article = {
      id: "20", text: "官方账号分享", recall_status: 1, media_type: 13,
      url_objects: [{ url_ori: "https://weibo.com/example" }],
    };
    expect(getConversationPreview(article)).toBe("官方账号分享");
    expect(searchLoadedMessages([article], "分享")).toHaveLength(1);
  });

  it("returns matches newest first with the index into the searched array", () => {
    const messages = [
      message("1", "deploy the store", 1),
      message("2", "unrelated", 2),
      message("3", "Store is down", 3),
    ];

    const matches = searchLoadedMessages(messages, "store");

    expect(matches.map(match => match.messageId)).toEqual(["3", "1"]);
    expect(matches.map(match => match.index)).toEqual([2, 0]);
  });

  it("matches case-insensitively and reports every occurrence as ranges into the original text", () => {
    const matches = searchLoadedMessages([message("1", "Store the store in a STORE")], "store");

    expect(matches).toHaveLength(1);
    expect(matches[0].ranges).toEqual([
      { start: 0, end: 5 },
      { start: 10, end: 15 },
      { start: 21, end: 26 },
    ]);
    expect("Store the store in a STORE".slice(21, 26)).toBe("STORE");
  });

  it("falls back to content when text is absent and searches CJK bodies", () => {
    const messages: WeiboMessage[] = [
      { id: "1", time: 1, content: "明天上午的发布会改期了" },
      { id: "2", time: 2, text: "", content: "发布流程见文档" },
    ];

    const matches = searchLoadedMessages(messages, "发布");

    expect(matches.map(match => match.messageId)).toEqual(["2", "1"]);
    expect(matches[1].ranges).toEqual([{ start: 5, end: 7 }]);
  });

  it("treats an empty or whitespace-only query as no search at all", () => {
    const messages = [message("1", "anything")];

    expect(searchLoadedMessages(messages, "")).toEqual([]);
    expect(searchLoadedMessages(messages, "   \n\t ")).toEqual([]);
    expect(highlightRanges("anything", "  ")).toEqual([]);
  });

  it("does not overlap ranges for a repeated-character query", () => {
    expect(highlightRanges("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it("keeps highlight offsets aligned for code points that expand when lowercased", () => {
    const text = "İstanbul meeting";

    expect(highlightRanges(text, "meeting")).toEqual([{ start: 9, end: 16 }]);
    expect(text.slice(9, 16)).toBe("meeting");
  });

  it("highlights the same trimmed query the search matched on", () => {
    const messages = [message("1", "release notes")];
    const matches = searchLoadedMessages(messages, "  release ");

    expect(matches[0].ranges).toEqual([{ start: 0, end: 7 }]);
    expect(highlightRanges("release notes", "  release ")).toEqual(matches[0].ranges);
  });

  it("skips messages without a body and returns nothing when no message matches", () => {
    const messages: WeiboMessage[] = [{ id: "1", time: 1 }, message("2", "hello")];

    expect(searchLoadedMessages(messages, "hello").map(match => match.messageId)).toEqual(["2"]);
    expect(searchLoadedMessages(messages, "absent")).toEqual([]);
  });

  it("bounds high-cardinality results to the requested newest-first window", () => {
    const messages = Array.from({ length: 1_000 }, (_, index) =>
      message(String(index), `common term ${index}`, index)
    );

    const matches = searchLoadedMessages(messages, "common", 101);

    expect(matches).toHaveLength(101);
    expect(matches[0]).toMatchObject({ messageId: "999", index: 999 });
    expect(matches.at(-1)).toMatchObject({ messageId: "899", index: 899 });
  });

  it("treats a non-positive result limit as an empty result window", () => {
    expect(searchLoadedMessages([message("1", "match")], "match", 0)).toEqual([]);
  });

  it("restricts matches to one speaker, and lists that speaker's messages with an empty query", () => {
    const messages: WeiboMessage[] = [
      { id: "1", time: 1, content: "甲说：开源工具好", from_uid: 42, from_user: { screen_name: "甲" } } as WeiboMessage,
      { id: "2", time: 2, content: "乙说：开源工具一般", from_uid: 43, from_user: { screen_name: "乙" } } as WeiboMessage,
      { id: "3", time: 3, content: "甲又说了一句", from_uid: 42, from_user: { screen_name: "甲" } } as WeiboMessage,
    ];

    expect(searchLoadedMessages(messages, "开源", undefined, "42").map(match => match.messageId)).toEqual(["1"]);
    expect(searchLoadedMessages(messages, "", undefined, "42").map(match => match.messageId)).toEqual(["3", "1"]);
    expect(searchLoadedMessages(messages, "", undefined, "42")[0].ranges).toEqual([]);
    expect(searchLoadedMessages(messages, "", undefined, null)).toEqual([]);
  });

  it("collects distinct speakers from the loaded window, most frequent first", () => {
    const messages: WeiboMessage[] = [
      { id: "1", time: 1, content: "a", from_uid: 42, from_user: { screen_name: "甲" } } as WeiboMessage,
      { id: "2", time: 2, content: "b", from_uid: 43, from_user: { screen_name: "乙" } } as WeiboMessage,
      { id: "3", time: 3, content: "c", from_uid: 42, from_user: { screen_name: "甲" } } as WeiboMessage,
      { id: "4", time: 4, content: "d" },
    ];

    expect(collectLoadedSpeakers(messages)).toEqual([
      { id: "42", name: "甲", count: 2 },
      { id: "43", name: "乙", count: 1 },
    ]);
  });

  it("pins tombkeeper and t0mbkeeper first, then ranks the rest by loaded-window count", () => {
    expect(PINNED_SPEAKERS.map((speaker) => [speaker.id, speaker.name])).toEqual([
      ["1401527553", "tombkeeper"],
      ["6827625527", "t0mbkeeper"],
    ]);
    // collectLoadedSpeakers already returns count-desc order; the pinned names are appended to it
    // with their own loaded counts and are not repeated in the ranked tail.
    const loaded = [
      { id: "901", name: "发言最多", count: 9 },
      { id: "902", name: "次多", count: 4 },
      { id: "1401527553", name: "tombkeeper", count: 2 },
    ];
    const ranked = rankSpeakerChoices(loaded);
    expect(ranked.map((speaker) => speaker.name)).toEqual([
      "tombkeeper",
      "t0mbkeeper",
      "发言最多",
      "次多",
    ]);
    expect(ranked.map((speaker) => speaker.count)).toEqual([2, 0, 9, 4]);
  });
});
