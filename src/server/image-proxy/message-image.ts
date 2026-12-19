import { isPictureId, protocolPictureUrl, type MessageImageSource } from "@/domain/im/message-image";
import { InvalidParamsError, SessionExpiredError, SessionMissingError, UpstreamNetworkError, UpstreamProtocolError, UpstreamTimeoutError, WeiboApiError } from "../weibo/errors";
import { checkBusinessError } from "../weibo/protocol";
import { getServerSession, type ServerSession } from "../weibo/session";
import { proxyImage, readBoundedImageBody, withDownloadSlot } from "./service";
import { validateImageUrl } from "./validator";

export function messageImageSession(account: unknown): ServerSession {
  const session = getServerSession();
  if (!session) throw new SessionMissingError();
  if (session.accountId !== account) throw new WeiboApiError("账号已切换，请重新打开图片", 409, "ACCOUNT_MISMATCH");
  return session;
}

export function parseImageSource(value: unknown): MessageImageSource {
  if (!value || typeof value !== "object" || !("kind" in value)) throw new InvalidParamsError("Missing image source");
  if (value.kind === "pid" && "pid" in value && isPictureId(value.pid)) return { kind: "pid", pid: value.pid };
  if (value.kind === "url" && "url" in value && typeof value.url === "string" && value.url.length <= 4096) {
    validateImageUrl(value.url);
    return { kind: "url", url: value.url };
  }
  throw new InvalidParamsError("Invalid image source");
}

// Resolve only a single picture ID, with no durable account-derived URL cache.
const pendingPictures = new Map<string, Promise<string>>();

async function pictureUrl(pid: string, session: ServerSession): Promise<string> {
  const key = `${session.accountId}\0${session.cookie}\0${pid}`;
  let pending = pendingPictures.get(key);
  if (!pending) {
    pending = withDownloadSlot(async () => {
      const url = new URL("https://api.weibo.com/webim/pic_infos.json");
      url.search = new URLSearchParams({ pids: pid, source: "209678993" }).toString();
      let response: Response;
      try {
        response = await fetch(url, { redirect: "manual", cache: "no-store",
          signal: AbortSignal.timeout(6000), headers: { Cookie: session.cookie, Referer: "https://api.weibo.com/chat" } });
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") throw new UpstreamTimeoutError();
        throw new UpstreamNetworkError("Picture metadata request failed");
      }
      if (response.status === 401) {
        await response.body?.cancel();
        throw new SessionExpiredError();
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new UpstreamNetworkError(`Picture metadata returned HTTP ${response.status}`);
      }
      // One URL mapping is at most a few KiB; bound a malformed upstream response before JSON parsing.
      const bytes = await readBoundedImageBody(response, 64 * 1024);
      let data: unknown;
      try { data = JSON.parse(new TextDecoder().decode(bytes)); }
      catch { throw new UpstreamProtocolError("Invalid picture metadata"); }
      checkBusinessError(data);
      if (!data || typeof data !== "object" || !Object.hasOwn(data, pid)) throw new UpstreamProtocolError("Picture ID was not resolved");
      const resolved = protocolPictureUrl(Reflect.get(data, pid));
      if (!resolved) throw new UpstreamProtocolError("Picture metadata did not return a permitted image address");
      validateImageUrl(resolved);
      return resolved;
    });
    pendingPictures.set(key, pending);
    void pending.finally(() => pendingPictures.delete(key)).catch(() => {});
  }
  return pending;
}

export async function resolveServerImage(source: MessageImageSource, account: unknown): Promise<{ url: string; session: ServerSession }> {
  const session = messageImageSession(account);
  const url = source.kind === "pid" ? await pictureUrl(source.pid, session) : validateImageUrl(source.url).url.href;
  messageImageSession(account);
  return { url, session };
}

/** Preserve the original container: decoding and animation belong to the platform image renderer. */
export async function proxyMessageImage(source: MessageImageSource, account: unknown): Promise<Response> {
  const { url, session } = await resolveServerImage(source, account);
  const response = await proxyImage(url, session.cookie);
  messageImageSession(account);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, { headers });
}
