"use client";

import React, { useCallback, useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, RotateCcw, RotateCw, X, ZoomIn, ZoomOut } from "lucide-react";
import { ImageActionMenu, useImageActions } from "./ImageActionMenu";
import { openOriginalMessageImage } from "@/client/im/image-actions";
import { originalImageSource, type MessageImageSource } from "@/domain/im/message-image";
import { MessageImageAccount, messageImageUrl } from "@/client/im/message-image";
import { usePageVisible } from "@/client/im/useVisibleImage";
import { Spinner } from "@/components/ui/spinner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

interface ImageViewerModalProps {
  images: readonly { id: string; source: MessageImageSource }[];
  index: number;
  onSelect: (id: string) => void;
  onClose: () => void;
  onLoadPrevious?: () => void;
  loadingPrevious?: boolean;
  previousError?: string | null;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;
/** Keyboard nudge, in viewport pixels, for one arrow-key press. */
const PAN_STEP = 40;

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function isViewerCovered(viewer: HTMLElement) {
  return viewer.hasAttribute("data-nested-dialog-open") ||
    !!viewer.closest('[inert], [aria-hidden="true"], [data-base-ui-inert]');
}

/** Icon-only viewer control: the tooltip and the accessible name are always the same string. */
function ViewerAction({
  label,
  onClick,
  children,
  disabled,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            onClick={onClick}
            disabled={disabled}
            className="rounded-full text-background/80 hover:bg-background/15 hover:text-background"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function ImageViewerContent({ popup, source, onClose, previous, next, index, total, loadingPrevious, previousError }: {
  popup: React.RefObject<HTMLDivElement | null>;
  source: MessageImageSource; onClose: () => void; previous?: () => void; next?: () => void; index: number; total: number;
  loadingPrevious?: boolean; previousError?: string | null;
}) {
  const accountId = useContext(MessageImageAccount);
  const pageVisible = usePageVisible();
  const originalSource = originalImageSource(source);
  const imageUrl = messageImageUrl(source.kind === "url" && source.previewUrl
    ? { kind: "url", url: source.previewUrl } : source, accountId);
  const originalUrl = messageImageUrl(originalSource, accountId);
  const actions = useImageActions(originalSource);
  const [rendition, setRendition] = useState<"original" | "preview" | "failed">("original");
  const [pixels, setPixels] = useState<{ width: number; height: number } | null>(null);
  const [original, setOriginal] = useState<{ url: string; busy: boolean; error?: string } | null>(null);
  const openingOriginal = original?.url === imageUrl && original.busy;
  const [scale, setScale] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const pressedMask = useRef(false);
  // Keep the dialog and its focused controls mounted while resetting the next photo's transform.
  const [viewedUrl, setViewedUrl] = useState(originalUrl);
  if (viewedUrl !== originalUrl) {
    setViewedUrl(originalUrl);
    setScale(1);
    setRotation(0);
    setPosition({ x: 0, y: 0 });
    setIsDragging(false);
    setRendition("original");
    setPixels(null);
  }

  function handleKeyDown(event: React.KeyboardEvent | KeyboardEvent) {
    const native = "nativeEvent" in event ? event.nativeEvent : event;
    if (event.defaultPrevented || native.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.shiftKey && !event.key.startsWith("Arrow") && event.key !== "+") return;

    const viewer = popup.current;
    if (!viewer || isViewerCovered(viewer)) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.isContentEditable ||
        target.closest('input, textarea, select, [role="textbox"], [role="menu"]')) return;
    // React events from a portal can reach this popup even when another dialog owns focus.
    if (target !== document.body && target.closest('[role="dialog"], [role="alertdialog"]') !== viewer) return;
    const pan = event.shiftKey;
    switch (event.key) {
      case "ArrowLeft":
        if (pan) setPosition(point => ({ ...point, x: point.x + PAN_STEP }));
        else if (!loadingPrevious) previous?.();
        break;
      case "ArrowRight":
        if (pan) setPosition(point => ({ ...point, x: point.x - PAN_STEP }));
        else next?.();
        break;
      case "ArrowUp":
        if (pan) { setPosition(point => ({ ...point, y: point.y + PAN_STEP })); break; }
        setScale(value => clampScale(value * 1.25));
        break;
      case "ArrowDown":
        if (pan) { setPosition(point => ({ ...point, y: point.y - PAN_STEP })); break; }
        setScale(value => clampScale(value / 1.25));
        break;
      case "+": case "=": setScale(value => clampScale(value * 1.25)); break;
      case "-": setScale(value => clampScale(value / 1.25)); break;
      case "0": handleReset(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const handleBodyKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.target === document.body) handleKeyDown(event);
  });

  useEffect(() => {
    // WebKit can move focus to the document when a paging button is disabled or disappears.
    window.addEventListener("keydown", handleBodyKeyDown);
    return () => window.removeEventListener("keydown", handleBodyKeyDown);
  }, []);

  // Trackpad pinch arrives as a wheel event with `ctrlKey`; it needs a gentler step than a mouse.
  const handleWheel = useCallback((event: React.WheelEvent) => {
    event.stopPropagation();
    const zoomFactor = event.ctrlKey ? 1.05 : 1.15;
    setScale((previous) =>
      clampScale(event.deltaY < 0 ? previous * zoomFactor : previous / zoomFactor)
    );
  }, []);

  const handleMouseDown = (event: React.MouseEvent) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    setIsDragging(true);
    dragStartRef.current = {
      x: event.clientX - position.x,
      y: event.clientY - position.y,
    };
  };

  const handleMouseMove = (event: React.MouseEvent) => {
    if (!isDragging) {
      return;
    }
    event.preventDefault();
    setPosition({
      x: event.clientX - dragStartRef.current.x,
      y: event.clientY - dragStartRef.current.y,
    });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleReset = () => {
    setScale(1);
    setPosition({ x: 0, y: 0 });
    setRotation(0);
  };

  const handleDoubleClick = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (scale > 1.2) {
      handleReset();
    } else {
      setScale(2);
    }
  };

  const proxiedUrl = rendition === "original" ? originalUrl : imageUrl;
  async function openOriginal() {
    const pending = { url: imageUrl, busy: true };
    setOriginal(pending);
    try {
      await openOriginalMessageImage(originalSource, accountId);
      setOriginal(current => current === pending ? null : current);
    } catch (error) {
      setOriginal(current => current === pending ? {
        url: imageUrl, busy: false, error: error instanceof Error ? error.message : "打开原图失败",
      } : current);
    }
  }
  const feedback = (original?.url === imageUrl && original.error) || previousError || actions.feedback;

  return (
    <DialogContent
      ref={popup}
      onKeyDown={handleKeyDown}
      showCloseButton={false}
      onWheel={handleWheel}
      // A lightbox is the whole viewport, so the popup's centred card geometry is replaced
      // wholesale. The scrim lives on the popup itself because it covers the backdrop entirely.
      className="fixed inset-0 z-50 size-full max-w-none translate-x-0 translate-y-0 items-center justify-center gap-0 overflow-hidden rounded-none border-0 bg-foreground/80 p-0 shadow-none backdrop-blur-md select-none sm:max-w-none"
    >
      <DialogTitle className="sr-only">图片预览</DialogTitle>
      <DialogDescription className="sr-only">
        左右方向键切换图片，上下方向键、滚轮或 +/- 缩放，Shift 加方向键或拖拽平移，双击切换缩放，0 重置，Esc 关闭。
      </DialogDescription>

      <div className="absolute top-4 right-4 z-50 flex items-center gap-2">
        <ViewerAction
          label="使用系统应用打开原图"
          onClick={openOriginal}
          disabled={openingOriginal}
        >
          {openingOriginal ? <Spinner /> : <ExternalLink className="size-4" />}
        </ViewerAction>
        <ViewerAction label="关闭 (ESC)" onClick={onClose}>
          <X className="size-5" />
        </ViewerAction>
      </div>

      <div className="absolute inset-0 flex items-center justify-center overflow-hidden"
        onPointerDownCapture={event => { pressedMask.current = event.target === event.currentTarget; }}
        onClick={event => { if (pressedMask.current && event.target === event.currentTarget) onClose(); }}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
      >
        <div
          style={{
            transform: `translate(${position.x}px, ${position.y}px) rotate(${rotation}deg)`,
          }}
          className="pointer-events-none flex shrink-0 items-center justify-center"
        >
          {pageVisible && rendition !== "failed" && <ImageActionMenu actions={actions} trigger={
            // eslint-disable-next-line @next/next/no-img-element -- authenticated message image
            <img
              key={proxiedUrl}
              src={proxiedUrl}
              alt="图片预览"
              draggable={false}
              onMouseDown={handleMouseDown}
              onDoubleClick={handleDoubleClick}
              onLoad={event => {
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                if (width && height) setPixels({ width, height });
              }}
              onError={() => {
                setPixels(null);
                setRendition(rendition === "original" && originalUrl !== imageUrl ? "preview" : "failed");
              }}
              style={pixels ? {
                // Resize the image itself so WebKit paints from the decoded source at every zoom.
                width: `min(${pixels.width * scale}px, ${85 * scale}vw, ${85 * scale * pixels.width / pixels.height}vh)`,
              } : { maxWidth: "85vw", maxHeight: "85vh" }}
              className="pointer-events-auto h-auto max-w-none cursor-grab rounded-lg object-contain shadow-2xl active:cursor-grabbing"
            />
          } />}
        </div>
      </div>

      {!pixels && rendition !== "failed" && <Spinner aria-label="正在加载图片" className="pointer-events-none absolute text-background" />}
      {rendition !== "original" && <div role="status" className="absolute top-5 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-lg bg-foreground/90 px-3 py-1 text-sm text-background">
        {rendition === "failed" ? "图片加载失败" : "原图加载失败，显示预览图"}
        <button className="underline" onClick={() => { setPixels(null); setRendition("original"); }}>重试</button>
      </div>}
      {(previous || loadingPrevious) && <div className="absolute top-1/2 left-4 -translate-y-1/2 rounded-full bg-foreground/80">
        <ViewerAction label={loadingPrevious ? "正在查找更早的图片" : "上一张"} disabled={loadingPrevious} onClick={() => previous?.()}>
          {loadingPrevious ? <Spinner /> : <ChevronLeft />}
        </ViewerAction>
      </div>}
      {next && <div className="absolute top-1/2 right-4 -translate-y-1/2 rounded-full bg-foreground/80">
        <ViewerAction label="下一张" onClick={next}><ChevronRight /></ViewerAction>
      </div>}
      <div className="absolute bottom-6 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border/20 bg-foreground/90 px-4 py-2 text-background shadow-2xl backdrop-blur-md">
        {total > 1 && <span aria-live="polite" className="whitespace-nowrap font-mono text-xs">{index + 1} / {total}</span>}
        <span className="min-w-12 px-2 py-0.5 text-center font-mono text-sm font-semibold text-background/80">
          {Math.round(scale * 100)}%
        </span>

        <Separator orientation="vertical" className="mx-1 h-4 bg-border/30" />

        <ViewerAction
          label="放大 (+)"
          onClick={() => {
            setScale((previous) => clampScale(previous * 1.25));
          }}
        >
          <ZoomIn className="size-4" />
        </ViewerAction>
        <ViewerAction
          label="缩小 (-)"
          onClick={() => {
            setScale((previous) => clampScale(previous * 0.8));
          }}
        >
          <ZoomOut className="size-4" />
        </ViewerAction>
        <ViewerAction label="重置缩放与位置 (0)" onClick={handleReset}>
          <RotateCcw className="size-4" />
        </ViewerAction>
        <ViewerAction
          label="顺时针旋转 90°"
          onClick={() => {
            setRotation((previous) => (previous + 90) % 360);
          }}
        >
          <RotateCw className="size-4" />
        </ViewerAction>

        <Separator orientation="vertical" className="mx-1 h-4 bg-border/30" />

        <ViewerAction label="保存图片" onClick={actions.save}><Download className="size-4" /></ViewerAction>
      </div>
      {feedback && <p role="status" className="pointer-events-none absolute bottom-20 left-1/2 -translate-x-1/2 rounded-lg bg-foreground/90 px-3 py-1.5 text-sm text-background">{feedback}</p>}
    </DialogContent>
  );
}

export function ImageViewerModal({ images, index, onSelect, onClose, onLoadPrevious, loadingPrevious, previousError }: ImageViewerModalProps) {
  const popup = useRef<HTMLDivElement>(null);
  if (index < 0) return null;

  return (
    <Dialog
      open
      onOpenChange={(nextOpen, details) => {
        // A reopened context menu can be visible one frame before it receives focus.
        if (details.reason === "escape-key" && popup.current && isViewerCovered(popup.current)) {
          details.cancel();
          details.allowPropagation();
          return;
        }
        if (!nextOpen) {
          onClose();
        }
      }}
    >
      <ImageViewerContent popup={popup} source={images[index].source} onClose={onClose}
        index={index} total={images.length}
        previous={index > 0 ? () => onSelect(images[index - 1].id) : onLoadPrevious}
        loadingPrevious={loadingPrevious} previousError={previousError}
        next={index + 1 < images.length ? () => onSelect(images[index + 1].id) : undefined} />
    </Dialog>
  );
}
