import { expect, test } from "@playwright/test";
import { SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const link = "https://example.test/reading";
const content = "Reading notes\n" + link;

test("copies the original body, selection and link, and opens the same URL as the anchor", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Clipboard permissions use the Chromium harness.");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await context.route(link, route => route.fulfill({ body: "Reading" }));
  const fixture = SYNTHETIC_MESSAGES_GROUP_101;
  const message = { ...fixture.messages[0], type: 777, sub_type: 888, id: "1004", mid: "1004", content, text: content };
  await setupDeterministicMocks(page, { messagesMap: { "101": { ...fixture, messages: [message] } } });
  await page.goto("/");
  const row = page.getByTestId("message-1004");
  const bubble = row.locator('[data-slot="message-bubble"]');
  const menu = page.getByRole("menu", { name: "消息操作" });
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await bubble.focus();
  await page.keyboard.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "复制消息文字" }).click();
  await expect.poll(clipboard).toBe(content);
  await expect(menu).toBeHidden();
  await expect(bubble).toBeFocused();

  const point = await bubble.locator("p").evaluate(el => {
    const range = document.createRange();
    range.setStart(el.firstChild!, 0);
    range.setEnd(el.firstChild!, 7);
    const rect = range.getBoundingClientRect();
    return { left: rect.left + 1, right: rect.right - 1, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(point.left, point.y);
  await page.mouse.down();
  await page.mouse.move(point.right, point.y, { steps: 8 });
  await page.mouse.up();
  await page.mouse.click((point.left + point.right) / 2, point.y, { button: "right" });
  await menu.getByRole("menuitem", { name: "复制所选文字" }).click();
  await expect.poll(clipboard).toBe("Reading");

  const anchor = row.getByRole("link").filter({ hasText: link });
  await anchor.click({ button: "right" });
  await expect(menu.getByText("复制所选文字")).toHaveCount(0);
  await menu.getByRole("menuitem", { name: "复制链接地址" }).click();
  await expect.poll(clipboard).toBe(link);
  await expect(anchor).toBeFocused();
  await page.keyboard.press("Shift+F10");
  const opened = context.waitForEvent("page");
  await menu.getByRole("menuitem", { name: "打开链接" }).click();
  await expect(await opened).toHaveURL(link);
  await expect(menu).toBeHidden();
  await expect(row.getByRole("button", { name: "引用回复" })).toBeAttached();
});

test("opens settings for the targeted group without reading it, and keeps the private row scoped", async ({ page }) => {
  const { getRecordedReads } = await setupDeterministicMocks(page);
  await page.route("**/api/weibo/banner-filter?*", route => route.fulfill({ json: {
    accountId: "test-account", id: new URL(route.request().url()).searchParams.get("id"), choices: [],
  } }));
  await page.goto("/");
  const group = page.getByTestId("conversation-group-202");
  const menu = page.getByRole("menu", { name: "会话操作" });
  await group.focus();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "群设置" });
  await expect(dialog).toContainText("河湾分享群");
  await expect(dialog.getByRole("tab", { name: "群通知" })).toBeVisible();
  await expect(menu).toBeHidden();
  await dialog.getByRole("radio", { name: "静音普通消息" }).check();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(group).toBeFocused();
  await group.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "群设置" }).click();
  await expect(dialog.getByRole("radio", { name: "静音普通消息" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(group).toBeFocused();
  expect(getRecordedReads().filter(read => read.id === "202")).toEqual([]);
  const dm = page.getByTestId("conversation-dm-303");
  await dm.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveCount(1);
  await menu.getByRole("menuitem", { name: "打开会话" }).click();
  await expect(page.getByTestId("message-3001")).toBeVisible();
  await expect(menu).toBeHidden();
});

test("preserves visible line breaks when copying a selection from the body through a card", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Clipboard permissions use the Chromium harness.");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const fixture = SYNTHETIC_MESSAGES_GROUP_101;
  const message = { ...fixture.messages[0], id: "4100", mid: "4100", content: "Reading notes", text: "Reading notes",
    url_objects: [{ url_ori: link, status: { user: { screen_name: "Example author" }, text: "Card summary" } }] };
  await setupDeterministicMocks(page, { messagesMap: { "101": { ...fixture, messages: [message] } } });
  await page.goto("/");
  const selected = await page.getByTestId("message-4100").evaluate(row => {
    const start = row.querySelector('[data-slot="message-text"]')!.firstChild!;
    const end = row.querySelector('[title="Card summary"]')!.firstChild!;
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.textContent!.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getClientRects()[0];
    return { text: selection.toString(), x: rect.left + 2, y: rect.top + rect.height / 2 };
  });
  expect(selected.text).toContain("\n");
  await page.mouse.click(selected.x, selected.y, { button: "right" });
  await page.getByRole("menuitem", { name: "复制所选文字" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selected.text);
});

test("keeps card menus at zoomed viewport edges and freezes the scrollable stream until dismissal", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  const fixture = SYNTHETIC_MESSAGES_GROUP_101;
  const cards = Array.from({ length: 32 }, (_, i) => ({
    ...fixture.messages[0], id: String(4000 + i), mid: String(4000 + i), time: 1700000000 + i,
    text: link, content: link, url_objects: [{ url_ori: link, status: { user: { screen_name: "Example author" } } }],
  }));
  await setupDeterministicMocks(page, { messagesMap: { "101": { ...fixture, messages: cards } } });
  await page.goto("/");
  await page.evaluate(() => { document.documentElement.style.zoom = "1.25"; });
  const card = page.locator('[data-slot="message-link-card"]').last();
  await card.scrollIntoViewIfNeeded();
  const menu = page.getByRole("menu", { name: "消息操作" });
  const log = page.getByRole("log").first();
  const scroll = () => log.evaluate(el => el.scrollTop);
  const start = await scroll();
  expect(start).toBeGreaterThan(100);
  await card.getByText("Example author").click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "打开链接" })).toBeVisible();
  const logBox = (await log.boundingBox())!;
  await page.mouse.move(logBox.x + 20, logBox.y + 30);
  await page.mouse.wheel(0, -250);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await scroll()).toBe(start);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await page.mouse.wheel(0, -250);
  await expect.poll(scroll).toBeLessThan(start);

  for (const [x, y] of [[4, 4], [956, 4], [4, 596], [956, 596]]) {
    await card.evaluate((el, point) => el.dispatchEvent(new MouseEvent("contextmenu", {
      clientX: point.x, clientY: point.y, bubbles: true, cancelable: true, button: 2,
    })), { x, y });
    await expect.poll(async () => {
      const box = await menu.boundingBox();
      if (!box) return false;
      const right = box.x + box.width, bottom = box.y + box.height;
      return box.x >= 0 && box.y >= 0 && right <= 960 && bottom <= 600 &&
        Math.max(0, box.x - x, x - right, box.y - y, y - bottom) <= 10;
    }).toBe(true);
    await page.mouse.click(480, 300);
    await expect(menu).toBeHidden();
  }
});
