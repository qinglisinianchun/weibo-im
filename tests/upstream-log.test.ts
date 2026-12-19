import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordUpstreamOutcome,
  resetUpstreamLogForTests,
} from "@/server/observability/upstream-log";
import {
  SessionExpiredError,
  UpstreamNetworkError,
  UpstreamTimeoutError,
} from "@/server/weibo/errors";

const SCOPE = "messages:uid:9001:group:101";
const TARGET = "messages";

let lines: Record<string, unknown>[];

beforeEach(() => {
  vi.useFakeTimers();
  resetUpstreamLogForTests();
  lines = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(JSON.parse(String(chunk)) as Record<string, unknown>);
    return true;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const events = () => lines.map((line) => line.event);

describe("upstream reachability log", () => {
  it("logs nothing while upstream is healthy", () => {
    recordUpstreamOutcome(SCOPE, TARGET, null);
    recordUpstreamOutcome(SCOPE, TARGET, null);
    expect(lines).toHaveLength(0);
  });

  /*
   * The point of the edge/heartbeat split: a 4s poll against a dead upstream would otherwise
   * write ~900 lines an hour and bury the one line that explains the incident (S-52).
   */
  it("logs the failing edge once, then heartbeats at most once a minute", () => {
    // 16 polls at 4s: the first is the down edge at t=0, the last lands exactly on t=60s.
    for (let attempt = 0; attempt < 16; attempt += 1) {
      recordUpstreamOutcome(SCOPE, TARGET, new UpstreamTimeoutError());
      vi.advanceTimersByTime(4000);
    }
    expect(events()).toEqual(["upstream_down", "upstream_still_down"]);

    const heartbeat = lines[1];
    expect(heartbeat.failedAttempts).toBe(16);
    expect(heartbeat.downForSeconds).toBe(60);
  });

  it("logs recovery with how long the reader was looking at stale rows", () => {
    recordUpstreamOutcome(SCOPE, TARGET, new UpstreamNetworkError("boom"));
    vi.advanceTimersByTime(90_000);
    recordUpstreamOutcome(SCOPE, TARGET, null);

    expect(events()).toEqual(["upstream_down", "upstream_up"]);
    expect(lines[1]).toMatchObject({ downForSeconds: 90, failedAttempts: 1 });

    // Recovery re-arms the edge, so a later outage is reported again rather than swallowed.
    recordUpstreamOutcome(SCOPE, TARGET, new UpstreamNetworkError("boom"));
    expect(events()).toEqual(["upstream_down", "upstream_up", "upstream_down"]);
  });

  it("marks a dead session as needing a login rather than patience", () => {
    recordUpstreamOutcome(SCOPE, TARGET, new SessionExpiredError());
    expect(lines[0]).toMatchObject({
      level: "error",
      code: "SESSION_EXPIRED",
      needsLogin: true,
    });
  });

  it("tracks the two channels independently", () => {
    const contactsScope = "contacts:uid:9001";
    recordUpstreamOutcome(SCOPE, TARGET, new UpstreamTimeoutError());
    recordUpstreamOutcome(contactsScope, "contacts", null);
    expect(events()).toEqual(["upstream_down"]);
    expect(lines[0].kind).toBe("messages");
  });

  it("never writes the account id, a cookie, or a local path", () => {
    recordUpstreamOutcome(
      SCOPE,
      TARGET,
      new UpstreamNetworkError("failed for SUB=secret-value reading /Users/someone/session.json")
    );
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("/Users/someone");
    expect(serialized).not.toContain("uid:9001");
    expect(serialized).not.toContain("group:101");
  });
});
