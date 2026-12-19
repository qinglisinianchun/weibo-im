import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

const CLASSIFICATION_MESSAGES = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:101",
  messages: [
    {
      id: "9101",
      mid: "9101",
      type: 321,
      text: "本周不再接受新人入群，麻烦不要转发邀请",
      content: "本周不再接受新人入群，麻烦不要转发邀请",
      time: 1700000510,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "群主甲",
      recall_status: 0,
      isSelf: false,
    },
    {
      id: "9102",
      mid: "9102",
      type: 321,
      text: "我想加入群聊，应该联系谁？",
      content: "我想加入群聊，应该联系谁？",
      time: 1700000520,
      sender_id: "9002",
      from_uid: "9002",
      sender_screen_name: "成员乙",
      recall_status: 0,
      isSelf: false,
    },
    {
      id: "9103",
      mid: "9103",
      type: 322,
      sub_type: 101,
      text: "新成员加入群聊",
      content: "新成员加入群聊",
      time: 1700000530,
      sender_id: "0",
      from_uid: "0",
      sender_screen_name: "",
      isSelf: false,
    },
    {
      id: "9104",
      mid: "9104",
      type: 344,
      sub_type: 101,
      recallNotice: "成员乙 撤回了一条消息",
      hasRecallArchive: true,
      text: "撤回前的原文",
      content: "撤回前的原文",
      time: 1700000540,
      sender_id: "9002",
      from_uid: "9002",
      sender_screen_name: "成员乙",
      recall_status: 0,
      isSelf: false,
    },
    {
      id: "9106", kind: "recalled", recallNotice: "成员丙 撤回了一条消息", time: 1700000560,
    },
    {
      id: "9105",
      mid: "9105",
      sub_type: 101,
      text: "涉及资金问题请务必提高警惕",
      content: "涉及资金问题请务必提高警惕",
      time: 1700000550,
      sender_id: "0",
      from_uid: "0",
      sender_screen_name: "系统通知",
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: false,
  nextCursor: null,
};

test("reopening a group keeps the archived bubble when it has moved beyond the latest 20", async ({ page }) => {
  await setupDeterministicMocks(page, { messagesMap: { "101": CLASSIFICATION_MESSAGES } });
  await page.goto("/");
  const row = page.getByTestId("message-9104");
  await expect(row.getByText("已撤回", { exact: true })).toBeVisible();
  await page.getByTestId("conversation-group-202").click();
  await expect(page.getByTestId("message-pane")).toHaveAttribute("data-conversation-key", "group:202");
  const latest = Array.from({ length: 20 }, (_, index) => ({
    id: String(9105 + index), time: 1700000550 + index, kind: "chat", content: "后续消息",
  }));
  await page.route("**/api/weibo/messages?**", route => {
    if (new URL(route.request().url()).searchParams.get("id") !== "101") return route.fallback();
    return route.fulfill({ json: { ...CLASSIFICATION_MESSAGES, messages: latest, nextCursor: "9105", hasMore: true } });
  });
  await page.getByTestId("conversation-group-101").click();
  await expect(page.getByTestId("message-9124")).toBeAttached();
  await row.scrollIntoViewIfNeeded();
  await expect(row.getByText("撤回前的原文")).toBeVisible();
  await expect(row.getByText("已撤回", { exact: true })).toBeVisible();
});

test("phrase-matching chat stays an authored bubble while typed notices keep their shapes", async ({
  page,
}) => {
  await setupDeterministicMocks(page, {
    messagesMap: { "101": CLASSIFICATION_MESSAGES },
  });

  await page.goto("/");

  for (const messageId of ["9101", "9102"]) {
    const row = page.getByTestId("message-" + messageId);
    await expect(row).toHaveAttribute("data-message-kind", "chat");
    await expect(row.locator('[data-slot="message-bubble"]')).toBeVisible();
  }
  await expect(page.getByTestId("message-9101")).toContainText("群主甲");
  await expect(page.getByTestId("message-9102")).toContainText("成员乙");

  const joinNotice = page.getByTestId("message-9103");
  await expect(joinNotice).toHaveAttribute("data-message-kind", "join-notice");
  await expect(joinNotice.locator('[data-slot="message-bubble"]')).toHaveCount(0);

  const recall = page.getByTestId("message-9104");
  await expect(recall).toHaveAttribute("data-message-kind", "recalled");
  await expect(recall.getByText("撤回前的原文")).toBeVisible();
  const bubble = recall.locator('[data-slot="message-bubble"]');
  const badge = recall.getByText("已撤回", { exact: true });
  await expect(badge).toBeVisible();
  const bounds = (await bubble.boundingBox())!;
  expect((await badge.boundingBox())!.x).toBeGreaterThanOrEqual(bounds.x + bounds.width);
  const missing = page.getByTestId("message-9106");
  await expect(missing.getByText("成员丙 撤回了一条消息")).toBeVisible();
  await expect(missing.locator('[data-slot="message-bubble"]')).toHaveCount(0);

  const systemNotice = page.getByTestId("message-9105");
  await expect(systemNotice).toHaveAttribute("data-message-kind", "system-notice");
  await expect(systemNotice.locator('[data-slot="message-bubble"]')).toHaveCount(0);
});
