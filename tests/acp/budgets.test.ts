import { afterEach, describe, expect, it, vi } from "vitest";
import { BoundedEventLog } from "@/server/acp/event-log";
import {
  SSE_BACKPRESSURE_CODE,
  createEventStream,
  encodeSseEvent,
} from "@/server/acp/sse";
import type { AgentSessionEvent } from "@/types/agent";

function errorEvent(message: string): AgentSessionEvent {
  return { type: "session_error", sessionId: "s-budget", code: "TEST", message };
}

describe("ACP server memory budgets", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("bounds the circular replay log by count and UTF-8 bytes", () => {
    const first = errorEvent("一".repeat(20));
    const second = errorEvent("b".repeat(20));
    const firstBytes = Buffer.byteLength(JSON.stringify(first), "utf8");
    const secondBytes = Buffer.byteLength(JSON.stringify(second), "utf8");
    const log = new BoundedEventLog(10, firstBytes + secondBytes);

    expect(log.append(first)).toEqual({ dropped: 0, retained: true });
    expect(log.append(second)).toEqual({ dropped: 0, retained: true });
    const third = errorEvent("c".repeat(20));
    expect(log.append(third)).toEqual({ dropped: 1, retained: true });

    expect(log.length).toBe(2);
    expect(log.byteLength).toBeLessThanOrEqual(firstBytes + secondBytes);
    expect(log.toArray()).toEqual([second, third]);
  });

  it("does not retain a single event larger than the replay byte budget", () => {
    const log = new BoundedEventLog(10, 128);
    log.append(errorEvent("small"));
    const oversized = errorEvent("x".repeat(1024));

    expect(log.append(oversized)).toEqual({ dropped: 2, retained: false });
    expect(log.length).toBe(0);
    expect(log.byteLength).toBe(0);
  });

  it("rejects invalid budgets instead of entering an eviction loop", () => {
    expect(() => new BoundedEventLog(0, 1024)).toThrow(/count budget/);
    expect(() => new BoundedEventLog(10, 0)).toThrow(/byte budget/);
  });

  it("marks and disconnects an SSE subscriber whose byte queue fills", async () => {
    vi.stubEnv("WEIBO_IM_ACP_MAX_SSE_QUEUE_BYTES", "1024");
    const signal = new AbortController();
    let attempted = 0;
    const stream = createEventStream("s-budget", signal.signal, async (sink) => {
      while (!sink.closed && attempted < 100) {
        attempted += 1;
        sink.send(errorEvent(`event-${attempted}-${"x".repeat(180)}`));
      }
    });

    // The producer fills synchronously before this deliberately slow consumer starts reading.
    const wire = await new Response(stream).text();
    expect(wire).toContain(`"code":"${SSE_BACKPRESSURE_CODE}"`);
    expect(wire).toContain("reconnect to replay the retained event window");
    expect(attempted).toBeLessThan(100);
    expect(Buffer.byteLength(wire, "utf8")).toBeLessThanOrEqual(1024);
  });

  it("encodes multibyte events by their actual queued byte size", () => {
    const event = errorEvent("你");
    const encoded = new TextEncoder().encode(encodeSseEvent(event));
    expect(encoded.byteLength).toBeGreaterThan(encodeSseEvent(event).length);
  });
});
