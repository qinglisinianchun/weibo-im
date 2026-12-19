import { expect, test, type Locator } from "@playwright/test";
import { SYNTHETIC_ACCOUNT_ID } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const draft = "keep these notes";

async function pasteOverSelection(editor: Locator, all: boolean, plain?: string) {
  return editor.evaluate((element, { draft, all, plain }) => {
    element.focus();
    document.execCommand("insertText", false, draft);
    const selection = window.getSelection()!;
    const node = element.firstChild!;
    selection.setBaseAndExtent(node, all ? 0 : 5, node, all ? draft.length : 10);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/html", "<span>other</span>");
    if (plain !== undefined) clipboardData.setData("text/plain", plain);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
    element.dispatchEvent(event);
    return { prevented: event.defaultPrevented, selected: selection.toString(), text: element.textContent };
  }, { draft, all, plain });
}

test.beforeEach(async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.goto("/");
});

for (const all of [false, true]) {
  test(`unsupported paste preserves the ${all ? "full" : "partial"} selection and edit history`, async ({ page }) => {
    const editor = page.getByRole("form").getByRole("textbox");
    expect(await pasteOverSelection(editor, all, all ? "" : undefined)).toEqual({
      prevented: true, selected: all ? draft : "these", text: draft,
    });
    await editor.evaluate(() => document.execCommand("undo"));
    await expect(editor).toHaveText("");
    await editor.evaluate(() => document.execCommand("redo"));
    await expect(editor).toHaveText(draft);
  });
}

for (const plain of [undefined, "other", "  ", "\r\n"]) {
  test(`draft after pasting ${JSON.stringify(plain)} survives a conversation switch and submission`, async ({ page }) => {
    const editor = page.getByRole("form").getByRole("textbox");
    await pasteOverSelection(editor, false, plain);
    await page.getByTestId("conversation-dm-303").click();
    await expect(editor).toHaveText("");
    await page.getByTestId("conversation-group-101").click();
    const conversationKey = "group:101";
    await page.route("**/api/weibo/send", route => route.fulfill({
      json: { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey },
    }));
    const request = page.waitForRequest("**/api/weibo/send");
    await editor.press("Enter");
    expect((await request).postDataJSON()).toMatchObject({
      conversationKey, text: draft.replace("these", plain?.replace("\r\n", "\n") ?? "these"),
    });
  });
}
