import { InvalidParamsError } from "../weibo/errors";

export type FileTargetCategory = "authenticated-file" | "public-file";

export interface ValidatedFileTarget {
  category: FileTargetCategory;
  url: URL;
}

const SINAIMG_HOST_PATTERN = /^([a-z0-9-]+\.)?sinaimg\.cn$/i;
const IPV4_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;

function hasUnsafeHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    IPV4_PATTERN.test(normalized) ||
    normalized.includes(":") ||
    normalized.startsWith("[") ||
    normalized.endsWith("]");
}

function parseHttpsUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new InvalidParamsError("Invalid file URL format");
  }

  if (url.protocol !== "https:") {
    throw new InvalidParamsError("Only HTTPS protocol is permitted for file download");
  }
  if (url.username || url.password) {
    throw new InvalidParamsError("Userinfo in file URL is not permitted");
  }
  if (url.port && url.port !== "443") {
    throw new InvalidParamsError("Custom ports are not permitted for file download");
  }
  if (hasUnsafeHost(url.hostname)) {
    throw new InvalidParamsError("Private or loopback hosts are not permitted");
  }
  return url;
}

/** The user-supplied target is strictly the authenticated Weibo attachment endpoint. */
export function validateFileUrl(rawUrl: string): ValidatedFileTarget {
  const url = parseHttpsUrl(rawUrl);
  const hostname = url.hostname.toLowerCase();
  if (
    (hostname === "upload.api.weibo.com" || hostname === "api.weibo.com") &&
    url.pathname === "/2/mss/msget" &&
    Boolean(url.searchParams.get("fid"))
  ) {
    return { category: "authenticated-file", url };
  }
  throw new InvalidParamsError("Only Weibo file attachment URLs can be downloaded");
}

/**
 * The attachment endpoint redirects to a public Sina image/file CDN. Redirects never regain
 * authenticated status, which makes the cookie boundary explicit rather than incidental.
 */
export function validateFileRedirectUrl(rawUrl: string): ValidatedFileTarget {
  const url = parseHttpsUrl(rawUrl);
  if (!SINAIMG_HOST_PATTERN.test(url.hostname)) {
    throw new InvalidParamsError("Redirect target is not a permitted file host");
  }
  return { category: "public-file", url };
}
