import { getMessageId } from "@/domain/im/message";
import type { WeiboMessage } from "@/types/im";
import type { fetchQuoteRecord } from "./transport";

interface QuoteContext {
  messages(): WeiboMessage[];
  current(): boolean;
  canReveal(message: WeiboMessage): boolean;
  probe(id: string, upstream: boolean, resolveReply: boolean): ReturnType<typeof fetchQuoteRecord>;
}

function sameExcerpt(a: WeiboMessage, b: WeiboMessage) {
  return a.quote && b.quote && a.quote.sender === b.quote.sender && a.quote.text === b.quote.text;
}

async function revealExact(id: string, context: QuoteContext) {
  const visible = (message: WeiboMessage) => getMessageId(message) === id && context.canReveal(message);
  if (context.messages().some(visible)) return id;
  for (const upstream of [false, true]) {
    const { messages } = await context.probe(id, upstream, false);
    if (!context.current()) return null;
    if (messages.some(visible)) {
      return id;
    }
  }
  // An unavailable exact target must never fall through to text matching.
  return null;
}

export async function navigateQuote(reply: WeiboMessage, context: QuoteContext): Promise<string | null> {
  const id = getMessageId(reply);
  const liveReply = () => context.messages().find(message => getMessageId(message) === id);
  const known = liveReply()?.quote?.id ?? reply.quote?.id;
  if (known) return revealExact(known, context);

  for (const upstream of [false, true]) {
    const { messages, inferredSourceId } = await context.probe(id, upstream, true);
    if (!context.current()) return null;
    const latest = liveReply();
    if (!latest) return null;
    if (latest.quote?.id) return revealExact(latest.quote.id, context);
    const record = messages.find(message => getMessageId(message) === id);
    if (!record) continue;
    if (record.quote?.id) {
      return revealExact(record.quote.id, context);
    }
    // Inference belongs only to this click. A poll may have replaced the excerpt.
    if (upstream && inferredSourceId && sameExcerpt(reply, record) && sameExcerpt(latest, record)) {
      const target = messages.find(message => getMessageId(message) === inferredSourceId);
      if (!target || !context.canReveal(target)) return null;
      return inferredSourceId;
    }
  }
  return null;
}
