import { describe, expect, it } from "vitest";
import { classifyMessage, isBroadcastNotice } from "@/domain/im/message-kind";
import { buildMessageBody, messageBodyPlainText } from "@/domain/im/message-body";
import { normalizeMessage, isSystemNotice, type RawWeiboMsg } from "@/server/weibo/normalize";
import type { WeiboMessage } from "@/types/im";

/** The tip the user reported as rendering "已撤回": a group anti-fraud notice, sub_type 101. */
const ANTI_FRAUD_TIP: RawWeiboMsg = {
  id: "7001",
  mid: "7001",
  content: "涉及资金问题请务必提高警惕，谨防诈骗。查看案例",
  time: 1700000100,
  from_uid: 9001,
  sub_type: 101,
};

describe("classifyMessage", () => {
  it("reads the reported group system tip as a system notice, not a recall", () => {
    expect(classifyMessage(ANTI_FRAUD_TIP)).toBe("system-notice");

    // The same record after normalization must classify identically; one rule, two shapes.
    const normalized = normalizeMessage(ANTI_FRAUD_TIP);
    expect(normalized.kind).toBe("system-notice");
    expect(normalized.isRecalled).toBe(false);
    expect(classifyMessage(normalized)).toBe("system-notice");
  });

  it("keeps sub_type 102 and the envelope types in the same system-notice family", () => {
    expect(classifyMessage({ sub_type: 102, content: "群公告" })).toBe("system-notice");
    expect(classifyMessage({ type: 3, content: "系统折叠" })).toBe("system-notice");
    expect(classifyMessage({ type: 12, content: "系统折叠" })).toBe("system-notice");
    expect(classifyMessage({ content: "提醒", from_user: { screen_name: "粉丝群助手" } })).toBe(
      "system-notice"
    );
    expect(classifyMessage({ content: "提醒", from_uid: 0, sender: { name: "运营助手" } })).toBe(
      "system-notice"
    );
  });

  it("accepts only recall-specific evidence", () => {
    expect(classifyMessage({ recall_status: 1, content: "" })).toBe("recalled");
    expect(classifyMessage({ type: 344, content: "" })).toBe("recalled");
    expect(classifyMessage({ content: "对方撤回了一条消息", from_uid: 9001 })).toBe("recalled");
    expect(classifyMessage({ content: "DemoMember 撤回了一条消息。", from_uid: 9001 })).toBe(
      "recalled"
    );
  });

  it("does not read a chat message that merely mentions the tombstone as a recall", () => {
    expect(
      classifyMessage({
        content: "他刚才撤回了一条消息，你看到内容了吗",
        from_uid: 9001,
      })
    ).toBe("chat");
    expect(
      classifyMessage({ content: "撤回了一条消息是什么意思", from_uid: 9001 })
    ).toBe("chat");
  });

  it("resolves a message carrying both system-notice and recall evidence as a system notice", () => {
    expect(
      classifyMessage({
        sub_type: 101,
        recall_status: 1,
        type: 344,
        content: "涉及资金问题请务必提高警惕，谨防诈骗。查看案例",
        from_uid: 9001,
      })
    ).toBe("system-notice");
  });

  it("recognizes a group withdrawal even when the generic notice subtype and zero flag are present", () => {
    const normalized = normalizeMessage({
      type: 344, sub_type: 101, recall_status: 0, content: "成员甲 撤回了一条消息",
      from_uid: 1234, id: "9088",
    });
    expect(normalized.kind).toBe("recalled");
    expect(normalized.recallNotice).toBe("成员甲 撤回了一条消息");
  });

  it("recognizes typed join notices and ranks them below system notices", () => {
    expect(classifyMessage({ type: 322, content: "新成员加入群聊" })).toBe("join-notice");
    // Join phrase plus a system sender: the system notice wins.
    expect(
      classifyMessage({ type: 322, content: "新成员加入群聊", from_user: { name: "微博群助手" } })
    ).toBe("system-notice");
  });

  it("does not infer a join notice from words inside ordinary chat", () => {
    for (const content of [
      "本周不再接受新人入群，麻烦不要转发邀请",
      "我想加入群聊，应该联系谁？",
      "我已经加入了群聊，晚点发资料",
      "谁能拉我入群",
    ]) {
      expect(classifyMessage({ type: 321, content, from_uid: 9001 })).toBe("chat");
    }
    expect(classifyMessage({ content: "小明加入了群聊", from_uid: 9001 })).toBe("chat");
  });

  it("keeps the sender and chat kind when normalizing a phrase-matching group message", () => {
    const normalized = normalizeMessage({
      id: "7003",
      type: 321,
      content: "暂不安排新人入群，请把合适的候选发来看看",
      time: 1700000300,
      from_uid: 9001,
      from_user: { id: 9001, screen_name: "群主" },
      recall_status: 0,
    });

    expect(normalized.kind).toBe("chat");
    expect(normalized.isJoinNotice).toBe(false);
    expect(normalized.from_user?.screen_name).toBe("群主");
  });

  it("classifies an ordinary chat message as chat", () => {
    expect(classifyMessage({ content: "早上发的这三个都不错", from_uid: 9001 })).toBe("chat");
    expect(classifyMessage({})).toBe("chat");
  });

  it("keeps the anti-fraud tip visible while still dropping account-level broadcasts", () => {
    // The kind and the visibility are separate questions (ADR-0004 §IV). Answering "is this a
    // system notice?" with the drop filter is what would turn "stop labelling it 已撤回" into
    // "delete it", which is the same content loss in a different costume.
    expect(classifyMessage(ANTI_FRAUD_TIP)).toBe("system-notice");
    expect(isBroadcastNotice(ANTI_FRAUD_TIP)).toBe(false);
    expect(isSystemNotice(ANTI_FRAUD_TIP)).toBe(false);

    // Broadcasts addressed to the account rather than to the group still never reach the reader.
    expect(isSystemNotice({ id: "2", type: 12, content: "系统广播" })).toBe(true);
    expect(isSystemNotice({ id: "3", sub_type: 102, content: "粉丝群推广" })).toBe(true);
    expect(isSystemNotice({ id: "4", content: "推广", from_user: { name: "粉丝群助手" } })).toBe(true);

    expect(isSystemNotice({ id: "5", content: "普通消息", from_uid: 9001 })).toBe(false);
  });
});

describe("buildMessageBody", () => {
  it("emits text and image as parallel segments for a mixed message", () => {
    const segments = buildMessageBody({
      content: "早上发的这三个都不错",
      fids: ["fid_stream_4444"],
    });
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ kind: "text", text: "早上发的这三个都不错" });
    expect(segments[1].kind).toBe("image");
    expect(segments[1]).toMatchObject({ source: { url: expect.stringContaining("fid_stream_4444") } });
  });

  it("renders a non-image attachment as a file, not as a broken image", () => {
    // The exact shape of the message the user reported as "分享图片没能成功展示": upstream serves
    // its fid as `application/x-rar-compressed`, so an <img> could never have worked (S-45).
    const segments = buildMessageBody({
      content: "文件消息",
      media_type: 5,
      fids: [8000000000000123],
    });
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ kind: "text", text: "文件消息" });
    expect(segments[1].kind).toBe("file");
    expect(segments[1]).toMatchObject({ label: "文件消息" });
    expect(segments.some((segment) => segment.kind === "image")).toBe(false);
  });

  it("keeps an upstream typed file on the file path after normalization", () => {
    const raw: RawWeiboMsg = {
      id: "synthetic-file-message",
      content: "文件消息",
      media_type: 5,
      fids: ["synthetic_file_fid"],
      from_uid: 9001,
      time: 1700000000,
    };
    const normalized = normalizeMessage(raw);

    expect(normalized.imageUrl).toBeUndefined();
    expect(buildMessageBody(normalized)).toEqual([
      { kind: "text", text: "文件消息" },
      { kind: "file", label: "文件消息", url: expect.stringContaining("synthetic_file_fid") },
    ]);
  });

  it("still renders a real picture attachment as an image", () => {
    const segments = buildMessageBody({
      content: "分享图片",
      media_type: 1,
      fids: ["fid_picture_1"],
    });
    expect(segments).toHaveLength(1);
    expect(segments[0].kind).toBe("image");
  });

  it("treats any explicitly non-image attachment kind as a file", () => {
    // Not just 5: whatever upstream adds next must not come back as a broken <img> either.
    for (const mediaType of [2, 5, 9]) {
      const segments = buildMessageBody({ content: "", media_type: mediaType, fids: ["fid_x"] });
      expect(segments.map((segment) => segment.kind)).toEqual(["file"]);
    }
  });

  it("keeps a fid with no declared kind as an image, which is what stored history holds", () => {
    const segments = buildMessageBody({ content: "", fids: ["fid_legacy"] });
    expect(segments.map((segment) => segment.kind)).toEqual(["image"]);
  });

  it("prefers an explicit imageUrl over the fid expansion", () => {
    const segments = buildMessageBody({
      content: "",
      imageUrl: "https://custom.example.com/photo.jpg",
      fids: ["fid_ignored"],
    });
    expect(segments).toEqual([{ kind: "image", source: { kind: "url", url: "https://custom.example.com/photo.jpg", originalUrl: "https://custom.example.com/photo.jpg" } }]);
  });

  it("drops a placeholder body only when there is an image to replace it with", () => {
    const withImage = buildMessageBody({ content: "分享图片", fids: ["fid_share_1"] });
    expect(withImage.map((segment) => segment.kind)).toEqual(["image"]);

    const withoutImage = buildMessageBody({ content: "分享图片" });
    expect(withoutImage).toEqual([{ kind: "text", text: "分享图片" }]);
  });

  it("treats every known placeholder spelling the same way", () => {
    for (const placeholder of ["分享图片", "「图片」", "[图片]", "图片"]) {
      expect(buildMessageBody({ content: placeholder, fids: ["fid_1"] })).toEqual([
        { kind: "image", source: { kind: "url", url: expect.stringContaining("fid_1"), originalUrl: expect.stringContaining("imageType=origin") } },
      ]);
      expect(buildMessageBody({ content: placeholder })).toEqual([
        { kind: "text", text: placeholder },
      ]);
    }
  });

  it("preserves interior newlines and blank lines while trimming only the outer edges", () => {
    const segments = buildMessageBody({ content: "  第一行\n第二行\n\n第四行  " });
    expect(segments).toEqual([{ kind: "text", text: "第一行\n第二行\n\n第四行" }]);
  });

  it("never drops a placeholder body that is really a multi-line message", () => {
    const segments = buildMessageBody({ content: "分享图片\n看看这个" });
    expect(segments).toEqual([{ kind: "text", text: "分享图片\n看看这个" }]);
  });

  it("turns url_objects into link cards after the text and image segments", () => {
    const segments = buildMessageBody({
      content: "看这篇",
      fids: ["fid_2"],
      url_objects: [
        {
          url_ori: "https://t.cn/short",
          object: {
            object: {
              display_name: "读书回顾",
              summary: "今日要点",
              target_url: "https://weibo.com/article/1",
              image: { url: "https://img.example.com/cover.jpg" },
            },
          },
        },
        { url_ori: "https://t.cn/plain" },
      ],
    });

    expect(segments.map((segment) => segment.kind)).toEqual([
      "text",
      "image",
      "link-card",
      "link-card",
    ]);
    expect(segments[2]).toEqual({
      kind: "link-card",
      url: "https://weibo.com/article/1",
      title: "读书回顾",
      summary: "今日要点",
      imageUrl: "https://img.example.com/cover.jpg",
    });
    // No card metadata at all: the raw short link still becomes a card, with no title of its own.
    expect(segments[3]).toEqual({
      kind: "link-card",
      url: "https://t.cn/plain",
      title: "",
      summary: undefined,
      imageUrl: undefined,
    });
  });

  it("returns nothing for a message with no body at all", () => {
    expect(buildMessageBody({})).toEqual([]);
    expect(buildMessageBody({ content: "   " })).toEqual([]);
  });

  it("displays a shared status with its author, post text and default thumbnail in a single card", () => {
    const url = "https://weibo.com/123456/Example";
    const card = { url_ori: url, info: { url_long: url }, status: {
      user: { screen_name: "Example author" }, text: "Excerpt of the post",
    } };
    const segments = buildMessageBody({ content: url, url_objects: [card] });
    expect(segments).toEqual([expect.objectContaining({
      kind: "link-card", url, title: "Example author", summary: "Excerpt of the post",
      imageUrl: "https://h5.sinaimg.cn/m/pcweibochat/img/card_default.db1db0bb.gif",
    })]);
    expect(messageBodyPlainText(segments)).toBe(url);
    expect(buildMessageBody({ content: "A comment", url_objects: [card] }).map(segment => segment.kind))
      .toEqual(["text", "link-card"]);
  });

  it("renders an expanded inline URL in a text message without a second empty card", () => {
    const short = "http://t.cn/Example";
    const long = "https://mp.weixin.qq.com/s/example?first=1&second=2";
    const body = "Read this " + short + " for context";
    const segments = buildMessageBody({
      content: body, media_type: 0,
      url_objects: [{ url_ori: short, info: { url_long: long, url_short: short, title: "", description: "" } }],
    });
    expect(segments).toEqual([{ kind: "text", text: body, runs: [
      { kind: "text", text: "Read this " },
      { kind: "link", text: short, url: "https://weibo.cn/sinaurl?u=" + encodeURIComponent(long), label: "网页链接" },
      { kind: "text", text: " for context" },
    ] }]);
    expect(messageBodyPlainText(segments)).toBe(body);
  });

  it("uses HTTPS for shared post pictures and falls back to the next available size", () => {
    const picture = "http://wx4.sinaimg.cn/thumbnail/example.jpg";
    const url = "https://weibo.com/123456/example";
    const build = (status: { thumbnail_pic?: string; bmiddle_pic?: string; original_pic?: string }) =>
      buildMessageBody({ content: url, url_objects: [{ url_ori: url, status }] })[0];
    expect(build({ thumbnail_pic: picture })).toMatchObject({
      imageUrl: "https://wx4.sinaimg.cn/thumb150/example.jpg",
      fallbackImageUrl: "https://wx4.sinaimg.cn/thumbnail/example.jpg",
    });
    expect(build({ thumbnail_pic: "http://wx4.sinaimg.cn.invalid/a", bmiddle_pic: "//wx4.sinaimg.cn/bmiddle/b.jpg" }))
      .toMatchObject({ imageUrl: "https://wx4.sinaimg.cn/thumb150/b.jpg", fallbackImageUrl: "https://wx4.sinaimg.cn/bmiddle/b.jpg" });
    expect(build({ thumbnail_pic: "http://wx4.sinaimg.cn:8080/a", original_pic: "http://wx4.sinaimg.cn/large/c.jpg" }))
      .toMatchObject({ imageUrl: "https://wx4.sinaimg.cn/thumb150/c.jpg", fallbackImageUrl: "https://wx4.sinaimg.cn/large/c.jpg" });
  });

  it("builds the same segments from the raw record and its normalized form", () => {
    const raw: RawWeiboMsg = {
      id: "7002",
      content: "图文混排\n第二行",
      fids: ["fid_mixed"],
      from_uid: 9001,
      time: 1700000200,
    };
    const normalized: WeiboMessage = normalizeMessage(raw);
    expect(buildMessageBody(normalized)).toEqual(buildMessageBody(raw));
  });
});

describe("messageBodyPlainText", () => {
  it("returns only the text segments, joined", () => {
    const segments = buildMessageBody({ content: "早上好\n看图", fids: ["fid_3"] });
    expect(messageBodyPlainText(segments)).toBe("早上好\n看图");
  });

  it("is empty for an image-only message", () => {
    expect(messageBodyPlainText(buildMessageBody({ content: "分享图片", fids: ["fid_4"] }))).toBe(
      ""
    );
  });
});
