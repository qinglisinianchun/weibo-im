import { WeiboApiError } from "@/server/weibo/errors";

/**
 * One-line structured log of upstream reachability, written to stdout — which the desktop
 * runtime redirects into `desktop.log` (ADR-0002).
 *
 * Motivation (S-52): a session died mid-session and the app served cached rows for hours while
 * `desktop.log` held 368 bytes of Next.js startup banner. The failure was only recoverable from
 * the mtime of the SQLite file. Every upstream read now leaves a trail.
 *
 * What it deliberately does NOT do is log every poll. A 4s poll loop against a dead upstream
 * would write ~900 lines an hour and bury the transition that actually explains the incident.
 * Instead: both edges (`upstream_down` / `upstream_up`) are always logged, and a still-down
 * heartbeat is emitted at most once a minute carrying the consecutive-failure count. A reader
 * scanning the log sees when it broke, what it broke with, and whether it ever came back.
 */

/** At most one "still failing" line per scope per this interval. */
const HEARTBEAT_INTERVAL_MS = 60_000;

interface ScopeState {
  failing: boolean;
  consecutive: number;
  firstFailureMs: number;
  lastHeartbeatMs: number;
}

interface GlobalWithUpstreamLog {
  __weiboImUpstreamLog__?: Map<string, ScopeState>;
}

/**
 * On `globalThis` for the same reason the store's globals are: `next dev` re-evaluates server
 * modules on every hot reload, and a module-level Map would forget that a scope was already
 * failing and re-log the down edge on each edit.
 */
function scopeStates(): Map<string, ScopeState> {
  const holder = globalThis as unknown as GlobalWithUpstreamLog;
  if (!holder.__weiboImUpstreamLog__) {
    holder.__weiboImUpstreamLog__ = new Map();
  }
  return holder.__weiboImUpstreamLog__;
}

function emit(record: Record<string, unknown>): void {
  // Logging is diagnostics, never a failure path of its own: a broken stdout must not turn a
  // served response into a 500.
  try {
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
  } catch {
    // Intentionally ignored.
  }
}

/**
 * Records the outcome of one upstream read for `scope`. `failure` is null on success.
 *
 * `scope` keys the state and may carry the account id; it is never written to the log.
 */
export function recordUpstreamOutcome(
  scope: string,
  kind: "contacts" | "messages",
  failure: WeiboApiError | null
): void {
  const states = scopeStates();
  const state = states.get(scope) ?? {
    failing: false,
    consecutive: 0,
    firstFailureMs: 0,
    lastHeartbeatMs: 0,
  };
  const now = Date.now();

  if (!failure) {
    if (state.failing) {
      emit({
        level: "info",
        event: "upstream_up",
        kind,
        // How long the reader was looking at stale rows, which is the number the incident is about.
        downForSeconds: Math.round((now - state.firstFailureMs) / 1000),
        failedAttempts: state.consecutive,
      });
    }
    states.delete(scope);
    return;
  }

  const consecutive = state.consecutive + 1;
  const firstFailureMs = state.failing ? state.firstFailureMs : now;
  const isSessionFailure = failure.errorCode === "SESSION_EXPIRED" ||
    failure.errorCode === "SESSION_MISSING";

  let lastHeartbeatMs = state.lastHeartbeatMs;
  if (!state.failing) {
    emit({
      level: isSessionFailure ? "error" : "warn",
      event: "upstream_down",
      kind,
      code: failure.errorCode,
      // The one failure a user cannot wait out: it needs a re-login, not patience.
      needsLogin: isSessionFailure,
    });
    lastHeartbeatMs = now;
  } else if (now - state.lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    emit({
      level: isSessionFailure ? "error" : "warn",
      event: "upstream_still_down",
      kind,
      code: failure.errorCode,
      downForSeconds: Math.round((now - firstFailureMs) / 1000),
      failedAttempts: consecutive,
      needsLogin: isSessionFailure,
    });
    lastHeartbeatMs = now;
  }

  states.set(scope, { failing: true, consecutive, firstFailureMs, lastHeartbeatMs });
}

/** Test seam: forgets every scope's edge-detection state. */
export function resetUpstreamLogForTests(): void {
  scopeStates().clear();
}
