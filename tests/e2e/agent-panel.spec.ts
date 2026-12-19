import { expect, Page, test, TestInfo } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";

/**
 * Agent sidebar acceptance against the fake ACP agent (ADR-0003 "Verification").
 *
 * The suite registers an external stdio fixture and exercises real ACP routes and SSE.
 */

const AGENT_TIMEOUT = 30000;

async function openPanel(page: Page): Promise<void> {
  await setupDeterministicMocks(page);
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  await page.getByTestId("agent-panel-toggle").click();
  await expect(page.getByTestId("agent-panel")).toBeVisible();
}

async function selectClaude(page: Page): Promise<void> {
  await page.getByTestId("agent-select").click();
  const claude = page.getByTestId("agent-choice-custom-claude");
  await expect(claude).toBeEnabled({ timeout: AGENT_TIMEOUT });
  await claude.click();
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByTestId("agent-composer-input").fill(text);
  await page.getByTestId("agent-send").click({ timeout: AGENT_TIMEOUT });
}

async function showHistory(page: Page) {
  await page.getByTestId("agent-history-toggle").click();
}

function transcript(page: Page) {
  return page.getByTestId("agent-transcript");
}

/**
 * Opens the "执行与思考过程" fold of the given turn. A finished turn shows its prompt and its
 * answer; the thinking and the tool calls that produced the answer live behind this row (S-45).
 */
async function openProcess(page: Page, index = 0): Promise<void> {
  const block = page.getByTestId("agent-process").nth(index);
  await expect(block).toBeVisible({ timeout: AGENT_TIMEOUT });
  if ((await block.getAttribute("data-expanded")) !== "true") {
    await block.getByTestId("agent-process-toggle").click();
  }
  await expect(block).toHaveAttribute("data-expanded", "true");
}

/** Picks a value from a shadcn select by its trigger test id. */
async function chooseOption(page: Page, testId: string, label: string): Promise<void> {
  await page.getByTestId(testId).click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

test.describe("Agent sidebar acceptance with the fake ACP agent", () => {
  test("AGT-01: create a session, stream a turn and see the reply", async ({ page }, testInfo: TestInfo) => {
    let sessionCreations = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/agent/sessions") sessionCreations++;
    });
    await openPanel(page);
    await selectClaude(page);

    // The composer is immediately usable without an empty persisted session.
    await expect(page.getByTestId("agent-entry-text")).toHaveCount(0);
    expect(sessionCreations).toBe(0);

    await send(page, "帮我看看这个群在聊什么");
    // The prompt is echoed locally; the adapter only replays it on `session/load`.
    await expect(page.getByTestId("agent-entry-user")).toContainText("帮我看看这个群在聊什么");
    // The injected context tag is protocol, not conversation, so it stays out of the bubble.
    await expect(page.getByTestId("agent-entry-user")).not.toContainText("weibo-im-context");

    await expect(transcript(page)).toContainText("echo:", { timeout: 15000 });
    await expect(page.getByTestId("agent-panel").getByText("已连接", { exact: true })).toHaveCount(0);
    // The server injected the IM binding, so the agent saw the conversation identity.
    await expect(transcript(page)).toContainText("group:101");
    // The turn finished normally: the stop button is gone and the busy line cleared.
    await expect(page.getByTestId("agent-send")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("agent-busy")).toHaveCount(0);
    expect(sessionCreations).toBe(1);

    // The session index picked up the title derived from the first prompt.
    await showHistory(page);
    await expect(page.getByTestId("agent-session-list")).toContainText("帮我看看这个群在聊什么", {
      timeout: 15000,
    });

    await testInfo.attach("agent-panel-streamed-turn", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

  test("AGT-02: the stop button cancels a running turn", async ({ page }) => {
    await openPanel(page);

    // `[hang]` makes the fake agent wait for `session/cancel` before it answers.
    await send(page, "[hang] 慢慢想");
    await expect(transcript(page)).toContainText("echo:", { timeout: 15000 });
    const stop = page.getByTestId("agent-stop");
    await expect(stop).toBeVisible();
    await expect(page.getByTestId("agent-busy")).toBeVisible();

    await stop.click();
    await expect(page.getByTestId("agent-entry-notice")).toContainText("已停止本回合", {
      timeout: 15000,
    });
    await expect(page.getByTestId("agent-send")).toBeVisible();
    await expect(page.getByTestId("agent-busy")).toHaveCount(0);
  });

  test("AGT-03: an external Agent receives the user’s permission choice", async ({ page }) => {
    await openPanel(page);

    await send(page, "[permission] 读取会话");
    const request = page.getByTestId("agent-permission-request");
    await request.getByRole("button", { name: "Allow once" }).click();
    await expect(transcript(page)).toContainText("permission:selected:once");
    await expect(request).toHaveCount(0);
  });

  test("AGT-04: reopening a session after a reload replays it from the event stream", async ({
    page,
  }, testInfo: TestInfo) => {
    await openPanel(page);
    await send(page, "[title:回放验收] 第一轮提问");
    // The question is on screen as the user's own bubble from the moment it is sent.
    await expect(page.getByTestId("agent-entry-user")).toContainText("第一轮提问");
    await expect(transcript(page)).toContainText("echo:", { timeout: 15000 });
    await showHistory(page);
    await expect(page.getByTestId("agent-session-list")).toContainText("回放验收", { timeout: 15000 });

    await page.reload();
    await expect(page.getByTestId("conversation-group-101")).toBeVisible();
    await expect(page.getByTestId("agent-panel")).toBeVisible();

    // The panel stays open. The transcript is replayed from the event stream.
    await showHistory(page);
    const historic = page.getByTestId("agent-session-list").getByText("回放验收");
    await expect(historic).toBeVisible({ timeout: 15000 });
    await historic.click();

    await expect(page.getByTestId("agent-panel")).toHaveAttribute("data-agent-phase", "live", {
      timeout: AGENT_TIMEOUT,
    });
    // The adapter is still alive, so the replay is its in-memory event log, which holds the
    // answer but no `user_message_chunk`: assert the agent's own bubble rather than the text
    // anywhere in the panel, which the reply would satisfy on its own.
    await expect(page.getByTestId("agent-entry-text").first()).toContainText("第一轮提问");

    await testInfo.attach("agent-panel-replayed-session", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

  test("AGT-05: a crashed adapter reconnects through session/load and replays the history", async ({
    page,
  }, testInfo: TestInfo) => {
    await openPanel(page);
    await send(page, "第一轮已落盘");
    await expect(transcript(page)).toContainText("echo:", { timeout: 15000 });

    // `[crash]` kills the adapter mid-turn, which is the `PROCESS_EXITED` path.
    await send(page, "[crash]");
    await expect(page.getByTestId("agent-panel")).toHaveAttribute("data-agent-phase", "disconnected", {
      timeout: 15000,
    });
    await expect(page.getByTestId("agent-disconnected")).toBeVisible();

    await testInfo.attach("agent-panel-disconnected", {
      body: await page.screenshot(),
      contentType: "image/png",
    });

    // Reconnecting respawns the adapter and replays through `session/load`, which is the only
    // path that carries the user's own messages back.
    await page.getByTestId("agent-reconnect").click();
    await expect(page.getByTestId("agent-panel")).toHaveAttribute("data-agent-phase", "live", {
      timeout: AGENT_TIMEOUT,
    });
    // The replay rebuilt the transcript instead of appending to it: the first prompt comes
    // back through `session/load` exactly once, not twice next to the local echo.
    await expect(page.getByTestId("agent-entry-user").filter({ hasText: "第一轮已落盘" })).toHaveCount(1);
    await expect(transcript(page)).toContainText("echo:");
    // The prompt that killed the adapter is still on screen: it died before writing that turn
    // to its own history, so the panel is the only place that message still exists.
    await expect(page.getByTestId("agent-entry-user").filter({ hasText: "[crash]" })).toHaveCount(1);
  });

  test("AGT-06: switching sessions never leaks a transcript and never loses one", async ({
    page,
  }, testInfo: TestInfo) => {
    await openPanel(page);
    await send(page, "会话甲的提问");
    await expect(page.getByTestId("agent-entry-user")).toContainText("会话甲的提问");
    await expect(transcript(page)).toContainText("echo:", { timeout: 15000 });

    await page.getByTestId("agent-new-session").click();
    // The second session starts empty even though the first one is still alive.
    await expect(transcript(page)).toHaveCount(0);
    await send(page, "会话乙的提问");
    await expect(page.getByTestId("agent-entry-user")).toContainText("会话乙的提问");
    await expect(transcript(page)).toContainText("echo:", { timeout: 15000 });
    await expect(transcript(page)).not.toContainText("会话甲的提问");

    // Back to the first session: its adapter is still alive, so the replay is the event log,
    // which carries the answer but not the question. The panel has to bring its own copy of
    // what the user asked, or the agent is left answering something nobody can see.
    await showHistory(page);
    const first = page.getByTestId("agent-session-list").getByText("会话甲的提问");
    await expect(first).toBeVisible({ timeout: 15000 });
    await first.click();
    await expect(page.getByTestId("agent-panel")).toHaveAttribute("data-agent-phase", "live", {
      timeout: AGENT_TIMEOUT,
    });
    await expect(page.getByTestId("agent-entry-user")).toHaveCount(1);
    await expect(page.getByTestId("agent-entry-user")).toContainText("会话甲的提问");
    await expect(transcript(page)).not.toContainText("会话乙的提问");

    await testInfo.attach("agent-panel-reselected-session", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

  test("AGT-08: thinking stays collapsed until asked and a tool call reports its status", async ({
    page,
  }, testInfo: TestInfo) => {
    await openPanel(page);

    // `[rich]` makes the fake agent emit a thought chunk and a tool call that completes.
    await send(page, "[rich] 帮我整理一下");

    // Once it has answered, the working folds away behind one row and the answer stands alone.
    // Assert against the settled turn: the fake adapter can finish inside one coalesced paint
    // interval, so polling for the transient expanded tool row would race the terminal flush.
    const process = page.getByTestId("agent-process");
    // `[rich]` answers on both sides of its tool call, so the turn ends with two agent bubbles.
    await expect(page.getByTestId("agent-entry-text").last()).toBeVisible({ timeout: 15000 });
    await expect(process).toHaveAttribute("data-expanded", "false", { timeout: 15000 });
    await expect(process).toContainText("执行与思考过程");
    await expect(page.getByTestId("agent-entry-tool")).toHaveCount(0);

    await openProcess(page);
    const tool = page.getByTestId("agent-entry-tool");
    await expect(tool).toContainText("weibo-im messages");
    await expect(tool).toHaveAttribute("data-status", "completed");
    await expect(tool).toContainText("已完成");

    // The thought is summarised but not spelled out until its own row is opened.
    const thinking = page.getByTestId("agent-entry-thinking");
    await expect(thinking).toBeVisible();
    await expect(thinking).toContainText("思考过程");
    await expect(thinking).not.toContainText("群成员较多");

    await thinking.getByRole("button").click();
    await expect(thinking).toContainText("群成员较多");

    await thinking.getByRole("button").click();
    await expect(thinking).not.toContainText("群成员较多");

    await testInfo.attach("agent-panel-tool-and-thinking", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

  test("AGT-09: an agent reply reaches the DOM as Markdown structure, not literal syntax", async ({
    page,
  }, testInfo: TestInfo) => {
    await openPanel(page);

    // `[markdown]` streams one reply covering every construct the transcript renders.
    await send(page, "[markdown] 帮我总结这个群");

    const bubble = page.getByTestId("agent-entry-text").first();
    await expect(bubble.locator("h2")).toHaveText("本周群聊小结", { timeout: 15000 });
    await expect(bubble.locator("li").first()).toContainText("征集");
    await expect(bubble.locator("pre")).toContainText("weibo-im messages --conversation group:101");
    await expect(bubble.locator("strong").first()).toHaveText("重点");
    // The echoed context line carries inline code of its own, so this one is matched by text.
    await expect(bubble.locator("code").filter({ hasText: /^--limit 200$/ })).toHaveCount(1);
    await expect(bubble.locator("table td").first()).toHaveText("线下活动");
    await expect(bubble.locator("blockquote")).toContainText("先把报名表发出去");

    // The syntax characters were consumed by the parser rather than shown to the reader.
    await expect(bubble).not.toContainText("**重点**");
    await expect(bubble).not.toContainText("## 本周群聊小结");
    await expect(bubble).not.toContainText("| 话题 |");

    // A link opens outside the app and hands nothing to the opened page.
    const link = bubble.locator('a[href="https://example.com/activity"]');
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");

    // The user's own message is not a document: its syntax stays literal.
    await send(page, "**不要**当成 Markdown");
    const own = page.getByTestId("agent-entry-user").last();
    await expect(own).toContainText("**不要**当成 Markdown");
    await expect(own.locator("strong")).toHaveCount(0);

    await testInfo.attach("agent-panel-markdown", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

  test("AGT-10: hostile Markdown never becomes executable content or a dangerous link", async ({
    page,
  }) => {
    await openPanel(page);

    await send(page, "[unsafe-markdown] 看看这些");

    const bubble = page.getByTestId("agent-entry-text").first();
    // The payload is on screen as text, so nothing the agent said was silently dropped.
    await expect(bubble).toContainText("agentXssExecuted", { timeout: 15000 });

    await expect(bubble.locator("script")).toHaveCount(0);
    await expect(bubble.locator("img")).toHaveCount(0);
    await expect(bubble.locator("iframe")).toHaveCount(0);
    await expect(bubble.locator("[onclick], [onerror], [onload]")).toHaveCount(0);
    await expect(bubble.locator('a[href^="javascript:" i]')).toHaveCount(0);

    // Nothing ran: an `onerror` that fired, or a `<script>` that was parsed, would set this.
    const executed = await page.evaluate(
      () => (window as unknown as Record<string, unknown>).agentXssExecuted
    );
    expect(executed).toBeUndefined();

    // The one safe link in the same payload still works, so this is sanitising, not blanket
    // escaping of every link.
    const safe = bubble.locator('a[href="https://example.com/safe"]');
    await expect(safe).toHaveAttribute("rel", "noopener noreferrer");
  });

  test("AGT-11: the sidebar is resizable and remembers its width across a reload", async ({
    page,
  }, testInfo: TestInfo) => {
    await openPanel(page);

    const panel = page.getByTestId("agent-panel");
    const handle = page.getByTestId("agent-panel-resize-handle");
    // The handle keeps the separator semantics the primitive ships with, which is what makes it
    // reachable and operable without a pointer.
    await expect(handle).toHaveAttribute("role", "separator");
    await expect(handle).toHaveAttribute("aria-orientation", "vertical");

    const before = await panel.boundingBox();
    const grip = await handle.boundingBox();
    expect(before).not.toBeNull();
    expect(grip).not.toBeNull();
    const startWidth = before?.width ?? 0;

    // Drag the separator to the left, which widens the sidebar.
    const grabX = (grip?.x ?? 0) + (grip?.width ?? 0) / 2;
    const grabY = (grip?.y ?? 0) + (grip?.height ?? 0) / 2;
    await page.mouse.move(grabX, grabY);
    await page.mouse.down();
    await page.mouse.move(grabX - 200, grabY, { steps: 12 });
    await page.mouse.up();

    const widened = await panel.boundingBox();
    const widenedWidth = widened?.width ?? 0;
    expect(widenedWidth).toBeGreaterThan(startWidth + 100);

    await testInfo.attach("agent-panel-widened", {
      body: await page.screenshot(),
      contentType: "image/png",
    });

    // Collapsing gives the space back: only the 40px rail is left behind.
    await page.getByTestId("agent-panel-toggle").click();
    await expect(page.getByTestId("agent-panel")).toHaveCount(0);
    const collapsedPane = await page.getByTestId("message-pane").boundingBox();
    expect(collapsedPane?.width ?? 0).toBeGreaterThan(widenedWidth);

    await page.reload();
    await expect(page.getByTestId("conversation-group-101")).toBeVisible();
    // Nothing is restored while the panel is closed; the sidebar takes no layout space.
    await expect(page.getByTestId("agent-panel")).toHaveCount(0);

    await page.getByTestId("agent-panel-toggle").click();
    await expect(panel).toBeVisible();
    const restored = await panel.boundingBox();
    // Width is stored as a percentage, so it comes back to the same pixels at this viewport.
    expect(Math.abs((restored?.width ?? 0) - widenedWidth)).toBeLessThan(8);
  });

  test("AGT-07: the model switcher reaches the agent and the panel collapses", async ({ page }) => {
    await openPanel(page);
    await expect(page.getByTestId("agent-draft-model-select")).toContainText("跟随 Agent 默认", { timeout: AGENT_TIMEOUT });
    const draftOptions = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/agent/agents/custom-claude/options");
    await chooseOption(page, "agent-draft-model-select", "Smart · Smart 1");
    expect((await draftOptions).ok()).toBe(true);
    const draftEffort = page.getByTestId("agent-draft-effort-select");
    await expect(draftEffort).toHaveAccessibleName("推理强度");
    await draftEffort.click();
    await expect(page.getByRole("option")).toHaveText(["跟随 Agent 默认", "medium", "high", "max"]);
    await page.getByRole("option", { name: "max", exact: true }).click();

    await send(page, "Check model choices");
    await expect(page.getByTestId("agent-entry-text").first()).toBeVisible({ timeout: AGENT_TIMEOUT });

    const model = page.getByTestId("agent-model-select");
    await expect(model).toBeVisible({ timeout: 15000 });
    await expect(model).toContainText("Smart 1");
    await expect(page.getByTestId("agent-effort-select")).toContainText("max");
    await chooseOption(page, "agent-model-select", "Fast · Fast 1");
    await expect(model).toContainText("Fast 1", { timeout: 15000 });

    // The fake agent cascades the effort choices from the model, proving the round trip landed.
    await page.getByTestId("agent-effort-select").click();
    await expect(page.getByRole("option")).toHaveText(["low", "medium", "high"]);
    await page.keyboard.press("Escape");

    await page.getByTestId("agent-panel-toggle").click();
    await expect(page.getByTestId("agent-panel")).toHaveCount(0);
    await expect(page.getByTestId("message-pane")).toBeVisible();
  });

  test("a copied prompt and the first ACP turn both use the draft's original scope", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.route("**/api/agent/cli", (route) => route.fulfill({
      json: { ok: true, command: process.platform === "win32" ? String.raw`D:\Program Files\Weibo IM\runtime\cli\weibo-im.cmd` : "/Applications/Weibo IM.app/Contents/Resources/CLI/weibo-im", server: "http://127.0.0.1:43183" },
    }));
    await openPanel(page);
    await expect(page.getByTestId("agent-scope")).toContainText("河湾读书群");
    await page.getByTestId("agent-composer-input").fill("挑出今天的待办。");
    await page.getByTestId("conversation-group-202").click();
    await expect(page.getByTestId("agent-scope")).toContainText("河湾读书群");
    const input = page.getByTestId("agent-composer-input");
    await input.fill("挑出今天的待办。$分享");
    await page.getByRole("option", { name: "河湾分享群" }).click();
    await expect(input).toHaveValue("挑出今天的待办。");

    await expect(page.getByTestId("agent-panel").locator("header").getByText("用自己的 Agent")).toHaveCount(0);
    await page.getByTestId("agent-panel").locator("footer").getByRole("button", { name: "用自己的 Agent" }).click();
    await expect(page.getByTestId("agent-handoff-scope")).toContainText("河湾读书群");
    await expect(page.getByTestId("agent-handoff-question")).toContainText("挑出今天的待办。");
    const preview = page.getByTestId("agent-prompt-text");
    await expect(preview).toHaveValue(/挑出今天的待办。[\s\S]*messages 'group:101'/);
    await expect(preview).toHaveValue(/messages 'group:202'/);
    await page.getByTestId("agent-prompt-confirm-copy").click();
    await expect(page.getByTestId("agent-prompt-dialog")).toContainText("已复制");
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard.replaceAll("\r\n", "\n")).toBe(await preview.inputValue());
    await page.keyboard.press("Escape");

    const firstPrompt = page.waitForRequest((request) => request.method() === "POST" && /\/api\/agent\/sessions\/[^/]+\/prompt$/.test(new URL(request.url()).pathname));
    await page.getByTestId("agent-send").click({ timeout: AGENT_TIMEOUT });
    expect((await firstPrompt).postDataJSON()).toEqual({ text: "挑出今天的待办。", conversationKeys: ["group:101", "group:202"] });
    await expect(transcript(page)).toContainText("echo:", { timeout: AGENT_TIMEOUT });
    await page.getByRole("button", { name: "移除 河湾读书群" }).click();
    await expect(page.getByTestId("agent-scope")).not.toContainText("河湾读书群");
    await expect(page.getByTestId("agent-scope")).toContainText("河湾分享群");
  });

  test("opens an exact original message from an answer citation", async ({ page }) => {
    await openPanel(page);
    await send(page, "[查看分享群消息](weibo-im://message/group:202/2001)");
    await transcript(page).getByRole("button", { name: "查看分享群消息" }).click({ timeout: AGENT_TIMEOUT });
    await expect(page.getByTestId("message-2001")).toBeVisible();
  });

  test("an external handoff is available without an installed ACP Agent", async ({ page }) => {
    await page.route("**/api/agent/agents", (route) => route.fulfill({ json: { ok: true, agents: [] } }));
    await page.route("**/api/agent/cli", (route) => route.fulfill({
      json: { ok: true, command: "/Applications/Weibo IM.app/Contents/Resources/CLI/weibo-im", server: "http://127.0.0.1:43183" },
    }));
    await openPanel(page);
    await expect(page.getByTestId("agent-select")).toContainText("未安装 ACP Agent");
    await page.getByTestId("agent-composer-input").fill("总结待办。");
    await expect(page.getByTestId("agent-send")).toBeDisabled();

    await page.getByRole("button", { name: "用自己的 Agent" }).click();
    await expect(page.getByRole("dialog", { name: "用自己的 Agent" })).toContainText("这台电脑上能执行命令");
    await expect(page.getByTestId("agent-handoff-question")).toContainText("总结待办。");
    await expect(page.getByRole("button", { name: "复制指令" })).toBeEnabled();
  });
});
