"use client";

import React, { useCallback, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Copy,
  Info,
  ListTree,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  groupTranscript,
  stripInjectedContext,
  summarizeProcess,
  type TranscriptEntry,
  type TranscriptTurn,
} from "@/client/agent/transcript";
import { AgentMarkdown, type OpenAgentMessage } from "@/components/agent/AgentMarkdown";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from "@/components/ui/empty";
import { Message, MessageAvatar, MessageContent } from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Spinner } from "@/components/ui/spinner";

/**
 * The transcript, grouped into turns.
 *
 * A finished exchange reads as "what I asked, what it answered"; the thinking and the tool calls
 * that produced the answer are evidence, not conversation, so they fold into a single
 * "执行与思考过程" row. While a turn is still running that row is open, because then the trace
 * *is* the content — it is the only sign the agent is making progress. The grouping itself is a
 * pure function over the reducer's entries (`groupTranscript`); this file only paints it.
 *
 * The shell is shadcn's chat primitives — `message` / `bubble` for the rows and
 * `message-scroller` for the stick-to-bottom behaviour.
 */

interface AgentTranscriptProps {
  entries: TranscriptEntry[];
  busy: boolean;
  replaying: boolean;
  replayProgress: number;
  emptyHint: string;
  onOpenMessage?: OpenAgentMessage;
}

const TOOL_STATUS_LABEL: Record<string, string> = {
  pending: "等待中",
  in_progress: "执行中",
  completed: "已完成",
  failed: "失败",
};

function ToolStatusIcon({ status }: { status: string }) {
  if (status === "completed") {
    return <CircleCheck className="h-3.5 w-3.5 text-success" />;
  }
  if (status === "failed") {
    return <AlertTriangle className="h-3.5 w-3.5 text-destructive" />;
  }
  if (status === "in_progress") {
    return <Spinner className="size-3.5 text-primary" />;
  }
  return <CircleDashed className="h-3.5 w-3.5 text-muted-foreground" />;
}

/**
 * Copies the row's text. Selection alone is enough for a sentence; a fifty-line answer in a
 * sidebar this narrow is not realistically selectable by dragging, which is what this is for.
 */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(() => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => {
          setCopied(false);
        }, 1500);
      },
      () => {
        // A denied clipboard permission is not worth a dialog; the text is still selectable.
      }
    );
  }, [text]);

  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      onClick={copy}
      data-testid="agent-copy"
      title={label}
      aria-label={label}
      className="absolute -top-1 -right-1 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
    >
      {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
    </Button>
  );
}

/**
 * Agent-side row. The avatar only marks the agent's own words; thinking, tool calls and the
 * one-line records keep the same gutter so the whole left column stays on one edge.
 */
function AgentRow({ avatar, children }: { avatar?: boolean; children: React.ReactNode }) {
  return (
    <Message align="start" className="gap-1.5">
      {avatar ? (
        <MessageAvatar className="size-5 min-w-5 self-start bg-accent text-primary">
          <Bot className="h-3 w-3" />
        </MessageAvatar>
      ) : (
        <div aria-hidden className="w-5 shrink-0" />
      )}
      <MessageContent className="gap-1">{children}</MessageContent>
    </Message>
  );
}

function ThinkingEntry({ entry }: { entry: TranscriptEntry }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Bubble variant="muted" className="max-w-full">
      <BubbleContent
        data-testid="agent-entry-thinking"
        className="w-full border-border bg-secondary p-0"
      >
        <button
          type="button"
          onClick={() => {
            setExpanded((previous) => !previous);
          }}
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-secondary-foreground select-none hover:text-foreground"
        >
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          <Brain className="h-3.5 w-3.5 text-primary" />
          <span>思考过程</span>
          <span className="ml-auto font-mono text-2xs text-muted-foreground">
            {entry.text.length} 字
          </span>
        </button>
        {expanded && (
          <div className="px-3 pb-2 break-words text-secondary-foreground select-text">
            <AgentMarkdown content={entry.text} variant="thinking" />
          </div>
        )}
      </BubbleContent>
    </Bubble>
  );
}

/** One row inside an opened process block. */
function ProcessEntry({ entry }: { entry: TranscriptEntry }) {
  switch (entry.kind) {
    case "thinking":
      return <ThinkingEntry entry={entry} />;
    case "permission":
      return (
        <p
          data-testid="agent-entry-permission"
          className="flex items-center gap-1.5 px-0.5 text-2xs text-muted-foreground"
        >
          <ShieldCheck className="h-3 w-3 flex-shrink-0 text-success" />
          <span className="truncate">{entry.text}</span>
        </p>
      );
    default:
      return (
        <Bubble variant="outline" className="max-w-full">
          <BubbleContent
            data-testid="agent-entry-tool"
            data-status={entry.tool?.status ?? "pending"}
            className="flex w-full flex-row items-center gap-1.5 border-border px-2.5 py-1.5"
          >
            <Terminal className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
            <span
              // The avatar gutter narrows the row, so the full command has to stay reachable.
              title={entry.tool?.title}
              className="min-w-0 flex-1 truncate text-xs font-medium text-foreground select-text"
            >
              {entry.tool?.title}
            </span>
            <span className="flex flex-shrink-0 items-center gap-1 text-2xs text-muted-foreground">
              <ToolStatusIcon status={entry.tool?.status ?? "pending"} />
              {TOOL_STATUS_LABEL[entry.tool?.status ?? "pending"] ?? entry.tool?.status}
            </span>
          </BubbleContent>
        </Bubble>
      );
  }
}

const MemoProcessEntry = React.memo(ProcessEntry);

/** How the turn ended: a stop notice or a session error, never folded away. */
function OutcomeRow({ entry }: { entry: TranscriptEntry }) {
  if (entry.kind === "error") {
    return (
      <AgentRow>
        <Bubble variant="destructive" className="max-w-full">
          <BubbleContent
            data-testid="agent-entry-error"
            role="alert"
            className="flex w-full flex-row items-start gap-1.5 border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive select-text"
          >
            <AlertTriangle className="mt-0.5 h-3 w-3 flex-shrink-0" />
            <span className="break-words">{entry.text}</span>
          </BubbleContent>
        </Bubble>
      </AgentRow>
    );
  }
  return (
    <AgentRow>
      <p
        data-testid="agent-entry-notice"
        role="status"
        className="flex items-center gap-1.5 px-0.5 text-2xs text-muted-foreground"
      >
        <Info className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
        <span>{entry.text}</span>
      </p>
    </AgentRow>
  );
}

function ProcessBlock({ turn, running }: { turn: TranscriptTurn; running: boolean }) {
  // `undefined` means "follow the turn": open while it runs, folded once it is done. An explicit
  // choice sticks, so a reader who opened a finished turn does not lose it on the next render.
  const [override, setOverride] = useState<boolean | undefined>(undefined);
  const expanded = override ?? running;
  const { toolCount, failedCount, thinkingChars } = summarizeProcess(turn.process);

  const parts: string[] = [];
  if (toolCount > 0) {
    parts.push(`${String(toolCount)} 次调用`);
  }
  if (thinkingChars > 0) {
    parts.push(`思考 ${String(thinkingChars)} 字`);
  }

  return (
    <AgentRow>
      <Bubble variant="outline" className="w-full max-w-full">
        <BubbleContent
          data-testid="agent-process"
          data-expanded={expanded ? "true" : "false"}
          data-running={running ? "true" : "false"}
          className="w-full border-border p-0"
        >
          <button
            type="button"
            data-testid="agent-process-toggle"
            aria-expanded={expanded}
            onClick={() => {
              setOverride(!expanded);
            }}
            className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-secondary-foreground select-none hover:text-foreground"
          >
            {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            {running ? (
              <Spinner className="size-3.5 text-primary" />
            ) : (
              <ListTree className="h-3.5 w-3.5 text-primary" />
            )}
            {/* The label is the affordance and never wraps; the cost summary is what gives way
                when the sidebar is dragged narrow. */}
            <span className="flex-shrink-0 whitespace-nowrap">执行与思考过程</span>
            {failedCount > 0 && (
              <AlertTriangle className="h-3 w-3 flex-shrink-0 text-destructive" />
            )}
            {parts.length > 0 && (
              <span className="ml-auto min-w-0 truncate font-mono text-2xs text-muted-foreground">
                {parts.join(" · ")}
              </span>
            )}
          </button>
          {expanded && (
            <div
              data-testid="agent-process-body"
              className="flex flex-col gap-1 border-t border-border px-2 py-1.5"
            >
              {turn.process.map((entry) => (
                <MemoProcessEntry key={entry.id} entry={entry} />
              ))}
            </div>
          )}
        </BubbleContent>
      </Bubble>
    </AgentRow>
  );
}

function PromptRow({ entry }: { entry: TranscriptEntry }) {
  const text = stripInjectedContext(entry.text);
  return (
    <Message align="end" className="group/row gap-1.5">
      <MessageContent>
        <Bubble align="end" className="relative">
          <BubbleContent
            data-testid="agent-entry-user"
            className="rounded-br-sm px-2.5 py-1.5 text-sm leading-relaxed break-words whitespace-pre-wrap select-text"
          >
            {text}
          </BubbleContent>
          <CopyButton text={text} label="复制提示" />
        </Bubble>
      </MessageContent>
    </Message>
  );
}

function AnswerRow({ entry, onOpenMessage }: { entry: TranscriptEntry; onOpenMessage?: OpenAgentMessage }) {
  return (
    <Message align="start" className="group/row gap-1.5">
      <MessageAvatar className="size-5 min-w-5 self-start bg-accent text-primary">
        <Bot className="h-3 w-3" />
      </MessageAvatar>
      <MessageContent className="gap-1">
        <Bubble variant="outline" className="relative w-full max-w-full">
          <BubbleContent
            data-testid="agent-entry-text"
            // `w-full` rather than the default `w-fit`: a bubble sized to its content would be
            // pushed to `max-w-full` by the first long code line anyway, and then snap back
            // narrow on the next chunk. A fixed track keeps the stream from jittering, and it
            // is what lets the code block scroll horizontally instead of widening the panel.
            className="w-full rounded-bl-sm border-border px-2.5 py-1.5 text-sm leading-relaxed break-words text-foreground select-text"
          >
            <AgentMarkdown content={entry.text} onOpenMessage={onOpenMessage} />
          </BubbleContent>
          <CopyButton text={entry.text} label="复制回复" />
        </Bubble>
      </MessageContent>
    </Message>
  );
}

// Historical entry objects retain their identity when the reducer appends a live chunk. Avoid
// reparsing all of their Markdown when only the actively streaming answer changed.
const MemoAnswerRow = React.memo(AnswerRow);

function TurnBlock({ turn, running, onOpenMessage }: { turn: TranscriptTurn; running: boolean; onOpenMessage?: OpenAgentMessage }) {
  return (
    <div className="flex flex-col gap-2">
      {turn.prompt && <PromptRow entry={turn.prompt} />}
      {turn.process.length > 0 && <ProcessBlock turn={turn} running={running} />}
      {turn.messages.map((entry) => (
        <MemoAnswerRow key={entry.id} entry={entry} onOpenMessage={onOpenMessage} />
      ))}
      {turn.outcomes.map((entry) => (
        <OutcomeRow key={entry.id} entry={entry} />
      ))}
    </div>
  );
}

export function AgentTranscript({
  entries,
  busy,
  replaying,
  replayProgress,
  emptyHint,
  onOpenMessage,
}: AgentTranscriptProps) {
  // Config, connection and composer patches re-render the panel without changing its entries.
  // Keep the grouped turn graph stable across those renders; live entry changes still regroup.
  const turns = useMemo(() => groupTranscript(entries), [entries]);
  // Only the turn still in flight keeps its trace open; every earlier one is settled history.
  const runningTurnId = busy && turns.length > 0 ? turns[turns.length - 1].id : null;

  return (
    // `autoScroll` follows the stream only while the reader is already pinned at the bottom,
    // which is the behaviour the hand-rolled scroll listener used to approximate.
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <MessageScroller data-testid="agent-transcript" className="flex-1">
        {replaying && (
          <div
            data-testid="agent-replay-progress"
            className="absolute inset-x-2 top-1.5 z-10 flex items-center gap-1.5 rounded-md border border-border bg-secondary/95 px-2 py-1 text-2xs text-secondary-foreground backdrop-blur"
          >
            <Spinner className="size-3 text-primary" />
            正在回放历史，已接收 {replayProgress} 条事件
          </div>
        )}

        <MessageScrollerViewport className="px-3 py-2.5">
          <MessageScrollerContent className="gap-2">
            {turns.length === 0 && !replaying ? (
              <Empty className="gap-2 py-8">
                <EmptyHeader>
                  <EmptyMedia variant="icon" className="bg-muted text-primary">
                    <Bot />
                  </EmptyMedia>
                  <EmptyDescription className="text-xs leading-relaxed text-muted-foreground">
                    {emptyHint}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              turns.map((turn) => (
                <MessageScrollerItem
                  key={turn.id}
                  messageId={turn.id}
                  className="[contain-intrinsic-size:auto_2rem]"
                >
                  <TurnBlock turn={turn} running={turn.id === runningTurnId} onOpenMessage={onOpenMessage} />
                </MessageScrollerItem>
              ))
            )}

            {busy && (
              <MessageScrollerItem className="[contain-intrinsic-size:auto_1rem]">
                <p
                  data-testid="agent-busy"
                  className="flex items-center gap-1.5 px-0.5 text-2xs text-primary"
                >
                  <Spinner className="size-3" />
                  Agent 正在处理…
                </p>
              </MessageScrollerItem>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>

        <MessageScrollerButton className="border" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
