import { expect, test, type Locator, type Route } from "@playwright/test";
import { animationFixture } from "../fixtures/animated-image";
import { setupDeterministicMocks } from "./helpers/mock-network";

const src = "data:image/apng;base64," + animationFixture("apng").toString("base64");
const image = `<img src="${src}" alt="cover">`;

async function paste(editor: Locator, html: string, plain: string, filenames: string[] = []) {
  await editor.evaluate((element, { html, plain, filenames }) => {
    const clipboardData = new DataTransfer();
    for (const name of filenames) {
      const type = name.endsWith(".png") ? "image/png" : "text/plain";
      clipboardData.items.add(new File(["preview"], name, { type }));
    }
    clipboardData.setData("text/html", html);
    clipboardData.setData("text/plain", plain);
    element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, { html, plain, filenames });
}

test.beforeEach(async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.goto("/");
  await page.getByRole("form").getByRole("textbox").evaluate(element => {
    element.focus();
    document.execCommand("insertText", false, "a-old-z");
    window.getSelection()!.setBaseAndExtent(element.firstChild!, 2, element.firstChild!, 5);
  });
});

for (const [name, html, plain, text] of [
  ["inline", "cover" + image, "covercover", "cover"],
  ["figure", image + "<figcaption>chapter</figcaption>", "cover\nchapter", "chapter"],
  ["between", "left" + image + "right", "leftcoverright", "leftright"],
  ["explicit break", image + "<br>next", "cover\nnext", "\nnext"],
  ["repeat", "same<br>same" + image, "same\nsamecover", "same\nsame"],
  ["sections", "<section>first</section><section>second</section>" + image, "first\nsecond\ncover", "first\nsecond\n"],
  ["cells", "<table><tr><td>first</td><td>second</td></tr></table>" + image, "first\tsecond\ncover", "first\tsecond\n"],
  ["link", '<a href="https://example.invalid">https://example.invalid</a>' + image, "https://example.invalid", "https://example.invalid"],
  ["literal", "&lt;b&gt;clip.png&lt;/b&gt;" + image, "<b>clip.png</b>cover", "<b>clip.png</b>"],
  ["spaces", "<pre>  one  \ntwo\n\n</pre>" + image, "  one  \r\ntwo\r\n\r\n", "  one  \ntwo\n\n"],
]) {
  test(`mixed paste keeps one original and one undoable caption: ${name}`, async ({ page }) => {
    const form = page.getByRole("form");
    const editor = form.getByRole("textbox");
    await paste(editor, html, plain, ["preview.png"]);
    await expect(form.getByRole("listitem")).toHaveText(["image.apng"]);
    expect(await editor.innerText()).toBe(`a-${text}-z`);
    await editor.evaluate(() => document.execCommand("undo"));
    await expect(editor).toHaveText("a-old-z");
    await editor.evaluate(() => document.execCommand("redo"));
    await page.getByTestId("conversation-dm-303").click();
    await page.getByTestId("conversation-group-101").click();
    expect(await editor.innerText()).toBe(`a-${text}-z`);
  });
}

test("unconfirmed text never replaces a selection or adds a text undo step", async ({ page }) => {
  const form = page.getByRole("form");
  const editor = form.getByRole("textbox");
  for (const [html, plain] of [
    ["", "unknown"],
    [`<a href="https://example.invalid">${image}</a>`, "cover"],
    [image + "<span hidden>secret</span>", "secret"],
    [image + '<span style="display:none">secret</span>', "secret"],
    [image + "<script>hidden</script>", "hidden"],
    [image + "caption", "different"],
    ["two words" + image, "twowordscover"],
    [image + image + "caption", "caption"],
  ]) {
    await paste(editor, html, plain, ["preview.png"]);
    expect(await editor.evaluate(() => window.getSelection()?.toString())).toBe("old");
  }
  await expect(form.getByRole("listitem")).toHaveCount(8);
  await editor.evaluate(() => document.execCommand("undo"));
  await expect(editor).toHaveText("");
  await editor.evaluate(() => document.execCommand("redo"));
  await expect(editor).toHaveText("a-old-z");
});

test("a late original leaves deleted text alone and keeps later pastes in order", async ({ page }) => {
  const request = Promise.withResolvers<Route>();
  await page.route("**/api/message-image?*fid%3Dfirst*", request.resolve);
  const form = page.getByRole("form");
  const editor = form.getByRole("textbox");
  await paste(editor, '<img src="https://api.weibo.com/2/mss/msget?fid=first">first', "first");
  const route = await request.promise;
  await expect(editor).toHaveText("a-first-z");
  await editor.fill("");
  for (let i = 0; i < 2; i++) await paste(editor, "again" + image, "againcover");
  await route.fulfill({ body: animationFixture("gif") });
  await expect(form.getByRole("listitem")).toHaveText(["image.gif", "image.apng", "image.apng"]);
  await page.keyboard.insertText("!");
  await expect(editor).toHaveText("againagain!");
});

test("separate caption and mixed file paste agree without fetching external resources", async ({ page }) => {
  const form = page.getByRole("form");
  const editor = form.getByRole("textbox");
  const external: string[] = [];
  await page.route("https://example.invalid/**", route => {
    external.push(route.request().url());
    return route.abort();
  });
  await paste(editor, "", "unknown", ["preview.png"]);
  await paste(editor, "", "clip.png");
  await expect(editor).toHaveText("a-clip.png-z");
  await page.getByTestId("conversation-dm-303").click();
  await editor.focus();
  await paste(editor, '<img src="https://example.invalid/image"><p>clip.png</p>', "clip.png", ["preview.png"]);
  await expect(editor).toHaveText("clip.png");
  await expect(form.getByRole("listitem")).toHaveCount(1);
  await expect(form.getByRole("status")).toBeVisible();
  await paste(editor, image + "other", "other", ["a.txt", "b.txt"]);
  await paste(editor, "<img>other", "other", ["c.txt"]);
  await expect(editor).toHaveText("clip.png");
  await expect(form.getByRole("listitem")).toHaveCount(4);
  expect(external).toEqual([]);
});

for (const success of [true, false]) {
  test(`a late original never edits the active conversation: success=${success}`, async ({ page }) => {
    const request = Promise.withResolvers<Route>();
    await page.route("**/api/message-image?*fid%3Dslow*", request.resolve);
    const form = page.getByRole("form");
    const editor = form.getByRole("textbox");
    await paste(editor, '<b>note</b><img src="https://api.weibo.com/2/mss/msget?fid=slow">', "note", ["preview.png"]);
    const route = await request.promise;
    await expect(form.locator("button[type=submit]")).toBeDisabled();
    await page.keyboard.insertText("!");
    await expect(editor).toHaveText("a-note!-z");
    await page.getByTestId("conversation-dm-303").click();
    await editor.fill("another draft");
    await route.fulfill(success ? { body: animationFixture("apng") } : { status: 503 });
    await expect(editor).toHaveText("another draft");
    await expect(form.getByRole("listitem")).toHaveCount(0);
    await page.getByTestId("conversation-group-101").click();
    if (success) await expect(form.getByRole("listitem")).toHaveText(["image.apng"]);
    else {
      await expect(form.getByRole("alert")).toBeVisible();
      await expect(form.getByRole("listitem")).toHaveCount(0);
    }
    await expect(editor).toHaveText("a-note!-z");
  });
}
