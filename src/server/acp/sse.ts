import type { AgentSessionEvent } from "@/types/agent";

/**
 * Server-sent events for the sidebar (ADR-0003 D9). The response is a plain `ReadableStream`
 * so it works inside a Next route handler without a custom server; `compress: false` in
 * `next.config.ts` keeps the frames from being buffered by gzip.
 */
export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
} as const;

export const DEFAULT_PING_MS = 15 * 1000;
export const DEFAULT_MAX_SSE_QUEUED_BYTES = 1024 * 1024;
export const SSE_BACKPRESSURE_CODE = "SSE_BACKPRESSURE";

export function pingIntervalMs(): number {
  const configured = Number(process.env.WEIBO_IM_ACP_PING_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PING_MS;
}

export function maxSseQueuedBytes(): number {
  const configured = Number(process.env.WEIBO_IM_ACP_MAX_SSE_QUEUE_BYTES);
  return Number.isFinite(configured) && configured >= 1024
    ? Math.floor(configured)
    : DEFAULT_MAX_SSE_QUEUED_BYTES;
}

export function encodeSseEvent(event: AgentSessionEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export interface EventSink {
  send(event: AgentSessionEvent): void;
  close(): void;
  readonly closed: boolean;
}

/**
 * Builds the stream and hands a sink to `run`, which drives replay and live forwarding. The
 * sink closes when the subscriber disconnects (`signal`), when the reader cancels, or when
 * `run` closes it; pings are per subscriber and are never part of the replay log.
 */
export function createEventStream(
  sessionId: string,
  signal: AbortSignal,
  run: (sink: EventSink) => Promise<void>
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  let pingTimer: NodeJS.Timeout | null = null;
  let cleanup: (() => void) | null = null;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const backpressureEvent: AgentSessionEvent = {
        type: "session_error",
        sessionId,
        code: SSE_BACKPRESSURE_CODE,
        message:
          "This subscriber fell behind and was disconnected; reconnect to replay the retained event window",
      };
      const backpressureFrame = encoder.encode(encodeSseEvent(backpressureEvent));

      const sink: EventSink = {
        send(event) {
          if (closed) {
            return;
          }
          try {
            const frame = encoder.encode(encodeSseEvent(event));
            const available = controller.desiredSize ?? 0;
            // Keep enough room for an explicit terminal marker. A clean EOF after the marker
            // makes EventSource surface the disconnect, while the marker tells the controller
            // that recovery is a fresh replay rather than a silent loss of token events.
            if (frame.byteLength > available - backpressureFrame.byteLength) {
              if (backpressureFrame.byteLength <= available) {
                controller.enqueue(backpressureFrame);
              }
              sink.close();
              return;
            }
            controller.enqueue(frame);
          } catch {
            sink.close();
          }
        },
        close() {
          if (closed) {
            return;
          }
          closed = true;
          cleanup?.();
          try {
            controller.close();
          } catch {
            // The consumer is already gone.
          }
        },
        get closed() {
          return closed;
        },
      };

      const onAbort = () => sink.close();
      signal.addEventListener("abort", onAbort);
      pingTimer = setInterval(() => {
        sink.send({ type: "ping", sessionId, at: Math.floor(Date.now() / 1000) });
      }, pingIntervalMs());
      pingTimer.unref();
      cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
      };

      run(sink).catch((error: unknown) => {
        sink.send({
          type: "session_error",
          sessionId,
          code: "INTERNAL_ERROR",
          message: error instanceof Error ? error.message : String(error),
        });
        sink.close();
      });
    },
    cancel() {
      closed = true;
      cleanup?.();
    },
  }, {
    highWaterMark: maxSseQueuedBytes(),
    size: (chunk) => chunk.byteLength,
  });
}
