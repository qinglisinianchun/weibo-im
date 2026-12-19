import { test, expect } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_MESSAGES_GROUP_101, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}

test("ISO-04 verified: an actual in-flight A poll is aborted when switching to B", async ({ page }, testInfo) => {
  await setupDeterministicMocks(page);
  const pending = gate();
  const started = gate();
  await page.route("**/api/weibo/poll*", async route => {
    const parameters = new URL(route.request().url()).searchParams;
    if (parameters.get("activeId") !== "101") return route.fallback();
    started.release();
    await pending.promise;
    await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
      accountId: "test-account", conversationKey: "group:101",
      newMessages: [{ id: "1004", content: "迟到的A轮询", time: 1700000999 }] } });
  });
  await page.goto("/");
  await expect(page.getByTestId("message-1001")).toBeVisible();
  await started.promise;
  const aborted = page.waitForEvent("requestfailed", request => request.url().includes("/poll?") && request.url().includes("activeId=101"));
  await page.getByTestId("conversation-group-202").click();
  await aborted;
  pending.release();
  await expect(page.getByTestId("message-2001")).toBeVisible();
  await expect(page.getByTestId("message-1004")).toHaveCount(0);
  await expect(page.getByTestId("message-pane")).toHaveAttribute("data-conversation-key", "group:202");
  await page.screenshot({ path: testInfo.outputPath("actual-inflight-poll-isolation.png") });
});

test("READ-02 verified: pending keeps badge, failure keeps badge, manual retry clears it", async ({ page }, testInfo) => {
  await setupDeterministicMocks(page);
  const pending = gate();
  let attempts = 0;
  await page.route("**/api/weibo/read", async route => {
    const payload = route.request().postDataJSON();
    if (payload.id !== "202") return route.fallback();
    attempts += 1;
    if (attempts === 1) {
      await pending.promise;
      await route.fulfill({ status: 502, json: { ok: false, error: { code: "TEST_READ_ERROR", message: "同步失败" } } });
    } else {
      await route.fulfill({ json: { ok: true, accountId: "test-account", conversationKey: "group:202" } });
    }
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-202").click();
  const badge = page.getByTestId("conversation-group-202").getByTestId("conversation-unread-badge");
  await expect.poll(() => attempts).toBe(1);
  await expect(badge).toHaveText("5");
  await expect(page.getByTestId("mark-read")).toBeDisabled();
  pending.release();
  await expect(page.getByTestId("read-error")).toBeVisible();
  await expect(badge).toHaveText("5");
  await page.getByTestId("mark-read").click();
  await expect(badge).toHaveCount(0);
  await expect(page.getByTestId("read-error")).toHaveCount(0);
  expect(attempts).toBe(2);
  await page.screenshot({ path: testInfo.outputPath("read-retry-confirmed.png") });
});

test("READ-05 verified: old acknowledgement leaves a new arrival unread until second confirmation", async ({ page }, testInfo) => {
  const initial = gate();
  const following = gate();
  let attempts = 0;
  await setupDeterministicMocks(page, { pollResponseMap: { "101": {
    ok: true, accountId: "test-account", conversationKey: "group:101",
    newMessages: [...SYNTHETIC_MESSAGES_GROUP_101.messages, {
      id: "1004", content: "确认期间的新消息", time: 1700000999, isSelf: false,
    }],
  } } });
  await page.route("**/api/weibo/read", async route => {
    if (route.request().postDataJSON().id !== "101") return route.fallback();
    attempts += 1;
    await (attempts === 1 ? initial.promise : following.promise);
    await route.fulfill({ json: { ok: true, accountId: "test-account", conversationKey: "group:101" } });
  });
  await page.goto("/");
  await expect.poll(() => attempts).toBe(1);
  const badge = page.getByTestId("conversation-group-101").getByTestId("conversation-unread-badge");
  await expect(badge).toHaveText("3");
  await expect(page.getByTestId("message-1004")).toBeVisible({ timeout: 10000 });
  await expect(badge).toHaveText("4");
  initial.release();
  await expect.poll(() => attempts).toBe(2);
  await expect(badge).toHaveText("1");
  await page.screenshot({ path: testInfo.outputPath("new-unread-survives-old-ack.png") });
  following.release();
  await expect(badge).toHaveCount(0);
  expect(attempts).toBe(2);
});

test("READ-06: a recovered message below the viewport is not read until displayed", async ({ page }) => {
  const group = SYNTHETIC_MESSAGES_GROUP_101;
  const text = "Archived line\n".repeat(80);
  const recorder = await setupDeterministicMocks(page, {
    messagesMap: { "101": { ...group, messages: [{ ...group.messages[0], text, content: text }],
      hasMore: false, nextCursor: null, upstream: { status: "unreachable", fetchedAt: 1700000000 } } },
    pollResponseMap: { "101": { accountId: group.accountId, conversationKey: group.conversationKey,
      newMessages: group.messages.slice(1), upstream: SYNTHETIC_UPSTREAM_OK } },
  });
  await page.goto("/");
  const target = page.getByTestId("message-1003");
  await expect(page.getByTestId("mark-read")).toBeDisabled();
  await expect(target).toBeAttached({ timeout: 10000 });
  await expect(target).not.toBeInViewport();
  await expect(page.getByTestId("mark-read")).toBeEnabled();
  expect(recorder.getRecordedReads()).toHaveLength(0);
  await page.getByRole("log").evaluate(stream => { stream.scrollTop = stream.scrollHeight; });
  await expect(target).toBeInViewport();
  await expect(page.getByTestId("mark-read")).toHaveCount(0);
  expect(recorder.getRecordedReads()).toHaveLength(1);
});

test("READ-03: resuming waits for a verified account and explains how to recover", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  });
  const recorder = await setupDeterministicMocks(page);
  await page.goto("/");
  await expect(page.getByTestId("message-1001")).toBeVisible();
  const badge = page.getByTestId("conversation-group-101").getByTestId("conversation-unread-badge");
  await expect(badge).toHaveText("3");
  expect(recorder.getRecordedReads()).toHaveLength(0);
  const refresh = gate();
  await page.route("**/api/weibo/contacts*", async route => {
    await refresh.promise;
    await route.fulfill({ status: 502, json: { ok: false, error: { code: "NETWORK_ERROR", message: "offline" } } });
  }, { times: 1 });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const mark = page.getByTestId("mark-read");
  await expect(mark).toBeDisabled();
  await expect(mark).toHaveAccessibleDescription(/正在核对当前账号/);
  refresh.release();
  await expect(mark).toHaveAccessibleDescription(/核对失败.*重试/);
  await expect(mark).toBeDisabled();
  await expect(page.getByText(/账号核对失败.*自动刷新/)).toBeVisible();
  await expect(badge).toHaveText("3");
  expect(recorder.getRecordedReads()).toHaveLength(0);
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(badge).toHaveCount(0);
  expect(recorder.getRecordedReads().filter(record => record.id === "101")).toHaveLength(1);
});

test("DATA-01 verified: same-second distinct messages from real polling are deduplicated across polls", async ({ page }) => {
  let polls = 0;
  await setupDeterministicMocks(page);
  await page.route("**/api/weibo/poll*", async route => {
    polls += 1;
    await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
      accountId: "test-account", conversationKey: "group:101",
      newMessages: [{ id: "1004", time: 1700000999, content: "同秒甲" }, { id: "1005", time: 1700000999, content: "同秒乙" }],
    } });
  });
  await page.goto("/");
  await expect(page.getByTestId("message-1004")).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId("message-1005")).toBeVisible();
  await expect.poll(() => polls, { timeout: 10000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("message-1004")).toHaveCount(1);
  await expect(page.getByTestId("message-1005")).toHaveCount(1);
});
