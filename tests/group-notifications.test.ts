import { describe, expect, it } from "vitest";
import { normalizeMessage } from "@/server/weibo/normalize";
import { emptyDesktopReminder, matchesDesktopReminder, applyGroupSetting, availableGroupTypes, defaultGroupRules, encodeGroupSetting, groupException } from "@/domain/im/group-notifications";

describe("custom group notifications", () => {
  const rules = applyGroupSetting(defaultGroupRules(false), "4,5,6");
  it.each(["特别提醒", "红包通知", "空降通知"] as const)("uses the official %s label for its specific message", groupNotice => {
    const ordinary = { id: "1", from_uid: 11, text: groupNotice };
    expect(groupException(rules, ordinary)).toBeNull();
    expect(groupException(rules, { ...ordinary, id: "2", groupNotice })).toBe(groupNotice);
    expect(groupException(rules, { ...ordinary, groupNotice, kind: "recalled" })).toBeNull();
    expect(groupException({ ...rules, mode: "mute" }, { ...ordinary, groupNotice })).toBeNull();
  });

  it("recognizes WebIM red packets by the card target's exact hostname", () => {
    const card = (url: string) => ({ id: "1", url_objects: [{ url_ori: "", object: { object: { url } } }] });
    expect(groupException(rules, card("https://hongbao.weibo.com/example"))).toBe("红包通知");
    expect(groupException(rules, card("https://example.org/hongbao.weibo.com"))).toBeNull();
    expect(groupException(rules, card("https://hongbao.weibo.com.example.org/"))).toBeNull();
  });
});

describe("official group notification settings", () => {
  const defaults = defaultGroupRules(false);

  it.each([
    ["", "all"], ["0", "all"], ["1", "mute"], ["3", "mute"], ["5,6", "custom"],
  ])("interprets the official value %j as %s", (setting, mode) => {
    expect(applyGroupSetting(defaults, setting).mode).toBe(mode);
  });

  it.each([
    { validate: 0, owner: "10", affiliation: [], visible: ["5", "6"] },
    { validate: 4, owner: "10", affiliation: [{ id: "10" }], visible: ["2", "5", "6"] },
    { validate: 0, owner: "10", affiliation: [{ id: "20" }], visible: ["2", "4", "5", "6"] },
    { validate: 4, owner: "20", affiliation: [{ id: "10" }], visible: ["2", "5", "6"] },
    { validate: 4, owner: "20", affiliation: [], visible: ["4", "5", "6"] },
  ])("shows $visible to the current user in this group and role", ({ validate, owner, affiliation, visible }) => {
    expect(availableGroupTypes(validate, owner, affiliation, "10").sort()).toEqual(visible);
  });

  it("keeps hidden official types and future tokens when editing a visible option", () => {
    const original = "9,4,5,6";
    const changed = { ...applyGroupSetting(defaults, original), redPackets: false };
    expect(encodeGroupSetting(changed, original, ["5", "6"]).split(",").sort()).toEqual(["4", "6", "9"]);
    expect(encodeGroupSetting({ ...changed, special: false }, "5,6", ["5", "6"])).toBe("1");
  });

  it("honors the updated official switches when the phone changes which types to receive", () => {
    const initial = applyGroupSetting(defaults, "6");
    const updated = applyGroupSetting(initial, "5");
    const hit = { id: "3", groupNotice: "特别提醒" as const };
    expect(groupException(initial, hit)).toBe("特别提醒");
    expect(groupException(updated, hit)).toBeNull();
    expect(groupException(updated, { ...hit, groupNotice: "红包通知" })).toBe("红包通知");
  });
});

it("ignores own, unidentified and withdrawn keyword hits", () => {
  const rule = { ...emptyDesktopReminder(), enabled: true, keywords: ["测试"] };
  for (const raw of [{ from_user: { id: "123" } }, { sender: { id: "123" } }, {}, { sender_id: "456", isRecalled: true }]) {
    const message = normalizeMessage({ id: "444", text: "测试", ...raw }, "123");
    expect(matchesDesktopReminder(rule, { ...message, isRecalled: "isRecalled" in raw && raw.isRecalled })).toBe(false);
  }
});
