"use client";
import { useState } from "react";
import type { OfflineAttachment } from "@/types/im";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { backupRequest, offlineResourceUrl } from "./api";

export function OfflineFiles({ files }: { files: OfflineAttachment[] }) {
  const [note, setNote] = useState("");
  const [image, setImage] = useState<OfflineAttachment>();
  return (
    <div className="space-y-2">
      {files.map((file) => {
        const url = offlineResourceUrl(file);
        return (
          <div key={file.slot} className="space-y-1">
            {file.mime.startsWith("image/") && (
              <button
                type="button"
                aria-label={"查看图片 · " + file.name}
                onClick={() => setImage(file)}
                className="block cursor-zoom-in"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- preserve archived animated image bytes */}
                <img
                  src={url}
                  alt={file.name || "本地图片"}
                  loading="lazy"
                  className="max-h-64 max-w-full rounded object-contain"
                />
              </button>
            )}
            {file.mime === "video/mp4" && (
              <video src={url} controls preload="metadata" className="max-h-64 max-w-full" />
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void backupRequest<{ filename: string }>(file.account, {
                  action: "save",
                  digest: file.digest,
                })
                  .then((r) => setNote("已保存到下载文件夹：" + r.filename))
                  .catch((e) => setNote(e.message));
              }}
            >
              {file.thumbnail ? "保存缩略图" : "保存附件"} · {file.name || "附件"}
            </Button>
          </div>
        );
      })}
      {note && <p role="status">{note}</p>}
      {image && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setImage(undefined);
          }}
        >
          <DialogContent className="sm:max-w-4xl">
            <DialogTitle>{image.name || "本地图片"}</DialogTitle>
            {/* eslint-disable-next-line @next/next/no-img-element -- account-scoped offline image */}
            <img
              src={offlineResourceUrl(image)}
              alt={image.name}
              className="max-h-[75vh] w-full object-contain"
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
