import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookupQuote } from "@/server/im/quote-lookup";
import { resetStoreForTests } from "@/server/store/db";
import { storeGlobals } from "@/server/store/globals";
import { storedMessage, upsertMessages } from "@/server/store/messages";
import { closeSearchWorker } from "@/server/store/search-worker";
import type { RawWeiboMsg } from "@/server/weibo/normalize";

const session = { accountId: "uid:987", cookie: "mock", ownUserId: "987" };
const key = "group:30";
const text = "The mountain railway reopens next Thursday";
const quote = (body: string, reply: string, name = "Alex") =>
  `「@${name}:${body}」\n- - - - - - - - - - - - - - -\n${reply}`;
const row = (n: number, content: string, name = "Alex") => ({
  id: String(BigInt("9007199254740992") + BigInt(n)), gid: "30", time: 1700000000 + n,
  content, from_user: { screen_name: name }, media_type: 0,
});
const original = row(80, text);
const response = row(90, quote(text, "Thanks"), "Kai");

function upstream(history: RawWeiboMsg[], detail: RawWeiboMsg | null = response) {
  const calls = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/query_message.json")) return Response.json({ message: detail });
    const cursor = BigInt(url.searchParams.get("max_mid")!);
    return Response.json({ messages: history.filter(m => BigInt(m.id!) <= cursor)
      .sort((a,b) => (BigInt(a.id!) > BigInt(b.id!) ? -1 : 1))
      .slice(0, Number(url.searchParams.get("count"))) });
  });
  vi.stubGlobal("fetch", calls);
  return calls;
}

function lookup(upstream = true, resolveReply = true) {
  return lookupQuote(session, key, response.id, upstream, resolveReply, new AbortController().signal);
}

function seed(account: string, group: string, n: number, summaryOnly = false) {
  const m = row(n, text);
  upsertMessages(account, group, [{ messageId: m.id, ord: BigInt(m.id), time: m.time,
    rawJson: JSON.stringify(m), bodyText: text, imageUrl: null, isRecalled: false }], 1, summaryOnly);
}

beforeEach(() => resetStoreForTests());
afterEach(async () => {
  await closeSearchWorker();
  resetStoreForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("group excerpt recovery", () => {
  const bare = (body: string, reply: string) => quote(body, reply).replace("「@Alex:", "「");

  it.each(["@Alex thanks", "@Sam: thanks", "Thanks"])("ignores freely chosen mentions in %s", async words => {
    const reply = { ...response, content: bare(text, words), from_uid: "42" };
    upstream([original, reply], reply);
    expect(await lookup()).toMatchObject({ inferredSourceId: original.id });
    upstream([original, row(81, text, "Sam"), reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it.each([":", ": ", "：", "： "])("uses only the signed excerpt with separator %s", async separator => {
    const reply = row(90, bare("@Alex" + separator + text, "@Sky: thanks"), "Kai");
    const nested = row(80, quote("First", text, "Sky"));
    upstream([row(70, text, "Sky"), nested, reply], reply);
    const result = await lookup();
    expect(result.inferredSourceId).toBe(nested.id);
    expect(result.messages[0].quote).toEqual({ sender: "Alex", text });
    upstream([row(70, text), nested, reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("counts all complete spellings once per message, preserving meaningful spaces", async () => {
    const reply = row(90, quote(" " + text, "Thanks"));
    upstream([row(82, text.replace(" ", "  ")), reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
    upstream([row(81, " " + text), reply], reply);
    expect(await lookup()).toMatchObject({ inferredSourceId: row(81, "").id });
    upstream([original, row(81, " " + text), reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("matches a reply's own complete words across senders and rejects mixed-form duplicates", async () => {
    const reply = row(90, bare(text, "@Someone else"));
    const nested = row(80, quote(quote("First", "Second"), text), "Sam");
    upstream([nested, reply], reply);
    expect(await lookup()).toMatchObject({ inferredSourceId: nested.id });
    upstream([row(70, text), nested, reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
    upstream([row(70, quote("Other", text)), nested, reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("does not match a suffix, an inner quote, or a conflicting expanded chain", async () => {
    const reply = row(90, bare(text, "Thanks"));
    upstream([row(75, "prefix " + text), row(80, quote(text, "different")), reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
    const expanded = row(90, bare(quote("Other", text), "Thanks"));
    upstream([original, row(80, quote("First", text)), expanded], expanded);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  describe("nested replies across history and single-message detail", () => {
    const words = "@Sam  [good] The crossing is open";
    const middle = "@Lee which crossing?";
    const whole = bare(bare("North", middle), words);
    const partial = bare(middle, words);
    const parent = row(80, whole);
    const answer = "@Rae I'll check";

    it.each([
      [whole, words], [words, whole], [partial, partial], [whole, partial], [partial, words],
    ])("allows older context to be omitted (%#)", async (historyText, detailText) => {
      const history = row(90, bare(historyText, answer), "Kai");
      const detail = { ...history, content: bare(detailText, answer) };
      upstream([parent, history], detail);
      const result = await lookup();
      expect(result.inferredSourceId).toBe(parent.id);
      expect(result.messages[0].quote).toEqual({ sender: "", text: words });
      expect(storedMessage(session.accountId, key, history.id)?.quoteSourceId).toBeNull();
    });

    it("matches the retained parent and its own author when only one ancestor survives", async () => {
      const reply = row(90, quote(partial, answer), "Kai");
      upstream([row(71, whole, "Rae"), row(72, bare("South", words)), parent, reply], reply);
      expect(await lookup()).toMatchObject({ inferredSourceId: parent.id });
    });

    it("counts two parents with the same surviving chain as ambiguous", async () => {
      const reply = row(90, quote(partial, answer), "Kai");
      upstream([row(71, bare(bare("South", middle), words)), parent, reply], reply);
      expect(await lookup()).not.toHaveProperty("inferredSourceId");
    });

    it.each([
      bare(whole, "Different reply"),
      bare(whole.replace("  ", " "), answer),
      bare(whole.replace("North", "South"), answer),
      bare(partial.replace(middle, "Which route?"), answer),
      bare(words + "…", answer),
    ])("rejects conflicting reply text or any shared ancestor (%#)", async content => {
      const history = row(90, bare(whole, answer), "Kai");
      upstream([parent, history], { ...history, content });
      expect(await lookup()).not.toHaveProperty("inferredSourceId");
    });

    it("does not lose the deepest constraint when detail supplies only the direct quote", async () => {
      const history = row(90, bare(whole, answer), "Kai");
      upstream([row(74, whole.replace("North", "South")), history], { ...history, content: bare(words, answer) });
      expect(await lookup()).not.toHaveProperty("inferredSourceId");
    });

    it("checks nested labels even if only one endpoint provides them", async () => {
      const history = row(90, bare(quote(middle, words, "Lee"), answer), "Kai");
      const other = row(80, quote(middle, words, "Sky"));
      upstream([other, history], { ...history, content: bare(words, answer) });
      expect(await lookup()).not.toHaveProperty("inferredSourceId");
      upstream([other, history], { ...history, content: bare(other.content, answer) });
      expect(await lookup()).not.toHaveProperty("inferredSourceId");
    });
  });

  it("uses the entire expanded quote while measuring only the immediate parent's own words", async () => {
    const nested = quote(quote("First question", "Second question", "Lee"), text, "Kai");
    const reply = { ...response, content: quote(nested, "Thanks") };
    upstream([row(70, text), row(80, nested), reply], reply);
    const result = await lookup();
    expect(result).toMatchObject({ inferredSourceId: original.id });
    expect(result.messages.map(m => m.id)).toEqual([reply.id, original.id]);
    expect(result.messages[0].quote).toEqual({ sender: "Alex", text });
    expect(storedMessage(session.accountId, key, response.id)?.quoteSourceId).toBeNull();
  });

  it("checks earlier disconnected local duplicates, but isolates account, group and later rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "excerpt-db-"));
    try {
      vi.stubEnv("WEIBO_IM_DB", join(dir, "test.sqlite"));
      resetStoreForTests();
      seed("uid:999", key, 14);
      seed(session.accountId, "group:31", 15);
      seed(session.accountId, key, 110);
      upstream([original, response, row(70, text, "Kai")]);
      expect(await lookup()).toMatchObject({ inferredSourceId: original.id });
      resetStoreForTests();
      expect(await lookup(false)).not.toHaveProperty("inferredSourceId");
      expect(storedMessage(session.accountId, key, response.id)?.quoteSourceId).toBeNull();
      seed(session.accountId, key, 10);
      expect(await lookup()).not.toHaveProperty("inferredSourceId");
    } finally {
      await closeSearchWorker();
      // Reset reopens the configured database before the outer afterEach can run.
      vi.unstubAllEnvs();
      resetStoreForTests();
      expect(storeGlobals().dbPath).toBe(":memory:");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("loads another page even when a first-page match exists: duplicate=%s", async duplicate => {
    const history = Array.from({ length: 89 }, (_, i) => row(i + 1, "filler"));
    history[43] = row(44, text);
    if (duplicate) history[79] = original;
    const calls = upstream([...history, response]);
    const result = await lookup();
    if (duplicate) expect(result).not.toHaveProperty("inferredSourceId");
    else expect(result).toMatchObject({ inferredSourceId: row(44, text).id });
    expect(calls.mock.calls.length).toBeGreaterThan(2);
  });

  it.each([
    { total: 160, duplicate: true, found: false },
    { total: 160, duplicate: false, found: true },
    { total: 300, duplicate: false, found: true },
    { total: 300, duplicate: true, found: false },
  ])("continues beyond four pages and refuses hidden duplicates: %j", async ({ total, duplicate, found }) => {
    const history = Array.from({ length: total }, (_, i) => row(i + 1, "filler"));
    if (duplicate) history[11] = row(12, text);
    const near = row(total - 13, text);
    history[total - 14] = near;
    const reply = row(total + 1, quote(text, "Thanks"), "Kai");
    const calls = upstream([...history, reply], reply);
    const result = await lookupQuote(session, key, reply.id, true, true, new AbortController().signal);
    if (found) expect(result).toMatchObject({ inferredSourceId: near.id });
    else expect(result).not.toHaveProperty("inferredSourceId");
    if (total === 300) expect(calls.mock.calls.length).toBeGreaterThan(6);
    if (duplicate) expect(storedMessage(session.accountId, key, history[11].id)).toBeDefined();
  });

  it("can prove 90 days relative to an old reply without reading to the beginning of a busy archive", async () => {
    const history = Array.from({ length: 300 }, (_, i) => row(i + 1, "filler"));
    const reply = row(301, quote(text, "Thanks"), "Kai");
    history[298] = row(299, text);
    for (const item of history.slice(0, 292)) item.time -= 91 * 86400;
    const calls = upstream([...history, reply], reply);
    expect(await lookupQuote(session, key, reply.id, true, true, new AbortController().signal))
      .toMatchObject({ inferredSourceId: history[298].id });
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it.each(["好的", "哈哈", "123", quote(text, "OK")])("accepts a unique complete text regardless of length: %s", async content => {
    const reply = row(90, quote(content, "Thanks"));
    upstream([{ ...row(80, content), time: reply.time - 65 * 86400 }, reply], reply);
    expect(await lookup()).toMatchObject({ inferredSourceId: original.id });
    upstream([row(70, content), row(80, content), reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it.each(["[图片]", "图片", "视频", "文件", "链接", "微博", text + "…", "https://example.com/a/very/long/document"])("rejects weak evidence %s", async body => {
    const reply = row(90, quote(body, "Thanks"));
    upstream([row(80, body), reply], reply);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it.each([{ from_user: { screen_name: "Sam" } }, { from_user: undefined }, { sender_screen_name: "Lee" }, { time: undefined }, { media_type: 1 },
    { content: text + "!" }, { time: response.time + 1 },
    { type: 344, recall_status: 1 }, { type: 3 }])("rejects an ineligible parent %j", async change => {
    upstream([{ ...original, ...change }, response]);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("does not promote a summary or guess around a missing exact target", async () => {
    seed(session.accountId, key, 80, true);
    upstream([response]);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
    const calls = upstream([original, { ...response, source_msg_id: "55" }]);
    const exact = await lookup();
    expect(exact.messages.find(m => m.id === response.id)?.quote?.id).toBe("55");
    expect(exact).not.toHaveProperty("inferredSourceId");
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("prefers a detail ID over matching text without replacing the history row", async () => {
    upstream([original, response], { ...response, from_user: undefined, source_msg_id: "56" });
    const result = await lookup();
    expect(result).not.toHaveProperty("inferredSourceId");
    expect(result.messages.find(m => m.id === response.id)).toMatchObject({
      sender_screen_name: "Kai", quote: { id: "56" },
    });
    expect(storedMessage(session.accountId, key, response.id)?.quoteSourceId).toBe("56");
  });

  it("never uses another group's detail or resolves a target as another reply", async () => {
    const calls = upstream([original, response], { ...response, gid: "999", source_msg_id: "56" });
    expect(await lookup(true, false)).not.toHaveProperty("inferredSourceId");
    expect(calls).toHaveBeenCalledTimes(1);
    await expect(lookup()).rejects.toThrow("Unexpected group message identity");
    expect(storedMessage(session.accountId, key, response.id)?.quoteSourceId).toBeNull();
  });
});

describe("long excerpts across days", () => {
  const body = "By early spring the southern footpath will reopen and cyclists can cross the river at the wooden bridge.";
  const uid = "9007199254740995";
  const parent = { ...row(10, body), from_uid: uid, time: response.time - 15 * 86400 };
  const earlier = { ...row(9, "First announcement"), time: parent.time - 2 * 86400 };
  const reply = { ...row(90, quote(body, "Any news?").replace("「@Alex:", "「")), from_uid: uid };
  const detail = { ...reply, from_user: undefined };

  it("allows a different author for a bare quote without persisting the inference", async () => {
    const another = { ...reply, id: row(44, "").id, from_uid: "99", time: reply.time - 40 };
    upstream([earlier, parent, another, reply], detail);
    const result = await lookup();
    expect(result).toMatchObject({ inferredSourceId: parent.id });
    expect(result.messages[0].quote).toEqual({ sender: "", text: body });
    expect(storedMessage(session.accountId, key, reply.id)?.quoteSourceId).toBeNull();
    upstream([earlier, parent, another], another);
    const other = await lookupQuote(session, key, another.id, true, true, new AbortController().signal);
    expect(other).toMatchObject({ inferredSourceId: parent.id });
  });

  it.each([
    { sender_id: "99" },
    { from_user: { id: "99", screen_name: "Alex" } }, { media_type: 1 },
  ])("rejects conflicting or unusable source evidence %j", async change => {
    upstream([earlier, { ...parent, ...change }, reply], detail);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("requires the reply history and detail to agree on the author", async () => {
    upstream([earlier, parent, { ...reply, from_uid: "99" }], detail);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
    upstream([earlier, parent, reply], { ...detail, sender_id: "99" });
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("rejects a duplicate from another author when the excerpt does not name anyone", async () => {
    upstream([earlier, parent, { ...row(20, body, "Sky"), from_uid: "22" }, reply], detail);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("allows a unique short unattributed quote", async () => {
    const short = { ...reply, content: reply.content.replace(body, text) };
    upstream([{ ...parent, time: reply.time - 60, content: text }, short], short);
    expect(await lookup()).toMatchObject({ inferredSourceId: parent.id });
  });

  it("respects a named author even when the sender's UID would match", async () => {
    const named = { ...reply, content: quote(body, "Any news?", "Sky") };
    upstream([earlier, parent, named], named);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });

  it("uses complete local coverage beyond 90 days without requesting older pages", async () => {
    const distant = { ...parent, time: reply.time - 180 * 86400 };
    const calls = upstream([distant, reply], detail);
    const { mergeRange } = await import("@/server/store/ranges");
    mergeRange(session.accountId, key, { minOrd: BigInt(parent.id), maxOrd: BigInt(reply.id), reachedStart: true });
    expect(await lookup()).toMatchObject({ inferredSourceId: parent.id });
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it.each([90, 91])("applies the inclusive reply-relative cutoff to a partial archive: %i days", async days => {
    const raw = { ...parent, time: reply.time - days * 86400 };
    const calls = upstream([{ ...earlier, time: reply.time - 92 * 86400 }, raw, reply], detail);
    const result = await lookup();
    if (days === 90) expect(result).toMatchObject({ inferredSourceId: parent.id });
    else expect(result).not.toHaveProperty("inferredSourceId");
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("does not count a newly fetched short final page as already-complete local history", async () => {
    const recent = Array.from({ length: 19 }, (_, i) => row(i + 20, "recent"));
    const distant = { ...parent, time: reply.time - 180 * 86400 };
    const calls = upstream([distant, ...recent, reply], detail);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("stops on cancellation before requesting another page", async () => {
    const abort = new AbortController();
    const calls = upstream(Array.from({ length: 89 }, (_, i) => row(i + 1, "filler")).concat(response));
    const result = lookupQuote(session, key, response.id, true, true, abort.signal);
    await vi.waitFor(() => expect(calls.mock.calls.length).toBeGreaterThanOrEqual(3));
    abort.abort();
    await expect(result).rejects.toThrow();
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("does not bridge an unloaded interval to a disconnected older match", async () => {
    upsertMessages(session.accountId, key, [{ messageId: parent.id, ord: BigInt(parent.id),
      bodyText: body, rawJson: JSON.stringify(parent), time: parent.time, isRecalled: false, imageUrl: null }], 1);
    upstream([reply], detail);
    expect(await lookup()).not.toHaveProperty("inferredSourceId");
  });
});
