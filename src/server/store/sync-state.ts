import { getDatabase } from "./db";
import { asNumber } from "./ord";

/**
 * Durable record of when each scope last completed a successful latest-page fetch.
 *
 * This is the on-disk twin of `StoreGlobals.lastFetchMs`, and it carries exactly that meaning —
 * head freshness, not "we wrote some rows". Backfilled history must never touch it: a reader
 * scrolling through last month's messages has learned nothing about whether the newest message
 * is current, and saying otherwise is the false reassurance S-52 was about.
 */
export function readSyncState(scope: string): number | null {
  const row = getDatabase()
    .prepare("select fetched_at from sync_state where scope = ?")
    .get(scope) as { fetched_at: number | bigint } | undefined;
  return row === undefined ? null : asNumber(row.fetched_at);
}

export function writeSyncState(scope: string, fetchedAtSeconds: number): void {
  getDatabase()
    .prepare(
      `insert into sync_state (scope, fetched_at) values (?, ?)
       on conflict(scope) do update set fetched_at = excluded.fetched_at`
    )
    .run(scope, fetchedAtSeconds);
}
