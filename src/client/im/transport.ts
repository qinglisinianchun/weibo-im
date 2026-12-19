import { WeiboContact, type WeiboMessage, type WeiboReaction } from "@/types/im";
import type {
  ContactsResponse,
  FavoritesResponse,
  FavoriteToggleResponse,
  MembersResponse,
  MemberSyncResponse,
  MessagesResponse,
  PollResponse,
  ReadResponse,
  SearchResponse,
  SpeakersResponse,
  UpstreamStatus,
} from "@/types/api";
import { makeConversationKey } from "@/domain/im/conversation";
import type { UploadKind } from "@/domain/im/upload";

export type { ContactsResponse, MessagesResponse, PollResponse, ReadResponse, UpstreamStatus };

export type SendMessageRequest = {
  accountId: string;
  conversationKey: string;
} & ({ text: string; replyTo?: string } | { kind: UploadKind; file: File });

export class ImTransportError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ImTransportError";
    this.status = status;
    this.code = code;
  }
}

function assertIdentity(payload: Record<string, unknown>, expectedAccountId?: string, expectedConversationKey?: string) {
  if (!payload || typeof payload !== "object" || typeof payload.accountId !== "string" || !payload.accountId) {
    throw new ImTransportError("Missing response account identity", 502, "PROTOCOL_ERROR");
  }
  if (expectedAccountId && payload.accountId !== expectedAccountId) {
    throw new ImTransportError("Account mismatch in response", 409, "ACCOUNT_MISMATCH");
  }
  if (expectedConversationKey && payload.conversationKey !== expectedConversationKey) {
    throw new ImTransportError("Conversation mismatch in response", 409, "CONVERSATION_MISMATCH");
  }
}

function assertMessageList(messages: unknown): asserts messages is WeiboMessage[] {
  if (!Array.isArray(messages) || messages.some(message => !message ||
      !["string", "number"].includes(typeof message.id) || !String(message.id))) {
    throw new ImTransportError("Invalid message list response", 502, "PROTOCOL_ERROR");
  }
}

export async function postLike(accountId: string, conversationKey: string, messageId: string, selected: boolean): Promise<WeiboReaction[]> {  const response = await fetch("/api/weibo/like", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, conversationKey, messageId, selected }),
  });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId, conversationKey);
  if (payload.ok !== true || payload.messageId !== messageId || !Array.isArray(payload.reactions)) {
    throw new ImTransportError("未收到消息的点赞状态", 502, "PROTOCOL_ERROR");
  }
  return payload.reactions;
}

export async function postMessage(message: SendMessageRequest): Promise<void> {
  let body: BodyInit;
  let headers: HeadersInit | undefined;
  if ("file" in message) {
    const data = new FormData();
    data.set("accountId", message.accountId);
    data.set("conversationKey", message.conversationKey);
    data.set("kind", message.kind);
    data.set("file", message.file);
    body = data;
  } else {
    headers = { "Content-Type": "application/json" };
    body = JSON.stringify(message);
  }
  const response = await fetch("/api/weibo/send", {
    method: "POST",
    headers,
    body,
  });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, message.accountId, message.conversationKey);
  if (payload.ok !== true) {
    throw new ImTransportError("未收到微博发送确认", 502, "PROTOCOL_ERROR");
  }
}

/**
 * Read-through responses no longer say where the rows came from; they say whether Weibo was
 * reachable for this read (ADR-0003). Both fields are part of the contract, so a payload without
 * them is a protocol error rather than a silently degraded success.
 */
function assertEnvelope(payload: Record<string, unknown>): UpstreamStatus {
  if (payload.ok !== true) {
    throw new ImTransportError("Response is not a success envelope", 502, "PROTOCOL_ERROR");
  }
  const upstream = payload.upstream;
  if (!upstream || typeof upstream !== "object" || Array.isArray(upstream)) {
    throw new ImTransportError("Missing upstream status in response", 502, "PROTOCOL_ERROR");
  }
  const status = (upstream as Record<string, unknown>).status;
  const fetchedAt = (upstream as Record<string, unknown>).fetchedAt;
  const upstreamError = (upstream as Record<string, unknown>).error;
  if (status !== "ok" && status !== "unreachable") {
    throw new ImTransportError("Invalid upstream status in response", 502, "PROTOCOL_ERROR");
  }
  if (fetchedAt !== null && typeof fetchedAt !== "number") {
    throw new ImTransportError("Invalid upstream fetch timestamp", 502, "PROTOCOL_ERROR");
  }
  if (upstreamError !== undefined &&
      (!upstreamError || typeof upstreamError !== "object" ||
       typeof (upstreamError as Record<string, unknown>).code !== "string")) {
    throw new ImTransportError("Invalid upstream error in response", 502, "PROTOCOL_ERROR");
  }
  return upstream as unknown as UpstreamStatus;
}

async function extractErrorDetails(response: Response): Promise<{ message: string; code: string }> {
  const fallbackStatusText = "HTTP " + String(response.status);
  try {
    const errorJson = await response.json();
    if (errorJson && typeof errorJson === "object") {
      const nestedError = errorJson.error;
      if (nestedError && typeof nestedError === "object") {
        return {
          message: nestedError.message || fallbackStatusText,
          code: nestedError.code || "API_ERROR",
        };
      }
      if (typeof errorJson.message === "string") {
        return {
          message: errorJson.message,
          code: typeof errorJson.code === "string" ? errorJson.code : "API_ERROR",
        };
      }
    }
  } catch {
    try {
      const plainText = await response.text();
      if (plainText && plainText.trim().length > 0) {
        return {
          message: plainText.trim(),
          code: "HTTP_ERROR",
        };
      }
    } catch {
      return {
        message: fallbackStatusText,
        code: "NETWORK_ERROR",
      };
    }
  }
  return {
    message: fallbackStatusText,
    code: "HTTP_ERROR",
  };
}

export async function fetchContacts(options?: {
  signal?: AbortSignal;
  expectedAccountId?: string;
}): Promise<ContactsResponse> {
  const response = await fetch("/api/weibo/contacts", {
    method: "GET",
    signal: options?.signal,
  });

  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }

  const payload = await response.json();
  assertIdentity(payload, options?.expectedAccountId);
  const upstream = assertEnvelope(payload);
  if (!Array.isArray(payload.contacts) || payload.contacts.some((contact: WeiboContact) =>
    !contact?.user || ![1, 2].includes(contact.user.type || 0) || !contact.user.id || !contact.message ||
    !Number.isFinite(contact.unread_count) || contact.unread_count < 0)) {
    throw new ImTransportError("Invalid contacts response", 502, "PROTOCOL_ERROR");
  }
  const contactsList = Array.isArray(payload.contacts) ? payload.contacts : [];
  const accountId = payload.accountId;

  if (payload.accountId && options?.expectedAccountId && payload.accountId !== options.expectedAccountId) {
    throw new ImTransportError("Account mismatch in contacts response", 409, "ACCOUNT_MISMATCH");
  }

  return {
    ok: true,
    accountId,
    contacts: contactsList,
    upstream,
  };
}

export interface TimelinePage {
  messages: WeiboMessage[];
  older: string | null;
  newer: string | null;
}

export async function fetchTimeline(accountId: string, conversationKey: string, messageId: string,
  direction: "around" | "older" | "newer", signal: AbortSignal): Promise<TimelinePage | null> {
  const query = new URLSearchParams({ accountId, conversationKey, messageId, direction });
  const response = await fetch("/api/weibo/timeline?" + query, { signal });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId, conversationKey);
  const page = payload.page;
  if (page === null) return null;
  assertMessageList(page.messages);
  if (![page.older, page.newer].every(cursor => cursor === null ||
    (typeof cursor === "string" && /^[1-9]\d{0,18}$/.test(cursor)))) {
    throw new ImTransportError("Invalid timeline cursor", 502, "PROTOCOL_ERROR");
  }
  return page;
}

export async function fetchQuoteRecord(accountId: string, conversationKey: string, messageId: string,
  upstream: boolean, resolveReply: boolean, signal: AbortSignal): Promise<{ messages: WeiboMessage[]; inferredSourceId?: string }> {
  const query = new URLSearchParams({ accountId, conversationKey, messageId, upstream: String(upstream), resolveReply: String(resolveReply) });
  const response = await fetch("/api/weibo/quote-record?" + query, { signal });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId, conversationKey);
  assertMessageList(payload.messages);
  const inferredSourceId = payload.inferredSourceId;
  if (inferredSourceId !== undefined && (typeof inferredSourceId !== "string" ||
    !/^[1-9]\d{0,18}$/.test(inferredSourceId) || BigInt(inferredSourceId) >= BigInt(messageId))) {
    throw new ImTransportError("Invalid inferred source", 502, "PROTOCOL_ERROR");
  }
  return { messages: payload.messages, inferredSourceId };
}

export async function fetchMessages(params: {
  id: string | number;
  isGroup: boolean;
  maxMid?: string | number;
  count?: number;
  signal?: AbortSignal;
  expectedAccountId?: string;
}): Promise<MessagesResponse> {
  const expectedConversationKey = makeConversationKey(params.isGroup, params.id);
  const searchParameters = new URLSearchParams();
  searchParameters.set("id", String(params.id));
  searchParameters.set("isGroup", String(params.isGroup));
  searchParameters.set("maxMid", String(params.maxMid || "0"));
  searchParameters.set("count", String(params.count || 20));

  const requestUrl = "/api/weibo/messages?" + searchParameters.toString();
  const response = await fetch(requestUrl, {
    method: "GET",
    signal: params.signal,
  });

  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }

  const payload = await response.json();
  assertIdentity(payload, params.expectedAccountId, expectedConversationKey);
  const upstream = assertEnvelope(payload);
  assertMessageList(payload.messages);
  if (typeof payload.hasMore !== "boolean" ||
      !(payload.nextCursor === null || typeof payload.nextCursor === "string")) {
    throw new ImTransportError("Invalid pagination response", 502, "PROTOCOL_ERROR");
  }
  if (params.maxMid && String(params.maxMid) !== "0" && upstream.status === "unreachable" &&
      payload.hasMore && payload.nextCursor === null) {
    // Keep the current cursor in chat, search and the photo viewer so reconnecting can fill the gap.
    throw new ImTransportError("暂时无法读取更早的历史，请重试", 503, "HISTORY_UNAVAILABLE");
  }
  const messagesList = Array.isArray(payload.messages) ? payload.messages : [];
  const accountId = payload.accountId;
  const conversationKey = payload.conversationKey;

  if (payload.conversationKey && payload.conversationKey !== expectedConversationKey) {
    throw new ImTransportError("Conversation key mismatch in messages response", 409, "CONVERSATION_MISMATCH");
  }

  if (payload.accountId && params.expectedAccountId && payload.accountId !== params.expectedAccountId) {
    throw new ImTransportError("Account mismatch in messages response", 409, "ACCOUNT_MISMATCH");
  }

  return {
    ok: true,
    accountId,
    conversationKey,
    messages: messagesList,
    hasMore: Boolean(payload.hasMore),
    nextCursor: payload.nextCursor || null,
    upstream,
  };
}

export async function fetchPoll(params: {
  activeId: string | number;
  isGroup: boolean;
  sinceTime?: number;
  signal?: AbortSignal;
  expectedAccountId?: string;
}): Promise<PollResponse> {
  const expectedConversationKey = makeConversationKey(params.isGroup, params.activeId);
  const searchParameters = new URLSearchParams();
  searchParameters.set("activeId", String(params.activeId));
  searchParameters.set("isGroup", String(params.isGroup));
  searchParameters.set("sinceTime", String(params.sinceTime || 0));

  const requestUrl = "/api/weibo/poll?" + searchParameters.toString();
  const response = await fetch(requestUrl, {
    method: "GET",
    signal: params.signal,
  });

  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }

  const payload = await response.json();
  assertIdentity(payload, params.expectedAccountId, expectedConversationKey);
  const upstream = assertEnvelope(payload);
  assertMessageList(payload.newMessages);

  const accountId = payload.accountId;
  const conversationKey = payload.conversationKey;

  if (payload.conversationKey && payload.conversationKey !== expectedConversationKey) {
    throw new ImTransportError("Conversation key mismatch in poll response", 409, "CONVERSATION_MISMATCH");
  }

  if (payload.accountId && params.expectedAccountId && payload.accountId !== params.expectedAccountId) {
    throw new ImTransportError("Account mismatch in poll response", 409, "ACCOUNT_MISMATCH");
  }

  return {
    ok: true,
    accountId,
    conversationKey,
    newMessages: Array.isArray(payload.newMessages) ? payload.newMessages : [],
    upstream,
  };
}

export async function postRead(params: {
  id: string | number;
  isGroup: boolean;
  signal?: AbortSignal;
  expectedAccountId: string;
}): Promise<ReadResponse> {
  const expectedConversationKey = makeConversationKey(params.isGroup, params.id);
  const requestBody = JSON.stringify({
    accountId: params.expectedAccountId,
    id: String(params.id),
    isGroup: params.isGroup,
  });

  const response = await fetch("/api/weibo/read", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: requestBody,
    signal: params.signal,
  });

  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }

  const payload = await response.json();
  assertIdentity(payload, params.expectedAccountId, expectedConversationKey);
  if (payload.ok !== true) {
    const errorMessage = payload.error?.message || "Read confirmation failed";
    const errorCode = payload.error?.code || "READ_FAILED";
    throw new ImTransportError(errorMessage, 500, errorCode);
  }

  const accountId = payload.accountId;
  const conversationKey = payload.conversationKey;

  if (payload.conversationKey && payload.conversationKey !== expectedConversationKey) {
    throw new ImTransportError("Conversation key mismatch in read response", 409, "CONVERSATION_MISMATCH");
  }

  if (payload.accountId && params.expectedAccountId && payload.accountId !== params.expectedAccountId) {
    throw new ImTransportError("Account mismatch in read response", 409, "ACCOUNT_MISMATCH");
  }

  return {
    ok: true,
    accountId,
    conversationKey,
  };
}

/** Bookmarks of the signed-in account, newest first. */
export async function fetchFavorites(accountId: string, options?: { signal?: AbortSignal }): Promise<FavoritesResponse> {
  const response = await fetch("/api/weibo/favorites", { method: "GET", signal: options?.signal });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId);
  if (payload.ok !== true || !Array.isArray(payload.favorites)) {
    throw new ImTransportError("Invalid favorites response", 502, "PROTOCOL_ERROR");
  }
  return { ok: true, accountId: payload.accountId, favorites: payload.favorites };
}

/** Add or remove one bookmark. The server snapshots the message when `favorite` is true. */
export async function setFavorite(params: {
  accountId: string;
  conversationKey: string;
  messageId: string;
  favorite: boolean;
  /** Fallback snapshot for a message the store has not persisted (summary-only rows). */
  message?: WeiboMessage;
}): Promise<FavoriteToggleResponse> {
  const response = await fetch("/api/weibo/favorites", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, params.accountId, params.conversationKey);
  if (payload.ok !== true || payload.favorite !== params.favorite || payload.messageId !== params.messageId) {
    throw new ImTransportError("未收到收藏状态确认", 502, "PROTOCOL_ERROR");
  }
  return payload as FavoriteToggleResponse;
}

/** Senders in the stored history (optionally one conversation), for the speaker filter. */
export async function fetchSpeakers(
  accountId: string,
  conversationKey?: string | null,
  options?: { signal?: AbortSignal }
): Promise<SpeakersResponse> {
  const query = new URLSearchParams();
  if (conversationKey) query.set("key", conversationKey);
  const suffix = query.size > 0 ? "?" + query.toString() : "";
  const response = await fetch("/api/weibo/search/speakers" + suffix, { method: "GET", signal: options?.signal });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId);
  if (payload.ok !== true || !Array.isArray(payload.speakers)) {
    throw new ImTransportError("Invalid speakers response", 502, "PROTOCOL_ERROR");
  }
  return { ok: true, accountId: payload.accountId, speakers: payload.speakers };
}

/** Local-history search across conversations; `senderId` restricts to one speaker. */
export async function searchHistory(params: {
  accountId: string;
  query: string;
  senderId?: string | null;
  conversationKey?: string | null;
  count?: number;
  /** Rows to skip in newest-first order (paging past the 100-row response cap). */
  offset?: number;
  signal?: AbortSignal;
}): Promise<SearchResponse> {
  const query = new URLSearchParams();
  const keyword = params.query.trim();
  if (keyword.length > 0) query.set("q", keyword);
  if (params.senderId) query.set("sender", params.senderId);
  if (params.conversationKey) query.set("key", params.conversationKey);
  query.set("count", String(params.count ?? 50));
  if (params.offset && params.offset > 0) query.set("offset", String(params.offset));
  const response = await fetch("/api/weibo/search?" + query.toString(), { method: "GET", signal: params.signal });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, params.accountId);
  if (payload.ok !== true || !Array.isArray(payload.hits)) {
    throw new ImTransportError("Invalid search response", 502, "PROTOCOL_ERROR");
  }
  assertMessageList((payload.hits as { message: unknown }[]).map((hit) => hit?.message));
  return { ok: true, accountId: payload.accountId, query: String(payload.query ?? keyword), hits: payload.hits };
}

/** Member directory lookup for the speaker filter (nickname or UID substring). */
export async function fetchMembers(
  accountId: string,
  query = "",
  options?: { limit?: number; signal?: AbortSignal }
): Promise<MembersResponse> {
  const searchParams = new URLSearchParams();
  if (query.trim().length > 0) searchParams.set("q", query.trim());
  searchParams.set("limit", String(options?.limit ?? 40));
  const response = await fetch("/api/weibo/members?" + searchParams.toString(), {
    method: "GET",
    signal: options?.signal,
  });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId);
  if (payload.ok !== true || !Array.isArray(payload.members) || typeof payload.total !== "number") {
    throw new ImTransportError("Invalid members response", 502, "PROTOCOL_ERROR");
  }
  return payload as MembersResponse;
}

/** Ask the server to refresh the member directory in the background. */
export async function syncMembers(
  accountId: string,
  reason: "login" | "focus" = "login"
): Promise<MemberSyncResponse> {
  const response = await fetch("/api/weibo/members/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, reason }),
  });
  if (!response.ok) {
    const details = await extractErrorDetails(response);
    throw new ImTransportError(details.message, response.status, details.code);
  }
  const payload = await response.json();
  assertIdentity(payload, accountId);
  if (payload.ok !== true || typeof payload.syncing !== "boolean" || typeof payload.started !== "boolean") {
    throw new ImTransportError("Invalid member sync response", 502, "PROTOCOL_ERROR");
  }
  return payload as MemberSyncResponse;
}
