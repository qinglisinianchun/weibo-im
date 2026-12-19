import { expect, test } from "@playwright/test";
import { animationFixture } from "../fixtures/animated-image";
import { SYNTHETIC_ACCOUNT_ID } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const invalid = { name: "cover.gif", mimeType: "image/gif", buffer: Buffer.from("not an image") };
const valid = { ...invalid, buffer: animationFixture("gif") };

test.beforeEach(async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.goto("/");
});

test("only the failed thumbnail shows a hint, including after switching drafts and reselecting", async ({ page }) => {
  const form = page.getByRole("form");
  const images = form.locator("input[accept]");
  const items = form.getByRole("listitem");
  await images.setInputFiles({ ...invalid, buffer: Buffer.alloc(0) });
  await expect(form.getByRole("alert")).toContainText("空文件");
  await expect(items).toHaveCount(0);
  await expect(form.locator("[type=submit]")).toBeDisabled();

  await form.getByRole("textbox").fill("caption");
  await images.setInputFiles([invalid, valid]);
  await expect(items.first().getByRole("status")).toHaveText("本机无法预览");
  await expect(items.last().locator("img")).toHaveJSProperty("naturalWidth", 64);
  await page.getByTestId("conversation-group-202").click();
  await expect(items).toHaveCount(0);
  await page.getByTestId("conversation-group-101").click();
  await expect(items.first().getByRole("status")).toBeVisible();
  await items.first().getByRole("button", { name: "移除 cover.gif" }).click();
  await images.setInputFiles(valid);
  await expect(items).toHaveText(["cover.gif", "cover.gif"]);
  await expect(items.last().locator("img")).toHaveJSProperty("naturalWidth", 64);
  await expect(form.getByRole("textbox")).toHaveText("caption");
});

test("one click sends the original bytes and selected kinds despite a preview error", async ({ page }) => {
  const uploads: unknown[] = [];
  await page.route("**/api/weibo/send", async route => {
    const request = route.request();
    const data = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { "Content-Type": request.headers()["content-type"] },
    }).formData();
    const file = data.get("file") as File;
    uploads.push({ kind: data.get("kind"), name: file.name, mimeType: file.type, buffer: Buffer.from(await file.arrayBuffer()) });
    await route.fulfill({ json: { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101" } });
  });
  const form = page.getByRole("form");
  await form.locator("input[accept]").setInputFiles([invalid, valid]);
  await form.locator('input[type=file]:not([accept])').setInputFiles(invalid);
  await expect(form.getByRole("listitem")).toHaveText(["cover.gif本机无法预览", "cover.gif", "cover.gif"]);
  expect(uploads).toHaveLength(0);
  await form.locator("[type=submit]").click();
  await expect(form.getByRole("listitem")).toHaveCount(0);
  expect(uploads).toEqual([{ kind: "image", ...invalid }, { kind: "image", ...valid }, { kind: "file", ...invalid }]);
});
