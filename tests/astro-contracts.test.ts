import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as contactsRoute } from "@/app/api/weibo/contacts/route";
import { GET as messagesRoute } from "@/app/api/weibo/messages/route";
import { GET as pollRoute } from "@/app/api/weibo/poll/route";
import { POST as readRoute } from "@/app/api/weibo/read/route";
import { GET as imageRoute } from "@/app/api/avatar/route";
import * as transport from "@/client/im/transport";
import { resetStoreForTests } from "@/server/store";
import { settleBackfillsForTests } from "@/server/im/read-through";

const upstreamOk = { status: "ok", fetchedAt: 1700000000 };

beforeEach(() => {
  // Each case starts from an empty store, so "nothing locally" is what the failure rules see.
  resetStoreForTests();
  vi.stubEnv("WEIBO_COOKIE", "synthetic-session-only");
  vi.stubEnv("WEIBO_SESSION_FILE", "/nonexistent-test-session.json");
});
afterEach(async () => {
  await settleBackfillsForTests();
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("Astro protocol acceptance", () => {
  it("rejects missing payload arrays instead of treating protocol errors as empty data", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ result: true })));
    expect((await contactsRoute()).status).toBe(502);
    expect((await messagesRoute(new NextRequest("http://localhost/api/weibo/messages?id=101&isGroup=true"))).status).toBe(502);
    expect((await pollRoute(new NextRequest("http://localhost/api/weibo/poll?activeId=101&isGroup=true"))).status).toBe(502);
  });

  it("rejects foreign group provenance", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ messages: [{ id: "123", gid: "202", time: 10 }] })));
    const response = await messagesRoute(new NextRequest("http://localhost/api/weibo/messages?id=101&isGroup=true"));
    expect(response.status).toBe(502);
  });

  it("keeps raw pagination cursor when all visible messages are filtered", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ messages: [
      { id: "11", type: 12, content: "粉丝群通知", time: 10 },
      { id: "22", type: 12, content: "粉丝群通知", time: 20 },
    ] })));
    const response = await messagesRoute(new NextRequest("http://localhost/api/weibo/messages?id=101&isGroup=true&count=2"));
    const payload = await response.json();
    expect(payload.messages).toEqual([]);
    expect(payload.hasMore).toBe(true);
    expect(payload.nextCursor).toBe("11");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("poll includes older recall updates instead of filtering by latest second", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ messages: [
      { id: "11", time: 10, recall_status: 1, content: "撤回" },
      { id: "22", time: 20, content: "最新" },
    ] })));
    const response = await pollRoute(new NextRequest("http://localhost/api/weibo/poll?activeId=101&isGroup=true&sinceTime=20"));
    const payload = await response.json();
    expect(payload.newMessages.map((message: { id: string }) => message.id)).toEqual(["11", "22"]);
    expect(payload.newMessages[0].isRecalled).toBe(true);
  });

  it("does not forward upstream secret-bearing error text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ error: "SUBP=sensitive-token; SID=private-value", error_code: 99 })));
    const response = await contactsRoute();
    const body = await response.text();
    expect(response.status).toBe(502);
    expect(body).not.toContain("sensitive-token");
    expect(body).not.toContain("private-value");
  });

  it("rejects non-JSON read mutations before upstream calls and no longer inspects Origin (ADR-0003 D2)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const text = new NextRequest("http://localhost/api/weibo/read", { method: "POST", headers: {
      "content-type": "text/plain",
    }, body: JSON.stringify({ accountId: "uid:9001", id: "101", isGroup: true }) });
    expect((await readRoute(text)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async () => Response.json({ result: true }));
    const foreign = new NextRequest("http://localhost/api/weibo/read", { method: "POST", headers: {
      "content-type": "application/json", origin: "https://attacker.example",
    }, body: JSON.stringify({ accountId: "uid:9001", id: "101", isGroup: true }) });
    const response = await readRoute(foreign);
    expect(response.status).toBe(200);
    expect((await response.json()).ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never forwards cookies to public image CDN and rejects redirects", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("image", { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await imageRoute(new NextRequest("http://localhost/api/avatar?url=" + encodeURIComponent("https://wx1.sinaimg.cn/astro-unique-test.png")));
    expect(response.status).toBe(200);
    expect(fetchMock.mock.calls[0][1].headers.Cookie).toBeUndefined();
    fetchMock.mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }));
    expect((await imageRoute(new NextRequest("http://localhost/api/avatar?url=" + encodeURIComponent("https://upload.api.weibo.com/2/mss/msget?fid=123")))).status).toBe(502);
  });

  it("follows a shared image to the CDN it redirects to, and drops the cookie on the way", async () => {
    // `msget` answers with a 302 to the public copy rather than with bytes; refusing every
    // redirect meant no shared image ever loaded (S-45).
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, {
        status: 302, headers: { location: "https://wx2.sinaimg.cn/large/shared-unique-test.jpg" },
      }))
      .mockResolvedValueOnce(new Response("image", { headers: { "content-type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("WEIBO_COOKIE", "SUB=redirect-contract-cookie");

    const response = await imageRoute(new NextRequest(
      "http://localhost/api/avatar?url=" + encodeURIComponent("https://upload.api.weibo.com/2/mss/msget?fid=abc")
    ));

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The authenticated hop carries the session; the public CDN hop must not.
    expect(fetchMock.mock.calls[0][0]).toContain("upload.api.weibo.com");
    expect(fetchMock.mock.calls[0][1].headers.Cookie).toBe("SUB=redirect-contract-cookie");
    expect(fetchMock.mock.calls[1][0]).toContain("wx2.sinaimg.cn");
    expect(fetchMock.mock.calls[1][1].headers.Cookie).toBeUndefined();
  });

  it("stops rather than chasing a redirect loop", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "https://upload.api.weibo.com/2/mss/msget?fid=loop" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("WEIBO_COOKIE", "SUB=loop-contract-cookie");

    const response = await imageRoute(new NextRequest(
      "http://localhost/api/avatar?url=" + encodeURIComponent("https://upload.api.weibo.com/2/mss/msget?fid=loop")
    ));
    expect(response.status).toBe(502);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
  });
});

describe("Astro client envelope acceptance", () => {
  it("rejects missing identity and invalid successful payload shapes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ ok: true, upstream: upstreamOk, contacts: [] })));
    await expect(transport.fetchContacts()).rejects.toThrow();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ ok: true, upstream: upstreamOk, accountId: "test", conversationKey: "group:101" })));
    await expect(transport.fetchMessages({ id: "101", isGroup: true, expectedAccountId: "test" })).rejects.toThrow();
  });

  it("rejects a read-through payload that omits the ok or upstream fields", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({
      accountId: "test", contacts: [], upstream: upstreamOk,
    })));
    await expect(transport.fetchContacts({ expectedAccountId: "test" })).rejects.toThrow();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({
      ok: true, accountId: "test", contacts: [],
    })));
    await expect(transport.fetchContacts({ expectedAccountId: "test" })).rejects.toThrow();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({
      ok: true, accountId: "test", conversationKey: "group:101", messages: [], hasMore: false,
      nextCursor: null, upstream: { status: "offline", fetchedAt: null },
    })));
    await expect(transport.fetchMessages({ id: "101", isGroup: true, expectedAccountId: "test" })).rejects.toThrow();
  });

  it("surfaces an unreachable upstream as a successful read", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({
      ok: true, accountId: "test", conversationKey: "group:101",
      messages: [{ id: "11", time: 10, content: "本地历史" }], hasMore: false, nextCursor: "11",
      upstream: { status: "unreachable", fetchedAt: 1700000000, error: { code: "SESSION_EXPIRED", message: "expired" } },
    })));
    const result = await transport.fetchMessages({ id: "101", isGroup: true, expectedAccountId: "test" });
    expect(result.upstream.status).toBe("unreachable");
    expect(result.upstream.error?.code).toBe("SESSION_EXPIRED");
    expect(result.messages).toHaveLength(1);
  });

  it("binds the read request to the account that opened the conversation", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toEqual({ accountId: "test", id: "101", isGroup: true });
      return Response.json({ ok: true, accountId: "test", conversationKey: "group:101" });
    }));
    await transport.postRead({ id: "101", isGroup: true, expectedAccountId: "test" });
  });

  it("rejects wrong account and wrong conversation, including read acknowledgements", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ ok: true, accountId: "other", conversationKey: "group:101" })));
    await expect(transport.postRead({ id: "101", isGroup: true, expectedAccountId: "test" })).rejects.toThrow();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ ok: true, accountId: "test", conversationKey: "group:202" })));
    await expect(transport.postRead({ id: "101", isGroup: true, expectedAccountId: "test" })).rejects.toThrow();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ ok: true })));
    await expect(transport.postRead({ id: "101", isGroup: true, expectedAccountId: "test" })).rejects.toThrow();
  });
});
