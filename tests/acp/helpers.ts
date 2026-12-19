import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import * as localAgents from "@/server/acp/local-agents";
import { acpGlobals, resetProbeCache, shutdownAllProcesses } from "@/server/acp";
import type { EventSink } from "@/server/acp/sse";
import { resetStoreForTests } from "@/server/store";
import type { AgentSessionEvent } from "@/types/agent";

import { writeFakeAgentProfiles } from "../fixtures/agent-profiles";

const FIXTURE_PATH = fileURLToPath(new URL("../fixtures/fake-acp-agent.mjs", import.meta.url));
type FakeAgentId = "custom-claude" | "custom-codex";

function fakeStateFile(agentId: FakeAgentId): string {
  return `fake-acp-state-${agentId}.json`;
}

const MANAGED_ENV = [
  "WEIBO_IM_DATA_DIR",
  "WEIBO_IM_CLI_DIR",
  "WEIBO_IM_SERVER",
  "WEIBO_IM_ACP_IDLE_MS",
  "WEIBO_IM_ACP_PING_MS",
  "WEIBO_IM_ACP_MAX_EVENTS",
  "WEIBO_IM_ACP_MAX_LOG_BYTES",
  "WEIBO_IM_AGENTS_TEMPLATE",
  "WEIBO_COOKIE",
  "WEIBO_SESSION_FILE",
  "WEIBO_ACCOUNT_ID",
  "PORT",
] as const;

export const TEST_PORT = "43999";

export interface AcpHarness {
  root: string;
  dataDir: string;
  cliDir: string;
  workspace: string;
  cleanup(): Promise<void>;
}

export interface HarnessOptions {
  /** Environment baked into the adapter shim; see the fixture header for the `FAKE_ACP_*` switches. */
  fakeEnv?: Record<string, string>;
  idleMs?: number;
  pingMs?: number;
  /** Replay log ceiling; small values make the truncation path reachable in a test. */
  maxEvents?: number;
  /** Replay log byte ceiling; independent of the event-count ceiling. */
  maxLogBytes?: number;
  agentsTemplate?: string;
}

export function configureLocalAgent(
  harness: AcpHarness,
  env: Record<string, string> = {}
): "custom-test" {
  const id = "custom-test";
  fs.writeFileSync(
    path.join(harness.dataDir, "agent-profiles.json"),
    JSON.stringify({
      version: 1,
      agents: [{
        id,
        name: "Local Test",
        command: process.execPath,
        args: [FIXTURE_PATH],
        env: {
          FAKE_ACP_STATE_FILE: "local-test.json",
          FAKE_ACP_MODES: "default",
          ...env,
        },
        version: "0.1",
      }],
    })
  );
  return id;
}

function snapshotEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const name of MANAGED_ENV) {
    saved[name] = process.env[name];
  }
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const name of MANAGED_ENV) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }
}

export function setupAcpHarness(options: HarnessOptions = {}): AcpHarness {
  const discovery = vi.spyOn(localAgents, "discoverLocalAgents").mockReturnValue([]);
  // Canonical path: the adapter reports `process.cwd()` with symlinks resolved (`/private/tmp` on macOS).
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "weibo-im-acp-")));
  const dataDir = path.join(root, "data");
  const cliDir = path.join(root, "cli");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cliDir, { recursive: true });
  writeFakeAgentProfiles(dataDir, FIXTURE_PATH, options.fakeEnv);

  const saved = snapshotEnv();
  process.env.WEIBO_IM_DATA_DIR = dataDir;
  process.env.WEIBO_IM_CLI_DIR = cliDir;
  process.env.PORT = TEST_PORT;
  delete process.env.WEIBO_IM_SERVER;
  delete process.env.WEIBO_COOKIE;
  delete process.env.WEIBO_ACCOUNT_ID;
  process.env.WEIBO_SESSION_FILE = "nonexistent-session-file-for-tests.json";
  if (options.idleMs !== undefined) {
    process.env.WEIBO_IM_ACP_IDLE_MS = String(options.idleMs);
  } else {
    delete process.env.WEIBO_IM_ACP_IDLE_MS;
  }
  if (options.pingMs !== undefined) {
    process.env.WEIBO_IM_ACP_PING_MS = String(options.pingMs);
  } else {
    delete process.env.WEIBO_IM_ACP_PING_MS;
  }
  if (options.maxEvents !== undefined) {
    process.env.WEIBO_IM_ACP_MAX_EVENTS = String(options.maxEvents);
  } else {
    delete process.env.WEIBO_IM_ACP_MAX_EVENTS;
  }
  if (options.maxLogBytes !== undefined) {
    process.env.WEIBO_IM_ACP_MAX_LOG_BYTES = String(options.maxLogBytes);
  } else {
    delete process.env.WEIBO_IM_ACP_MAX_LOG_BYTES;
  }
  if (options.agentsTemplate !== undefined) {
    process.env.WEIBO_IM_AGENTS_TEMPLATE = options.agentsTemplate;
  } else {
    delete process.env.WEIBO_IM_AGENTS_TEMPLATE;
  }

  resetStoreForTests();
  resetProbeCache();
  acpGlobals().preparedWorkspace = null;

  return {
    root,
    dataDir,
    cliDir,
    workspace: path.join(dataDir, "agent"),
    cleanup: async () => {
      await shutdownAllProcesses();
      discovery.mockRestore();
      restoreEnv(saved);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface FakeAgentState {
  counter: number;
  /** Sessions the agent still knows about, exactly what `session/list` would report. */
  sessions: Record<string, { id: string; title: string | null }>;
  /** Session ids the agent was asked to close, in call order. */
  closed: string[];
}

/** Reads the fake agent's own view of its sessions from the workspace it runs in. */
export function readFakeState(workspace: string, agentId: FakeAgentId): FakeAgentState {
  const file = path.join(workspace, fakeStateFile(agentId));
  if (!fs.existsSync(file)) {
    return { counter: 0, sessions: {}, closed: [] };
  }
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<FakeAgentState>;
  return { counter: state.counter ?? 0, sessions: state.sessions ?? {}, closed: state.closed ?? [] };
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number = 5000,
  label: string = "condition"
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await sleep(20);
  }
}

export interface MemorySink {
  sink: EventSink;
  events: AgentSessionEvent[];
  waitFor(
    predicate: (event: AgentSessionEvent) => boolean,
    timeoutMs?: number
  ): Promise<AgentSessionEvent>;
  waitForClose(timeoutMs?: number): Promise<void>;
}

/** In-memory subscriber for driving `runSubscription` without an HTTP response in between. */
export function createMemorySink(): MemorySink {
  const events: AgentSessionEvent[] = [];
  let closed = false;
  const waiters: { predicate: (event: AgentSessionEvent) => boolean; resolve: (event: AgentSessionEvent) => void }[] = [];
  const closeWaiters: (() => void)[] = [];

  const sink: EventSink = {
    send(event) {
      if (closed) {
        return;
      }
      events.push(event);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(event)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(event);
        }
      }
    },
    close() {
      closed = true;
      const pending = closeWaiters.splice(0);
      for (const resolve of pending) {
        resolve();
      }
    },
    get closed() {
      return closed;
    },
  };

  return {
    sink,
    events,
    waitFor(predicate, timeoutMs = 5000) {
      const existing = events.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise<AgentSessionEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.resolve === settle);
          if (index >= 0) {
            waiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for event; saw ${events.map((event) => event.type).join(",")}`));
        }, timeoutMs);
        const settle = (event: AgentSessionEvent) => {
          clearTimeout(timer);
          resolve(event);
        };
        waiters.push({ predicate, resolve: settle });
      });
    },
    waitForClose(timeoutMs = 5000) {
      if (closed) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for the sink to close")), timeoutMs);
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export function updateText(event: AgentSessionEvent): string | null {
  if (event.type !== "update") {
    return null;
  }
  const content = (event.update as { content?: { type?: string; text?: string } }).content;
  return content?.type === "text" && typeof content.text === "string" ? content.text : null;
}

export function isAgentChunk(event: AgentSessionEvent): boolean {
  return event.type === "update" && event.update.sessionUpdate === "agent_message_chunk";
}

const SETUP_UPDATES = new Set(["current_mode_update", "config_option_update"]);

/**
 * Event types with the agent's own bookkeeping removed: switching to full access and changing
 * options make real adapters (and the fake) publish `current_mode_update` /
 * `config_option_update`, which are forwarded verbatim but are not part of a turn.
 */
export function turnEventTypes(events: AgentSessionEvent[]): string[] {
  return events
    .filter((event) => !(event.type === "update" && SETUP_UPDATES.has(event.update.sessionUpdate)))
    .map((event) => event.type);
}

export interface SseReader {
  next(timeoutMs?: number): Promise<AgentSessionEvent | null>;
  until(predicate: (event: AgentSessionEvent) => boolean, timeoutMs?: number): Promise<AgentSessionEvent>;
  events: AgentSessionEvent[];
  close(): Promise<void>;
}

/** Parses `event:`/`data:` frames from a streaming `Response`; `next()` resolves null at end of stream. */
export function readSse(response: Response): SseReader {
  const body = response.body;
  if (!body) {
    throw new Error("SSE response has no body");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: AgentSessionEvent[] = [];
  const queue: AgentSessionEvent[] = [];
  let buffer = "";
  let ended = false;

  const drainFrames = () => {
    let separator = buffer.indexOf("\n\n");
    while (separator >= 0) {
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      const eventLine = frame.split("\n").find((line) => line.startsWith("event: "));
      if (dataLine) {
        const parsed = JSON.parse(dataLine.slice(6)) as AgentSessionEvent;
        if (eventLine && eventLine.slice(7) !== parsed.type) {
          throw new Error(`SSE event name ${eventLine.slice(7)} does not match data type ${parsed.type}`);
        }
        events.push(parsed);
        queue.push(parsed);
      }
      separator = buffer.indexOf("\n\n");
    }
  };

  const next = async (timeoutMs = 5000): Promise<AgentSessionEvent | null> => {
    const deadline = Date.now() + timeoutMs;
    while (queue.length === 0) {
      if (ended) {
        return null;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for an SSE event; saw ${events.map((event) => event.type).join(",")}`);
      }
      const chunk: ReadableStreamReadResult<Uint8Array> | null = await Promise.race([
        reader.read(),
        sleep(remaining).then(() => null),
      ]);
      if (chunk === null) {
        continue;
      }
      if (chunk.done) {
        ended = true;
        continue;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      drainFrames();
    }
    return queue.shift() ?? null;
  };

  return {
    events,
    next,
    async until(predicate, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const event = await next(Math.max(1, deadline - Date.now()));
        if (event === null) {
          throw new Error(`SSE stream ended before the expected event; saw ${events.map((entry) => entry.type).join(",")}`);
        }
        if (predicate(event)) {
          return event;
        }
      }
    },
    async close() {
      try {
        await reader.cancel();
      } catch {
        // Already closed.
      }
    },
  };
}
