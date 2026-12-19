import { describe, expect, it } from "vitest";
import type { UpstreamStatus } from "@/types/api";
import { mergeWorstUpstream, upstreamSeverity } from "@/cli/upstream";

const OK: UpstreamStatus = { status: "ok", fetchedAt: 1_757_000_000 };
const TIMED_OUT: UpstreamStatus = {
  status: "unreachable",
  fetchedAt: 1_757_000_000,
  error: { code: "UPSTREAM_TIMEOUT", message: "slow" },
};
const SESSION_GONE: UpstreamStatus = {
  status: "unreachable",
  fetchedAt: null,
  error: { code: "SESSION_EXPIRED", message: "expired" },
};

describe("upstream severity ranking", () => {
  it("ranks an expired session above every other failure", () => {
    expect(upstreamSeverity(OK)).toBe(0);
    expect(upstreamSeverity(TIMED_OUT)).toBe(1);
    expect(upstreamSeverity(SESSION_GONE)).toBe(2);
  });

  it("ranks an unreachable upstream without an error block as a plain failure", () => {
    expect(upstreamSeverity({ status: "unreachable", fetchedAt: null })).toBe(1);
  });

  it("keeps the worse of two statuses regardless of the order they arrive in", () => {
    expect(mergeWorstUpstream(OK, TIMED_OUT)).toBe(TIMED_OUT);
    expect(mergeWorstUpstream(TIMED_OUT, OK)).toBe(TIMED_OUT);
    expect(mergeWorstUpstream(TIMED_OUT, SESSION_GONE)).toBe(SESSION_GONE);
    expect(mergeWorstUpstream(SESSION_GONE, TIMED_OUT)).toBe(SESSION_GONE);
  });

  it("keeps the first of two equally severe statuses", () => {
    expect(mergeWorstUpstream(OK, { status: "ok", fetchedAt: null })).toBe(OK);
    expect(mergeWorstUpstream(TIMED_OUT, { ...TIMED_OUT, fetchedAt: 1 })).toBe(TIMED_OUT);
  });
});
