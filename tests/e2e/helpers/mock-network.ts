import { Page, Route, Request } from "@playwright/test";
import {
  SYNTHETIC_ACCOUNT_ID,
  SYNTHETIC_CONTACTS_RESPONSE,
  SYNTHETIC_MESSAGES_GROUP_101,
  SYNTHETIC_MESSAGES_GROUP_202,
  SYNTHETIC_MESSAGES_DM_303,
  SYNTHETIC_UPSTREAM_OK,
} from "../../fixtures/synthetic-data";

export interface RecordedReadCall {
  id: string;
  isGroup: boolean;
  time: number;
}

export interface NetworkMockOptions {
  contactsResponse?: Record<string, unknown>;
  messagesMap?: Record<string, Record<string, unknown>>;
  historyMessagesMap?: Record<string, Record<string, unknown>>;
  pollResponseMap?: Record<string, Record<string, unknown>>;
  readFailureIds?: Set<string>;
  onReadCall?: (record: RecordedReadCall) => void;
}

/** Read-through routes always answer with `ok` and `upstream`; fixtures may override either. */
function withEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  return { ok: true, upstream: SYNTHETIC_UPSTREAM_OK, ...payload };
}

export async function setupDeterministicMocks(
  page: Page,
  options: NetworkMockOptions = {}
): Promise<{ getRecordedReads: () => RecordedReadCall[] }> {
  const recordedReads: RecordedReadCall[] = [];

  const defaultMessagesMap: Record<string, Record<string, unknown>> = {
    "101": SYNTHETIC_MESSAGES_GROUP_101,
    "202": SYNTHETIC_MESSAGES_GROUP_202,
    "303": SYNTHETIC_MESSAGES_DM_303,
    ...(options.messagesMap || {}),
  };

  /*
   * Stand-in bytes for the image proxy.
   *
   * This used to be a 40x40 rectangle filled with `#E5DFD5` — the same value as the border token,
   * so a loaded image was indistinguishable from an empty box in a screenshot, and nobody could
   * tell a working proxy from a broken one by looking (S-45). The replacement is deliberately
   * loud, carries the requested filename, and is sized from the target: an avatar comes back
   * square, a message attachment comes back landscape. A screenshot now shows whether the bytes
   * arrived, and `naturalWidth` in the specs proves the browser actually decoded them.
   */
  await page.route(/\/api\/(?:avatar|message-image)\?/, async (route: Route, requestItem: Request) => {
    const target = new URL(requestItem.url()).searchParams.get("url") ?? "";
    const label = decodeURIComponent(target).split("/").pop()?.split("?")[0] ?? "image";
    const isAttachment = /msget|\.(jpg|jpeg|png|gif|webp)$/i.test(label);
    const width = isAttachment ? 480 : 96;
    const height = isAttachment ? 300 : 96;
    await route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}">`,
        `<rect width="${String(width)}" height="${String(height)}" fill="#7c8ea8"/>`,
        `<path d="M0 0 L${String(width)} ${String(height)} M${String(width)} 0 L0 ${String(height)}" stroke="#ffffff" stroke-width="6" opacity="0.55"/>`,
        `<text x="50%" y="52%" fill="#ffffff" font-family="monospace" font-size="${isAttachment ? "22" : "14"}" text-anchor="middle">${label.slice(0, 24)}</text>`,
        "</svg>",
      ].join(""),
    });
  });

  await page.route("**/api/weibo/profile", route => route.fulfill({
    json: {
      ok: true,
      accountId: SYNTHETIC_ACCOUNT_ID,
      profile: { name: "测试账号", screen_name: "测试账号", avatar: "https://tvax1.sinaimg.cn/test-self.jpg" },
    },
  }));

  await page.route("**/api/weibo/contacts*", async (route: Route) => {
    const payload = options.contactsResponse || SYNTHETIC_CONTACTS_RESPONSE;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(withEnvelope(payload)),
    });
  });

  await page.route("**/api/weibo/messages*", async (route: Route, requestItem: Request) => {
    const urlObject = new URL(requestItem.url());
    const targetId = urlObject.searchParams.get("id") || "";
    const maxMid = urlObject.searchParams.get("maxMid") || "0";

    if (maxMid !== "0" && options.historyMessagesMap?.[targetId]) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(withEnvelope(options.historyMessagesMap[targetId])),
      });
      return;
    }

    const conversationPayload = defaultMessagesMap[targetId];

    if (conversationPayload) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(withEnvelope(conversationPayload)),
      });
    } else {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "NOT_FOUND", message: "Conversation not found" },
        }),
      });
    }
  });

  await page.route("**/api/weibo/poll*", async (route: Route, requestItem: Request) => {
    const urlObject = new URL(requestItem.url());
    const activeId = urlObject.searchParams.get("activeId") || "";
    const pollCustom = options.pollResponseMap?.[activeId];

    const defaultPoll = {
      ok: true,
      accountId: SYNTHETIC_ACCOUNT_ID,
      conversationKey: activeId ? ("group:" + activeId) : "",
      newMessages: [],
      upstream: SYNTHETIC_UPSTREAM_OK,
    };

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(withEnvelope(pollCustom || defaultPoll)),
    });
  });

  await page.route("**/api/weibo/read*", async (route: Route, requestItem: Request) => {
    let parsedBody: { id?: string; isGroup?: boolean } = {};
    try {
      parsedBody = JSON.parse(requestItem.postData() || "{}");
    } catch {
      parsedBody = {};
    }

    const targetId = String(parsedBody.id || "");
    const targetIsGroup = Boolean(parsedBody.isGroup);

    const callRecord: RecordedReadCall = {
      id: targetId,
      isGroup: targetIsGroup,
      time: Date.now(),
    };
    recordedReads.push(callRecord);
    options.onReadCall?.(callRecord);

    if (options.readFailureIds?.has(targetId)) {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "UPSTREAM_ERROR", message: "Mocked read failure" },
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        accountId: SYNTHETIC_ACCOUNT_ID,
        conversationKey: (targetIsGroup ? "group:" : "dm:") + targetId,
      }),
    });
  });

  return {
    getRecordedReads: () => [...recordedReads],
  };
}
