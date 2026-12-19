import { expect, test, type Page } from "@playwright/test";
import { SYNTHETIC_ACCOUNT_ID } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

async function mockGroup(page: Page, initial: string, availableTypes = ["5", "6"], keywordLimit: number | null = 1) {
  await setupDeterministicMocks(page);
  const group = {
    id: "101", accountId: SYNTHETIC_ACCOUNT_ID, setting: initial, availableTypes, keywordLimit,
  };
  const writes: string[] = [];
  await page.route("**/api/weibo/group-notifications*", async route => {
    if (route.request().method() === "POST") {
      const input = route.request().postDataJSON();
      expect(input).toMatchObject({ id: group.id, accountId: group.accountId, expectedSetting: group.setting });
      writes.push(input.setting);
      group.setting = input.setting;
    }
    await route.fulfill({ json: group });
  });
  await page.goto("/");
  const open = async () => {
    if (!await page.getByRole("dialog", { name: "群设置" }).isVisible()) {
      await page.getByRole("button", { name: "群设置", exact: true }).click();
    }
    await page.getByRole("button", { name: "微博账号通知设置" }).click();
  };
  await open();
  return { group, writes, open };
}

test("saves receive types to Weibo and reloads a phone edit", async ({ page }) => {
  const { group, writes, open } = await mockGroup(page, "0");
  await page.getByRole("radio", { name: "自定义接收类型" }).check();
  await expect(page.getByRole("checkbox", { name: "接收空降通知" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "接收特别提醒" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "接收红包通知" })).toBeChecked();
  await page.getByRole("checkbox", { name: "接收红包通知" }).uncheck();
  const management = page.getByRole("link", { name: "用微博扫码管理官方名单和关键词" });
  await expect(management).toHaveAttribute("href", /^https:\/\/m\.weibo\.cn\/c\/wbox\?/);
  const target = new URL((await management.getAttribute("href"))!);
  expect(target.searchParams.get("gid")).toBe("101");
  await expect(page.getByRole("dialog").getByRole("textbox")).toHaveCount(0);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "微博账号通知设置" })).toHaveCount(0);
  expect(writes).toEqual(["6"]);

  group.setting = "5"; // A change made on the phone while the desktop panel is closed.
  await page.reload();
  await open();
  await expect(page.getByRole("checkbox", { name: "接收特别提醒" })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: "接收红包通知" })).toBeChecked();
  await expect(page.getByText(/预计有 1 个官方关键词名额/)).toBeVisible();
});

test("preserves hidden receive types and confirms the mode returned by Weibo", async ({ page }) => {
  const { group, writes, open } = await mockGroup(page, "5,6,8", ["4", "5", "6"], null);
  await page.getByRole("checkbox", { name: "接收空降通知" }).check();
  await page.getByRole("checkbox", { name: "接收特别提醒" }).uncheck();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "微博账号通知设置" })).toHaveCount(0);
  expect(writes).toEqual(["4,5,8"]);
  group.setting = "5";
  await open();
  await page.getByRole("checkbox", { name: "接收红包通知" }).uncheck();
  await expect(page.getByText("保存后将切换为「消息免打扰」。")).toBeVisible();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await open();
  await expect(page.getByRole("radio", { name: "消息免打扰" })).toBeChecked();
  expect(writes).toEqual(["4,5,8", "1"]);
});

test("keeps an unfamiliar official mode intact and re-reads current settings", async ({ page }) => {
  const { writes, group, open } = await mockGroup(page, "8");
  await expect(page.getByText(/微博使用了其他接收类型/)).toBeVisible();
  group.setting = "5"; // A phone edit while the desktop is viewing the old configuration.
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "微博账号通知设置" })).toHaveCount(0);
  expect(writes).toEqual([]);
  await open();
  await expect(page.getByRole("checkbox", { name: "接收红包通知" })).toBeChecked();
});

test("desktop-only reminders search the full roster and persist multiple members and keywords", async ({ page }) => {
  await setupDeterministicMocks(page);
  const cloudCalls: string[] = [];
  await page.route("**/api/weibo/group-notifications*", async route => {
    cloudCalls.push(route.request().method());
    await route.abort();
  });
  const members = Array.from({ length: 120 }, (_, i) => ({ id: String(i + 505), name: "成员" + i, avatar: "" }));
  await page.route("**/api/weibo/group-members?*", route => route.fulfill({ json: {
    id: "101", accountId: SYNTHETIC_ACCOUNT_ID, members, truncated: false,
  } }));
  await page.goto("/");
  const open = () => page.getByRole("button", { name: "群设置", exact: true }).click();
  await open();
  await page.getByRole("radio", { name: "静音普通消息" }).check();
  await expect(page.getByLabel("搜索群成员")).toHaveCount(0);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await open();
  await expect(page.getByRole("radio", { name: "静音普通消息" })).toBeChecked();
  await page.getByRole("button", { name: "选择成员" }).click();
  for (const label of ["成员98", "成员117"]) {
    await page.getByLabel("搜索群成员").fill(label);
    await page.getByRole("checkbox", { name: label }).check();
  }
  await page.getByRole("button", { name: "完成" }).click();
  await page.getByRole("button", { name: "选择成员" }).click();
  await page.getByRole("button", { name: "移除成员 成员98" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByText("成员98、成员117", { exact: true })).toBeVisible();
  const input = page.getByLabel("提醒关键词", { exact: true });
  await input.fill("发布");
  await input.press("Enter");
  await input.fill("回归");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.reload();
  await open();
  await expect(page.getByText("成员98、成员117", { exact: true })).toBeVisible();
  await page.getByRole("radio", { name: "全部通知" }).check();
  await page.getByRole("radio", { name: "静音普通消息" }).check();
  for (const label of ["移除关键词 发布", "移除关键词 回归"]) {
    await expect(page.getByRole("button", { name: label })).toBeVisible();
  }
  await page.getByRole("button", { name: "移除关键词 发布" }).click();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await open();
  await expect(page.getByRole("button", { name: "移除关键词 发布" })).toBeVisible();
  expect(cloudCalls).toEqual([]);
});
