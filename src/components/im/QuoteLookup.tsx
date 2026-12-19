import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { WeiboMessage } from "@/types/im";
import { Button } from "@/components/ui/button";

export type LocateQuote = (reply: WeiboMessage, signal: AbortSignal, onUpstream: () => void, reading?: WeiboMessage[]) => Promise<string | null>;
type Phase = "local" | "upstream" | "missing" | "failed";
const captions: Record<Phase, string> = {
  local: "正在查找原消息…", upstream: "正在查找更早的聊天记录…",
  missing: "无法定位原消息", failed: "聊天记录加载失败",
};

export function useQuoteLookup(locate: LocateQuote, choose: (
  id: string, source: HTMLButtonElement | undefined, signal: AbortSignal,
) => void) {
  const active = useRef<AbortController | null>(null);
  const [feedback, setFeedback] = useState<{ reply: WeiboMessage; phase: Phase } | null>(null);
  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setFeedback(null);
  }, []);
  useLayoutEffect(() => () => active.current?.abort(), []);

  const open = useCallback((reply: WeiboMessage, keyboardSource?: HTMLButtonElement) => {
    cancel();
    const request = new AbortController();
    active.current = request;
    let keyboard = keyboardSource !== undefined && document.activeElement === keyboardSource;
    const relinquish = () => { keyboard = false; };
    keyboardSource?.addEventListener("blur", relinquish, { once: true, signal: request.signal });
    let phase: Phase = "local";
    let visible = false;
    const timer = window.setTimeout(() => {
      visible = true;
      if (!request.signal.aborted) setFeedback({ reply, phase });
    }, 100);
    void locate(reply, request.signal, () => {
      phase = "upstream";
      if (visible && !request.signal.aborted) setFeedback({ reply, phase });
    }).then(id => {
      if (request.signal.aborted) return;
      if (id) {
        setFeedback(null);
        choose(id, keyboard ? keyboardSource : undefined, request.signal);
      } else setFeedback({ reply, phase: "missing" });
    }).catch(() => {
      if (!request.signal.aborted) setFeedback({ reply, phase: "failed" });
    }).finally(() => {
      window.clearTimeout(timer);
      keyboardSource?.removeEventListener("blur", relinquish);
    });
  }, [cancel, choose, locate]);
  return { feedback, open, cancel };
}

export function QuoteFeedback({ phase, cancel, retry }: {
  phase: Phase; cancel: () => void; retry: (keyboardSource?: HTMLButtonElement) => void;
}) {
  // The feedback buttons unmount immediately. Keep keyboard ownership on
  // the persistent quote button, including while a retry is in flight.
  function restoreQuote(event: React.MouseEvent<HTMLButtonElement>) {
    if (event.detail !== 0) return;
    const quote = event.currentTarget.closest("[data-message-kind]")
      ?.querySelector<HTMLButtonElement>('[data-slot="message-quote"]');
    quote?.focus({ preventScroll: true });
    return quote ?? undefined;
  }
  return <div className="flex items-center gap-2 text-xs text-muted-foreground">
    <span role="status">{captions[phase]}</span>
    {phase === "failed" && <Button type="button" size="xs" variant="ghost" onClick={event => retry(restoreQuote(event))}>重试</Button>}
    <Button type="button" size="xs" variant="ghost" onClick={event => { restoreQuote(event); cancel(); }}>
      {phase === "local" || phase === "upstream" ? "取消" : "关闭"}
    </Button>
  </div>;
}
