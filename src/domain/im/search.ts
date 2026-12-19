import type { WeiboMessage } from "@/types/im";
import { getMessageBodyText } from "./message-content";
import { getMessageId, getMessageSenderId, getMessageSenderName, getRecallNotice } from "./message";

/**
 * In-conversation keyword search over the messages already loaded for the active conversation.
 *
 * Search uses the source text of the same segments the message pane displays. Inline labels,
 * emoticons and link cards retain their original strings for searching and snippet offsets.
 */

export interface HighlightRange {
  start: number;
  end: number;
}

export interface SearchMatch {
  messageId: string;
  /** Index into the array that was searched, so callers can scroll to the row. */
  index: number;
  ranges: HighlightRange[];
}

/** The result panel never mounts more rows than this, even for a one-character query. */
export const SEARCH_RESULT_LIMIT = 100;

// Merged messages are immutable. `mergeMessages` now preserves an unchanged record's identity, so
// this cache turns repeated queries over a long loaded window into case folding/indexOf work only;
// segment construction and plain-text joining are paid once per message revision.
const searchableTextCache = new WeakMap<WeiboMessage, string>();

/**
 * Lowercase without changing string length. A few code points (U+0130 for one) expand when
 * lowercased, which would shift every offset after them; those are left as-is so the returned
 * ranges always index back into the original text.
 */
function foldCase(value: string): string {
  let folded = "";
  for (const character of value) {
    const lowered = character.toLowerCase();
    folded += lowered.length === character.length ? lowered : character;
  }
  return folded;
}

export function getMessageSearchText(message: WeiboMessage): string {
  const cached = searchableTextCache.get(message);
  if (cached !== undefined) {
    return cached;
  }
  const text = (!message.hasRecallArchive && getRecallNotice(message)) || getMessageBodyText(message);
  searchableTextCache.set(message, text);
  return text;
}

/**
 * Case-insensitive, non-overlapping occurrences of `query` inside `text`, as offsets into `text`.
 * The query is trimmed, so highlighting stays consistent with `searchLoadedMessages`.
 */
export function highlightRanges(text: string, query: string): HighlightRange[] {
  const needle = foldCase(query.trim());
  if (needle.length === 0 || text.length === 0) {
    return [];
  }
  const haystack = foldCase(text);
  const ranges: HighlightRange[] = [];
  let cursor = haystack.indexOf(needle);
  while (cursor !== -1) {
    ranges.push({ start: cursor, end: cursor + needle.length });
    cursor = haystack.indexOf(needle, cursor + needle.length);
  }
  return ranges;
}

/**
 * Matches over the loaded window, newest first — `messages` is expected in merge order
 * (oldest first), the order the controller keeps for a conversation.
 *
 * `speakerId` restricts the window to one sender (`getMessageSenderId`). With a speaker set and
 * an empty query every message from that speaker matches, so the same list answers "what did
 * this person say here".
 */
export function searchLoadedMessages(
  messages: WeiboMessage[],
  query: string,
  limit = Number.POSITIVE_INFINITY,
  speakerId: string | null = null
): SearchMatch[] {
  const needle = query.trim();
  if ((needle.length === 0 && !speakerId) || limit <= 0) {
    return [];
  }
  const matches: SearchMatch[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (speakerId && getMessageSenderId(message) !== speakerId) {
      continue;
    }
    const ranges = needle.length > 0 ? highlightRanges(getMessageSearchText(message), needle) : [];
    if (needle.length === 0 || ranges.length > 0) {
      matches.push({ messageId: getMessageId(message), index, ranges });
      if (matches.length >= limit) {
        break;
      }
    }
  }
  return matches;
}

export interface LoadedSpeaker {
  id: string;
  name: string;
  count: number;
}

/** Distinct senders in the loaded window, most frequent first, for the in-conversation filter. */
export function collectLoadedSpeakers(messages: WeiboMessage[]): LoadedSpeaker[] {
  const byId = new Map<string, LoadedSpeaker>();
  for (const message of messages) {
    const id = getMessageSenderId(message);
    if (!id) {
      continue;
    }
    const name = message.isSelf ? "我" : getMessageSenderName(message) || "群成员";
    const existing = byId.get(id);
    if (existing) {
      existing.count += 1;
      if (existing.name === "群成员" && name !== "群成员") {
        existing.name = name;
      }
    } else {
      byId.set(id, { id, name, count: 1 });
    }
  }
  return [...byId.values()].sort(
    (left, right) => right.count - left.count || left.name.localeCompare(right.name, "zh-Hans-CN")
  );
}
