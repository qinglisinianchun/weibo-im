import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerSessionPermission,
  NeverPromptedError,
  acpGlobals,
  cancelSession,
  closeSession,
  createSession,
  getLiveProcess,
  getSessionDetail,
  listAgents,
  promptSession,
  runSubscription,
  setSessionConfig,
} from "@/server/acp";
import { emitEvent, retireProcess, waitForExit } from "@/server/acp/process";
import { accountIdForUid } from "@/server/im/account";
import {
  getAgentSession,
  insertAgentSession,
  replaceContactsSnapshot,
  updateAgentSession,
} from "@/server/store";
import type { AcpConfigOption } from "@/types/agent";
import {
  configureLocalAgent,
  createMemorySink,
  isAgentChunk,
  readFakeState,
  setupAcpHarness,
  sleep,
  turnEventTypes,
  updateText,
  waitUntil,
  type AcpHarness,
} from "./helpers";

interface InitializeMeta {
  receivedClientCapabilities: {
    fs?: { readTextFile?: boolean; writeTextFile?: boolean };
    terminal?: boolean;
    session?: { configOptions?: { boolean?: unknown } };
  } | null;
  cwd: string;
  env: Record<string, string | null>;
}

function initializeMeta(sessionId: string): InitializeMeta {
  const managed = getLiveProcess(sessionId);
  expect(managed).not.toBeNull();
  return managed!.initializeResponse?._meta as unknown as InitializeMeta;
}

function option(options: AcpConfigOption[] | null, id: string): AcpConfigOption {
  const found = options?.find((entry) => entry.id === id);
  expect(found, `config option ${id}`).toBeDefined();
  return found!;
}

describe("ACP runtime against the fake agent", () => {
  let harness: AcpHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  it("initializes without fs or terminal capabilities and wires the child environment", async () => {
    harness = setupAcpHarness();
    const created = await createSession({ agentId: "custom-claude" });
    const meta = initializeMeta(created.session.id);

    expect(meta.receivedClientCapabilities?.fs).toEqual({ readTextFile: false, writeTextFile: false });
    expect(meta.receivedClientCapabilities?.terminal).toBe(false);
    expect(meta.receivedClientCapabilities?.session?.configOptions?.boolean).toBeDefined();
    expect(meta.cwd).toBe(harness.workspace);
    expect(meta.env.PATH?.split(path.delimiter)[0]).toBe(harness.cliDir);
    expect(meta.env.WEIBO_IM_SERVER).toBe("http://127.0.0.1:43999");
    expect(meta.env.WEIBO_IM_DATA_DIR).toBe(harness.dataDir);
    expect(meta.env.WEIBO_COOKIE).toBeNull();
    expect(meta.env.INITIAL_AGENT_MODE).toBeNull();

    const template = fs.readFileSync(
      path.join(process.cwd(), "resources", "agent-workspace", "AGENTS.md"),
      "utf8"
    );
    expect(fs.readFileSync(path.join(harness.workspace, "AGENTS.md"), "utf8")).toBe(template);
    expect(fs.readFileSync(path.join(harness.workspace, "CLAUDE.md"), "utf8")).toBe(template);
    if (process.platform !== "win32") {
      expect(fs.readlinkSync(path.join(harness.workspace, "CLAUDE.md"))).toBe("AGENTS.md");
    }

    expect(getLiveProcess(created.session.id)?.initializeResponse?.protocolVersion).toBe(1);
    expect(created.session.cwd).toBe(harness.workspace);
    expect(created.session.promptCount).toBe(0);
  });

  it("keeps the external session mode, applies model and effort, and flattens grouped options", async () => {
    harness = setupAcpHarness();
    const claude = await createSession({ agentId: "custom-claude", model: "smart-1", effort: "high" });
    expect(option(claude.configOptions, "mode").currentValue).toBe("default");
    expect(option(claude.configOptions, "model").currentValue).toBe("smart-1");
    expect(option(claude.configOptions, "thought_level").currentValue).toBe("high");
    expect(option(claude.configOptions, "model").options).toEqual([
      { value: "fast-1", name: "Fast 1", description: null, group: "Fast" },
      { value: "fast-2", name: "Fast 2", description: "cheaper", group: "Fast" },
      { value: "smart-1", name: "Smart 1", description: null, group: "Smart" },
    ]);
    expect(option(claude.configOptions, "verbose")).toMatchObject({ type: "boolean", currentValue: false });
    expect(claude.session.model).toBe("smart-1");
    expect(claude.session.effort).toBe("high");
    expect(getAgentSession(claude.session.id)?.acpSessionId).toMatch(/^fake-session-/);

    const codex = await createSession({ agentId: "custom-codex" });
    expect(option(codex.configOptions, "mode").currentValue).toBe("default");
    expect(initializeMeta(codex.session.id).env.INITIAL_AGENT_MODE).toBeNull();

    await expect(createSession({ agentId: "custom-claude", model: "nonexistent" })).rejects.toMatchObject({
      errorCode: "INVALID_PARAMS",
      statusCode: 400,
    });
  });

  it("probes adapters, caches by adapter version, and reports auth failures", async () => {
    harness = setupAcpHarness();
    const configuredAgents = async (refresh: boolean) => (await listAgents(refresh))
      .filter((agent) => agent.source === "custom");
    const first = await configuredAgents(false);
    expect(first.map((agent) => agent.id)).toEqual(["custom-claude", "custom-codex"]);
    expect(first.every((agent) => agent.available)).toBe(true);
    expect(first[0].adapterVersion).toBe("0.0.0-fake");
    expect(first[0].agentVersion).toBe("0.1.0");
    expect(acpGlobals().processes.size).toBe(0);

    const cached = await configuredAgents(false);
    expect(cached[0]).toBe(first[0]);
    const refreshed = await configuredAgents(true);
    expect(refreshed[0]).not.toBe(first[0]);
    expect(refreshed[0].available).toBe(true);

    await harness.cleanup();
    harness = setupAcpHarness({ fakeEnv: { FAKE_ACP_AUTH_REQUIRED: "1" } });
    const unauthenticated = await configuredAgents(true);
    expect(unauthenticated[0].available).toBe(false);
    expect(unauthenticated[0].reasonCode).toBe("AUTH_REQUIRED");
    expect(unauthenticated[0].reason).toMatch(/authentication/i);
  });

  it("loads a configured Agent, retains its native mode, and re-probes changed launch profiles", async () => {
    harness = setupAcpHarness();
    const agentId = configureLocalAgent(harness);
    const [descriptor] = (await listAgents(false)).filter((agent) => agent.id === agentId);
    expect(descriptor).toMatchObject({ source: "custom", available: true, adapterVersion: "0.1" });
    expect(option(descriptor.configOptions ?? null, "model").currentValue).toBe("fast-1");
    const { session, configOptions } = await createSession({ agentId, model: "smart-1" });
    expect(option(configOptions, "mode").currentValue).toBe("default");
    expect(session.model).toBe("smart-1");
    configureLocalAgent(harness, { FAKE_ACP_AUTH_REQUIRED: "1" });
    const [changed] = (await listAgents(false)).filter((agent) => agent.id === agentId);
    expect(changed).toMatchObject({ source: "custom", available: false, reasonCode: "AUTH_REQUIRED" });
    expect(changed.configOptions).toBeUndefined();
  });

  it("only offers genuine Codex model catalog entries and follows real effort metadata", async () => {
    harness = setupAcpHarness({ fakeEnv: { FAKE_ACP_MODEL_ECHO: "1" } });
    const { session, configOptions } = await createSession({ agentId: "custom-codex" });
    expect(option(configOptions, "model").currentValue).toBe("missing-model");
    expect(option(configOptions, "model").options?.map((model) => model.value)).toEqual(["fast-1", "fast-2", "smart-1"]);
    expect(configOptions?.some((entry) => entry.category === "thought_level")).toBe(false);
    await expect(promptSession(session.id, { text: "Draft text" }))
      .rejects.toMatchObject({ errorCode: "MODEL_UNAVAILABLE", statusCode: 409 });
    expect(getSessionDetail(session.id).session.promptCount).toBe(0);
    const changed = await setSessionConfig(session.id, { configId: "model", value: "smart-1" });
    expect(option(changed, "thought_level").options?.map((entry) => entry.value)).toEqual(["medium", "high", "max"]);
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);
    const { turnId } = await promptSession(session.id, { text: "Draft text" });
    await sink.waitFor((event) => event.type === "turn_end" && event.turnId === turnId);
    expect(sink.events.some((event) => isAgentChunk(event) && updateText(event) === "echo: Draft text")).toBe(true);
  });

  it.each(["", " [legacy]"])("separates Codex diagnostics from assistant content %s", async (mode) => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-codex" });
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);
    const { turnId } = await promptSession(session.id, { text: `[codex-diagnostic]${mode}` });
    const notice = await sink.waitFor((event) => event.type === "session_notice");
    expect(notice).toMatchObject({ turnId, code: "CODEX_NOTICE", message: "Codex setup notice" });
    const end = await sink.waitFor((event) => event.type === "turn_end" && event.turnId === turnId);
    expect(end).toMatchObject({ stopReason: "error" });
    const failure = sink.events.filter((event) => event.type === "session_error");
    expect(failure).toEqual([expect.objectContaining({
      turnId, code: "MODEL_UNAVAILABLE", message: expect.stringContaining("请选择其他模型"),
    })]);
    const replies = sink.events.filter(isAgentChunk);
    expect(replies).toHaveLength(1);
    expect(updateText(replies[0])).toContain("Warning: sample answer");
    expect(getSessionDetail(session.id).busy).toBe(false);
  });

  it("blocks new work after profile removal while keeping live history and cancellation", async () => {
    harness = setupAcpHarness();
    const agentId = configureLocalAgent(harness);
    const { session } = await createSession({ agentId });
    const live = createMemorySink();
    void runSubscription(session.id, live.sink);
    const { turnId } = await promptSession(session.id, { text: "[hang]" });
    await live.waitFor(isAgentChunk);
    fs.writeFileSync(path.join(harness.dataDir, "agent-profiles.json"), JSON.stringify({
      version: 1, agents: [],
    }));

    await expect(setSessionConfig(session.id, { configId: "model", value: "smart-1" }))
      .rejects.toMatchObject({ errorCode: "AGENT_UNAVAILABLE" });
    expect(getSessionDetail(session.id)).toMatchObject({ busy: true, session: { model: "fast-1" } });
    const history = createMemorySink();
    void runSubscription(session.id, history.sink);
    await history.waitFor(isAgentChunk);
    await history.waitFor((event) => event.type === "replay_end");

    await cancelSession(session.id);
    await live.waitFor((event) => event.type === "turn_end" && event.turnId === turnId);
    await expect(promptSession(session.id, { text: "new turn" }))
      .rejects.toMatchObject({ errorCode: "AGENT_UNAVAILABLE" });
    expect(getSessionDetail(session.id)).toMatchObject({ busy: false, session: { promptCount: 1 } });
  });

  it("reconnects active permissions, validates a decision, and clears them on cancellation", async () => {
    harness = setupAcpHarness();
    const agentId = configureLocalAgent(harness);
    const { session } = await createSession({ agentId });
    const live = createMemorySink();
    void runSubscription(session.id, live.sink);
    const first = await promptSession(session.id, { text: "[permission]" });
    const request = await live.waitFor((event) => event.type === "permission_request");
    if (request.type !== "permission_request") throw new Error("Missing permission request");
    expect(request).toMatchObject({
      title: "Run weibo-im contacts",
      options: expect.arrayContaining([{ id: "once", label: expect.any(String), kind: "allow_once" }]),
    });
    expect(getSessionDetail(session.id).busy).toBe(true);

    const reconnect = createMemorySink();
    void runSubscription(session.id, reconnect.sink);
    await reconnect.waitFor((event) => event.type === "replay_end");
    expect(reconnect.events.filter((event) => event.type === "permission_request")).toEqual([request]);
    expect(() => answerSessionPermission(session.id, { requestId: request.requestId, optionId: "unknown" }))
      .toThrow("not offered");
    answerSessionPermission(session.id, { requestId: request.requestId, optionId: "once" });
    await live.waitFor((event) => isAgentChunk(event) && updateText(event) === "permission:selected:once");
    await live.waitFor((event) => event.type === "turn_end" && event.turnId === first.turnId);
    expect(reconnect.events).toContainEqual({
      type: "permission_resolved", sessionId: session.id, requestId: request.requestId,
    });

    const after = createMemorySink();
    void runSubscription(session.id, after.sink);
    await after.waitFor((event) => event.type === "replay_end");
    expect(after.events.some((event) => event.type === "permission_request")).toBe(false);
    const second = await promptSession(session.id, { text: "[permission]" });
    const pending = await after.waitFor((event) => event.type === "permission_request");
    if (pending.type !== "permission_request") throw new Error("Missing permission request");
    await cancelSession(session.id);
    await after.waitFor((event) => event.type === "permission_resolved" && event.requestId === pending.requestId);
    await after.waitFor((event) => event.type === "turn_end" && event.turnId === second.turnId);
    expect(() => answerSessionPermission(session.id, { requestId: pending.requestId, optionId: "once" }))
      .toThrow("no longer pending");
  });

  it("streams a turn into the event log and replays it to a late subscriber", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    const live = createMemorySink();
    void runSubscription(session.id, live.sink);
    await live.waitFor((event) => event.type === "replay_end");
    expect(turnEventTypes(live.events)).toEqual(["replay_start", "replay_end"]);

    const { turnId } = await promptSession(session.id, { text: "hello [title:Greeting]" });
    const end = await live.waitFor((event) => event.type === "turn_end");
    expect(end).toMatchObject({ turnId, stopReason: "end_turn", usage: { totalTokens: 12 } });
    const chunk = live.events.find(isAgentChunk);
    expect(chunk).toMatchObject({ type: "update", turnId });
    expect(updateText(chunk!)).toBe("echo: hello [title:Greeting]");
    expect(turnEventTypes(live.events)).toEqual([
      "replay_start",
      "replay_end",
      "turn_start",
      "update",
      "update",
      "turn_end",
    ]);

    await waitUntil(() => getAgentSession(session.id)?.title === "Greeting", 3000, "title update");
    expect(getAgentSession(session.id)).toMatchObject({ promptCount: 1, title: "Greeting" });
    expect(getSessionDetail(session.id).busy).toBe(false);

    const late = createMemorySink();
    void runSubscription(session.id, late.sink);
    await late.waitFor((event) => event.type === "replay_end");
    expect(turnEventTypes(late.events)).toEqual([
      "replay_start",
      "turn_start",
      "update",
      "update",
      "turn_end",
      "replay_end",
    ]);
  });

  it("injects the conversation context on the first turn and when the binding changes", async () => {
    harness = setupAcpHarness();
    process.env.WEIBO_COOKIE = "fake-test-only";
    process.env.WEIBO_ACCOUNT_ID = "9001";
    const accountId = accountIdForUid("9001");
    replaceContactsSnapshot(
      accountId,
      [
        {
          conversationKey: "group:123",
          rawJson: JSON.stringify({ user: { id: 123, name: "Team \"Chat\" <A&B>" }, unread_count: 0 }),
          unreadCount: 0,
          lastMessageId: null,
          lastMessageOrd: null,
          position: 0,
        },
      ],
      1_757_000_000
    );

    const { session } = await createSession({ agentId: "custom-claude", conversationKey: "group:123" });
    expect(session.conversationKey).toBe("group:123");
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);

    await promptSession(session.id, { text: "first" });
    const first = await sink.waitFor(isAgentChunk);
    expect(updateText(first)?.split("\n")).toEqual(
      [
        "echo: <weibo-im-context conversation=\"group:123\" name=\"Team &quot;Chat&quot; &lt;A&amp;B&gt;\" kind=\"group\" />",
        "Fetch messages with `weibo-im messages group:123`; see `weibo-im --help`.",
        expect.stringContaining("weibo-im://message/group:123/MESSAGE_ID"),
        "first",
      ]
    );
    await sink.waitFor((event) => event.type === "turn_end");

    await promptSession(session.id, { text: "second" });
    const second = await sink.waitFor((event) => isAgentChunk(event) && updateText(event) === "echo: second");
    expect(updateText(second)).toBe("echo: second");
    await sink.waitFor((event) => event.type === "turn_end" && event !== sink.events.find((entry) => entry.type === "turn_end"));

    const thirdTurn = await promptSession(session.id, { text: "third", conversationKey: "dm:456" });
    const third = await sink.waitFor((event) => isAgentChunk(event) && (updateText(event) ?? "").endsWith("third"));
    expect(updateText(third)?.split("\n")).toEqual(
      [
        "echo: <weibo-im-context conversation=\"dm:456\" kind=\"dm\" />",
        "Fetch messages with `weibo-im messages dm:456`; see `weibo-im --help`.",
        expect.stringContaining("weibo-im://message/dm:456/MESSAGE_ID"),
        "third",
      ]
    );
    expect(getAgentSession(session.id)).toMatchObject({ conversationKey: "dm:456", promptCount: 3 });
    await sink.waitFor((event) => event.type === "turn_end" && event.turnId === thirdTurn.turnId);

    const comparison = await promptSession(session.id, { text: "compare", conversationKeys: ["dm:456", "group:123"] });
    const combined = await sink.waitFor(event => isAgentChunk(event) && updateText(event)?.endsWith("compare") === true);
    expect(updateText(combined)).toContain('conversation="dm:456"');
    expect(updateText(combined)).toContain('conversation="group:123"');
    await sink.waitFor(event => event.type === "turn_end" && event.turnId === comparison.turnId);

    await promptSession(session.id, { text: "detached", conversationKeys: [] });
    const detached = await sink.waitFor((event) => isAgentChunk(event) && updateText(event)?.endsWith("detached") === true);
    expect(updateText(detached)).toContain('<weibo-im-context scope="none" />');
    expect(getAgentSession(session.id)).toMatchObject({ conversationKey: null, promptCount: 5 });
  });

  it("answers permission requests raised after a cancel with cancelled", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);

    const { turnId } = await promptSession(session.id, { text: "[hang]" });
    await sink.waitFor(isAgentChunk);
    expect(getSessionDetail(session.id).busy).toBe(true);
    await cancelSession(session.id);

    const end = await sink.waitFor((event) => event.type === "turn_end");
    expect(end).toMatchObject({ turnId, stopReason: "cancelled", usage: null });
    const late = sink.events.find((event) => isAgentChunk(event) && (updateText(event) ?? "").startsWith("late-permission:"));
    expect(updateText(late!)).toBe("late-permission:cancelled");
    expect(sink.events.some((event) => event.type === "permission")).toBe(false);
    expect(getSessionDetail(session.id).busy).toBe(false);
  });

  it("cascades config options and mirrors model and effort on the index", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude", effort: "low" });
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);
    await sink.waitFor((event) => event.type === "replay_end");

    const afterModel = await setSessionConfig(session.id, { configId: "model", value: "smart-1" });
    expect(option(afterModel, "thought_level").options?.map((choice) => choice.value)).toEqual(["medium", "high", "max"]);
    expect(option(afterModel, "thought_level").currentValue).toBe("medium");
    expect(getAgentSession(session.id)).toMatchObject({ model: "smart-1", effort: "medium" });
    await sink.waitFor((event) => event.type === "update" && event.update.sessionUpdate === "config_option_update");

    const afterBoolean = await setSessionConfig(session.id, { configId: "verbose", value: true });
    expect(option(afterBoolean, "verbose")).toMatchObject({ type: "boolean", currentValue: true });
    expect(getSessionDetail(session.id).configOptions).toEqual(afterBoolean);

    await expect(setSessionConfig(session.id, { configId: "thought_level", value: "low" })).rejects.toMatchObject({
      errorCode: "INVALID_PARAMS",
    });
  });

  it("recycles idle processes and drops sessions that were never prompted", async () => {
    harness = setupAcpHarness({ idleMs: 250 });
    const untouched = await createSession({ agentId: "custom-claude" });
    const prompted = await createSession({ agentId: "custom-claude" });
    const sink = createMemorySink();
    void runSubscription(prompted.session.id, sink.sink);
    await promptSession(prompted.session.id, { text: "keep me" });
    await sink.waitFor((event) => event.type === "turn_end");

    await waitUntil(() => getLiveProcess(untouched.session.id) === null, 4000, "idle recycle");
    await waitUntil(() => getLiveProcess(prompted.session.id) === null, 4000, "idle recycle");
    await sleep(50);
    expect(getAgentSession(untouched.session.id)).toBeNull();
    expect(getAgentSession(prompted.session.id)).toMatchObject({ promptCount: 1 });

    const idle = await sink.waitFor((event) => event.type === "session_error");
    expect(idle).toMatchObject({ code: "PROCESS_IDLE" });
    await sink.waitForClose();
    expect(getSessionDetail(prompted.session.id).configOptions).toBeNull();
  });

  it("replays history through session/load when the process is gone", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    await promptSession(session.id, { text: "remember me" });
    const first = getLiveProcess(session.id)!;
    await waitUntil(() => first.turn === null, 5000, "turn end");
    retireProcess(first, "closed");
    await waitForExit(first);
    expect(getLiveProcess(session.id)).toBeNull();
    expect(getAgentSession(session.id)).toMatchObject({ promptCount: 1 });

    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);
    await sink.waitFor((event) => event.type === "replay_end");
    expect(turnEventTypes(sink.events)).toEqual(["replay_start", "update", "update", "replay_end"]);
    const history = sink.events.filter(
      (event) => event.type === "update" && ["user_message_chunk", "agent_message_chunk"].includes(event.update.sessionUpdate)
    );
    expect(history[0]).toMatchObject({ type: "update", turnId: null, update: { sessionUpdate: "user_message_chunk" } });
    expect(updateText(history[1])).toBe("echo: remember me");

    const reloaded = getSessionDetail(session.id);
    expect(option(reloaded.configOptions, "mode").currentValue).toBe("default");
    expect(getLiveProcess(session.id)?.acpSessionId).toBe(session.acpSessionId);

    const { turnId } = await promptSession(session.id, { text: "again" });
    const end = await sink.waitFor((event) => event.type === "turn_end");
    expect(end).toMatchObject({ turnId, stopReason: "end_turn" });
  });

  it("restores saved model then effort after process-local selections and tolerates retired choices", async () => {
    harness = setupAcpHarness({ fakeEnv: { FAKE_ACP_CONFIG_EPHEMERAL: "1" } });
    const { session } = await createSession({ agentId: "custom-codex" });
    const first = getLiveProcess(session.id)!;
    await promptSession(session.id, { text: "Persist the initial model" });
    await waitUntil(() => first.turn === null, 5000, "turn end");
    await setSessionConfig(session.id, { configId: "model", value: "smart-1" });
    await setSessionConfig(session.id, { configId: "thought_level", value: "high" });
    retireProcess(first, "closed");
    await waitForExit(first);

    const replay = createMemorySink();
    void runSubscription(session.id, replay.sink);
    await replay.waitFor((event) => event.type === "replay_end");
    const restored = getSessionDetail(session.id);
    expect(option(restored.configOptions, "model").currentValue).toBe("smart-1");
    expect(option(restored.configOptions, "thought_level").currentValue).toBe("high");
    expect(restored.session).toMatchObject({ model: "smart-1", effort: "high" });
    const second = getLiveProcess(session.id)!;
    retireProcess(second, "closed");
    await waitForExit(second);

    updateAgentSession(session.id, { model: "retired-model", effort: "retired-effort" });
    const fallback = createMemorySink();
    void runSubscription(session.id, fallback.sink);
    await fallback.waitFor((event) => event.type === "replay_end");
    expect(getSessionDetail(session.id).session).toMatchObject({ model: session.model, effort: session.effort });
    expect(fallback.events.every((event) => event.type !== "session_error")).toBe(true);
  });

  it("reports NEVER_PROMPTED for a never-prompted session whose process is gone", async () => {
    harness = setupAcpHarness();
    insertAgentSession({
      id: "restarted-session",
      agentId: "custom-claude",
      acpSessionId: "fake-session-999",
      title: null,
      cwd: harness.workspace,
      model: null,
      effort: null,
      conversationKey: null,
      promptCount: 0,
      createdAt: 1,
      updatedAt: 1,
    });

    const sink = createMemorySink();
    await runSubscription("restarted-session", sink.sink);
    expect(sink.events).toEqual([
      expect.objectContaining({ type: "session_error", code: "NEVER_PROMPTED", sessionId: "restarted-session" }),
    ]);
    expect(sink.sink.closed).toBe(true);
    expect(getAgentSession("restarted-session")).toBeNull();

    insertAgentSession({
      id: "restarted-again",
      agentId: "custom-claude",
      acpSessionId: "fake-session-998",
      title: null,
      cwd: harness.workspace,
      model: null,
      effort: null,
      conversationKey: null,
      promptCount: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    await expect(promptSession("restarted-again", { text: "hi" })).rejects.toBeInstanceOf(NeverPromptedError);
    expect(getAgentSession("restarted-again")).toBeNull();
  });

  it("reports LOAD_FAILED when the agent cannot restore the session", async () => {
    harness = setupAcpHarness();
    insertAgentSession({
      id: "unknown-to-agent",
      agentId: "custom-claude",
      acpSessionId: "fake-session-does-not-exist",
      title: null,
      cwd: harness.workspace,
      model: null,
      effort: null,
      conversationKey: null,
      promptCount: 3,
      createdAt: 1,
      updatedAt: 1,
    });
    const sink = createMemorySink();
    await runSubscription("unknown-to-agent", sink.sink);
    expect(sink.events.map((event) => event.type)).toEqual(["replay_start", "session_error"]);
    expect(sink.events[1]).toMatchObject({ code: "LOAD_FAILED" });
    expect(sink.sink.closed).toBe(true);
    await waitUntil(() => acpGlobals().processes.size === 0, 5000, "process cleanup");
    expect(getAgentSession("unknown-to-agent")).toMatchObject({ promptCount: 3 });
  });

  it("surfaces an adapter crash mid-turn and keeps the prompted session", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);

    const { turnId } = await promptSession(session.id, { text: "[crash]" });
    const failure = await sink.waitFor((event) => event.type === "session_error");
    expect(failure).toMatchObject({ code: "PROCESS_EXITED" });
    const end = await sink.waitFor((event) => event.type === "turn_end");
    expect(end).toMatchObject({ turnId, stopReason: "error" });
    await sink.waitForClose();
    await waitUntil(() => getLiveProcess(session.id) === null, 5000, "process exit");
    expect(getAgentSession(session.id)).toMatchObject({ promptCount: 1 });
    expect(getSessionDetail(session.id).busy).toBe(false);
  });

  it("closes the session, tells subscribers why, and deletes the index entry", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);
    await sink.waitFor((event) => event.type === "replay_end");
    await promptSession(session.id, { text: "hello" });
    await waitUntil(() => getLiveProcess(session.id)?.turn === null, 5000, "turn end");

    await closeSession(session.id);
    expect(getLiveProcess(session.id)).toBeNull();
    expect(getAgentSession(session.id)).toBeNull();
    expect(acpGlobals().processes.size).toBe(0);
    // Another tab must be able to tell a deliberate delete from a dropped connection.
    const closed = sink.events.find((event) => event.type === "session_error");
    expect(closed).toMatchObject({ code: "SESSION_CLOSED", sessionId: session.id });
    await sink.waitForClose();
  });

  it("keeps streaming once the replay log rolls past its ceiling", async () => {
    harness = setupAcpHarness({ maxEvents: 8 });
    const { session } = await createSession({ agentId: "custom-claude" });
    const live = createMemorySink();
    void runSubscription(session.id, live.sink);
    await live.waitFor((event) => event.type === "replay_end");

    // More events than the log can hold, so the oldest are dropped mid-turn.
    const first = await promptSession(session.id, { text: "[chatter:12]" });
    const end = await live.waitFor((event) => event.type === "turn_end");
    expect(end).toMatchObject({ turnId: first.turnId, stopReason: "end_turn" });

    const managed = getLiveProcess(session.id)!;
    expect(managed.eventLog.length).toBe(8);
    expect(managed.droppedEvents).toBeGreaterThan(0);
    const chatter = live.events.filter((event) => (updateText(event) ?? "").startsWith("chatter-"));
    expect(chatter).toHaveLength(12);
    // A subscriber that kept up missed nothing, so it is never told the log was truncated.
    expect(live.events.some((event) => event.type === "session_error")).toBe(false);

    // The next turn still reaches the same subscriber; the cursor did not stall at the ceiling.
    const second = await promptSession(session.id, { text: "still here" });
    const secondEnd = await live.waitFor(
      (event) => event.type === "turn_end" && event.turnId === second.turnId
    );
    expect(secondEnd).toMatchObject({ stopReason: "end_turn" });
  });

  it("tells a reconnecting subscriber that the replay is incomplete", async () => {
    harness = setupAcpHarness({ maxEvents: 8 });
    const { session } = await createSession({ agentId: "custom-claude" });
    await promptSession(session.id, { text: "[chatter:12]" });
    await waitUntil(() => getLiveProcess(session.id)?.turn === null, 5000, "turn end");
    const managed = getLiveProcess(session.id)!;
    const dropped = managed.droppedEvents;
    expect(dropped).toBeGreaterThan(0);

    const late = createMemorySink();
    void runSubscription(session.id, late.sink);
    await late.waitFor((event) => event.type === "replay_end");
    const truncated = late.events.find((event) => event.type === "session_error");
    expect(truncated).toMatchObject({ code: "LOG_TRUNCATED", sessionId: session.id });
    expect((truncated as { message: string }).message).toContain(String(dropped));
    // The marker leads the replay, and what follows is exactly the window the log still holds.
    expect(late.events.map((event) => event.type).indexOf("session_error")).toBe(1);
    const replayEnd = late.events.findIndex((event) => event.type === "replay_end");
    expect(late.events.slice(2, replayEnd)).toEqual(managed.eventLog.toArray());

    const { turnId } = await promptSession(session.id, { text: "after the gap" });
    const end = await late.waitFor((event) => event.type === "turn_end" && event.turnId === turnId);
    expect(end).toMatchObject({ stopReason: "end_turn" });
  });

  it("forwards an oversized unlogged event live and exposes the replay gap on reconnect", async () => {
    harness = setupAcpHarness({ maxLogBytes: 256 });
    const { session } = await createSession({ agentId: "custom-claude" });
    const managed = getLiveProcess(session.id)!;
    const live = createMemorySink();
    void runSubscription(session.id, live.sink);
    await live.waitFor((event) => event.type === "replay_end");

    const oversized = {
      type: "session_error" as const,
      sessionId: session.id,
      code: "LARGE_LIVE_EVENT",
      message: "x".repeat(1024),
    };
    emitEvent(managed, oversized);
    await live.waitFor((event) => event === oversized);
    expect(live.events.filter((event) => event === oversized)).toHaveLength(1);
    expect(managed.eventLog.byteLength).toBeLessThanOrEqual(256);

    const late = createMemorySink();
    void runSubscription(session.id, late.sink);
    await late.waitFor((event) => event.type === "replay_end");
    expect(late.events).not.toContain(oversized);
    expect(late.events).toContainEqual(expect.objectContaining({ code: "LOG_TRUNCATED" }));
  });

  it("redacts adapter stderr before it reaches the browser or the log", async () => {
    harness = setupAcpHarness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { session } = await createSession({ agentId: "custom-claude" });
      const sink = createMemorySink();
      void runSubscription(session.id, sink.sink);
      await promptSession(session.id, { text: "[leak]" });

      const failure = await sink.waitFor(
        (event) => event.type === "session_error" && event.code === "PROCESS_EXITED"
      );
      const message = (failure as { message: string }).message;
      expect(message).toContain("Cookie: [REDACTED]");
      expect(message).toContain("[PATH]");
      expect(message).not.toContain("super-secret-value");
      expect(message).not.toContain("nobody");

      const logged = warn.mock.calls.map((call) => String(call[0]));
      // ADR-0003 asks for stderr in the log, not only in the message of an unexpected exit.
      expect(logged.some((line) => line.includes("fake-acp-agent: started"))).toBe(true);
      expect(logged.some((line) => line.includes("Cookie: [REDACTED]"))).toBe(true);
      expect(logged.every((line) => !line.includes("super-secret-value"))).toBe(true);
      expect(logged.every((line) => !line.includes("nobody"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("hands the probe session back instead of leaving an empty one behind", async () => {
    harness = setupAcpHarness();
    const agents = await listAgents(true);
    expect(agents.every((agent) => agent.available)).toBe(true);

    for (const agentId of ["custom-claude", "custom-codex"] as const) {
      const state = readFakeState(harness.workspace, agentId);
      // The probe opened exactly one session and gave it back, so nothing is left to resume.
      expect(state.counter).toBe(1);
      expect(Object.keys(state.sessions)).toEqual([]);
    }
  });

  it("falls back to session close when the agent cannot delete sessions", async () => {
    harness = setupAcpHarness({ fakeEnv: { FAKE_ACP_NO_DELETE: "1" } });
    const agents = await listAgents(true);
    expect(agents.every((agent) => agent.available)).toBe(true);

    const state = readFakeState(harness.workspace, "custom-claude");
    expect(state.closed).toEqual(["fake-session-1"]);
  });

  it("answers a permission request raised after the turn ended with cancelled", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    const sink = createMemorySink();
    void runSubscription(session.id, sink.sink);

    const { turnId } = await promptSession(session.id, { text: "[after-turn]" });
    const end = await sink.waitFor((event) => event.type === "turn_end");
    expect(end).toMatchObject({ turnId, stopReason: "end_turn" });

    const late = await sink.waitFor(
      (event) => isAgentChunk(event) && (updateText(event) ?? "").startsWith("after-turn-permission:")
    );
    expect(updateText(late)).toBe("after-turn-permission:cancelled");
    expect(sink.events.some((event) => event.type === "permission")).toBe(false);
  });

  it("keeps the title the agent restored while loading the session", async () => {
    harness = setupAcpHarness();
    const { session } = await createSession({ agentId: "custom-claude" });
    await promptSession(session.id, { text: "first [title:Stored title]" });
    await waitUntil(() => getAgentSession(session.id)?.title === "Stored title", 5000, "title update");
    const managed = getLiveProcess(session.id)!;
    await waitUntil(() => managed.turn === null, 5000, "turn end");
    retireProcess(managed, "closed");
    await waitForExit(managed);
    // An index row whose title never made it to disk, while the agent still knows one.
    updateAgentSession(session.id, { title: null });

    await promptSession(session.id, { text: "second prompt" });
    expect(getAgentSession(session.id)).toMatchObject({ title: "Stored title", promptCount: 2 });
  });

  it("reports a clear failure when the bundled AGENTS.md is missing", async () => {
    harness = setupAcpHarness({
      agentsTemplate: path.join(process.cwd(), "resources", "agent-workspace", "does-not-exist.md"),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(createSession({ agentId: "custom-claude" })).rejects.toMatchObject({
        errorCode: "AGENT_UNAVAILABLE",
        statusCode: 503,
        message: expect.stringContaining("WEIBO_IM_AGENTS_TEMPLATE"),
      });
      expect(acpGlobals().processes.size).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("fails cleanly when the adapter exits before answering", async () => {
    harness = setupAcpHarness({ fakeEnv: { FAKE_ACP_EXIT_ON_START: "1" } });
    await expect(createSession({ agentId: "custom-codex" })).rejects.toMatchObject({ errorCode: "PROCESS_EXITED" });
    await waitUntil(() => acpGlobals().processes.size === 0, 5000, "process cleanup");
    const agents = (await listAgents(true)).filter((agent) => agent.source === "custom");
    expect(agents.every((agent) => !agent.available)).toBe(true);
    expect(agents[1].reason).toContain("exited");
  });
});
