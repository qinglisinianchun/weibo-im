import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTimeline } from "@/server/im/timeline";
import { findRangeContaining, mergeRange, resetStoreForTests, upsertMessages } from "@/server/store";

const session = { accountId: "uid:77", cookie: "mock", ownUserId: "77" };
const key = "group:33";
let gap = 0;
const id = (i: number) => String(BigInt("9007199254740993") + BigInt(i * 100 + (i > 100 ? gap : 0)));
const row = (i: number) => ({ id: id(i), gid: "33", time: 1700000000 + i, content: "line " + i });
function seed(first: number, last: number) {
  const raw = Array.from({ length: last - first + 1 }, (_, index) => row(first + index));
  upsertMessages(session.accountId, key, raw.map(message => ({
    messageId: message.id, ord: BigInt(message.id), time: message.time,
    isRecalled: false, imageUrl: null, bodyText: message.content, rawJson: JSON.stringify(message),
  })), 1);
  mergeRange(session.accountId, key, { minOrd: BigInt(id(first)), maxOrd: BigInt(id(last)), reachedStart: first === 1 });
}

function history() {
  const fetch = vi.fn(async (input: string) => {
    const url = new URL(input);
    const max = BigInt(url.searchParams.get("max_mid")!);
    const messages = Array.from({ length: 1200 }, (_, i) => row(1200 - i))
      .filter(m => BigInt(m.id) <= max).slice(0, Number(url.searchParams.get("count")));
    return Response.json({ messages });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const read = (index: number, direction: "older" | "newer" | "around") =>
  readTimeline(session, key, id(index), direction, new AbortController().signal);

beforeEach(() => { gap = 0; resetStoreForTests(); });
afterEach(() => { resetStoreForTests(); vi.unstubAllGlobals(); });

describe("continuous timeline navigation", () => {
  it("seeks both sides with independent 64-bit cursors, without attaching the latest interval", async () => {
    seed(1, 120);
    seed(1180, 1200);
    const fetch = history();
    const middle = await read(61, "around");
    expect(middle?.messages.map(m => m.id)).toEqual(Array.from({ length: 49 }, (_, i) => id(37 + i)));
    expect(middle).toMatchObject({ older: id(37), newer: id(85) });
    expect((await read(37, "older"))?.older).toBe(id(13));
    expect((await read(85, "newer"))?.newer).toBe(id(109));
    expect((await read(13, "older"))?.older).toBeNull();
    expect(await readTimeline({ ...session, accountId: "uid:99" }, key, id(61), "around", new AbortController().signal)).toBeNull();
    expect(await readTimeline(session, "group:34", id(61), "around", new AbortController().signal)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("loads earlier records from the visited interval, not the latest one", async () => {
    seed(61, 90);
    seed(1180, 1200);
    const fetch = history();
    const page = await read(61, "older");
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("max_mid")).toBe(id(61));
    expect(page?.messages.map(m => m.id)).toEqual(Array.from({ length: 25 }, (_, i) => id(37 + i)));
  });

  it("seeks past a large gap without joining disjoint records or scanning the whole history", async () => {
    seed(1, 100);
    seed(1180, 1200);
    const fetch = history();
    const page = await read(100, "around");
    expect(page?.messages.at(25)?.id).toBe(id(101));
    const end = page!.messages.length - 25 + 100;
    expect(end).toBeGreaterThan(100);
    expect(page?.newer).toBe(id(end));
    const more = await read(end, "newer");
    expect(more?.messages[1].id).toBe(id(end + 1));
    expect(more?.messages.at(-1)?.id).toBe(id(end + 24));
    expect(findRangeContaining(session.accountId, key, BigInt(id(100)))?.maxOrd).toBeLessThan(BigInt(id(1180)));
    expect(fetch.mock.calls.length).toBeLessThan(10);
  });

  it.each([0, 1000000])("joins a real edge on the first request across an ID gap of %i", async distance => {
    gap = distance;
    seed(1, 100);
    seed(249, 270);
    history();
    const result = await read(100, "newer");
    expect(result?.messages[1].id).toBe(id(101));
    expect(result?.newer).toBe(id(124));
  });

  it("keeps cached neighbors at the older edge offline and sorts display independently of cursors", async () => {
    seed(50, 52);
    const changed = { ...row(51), time: row(52).time + 1 };
    upsertMessages(session.accountId, key, [{ messageId: id(51), ord: BigInt(id(51)), time: changed.time,
      isRecalled: false, imageUrl: null, bodyText: changed.content, rawJson: JSON.stringify(changed) }], 2);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const page = await read(50, "around");
    expect(page?.messages.map(m => m.id)).toEqual([id(50), id(52), id(51)]);
    expect(page?.older).toBe(id(50));
    await expect(read(50, "older")).rejects.toThrow();
  });

  it("does not claim continuity across an offline gap", async () => {
    seed(1, 50);
    seed(800, 830);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const page = await read(50, "around");
    expect(page?.messages.at(-1)?.id).toBe(id(50));
    expect(page?.newer).toBe(id(50));
    await expect(read(50, "newer")).rejects.toThrow();
  });
});
