import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxyImage, resetImageProxyForTests } from "@/server/image-proxy/service";
import { validateImageUrl } from "@/server/image-proxy/validator";
import { UpstreamNetworkError, UpstreamProtocolError } from "@/server/weibo/errors";

const OFFICIAL_EMOTICON_URL =
  "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/ee809b.png";

describe("Weibo emoticon image proxy", () => {
  beforeEach(() => {
    resetImageProxyForTests();
  });

  afterEach(() => {
    resetImageProxyForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns an official emoticon image without forwarding the session cookie", async () => {
    const expectedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(expectedBytes, { headers: { "content-type": "image/png" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await proxyImage(OFFICIAL_EMOTICON_URL, "SUB=synthetic-session-only");

    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(expectedBytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(OFFICIAL_EMOTICON_URL);
    expect(fetchMock.mock.calls[0][1].headers.Cookie).toBeUndefined();
  });

  it("accepts other alphanumeric filenames in the same official directory", () => {
    expect(
      validateImageUrl(
        "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/A1b2C3.png"
      ).category
    ).toBe("public-avatar");
  });

  it("rejects lookalike hosts and every path outside the official emoticon directory", () => {
    for (const target of [
      "https://img.t.sinajs.cn/not-the-expression-directory/ee809b.png",
      "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/nested/ee809b.png",
      "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/ee809b.jpg",
      "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/ee_809b.png",
      "https://img.t.sinajs.cn/t4/appstyle/expression/emimage/ee809b.png?redirect=evil",
      "https://evil.img.t.sinajs.cn/t4/appstyle/expression/emimage/ee809b.png",
      "https://img.t.sinajs.cn.evil.test/t4/appstyle/expression/emimage/ee809b.png",
    ]) {
      expect(() => validateImageUrl(target), target).toThrowError();
    }
  });

  it("revalidates an authenticated redirect and drops the cookie on the emoticon hop", async () => {
    const privateUrl = "https://upload.api.weibo.com/2/mss/msget?fid=synthetic-emoticon";
    const expectedBytes = new Uint8Array([1, 2, 3]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: OFFICIAL_EMOTICON_URL } })
      )
      .mockResolvedValueOnce(
        new Response(expectedBytes, { headers: { "content-type": "image/png" } })
      );
    vi.stubGlobal("fetch", fetchMock);

    const response = await proxyImage(privateUrl, "SUB=synthetic-session-only");

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(expectedBytes);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers.Cookie).toBe("SUB=synthetic-session-only");
    expect(fetchMock.mock.calls[1][0]).toBe(OFFICIAL_EMOTICON_URL);
    expect(fetchMock.mock.calls[1][1].headers.Cookie).toBeUndefined();
  });

  it("stops before fetching an emoticon redirect whose path is not permitted", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: {
          location: "https://img.t.sinajs.cn/t4/appstyle/expression/private/secret.png",
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(proxyImage(OFFICIAL_EMOTICON_URL)).rejects.toBeInstanceOf(UpstreamNetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a successful non-image response from the official emoticon URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("not an image", { headers: { "content-type": "text/plain" } })
      )
    );

    await expect(proxyImage(OFFICIAL_EMOTICON_URL)).rejects.toBeInstanceOf(
      UpstreamProtocolError
    );
  });

  it("surfaces an upstream HTTP failure for the official emoticon URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    await expect(proxyImage(OFFICIAL_EMOTICON_URL)).rejects.toBeInstanceOf(UpstreamNetworkError);
  });
});
