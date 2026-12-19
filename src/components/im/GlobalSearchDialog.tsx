"use client";

import React, { useEffect, useMemo, useState } from "react";
import { ChevronsDown, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { searchHistory } from "@/client/im/transport";
import { getContactConversationKey } from "@/domain/im/conversation";
import { getMessageId, getMessageSenderName } from "@/domain/im/message";
import { getMessageSearchText, highlightRanges } from "@/domain/im/search";
import { formatSmartTime } from "@/lib/utils";
import type { ConversationKey, SearchHit } from "@/types/api";
import type { MemberChoice, WeiboContact } from "@/types/im";
import { MemberCombobox } from "./MemberCombobox";
import { MessagePreviewText } from "./MessageInlineText";

const RESULT_LIMIT = 100;

interface GlobalSearchDialogProps {
  isOpen: boolean;
  onClose: () => void;
  accountId: string | null;
  contacts: WeiboContact[];
  /** Close the dialog and jump to that message in its conversation. */
  onOpenMessage: (key: ConversationKey, messageId: string) => void;
}

/** What a completed search answered; keyed by `accountId \\0 keyword \\0 senderId`. */
interface SearchResult {
  key: string;
  hits: SearchHit[];
  error: string | null;
  /** The newest page came back short: no more rows exist for these criteria. */
  complete: boolean;
  loadingMore: boolean;
}

function criteriaKeyOf(accountId: string | null, keyword: string, senderId: string): string {
  return (accountId ?? "") + "\u0000" + keyword + "\u0000" + senderId;
}

/**
 * Search across every conversation stored on this machine — the local SQLite history, not just
 * the window loaded in the open conversation. One keyword, one speaker or both: an empty keyword
 * with a speaker selected lists what that person has said.
 */
export function GlobalSearchDialog({
  isOpen,
  onClose,
  accountId,
  contacts,
  onOpenMessage,
}: GlobalSearchDialogProps) {
  const [keyword, setKeyword] = useState("");
  const [sender, setSender] = useState<MemberChoice | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);

  const trimmedKeyword = keyword.trim();
  const senderId = sender?.id ?? "";
  const criteriaKey = criteriaKeyOf(accountId, trimmedKeyword, senderId);
  const hasCriteria = trimmedKeyword.length > 0 || senderId.length > 0;
  const activeResult = result?.key === criteriaKey ? result : null;
  const searching = isOpen && Boolean(accountId) && hasCriteria && activeResult === null;
  const hits = activeResult?.hits ?? [];

  const conversationNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const contact of contacts) {
      names.set(getContactConversationKey(contact), contact.user.name);
    }
    return names;
  }, [contacts]);

  useEffect(() => {
    if (!isOpen || !accountId) return;
    const trimmed = keyword.trim();
    if (trimmed.length === 0 && !senderId) return;
    const key = criteriaKeyOf(accountId, trimmed, senderId);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      searchHistory({
        accountId,
        query: trimmed,
        senderId: senderId || null,
        count: RESULT_LIMIT,
        signal: controller.signal,
      })
        .then((response) => {
          if (controller.signal.aborted) return;
          setResult({
            key,
            hits: response.hits,
            error: null,
            complete: response.hits.length < RESULT_LIMIT,
            loadingMore: false,
          });
        })
        .catch((searchError: unknown) => {
          if (controller.signal.aborted) return;
          setResult({
            key,
            hits: [],
            error: searchError instanceof Error ? searchError.message : "搜索失败，请重试",
            complete: true,
            loadingMore: false,
          });
        });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, accountId, keyword, senderId]);

  /** Append the next 100-row page of the active result. */
  async function loadMoreResults() {
    const current = activeResult;
    if (!current || !accountId || current.complete || current.loadingMore) return;
    const key = current.key;
    const nextOffset = current.hits.length;
    setResult((previous) => previous && previous.key === key ? { ...previous, loadingMore: true } : previous);
    try {
      const response = await searchHistory({
        accountId,
        query: trimmedKeyword,
        senderId: senderId || null,
        offset: nextOffset,
        count: RESULT_LIMIT,
      });
      setResult((previous) => {
        if (!previous || previous.key !== key) return previous;
        const known = new Set(previous.hits.map((hit) => hit.conversationKey + ":" + getMessageId(hit.message)));
        const appended = response.hits.filter((hit) => !known.has(hit.conversationKey + ":" + getMessageId(hit.message)));
        return {
          key,
          hits: [...previous.hits, ...appended],
          error: null,
          complete: response.hits.length < RESULT_LIMIT,
          loadingMore: false,
        };
      });
    } catch (error: unknown) {
      setResult((previous) => previous && previous.key === key
        ? { ...previous, loadingMore: false, error: error instanceof Error ? error.message : "加载更多失败，请重试" }
        : previous);
    }
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        data-testid="global-search-dialog"
        className="flex max-h-[85vh] w-full flex-col gap-3 sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.5">
            <Search className="size-4 text-primary" />
            搜索聊天记录
          </DialogTitle>
          <DialogDescription>
            搜索本机保存的全部聊天记录（所有会话）。可以只填关键词，也可以只选发言人看他/她说过什么。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid="global-search-input"
              value={keyword}
              autoFocus
              aria-label="搜索聊天记录关键词"
              placeholder="关键词（可留空，只按发言人搜索）"
              onChange={(event) => setKeyword(event.target.value)}
              className="h-8 bg-card pl-8 text-sm"
            />
            {keyword && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="清空关键词"
                className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground"
                onClick={() => setKeyword("")}
              >
                <X className="size-3" />
              </Button>
            )}
          </div>
          <MemberCombobox
            accountId={accountId}
            value={sender}
            onChange={setSender}
            placeholder="发言人：输入昵称或 QQ/UID 联想（可留空）"
            testId="global-search-sender"
            ariaLabel="按发言人搜索（输入昵称联想）"
            className="w-full sm:w-64 sm:shrink-0"
          />
        </div>

        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span data-testid="global-search-status">
            {searching
              ? "搜索中..."
              : activeResult
                ? activeResult.hits.length + " 条结果" + (activeResult.complete ? "" : "（还有更多）")
                : hasCriteria
                  ? ""
                  : "输入关键词或选择发言人后开始搜索"}
          </span>
          {searching && <Spinner className="size-3 text-primary" />}
        </div>

        {activeResult?.error && (
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            {activeResult.error}
          </p>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-background">
          {searching ? (
            <div className="flex items-center justify-center gap-2 px-4 py-10 text-sm text-muted-foreground">
              <Spinner className="size-4 text-primary" />
              正在搜索聊天记录...
            </div>
          ) : !activeResult ? (
            <div className="px-4 py-10 text-center text-sm text-muted-foreground">
              没有搜索时，这里会显示匹配的消息
            </div>
          ) : activeResult.error && hits.length === 0 ? null : hits.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-muted-foreground">
              没有找到匹配的聊天记录
            </div>
          ) : (
            <>
            <ul className="divide-y divide-border">
              {hits.map((hit) => {
                const message = hit.message;
                const messageId = getMessageId(message);
                const text = getMessageSearchText(message);
                const ranges = trimmedKeyword.length > 0 ? highlightRanges(text, trimmedKeyword) : undefined;
                const sender = message.isSelf ? "我" : getMessageSenderName(message) || "群成员";
                const conversation = conversationNames.get(hit.conversationKey) ?? hit.conversationKey;
                return (
                  <li key={hit.conversationKey + ":" + messageId}>
                    <button
                      type="button"
                      data-testid="global-search-hit"
                      data-message-id={messageId}
                      data-conversation-key={hit.conversationKey}
                      onClick={() => onOpenMessage(hit.conversationKey, messageId)}
                      className="flex h-auto w-full flex-col items-start gap-0.5 px-3 py-2 text-left transition-colors hover:bg-muted"
                    >
                      <span className="flex w-full items-center gap-1.5 font-mono text-3xs text-muted-foreground">
                        <span className="truncate font-sans font-semibold text-foreground/90">{sender}</span>
                        <span>·</span>
                        <span className="truncate font-sans">{conversation}</span>
                        <span>·</span>
                        <span className="shrink-0">{formatSmartTime(message.time || message.created_at)}</span>
                      </span>
                      <span className="line-clamp-2 w-full text-sm break-words whitespace-pre-wrap text-foreground">
                        <MessagePreviewText text={text} ranges={ranges} />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {!activeResult.complete && (
              <div className="flex justify-center border-t border-border p-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="global-search-more"
                  disabled={activeResult.loadingMore}
                  onClick={() => void loadMoreResults()}
                >
                  {activeResult.loadingMore ? <Spinner className="size-3 text-primary" /> : <ChevronsDown className="h-3 w-3" />}
                  <span>{activeResult.loadingMore ? "正在加载..." : "再显示 100 条"}</span>
                </Button>
              </div>
            )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
