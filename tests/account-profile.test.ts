import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/weibo/profile/route";

describe("signed-in account profile", () => {
  beforeEach(() => {
    vi.stubEnv("WEIBO_COOKIE", "test-session");
    vi.stubEnv("WEIBO_ACCOUNT_ID", "101");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("resolves the previous login format and returns only the signed-in user's display fields", async () => {
    const upstream = vi.fn(async () => Response.json({ ok: 1, data: { user: {
      idstr: "101", screen_name: "Example", avatar_large: "https://tva4.sinaimg.cn/avatar.jpg?Expires=9&ssig=test",
      unrelated_private_field: "ignored",
    } } }));
    vi.stubGlobal("fetch", upstream);

    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      ok: true, accountId: "uid:101",
      profile: { name: "Example", screen_name: "Example", avatar: "https://tva4.sinaimg.cn/avatar.jpg" },
    });
    expect(upstream).toHaveBeenCalledWith("https://weibo.com/ajax/profile/info?uid=101",
      expect.objectContaining({ headers: expect.objectContaining({ Cookie: "test-session" }), redirect: "manual" }));
  });

  it("rejects a profile belonging to a different account", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ok: 1, data: {
      user: { idstr: "202", screen_name: "Other account" },
    } }));
    const response = await GET();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "PROTOCOL_ERROR" } });
  });

  it("uses a supported fallback avatar and preserves a display name with no usable avatar", async () => {
    const user = { id: 101, name: "Example", avatar_large: "https://invalid.example/photo", profile_image_url: "" };
    vi.stubGlobal("fetch", async () => Response.json({ ok: 1, data: { user } }));
    expect((await (await GET()).json()).profile).toEqual({ name: "Example", screen_name: "Example", avatar: "" });
    user.profile_image_url = "https://tva2.sinaimg.cn/small.jpg";
    expect((await (await GET()).json()).profile.avatar).toBe(user.profile_image_url);
  });

  it("returns the session error without contacting Weibo when signed out", async () => {
    vi.stubEnv("WEIBO_COOKIE", "");
    vi.stubEnv("WEIBO_SESSION_FILE", "/nonexistent-test-account-profile.json");
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    expect((await GET()).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });
});
