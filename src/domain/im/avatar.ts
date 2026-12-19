const SINA_IMAGE_HOST_PATTERN = /^([a-z0-9-]+\.)?sinaimg\.cn$/i;
const VOLATILE_AVATAR_QUERY_PARAMETERS = new Set(["kid", "expires", "ssig"]);

/**
 * Weibo refreshes the CDN signature on otherwise identical avatar URLs every few seconds.
 *
 * Those public Sina image paths remain fetchable without the signature, while keeping it in the
 * client-visible URL makes React/Base UI reset the image state and defeats both browser and proxy
 * caches on every contacts refresh. Strip only the known volatile signature fields and only from
 * the public avatar CDN; all other hosts and stable query parameters keep their exact value.
 */
export function canonicalizePublicAvatarUrl(rawUrl?: string): string {
  if (!rawUrl) {
    return "";
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return rawUrl;
  }

  if (!SINA_IMAGE_HOST_PATTERN.test(parsedUrl.hostname)) {
    return rawUrl;
  }

  let changed = false;
  for (const key of [...parsedUrl.searchParams.keys()]) {
    if (VOLATILE_AVATAR_QUERY_PARAMETERS.has(key.toLowerCase())) {
      parsedUrl.searchParams.delete(key);
      changed = true;
    }
  }

  return changed ? parsedUrl.toString() : rawUrl;
}
