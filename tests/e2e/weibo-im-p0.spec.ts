import { test, expect, Page, Route, TestInfo } from "@playwright/test";
import { setupDeterministicMocks, RecordedReadCall } from "./helpers/mock-network";
import {
  SYNTHETIC_ACCOUNT_ID,
  SYNTHETIC_CONTACTS_RESPONSE,
  SYNTHETIC_CONTACT_GROUP_101,
  SYNTHETIC_CONTACT_GROUP_202,
  SYNTHETIC_CONTACT_DM_303,
  SYNTHETIC_MESSAGES_GROUP_101,
  SYNTHETIC_MESSAGES_GROUP_202,
  SYNTHETIC_UPSTREAM_OK,
  SYNTHETIC_UPSTREAM_UNREACHABLE,
} from "../fixtures/synthetic-data";

function getConversationItem(page: Page, isGroup: boolean, id: string) {
  const testIdentifier = isGroup ? ("conversation-group-" + id) : ("conversation-dm-" + id);
  return page.getByTestId(testIdentifier);
}

function getMessagePane(page: Page) {
  return page.getByTestId("message-pane");
}

function getMessageItem(page: Page, messageId: string) {
  return page.getByTestId("message-" + messageId);
}

function getLoadingIndicator(page: Page) {
  return page.getByTestId("messages-loading");
}

function getErrorIndicator(page: Page) {
  return page.getByTestId("messages-error");
}

function getReadErrorIndicator(page: Page) {
  return page.getByTestId("read-error");
}

async function requestOlder(page: Page) {
  await page.getByRole("log").evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -240 }));
  });
}

function getUnreadDivider(page: Page) {
  return page.locator("#unread-divider");
}

function getMessageBodyText(page: Page, messageId: string) {
  return getMessageItem(page, messageId).locator('[data-slot="message-text"]');
}

function getSearchToggle(page: Page) {
  return page.getByTestId("message-search-toggle");
}

function getSearchInput(page: Page) {
  return page.getByTestId("message-search-input");
}

/**
 * The render fixture for ADR-0004 §I/§II, kept local to this spec because the shared helpers are
 * owned elsewhere. One conversation covering all four reported defects at once:
 *
 * - `8001` a body authored with line breaks (they used to be collapsed by HTML),
 * - `8002` a `sub_type: 101` platform tip whose text contains 粉丝群 (it used to be dropped by a
 *   substring filter, and before that mislabelled 已撤回 because 101 was read as recall evidence),
 * - `8003` a mixed text+image message (only one of the two halves used to survive),
 * - `8004` a plain message, so grouping and search have something ordinary to match against.
 */
const RENDER_MESSAGES_GROUP_101 = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:101",
  messages: [
    {
      id: "8001",
      mid: "8001",
      text: "第一行内容\n第二行内容\n第三行内容",
      content: "第一行内容\n第二行内容\n第三行内容",
      time: 1700000410,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "成员A",
      isSelf: false,
    },
    {
      id: "8002",
      mid: "8002",
      text: "群通知：本周的阅读清单已发布",
      content: "群通知：本周的阅读清单已发布",
      time: 1700000420,
      sub_type: 101,
      sender_id: "0",
      from_uid: "0",
      sender_screen_name: "粉丝群助手",
      isSelf: false,
    },
    {
      id: "8003",
      mid: "8003",
      text: "早上发的这三个都不错",
      content: "早上发的这三个都不错",
      imageUrl: "https://wx1.sinaimg.cn/large/mixed-body-sample.jpg",
      time: 1700000430,
      sender_id: "9002",
      from_uid: "9002",
      sender_screen_name: "成员B",
      isSelf: false,
    },
    {
      id: "8004",
      mid: "8004",
      text: "晚点我们线下再聊一次",
      content: "晚点我们线下再聊一次",
      time: 1700000440,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "成员A",
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: true,
  nextCursor: "8001",
};

test.describe("P0 Weibo IM Conversation and Isolation Suite", () => {
  test("ISO-01: switch body clears immediately under slow response", async ({ page }, testInfo: TestInfo) => {
    let releaseGroupTwoGate: () => void = () => {};
    const groupTwoGatePromise = new Promise<void>((resolve) => {
      releaseGroupTwoGate = resolve;
    });

    await setupDeterministicMocks(page);

    await page.route("**/api/weibo/messages*id=202*", async (route) => {
      await groupTwoGatePromise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(SYNTHETIC_MESSAGES_GROUP_202),
      });
    });

    await page.goto("/");

    const groupOneItem = getConversationItem(page, true, "101");
    await expect(groupOneItem).toBeVisible();

    const groupOneFirstMessage = getMessageItem(page, "1001");
    await expect(groupOneFirstMessage).toBeVisible();

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    await expect(groupOneFirstMessage).not.toBeVisible();
    await expect(getLoadingIndicator(page)).toBeVisible();

    releaseGroupTwoGate();

    const groupTwoExclusiveMessage = getMessageItem(page, "2001");
    await expect(groupTwoExclusiveMessage).toBeVisible();
    await expect(groupOneFirstMessage).not.toBeVisible();

    const screenshotPath = testInfo.outputPath("iso-01-switch-body-cleared.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("ISO-02: late A initial cannot replace B", async ({ page }, testInfo: TestInfo) => {
    let releaseGroupOneGate: () => void = () => {};
    const groupOneGatePromise = new Promise<void>((resolve) => {
      releaseGroupOneGate = resolve;
    });

    await setupDeterministicMocks(page);

    await page.route("**/api/weibo/messages*id=101*", async (route) => {
      await groupOneGatePromise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(SYNTHETIC_MESSAGES_GROUP_101),
      });
    });

    await page.goto("/");

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    const groupTwoMessage = getMessageItem(page, "2001");
    await expect(groupTwoMessage).toBeVisible();

    releaseGroupOneGate();

    await expect(groupTwoMessage).toBeVisible();
    const groupOneMessage = getMessageItem(page, "1001");
    await expect(groupOneMessage).not.toBeVisible();

    const messagePane = getMessagePane(page);
    await expect(messagePane).toHaveAttribute("data-conversation-key", "group:202");

    const screenshotPath = testInfo.outputPath("iso-02-late-a-discarded.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("ISO-03: late A history cannot bleed B", async ({ page }, testInfo: TestInfo) => {
    let releaseHistoryGate: () => void = () => {};
    const historyGatePromise = new Promise<void>((resolve) => {
      releaseHistoryGate = resolve;
    });

    await setupDeterministicMocks(page);

    await page.route("**/api/weibo/messages*maxMid=1001*", async (route) => {
      await historyGatePromise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          upstream: SYNTHETIC_UPSTREAM_OK,
          accountId: SYNTHETIC_ACCOUNT_ID,
          conversationKey: "group:101",
          messages: [
            {
              id: "999",
              mid: "999",
              text: "群A远古历史消息",
              content: "群A远古历史消息",
              time: 1700000010,
              sender_id: "9001",
              sender_screen_name: "成员A",
              isSelf: false,
            },
          ],
          hasMore: false,
          nextCursor: null,
        }),
      });
    });

    await page.goto("/");

    const groupOneItem = getConversationItem(page, true, "101");
    await expect(groupOneItem).toBeVisible();
    await expect(getMessageItem(page, "1001")).toBeVisible();

    await requestOlder(page);

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    await expect(getMessageItem(page, "2001")).toBeVisible();

    releaseHistoryGate();

    const ancientGroupOneMessage = page.getByText("群A远古历史消息");
    await expect(ancientGroupOneMessage).not.toBeVisible();
    await expect(getMessageItem(page, "2001")).toBeVisible();

    const screenshotPath = testInfo.outputPath("iso-03-late-history-isolated.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("ISO-04: late A poll cannot bleed B", async ({ page }, testInfo: TestInfo) => {
    let releasePollGate: () => void = () => {};
    const pollGatePromise = new Promise<void>((resolve) => {
      releasePollGate = resolve;
    });

    await setupDeterministicMocks(page);

    await page.route("**/api/weibo/poll*activeId=101*", async (route) => {
      await pollGatePromise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          upstream: SYNTHETIC_UPSTREAM_OK,
          accountId: SYNTHETIC_ACCOUNT_ID,
          conversationKey: "group:101",
          newMessages: [
            {
              id: "9099",
              mid: "9099",
              text: "群A最新推送",
              content: "群A最新推送",
              time: 1700000999,
              sender_id: "9001",
              sender_screen_name: "成员A",
              isSelf: false,
            },
          ],
        }),
      });
    });

    await page.goto("/");

    await expect(getMessageItem(page, "1001")).toBeVisible();

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    await expect(getMessageItem(page, "2001")).toBeVisible();

    releasePollGate();

    const polledGroupOneMessage = page.getByText("群A最新推送");
    await expect(polledGroupOneMessage).not.toBeVisible();
    await expect(getMessageItem(page, "2001")).toBeVisible();

    const screenshotPath = testInfo.outputPath("iso-04-late-poll-isolated.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("READ-01: automatic read both group and dm captures correct identity only after successful visible load", async ({ page }, testInfo: TestInfo) => {
    const recordedReads: RecordedReadCall[] = [];

    await setupDeterministicMocks(page, {
      onReadCall: (callRecord) => {
        recordedReads.push(callRecord);
      },
    });

    await page.goto("/");

    const groupOneItem = getConversationItem(page, true, "101");
    await expect(groupOneItem).toBeVisible();

    const groupOneMessage = getMessageItem(page, "1001");
    await expect(groupOneMessage).toBeVisible();

    await expect(async () => {
      expect(recordedReads.some((call) => call.id === "101" && call.isGroup === true)).toBe(true);
    }).toPass({ timeout: 5000 });

    const groupOneBadge = groupOneItem.getByTestId("conversation-unread-badge");
    await expect(groupOneBadge).not.toBeVisible();

    const directMessageItem = getConversationItem(page, false, "303");
    await directMessageItem.click();

    const directMessageContent = getMessageItem(page, "3001");
    await expect(directMessageContent).toBeVisible();

    await expect(async () => {
      expect(recordedReads.some((call) => call.id === "303" && call.isGroup === false)).toBe(true);
    }).toPass({ timeout: 5000 });

    const directMessageBadge = directMessageItem.getByTestId("conversation-unread-badge");
    await expect(directMessageBadge).not.toBeVisible();

    const groupTwoReadCalls = recordedReads.filter((call) => call.id === "202");
    expect(groupTwoReadCalls).toHaveLength(0);

    const screenshotPath = testInfo.outputPath("read-01-auto-read-group-and-dm.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("READ-02: pending and failed read keep badge and retry", async ({ page }, testInfo: TestInfo) => {
    test.setTimeout(15000);

    await setupDeterministicMocks(page, {
      readFailureIds: new Set(["202"]),
    });

    await page.goto("/");

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    await expect(getMessageItem(page, "2001")).toBeVisible();

    const groupTwoBadge = groupTwoItem.getByTestId("conversation-unread-badge");
    await expect(groupTwoBadge).toBeVisible();
    await expect(groupTwoBadge).toHaveText("5");

    const readErrorIndicator = getReadErrorIndicator(page);
    await expect(readErrorIndicator).toBeVisible();

    const screenshotPath = testInfo.outputPath("read-02-failed-read-keeps-badge.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("READ-04: read A response while on B cannot clear B", async ({ page }, testInfo: TestInfo) => {
    let releaseGroupOneReadGate: () => void = () => {};
    const groupOneReadGatePromise = new Promise<void>((resolve) => {
      releaseGroupOneReadGate = resolve;
    });

    let releaseGroupTwoReadGate: () => void = () => {};
    const groupTwoReadGatePromise = new Promise<void>((resolve) => {
      releaseGroupTwoReadGate = resolve;
    });

    await setupDeterministicMocks(page);

    await page.route("**/api/weibo/read*", async (route, requestItem) => {
      const payload = JSON.parse(requestItem.postData() || "{}");
      const targetId = String(payload.id || "");

      if (targetId === "101") {
        await groupOneReadGatePromise;
      }
      if (targetId === "202") {
        await groupTwoReadGatePromise;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          accountId: SYNTHETIC_ACCOUNT_ID,
          conversationKey: (payload.isGroup ? "group:" : "dm:") + targetId,
        }),
      });
    });

    await page.goto("/");

    await expect(getMessageItem(page, "1001")).toBeVisible();

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    await expect(getMessageItem(page, "2001")).toBeVisible();

    const groupTwoBadge = groupTwoItem.getByTestId("conversation-unread-badge");
    await expect(groupTwoBadge).toBeVisible();
    await expect(groupTwoBadge).toHaveText("5");

    const directMessageItem = getConversationItem(page, false, "303");
    const directMessageBadge = directMessageItem.getByTestId("conversation-unread-badge");
    await expect(directMessageBadge).toBeVisible();
    await expect(directMessageBadge).toHaveText("2");

    releaseGroupOneReadGate();

    await expect(groupTwoBadge).toBeVisible();
    await expect(groupTwoBadge).toHaveText("5");
    await expect(directMessageBadge).toBeVisible();
    await expect(directMessageBadge).toHaveText("2");

    releaseGroupTwoReadGate();

    await expect(groupTwoBadge).not.toBeVisible();
    await expect(directMessageBadge).toBeVisible();
    await expect(directMessageBadge).toHaveText("2");

    const screenshotPath = testInfo.outputPath("read-04-read-a-response-cannot-clear-b.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("READ-03: no auto read on failed load, hidden tab if feasible", async ({ page }, testInfo: TestInfo) => {
    const recordedReads: string[] = [];

    await setupDeterministicMocks(page, {
      onReadCall: (call) => {
        recordedReads.push(call.id);
      },
    });

    await page.route("**/api/weibo/messages*id=202*", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "LOAD_ERROR", message: "Failed to load messages" },
        }),
      });
    });

    await page.goto("/");

    const groupTwoItem = getConversationItem(page, true, "202");
    await groupTwoItem.click();

    const errorIndicator = getErrorIndicator(page);
    await expect(errorIndicator).toBeVisible();

    const groupTwoBadge = groupTwoItem.getByTestId("conversation-unread-badge");
    await expect(groupTwoBadge).toBeVisible();

    const groupTwoReads = recordedReads.filter((id) => id === "202");
    expect(groupTwoReads).toHaveLength(0);

    const screenshotPath = testInfo.outputPath("read-03-no-read-on-failed-load.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("DATA-01: same-second messages, poll dedupe, and history boundary dedupe", async ({ page }, testInfo: TestInfo) => {
    const customMessagesWithSameSecond = {
      ok: true,
      accountId: SYNTHETIC_ACCOUNT_ID,
      conversationKey: "group:101",
      messages: [
        {
          id: "5001",
          mid: "5001",
          text: "同秒消息甲",
          content: "同秒消息甲",
          time: 1700000555,
          sender_id: "9001",
          sender_screen_name: "成员A",
          isSelf: false,
        },
        {
          id: "5002",
          mid: "5002",
          text: "同秒消息乙",
          content: "同秒消息乙",
          time: 1700000555,
          sender_id: "9002",
          sender_screen_name: "成员B",
          isSelf: false,
        },
      ],
      hasMore: true,
      nextCursor: "5001",
    };

    await setupDeterministicMocks(page, {
      contactsResponse: {
        ok: true,
        accountId: SYNTHETIC_ACCOUNT_ID,
        contacts: [
          {
            ...SYNTHETIC_CONTACT_GROUP_101,
            unread_count: 0,
            hasMention: false,
          },
          SYNTHETIC_CONTACT_GROUP_202,
          SYNTHETIC_CONTACT_DM_303,
        ],
      },
      messagesMap: {
        "101": customMessagesWithSameSecond,
      },
      historyMessagesMap: {
        "101": {
          ok: true,
          accountId: SYNTHETIC_ACCOUNT_ID,
          conversationKey: "group:101",
          messages: [
            {
              id: "5000",
              mid: "5000",
              text: "边界更早消息",
              content: "边界更早消息",
              time: 1700000500,
              sender_id: "9001",
              sender_screen_name: "成员A",
              isSelf: false,
            },
            {
              id: "5001",
              mid: "5001",
              text: "同秒消息甲",
              content: "同秒消息甲",
              time: 1700000555,
              sender_id: "9001",
              sender_screen_name: "成员A",
              isSelf: false,
            },
          ],
          hasMore: false,
          nextCursor: null,
        },
      },
    });

    await page.goto("/");

    const firstMessage = getMessageItem(page, "5001");
    const secondMessage = getMessageItem(page, "5002");
    await expect(firstMessage).toBeVisible();
    await expect(secondMessage).toBeVisible();

    const historyResponsePromise = page.waitForResponse((response) =>
      response.url().includes("/api/weibo/messages") && response.url().includes("maxMid")
    );
    await requestOlder(page);
    await historyResponsePromise;

    const earlierMessage = getMessageItem(page, "5000");
    await expect(earlierMessage).toBeVisible();

    const boundaryDuplicates = page.getByTestId("message-5001");
    await expect(boundaryDuplicates).toHaveCount(1);

    const screenshotPath = testInfo.outputPath("data-01-same-second-and-dedupe.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("UX-01: opening unread divider remains visible after auto read", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page);

    await page.goto("/");

    const groupOneItem = getConversationItem(page, true, "101");
    await expect(groupOneItem).toBeVisible();

    await expect(getMessageItem(page, "1001")).toBeVisible();

    const unreadDivider = getUnreadDivider(page);
    await expect(unreadDivider).toBeVisible();

    const groupOneBadge = groupOneItem.getByTestId("conversation-unread-badge");
    await expect(groupOneBadge).not.toBeVisible();

    await expect(unreadDivider).toBeVisible();

    const screenshotPath = testInfo.outputPath("ux-01-unread-divider-persists.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("group previews include their sender and direct messages omit it", async ({ page }) => {
    await setupDeterministicMocks(page);
    await page.goto("/");
    await expect(getConversationItem(page, true, "202")).toContainText("成员B：群B最新消息");
    const directMessage = getConversationItem(page, false, "303");
    await expect(directMessage).toContainText("私信最新消息");
    await expect(directMessage).not.toContainText("用户小明：私信最新消息");
  });

  test("current account supplies the sidebar and outgoing message avatar", async ({ page }) => {
    const own = {
      ...SYNTHETIC_MESSAGES_GROUP_101.messages[0],
      sender_id: SYNTHETIC_ACCOUNT_ID,
      from_uid: SYNTHETIC_ACCOUNT_ID,
      isSelf: true,
    };
    await setupDeterministicMocks(page, {
      messagesMap: { "101": { ...SYNTHETIC_MESSAGES_GROUP_101, messages: [own] } },
    });
    await page.goto("/");
    const identity = page.getByTestId("account-identity");
    await expect(identity).toContainText("测试账号");
    const ownAvatar = getMessageItem(page, own.id).getByRole("img", { name: "测试账号" });
    await expect(ownAvatar).toBeVisible();
    await expect(identity.getByRole("img")).toHaveAttribute("src", await ownAvatar.getAttribute("src") ?? "");
  });

  test("a profile for a different account never replaces the fallback", async ({ page }) => {
    await setupDeterministicMocks(page);
    await page.route("**/api/weibo/profile", route => route.fulfill({
      json: { ok: true, accountId: "other", profile: { name: "别的账号", screen_name: "别的账号", avatar: "" } },
    }));
    const response = page.waitForResponse("**/api/weibo/profile");
    await page.goto("/");
    await response;
    await expect(getMessageItem(page, "1001")).toBeVisible();
    await expect(page.getByTestId("account-identity")).toContainText("我的微博");
    await expect(page.getByText("别的账号")).toHaveCount(0);
  });

  test("switching and signing out clear the previous profile before the next one arrives", async ({ page }) => {
    await setupDeterministicMocks(page);
    await page.addInitScript(() => {
      Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
        invoke: async () => ({ has_session: true, cookie_count: 2 }),
      } });
    });
    await page.goto("/");
    const identity = page.getByTestId("account-identity");
    await expect(identity).toContainText("测试账号");
    await page.getByRole("button", { name: "通知与系统偏好设置" }).click();

    const accountId = "second-test-account";
    await page.route("**/api/weibo/contacts*", route => route.fulfill({
      json: { ...SYNTHETIC_CONTACTS_RESPONSE, accountId, contacts: [] },
    }));
    let release: () => void = () => {};
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/weibo/profile", async route => {
      await pending;
      await route.fulfill({
        json: { ok: true, accountId, profile: { name: "新昵称", screen_name: "新昵称", avatar: "" } },
      });
    });
    const lookup = page.waitForRequest("**/api/weibo/profile");
    await page.getByTestId("settings-login").click();
    await lookup;
    await expect(identity).toContainText("我的微博");
    release();
    await expect(identity).toContainText("新昵称");
    await page.getByTestId("settings-logout").click();
    await expect(identity).toContainText("我的微博");
  });

  test("UX-02: the offline banner appears only while the upstream is unreachable", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page);
    await page.goto("/");
    await expect(getMessageItem(page, "1001")).toBeVisible();
    await expect(page.getByTestId("upstream-offline")).toHaveCount(0);
    const onlineBadge = page.getByText("在线", { exact: true });
    await expect(onlineBadge).toHaveCount(0);

    // Every read-through route reports the same reachability, so the banner cannot be
    // flipped back by whichever response happens to land last.
    const offline = (payload: Record<string, unknown>) => async (route: Route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...payload, upstream: SYNTHETIC_UPSTREAM_UNREACHABLE }),
      });
    };
    await page.route("**/api/weibo/contacts*", offline(SYNTHETIC_CONTACTS_RESPONSE));
    await page.route("**/api/weibo/messages*", offline(SYNTHETIC_MESSAGES_GROUP_101));
    await page.route("**/api/weibo/poll*", offline({
      ok: true,
      accountId: SYNTHETIC_ACCOUNT_ID,
      conversationKey: "group:101",
      newMessages: [],
    }));
    await page.reload();

    const banner = page.getByTestId("upstream-offline");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("本地历史");
    await expect(onlineBadge).toHaveCount(0);
    await expect(page.getByText("● 微博数据已连通")).toHaveCount(0);
    // Conversations still render from the served history while the banner is up.
    await expect(getMessageItem(page, "1001")).toBeVisible();

    const screenshotPath = testInfo.outputPath("ux-02-upstream-offline-banner.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("RENDER-01: a multi-line body keeps every line break", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");

    const body = getMessageBodyText(page, "8001");
    await expect(body).toBeVisible();
    // The defect was structural, not textual: the body reached the DOM intact and HTML collapsed
    // it, so the assertion has to be about the rendered whitespace rule.
    await expect(body).toHaveCSS("white-space", "pre-wrap");
    expect(await body.textContent()).toContain("\n第二行内容\n第三行内容");

    const screenshotPath = testInfo.outputPath("render-01-multiline-body.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("RENDER-02: a sub_type 101 platform tip renders as a notice and never as a recall", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");

    const notice = getMessageItem(page, "8002");
    // It is present at all: the render layer no longer drops a message for containing 粉丝群.
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute("data-message-kind", "system-notice");
    await expect(notice).toContainText("本周的阅读清单已发布");
    await expect(notice).not.toContainText("已撤回");
    // A notice is a centred hint, not a chat bubble.
    await expect(notice.locator('[data-slot="message-bubble"]')).toHaveCount(0);
    await expect(getMessagePane(page).getByText("已撤回")).toHaveCount(0);

    const screenshotPath = testInfo.outputPath("render-02-system-notice-not-recalled.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("RENDER-03: a mixed text and image message renders both halves", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");

    const mixed = getMessageItem(page, "8003");
    await expect(mixed).toBeVisible();
    await expect(getMessageBodyText(page, "8003")).toHaveText("早上发的这三个都不错");

    const image = mixed.locator('[data-slot="message-image"] img');
    await expect(image).toHaveCount(1);
    await expect(image).toBeVisible();
    const imageSource = await image.getAttribute("src");
    const requested = new URL(imageSource!, page.url());
    expect(requested.pathname).toBe("/api/message-image");
    expect(requested.searchParams.get("accountId")).toBe(SYNTHETIC_ACCOUNT_ID);
    expect(requested.searchParams.get("url")).toContain("mixed-body-sample.jpg");

    // The `src` attribute proves only that we asked for the right URL. `naturalWidth` is the
    // browser telling us it decoded real bytes: a 404, a wrong content-type or a dead proxy all
    // leave it at 0 while the element stays "visible" and the attribute stays correct.
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);
    expect(await image.evaluate((element: HTMLImageElement) => element.complete)).toBe(true);

    const screenshotPath = testInfo.outputPath("render-03-text-and-image.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("RENDER-04: every avatar the proxy serves is decoded, and a source-less one falls back", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");
    await expect(getMessageItem(page, "8004")).toBeVisible();

    // Every avatar that resolved to a source must have decoded; a still-loading one is a failure
    // here too, which is why this polls rather than reading once.
    const avatars = page.locator('[data-slot="avatar-image"]');
    await expect(avatars.first()).toBeVisible();
    await expect
      .poll(() =>
        avatars.evaluateAll((elements) =>
          elements.filter((element) => (element as HTMLImageElement).naturalWidth === 0).length
        )
      )
      .toBe(0);

    const proxied = await avatars.evaluateAll((elements) =>
      elements.map((element) => (element as HTMLImageElement).currentSrc)
    );
    expect(proxied.length).toBeGreaterThan(0);
    // Weibo image hosts reject cross-origin reads, so nothing may be requested directly.
    expect(proxied.every((source) => source.includes("/api/avatar?url="))).toBe(true);

    // A sender the fixture gives no avatar for must show initials rather than a broken image.
    const fallbacks = page.locator('[data-slot="avatar-fallback"]');
    await expect(fallbacks.first()).toBeVisible();

    const screenshotPath = testInfo.outputPath("render-04-avatars-decoded.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("AUTH-01: a missing or expired session offers a login, not a retry", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page);
    // Registered after the defaults so it wins: Playwright matches the most recent route first.
    let code = "SESSION_MISSING";
    await page.route("**/api/weibo/contacts*", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, error: { code, message: "Weibo session cookie is not configured" } }),
      });
    });

    await page.goto("/");

    const prompt = page.getByTestId("session-prompt");
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText("尚未登录微博");
    // The upstream's English sentence is not what a reader should be asked to act on.
    await expect(prompt).not.toContainText("cookie");
    await expect(page.getByTestId("session-login")).toContainText("登录微博");

    // An expired session is the same exit but a different sentence.
    code = "SESSION_EXPIRED";
    await page.getByTestId("session-login").click();
    await expect(prompt).toContainText("登录已过期", { timeout: 15000 });
    await expect(page.getByTestId("session-login")).toBeVisible();

    const screenshotPath = testInfo.outputPath("auth-01-login-prompt.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("removes the old message toast in the first DOM update showing a login prompt", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "Notification", { value: { permission: "denied" } });
      Object.defineProperty(window, "AudioContext", { value: undefined });
    });
    const group = { ...SYNTHETIC_CONTACT_GROUP_202 };
    await setupDeterministicMocks(page, {
      contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE, contacts: [
        { ...SYNTHETIC_CONTACT_GROUP_101, unread_count: 0 }, group,
      ] },
    });
    await page.route("**/api/weibo/messages*id=202*", route => route.fulfill({
      status: 401, json: { ok: false, error: { code: "SESSION_MISSING", message: "signed out" } },
    }));
    await page.goto("/");
    await expect(getMessageItem(page, "1001")).toBeVisible();
    group.message = { ...group.message, id: "2002", mid: "2002", text: "Old reminder", content: "Old reminder" };
    group.unread_count++;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const oldCard = page.getByRole("status").filter({ hasText: "Old reminder" });
    await expect(oldCard).toBeVisible();

    const overlap = await getConversationItem(page, true, "202").evaluate(button => new Promise<boolean>(resolve => {
      if (!(button instanceof HTMLButtonElement)) throw new Error("Missing conversation button");
      const observer = new MutationObserver(() => {
        if (!document.querySelector('[data-testid="session-prompt"]')) return;
        observer.disconnect();
        resolve(Array.from(document.querySelectorAll('[role="status"]')).some(card => card.textContent.includes("Old reminder")));
      });
      observer.observe(document.body, { childList: true, subtree: true });
      button.click();
    }));
    expect(overlap).toBe(false);
    await expect(oldCard).toHaveCount(0);
  });

  test("AUTH-03: cached history still offers re-login and recovers after authentication", async ({ page }) => {
    await setupDeterministicMocks(page);
    let expired = true;
    const respond = (payload: Record<string, unknown>) => async (route: Route) => {
      await route.fulfill({ json: { ...payload, upstream: expired
        ? { status: "unreachable", fetchedAt: null, error: { code: "SESSION_EXPIRED", message: "expired" } }
        : SYNTHETIC_UPSTREAM_OK } });
    };
    await page.route("**/api/weibo/contacts*", respond(SYNTHETIC_CONTACTS_RESPONSE));
    await page.route("**/api/weibo/messages*", respond(SYNTHETIC_MESSAGES_GROUP_101));
    await page.route("**/api/weibo/poll*", respond({
      ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101", newMessages: [],
    }));
    // Simulate the IPC boundary only; native login has its separate window/HTTP regression gate.
    await page.addInitScript(() => {
      Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {
        invoke: async () => ({ has_session: true, cookie_count: 2 }),
      } });
    });
    await page.goto("/");
    await expect(getMessageItem(page, "1001")).toBeVisible();
    await expect(page.getByTestId("session-prompt")).toContainText("登录已过期");
    await expect(page.getByTestId("upstream-offline")).toHaveCount(0);
    expired = false;
    await page.getByTestId("session-login").click();
    await expect(page.getByTestId("session-prompt")).toHaveCount(0);
    await expect(getMessageItem(page, "1001")).toBeVisible();
    await expect(page.getByTestId("upstream-offline")).toHaveCount(0);
  });

  test("AUTH-02: settings carry the account controls, and a browser says so instead of failing", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page);
    await page.goto("/");
    await expect(getConversationItem(page, true, "101")).toBeVisible();

    await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
    const account = page.getByTestId("settings-account");
    await expect(account).toBeVisible();
    await expect(account).toContainText("微博账号");

    // Signed in, so the pair is "switch account" + "sign out".
    await expect(page.getByTestId("settings-login")).toContainText("重新登录");
    await expect(page.getByTestId("settings-logout")).toBeVisible();

    // There is no Tauri bridge in a browser. The app has to say that, not fail silently.
    await page.getByTestId("settings-login").click();
    await expect(page.getByText("请在桌面版应用中登录")).toBeVisible({ timeout: 15000 });

    const screenshotPath = testInfo.outputPath("auth-02-account-settings.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("BUILD-01: settings identifies the build serving this window", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page);
    // A packaged build: the stamp must show the short revision and the packaging time, because
    // telling two identical-looking builds apart is the entire point of it existing.
    await page.route("**/api/desktop/health", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          service: "weibo-im-desktop",
          version: "1.2.0-preview.3",
          buildId: "test-build-id",
          revision: "99fbe9d9ce940e6fa42956aab21d46a9e2b753be",
          system: "Windows NT 10.0.26100",
          architecture: "arm64",
          cookie: "private-cookie-fixture",
          message: "private-message-fixture",
          builtAt: "2026-09-08T00:12:00.000Z",
          commitAt: "2026-09-07T23:59:00.000Z",
        }),
      });
    });

    await page.goto("/");
    const stamp = page.getByTestId("build-stamp");
    await expect(stamp).toHaveCount(0);
    await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
    await expect(stamp).toBeVisible();
    await expect(stamp).toContainText("版本 1.2.0-preview.3");
    await expect(stamp).toContainText("99fbe9d");
    await expect(stamp).toContainText("构建");
    // The full revision stays in the DOM so a screenshot is not the only way to report it.
    await expect(stamp).toHaveAttribute("data-revision", "99fbe9d9ce940e6fa42956aab21d46a9e2b753be");

    const feedback = page.getByRole("link", { name: "反馈问题" });
    const prefill = new URL((await feedback.getAttribute("href"))!).searchParams.get("diagnostics")!;
    expect(prefill).toContain("系统: Windows NT 10.0.26100\nCPU: arm64");
    expect(prefill).not.toContain("private-");
    const diagnostics = page.getByRole("button", { name: "诊断信息", exact: true });
    await diagnostics.click();
    const preview = page.getByRole("textbox", { name: "诊断摘要" });
    await expect(preview).toHaveValue(prefill);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const copy = page.getByRole("button", { name: "复制诊断信息" });
    await copy.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(prefill);
    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); };
    });
    await copy.click();
    await expect(preview).toBeFocused();
    expect(await preview.evaluate(field => {
      const text = field as HTMLTextAreaElement;
      return text.value.slice(text.selectionStart, text.selectionEnd);
    })).toBe(prefill);
    await page.keyboard.press("Escape");
    await expect(diagnostics).toBeFocused();

    const screenshotPath = testInfo.outputPath("build-01-stamp.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("BUILD-02: an unpackaged server says so rather than inventing a version", async ({ page }) => {
    await setupDeterministicMocks(page);
    await page.route("**/api/desktop/health", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          service: "weibo-im-desktop",
          buildId: "development",
          revision: "development",
          builtAt: null,
          commitAt: null,
        }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
    const stamp = page.getByTestId("build-stamp");
    await expect(stamp).toBeVisible();
    await expect(stamp).toContainText("开发模式");
  });

  test("SEARCH-01: a hit is counted, highlighted in the stream and jumped to on click", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");
    await expect(getMessageItem(page, "8004")).toBeVisible();

    await getSearchToggle(page).click();
    await expect(getSearchInput(page)).toBeVisible();
    await getSearchInput(page).fill("三个");

    await expect(page.getByTestId("message-search-count")).toContainText("1 条匹配");

    const results = page.getByTestId("message-search-result");
    await expect(results).toHaveCount(1);
    await expect(results.first()).toContainText("早上发的这三个都不错");

    // The same query paints the stream, not only the result list.
    await expect(getMessageItem(page, "8003").locator("mark")).toHaveText("三个");

    await results.first().click();
    await expect(getMessageItem(page, "8003")).toBeInViewport();

    const screenshotPath = testInfo.outputPath("search-01-hit-and-jump.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("message links preserve the author boundary, cross-link search marks and shared post metadata", async ({ page }) => {
    const url = "https://weibo.com/123/Example";
    const messages = [
      { id: "8111", time: 1700000010, sender_screen_name: "读书小组长", text: "Hello" },
      { id: "8112", time: 1700000020, sender_screen_name: "Reader",
        text: "@读书小组长看起来你利用Agent\nhttps://example.org/article [太开心]" },
      { id: "8113", time: 1700000030, sender_screen_name: "Reader", text: url,
        url_objects: [{ url_ori: url, status: { user: { screen_name: "Example author" }, text: "Example excerpt" } }] },
      { id: "8114", time: 1700000040, sender_screen_name: "Reader", media_type: 0, text: "Read http://t.cn/example",
        url_objects: [{ url_ori: "http://t.cn/example", info: { url_long: "https://mp.weixin.qq.com/s/example" } }] },
    ];
    await setupDeterministicMocks(page, {
      messagesMap: { "101": { ...RENDER_MESSAGES_GROUP_101, messages } },
    });
    await page.goto("/");
    const row = getMessageItem(page, "8112");
    const mention = row.getByRole("link", { name: "@读书小组长", exact: true });
    await expect(mention).toHaveAttribute("href", "https://weibo.com/n/" + encodeURIComponent("读书小组长"));
    await expect(mention).toHaveAttribute("target", "_blank");
    await expect(row.getByRole("link", { name: "https://example.org/article" })).toHaveAttribute("target", "_blank");
    await expect(row.getByAltText("[太开心]")).toBeVisible();
    const share = getMessageItem(page, "8113");
    await expect(share.locator('[data-slot="message-text"]')).toHaveCount(0);
    await expect(share.getByRole("link")).toHaveAttribute("href", url);
    await expect(share.getByRole("link")).toContainText("Example author");
    await expect(share.getByRole("link")).toContainText("Example excerpt");
    const expanded = getMessageItem(page, "8114");
    await expect(expanded.getByRole("link", { name: "网页链接", exact: true })).toHaveAttribute(
      "href", "https://weibo.cn/sinaurl?u=" + encodeURIComponent("https://mp.weixin.qq.com/s/example"));
    await expect(expanded.locator('[data-slot="message-link-card"]')).toHaveCount(0);

    await getSearchToggle(page).click();
    await getSearchInput(page).fill("组长看起来");
    await expect(page.getByTestId("message-search-result")).toHaveCount(1);
    await expect(mention.locator("mark")).toHaveText("组长");
    await expect(row.locator("mark")).toHaveText(["组长", "看起来"]);
  });

  test("SEARCH-02: the coverage hint and the extend control report how far back the search reached", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");
    await expect(getMessageItem(page, "8004")).toBeVisible();

    await getSearchToggle(page).click();

    const coverage = page.getByTestId("message-search-coverage");
    await expect(coverage).toBeVisible();
    await expect(coverage).toContainText("已加载消息最早至");
    // Unambiguous about the date it reached, not just the time of day.
    await expect(coverage).toContainText(/\d{4}年\d{1,2}月\d{1,2}日/);

    const extend = page.getByTestId("message-search-extend");
    await expect(extend).toBeVisible();
    await expect(extend).toContainText("继续搜索更早消息");
    await expect(extend).toBeEnabled();
    await expect(page.getByTestId("message-search-exhausted")).toHaveCount(0);

    // A conversation whose history is exhausted swaps the control for the terminal message.
    await getConversationItem(page, true, "202").click();
    await expect(getMessageItem(page, "2001")).toBeVisible();
    await getSearchToggle(page).click();
    await expect(page.getByTestId("message-search-exhausted")).toContainText("没有更早的消息");
    await expect(page.getByTestId("message-search-extend")).toHaveCount(0);

    const screenshotPath = testInfo.outputPath("search-02-coverage-and-extend.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("SEARCH-03: the keyboard opens, walks and dismisses the search", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
    });

    await page.goto("/");
    await expect(getMessageItem(page, "8004")).toBeVisible();

    await page.keyboard.press("ControlOrMeta+f");
    await expect(getSearchInput(page)).toBeVisible();

    await getSearchInput(page).fill("一");
    await expect(page.getByTestId("message-search-count")).toContainText("2 条匹配");

    const results = page.getByTestId("message-search-result");
    await expect(results).toHaveCount(2);
    await expect(results.first()).toHaveAttribute("data-active", "true");

    const input = getSearchInput(page);
    await input.dispatchEvent("compositionstart");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(input).toBeFocused();
    await expect(results.first()).toHaveAttribute("data-active", "true");
    await expect(page.getByRole("button", { name: "返回原位置" })).toHaveCount(0);
    await input.dispatchEvent("compositionend");

    // The search bar has a clear button, the speaker combobox and its scrollable suggestion
    // list before the close button; walk the keyboard focus until the close button is reached.
    const closeButton = page.getByTestId("message-search-close");
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("message-search-clear")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("message-search-speaker")).toBeFocused();
    for (let step = 0; step < 10; step += 1) {
      await page.keyboard.press("Tab");
      if (await closeButton.evaluate(el => el === document.activeElement)) break;
    }
    await expect(closeButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(input).toHaveCount(0);
    await expect(getSearchToggle(page)).toBeFocused();
    await expect(page.getByRole("button", { name: "返回原位置" })).toHaveCount(0);

    await getSearchToggle(page).click();
    await input.fill("一");
    await expect(results).toHaveCount(2);
    await page.keyboard.press("ArrowDown");
    await expect(results.nth(1)).toHaveAttribute("data-active", "true");

    await page.keyboard.press("Enter");
    await expect(getMessageItem(page, "8001")).toBeInViewport();

    await page.keyboard.press("Escape");
    await expect(getSearchInput(page)).toHaveCount(0);

    // Dismissing clears the query, so reopening does not resurrect the previous search.
    await getSearchToggle(page).click();
    await expect(getSearchInput(page)).toHaveValue("");

    const screenshotPath = testInfo.outputPath("search-03-keyboard.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("SEARCH-04: extending the window widens the search until history runs out", async ({ page }, testInfo: TestInfo) => {
    await setupDeterministicMocks(page, {
      messagesMap: { "101": RENDER_MESSAGES_GROUP_101 },
      historyMessagesMap: {
        "101": {
          ok: true,
          accountId: SYNTHETIC_ACCOUNT_ID,
          conversationKey: "group:101",
          messages: [
            {
              id: "7900",
              mid: "7900",
              text: "更早的那三个方案我再想想",
              content: "更早的那三个方案我再想想",
              time: 1700000300,
              sender_id: "9002",
              from_uid: "9002",
              sender_screen_name: "成员B",
              isSelf: false,
            },
          ],
          upstream: SYNTHETIC_UPSTREAM_OK,
          hasMore: false,
          nextCursor: null,
        },
      },
    });

    await page.goto("/");
    await expect(getMessageItem(page, "8004")).toBeVisible();

    await getSearchToggle(page).click();
    await getSearchInput(page).fill("三个");
    await expect(page.getByTestId("message-search-count")).toContainText("1 条匹配");

    const coverage = page.getByTestId("message-search-coverage");
    const coverageBeforeExtend = await coverage.textContent();

    const extendButton = page.getByTestId("message-search-extend");
    await getSearchInput(page).press("Tab");
    for (let step = 0; step < 8; step += 1) {
      if (await extendButton.evaluate(el => el === document.activeElement)) break;
      await page.keyboard.press("Tab");
    }
    await expect(extendButton).toBeFocused();
    await page.keyboard.press("Enter");

    // The pages are appended to the loaded window, so the match set grows without a re-search.
    await expect(page.getByTestId("message-search-count")).toContainText("2 条匹配");
    await expect(page.getByTestId("message-search-result")).toHaveCount(2);
    await expect(getMessageItem(page, "7900")).toBeAttached();

    // The window now reaches further back, and the control retires once there is nothing left.
    await expect(coverage).not.toHaveText(coverageBeforeExtend || "");
    await expect(page.getByTestId("message-search-exhausted")).toContainText("没有更早的消息");
    await expect(page.getByTestId("message-search-extend")).toHaveCount(0);
    await expect(page.getByTestId("message-search-error")).toHaveCount(0);

    const screenshotPath = testInfo.outputPath("search-04-extend-until-exhausted.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });
});
