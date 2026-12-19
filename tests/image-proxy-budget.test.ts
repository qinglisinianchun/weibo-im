import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_IMAGE_BYTES,
  imageProxyStatsForTests,
  proxyImage,
  resetImageProxyForTests,
} from "@/server/image-proxy/service";
import { UpstreamProtocolError } from "@/server/weibo/errors";

function imageResponse(bytes: Uint8Array): Response {
  return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } });
}

describe("image proxy memory budgets", () => {
  beforeEach(() => {
    resetImageProxyForTests();
  });

  afterEach(() => {
    resetImageProxyForTests();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("cancels a chunked response as soon as its streamed bytes cross the limit", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let suppliedChunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        suppliedChunks += 1;
        controller.enqueue(chunk);
        if (suppliedChunks > 100) {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(body, { headers: { "content-type": "image/png" } })
      )
    );

    await expect(
      proxyImage("https://wx1.sinaimg.cn/large/stream-over-limit.png")
    ).rejects.toBeInstanceOf(UpstreamProtocolError);

    expect(cancelled).toBe(true);
    expect(suppliedChunks).toBeLessThanOrEqual(MAX_IMAGE_BYTES / chunk.byteLength + 2);
    expect(imageProxyStatsForTests()).toMatchObject({ cacheItems: 0, cacheBytes: 0 });
  });

  it("coalesces concurrent requests for the same resource and then serves the cache", async () => {
    let releaseFetch!: (response: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise<Response>((resolve) => {
        releaseFetch = resolve;
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const url = "https://wx2.sinaimg.cn/large/coalesced.png";

    const first = proxyImage(url);
    const second = proxyImage(url);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(imageProxyStatsForTests().inFlight).toBe(1);
    releaseFetch(imageResponse(new Uint8Array([1, 2, 3])));

    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(new Uint8Array(await firstResponse.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array(await secondResponse.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const cached = await proxyImage(url);
    expect(cached.headers.get("x-image-cache")).toBe("HIT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares one cache entry across rotating Sina avatar signatures", async () => {
    const fetchMock = vi.fn().mockResolvedValue(imageResponse(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetchMock);
    const baseUrl = "https://tvax1.sinaimg.cn/crop.0.0.180.180/avatar.jpg?hash=0";

    await proxyImage(`${baseUrl}&KID=imgbed%2Ctva&Expires=100&ssig=first`);
    const second = await proxyImage(
      `${baseUrl}&KID=imgbed%2Ctva&Expires=200&ssig=second`
    );

    expect(second.headers.get("x-image-cache")).toBe("HIT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      baseUrl,
      expect.objectContaining({ method: "GET" })
    );
  });

  it("evicts least-recently-used avatars to stay within the total byte budget", async () => {
    vi.stubEnv("WEIBO_IM_IMAGE_CACHE_BYTES", "6");
    const fetchMock = vi.fn().mockImplementation(async (input: string) =>
      imageResponse(
        input.includes("first")
          ? new Uint8Array([1, 1, 1, 1])
          : new Uint8Array([2, 2, 2, 2])
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const firstUrl = "https://wx1.sinaimg.cn/large/first.png";
    const secondUrl = "https://wx1.sinaimg.cn/large/second.png";

    await proxyImage(firstUrl);
    await proxyImage(secondUrl);
    expect(imageProxyStatsForTests()).toMatchObject({ cacheItems: 1, cacheBytes: 4 });
    await proxyImage(firstUrl);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("limits distinct upstream downloads while still deduplicating queued resources", async () => {
    vi.stubEnv("WEIBO_IM_IMAGE_MAX_CONCURRENCY", "1");
    const releases: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise<Response>((resolve) => releases.push(resolve))
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = proxyImage("https://wx1.sinaimg.cn/large/concurrent-a.png");
    const second = proxyImage("https://wx1.sinaimg.cn/large/concurrent-b.png");
    const secondDuplicate = proxyImage("https://wx1.sinaimg.cn/large/concurrent-b.png");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(imageProxyStatsForTests()).toMatchObject({ activeDownloads: 1, inFlight: 2 });

    releases.shift()!(imageResponse(new Uint8Array([1])));
    await first;
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    releases.shift()!(imageResponse(new Uint8Array([2])));
    await Promise.all([second, secondDuplicate]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
