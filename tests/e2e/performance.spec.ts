import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

const MESSAGE_COUNT = 10_000;
const MAX_MOUNTED_MESSAGE_ROWS = 240;

function longHistory() {
  return Array.from({ length: MESSAGE_COUNT }, (_, index) => {
    const sequence = index + 1;
    const text = sequence === 43
      ? "rare-history-needle"
      : `common performance message ${sequence}`;
    return {
      id: String(1_000_000 + sequence),
      mid: String(1_000_000 + sequence),
      text,
      content: text,
      imageUrl: sequence % 25 === 0
        ? `https://wx1.sinaimg.cn/large/performance-${sequence}.jpg`
        : undefined,
      time: 1_700_000_000 + sequence,
      sender_id: String(9_000 + (sequence % 3)),
      from_uid: String(9_000 + (sequence % 3)),
      sender_screen_name: `成员${sequence % 3}`,
      isSelf: false,
    };
  });
}

test("PERF-01: 10k loaded messages keep DOM, search results, and images bounded", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    const metrics = { longTasks: [] as number[] };
    (window as unknown as { __weiboPerformanceMetrics: typeof metrics }).__weiboPerformanceMetrics = metrics;
    if (typeof PerformanceObserver !== "undefined") {
      try {
        new PerformanceObserver((entries) => {
          for (const entry of entries.getEntries()) metrics.longTasks.push(entry.duration);
        }).observe({ entryTypes: ["longtask"] });
      } catch {
        // WebKit does not expose the long-task entry type; structural budgets still run there.
      }
    }
  });

  const messages = longHistory();
  let imageRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/avatar?")) imageRequests += 1;
  });
  await setupDeterministicMocks(page, {
    messagesMap: {
      "101": {
        ok: true,
        accountId: SYNTHETIC_ACCOUNT_ID,
        conversationKey: "group:101",
        messages,
        hasMore: false,
        nextCursor: null,
        upstream: SYNTHETIC_UPSTREAM_OK,
      },
    },
  });

  const navigationStartedAt = Date.now();
  await page.goto("/");
  await expect(page.getByTestId(`message-${String(1_000_000 + MESSAGE_COUNT)}`)).toBeVisible({
    timeout: 20_000,
  });
  const navigationMs = Date.now() - navigationStartedAt;

  const messageRows = page.locator("[data-message-kind]");
  await expect(messageRows).toHaveCount(MAX_MOUNTED_MESSAGE_ROWS);
  await expect(messageRows.first()).toHaveAttribute("data-testid", "message-1009761");
  await expect(messageRows.last()).toHaveAttribute("data-testid", "message-1010000");

  await page.getByTestId("message-search-toggle").click();
  const searchInput = page.getByTestId("message-search-input");
  await searchInput.fill("common");
  await expect(page.getByTestId("message-search-result")).toHaveCount(100);
  await expect(page.getByTestId("message-search-results-limited")).toBeVisible();

  const rareSearchStartedAt = Date.now();
  await searchInput.fill("rare-history-needle");
  await expect(page.getByTestId("message-search-result")).toHaveCount(1);
  const rareSearchMs = Date.now() - rareSearchStartedAt;
  await page.getByTestId("message-search-result").click();
  await expect(page.getByTestId("message-1000043")).toBeVisible();
  expect(await messageRows.count()).toBeLessThanOrEqual(MAX_MOUNTED_MESSAGE_ROWS);

  // Four hundred image records were loaded into the controller. Only the bounded/lazy display
  // window may reach the proxy; this catches a future regression to eager off-screen decoding.
  expect(imageRequests).toBeLessThan(50);

  const browserMetrics = await page.evaluate(() =>
    (window as unknown as { __weiboPerformanceMetrics: { longTasks: number[] } })
      .__weiboPerformanceMetrics
  );
  const metrics = {
    messageCount: MESSAGE_COUNT,
    mountedRows: await messageRows.count(),
    imageRequests,
    navigationMs,
    rareSearchMs,
    longTasksMs: browserMetrics.longTasks.map((duration) => Number(duration.toFixed(2))),
  };
  await testInfo.attach("performance-metrics.json", {
    body: JSON.stringify(metrics, null, 2),
    contentType: "application/json",
  });
  console.info(`PERF_METRICS ${JSON.stringify(metrics)}`);

  // Generous CI guardrails catch an accidental synchronous multi-second regression; the report
  // records actual timings so hardware-specific product budgets can be calibrated separately.
  expect(navigationMs).toBeLessThan(10_000);
  expect(rareSearchMs).toBeLessThan(2_000);
});
