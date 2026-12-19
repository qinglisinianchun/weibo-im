import { useCallback, useState } from "react";
import { FileText, ImageOff, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { UploadKind } from "@/domain/im/upload";

type ReadyAttachment = { id: string; kind: UploadKind; file: File };
export type ComposerAttachment = ReadyAttachment | { id: string; kind: "loading" };

function AttachmentPreview({ attachment }: { attachment: ReadyAttachment }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (!image) return;
    const url = URL.createObjectURL(attachment.file);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [attachment.file]);

  return (
    <>
      {attachment.kind === "file" ? (
        <FileText className="size-8 shrink-0 text-muted-foreground" />
      ) : previewFailed ? (
        <ImageOff aria-hidden="true" className="size-8 shrink-0 text-muted-foreground" />
      ) : (
        // Local blob URLs never go through the image optimizer.
        // eslint-disable-next-line @next/next/no-img-element
        <img ref={imageRef} alt="" onError={() => setPreviewFailed(true)} className="size-12 shrink-0 rounded-md bg-muted object-cover" />
      )}
      <span className="min-w-0 text-sm">
        <span className="block truncate" title={attachment.file.name}>{attachment.file.name}</span>
        {previewFailed && <span role="status" className="block text-xs text-muted-foreground">本机无法预览</span>}
      </span>
    </>
  );
}

export function ComposerAttachments({ items, disabled, onRemove }: {
  items: ComposerAttachment[];
  disabled: boolean;
  onRemove: (id: string) => void;
}) {
  return (
    <ul aria-label="待发送附件" className="flex gap-2 overflow-x-auto px-2 pt-2">
      {items.map(item => (
        <li key={item.id} className="flex max-w-56 shrink-0 items-center gap-2 rounded-lg border border-border bg-surface-raised py-1 pl-1.5 pr-1">
          {item.kind === "loading" ? (
            <span role="status" className="flex h-12 items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" />正在读取微博原图…
            </span>
          ) : (
            <AttachmentPreview attachment={item} />
          )}
          <Button type="button" variant="ghost" size="icon-xs" disabled={disabled}
            aria-label={`移除 ${item.kind === "loading" ? "正在读取的微博原图" : item.file.name}`} title="移除" onClick={() => onRemove(item.id)}>
            <X />
          </Button>
        </li>
      ))}
    </ul>
  );
}
