import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/weibo/group-notifications/route";

const panelUrl = "http://localhost/api/weibo/group-notifications?accountId=uid:101&id=77";

function save(expectedSetting: string, setting: string) {
  return POST(new NextRequest(panelUrl, {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ accountId: "uid:101", id: "77", expectedSetting, setting }),
  }));
}

function mockWeibo(groupSettings: (string | undefined)[], profile: Record<string, unknown> = {}) {
  const writes: string[] = [];
  let reads = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/ajax/profile/info") {
      return Response.json({ ok: 1, data: { user: { idstr: "101", ...profile } } });
    }
    if (pathname === "/webim/query_group.json") {
      const setting = groupSettings[reads++];
      return Response.json({ id: "77", user_custom_msg_setting: setting });
    }
    if (pathname === "/webim/groupchat/update_user_settings.json" && init?.method === "POST") {
      writes.push(new URLSearchParams(String(init.body)).get("user_custom_msg_setting") ?? "");
      return Response.json({ result: true });
    }
    throw new Error("Unexpected test request " + pathname);
  });
  return writes;
}

describe("group notification synchronization", () => {
  beforeEach(() => {
    vi.stubEnv("WEIBO_COOKIE", "test-session");
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("rejects a stale editor without writing over a phone change", async () => {
    const writes = mockWeibo(["5"]);
    expect((await save("5,6", "1")).status).toBe(409);
    expect(writes).toEqual([]);
  });

  it("accepts reordered tokens during both the conflict check and read-back", async () => {
    const writes = mockWeibo(["9,5", "9,6"]);
    const result = await save("5,9", "6,9");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ setting: "9,6" });
    expect(writes).toEqual(["6,9"]);
  });

  it("rejects the removal of an unsupported token while editing custom types", async () => {
    const writes = mockWeibo(["9,5"]);
    expect((await save("9,5", "6")).status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("requires an actual setting in the read-back to confirm all notifications", async () => {
    const writes = mockWeibo(["6", undefined]);
    const response = await save("6", "0");
    expect(response.status).toBe(502);
    expect(writes).toEqual(["0"]);
  });

  it("accepts the explicitly empty value used by Weibo for all notifications", async () => {
    const writes = mockWeibo(["6", ""]);
    expect((await save("6", "0")).status).toBe(200);
    expect(writes).toEqual(["0"]);
  });

  it.each([
    { profile: { mbtype: 0, mbrank: 0 }, limit: 1 },
    { profile: { mbtype: 2, mbrank: 7 }, limit: 1 },
    { profile: { mbtype: 11, mbrank: 1 }, limit: 5 },
    { profile: { mbrank: 7, svip: 1 }, limit: null },
    { profile: { idstr: "202", mbtype: 11 }, limit: null },
  ])("reports the account's reference entitlement from $profile", async ({ profile, limit }) => {
    mockWeibo(["6"], profile);
    const response = await GET(new NextRequest(panelUrl));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ setting: "6", keywordLimit: limit });
  });
});
