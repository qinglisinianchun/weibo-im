"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ChevronsDown, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { getMessageSenderName, getMessageTimestamp } from "@/domain/im/message";
import { getMessageSearchText, type SearchMatch } from "@/domain/im/search";
import { Spinner } from "@/components/ui/spinner";
import { cn, formatSmartTime } from "@/lib/utils";
import type { MemberChoice, WeiboMessage } from "@/types/im";
import { MemberCombobox } from "./MemberCombobox";
import { MessagePreviewText } from "./MessageInlineText";
import { buildSearchSnippet, formatCoverageTime } from "./message-presentation";

/**
 * In-conversation keyword search.
 *
 * The interesting problem is not the matching — `searchLoadedMessages` does that — but that the
 * window being searched is only as deep as whatever history happens to be loaded. So the coverage
 * line is not decoration: it is the answer to "did it really not match, or have we simply not
 * looked that far back yet", and the extend control is how the reader widens the window.
 *
 * The coverage line also carries a native date input: pick a target day and "extend" keeps
 * paging older history until that day (and older) is inside the loaded window instead of a
 * fixed chunk. Leaving it blank keeps the fixed chunk.
 */

interface MessageSearchProps {
  messages: WeiboMessage[];
  query: string;
  matches: SearchMatch[];
  activeIndex: number;
  /** Input has changed and the cancellable debounce has not executed the latest query yet. */
  searching: boolean;
  /** There are more matches than the bounded result window currently shows. */
  resultsLimited: boolean;
  /** Grow the visible result window by one more page of matches. */
  onShowMore?: () => void;
  hasMoreHistory: boolean;
  searchExtending: boolean;
  searchExtendError: string | null;
  /** An ordinary load or history page is in flight; extending would fight it for the cursor. */
  busy: boolean;
  accountId: string | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onActiveIndexChange: (index: number) => void;
  onJump: (match: SearchMatch) => void;
  /** Load another fixed chunk of older history. */
  onExtendHistory?: () => void;
  /** Load older history until the loaded window covers `stopBeforeTime` (unix seconds). */
  onExtendToDate?: (stopBeforeTime: number) => void;
  /** Abort a running extension (date-driven loads can span many pages). */
  onCancelExtend?: () => void;
  onClose: () => void;
  /** Selected speaker, or null for everyone in the conversation. */
  speaker: MemberChoice | null;
  onSpeakerChange: (member: MemberChoice | null) => void;
  /** Pinned speakers then the loaded window's speakers by occurrence count; see MessagePane. */
  speakers?: readonly MemberChoice[];
}

function senderLabel(message: WeiboMessage): string {
  if (message.isSelf) {
    return "我";
  }
  return getMessageSenderName(message) || "群成员";
}

function toLocalDateValue(date: Date): string {
  return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
}

/** Unix seconds of the midnight after the picked local day: messages before it cover that day. */
function nextDayStartSeconds(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1, 0, 0, 0, 0);
  const seconds = Math.floor(date.getTime() / 1000);
  return Number.isFinite(seconds) ? seconds : null;
}

function formatDateLabel(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  return Number(match[1]) + "年" + Number(match[2]) + "月" + Number(match[3]) + "日";
}

export function MessageSearch({
  messages,
  query,
  matches,
  activeIndex,
  searching,
  resultsLimited,
  onShowMore,
  hasMoreHistory,
  searchExtending,
  searchExtendError,
  busy,
  accountId,
  inputRef,
  onQueryChange,
  onActiveIndexChange,
  onJump,
  onExtendHistory,
  onExtendToDate,
  onCancelExtend,
  onClose,
  speaker,
  onSpeakerChange,
  speakers = [],
}: MessageSearchProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const trimmedQuery = query.trim();
  const hasCriteria = trimmedQuery.length > 0 || Boolean(speaker);
  const [targetDate, setTargetDate] = useState("");
  const todayValue = toLocalDateValue(new Date());

  // The array is oldest-first, so the head is the far edge of what has been searched.
  const coverageLabel = useMemo(() => {
    if (messages.length === 0) {
      return "";
    }
    return formatCoverageTime(getMessageTimestamp(messages[0]));
  }, [messages]);
  const earliestTimestamp = messages.length > 0 ? getMessageTimestamp(messages[0]) : 0;
  const targetEnd = targetDate.length > 0 ? nextDayStartSeconds(targetDate) : null;
  const targetCovered = targetEnd !== null && earliestTimestamp > 0 && earliestTimestamp < targetEnd;

  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const extendRequested = () => {
    if (targetDate.length > 0 && targetEnd !== null && onExtendToDate) {
      if (!targetCovered) onExtendToDate(targetEnd);
      return;
    }
    onExtendHistory?.();
  };
  const extendLabel = targetDate.length > 0
    ? (targetCovered ? "已覆盖至 " + formatDateLabel(targetDate) : "继续搜索至 " + formatDateLabel(targetDate))
    : "继续搜索更早消息";
  const extendDisabled = searchExtending || busy || (targetDate.length > 0 && targetCovered && targetEnd !== null);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.target !== inputRef.current || matches.length === 0) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      onActiveIndexChange((activeIndex + 1) % matches.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onActiveIndexChange((activeIndex - 1 + matches.length) % matches.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = matches[Math.max(0, activeIndex)];
      if (target) {
        onJump(target);
      }
    }
  };

  return (
    <div
      data-testid="message-search"
      role="search"
      aria-busy={searching}
      onKeyDown={handleKeyDown}
      className="flex flex-shrink-0 flex-col border-b border-border bg-surface-raised px-4 py-2"
    >
      <div className="flex items-center gap-2">
        <Search className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
        <div className="relative min-w-0 flex-1">
          <Input
            ref={inputRef}
            data-testid="message-search-input"
            value={query}
            autoFocus
            aria-label="搜索本会话消息"
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onBlur={() => { composing.current = false; }}
            placeholder="搜索本会话消息（↑↓ 选择，回车跳转）"
            onChange={(event) => {
              onQueryChange(event.target.value);
            }}
            className="h-7 w-full bg-card pr-6 text-sm"
          />
          {query.length > 0 && (
            <button
              type="button"
              data-testid="message-search-clear"
              aria-label="清空搜索词"
              title="清空搜索词"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onQueryChange("");
                inputRef.current?.focus();
              }}
              className="absolute top-1/2 right-1 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <MemberCombobox
          accountId={accountId}
          value={speaker}
          onChange={onSpeakerChange}
          placeholder="按发言人（输入昵称联想）"
          testId="message-search-speaker"
          ariaLabel="按发言人筛选"
          className="w-40 shrink-0 sm:w-48"
          inputClassName="h-7 text-xs"
          quickMembers={speakers}
          showCounts
        />
        {hasCriteria && (
          <span
            data-testid="message-search-count"
            className="flex flex-shrink-0 items-center gap-1 font-mono text-2xs text-muted-foreground"
          >
            {searching ? (
              <>
                <Spinner className="size-3 text-primary" />
                <span>搜索中...</span>
              </>
            ) : (
              <>{matches.length}{resultsLimited ? "+" : ""} 条匹配</>
            )}
          </span>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          data-testid="message-search-close"
          aria-label="关闭搜索"
          title="关闭搜索 (Esc)"
          onClick={onClose}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span data-testid="message-search-coverage" className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
          {coverageLabel ? (
            <>
              <span>已加载消息最早至</span>
              <span>{coverageLabel}</span>
              <input
                type="date"
                data-testid="message-search-target-date"
                aria-label="选择要加载到的日期（含当天）"
                title="选择要加载到哪一天（含当天及更早）；不选则每次多加载约 500 条"
                value={targetDate}
                max={todayValue}
                onChange={(event) => setTargetDate(event.target.value)}
                className="h-5 rounded border border-input bg-card px-1 font-sans text-2xs text-foreground outline-none focus-visible:border-ring"
              />
              {targetDate && (
                <button
                  type="button"
                  aria-label="清除所选日期"
                  data-testid="message-search-date-clear"
                  title="清除日期"
                  onClick={() => setTargetDate("")}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </>
          ) : messages.length ? "仅搜索已加载的消息" : "当前会话还没有可搜索的消息"}
        </span>
        <Separator orientation="vertical" className="h-3" />
        <span className="font-mono text-2xs text-muted-foreground">
          已加载 {messages.length} 条
        </span>
        {hasMoreHistory ? (
          <>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="message-search-extend"
              disabled={extendDisabled}
              onClick={extendRequested}
            >
              {searchExtending ? (
                <>
                  <Spinner className="size-3 text-primary" />
                  <span>正在拉取更早消息...</span>
                </>
              ) : (
                <>
                  <ChevronsDown className="h-3 w-3" />
                  <span>{extendLabel}</span>
                </>
              )}
            </Button>
            {searchExtending && onCancelExtend && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="message-search-cancel"
                onClick={onCancelExtend}
              >
                停止
              </Button>
            )}
          </>
        ) : (
          <span data-testid="message-search-exhausted" className="text-2xs text-muted-foreground">
            没有更早的消息
          </span>
        )}
      </div>

      {searchExtendError && (
        <div
          data-testid="message-search-error"
          role="alert"
          className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-warning-border bg-warning-surface px-2 py-1 text-2xs text-warning"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="truncate">拉取更早消息失败: {searchExtendError}</span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="message-search-retry"
            disabled={searchExtending || busy}
            onClick={extendRequested}
          >
            <RefreshCw className="h-3 w-3" />
            <span>重试</span>
          </Button>
        </div>
      )}

      {hasCriteria && (
        <ScrollArea className="mt-1.5 max-h-[max(12rem,calc(100dvh-16rem))] overflow-hidden rounded-lg border border-border bg-card">
          <div ref={listRef} data-testid="message-search-results" className="flex flex-col p-1">
            {searching ? (
              <span className="flex items-center justify-center gap-1.5 px-2 py-3 text-2xs text-muted-foreground">
                <Spinner className="size-3 text-primary" />
                正在搜索最新输入...
              </span>
            ) : matches.length === 0 ? (
              <span className="px-2 py-3 text-center text-2xs text-muted-foreground">
                当前已加载的消息中没有匹配项
              </span>
            ) : (
              matches.map((match, matchIndex) => {
                const message = messages[match.index];
                if (!message) {
                  return null;
                }
                const snippet = buildSearchSnippet(
                  getMessageSearchText(message),
                  match.ranges
                );
                const isActive = matchIndex === activeIndex;
                return (
                  <Button
                    key={match.messageId || String(match.index)}
                    type="button"
                    variant="ghost"
                    data-testid="message-search-result"
                    data-message-id={match.messageId}
                    data-active={isActive}
                    onClick={() => {
                      onActiveIndexChange(matchIndex);
                      onJump(match);
                    }}
                    className={cn(
                      "h-auto w-full flex-col items-start gap-0.5 px-2 py-1.5 text-left whitespace-normal",
                      isActive && "bg-muted"
                    )}
                  >
                    <span className="flex w-full items-center gap-1.5 font-mono text-3xs text-muted-foreground">
                      <span className="truncate font-sans">{senderLabel(message)}</span>
                      <span>·</span>
                      <span>{formatSmartTime(message.time || message.created_at)}</span>
                    </span>
                    <span className="line-clamp-2 w-full text-xs font-normal text-foreground">
                      <MessagePreviewText text={snippet.text} ranges={snippet.ranges} />
                    </span>
                  </Button>
                );
              })
            )}
            {!searching && resultsLimited && onShowMore && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="message-search-results-limited"
                onClick={onShowMore}
                className="mx-auto my-1 text-2xs text-primary"
              >
                <ChevronsDown className="h-3 w-3" />
                <span>再显示 100 条（已显示 {matches.length} 条，还有更多匹配）</span>
              </Button>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
