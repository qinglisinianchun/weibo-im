import { describe, expect, it } from "vitest";
import { memberInitials } from "@/domain/im/member-initials";

describe("Member nickname pinyin initials", () => {
  it("maps Han nicknames to pinyin initials and keeps Latin letters and digits", () => {
    expect(memberInitials("小大饼")).toBe("xdb");
    expect(memberInitials("小大")).toBe("xd");
    expect(memberInitials("开心果2024")).toBe("kxg2024");
    expect(memberInitials("tombkeeper")).toBe("tombkeeper");
    expect(memberInitials("t0mbkeeper")).toBe("t0mbkeeper");
    expect(memberInitials("自由 的西瓜")).toBe("zydxg");
    expect(memberInitials("")).toBe("");
  });
});
