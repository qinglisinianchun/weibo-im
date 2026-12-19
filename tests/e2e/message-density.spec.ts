import { test, expect, Page, TestInfo } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import {
  SYNTHETIC_ACCOUNT_ID,
  SYNTHETIC_CONTACTS_RESPONSE,
  SYNTHETIC_CONTACT_GROUP_101,
  SYNTHETIC_UPSTREAM_OK,
} from "../fixtures/synthetic-data";

/**
 * The dense message stream (S-43).
 *
 * Three rules, and this suite exists because all three are invisible to a unit test: every bubble
 * carries its own clock in the corner; identity (avatar + sender line) is drawn once per run
 * rather than once per message; and a run ends at a change of sender, a change of calendar day, or
 * anything that interrupts the column.
 */

/** Local wall-clock time as the unix seconds the wire format uses. */
function localSeconds(date: Date, hour: number, minute: number): number {
  const stamp = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute, 0);
  return Math.floor(stamp.getTime() / 1000);
}

function daysAgo(count: number): Date {
  const date = new Date();
  date.setDate(date.getDate() - count);
  return date;
}

interface FixtureMessage {
  id: string;
  text: string;
  time: number;
  senderId: string;
  senderName: string;
  isSelf?: boolean;
  imageUrl?: string;
  subType?: number;
}

function toWireMessage(message: FixtureMessage): Record<string, unknown> {
  return {
    id: message.id,
    mid: message.id,
    text: message.text,
    content: message.text,
    time: message.time,
    sender_id: message.senderId,
    from_uid: message.senderId,
    sender_screen_name: message.senderName,
    isSelf: Boolean(message.isSelf),
    ...(message.imageUrl ? { imageUrl: message.imageUrl } : {}),
    ...(message.subType ? { sub_type: message.subType } : {}),
  };
}

const YESTERDAY = daysAgo(1);
const TODAY = new Date();

/**
 * One conversation shaped around the grouping rules: a three-message run from one sender on the
 * previous day, the same sender opening the next day (a day change has to re-introduce him even
 * though nothing else changed), a second sender, a notice cutting a run in half, a reply of our
 * own, and an image-terminated body — the one shape with no paragraph for the clock to join.
 */
const DENSITY_MESSAGES: FixtureMessage[] = [
  { id: "7001", text: "昨天读完了第一章，记了几条笔记", time: localSeconds(YESTERDAY, 10, 59), senderId: "9001", senderName: "河湾组员" },
  { id: "7002", text: "我把书目放到了共享清单", time: localSeconds(YESTERDAY, 13, 13), senderId: "9001", senderName: "河湾组员" },
  { id: "7003", text: "先看新版的目录，旧版有一章顺序不同", time: localSeconds(YESTERDAY, 13, 24), senderId: "9001", senderName: "河湾组员" },
  { id: "7004", text: "我周末会整理这周读书会的问题。大家可以先在群里留言，想讨论哪个章节都行。等周一我们按主题整理，再一起挑选下次读书会的资料。", time: localSeconds(TODAY, 9, 5), senderId: "9001", senderName: "河湾组员" },
  { id: "7005", text: "我也记了两条问题", time: localSeconds(TODAY, 9, 7), senderId: "9002", senderName: "成员B" },
  { id: "7006", text: "群通知：本周的阅读清单已发布", time: localSeconds(TODAY, 9, 8), senderId: "0", senderName: "粉丝群助手", subType: 101 },
  { id: "7007", text: "稍后补上页码", time: localSeconds(TODAY, 9, 9), senderId: "9002", senderName: "成员B" },
  { id: "7008", text: "已经记下了", time: localSeconds(TODAY, 10, 20), senderId: String(SYNTHETIC_ACCOUNT_ID), senderName: "我", isSelf: true },
  { id: "7009", text: "", time: localSeconds(TODAY, 10, 21), senderId: "9001", senderName: "河湾组员", imageUrl: "https://wx1.sinaimg.cn/large/density-sample.jpg" },
];

const DENSITY_GROUP_101 = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:101",
  messages: DENSITY_MESSAGES.map(toWireMessage),
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: false,
  nextCursor: null,
};

function getMessageItem(page: Page, messageId: string) {
  return page.getByTestId("message-" + messageId);
}

/** The identity block is the avatar; a continued row keeps only a spacer in that column. */
function getAvatar(page: Page, messageId: string) {
  return getMessageItem(page, messageId).locator('[data-slot="avatar"]');
}

function getClock(page: Page, messageId: string) {
  return getMessageItem(page, messageId).locator('[data-slot="message-time"]');
}

async function openDenseConversation(page: Page) {
  await setupDeterministicMocks(page, {
    messagesMap: { "101": DENSITY_GROUP_101 },
    // No unread count on this conversation: the unread divider would otherwise land inside the
    // stream and break a run for a reason this suite is not testing.
    contactsResponse: {
      ...SYNTHETIC_CONTACTS_RESPONSE,
      contacts: [
        { ...SYNTHETIC_CONTACT_GROUP_101, unread_count: 0 },
        ...SYNTHETIC_CONTACTS_RESPONSE.contacts.slice(1),
      ],
    },
  });
  await page.goto("/");
  await expect(getMessageItem(page, "7009")).toBeVisible();
}

test.describe("S-43 dense message stream", () => {
  test("DENSE-01: every bubble carries its own timestamp, in the corner", async ({ page }) => {
    await openDenseConversation(page);

    for (const message of DENSITY_MESSAGES) {
      if (message.subType === 101) {
        // A notice is a centred hint, not a bubble: it has no corner to put a clock in.
        continue;
      }
      const clock = getClock(page, message.id);
      await expect(clock).toHaveCount(1);
      // Today is bare clock; any other day says which day, as it did before the move to the
      // corner. A row from yesterday showing only `13:13` is the regression this pins.
      const isToday = message.time >= localSeconds(TODAY, 0, 0);
      await expect(clock).toHaveText(isToday ? /^\d{2}:\d{2}$/ : /^昨天\d{2}:\d{2}$/);
    }

    /*
     * "Bottom-right corner" measured on the message that wraps: the clock has to end up on the
     * last line of a multi-line body, tight against both the bottom and the right inner edge. The
     * tolerance is one line of padding — enough for the bubble's own inset, far short of the row a
     * clock would occupy if it stopped sharing the final line.
     */
    const bubble = await getMessageItem(page, "7004")
      .locator('[data-slot="message-bubble"]')
      .boundingBox();
    const clock = await getClock(page, "7004").boundingBox();
    expect(bubble).not.toBeNull();
    expect(clock).not.toBeNull();
    const bubbleBox = bubble!;
    const clockBox = clock!;
    // The body is long enough to wrap; without that this says nothing about "bottom".
    expect(bubbleBox.height).toBeGreaterThan(clockBox.height * 2);
    expect(bubbleBox.y + bubbleBox.height - (clockBox.y + clockBox.height)).toBeLessThan(12);
    expect(clockBox.x + clockBox.width).toBeLessThanOrEqual(bubbleBox.x + bubbleBox.width);
    expect(bubbleBox.x + bubbleBox.width - (clockBox.x + clockBox.width)).toBeLessThan(24);
  });

  test("DENSE-02: identity is drawn once per run and returns at every boundary", async ({ page }) => {
    await openDenseConversation(page);

    // A run: one sender, one day. Only its first row shows the avatar and the sender line.
    await expect(getAvatar(page, "7001")).toHaveCount(1);
    await expect(getMessageItem(page, "7001")).toContainText("河湾组员");
    await expect(getAvatar(page, "7002")).toHaveCount(0);
    await expect(getMessageItem(page, "7002")).not.toContainText("河湾组员");
    await expect(getAvatar(page, "7003")).toHaveCount(0);

    // Same sender, next day: the run ends at midnight, so he is introduced again.
    await expect(getAvatar(page, "7004")).toHaveCount(1);
    await expect(getMessageItem(page, "7004")).toContainText("河湾组员");

    // A different sender always starts a run.
    await expect(getAvatar(page, "7005")).toHaveCount(1);
    await expect(getMessageItem(page, "7005")).toContainText("成员B");

    // 7006 is a centred notice between two messages from 成员B, and nothing else interrupts here:
    // the row after it re-introduces its sender rather than appearing to hang off the notice.
    await expect(page.locator("#unread-divider")).toHaveCount(0);
    await expect(getAvatar(page, "7007")).toHaveCount(1);
  });

  test("DENSE-03: a day separator marks each calendar day once", async ({ page }) => {
    await openDenseConversation(page);

    const separators = page.locator('[data-slot="day-separator"]');
    await expect(separators).toHaveCount(2);
    await expect(separators.nth(0)).toHaveText("昨天");
    await expect(separators.nth(1)).toHaveText("今天");
  });

  test("DENSE-04: the stream uses the pane's width and the image card is compact", async ({ page }, testInfo: TestInfo) => {
    await openDenseConversation(page);

    // The long paragraph is the one that exposed the unused right-hand column.
    const pane = await page.getByTestId("message-pane").boundingBox();
    const row = await getMessageItem(page, "7004").boundingBox();
    expect(pane).not.toBeNull();
    expect(row).not.toBeNull();
    expect(row!.width / pane!.width).toBeGreaterThan(0.8);

    // Half the old 384px edge, and no caption strip under the thumbnail.
    const card = await getMessageItem(page, "7009")
      .locator('[data-slot="message-image"]')
      .boundingBox();
    expect(card).not.toBeNull();
    expect(card!.width).toBeGreaterThan(180);
    expect(card!.width).toBeLessThanOrEqual(200);
    await expect(getMessageItem(page, "7009")).not.toContainText("微博图片");
    await expect(getMessageItem(page, "7009")).not.toContainText("点击放大预览");

    await getMessageItem(page, "7009").scrollIntoViewIfNeeded();
    const screenshotPath = testInfo.outputPath("dense-04-stream.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    expect(screenshotPath).toBeDefined();
  });

  test("DENSE-05: the image card is full size before its bytes arrive, not after", async ({ page }) => {
    /*
     * The card used to be `w-full max-w-48` inside a shrink-to-fit bubble, so its width came from
     * whatever the image contributed: about 33px while a lazy image was still undecoded, snapping
     * to full size only once something forced the decode — which is what opening the viewer did.
     * The reader saw a thumbnail the size of a favicon until they clicked it.
     */
    let releaseImage: () => void = () => {};
    const imageGate = new Promise<void>((resolve) => {
      releaseImage = resolve;
    });

    await setupDeterministicMocks(page, {
      messagesMap: { "101": DENSITY_GROUP_101 },
      contactsResponse: {
        ...SYNTHETIC_CONTACTS_RESPONSE,
        contacts: [
          { ...SYNTHETIC_CONTACT_GROUP_101, unread_count: 0 },
          ...SYNTHETIC_CONTACTS_RESPONSE.contacts.slice(1),
        ],
      },
    });

    // Held back after the mocks are installed, so this route wins for the attachment only.
    await page.route("**/api/avatar*", async (route, requestItem) => {
      const target = new URL(requestItem.url()).searchParams.get("url") ?? "";
      if (!target.includes("density-sample")) {
        await route.fallback();
        return;
      }
      await imageGate;
      // A portrait phone screenshot: the shape whose intrinsic width used to decide the card.
      await route.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="750" height="1624"><rect width="750" height="1624" fill="#7c8ea8"/></svg>',
      });
    });

    await page.goto("/");
    const card = getMessageItem(page, "7009").locator('[data-slot="message-image"]');
    await expect(card).toBeVisible();

    const undecided = await card.boundingBox();
    expect(undecided).not.toBeNull();
    expect(undecided!.width).toBeGreaterThan(180);

    releaseImage();
    await expect
      .poll(() => card.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);

    // And the decode does not move it either: one box in both states.
    const decoded = await card.boundingBox();
    expect(decoded!.width).toBeCloseTo(undecided!.width, 0);
    expect(decoded!.height).toBeCloseTo(undecided!.height, 0);
  });
});
