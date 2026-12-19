import type { AccountProfileResponse } from "@/types/api";
import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import { validateImageUrl } from "@/server/image-proxy/validator";
import { UpstreamProtocolError } from "./errors";
import { checkBusinessError } from "./protocol";
import { fetchUpstreamJson } from "./service";
import type { ServerSession } from "./session";

function profileAvatar(candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    try {
      const target = validateImageUrl(candidate);
      if (target.category === "public-avatar") return canonicalizePublicAvatarUrl(target.url.href);
    } catch {
      // An obsolete avatar URL need not hide the account name or the next available image.
    }
  }
  return "";
}

export async function fetchSignedInUser(session: ServerSession): Promise<Record<string, unknown>> {
  const url = new URL("https://weibo.com/ajax/profile/info");
  url.searchParams.set("uid", session.ownUserId);
  const payload = await fetchUpstreamJson(url.href, session.cookie, 8000);
  checkBusinessError(payload);
  const record = payload as { ok?: unknown; data?: { user?: Record<string, unknown> } };
  const user = record.data?.user;
  const id = user?.idstr ?? user?.id;
  if (record.ok !== 1 || !user || String(id) !== session.ownUserId ||
      (typeof id === "number" && !Number.isSafeInteger(id))) {
    throw new UpstreamProtocolError("Profile does not identify the signed-in account");
  }
  return user;
}

export async function fetchAccountProfile(session: ServerSession): Promise<AccountProfileResponse["profile"]> {
  const user = await fetchSignedInUser(session);
  const name = typeof user.name === "string" ? user.name.trim() : "";
  const screenName = typeof user.screen_name === "string" ? user.screen_name.trim() : "";
  if (!name && !screenName) throw new UpstreamProtocolError("Missing account profile name");
  return {
    name: name || screenName,
    screen_name: screenName || name,
    avatar: profileAvatar([user.avatar_large, user.avatar_hd, user.profile_image_url]),
  };
}
