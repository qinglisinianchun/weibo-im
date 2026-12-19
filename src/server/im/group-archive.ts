import { getMessageId } from "@/domain/im/message";
import { getServerSession, type ServerSession } from "@/server/weibo/session";
import { readContacts, readMessages } from "./read-through";

interface GroupCursor {
  captured: bigint;
  page?: { head: bigint; before: string };
}

/** Owned by the desktop server. A suspended webview cannot stop it or acknowledge a group. */
export class GroupArchive {
  private accountId?: string;
  private groups = new Map<string, GroupCursor>();

  async refresh(session: ServerSession | null, current: () => boolean): Promise<boolean> {
    if (this.accountId !== session?.accountId) {
      this.groups.clear();
      this.accountId = session?.accountId;
    }
    if (!session) return true;
    const snapshot = await readContacts(session);
    if (snapshot.upstream.status !== "ok") return false;
    const present = new Set<string>();
    let healthy = true;
    for (const contact of snapshot.contacts) {
      if (contact.user.type !== 2) continue;
      const id = String(contact.user.id);
      present.add(id);
      const mid = getMessageId(contact.message);
      if (!/^[1-9]\d*$/.test(mid)) continue;
      const head = BigInt(mid);
      let cursor = this.groups.get(id);
      if (!cursor) {
        // The snapshot already saved its last message. For an unread group also collect the latest page.
        cursor = { captured: contact.unread_count > 0 ? head - BigInt(1) : head };
        this.groups.set(id, cursor);
      }
      if (!cursor.page && head > cursor.captured) cursor.page = { head, before: String(head + BigInt(1)) };
      if (!cursor.page) continue;
      if (!current()) return true;
      try {
        // One page per active group per pass. Pin its head until the previous baseline is reached,
        // otherwise a busy group could starve both its older messages and other conversations.
        const page = await readMessages(session, { id, isGroup: true, before: cursor.page.before, count: 50 });
        if (page.upstream.status !== "ok") { healthy = false; continue; }
        if (page.hasMore && page.nextCursor && BigInt(page.nextCursor) > cursor.captured) {
          if (BigInt(page.nextCursor) >= BigInt(cursor.page.before)) { healthy = false; continue; }
          cursor.page.before = page.nextCursor;
        } else {
          cursor.captured = cursor.page.head;
          cursor.page = undefined;
        }
      } catch {
        healthy = false; // Keep this cursor and still give other groups a turn.
      }
    }
    for (const id of this.groups.keys()) if (!present.has(id)) this.groups.delete(id);
    return healthy;
  }
}

export function startGroupArchive(): void {
  const archive = new GroupArchive();
  const tick = async () => {
    let healthy = false;
    try {
      const session = getServerSession();
      healthy = await archive.refresh(session, () => getServerSession()?.accountId === session?.accountId);
    } catch { /* A failed contact refresh leaves the last successful baseline intact. */ }
    setTimeout(tick, healthy ? 4000 : 30_000).unref();
  };
  setTimeout(tick, 1000).unref();
}
