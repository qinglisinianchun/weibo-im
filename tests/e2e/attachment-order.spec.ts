import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { animationFixture } from "../fixtures/animated-image";
import { SYNTHETIC_ACCOUNT_ID } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

async function pasteOriginal(page: Page, editor: Locator, fid: string) {
  const request = Promise.withResolvers<Route>();
  await page.route("**/api/message-image?*fid%3D" + fid + "*", request.resolve, { times: 1 });
  await editor.evaluate((element, id) => {
    const data = new DataTransfer();
    data.setData("text/html", `<img src="https://upload.api.weibo.com/2/mss/msget?fid=${id}">`);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, fid);
  return request.promise;
}

test("out-of-order original downloads preserve draft order and retry only unconfirmed files", async ({ page }) => {
  await setupDeterministicMocks(page);
  const uploads: Buffer[] = [];
  await page.route("**/api/weibo/send", async route => {
    const request = route.request();
    const data = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { "Content-Type": request.headers()["content-type"] },
    }).formData();
    expect(data.get("conversationKey")).toBe("group:101");
    uploads.push(Buffer.from(await (data.get("file") as File).arrayBuffer()));
    if (uploads.length === 2) {
      await route.fulfill({ status: 503, json: { ok: false, error: { message: "offline" } } });
    } else {
      await route.fulfill({ json: { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101" } });
    }
  });
  await page.goto("/");
  const composer = page.getByRole("form");
  const editor = composer.getByRole("textbox");
  const items = composer.getByRole("listitem");
  const send = composer.locator("button[type=submit]");
  const first = await pasteOriginal(page, editor, "originalA");
  await editor.evaluate(element => {
    const data = new DataTransfer();
    for (const text of ["remove", "keep"]) data.items.add(new File([text], "same.txt", { type: "text/plain" }));
    element.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  const last = await pasteOriginal(page, editor, "originalB");
  await items.filter({ hasText: "same.txt" }).first().getByRole("button").click();
  const gif = animationFixture("gif");
  const apng = animationFixture("apng");
  await last.fulfill({ body: gif });
  await expect(items.last()).toHaveText("image.gif");
  await expect(send).toBeDisabled();
  await editor.evaluate(element => element.closest("form")!.requestSubmit());
  await page.getByTestId("conversation-group-202").click();
  await expect(items).toHaveCount(0);
  await first.fulfill({ body: apng });
  await page.getByTestId("conversation-group-101").click();
  await expect(items).toHaveText(["image.apng", "same.txt", "image.gif"]);
  expect(uploads).toHaveLength(0);
  await send.click();
  await expect(composer.getByRole("alert")).toBeVisible();
  await expect(items).toHaveText(["same.txt", "image.gif"]);
  await send.click();
  await expect(items).toHaveCount(0);
  expect(uploads).toEqual([apng, Buffer.from("keep"), Buffer.from("keep"), gif]);
});

test("cancelled and failed originals leave other attachments intact", async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.goto("/");
  const composer = page.getByRole("form");
  const editor = composer.getByRole("textbox");
  const cancelled = await pasteOriginal(page, editor, "cancel");
  const failed = await pasteOriginal(page, editor, "fail");
  await editor.evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(["keep"], "local.txt"));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await composer.getByRole("listitem").first().getByRole("button").click();
  await cancelled.fulfill({ body: animationFixture("gif") });
  await expect(composer.locator("button[type=submit]")).toBeDisabled();
  await failed.fulfill({ status: 503 });
  await expect(composer.getByRole("alert")).toBeVisible();
  await expect(composer.getByRole("listitem")).toHaveText(["local.txt"]);
  await expect(composer.locator("button[type=submit]")).toBeEnabled();
});
