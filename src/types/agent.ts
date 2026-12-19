import type { ConversationKey } from "@/types/api";

/**
 * Wire contracts for the agent sidebar API (ADR-0003, D7 to D9).
 *
 * ACP payloads are passed through untouched; the minimal shapes below only name the
 * fields this app reads. The full types live in `@agentclientprotocol/sdk`, which is
 * a server-only dependency introduced in stage 2.
 */

export type AgentId = "claude" | "codex" | `custom-${string}` | `registry-${string}`;

export type AgentSource = "custom" | "registry" | "detected";

export interface AgentDescriptor {
  id: AgentId;
  name: string;
  source?: AgentSource;
  /** Version recorded in the local profile. */
  adapterVersion: string;
  /** `agentInfo.version` reported during `initialize`, when available. */
  agentVersion: string | null;
  /** Config returned by the most recent successful probe. */
  configOptions?: AcpConfigOption[];
  available: boolean;
  /** Human-readable reason when `available` is false (auth missing, spawn failed, timeout, no full-access mode). */
  reason: string | null;
  reasonCode?: string;
  /** Unix seconds of the probe this descriptor came from. */
  probedAt: number;
}

export interface AgentsResponse {
  ok: true;
  agents: AgentDescriptor[];
}

/** One choice of a select option. Grouped ACP options are flattened by the server before they reach clients. */
export interface AcpConfigChoice {
  value: string;
  name: string;
  description?: string | null;
  /** Group name when the agent reported grouped options; informational only. */
  group?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description?: string | null;
  /** ACP reserved categories are "mode", "model", "model_config", "thought_level". */
  category?: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  /** Present for `type: "select"`. */
  options?: AcpConfigChoice[];
}

/** Minimal view of an ACP `session/update` payload; the rest is forwarded verbatim. */
export interface AcpSessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export interface AgentSessionRecord {
  id: string;
  agentId: AgentId;
  acpSessionId: string;
  title: string | null;
  cwd: string;
  model: string | null;
  effort: string | null;
  /** Last IM conversation injected into this session, or null before the first prompt. */
  conversationKey: ConversationKey | null;
  promptCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentSessionsResponse {
  ok: true;
  sessions: AgentSessionRecord[];
}

export interface CreateAgentSessionRequest {
  agentId: AgentId;
  model?: string;
  effort?: string;
  conversationKey?: ConversationKey;
}

export interface AgentSessionResponse {
  ok: true;
  session: AgentSessionRecord;
  /** Present when the adapter process is alive for this session. */
  configOptions: AcpConfigOption[] | null;
  /** True while a prompt turn is running. */
  busy: boolean;
}

export interface ConversationReference {
  key: ConversationKey;
  name: string | null;
}

export interface PromptRequest {
  /** Explicit references for this turn. An empty list clears the previous context. */
  conversationKeys?: ConversationKey[];
  text: string;
  /** Omit to reuse the session binding. Null explicitly clears it. */
  conversationKey?: ConversationKey | null;
}

export interface PromptResponse {
  ok: true;
  turnId: string;
}

export interface SetSessionConfigRequest {
  configId: string;
  /** Booleans are sent to the agent as the ACP `{ type: "boolean", value }` form. */
  value: string | boolean;
}

export interface AgentCliResponse {
  ok: true;
  command: string;
  server: string;
}

export interface ResolveAgentPermissionRequest {
  requestId: string;
  optionId: string | null;
}

export interface AgentPermissionOption {
  id: string;
  label: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/**
 * Acknowledgement-only success bodies: `POST /api/agent/sessions/:id/cancel` and
 * `DELETE /api/agent/sessions/:id`. Both act on the adapter and have nothing to report back;
 * failures still use the ADR-0001 `{ ok: false, error }` envelope.
 */
export interface AgentAckResponse {
  ok: true;
}

export interface SetSessionConfigResponse {
  ok: true;
  configOptions: AcpConfigOption[];
}

/**
 * Server-sent events on `GET /api/agent/sessions/:id/events`; `event:` name equals `type`.
 * A subscriber first receives `replay_start`, the buffered or replayed history, then `replay_end`.
 */
export type AgentSessionEvent =
  | { type: "replay_start"; sessionId: string }
  | { type: "replay_end"; sessionId: string }
  | { type: "turn_start"; sessionId: string; turnId: string }
  | { type: "update"; sessionId: string; turnId: string | null; update: AcpSessionUpdate }
  | { type: "permission"; sessionId: string; turnId: string | null; title: string; optionId: string }
  | { type: "permission_request"; sessionId: string; requestId: string; title: string; options: AgentPermissionOption[] }
  | { type: "permission_resolved"; sessionId: string; requestId: string }
  | { type: "turn_end"; sessionId: string; turnId: string; stopReason: string; usage: unknown | null }
  | { type: "session_notice"; sessionId: string; turnId: string | null; code: string; message: string }
  | { type: "session_error"; sessionId: string; turnId?: string | null; code: string; message: string }
  | { type: "ping"; sessionId: string; at: number };
