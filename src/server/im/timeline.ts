import { mergeMessages } from "@/domain/im/message";
import type { ConversationKey } from "@/types/api";
import { offlineAttachments } from "@/server/backup/history";
import { adoptCookieNamespaces, findRangeContaining, listRanges, messageOrdFromId } from "@/server/store";
import { selectNeighbors, storedMessage } from "@/server/store/messages";
import type { ServerSession } from "@/server/weibo/session";
import { fetchAndStorePage, visibleMessage } from "./read-through";

const SIDE = 24;

/** Both cursors belong to the displayed interval. Never borrow the latest page's
 * cursor, or treat a contact snapshot in a hole as the next message. */
export async function readTimeline(session: ServerSession, key: ConversationKey, anchor: string,
  direction: "around" | "older" | "newer", signal: AbortSignal) {
  const account = session.accountId;
  adoptCookieNamespaces(account);
  const ord = messageOrdFromId(anchor);
  const record = storedMessage(account, key, anchor);
  if (!record) return null;
  const coverage = () => findRangeContaining(account, key, ord);
  const nextRange = () => listRanges(account, key).find(r => r.minOrd > ord);
  let range = coverage();
  const fetchBefore = async (cursor: bigint, probe = false) => {
    signal.throwIfAborted();
    const page = await fetchAndStorePage(session, {
      id: key.slice(key.indexOf(":") + 1), isGroup: key.startsWith("group:"),
      conversationKey: key, maxMid: String(cursor), count: 50, probe, signal,
    });
    signal.throwIfAborted();
    range = coverage();
    return page;
  };
  if (direction !== "newer" && (!range || (!range.reachedStart && range.minOrd === ord))) {
    try {
      await fetchBefore(ord);
    } catch (error) {
      if (direction !== "around" || signal.aborted) throw error;
    }
  }
  // WebIM has only a backwards cursor. Seek across large gaps by halving the
  // range of possible cursors, rather than downloading every intervening page.
  // An artificial cursor never proves coverage. Only actual returned rows do.
  if (direction !== "older" && range?.maxOrd === ord) {
    const upper = nextRange();
    if (upper && !upper.reachedStart) {
      let lower = ord;
      let higher = upper.minOrd;
      let probe = false;
      try {
        while (range?.maxOrd === ord) {
          const cursor = probe ? lower + (higher - lower) / BigInt(2) : higher;
          const page = await fetchBefore(cursor, probe);
          if (range?.maxOrd !== ord) break;
          if (page.minOrd !== null && page.minOrd > ord && page.minOrd < higher) {
            higher = page.minOrd;
            probe = higher - lower > BigInt(1);
          } else if (probe) {
            // The midpoint can fall in an arbitrarily large gap between IDs.
            // Narrow the lower bound and advance once from a real upper edge.
            if (page.maxOrd !== null && page.maxOrd <= ord) lower = cursor;
            probe = false;
          } else {
            break; // A known cursor made no progress.
          }
          await new Promise(resolve => setTimeout(resolve, 150));
        }
      } catch (error) {
        // A known target and its local context are still usable offline.
        if (direction !== "around" || signal.aborted) throw error;
      }
    }
  }
  const older = direction === "newer" ? [] :
    selectNeighbors(account, key, ord, range?.minOrd ?? ord, "older", SIDE);
  const newer = direction === "older" ? [] :
    selectNeighbors(account, key, ord, range?.maxOrd ?? ord, "newer", SIDE);
  const rows = [...older, record, ...newer];
  const first = rows[0], last = rows[rows.length - 1];
  const files = offlineAttachments(account, key, rows.map(row => row.messageId));
  const messages = rows.flatMap(row => {
    const message = visibleMessage(row, session.ownUserId);
    if (!message) return [];
    const attachments = files.get(row.messageId);
    if (attachments) message.offlineAttachments = attachments;
    return [message];
  });
  return {
    messages: mergeMessages([], messages),
    older: !range?.reachedStart || first.ord > range.minOrd ? first.messageId : null,
    newer: last.ord < (range?.maxOrd ?? ord) || nextRange() ? last.messageId : null,
  };
}
