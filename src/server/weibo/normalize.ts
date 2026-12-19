import { WeiboContact, WeiboMessage, WeiboUser, WeiboUrlObject, WeiboBulletin } from "@/types/im";
import { classifyMessage, isBroadcastNotice, recallTombstoneText } from "@/domain/im/message-kind";
import { isImageAttachment } from "@/domain/im/message-content";
import { isMessageMention, resolveImageUrl, VIDEO_MEDIA_TYPE } from "@/domain/im/message";
import { isArchivableContactType } from "@/domain/im/conversation";
import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import { nativeAirborneNotice, readGroupNotices } from "./group-notices";
import { normalizeReactions } from "./reactions";
import { quoteMessage, splitGroupReply } from "@/domain/im/message-quote";
import { parsePictureInfos } from "@/domain/im/message-image";
import { classifyBanner } from "./banner-class";

export interface RawWeiboUser {
  id?: number | string;
  name?: string;
  screen_name?: string;
  profile_image_url?: string;
  avatar_large?: string;
  verified?: boolean;
  verified_type?: number;
  type?: number;
  remindSetting?: number;
  creator?: number;
  admins?: number[];
  member_count?: number;
  max_member_count?: number;
  description?: string;
  [key: string]: unknown;
}

export interface RawWeiboMsg {
  source_msg?: RawWeiboMsg;
  source_msg_id?: number | string;
  id?: number | string;
  mid?: number | string;
  text?: string;
  content?: string;
  time?: number | string;
  created_at?: string;
  from_uid?: number | string;
  sender_id?: number | string;
  sender_screen_name?: string;
  recipient_id?: number | string;
  subtype?: number;
  group_chat_message_type?: number;
  groupNotice?: WeiboMessage["groupNotice"];
  from_user?: RawWeiboUser;
  sender?: RawWeiboUser;
  media_type?: number;
  is_redenvelope?: number;
  fids?: (number | string)[];
  imageUrl?: string;
  type?: number;
  sub_type?: number;
  recall_status?: number;
  attitude_info?: { attitudes?: unknown };
  annotations?: WeiboMessage["annotations"];
  group_chat_xinfo?: { at?: number; source_mid?: number | string };
  url_objects?: WeiboUrlObject[];
  [key: string]: unknown;
}

export interface RawWeiboContact {
  user?: RawWeiboUser;
  message?: RawWeiboMsg;
  unread_count?: number;
  bulletin?: WeiboBulletin;
  is_top?: boolean;
  [key: string]: unknown;
}

/** The group contact list and group history use different keys for the same event type. */
export function groupContactMessage(raw: RawWeiboMsg): RawWeiboMsg {
  return raw.type === undefined && raw.group_chat_message_type !== undefined
    ? { ...raw, type: raw.group_chat_message_type } : raw;
}

/**
 * The upstream-side drop filter: account-level platform broadcasts, which ADR-0001 blocks before
 * they reach a conversation.
 *
 * It owns no evidence of its own any more — but note it asks `isBroadcastNotice`, not
 * `classifyMessage(...) === "system-notice"`. An in-conversation platform tip (the group
 * anti-fraud warning) is a system notice *and* stays visible; routing this filter through the
 * kind would have turned "stop calling it recalled" into "delete it", which is a different bug
 * wearing the first one's clothes (ADR-0004 §IV).
 */
export function isSystemNotice(rawMessage: RawWeiboMsg): boolean {
  return isBroadcastNotice(rawMessage);
}

export function normalizeUser(rawUser?: RawWeiboUser): WeiboUser | undefined {
  if (!rawUser) {
    return undefined;
  }
  const profileImageUrl = canonicalizePublicAvatarUrl(rawUser.profile_image_url);
  return {
    id: String(rawUser.id || ""),
    name: rawUser.name || rawUser.screen_name || "用户",
    screen_name: rawUser.screen_name || rawUser.name || "用户",
    profile_image_url: profileImageUrl,
    avatar_large: canonicalizePublicAvatarUrl(rawUser.avatar_large) || profileImageUrl,
    verified: Boolean(rawUser.verified),
    verified_type: rawUser.verified_type,
    type: rawUser.type,
    remindSetting: rawUser.remindSetting,
    creator: rawUser.creator,
    admins: rawUser.admins,
    member_count: rawUser.member_count,
    max_member_count: rawUser.max_member_count,
    description: rawUser.description,
  };
}

export function referenceId(value: unknown): string | undefined {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return undefined;
  const id = String(value);
  return /^[1-9]\d{0,18}$/.test(id) && (id.length < 19 || id <= "9223372036854775807") ? id : undefined;
}

/** Sparse receipts and summaries can omit the author. Conflicting hints never confirm ownership. */
export function matchesQuoteSender(raw: RawWeiboMsg, uid: string | undefined): boolean | undefined {
  const hints = [raw.from_uid, raw.sender_id, raw.from_user?.id, raw.sender?.id].filter(value => value !== undefined);
  return hints.length ? hints.every(value => referenceId(value) === uid && uid !== undefined) : undefined;
}

export function quoteSourceId(raw: Pick<RawWeiboMsg, "group_chat_xinfo" | "source_msg_id" | "annotations"> & {
  source_msg?: { id?: string | number; mid?: string | number };
}) {
  return [raw.group_chat_xinfo?.source_mid, raw.source_msg_id, raw.source_msg?.id,
    raw.source_msg?.mid, raw.annotations?.source_msg_id].map(referenceId).find(Boolean);
}

export function normalizeMessage(rawMessage: RawWeiboMsg, ownUserId?: string): WeiboMessage {
  const messageId = String(rawMessage.id || rawMessage.mid || "");
  const messageMid = String(rawMessage.mid || rawMessage.id || "");
  const bodyContent = rawMessage.content || rawMessage.text || "";
  const groupReply = !rawMessage.source_msg
    ? splitGroupReply(bodyContent) : undefined;
  const source = rawMessage.source_msg;
  const sourceId = quoteSourceId(rawMessage);
  let quote = groupReply?.quote;
  if (source && typeof source === "object") {
    // A reply to a reply displays one level, even when history embeds multiple records.
    const original = normalizeMessage({ ...source, source_msg: undefined, source_msg_id: undefined }, ownUserId);
    const preview = quoteMessage(original);
    quote = { sender: preview.sender, text: preview.text };
  }
  if (sourceId) quote = { sender: "", text: "原消息", ...quote, id: sourceId };

  let timeSeconds = 0;
  if (rawMessage.time !== undefined && rawMessage.time !== null) {
    timeSeconds = Number(rawMessage.time) || 0;
  } else if (rawMessage.created_at) {
    const parsedDate = new Date(rawMessage.created_at);
    timeSeconds = Number.isNaN(parsedDate.getTime())
      ? Math.floor(Date.now() / 1000)
      : Math.floor(parsedDate.getTime() / 1000);
  } else {
    timeSeconds = Math.floor(Date.now() / 1000);
  }

  const timeString = new Date(timeSeconds * 1000).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });

  const senderId = rawMessage.from_uid || rawMessage.sender_id || rawMessage.from_user?.id || rawMessage.sender?.id;
  const senderIdNumber = Number(senderId) || undefined;
  const recipientIdNumber = Number(rawMessage.recipient_id) || undefined;
  const rawSenderUser = rawMessage.from_user || rawMessage.sender;
  const senderScreenName = rawMessage.sender_screen_name || rawSenderUser?.screen_name || rawSenderUser?.name;

  /*
   * `fids` are generic attachments, so materializing every fid as `imageUrl` erases the one
   * discriminator `buildMessageBody` needs for files: a normalized `media_type: 5` record then
   * looks exactly like an explicit picture URL and is rendered through the image proxy. Keep the
   * convenience URL for pictures, but leave typed non-images to resolve their own attachment URL.
   */
  const imageUrl = isImageAttachment(rawMessage) ? resolveImageUrl(rawMessage) : undefined;
  const pic_infos = parsePictureInfos(rawMessage.pic_infos);

  // One classification, projected into the two legacy booleans the CLI and the existing UI still
  // read. They can never contradict each other again, because they are two views of one value.
  const kind = classifyMessage(rawMessage);
  const isRecalled = kind === "recalled";
  const isJoinNotice = kind === "join-notice";

  let isSelf = false;
  if (ownUserId && ownUserId.trim().length > 0) {
    const senderIdString = String(senderId || "");
    isSelf = senderIdString === ownUserId.trim();
  }

  return {
    ...(rawMessage.groupNotice ? { groupNotice: rawMessage.groupNotice } : {}),
    banner: classifyBanner(rawMessage),
    id: messageId,
    mid: messageMid,
    text: groupReply?.reply ?? bodyContent,
    content: groupReply?.reply ?? bodyContent,
    ...(quote && !isRecalled ? { quote } : {}),
    created_at: timeString,
    time: timeSeconds,
    sender_id: senderIdNumber,
    from_uid: senderIdNumber,
    sender_screen_name: senderScreenName,
    from_user: normalizeUser(rawMessage.from_user || rawMessage.sender),
    sender: normalizeUser(rawMessage.sender || rawMessage.from_user),
    recipient_id: recipientIdNumber,
    media_type: rawMessage.media_type,
    ...(rawMessage.is_redenvelope === 1 ? { is_redenvelope: 1 } : {}),
    fids: rawMessage.fids,
    ...(pic_infos ? { pic_infos } : {}),
    ...(rawMessage.media_type === VIDEO_MEDIA_TYPE && rawMessage.annotations?.video_pic_fid
      ? { annotations: { video_pic_fid: rawMessage.annotations.video_pic_fid } } : {}),
    imageUrl,
    type: rawMessage.type,
    sub_type: rawMessage.sub_type,
    recall_status: rawMessage.recall_status,
    ...(isRecalled && recallTombstoneText(rawMessage) ? { recallNotice: bodyContent.trim() } : {}),
    reactions: normalizeReactions(rawMessage.attitude_info?.attitudes),
    kind,
    isRecalled,
    isJoinNotice,
    group_chat_xinfo: rawMessage.group_chat_xinfo,
    url_objects: rawMessage.url_objects,
    isSelf,
  };
}

export function normalizeMessageList(
  rawMessages: RawWeiboMsg[],
  ownUserId?: string
): WeiboMessage[] {
  const filteredMessages = rawMessages.filter((message) => !isSystemNotice(message));
  const normalizedMessages = filteredMessages.map((message) =>
    normalizeMessage(message, ownUserId)
  );

  normalizedMessages.sort((firstMessage, secondMessage) => {
    const timeDifference = (firstMessage.time || 0) - (secondMessage.time || 0);
    if (timeDifference !== 0) {
      return timeDifference;
    }
    return String(firstMessage.id).localeCompare(String(secondMessage.id));
  });

  return normalizedMessages;
}

export function filterAndNormalizeContacts(
  rawContacts: RawWeiboContact[],
  ownUserId?: string
): WeiboContact[] {
  const validContacts = rawContacts.filter((contact) => {
    const targetUser = contact.user;
    if (!targetUser || !targetUser.id) {
      return false;
    }
    const userIdNumber = Number(targetUser.id);
    if (userIdNumber <= 0) {
      return false;
    }
    return isArchivableContactType(targetUser.type);
  });

  return validContacts.map((contact) => {
    const targetUser = contact.user!;
    const profileImageUrl = canonicalizePublicAvatarUrl(targetUser.profile_image_url);
    const normalizedUser: WeiboUser = {
      id: String(targetUser.id),
      name: targetUser.name || targetUser.screen_name || "未知联系人",
      screen_name: targetUser.screen_name || targetUser.name || "未知联系人",
      profile_image_url: profileImageUrl,
      avatar_large: canonicalizePublicAvatarUrl(targetUser.avatar_large) || profileImageUrl,
      verified: Boolean(targetUser.verified),
      verified_type: targetUser.verified_type,
      type: targetUser.type ?? 1,
      remindSetting: targetUser.remindSetting,
      creator: targetUser.creator,
      admins: targetUser.admins,
      member_count: targetUser.member_count,
      max_member_count: targetUser.max_member_count,
      description: targetUser.description,
    };

    const groupSetting = targetUser.user_custom_msg_setting ?? contact.user_custom_msg_setting;
    const isMuted = targetUser.type === 2 && groupSetting != null
      ? !["", "0"].includes(String(groupSetting)) : targetUser.remindSetting === 1;

    let normalizedMessage: WeiboMessage;
    if (contact.message) {
      normalizedMessage = normalizeMessage(targetUser.type === 2 ? groupContactMessage(contact.message) : contact.message, ownUserId);
      delete normalizedMessage.groupNotice;
    } else {
      normalizedMessage = {
        id: "0",
        mid: "0",
        text: "",
        content: "",
        created_at: "",
        time: 0,
      };
    }

    const groupNotices = targetUser.type === 2
      ? readGroupNotices(contact.significant_msgs, "contacts", String(targetUser.id)) : {};
    const notice = groupNotices[String(normalizedMessage.mid ?? normalizedMessage.id)] ??
      (targetUser.type === 2 && contact.message ? nativeAirborneNotice(contact.message) : undefined);
    if (notice) normalizedMessage.groupNotice = notice;
    const unreadCount = Number(contact.unread_count) || 0;
    const hasMention = unreadCount > 0 && isMessageMention(normalizedMessage);

    return {
      user: normalizedUser,
      ...(Object.keys(groupNotices).length ? { groupNotices } : {}),
      ...(targetUser.type === 2 && groupSetting != null ? { groupNotificationSetting: String(groupSetting) } : {}),
      message: normalizedMessage,
      unread_count: unreadCount,
      bulletin: contact.bulletin,
      is_top: Boolean(contact.is_top),
      isMuted,
      hasMention,
    };
  });
}
