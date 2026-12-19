import { expect, test } from "@playwright/test";
import { SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

test("loads legacy shared post pictures and keeps unreadable cards usable", async ({ page }) => {
  const url = "https://weibo.com/123456/example";
  const cover = "http://wx4.sinaimg.cn/thumbnail/cover.jpg";
  const legacyOnly = "http://wx4.sinaimg.cn/thumbnail/legacy.jpg";
  const missing = "http://wx4.sinaimg.cn/thumbnail/missing.jpg";
  await setupDeterministicMocks(page, {
    messagesMap: { "101": {
      ...SYNTHETIC_MESSAGES_GROUP_101,
      messages: [cover, legacyOnly, missing].map((thumbnail_pic, index) => ({
        ...SYNTHETIC_MESSAGES_GROUP_101.messages[index], content: url, text: url,
        url_objects: [{ url_ori: url, status: { thumbnail_pic, user: { screen_name: "Example author" } } }],
      })),
    } },
  });
  const fallbackRequests: string[] = [];
  await page.route("**/api/avatar*", async route => {
    const source = new URL(route.request().url()).searchParams.get("url") ?? "";
    if (source.includes("card_default")) fallbackRequests.push(source);
    if (source.includes("/missing.jpg") || source.includes("/thumb150/legacy.jpg") || source.includes("card_default")) {
      await route.fulfill({ status: 404, body: "" });
    } else {
      await route.fallback();
    }
  });
  await page.goto("/");
  const cards = page.locator('[data-slot="message-link-card"]');
  const picture = cards.first().getByAltText("缩略图");
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(picture).toHaveAttribute("src", "/api/avatar?url=" + encodeURIComponent("https://wx4.sinaimg.cn/thumb150/cover.jpg"));
  const legacyPicture = cards.nth(1).getByAltText("缩略图");
  await expect(legacyPicture).toHaveAttribute("src", "/api/avatar?url=" + encodeURIComponent(legacyOnly.replace("http:", "https:")));
  await expect.poll(() => legacyPicture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => fallbackRequests.length).toBe(1);
  await expect(cards.last().locator("img")).toHaveCount(0);
  await expect(cards.last()).toHaveAttribute("href", url);
});
