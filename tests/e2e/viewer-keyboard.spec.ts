import { expect, test, type Page } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

async function openViewer(page: Page) {
  const messages = [1, 2, 3].map(n => ({
    id: String(9100 + n), time: 1700000500 + n, sender_id: 9002, media_type: 1,
    imageUrl: `https://example.invalid/photo-${n}.jpg`,
  }));
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101",
    messages, hasMore: false, nextCursor: null, upstream: SYNTHETIC_UPSTREAM_OK,
  } } });
  await page.goto("/");
  await page.getByRole("img", { name: "消息图片", exact: true }).nth(1).click();
  const viewer = page.getByRole("dialog", { name: "图片预览" });
  await expect(viewer.getByRole("button", { name: "使用系统应用打开原图" })).toBeFocused();
  await expect(viewer.getByText("2 / 3")).toBeVisible();
  return viewer;
}

test("viewer pages from initial focus, Tab and disappearing controls without wrapping", async ({ page }) => {
  const viewer = await openViewer(page);
  const counter = viewer.locator('[aria-live="polite"]');
  const photo = viewer.getByRole("img");
  const previous = viewer.getByRole("button", { name: "上一张" });
  const next = viewer.getByRole("button", { name: "下一张" });
  async function checkPhoto(n: number) {
    await expect(counter).toHaveText(`${n} / 3`);
    await expect(photo).toHaveAttribute("src", new RegExp(`photo-${n}\\.jpg`));
  }

  await page.keyboard.press("ArrowLeft");
  await checkPhoto(1);
  await page.keyboard.press("ArrowLeft");
  await checkPhoto(1);
  await page.keyboard.press("Tab");
  await expect(viewer.getByRole("button", { name: "关闭 (ESC)" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await checkPhoto(2);
  await previous.focus();
  await page.keyboard.press("Enter");
  await checkPhoto(1);
  await expect(previous).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await checkPhoto(2);
  await next.click();
  await checkPhoto(3);
  await expect(next).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await checkPhoto(3);
  await viewer.focus();
  await page.keyboard.press("ArrowLeft");
  await checkPhoto(2);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await checkPhoto(3);
});

test("viewer zooms and pans once per key in a small viewport", async ({ page }) => {
  const viewer = await openViewer(page);
  await page.setViewportSize({ width: 640, height: 420 });
  const photo = viewer.getByRole("img");
  await viewer.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
  });
  await expect(viewer.getByRole("button", { name: "保存图片" })).toBeInViewport();
  await expect(viewer).toHaveAccessibleDescription(/Shift/);
  await page.keyboard.press("ArrowUp");
  await expect(viewer.getByText("125%")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(viewer.getByText("100%")).toBeVisible();
  await page.keyboard.press("=");
  await expect(viewer.getByText("125%")).toBeVisible();
  await page.keyboard.press("-");
  await expect(viewer.getByText("100%")).toBeVisible();
  const position = () => photo.evaluate(el => {
    const { x, y } = el.getBoundingClientRect();
    return [x, y];
  });
  const [x, y] = await position();
  await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(position).toEqual([x + 40, y]);
  await page.keyboard.press("Shift+ArrowUp");
  await expect.poll(position).toEqual([x + 40, y + 40]);
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(position).toEqual([x, y + 40]);
  await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(position).toEqual([x, y]);
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("0");
  await expect.poll(position).toEqual([x, y]);
  await expect(viewer.getByText("2 / 3")).toBeVisible();
});

test("image menu owns its keys and Escape closes one layer at a time", async ({ page }) => {
  const viewer = await openViewer(page);
  await viewer.getByRole("img").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "图片操作" });
  await expect(menu).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.locator(":focus")).toHaveRole("menuitem");
  await page.keyboard.press("=");
  // Base UI treats Left as a close key for a menu nested inside a dialog.
  await page.keyboard.press("ArrowLeft");
  await expect(menu).toBeHidden();
  await expect(viewer.getByText("2 / 3")).toBeVisible();
  await expect(viewer.getByText("100%")).toBeVisible();
  await viewer.getByRole("img").click({ button: "right" });
  await expect(menu).toBeVisible();
  // Cover the frame between mounting the menu and transferring focus to it.
  await page.locator("body").dispatchEvent("keydown", { key: "ArrowLeft" });
  await viewer.dispatchEvent("keydown", { key: "Escape" });
  await expect(menu).toBeHidden();
  await expect(viewer.getByText("2 / 3")).toBeVisible();
  await viewer.getByRole("img").click({ button: "right" });
  await expect(menu).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(viewer.getByText("2 / 3")).toBeVisible();
  await expect(viewer.getByText("100%")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByText("3 / 3")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
});

test("viewer leaves modified, composing, consumed and nested control keys alone", async ({ page }) => {
  const viewer = await openViewer(page);
  // Dispatch locally so browser history and OS shortcuts cannot run.
  const unhandled = await viewer.evaluate(el => {
    const send = (target: Element, props: KeyboardEventInit = {}) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft", ...props }));
    const results = [
      send(el, { altKey: true }), send(el, { ctrlKey: true }), send(el, { metaKey: true }),
      send(el, { isComposing: true }), send(el, { key: "=", metaKey: true }),
    ];
    for (const html of ['<input>', '<textarea></textarea>', '<div contenteditable></div>', '<div role="dialog"><button></button></div>']) {
      const container = document.createElement("div");
      container.innerHTML = html;
      el.append(container);
      results.push(send(container.querySelector("button") ?? container.firstElementChild!));
      container.remove();
    }
    el.setAttribute("data-nested-dialog-open", "");
    results.push(send(document.body));
    el.removeAttribute("data-nested-dialog-open");
    el.addEventListener("keydown", event => event.preventDefault(), { once: true });
    send(el);
    return results;
  });
  expect(unhandled).not.toContain(false);
  await expect(viewer.getByText("2 / 3")).toBeVisible();
  await expect(viewer.getByText("100%")).toBeVisible();
});
