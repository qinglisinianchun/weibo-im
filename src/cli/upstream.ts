import type { UpstreamStatus } from "@/types/api";
import type { CliContext } from "./context";
import { writeWarning } from "./context";
import { EXIT_SESSION_EXPIRED, EXIT_SUCCESS, sanitizeServerMessage } from "./errors";

export const SESSION_EXPIRED_CODE = "SESSION_EXPIRED";

/**
 * Tolerates a response without an `upstream` block so the CLI keeps working against a
 * service that has not been rebuilt yet; an absent block means "nothing went wrong".
 */
export function normalizeUpstream(value: unknown): UpstreamStatus {
  if (typeof value !== "object" || value === null) {
    return { status: "ok", fetchedAt: null };
  }
  const candidate = value as { status?: unknown; fetchedAt?: unknown; error?: unknown };
  const status = candidate.status === "unreachable" ? "unreachable" : "ok";
  const fetchedAt = typeof candidate.fetchedAt === "number" ? candidate.fetchedAt : null;
  const normalized: UpstreamStatus = { status, fetchedAt };

  if (typeof candidate.error === "object" && candidate.error !== null) {
    const errorCandidate = candidate.error as { code?: unknown; message?: unknown };
    normalized.error = {
      code: typeof errorCandidate.code === "string" ? errorCandidate.code : "UNKNOWN",
      message:
        typeof errorCandidate.message === "string"
          ? sanitizeServerMessage(errorCandidate.message)
          : "",
    };
  }
  return normalized;
}

export function isSessionExpired(upstream: UpstreamStatus): boolean {
  return upstream.status === "unreachable" && upstream.error?.code === SESSION_EXPIRED_CODE;
}

/**
 * Ranks an upstream block by how much it should influence the exit code. An expired
 * session outranks every other failure because it is the only one with its own exit code.
 */
export function upstreamSeverity(upstream: UpstreamStatus): number {
  if (upstream.status !== "unreachable") {
    return 0;
  }
  return isSessionExpired(upstream) ? 2 : 1;
}

/**
 * Picks the worse of two upstream blocks. A multi-page read must report the most severe
 * status any page saw, not the first one: otherwise page 1 timing out would mask page 2
 * reporting SESSION_EXPIRED and the command would exit 0 instead of 4.
 */
export function mergeWorstUpstream(
  current: UpstreamStatus,
  candidate: UpstreamStatus
): UpstreamStatus {
  return upstreamSeverity(candidate) > upstreamSeverity(current) ? candidate : current;
}

/**
 * ADR-0003: an unreachable upstream still serves locally stored history. That is a warning
 * and exit code 0, unless the reason is an expired session, which is exit code 4.
 */
export function reportUpstream(context: CliContext, upstream: UpstreamStatus): number {
  if (upstream.status !== "unreachable") {
    return EXIT_SUCCESS;
  }
  if (isSessionExpired(upstream)) {
    writeWarning(
      context,
      "the Weibo session has expired; only locally stored history is shown. Ask the user to refresh it."
    );
    return EXIT_SESSION_EXPIRED;
  }
  writeWarning(
    context,
    "Weibo is unreachable (" +
      (upstream.error?.code ?? "UNKNOWN") +
      "); only locally stored history is shown and it may be stale."
  );
  return EXIT_SUCCESS;
}
