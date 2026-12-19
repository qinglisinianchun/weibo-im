import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as getContacts } from "@/app/api/weibo/contacts/route";
import { fetchContacts } from "@/client/im/transport";
import { GET as getGroupNotifications } from "@/app/api/weibo/group-notifications/route";
import { GET as getMessages } from "@/app/api/weibo/messages/route";
import { GET as getPoll } from "@/app/api/weibo/poll/route";
import { POST as postRead } from "@/app/api/weibo/read/route";
import { GET as getSearch } from "@/app/api/weibo/search/route";
import { GET as getAvatar } from "@/app/api/avatar/route";
import { resetStoreForTests } from "@/server/store";
import { settleBackfillsForTests } from "@/server/im/read-through";

describe("Route Integration Contracts", () => {
  const originalFetch = global.fetch;
  const originalCookie = process.env.WEIBO_COOKIE;

  beforeEach(() => {
    // Routes now read through SQLite: without a rebuild, a TTL-fresh scope from the previous
    // case would answer the next one from the store instead of the mocked upstream.
    resetStoreForTests();
    delete process.env.WEIBO_COOKIE;
    process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
  });

  afterEach(async () => {
    await settleBackfillsForTests();
    global.fetch = originalFetch;
    if (originalCookie !== undefined) {
      process.env.WEIBO_COOKIE = originalCookie;
    } else {
      delete process.env.WEIBO_COOKIE;
    process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
    }
    vi.restoreAllMocks();
  });

  it("loads the group's official receive types without requesting group members", async () => {
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
    vi.stubEnv("WEIBO_COOKIE", "fake-test-only");
    try {
      global.fetch = vi.fn(async input => {
        const url = new URL(String(input));
        if (url.pathname === "/ajax/profile/info") {
          return Response.json({ ok: 1, data: { user: { idstr: "101", mbtype: 0 } } });
        }
        expect(url.pathname).toBe("/webim/query_group.json");
        expect(url.searchParams.get("id")).toBe("123");
        expect([...url.searchParams.keys()].some(key => key.includes("member"))).toBe(false);
        return Response.json({ id: "123", user_custom_msg_setting: "5,6" });
      });
      const request = new NextRequest("http://localhost/api/weibo/group-notifications?accountId=uid:101&id=123");
      const response = await getGroupNotifications(request);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ setting: "5,6", availableTypes: ["5", "6"] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("Missing Cookie Rejection", () => {
    it("rejects contacts request with 401 when cookie is missing", async () => {
      delete process.env.WEIBO_COOKIE;
    process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
      const responseItem = await getContacts();
      expect(responseItem.status).toBe(401);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toBeDefined();
    });

    it("rejects messages request with 401 when cookie is missing", async () => {
      delete process.env.WEIBO_COOKIE;
    process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
      const requestItem = new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true");
      const responseItem = await getMessages(requestItem);
      expect(responseItem.status).toBe(401);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toBeDefined();
    });

    it("rejects poll request with 401 when cookie is missing", async () => {
      delete process.env.WEIBO_COOKIE;
    process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
      const requestItem = new NextRequest("http://localhost:3107/api/weibo/poll?activeId=101&isGroup=true&sinceTime=0");
      const responseItem = await getPoll(requestItem);
      expect(responseItem.status).toBe(401);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
    });

    it("rejects read request with 401 when cookie is missing", async () => {
      delete process.env.WEIBO_COOKIE;
    process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
      const requestItem = new NextRequest("http://localhost:3107/api/weibo/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "uid:9001", id: "101", isGroup: true }),
      });
      const responseItem = await postRead(requestItem);
      expect(responseItem.status).toBe(401);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
    });
  });

  describe("Business Error Rejection on Upstream HTTP 200", () => {
    beforeEach(() => {
      process.env.WEIBO_COOKIE = "fake-test-only";
    });

    it("rejects contacts when upstream returns HTTP 200 with error_code", async () => {
      global.fetch = vi.fn(async () => Response.json({
        error_code: 20003,
        error: "User does not exist",
      }));

      const responseItem = await getContacts();
      expect(responseItem.status).toBeGreaterThanOrEqual(400);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toBeDefined();
    });

    it("rejects messages when upstream returns HTTP 200 with business error", async () => {
      global.fetch = vi.fn(async () => Response.json({
        error_code: 20003,
        error: "Conversation error",
      }));

      const requestItem = new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true");
      const responseItem = await getMessages(requestItem);
      expect(responseItem.status).toBeGreaterThanOrEqual(400);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toBeDefined();
    });

    it("rejects read when upstream returns HTTP 200 with result false", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          result: false,
          error: "Clear unread failed",
        }),
      });

      const requestItem = new NextRequest("http://localhost:3107/api/weibo/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "uid:9001", id: "101", isGroup: true }),
      });
      const responseItem = await postRead(requestItem);
      expect(responseItem.status).toBeGreaterThanOrEqual(400);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
    });
  });

  describe("ID-Specific Responses Without Fallback", () => {
    beforeEach(() => {
      process.env.WEIBO_COOKIE = "fake-test-only";
    });

    it("does not return mock messages for nonexistent conversation id", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: "Not Found",
        json: async () => ({ error: "Not Found" }),
      });

      const requestItem = new NextRequest("http://localhost:3107/api/weibo/messages?id=999999&isGroup=true");
      const responseItem = await getMessages(requestItem);
      expect(responseItem.status).toBeGreaterThanOrEqual(400);
      const payload = await responseItem.json();
      expect(payload.messages).toBeUndefined();
      expect(payload.ok).toBe(false);
    });
  });

  describe("Read-Through Envelope", () => {
    beforeEach(() => {
      process.env.WEIBO_COOKIE = "fake-test-only";
    });

    it.each([
      { name: "empty", types: [] },
      { name: "fully filtered", types: [12, 3, 13] },
    ])("serves the last $name contacts snapshot through an outage", async ({ types }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const upstream = vi.fn()
          .mockResolvedValueOnce(new Response(null, { status: 503 }))
          .mockResolvedValueOnce(Response.json({
            contacts: types.map(type => ({ user: { id: 100 + type, type } })),
          }))
          .mockResolvedValueOnce(new Response(null, { status: 503 }))
          .mockResolvedValueOnce(Response.json({ error_code: 21301, error: "Auth failed" }));
        global.fetch = vi.fn(async input => String(input) === "/api/weibo/contacts" ? getContacts() : upstream());

        await expect(fetchContacts()).rejects.toMatchObject({ status: 502, code: "UPSTREAM_ERROR" });
        const fetchedAt = Math.floor(Date.now() / 1000);
        const success = await fetchContacts();
        expect(success).toMatchObject({ contacts: [], upstream: { status: "ok", fetchedAt } });
        vi.setSystemTime(Date.now() + 2999);
        expect(await fetchContacts()).toEqual(success);
        expect(upstream).toHaveBeenCalledTimes(2);

        vi.setSystemTime(Date.now() + 1);
        for (const code of ["UPSTREAM_ERROR", "SESSION_EXPIRED"]) {
          expect(await fetchContacts()).toMatchObject({
            contacts: [], upstream: { status: "unreachable", fetchedAt, error: { code } },
          });
        }
        expect(upstream).toHaveBeenCalledTimes(4);
        delete process.env.WEIBO_COOKIE;
        await expect(fetchContacts()).rejects.toMatchObject({ status: 401, code: "SESSION_MISSING" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("labels a successful read as reachable and drops the provenance field", async () => {
      global.fetch = vi.fn(async () => Response.json({ messages: [{ id: "4001", text: "读穿消息", time: 1700000400 }] }));

      const requestItem = new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true");
      const responseItem = await getMessages(requestItem);
      const payload = await responseItem.json();

      expect(responseItem.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload).not.toHaveProperty("source");
      expect(payload.upstream.status).toBe("ok");
      expect(typeof payload.upstream.fetchedAt).toBe("number");
      expect(payload.conversationKey).toBe("group:101");
      expect(payload.nextCursor).toBe("4001");
    });

    it("serves local history with an unreachable upstream once rows exist", async () => {
      global.fetch = vi.fn(async () => Response.json({ messages: [{ id: "4101", text: "落库消息", time: 1700000410 }] }));
      await getMessages(new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true"));
      await settleBackfillsForTests();

      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Server Error",
        json: async () => ({}),
      });
      // A cursor below every covered interval, so neither the TTL nor coverage can mask the failure.
      const responseItem = await getMessages(
        new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true&maxMid=4000")
      );
      const payload = await responseItem.json();

      expect(responseItem.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload.upstream.status).toBe("unreachable");
      expect(payload.upstream.error.code).toBe("UPSTREAM_ERROR");
    });

    it("returns local search hits without touching upstream", async () => {
      global.fetch = vi.fn(async () => Response.json({
        messages: [{ id: "4201", text: "可搜索的关键词内容", time: 1700000420 }],
      }));
      await getMessages(new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true"));
      await settleBackfillsForTests();

      const upstreamCallsBeforeSearch = vi.mocked(global.fetch).mock.calls.length;
      const responseItem = await getSearch(
        new NextRequest("http://localhost:3107/api/weibo/search?q=" + encodeURIComponent("关键词"))
      );
      const payload = await responseItem.json();

      expect(responseItem.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload.query).toBe("关键词");
      expect(payload.hits).toHaveLength(1);
      expect(payload.hits[0].conversationKey).toBe("group:101");
      expect(payload.hits[0].message.id).toBe("4201");
      expect(vi.mocked(global.fetch).mock.calls.length).toBe(upstreamCallsBeforeSearch);
    });

    it("rejects a search without a query", async () => {
      const responseItem = await getSearch(new NextRequest("http://localhost:3107/api/weibo/search"));
      expect(responseItem.status).toBe(400);
      const payload = await responseItem.json();
      expect(payload.ok).toBe(false);
      expect(payload.error.code).toBe("INVALID_PARAMS");
    });
  });

  describe("Read Target URL and Form Contract", () => {
    beforeEach(() => {
      process.env.WEIBO_COOKIE = "fake-test-only";
    });

    it.each([undefined, "", "uid:9002", ["uid:9001"]])("requires the current account for reads (%j)", async accountId => {
      global.fetch = vi.fn();
      const response = await postRead(new NextRequest("http://localhost/api/weibo/read", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, id: "101", isGroup: true }),
      }));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: "ACCOUNT_MISMATCH" } });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("checks the session after the read body has arrived", async () => {
      const request = new NextRequest("http://localhost/api/weibo/read", { method: "POST" });
      vi.spyOn(request, "json").mockImplementation(async () => {
        delete process.env.WEIBO_COOKIE;
        return { accountId: "uid:9001", id: "303", isGroup: false };
      });
      global.fetch = vi.fn();
      expect((await postRead(request)).status).toBe(401);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("sends correct clear_unread target URL and parameters for group chat", async () => {
      let recordedUrl = "";
      let recordedMethod = "";
      let recordedBody = "";
      let recordedCookie = "";

      global.fetch = vi.fn().mockImplementation(async (targetUrlInput, optionsInput) => {
        recordedUrl = String(targetUrlInput);
        recordedMethod = String(optionsInput?.method);
        recordedBody = String(optionsInput?.body);
        const requestHeaders = optionsInput?.headers as Record<string, string> | undefined;
        recordedCookie = String(requestHeaders?.Cookie || requestHeaders?.cookie || "");
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: true, ok: true }),
        };
      });

      const requestItem = new NextRequest("http://localhost:3107/api/weibo/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "uid:9001", id: "101", isGroup: true }),
      });
      const responseItem = await postRead(requestItem);
      expect(responseItem.status).toBe(200);
      expect(recordedUrl).toContain("/webim/groupchat/clear_unread.json");
      expect(recordedMethod).toBe("POST");
      expect(recordedBody).toContain("id=101");
      expect(recordedBody).toContain("source=209678993");
      expect(recordedCookie).toContain("fake-test-only");
    });

    it("sends correct set_unread_count target URL and parameters for direct message", async () => {
      let recordedUrl = "";
      let recordedMethod = "";
      let recordedBody = "";

      global.fetch = vi.fn().mockImplementation(async (targetUrlInput, optionsInput) => {
        recordedUrl = String(targetUrlInput);
        recordedMethod = String(optionsInput?.method);
        recordedBody = String(optionsInput?.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: true, ok: true }),
        };
      });

      const requestItem = new NextRequest("http://localhost:3107/api/weibo/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "uid:9001", id: "303", isGroup: false }),
      });
      const responseItem = await postRead(requestItem);
      expect(responseItem.status).toBe(200);
      expect(recordedUrl).toContain("/webim/2/direct_messages/set_unread_count.json");
      expect(recordedMethod).toBe("POST");
      expect(recordedBody).toContain("uid=303");
      expect(recordedBody).toContain("type=2");
    });
  });

  describe("Poll and History Normalization Parity", () => {
    beforeEach(() => {
      process.env.WEIBO_COOKIE = "fake-test-only";
    });

    it("shares image and recall normalization between messages and poll", async () => {
      const syntheticRawMessage = {
        id: "7701",
        mid: "7701",
        content: "分享图片",
        time: 1700000500,
        from_uid: 9001,
        fids: ["fid_sample_9999"],
        type: 344,
        // No sub_type: 101 here any more. It is system-notice evidence (ADR-0004 §I), and a
        // system notice is never a recall, so the parity fixture carries recall-only evidence.
        recall_status: 1,
      };

      global.fetch = vi.fn(async () => Response.json({
        messages: [syntheticRawMessage],
      }));

      const messagesRequest = new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true");
      const messagesResponse = await getMessages(messagesRequest);
      const messagesPayload = await messagesResponse.json();

      const pollRequest = new NextRequest("http://localhost:3107/api/weibo/poll?activeId=101&isGroup=true&sinceTime=0");
      const pollResponse = await getPoll(pollRequest);
      const pollPayload = await pollResponse.json();

      const messageItem = messagesPayload.messages?.[0];
      const pollItem = pollPayload.newMessages?.[0];

      expect(messageItem).toBeDefined();
      expect(pollItem).toBeDefined();
      expect(messageItem.imageUrl).toContain("fid_sample_9999");
      expect(pollItem.imageUrl).toContain("fid_sample_9999");
      expect(messageItem.isRecalled).toBe(true);
      expect(pollItem.isRecalled).toBe(true);
    });

    it("preserves same-second messages with different ids", async () => {
      const firstSameSecond = {
        id: "8801",
        mid: "8801",
        text: "同秒消息一",
        time: 1700000888,
        from_uid: 9001,
      };
      const secondSameSecond = {
        id: "8802",
        mid: "8802",
        text: "同秒消息二",
        time: 1700000888,
        from_uid: 9002,
      };

      global.fetch = vi.fn(async () => Response.json({
        messages: [firstSameSecond, secondSameSecond],
      }));

      const messagesRequest = new NextRequest("http://localhost:3107/api/weibo/messages?id=101&isGroup=true");
      const messagesResponse = await getMessages(messagesRequest);
      const messagesPayload = await messagesResponse.json();

      expect(messagesPayload.messages).toHaveLength(2);
      expect(messagesPayload.messages[0].id).toBe("8801");
      expect(messagesPayload.messages[1].id).toBe("8802");
    });
  });

  describe("Avatar Unsafe URL Rejection", () => {
    it("rejects non-http/https protocols", async () => {
      const javascriptRequest = new NextRequest("http://localhost:3107/api/avatar?url=javascript:alert(1)");
      const javascriptResponse = await getAvatar(javascriptRequest);
      expect(javascriptResponse.status).toBe(400);

      const fileRequest = new NextRequest("http://localhost:3107/api/avatar?url=file:///etc/passwd");
      const fileResponse = await getAvatar(fileRequest);
      expect(fileResponse.status).toBe(400);
    });

    it("rejects loopback and private network targets", async () => {
      const loopbackRequest = new NextRequest("http://localhost:3107/api/avatar?url=http://127.0.0.1:8080/secret");
      const loopbackResponse = await getAvatar(loopbackRequest);
      expect(loopbackResponse.status).toBeGreaterThanOrEqual(400);

      const metadataRequest = new NextRequest("http://localhost:3107/api/avatar?url=http://169.254.169.254/metadata");
      const metadataResponse = await getAvatar(metadataRequest);
      expect(metadataResponse.status).toBeGreaterThanOrEqual(400);
    });

    it("allows whitelisted image domain and returns proper image content type", async () => {
      const syntheticBuffer = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png" }),
        arrayBuffer: async () => syntheticBuffer,
      });

      const validRequest = new NextRequest("http://localhost:3107/api/avatar?url=https://tva1.sinaimg.cn/avatar.png");
      const validResponse = await getAvatar(validRequest);
      expect(validResponse.status).toBe(200);
      expect(validResponse.headers.get("content-type")).toBe("image/png");
    });
  });
});
