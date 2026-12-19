import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { normalizeMessage } from "@/server/weibo/normalize";
import { animationFixture, animationFormats } from "../fixtures/animated-image";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

test("pasting a rendered PNG only resolves an exact WebIM image source and reports an unreadable original", async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.goto("/");
  const composer = page.getByRole("form", { name: "撰写消息" });
  const editor = composer.getByRole("textbox");
  let requests = 0;
  let responseStatus = 403;
  await page.route("**/api/message-image?*fid%3D9988*", async route => {
    requests++;
    await route.fulfill({ status: responseStatus });
  });
  async function paste(src: string) {
    await editor.evaluate((element, address) => {
      const data = new DataTransfer();
      data.items.add(new File(["plain image"], "local.png", { type: "image/png" }));
      data.setData("text/html", '<img src="' + address + '">');
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, src);
  }
  for (const address of [
    "https://upload.api.weibo.com.invalid/2/mss/msget?fid=9988",
    "https://example@upload.api.weibo.com/2/mss/msget?fid=9988",
    "https://upload.api.weibo.com/2/mss/msget?fid=9988&amp;fid=9999",
  ]) {
    await paste(address);
    await composer.getByRole("button", { name: "移除 local.png" }).click();
  }
  expect(requests).toBe(0);
  await paste("https://upload.api.weibo.com/2/mss/msget?fid=9988");
  await expect(composer.getByRole("alert")).toContainText("无法读取微博原图");
  await expect(composer.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  expect(requests).toBe(1);
  responseStatus = 401;
  await paste("https://upload.api.weibo.com/2/mss/msget?fid=9988");
  await expect(composer.getByRole("alert")).toContainText("重新登录");
  responseStatus = 409;
  await paste("https://upload.api.weibo.com/2/mss/msget?fid=9988");
  await expect(composer.getByRole("alert")).toContainText("账号已切换");
});

test("a recalled preview releases the other visible image bubbles", async ({ page }) => {
  await page.clock.install();
  const group = { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101", upstream: SYNTHETIC_UPSTREAM_OK };
  const images = ["9200", "9201"].map((id, index) => ({
    id, time: 1700000000 + index, media_type: 1, fids: [id], sender_id: 9002,
  }));
  await setupDeterministicMocks(page, {
    messagesMap: { "101": { ...group, messages: images, hasMore: false, nextCursor: null } },
  });
  let recalled = false;
  await page.route("**/api/weibo/poll*", route => route.fulfill({ json: {
    ...group, newMessages: recalled ? [{ id: "9201", time: images[1].time, kind: "recalled",
      isRecalled: true, hasRecallArchive: false, recallNotice: "撤回了一条消息" }] : [],
  } }));
  await page.goto("/");
  await page.getByTestId("message-9201").getByRole("img", { name: "消息图片" }).click();
  const viewer = page.getByRole("dialog", { name: "图片预览" });
  await expect(viewer).toBeVisible();
  recalled = true;
  await page.clock.runFor(4100);
  await expect(viewer).toHaveCount(0);
  await expect(page.getByTestId("message-9200").getByRole("img", { name: "消息图片" })).toBeVisible();
});

for (const format of animationFormats) {
  test(`${format} animates in bubbles and previews and leaves the decode tree offscreen`, async ({ page }, testInfo) => {
    const messages = Array.from({ length: 32 }, (_, index) => normalizeMessage({ id: String(9200 + index),
      time: 1700000000 + index, sender_id: 9002, media_type: 15, text: "[动画表情]",
      pic_infos: [{ pid: `fixture${index}`, original_pic: `https://wx1.sinaimg.cn/large/fixture${index}.jpg` }],
    }));
    messages[31] = normalizeMessage({ id: "9231", time: 1700000031, sender_id: 9002, media_type: 9,
      url_objects: [{ url_ori: "https://t.cn/fixture", object: { object_type: "collection",
        object: { gif_name: "fixture", pic_ids: ["collectionFixture"] } } }],
    });
    await setupDeterministicMocks(page, { messagesMap: { "101": { ok: true, accountId: SYNTHETIC_ACCOUNT_ID,
      conversationKey: "group:101", messages, hasMore: false, nextCursor: null, upstream: SYNTHETIC_UPSTREAM_OK } } });
    const requested = new Set<string>();
    await page.route("**/api/message-image?*", async route => {
      requested.add(route.request().url());
      expect(new URL(route.request().url()).searchParams.get("accountId")).toBe(SYNTHETIC_ACCOUNT_ID);
      await route.fulfill({ contentType: "image/" + format, body: animationFixture(format) });
    });
    await page.goto("/");
    await page.getByTestId("message-9231").scrollIntoViewIfNeeded();
    const latest = page.getByTestId("message-9231").getByRole("img", { name: "消息图片" });
    await expect.poll(() => latest.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(64);
    const frameHashes = new Set<string>();
    for (let frame = 0; frame < 5; frame++) {
      frameHashes.add(createHash("sha256").update(await latest.screenshot({ animations: "allow" })).digest("hex"));
      await page.waitForTimeout(130);
    }
    expect(frameHashes.size).toBeGreaterThan(1);
    await latest.click();
    const viewer = page.getByRole("dialog", { name: "图片预览" });
    const preview = viewer.getByRole("img", { name: "图片预览" });
    await expect.poll(() => preview.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(64);
    await expect(page.getByRole("img", { name: "消息图片", exact: true })).toHaveCount(0);
    const previewHashes = new Set<string>();
    for (let frame = 0; frame < 5; frame++) {
      previewHashes.add(createHash("sha256").update(await preview.screenshot({ animations: "allow" })).digest("hex"));
      await page.waitForTimeout(130);
    }
    expect(previewHashes.size).toBeGreaterThan(1);
    await viewer.getByRole("button", { name: "关闭 (ESC)" }).click();
    await expect(viewer).toHaveCount(0);

    const before = { rows: await page.locator('[data-slot="message-image"]').count(),
      attachedImages: await page.getByRole("img", { name: "消息图片", exact: true }).count(), requests: requested.size };
    const report = testInfo.outputPath("viewport-resources.json");
    await writeFile(report, JSON.stringify({ ...before, bubbleFrameHashes: [...frameHashes], previewFrameHashes: [...previewHashes] }, null, 2));
    await testInfo.attach("viewport-resources.json", { contentType: "application/json", path: report });
    // Each mounted image can keep an animated decoder alive even when CSS clips it.
    expect(before.rows).toBe(32);
    expect(before.attachedImages).toBeLessThan(12);
    expect(before.requests).toBeLessThan(12);
    await page.getByTestId("message-9200").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("message-9200").getByRole("img", { name: "消息图片" })).toBeVisible();
    await expect(latest).toHaveCount(0);
    await page.getByTestId("message-9231").scrollIntoViewIfNeeded();
    await expect(latest).toBeVisible();
  });

  test(`${format} uploads original bytes from both the file picker and a rich image paste`, async ({ page }) => {
    const bytes = animationFixture(format);
    await setupDeterministicMocks(page, { messagesMap: { "101": {
      ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101",
      messages: [{ id: "9901", time: 1700000000, media_type: 1, fids: ["9901"], sender_id: 9002 }],
      hasMore: false, nextCursor: null, upstream: SYNTHETIC_UPSTREAM_OK,
    } } });
    // Exercise representation negotiation without overwriting the user's system clipboard.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: {
        write: async ([item]: ClipboardItem[]) => {
          if (!navigator.userActivation.isActive) throw new Error("Clipboard write requires a user gesture");
          document.documentElement.dataset.copiedHtml = await (await item.getType("text/html")).text();
        },
      } });
    });
    await page.route("**/api/message-image?*", async route => {
      // A six-second download outlives transient activation. Read it before the final click.
      if (format === "gif" && route.request().resourceType() === "fetch") {
        await new Promise(resolve => setTimeout(resolve, 6000));
      }
      await route.fulfill({ contentType: "image/" + format, body: bytes });
    });
    const uploads: Buffer[] = [];
    await page.route("**/api/weibo/send", async route => {
      const request = route.request();
      const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
        headers: { "Content-Type": request.headers()["content-type"] },
      }).formData();
      expect(form.get("kind")).toBe("image");
      const file = form.get("file") as File;
      uploads.push(Buffer.from(await file.arrayBuffer()));
      await route.fulfill({ json: { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101" } });
    });
    await page.goto("/");
    const composer = page.getByRole("form", { name: "撰写消息" });
    await composer.locator("input[accept]").setInputFiles({ name: "local." + format, mimeType: "image/" + format, buffer: bytes });
    await composer.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => uploads.length).toBe(1);
    await page.getByRole("img", { name: "消息图片", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "复制图片" }).click();
    await expect(page.getByRole("status").filter({ hasText: "图片已复制" })).toBeVisible();
    const editor = composer.getByRole("textbox");
    await editor.evaluate(element => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/html", document.documentElement.dataset.copiedHtml!);
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await composer.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => uploads.length).toBe(2);
    // The route records bytes before the editor receives the response and clears the draft.
    await expect(composer.getByRole("listitem")).toHaveCount(0);
    await expect(editor).toBeEditable();
    // Chromium's native Copy image supplies a rendered PNG alongside the WebIM source in HTML.
    let originalRequests = 0;
    await page.route("**/api/message-image?*fid%3D9988*", async route => {
      const query = new URL(route.request().url()).searchParams;
      expect(query.get("accountId")).toBe(SYNTHETIC_ACCOUNT_ID);
      const origin = new URL(query.get("url")!);
      expect(origin.searchParams.get("imageType")).toBe("origin");
      expect(origin.searchParams.has("untrusted")).toBe(false);
      originalRequests++;
      await route.fulfill({ contentType: "application/octet-stream", body: bytes });
    });
    await editor.evaluate(element => {
      const data = new DataTransfer();
      data.items.add(new File(["rendered pixels"], "image.png", { type: "image/png" }));
      data.setData("text/html", '<img src="https://upload.api.weibo.com/2/mss/msget?fid=9988&amp;untrusted=discard">');
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(composer.getByRole("button", { name: "移除 image." + format })).toBeVisible();
    await composer.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => uploads.length).toBe(3);
    expect(originalRequests).toBe(1);
    expect(uploads).toEqual([bytes, bytes, bytes]);
  });
}
