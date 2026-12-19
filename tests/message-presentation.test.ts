import { describe, it, expect } from "vitest";
import {
  buildSearchSnippet,
  formatCoverageTime,
  messageDomId,
  openingUnreadIndex,
  resolveMessageKind,
  splitTextByRanges,
} from "@/components/im/message-presentation";
import { highlightRanges } from "@/domain/im/search";
import type { WeiboMessage } from "@/types/im";

describe("opening unread boundary", () => {
  it("waits for earlier pages and excludes outgoing messages and later arrivals", () => {
    const messages: WeiboMessage[] = [
      { id: "10" }, { id: "11" }, { id: "12", isSelf: true }, { id: "13" }, { id: "14" },
    ];
    expect(openingUnreadIndex(messages.slice(2), "13", 2)).toBe(-1);
    expect(openingUnreadIndex(messages, "13", 2)).toBe(1);
    expect(openingUnreadIndex(messages, "13", 0)).toBe(-1);
  });
});

describe("splitTextByRanges", () => {
  it("alternates plain and highlighted runs and never loses a character", () => {
    const text = "早上发的这三个都不错";
    const runs = splitTextByRanges(text, highlightRanges(text, "三个"));

    expect(runs.map(run => run.text).join("")).toBe(text);
    expect(runs.filter(run => run.highlighted).map(run => run.text)).toEqual(["三个"]);
  });

  it("returns the whole body as one plain run when nothing matched", () => {
    expect(splitTextByRanges("hello", [])).toEqual([{ text: "hello", highlighted: false }]);
  });

  it("clamps ranges that fall outside the text instead of slicing backwards", () => {
    const runs = splitTextByRanges("abc", [
      { start: 1, end: 99 },
      { start: 0, end: 2 },
    ]);

    expect(runs.map(run => run.text).join("")).toBe("abc");
    expect(runs).toEqual([
      { text: "a", highlighted: false },
      { text: "bc", highlighted: true },
    ]);
  });
});

describe("buildSearchSnippet", () => {
  it("keeps a short body intact and leaves its ranges where they were", () => {
    const text = "涉及资金问题请务必提高警惕";
    const ranges = highlightRanges(text, "资金");
    const snippet = buildSearchSnippet(text, ranges);

    expect(snippet.text).toBe(text);
    expect(snippet.ranges).toEqual(ranges);
  });

  it("windows a long body around the first match and rebases the ranges onto the excerpt", () => {
    const text = "x".repeat(300) + "关键词" + "y".repeat(300);
    const ranges = highlightRanges(text, "关键词");
    const snippet = buildSearchSnippet(text, ranges);

    expect(snippet.text.startsWith("…")).toBe(true);
    expect(snippet.text.endsWith("…")).toBe(true);
    expect(snippet.ranges).toHaveLength(1);
    expect(snippet.text.slice(snippet.ranges[0].start, snippet.ranges[0].end)).toBe("关键词");
  });

  it("flattens newlines without shifting the match, because the substitution is length-preserving", () => {
    const text = "第一行\n第二行 关键词";
    const ranges = highlightRanges(text, "关键词");
    const snippet = buildSearchSnippet(text, ranges);

    expect(snippet.text).toBe("第一行 第二行 关键词");
    expect(snippet.text.slice(snippet.ranges[0].start, snippet.ranges[0].end)).toBe("关键词");
  });

  it("still produces an excerpt when there is no match to anchor on", () => {
    expect(buildSearchSnippet("短消息", []).text).toBe("短消息");
    expect(buildSearchSnippet("", []).ranges).toEqual([]);
  });

  it("keeps emoticons whole at both cuts and rebases matches inside their markers", () => {
    const marker = "[/ee8194.png]";
    const text = ("x".repeat(12) + marker + "y".repeat(12) + "hit").padEnd(96, "z") + marker + "x".repeat(100);
    const firstHit = text.indexOf("hit");
    const finalHit = text.lastIndexOf("8194");
    const snippet = buildSearchSnippet(text, [
      { start: firstHit, end: firstHit + 3 }, { start: finalHit, end: finalHit + 4 },
    ]);
    expect(snippet.text.startsWith("…" + marker)).toBe(true);
    expect(snippet.text.endsWith(marker + "…")).toBe(true);
    expect(snippet.ranges.map(r => snippet.text.slice(r.start, r.end))).toEqual(["hit", "8194"]);
  });

  it("keeps a Unicode emoji whole at the excerpt boundary", () => {
    const text = "x".repeat(79) + "🐳" + "x".repeat(10);
    expect(buildSearchSnippet(text, []).text).toBe("x".repeat(79) + "🐳…");
  });
});

describe("formatCoverageTime", () => {
  it("always spells out the year, so the coverage hint cannot be read as 'today'", () => {
    const date = new Date(2025, 7, 19, 14, 20);
    const label = formatCoverageTime(Math.floor(date.getTime() / 1000));

    expect(label).toBe("2025年8月19日 14:20");
  });

  it("reports nothing for a message with no usable timestamp", () => {
    expect(formatCoverageTime(0)).toBe("");
    expect(formatCoverageTime(Number.NaN)).toBe("");
  });
});

describe("resolveMessageKind", () => {
  const message = (extra: Partial<WeiboMessage>): WeiboMessage => ({ id: "1", ...extra });

  it("reads the kind the normalizer already decided", () => {
    expect(resolveMessageKind(message({ kind: "system-notice", text: "提示" }))).toBe("system-notice");
  });

  it("falls back to the classifier for a record that never went through normalization", () => {
    expect(resolveMessageKind(message({ sub_type: 101, text: "涉及资金问题请务必提高警惕" })))
      .toBe("system-notice");
    expect(resolveMessageKind(message({ text: "早上好" }))).toBe("chat");
  });
});

describe("messageDomId", () => {
  it("is stable and distinct from the acceptance suite's test id", () => {
    expect(messageDomId("1001")).toBe("message-row-1001");
  });
});
