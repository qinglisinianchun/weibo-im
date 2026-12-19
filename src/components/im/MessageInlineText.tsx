"use client";

import React from "react";
import { parseMessageTextRuns, type MessageTextRun } from "@/domain/im/emoticon";
import type { HighlightRange } from "@/domain/im/search";
import { splitTextByRanges } from "./message-presentation";

const markClass = "rounded-xs bg-highlight px-0.5 text-highlight-foreground";

export function HighlightedText({ text, ranges }: { text: string; ranges: HighlightRange[] }) {
  if (!ranges.length) return <>{text}</>;
  return splitTextByRanges(text, ranges).map((run, index) => run.highlighted
    ? <mark key={index} className={markClass}>{run.text}</mark>
    : <React.Fragment key={index}>{run.text}</React.Fragment>);
}

function MessageEmoticon({ run }: { run: Extract<MessageTextRun, { kind: "emoticon" }> }) {
  const [failed, setFailed] = React.useState(false);
  if (failed) return <>{run.marker}</>;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- proxied upstream emoticon.
    <img src={"/api/avatar?url=" + encodeURIComponent(run.url)} alt={run.marker}
      data-slot="message-emoticon" loading="lazy" decoding="async"
      className="inline-block h-[1.2em] w-[1.2em] object-contain align-[-0.2em]"
      onError={() => setFailed(true)} />
  );
}

/** Offsets always refer to source text, including the full marker behind each image. */
export function MessageInlineText({ text, runs, ranges = [], interactiveLinks = false }: {
  text: string; runs?: MessageTextRun[]; ranges?: HighlightRange[]; interactiveLinks?: boolean;
}) {
  if (!runs) return <HighlightedText text={text} ranges={ranges} />;
  const children: React.ReactNode[] = [];
  let offset = 0;
  for (const run of runs) {
    const start = offset;
    offset += run.kind === "emoticon" ? run.marker.length : run.text.length;
    const within = ranges.filter(range => range.end > start && range.start < offset)
      .map(range => ({ start: Math.max(0, range.start - start), end: Math.min(offset, range.end) - start }));
    if (run.kind === "emoticon") {
      const key = start + "-" + run.url;
      const image = <MessageEmoticon key={key} run={run} />;
      children.push(within.length ? <mark key={key} className={markClass}>{image}</mark> : image);
      continue;
    }
    const content = <HighlightedText text={run.text} ranges={within} />;
    if (run.kind === "link" && interactiveLinks) {
      children.push(<a key={start} href={run.url} target="_blank" rel="noopener noreferrer"
        className="text-blue-700 hover:underline dark:text-blue-300">
        {run.label && within.length ? <mark className={markClass}>{run.label}</mark> : run.label || content}
      </a>);
    } else {
      children.push(<React.Fragment key={start}>{content}</React.Fragment>);
    }
  }
  return children;
}

export function MessagePreviewText({ text, ranges }: { text: string; ranges?: HighlightRange[] }) {
  const runs = React.useMemo(() => text.includes("[") ? parseMessageTextRuns(text) : undefined, [text]);
  return <MessageInlineText text={text} runs={runs} ranges={ranges} />;
}
