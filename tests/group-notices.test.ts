import { expect, it } from "vitest";
import { readGroupNotices } from "@/server/weibo/group-notices";
import { filterAndNormalizeContacts } from "@/server/weibo/normalize";
import { applyGroupSetting, defaultGroupRules, groupException } from "@/domain/im/group-notifications";

it("joins structured summary notices by group message ID and ignores notice-like chat text", () => {
  const [group] = filterAndNormalizeContacts([{ user: { id: 123, type: 2, user_custom_msg_setting: "" },
    message: { mid: "131", content: "[特别提醒]" }, significant_msgs: [
      { mid: "130", type: "groupchat", title: "[特别提醒]" },
      { mid: "131", type: "private", title: "特别提醒" },
      { mid: "131", gid: 222, type: "groupchat", title: "特别提醒" },
    ] }]);
  expect(group.isMuted).toBe(false);
  expect(group.message.groupNotice).toBeUndefined();
  expect(group.groupNotices).toEqual({ "130": "特别提醒" });
});

it("only an enabled type can deliver the official label on a fresh message", () => {
  const notices = readGroupNotices([{ mid: 9, type: 17, title: "［空降通知］" },
    { mid: 10, type: 6, title: "未知事件" }], "history", "123");
  expect(notices).toEqual({ "9": "空降通知" });
  const message = { id: 9, groupNotice: notices["9"] };
  const rules = defaultGroupRules(false);
  expect(groupException(applyGroupSetting(rules, "4"), message)).toBe("空降通知");
  expect(groupException(applyGroupSetting(rules, "6"), message)).toBeNull();
});

it("accepts the native airborne discriminator only for groups and ignores upstream lookalikes", () => {
  const getNotice = (type: number, extra: Record<string, unknown>) => filterAndNormalizeContacts([
    { user: { id: 123, type }, message: { mid: "131", ...extra } },
  ])[0].message.groupNotice;
  expect(getNotice(2, { subtype: 9 })).toBe("空降通知");
  expect(getNotice(2, { subtype: 9, group_chat_message_type: 348 })).toBeUndefined();
  expect(getNotice(2, { sub_type: 9, groupNotice: "空降通知" })).toBeUndefined();
  expect(getNotice(1, { subtype: 9, groupNotice: "空降通知" })).toBeUndefined();
});
