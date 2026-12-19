import { groupReplyDivider, matchesQuotedMessage, reconcileReply, splitGroupReply, type QuoteLayer } from "@/domain/im/message-quote";
import { classifyMessage } from "@/domain/im/message-kind";
import type { ConversationKey } from "@/types/api";
import { findRangeContaining } from "@/server/store/ranges";
import { messageOrdFromId } from "@/server/store/ord";
import { getDatabase } from "@/server/store/db";
import { quoteTextMatches, storedMessage, type StoredMessageRow } from "@/server/store/messages";
import { rememberQuoteSource } from "@/server/store/migrations/quote-sources";
import { matchesQuoteSender, quoteSourceId, referenceId, type RawWeiboMsg } from "@/server/weibo/normalize";
import { fetchGroupMessageDetail } from "@/server/weibo/service";
import type { ServerSession } from "@/server/weibo/session";
import { quoteHistoryRange, readQuoteRecord } from "./read-through";

function body(raw: RawWeiboMsg) {
  return raw.content || raw.text || "";
}

const HISTORY_SECONDS = 90 * 24 * 60 * 60;

// Exclude non-text placeholders and incomplete excerpts, regardless of length.
function comparable(text: string) {
  const trimmed = text.trim();
  const label = trimmed.replace(/^\[(.+)\]$/u, "$1");
  return trimmed && !/^(?:图片|视频|文件|语音|消息|表情|动画表情|微博|链接)$/u.test(label) &&
    !/^https?:\/\/\S+$/iu.test(trimmed) && !/(?:…|\.{3})$/u.test(trimmed);
}

function consistentSender(raw: RawWeiboMsg, other = raw) {
  const uid = referenceId(raw.from_uid ?? raw.sender_id ?? raw.from_user?.id ?? raw.sender?.id ??
    other.from_uid ?? other.sender_id ?? other.from_user?.id ?? other.sender?.id);
  return matchesQuoteSender(raw, uid) !== false && matchesQuoteSender(other, uid) !== false;
}

function uniqueParent(rows: StoredMessageRow[], chain: QuoteLayer[]) {
  const author = chain[0].sender;
  let match: StoredMessageRow | undefined;
  for (const row of rows) {
    const raw: RawWeiboMsg = JSON.parse(row.originalJson ?? row.rawJson);
    const fullMatch = matchesQuotedMessage(body(raw), chain);
    if (!fullMatch && !(row.preservedText && matchesQuotedMessage(row.preservedText, chain))) continue;
    if (author) {
      const names = [raw.sender_screen_name, raw.from_user?.screen_name, raw.sender?.screen_name].filter(Boolean);
      if (names.length && !names.includes(author)) continue;
      if (!names.length || names.some(name => name !== author)) return;
    }
    if (match || row.summaryOnly || row.isRecalled || classifyMessage(raw) !== "chat" ||
      raw.media_type || raw.fids?.length || raw.imageUrl || raw.url_objects?.length ||
      !raw.time || !fullMatch || !consistentSender(raw) || referenceId(raw.id ?? raw.mid) !== row.messageId) return;
    match = row;
  }
  return match;
}

/** Only the upstream reply lookup can return a one-click inference. Exact target reads
 * never follow another link, even if the target is itself a reply. */
export async function lookupQuote(
  session: ServerSession, key: ConversationKey, id: string, upstream: boolean,
  resolveReply: boolean, signal: AbortSignal,
) {
  const read = () => readQuoteRecord(session, key, id, false);
  const completeBeforeLookup = upstream && resolveReply &&
    findRangeContaining(session.accountId, key, messageOrdFromId(id))?.reachedStart;
  const messages = await readQuoteRecord(session, key, id, upstream, signal);
  const reply = messages.find(message => message.id === id);
  if (!resolveReply || !upstream || !key.startsWith("group:") || !reply || reply.quote?.id) return { messages };

  signal.throwIfAborted();
  const gid = key.slice(6);
  const detail = await fetchGroupMessageDetail(session.cookie, gid, id, signal);
  if (!detail) return { messages };
  const exact = quoteSourceId(detail);
  if (exact) {
    rememberQuoteSource(getDatabase(), session.accountId, key, id, exact);
    return { messages: await read() };
  }

  const history = storedMessage(session.accountId, key, id);
  if (history?.quoteSourceId) return { messages: await read() };
  if (!history || history.summaryOnly || history.isRecalled || detail.source_msg ||
    classifyMessage(detail) !== "chat") return { messages };
  const raw: RawWeiboMsg = JSON.parse(history.rawJson);
  const parsed = splitGroupReply(body(raw));
  if (!parsed || raw.source_msg || !consistentSender(raw, detail) ||
    reply.quote?.sender !== parsed.quote.sender || reply.quote.text !== parsed.quote.text) return { messages };
  const chain = reconcileReply(body(raw), body(detail));
  if (!chain || !comparable(chain[0].texts[0])) return { messages };

  const replyTime = Number(detail.time);
  if (!Number.isSafeInteger(replyTime) || replyTime <= 0 || replyTime !== reply.time) return { messages };
  const since = replyTime - HISTORY_SECONDS;
  const range = await quoteHistoryRange(session, `group:${gid}`, id, since, signal);
  if (!range) return { messages };
  signal.throwIfAborted();
  const matches = await quoteTextMatches(session.accountId, key, id, chain[0].texts, groupReplyDivider);
  const current = storedMessage(session.accountId, key, id);
  if (current?.quoteSourceId) return { messages: await read() };
  if (!current || current.summaryOnly || current.isRecalled ||
    current.time !== replyTime || current.rawJson !== history.rawJson) return { messages };
  const match = uniqueParent(matches, chain);
  if (!match || match.ord < range.minOrd || match.time <= 0 || match.time > replyTime) return { messages };

  // WebIM pages can straddle the cutoff. An incidental older hit cannot
  // extend a partial search. Fully covered local history has no expiry.
  if (!completeBeforeLookup && match.time < since) return { messages };
  // A poll can refresh a candidate while the SQLite worker scans.
  if (storedMessage(session.accountId, key, match.messageId)?.rawJson !== match.rawJson) return { messages };
  const target = (await readQuoteRecord(session, key, match.messageId, false))
    .find(message => message.id === match.messageId);
  if (!target || target.summaryOnly || target.kind !== "chat") return { messages };
  return { messages: [reply, target], inferredSourceId: match.messageId };
}
