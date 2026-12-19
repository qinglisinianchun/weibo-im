import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as getFavorites, POST as postFavorite } from "@/app/api/weibo/favorites/route";
import { GET as getSearch } from "@/app/api/weibo/search/route";
import { GET as getSpeakers } from "@/app/api/weibo/search/speakers/route";
import { getDatabase, messageOrdFromId, resetStoreForTests, upsertMessages } from "@/server/store";
import type { MessageUpsert } from "@/server/store";

const ACCOUNT = "uid:9001";
const GROUP = "group:7001";
const DM = "dm:8001";

function stored(
  id: string,
  body: string,
  time: number,
  sender: { id: number; name: string } | null
): MessageUpsert {
  const raw = sender
    ? { id, content: body, time, from_uid: sender.id, from_user: { id: sender.id, screen_name: sender.name } }
    : { id, content: body, time, sender_id: 8001, sender_screen_name: "智搜" };
  return {
    messageId: id,
    ord: messageOrdFromId(id),
    time,
    rawJson: JSON.stringify(raw),
    isRecalled: false,
    bodyText: body,
    imageUrl: null,
  };
}

function favoriteRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/weibo/favorites", {
    method: "POST",
    headers: { "Content-Type": "application/json", host: "localhost", origin: "http://localhost" },
    body: JSON.stringify(body),
  });
}

describe("Message favorites", () => {
  beforeEach(() => {
    resetStoreForTests();
    vi.stubEnv("WEIBO_COOKIE", "test-cookie");
    upsertMessages(
      ACCOUNT,
      GROUP,
      [
        stored("1001", "这条讲得真好，收藏一下", 1_700_000_001, { id: 42, name: "群友甲" }),
        stored("1002", "普通消息", 1_700_000_002, { id: 43, name: "群友乙" }),
      ],
      1_700_000_010
    );
  });

  afterEach(() => {
    resetStoreForTests();
    vi.unstubAllEnvs();
  });

  it("bookmarks a stored message with a snapshot of sender, conversation and body", async () => {
    const response = await postFavorite(favoriteRequest({
      accountId: ACCOUNT,
      conversationKey: GROUP,
      messageId: "1001",
      favorite: true,
    }));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({
      ok: true,
      accountId: ACCOUNT,
      conversationKey: GROUP,
      messageId: "1001",
      favorite: true,
    });
    expect(payload.item).toMatchObject({
      messageId: "1001",
      senderName: "群友甲",
      text: "这条讲得真好，收藏一下",
    });
    expect(payload.item.conversationName).toBe("群聊 7001");

    const list = await (await getFavorites()).json();
    expect(list.favorites).toHaveLength(1);
    expect(list.favorites[0]).toMatchObject({ messageId: "1001", text: "这条讲得真好，收藏一下" });
  });

  it("keeps the snapshot readable after the stored message disappears", async () => {
    await postFavorite(favoriteRequest({
      accountId: ACCOUNT, conversationKey: GROUP, messageId: "1001", favorite: true,
    }));
    getDatabase().exec("delete from messages");
    const list = await (await getFavorites()).json();
    expect(list.favorites).toHaveLength(1);
    expect(list.favorites[0].message).toMatchObject({ id: "1001", content: "这条讲得真好，收藏一下" });
  });

  it("removes a bookmark and reports an unbookmarked state", async () => {
    await postFavorite(favoriteRequest({
      accountId: ACCOUNT, conversationKey: GROUP, messageId: "1001", favorite: true,
    }));
    const removed = await (await postFavorite(favoriteRequest({
      accountId: ACCOUNT, conversationKey: GROUP, messageId: "1001", favorite: false,
    }))).json();
    expect(removed).toMatchObject({ ok: true, favorite: false, messageId: "1001" });
    expect((await (await getFavorites()).json()).favorites).toEqual([]);
  });

  it("rejects a favorite for an account that is not the signed-in one", async () => {
    const response = await postFavorite(favoriteRequest({
      accountId: "uid:1", conversationKey: GROUP, messageId: "1001", favorite: true,
    }));
    expect(response.status).toBe(409);
  });

  it("rejects an unknown message with no local record and no fallback snapshot", async () => {
    const response = await postFavorite(favoriteRequest({
      accountId: ACCOUNT, conversationKey: GROUP, messageId: "999999", favorite: true,
    }));
    expect(response.status).toBe(400);
  });
});

describe("Speaker-filtered history search", () => {
  beforeEach(() => {
    resetStoreForTests();
    vi.stubEnv("WEIBO_COOKIE", "test-cookie");
    upsertMessages(
      ACCOUNT,
      DM,
      [stored("2001", "私信里的内容", 1_700_000_101, null)],
      1_700_000_110
    );
    upsertMessages(
      ACCOUNT,
      GROUP,
      [
        stored("2002", "甲说的第一句", 1_700_000_201, { id: 42, name: "群友甲" }),
        stored("2003", "乙说的某句话", 1_700_000_202, { id: 43, name: "群友乙" }),
        stored("2004", "甲说的第二句", 1_700_000_203, { id: 42, name: "群友甲" }),
      ],
      1_700_000_210
    );
  });

  afterEach(() => {
    resetStoreForTests();
    vi.unstubAllEnvs();
  });

  it("lists one speaker's messages when only `sender` is given", async () => {
    const response = await getSearch(new NextRequest("http://localhost/api/weibo/search?sender=42&key=" + encodeURIComponent(GROUP)));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.hits.map((hit: { message: { id: string } }) => hit.message.id)).toEqual(["2004", "2002"]);
    expect(payload.hits[0].conversationKey).toBe(GROUP);
  });

  it("intersects `sender` with the keyword", async () => {
    const response = await getSearch(new NextRequest("http://localhost/api/weibo/search?q=" + encodeURIComponent("某句话") + "&sender=42"));
    const payload = await response.json();
    expect(payload.hits).toEqual([]);
    const second = await getSearch(new NextRequest("http://localhost/api/weibo/search?q=" + encodeURIComponent("第一句") + "&sender=42"));
    expect((await second.json()).hits.map((hit: { message: { id: string } }) => hit.message.id)).toEqual(["2002"]);
  });

  it("filters direct messages by their `sender_id`", async () => {
    // DM row by sender 8001 is filtered; the raw doc uses from_uid in groups and sender_id in DMs.
    const response = await getSearch(new NextRequest("http://localhost/api/weibo/search?sender=8001"));
    const payload = await response.json();
    expect(payload.hits).toHaveLength(1);
    expect(payload.hits[0].conversationKey).toBe(DM);
  });

  it("requires a keyword or a sender", async () => {
    const response = await getSearch(new NextRequest("http://localhost/api/weibo/search"));
    expect(response.status).toBe(400);
  });

  it("reports the speakers of the stored history, most frequent first", async () => {
    const response = await getSpeakers(new NextRequest("http://localhost/api/weibo/search/speakers"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.speakers[0]).toMatchObject({ id: "42", name: "群友甲", count: 2 });
    expect(payload.speakers.map((speaker: { id: string }) => speaker.id)).toEqual(expect.arrayContaining(["42", "43", "8001"]));
  });

  it("scopes speakers to one conversation when `key` is given", async () => {
    const response = await getSpeakers(new NextRequest("http://localhost/api/weibo/search/speakers?key=" + encodeURIComponent(GROUP)));
    const payload = await response.json();
    expect(payload.speakers.map((speaker: { id: string }) => speaker.id).sort()).toEqual(["42", "43"]);
  });
});
