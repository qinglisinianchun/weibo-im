"use client";

import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref, type DragEvent, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { ImagePlus, Paperclip, Send, X } from "lucide-react";
import { quoteMessage } from "@/domain/im/message-quote";
import type { WeiboMessage, MessageQuote } from "@/types/im";
import type { SendMessageRequest } from "@/client/im/transport";
import { fetchPastedImage } from "@/client/im/image-actions";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { IMAGE_ACCEPT, isSupportedImage, MAX_FILE_BYTES, MAX_IMAGE_BYTES, type UploadKind } from "@/domain/im/upload";
import { ComposerAttachments, type ComposerAttachment } from "./ComposerAttachments";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";
import { ComposerEmotions } from "./ComposerEmotions";
import { MessagePreviewText } from "./MessageInlineText";

interface Draft {
  quote?: MessageQuote;
  mention?: string;
  text: string;
  attachments: ComposerAttachment[];
  sending: boolean;
  error?: string;
}
interface MessageComposerProps {
  ref?: Ref<ComposerActions>;
  accountId: string;
  conversationKey: string;
  onSend: (message: SendMessageRequest) => Promise<void>;
}

export interface ComposerActions { reply(message: WeiboMessage): void }

const EMPTY_DRAFT: Draft = { text: "", attachments: [], sending: false };
const ENTER_MODE_KEY = "weibo-im.composer.enter-mode";

function DraftQuotePreview({ quote }: { quote: MessageQuote }) {
  const descriptionId = useId();
  const content = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger type="button" closeOnClick={false} onClick={() => setOpen(true)}
        aria-label={`回复 ${quote.sender} · 查看引用全文`} aria-describedby={open ? descriptionId : undefined}
        className="min-w-0 flex-1 truncate rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring"
        onKeyDown={event => {
          const element = content.current;
          if (!open || !element || element.scrollHeight <= element.clientHeight) return;
          // Keep focus on the trigger while the reader scrolls a long description.
          const distances: Partial<Record<string, number>> = {
            ArrowDown: 32, ArrowUp: -32, PageDown: element.clientHeight, PageUp: -element.clientHeight,
          };
          const distance = distances[event.key];
          if (distance === undefined) return;
          event.preventDefault();
          element.scrollTop += distance;
        }}>
        回复 {quote.sender} · <MessagePreviewText text={quote.text} />
      </TooltipTrigger>
      <TooltipContent id={descriptionId} role="tooltip">
        <span ref={content} className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
          <MessagePreviewText text={quote.text} />
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

function readEnterMode(): "send" | "newline" {
  try {
    return localStorage.getItem(ENTER_MODE_KEY) === "newline" ? "newline" : "send";
  } catch {
    return "send";
  }
}

/** The host keys this component by account. Drafts stay in memory across conversation changes. */
export function MessageComposer({ ref, accountId, conversationKey, onSend }: MessageComposerProps) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [enterMode, setEnterMode] = useState(readEnterMode);
  const editor = useRef<ComposerEditorHandle>(null);
  const images = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const pending = useRef(new Set<string>());
  const imageRequests = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const requests = imageRequests.current;
    return () => { for (const request of requests.values()) request.abort(); };
  }, []);
  const draft = drafts[conversationKey] ?? EMPTY_DRAFT;

  function edit(update: (previous: Draft) => Draft) {
    setDrafts(previous => ({ ...previous, [conversationKey]: update(previous[conversationKey] ?? EMPTY_DRAFT) }));
  }

  function withoutMention(previous: Draft) {
    return previous.mention && previous.text.startsWith(previous.mention)
      ? previous.text.slice(previous.mention.length) : previous.text;
  }

  useImperativeHandle(ref, () => ({
    reply(message) {
      if (pending.current.has(conversationKey)) return;
      const quote = quoteMessage(message);
      const mention = conversationKey.startsWith("group:") && !message.isSelf && quote.sender ? `@${quote.sender} ` : "";
      flushSync(() => edit(previous => ({ ...previous, quote, mention, text: mention + withoutMention(previous), error: undefined })));
      editor.current?.focus(true);
    },
  }));

  const readyAttachments = draft.attachments.every(item => item.kind !== "loading") ? draft.attachments : null;
  const canSend = readyAttachments !== null && (draft.quote ? Boolean(withoutMention(draft).trim()) : Boolean(draft.text.trim() || readyAttachments.length));

  function removeAttachment(id: string) {
    imageRequests.current.get(id)?.abort();
    edit(previous => ({ ...previous, attachments: previous.attachments.filter(item => item.id !== id), error: undefined }));
  }

  async function pasteWeiboImage(fid: string) {
    if (pending.current.has(conversationKey)) return;
    const id = crypto.randomUUID();
    const controller = new AbortController();
    imageRequests.current.set(id, controller);
    edit(previous => ({ ...previous, attachments: [...previous.attachments, { id, kind: "loading" }], error: undefined }));
    try {
      const file = await fetchPastedImage(fid, accountId, controller.signal);
      if (controller.signal.aborted) return;
      edit(previous => ({
        ...previous,
        attachments: previous.attachments.map(item => item.id === id ? { id, kind: "image", file } : item),
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      edit(previous => ({
        ...previous,
        attachments: previous.attachments.filter(item => item.id !== id),
        error: error instanceof Error ? error.message : "无法读取微博原图。",
      }));
    } finally {
      imageRequests.current.delete(id);
    }
  }

  function attach(selected: FileList | File[], requestedKind?: UploadKind) {
    if (!selected.length || pending.current.has(conversationKey)) return;
    const items: ComposerAttachment[] = [];
    const errors: string[] = [];
    for (const file of Array.from(selected)) {
      const kind = requestedKind ?? (isSupportedImage(file) ? "image" : "file");
      const limit = kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
      if (kind === "image" && !isSupportedImage(file)) {
        errors.push(`${file.name} 的格式不支持作为图片发送，可使用「添加附件」。`);
      } else if (file.size === 0 || file.size > limit) {
        errors.push(file.size ? `${file.name} 超过 ${limit / 1024 / 1024} MB。` : `${file.name} 是空文件。`);
      } else {
        items.push({ id: crypto.randomUUID(), kind, file });
      }
    }
    edit(previous => ({ ...previous, attachments: [...previous.attachments, ...items], error: errors.join(" ") }));
    editor.current?.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current.has(conversationKey) || !canSend) return;
    editor.current?.focus();
    pending.current.add(conversationKey);
    edit(previous => ({ ...previous, sending: true, error: undefined }));
    try {
      const recipient = { accountId, conversationKey };
      if (draft.text.trim()) {
        await onSend({ ...recipient, text: draft.text, ...(draft.quote && { replyTo: draft.quote.id }) });
        edit(previous => ({ ...previous, text: "", quote: undefined, mention: undefined }));
      }
      for (const { id, kind, file } of readyAttachments) {
        await onSend({ ...recipient, kind, file });
        edit(previous => ({ ...previous, attachments: previous.attachments.filter(item => item.id !== id) }));
      }
      edit(() => EMPTY_DRAFT);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "请检查网络连接";
      edit(previous => ({ ...previous, sending: false, error: `发送未确认：${reason}` }));
    } finally {
      pending.current.delete(conversationKey);
    }
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = draft.sending ? "none" : "copy";
    event.currentTarget.dataset.dragging = String(!draft.sending);
  }

  const shortcut = enterMode === "send" ? "Enter 发送，Shift+Enter 换行" : "Enter 换行，⌘/Ctrl+Enter 发送";
  return (
    <form key={conversationKey} onSubmit={submit} aria-label="撰写消息"
      className="shrink-0 border-t border-border bg-background px-3 py-2 sm:px-4"
      onDragOver={handleDragOver}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
          delete event.currentTarget.dataset.dragging;
      }}
      onDrop={event => {
        delete event.currentTarget.dataset.dragging;
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        attach(event.dataTransfer.files);
      }}
    >
      <div className="rounded-xl border border-input bg-background focus-within:border-ring/65 [[data-dragging=true]_&]:border-primary [[data-dragging=true]_&]:bg-accent">
        {draft.quote && <div className="mx-2 mt-2 flex items-center gap-2 rounded-md border-l-2 border-primary/60 bg-muted px-2 py-1 text-xs">
          <DraftQuotePreview quote={draft.quote} />
          <Button type="button" variant="ghost" size="icon-xs" aria-label="取消引用" disabled={draft.sending}
            onClick={() => { edit(previous => ({ ...previous, quote: undefined, mention: undefined, text: withoutMention(previous) })); editor.current?.focus(); }}><X /></Button>
        </div>}
        {draft.attachments.length > 0 && <ComposerAttachments items={draft.attachments} disabled={draft.sending} onRemove={removeAttachment} />}
        <ComposerEditor ref={editor} value={draft.text} readOnly={draft.sending} shortcut={shortcut}
          enterMode={enterMode} onChange={text => edit(previous => ({ ...previous, text, error: undefined }))} onFiles={attach}
          onWeiboImage={pasteWeiboImage} />
        <div className="flex items-center gap-1 px-1.5 pb-1.5 text-muted-foreground">
          <ComposerEmotions disabled={draft.sending} onSelect={token => editor.current?.insertEmotion(token)} />
          <Button type="button" variant="ghost" size="icon" aria-label="添加图片" title="添加图片"
            disabled={draft.sending} onClick={() => images.current?.click()}><ImagePlus /></Button>
          <Button type="button" variant="ghost" size="icon" aria-label="添加附件" title="添加附件"
            disabled={draft.sending} onClick={() => files.current?.click()}><Paperclip /></Button>
          <input ref={images} hidden type="file" multiple accept={IMAGE_ACCEPT} onChange={event => {
            if (event.target.files) attach(event.target.files, "image");
            event.target.value = "";
          }} />
          <input ref={files} hidden type="file" multiple onChange={event => {
            if (event.target.files) attach(event.target.files, "file");
            event.target.value = "";
          }} />
          <div className="ml-auto flex items-stretch">
            <Button type="submit" title={shortcut} size="sm" className="rounded-r-none"
              disabled={draft.sending || !canSend}>
              {draft.sending ? <Spinner /> : <Send />}
              {draft.sending ? "发送中" : "发送"}
            </Button>
            <Select size="sm" value={enterMode} onValueChange={mode => {
              if (!mode) return;
              setEnterMode(mode);
              try { localStorage.setItem(ENTER_MODE_KEY, mode); } catch { /* Keep the in-memory preference. */ }
            }}>
              <SelectTrigger type="button" aria-label="发送快捷键" title={`发送快捷键：${shortcut}`}
                className="w-6 justify-center rounded-l-none rounded-r-md border-0 border-l border-primary-foreground/30 bg-primary px-0 hover:not-data-disabled:bg-primary/80 data-[popup-open]:bg-primary/80 dark:bg-primary [&_[data-slot=select-icon]]:text-primary-foreground" />
              <SelectContent side="top" align="end">
                <SelectItem value="send">Enter 发送，Shift+Enter 换行</SelectItem>
                <SelectItem value="newline">Enter 换行，⌘/Ctrl+Enter 发送</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
      {draft.error && <p role="alert" className="mt-1.5 max-h-16 overflow-y-auto text-sm text-destructive">{draft.error}</p>}
    </form>
  );
}
