"use client";

import { Play, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

interface VideoInfo {
  duration: number | null;
  width: number | null;
  height: number | null;
}

export function MessageVideo({ fid, posterUrl, fileAction }: {
  fid: string;
  posterUrl?: string;
  fileAction: ReactNode;
}) {
  const src = "/api/video?fid=" + encodeURIComponent(fid);
  const poster = posterUrl ? "/api/avatar?url=" + encodeURIComponent(posterUrl) : undefined;
  const [info, setInfo] = useState<VideoInfo | null>(null);
  const [posterFailed, setPosterFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void fetch(src + "&info=1", { signal: request.signal })
      .then(async response => {
        if (response.ok) {
          const result: VideoInfo = await response.json();
          if (!request.signal.aborted) setInfo(result);
        }
      })
      .catch(() => { /* The poster and play button also work without metadata. */ });
    return () => request.abort();
  }, [src]);

  const ratio = info?.width && info.height ? info.width / info.height : null;
  const seconds = info?.duration ? Math.ceil(info.duration) : null;
  return (
    <Dialog open={open} onOpenChange={next => { setOpen(next); setFailed(false); }}>
      <DialogTrigger type="button" aria-label="播放视频" title="播放视频"
        className="group/video relative block max-w-full overflow-hidden rounded-xl bg-neutral-900 text-white focus-visible:outline-2 focus-visible:outline-ring"
        style={ratio ? { width: Math.min(264, 240 * ratio), aspectRatio: ratio } : undefined}>
        {poster && !posterFailed ? (
          // eslint-disable-next-line @next/next/no-img-element -- private poster from the Weibo image proxy
          <img src={poster} alt="" loading="lazy" onError={() => setPosterFailed(true)}
            className={ratio ? "absolute inset-0 size-full object-contain" : "block max-h-60 max-w-60 object-contain"} />
        ) : !ratio && <span className="block aspect-video w-48" />}
        <span className="absolute inset-0 grid place-items-center">
          <span className="grid size-10 place-items-center rounded-full bg-black/55 ring-1 ring-white/70 transition-colors group-hover/video:bg-black/75">
            <Play aria-hidden className="ms-0.5 size-5 fill-white" />
          </span>
        </span>
        {seconds !== null && <span className="absolute right-1.5 bottom-1.5 rounded bg-black/65 px-1 font-mono text-xs tabular-nums">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
        </span>}
      </DialogTrigger>
      {open && <DialogContent aria-describedby={undefined} showCloseButton={false}
        className="w-fit max-w-[94vw] gap-0 overflow-hidden border-0 bg-neutral-950 p-0 text-white sm:max-w-[94vw]">
        <DialogTitle className="sr-only">视频播放器</DialogTitle>
        <div className="flex items-center justify-end gap-1 px-2 py-1">
          {fileAction}
          <DialogClose type="button" aria-label="关闭视频" title="关闭视频"
            className="grid size-8 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-2">
            <X className="size-4" />
          </DialogClose>
        </div>
        {failed ? (
          <div role="alert" className="flex min-h-32 min-w-60 flex-col items-center justify-center gap-3 px-4">
            <span>视频加载失败</span>
            <button type="button" className="rounded-md border border-white/40 px-3 py-1 text-sm hover:bg-white/15"
              onClick={() => setFailed(false)}>重新播放</button>
          </div>
        ) : (
          <video aria-label="消息视频" src={src} poster={poster} controls playsInline autoPlay
            style={ratio && info?.width ? { width: `min(94vw, ${info.width}px, calc((90dvh - 3rem) * ${ratio}))` } : undefined}
            className="block max-h-[calc(90dvh-3rem)] max-w-[94vw] bg-black object-contain"
            onError={() => setFailed(true)} />
        )}
      </DialogContent>}
    </Dialog>
  );
}
