import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildMessageBody } from "@/domain/im/message-body";
import { normalizeMessage } from "@/server/weibo/normalize";
import { GET } from "@/app/api/message-image/route";
import { POST } from "@/app/api/file/route";
import { resetImageProxyForTests, imageProxyStatsForTests } from "@/server/image-proxy/service";
import { animatedGif, animationFixture, animationFormats } from "./fixtures/animated-image";
import { rasterContentType } from "@/domain/im/image-format";
import { uploadAttachment } from "@/server/weibo/upload";
import { readMessages, settleBackfillsForTests } from "@/server/im/read-through";
import { countMessages, resetStoreForTests } from "@/server/store";

const directories: string[] = [];
afterEach(async () => {
  await settleBackfillsForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetImageProxyForTests();
  resetStoreForTests();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("protocol image sources", () => {
  it("renders collection picture IDs as images while retaining quote identity", () => {
    const message = normalizeMessage({ id: "2001", media_type: 9, text: "https://t.cn/example",
      group_chat_xinfo: { source_mid: "1001" },
      url_objects: [{ url_ori: "https://t.cn/example", object: { object_type: "collection",
        object: { gif_name: "fixture", pic_ids: ["abc123"], target_url: "https://photo.weibo.com/example" } } }],
    });
    expect(buildMessageBody(message)).toEqual([{ kind: "image", source: { kind: "pid", pid: "abc123" }, sourceText: "https://t.cn/example" }]);
    expect(message.quote?.id).toBe("1001");
    expect(message.url_objects?.[0].object?.object?.target_url).toContain("photo.weibo.com");
  });

  it("uses actual pic_infos renditions without inventing an animation URL", () => {
    const message = normalizeMessage({ id: "2002", media_type: 15, text: "[动画表情]",
      pic_infos: [{ pid: "def456", thumbnail_pic: "http://wx1.sinaimg.cn/small/static.jpg",
        original_pic: "https://wx1.sinaimg.cn/large/static.jpg" }],
    });
    expect(buildMessageBody(message)).toEqual([{ kind: "image", source: { kind: "url",
      url: "https://wx1.sinaimg.cn/large/static.jpg", previewUrl: "https://wx1.sinaimg.cn/small/static.jpg" } }]);
  });

  it("retains text or links for missing, malformed and unknown sources", () => {
    for (const pic_infos of [null, [], [null], [{ original_pic: "https://evil.example/pic.gif" }]]) {
      expect(buildMessageBody(normalizeMessage({ id: "2003", media_type: 15, text: "[动画表情]", pic_infos })))
        .toEqual([{ kind: "text", text: "[动画表情]" }]);
    }
    expect(buildMessageBody(normalizeMessage({ id: "2004", media_type: 99, fids: ["file1"], text: "unknown" })))
      .toContainEqual({ kind: "file", url: expect.stringContaining("fid=file1"), label: "unknown" });
    const collection = normalizeMessage({ id: "2005", media_type: 9, text: "https://t.cn/fallback",
      url_objects: [{ url_ori: "https://t.cn/fallback", object: { object_type: "collection",
        object: { pic_ids: ["../invalid"], target_url: "https://photo.weibo.com/fallback" } } }],
    });
    expect(buildMessageBody(collection)[0].kind).toBe("link-card");
  });

  it("accepts the flattened collection shape also used by official WebIM", () => {
    expect(buildMessageBody(normalizeMessage({ id: "2006", media_type: 9,
      url_objects: [{ url_ori: "https://t.cn/fixture", object: { object_type: "collection", gif_name: "fixture", pic_ids: ["flat123"] } }],
    }))).toEqual([{ kind: "image", source: { kind: "pid", pid: "flat123" } }]);
  });

  it("keeps direct GIF, fid, static image, file and video classification distinct", () => {
    expect(buildMessageBody(normalizeMessage({ id: "1", imageUrl: "https://wx1.sinaimg.cn/large/real.gif" }))[0].kind).toBe("image");
    expect(buildMessageBody(normalizeMessage({ id: "2", media_type: 1, fids: ["123"] }))[0].kind).toBe("image");
    expect(buildMessageBody(normalizeMessage({ id: "3", media_type: 5, fids: ["123"] }))[0].kind).toBe("file");
    expect(buildMessageBody(normalizeMessage({ id: "4", media_type: 10, fids: ["123"], annotations: { video_pic_fid: "456" } }))[0])
      .toMatchObject({ kind: "video", fid: "123", posterUrl: expect.stringContaining("456") });
  });
});

function imageRequest(query: string) {
  return new NextRequest("http://localhost/api/message-image?accountId=uid%3A9001&" + query);
}

describe("account-scoped image acquisition", () => {
  it.each(animationFormats)("preserves the %s container on proxy, save, and image upload", async format => {
    const bytes = new Uint8Array(animationFixture(format));
    expect(rasterContentType(bytes)).toBe("image/" + format);
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-image-cookie");
    const url = "https://wx1.sinaimg.cn/large/fixture.jpg";
    const fetchMock = vi.fn(async (_url: unknown, options?: RequestInit) => {
      if (options?.body instanceof FormData) {
        const uploaded = options.body.get("blob") as File;
        expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(bytes);
        const uploadFormat = format === "apng" ? "png" : format;
        expect(uploaded.name).toBe("local." + uploadFormat);
        expect(uploaded.type).toBe("image/" + uploadFormat);
        return Response.json({ fid: "123" });
      }
      return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await GET(imageRequest("url=" + encodeURIComponent(url)));
    expect(response.headers.get("content-type")).toBe("image/" + format);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    const directory = mkdtempSync(path.join(tmpdir(), "weibo-original-"));
    directories.push(directory);
    vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", directory);
    const saved = await POST(new NextRequest("http://localhost/api/file", { method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "saveImage", accountId: "uid:9001", source: { kind: "url", url } }),
    }));
    expect(saved.status).toBe(200);
    expect(new Uint8Array(readFileSync(path.join(directory, readdirSync(directory)[0])))).toEqual(bytes);
    const file = new File([bytes], "local." + format, { type: "image/" + format });
    expect(await uploadAttachment("synthetic", "group:101", "image", file)).toBe("123");
  });
  it("projects sources and quote metadata again after a file-store reopen, without crossing accounts", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "weibo-image-store-"));
    directories.push(directory);
    vi.stubEnv("WEIBO_IM_DB", path.join(directory, "fixture.sqlite"));
    resetStoreForTests();
    const raw = [{ id: "2001", time: 1700000000, media_type: 9, from_uid: 9002,
      group_chat_xinfo: { source_mid: "1001" },
      url_objects: [{ url_ori: "https://t.cn/fixture", object: { object_type: "collection", object: { gif_name: "fixture", pic_ids: ["abc123"] } } }],
    }, { id: "2002", time: 1700000001, media_type: 15, from_uid: 9002,
      pic_infos: [{ pid: "def456", original_pic: "https://wx1.sinaimg.cn/large/fixture.jpg" }],
    }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ messages: raw })));
    const session = { accountId: "uid:9001", ownUserId: "9001", cookie: "synthetic" };
    const params = { id: "101", isGroup: true, before: null, count: 20 };
    const first = await readMessages(session, params);
    expect(first.messages.map(message => buildMessageBody(message)[0].kind)).toEqual(["image", "image"]);
    resetStoreForTests();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    const reopened = await readMessages(session, params);
    expect(reopened.messages.map(message => buildMessageBody(message))).toEqual(first.messages.map(message => buildMessageBody(message)));
    expect(reopened.messages[0].quote?.id).toBe("1001");
    await expect(readMessages({ ...session, accountId: "uid:9002", ownUserId: "9002" }, params)).rejects.toMatchObject({ errorCode: "UPSTREAM_ERROR" });
    expect(countMessages("uid:9002", "group:101")).toBe(0);
  });

  it("resolves one pid, drops credentials at the CDN, preserves the GIF container and saves identical bytes", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-image-cookie");
    const bytes = animatedGif();
    const fetchMock = vi.fn(async (target: URL | string) => {
      if (String(target).includes("pic_infos.json")) return Response.json({ abc123: "http://wx1.sinaimg.cn/large/resource.jpg" });
      return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/gif" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await GET(imageRequest("pid=abc123"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/gif");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(fetchMock.mock.calls[0][0].toString()).toBe("https://api.weibo.com/webim/pic_infos.json?pids=abc123&source=209678993");
    const calls = vi.mocked(fetch).mock.calls;
    expect(new Headers(calls[0][1]?.headers).get("Cookie")).toBe("SUB=synthetic-image-cookie");
    expect(new Headers(calls[1][1]?.headers).has("Cookie")).toBe(false);
    const directory = mkdtempSync(path.join(tmpdir(), "weibo-image-source-"));
    directories.push(directory);
    vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", directory);
    const saved = await POST(new NextRequest("http://localhost/api/file", { method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "saveImage", accountId: "uid:9001", source: { kind: "pid", pid: "abc123" } }),
    }));
    expect(saved.status).toBe(200);
    const files = readdirSync(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/\.gif$/);
    expect(new Uint8Array(readFileSync(path.join(directory, files[0])))).toEqual(bytes);
  });

  it("rejects missing sessions, stale accounts and malformed inputs before network access", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect((await GET(imageRequest("pid=abc123"))).status).toBe(401);
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-image-cookie");
    for (const query of ["pid=..%2Fbad", "url=https%3A%2F%2Fevil.example%2Fimage.gif"]) {
      expect((await GET(imageRequest(query))).status).toBe(400);
    }
    expect((await GET(new NextRequest("http://localhost/api/message-image?accountId=uid:9002&pid=abc123"))).status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects bad metadata, redirects, non-images and bounded metadata overflow", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-image-cookie");
    for (const response of [Response.json({}), Response.json({ abc123: "https://evil.example/pic.gif" }),
      Response.json({ abc123: { url: "https://wx1.sinaimg.cn/pic.gif" } }),
      new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
      new Response(" ".repeat(65537))]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      expect((await GET(imageRequest("pid=abc123"))).status).toBe(502);
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ abc123: "https://wx1.sinaimg.cn/pic.gif" }))
      .mockResolvedValueOnce(new Response("html", { headers: { "Content-Type": "text/html" } })));
    expect((await GET(imageRequest("pid=abc123"))).status).toBe(502);
  });

  it("rechecks account ownership after metadata fetch and coalesces only matching credentials", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-first");
    let release: (value: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
    const first = GET(imageRequest("pid=abc123"));
    const second = GET(imageRequest("pid=abc123"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    vi.stubEnv("WEIBO_ACCOUNT_ID", "9002");
    release(Response.json({ abc123: "https://wx1.sinaimg.cn/pic.gif" }));
    expect((await first).status).toBe(409);
    expect((await second).status).toBe(409);
    expect(imageProxyStatsForTests().activeDownloads).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("maps network, timeout and expired-session failures to actionable errors", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-image-cookie");
    const failures: [Error, number][] = [[new TypeError("network"), 502], [new DOMException("timeout", "TimeoutError"), 504]];
    for (const [error, status] of failures) {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
      expect((await GET(imageRequest("pid=abc123"))).status).toBe(status);
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    expect((await GET(imageRequest("pid=abc123"))).status).toBe(401);
    expect((await GET(imageRequest("url=" + encodeURIComponent("https://upload.api.weibo.com/2/mss/msget?fid=123")))).status).toBe(401);
    expect((await GET(imageRequest("url=" + encodeURIComponent("https://wx1.sinaimg.cn/large/fixture.jpg")))).status).toBe(502);
  });
});
