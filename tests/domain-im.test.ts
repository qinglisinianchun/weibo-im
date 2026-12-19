import { describe, it, expect } from "vitest";
import {
  makeConversationKey,
  parseConversationKey,
  getConversationTestId,
  getConversationPreview,
  filterContacts,
  reconcileContacts,
} from "@/domain/im/conversation";
import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import {
  mergeMessages,
  getBoundedMessageWindow,
  getMessageSenderAvatar,
  getMessageSenderId,
  getMessageSenderName,
  isMessageMention,
  isMessageRecalled,
  resolveImageUrl,
} from "@/domain/im/message";
import { WeiboContact, WeiboMessage } from "@/types/im";

describe("Domain Conversation Rules", () => {
  it("formats and parses group and direct message conversation keys", () => {
    const groupKey = makeConversationKey(true, "101");
    expect(groupKey).toBe("group:101");
    expect(parseConversationKey(groupKey)).toEqual({ isGroup: true, id: "101" });

    const directMessageKey = makeConversationKey(false, "303");
    expect(directMessageKey).toBe("dm:303");
    expect(parseConversationKey(directMessageKey)).toEqual({ isGroup: false, id: "303" });
  });

  it("builds consistent test identifiers for conversation items", () => {
    expect(getConversationTestId(true, "101")).toBe("conversation-group-101");
    expect(getConversationTestId(false, "303")).toBe("conversation-dm-303");
  });

  it("filters contacts by tab categories and search keywords", () => {
    const sampleContacts: WeiboContact[] = [
      {
        user: {
          id: "101",
          name: "河湾读书群",
          type: 2,
          profile_image_url: "",
          verified: false,
        },
        message: { id: "1", text: "今日书单" },
        unread_count: 2,
      },
      {
        user: {
          id: "202",
          name: "操作分享群",
          type: 2,
          profile_image_url: "",
          verified: false,
        },
        message: { id: "2", text: "午后观察" },
        unread_count: 0,
      },
      {
        user: {
          id: "303",
          name: "投资伙伴",
          type: 1,
          profile_image_url: "",
          verified: true,
        },
        message: { id: "3", text: "私信问候" },
        unread_count: 1,
      },
    ];

    expect(filterContacts(sampleContacts, "all", "")).toHaveLength(3);
    expect(filterContacts(sampleContacts, "unread", "")).toHaveLength(2);
    expect(filterContacts(sampleContacts, "group", "")).toHaveLength(2);
    expect(filterContacts(sampleContacts, "dm", "")).toHaveLength(1);
    expect(filterContacts(sampleContacts, "all", "书单")).toHaveLength(1);
    expect(filterContacts(sampleContacts, "all", "不存在")).toHaveLength(0);
  });

  it("keeps contact references stable when a refresh has no semantic change", () => {
    const original = [{
      user: { id: "101", name: "stable", type: 2, profile_image_url: "", verified: false },
      message: { id: "message-1", text: "same" },
      unread_count: 0,
    }] satisfies WeiboContact[];

    const unchanged = reconcileContacts(original, structuredClone(original));
    expect(unchanged).toBe(original);
    expect(unchanged[0]).toBe(original[0]);

    const revisedInput = structuredClone(original);
    revisedInput[0].unread_count = 1;
    const revised = reconcileContacts(original, revisedInput);
    expect(revised).not.toBe(original);
    expect(revised[0]).toBe(revisedInput[0]);
  });

  it("shows and searches readable link previews without replacing an authored caption", () => {
    const url = "http://t.cn/example";
    const message = {
      id: "301", text: url,
      url_objects: [{ url_ori: url, object: { object: { display_name: "Weekly report" } } }],
    };
    const contact = {
      user: { id: "303", name: "User", type: 1, profile_image_url: "", verified: false },
      message, unread_count: 0,
    };
    expect(getConversationPreview(message)).toBe("Weekly report");
    expect(filterContacts([contact], "all", "weekly")).toEqual([contact]);
    expect(filterContacts([contact], "all", url)).toEqual([contact]);
    expect(getConversationPreview({ ...message, text: "Worth reading " + url })).toBe("Worth reading " + url);
    expect(getConversationPreview({ ...message, text: url + "，推荐" })).toBe(url + "，推荐");
    expect(getConversationPreview({ ...message, url_objects: [{ url_ori: url }] })).toBe("发来了一条链接消息");
    expect(getConversationPreview({ ...message, url_objects: [] })).toBe(url);
  });
});

describe("Domain Avatar Rules", () => {
  it("removes only volatile signatures from public Sina avatar URLs", () => {
    const signed =
      "https://tvax1.sinaimg.cn/crop.0.0.180.180/avatar.jpg?hash=0&KID=imgbed%2Ctva&Expires=1788864329&ssig=temporary";

    expect(canonicalizePublicAvatarUrl(signed)).toBe(
      "https://tvax1.sinaimg.cn/crop.0.0.180.180/avatar.jpg?hash=0"
    );
    expect(canonicalizePublicAvatarUrl("https://example.com/avatar.jpg?Expires=required")).toBe(
      "https://example.com/avatar.jpg?Expires=required"
    );
    expect(canonicalizePublicAvatarUrl("not a URL")).toBe("not a URL");
  });
});

describe("Domain Message Rules", () => {
  it("normalizes sender aliases for UI and CLI consumers", () => {
    const aliased: WeiboMessage = {
      id: "sender-alias",
      from_uid: 42,
      from_user: {
        id: 42,
        name: "姓名",
        screen_name: "昵称",
        profile_image_url: "https://avatar/small.png",
        avatar_large: "https://avatar/large.png",
        verified: false,
      },
    };

    expect(getMessageSenderId(aliased)).toBe("42");
    expect(getMessageSenderName(aliased)).toBe("昵称");
    expect(getMessageSenderAvatar(aliased)).toBe("https://avatar/large.png");
  });

  it("deduplicates messages by id and preserves order", () => {
    const originalMessages: WeiboMessage[] = [
      { id: "1001", time: 1700000010, text: "最初消息" },
      { id: "1002", time: 1700000020, text: "次要消息" },
    ];
    const incomingMessages: WeiboMessage[] = [
      { id: "1002", time: 1700000020, text: "次要消息更新" },
      { id: "1003", time: 1700000030, text: "全新消息" },
    ];

    const mergedResult = mergeMessages(originalMessages, incomingMessages);
    expect(mergedResult).toHaveLength(3);
    expect(mergedResult[0].id).toBe("1001");
    expect(mergedResult[1].id).toBe("1002");
    expect(mergedResult[2].id).toBe("1003");
  });

  it("preserves array and object identity when an incoming page has no semantic change", () => {
    const originalMessages: WeiboMessage[] = [
      {
        id: "stable-1",
        time: 1700000010,
        text: "unchanged",
        from_user: {
          id: "sender-1",
          name: "sender",
          profile_image_url: "",
          verified: false,
        },
      },
      { id: "stable-2", time: 1700000020, text: "also unchanged" },
    ];

    const result = mergeMessages(originalMessages, [structuredClone(originalMessages[0])]);

    expect(result).toBe(originalMessages);
    expect(result[0]).toBe(originalMessages[0]);
    expect(mergeMessages(originalMessages, [])).toBe(originalMessages);
  });

  it("replaces only a revised same-id object without disturbing its neighbours", () => {
    const originalMessages: WeiboMessage[] = [
      { id: "revision-1", time: 1, text: "before" },
      { id: "revision-2", time: 2, text: "stable" },
    ];

    const result = mergeMessages(originalMessages, [
      { id: "revision-1", time: 1, text: "after" },
    ]);

    expect(result).not.toBe(originalMessages);
    expect(result[0]).not.toBe(originalMessages[0]);
    expect(result[0].text).toBe("after");
    expect(result[1]).toBe(originalMessages[1]);
  });

  it("returns a bounded latest window and keeps an id-anchored window stable across prepends", () => {
    const messages = Array.from({ length: 500 }, (_, index) => ({
      id: String(index + 1),
      time: index + 1,
      text: `message-${index + 1}`,
    }));

    const latest = getBoundedMessageWindow(messages, null, 100);
    expect(latest.messages).toHaveLength(100);
    expect(latest.messages[0].id).toBe("401");
    expect(latest.messages.at(-1)?.id).toBe("500");

    const anchored = getBoundedMessageWindow(messages, "300", 100);
    const prepended = [
      { id: "older", time: 0, text: "older" },
      ...messages,
    ];
    const afterPrepend = getBoundedMessageWindow(prepended, "300", 100);
    expect(afterPrepend.messages.map(entry => entry.id)).toEqual(
      anchored.messages.map(entry => entry.id)
    );
  });

  it("handles same-second messages with tie-break ordering", () => {
    const firstSameSecond: WeiboMessage = { id: "alpha", time: 1700000050, text: "第一个同秒" };
    const secondSameSecond: WeiboMessage = { id: "beta", time: 1700000050, text: "第二个同秒" };

    const mergedResult = mergeMessages([], [secondSameSecond, firstSameSecond]);
    expect(mergedResult).toHaveLength(2);
    expect(mergedResult[0].id).toBe("alpha");
    expect(mergedResult[1].id).toBe("beta");
  });

  it("updates recall status while preserving previous text if incoming text is blank", () => {
    const existingMessage: WeiboMessage = {
      id: "9001",
      time: 1700000060,
      text: "重要历史文本",
      isRecalled: false,
    };
    const incomingRecall: WeiboMessage = {
      id: "9001",
      time: 1700000060,
      text: "",
      isRecalled: true,
    };

    const mergedResult = mergeMessages([existingMessage], [incomingRecall]);
    expect(mergedResult).toHaveLength(1);
    expect(mergedResult[0].isRecalled).toBe(true);
    expect(mergedResult[0].text).toBe("重要历史文本");
  });

  it("resolves image url from fid array when imageUrl is absent", () => {
    const messageWithFid: WeiboMessage = {
      id: "5001",
      fids: ["fid_stream_4444"],
    };
    expect(resolveImageUrl(messageWithFid)).toContain("fid_stream_4444");

    const messageWithDirectUrl: WeiboMessage = {
      id: "5002",
      imageUrl: "https://custom.example.com/photo.jpg",
    };
    expect(resolveImageUrl(messageWithDirectUrl)).toBe("https://custom.example.com/photo.jpg");
  });

  it("does not report a group system tip as recalled", () => {
    // The reported defect: sub_type 101 used to be recall evidence, so this rendered "已撤回".
    const antiFraudTip: WeiboMessage = {
      id: "7001",
      time: 1700000100,
      sub_type: 101,
      text: "涉及资金问题请务必提高警惕，谨防诈骗。查看案例",
    };
    expect(isMessageRecalled(antiFraudTip)).toBe(false);
  });

  it("reports a real recall and ignores a chat message that only mentions the phrase", () => {
    expect(isMessageRecalled({ id: "7002", recall_status: 1, text: "" })).toBe(true);
    expect(isMessageRecalled({ id: "7003", type: 344, text: "" })).toBe(true);
    expect(isMessageRecalled({ id: "7004", text: "对方撤回了一条消息" })).toBe(true);
    expect(
      isMessageRecalled({ id: "7005", text: "他刚才撤回了一条消息，我没看清内容" })
    ).toBe(false);
  });

  it("never lets a sticky recall flag override a system notice while merging", () => {
    const stored: WeiboMessage = {
      id: "7006",
      time: 1700000110,
      sub_type: 101,
      text: "涉及资金问题请务必提高警惕，谨防诈骗。查看案例",
      isRecalled: true,
    };
    const refetched: WeiboMessage = { ...stored, isRecalled: false };

    const [merged] = mergeMessages([stored], [refetched]);
    expect(merged.kind).toBe("system-notice");
    expect(merged.isRecalled).toBe(false);
  });

  it("keeps the merged recall flag and kind in agreement", () => {
    const existing: WeiboMessage = { id: "7007", time: 1700000120, text: "原始正文" };
    const tombstone: WeiboMessage = {
      id: "7007",
      time: 1700000120,
      text: "对方撤回了一条消息",
      recall_status: 1,
    };

    const [merged] = mergeMessages([existing], [tombstone]);
    expect(merged.kind).toBe("recalled");
    expect(merged.isRecalled).toBe(true);
    expect(merged.text).toBe("原始正文");
  });

  it("detects mentions for user screen name and group metadata", () => {
    const directMentionMessage: WeiboMessage = {
      id: "6001",
      text: "请问 @DemoMember 今天读哪一章",
    };
    expect(isMessageMention(directMentionMessage, "DemoMember")).toBe(true);

    const metadataMentionMessage: WeiboMessage = {
      id: "6002",
      group_chat_xinfo: { at: 1 },
    };
    expect(isMessageMention(metadataMentionMessage)).toBe(true);
  });
});
