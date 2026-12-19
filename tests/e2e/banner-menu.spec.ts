import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";

test("keeps the banner menu at the pointer inside each viewport edge and dismisses outside or on Escape", async ({ page }) => {
  const packet = {
    ...SYNTHETIC_MESSAGES_GROUP_101.messages[0], id: "1004", mid: "1004", time: 1700000110,
    content: "发出红包消息，请在手机上查看", type: 321, sub_type: 101, media_type: 13,
    is_redenvelope: 1, recall_status: 1, kind: "system-notice",
    banner: { key: "number:321/101", kind: "number", code: "321/101", label: "未识别横幅" },
  };
  await setupDeterministicMocks(page, { messagesMap: {
    "101": { ...SYNTHETIC_MESSAGES_GROUP_101, messages: [packet] },
  } });
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto("/");
  const row = page.getByTestId("message-1004");
  const menu = page.getByRole("menu", { name: "横幅操作" });
  await row.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "复制消息文字" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "在本群隐藏这种横幅…" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect.poll(() => row.evaluate(el => document.activeElement?.contains(el))).toBe(true);

  const selected = await row.getByText(packet.content, { exact: true }).evaluate(el => {
    const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 4);
    const { left, right, top, height } = range.getBoundingClientRect();
    return { left, right, y: top + height / 2 };
  });
  await page.mouse.move(selected.left + 1, selected.y);
  await page.mouse.down();
  await page.mouse.move(selected.right - 1, selected.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(packet.content.slice(0, 4));
  await page.mouse.click((selected.left + selected.right) / 2, selected.y, { button: "right" });
  await expect(menu.getByRole("menuitem", { name: "复制所选文字" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Most banner rows physically sit in the middle pane. Supply edge coordinates to the same
  // trigger to exercise placement at window positions that the normal layout cannot occupy.
  for (const [x, y] of [[2, 2], [898, 2], [2, 598], [898, 598]]) {
    await row.evaluate((el, point) => el.dispatchEvent(new MouseEvent("contextmenu", {
      clientX: point.x, clientY: point.y, button: 2, bubbles: true, cancelable: true,
    })), { x, y });
    await expect(menu).toBeVisible();
    await expect.poll(async () => {
      const rect = await menu.boundingBox();
      if (!rect) return false;
      const right = rect.x + rect.width, bottom = rect.y + rect.height;
      return rect.x >= 0 && rect.y >= 0 && right <= 900 && bottom <= 600 &&
        Math.max(0, rect.x - x, x - right, rect.y - y, y - bottom) <= 8;
    }).toBe(true);
    await page.mouse.click(450, 300);
    await expect(menu).toBeHidden();
  }
});
