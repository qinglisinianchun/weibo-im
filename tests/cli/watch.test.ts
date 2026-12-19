import { afterEach, describe, expect, it } from "vitest";
import { EXIT_SESSION_EXPIRED, EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { runCli } from "@/cli/run";
import {
  createTestContext,
  makeMessage,
  makeMessagesResponse,
  startMockServer,
  type MockServer,
  type RecordedRequest,
} from "./helpers";

describe("weibo-im watch", () => {
  let server: MockServer | null = null;

  afterEach(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("treats the first poll as a baseline and only emits messages that arrive later", async () => {
    const pages = [
      makeMessagesResponse([makeMessage({ id: "1" }), makeMessage({ id: "2" })]),
      makeMessagesResponse([
        makeMessage({ id: "1" }),
        makeMessage({ id: "2" }),
        makeMessage({ id: "3", text: "brand new" }),
      ]),
      makeMessagesResponse([
        makeMessage({ id: "2" }),
        makeMessage({ id: "3", text: "brand new" }),
        makeMessage({ id: "4", text: "newer still" }),
      ]),
    ];
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json: pages[callIndex],
      }),
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["watch", "group:123", "--server", server.url, "--max-polls", "3"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    const lines = captured.stdoutLines().map((line) => JSON.parse(line));
    expect(lines.map((entry) => entry.id)).toEqual(["3", "4"]);
    expect(lines[0]).toMatchObject({ key: "group:123", text: "brand new" });
    // Two sleeps for three polls, at the default four second interval.
    expect(captured.sleepCalls).toEqual([4000, 4000]);
  });

  it("never emits the same message twice when a page repeats", async () => {
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json: makeMessagesResponse(
          callIndex === 0
            ? [makeMessage({ id: "1" })]
            : [makeMessage({ id: "1" }), makeMessage({ id: "2" })]
        ),
      }),
    });
    const captured = createTestContext();

    await runCli(
      ["watch", "group:123", "--server", server.url, "--max-polls", "4"],
      captured.context
    );

    expect(captured.stdoutLines().map((line) => JSON.parse(line).id)).toEqual(["2"]);
  });

  it("always reads the latest page", async () => {
    server = await startMockServer({
      "/api/weibo/messages": { json: makeMessagesResponse([]) },
    });
    const captured = createTestContext();

    await runCli(
      ["watch", "dm:456", "--server", server.url, "--max-polls", "2", "--count", "30"],
      captured.context
    );

    for (const request of server.requestsFor("/api/weibo/messages")) {
      expect(request.query).toEqual({ id: "456", isGroup: "false", maxMid: "0", count: "30" });
    }
  });

  it("honours a custom --interval", async () => {
    server = await startMockServer({ "/api/weibo/messages": { json: makeMessagesResponse([]) } });
    const captured = createTestContext();

    await runCli(
      ["watch", "group:123", "--server", server.url, "--interval", "9", "--max-polls", "2"],
      captured.context
    );

    expect(captured.sleepCalls).toEqual([9000]);
  });

  it("rejects an interval below two seconds with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["watch", "group:123", "--interval", "1"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("--interval must be at least 2 seconds");
  });

  it("rejects a non numeric --interval with exit code 2", async () => {
    const captured = createTestContext();
    expect(await runCli(["watch", "group:123", "--interval", "fast"], captured.context)).toBe(
      EXIT_USAGE
    );
  });

  it("stops with exit code 4 when the session expires mid stream", async () => {
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json:
          callIndex === 0
            ? makeMessagesResponse([makeMessage({ id: "1" })])
            : makeMessagesResponse([makeMessage({ id: "1" })], {
                upstream: {
                  status: "unreachable",
                  fetchedAt: null,
                  error: { code: "SESSION_EXPIRED", message: "expired" },
                },
              }),
      }),
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["watch", "group:123", "--server", server.url, "--max-polls", "5"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SESSION_EXPIRED);
    expect(server.requestsFor("/api/weibo/messages")).toHaveLength(2);
    expect(captured.stderr()).toContain("session has expired");
  });

  it("warns once while Weibo is unreachable but keeps streaming", async () => {
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json: makeMessagesResponse([makeMessage({ id: String(callIndex + 1) })], {
          upstream: {
            status: "unreachable",
            fetchedAt: null,
            error: { code: "UPSTREAM_TIMEOUT", message: "slow" },
          },
        }),
      }),
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["watch", "group:123", "--server", server.url, "--max-polls", "3"],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(captured.stderr().match(/warning:/g)).toHaveLength(1);
    expect(captured.stdoutLines()).toHaveLength(2);
  });

  it("writes NDJSON even on a TTY", async () => {
    server = await startMockServer({
      "/api/weibo/messages": (_request: RecordedRequest, callIndex: number) => ({
        json: makeMessagesResponse(
          callIndex === 0 ? [] : [makeMessage({ id: "1", text: "hi" })]
        ),
      }),
    });
    const captured = createTestContext({ isTty: true });

    await runCli(
      ["watch", "group:123", "--server", server.url, "--max-polls", "2"],
      captured.context
    );

    const lines = captured.stdoutLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ key: "group:123", id: "1", text: "hi" });
  });
});
