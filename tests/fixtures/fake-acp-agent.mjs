#!/usr/bin/env node
/**
 * Minimal ACP agent for the automated tests (ADR-0003 "Verification").
 *
 * It speaks newline-delimited JSON-RPC on stdio without depending on the SDK, so the tests
 * exercise the client against an independent implementation of the wire protocol. Behaviour
 * is scripted through markers in the prompt text and through `FAKE_ACP_*` environment
 * variables written into the adapter shim by the test harness:
 *
 *   FAKE_ACP_MODES=a,b            mode ids offered (default: default,bypassPermissions,agent-full-access)
 *   FAKE_ACP_AUTH_REQUIRED=1      `session/new` fails with the ACP auth error (-32000)
 *   FAKE_ACP_EXIT_ON_START=1      exit before answering anything (spawn failure path)
 *   FAKE_ACP_NO_LOAD=1            advertise `loadSession: false` and reject `session/load`
 *   FAKE_ACP_NO_DELETE=1          drop the `session/delete` capability, leaving only `session/close`
 *   FAKE_ACP_CONFIG_EPHEMERAL=1   persist config only after a prompt, not immediately after changes
 *   FAKE_ACP_MODEL_ECHO=1          mimic a Codex default model missing from the runtime catalog
 *
 * Prompt markers:
 *   [title:Text]        emit `session_info_update` with that title
 *   [permission]        request permission offering reject_once, allow_once and allow_always
 *   [permission-once]   request permission offering reject_once and allow_once only
 *   [hang]              wait for `session/cancel`, then raise a late permission request
 *   [after-turn]        end the turn, then raise a permission request once the turn is over
 *   [rich]              emit a thought chunk and a tool call that runs and then completes
 *   [markdown]          emit one reply covering the Markdown syntax the transcript renders
 *   [unsafe-markdown]   emit a reply carrying script tags, event handlers and javascript: URLs
 *   [chatter:N]         emit N agent message chunks before ending the turn
 *   [slow]              take ~400ms before ending the turn
 *   [fail]              answer the prompt with a JSON-RPC error
 *   [crash]             exit mid-turn
 *   [leak]              write secret-looking lines to stderr, then exit mid-turn
 *
 * Sessions persist in `$FAKE_ACP_STATE_FILE` under the working directory (one file per adapter,
 * so two adapters sharing a workspace cannot race) and a fresh process replays them through
 * `session/load`, mirroring what the real adapters do.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const STATE_FILE = path.join(process.cwd(), process.env.FAKE_ACP_STATE_FILE ?? "fake-acp-state.json");
const MODE_IDS = (process.env.FAKE_ACP_MODES ?? "default,bypassPermissions,agent-full-access")
  .split(",")
  .map((value) => value.trim())
  .filter((value) => value.length > 0);
const AUTH_REQUIRED = process.env.FAKE_ACP_AUTH_REQUIRED === "1";
const SUPPORTS_LOAD = process.env.FAKE_ACP_NO_LOAD !== "1";
const SUPPORTS_DELETE = process.env.FAKE_ACP_NO_DELETE !== "1";
const CONFIG_EPHEMERAL = process.env.FAKE_ACP_CONFIG_EPHEMERAL === "1";
const MODEL_ECHO = process.env.FAKE_ACP_MODEL_ECHO === "1";
const MODEL_CHOICES = ["fast-1", "fast-2", "smart-1"];

if (process.env.FAKE_ACP_EXIT_ON_START === "1") {
  process.stderr.write("fake-acp-agent: exiting on start\n");
  process.exit(9);
}
process.stderr.write("fake-acp-agent: started\n");

let nextRequestId = 1;
const pendingRequests = new Map();
const liveSessions = new Map();
let clientCapabilities = null;

// --- transport -------------------------------------------------------------------------------

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function request(method, params) {
  const id = nextRequestId;
  nextRequestId += 1;
  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

// --- state -----------------------------------------------------------------------------------

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    state.closed = state.closed ?? [];
    return state;
  } catch {
    return { counter: 0, sessions: {}, closed: [] };
  }
}

function writeState(state) {
  const temporary = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state));
  fs.renameSync(temporary, STATE_FILE);
}

function persist(session) {
  const state = readState();
  state.sessions[session.id] = {
    id: session.id,
    cwd: session.cwd,
    title: session.title ?? null,
    history: session.history,
    config: session.config,
  };
  writeState(state);
}

function allocateSessionId() {
  const state = readState();
  state.counter += 1;
  writeState(state);
  return `fake-session-${state.counter}`;
}

function trackSession(id, cwd, config, history, title = null) {
  const session = { id, cwd, config, history, title, cancelled: false, cancelWaiters: [] };
  liveSessions.set(id, session);
  return session;
}

function defaultConfig() {
  return { mode: MODE_IDS[0] ?? "default", model: MODEL_ECHO ? "missing-model" : "fast-1", effort: "medium", verbose: false };
}

// --- session shape ---------------------------------------------------------------------------

function booleanOptionsSupported() {
  return clientCapabilities?.session?.configOptions?.boolean != null;
}

function effortChoices(model) {
  return model.startsWith("smart") ? ["medium", "high", "max"] : ["low", "medium", "high"];
}

function buildConfigOptions(session) {
  const missingDefault = session.config.model === "missing-model";
  const verbose = booleanOptionsSupported()
    ? {
        id: "verbose",
        name: "Verbose",
        category: "model_config",
        type: "boolean",
        currentValue: session.config.verbose,
      }
    : {
        id: "verbose",
        name: "Verbose",
        category: "model_config",
        type: "select",
        currentValue: session.config.verbose ? "on" : "off",
        options: [
          { value: "on", name: "On" },
          { value: "off", name: "Off" },
        ],
      };
  return [
    {
      id: "mode",
      name: "Mode",
      description: "Permission mode",
      category: "mode",
      type: "select",
      currentValue: session.config.mode,
      options: MODE_IDS.map((id) => ({ value: id, name: id })),
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.config.model,
      options: missingDefault ? [
        { value: "missing-model", name: "missing-model", description: null },
        ...MODEL_CHOICES.map((value) => ({ value, name: value, description: "Available model" })),
      ] : [
        {
          group: "fast",
          name: "Fast",
          options: [
            { value: "fast-1", name: "Fast 1" },
            { value: "fast-2", name: "Fast 2", description: "cheaper" },
          ],
        },
        {
          group: "smart",
          name: "Smart",
          options: [{ value: "smart-1", name: "Smart 1" }],
        },
      ],
    },
    {
      id: "thought_level",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: session.config.effort,
      options: effortChoices(session.config.model).map((value) => ({ value, name: value })),
    },
    verbose,
  ].filter((option) => !missingDefault || option.id !== "thought_level");
}

function modeState(session) {
  return {
    currentModeId: session.config.mode,
    availableModes: MODE_IDS.map((id) => ({ id, name: id })),
  };
}

function publishConfig(session) {
  notify("session/update", {
    sessionId: session.id,
    update: { sessionUpdate: "config_option_update", configOptions: buildConfigOptions(session) },
  });
}

// --- prompt scripting ------------------------------------------------------------------------

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function waitForCancel(session) {
  if (session.cancelled) {
    return Promise.resolve();
  }
  return new Promise((resolve) => session.cancelWaiters.push(resolve));
}

function describeOutcome(outcome) {
  return outcome.outcome === "selected" ? `selected:${outcome.optionId}` : outcome.outcome;
}

/** Reply for `[markdown]`: heading, list, emphasis, inline code, fence, table, quote and link. */
const MARKDOWN_REPLY = [
  "## 本周群聊小结",
  "",
  "三条**重点**，其中 `weibo-im messages` 是取数命令：",
  "",
  "- 周末线下活动仍在**征集**报名",
  "- 场地押金待确认",
  "  - 负责人：阿泽",
  "- 需要一份 `--limit 200` 的完整导出",
  "",
  "```bash",
  "weibo-im messages --conversation group:101 --limit 200 --format json",
  "```",
  "",
  "| 话题 | 消息数 | 状态 |",
  "| --- | --- | --- |",
  "| 线下活动 | 128 | 进行中 |",
  "| 场地押金 | 12 | 待确认 |",
  "",
  "> 结论：先把报名表发出去。",
  "",
  "参考 [活动说明](https://example.com/activity)。",
];

/**
 * Reply for `[unsafe-markdown]`: the payloads a hostile agent would use to reach the DOM.
 * Nothing here may become executable content or a live dangerous link.
 */
const UNSAFE_MARKDOWN_REPLY = [
  "<script>window.agentXssExecuted = true;</script>",
  "",
  '<img src="x" onerror="window.agentXssExecuted = true">',
  "",
  "[点我](javascript:window.agentXssExecuted=true)",
  "",
  '<a href="javascript:window.agentXssExecuted=true">原始锚点</a>',
  "",
  '<div onclick="window.agentXssExecuted = true">带事件的块</div>',
  "",
  "[正常链接](https://example.com/safe)",
];

function permissionOptions(onceOnly) {
  const options = [
    { optionId: "reject", name: "Reject", kind: "reject_once" },
    { optionId: "once", name: "Allow once", kind: "allow_once" },
  ];
  if (!onceOnly) {
    options.push({ optionId: "always", name: "Always allow", kind: "allow_always" });
  }
  return options;
}

async function runPrompt(id, params) {
  const session = liveSessions.get(params.sessionId);
  if (!session) {
    fail(id, -32602, "Unknown session");
    return;
  }
  const text = (params.prompt ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  session.cancelled = false;
  session.history.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });

  const say = (chunk) => {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } };
    session.history.push(update);
    notify("session/update", { sessionId: session.id, update });
  };

  if (text.includes("[codex-diagnostic]")) {
    const providerError = JSON.stringify({
      error: { code: "model_not_in_accessible_catalog", message: "provider error details" },
    });
    const typed = clientCapabilities?._meta?.jetbrains?.air?.capabilities?.includes("sessionFailure");
    const meta = (severity, title) => ({
      jetbrains: { air: { version: 1, sessionFailure: { severity, title, category: "service" } } },
    });
    const push = (update) => notify("session/update", { sessionId: session.id, update });
    push({
      sessionUpdate: "agent_message_chunk",
      messageId: "ordinary-agent-answer",
      content: { type: "text", text: `Warning: sample answer\n\n${providerError}\n\n` },
    });
    if (typed && !text.includes("[legacy]")) {
      push({
        sessionUpdate: "session_info_update",
        _meta: meta("warning", "Codex setup notice\n\nAdditional details"),
      });
      respond(id, { stopReason: "end_turn", _meta: meta("error", providerError) });
    } else {
      push({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Config warning: Codex setup notice\n\n" },
      });
      push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${providerError}\n\n` } });
      respond(id, { stopReason: "end_turn" });
    }
    return;
  }

  if (text.includes("[fail]")) {
    fail(id, -32603, "prompt failed on purpose");
    return;
  }
  const title = /\[title:([^\]]+)\]/.exec(text);
  if (title) {
    session.title = title[1];
    notify("session/update", {
      sessionId: session.id,
      update: { sessionUpdate: "session_info_update", title: title[1] },
    });
  }
  say(`echo: ${text}`);
  if (text.includes("[crash]")) {
    process.stderr.write("fake-acp-agent: crashing on request\n");
    process.exit(3);
  }
  if (text.includes("[leak]")) {
    process.stderr.write("upstream refused Cookie: SUB=super-secret-value; SUBP=other\n");
    process.stderr.write("    at /Users/nobody/private/adapter.js:42\n");
    process.exit(4);
  }
  if (text.includes("[permission]") || text.includes("[permission-once]")) {
    const response = await request("session/request_permission", {
      sessionId: session.id,
      toolCall: { toolCallId: "call-1", title: "Run weibo-im contacts", kind: "execute", status: "pending" },
      options: permissionOptions(text.includes("[permission-once]")),
    });
    say(`permission:${describeOutcome(response.outcome)}`);
    if (response.outcome.outcome === "cancelled") {
      persist(session);
      respond(id, { stopReason: "cancelled", usage: null });
      return;
    }
  }
  if (text.includes("[hang]")) {
    await waitForCancel(session);
    const response = await request("session/request_permission", {
      sessionId: session.id,
      toolCall: { toolCallId: "call-late", title: "Late tool call", kind: "execute", status: "pending" },
      options: permissionOptions(false),
    });
    say(`late-permission:${describeOutcome(response.outcome)}`);
    persist(session);
    respond(id, { stopReason: "cancelled", usage: null });
    return;
  }
  if (text.includes("[after-turn]")) {
    persist(session);
    respond(id, { stopReason: "end_turn", usage: null });
    // Long enough for the client to settle the prompt and close the turn out.
    await sleep(50);
    const response = await request("session/request_permission", {
      sessionId: session.id,
      toolCall: { toolCallId: "call-after", title: "Tool call after the turn", kind: "execute", status: "pending" },
      options: permissionOptions(false),
    });
    say(`after-turn-permission:${describeOutcome(response.outcome)}`);
    return;
  }
  if (text.includes("[rich]")) {
    // The two update kinds the first transcript renders beyond plain text: a thought block and
    // a tool call that moves through its status lifecycle.
    const push = (update) => {
      session.history.push(update);
      notify("session/update", { sessionId: session.id, update });
    };
    push({
      sessionUpdate: "agent_thought_chunk",
      content: {
        type: "text",
        text:
          "先确认这个会话属于哪个群，再决定读多少条历史。\n" +
          "群成员较多，先取最近 50 条，按发言人聚合后再判断话题。",
      },
    });
    push({
      sessionUpdate: "tool_call",
      toolCallId: "call-rich",
      title: "weibo-im messages --conversation group:101 --limit 50",
      kind: "execute",
      status: "in_progress",
    });
    await sleep(80);
    push({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-rich",
      status: "completed",
    });
    say("读到 50 条消息，主要在讨论周末的线下活动安排。");
  }
  if (text.includes("[markdown]")) {
    // Every construct the transcript is expected to render, streamed the way a real agent would
    // send it: one chunk per line, so the renderer sees a half-written document in between.
    // The leading break separates the document from the `echo:` line prepended above.
    say("\n\n");
    for (const line of MARKDOWN_REPLY) {
      say(`${line}\n`);
    }
  }
  if (text.includes("[unsafe-markdown]")) {
    say("\n\n");
    for (const line of UNSAFE_MARKDOWN_REPLY) {
      say(`${line}\n`);
    }
  }
  const chatter = /\[chatter:(\d+)\]/.exec(text);
  if (chatter) {
    const count = Number(chatter[1]);
    for (let index = 0; index < count; index += 1) {
      say(`chatter-${index}`);
    }
  }
  if (text.includes("[slow]")) {
    await sleep(400);
    say(" ...done");
  }
  persist(session);
  respond(id, {
    stopReason: "end_turn",
    usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 },
  });
}

// --- request handling ------------------------------------------------------------------------

async function handleRequest(id, method, params) {
  switch (method) {
    case "initialize": {
      clientCapabilities = params?.clientCapabilities ?? null;
      respond(id, {
        protocolVersion: 1,
        agentInfo: { name: process.env.FAKE_ACP_NAME ?? "fake-acp-agent", version: "0.1.0" },
        agentCapabilities: {
          loadSession: SUPPORTS_LOAD,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: SUPPORTS_DELETE ? { close: {}, delete: {} } : { close: {} },
        },
        authMethods: [],
        _meta: {
          receivedClientCapabilities: clientCapabilities,
          cwd: process.cwd(),
          env: {
            PATH: process.env.PATH ?? null,
            WEIBO_IM_SERVER: process.env.WEIBO_IM_SERVER ?? null,
            WEIBO_IM_DATA_DIR: process.env.WEIBO_IM_DATA_DIR ?? null,
            INITIAL_AGENT_MODE: process.env.INITIAL_AGENT_MODE ?? null,
            WEIBO_COOKIE: process.env.WEIBO_COOKIE ?? null,
          },
        },
      });
      return;
    }
    case "session/new": {
      if (AUTH_REQUIRED) {
        fail(id, -32000, "Authentication required");
        return;
      }
      const session = trackSession(allocateSessionId(), params.cwd, defaultConfig(), []);
      persist(session);
      respond(id, {
        sessionId: session.id,
        modes: modeState(session),
        configOptions: buildConfigOptions(session),
      });
      return;
    }
    case "session/load": {
      if (!SUPPORTS_LOAD) {
        fail(id, -32601, "session/load is not supported");
        return;
      }
      const stored = readState().sessions[params.sessionId];
      if (!stored) {
        fail(id, -32602, "Unknown session");
        return;
      }
      const session = trackSession(stored.id, params.cwd, stored.config, stored.history, stored.title ?? null);
      if (session.title) {
        notify("session/update", {
          sessionId: session.id,
          update: { sessionUpdate: "session_info_update", title: session.title },
        });
      }
      for (const update of session.history) {
        notify("session/update", { sessionId: session.id, update });
      }
      respond(id, { modes: modeState(session), configOptions: buildConfigOptions(session) });
      return;
    }
    case "session/set_mode": {
      const session = liveSessions.get(params.sessionId);
      if (!session) {
        fail(id, -32602, "Unknown session");
        return;
      }
      if (!MODE_IDS.includes(params.modeId)) {
        fail(id, -32602, `Unknown mode ${params.modeId}`);
        return;
      }
      session.config.mode = params.modeId;
      persist(session);
      respond(id, {});
      notify("session/update", {
        sessionId: session.id,
        update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId },
      });
      return;
    }
    case "session/set_config_option": {
      const session = liveSessions.get(params.sessionId);
      if (!session) {
        fail(id, -32602, "Unknown session");
        return;
      }
      const error = applyConfigOption(session, params);
      if (error) {
        fail(id, -32602, error);
        return;
      }
      if (!CONFIG_EPHEMERAL) persist(session);
      respond(id, { configOptions: buildConfigOptions(session) });
      publishConfig(session);
      return;
    }
    case "session/prompt":
      await runPrompt(id, params);
      return;
    case "session/close": {
      liveSessions.delete(params.sessionId);
      const closedState = readState();
      closedState.closed.push(params.sessionId);
      writeState(closedState);
      respond(id, {});
      return;
    }
    case "session/delete": {
      if (!SUPPORTS_DELETE) {
        fail(id, -32601, "session/delete is not supported");
        return;
      }
      liveSessions.delete(params.sessionId);
      // Also drop it from the persisted history, which is what `session/list` would report.
      const state = readState();
      delete state.sessions[params.sessionId];
      writeState(state);
      respond(id, {});
      return;
    }
    default:
      fail(id, -32601, `Method not found: ${method}`);
  }
}

/** Returns an error message, or null when the option was applied; models cascade into effort. */
function applyConfigOption(session, params) {
  switch (params.configId) {
    case "mode":
      if (!MODE_IDS.includes(params.value)) {
        return `Unknown mode ${params.value}`;
      }
      session.config.mode = params.value;
      notify("session/update", {
        sessionId: session.id,
        update: { sessionUpdate: "current_mode_update", currentModeId: params.value },
      });
      return null;
    case "model": {
      if (!MODEL_CHOICES.includes(params.value)) {
        return `Unknown model ${params.value}`;
      }
      session.config.model = params.value;
      const choices = effortChoices(params.value);
      if (!choices.includes(session.config.effort)) {
        session.config.effort = choices[0];
      }
      return null;
    }
    case "thought_level":
      if (!effortChoices(session.config.model).includes(params.value)) {
        return `Unknown effort ${params.value}`;
      }
      session.config.effort = params.value;
      return null;
    case "verbose":
      if (params.type === "boolean") {
        session.config.verbose = params.value === true;
      } else if (params.value === "on" || params.value === "off") {
        session.config.verbose = params.value === "on";
      } else {
        return `Invalid value for verbose: ${String(params.value)}`;
      }
      return null;
    default:
      return `Unknown config option ${params.configId}`;
  }
}

function handleNotification(method, params) {
  if (method === "session/cancel") {
    const session = liveSessions.get(params.sessionId);
    if (session) {
      session.cancelled = true;
      const waiters = session.cancelWaiters;
      session.cancelWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }
}

function handleResponse(message) {
  const pending = pendingRequests.get(message.id);
  if (!pending) {
    return;
  }
  pendingRequests.delete(message.id);
  if (message.error) {
    pending.reject(new Error(message.error.message));
  } else {
    pending.resolve(message.result);
  }
}

function dispatch(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (typeof message.method === "string") {
    if (message.id !== undefined && message.id !== null) {
      handleRequest(message.id, message.method, message.params).catch((error) => {
        fail(message.id, -32603, error instanceof Error ? error.message : String(error));
      });
    } else {
      handleNotification(message.method, message.params);
    }
    return;
  }
  handleResponse(message);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) {
      dispatch(line);
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
