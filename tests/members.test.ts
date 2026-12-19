import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as postMemberSync } from "@/app/api/weibo/members/sync/route";
import { GET as getMembers } from "@/app/api/weibo/members/route";
import { GET as getSearch } from "@/app/api/weibo/search/route";
import {
  countMembers,
  getDatabase,
  listMembers,
  messageOrdFromId,
  resetStoreForTests,
  upsertMembers,
  upsertMessages,
  type MessageUpsert,
} from "@/server/store";

const ACCOUNT = "uid:9001";
const GROUP = "group:4242";

function contactRow(conversationKey: string, user: Record<string, unknown>, position: number) {
  getDatabase()
    .prepare(
      `insert into contacts (account_id, conversation_key, raw_json, unread_count, last_message_id, last_message_ord, updated_at, position)
       values (?, ?, ?, 0, null, null, 0, ?)`
    )
    .run(ACCOUNT, conversationKey, JSON.stringify({ user, message: {}, unread_count: 0 }), position);
}

function stored(id: string, body: string, time: number, senderId: number, senderName: string): MessageUpsert {
  return {
    messageId: id,
    ord: messageOrdFromId(id),
    time,
    rawJson: JSON.stringify({
      id, content: body, time, from_uid: senderId,
      from_user: { id: senderId, screen_name: senderName },
    }),
    isRecalled: false,
    bodyText: body,
    imageUrl: null,
  };
}

describe("Member directory store", () => {
  beforeEach(() => resetStoreForTests());
  afterEach(() => resetStoreForTests());

  it("lets rosters overwrite names while message hints only fill empty rows", () => {
    upsertMembers(ACCOUNT, [{ id: "100", name: "旧昵称", avatar: "" }], 1, { fillOnly: true });
    upsertMembers(ACCOUNT, [{ id: "100", name: "新昵称", avatar: "https://avatar" }], 2);
    expect(listMembers(ACCOUNT, "", 10)).toEqual([{ id: "100", name: "新昵称", avatar: "https://avatar" }]);

    upsertMembers(ACCOUNT, [{ id: "100", name: "消息里的旧名", avatar: "https://old" }], 3, { fillOnly: true });
    expect(listMembers(ACCOUNT, "旧名", 10)).toEqual([]);
    expect(listMembers(ACCOUNT, "", 10)[0].name).toBe("新昵称");

    // A blank row can still be filled by a later hint.
    upsertMembers(ACCOUNT, [{ id: "200", name: "", avatar: "" }], 1);
    upsertMembers(ACCOUNT, [{ id: "200", name: "补上的名字", avatar: "" }], 4, { fillOnly: true });
    expect(listMembers(ACCOUNT, "补上", 10)).toEqual([{ id: "200", name: "补上的名字", avatar: "" }]);
  });

  it("matches nickname or UID substrings with prefix matches first", () => {
    upsertMembers(ACCOUNT, [
      { id: "11", name: "小明同学", avatar: "" },
      { id: "12", name: "大明", avatar: "" },
      { id: "13", name: "小红", avatar: "" },
    ], 1);
    // Shorter names first within the same match tier ("大明" before "小明同学").
    expect(listMembers(ACCOUNT, "明", 10).map((m) => m.id)).toEqual(["12", "11"]);
    expect(listMembers(ACCOUNT, "小", 10).map((m) => m.id)).toEqual(["13", "11"]);
    expect(listMembers(ACCOUNT, "13", 10).map((m) => m.id)).toEqual(["13"]);
    expect(countMembers(ACCOUNT)).toBe(3);
  });

  it("matches Han nicknames from pinyin initials typed as Latin letters", () => {
    upsertMembers(ACCOUNT, [
      { id: "301", name: "小大饼", avatar: "" },
      { id: "302", name: "小明", avatar: "" },
      { id: "303", name: "大侠", avatar: "" },
      { id: "304", name: "tombkeeper", avatar: "" },
    ], 1);
    expect(listMembers(ACCOUNT, "xdb", 10).map((m) => m.id)).toEqual(["301"]);
    expect(listMembers(ACCOUNT, "xd", 10).map((m) => m.id)).toEqual(["301"]);
    expect(listMembers(ACCOUNT, "XDB", 10).map((m) => m.id)).toEqual(["301"]);
    expect(listMembers(ACCOUNT, "xm", 10).map((m) => m.id)).toEqual(["302"]);
    expect(listMembers(ACCOUNT, "dx", 10).map((m) => m.id)).toEqual(["303"]);
    expect(listMembers(ACCOUNT, "tomb", 10).map((m) => m.id)).toEqual(["304"]);
    // Literal nickname matches still win over a pinyin hit (shorter nickname first).
    expect(listMembers(ACCOUNT, "小", 10).map((m) => m.id)).toEqual(["302", "301"]);
    expect(listMembers(ACCOUNT, "zzz", 10)).toEqual([]);
  });

  it("serves pinyin-initial matches through the members API", async () => {
    vi.stubEnv("WEIBO_COOKIE", "test-cookie");
    upsertMembers(ACCOUNT, [{ id: "301", name: "小大饼", avatar: "" }], 1);
    const response = await getMembers(new NextRequest("http://localhost/api/weibo/members?q=xdb"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.members).toEqual([{ id: "301", name: "小大饼", avatar: "" }]);
    vi.unstubAllEnvs();
  });
});

describe("Member directory sync and lookup API", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetStoreForTests();
    vi.stubEnv("WEIBO_COOKIE", "test-cookie");
    contactRow(GROUP, { id: 4242, type: 2, name: "测试群" }, 0);
    contactRow("dm:555", { id: 555, type: 1, name: "好友甲", profile_image_url: "https://old-avatar" }, 1);
    upsertMessages(
      ACCOUNT,
      GROUP,
      [stored("3001", "路人发言", 1_700_000_001, 888, "路人丙")],
      1_700_000_002
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
    resetStoreForTests();
    vi.unstubAllEnvs();
  });

  it("fetches the group roster in the background and makes silent members searchable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).toContain("query_group.json");
      return Response.json({
        id: "4242",
        member_count: 3,
        member_infos: [
          { uid: 555, screen_name: "好友甲(新名)", profile_image_url: "https://new-avatar" },
          { uid: 777, screen_name: "潜水员", profile_image_url: "https://diver" },
          { uid: 9001, screen_name: "我自己" },
        ],
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    // The local hints make the chat contact and the speaker searchable (the sync also runs them).
    const before = await (await getMembers(new NextRequest("http://localhost/api/weibo/members"))).json();
    expect(before.members).toEqual([]);

    const syncResponse = await postMemberSync(new NextRequest("http://localhost/api/weibo/members/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "localhost", origin: "http://localhost" },
      body: JSON.stringify({ accountId: ACCOUNT, reason: "login" }),
    }));
    expect(syncResponse.status).toBe(200);
    const syncPayload = await syncResponse.json();
    expect(syncPayload).toMatchObject({ ok: true, accountId: ACCOUNT, started: true, syncing: true });

    // Wait for the background pass to finish.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await (await getMembers(new NextRequest("http://localhost/api/weibo/members?limit=1"))).json();
      if (!status.syncing) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Silent member is now present; the renamed contact was updated by the roster; self is not.
    const after = await (await getMembers(new NextRequest("http://localhost/api/weibo/members"))).json();
    expect(after.syncing).toBe(false);
    expect(after.lastSyncedAt).toEqual(expect.any(Number));
    expect(after.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "777", name: "潜水员" }),
      expect.objectContaining({ id: "555", name: "好友甲(新名)" }),
      expect.objectContaining({ id: "888", name: "路人丙" }),
    ]));
    expect(after.members.some((m: { id: string }) => m.id === "9001")).toBe(false);
    expect(after.members.some((m: { id: string }) => m.id === "4242")).toBe(false);

    const diver = await (await getMembers(new NextRequest("http://localhost/api/weibo/members?q=" + encodeURIComponent("潜水")))).json();
    expect(diver.members).toEqual([expect.objectContaining({ id: "777", name: "潜水员" })]);
    const byUid = await (await getMembers(new NextRequest("http://localhost/api/weibo/members?q=777"))).json();
    expect(byUid.members.map((m: { id: string }) => m.id)).toEqual(["777"]);

    // A second pass within the foreground TTL is skipped.
    const again = await (await postMemberSync(new NextRequest("http://localhost/api/weibo/members/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "localhost", origin: "http://localhost" },
      body: JSON.stringify({ accountId: ACCOUNT, reason: "focus" }),
    }))).json();
    expect(again).toMatchObject({ started: false, syncing: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Search paging with offset", () => {
  beforeEach(() => {
    resetStoreForTests();
    vi.stubEnv("WEIBO_COOKIE", "test-cookie");
    upsertMessages(
      ACCOUNT,
      GROUP,
      [1, 2, 3, 4, 5].map((n) => stored(String(4000 + n), `分页关键词 ${n}`, 1_700_000_000 + n, 555, "好友甲")),
      1_700_000_010
    );
  });
  afterEach(() => {
    resetStoreForTests();
    vi.unstubAllEnvs();
  });

  it("walks newest-first results in stable pages", async () => {
    const first = await (await getSearch(new NextRequest("http://localhost/api/weibo/search?q=" + encodeURIComponent("分页") + "&count=2"))).json();
    expect(first.hits.map((hit: { message: { id: string } }) => hit.message.id)).toEqual(["4005", "4004"]);
    const second = await (await getSearch(new NextRequest("http://localhost/api/weibo/search?q=" + encodeURIComponent("分页") + "&count=2&offset=2"))).json();
    expect(second.hits.map((hit: { message: { id: string } }) => hit.message.id)).toEqual(["4003", "4002"]);
    const third = await (await getSearch(new NextRequest("http://localhost/api/weibo/search?q=" + encodeURIComponent("分页") + "&count=2&offset=4"))).json();
    expect(third.hits.map((hit: { message: { id: string } }) => hit.message.id)).toEqual(["4001"]);

    const bad = await getSearch(new NextRequest("http://localhost/api/weibo/search?q=" + encodeURIComponent("分页") + "&offset=-1"));
    expect(bad.status).toBe(400);
  });
});
