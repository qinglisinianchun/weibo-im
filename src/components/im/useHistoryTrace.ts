import { useEffect, type RefObject } from "react";

export const HISTORY_LOG_LEVEL = { info: 6, debug: 7, trace: 8 } as const;
export type HistoryLogLevel = typeof HISTORY_LOG_LEVEL[keyof typeof HISTORY_LOG_LEVEL];

// Layout is observable in a WebView, compositor pixels are not. Sample only while
// the user has enabled tracing and is moving through the stream.
export function useHistoryTrace(
  level: HistoryLogLevel,
  container: RefObject<HTMLDivElement | null>,
  active: boolean,
  record: (event: string, details: Record<string, number | boolean>) => void,
) {
  useEffect(() => {
    const el = container.current;
    if (!active || level < HISTORY_LOG_LEVEL.trace || !el) return;
    let frame = 0;
    let lastFrame = 0;
    let lastSample = 0;
    let lastInput = 0;
    let emptySince: number | null = null;
    const sample = () => {
      const now = performance.now();
      const gap = Math.round(now - lastFrame);
      lastFrame = now;
      if (gap >= 250 || now - lastSample >= 100) {
        lastSample = now;
        const bounds = el.getBoundingClientRect();
        const rows = el.querySelectorAll<HTMLElement>("[data-message-kind]");
        let visible = 0;
        let firstIndex = -1;
        for (let i = 0; i < rows.length; i++) {
          const rect = rows[i].getBoundingClientRect();
          if (rect.top >= bounds.bottom) break;
          if (rect.bottom <= bounds.top || !rect.height) continue;
          if (!visible) firstIndex = i;
          visible++;
        }
        if (!visible) emptySince ??= now;
        record(gap >= 250 ? "frame-gap" : "viewport", {
          gapMs: gap, rowCount: rows.length, visible, firstIndex,
          emptyMs: emptySince === null ? 0 : Math.round(now - emptySince),
          sinceInputMs: Math.round(now - lastInput),
        });
        if (visible) emptySince = null;
      }
      frame = now - lastInput < 4000 ? requestAnimationFrame(sample) : 0;
    };
    const start = () => {
      if (document.hidden) return;
      lastInput = performance.now();
      if (frame) return;
      lastFrame = lastInput;
      emptySince = null;
      frame = requestAnimationFrame(sample);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    el.addEventListener("wheel", start, { passive: true });
    el.addEventListener("scroll", start, { passive: true });
    document.addEventListener("visibilitychange", stop);
    return () => {
      stop();
      el.removeEventListener("wheel", start);
      el.removeEventListener("scroll", start);
      document.removeEventListener("visibilitychange", stop);
    };
  }, [active, level, container, record]);
}
