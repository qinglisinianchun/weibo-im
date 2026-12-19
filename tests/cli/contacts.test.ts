import { afterEach, describe, expect, it } from "vitest";
import { EXIT_SESSION_EXPIRED, EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { runCli } from "@/cli/run";
import type { WeiboContact } from "@/types/im";
import {
  createTestContext,
  makeContact,
  makeContactsResponse,
  makeMessage,
  startMockServer,
  type MockServer,
} from "./helpers";

const CONTACT_FIXTURES: WeiboContact[] = [
  makeContact({
    user: { id: 111, name: "Design Team", profile_image_url: "", verified: false, type: 2 },
    message: makeMessage({ id: "9001", text: "ship it", time: 1_757_000_100 }),
    unread_count: 3,
  }),
  makeContact({
    user: { id: 222, name: "Bob", profile_image_url: "", verified: false, type: 1 },
    message: makeMessage({ id: "9002", text: "lunch?", time: 1_757_000_050 }),
    unread_count: 0,
  }),
  makeContact({
    user: { id: 333, name: "Carol", profile_image_url: "", verified: false, type: 1 },
    message: makeMessage({ id: "9003", text: "design review notes", time: 1_757_000_010 }),
    unread_count: 0,
  }),
];

describe("weibo-im contacts", () => {
  let server: MockServer | null = null;

  afterEach(async () => {
    if (server !== null) {
      await server.close();
      server = null;
    }
  });

  it("projects every conversation with its key", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse(CONTACT_FIXTURES) },
    });
    const captured = createTestContext();

    const exitCode = await runCli(["contacts", "--server", server.url], captured.context);

    expect(exitCode).toBe(EXIT_SUCCESS);
    const payload = JSON.parse(captured.stdout());
    expect(payload.count).toBe(3);
    expect(payload.contacts.map((entry: { key: string }) => entry.key)).toEqual([
      "group:111",
      "dm:222",
      "dm:333",
    ]);
    expect(payload.contacts[0]).toMatchObject({
      kind: "group",
      name: "Design Team",
      unread: 3,
      lastMessage: { id: "9001", text: "ship it", timeIso: "2025-09-04T15:35:00.000Z" },
    });
  });

  it("applies --filter with the same rule as the app", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse(CONTACT_FIXTURES) },
    });
    const captured = createTestContext();

    await runCli(["contacts", "--server", server.url, "--filter", "unread"], captured.context);

    const payload = JSON.parse(captured.stdout());
    expect(payload.filter).toBe("unread");
    expect(payload.contacts.map((entry: { key: string }) => entry.key)).toEqual(["group:111"]);
  });

  it("applies --search over names and last message previews", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse(CONTACT_FIXTURES) },
    });
    const captured = createTestContext();

    await runCli(["contacts", "--server", server.url, "--search", "design"], captured.context);

    const payload = JSON.parse(captured.stdout());
    expect(payload.contacts.map((entry: { key: string }) => entry.key)).toEqual([
      "group:111",
      "dm:333",
    ]);
  });

  it("rejects an unknown --filter with exit code 2 and prints usage", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(
      ["contacts", "--server", "http://127.0.0.1:1", "--filter", "starred"],
      captured.context
    );
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("--filter must be one of all, unread, group, dm");
    expect(captured.stderr()).toContain("Usage: weibo-im contacts");
  });

  it("rejects an unknown option with exit code 2", async () => {
    const captured = createTestContext();
    const exitCode = await runCli(["contacts", "--nope"], captured.context);
    expect(exitCode).toBe(EXIT_USAGE);
    expect(captured.stderr()).toContain("Usage: weibo-im contacts");
  });

  it("warns on stderr but still exits 0 when Weibo is unreachable", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": {
        json: makeContactsResponse(CONTACT_FIXTURES, {
          upstream: {
            status: "unreachable",
            fetchedAt: 1_757_000_000,
            error: { code: "UPSTREAM_TIMEOUT", message: "timed out" },
          },
        }),
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(["contacts", "--server", server.url], captured.context);

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(captured.stderr()).toContain("warning: Weibo is unreachable (UPSTREAM_TIMEOUT)");
    expect(JSON.parse(captured.stdout()).count).toBe(3);
  });

  it("exits 4 when the upstream block reports an expired session", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": {
        json: makeContactsResponse(CONTACT_FIXTURES, {
          upstream: {
            status: "unreachable",
            fetchedAt: null,
            error: { code: "SESSION_EXPIRED", message: "expired" },
          },
        }),
      },
    });
    const captured = createTestContext();

    const exitCode = await runCli(["contacts", "--server", server.url], captured.context);

    expect(exitCode).toBe(EXIT_SESSION_EXPIRED);
    expect(JSON.parse(captured.stdout()).count).toBe(3);
  });

  it("renders an aligned table on a TTY", async () => {
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse(CONTACT_FIXTURES) },
    });
    const captured = createTestContext({ isTty: true });

    await runCli(["contacts", "--server", server.url], captured.context);

    const lines = captured.stdoutLines();
    expect(lines[0]).toContain("KEY");
    expect(lines[0]).toContain("UNREAD");
    expect(lines[1]).toMatch(/^group:111\s+group\s+3\s+Design Team/);
  });
});
