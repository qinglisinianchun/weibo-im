import type { MessageQuote, WeiboMessage } from "@/types/im";
import { getConversationPreview } from "./conversation";
import { getMessageId, getMessageSenderName } from "./message";

export const groupReplyDivider = "」\n- - - - - - - - - - - - - - -\n";

export function quoteMessage(message: WeiboMessage): MessageQuote {
  const text = getConversationPreview(message) || (message.media_type === 1 ? "[图片]" : "[消息]");
  return { id: getMessageId(message), sender: getMessageSenderName(message), text };
}

function replyBoundary(content: string) {
  if (!content.startsWith("「")) return -1;
  const end = content.lastIndexOf(groupReplyDivider);
  return end > 1 ? end : -1;
}

/** A reply can itself be quoted as either its full wire text or just its own words. */
function ownMessageText(content: string) {
  const end = replyBoundary(content);
  return end < 0 ? content : content.slice(end + groupReplyDivider.length);
}

/** Nearest message first. The last surviving layer may have lost its own ancestors. */
export interface QuoteLayer {
  sender: string;
  texts: string[];
}

export function quoteChain(content: string): QuoteLayer[] {
  const layers: QuoteLayer[] = [];
  let current = splitGroupReply(content);
  while (current) {
    const parent = splitGroupReply(current.bodies[0]);
    const texts = parent ? [parent.reply] : current.bodies;
    if (!texts[0].trim() || texts[0].includes(groupReplyDivider)) return [];
    layers.push({ sender: current.quote.sender, texts });
    current = parent;
  }
  return layers;
}

/** Only older layers can disappear. Keep every author and text constraint
 * supplied by either representation, including those absent from the other. */
function mergeLayers(a: QuoteLayer[], b: QuoteLayer[]) {
  const merged: QuoteLayer[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i], right = b[i];
    if (left.sender && right.sender && left.sender !== right.sender) return;
    const texts = left.texts.filter(text => right.texts.includes(text));
    if (!texts.length) return;
    merged.push({ sender: left.sender || right.sender, texts });
  }
  return merged.concat((a.length > b.length ? a : b).slice(merged.length));
}

export function reconcileReply(history: string, detail: string) {
  if (ownMessageText(history) !== ownMessageText(detail)) return;
  const a = quoteChain(history), b = quoteChain(detail);
  if (a.length && b.length) return mergeLayers(a, b);
}

export function matchesQuotedMessage(content: string, chain: QuoteLayer[]) {
  if (!chain[0]?.texts.includes(ownMessageText(content))) return false;
  if (chain.length === 1) return true;
  // A plain message cannot explain an explicitly quoted ancestor.
  const ancestors = quoteChain(content);
  return ancestors.length > 0 && !!mergeLayers(ancestors, chain.slice(1));
}

export function splitGroupReply(content: string): { quote: MessageQuote; bodies: string[]; reply: string } | undefined {
  const end = replyBoundary(content);
  if (end < 0 || end + groupReplyDivider.length === content.length) return;
  const excerpt = content.slice(1, end);
  const author = /^@([^@:\s：]{1,64})[:：]/u.exec(excerpt);
  const literal = excerpt.slice(author?.[0].length ?? 0);
  // One space after the label may be formatting or part of the original.
  // Check both spellings together so a collision cannot select either one.
  const bodies = author && literal.startsWith(" ") ? [literal.slice(1), literal] : [literal];
  return {
    bodies,
    quote: { sender: author?.[1] ?? "", text: ownMessageText(bodies[0]) },
    reply: content.slice(end + groupReplyDivider.length),
  };
}
