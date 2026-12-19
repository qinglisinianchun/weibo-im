import { parseMessageTextRuns, type MessageTextRun } from "./emoticon";
import {
  messageBodyPlainText as contentPlainText,
  parseMessageContent,
  type MessageBodySource,
  type MessageContentSegment,
} from "./message-content";

export { DEFAULT_POST_COVER, isImageAttachment, type MessageBodySource } from "./message-content";

export type TextSegment = { kind: "text"; text: string; runs?: MessageTextRun[] };
export type MessageSegment = TextSegment | Exclude<MessageContentSegment, { kind: "text" }>;

export const messageBodyPlainText: (segments: readonly MessageSegment[]) => string = contentPlainText;

/** Decorate the text for display using the names known in this conversation. */
export function buildMessageBody(message: MessageBodySource, knownNames: readonly string[] = []): MessageSegment[] {
  return parseMessageContent(message).map(segment => {
    if (segment.kind !== "text") return segment;
    const { text, expandedLinks } = segment;
    const runs = parseMessageTextRuns(text, knownNames);
    for (const run of runs) {
      if (run.kind !== "link") continue;
      const expanded = expandedLinks?.get(run.url);
      if (expanded) {
        run.url = expanded;
        run.label = "网页链接";
      }
    }
    return runs.some(run => run.kind !== "text")
      ? { kind: "text", text, runs }
      : { kind: "text", text };
  });
}
