import { describe, expect, it } from "vitest";
import {
  contentText,
  emptyTranscript,
  groupTranscript,
  mergePendingPrompts,
  reconcilePendingPrompts,
  reduceTranscript,
  stripInjectedContext,
  summarizeProcess,
  type TranscriptState,
} from "@/client/agent/transcript";
import type { AgentSessionEvent } from "@/types/agent";

const SESSION = "session-1";

function chunk(sessionUpdate: string, text: string, turnId: string | null = "turn-1"): AgentSessionEvent {
  return {
    type: "update",
    sessionId: SESSION,
    turnId,
    update: { sessionUpdate, content: { type: "text", text } },
  };
}

function apply(events: AgentSessionEvent[]): TranscriptState {
  return events.reduce(reduceTranscript, emptyTranscript());
}

describe("agent transcript reduction", () => {
  it("merges consecutive chunks of the same kind inside one turn", () => {
    const state = apply([
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      chunk("agent_message_chunk", "hel"),
      chunk("agent_message_chunk", "lo"),
      chunk("agent_thought_chunk", "thinking"),
      chunk("agent_message_chunk", " world"),
    ]);
    expect(state.entries.map((entry) => [entry.kind, entry.text])).toEqual([
      ["agent", "hello"],
      ["thinking", "thinking"],
      ["agent", " world"],
    ]);
    expect(state.busy).toBe(true);
  });

  it("keeps chunks of different turns apart", () => {
    const state = apply([
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      chunk("agent_message_chunk", "first", "turn-1"),
      { type: "turn_end", sessionId: SESSION, turnId: "turn-1", stopReason: "end_turn", usage: null },
      { type: "turn_start", sessionId: SESSION, turnId: "turn-2" },
      chunk("agent_message_chunk", "second", "turn-2"),
    ]);
    expect(state.entries.map((entry) => entry.text)).toEqual(["first", "second"]);
    expect(state.busy).toBe(true);
  });

  it("rebuilds the same transcript from the same log, as a replay must", () => {
    const events: AgentSessionEvent[] = [
      chunk("user_message_chunk", "hi"),
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      chunk("agent_message_chunk", "echo: hi"),
      { type: "turn_end", sessionId: SESSION, turnId: "turn-1", stopReason: "end_turn", usage: null },
    ];
    const first = apply(events);
    const second = apply(events);
    expect(second.entries.map((entry) => [entry.kind, entry.text])).toEqual(
      first.entries.map((entry) => [entry.kind, entry.text])
    );
    expect(second.busy).toBe(false);
  });

  it("tracks tool call status through updates and creates one entry per call", () => {
    const state = apply([
      {
        type: "update",
        sessionId: SESSION,
        turnId: "turn-1",
        update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run weibo-im contacts", kind: "execute", status: "pending" },
      },
      {
        type: "update",
        sessionId: SESSION,
        turnId: "turn-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress" },
      },
      {
        type: "update",
        sessionId: SESSION,
        turnId: "turn-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" },
      },
    ]);
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0].tool).toEqual({
      callId: "call-1",
      title: "Run weibo-im contacts",
      status: "completed",
      kind: "execute",
    });
  });

  it("records permissions as one line and never as a prompt", () => {
    const state = apply([
      { type: "permission", sessionId: SESSION, turnId: "turn-1", title: "Run weibo-im contacts", optionId: "always" },
    ]);
    expect(state.entries).toEqual([
      {
        id: "e1",
        kind: "permission",
        turnId: "turn-1",
        text: "已自动允许：Run weibo-im contacts",
        tool: null,
        code: "always",
      },
    ]);
  });

  it("notes only the stop reasons that are not a normal end of turn", () => {
    const cancelled = apply([
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      { type: "turn_end", sessionId: SESSION, turnId: "turn-1", stopReason: "cancelled", usage: null },
    ]);
    expect(cancelled.entries.map((entry) => entry.text)).toEqual(["已停止本回合"]);
    expect(cancelled.busy).toBe(false);

    const finished = apply([
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      { type: "turn_end", sessionId: SESSION, turnId: "turn-1", stopReason: "end_turn", usage: null },
    ]);
    expect(finished.entries).toEqual([]);
  });

  it("keeps session errors in the transcript with their code", () => {
    const state = apply([
      { type: "session_error", sessionId: SESSION, code: "PROMPT_FAILED", message: "prompt failed on purpose" },
    ]);
    expect(state.entries[0]).toMatchObject({ kind: "error", code: "PROMPT_FAILED", text: "prompt failed on purpose" });
  });

  it("ignores control frames and the agent's own bookkeeping updates", () => {
    const state = apply([
      { type: "replay_start", sessionId: SESSION },
      { type: "ping", sessionId: SESSION, at: 1 },
      { type: "update", sessionId: SESSION, turnId: null, update: { sessionUpdate: "current_mode_update", currentModeId: "bypassPermissions" } },
      { type: "update", sessionId: SESSION, turnId: null, update: { sessionUpdate: "config_option_update", configOptions: [] } },
      { type: "replay_end", sessionId: SESSION },
    ]);
    expect(state.entries).toEqual([]);
  });

  it("labels non-text content blocks instead of dropping them", () => {
    expect(contentText({ type: "text", text: "plain" })).toBe("plain");
    expect(contentText({ type: "image", mimeType: "image/png" })).toBe("[图片]");
    expect(contentText({ type: "resource_link", name: "AGENTS.md" })).toBe("[资源链接] AGENTS.md");
    expect(contentText(null)).toBe("");
  });

  it("places a pending prompt above the answer of the turn it started", () => {
    const state = apply([
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      chunk("agent_message_chunk", "echo: 问题"),
    ]);
    const merged = mergePendingPrompts(state, [
      { id: "p1", turnId: "turn-1", text: "问题", anchor: 0 },
    ]);
    expect(merged.map((entry) => [entry.kind, entry.text])).toEqual([
      ["user", "问题"],
      ["agent", "echo: 问题"],
    ]);
  });

  it("keeps a pending prompt no replayed user message accounts for", () => {
    const state = apply([
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      chunk("agent_message_chunk", "上一轮的回答"),
    ]);
    const kept = reconcilePendingPrompts(state, [
      { id: "p1", turnId: "turn-2", text: "还没被记录的提问", anchor: 0 },
    ]);
    // Newer than the whole log, so it is re-anchored after it.
    expect(kept).toEqual([{ id: "p1", turnId: "turn-2", text: "还没被记录的提问", anchor: 1 }]);
  });

  it("drops a pending prompt the replay carries back, once per occurrence", () => {
    const state = apply([
      chunk("user_message_chunk", "同一句话", null),
      chunk("agent_message_chunk", "回答", null),
    ]);
    const kept = reconcilePendingPrompts(state, [
      { id: "p1", turnId: null, text: "同一句话", anchor: 0 },
      { id: "p2", turnId: null, text: "同一句话", anchor: 0 },
    ]);
    expect(kept.map((prompt) => prompt.id)).toEqual(["p2"]);
  });

  it("matches a replayed prompt through the context the server injected into it", () => {
    const state = apply([
      chunk(
        "user_message_chunk",
        '<weibo-im-context conversation="group:101" name="群聊" kind="group" />\n' +
          "Fetch messages with `weibo-im messages group:101`; see `weibo-im --help`.\n" +
          "总结一下这个群",
        null
      ),
    ]);
    expect(reconcilePendingPrompts(state, [{ id: "p1", turnId: null, text: "总结一下这个群", anchor: 0 }])).toEqual([]);
  });

  it("hides the injected conversation context from the user bubble", () => {
    const injected =
      '<weibo-im-context conversation="group:101" name="群聊" kind="group" />\n' +
      "Fetch messages with `weibo-im messages group:101`; see `weibo-im --help`.\n" +
      "总结一下这个群";
    expect(stripInjectedContext(injected)).toBe("总结一下这个群");
    expect(stripInjectedContext("普通提示")).toBe("普通提示");
  });
});

describe("agent transcript turn grouping", () => {
  it("splits the stream into one turn per prompt, with process kinds folded aside", () => {
    const state = apply([
      chunk("user_message_chunk", "第一个问题"),
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      chunk("agent_thought_chunk", "先看看群里说了什么"),
      {
        type: "update",
        sessionId: SESSION,
        turnId: "turn-1",
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "weibo-im messages", status: "completed" },
      },
      chunk("agent_message_chunk", "结论在这里"),
      { type: "turn_end", sessionId: SESSION, turnId: "turn-1", stopReason: "end_turn", usage: null },
      chunk("user_message_chunk", "第二个问题", "turn-2"),
      chunk("agent_message_chunk", "第二个回答", "turn-2"),
    ]);

    const turns = groupTranscript(state.entries);
    expect(turns).toHaveLength(2);

    expect(turns[0].prompt?.text).toBe("第一个问题");
    expect(turns[0].process.map((entry) => entry.kind)).toEqual(["thinking", "tool"]);
    expect(turns[0].messages.map((entry) => entry.text)).toEqual(["结论在这里"]);
    expect(turns[0].outcomes).toEqual([]);

    expect(turns[1].prompt?.text).toBe("第二个问题");
    expect(turns[1].process).toEqual([]);
    expect(turns[1].messages.map((entry) => entry.text)).toEqual(["第二个回答"]);
  });

  it("collects every process entry of a turn into one block, even across replies", () => {
    const state = apply([
      chunk("user_message_chunk", "问题"),
      chunk("agent_thought_chunk", "想法一"),
      chunk("agent_message_chunk", "中间结论"),
      chunk("agent_thought_chunk", "想法二"),
      chunk("agent_message_chunk", "最终结论"),
    ]);

    const [turn] = groupTranscript(state.entries);
    // One fold per turn, not one per contiguous run: the reader opens "the working" once.
    expect(turn.process.map((entry) => entry.text)).toEqual(["想法一", "想法二"]);
    expect(turn.messages.map((entry) => entry.text)).toEqual(["中间结论", "最终结论"]);
  });

  it("keeps errors and stop notices outside the fold", () => {
    const state = apply([
      chunk("user_message_chunk", "问题"),
      { type: "turn_start", sessionId: SESSION, turnId: "turn-1" },
      { type: "turn_end", sessionId: SESSION, turnId: "turn-1", stopReason: "cancelled", usage: null },
      { type: "session_error", sessionId: SESSION, code: "STREAM_FAILED", message: "连接中断" },
    ]);
    const [turn] = groupTranscript(state.entries);
    // Why the answer is missing is not "working"; folding it away would hide the outcome.
    expect(turn.process).toEqual([]);
    expect(turn.outcomes.map((entry) => entry.text)).toEqual(["已停止本回合", "连接中断"]);
  });

  it("opens a promptless turn for replayed history that starts mid-exchange", () => {
    const state = apply([
      chunk("agent_message_chunk", "回放中的回答"),
      chunk("user_message_chunk", "之后的提问", "turn-2"),
    ]);
    const turns = groupTranscript(state.entries);
    expect(turns.map((turn) => turn.prompt?.text ?? null)).toEqual([null, "之后的提问"]);
  });

  it("summarises a folded block by what it cost, and flags failures", () => {
    const state = apply([
      chunk("user_message_chunk", "问题"),
      chunk("agent_thought_chunk", "12345"),
      {
        type: "update",
        sessionId: SESSION,
        turnId: "turn-1",
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ok", status: "completed" },
      },
      {
        type: "update",
        sessionId: SESSION,
        turnId: "turn-1",
        update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "boom", status: "failed" },
      },
    ]);
    const [turn] = groupTranscript(state.entries);
    expect(summarizeProcess(turn.process)).toEqual({
      toolCount: 2,
      failedCount: 1,
      thinkingChars: 5,
    });
  });
});
