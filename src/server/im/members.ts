import type { MembersResponse, MemberSyncResponse, MemberView } from "@/types/api";
import { SessionExpiredError, SessionMissingError } from "@/server/weibo/errors";
import type { ServerSession } from "@/server/weibo/session";
import { listStoredContacts } from "@/server/store/contacts";
import {
  countMembers,
  insertLocalMemberHints,
  listMembers,
  upsertContactMembers,
  upsertMembers,
} from "@/server/store/members";
import { readSyncState, writeSyncState } from "@/server/store/sync-state";
import { readGroupRoster } from "./group-members";

/**
 * Member directory sync.
 *
 * The directory answers "who is this nickname?" for the speaker filter. Group rosters are the
 * only source that includes members who never spoke; a roster read is one upstream request per
 * group, so the full pass runs at most once per day (`DIRECTORY_SYNC_TTL_MS`). Opening the app,
 * loading the page or focusing the member search box sends a light check request that the
 * server answers from `sync_state` without touching upstream until a day has passed.
 * Failed groups are retried after `GROUP_RETRY_MS` instead of on every pass.
 */
const DIRECTORY_SYNC_TTL_MS = 24 * 60 * 60 * 1000;
const GROUP_RETRY_MS = 30 * 60 * 1000;
const GROUP_SYNC_GAP_MS = 500;

interface MemberSyncSlot {
  running: Promise<void> | null;
  lastError: string | null;
  failedGroups: Map<string, number>;
}

interface MemberSyncGlobals {
  __weiboImMemberSync__?: Map<string, MemberSyncSlot>;
}

function syncScope(accountId: string): string {
  return `members:${accountId}`;
}

function slotFor(accountId: string): MemberSyncSlot {
  const holder = globalThis as unknown as MemberSyncGlobals;
  const slots = holder.__weiboImMemberSync__ ?? (holder.__weiboImMemberSync__ = new Map());
  let slot = slots.get(accountId);
  if (!slot) {
    slot = { running: null, lastError: null, failedGroups: new Map() };
    slots.set(accountId, slot);
  }
  return slot;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Group ids present in the mirrored contacts snapshot (private chats are people, not groups). */
function storedGroupIds(accountId: string): string[] {
  const groups: string[] = [];
  for (const row of listStoredContacts(accountId)) {
    try {
      const raw = JSON.parse(row.rawJson) as { user?: { type?: unknown; id?: unknown } };
      if (raw.user?.type === 2 && raw.user.id !== undefined && raw.user.id !== null) {
        groups.push(String(raw.user.id));
      }
    } catch {
      // A malformed mirror row must not stop the directory sync.
    }
  }
  return groups;
}

async function runMemberSync(session: ServerSession, slot: MemberSyncSlot): Promise<void> {
  const accountId = session.accountId;
  const startedAt = Math.floor(Date.now() / 1000);
  // Local-only observations first, so the directory is usable even if the roster fetch fails.
  try {
    insertLocalMemberHints(accountId, startedAt);
  } catch (error: unknown) {
    slot.lastError = error instanceof Error ? error.message : String(error);
  }
  const groups = storedGroupIds(accountId);
  let complete = true;
  for (const [index, groupId] of groups.entries()) {
    const key = `${accountId}:${groupId}`;
    const retryAt = slot.failedGroups.get(key) ?? 0;
    if (Date.now() < retryAt) continue;
    try {
      const roster = await readGroupRoster(session, groupId);
      upsertMembers(
        accountId,
        roster.members.map((member) => ({ id: member.id, name: member.name, avatar: member.avatar })),
        Math.floor(Date.now() / 1000)
      );
      slot.failedGroups.delete(key);
    } catch (error: unknown) {
      if (error instanceof SessionMissingError || error instanceof SessionExpiredError) {
        // The next login/session renewal asks again; do not mark the pass as complete.
        slot.lastError = error.message;
        return;
      }
      complete = false;
      slot.failedGroups.set(key, Date.now() + GROUP_RETRY_MS);
      slot.lastError = error instanceof Error ? error.message : String(error);
    }
    if (groups.length > 1 && index < groups.length - 1) {
      await sleep(GROUP_SYNC_GAP_MS);
    }
  }
  if (complete) {
    writeSyncState(syncScope(accountId), Math.floor(Date.now() / 1000));
    slot.lastError = null;
  }
}

export function memberDirectory(session: ServerSession, query: string, limit: number): MembersResponse {
  const accountId = session.accountId;
  return {
    ok: true,
    accountId,
    members: listMembers(accountId, query, limit).map<MemberView>((member) => ({
      id: member.id, name: member.name, avatar: member.avatar,
    })),
    total: countMembers(accountId),
    syncing: Boolean(slotFor(accountId).running),
    lastSyncedAt: readSyncState(syncScope(accountId)),
  };
}

/** Start (or report) a light directory check; the HTTP reply never waits for rosters. */
export function requestMemberSync(
  session: ServerSession,
  _options?: { reason?: "login" | "focus" }
): MemberSyncResponse {
  // `reason` remains part of the request contract (login vs. member-search focus), but both
  // are now the same once-a-day check.
  void _options;
  const accountId = session.accountId;
  const slot = slotFor(accountId);
  const lastSyncedAt = readSyncState(syncScope(accountId));
  // Contacts are a local table and give renamed friends immediately, even on a skipped pass.
  try {
    upsertContactMembers(accountId, Math.floor(Date.now() / 1000));
  } catch {
    // Directory naming is best-effort here; the pass below reports real failures.
  }
  if (slot.running) {
    return { ok: true, accountId, syncing: true, started: false, lastSyncedAt };
  }
  const ttl = DIRECTORY_SYNC_TTL_MS;
  if (lastSyncedAt !== null && Date.now() - lastSyncedAt * 1000 < ttl) {
    return { ok: true, accountId, syncing: false, started: false, lastSyncedAt };
  }
  const running = runMemberSync(session, slot)
    .catch((error: unknown) => {
      slot.lastError = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      if (slot.running === running) slot.running = null;
    });
  slot.running = running;
  return { ok: true, accountId, syncing: true, started: true, lastSyncedAt };
}
