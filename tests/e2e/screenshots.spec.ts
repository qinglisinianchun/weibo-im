import { expect, Page, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupDeterministicMocks } from "./helpers/mock-network";

/**
 * Screenshot harness for the sidebar visual review. Not an acceptance suite: it drives the
 * same fake ACP agent as `agent-panel.spec.ts` and writes PNGs into `artifacts/`.
 *
 * It is skipped unless `SHOT_PREFIX` names an output prefix, so `pnpm test:e2e` stays an
 * acceptance run; setting the prefix is also what lets the same script be pointed at two
 * revisions to produce a before/after pair.
 *
 *   SHOT_PREFIX=after pnpm exec playwright test tests/e2e/screenshots.spec.ts
 */

const PREFIX = process.env.SHOT_PREFIX ?? "";
const OUT = path.join(process.cwd(), "artifacts");
const AGENT_TIMEOUT = 30000;

async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(OUT, `${PREFIX}-${name}.png`) });
}

async function panelShot(page: Page, name: string) {
  await page
    .getByTestId("agent-panel")
    .screenshot({ path: path.join(OUT, `${PREFIX}-${name}.png`) });
}

async function openPanel(page: Page) {
  await setupDeterministicMocks(page);
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("agent-panel-toggle").click();
  await expect(page.getByTestId("agent-panel")).toBeVisible();
}

async function createSession(page: Page) {
  if (!(await page.getByTestId("agent-new-session-form").isVisible())) {
    await page.getByTestId("agent-new-session").click();
  }
  const claude = page.getByTestId("agent-choice-custom-claude");
  await expect(claude).toBeEnabled({ timeout: AGENT_TIMEOUT });
  await claude.click();
  await page.getByTestId("agent-create-submit").click();
  await expect(page.getByTestId("agent-transcript")).toBeVisible({ timeout: AGENT_TIMEOUT });
  await expect(page.getByTestId("agent-phase")).toHaveAttribute("data-phase", "live", {
    timeout: AGENT_TIMEOUT,
  });
}

async function send(page: Page, text: string) {
  await page.getByTestId("agent-composer-input").fill(text);
  await page.getByTestId("agent-send").click();
}

/** Drags the split line by `offsetX` px; negative widens the sidebar. */
async function dragHandle(page: Page, offsetX: number) {
  const grip = await page.getByTestId("agent-panel-resize-handle").boundingBox();
  const x = (grip?.x ?? 0) + (grip?.width ?? 0) / 2;
  const y = (grip?.y ?? 0) + (grip?.height ?? 0) / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + offsetX, y, { steps: 12 });
  await page.mouse.up();
}

test.describe("sidebar screenshots", () => {
  test.skip(PREFIX.length === 0, "set SHOT_PREFIX to regenerate artifacts/<prefix>-*.png");

  test("full panel, streamed turn, tool call and thinking", async ({ page }) => {
    fs.mkdirSync(OUT, { recursive: true });
    await openPanel(page);

    // 1. The new-session form, which is what an empty panel opens on.
    await panelShot(page, "01-new-session");

    await createSession(page);
    // 2. A live session with nothing said yet: the transcript empty state.
    await panelShot(page, "02-empty-transcript");

    await send(page, "[title:线下活动] 这个群最近在聊什么？");
    await expect(page.getByTestId("agent-entry-user")).toContainText("这个群最近在聊什么");
    await expect(page.getByTestId("agent-transcript")).toContainText("echo:", { timeout: 15000 });
    // 3. One streamed round trip: user bubble on the right, agent bubble on the left.
    await panelShot(page, "03-streamed-turn");
    await shot(page, "04-full-window");

    await send(page, "[rich] 帮我整理一下");
    // Wait for the turn to settle rather than for the live tool row: the fold closes as the turn
    // ends, so the row the poll is watching is removed out from under it.
    const process = page.getByTestId("agent-process");
    await expect(process).toHaveAttribute("data-expanded", "false", { timeout: 15000 });
    // 5. A settled turn: the working folded into one row, the answer standing on its own.
    await panelShot(page, "05-process-folded");

    await process.getByTestId("agent-process-toggle").click();
    await expect(page.getByTestId("agent-entry-tool")).toHaveAttribute("data-status", "completed");
    await expect(page.getByTestId("agent-entry-thinking")).toBeVisible();
    await page.getByTestId("agent-entry-thinking").getByRole("button").click();
    await expect(page.getByTestId("agent-entry-thinking")).toContainText("群成员较多");
    // 6. The same turn opened, down to the thinking text.
    await panelShot(page, "06-process-expanded");

    await send(page, "[permission] 读取会话");
    const request = page.getByTestId("agent-permission-request");
    await expect(request).toBeVisible();
    await panelShot(page, "07-permission-request");
    await request.getByRole("button", { name: "Allow once" }).click();
    await expect(request).toHaveCount(0);

    await send(page, "[hang] 慢慢想");
    await expect(page.getByTestId("agent-stop")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("agent-busy")).toBeVisible();
    // 8. A running turn: the composer shows stop, the transcript shows the busy line.
    await panelShot(page, "08-running-stop");

    await page.getByTestId("agent-stop").click();
    await expect(page.getByTestId("agent-entry-notice")).toContainText("已停止本回合", {
      timeout: 15000,
    });
    // 9. After the stop: the notice row and the composer back to send.
    await panelShot(page, "09-after-stop");

    // 10. The session list with more than one entry.
    await page.getByTestId("agent-new-session").click();
    await createSession(page);
    await send(page, "[title:第二个会话] 另一个任务");
    await expect(page.getByTestId("agent-transcript")).toContainText("echo:", { timeout: 15000 });
    await panelShot(page, "10-session-list");

    // 11. Switching back to the first session: its transcript is rebuilt from the event log.
    const first = page.getByTestId("agent-session-list").getByText("线下活动");
    await expect(first).toBeVisible({ timeout: 15000 });
    await first.click();
    await expect(page.getByTestId("agent-phase")).toHaveAttribute("data-phase", "live", {
      timeout: AGENT_TIMEOUT,
    });
    await panelShot(page, "11-reselected-session");

    // 12. The panel stays open across a reload; the session is replayed.
    await page.reload();
    await expect(page.getByTestId("conversation-group-101")).toBeVisible();
    await expect(page.getByTestId("agent-panel")).toBeVisible();
    const replayed = page.getByTestId("agent-session-list").getByText("线下活动");
    await expect(replayed).toBeVisible({ timeout: 15000 });
    await replayed.click();
    await expect(page.getByTestId("agent-phase")).toHaveAttribute("data-phase", "live", {
      timeout: AGENT_TIMEOUT,
    });
    await panelShot(page, "12-replayed-after-reload");

    // 13. The Markdown renderer: heading, nested list, fenced code block and table in one reply.
    await page.getByTestId("agent-new-session").click();
    await createSession(page);
    await send(page, "[markdown][title:Markdown 排版] 帮我总结这个群");
    await expect(page.getByTestId("agent-entry-text").first().locator("table")).toBeVisible({
      timeout: 15000,
    });
    await panelShot(page, "13-markdown");
    await shot(page, "14-markdown-full-window");

    // 14. The split line dragged to each end of its range, which is what the width bounds buy.
    await dragHandle(page, 260);
    await shot(page, "15-narrow-sidebar");
    await panelShot(page, "16-narrow-sidebar-panel");

    await dragHandle(page, -460);
    await shot(page, "17-wide-sidebar");
    await panelShot(page, "18-wide-sidebar-panel");
  });
});
