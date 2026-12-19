"use client";

import React, { useMemo, useRef, useState } from "react";
import { RefreshCw, Search, Star, Trash2, X } from "lucide-react";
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
import { formatSmartTime } from "@/lib/utils";
import type { FavoriteView } from "@/types/api";
import { MessagePreviewText } from "./MessageInlineText";

interface FavoritesDialogProps {
  isOpen: boolean;
  onClose: () => void;
  favorites: FavoriteView[];
  loading: boolean;
  error: string | null;
  /** Close this dialog and jump to the source message in its conversation. */
  onOpenMessage: (favorite: FavoriteView) => void;
  onRemove: (favorite: FavoriteView) => void;
  onRefresh: () => void;
}

interface PanelBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

type GestureMode = "move" | "resize";

const BOUNDS_KEY = "weibo-im.favorites-panel.bounds";
const MIN_WIDTH = 380;
const MIN_HEIGHT = 340;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function defaultBounds(): PanelBounds {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const w = Math.min(640, Math.max(MIN_WIDTH, viewportWidth - 48));
  const h = Math.min(660, Math.max(MIN_HEIGHT, viewportHeight - 80));
  return {
    x: Math.round((viewportWidth - w) / 2),
    y: Math.round(Math.max(12, (viewportHeight - h) / 2)),
    w,
    h,
  };
}

/** Restore the last dragged/resized geometry, clamped into the current window. */
function initialBounds(): PanelBounds {
  const fallback = defaultBounds();
  try {
    const raw = localStorage.getItem(BOUNDS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PanelBounds>;
    if (![parsed.x, parsed.y, parsed.w, parsed.h].every((value) => typeof value === "number" && Number.isFinite(value))) {
      return fallback;
    }
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const w = clamp(parsed.w as number, MIN_WIDTH, Math.max(MIN_WIDTH, viewportWidth - 16));
    const h = clamp(parsed.h as number, MIN_HEIGHT, Math.max(MIN_HEIGHT, viewportHeight - 16));
    return {
      w,
      h,
      x: clamp(parsed.x as number, Math.min(0, 120 - w), Math.max(0, viewportWidth - 80)),
      y: clamp(parsed.y as number, 0, Math.max(0, viewportHeight - 48)),
    };
  } catch {
    return fallback;
  }
}

/**
 * All bookmarked messages in one place, newest bookmark first. The rows render the snapshot
 * captured on save, so an entry stays readable after the original is recalled or evicted.
 *
 * This is a free-floating panel rather than a centered modal: drag its header to move it, drag
 * the bottom-right corner to resize it (the geometry is remembered), and type in the search box
 * to filter saved entries by text, sender or conversation. It is opened as its own dialog root
 * per open, so the panel restores its saved geometry each time without an effect.
 */
export function FavoritesDialog(props: FavoritesDialogProps) {
  return props.isOpen ? <FavoritesWindow {...props} /> : null;
}

function FavoritesWindow({
  onClose,
  favorites,
  loading,
  error,
  onOpenMessage,
  onRemove,
  onRefresh,
}: Omit<FavoritesDialogProps, "isOpen">) {
  const [bounds, setBounds] = useState<PanelBounds>(initialBounds);
  const boundsRef = useRef(bounds);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    orig: PanelBounds;
    mode: GestureMode;
  } | null>(null);
  const [filter, setFilter] = useState("");

  const trimmedFilter = filter.trim().toLowerCase();
  const visible = useMemo(() => {
    if (trimmedFilter.length === 0) return favorites;
    return favorites.filter((favorite) =>
      favorite.text.toLowerCase().includes(trimmedFilter) ||
      favorite.senderName.toLowerCase().includes(trimmedFilter) ||
      favorite.conversationName.toLowerCase().includes(trimmedFilter)
    );
  }, [favorites, trimmedFilter]);

  function commitBounds(next: PanelBounds) {
    boundsRef.current = next;
    setBounds(next);
  }

  function beginGesture(event: React.PointerEvent<HTMLElement>, mode: GestureMode) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      orig: { ...boundsRef.current },
      mode,
    };
  }

  function moveGesture(event: React.PointerEvent<HTMLElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    const { orig } = gesture;
    if (gesture.mode === "move") {
      commitBounds({
        ...orig,
        x: clamp(orig.x + dx, Math.min(0, 120 - orig.w), Math.max(0, window.innerWidth - 80)),
        y: clamp(orig.y + dy, 0, Math.max(0, window.innerHeight - 48)),
      });
    } else {
      commitBounds({
        ...orig,
        w: clamp(orig.w + dx, MIN_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - orig.x - 8)),
        h: clamp(orig.h + dy, MIN_HEIGHT, Math.max(MIN_HEIGHT, window.innerHeight - orig.y - 8)),
      });
    }
  }

  function endGesture(event: React.PointerEvent<HTMLElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // Release can fail when the pointer already left the element.
    }
    try {
      localStorage.setItem(BOUNDS_KEY, JSON.stringify(boundsRef.current));
    } catch {
      // Remembering geometry is a convenience; the panel works without it.
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-testid="favorites-dialog"
        style={{
          left: bounds.x,
          top: bounds.y,
          width: bounds.w,
          height: bounds.h,
          // Tailwind v4 positions this popup with the individual `translate` property; both
          // transform and translate must be neutralised before left/top become the real corner.
          transform: "none",
          translate: "none",
          maxWidth: "none",
          maxHeight: "none",
        }}
        className="gap-0 overflow-hidden p-0"
      >
        <div
          data-testid="favorites-drag-handle"
          title="按住拖动收藏夹窗口"
          onPointerDown={(event) => beginGesture(event, "move")}
          onPointerMove={moveGesture}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          className="flex shrink-0 cursor-move touch-none items-start justify-between gap-3 border-b border-border bg-surface-raised px-4 pt-3 pb-2.5 select-none"
        >
          <DialogHeader className="min-w-0 gap-0.5">
            <DialogTitle className="flex items-center gap-1.5 text-base font-semibold">
              <Star className="size-4 fill-warning text-warning" />
              收藏夹
            </DialogTitle>
            <DialogDescription className="line-clamp-2 text-2xs">
              收藏保存在本机，原消息撤回或删除后仍可查看快照。拖动顶部可移动窗口，拖右下角可调整大小。
            </DialogDescription>
          </DialogHeader>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="关闭收藏夹"
            title="关闭 (Esc)"
            data-testid="favorites-close"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={onClose}
            className="-mr-1 shrink-0 text-muted-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>

        <div className="flex shrink-0 items-center gap-2 px-4 pt-2.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid="favorite-search-input"
              value={filter}
              autoFocus
              aria-label="搜索收藏内容"
              placeholder="搜索收藏内容、发言人、群名"
              onChange={(event) => setFilter(event.target.value)}
              className="h-8 bg-card pr-7 pl-8 text-sm"
            />
            {filter.length > 0 && (
              <button
                type="button"
                aria-label="清空收藏搜索"
                data-testid="favorite-search-clear"
                onClick={() => setFilter("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="favorites-refresh"
            onClick={onRefresh}
            disabled={loading}
          >
            {loading ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
            <span>刷新</span>
          </Button>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-1.5 text-2xs text-muted-foreground">
          <span data-testid="favorites-count">
            {trimmedFilter.length > 0
              ? "匹配 " + visible.length + " / 共 " + favorites.length + " 条"
              : "共 " + favorites.length + " 条收藏"}
          </span>
          {trimmedFilter.length > 0 && <span>按正文、发言人、群聊名称筛选</span>}
        </div>

        {error && (
          <p role="alert" className="mx-4 mt-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            {error}
          </p>
        )}

        <div className="mt-2 min-h-0 flex-1 overflow-y-auto border-t border-border bg-background">
          {loading && favorites.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-4 py-10 text-sm text-muted-foreground">
              <Spinner className="size-4 text-primary" />
              正在加载收藏...
            </div>
          ) : favorites.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-muted-foreground">
              还没有收藏消息。把鼠标移到消息上点星标，或右键消息选择「收藏消息」。
            </div>
          ) : visible.length === 0 ? (
            <div data-testid="favorites-no-match" className="px-4 py-10 text-center text-sm text-muted-foreground">
              没有匹配「{filter.trim()}」的收藏
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {visible.map((favorite) => (
                <li
                  key={favorite.conversationKey + ":" + favorite.messageId}
                  data-testid="favorite-row"
                  data-message-id={favorite.messageId}
                  className="flex items-start gap-2.5 px-3 py-2.5"
                >
                  <Star className="mt-1 size-3.5 shrink-0 fill-warning text-warning" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-muted-foreground">
                      <span className="font-semibold text-foreground">{favorite.senderName || "群成员"}</span>
                      <span>·</span>
                      <span className="max-w-[15rem] truncate" title={favorite.conversationName}>
                        {favorite.conversationName}
                      </span>
                      <span>·</span>
                      <span>{formatSmartTime(favorite.favoritedAt)} 收藏</span>
                    </div>
                    <p className="mt-1 line-clamp-4 text-sm break-words whitespace-pre-wrap text-foreground">
                      <MessagePreviewText text={favorite.text} />
                    </p>
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <Button type="button" size="xs" variant="outline" onClick={() => onOpenMessage(favorite)}>
                        查看原文
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => onRemove(favorite)}
                      >
                        <Trash2 className="size-3" />
                        移除收藏
                      </Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div
          data-testid="favorites-resize-handle"
          title="拖动调整窗口大小"
          onPointerDown={(event) => beginGesture(event, "resize")}
          onPointerMove={moveGesture}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          className="absolute right-0 bottom-0 z-10 flex size-4 cursor-nwse-resize touch-none items-end justify-end p-0.5 text-muted-foreground/70 hover:text-foreground"
        >
          <svg viewBox="0 0 10 10" className="size-2.5" aria-hidden>
            <path d="M9 1 1 9M9 5 5 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" fill="none" />
          </svg>
        </div>
      </DialogContent>
    </Dialog>
  );
}
