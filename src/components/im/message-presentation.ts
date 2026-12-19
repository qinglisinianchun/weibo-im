/**
 * Pure presentation helpers for the message pane.
 *
 * Everything here is a function of its arguments only, so the parts of the render layer that are
 * actually easy to get wrong — offset arithmetic when slicing a snippet out of a matched body,
 * the "how far back have we searched" label — are unit-testable without a DOM.
 */

import type { HighlightRange } from "@/domain/im/search";
import { parseMessageTextRuns } from "@/domain/im/emoticon";
import { classifyMessage, type MessageKind } from "@/domain/im/message-kind";
import { getMessageId } from "@/domain/im/message";
import type { WeiboMessage } from "@/types/im";

/** One run of a body, flagged with whether the search query matched it. */
export interface TextRun {
  text: string;
  highlighted: boolean;
}

/**
 * The row's DOM id, derived from the message id so `scrollIntoView` can find a row that is only
 * reachable through a search result. Kept separate from the `data-testid` because the acceptance
 * suite pins that one and an id has to survive `getElementById`.
 */
export function messageDomId(messageId: string): string {
  return "message-row-" + messageId;
}

/** Count backwards from the opening page so later poll arrivals cannot move the divider. */
export function openingUnreadIndex(
  messages: WeiboMessage[], openingLatestId: string | null, unreadCount: number
): number {
  if (!openingLatestId || unreadCount <= 0 || unreadCount > messages.length) return -1;
  const end = messages.findIndex(message => getMessageId(message) === openingLatestId);
  let remaining = unreadCount;
  for (let index = end; index >= 0; index--) {
    if (messages[index].isSelf) continue;
    remaining--;
    if (remaining === 0) return index;
  }
  return -1;
}

/**
 * The one kind a message has (ADR-0004 §I).
 *
 * `kind` is populated by the normalizer, so this is a projection of the wire record and not a
 * second opinion; `classifyMessage` is the fallback for a record that never went through
 * normalization (a fixture, or a payload from an older server).
 */
export function resolveMessageKind(message: WeiboMessage): MessageKind {
  return message.kind ?? classifyMessage(message);
}

/**
 * Splits `text` into alternating plain and highlighted runs.
 *
 * Ranges are assumed sorted and non-overlapping, which is what `highlightRanges` returns; anything
 * out of bounds or inverted is dropped rather than allowed to produce a run with a negative
 * length. The concatenation of the returned runs always equals `text`.
 */
export function splitTextByRanges(text: string, ranges: HighlightRange[]): TextRun[] {
  const runs: TextRun[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(range.start, text.length));
    const end = Math.max(start, Math.min(range.end, text.length));
    if (end === start) {
      continue;
    }
    if (start > cursor) {
      runs.push({ text: text.slice(cursor, start), highlighted: false });
    }
    runs.push({ text: text.slice(start, end), highlighted: true });
    cursor = end;
  }
  if (cursor < text.length) {
    runs.push({ text: text.slice(cursor), highlighted: false });
  }
  return runs;
}

/** A one-line excerpt of a matched body, with the match offsets rebased onto the excerpt. */
export interface SearchSnippet {
  text: string;
  ranges: HighlightRange[];
}

const SNIPPET_LEAD = 16;
const SNIPPET_LENGTH = 80;
const ELLIPSIS = "…";

/**
 * Cuts a one-line excerpt around the first match.
 *
 * A result row is one line high, so a match 400 characters into a long body has to be brought into
 * view rather than clipped away by `line-clamp`. Newlines become spaces first — the substitution is
 * length-preserving, which is what lets the match offsets survive it untouched.
 */
export function buildSearchSnippet(text: string, ranges: HighlightRange[]): SearchSnippet {
  const flattened = text.replace(/[\r\n]/g, " ");
  const anchor = ranges.length > 0 ? ranges[0].start : 0;
  let start = Math.max(0, Math.min(anchor - SNIPPET_LEAD, Math.max(0, flattened.length - SNIPPET_LENGTH)));
  let end = Math.min(flattened.length, start + SNIPPET_LENGTH);
  // An excerpt boundary may fall inside a marker (or a two-unit Unicode character).
  if ((start || end < flattened.length) && flattened.includes("[")) {
    let position = 0;
    for (const run of parseMessageTextRuns(flattened)) {
      const next = position + (run.kind === "emoticon" ? run.marker.length : run.text.length);
      if (run.kind === "emoticon") {
        if (position < start && start < next) start = position;
        if (position < end && end < next) end = next;
      }
      if (next >= end) break;
      position = next;
    }
  }
  if ((flattened.codePointAt(start - 1) ?? 0) > 0xffff) start--;
  if ((flattened.codePointAt(end - 1) ?? 0) > 0xffff) end++;
  const prefix = start > 0 ? ELLIPSIS : "";
  const suffix = end < flattened.length ? ELLIPSIS : "";
  const offset = prefix.length - start;

  const rebased: HighlightRange[] = [];
  for (const range of ranges) {
    const clampedStart = Math.max(range.start, start);
    const clampedEnd = Math.min(range.end, end);
    if (clampedEnd > clampedStart) {
      rebased.push({ start: clampedStart + offset, end: clampedEnd + offset });
    }
  }
  return { text: prefix + flattened.slice(start, end) + suffix, ranges: rebased };
}

/**
 * The absolute timestamp of the oldest loaded message, spelled out in full.
 *
 * `formatSmartTime` renders today's messages as bare `17:28`, which cannot answer "how far back
 * does this search reach" — the whole point of the coverage hint. The year is always present for
 * the same reason. Returns an empty string for a message with no usable timestamp; the caller
 * decides what to say when there is nothing to report.
 */
export function formatCoverageTime(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return "";
  }
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    String(date.getFullYear()) +
    "年" +
    String(date.getMonth() + 1) +
    "月" +
    String(date.getDate()) +
    "日 " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
}
