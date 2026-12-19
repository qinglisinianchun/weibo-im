import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { AGENT_METHODS, CLIENT_METHODS, client, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type * as acp from "@agentclientprotocol/sdk";
import { InvalidParamsError, sanitizeErrorMessage } from "@/server/weibo/errors";
import type { AcpConfigOption, AgentSessionEvent } from "@/types/agent";
import type { ResolvedAdapter } from "./adapters";
import {
  CODEX_DIAGNOSTIC_CAPABILITY,
  CODEX_MODEL_UNAVAILABLE,
  isCodexModelRejection,
  readCodexDiagnostic,
  readLegacyCodexChunk,
  type CodexDiagnostic,
} from "./codex-diagnostics";
import { flattenConfigOptions, withCurrentMode } from "./config";
import { buildChildEnvironment } from "./env";
import { BoundedEventLog } from "./event-log";
import {
  AcpError,
  AcpTimeoutError,
  AdapterError,
  AgentUnavailableError,
  ProcessExitedError,
} from "./errors";
import { acpGlobals } from "./globals";

/**
 * One adapter process per session (ADR-0003 D7).
 *
 * This module owns the child process, its JSON-RPC connection, the in-memory event log that
 * SSE subscribers replay, the automatic permission policy and the idle timer. It knows nothing
 * about the session index; `sessions.ts` layers that on top through `ProcessHooks`.
 */

export const DEFAULT_IDLE_MS = 10 * 60 * 1000;
export const INITIALIZE_TIMEOUT_MS = 60 * 1000;
export const NEW_SESSION_TIMEOUT_MS = 60 * 1000;
export const LOAD_SESSION_TIMEOUT_MS = 120 * 1000;
export const CONFIG_TIMEOUT_MS = 30 * 1000;
export const CLOSE_TIMEOUT_MS = 5 * 1000;
const KILL_GRACE_MS = 3 * 1000;
/** Upper bound of the replay log; a runaway agent must not grow the server heap without limit. */
export const DEFAULT_MAX_LOGGED_EVENTS = 20_000;
/** Count alone is insufficient when an adapter emits large tool payloads. */
export const DEFAULT_MAX_LOGGED_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_LINES = 40;
const STDERR_LINE_LIMIT = 400;
const PERMISSION_TIMEOUT_MS = 120 * 1000;
const MAX_PENDING_PERMISSIONS = 16;
const MAX_PERMISSION_OPTIONS = 32;
type PermissionEvent = Extract<AgentSessionEvent, { type: "permission_request" }>;

export type ProcessState = "starting" | "ready" | "retiring" | "exited";
export type RetireReason = "idle" | "closed" | "failed" | "crashed";

export interface ProcessListener {
  onEvent(event: AgentSessionEvent, sequence: number, retained: boolean): void;
  onClose(): void;
}

export interface ProcessHooks {
  onTitle?(managed: ManagedProcess, title: string): void;
  onConfig?(managed: ManagedProcess): void;
  onExited?(managed: ManagedProcess, reason: RetireReason): void;
}

interface PendingPermission {
  resolve(response: acp.RequestPermissionResponse): void;
}

interface InteractivePermission extends PendingPermission {
  event: PermissionEvent;
  timer: NodeJS.Timeout;
}

export interface ManagedProcess {
  key: string;
  /** App-side session id carried by every event. */
  sessionId: string;
  adapter: ResolvedAdapter;
  child: ChildProcess;
  connection: acp.ClientConnection;
  state: ProcessState;
  /** Settles once initialization and session setup have completed. */
  ready: Promise<void>;
  initializeResponse: acp.InitializeResponse | null;
  acpSessionId: string | null;
  modes: acp.SessionModeState | null;
  configOptions: AcpConfigOption[];
  /** Bounded replay log backed by a circular buffer, limited by both event count and bytes. */
  eventLog: BoundedEventLog;
  /** Snapshot compatibility for diagnostics; hot-path subscription reads use `eventLog` directly. */
  readonly events: AgentSessionEvent[];
  /**
   * How many events were discarded from the front of the log. Subscribers hold a cursor into the
   * logical stream (dropped entries included), so the cursor keeps advancing after it rolls.
   */
  droppedEvents: number;
  listeners: Set<ProcessListener>;
  turn: { turnId: string; cancelRequested: boolean; legacyCodexFailure: CodexDiagnostic | null } | null;
  interactivePermissions: Map<string, InteractivePermission>;
  stderrTail: string[];
  connectionClosed: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  idleTimer: NodeJS.Timeout | null;
  retireReason: RetireReason | null;
  hooks: ProcessHooks;
}

export interface SpawnOptions {
  key: string;
  sessionId: string;
  adapter: ResolvedAdapter;
  cwd: string;
  hooks?: ProcessHooks;
}

export function idleTimeoutMs(): number {
  const configured = Number(process.env.WEIBO_IM_ACP_IDLE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_IDLE_MS;
}

/** Injectable so the truncation path can be exercised without emitting twenty thousand events. */
export function maxLoggedEvents(): number {
  const configured = Number(process.env.WEIBO_IM_ACP_MAX_EVENTS);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_MAX_LOGGED_EVENTS;
}

export function maxLoggedBytes(): number {
  const configured = Number(process.env.WEIBO_IM_ACP_MAX_LOG_BYTES);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_MAX_LOGGED_BYTES;
}

function clientInfo(): acp.Implementation {
  return { name: "weibo-im", version: process.env.WEIBO_BUILD_ID ?? "development" };
}

/** Wraps the child's stdin so JSON-RPC writes surface EPIPE as a rejected write, not a crash. */
function stdinAsWebStream(child: ChildProcess): WritableStream<Uint8Array> {
  const stdin = child.stdin;
  if (!stdin) {
    throw new ProcessExitedError("adapter process has no stdin");
  }
  stdin.on("error", () => {
    // Reported through the pending request, which the connection rejects on close.
  });
  return new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        if (stdin.destroyed || !stdin.writable) {
          reject(new ProcessExitedError("adapter process closed its stdin"));
          return;
        }
        stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    },
  });
}

export function spawnAgentProcess(options: SpawnOptions): ManagedProcess {
  const adapter = options.adapter;
  const environment = buildChildEnvironment(adapter.extraEnv);
  const child = spawn(adapter.command, adapter.args, {
    cwd: options.cwd,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!child.stdout || !child.stderr) {
    throw new ProcessExitedError("adapter process has no stdio");
  }

  const stream = ndJsonStream(
    stdinAsWebStream(child),
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
  );

  const eventLog = new BoundedEventLog(maxLoggedEvents(), maxLoggedBytes());
  // The stdio callbacks start after this synchronous setup. ACP SDK 2 uses its stable
  // v1 app builder for both legacy agents and the current bundled adapters.
  const connection = client()
    .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) => handlePermissionRequest(managed, params))
    .onNotification(CLIENT_METHODS.session_update, ({ params }) => recordSessionUpdate(managed, params))
    .connect(stream);
  const managed: ManagedProcess = {
    key: options.key,
    sessionId: options.sessionId,
    adapter: options.adapter,
    child,
    connection,
    state: "starting",
    ready: Promise.resolve(),
    initializeResponse: null,
    acpSessionId: null,
    modes: null,
    configOptions: [],
    eventLog,
    get events() {
      return eventLog.toArray();
    },
    droppedEvents: 0,
    listeners: new Set(),
    turn: null,
    interactivePermissions: new Map(),
    stderrTail: [],
    connectionClosed: false,
    exitCode: null,
    exitSignal: null,
    idleTimer: null,
    retireReason: null,
    hooks: options.hooks ?? {},
  };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => appendStderr(managed, chunk));
  child.on("error", (error) => handleExit(managed, null, null, error));
  child.on("exit", (code, signal) => handleExit(managed, code, signal));
  void managed.connection.closed.then(() => {
    managed.connectionClosed = true;
    // A closed stream with a live process is a wedged adapter; nothing can reach it any more.
    if (managed.state !== "exited") {
      killChild(managed);
    }
  });

  acpGlobals().processes.set(managed.key, managed);
  installExitHook();
  return managed;
}

export function getLiveProcess(key: string): ManagedProcess | null {
  const managed = acpGlobals().processes.get(key);
  if (!managed || managed.state === "exited" || managed.state === "retiring") {
    return null;
  }
  return managed;
}

/**
 * Adapter stderr goes to the server log line by line while the process lives (ADR-0003 "ACP
 * runtime"), and a bounded tail is kept so an unexpected exit can name a cause. Every line is
 * redacted on the way in, because the tail also reaches the browser inside `session_error`:
 * an adapter is free to echo a `Cookie:` header or a home directory into its diagnostics.
 */
function appendStderr(managed: ManagedProcess, chunk: string): void {
  for (const rawLine of chunk.split(/\r?\n/)) {
    if (rawLine.length === 0) {
      continue;
    }
    const clipped = rawLine.length > STDERR_LINE_LIMIT ? rawLine.slice(0, STDERR_LINE_LIMIT) : rawLine;
    const line = sanitizeErrorMessage(clipped);
    console.warn(`[acp:${managed.adapter.id}] ${line}`);
    managed.stderrTail.push(line);
    if (managed.stderrTail.length > STDERR_TAIL_LINES) {
      managed.stderrTail.splice(0, managed.stderrTail.length - STDERR_TAIL_LINES);
    }
  }
}

/** Safe to publish: the adapter name and exit status are ours, the tail is already redacted. */
function describeExit(managed: ManagedProcess): string {
  const how =
    managed.exitSignal !== null
      ? `signal ${managed.exitSignal}`
      : `code ${managed.exitCode === null ? "unknown" : String(managed.exitCode)}`;
  const tail = managed.stderrTail.slice(-5).join(" | ");
  return `${managed.adapter.name} adapter exited with ${how}${tail.length > 0 ? `: ${tail}` : ""}`;
}

// --- Event log ---------------------------------------------------------------------------

export function emitEvent(managed: ManagedProcess, event: AgentSessionEvent): void {
  const sequence = managed.droppedEvents + managed.eventLog.length;
  const appended = managed.eventLog.append(event);
  managed.droppedEvents += appended.dropped;
  for (const listener of managed.listeners) {
    try {
      listener.onEvent(event, sequence, appended.retained);
    } catch {
      managed.listeners.delete(listener);
    }
  }
}

function closeListeners(managed: ManagedProcess): void {
  const listeners = [...managed.listeners];
  managed.listeners.clear();
  for (const listener of listeners) {
    try {
      listener.onClose();
    } catch {
      // A subscriber that already went away has nothing left to close.
    }
  }
}

// --- Client side of the protocol -----------------------------------------------------------

function handlePermissionRequest(
  managed: ManagedProcess,
  params: acp.RequestPermissionRequest
): Promise<acp.RequestPermissionResponse> {
  if (params.sessionId !== managed.acpSessionId || !managed.turn ||
      managed.turn.cancelRequested || managed.state !== "ready") {
    return Promise.resolve({ outcome: { outcome: "cancelled" } });
  }
  const options = params.options
    .slice(0, MAX_PERMISSION_OPTIONS)
    .filter((option) => option.optionId.length > 0 && option.optionId.length <= 2048)
    .map((option) => ({
      id: option.optionId,
      label: sanitizeErrorMessage(option.name).slice(0, 256),
      kind: option.kind,
    }));
  if (options.length === 0 || managed.interactivePermissions.size >= MAX_PENDING_PERMISSIONS) {
    return Promise.resolve({ outcome: { outcome: "cancelled" } });
  }
  const requestId = randomUUID();
  const event: PermissionEvent = {
    type: "permission_request",
    sessionId: managed.sessionId,
    requestId,
    title: sanitizeErrorMessage(params.toolCall.title ?? params.toolCall.name ?? "Tool call").slice(0, 512),
    options,
  };
  return new Promise((resolve) => {
    const timer = setTimeout(() => finishInteractivePermission(managed, requestId, null), PERMISSION_TIMEOUT_MS);
    timer.unref();
    managed.interactivePermissions.set(requestId, { event, timer, resolve });
    emitEvent(managed, event);
  });
}

function finishInteractivePermission(
  managed: ManagedProcess,
  requestId: string,
  optionId: string | null
): void {
  const request = managed.interactivePermissions.get(requestId);
  if (!request) return;
  managed.interactivePermissions.delete(requestId);
  clearTimeout(request.timer);
  request.resolve({
    outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
  });
  emitEvent(managed, { type: "permission_resolved", sessionId: managed.sessionId, requestId });
}

export function resolveInteractivePermission(
  managed: ManagedProcess,
  requestId: string,
  optionId: string | null
): void {
  const request = managed.interactivePermissions.get(requestId);
  if (!request) throw new AcpError("This permission request is no longer pending", 404, "PERMISSION_NOT_PENDING");
  if (optionId !== null && !request.event.options.some((option) => option.id === optionId)) {
    throw new InvalidParamsError("The permission option was not offered by the agent");
  }
  finishInteractivePermission(managed, requestId, optionId);
}

export function pendingPermissionEvents(managed: ManagedProcess): PermissionEvent[] {
  return [...managed.interactivePermissions.values()].map((permission) => permission.event);
}

function resolvePendingPermissions(managed: ManagedProcess): void {
  for (const requestId of managed.interactivePermissions.keys()) {
    finishInteractivePermission(managed, requestId, null);
  }
}

function recordSessionUpdate(managed: ManagedProcess, notification: acp.SessionNotification): void {
  const update = notification.update;
  const codex = isCodexAdapter(managed);
  if (codex) {
    const typed = update.sessionUpdate === "session_info_update" ? readCodexDiagnostic(update._meta) : null;
    if (typed) {
      if (typed.severity === "warning") {
        emitCodexNotice(managed, typed);
      } else {
        // Codex sends live terminal failures in the prompt response. A failure reported here
        // belongs to another turn or is session scoped; never treat it as the active result.
        emitEvent(managed, {
          type: "session_error", sessionId: managed.sessionId, turnId: null,
          code: typed.code, message: typed.message,
        });
      }
      return;
    }
    const legacy = readLegacyCodexChunk(update);
    if (legacy) {
      if (legacy.severity === "warning") emitCodexNotice(managed, legacy);
      else if (managed.turn) managed.turn.legacyCodexFailure = legacy;
      return;
    }
  }
  switch (update.sessionUpdate) {
    case "session_info_update":
      if (typeof update.title === "string" && update.title.length > 0) {
        managed.hooks.onTitle?.(managed, update.title);
      }
      break;
    case "config_option_update":
      managed.configOptions = flattenConfigOptions(update.configOptions, codex);
      managed.hooks.onConfig?.(managed);
      break;
    case "current_mode_update":
      if (managed.modes) {
        managed.modes = { ...managed.modes, currentModeId: update.currentModeId };
      }
      managed.configOptions = withCurrentMode(managed.configOptions, update.currentModeId);
      break;
    default:
      break;
  }
  emitEvent(managed, {
    type: "update",
    sessionId: managed.sessionId,
    turnId: managed.turn?.turnId ?? null,
    update,
  });
}

export function isCodexAdapter(managed: ManagedProcess): boolean {
  return managed.adapter.id === "codex" ||
    /(^|\/)codex-acp$/.test(managed.initializeResponse?.agentInfo?.name ?? "");
}

function emitCodexNotice(managed: ManagedProcess, diagnostic: CodexDiagnostic): void {
  emitEvent(managed, {
    type: "session_notice", sessionId: managed.sessionId, turnId: managed.turn?.turnId ?? null,
    code: diagnostic.code, message: diagnostic.message,
  });
}

// --- Requests to the agent ------------------------------------------------------------------

async function withTimeout<Result>(
  managed: ManagedProcess,
  work: Promise<Result>,
  timeoutMs: number,
  label: string
): Promise<Result> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AcpTimeoutError(`${label} did not complete within ${timeoutMs}ms`)),
      timeoutMs
    );
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } catch (error: unknown) {
    throw toAcpError(managed, error, label);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/** Normalizes anything the connection can throw into the ACP error taxonomy. */
export function toAcpError(managed: ManagedProcess, error: unknown, label: string): AcpError {
  if (error instanceof AcpError) {
    return error;
  }
  if (error instanceof InvalidParamsError) {
    return new AdapterError(error.message, error.errorCode, error.statusCode);
  }
  if (managed.state === "exited" || managed.connectionClosed) {
    return new ProcessExitedError(describeExit(managed));
  }
  if (error instanceof RequestError) {
    if (error.code === -32000) {
      return new AcpError(`${managed.adapter.name} requires authentication: ${error.message}`, 401, "AUTH_REQUIRED");
    }
    if (error.code === -32602) {
      return new AdapterError(`${label} rejected: ${error.message}`, "INVALID_PARAMS", 400);
    }
    return new AdapterError(`${label} failed: ${error.message}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new AdapterError(`${label} failed: ${message}`);
}

export async function initializeAgent(managed: ManagedProcess, timeoutMs = INITIALIZE_TIMEOUT_MS): Promise<acp.InitializeResponse> {
  const response = await withTimeout(
    managed,
    managed.connection.agent.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} } },
        _meta: CODEX_DIAGNOSTIC_CAPABILITY,
      },
      clientInfo: clientInfo(),
    }),
    timeoutMs,
    "initialize"
  );
  if (response.protocolVersion !== PROTOCOL_VERSION) {
    throw new AgentUnavailableError(`Unsupported ACP protocol version ${response.protocolVersion}`);
  }
  managed.initializeResponse = response;
  return response;
}

export async function createAgentSession(
  managed: ManagedProcess,
  cwd: string
): Promise<acp.NewSessionResponse> {
  const response = await withTimeout(
    managed,
    managed.connection.agent.request(AGENT_METHODS.session_new, { cwd, mcpServers: [] }),
    NEW_SESSION_TIMEOUT_MS,
    "session.new"
  );
  managed.acpSessionId = response.sessionId;
  managed.modes = response.modes ?? null;
  managed.configOptions = flattenConfigOptions(response.configOptions, isCodexAdapter(managed));
  return response;
}

export async function loadAgentSession(
  managed: ManagedProcess,
  acpSessionId: string,
  cwd: string
): Promise<acp.LoadSessionResponse> {
  if (!managed.initializeResponse?.agentCapabilities?.loadSession) {
    throw new AgentUnavailableError("This Agent does not support reopening a previous ACP session");
  }
  managed.acpSessionId = acpSessionId;
  const response = await withTimeout(
    managed,
    managed.connection.agent.request(AGENT_METHODS.session_load, { sessionId: acpSessionId, cwd, mcpServers: [] }),
    LOAD_SESSION_TIMEOUT_MS,
    "session.load"
  );
  managed.modes = response.modes ?? null;
  managed.configOptions = flattenConfigOptions(response.configOptions, isCodexAdapter(managed));
  return response;
}

function requireAcpSessionId(managed: ManagedProcess): string {
  if (!managed.acpSessionId) {
    throw new AdapterError("The adapter session has not been created yet");
  }
  return managed.acpSessionId;
}

export async function setConfigOption(
  managed: ManagedProcess,
  configId: string,
  value: string | boolean
): Promise<AcpConfigOption[]> {
  const sessionId = requireAcpSessionId(managed);
  const request: acp.SetSessionConfigOptionRequest =
    typeof value === "boolean"
      ? { sessionId, configId, type: "boolean", value }
      : { sessionId, configId, value };
  const response = await withTimeout(
    managed,
    managed.connection.agent.request(AGENT_METHODS.session_set_config_option, request),
    CONFIG_TIMEOUT_MS,
    "session.set_config_option"
  );
  managed.configOptions = flattenConfigOptions(response.configOptions, isCodexAdapter(managed));
  return managed.configOptions;
}

/** Sends the prompt; the returned promise settles when the agent ends the turn. */
export async function sendPrompt(
  managed: ManagedProcess,
  text: string
): Promise<acp.PromptResponse & { usage?: unknown }> {
  const sessionId = requireAcpSessionId(managed);
  try {
    const response = await managed.connection.agent.request(AGENT_METHODS.session_prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    if (!isCodexAdapter(managed) || response.stopReason === "cancelled") return response;
    const failure = readCodexDiagnostic(response._meta) ?? managed.turn?.legacyCodexFailure;
    if (failure?.severity === "error") {
      throw new AcpError(failure.message, 502, failure.code);
    }
    return response;
  } catch (error: unknown) {
    if (isCodexAdapter(managed) && error instanceof RequestError) {
      const legacy = managed.turn?.legacyCodexFailure;
      if (legacy || isCodexModelRejection(error.message) || isCodexModelRejection(JSON.stringify(error.data) ?? "")) {
        throw new AcpError(CODEX_MODEL_UNAVAILABLE, 502, "MODEL_UNAVAILABLE");
      }
      const message = error.code === -32000
        ? "Codex 需要登录。请在 Codex 登录后重试。"
        : "Codex 未能完成这次请求。请重试，或在 Agent 设置中检查 Codex 状态。";
      throw new AcpError(message, 502, "PROMPT_FAILED");
    }
    throw error;
  }
}

export async function cancelTurn(managed: ManagedProcess): Promise<void> {
  if (!managed.turn) {
    return;
  }
  managed.turn.cancelRequested = true;
  resolvePendingPermissions(managed);
  const sessionId = requireAcpSessionId(managed);
  try {
    await managed.connection.agent.notify(AGENT_METHODS.session_cancel, { sessionId });
  } catch (error: unknown) {
    throw toAcpError(managed, error, "session.cancel");
  }
}

function sessionCapabilities(managed: ManagedProcess): acp.SessionCapabilities {
  return managed.initializeResponse?.agentCapabilities?.sessionCapabilities ?? {};
}

/** The app-side session id if the agent can still be talked to, else null. */
function liveAcpSessionId(managed: ManagedProcess): string | null {
  if (!managed.acpSessionId || managed.state === "exited" || managed.connectionClosed) {
    return null;
  }
  return managed.acpSessionId;
}

/**
 * Releases the agent-side session behind a deliberate close (ADR-0003: `DELETE` is
 * `session/close` plus the index row). Attempted whenever the connection is still usable —
 * `session/close` is an optional method, and an agent that does not implement it answers
 * "method not found", which costs one round trip and is swallowed below.
 */
export async function closeAgentSession(managed: ManagedProcess): Promise<void> {
  const sessionId = liveAcpSessionId(managed);
  if (!sessionId) {
    return;
  }
  try {
    await withTimeout(
      managed,
      managed.connection.agent.request(AGENT_METHODS.session_close, { sessionId }),
      CLOSE_TIMEOUT_MS,
      "session.close"
    );
  } catch {
    // The process is retired right after; an agent that cannot close still gets killed.
  }
}

/**
 * Throws away a session the app will never use again — the probe's, which exists only to learn
 * whether the full-access mode is offered. `session/delete` is the one that also removes it from
 * `session/list`, so the user does not find an empty session in `claude --resume`;
 * `session/close` is the fallback for agents that do not advertise `sessionCapabilities.delete`.
 */
export async function discardAgentSession(managed: ManagedProcess): Promise<void> {
  const sessionId = liveAcpSessionId(managed);
  if (!sessionId) {
    return;
  }
  if (!sessionCapabilities(managed).delete) {
    await closeAgentSession(managed);
    return;
  }
  try {
    await withTimeout(
      managed,
      managed.connection.agent.request(AGENT_METHODS.session_delete, { sessionId }),
      CLOSE_TIMEOUT_MS,
      "session.delete"
    );
  } catch {
    // Best effort: the process is killed right after either way.
  }
}

// --- Turns ------------------------------------------------------------------------------------

export function beginTurn(managed: ManagedProcess, turnId: string): void {
  clearIdleTimer(managed);
  managed.turn = { turnId, cancelRequested: false, legacyCodexFailure: null };
  emitEvent(managed, { type: "turn_start", sessionId: managed.sessionId, turnId });
}

export function endTurn(
  managed: ManagedProcess,
  turnId: string,
  stopReason: string,
  usage: unknown | null
): void {
  if (managed.turn?.turnId !== turnId) {
    return;
  }
  managed.turn = null;
  resolvePendingPermissions(managed);
  emitEvent(managed, { type: "turn_end", sessionId: managed.sessionId, turnId, stopReason, usage });
  if (managed.state === "ready") {
    startIdleTimer(managed);
  }
}

// --- Lifecycle --------------------------------------------------------------------------------

export function markReady(managed: ManagedProcess): void {
  managed.state = "ready";
  startIdleTimer(managed);
}

export function startIdleTimer(managed: ManagedProcess): void {
  clearIdleTimer(managed);
  const timer = setTimeout(() => retireProcess(managed, "idle"), idleTimeoutMs());
  timer.unref();
  managed.idleTimer = timer;
}

function clearIdleTimer(managed: ManagedProcess): void {
  if (managed.idleTimer) {
    clearTimeout(managed.idleTimer);
    managed.idleTimer = null;
  }
}

function killChild(managed: ManagedProcess): void {
  const child = managed.child;
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const escalation = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }, KILL_GRACE_MS);
  escalation.unref();
}

/**
 * Stops the process deliberately. Subscribers learn why through a final event: an idle
 * recycle is reported as `PROCESS_IDLE` so the sidebar can reconnect lazily instead of
 * immediately respawning the process it just released.
 */
export function retireProcess(managed: ManagedProcess, reason: RetireReason): void {
  if (managed.state === "exited" || managed.state === "retiring") {
    return;
  }
  clearIdleTimer(managed);
  managed.state = "retiring";
  managed.retireReason = reason;
  if (managed.turn) {
    const turnId = managed.turn.turnId;
    managed.turn = null;
    resolvePendingPermissions(managed);
    emitEvent(managed, {
      type: "turn_end",
      sessionId: managed.sessionId,
      turnId,
      stopReason: "cancelled",
      usage: null,
    });
  }
  if (reason === "idle") {
    emitEvent(managed, {
      type: "session_error",
      sessionId: managed.sessionId,
      code: "PROCESS_IDLE",
      message: "The agent process was recycled after ten minutes without a prompt",
    });
  }
  killChild(managed);
}

function handleExit(
  managed: ManagedProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
  error?: Error
): void {
  if (managed.state === "exited") {
    return;
  }
  const wasRetiring = managed.state === "retiring";
  managed.exitCode = code;
  managed.exitSignal = signal;
  managed.state = "exited";
  clearIdleTimer(managed);
  resolvePendingPermissions(managed);
  if (error) {
    appendStderr(managed, error.message);
  }
  if (!wasRetiring) {
    const message = describeExit(managed);
    console.warn(`[acp] ${message}`);
    emitEvent(managed, {
      type: "session_error",
      sessionId: managed.sessionId,
      code: "PROCESS_EXITED",
      message,
    });
    if (managed.turn) {
      const turnId = managed.turn.turnId;
      managed.turn = null;
      emitEvent(managed, {
        type: "turn_end",
        sessionId: managed.sessionId,
        turnId,
        stopReason: "error",
        usage: null,
      });
    }
  }
  closeListeners(managed);
  const globals = acpGlobals();
  if (globals.processes.get(managed.key) === managed) {
    globals.processes.delete(managed.key);
  }
  managed.hooks.onExited?.(managed, wasRetiring ? (managed.retireReason ?? "closed") : "crashed");
}

function installExitHook(): void {
  const globals = acpGlobals();
  if (globals.exitHookInstalled) {
    return;
  }
  globals.exitHookInstalled = true;
  process.once("exit", () => {
    for (const managed of globals.processes.values()) {
      try {
        managed.child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
  });
}

/** Waits for the child to exit after a retire, bounded so a stuck adapter cannot stall callers. */
export function waitForExit(managed: ManagedProcess, timeoutMs: number = KILL_GRACE_MS + 1000): Promise<void> {
  if (managed.state === "exited") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref();
    managed.child.once("exit", () => {
      clearTimeout(timer);
      // Let the exit handler run before callers observe the state.
      setImmediate(resolve);
    });
  });
}

/** Retires every live process; used by the desktop shutdown path and the test harness. */
export async function shutdownAllProcesses(): Promise<void> {
  const managedProcesses = [...acpGlobals().processes.values()];
  for (const managed of managedProcesses) {
    retireProcess(managed, "closed");
  }
  await Promise.all(managedProcesses.map((managed) => waitForExit(managed)));
}
