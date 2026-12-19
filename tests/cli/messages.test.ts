import { afterEach, describe, expect, it } from "vitest";
import {
  EXIT_REQUEST_FAILED,
  EXIT_SESSION_EXPIRED,
  EXIT_SUCCESS,
  EXIT_USAGE,
} from "@/cli/errors";
import { runCli } from "@/cli/run";
import {
  createTestContext,
  makeMessage,
  makeMessagesResponse,
  startMockServer,
  type MockServer,
  type RecordedRequest,
} from "./helpers";

describe("weibo-im messages", () => {
  let server: MockServer | null = null;

  afterEach(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("reads the latest page and passes the conversation key through as id and isGroup", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        json: makeMessagesResponse([
          makeMessage({ id: "1", text: "first", time: 1_757_000_001 }),
          makeMessage({ id: "2", text: "second", time: 1_757_000_002 }),
        ]),
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["messages", "group:123", "--server", server.url, "--count", "50"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    const request = server.requestsFor("/api/weibo/messages")[0];
    expect(request.query).toEqual({ id: "123", isGroup: "true", maxMid: "0", count: "50" });

    const payload = JSON.parse(captured.stdout());
    expect(payload.conversationKey).toBe("group:123");
    expect(payload.messages.map((entry: { text: string }) => entry.text)).toEqual([
      "first",
      "second",
    ]);
    expect(payload.messages[0]).toMatchObject({
      id: "1",
      sender: "Alice",
      senderId: "42",
      isSelf: false,
      recalled: false,
      imageUrl: null,
    });
  });

  it("sends isGroup=false for a dm key", async () => {
    server = await startMockServer({
      "/api/weibo/messages": { json: makeMessagesResponse([]) },
    });
    const captured = createTestContext();

    await runCli(["messages", "dm:456", "--server", server.url], captured.context);

    expect(server.requestsFor("/api/weibo/messages")[0].query).toMatchObject({
      id: "456",
      isGroup: "false",
    });
  });

  it("passes --before through as maxMid", async () => {
    server = await startMockServer({
      "/api/weibo/messages": { json: makeMessagesResponse([]) },
    });
    const captured = createTestContext();

    await runCli(
      ["messages", "group:123", "--server", server.url, "--before", "9999"],
      captured.context
    );

    expect(server.requestsFor("/api/weibo/messages")[0].query.maxMid).toBe("9999");
  });

  it("walks nextCursor backwards with --all and prints oldest first", async () => {
    const pages = [
      makeMessagesResponse(
        [
          makeMessage({ id: "30", text: "newest-a", time: 1_757_000_030 }),
          makeMessage({ id: "31", text: "newest-b", time: 1_757_000_031 }),
        ],
        { hasMore: true, nextCursor: "30" }
      ),
      makeMessagesResponse(
        [
          makeMessage({ id: "20", text: "middle-a", time: 1_757_000_020 }),
          makeMessage({ id: "21", text: "middle-b", time: 1_757_000_021 }),
        ],
        { hasMore: true, nextCursor: "20" }
      ),
      makeMessagesResponse([makeMessage({ id: "10", text: "oldest", time: 1_757_000_010 })], {
        hasMore: false,
        nextCursor: null,
      }),
    ];
    const observedCursors: string[] = [];
    server = await startMockServer({
      "/api/weibo/messages": (request: RecordedRequest, callIndex: number) => {
        observedCursors.push(request.query.maxMid);
        return { json: pages[callIndex] };
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["messages", "group:123", "--server", server.url, "--all"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(observedCursors).toEqual(["0", "30", "20"]);
    const payload = JSON.parse(captured.stdout());
    expect(payload.pages).toBe(3);
    expect(payload.hasMore).toBe(false);
    expect(payload.messages.map((entry: { id: string }) => entry.id)).toEqual([
      "10",
      "20",
      "21",
      "30",
      "31",
    ]);
  });

  it("stops at --max-pages even when the conversation continues", async () => {
    server = await startMockServer({
      "/api/weibo/messages": (request: RecordedRequest, callIndex: number) => ({
        json: makeMessagesResponse(
          [makeMessage({ id: String(100 - callIndex), time: 1_757_000_000 + callIndex })],
          { hasMore: true, nextCursor: String(100 - callIndex) }
        ),
      }),
    });
    const captured = createTestContext();

    await runCli(
      ["messages", "group:123", "--server", server.url, "--all", "--max-pages", "2"],
      captured.context
    );

    expect(server.requestsFor("/api/weibo/messages")).toHaveLength(2);
    const payload = JSON.parse(captured.stdout());
    expect(payload.pages).toBe(2);
    expect(payload.hasMore).toBe(true);
  });

  it("stops when the cursor stops moving", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        json: makeMessagesResponse([makeMessage({ id: "7" })], {
          hasMore: true,
          nextCursor: "7",
        }),
      },
    });
    const captured = createTestContext();

    await runCli(
      ["messages", "group:123", "--server", server.url, "--all", "--before", "7"],
      captured.context
    );

    expect(server.requestsFor("/api/weibo/messages")).toHaveLength(1);
  });

  it("deduplicates ids that appear in two pages", async () => {
    const pages = [
      makeMessagesResponse([makeMessage({ id: "20" }), makeMessage({ id: "21" })], {
        hasMore: true,
        nextCursor: "20",
      }),
      makeMessagesResponse([makeMessage({ id: "19" }), makeMessage({ id: "20" })], {
        hasMore: false,
        nextCursor: null,
      }),
    ];
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json: pages[callIndex],
      }),
    });
    const captured = createTestContext();

    await runCli(["messages", "group:123", "--server", server.url, "--all"], captured.context);

    expect(JSON.parse(captured.stdout()).messages.map((entry: { id: string }) => entry.id)).toEqual([
      "19",
      "20",
      "21",
    ]);
  });

  it("escalates to the worst upstream status across --all pages, whatever the page order", async () => {
    const timedOut = {
      status: "unreachable" as const,
      fetchedAt: 1_757_000_000,
      error: { code: "UPSTREAM_TIMEOUT", message: "slow" },
    };
    const sessionGone = {
      status: "unreachable" as const,
      fetchedAt: null,
      error: { code: "SESSION_EXPIRED", message: "expired" },
    };

    for (const upstreamByPage of [
      [timedOut, sessionGone],
      [sessionGone, timedOut],
    ]) {
      const currentServer = await startMockServer({
        "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
          json: makeMessagesResponse([makeMessage({ id: String(30 - callIndex * 10) })], {
            hasMore: callIndex === 0,
            nextCursor: callIndex === 0 ? "30" : null,
            upstream: upstreamByPage[callIndex],
          }),
        }),
      });
      const captured = createTestContext();

      const exitCode = await runCli(
        ["messages", "group:123", "--server", currentServer.url, "--all"],
        captured.context
      );

      // A first page that only timed out must not mask a later page losing the session.
      expect(exitCode).toBe(EXIT_SESSION_EXPIRED);
      expect(JSON.parse(captured.stdout()).upstream.error.code).toBe("SESSION_EXPIRED");
      expect(captured.stderr()).toContain("session has expired");
      await currentServer.close();
    }
  });

  it("keeps a non session failure when no page lost the session", async () => {
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json: makeMessagesResponse([makeMessage({ id: String(30 - callIndex * 10) })], {
          hasMore: callIndex === 0,
          nextCursor: callIndex === 0 ? "30" : null,
          upstream:
            callIndex === 0
              ? { status: "ok", fetchedAt: 1_757_000_000 }
              : {
                  status: "unreachable",
                  fetchedAt: null,
                  error: { code: "UPSTREAM_TIMEOUT", message: "slow" },
                },
        }),
      }),
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["messages", "group:123", "--server", server.url, "--all"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(JSON.parse(captured.stdout()).upstream.error.code).toBe("UPSTREAM_TIMEOUT");
  });

  it("rejects a malformed conversation key with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["messages", "channel:1"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("invalid conversation key");
  });

  it("rejects a missing conversation key with exit code 2", async () => {
    const captured = createTestContext();
    expect(await runCli(["messages"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("a conversation key is required");
  });

  it("rejects an out of range --count with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["messages", "group:1", "--count", "500"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("--count must be between 1 and 100");
  });

  it("rejects a non numeric --before with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["messages", "group:1", "--before", "abc"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("--before must be a numeric message id");
  });

  it("maps HTTP 401 to exit code 4", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        status: 401,
        json: { ok: false, error: { code: "SESSION_MISSING", message: "no cookie" } },
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(["messages", "group:123", "--server", server.url], captured.context);

    expect(exitCode).toBe(EXIT_SESSION_EXPIRED);
    expect(captured.stderr()).toContain("SESSION_MISSING");
  });

  it("maps any other non 2xx to exit code 1", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        status: 502,
        json: { ok: false, error: { code: "UPSTREAM_ERROR", message: "bad gateway" } },
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(["messages", "group:123", "--server", server.url], captured.context);

    expect(exitCode).toBe(EXIT_REQUEST_FAILED);
    expect(captured.stderr()).toContain("HTTP 502 (UPSTREAM_ERROR)");
  });

  it("keeps cookies and host paths out of a relayed error message", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        status: 500,
        json: {
          ok: false,
          error: {
            code: "INTERNAL_ERROR",
            message: "failed reading /Users/someblue/Library/Application Support/x with Cookie: SUB=secret",
          },
        },
      },
    });
    const captured = createTestContext();

    await runCli(["messages", "group:123", "--server", server.url], captured.context);

    const stderrText = captured.stderr();
    expect(stderrText).not.toContain("secret");
    expect(stderrText).not.toContain("/Users/someblue");
    expect(stderrText).toContain("[REDACTED]");
  });

  it("tolerates a response without an upstream block", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        json: {
          ok: true,
          accountId: "uid:1",
          conversationKey: "group:123",
          messages: [makeMessage({ id: "5" })],
          hasMore: false,
          nextCursor: null,
        },
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(["messages", "group:123", "--server", server.url], captured.context);

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(JSON.parse(captured.stdout()).upstream).toEqual({ status: "ok", fetchedAt: null });
  });

  it("renders a table on a TTY", async () => {
    server = await startMockServer({
      "/api/weibo/messages": {
        json: makeMessagesResponse([
          makeMessage({ id: "1", text: "hello there", time: 1_757_000_001 }),
        ]),
      },
    });
    const captured = createTestContext({ isTty: true });

    await runCli(["messages", "group:123", "--server", server.url], captured.context);

    const lines = captured.stdoutLines();
    expect(lines[0]).toContain("TIME (UTC)");
    expect(lines[1]).toContain("2025-09-04 15:33");
    expect(lines[1]).toContain("hello there");
  });
});
