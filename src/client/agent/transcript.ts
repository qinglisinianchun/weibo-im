import type { AcpSessionUpdate, AgentSessionEvent } from "@/types/agent";
import type { ConversationReference } from "@/types/agent";

/**
 * Pure reduction of the session event stream into renderable entries.
 *
 * Nothing is stored in the browser (ADR-0003 D7): a reconnect replays the whole log between
 * `replay_start` and `replay_end`, so the reducer must be deterministic and must rebuild the
 * same transcript from the same events. That is why it is a plain function over a plain state
 * value rather than a mutable buffer inside the controller.
 */

export type TranscriptEntryKind =
  | "user"
  | "agent"
  | "thinking"
  | "tool"
  | "permission"
  | "notice"
  | "error";

export interface TranscriptToolState {
  callId: string;
  title: string;
  /** ACP tool call status: `pending`, `in_progress`, `completed`, `failed`. */
  status: string;
  kind: string | null;
}

export interface TranscriptEntry {
  id: string;
  kind: TranscriptEntryKind;
  turnId: string | null;
  text: string;
  tool: TranscriptToolState | null;
  /** `session_error` code for error entries, `stopReason` for turn notices. */
  code: string | null;
}

export interface TranscriptState {
  entries: TranscriptEntry[];
  /** Index into `entries` for each tool call id, so updates patch the entry they belong to. */
  toolIndex: Record<string, number>;
  /** True while a turn is running; rebuilt from the replayed log, never assumed. */
  busy: boolean;
  seq: number;
}

export function emptyTranscript(): TranscriptState {
  return { entries: [], toolIndex: {}, busy: false, seq: 0 };
}

/**
 * A prompt the user sent that the event log does not carry back.
 *
 * Adapters do not notify the user's own message while the turn runs, so the server's in-memory
 * log holds no `user_message_chunk` for it; only a `session/load` replay reproduces one. The
 * echo therefore cannot live inside `TranscriptState`, which a replay replaces wholesale — it
 * is kept beside the state and merged in at render time, then reconciled against every replay.
 */
export interface PendingPrompt {
  /** Local entry id, distinct from the `e<seq>` ids the reducer mints. */
  id: string;
  /** Turn id from `PromptResponse`, null until the prompt round trip answers. */
  turnId: string | null;
  text: string;
  scope?: ConversationReference[];
  /** Where the echo belongs among the log-derived entries while its turn is still unknown. */
  anchor: number;
}

export function pendingPromptEntry(prompt: PendingPrompt): TranscriptEntry {
  return { id: prompt.id, kind: "user", turnId: prompt.turnId, text: prompt.text, tool: null, code: null };
}

/**
 * Renders the log-derived transcript together with the prompts the log does not carry. A
 * prompt whose turn is already visible is placed right before that turn's first entry, so the
 * question keeps sitting above its answer; anything else falls back to where it was sent.
 */
export function mergePendingPrompts(
  state: TranscriptState,
  pending: readonly PendingPrompt[]
): TranscriptEntry[] {
  if (pending.length === 0) {
    return state.entries;
  }
  const merged = state.entries.slice();
  let inserted = 0;
  for (const prompt of pending) {
    const turnStart =
      prompt.turnId === null ? -1 : merged.findIndex((entry) => entry.turnId === prompt.turnId);
    const at = turnStart >= 0 ? turnStart : Math.min(prompt.anchor + inserted, merged.length);
    merged.splice(at, 0, pendingPromptEntry(prompt));
    inserted += 1;
  }
  return merged;
}

/**
 * Prompts a freshly replayed log does not already account for. A `session/load` replay carries
 * the user's own messages back (with no turn id, since the load runs outside any turn), so the
 * echo has to be matched by text and consumed once per occurrence; a log written by a live
 * process carries none of them, and every pending prompt survives.
 */
export function reconcilePendingPrompts(
  state: TranscriptState,
  pending: readonly PendingPrompt[]
): PendingPrompt[] {
  if (pending.length === 0) {
    return [];
  }
  const replayedTurns = new Set<string>();
  const replayedText = new Map<string, number>();
  for (const entry of state.entries) {
    if (entry.kind !== "user") {
      continue;
    }
    if (entry.turnId !== null) {
      replayedTurns.add(entry.turnId);
    }
    const key = stripInjectedContext(entry.text).trim();
    replayedText.set(key, (replayedText.get(key) ?? 0) + 1);
  }
  const kept: PendingPrompt[] = [];
  for (const prompt of pending) {
    if (prompt.turnId !== null && replayedTurns.has(prompt.turnId)) {
      continue;
    }
    const remaining = replayedText.get(prompt.text) ?? 0;
    if (remaining > 0) {
      replayedText.set(prompt.text, remaining - 1);
      continue;
    }
    // Newer than everything the log holds, so it belongs after the replayed history.
    kept.push({ ...prompt, anchor: state.entries.length });
  }
  return kept;
}

/** Entry kinds whose consecutive chunks belong to one bubble. */
const MERGEABLE = new Set<TranscriptEntryKind>(["user", "agent", "thinking"]);

const CONTENT_PLACEHOLDER: Record<string, string> = {
  image: "[图片]",
  audio: "[音频]",
  resource: "[资源]",
  resource_link: "[资源链接]",
};

/** Text of an ACP content block; non-text blocks become a short label rather than vanishing. */
export function contentText(content: unknown): string {
  if (!content || typeof content !== "object") {
    return "";
  }
  const block = content as { type?: unknown; text?: unknown; name?: unknown; uri?: unknown };
  if (block.type === "text" && typeof block.text === "string") {
    return block.text;
  }
  if (typeof block.type !== "string") {
    return "";
  }
  const label = CONTENT_PLACEHOLDER[block.type] ?? `[${block.type}]`;
  const name = typeof block.name === "string" ? block.name : typeof block.uri === "string" ? block.uri : "";
  return name ? `${label} ${name}` : label;
}

function append(state: TranscriptState, entry: Omit<TranscriptEntry, "id">): TranscriptState {
  const seq = state.seq + 1;
  return {
    ...state,
    entries: [...state.entries, { ...entry, id: `e${String(seq)}` }],
    seq,
  };
}

function appendChunk(
  state: TranscriptState,
  kind: TranscriptEntryKind,
  turnId: string | null,
  text: string
): TranscriptState {
  if (text.length === 0) {
    return state;
  }
  const last = state.entries[state.entries.length - 1];
  if (last && last.kind === kind && last.turnId === turnId && MERGEABLE.has(kind)) {
    const entries = state.entries.slice(0, -1);
    entries.push({ ...last, text: last.text + text });
    return { ...state, entries };
  }
  return append(state, { kind, turnId, text, tool: null, code: null });
}

function toolFields(update: AcpSessionUpdate): { callId: string; title: string; status: string; kind: string | null } {
  const raw = update as { toolCallId?: unknown; title?: unknown; status?: unknown; kind?: unknown };
  return {
    callId: typeof raw.toolCallId === "string" ? raw.toolCallId : "",
    title: typeof raw.title === "string" ? raw.title : "",
    status: typeof raw.status === "string" ? raw.status : "pending",
    kind: typeof raw.kind === "string" ? raw.kind : null,
  };
}

function startToolCall(state: TranscriptState, turnId: string | null, update: AcpSessionUpdate): TranscriptState {
  const fields = toolFields(update);
  const next = append(state, {
    kind: "tool",
    turnId,
    text: "",
    tool: { callId: fields.callId, title: fields.title || "工具调用", status: fields.status, kind: fields.kind },
    code: null,
  });
  if (!fields.callId) {
    return next;
  }
  return { ...next, toolIndex: { ...next.toolIndex, [fields.callId]: next.entries.length - 1 } };
}

/** A `tool_call_update` patches the entry its id points at; an unknown id starts a new one. */
function patchToolCall(state: TranscriptState, turnId: string | null, update: AcpSessionUpdate): TranscriptState {
  const fields = toolFields(update);
  const index = fields.callId ? state.toolIndex[fields.callId] : undefined;
  const existing = index === undefined ? undefined : state.entries[index];
  if (index === undefined || !existing || !existing.tool) {
    return startToolCall(state, turnId, update);
  }
  const raw = update as { title?: unknown; status?: unknown; kind?: unknown };
  const entries = state.entries.slice();
  entries[index] = {
    ...existing,
    tool: {
      ...existing.tool,
      title: typeof raw.title === "string" && raw.title.length > 0 ? raw.title : existing.tool.title,
      status: typeof raw.status === "string" ? raw.status : existing.tool.status,
      kind: typeof raw.kind === "string" ? raw.kind : existing.tool.kind,
    },
  };
  return { ...state, entries };
}

const STOP_REASON_LABEL: Record<string, string> = {
  cancelled: "已停止本回合",
  refusal: "Agent 拒绝了本回合",
  max_tokens: "达到 token 上限，回合结束",
  max_turn_requests: "达到请求上限，回合结束",
  error: "回合因错误结束",
};

export const FATAL_SESSION_ERROR_CODES = new Set([
  "LOAD_FAILED",
  "NEVER_PROMPTED",
  "SESSION_NOT_FOUND",
  "INTERNAL_ERROR",
]);

/**
 * Applies one event. `replay_start`, `replay_end` and `ping` carry no transcript content; the
 * controller drives the replay window with them and hands everything else here.
 */
export function reduceTranscript(state: TranscriptState, event: AgentSessionEvent): TranscriptState {
  switch (event.type) {
    case "turn_start":
      return { ...state, busy: true };
    case "turn_end": {
      const label = STOP_REASON_LABEL[event.stopReason];
      const ended = { ...state, busy: false };
      const last = state.entries.at(-1);
      if (event.stopReason === "error" && last?.kind === "error" && last.turnId === event.turnId) return ended;
      return label
        ? append(ended, { kind: "notice", turnId: event.turnId, text: label, tool: null, code: event.stopReason })
        : ended;
    }
    case "permission":
      return append(state, {
        kind: "permission",
        turnId: event.turnId,
        text: `已自动允许：${event.title}`,
        tool: null,
        code: event.optionId,
      });
    case "session_error":
      return append(state, {
        kind: "error",
        turnId: event.turnId ?? null,
        text: event.message,
        tool: null,
        code: event.code,
      });
    case "session_notice":
      return append(state, {
        kind: "notice",
        turnId: event.turnId,
        text: event.message,
        tool: null,
        code: event.code,
      });
    case "update":
      return reduceUpdate(state, event.turnId, event.update);
    default:
      return state;
  }
}

function reduceUpdate(
  state: TranscriptState,
  turnId: string | null,
  update: AcpSessionUpdate
): TranscriptState {
  const content = (update as { content?: unknown }).content;
  switch (update.sessionUpdate) {
    case "user_message_chunk":
      return appendChunk(state, "user", turnId, contentText(content));
    case "agent_message_chunk":
      return appendChunk(state, "agent", turnId, contentText(content));
    case "agent_thought_chunk":
      return appendChunk(state, "thinking", turnId, contentText(content));
    case "tool_call":
      return startToolCall(state, turnId, update);
    case "tool_call_update":
      return patchToolCall(state, turnId, update);
    default:
      // Plans, command lists and the agent's own config bookkeeping are not part of the
      // first transcript; they reach the controller through the raw event when needed.
      return state;
  }
}

/**
 * The context prefix the server injects on the first prompt of a session is protocol, not
 * conversation; hide it so the transcript shows what the user typed.
 */
const CONTEXT_PREFIX = /^(?:<weibo-im-context\b[^>]*\/>\n(?:Fetch messages with [^\n]*\n(?:Cite source messages[^\n]*\n)?|Use no previously bound Weibo conversation unless requested\.\n))+/;

export function stripInjectedContext(text: string): string {
  return text.replace(CONTEXT_PREFIX, "");
}

/**
 * Entry kinds that record *how* the agent worked rather than what it said.
 *
 * `notice` is deliberately not one of them: "已停止本回合" or "达到 token 上限" explains why an
 * answer is missing, so hiding it behind a fold would hide the outcome, not the working.
 */
const PROCESS_KINDS = new Set<TranscriptEntryKind>(["thinking", "tool", "permission"]);

/**
 * One exchange: what the user asked, how the agent got there, and what it answered.
 *
 * The reducer emits a flat stream because that is what the event log is, but a reader does not
 * want a flat stream — a finished turn is "prompt, then answer", and the dozen thinking blocks
 * and tool calls in between are evidence they can open if the answer surprises them. Folding is
 * a property of the turn, so the grouping has to exist somewhere; putting it here rather than in
 * the component keeps it pure and testable, and keeps `AgentTranscript` a renderer.
 *
 * Turns are delimited by `user` entries rather than by `turnId`, because a prompt that has not
 * finished its round trip yet has no turn id at all (see `PendingPrompt`), and a session-level
 * error has none by construction.
 */
export interface TranscriptTurn {
  /** Stable across re-renders: the turn id when known, otherwise the first entry's id. */
  id: string;
  turnId: string | null;
  prompt: TranscriptEntry | null;
  /** Thinking, tool calls, auto-granted permissions and turn notices, in arrival order. */
  process: TranscriptEntry[];
  /** The agent's own words. */
  messages: TranscriptEntry[];
  /**
   * How the turn ended — stop notices and session errors. Always outside the fold: these are the
   * reason an answer is short or absent, which is exactly what a collapsed row would bury.
   */
  outcomes: TranscriptEntry[];
}

export function groupTranscript(entries: readonly TranscriptEntry[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | null = null;

  const open = (entry: TranscriptEntry, prompt: TranscriptEntry | null): TranscriptTurn => {
    const turn: TranscriptTurn = {
      id: entry.turnId ?? entry.id,
      turnId: entry.turnId,
      prompt,
      process: [],
      messages: [],
      outcomes: [],
    };
    turns.push(turn);
    return turn;
  };

  for (const entry of entries) {
    if (entry.kind === "user") {
      current = open(entry, entry);
      continue;
    }
    if (current === null) {
      // Replayed history can start mid-turn, and `session_error` can arrive before any prompt.
      current = open(entry, null);
    } else if (
      entry.turnId !== null &&
      current.turnId !== null &&
      entry.turnId !== current.turnId
    ) {
      // A new turn without an echoed prompt: the adapter answered something we did not send.
      current = open(entry, null);
    } else if (current.turnId === null && entry.turnId !== null) {
      // The prompt's round trip has since named the turn it started.
      current.turnId = entry.turnId;
    }

    if (entry.kind === "agent") {
      current.messages.push(entry);
    } else if (PROCESS_KINDS.has(entry.kind)) {
      current.process.push(entry);
    } else {
      current.outcomes.push(entry);
    }
  }

  return turns;
}

/** One-line summary for a folded process block: enough to decide whether to open it. */
export function summarizeProcess(process: readonly TranscriptEntry[]): {
  toolCount: number;
  failedCount: number;
  thinkingChars: number;
} {
  let toolCount = 0;
  let failedCount = 0;
  let thinkingChars = 0;
  for (const entry of process) {
    if (entry.kind === "tool") {
      toolCount += 1;
      if (entry.tool?.status === "failed") {
        failedCount += 1;
      }
    } else if (entry.kind === "thinking") {
      thinkingChars += entry.text.length;
    }
  }
  return { toolCount, failedCount, thinkingChars };
}
