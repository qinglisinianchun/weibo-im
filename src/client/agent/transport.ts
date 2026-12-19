import type {
  AcpConfigOption,
  AgentDescriptor,
  AgentSessionEvent,
  AgentSessionRecord,
  AgentSessionResponse,
  AgentSessionsResponse,
  AgentsResponse,
  CreateAgentSessionRequest,
  PromptRequest,
  PromptResponse,
  SetSessionConfigRequest,
  SetSessionConfigResponse,
} from "@/types/agent";

/**
 * Wire access for the agent sidebar (ADR-0003 D9): plain `fetch` for commands, `EventSource`
 * for the session event stream. Every helper takes an `AbortSignal` so the controller can
 * cancel in-flight work when the selection changes.
 */

export class AgentTransportError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "AgentTransportError";
    this.status = status;
    this.code = code;
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
}

const BASE = "/api/agent";

async function readError(response: Response): Promise<AgentTransportError> {
  const fallback = `HTTP ${String(response.status)}`;
  try {
    const body: unknown = await response.json();
    if (body && typeof body === "object") {
      const nested = (body as { error?: { code?: unknown; message?: unknown } }).error;
      if (nested && typeof nested === "object") {
        return new AgentTransportError(
          typeof nested.message === "string" ? nested.message : fallback,
          response.status,
          typeof nested.code === "string" ? nested.code : "API_ERROR"
        );
      }
    }
  } catch {
    // Not a JSON envelope; fall through to the status line.
  }
  return new AgentTransportError(fallback, response.status, "API_ERROR");
}

async function request<Payload>(
  path: string,
  init: RequestInit & RequestOptions = {}
): Promise<Payload> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      ...init,
      headers: init.body === undefined ? init.headers : { "Content-Type": "application/json", ...init.headers },
      cache: "no-store",
    });
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new AgentTransportError("无法连接本地服务", 0, "NETWORK_ERROR");
  }
  if (!response.ok) {
    throw await readError(response);
  }
  const payload = (await response.json()) as { ok?: unknown };
  if (payload.ok !== true) {
    throw new AgentTransportError("响应不是成功信封", 502, "PROTOCOL_ERROR");
  }
  return payload as Payload;
}

export async function fetchAgents(refresh: boolean, options: RequestOptions = {}): Promise<AgentDescriptor[]> {
  const body = await request<AgentsResponse>(`/agents${refresh ? "?refresh=1" : ""}`, {
    method: "GET",
    signal: options.signal,
  });
  return body.agents;
}

export async function fetchDraftModelOptions(agentId: string, model: string, options: RequestOptions = {}): Promise<AcpConfigOption[]> {
  const path = `/agents/${encodeURIComponent(agentId)}/options?model=${encodeURIComponent(model)}`;
  const body = await request<SetSessionConfigResponse>(path, { method: "GET", signal: options.signal });
  return body.configOptions;
}

export async function fetchSessions(options: RequestOptions = {}): Promise<AgentSessionRecord[]> {
  const body = await request<AgentSessionsResponse>("/sessions", { method: "GET", signal: options.signal });
  return body.sessions;
}

export interface AgentCliEndpoint {
  command: string;
  server: string;
}

export async function fetchAgentCli(options: RequestOptions = {}): Promise<AgentCliEndpoint> {
  const body = await request<Partial<AgentCliEndpoint>>("/cli", { signal: options.signal });
  if (typeof body.command !== "string" || !(body.command.startsWith("/") || /^[A-Za-z]:[\\/]/.test(body.command)) ||
    typeof body.server !== "string" || !/^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}$/.test(body.server)) {
    throw new AgentTransportError("无法验证本机 CLI 信息", 502, "PROTOCOL_ERROR");
  }
  return { command: body.command, server: body.server };
}

export function createSession(
  input: CreateAgentSessionRequest,
  options: RequestOptions = {}
): Promise<AgentSessionResponse> {
  return request<AgentSessionResponse>("/sessions", {
    method: "POST",
    body: JSON.stringify(input),
    signal: options.signal,
  });
}

export function fetchSessionDetail(
  sessionId: string,
  options: RequestOptions = {}
): Promise<AgentSessionResponse> {
  return request<AgentSessionResponse>(`/sessions/${encodeURIComponent(sessionId)}`, {
    method: "GET",
    signal: options.signal,
  });
}

export function sendPrompt(
  sessionId: string,
  input: PromptRequest,
  options: RequestOptions = {}
): Promise<PromptResponse> {
  return request<PromptResponse>(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
    method: "POST",
    body: JSON.stringify(input),
    signal: options.signal,
  });
}

export async function cancelTurn(sessionId: string, options: RequestOptions = {}): Promise<void> {
  await request<{ ok: true }>(`/sessions/${encodeURIComponent(sessionId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({}),
    signal: options.signal,
  });
}

export async function respondToPermission(
  sessionId: string,
  input: { requestId: string; optionId: string | null }
): Promise<void> {
  await request(`/sessions/${encodeURIComponent(sessionId)}/permission`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function setSessionConfig(
  sessionId: string,
  input: SetSessionConfigRequest,
  options: RequestOptions = {}
): Promise<AcpConfigOption[]> {
  const body = await request<SetSessionConfigResponse>(`/sessions/${encodeURIComponent(sessionId)}/config`, {
    method: "POST",
    body: JSON.stringify(input),
    signal: options.signal,
  });
  return body.configOptions;
}

export async function deleteSession(sessionId: string, options: RequestOptions = {}): Promise<void> {
  await request<{ ok: true }>(`/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    signal: options.signal,
  });
}

/** Every `event:` name the server emits; the payload type equals the name (ADR-0003). */
const STREAM_EVENT_NAMES: readonly AgentSessionEvent["type"][] = [
  "replay_start",
  "replay_end",
  "turn_start",
  "update",
  "permission",
  "permission_request",
  "permission_resolved",
  "session_notice",
  "turn_end",
  "session_error",
  "ping",
];

export interface AgentStreamHandlers {
  onOpen(): void;
  onEvent(event: AgentSessionEvent): void;
  /** The stream is closed by the time this runs; reopening is the caller's decision. */
  onError(): void;
}

export interface AgentStream {
  close(): void;
  readonly closed: boolean;
}

/**
 * Subscribes to a session's SSE stream.
 *
 * The browser's own reconnect is deliberately never used: `GET /events` spawns the adapter
 * process when it is not running, so an automatic retry after a clean EOF — an idle recycle,
 * a dev server restart, a laptop waking up — would resurrect a process the server had just
 * released, and would do so outside every budget the controller keeps. The stream is closed
 * on the first error instead, and the caller decides whether to open a new one.
 */
export function openSessionStream(sessionId: string, handlers: AgentStreamHandlers): AgentStream {
  const source = new EventSource(`${BASE}/sessions/${encodeURIComponent(sessionId)}/events`);
  let closed = false;

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    source.close();
  };

  const listener = (raw: Event) => {
    if (closed) {
      return;
    }
    const data = (raw as MessageEvent<string>).data;
    let parsed: AgentSessionEvent;
    try {
      parsed = JSON.parse(data) as AgentSessionEvent;
    } catch {
      return;
    }
    handlers.onEvent(parsed);
  };
  for (const name of STREAM_EVENT_NAMES) {
    source.addEventListener(name, listener);
  }
  source.onopen = () => {
    if (!closed) {
      handlers.onOpen();
    }
  };
  source.onerror = () => {
    if (closed) {
      return;
    }
    // `readyState === CONNECTING` means the browser already scheduled its own retry; closing
    // here is what cancels it.
    close();
    handlers.onError();
  };

  return {
    close,
    get closed() {
      return closed;
    },
  };
}
