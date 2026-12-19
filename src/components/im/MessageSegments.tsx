"use client";

import { OfflineFiles } from "@/components/backup/OfflineFiles";
import { offlineResourceUrl } from "@/components/backup/api";
import React from "react";
import { Download, ExternalLink, FileArchive, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DEFAULT_POST_COVER, type MessageSegment, type TextSegment } from "@/domain/im/message-body";
import { highlightRanges } from "@/domain/im/search";
import { HighlightedText, MessageInlineText } from "./MessageInlineText";
import { ImageActionMenu, useImageActions } from "./ImageActionMenu";
import { weiboFileUrl } from "@/domain/im/message";
import { originalImageSource, type MessageImageSource } from "@/domain/im/message-image";
import { MessageImageAccount, MessageImagesVisible, messageImageUrl } from "@/client/im/message-image";
import { DownloadScope, observeDownload, startDownload } from "@/client/im/attachment-download";
import { isDesktopApp } from "@/client/desktop/login";
import { useVisibleImage } from "@/client/im/useVisibleImage";
import { MessageVideo } from "./MessageVideo";
import { FILE_TOO_LARGE_MESSAGE, MAX_FILE_BYTES } from "@/domain/im/file-download";
import { TextActionMenu } from "./TextActionMenu";

/**
 * The body of a message, drawn segment by segment (ADR-0004 §II).
 *
 * The render layer used to ask "is this body the string `分享图片`?" to decide whether to print the
 * text, and separately whether `resolveImageUrl` happened to hit — so a mixed text+image message
 * lost one half or the other. Here text, image and link card are three parallel segments produced
 * upstream by `buildMessageBody`; this file only paints whatever it is handed, in order, and can
 * neither drop a segment nor let one suppress another.
 */

/** Weibo image hosts reject cross-origin reads, so every remote image goes through the proxy. */
function toProxiedUrl(rawUrl: string): string {
  return "/api/avatar?url=" + encodeURIComponent(rawUrl);
}

function CardThumbnail({ url, fallbackUrl, local, width, height }: {
  url: string; fallbackUrl?: string; local?: string; width?: number; height?: number;
}) {
  const [source, setSource] = React.useState<string | null>(url);
  if (!source) return null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- proxied upstream card thumbnail.
    <img
      src={local ?? toProxiedUrl(source)}
      alt={source === DEFAULT_POST_COVER ? "" : "缩略图"}
      width={width ?? 40}
      height={height ?? 40}
      loading="lazy"
      decoding="async"
      fetchPriority="low"
      className="h-10 w-10 flex-shrink-0 rounded object-cover"
      onError={() => {
        if (local) setSource(null);
        else if (source === url && fallbackUrl) setSource(fallbackUrl);
        else setSource(source === DEFAULT_POST_COVER ? null : DEFAULT_POST_COVER);
      }}
    />
  );
}

function TextSegmentContent({ segment, query }: { segment: TextSegment; query: string }) {
  return <MessageInlineText text={segment.text} runs={segment.runs}
    ranges={query ? highlightRanges(segment.text, query) : []} interactiveLinks />;
}

function downloadUrl(rawUrl: string, messageId: string, statusOnly = false): string {
  const parameters = new URLSearchParams({ url: rawUrl, messageId });
  if (statusOnly) parameters.set("statusOnly", "1");
  return "/api/file?" + parameters.toString();
}

function downloadErrorMessage(payload: unknown): string {
  if (
    payload && typeof payload === "object" &&
    "error" in payload && payload.error && typeof payload.error === "object" &&
    "message" in payload.error && typeof payload.error.message === "string"
  ) {
    return payload.error.message;
  }
  return "文件下载失败，请稍后重试";
}

function downloadErrorCode(payload: unknown): string | null {
  if (
    payload && typeof payload === "object" &&
    "error" in payload && payload.error && typeof payload.error === "object" &&
    "code" in payload.error && typeof payload.error.code === "string"
  ) {
    return payload.error.code;
  }
  return null;
}

function downloadFailureHint(payload: unknown): string {
  const message = downloadErrorMessage(payload);
  // Some codes cover several causes. Only match known variants and render local copy.
  switch (downloadErrorCode(payload)) {
    case "FILE_DIALOG_ERROR":
      return "\u65e0\u6cd5\u6253\u5f00\u53e6\u5b58\u4e3a\u7a97\u53e3\uff0c\u8bf7\u91cd\u8bd5";
    case "FILE_TARGET_CHANGED":
      return "\u4fdd\u5b58\u4f4d\u7f6e\u6216\u6587\u4ef6\u5df2\u53d8\u5316\uff0c\u8bf7\u91cd\u65b0\u9009\u62e9";
    case "FILE_RECOVERY":
      return "\u672a\u80fd\u66ff\u6362\uff0c\u8bf7\u5728\u6240\u9009\u76ee\u5f55\u7684 Weibo-Recovery- \u6587\u4ef6\u5939\u4e2d\u67e5\u627e previous \u6587\u4ef6";
    case "FILE_TARGET_ERROR":
      return "\u5199\u5165\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u6240\u9009\u4f4d\u7f6e\u7684\u6587\u4ef6\u3001\u6743\u9650\u548c\u5269\u4f59\u7a7a\u95f4\u540e\u91cd\u8bd5";
    case "FILE_TARGET_RECORD_ERROR":
      return "\u65e0\u6cd5\u4fdd\u5b58\u4e0b\u8f7d\u8bb0\u5f55\uff0c\u8bf7\u68c0\u67e5\u6240\u9009\u6587\u4ef6\u540e\u91cd\u8bd5";
    case "UPSTREAM_TIMEOUT":
      return "\u4e0b\u8f7d\u8d85\u65f6\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5";
    case "UPSTREAM_ERROR":
      return "\u6587\u4ef6\u4f20\u8f93\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5";
    case "PROTOCOL_ERROR":
      if (message === FILE_TOO_LARGE_MESSAGE) {
        return `\u6587\u4ef6\u8d85\u8fc7 ${MAX_FILE_BYTES / 1024 / 1024} MiB\uff0c\u8bf7\u8054\u7cfb\u5bf9\u65b9\u53d1\u9001\u8f83\u5c0f\u7684\u6587\u4ef6`;
      }
      return message === "\u6587\u4ef6\u4e0d\u5b8c\u6574\uff0c\u8bf7\u91cd\u8bd5"
        ? "\u6587\u4ef6\u4e0d\u5b8c\u6574\uff0c\u8bf7\u91cd\u8bd5"
        : "\u65e0\u6cd5\u83b7\u53d6\u6709\u6548\u6587\u4ef6\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5";
    case "SESSION_MISSING":
    case "SESSION_EXPIRED":
      return "\u8bf7\u91cd\u65b0\u767b\u5f55\u540e\u4e0b\u8f7d";
    case "FILE_SAVE_ERROR":
      switch (message) {
        case "\u65e0\u6cd5\u521b\u5efa\u4e0b\u8f7d\u6587\u4ef6\u5939":
          return "\u65e0\u6cd5\u521b\u5efa\u4e0b\u8f7d\u6587\u4ef6\u5939\uff0c\u8bf7\u68c0\u67e5\u6743\u9650\u540e\u91cd\u8bd5";
        case "\u65e0\u6cd5\u5728\u4e0b\u8f7d\u6587\u4ef6\u5939\u521b\u5efa\u6587\u4ef6":
          return "\u65e0\u6cd5\u5728\u4e0b\u8f7d\u6587\u4ef6\u5939\u521b\u5efa\u6587\u4ef6\uff0c\u8bf7\u68c0\u67e5\u6743\u9650\u548c\u7a7a\u95f4\u540e\u91cd\u8bd5";
        case "\u4e0b\u8f7d\u6587\u4ef6\u5939\u4e2d\u540c\u540d\u6587\u4ef6\u8fc7\u591a":
          return "\u4e0b\u8f7d\u6587\u4ef6\u5939\u4e2d\u540c\u540d\u6587\u4ef6\u8fc7\u591a\uff0c\u8bf7\u6574\u7406\u540e\u91cd\u8bd5";
        case "\u5199\u5165\u5931\u8d25\uff0c\u4e0b\u8f7d\u76ee\u5f55\u53ef\u80fd\u7559\u6709\u4e0d\u5b8c\u6574\u6587\u4ef6\uff0c\u8bf7\u91cd\u8bd5":
          return "\u5199\u5165\u5931\u8d25\uff0c\u4e0b\u8f7d\u6587\u4ef6\u5939\u53ef\u80fd\u7559\u6709\u4e0d\u5b8c\u6574\u6587\u4ef6\uff0c\u8bf7\u68c0\u67e5\u540e\u91cd\u8bd5";
        default:
          return "\u5199\u5165\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u548c\u5269\u4f59\u7a7a\u95f4\u540e\u91cd\u8bd5";
      }
    case "FILE_RECORD_ERROR":
      return "\u65e0\u6cd5\u4fdd\u5b58\u4e0b\u8f7d\u8bb0\u5f55\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u540e\u91cd\u8bd5";
    default:
      if (isDesktopApp()) return "\u65e0\u6cd5\u786e\u8ba4\u662f\u5426\u5df2\u4fdd\u5b58\uff0c\u8bf7\u68c0\u67e5\u6240\u9009\u4f4d\u7f6e\u540e\u91cd\u8bd5";
      return "\u65e0\u6cd5\u786e\u8ba4\u662f\u5426\u5df2\u4fdd\u5b58\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u540e\u91cd\u8bd5";
  }
}

function formatFileSize(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}

interface FileResponsePayload {
  file?: {
    selected?: boolean;
    byteLength?: number | null;
    filename?: string;
  };
  download?: {
    status?: string;
  } | null;
}

function fileDetails(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("file" in payload)) return null;
  const file = (payload as FileResponsePayload).file;
  if (!file || typeof file.filename !== "string" || file.filename.length === 0) return null;
  return {
    byteLength: typeof file.byteLength === "number" ? file.byteLength : null,
    filename: file.filename,
    selected: file.selected === true,
  };
}

function isSavedDownload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || !("download" in payload)) return false;
  return (payload as FileResponsePayload).download?.status === "saved";
}

async function downloadFile(messageId: string, url: string, suggestedName: string) {
  const response = await fetch("/api/file", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(isDesktopApp()
      ? { action: "saveAs", messageId, url, suggestedName }
      : { action: "download", messageId, url }),
  }).catch(() => null);
  if (!response) throw new Error(downloadFailureHint(null));
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(downloadFailureHint(payload));
  if ((payload as FileResponsePayload | null)?.download?.status === "cancelled") return null;
  const saved = fileDetails(payload);
  if (!saved || saved.byteLength === null || saved.byteLength <= 0) {
    throw new Error(downloadFailureHint(null));
  }
  return { ...saved, byteLength: saved.byteLength };
}

function FileSegment({
  downloadKey,
  caption,
  compact,
  label,
  messageId,
  query,
  url,
}: Extract<MessageSegment, { kind: "file" }> & {
  caption?: TextSegment; compact?: boolean; downloadKey: string; messageId: string; query: string;
}) {
  const [state, setState] = React.useState<"idle" | "downloading" | "saved" | "opening">("idle");
  const [error, setError] = React.useState("");
  const [metadataState, setMetadataState] = React.useState<"loading" | "ready" | "failed">("loading");
  const [details, setDetails] = React.useState<NonNullable<FileResponsePayload["file"]> | null>(null);
  const stateRef = React.useRef(state);
  const busyRef = React.useRef(false);
  const requestRevisionRef = React.useRef(0);

  const transition = React.useCallback((next: typeof state) => {
    stateRef.current = next;
    setState(next);
  }, []);

  React.useLayoutEffect(() => observeDownload(downloadKey, update => {
    ++requestRevisionRef.current;
    busyRef.current = update.state === "downloading";
    setError(update.state === "failed" ? update.error : "");
    if (update.state === "idle") setMetadataState(current => current === "loading" ? "ready" : current);
    if (update.state === "saved") {
      setDetails(update.file);
      setMetadataState("ready");
    }
    transition(update.state === "failed" ? "idle" : update.state);
  }), [downloadKey, transition]);

  const refreshStatus = React.useCallback(async (
    statusOnly: boolean,
    signal?: AbortSignal
  ) => {
    const revision = ++requestRevisionRef.current;
    try {
      const response = await fetch(downloadUrl(url, messageId, statusOnly), {
        credentials: "same-origin",
        signal,
      });
      const payload: unknown = await response.json();
      if (!response.ok) throw new Error(downloadErrorMessage(payload));
      if (revision !== requestRevisionRef.current) return;

      const nextDetails = fileDetails(payload);
      if (nextDetails) {
        setDetails(nextDetails);
        setMetadataState("ready");
      } else if (!statusOnly) {
        throw new Error("文件信息不可用");
      }
      if (isSavedDownload(payload)) {
        setError("");
        transition("saved");
      } else if (stateRef.current === "saved" || stateRef.current === "opening") {
        setError("文件已被移动或删除，请重新下载");
        transition("idle");
      }
    } catch (cause: unknown) {
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      if (!statusOnly && revision === requestRevisionRef.current) {
        setMetadataState("failed");
      }
    }
  }, [messageId, transition, url]);

  React.useEffect(() => {
    const controller = new AbortController();
    const initialCheck = window.setTimeout(() => {
      if (!busyRef.current) void refreshStatus(Boolean(compact), controller.signal);
    }, 0);

    const revalidateWhenVisible = () => {
      if (
        document.visibilityState === "visible" &&
        stateRef.current === "saved" &&
        !busyRef.current
      ) {
        void refreshStatus(true, controller.signal);
      }
    };
    window.addEventListener("focus", revalidateWhenVisible);
    document.addEventListener("visibilitychange", revalidateWhenVisible);
    return () => {
      window.clearTimeout(initialCheck);
      controller.abort();
      window.removeEventListener("focus", revalidateWhenVisible);
      document.removeEventListener("visibilitychange", revalidateWhenVisible);
    };
  }, [compact, refreshStatus]);

  function saveFile() {
    if (busyRef.current) return;
    void startDownload(downloadKey, () => downloadFile(messageId, url, details?.filename || (compact ? "video.mp4" : label)));
  }

  async function openFile() {
    if (busyRef.current) return;
    busyRef.current = true;
    const revision = ++requestRevisionRef.current;
    transition("opening");
    setError("");
    try {
      const response = await fetch("/api/file", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reveal", messageId, url }),
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        // The generic fallback below covers an intermediary that returned no JSON body.
      }
      if (!response.ok) {
        const failure = new Error(downloadErrorMessage(payload)) as Error & { code?: string };
        failure.code = downloadErrorCode(payload) ?? undefined;
        throw failure;
      }
      if (revision !== requestRevisionRef.current) return;
      transition("saved");
    } catch (cause: unknown) {
      if (revision !== requestRevisionRef.current) return;
      const failure = cause as Error & { code?: string };
      setError(failure.message || "无法在系统文件管理器中定位该文件，请稍后重试");
      transition(failure.code === "FILE_NOT_FOUND" ? "idle" : "saved");
    } finally {
      busyRef.current = false;
    }
  }

  const statusText = error || (state === "downloading"
    ? "正在下载并保存…"
    : state === "opening"
      ? "正在系统文件管理器中定位…"
      : state === "saved"
        ? `${details?.selected ? "\u5df2\u4fdd\u5b58" : "已保存到下载文件夹"} · ${formatFileSize(details?.byteLength || 0)}`
        : metadataState === "loading"
          ? "正在读取文件信息…"
          : metadataState === "failed"
            ? "文件信息暂不可用，可直接重试下载"
            : details?.byteLength == null
              ? "文件附件"
              : formatFileSize(details.byteLength));
  const filename = details?.filename || label;
  if (compact) {
    const actionLabel = state !== "saved" ? "下载视频" : details?.selected
      ? `\u5728\u6587\u4ef6\u7ba1\u7406\u5668\u4e2d\u663e\u793a ${filename}` : "在访达中显示视频";
    return <>
      {error && <span role="alert" className="max-w-56 text-xs">{error}</span>}
      <button type="button" aria-label={actionLabel} title={actionLabel}
        disabled={state === "downloading" || state === "opening"}
        className="grid size-8 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-2"
        onClick={() => { void (state === "saved" ? openFile() : saveFile()); }}>
        {state === "downloading" || state === "opening" ? <LoaderCircle className="size-4 animate-spin" /> :
          state === "saved" ? <ExternalLink className="size-4" /> : <Download className="size-4" />}
      </button>
    </>;
  }
  const chip = (
    <span
      data-slot="message-file"
      className="mt-1.5 flex w-full max-w-sm items-center gap-2 rounded-lg border border-border bg-secondary px-2.5 py-2"
    >
      <FileArchive className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-foreground">
          <HighlightedText text={filename} ranges={query ? highlightRanges(filename, query) : []} />
        </span>
        <span
          aria-live="polite"
          className="block min-h-4 whitespace-normal text-2xs text-muted-foreground"
          title={statusText}
        >
          {statusText}
        </span>
      </span>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-slot="message-file-download"
        disabled={state === "downloading" || state === "opening"}
        onClick={() => { void (state === "saved" ? openFile() : saveFile()); }}
      >
        {state === "downloading" || state === "opening"
          ? <LoaderCircle className="animate-spin" />
          : state === "saved" ? <ExternalLink /> : <Download />}
        {state === "saved" ? "打开" : "下载"}
      </Button>
    </span>
  );
  if (!caption || caption.text === filename || caption.text === "文件消息") return chip;
  return (
    <>
      <TextActionMenu text={caption.text} trigger={<p data-slot="message-text" className="break-words whitespace-pre-wrap">
        <TextSegmentContent segment={caption} query={query} />
      </p>} />
      {chip}
    </>
  );
}

function VisibleMessageImage({ originalUrl, previewUrl }: { originalUrl: string; previewUrl: string }) {
  const [rendition, setRendition] = React.useState<"original" | "preview" | "failed">("original");
  if (rendition === "failed") return <span role="status" className="flex h-full items-center justify-center text-xs text-muted-foreground">图片加载失败，点击预览重试</span>;
  return <>
    {/* eslint-disable-next-line @next/next/no-img-element -- authenticated message image */}
    <img src={rendition === "original" ? originalUrl : previewUrl} alt="消息图片" loading="lazy" decoding="async" fetchPriority="low"
      onError={() => setRendition(rendition === "original" && previewUrl !== originalUrl ? "preview" : "failed")}
      className="h-full w-full cursor-zoom-in object-contain transition-transform hover:scale-101" />
    {rendition === "preview" && <span className="absolute bottom-0 inset-x-0 bg-background/90 text-xs">原图加载失败，显示预览图</span>}
  </>;
}

function MessageImage({ source, messageId, onOpen }: {
  source: MessageImageSource; messageId: string; onOpen: (id: string) => void;
}) {
  const accountId = React.useContext(MessageImageAccount);
  const { ref, visible } = useVisibleImage(React.useContext(MessageImagesVisible));
  const original = originalImageSource(source);
  const actions = useImageActions(original);
  const originalUrl = messageImageUrl(original, accountId);
  const previewUrl = source.kind === "url" && source.previewUrl
    ? messageImageUrl({ kind: "url", url: source.previewUrl }, accountId) : messageImageUrl(source, accountId);
  return (
    <>
      <ImageActionMenu actions={actions} trigger={
        <Button type="button" variant="ghost" data-slot="message-image" onClick={() => onOpen(messageId)}
          title="点击放大预览" className="mt-1.5 h-auto w-48 max-w-full flex-col items-stretch gap-0 overflow-hidden rounded-xl border border-border bg-secondary p-0 shadow-2xs hover:bg-secondary">
          <span ref={ref} className="relative block aspect-4/3 w-full overflow-hidden bg-muted">
            {visible && <VisibleMessageImage key={originalUrl + "|" + previewUrl} originalUrl={originalUrl} previewUrl={previewUrl} />}
          </span>
        </Button>
      } />
      {actions.feedback && <span role="status" className="block text-xs text-muted-foreground">{actions.feedback}</span>}
    </>
  );
}

interface MessageSegmentsProps {
  textMenu?: string;
  offlineFiles?: import("@/types/im").OfflineAttachment[];
  messageId: string;
  segments: MessageSegment[];
  /**
   * The live search query, if any. Ranges are recomputed per text segment rather than reusing the
   * `SearchMatch.ranges` from the pane: those index into the whole joined body, and a segment is
   * only a slice of it.
   */
  highlightQuery?: string;
  onOpenImage: (messageId: string) => void;
  /**
   * Rendered as the last thing inside the last text segment — the bubble's timestamp.
   *
   * It has to be *inside* that paragraph, not after it: a floated span at the end of the flow
   * shares the final line when that line has room and drops to its own line only when it does
   * not, which is the whole point of putting the clock in the corner instead of on a row of its
   * own. The caller passes it only when the last segment is text; see `MessageBubble`.
   */
  trailing?: React.ReactNode;
}

export function MessageSegments({
  textMenu,
  offlineFiles,
  messageId,
  segments,
  highlightQuery,
  onOpenImage,
  trailing,
}: MessageSegmentsProps) {
  const scope = React.useContext(DownloadScope);
  const query = highlightQuery?.trim() ?? "";
  const lastIndex = segments.length - 1;
  let mediaSlot = 0;
  function withTextMenu(element: React.ReactElement) {
    return textMenu === undefined ? element : <TextActionMenu key={element.key} text={textMenu} trigger={element} />;
  }

  return (
    <>
      {segments.map((segment, segmentIndex) => {
        if (segment.kind === "text") {
          // A file body can be its filename or a caption. Only the file renderer knows the
          // filename returned by metadata; keep the source text in the searchable message.
          const next = segments[segmentIndex + 1];
          if (next?.kind === "file" && next.label === segment.text) return null;
          return withTextMenu(
            <p
              key={segmentIndex}
              data-slot="message-text"
              // `whitespace-pre-wrap` is the whole fix for the swallowed line breaks: the body is
              // authored with newlines and HTML collapses them by default.
              className="break-words whitespace-pre-wrap"
            >
              <TextSegmentContent segment={segment} query={query} />
              {segmentIndex === lastIndex && trailing}
            </p>
          );
        }

        const hasMedia = segment.kind !== "link-card" || !!segment.imageUrl;
        const slot = hasMedia ? mediaSlot++ : -1;
        const offline = offlineFiles?.find(file => file.slot === slot);
        if (offline && segment.kind !== "link-card") return <OfflineFiles key={segmentIndex} files={[offline]} />;
        if (segment.kind === "image") {
          const identity = segment.source.kind === "pid" ? segment.source.pid : segment.source.url;
          return <MessageImage key={`${segmentIndex}-${identity}`} source={segment.source} messageId={messageId} onOpen={onOpenImage} />;
        }

        if (segment.kind === "video") {
          const url = weiboFileUrl(segment.fid);
          const downloadKey = JSON.stringify([scope, messageId, url]);
          return <MessageVideo key={downloadKey} fid={segment.fid} posterUrl={segment.posterUrl}
            fileAction={<FileSegment kind="file" compact label="视频" url={url} messageId={messageId}
              downloadKey={downloadKey} query="" />} />;
        }

        if (segment.kind === "file") {
          const preceding = segments[segmentIndex - 1];
          const downloadKey = JSON.stringify([scope, messageId, segment.url]);
          return (
            <FileSegment
              key={`${segmentIndex}-${downloadKey}`}
              downloadKey={downloadKey}
              {...segment}
              caption={preceding?.kind === "text" && preceding.text === segment.label ? preceding : undefined}
              query={query}
              messageId={messageId}
            />
          );
        }

        return withTextMenu(
          <a
            key={segmentIndex}
            href={segment.url}
            target="_blank"
            rel="noopener noreferrer"
            data-slot="message-link-card"
            className="group/card mt-2 flex items-center gap-2.5 rounded-lg border border-border bg-background p-2 text-left transition-colors hover:border-primary/50"
          >
            {segment.imageUrl && (
              <CardThumbnail key={offline?.digest ?? segment.imageUrl} url={segment.imageUrl} fallbackUrl={segment.fallbackImageUrl} local={offline && offlineResourceUrl(offline)}
                width={segment.imageWidth} height={segment.imageHeight} />
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium text-foreground transition-colors group-hover/card:text-primary">
                {segment.title || "网页卡片分享"}
              </span>
              {segment.summary && (
                <span className="line-clamp-2 text-2xs text-muted-foreground" title={segment.summary}>
                  {segment.summary}
                </span>
              )}
            </span>
            <ExternalLink className="h-3 w-3 flex-shrink-0 text-muted-foreground group-hover/card:text-primary" />
          </a>
        );
      })}
    </>
  );
}
