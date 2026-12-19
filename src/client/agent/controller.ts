import * as transport from "@/client/agent/transport";
import {
  emptyTranscript,
  mergePendingPrompts,
  reconcilePendingPrompts,
  reduceTranscript,
  FATAL_SESSION_ERROR_CODES,
  type PendingPrompt,
  type TranscriptEntry,
  type TranscriptState,
} from "@/client/agent/transcript";
import type {
  AcpConfigOption,
  AgentDescriptor,
  ConversationReference,
  AgentId,
  AgentSessionEvent,
  AgentSessionRecord,
} from "@/types/agent";
import type { ConversationKey } from "@/types/api";

/**
 * State and side effects of the agent sidebar (ADR-0003 D9), following the IM controller
 * pattern from ADR-0001: the view only expresses intent, every request carries an
 * `AbortSignal`, and a generation counter makes late answers from a previous selection
 * unable to touch the current one.
 */

export type SessionPhase =
  | "connecting"
  | "replaying"
  | "live"
  | "reconnecting"
  /** The adapter process was recycled after being idle; it respawns on the next prompt. */
  | "recycled"
  /** The stream is gone but the session can be reopened. */
  | "disconnected"
  /** The session cannot be loaded at all; the panel offers a new one instead. */
  | "unavailable";

export type AgentConversationScope = ConversationReference[];

export type AgentPermissionRequest = Extract<AgentSessionEvent, { type: "permission_request" }>;

export interface AgentSessionView {
  sessionId: string;
  record: AgentSessionRecord | null;
  entries: TranscriptEntry[];
  phase: SessionPhase;
  /** Events applied since `replay_start`; drives the replay progress indicator. */
  replayProgress: number;
  replaying: boolean;
  busy: boolean;
  configOptions: AcpConfigOption[] | null;
  /** Config id whose change is in flight, so the view can disable just that control. */
  configPending: string | null;
  configError: string | null;
  error: string | null;
  errorCode: string | null;
  sending: boolean;
  sendError: string | null;
  draft: string;
  draftScope: AgentConversationScope | null;
  permissions: AgentPermissionRequest[];
  permissionError: string | null;
}

export interface AgentDraftSession {
  agentId: AgentId | null;
  model: string | null;
  effort: string | null;
}

type DraftModelOptions = { state: "loading" } | { state: "ready"; options: AcpConfigOption[] } | { state: "unavailable" };

export function agentModelOptions(options: AcpConfigOption[] | null) {
  const selects = options?.filter((option) => option.type === "select");
  const model = selects?.find((option) => option.category === "model")
    ?? selects?.find((option) => option.id === "model");
  const effort = selects?.find((option) => option.category === "thought_level")
    ?? selects?.find((option) => ["thought_level", "effort", "reasoning_effort"].includes(option.id));
  return { model, effort };
}

export interface AgentSnapshot {
  agents: AgentDescriptor[];
  agentsLoading: boolean;
  agentsError: string | null;
  sessions: AgentSessionRecord[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  selectedId: string | null;
  /** True while the new-session form is showing instead of a transcript. */
  composing: boolean;
  creating: boolean;
  createError: string | null;
  draftSession: AgentDraftSession;
  draftModelOptions: DraftModelOptions | null;
  newDraft: string;
  newDraftScope: AgentConversationScope | null;
  view: AgentSessionView | null;
}

export interface AgentControllerOptions {
  conversationKey: ConversationKey | null;
  conversationName?: string | null;
}

type RequestKind = "detail" | "prompt" | "cancel" | "config" | "delete";

const MAX_RECONNECT_DELAY_MS = 8000;
const MAX_RECONNECT_ATTEMPTS = 5;
/**
 * Circuit breaker for a stream that keeps opening and dying, which would respawn the adapter
 * in a loop. It counts opens inside a moving window rather than for the whole selection, so a
 * panel left open all day is not tripped by a dozen unrelated hiccups hours apart.
 */
const MAX_STREAM_OPENS = 12;
const STREAM_OPEN_WINDOW_MS = 60_000;
const REPLAY_PROGRESS_STEP = 20;
/**
 * Live token chunks can arrive much faster than the browser can paint them. Reduction stays
 * synchronous and ordered, while this short window bounds how often React sees a new snapshot.
 */
const LIVE_TRANSCRIPT_PUBLISH_INTERVAL_MS = 16;

function emptyView(sessionId: string, record: AgentSessionRecord | null): AgentSessionView {
  return {
    sessionId,
    record,
    entries: [],
    phase: "connecting",
    replayProgress: 0,
    replaying: false,
    busy: false,
    configOptions: null,
    configPending: null,
    configError: null,
    error: null,
    errorCode: null,
    sending: false,
    sendError: null,
    draft: "",
    draftScope: null,
    permissions: [],
    permissionError: null,
  };
}

function describe(error: unknown): string {
  if (error instanceof transport.AgentTransportError) {
    return error.message;
  }
  return error instanceof Error ? error.message : "请求失败，请重试";
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export class AgentController {
  private snapshot: AgentSnapshot = {
    agents: [],
    agentsLoading: false,
    agentsError: null,
    sessions: [],
    sessionsLoading: false,
    sessionsError: null,
    selectedId: null,
    composing: false,
    creating: false,
    createError: null,
    draftSession: { agentId: null, model: null, effort: null },
    draftModelOptions: null,
    newDraft: "",
    newDraftScope: null,
    view: null,
  };
  private listeners = new Set<() => void>();
  private requests = new Map<RequestKind, AbortController>();
  private agentsRequest: AbortController | null = null;
  private sessionsRequest: AbortController | null = null;
  private createRequest: AbortController | null = null;
  private draftOptionsRequest: AbortController | null = null;
  private generation = 0;
  private running = false;

  private transcript: TranscriptState = emptyTranscript();
  private transcriptPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private transcriptPublishSessionId: string | null = null;
  /** Buffer for the events between `replay_start` and `replay_end`; committed on `replay_end`. */
  private replay: TranscriptState | null = null;
  private replayCount = 0;
  /**
   * Prompts the user sent that the event log does not carry back, per session. They live
   * outside `TranscriptState` because a replay replaces that state entirely, which used to
   * erase the message the user had just typed; `commitReplay` reconciles them instead.
   */
  private pendingPrompts = new Map<string, PendingPrompt[]>();
  private sessionDrafts = new Map<string, Pick<AgentSessionView, "draft" | "draftScope">>();
  /** Counter for the local ids of pending prompts, so two sends never share an entry key. */
  private localPrompts = 0;

  private stream: transport.AgentStream | null = null;
  private streamToken: { active: boolean } | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** Timestamps of the stream opens still inside `STREAM_OPEN_WINDOW_MS`. */
  private streamOpens: number[] = [];

  /**
   * Config options seen for each agent, so the new-session form can offer the real model and
   * effort choices. They only exist once a session of that agent has been created; before that
   * the form falls back to the agent's own defaults.
   */
  private knownOptions = new Map<AgentId, AcpConfigOption[]>();

  constructor(private options: AgentControllerOptions) {}

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  configure = (options: AgentControllerOptions) => {
    this.options = options;
  };

  private publish(patch: Partial<AgentSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => {
      listener();
    });
  }

  private patchView(sessionId: string, patch: Partial<AgentSessionView>) {
    const view = this.snapshot.view;
    if (!view || view.sessionId !== sessionId) {
      return;
    }
    this.publish({ view: { ...view, ...patch } });
  }

  /** Cancels a queued paint without changing the fully reduced transcript. */
  private cancelTranscriptPublication() {
    if (this.transcriptPublishTimer !== null) {
      clearTimeout(this.transcriptPublishTimer);
      this.transcriptPublishTimer = null;
    }
    this.transcriptPublishSessionId = null;
  }

  /** Publishes every event reduced so far in one snapshot and cancels the queued paint. */
  private publishTranscriptNow(sessionId: string) {
    this.cancelTranscriptPublication();
    this.patchView(sessionId, {
      entries: this.entriesFor(sessionId),
      busy: this.transcript.busy,
    });
  }

  /** Coalesces a burst of live chunks into at most one React update per short paint window. */
  private scheduleTranscriptPublication(sessionId: string) {
    if (this.transcriptPublishTimer !== null && this.transcriptPublishSessionId === sessionId) {
      return;
    }
    this.cancelTranscriptPublication();
    this.transcriptPublishSessionId = sessionId;
    this.transcriptPublishTimer = setTimeout(() => {
      this.transcriptPublishTimer = null;
      this.transcriptPublishSessionId = null;
      this.patchView(sessionId, {
        entries: this.entriesFor(sessionId),
        busy: this.transcript.busy,
      });
    }, LIVE_TRANSCRIPT_PUBLISH_INTERVAL_MS);
  }

  /** A stream failure is terminal for this connection, so do not leave its last chunks queued. */
  private flushScheduledTranscriptPublication(sessionId: string) {
    if (this.transcriptPublishTimer !== null && this.transcriptPublishSessionId === sessionId) {
      this.publishTranscriptNow(sessionId);
    }
  }

  /** Invalidates the current selection: bumps the generation, aborts requests, closes the stream. */
  private cancelSelection() {
    this.generation += 1;
    this.requests.forEach((request) => {
      request.abort();
    });
    this.requests.clear();
    this.closeStream();
    this.cancelTranscriptPublication();
    this.replay = null;
    this.replayCount = 0;
    this.transcript = emptyTranscript();
  }

  private begin(kind: RequestKind) {
    this.requests.get(kind)?.abort();
    const request = new AbortController();
    this.requests.set(kind, request);
    const generation = this.generation;
    return {
      request,
      current: () =>
        this.running &&
        !request.signal.aborted &&
        generation === this.generation &&
        this.requests.get(kind) === request,
    };
  }

  start = () => {
    if (this.running) {
      return;
    }
    this.running = true;
    if (this.options.conversationKey && !this.snapshot.newDraftScope && !this.snapshot.view) {
      this.publish({ newDraftScope: this.currentConversationScope() });
    }
    void this.refreshAgents(false);
    void this.refreshSessions();
    // Reopening the panel resubscribes; the replay rebuilds whatever the transcript held.
    const selected = this.snapshot.selectedId;
    if (selected) {
      this.resetStreamBudget();
      this.openStream(selected);
      void this.refreshDetail(selected);
    }
  };

  stop = () => {
    this.running = false;
    this.cancelSelection();
    this.agentsRequest?.abort();
    this.sessionsRequest?.abort();
    this.createRequest?.abort();
    this.draftOptionsRequest?.abort();
    this.publish({ creating: false, draftModelOptions: null });
  };

  // --- Agents and session index -----------------------------------------------------------

  refreshAgents = async (force: boolean) => {
    this.agentsRequest?.abort();
    const request = new AbortController();
    this.agentsRequest = request;
    this.publish({ agentsLoading: true, agentsError: null });
    try {
      const agents = await transport.fetchAgents(force, { signal: request.signal });
      if (!this.running || this.agentsRequest !== request) {
        return;
      }
      const preferred = agents.find((agent) => agent.available) ?? agents[0] ?? null;
      const selected = agents.find((agent) => agent.id === this.snapshot.draftSession.agentId);
      if (force) this.knownOptions.clear();
      this.publish({
        agents,
        agentsLoading: false,
        agentsError: null,
        draftSession: selected?.available || (selected && !preferred?.available)
          ? this.snapshot.draftSession
          : { agentId: preferred?.id ?? null, model: null, effort: null },
      });
      void this.refreshDraftModelOptions();
    } catch (error: unknown) {
      if (isAbort(error) || !this.running || this.agentsRequest !== request) {
        return;
      }
      this.publish({ agentsLoading: false, agentsError: describe(error) });
    }
  };

  refreshSessions = async () => {
    this.sessionsRequest?.abort();
    const request = new AbortController();
    this.sessionsRequest = request;
    this.publish({ sessionsLoading: true, sessionsError: null });
    try {
      const sessions = await transport.fetchSessions({ signal: request.signal });
      if (!this.running || this.sessionsRequest !== request) {
        return;
      }
      this.publish({ sessions, sessionsLoading: false, sessionsError: null });
      // A session the server dropped (never prompted, or closed elsewhere) must not stay selected.
      const selected = this.snapshot.selectedId;
      if (selected && !sessions.some((session) => session.id === selected)) {
        this.detach();
      }
    } catch (error: unknown) {
      if (isAbort(error) || !this.running || this.sessionsRequest !== request) {
        return;
      }
      this.publish({ sessionsLoading: false, sessionsError: describe(error) });
    }
  };

  // --- Selection --------------------------------------------------------------------------

  /** Drops the current selection without selecting another session. */
  private detach() {
    const sessionId = this.snapshot.selectedId;
    this.cancelSelection();
    if (sessionId) {
      // The session is gone from the server; its unlogged prompts have nowhere left to go.
      this.pendingPrompts.delete(sessionId);
      this.sessionDrafts.delete(sessionId);
    }
    this.publish({ selectedId: null, view: null });
  }

  selectSession = (sessionId: string) => {
    if (this.snapshot.selectedId === sessionId && this.snapshot.view) {
      this.publish({ composing: false });
      return;
    }
    this.cancelSelection();
    this.resetStreamBudget();
    const record = this.snapshot.sessions.find((session) => session.id === sessionId) ?? null;
    const view = emptyView(sessionId, record);
    this.publish({
      selectedId: sessionId,
      composing: false,
      // Coming back to a session shows what the user asked it right away, before the replay.
      view: { ...view, ...this.sessionDrafts.get(sessionId), entries: this.entriesFor(sessionId) },
    });
    void this.refreshDetail(sessionId);
    this.openStream(sessionId);
  };

  /** Log-derived entries plus the prompts only this browser knows about. */
  private entriesFor(sessionId: string): TranscriptEntry[] {
    return mergePendingPrompts(this.transcript, this.pendingFor(sessionId));
  }

  openComposer = () => {
    this.publish({ composing: true, createError: null, newDraftScope: this.snapshot.newDraftScope ?? this.currentConversationScope() });
    if (this.snapshot.agents.length === 0 && !this.snapshot.agentsLoading) {
      void this.refreshAgents(false);
    }
  };

  closeComposer = () => {
    this.publish({ composing: false, createError: null });
  };

  updateDraftSession = (patch: Partial<AgentDraftSession>) => {
    const previous = this.snapshot.draftSession;
    const next = { ...previous, ...patch };
    // A different agent invalidates model and effort, which are per-agent value spaces.
    if (next.agentId !== previous.agentId) {
      next.model = null;
      next.effort = null;
    }
    const modelChanged = next.agentId !== previous.agentId || next.model !== previous.model;
    if (modelChanged && patch.effort === undefined) next.effort = null;
    this.publish({ draftSession: next, createError: null, ...(modelChanged ? { draftModelOptions: null } : {}) });
    if (modelChanged) void this.refreshDraftModelOptions();
  };

  /** Model and effort options known for an agent, or null before its first session existed. */
  optionsForAgent = (agentId: AgentId | null): AcpConfigOption[] | null =>
    agentId
      ? this.snapshot.agents.find((agent) => agent.id === agentId)?.configOptions ?? this.knownOptions.get(agentId) ?? null
      : null;

  optionsForDraft = () => {
    const draft = this.snapshot.draftSession;
    const baseOptions = this.optionsForAgent(draft.agentId);
    const { model, effort } = agentModelOptions(baseOptions);
    if (!baseOptions || !draft.model || draft.model === model?.currentValue) return baseOptions;
    const options = baseOptions.filter((option) => option !== effort);
    const activeOptions = this.snapshot.draftModelOptions;
    if (activeOptions?.state === "ready") {
      const selectedEffort = agentModelOptions(activeOptions.options).effort;
      if (selectedEffort) options.push(selectedEffort);
    }
    return options;
  };

  private refreshDraftModelOptions = async () => {
    this.draftOptionsRequest?.abort();
    this.draftOptionsRequest = null;
    const { agentId, model } = this.snapshot.draftSession;
    const { model: advertised } = agentModelOptions(this.optionsForAgent(agentId));
    if (!agentId || !model || model === advertised?.currentValue || !advertised?.options?.some(({ value }) => value === model)) {
      if (this.snapshot.draftModelOptions) this.publish({ draftModelOptions: null });
      return;
    }
    const request = new AbortController();
    this.draftOptionsRequest = request;
    this.publish({ draftModelOptions: { state: "loading" } });
    try {
      const options = await transport.fetchDraftModelOptions(agentId, model, { signal: request.signal });
      if (!request.signal.aborted && this.draftOptionsRequest === request) {
        this.publish({ draftModelOptions: { state: "ready", options } });
      }
    } catch {
      if (!request.signal.aborted && this.draftOptionsRequest === request) {
        this.publish({ draftModelOptions: { state: "unavailable" } });
      }
    } finally {
      if (this.draftOptionsRequest === request) this.draftOptionsRequest = null;
    }
  };

  draftConfigUnavailable = () => {
    const draft = this.snapshot.draftSession;
    const { model, effort } = agentModelOptions(this.optionsForDraft());
    return (draft.model !== null && !model?.options?.some(({ value }) => value === draft.model))
      || (draft.effort !== null && this.snapshot.draftModelOptions?.state !== "loading"
        && !effort?.options?.some(({ value }) => value === draft.effort));
  };

  resetDraftConfig = () => this.updateDraftSession({ model: null, effort: null });

  createSession = async (scope = this.composerScope()) => {
    const draft = this.snapshot.draftSession;
    if (this.snapshot.creating || !draft.agentId) {
      return;
    }
    this.createRequest?.abort();
    const request = new AbortController();
    this.createRequest = request;
    // `initialize` may take a minute, which is long enough for the user to go elsewhere.
    const generation = this.generation;
    this.publish({ creating: true, createError: null });
    try {
      const created = await transport.createSession(
        {
          agentId: draft.agentId,
          model: draft.model ?? undefined,
          effort: draft.effort ?? undefined,
          conversationKey: scope[0]?.key,
        },
        { signal: request.signal }
      );
      if (!this.running || this.createRequest !== request) {
        return;
      }
      this.rememberOptions(created.session.agentId, created.configOptions);
      this.publish({
        creating: false,
        createError: null,
        sessions: [created.session, ...this.snapshot.sessions.filter((s) => s.id !== created.session.id)],
      });
      // ADR-0001 generation discipline: the user moved to another session while this one was
      // being created. It is listed and can be opened by hand, but selecting it here would
      // cancel that selection and abort the prompt it may already be running.
      if (generation !== this.generation) {
        return;
      }
      this.selectSession(created.session.id);
      this.patchView(created.session.id, { record: created.session, configOptions: created.configOptions });
      return created.session.id;
    } catch (error: unknown) {
      if (isAbort(error) || !this.running || this.createRequest !== request) {
        return;
      }
      this.publish({ creating: false, createError: describe(error) });
    }
  };

  deleteSession = async (sessionId: string) => {
    const { request } = this.begin("delete");
    try {
      await transport.deleteSession(sessionId, { signal: request.signal });
    } catch (error: unknown) {
      if (!isAbort(error)) {
        this.publish({ sessionsError: describe(error) });
      }
      return;
    }
    if (!this.running) {
      return;
    }
    if (this.snapshot.selectedId === sessionId) {
      this.detach();
    }
    this.pendingPrompts.delete(sessionId);
    this.sessionDrafts.delete(sessionId);
    this.publish({ sessions: this.snapshot.sessions.filter((session) => session.id !== sessionId) });
    void this.refreshSessions();
  };

  private rememberOptions(agentId: AgentId, options: AcpConfigOption[] | null) {
    if (options) {
      this.knownOptions.set(agentId, options);
    }
  }

  private refreshDetail = async (sessionId: string) => {
    const { request, current } = this.begin("detail");
    try {
      const detail = await transport.fetchSessionDetail(sessionId, { signal: request.signal });
      if (!current() || this.snapshot.selectedId !== sessionId) {
        return;
      }
      const configPending = Boolean(this.snapshot.view?.configPending);
      if (!configPending) this.rememberOptions(detail.session.agentId, detail.configOptions);
      // While the stream is live the event log is the authority on `busy`. Outside it — the
      // first fetch of a selection, a reconnect, a recycled process — the transcript can be
      // stuck on a `turn_start` whose `turn_end` was never delivered, and the server's answer
      // is the only thing that can unlock the composer again.
      const streamAuthoritative = this.snapshot.view?.phase === "live";
      this.patchView(sessionId, {
        record: detail.session,
        ...(configPending ? {} : { configOptions: detail.configOptions }),
        ...(streamAuthoritative ? {} : { busy: detail.busy }),
      });
      this.publish({
        sessions: this.snapshot.sessions.map((session) =>
          session.id === sessionId ? detail.session : session
        ),
      });
    } catch (error: unknown) {
      if (isAbort(error) || !current()) {
        return;
      }
      const status = error instanceof transport.AgentTransportError ? error.status : 0;
      if (status === 404) {
        this.patchView(sessionId, {
          phase: "unavailable",
          error: "会话已不存在",
          errorCode: "SESSION_NOT_FOUND",
        });
        void this.refreshSessions();
      }
    }
  };

  // --- Event stream -----------------------------------------------------------------------

  private closeStream() {
    if (this.streamToken) {
      this.streamToken.active = false;
      this.streamToken = null;
    }
    this.stream?.close();
    this.stream = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Clears the reconnect budget for a deliberate (re)subscription. */
  private resetStreamBudget() {
    this.reconnectAttempt = 0;
    this.streamOpens = [];
  }

  /** True when the stream was opened too often inside the moving window. */
  private streamBudgetExhausted(): boolean {
    const since = Date.now() - STREAM_OPEN_WINDOW_MS;
    this.streamOpens = this.streamOpens.filter((at) => at > since);
    return this.streamOpens.length >= MAX_STREAM_OPENS;
  }

  private openStream(sessionId: string) {
    this.closeStream();
    if (!this.running) {
      return;
    }
    if (this.streamBudgetExhausted()) {
      this.patchView(sessionId, {
        phase: "disconnected",
        // Nothing will report the end of a turn any more; leaving the composer locked would
        // strand the panel with no way back.
        busy: false,
        error: "事件流反复断开，已停止自动重连",
        errorCode: "STREAM_UNSTABLE",
      });
      void this.refreshDetail(sessionId);
      return;
    }
    this.streamOpens.push(Date.now());
    // A replay interrupted by the previous stream must not be committed by the next one.
    this.replay = null;
    this.replayCount = 0;
    const generation = this.generation;
    const token = { active: true };
    this.streamToken = token;
    const guard = () =>
      this.running &&
      token.active &&
      generation === this.generation &&
      this.streamToken === token &&
      this.snapshot.selectedId === sessionId;

    this.patchView(sessionId, { phase: "connecting" });
    this.stream = transport.openSessionStream(sessionId, {
      onOpen: () => {
        if (!guard()) {
          return;
        }
        this.reconnectAttempt = 0;
      },
      onEvent: (event) => {
        // A late event from a stream the user already left must never reach the view.
        if (!guard() || event.sessionId !== sessionId) {
          return;
        }
        this.applyEvent(sessionId, event);
      },
      onError: () => {
        if (!guard()) {
          return;
        }
        // Every failure is handled here, including the ones the browser would have retried on
        // its own: that retry is invisible to both budgets below and would reach `GET /events`
        // after an idle recycle, spawning the adapter the server had just released.
        this.scheduleReconnect(sessionId);
      },
    });
  }

  private scheduleReconnect(sessionId: string) {
    this.flushScheduledTranscriptPublication(sessionId);
    this.closeStream();
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.patchView(sessionId, {
        phase: "disconnected",
        busy: false,
        error: "事件流已断开，点击重连恢复",
        errorCode: "STREAM_CLOSED",
      });
      void this.refreshDetail(sessionId);
      return;
    }
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, MAX_RECONNECT_DELAY_MS);
    this.reconnectAttempt += 1;
    this.patchView(sessionId, { phase: "reconnecting" });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running && this.snapshot.selectedId === sessionId) {
        this.openStream(sessionId);
      }
    }, delay);
  }

  /** Manual recovery from `recycled`, `disconnected` and the circuit breaker. */
  reconnect = () => {
    const sessionId = this.snapshot.selectedId;
    if (!sessionId) {
      return;
    }
    this.resetStreamBudget();
    this.patchView(sessionId, { error: null, errorCode: null });
    this.openStream(sessionId);
    void this.refreshDetail(sessionId);
  };

  private applyEvent(sessionId: string, event: AgentSessionEvent) {
    switch (event.type) {
      case "ping":
        return;
      case "replay_start":
        // A new replay supersedes any not-yet-painted state from the previous live stream.
        this.cancelTranscriptPublication();
        this.replay = emptyTranscript();
        this.replayCount = 0;
        this.patchView(sessionId, { replaying: true, replayProgress: 0, phase: "replaying", permissions: [] });
        return;
      case "replay_end":
        this.commitReplay(sessionId);
        this.patchView(sessionId, { phase: "live" });
        void this.refreshDetail(sessionId);
        return;
      case "session_error":
        this.applyToTranscript(sessionId, event, true);
        if (event.turnId && (event.code === "MODEL_UNAVAILABLE" || event.code === "PROMPT_FAILED")) {
          this.restoreFailedPrompt(sessionId, event.turnId);
        }
        this.handleSessionError(sessionId, event.code, event.message);
        return;
      case "session_notice":
        this.applyToTranscript(sessionId, event, true);
        return;
      case "permission_request": {
        const view = this.snapshot.view;
        if (view && !view.permissions.some(({ requestId }) => requestId === event.requestId)) {
          this.patchView(sessionId, { permissions: [...view.permissions, event], permissionError: null });
        }
        return;
      }
      case "permission_resolved":
        this.dismissPermission(sessionId, event.requestId);
        return;
      case "turn_end":
        if (this.snapshot.view?.permissions.length || this.snapshot.view?.permissionError) {
          this.patchView(sessionId, { permissions: [], permissionError: null });
        }
        this.applyToTranscript(sessionId, event, true);
        return;
      default:
        this.applyToTranscript(sessionId, event, false);
    }
  }

  private applyToTranscript(sessionId: string, event: AgentSessionEvent, immediate: boolean) {
    if (this.replay) {
      this.replay = reduceTranscript(this.replay, event);
      this.replayCount += 1;
      // Publishing every replayed event would re-render the panel once per token.
      if (this.replayCount % REPLAY_PROGRESS_STEP === 0) {
        this.patchView(sessionId, { replayProgress: this.replayCount });
      }
      return;
    }
    const next = reduceTranscript(this.transcript, event);
    if (next !== this.transcript) {
      this.transcript = next;
      if (immediate) {
        this.publishTranscriptNow(sessionId);
      } else {
        this.scheduleTranscriptPublication(sessionId);
      }
    }
    if (this.changesRecord(event)) {
      void this.refreshDetail(sessionId);
    }
  }

  /**
   * Events after which the indexed record or the config options the server holds are newer
   * than the copy the panel is showing: the title is derived on the first prompt and can be
   * replaced by the agent, and config changes cascade (a new model can narrow the efforts).
   */
  private changesRecord(event: AgentSessionEvent): boolean {
    if (event.type === "turn_end") {
      return true;
    }
    if (event.type !== "update") {
      return false;
    }
    return (
      event.update.sessionUpdate === "config_option_update" ||
      event.update.sessionUpdate === "current_mode_update" ||
      event.update.sessionUpdate === "session_info_update"
    );
  }

  /**
   * Swaps the replayed log in for the live one. The replay is the whole truth about the log,
   * but not about the prompts the log never carried, so those are reconciled rather than
   * dropped: whatever the replay accounts for disappears, the rest is kept and re-anchored
   * after the replayed history.
   */
  private commitReplay(sessionId: string) {
    if (!this.replay) {
      return;
    }
    this.cancelTranscriptPublication();
    this.transcript = this.replay;
    this.replay = null;
    this.setPendingPrompts(sessionId, reconcilePendingPrompts(this.transcript, this.pendingFor(sessionId)));
    this.patchView(sessionId, {
      entries: this.entriesFor(sessionId),
      busy: this.transcript.busy,
      replaying: false,
      replayProgress: this.replayCount,
    });
  }

  private pendingFor(sessionId: string): PendingPrompt[] {
    return this.pendingPrompts.get(sessionId) ?? [];
  }

  private setPendingPrompts(sessionId: string, prompts: PendingPrompt[]) {
    if (prompts.length === 0) {
      this.pendingPrompts.delete(sessionId);
      return;
    }
    this.pendingPrompts.set(sessionId, prompts);
  }

  /**
   * `PROCESS_IDLE` must close the stream by hand: the server recycled the adapter after ten
   * idle minutes, and the browser's automatic reconnect would spawn it again at once.
   */
  private handleSessionError(sessionId: string, code: string, message: string) {
    if (code === "PROCESS_IDLE") {
      this.commitReplay(sessionId);
      this.closeStream();
      this.patchView(sessionId, { phase: "recycled", busy: false, error: null, errorCode: code });
      void this.refreshSessions();
      return;
    }
    if (code === "PROCESS_EXITED") {
      this.commitReplay(sessionId);
      this.closeStream();
      this.patchView(sessionId, { phase: "disconnected", busy: false, error: message, errorCode: code });
      return;
    }
    if (FATAL_SESSION_ERROR_CODES.has(code)) {
      this.commitReplay(sessionId);
      this.closeStream();
      this.patchView(sessionId, { phase: "unavailable", busy: false, error: message, errorCode: code });
      void this.refreshSessions();
      return;
    }
    // `PROMPT_FAILED` and `PERMISSION_UNAVAILABLE` are turn-level; the session stays usable.
    if (!this.replay) {
      this.patchView(sessionId, { busy: this.transcript.busy });
    }
  }

  // --- Composing --------------------------------------------------------------------------

  currentConversationScope = (): AgentConversationScope => this.options.conversationKey
    ? [{ key: this.options.conversationKey, name: this.options.conversationName ?? null }]
    : [];

  composerScope = (current = this.currentConversationScope()): AgentConversationScope => {
    const { composing, view, newDraftScope } = this.snapshot;
    return (composing || !view ? newDraftScope : view.draftScope) ?? current;
  };

  private updateSessionDraft(sessionId: string, draft: string, draftScope: AgentConversationScope | null) {
    if (draft || draftScope) {
      this.sessionDrafts.set(sessionId, { draft, draftScope });
    } else {
      this.sessionDrafts.delete(sessionId);
    }
    this.patchView(sessionId, { draft, draftScope });
  }

  private restoreFailedPrompt(sessionId: string, turnId: string) {
    const view = this.snapshot.view;
    if (this.replay || !view || view.draft.trim()) return;
    const prompts = this.pendingFor(sessionId);
    const latest = prompts.at(-1);
    const prompt = prompts.find((item) => item.turnId === turnId)
      ?? (view.sending && latest?.turnId === null ? latest : undefined);
    if (prompt) this.updateSessionDraft(sessionId, prompt.text, prompt.scope ?? this.composerScope());
  }

  updateDraft = (draft: string) => {
    const { composing, view } = this.snapshot;
    const scope = this.composerScope();
    if (composing || !view) {
      this.publish({ newDraft: draft, newDraftScope: scope, createError: null });
      return;
    }
    this.updateSessionDraft(view.sessionId, draft, scope);
  };

  setDraftScope = (scope: AgentConversationScope) => {
    if (this.snapshot.creating) return;
    const { composing, view } = this.snapshot;
    if (composing || !view) {
      this.publish({ newDraftScope: scope });
      return;
    }
    this.updateSessionDraft(view.sessionId, view.draft, scope);
  };

  submitDraft = async () => {
    const { composing, view, newDraft } = this.snapshot;
    if (!composing && view) {
      await this.send();
      return;
    }
    const { draftSession, draftModelOptions } = this.snapshot;
    if (!newDraft.trim() || this.draftConfigUnavailable()
        || (draftSession.effort !== null && draftModelOptions?.state === "loading")) {
      return;
    }
    const scope = this.composerScope();
    const sessionId = await this.createSession(scope);
    if (!sessionId || this.snapshot.selectedId !== sessionId || this.snapshot.composing) {
      return;
    }
    this.publish({ newDraft: "", newDraftScope: null });
    this.updateSessionDraft(sessionId, newDraft, scope);
    await this.send();
  };

  send = async () => {
    const view = this.snapshot.view;
    const sessionId = this.snapshot.selectedId;
    if (!view || !sessionId || view.sending || view.busy || view.configPending || view.phase === "unavailable") {
      return;
    }
    const text = view.draft.trim();
    if (text.length === 0) {
      return;
    }
    const scope = this.composerScope();
    // A recycled or dropped process respawns on the prompt; resubscribe first so the whole
    // turn is observed, replay included.
    if (!this.stream || this.stream.closed) {
      this.resetStreamBudget();
      this.openStream(sessionId);
    }
    const { request, current } = this.begin("prompt");
    // Echo the prompt before the round trip so the panel shows it in the order it was sent.
    // It is held outside the transcript because the replay this send is about to trigger
    // would otherwise wipe it out along with the rest of the state it replaces.
    this.localPrompts += 1;
    const pending: PendingPrompt = {
      id: `p${String(this.localPrompts)}`,
      turnId: null,
      text,
      scope,
      anchor: this.transcript.entries.length,
    };
    this.setPendingPrompts(sessionId, [...this.pendingFor(sessionId), pending]);
    // This user-visible echo includes all live events reduced before the click, so it also
    // supersedes any queued transcript-only publication.
    this.cancelTranscriptPublication();
    this.sessionDrafts.set(sessionId, { draft: "", draftScope: scope });
    this.patchView(sessionId, {
      sending: true,
      sendError: null,
      draft: "",
      draftScope: scope,
      entries: this.entriesFor(sessionId),
    });
    try {
      const accepted = await transport.sendPrompt(
        sessionId,
        { text, conversationKeys: scope.map(({ key }) => key) },
        { signal: request.signal }
      );
      if (!current()) {
        return;
      }
      // The server's turn id is what lets a later replay recognise this prompt and lets the
      // echo sit above the answer instead of after it.
      this.setPendingPrompts(
        sessionId,
        this.pendingFor(sessionId).map((prompt) =>
          prompt.id === pending.id ? { ...prompt, turnId: accepted.turnId } : prompt
        )
      );
      const record = this.snapshot.view?.record;
      this.patchView(sessionId, {
        sending: false,
        entries: this.entriesFor(sessionId),
        ...(record ? { record: { ...record, conversationKey: scope[0]?.key ?? null } } : {}),
      });
    } catch (error: unknown) {
      if (isAbort(error) || !current()) {
        return;
      }
      // A refused prompt never happened: drop the echo and give the text back.
      this.setPendingPrompts(
        sessionId,
        this.pendingFor(sessionId).filter((prompt) => prompt.id !== pending.id)
      );
      this.patchView(sessionId, {
        sending: false,
        sendError: describe(error),
        entries: this.entriesFor(sessionId),
      });
      if (!this.snapshot.view?.draft) {
        this.updateSessionDraft(sessionId, text, scope);
      }
    }
  };

  private dismissPermission(sessionId: string, requestId: string) {
    const view = this.snapshot.view;
    if (view?.sessionId === sessionId && view.permissions.some((item) => item.requestId === requestId)) {
      this.patchView(sessionId, { permissions: view.permissions.filter((item) => item.requestId !== requestId) });
    }
  }

  resolvePermission = async (requestId: string, optionId: string | null) => {
    const sessionId = this.snapshot.selectedId;
    if (!sessionId) return;
    try {
      await transport.respondToPermission(sessionId, { requestId, optionId });
      this.dismissPermission(sessionId, requestId);
    } catch (error) {
      this.patchView(sessionId, { permissionError: describe(error) });
    }
  };

  cancel = async () => {
    const sessionId = this.snapshot.selectedId;
    const view = this.snapshot.view;
    if (!sessionId || !view || (!view.busy && !view.sending)) {
      return;
    }
    const { request, current } = this.begin("cancel");
    try {
      await transport.cancelTurn(sessionId, { signal: request.signal });
    } catch (error: unknown) {
      if (isAbort(error) || !current()) {
        return;
      }
      this.patchView(sessionId, { sendError: describe(error) });
    }
  };

  setConfig = async (configId: string, value: string | boolean) => {
    const sessionId = this.snapshot.selectedId;
    const view = this.snapshot.view;
    if (!sessionId || !view || view.sending || view.busy || view.configPending || view.phase === "unavailable") {
      return;
    }
    const { request, current } = this.begin("config");
    this.patchView(sessionId, { configPending: configId, configError: null });
    try {
      const configOptions = await transport.setSessionConfig(
        sessionId,
        { configId, value },
        { signal: request.signal }
      );
      if (!current()) {
        return;
      }
      const record = this.snapshot.view?.record;
      if (record) {
        this.rememberOptions(record.agentId, configOptions);
      }
      this.patchView(sessionId, { configOptions, configPending: null });
      void this.refreshDetail(sessionId);
    } catch (error: unknown) {
      if (isAbort(error) || !current()) {
        return;
      }
      this.patchView(sessionId, { configPending: null, configError: describe(error) });
      void this.refreshDetail(sessionId);
    }
  };
}
