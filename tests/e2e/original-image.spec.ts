import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

test("the chat tries the original and the viewer retries, zooms and saves it", async ({ page }) => {
  const imageUrl = "https://upload.api.weibo.com/2/mss/msget?fid=12345&source=209678993";
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101",
    messages: [{ id: "9100", time: 1700000500, imageUrl, media_type: 1, sender_id: 9002 }],
    hasMore: false, nextCursor: null, upstream: SYNTHETIC_UPSTREAM_OK,
  } } });
  let originalRequests = 0;
  await page.route("**/api/message-image?*", async route => {
    const target = new URL(route.request().url()).searchParams.get("url");
    if (!target?.startsWith(imageUrl)) return route.fallback();
    const original = new URL(target).searchParams.get("imageType") === "origin";
    if (original && ++originalRequests <= 2) return route.fulfill({ status: 503, body: "" });
    const width = original ? 2400 : 320;
    await route.fulfill({ contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width / 2}"/>` });
  });
  let savedUrl: string | undefined;
  await page.route("**/api/file", async route => {
    savedUrl = route.request().postDataJSON().source.url;
    await route.fulfill({ json: { ok: true, file: { filename: "picture.png" } } });
  });
  await page.goto("/");
  const thumbnail = page.getByRole("img", { name: "消息图片", exact: true });
  await expect.poll(() => thumbnail.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(320);
  expect(originalRequests).toBe(1);
  await thumbnail.click();
  const viewer = page.getByRole("dialog", { name: "图片预览" });
  const photo = viewer.getByRole("img", { name: "图片预览" });
  await expect(viewer.getByText("原图加载失败，显示预览图")).toBeVisible();
  await expect.poll(() => photo.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(320);
  await viewer.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => photo.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(2400);
  const fitted = await photo.evaluate((im: HTMLImageElement) => im.clientWidth);
  await viewer.getByRole("button", { name: "放大 (+)", exact: true }).click();
  await expect.poll(() => photo.evaluate((im: HTMLImageElement) => im.clientWidth)).toBeGreaterThan(fitted * 1.2);
  expect(originalRequests).toBe(3);
  await viewer.getByRole("button", { name: "保存图片" }).click();
  await expect.poll(() => savedUrl).toBe(imageUrl + "&imageType=origin");
  await viewer.getByRole("button", { name: "关闭 (ESC)" }).click();
  await expect.poll(() => thumbnail.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(2400);
});
