"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { parseConversationKey } from "@/domain/im/conversation";
import { getMessageId, resolveMessageImage } from "@/domain/im/message";
import type { MessageImageSource } from "@/domain/im/message-image";
import { classifyMessage } from "@/domain/im/message-kind";
import type { WeiboMessage } from "@/types/im";
import { fetchMessages } from "./transport";

interface GalleryImage { id: string; source: MessageImageSource }
interface ImageHistory {
  images: GalleryImage[];
  /** Undefined starts at the chat window; null means we reached the beginning. */
  before?: string | null;
}

function conversationImages(messages: WeiboMessage[], selectedId?: string): GalleryImage[] {
  const images: GalleryImage[] = [];
  for (const message of messages) {
    const id = getMessageId(message);
    if (!id || (id !== selectedId && (message.kind ?? classifyMessage(message)) !== "chat")) continue;
    const source = resolveMessageImage(message);
    if (source) images.push({ id, source });
  }
  return images;
}

/** Scoped to the pane's account/conversation key. Paging photos leaves the chat window in place. */
export function useConversationImages(accountId: string, conversationKey: string | null,
  messages: WeiboMessage[], chatCursor: string | null, historyBusy: boolean) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [history, setHistory] = useState<ImageHistory>({ images: [] });
  const [loadingPrevious, setLoadingPrevious] = useState(false);
  const [previousError, setPreviousError] = useState<string | null>(null);
  const scan = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    scan.current?.abort();
    scan.current = null;
  }, [selectedId]);

  const images = useMemo(() => {
    if (!selectedId) return [];
    const loaded = conversationImages(messages, selectedId);
    if (!history.images.length) return loaded;
    const chatIds = new Set(messages.map(getMessageId));
    return [...history.images.filter(image => !chatIds.has(image.id)), ...loaded];
  }, [messages, selectedId, history.images]);

  const selectImage = useCallback((id: string | null) => {
    setLoadingPrevious(false);
    setPreviousError(null);
    setSelectedId(id);
    if (id === null) setHistory({ images: [] });
  }, []);

  const selectedIndex = images.findIndex(image => image.id === selectedId);
  // Reset the selection before rendering when a refreshed message loses its image.
  if (selectedId !== null && selectedIndex < 0) selectImage(null);

  const before = history.before === undefined ? chatCursor : history.before;
  async function loadPrevious() {
    if (scan.current || historyBusy || !accountId || !conversationKey || !before ||
        !selectedId || selectedId !== images[0]?.id) return;
    const request = new AbortController();
    scan.current = request;
    setLoadingPrevious(true);
    setPreviousError(null);
    const known = new Set([...messages.map(getMessageId), ...history.images.map(image => image.id)]);
    let cursor = before;
    try {
      while (!request.signal.aborted) {
        const page = await fetchMessages({ ...parseConversationKey(conversationKey),
          maxMid: cursor, count: 100, signal: request.signal, expectedAccountId: accountId });
        if (request.signal.aborted) return;
        const next = page.hasMore ? page.nextCursor : null;
        // WebIM IDs are 64-bit decimals. Even a page containing only hidden notices
        // advances via its raw cursor; a stalled or reversed cursor must stay retryable.
        if (page.hasMore && (!next || !/^\d+$/.test(next) || BigInt(next) >= BigInt(cursor))) {
          throw new Error("历史消息游标没有向前推进，请重试");
        }
        const found = conversationImages(page.messages).filter(image => !known.has(image.id));
        setHistory(prior => ({ before: next, images: found.length ? [...found, ...prior.images] : prior.images }));
        if (found.length) {
          setSelectedId(found[found.length - 1].id);
          break;
        }
        if (!next) break;
        cursor = next;
      }
    } catch (error) {
      if (!request.signal.aborted) setPreviousError(error instanceof Error ? error.message : "更早图片加载失败，请重试");
    } finally {
      if (scan.current === request) {
        scan.current = null;
        setLoadingPrevious(false);
      }
    }
  }

  return {
    images, selectedIndex, selectImage, loadingPrevious, previousError,
    onLoadPrevious: before && !historyBusy && selectedId && selectedId === images[0]?.id ? loadPrevious : undefined,
  };
}
