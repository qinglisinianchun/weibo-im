import type { DatabaseSync } from "node:sqlite";
import type { WeiboApiError } from "@/server/weibo/errors";

/**
 * Process-wide runtime state for the store and the read-through service (ADR-0003).
 *
 * It lives on `globalThis` because `next dev` re-evaluates server modules on every hot
 * reload: a module-level singleton would open a second `DatabaseSync` handle and reset the
 * TTL timestamps on each edit. TTL timestamps are deliberately memory-only, so the first
 * read after a restart always goes upstream and `upstream.fetchedAt` shares their lifetime.
 */
export interface StoreGlobals {
  db: DatabaseSync | null;
  dbPath: string | null;
  /** Highest migration version this process has confirmed on the shared handle. */
  migrationVersion?: number;
  /** Depth of the transaction this module opened; `DatabaseSync.isTransaction` needs Node 22.20. */
  transactionDepth: number;
  /** Mismatches observed while a different SQLite writer blocked invalidation. */
  rejectedDownloadOperations?: Set<string>;
  /** Scope key -> `Date.now()` of the last successful latest-page fetch for that scope. */
  lastFetchMs: Map<string, number>;
  historyRefreshFailure?: { accountId: string; retryAt: number; error: WeiboApiError };
  /** Scope key -> in-flight upstream call, so concurrent UI and CLI reads share one request. */
  inflight: Map<string, Promise<unknown>>;
  /** Scope key -> the single backfill walk allowed to be in flight for that conversation. */
  backfills: Map<string, Promise<void>>;
  /** Process-wide chain that keeps every backfill page strictly serial. */
  backfillQueue: Promise<unknown>;
}

interface GlobalWithStore {
  __weiboImStoreGlobals__?: StoreGlobals;
}

export function storeGlobals(): StoreGlobals {
  const holder = globalThis as unknown as GlobalWithStore;
  if (!holder.__weiboImStoreGlobals__) {
    holder.__weiboImStoreGlobals__ = {
      db: null,
      dbPath: null,
      migrationVersion: 0,
      transactionDepth: 0,
      lastFetchMs: new Map(),
      inflight: new Map(),
      backfills: new Map(),
      backfillQueue: Promise.resolve(),
    };
  }
  return holder.__weiboImStoreGlobals__;
}
