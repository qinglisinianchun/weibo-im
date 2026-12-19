import {
  UpstreamBusinessError,
  UpstreamProtocolError,
  SessionExpiredError,
} from "./errors";

export function buildContactsUrl(): string {
  const timestamp = Date.now();
  return `https://api.weibo.com/webim/2/direct_messages/contacts.json?special_source=3&add_virtual_user=3,4&is_include_group=0&need_back=0,0&is_include_folder=1&count=50&source=209678993&t=${timestamp}`;
}

export function buildGroupMessagesUrl(
  id: string,
  count: number,
  maxMid: string
): string {
  const timestamp = Date.now();
  return `https://api.weibo.com/webim/groupchat/query_messages.json?convert_emoji=1&query_sender=1&count=${count}&id=${encodeURIComponent(id)}&max_mid=${encodeURIComponent(maxMid)}&source=209678993&t=${timestamp}`;
}

export function buildGroupMessageUrl(id: string, mid: string): string {
  const query = new URLSearchParams({ id, mid, source: "209678993", t: String(Date.now()) });
  return `https://api.weibo.com/webim/groupchat/query_message.json?${query}`;
}

export function buildDirectMessagesUrl(
  id: string,
  count: number,
  maxMid: string
): string {
  const timestamp = Date.now();
  return `https://api.weibo.com/webim/2/direct_messages/conversation.json?convert_emoji=1&count=${count}&max_id=${encodeURIComponent(maxMid)}&uid=${encodeURIComponent(id)}&is_include_group=0&from_contacts=1&source=209678993&t=${timestamp}`;
}

export function buildGroupReadRequest(id: string): { url: string; body: string } {
  return {
    url: "https://api.weibo.com/webim/groupchat/clear_unread.json",
    body: `id=${encodeURIComponent(id)}&source=209678993`,
  };
}

export function buildDirectMessageReadRequest(id: string): { url: string; body: string } {
  return {
    url: "https://api.weibo.com/webim/2/direct_messages/set_unread_count.json",
    body: `type=2&is_folder=1&uid=${encodeURIComponent(id)}&source=209678993`,
  };
}

/**
 * Weibo auth-family error codes: every one of them means "this credential is no longer usable",
 * which the app must surface as a re-login prompt rather than as a transient upstream failure.
 *
 * 21301 is the one this list was missing, and it is the code a plainly expired web session
 * actually returns — its absence is what let a dead session look like a network blip for hours
 * (S-52). Weibo answers these with HTTP 200 and an `error_code` body, so this table, not the
 * status code, is the only place the distinction can be made.
 */
const SESSION_EXPIRED_CODES = new Set([
  "21301", // 认证失败 — the expired-session code in practice
  "21314", // token used
  "21315", // token expired
  "21316", // illegal token
  "21317", // unknown token
  "21327", // expired token
  "21332", // invalid access token
]);

export function checkBusinessError(payload: unknown): void {
  if (!payload || typeof payload !== "object") {
    throw new UpstreamProtocolError("Invalid response from Weibo upstream");
  }

  const record = payload as Record<string, unknown>;

  if (record.error_code !== undefined || record.error !== undefined) {
    const errorCodeString = String(record.error_code || "UPSTREAM_ERROR");
    if (SESSION_EXPIRED_CODES.has(errorCodeString)) {
      throw new SessionExpiredError();
    }
    throw new UpstreamBusinessError("Weibo rejected the operation", /^[A-Za-z0-9_-]{1,64}$/.test(errorCodeString) ? errorCodeString : "UPSTREAM_ERROR");
  }

  if (record.errno !== undefined && record.errno !== 0) {
    throw new UpstreamBusinessError("Weibo rejected the operation", "UPSTREAM_ERROR");
  }

  if (record.result === false || record.result === "false") {
    throw new UpstreamBusinessError(
      "Upstream operation returned failure result",
      "OPERATION_FAILED"
    );
  }
}

export function verifyReadSuccess(payload: unknown): void {
  checkBusinessError(payload);

  const record = payload as Record<string, unknown>;

  const hasResultTrue =
    record.result === true || record.result === "true" || record.result === 1;

  const hasLastReadMid =
    (typeof record.last_read_mid === "string" &&
      record.last_read_mid.trim().length > 0) ||
    (typeof record.last_read_mid === "number" && record.last_read_mid > 0);

  if (!hasResultTrue && !hasLastReadMid) {
    throw new UpstreamProtocolError(
      "Upstream read confirmation did not match a verified success shape"
    );
  }
}
