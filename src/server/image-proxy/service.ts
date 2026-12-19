import { validateImageUrl, ValidatedImageTarget } from "./validator";
import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import { MAX_IMAGE_BYTES } from "@/domain/im/upload";
import { rasterContentType } from "@/domain/im/image-format";
import {
  SessionExpiredError,
  SessionMissingError,
  UpstreamNetworkError,
  UpstreamProtocolError,
  UpstreamTimeoutError,
  WeiboApiError,
} from "../weibo/errors";

interface CachedImageEntry {
  bytes: Uint8Array;
  contentType: string;
  cachedAt: number;
}

interface LoadedImage {
  bytes: Uint8Array;
  contentType: string;
}

const memoryAvatarCache = new Map<string, CachedImageEntry>();
const inFlightImages = new Map<string, Promise<LoadedImage>>();
let cachedAvatarBytes = 0;
let activeImageDownloads = 0;
let downloadWaiters: Array<() => void> = [];

const AVATAR_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_AVATAR_CACHE_ITEMS = 200;
export const DEFAULT_MAX_AVATAR_CACHE_BYTES = 64 * 1024 * 1024;
export { MAX_IMAGE_BYTES };
export const DEFAULT_MAX_CONCURRENT_IMAGE_DOWNLOADS = 8;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 3;

function positiveInteger(name: string, fallback: number): number {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : fallback;
}

export function maxAvatarCacheBytes(): number {
  return positiveInteger("WEIBO_IM_IMAGE_CACHE_BYTES", DEFAULT_MAX_AVATAR_CACHE_BYTES);
}

export function maxConcurrentImageDownloads(): number {
  return positiveInteger(
    "WEIBO_IM_IMAGE_MAX_CONCURRENCY",
    DEFAULT_MAX_CONCURRENT_IMAGE_DOWNLOADS
  );
}

function deleteCachedAvatar(key: string): void {
  const entry = memoryAvatarCache.get(key);
  if (!entry) {
    return;
  }
  memoryAvatarCache.delete(key);
  cachedAvatarBytes -= entry.bytes.byteLength;
}

function cachedAvatar(key: string): CachedImageEntry | null {
  const entry = memoryAvatarCache.get(key);
  if (!entry) {
    return null;
  }
  if (Date.now() - entry.cachedAt >= AVATAR_CACHE_TTL_MS) {
    deleteCachedAvatar(key);
    return null;
  }
  // Map insertion order is the LRU order. A frequently used avatar should not be evicted merely
  // because it was first seen before a one-off image.
  memoryAvatarCache.delete(key);
  memoryAvatarCache.set(key, entry);
  return entry;
}

function cacheAvatar(key: string, image: LoadedImage): void {
  deleteCachedAvatar(key);
  const byteBudget = maxAvatarCacheBytes();
  if (image.bytes.byteLength > byteBudget) {
    return;
  }
  while (
    memoryAvatarCache.size >= MAX_AVATAR_CACHE_ITEMS ||
    cachedAvatarBytes + image.bytes.byteLength > byteBudget
  ) {
    const oldestKey = memoryAvatarCache.keys().next().value as string | undefined;
    if (!oldestKey) {
      break;
    }
    deleteCachedAvatar(oldestKey);
  }
  memoryAvatarCache.set(key, {
    bytes: image.bytes,
    contentType: image.contentType,
    cachedAt: Date.now(),
  });
  cachedAvatarBytes += image.bytes.byteLength;
}

async function acquireDownloadSlot(): Promise<void> {
  if (activeImageDownloads < maxConcurrentImageDownloads()) {
    activeImageDownloads += 1;
    return;
  }
  await new Promise<void>((resolve) => downloadWaiters.push(resolve));
}

function releaseDownloadSlot(): void {
  const next = downloadWaiters.shift();
  if (next) {
    // The released slot transfers to the next waiter, so the active count does not change.
    next();
    return;
  }
  activeImageDownloads -= 1;
}

export async function withDownloadSlot<Result>(work: () => Promise<Result>): Promise<Result> {
  await acquireDownloadSlot();
  try {
    return await work();
  } finally {
    releaseDownloadSlot();
  }
}

/**
 * One hop. The cookie is decided from this hop's own category, never carried over from the
 * previous one — that is the invariant ADR-0001 states as "no session cookie to public hosts".
 */
async function fetchImage(
  target: ValidatedImageTarget,
  sessionCookie?: string | null
): Promise<Response> {
  const requestHeaders: Record<string, string> = {
    Referer: "https://api.weibo.com/chat",
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
  };

  if (target.category === "authenticated-media" && sessionCookie) {
    requestHeaders["Cookie"] = sessionCookie;
  }

  try {
    return await fetch(target.url.toString(), {
      method: "GET",
      headers: requestHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });
  } catch (networkError: unknown) {
    if (networkError instanceof DOMException && networkError.name === "TimeoutError") {
      throw new UpstreamTimeoutError();
    }
    const message = networkError instanceof Error ? networkError.message : "Image fetch failed";
    throw new UpstreamNetworkError(message);
  }
}

/** Reads no more than the accepted image size, cancelling upstream as soon as it crosses it. */
export async function readBoundedImageBody(response: Response, maxBytes = MAX_IMAGE_BYTES): Promise<Uint8Array> {
  if (!response.body) {
    // Some tests and non-standard fetch implementations omit `body`. The post-read guard keeps
    // those implementations safe; standards-compliant responses always take the streaming path.
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new UpstreamProtocolError("Image is too large");
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        await reader.cancel("Image exceeds proxy byte limit");
        throw new UpstreamProtocolError("Image is too large");
      }
      chunks.push(value);
    }
  } catch (error: unknown) {
    if (error instanceof WeiboApiError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : "Image response stream failed";
    throw new UpstreamNetworkError(message);
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function downloadImage(
  validatedTarget: ValidatedImageTarget,
  sessionCookie?: string | null
): Promise<LoadedImage> {
  /*
   * Shared images are fetched through `upload.api.weibo.com/2/mss/msget`, and upstream answers
   * that with a 302 to the `sinaimg.cn` CDN copy rather than with bytes. Each hop is re-validated
   * and the cookie is selected from that hop's category, so it is dropped on a public redirect.
   */
  let currentTarget = validatedTarget;
  let remoteResponse: Response;
  let hopsLeft = MAX_REDIRECT_HOPS;

  for (;;) {
    remoteResponse = await fetchImage(currentTarget, sessionCookie);

    if (!REDIRECT_STATUSES.has(remoteResponse.status)) {
      break;
    }
    if (hopsLeft === 0) {
      await remoteResponse.body?.cancel();
      throw new UpstreamNetworkError("Image proxy followed too many redirects");
    }
    hopsLeft -= 1;

    const location = remoteResponse.headers.get("location");
    if (!location) {
      await remoteResponse.body?.cancel();
      throw new UpstreamProtocolError("Redirect without a location header");
    }
    try {
      currentTarget = validateImageUrl(new URL(location, currentTarget.url).toString());
    } catch {
      await remoteResponse.body?.cancel();
      throw new UpstreamNetworkError("Redirect target is not a permitted image host");
    }
    await remoteResponse.body?.cancel();
  }

  if (!remoteResponse.ok) {
    await remoteResponse.body?.cancel();
    if (currentTarget.category === "authenticated-media" && remoteResponse.status === 401) {
      throw new SessionExpiredError();
    }
    throw new UpstreamNetworkError(
      `Remote image fetch returned HTTP status ${remoteResponse.status}`
    );
  }

  const rawContentType = remoteResponse.headers.get("content-type") || "";
  const normalizedContentType = rawContentType.toLowerCase().split(";")[0].trim();

  const binary = normalizedContentType === "application/octet-stream";
  if (!normalizedContentType.startsWith("image/") && !binary) {
    await remoteResponse.body?.cancel();
    throw new UpstreamProtocolError(
      `Remote content-type ${normalizedContentType || "unknown"} is not an image`
    );
  }
  const declaredLength = Number(remoteResponse.headers.get("content-length") || 0);
  if (
    normalizedContentType === "image/svg+xml" ||
    (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES)
  ) {
    await remoteResponse.body?.cancel();
    throw new UpstreamProtocolError("Unsupported image format or size");
  }

  const bytes = await readBoundedImageBody(remoteResponse);
  const detected = rasterContentType(bytes);
  if (binary && !detected) throw new UpstreamProtocolError("Unrecognized binary image");
  return { bytes, contentType: detected ?? normalizedContentType };
}

function responseFor(image: LoadedImage, cache: "HIT" | "MISS" | "BYPASS"): Response {
  // Constructing from the array-like yields an ArrayBuffer-backed view, which is a portable
  // BodyInit even when an upstream implementation supplied a SharedArrayBuffer-backed chunk.
  return new Response(new Uint8Array(image.bytes), {
    headers: {
      "Content-Type": image.contentType,
      "Cache-Control":
        cache === "BYPASS"
          ? "private, no-store, max-age=0"
          : "public, max-age=86400, stale-while-revalidate=604800",
      "X-Image-Cache": cache,
    },
  });
}

function inFlightKey(target: ValidatedImageTarget, sessionCookie?: string | null): string {
  // Authenticated requests only coalesce when both URL and credential are identical. The cookie
  // never leaves this short-lived in-memory key and is removed as soon as the request settles.
  return target.category === "public-avatar"
    ? `public\0${target.url.toString()}`
    : `private\0${target.url.toString()}\0${sessionCookie ?? ""}`;
}

/** Return only previously fetched public bytes. Private images have no shared cache. */
export function localPublicImage(rawUrl: string) {
  try {
    const target = validateImageUrl(canonicalizePublicAvatarUrl(rawUrl));
    return target.category === "public-avatar" ? cachedAvatar(target.url.toString()) : null;
  } catch {
    return null;
  }
}

export async function proxyImage(
  rawUrlString: string,
  sessionCookie?: string | null
): Promise<Response> {
  const validatedTarget = validateImageUrl(canonicalizePublicAvatarUrl(rawUrlString));
  const targetUrl = validatedTarget.url.toString();

  if (
    validatedTarget.category === "authenticated-media" &&
    (!sessionCookie || sessionCookie.trim().length === 0)
  ) {
    throw new SessionMissingError("Authentication required for private media");
  }

  if (validatedTarget.category === "public-avatar") {
    const cachedEntry = cachedAvatar(targetUrl);
    if (cachedEntry) {
      return responseFor(cachedEntry, "HIT");
    }
  }

  const key = inFlightKey(validatedTarget, sessionCookie);
  let pending = inFlightImages.get(key);
  if (!pending) {
    pending = withDownloadSlot(async () => {
      const image = await downloadImage(validatedTarget, sessionCookie);
      if (validatedTarget.category === "public-avatar") {
        cacheAvatar(targetUrl, image);
      }
      return image;
    });
    inFlightImages.set(key, pending);
    void pending.finally(() => inFlightImages.delete(key)).catch(() => {
      // The original caller observes the rejection; this branch only settles `finally`'s promise.
    });
  }

  const image = await pending;
  return responseFor(image, validatedTarget.category === "public-avatar" ? "MISS" : "BYPASS");
}

/** Narrow observability hook for budget tests; production behavior does not depend on it. */
export function imageProxyStatsForTests(): {
  cacheItems: number;
  cacheBytes: number;
  inFlight: number;
  activeDownloads: number;
} {
  return {
    cacheItems: memoryAvatarCache.size,
    cacheBytes: cachedAvatarBytes,
    inFlight: inFlightImages.size,
    activeDownloads: activeImageDownloads,
  };
}

export function resetImageProxyForTests(): void {
  memoryAvatarCache.clear();
  inFlightImages.clear();
  cachedAvatarBytes = 0;
  activeImageDownloads = 0;
  downloadWaiters = [];
}
