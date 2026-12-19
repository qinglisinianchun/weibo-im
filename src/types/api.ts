import type { WeiboContact, WeiboMessage } from "@/types/im";

/**
 * Wire contracts for the loopback HTTP API (ADR-0003).
 *
 * Every IM success response carries `ok: true` and `accountId` (the health probe does not);
 * every failure keeps the ADR-0001 shape `{ ok: false, error }`. Message and contact reads are served through
 * the SQLite store, so `upstream` reports whether Weibo was reachable for this read
 * rather than where the rows came from.
 */

export interface ApiErrorBody {
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export interface UpstreamStatus {
  status: "ok" | "unreachable";
  /** Unix seconds of the last successful upstream fetch for this scope, or null if never. */
  fetchedAt: number | null;
  /** Present when status is "unreachable". */
  error?: {
    code: string;
    message: string;
  };
}

export type ConversationKey = `group:${string}` | `dm:${string}`;

export interface AccountProfileResponse {
  ok: true;
  accountId: string;
  profile: { name: string; screen_name: string; avatar: string };
}

export interface ContactsResponse {
  ok: true;
  accountId: string;
  contacts: WeiboContact[];
  upstream: UpstreamStatus;
}

export interface MessagesResponse {
  ok: true;
  accountId: string;
  conversationKey: ConversationKey;
  /** Oldest first, recall text already restored from the store. */
  messages: WeiboMessage[];
  hasMore: boolean;
  nextCursor: string | null;
  upstream: UpstreamStatus;
}

export interface PollResponse {
  ok: true;
  accountId: string;
  conversationKey: ConversationKey;
  newMessages: WeiboMessage[];
  upstream: UpstreamStatus;
}

export interface ReadResponse {
  ok: true;
  accountId: string;
  conversationKey: ConversationKey;
}

export interface SearchHit {
  conversationKey: ConversationKey;
  message: WeiboMessage;
}

export interface SearchResponse {
  ok: true;
  accountId: string;
  query: string;
  hits: SearchHit[];
}

/** A sender as seen in the stored history, for the speaker filter of message search. */
export interface SpeakerSummary {
  id: string;
  name: string;
  count: number;
}

export interface SpeakersResponse {
  ok: true;
  accountId: string;
  speakers: SpeakerSummary[];
}

/** One person in the account's local member directory (group rosters, contacts, senders). */
export interface MemberView {
  id: string;
  name: string;
  avatar: string;
}

export interface MembersResponse {
  ok: true;
  accountId: string;
  members: MemberView[];
  /** Total people in the directory, regardless of the query. */
  total: number;
  syncing: boolean;
  /** Unix seconds of the last successful full directory sync, or null. */
  lastSyncedAt: number | null;
}

export interface MemberSyncResponse {
  ok: true;
  accountId: string;
  syncing: boolean;
  /** This call started a background sync (false when already running or still fresh). */
  started: boolean;
  lastSyncedAt: number | null;
}

/** One bookmarked message, re-rendered from the snapshot captured when it was favorited. */
export interface FavoriteView {
  conversationKey: ConversationKey;
  messageId: string;
  conversationName: string;
  senderName: string;
  text: string;
  favoritedAt: number;
  message: WeiboMessage;
}

export interface FavoritesResponse {
  ok: true;
  accountId: string;
  favorites: FavoriteView[];
}

export interface FavoriteToggleResponse {
  ok: true;
  accountId: string;
  conversationKey: ConversationKey;
  messageId: string;
  favorite: boolean;
  /** Present when `favorite` is true. */
  item?: FavoriteView;
}

/** Build identity probe; intentionally has no `ok` field. */
export interface HealthResponse {
  service: "weibo-im-desktop";
  version: string;
  buildId: string;
  revision: string;
  system?: string;
  architecture?: string;
  /** ISO packaging time; null when the server is not running from a packaged build. */
  builtAt?: string | null;
  /** ISO author/commit time of `revision`; null outside a packaged build. */
  commitAt?: string | null;
}
