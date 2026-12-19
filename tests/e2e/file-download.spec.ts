import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

const attachmentUrl =
  "https://upload.api.weibo.com/2/mss/msget?fid=synthetic_file_fid&source=209678993";

const FILE_MESSAGES = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:101",
  messages: [
    {
      id: "9201",
      mid: "9201",
      type: 321,
      text: "文件消息",
      content: "文件消息",
      media_type: 5,
      fids: ["synthetic_file_fid"],
      time: 1700000600,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "群主甲",
      recall_status: 0,
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: false,
  nextCursor: null,
};

for (const video of [false, true]) {
  test(`desktop ${video ? "video" : "file"} offers a fresh destination after cancel and failure`, async ({ page }) => {
    const original = FILE_MESSAGES.messages[0];
    const message = video ? { ...original, media_type: 10, fids: ["70016"] } : original;
    await setupDeterministicMocks(page, { messagesMap: {
      "101": { ...FILE_MESSAGES, messages: [message] },
    } });
    await page.route("**/api/video?*", route => route.fulfill({ status: 204 }));
    const actions: string[] = [];
    const saved = {
      file: { filename: "chosen.mp4", byteLength: 7, selected: true }, download: { status: "saved" },
    };
    await page.route("**/api/file*", async (route, request) => {
      if (request.method() === "GET") {
        return route.fulfill({ json: actions.length >= 3 ? saved : { file: video ? null : { filename: "source.txt" } } });
      }
      const body = request.postDataJSON();
      actions.push(body.action);
      if (body.action === "reveal") return route.fulfill({ json: saved });
      expect(body.suggestedName).toBe(video ? "video.mp4" : "source.txt");
      if (actions.length === 1) return route.fulfill({ json: { download: { status: "cancelled" } } });
      if (actions.length === 2) return route.fulfill({ status: 409, json: { error: { code: "FILE_TARGET_CHANGED" } } });
      return route.fulfill({ json: saved });
    });
    await page.goto("/");
    if (video) await page.getByTitle("\u64ad\u653e\u89c6\u9891").click();
    else await expect(page.locator('[data-slot="message-file"]')).toContainText("source.txt");
    await page.evaluate(() => Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {} }) && undefined);
    const button = video ? page.getByTitle("\u4e0b\u8f7d\u89c6\u9891") : page.locator('[data-slot="message-file-download"]');
    await expect(button).toBeEnabled();
    expect(actions).toEqual([]);
    await button.click();
    await expect.poll(() => actions.length).toBe(1);
    await expect(button).toBeEnabled();
    await button.click();
    await expect(page.getByText("\u4fdd\u5b58\u4f4d\u7f6e\u6216\u6587\u4ef6\u5df2\u53d8\u5316\uff0c\u8bf7\u91cd\u65b0\u9009\u62e9")).toBeVisible();
    await button.click();
    if (video) await page.getByTitle("\u5728\u6587\u4ef6\u7ba1\u7406\u5668\u4e2d\u663e\u793a chosen.mp4").click();
    else {
      const chip = page.locator('[data-slot="message-file"]');
      await expect(chip).toContainText("chosen.mp4");
      await expect(chip).toContainText("\u5df2\u4fdd\u5b58 \u00b7 7 B");
      await button.click();
    }
    await expect.poll(() => actions).toEqual(["saveAs", "saveAs", "saveAs", "reveal"]);
  });

  test(`${video ? "video" : "file"} keeps a pending download across remounts and allows retry`, async ({ page }) => {
    const original = FILE_MESSAGES.messages[0];
    const message = video ? { ...original, media_type: 10, fids: ["70016"] } : original;
    await setupDeterministicMocks(page, { messagesMap: {
      "101": { ...FILE_MESSAGES, messages: [message] },
      "202": { ...FILE_MESSAGES, conversationKey: "group:202" },
    } });
    await page.route("**/api/video?*", route => route.fulfill({ status: 204 }));
    const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const actions: string[] = [];
    await page.route("**/api/file*", async (route, request) => {
      if (request.method() !== "POST") {
        await route.fulfill({ json: { file: { filename: "pending.txt", byteLength: 12 }, download: null } });
        return;
      }
      const index = actions.push(request.postDataJSON().action) - 1;
      await attempts[index]?.promise;
      if (index === 0) {
        await route.fulfill({ status: 502, json: { error: { message: "Source unavailable" } } });
      } else {
        await route.fulfill({ json: { file: { filename: "saved.txt", byteLength: 12 }, download: { status: "saved" } } });
      }
    });
    await page.goto("/");
    const openPlayer = page.getByTitle("播放视频");
    const file = page.locator('[data-slot="message-file-download"]');
    const action = video ? page.getByTitle("下载视频") : file;
    if (video) await openPlayer.click();
    for (const [index, attempt] of attempts.entries()) {
      await action.click();
      await expect.poll(() => actions.length).toBe(index + 1);
      await expect(action).toBeDisabled();
      if (video) {
        await page.getByTitle("关闭视频").click();
        await expect(action).toHaveCount(0);
        await openPlayer.click();
      } else {
        await page.getByTestId("conversation-group-202").click();
        await expect(page.getByTestId("message-pane")).toHaveAttribute("data-conversation-key", "group:202");
        await expect(file).toBeEnabled();
        await page.getByTestId("conversation-group-101").click();
      }
      await expect(action).toBeDisabled();
      attempt.resolve();
      if (index === 0) {
        await expect(page.getByText("\u65e0\u6cd5\u786e\u8ba4\u662f\u5426\u5df2\u4fdd\u5b58\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u540e\u91cd\u8bd5")).toBeVisible();
        await expect(page.getByText("Source unavailable")).toHaveCount(0);
        await expect(action).toBeEnabled();
      }
    }
    if (video) await expect(page.getByTitle("在访达中显示视频")).toBeEnabled();
    else await expect(file).toHaveText("打开");
    await expect(page.getByText("\u65e0\u6cd5\u786e\u8ba4\u662f\u5426\u5df2\u4fdd\u5b58\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u540e\u91cd\u8bd5")).toHaveCount(0);
    expect(actions).toEqual(["download", "download"]);
  });
}

test("file download persists, opens in the file manager, and recovers from stale paths", async ({
  page,
}) => {
  await setupDeterministicMocks(page, { messagesMap: { "101": FILE_MESSAGES } });

  let savedUrl = "";
  let downloaded = false;
  let exists = false;
  let downloadPosts = 0;
  let revealPosts = 0;
  let savedFilename = "九月操作心得.docx";
  let failDownload = false;
  await page.route("**/api/file*", async (route, request) => {
    if (request.method() === "POST") {
      const body = JSON.parse(request.postData() || "{}") as {
        action?: string;
        messageId?: string;
        url?: string;
      };
      expect(body.messageId).toBe("9201");
      savedUrl = body.url || "";
      if (body.action === "reveal") {
        revealPosts += 1;
        if (!exists) {
          downloaded = false;
          await route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: { code: "FILE_NOT_FOUND", message: "文件已被移动或删除，请重新下载" },
            }),
          });
          return;
        }
      } else {
        downloadPosts += 1;
        await new Promise((resolve) => setTimeout(resolve, 75));
        if (failDownload) {
          await route.fulfill({
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: { code: "UPSTREAM_ERROR", message: "文件下载失败，请稍后重试" },
            }),
          });
          return;
        }
        downloaded = true;
        exists = true;
        savedFilename = downloadPosts === 1
          ? "九月操作心得.docx"
          : "九月操作心得 (1).docx";
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          file: { filename: savedFilename, byteLength: 446669 },
          download: { status: "saved" },
        }),
      });
      return;
    }

    const requestUrl = new URL(request.url());
    if (requestUrl.searchParams.get("statusOnly") === "1" && !exists) {
      downloaded = false;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        file: downloaded ? {
          filename: savedFilename,
          byteLength: 446669,
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        } : requestUrl.searchParams.get("statusOnly") === "1" ? null : {
          filename: "九月操作心得.docx",
          byteLength: 446669,
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        download: downloaded ? { status: "saved" } : null,
      }),
    });
  });

  await page.goto("/");

  const row = page.getByTestId("message-9201");
  const file = row.locator('[data-slot="message-file"]');
  await expect(file).toBeVisible();
  await expect(file).toContainText("九月操作心得.docx");
  await expect(file).toContainText("436.2 KB");
  await expect(row.locator('[data-slot="message-image"]')).toHaveCount(0);

  const action = file.locator('[data-slot="message-file-download"]');
  await action.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(file).toContainText("已保存到下载文件夹 · 436.2 KB");
  await expect(action).toContainText("打开");
  expect(downloadPosts).toBe(1);
  expect(savedUrl).toBe(attachmentUrl);

  // A fresh renderer (conversation remount/app restart) recovers the durable record without a
  // second download, including the real collision-resolved filename.
  await page.reload();
  const restoredFile = page.getByTestId("message-9201").locator('[data-slot="message-file"]');
  const restoredAction = restoredFile.locator('[data-slot="message-file-download"]');
  await expect(restoredAction).toContainText("打开");
  await restoredAction.click();
  await expect.poll(() => revealPosts).toBe(1);
  await expect(restoredFile).toContainText("已保存到下载文件夹");
  await expect(restoredAction).toBeEnabled();

  // Foreground validation notices a file moved while the app was inactive.
  exists = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(restoredAction).toContainText("下载");
  await expect(restoredFile).toContainText("文件已被移动或删除，请重新下载");

  await restoredAction.click();
  await expect(restoredFile).toContainText("九月操作心得 (1).docx");
  await expect(restoredAction).toContainText("打开");

  // The server rechecks immediately before opening, closing the focus-check/open race.
  exists = false;
  await restoredAction.click();
  await expect(restoredAction).toContainText("下载");
  await expect(restoredFile).toContainText("文件已被移动或删除，请重新下载");

  failDownload = true;
  await restoredAction.click();
  await expect(restoredAction).toContainText("下载");
  await expect(restoredFile).toContainText("\u6587\u4ef6\u4f20\u8f93\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5");
});

for (const video of [false, true]) {
  test(`${video ? "video" : "file"} download explains errors safely and clears them on retry`, async ({ page }) => {
    await page.setViewportSize({ width: 840, height: 560 });
    const original = FILE_MESSAGES.messages[0];
    const message = video ? { ...original, media_type: 10, fids: ["70016"] } : original;
    await setupDeterministicMocks(page, { messagesMap: { "101": { ...FILE_MESSAGES, messages: [message] } } });
    const detail = "internal /private/example SUB=synthetic";
    const unknown = "\u65e0\u6cd5\u786e\u8ba4\u662f\u5426\u5df2\u4fdd\u5b58\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u540e\u91cd\u8bd5";
    const failures: [code: string | undefined, message: string, expected: string][] = [
      ["PROTOCOL_ERROR", "File is too large to download", "\u6587\u4ef6\u8d85\u8fc7 100 MiB\uff0c\u8bf7\u8054\u7cfb\u5bf9\u65b9\u53d1\u9001\u8f83\u5c0f\u7684\u6587\u4ef6"],
      ["UPSTREAM_TIMEOUT", detail, "\u4e0b\u8f7d\u8d85\u65f6\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5"],
      ["UPSTREAM_ERROR", detail, "\u6587\u4ef6\u4f20\u8f93\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5"],
      ["PROTOCOL_ERROR", "\u6587\u4ef6\u4e0d\u5b8c\u6574\uff0c\u8bf7\u91cd\u8bd5", "\u6587\u4ef6\u4e0d\u5b8c\u6574\uff0c\u8bf7\u91cd\u8bd5"],
      ["PROTOCOL_ERROR", detail, "\u65e0\u6cd5\u83b7\u53d6\u6709\u6548\u6587\u4ef6\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5"],
      ["FILE_SAVE_ERROR", detail, "\u5199\u5165\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u548c\u5269\u4f59\u7a7a\u95f4\u540e\u91cd\u8bd5"],
      ["FILE_RECORD_ERROR", detail, "\u65e0\u6cd5\u4fdd\u5b58\u4e0b\u8f7d\u8bb0\u5f55\uff0c\u8bf7\u68c0\u67e5\u4e0b\u8f7d\u6587\u4ef6\u5939\u540e\u91cd\u8bd5"],
      ["FILE_SAVE_ERROR", "\u5199\u5165\u5931\u8d25\uff0c\u4e0b\u8f7d\u76ee\u5f55\u53ef\u80fd\u7559\u6709\u4e0d\u5b8c\u6574\u6587\u4ef6\uff0c\u8bf7\u91cd\u8bd5", "\u5199\u5165\u5931\u8d25\uff0c\u4e0b\u8f7d\u6587\u4ef6\u5939\u53ef\u80fd\u7559\u6709\u4e0d\u5b8c\u6574\u6587\u4ef6\uff0c\u8bf7\u68c0\u67e5\u540e\u91cd\u8bd5"],
      ["FILE_SAVE_ERROR", "\u4e0b\u8f7d\u6587\u4ef6\u5939\u4e2d\u540c\u540d\u6587\u4ef6\u8fc7\u591a", "\u4e0b\u8f7d\u6587\u4ef6\u5939\u4e2d\u540c\u540d\u6587\u4ef6\u8fc7\u591a\uff0c\u8bf7\u6574\u7406\u540e\u91cd\u8bd5"],
      ["SESSION_EXPIRED", detail, "\u8bf7\u91cd\u65b0\u767b\u5f55\u540e\u4e0b\u8f7d"],
      ["INTERNAL_ERROR", "Upstream request timed out", unknown],
      ["unknown", detail, unknown],
      [undefined, detail, unknown],
    ];
    let attempts = 0;
    await page.route("**/api/file*", async (route, request) => {
      if (request.method() === "GET") {
        return route.fulfill({ status: 502, json: { error: { code: "UPSTREAM_ERROR", message: detail } } });
      }
      expect(request.postDataJSON().action).toBe("download");
      const failure = failures[attempts++];
      if (failure) {
        const [code, message] = failure;
        return route.fulfill({ status: code === "UPSTREAM_TIMEOUT" ? 504 : 502, json: { error: { code, message } } });
      }
      if (attempts === failures.length + 1) return route.abort();
      if (attempts === failures.length + 2) return route.fulfill({ status: 200, body: detail });
      return route.fulfill({ json: { ok: true, file: { filename: "sample", byteLength: 42 }, download: { status: "saved" } } });
    });
    await page.goto("/");
    if (video) await page.getByRole("button", { name: "\u64ad\u653e\u89c6\u9891" }).click();
    const action = video ? page.getByRole("button", { name: "\u4e0b\u8f7d\u89c6\u9891" }) : page.locator('[data-slot="message-file-download"]');
    const status = video ? page.getByRole("dialog").locator("span[role=alert]") : page.locator('[data-slot="message-file"] [aria-live]');
    if (!video) await expect(status).toHaveText("\u6587\u4ef6\u4fe1\u606f\u6682\u4e0d\u53ef\u7528\uff0c\u53ef\u76f4\u63a5\u91cd\u8bd5\u4e0b\u8f7d");
    for (const expected of [...failures.map(([, , text]) => text), unknown, unknown]) {
      await action.click();
      await expect(status).toHaveText(expected);
      await expect(action).toBeEnabled();
      expect(await status.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await action.click();
    if (video) {
      await expect(page.getByRole("button", { name: "\u5728\u8bbf\u8fbe\u4e2d\u663e\u793a\u89c6\u9891" })).toBeVisible();
      await expect(status).toHaveCount(0);
    } else {
      await expect(status).toContainText("\u5df2\u4fdd\u5b58\u5230\u4e0b\u8f7d\u6587\u4ef6\u5939");
    }
    expect(attempts).toBe(failures.length + 3);
  });
}
