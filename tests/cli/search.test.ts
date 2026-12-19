import { afterEach, describe, expect, it } from "vitest";
import { EXIT_SESSION_EXPIRED, EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { runCli } from "@/cli/run";
import {
  createTestContext,
  makeMessage,
  makeSearchResponse,
  startMockServer,
  type MockServer,
} from "./helpers";

describe("weibo-im search", () => {
  let server: MockServer | null = null;

  afterEach(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("forwards q, key and count and projects the hits", async () => {
    server = await startMockServer({
      "/api/weibo/search": {
        json: makeSearchResponse([
          { conversationKey: "group:123", message: makeMessage({ id: "77", text: "budget draft" }) },
        ]),
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(
      ["search", "budget", "--key", "group:123", "--count", "5", "--server", server.url],
      captured.context
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(server.requestsFor("/api/weibo/search")[0].query).toEqual({
      q: "budget",
      key: "group:123",
      count: "5",
    });
    const payload = JSON.parse(captured.stdout());
    expect(payload).toMatchObject({ query: "budget", key: "group:123", count: 1 });
    expect(payload.hits[0]).toMatchObject({
      key: "group:123",
      message: { id: "77", text: "budget draft" },
    });
  });

  it("omits key when no conversation is given", async () => {
    server = await startMockServer({ "/api/weibo/search": { json: makeSearchResponse([]) } });
    const captured = createTestContext();

    await runCli(["search", "hello", "--server", server.url], captured.context);

    expect(server.requestsFor("/api/weibo/search")[0].query).toEqual({ q: "hello", count: "20" });
    expect(JSON.parse(captured.stdout()).key).toBeNull();
  });

  it("rejects a missing query with exit code 2", async () => {
    const captured = createTestContext();
    expect(await runCli(["search"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("a search query is required");
    expect(captured.stderr()).toContain("Usage: weibo-im search");
  });

  it("rejects an invalid --key with exit code 2", async () => {
    const captured = createTestContext();
    expect(await runCli(["search", "hi", "--key", "group:abc"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("invalid conversation key");
  });

  it("rejects a second positional with exit code 2", async () => {
    const captured = createTestContext();
    expect(await runCli(["search", "hi", "there"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("unexpected argument 'there'");
  });

  it("maps HTTP 401 to exit code 4", async () => {
    server = await startMockServer({
      "/api/weibo/search": {
        status: 401,
        json: { ok: false, error: { code: "SESSION_EXPIRED", message: "expired" } },
      },
    });
    const captured = createTestContext();

    expect(await runCli(["search", "hi", "--server", server.url], captured.context)).toBe(
      EXIT_SESSION_EXPIRED
    );
  });

  it("renders a table on a TTY", async () => {
    server = await startMockServer({
      "/api/weibo/search": {
        json: makeSearchResponse([
          { conversationKey: "dm:9", message: makeMessage({ id: "77", text: "budget draft" }) },
        ]),
      },
    });
    const captured = createTestContext({ isTty: true });

    await runCli(["search", "budget", "--server", server.url], captured.context);

    const lines = captured.stdoutLines();
    expect(lines[0]).toContain("KEY");
    expect(lines[1]).toContain("dm:9");
    expect(lines[1]).toContain("budget draft");
  });

  it("says so when nothing matched", async () => {
    server = await startMockServer({ "/api/weibo/search": { json: makeSearchResponse([]) } });
    const captured = createTestContext({ isTty: true });

    await runCli(["search", "nothing", "--server", server.url], captured.context);

    expect(captured.stdout()).toContain("No matches in locally stored history.");
  });
});
