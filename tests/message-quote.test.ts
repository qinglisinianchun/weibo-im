import { describe, expect, it, vi } from "vitest";
import { splitGroupReply } from "@/domain/im/message-quote";
import { normalizeMessage } from "@/server/weibo/normalize";
import { sendMessage } from "@/server/weibo/service";

describe("quoted messages", () => {
  it("sends group replies as native references with the unmodified reply body", async () => {
    const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ mid: 13, gid: 1 }));
    try {
      await sendMessage("test-session", "group:1", "reply", undefined, "12");
      const form = post.mock.calls[0][1]?.body as URLSearchParams;
      expect(form.get("source_mid")).toBe("12");
      expect(form.get("content")).toBe("reply");
      expect(JSON.parse(form.get("annotations")!)).toMatchObject({ source_msg_id: "12" });
    } finally { post.mockRestore(); }
  });

  it("reads the native group reference even with a conflicting web annotation", () => {
    const raw = { text: "「same」\n- - - - - - - - - - - - - - -\nreply",
      group_chat_xinfo: { source_mid: "9007199254740993" }, annotations: { source_msg_id: "6" } };
    expect(normalizeMessage(raw)).toMatchObject({ text: "reply", quote: { id: "9007199254740993", text: "same" } });
    expect(normalizeMessage({ ...raw, group_chat_xinfo: { source_mid: 0 } }).quote?.id).toBe("6");
  });

  it("separates the native DM source from the reply and keeps exact string IDs", () => {
    const original = { id: "9007199254740993", sender_screen_name: "Alex", text: "Original" };
    const reply = normalizeMessage({ id: "41", text: "Reply", source_msg_id: original.id, source_msg: original });
    expect(reply.text).toBe("Reply");
    expect(reply.quote).toEqual({ id: original.id, sender: "Alex", text: "Original" });
  });

  it("reads both mobile and web group excerpts, including replies to a reply", () => {
    const mobile = "「original」\n- - - - - - - - - - - - - - -\n@Alex reply";
    expect(normalizeMessage({ gid: "1", content: mobile }).quote).toEqual({ sender: "", text: "original" });
    const quote = { id: "7", text: "@Alex reply", sender: "Alex" };
    const wire = "「@Alex:" + mobile + "」\n- - - - - - - - - - - - - - -\nnext";
    expect(normalizeMessage({ gid: "1", content: wire, annotations: { source_msg_id: "7" } })).toMatchObject({ quote, content: "next" });
    expect(splitGroupReply("ordinary 「quoted」 text")).toBeUndefined();
  });

  it("keeps the outer label separate from nested labels and arbitrary mentions", () => {
    const divider = "」\n- - - - - - - - - - - - - - -\n";
    const parent = "「@Lee: earlier" + divider + "@Sam answer";
    const reply = "「@Alex： " + parent + divider + "@Kim: thanks";
    expect(splitGroupReply(reply)).toEqual({
      quote: { sender: "Alex", text: "@Sam answer" },
      bodies: [parent, " " + parent],
      reply: "@Kim: thanks",
    });
    expect(splitGroupReply("「@Alex question: 1" + divider + "@Kim: thanks")?.quote)
      .toEqual({ sender: "", text: "@Alex question: 1" });
  });
});
