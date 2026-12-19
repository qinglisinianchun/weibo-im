import { expect, test, type Page } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import {
  SYNTHETIC_ACCOUNT_ID,
  SYNTHETIC_CONTACTS_RESPONSE,
  SYNTHETIC_UPSTREAM_OK,
} from "../fixtures/synthetic-data";

function messagePage(
  firstId: number,
  count: number,
  hasMore: boolean,
  nextCursor: string | null
) {
  return {
    accountId: SYNTHETIC_ACCOUNT_ID,
    conversationKey: "group:101",
    messages: Array.from({ length: count }, (_, offset) => {
      const id = firstId + offset;
      return {
        id: String(id),
        mid: String(id),
        text: `历史消息 ${String(id)}`,
        content: `历史消息 ${String(id)}`,
        time: 1_700_000_000 + id,
        sender_id: "9001",
        sender_screen_name: "成员A",
        isSelf: false,
      };
    }),
    hasMore,
    nextCursor,
  };
}

function stream(page: Page) {
  return page.getByRole("log");
}

async function scrollIntoHistoryThreshold(page: Page) {
  await stream(page).evaluate((element) => {
    const container = element as HTMLElement;
    // First record a position below the trigger boundary; the feature intentionally reacts only
    // to an upward approach, never to an initially short conversation at scrollTop = 0.
    container.scrollTop = Math.max(160, container.scrollHeight - container.clientHeight);
    container.dispatchEvent(new Event("scroll"));
    container.scrollTop = 0;
    container.dispatchEvent(new Event("scroll"));
  });
}

async function anchorOffset(page: Page, messageId: string) {
  return stream(page).evaluate((element, id) => {
    const container = element as HTMLElement;
    const anchor = container.querySelector(`[data-testid="message-${id}"]`);
    if (!anchor) throw new Error(`Missing anchor ${id}`);
    return anchor.getBoundingClientRect().top - container.getBoundingClientRect().top;
  }, messageId);
}

async function paintedMessageScreenshot(page: Page, messageId: string) {
  await stream(page).evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  const containerBox = await stream(page).boundingBox();
  // Compare the bubble itself: prepending can legitimately change whether its row owns the
  // sender avatar/name, while the already-painted message body must remain byte-identical.
  const messageBox = await page.getByTestId(`message-${messageId}`)
    .locator('[data-slot="message-bubble"]')
    .boundingBox();
  if (!containerBox || !messageBox) throw new Error(`Missing painted message ${messageId}`);
  const x = Math.ceil(Math.max(containerBox.x + 8, messageBox.x));
  const y = Math.ceil(Math.max(containerBox.y + 8, messageBox.y));
  const right = Math.floor(Math.min(
    containerBox.x + containerBox.width - 24,
    messageBox.x + messageBox.width
  ));
  const bottom = Math.floor(Math.min(
    containerBox.y + containerBox.height - 8,
    messageBox.y + messageBox.height,
    y + 180
  ));
  if (right - x < 80 || bottom - y < 16) {
    throw new Error(`Message ${messageId} has no substantial visible paint area`);
  }
  return page.screenshot({
    animations: "disabled",
    clip: { x, y, width: right - x, height: bottom - y },
    scale: "css",
  });
}

function expectPaintPreserved(before: Buffer, after: Buffer) {
  // PNG size is a direct output of the browser's raster pipeline. The same message can change a
  // few antialiased pixels when its row switches from a sender-leading row to a continuation, but
  // a blank compositing layer collapses this text-rich crop to a tiny, near-uniform PNG.
  expect(after.length).toBeGreaterThanOrEqual(Math.floor(before.length * 0.95));
  expect(after.length).toBeLessThanOrEqual(Math.ceil(before.length * 1.05));
}

async function wheelToHistoryThreshold(page: Page) {
  const bounds = await stream(page).boundingBox();
  if (!bounds) throw new Error("Missing message stream bounds");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  let scrollTop = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await page.mouse.wheel(0, -360);
    await page.waitForTimeout(30);
    scrollTop = await stream(page).evaluate(element => (element as HTMLElement).scrollTop);
    if (scrollTop <= 96) return;
  }
  throw new Error(`Wheel input did not reach the history threshold (scrollTop=${String(scrollTop)})`);
}

test.describe("automatic older-message pagination", () => {
  test("prefetches before reaching the top and keeps filling after a short page", async ({ page }) => {
    const calls: string[] = [];
    await setupDeterministicMocks(page, { messagesMap: { "101": messagePage(1001, 64, true, "1001") } });
    await page.route("**/api/weibo/messages*", async route => {
      const cursor = new URL(route.request().url()).searchParams.get("maxMid");
      if (!cursor || cursor === "0") return route.fallback();
      calls.push(cursor);
      const data = cursor === "1001" ? messagePage(1000, 1, true, "1000") : messagePage(936, 64, false, null);
      await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...data } });
    });
    await page.goto("/");
    await expect(page.getByTestId("message-1064")).toBeAttached();
    await expect(page.getByTestId("load-history")).toHaveCount(0);
    await stream(page).evaluate(el => {
      el.scrollTop = el.clientHeight / 2;
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -20 }));
    });
    await expect(page.getByTestId("message-936")).toBeAttached();
    expect(calls).toEqual(["1001", "1000"]);
  });

  test("one wheel followed by its scroll cannot request a fifth filtered page", async ({ page }) => {
    const calls: string[] = [];
    await setupDeterministicMocks(page, { messagesMap: { "101": messagePage(1001, 60, true, "1001") } });
    await page.route("**/api/weibo/messages*", async route => {
      const cursor = new URL(route.request().url()).searchParams.get("maxMid");
      if (!cursor || cursor === "0") return route.fallback();
      calls.push(cursor);
      if (calls.length === 1) await new Promise(resolve => setTimeout(resolve, 200));
      await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
        ...messagePage(0, 0, true, String(Number(cursor) - 1)) } });
    });
    await page.goto("/");
    await expect(page.getByTestId("message-1060")).toBeAttached();
    await stream(page).evaluate(el => {
      el.scrollTop = 110;
      el.addEventListener("scroll", event => event.stopImmediatePropagation(), { capture: true, once: true });
    });
    await stream(page).evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await stream(page).hover();
    await page.mouse.wheel(0, -180);
    await expect.poll(() => calls.length).toBeGreaterThanOrEqual(4);
    await page.waitForTimeout(200);
    expect(calls).toEqual(["1001", "1000", "999", "998"]);
  });

  test("level 8 captures a long frame stall separately from missing rows and stops at info", async ({ page }) => {
    await setupDeterministicMocks(page, { messagesMap: { "101": messagePage(1001, 28, false, null) } });
    await page.goto("/");
    await expect(page.getByTestId("message-1028")).toBeAttached();
    const panel = page.getByTestId("history-scroll-diagnostics");
    await expect(panel).toHaveCount(0);
    await page.keyboard.press("Control+Shift+d");
    await expect(panel).toContainText("8 级");
    await panel.getByRole("button", { name: "隐藏" }).click();
    await stream(page).evaluate(async el => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
      await new Promise(resolve => setTimeout(resolve, 200));
      // Inject a known main-thread pause. This checks the recorder, not WebKit pixel output.
      const until = performance.now() + 1050;
      while (performance.now() < until) { /* simulate a long task */ }
      await new Promise(requestAnimationFrame);
    });
    await page.keyboard.press("Control+Shift+d");
    await panel.getByRole("button", { name: "停止记录" }).click();
    await expect(panel).toContainText("info");
    const snapshot = async () => {
      await panel.getByRole("button", { name: "生成并复制快照" }).click();
      return panel.getByRole("textbox").inputValue();
    };
    const raw = await snapshot();
    const { entries } = JSON.parse(raw) as { entries: { event: string; details?: Record<string, number> }[] };
    const gap = entries.find(e => e.event === "frame-gap" && (e.details?.gapMs ?? 0) >= 1000);
    expect(gap?.details?.visible).toBeGreaterThan(0);
    expect(gap?.details?.emptyMs).toBe(0);
    expect(raw).not.toContain("历史消息 1028");
    await stream(page).evaluate(el => el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 })));
    expect(JSON.parse(await snapshot()).entries).toEqual(entries);
    await page.reload();
    await expect(page.getByTestId("message-1028")).toBeAttached();
    await expect(panel).toHaveCount(0);
  });

  test("shows the opening unread divider only once its page has loaded", async ({ page }) => {
    await setupDeterministicMocks(page, {
      contactsResponse: {
        ...SYNTHETIC_CONTACTS_RESPONSE,
        contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact =>
          contact.user.id === "101" ? { ...contact, unread_count: 25 } : contact
        ),
      },
      messagesMap: { "101": messagePage(101, 20, true, "101") },
      historyMessagesMap: { "101": messagePage(81, 20, false, null) },
    });
    await page.goto("/");
    await expect(page.getByTestId("message-101")).toBeInViewport();
    await expect(page.locator("#unread-divider")).toHaveCount(0);
    await expect(page.getByText(/向上加载以查找未读起点/)).toBeVisible();
    await scrollIntoHistoryThreshold(page);
    await expect(page.locator("#unread-divider + [data-message-kind]")).toHaveAttribute("data-testid", "message-96");
  });

  test("automatically reveals older loaded rows without a paging button", async ({ page }) => {
    await setupDeterministicMocks(page, {
      contactsResponse: {
        ...SYNTHETIC_CONTACTS_RESPONSE,
        contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact => ({ ...contact, unread_count: 0 })),
      },
      messagesMap: { "101": messagePage(1, 260, false, null) },
    });
    await page.goto("/");
    await expect(page.getByTestId("message-260")).toBeAttached();
    await expect(page.getByTestId("show-older-window")).toHaveCount(0);
    await expect(page.getByText("已到达最早历史消息起点")).toHaveCount(0);
    await scrollIntoHistoryThreshold(page);
    await expect(page.getByText("已到达最早历史消息起点")).toBeAttached();
  });

  test("keeps an unverified direct conversation header distinct from a verified account", async ({ page }) => {
    await setupDeterministicMocks(page, {
      contactsResponse: {
        ...SYNTHETIC_CONTACTS_RESPONSE,
        contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact =>
          contact.user.id === "303" ? { ...contact, user: { ...contact.user, verified: false } } : contact
        ),
      },
    });
    await page.goto("/");
    await page.getByTestId("conversation-dm-303").click();
    const header = page.getByTestId("message-pane").locator("header");
    await expect(header.getByRole("heading", { name: "用户小明" })).toBeVisible();
    await expect(header).not.toContainText("认证");
  });

  test("does not let a deferred initial-bottom target overwrite the first upward history intent", async ({ page }) => {
    const initial = messagePage(1001, 15, true, "1001");
    for (const message of initial.messages) {
      message.text = Array.from({ length: 8 }, (_, line) => `消息 ${message.id} 第 ${String(line + 1)} 行`).join("\n");
      message.content = message.text;
    }
    const older = messagePage(984, 17, false, null);
    const contactsResponse = {
      ...SYNTHETIC_CONTACTS_RESPONSE,
      contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact =>
        contact.user.id === "101" ? { ...contact, unread_count: 0 } : contact
      ),
    };
    let historyRequests = 0;
    let releaseHistory: () => void = () => {};
    const historyReleased = new Promise<void>((resolve) => { releaseHistory = resolve; });

    await page.addInitScript(() => {
      window.sessionStorage.setItem("weibo-im:history-scroll-diagnostic", "1");
    });
    await setupDeterministicMocks(page, {
      contactsResponse,
      messagesMap: { "101": initial },
    });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      await historyReleased;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...older }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("message-1015")).toBeVisible();
    // Let the initial requestAnimationFrame run. On the reported native path it queued a bottom
    // target but did not execute it because setWindowEnd was already at the same message.
    await page.waitForTimeout(50);
    await stream(page).evaluate((element) => {
      (element as HTMLElement).scrollTop = 0;
      element.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -5760,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      }));
    });
    await expect.poll(() => historyRequests).toBe(1);
    const before = await anchorOffset(page, "1001");
    releaseHistory();
    await expect(page.getByTestId("message-984")).toBeAttached();
    await page.waitForTimeout(500);

    expect(Math.abs((await anchorOffset(page, "1001")) - before)).toBeLessThan(3);
    await expect.poll(async () => stream(page).evaluate((element) => {
      const container = element as HTMLElement;
      return container.scrollHeight - container.scrollTop - container.clientHeight;
    })).toBeGreaterThan(100);

    await page.getByRole("button", { name: "生成并复制快照" }).click();
    const rawExport = await page.getByRole("textbox", { name: "历史滚动诊断只读快照" }).inputValue();
    const exported = JSON.parse(rawExport) as {
      entries: Array<{
        sequence: number;
        event: string;
        details?: Record<string, string | number | boolean | null>;
      }>;
    };
    const wheelSequence = exported.entries.find(entry => entry.event === "wheel")?.sequence ?? 0;
    const initialBottomWrites = exported.entries.filter(entry =>
      entry.event === "scroll-write" && entry.details?.reason === "initial-bottom"
    );
    expect(initialBottomWrites).toHaveLength(1);
    expect(initialBottomWrites[0].details?.behavior).toBe("auto");
    expect(initialBottomWrites[0].sequence).toBeLessThan(wheelSequence);
    expect(exported.entries.some(entry =>
      entry.event === "scroll-intent-advanced" && entry.details?.reason === "wheel-up"
    )).toBe(true);
  });

  test("exports ordered privacy-safe diagnostics for the cold-start history race", async ({ page }) => {
    const initial = messagePage(1001, 15, true, "1001");
    for (const message of initial.messages) {
      message.text = Array.from({ length: 8 }, (_, line) => `敏感正文 ${message.id} 第 ${String(line + 1)} 行`).join("\n");
      message.content = message.text;
    }
    const older = messagePage(984, 17, false, null);
    let historyRequests = 0;
    let releaseHistory: () => void = () => {};
    const historyReleased = new Promise<void>((resolve) => { releaseHistory = resolve; });

    await page.addInitScript(() => {
      window.sessionStorage.setItem("weibo-im:history-scroll-diagnostic", "1");
    });
    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      await historyReleased;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...older }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("history-scroll-diagnostics")).toBeVisible();
    await expect(page.getByTestId("message-1015")).toBeVisible();
    await wheelToHistoryThreshold(page);
    await expect.poll(() => historyRequests).toBe(1);
    releaseHistory();
    await expect(page.getByTestId("message-984")).toBeAttached();

    await page.getByRole("button", { name: "生成并复制快照" }).click();
    const rawExport = await page.getByRole("textbox", { name: "历史滚动诊断只读快照" }).inputValue();
    const exported = JSON.parse(rawExport) as {
      schema: string;
      entries: Array<{ sequence: number; event: string }>;
    };
    expect(exported.schema).toBe("history-scroll-v1");
    expect(exported.entries.map(entry => entry.sequence)).toEqual(
      Array.from({ length: exported.entries.length }, (_, index) => index + 1)
    );
    const events = exported.entries.map(entry => entry.event);
    expect(events).toContain("initial-position-scheduled");
    expect(events).toContain("initial-position-apply");
    expect(events).toContain("history-request");
    expect(events).toContain("history-compensation-before");
    expect(events).toContain("history-compensation-after");
    expect(events.indexOf("initial-position-apply")).toBeLessThan(events.indexOf("history-request"));
    expect(events.indexOf("history-request")).toBeLessThan(events.indexOf("history-compensation-before"));
    expect(rawExport).not.toContain("敏感正文");
    expect(rawExport).not.toContain("test-account");
    expect(rawExport.toLowerCase()).not.toContain("cookie");
  });

  test("loads from an elastic WKWebView top when wheel continues without another scroll position", async ({ page }) => {
    const initial = messagePage(1001, 64, true, "1001");
    const older = messagePage(937, 64, false, null);
    let historyRequests = 0;

    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...older }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("message-1064")).toBeVisible();
    await stream(page).evaluate((element) => {
      const container = element as HTMLElement;
      container.scrollTop = 160;
      container.dispatchEvent(new Event("scroll"));
    });
    await page.waitForTimeout(0);

    await stream(page).evaluate((element) => {
      const container = element as HTMLElement;
      // WKWebView can clamp elastic overscroll at zero: wheel events keep arriving, but there is
      // no second observable scrollTop change for a scroll-only trigger to consume.
      container.addEventListener("scroll", event => event.stopImmediatePropagation(), {
        capture: true,
        once: true,
      });
      container.scrollTop = 0;
      container.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -120,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      }));
    });

    await expect.poll(() => historyRequests).toBe(1);
    await expect(page.getByTestId("message-937")).toBeAttached();
  });

  test("keeps two prepends painted while browser anchoring is disabled", async ({ page }) => {
    const initial = messagePage(1001, 15, true, "1001");
    for (const message of initial.messages) {
      message.text = Array.from({ length: 8 }, (_, line) => `消息 ${message.id} 第 ${String(line + 1)} 行`).join("\n");
      message.content = message.text;
    }
    const older = messagePage(984, 17, true, "984");
    const oldest = messagePage(967, 17, false, null);
    let historyRequests = 0;
    let releaseFirst: () => void = () => {};
    let releaseSecond: () => void = () => {};
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondReleased = new Promise<void>((resolve) => { releaseSecond = resolve; });

    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101") {
        await route.fallback();
        return;
      }
      const cursor = url.searchParams.get("maxMid");
      if (cursor !== "1001" && cursor !== "984") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      await (cursor === "1001" ? firstReleased : secondReleased);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          upstream: SYNTHETIC_UPSTREAM_OK,
          ...(cursor === "1001" ? older : oldest),
        }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("message-1015")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(stream(page)).toHaveCSS("overflow-anchor", "none");

    await scrollIntoHistoryThreshold(page);
    await expect.poll(() => historyRequests).toBe(1);
    const firstBefore = await paintedMessageScreenshot(page, "1001");
    releaseFirst();
    await expect(page.getByTestId("message-984")).toBeAttached();
    const firstAfter = await paintedMessageScreenshot(page, "1001");
    expectPaintPreserved(firstBefore, firstAfter);

    await scrollIntoHistoryThreshold(page);
    await expect.poll(() => historyRequests).toBe(2);
    const secondBefore = await paintedMessageScreenshot(page, "984");
    releaseSecond();
    await expect(page.getByTestId("message-967")).toBeAttached();
    const secondAfter = await paintedMessageScreenshot(page, "984");
    expectPaintPreserved(secondBefore, secondAfter);
  });

  test("reserves delayed media geometry through real wheel timing", async ({ page }) => {
    const initial = messagePage(1001, 15, true, "1001");
    for (const message of initial.messages) {
      message.text = Array.from({ length: 8 }, (_, line) => `消息 ${message.id} 第 ${String(line + 1)} 行`).join("\n");
      message.content = message.text;
    }
    const older = messagePage(984, 17, false, null);
    for (const message of older.messages.slice(0, 6)) {
      message.text = "分享图片";
      message.content = "分享图片";
      Object.assign(message, { imageUrl: `https://wx1.sinaimg.cn/large/history-delayed-${message.id}.jpg` });
    }

    let historyRequests = 0;
    let releaseImages: () => void = () => {};
    const imagesReleased = new Promise<void>((resolve) => { releaseImages = resolve; });

    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/avatar*", async (route, request) => {
      const target = new URL(request.url()).searchParams.get("url") ?? "";
      if (!target.includes("history-delayed-")) {
        await route.fallback();
        return;
      }
      await imagesReleased;
      await route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640"/>',
      });
    });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...older }),
      });
    });
    await page.goto("/");
    await expect(page.getByTestId("message-1015")).toBeVisible();
    // The fixture opens at its unread divider, matching the reported cold-start path rather than
    // forcing the stream to the latest edge before the wheel gesture begins.
    await expect.poll(async () => stream(page).evaluate(element =>
      (element as HTMLElement).scrollTop
    )).toBeGreaterThan(96);

    await wheelToHistoryThreshold(page);
    await expect.poll(() => historyRequests).toBe(1);
    await expect(page.getByTestId("message-984")).toBeAttached();
    // Keep the gesture moving after the response commits, as a native trackpad's inertial tail
    // would. Image cards must already own their final box before their pixels decode; otherwise a
    // post-paint scroll correction is needed and can trigger WKWebView's blank compositing state.
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(50);
    const beforeMediaDecode = await anchorOffset(page, "1001");
    const beforeImageBox = await page.locator('[data-slot="message-image"]').first().boundingBox();

    releaseImages();
    await expect.poll(async () => page.locator('[data-slot="message-image"] img').evaluateAll(images =>
      images.filter(image => (image as HTMLImageElement).src.includes("history-delayed-")).every(image =>
        (image as HTMLImageElement).naturalWidth > 0
      )
    )).toBe(true);
    await stream(page).evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const afterMediaDecode = await anchorOffset(page, "1001");
    const afterImageBox = await page.locator('[data-slot="message-image"]').first().boundingBox();

    expect(Math.abs(afterMediaDecode - beforeMediaDecode)).toBeLessThan(3);
    expect(beforeImageBox).not.toBeNull();
    expect(afterImageBox).not.toBeNull();
    expect(Math.abs((afterImageBox?.height ?? 0) - (beforeImageBox?.height ?? 0))).toBeLessThan(1);
    await expect.poll(async () => stream(page).evaluate((element) => {
      const container = element as HTMLElement;
      return container.scrollHeight - container.scrollTop - container.clientHeight;
    })).toBeGreaterThan(100);
  });

  test("loads once on upward threshold crossing, holds the visible anchor, and stops at the beginning", async ({ page }) => {
    const initial = messagePage(1001, 64, true, "1001");
    const older = messagePage(937, 64, false, null);
    let historyRequests = 0;

    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...older }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("message-1064")).toBeVisible();
    await scrollIntoHistoryThreshold(page);
    const before = await anchorOffset(page, "1001");

    await expect.poll(() => historyRequests).toBe(1);
    await expect(page.getByTestId("message-1000")).toBeVisible();
    const after = await anchorOffset(page, "1001");
    expect(Math.abs(after - before)).toBeLessThan(3);

    await stream(page).evaluate((element) => {
      (element as HTMLElement).dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => historyRequests).toBe(1);
    await expect(page.getByText("已到达最早历史消息起点")).toBeVisible();
  });

  test("does not hammer a failed top request and retries after the reader leaves and re-enters the threshold", async ({ page }) => {
    const initial = messagePage(1001, 64, true, "1001");
    let historyRequests = 0;

    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      historyRequests += 1;
      if (historyRequests === 1) {
        await route.fulfill({ status: 503, contentType: "application/json", body: "temporarily unavailable" });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...messagePage(937, 64, false, null) }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("message-1064")).toBeVisible();
    await scrollIntoHistoryThreshold(page);
    await expect(page.getByTestId("messages-error")).toBeVisible();
    expect(historyRequests).toBe(1);

    await stream(page).evaluate((element) => {
      (element as HTMLElement).dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => historyRequests).toBe(1);

    await stream(page).evaluate((element) => {
      const container = element as HTMLElement;
      container.scrollTop = 160;
      container.dispatchEvent(new Event("scroll"));
      container.scrollTop = 0;
      container.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => historyRequests).toBe(2);
    await expect(page.getByTestId("message-1000")).toBeVisible();
    await expect(page.getByTestId("messages-error")).toHaveCount(0);
  });

  test("drops a late automatic page after switching conversations", async ({ page }) => {
    const initial = messagePage(1001, 64, true, "1001");
    let releaseHistory: () => void = () => {};
    const historyReleased = new Promise<void>((resolve) => { releaseHistory = resolve; });

    await setupDeterministicMocks(page, { messagesMap: { "101": initial } });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      if (url.searchParams.get("id") !== "101" || url.searchParams.get("maxMid") !== "1001") {
        await route.fallback();
        return;
      }
      await historyReleased;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...messagePage(937, 1, false, null) }),
      });
    });

    await page.goto("/");
    await expect(page.getByTestId("message-1064")).toBeVisible();
    await scrollIntoHistoryThreshold(page);
    await page.getByTestId("conversation-group-202").click();
    await expect(page.getByTestId("message-2001")).toBeVisible();
    releaseHistory();

    await expect(page.getByTestId("message-pane")).toHaveAttribute("data-conversation-key", "group:202");
    await expect(page.getByTestId("message-937")).toHaveCount(0);
  });
});

// Regression: a fixed end id used to exclude every newly fetched row after 240 messages.
for (const viewport of [{ width: 1280, height: 800 }, { width: 960, height: 640 }, { width: 1680, height: 1000 }]) {
  test(`continues through 200 and 240 to 320 at ${viewport.width} without losing the reading anchor`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const initial = messagePage(1001, 20, true, "1001");
    // Ensure the initial page scrolls even at 1000px, so each viewport exercises
    // the same upward crossing and has enough content below the anchor to hold it.
    for (const message of initial.messages) {
      message.text += "\n第二行";
      message.content = message.text;
    }
    const requests: string[] = [];
    let releasePage: (() => void) | null = null;
    await setupDeterministicMocks(page, {
      contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE,
        contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact => ({ ...contact, unread_count: 0 })) },
      messagesMap: { "101": initial },
    });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      const url = new URL(request.url());
      const cursor = url.searchParams.get("maxMid");
      if (url.searchParams.get("id") !== "101" || !cursor || cursor === "0") return route.fallback();
      requests.push(cursor);
      await new Promise<void>(resolve => { releasePage = resolve; });
      const first = Number(cursor) - 20;
      const next = messagePage(first, 20, true, String(first));
      for (const message of next.messages) {
        message.text = (`深层历史 ${message.id}，长文本布局测试。\n`).repeat(8);
        message.content = message.text;
      }
      await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...next } });
    });
    await page.goto("/");
    await expect(page.getByTestId("message-1020")).toBeVisible();
    for (let step = 1; step <= 15; step++) {
      const anchor = String(1001 - (step - 1) * 20);
      await scrollIntoHistoryThreshold(page);
      await expect.poll(() => requests.length).toBe(step);
      const before = await anchorOffset(page, anchor);
      releasePage!();
      await expect(page.getByTestId(`message-${Number(anchor) - 20}`)).toBeAttached();
      expect(Math.abs(await anchorOffset(page, anchor) - before)).toBeLessThan(3);
      expect(await page.locator('[data-message-kind]').count()).toBeLessThanOrEqual(240);
    }
    await testInfo.attach("deep-history-320", { body: await page.screenshot(), contentType: "image/png" });
    expect(new Set(requests).size).toBe(15);
    await expect(page.getByTestId("message-701")).toBeAttached();
    await page.getByRole("button", { name: "回到最新", exact: true }).click();
    await expect(page.getByTestId("message-1020")).toBeInViewport();
    // Re-enter already loaded history from the latest window: do not fetch another page.
    await scrollIntoHistoryThreshold(page);
    await expect(page.getByTestId("message-701")).toBeAttached();
    expect(requests).toHaveLength(15);
  });

}

for (const navigation of ["unread", "search"] as const) {
  test(`preserves the new ${navigation} anchor when an older request finishes`, async ({ page }) => {
    let release: () => void = () => {};
    let requested = false;
    const ready = new Promise<void>(resolve => { release = resolve; });
    await setupDeterministicMocks(page, {
      contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE,
        contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact =>
          contact.user.id === "101" ? { ...contact, unread_count: 32 } : contact) },
      messagesMap: { "101": messagePage(1001, 64, true, "1001") },
    });
    await page.route("**/api/weibo/messages*", async (route, request) => {
      if (new URL(request.url()).searchParams.get("maxMid") !== "1001") return route.fallback();
      requested = true;
      await ready;
      await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
        ...messagePage(937, 64, false, null) } });
    });
    await page.goto("/");
    await expect(page.getByTestId("message-1064")).toBeVisible();
    await stream(page).evaluate(element => {
      element.scrollTop = 160;
      element.dispatchEvent(new Event("scroll"));
      element.scrollTop = 0;
      element.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => requested).toBe(true);
    const anchor = navigation === "unread" ? "1033" : "1032";
    if (navigation === "unread") {
      await page.getByRole("button", { name: /打开时有 32 条未读/ }).click();
    } else {
      await page.getByRole("button", { name: "搜索本会话消息", exact: true }).click();
      await page.getByRole("textbox", { name: "搜索本会话消息", exact: true }).fill("历史消息 1032");
      await expect(page.getByTestId("message-search-result")).toBeVisible();
      await page.getByTestId("message-search-result").click();
    }
    await expect(page.getByTestId(`message-${anchor}`)).toBeInViewport();
    const before = await anchorOffset(page, anchor);
    release();
    await expect(page.getByTestId("message-937")).toBeAttached();
    expect(Math.abs(await anchorOffset(page, anchor) - before)).toBeLessThan(3);
  });
}

test("a poll append cannot consume an in-flight history anchor", async ({ page }) => {
  await page.clock.install();
  let releaseHistory: () => void = () => {};
  let requested = false;
  const historyReady = new Promise<void>(resolve => { releaseHistory = resolve; });
  await setupDeterministicMocks(page, {
    contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE,
      contacts: SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact => ({ ...contact, unread_count: 0 })) },
    messagesMap: { "101": messagePage(1001, 64, true, "1001") },
    pollResponseMap: { "101": { accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101",
      newMessages: messagePage(1065, 1, false, null).messages } },
  });
  await page.route("**/api/weibo/messages*", async (route, request) => {
    if (new URL(request.url()).searchParams.get("maxMid") !== "1001") return route.fallback();
    requested = true;
    await historyReady;
    await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
      ...messagePage(937, 64, false, null) } });
  });
  await page.goto("/");
  await expect(page.getByTestId("message-1064")).toBeVisible();
  await scrollIntoHistoryThreshold(page);
  await expect.poll(() => requested).toBe(true);
  const before = await anchorOffset(page, "1001");
  await page.clock.runFor(4100);
  await expect(page.getByTestId("message-1065")).toBeAttached();
  expect(Math.abs(await anchorOffset(page, "1001") - before)).toBeLessThan(3);
  releaseHistory();
  await expect(page.getByTestId("message-937")).toBeAttached();
  expect(Math.abs(await anchorOffset(page, "1001") - before)).toBeLessThan(3);
});
