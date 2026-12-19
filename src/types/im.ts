import type { MessageKind } from "@/domain/im/message-kind";
import type { PictureInfo } from "@/domain/im/message-image";
import type { BannerClass, BannerFilter } from "@/domain/im/banner-filter";

export interface WeiboUser {
  id: number | string;
  name: string;
  screen_name?: string;
  profile_image_url: string;
  avatar_large?: string;
  verified: boolean;
  verified_type?: number;
  type?: number; // 1: user, 2: group, 12: system folder, 3: board
  remindSetting?: number; // 1: mute (免打扰), 2: normal
  creator?: number;
  admins?: number[];
  member_count?: number;
  max_member_count?: number;
  description?: string;
}

export interface WeiboUrlObject {
  url_ori?: string;
  status?: {
    text?: string;
    user?: { screen_name?: string };
    thumbnail_pic?: string;
    bmiddle_pic?: string;
    original_pic?: string;
  };
  info?: { url_long?: string; url_short?: string; title?: string; description?: string };
  object?: {
    object_type?: string;
    display_name?: string;
    gif_name?: string;
    pic_ids?: string[];
    object?: {
      display_name?: string;
      image?: { url: string; width?: number; height?: number };
      summary?: string;
      url?: string;
      target_url?: string;
      gif_name?: string;
      pic_ids?: string[];
      author?: { display_name?: string };
    };
  };
}

export type GroupNotice = "特别提醒" | "红包通知" | "空降通知";

export interface MessageQuote {
  id?: string;
  sender: string;
  text: string;
}

export interface OfflineAttachment {
  slot: number;
  name: string;
  mime: string;
  digest: string;
  thumbnail: boolean;
  account: string;
}

export interface WeiboMessage {
  offlineAttachments?: OfflineAttachment[];
  /** The contacts snapshot reached us before this message's full history record. */
  summaryOnly?: boolean;
  banner?: BannerClass;
  quote?: MessageQuote;
  groupNotice?: GroupNotice;
  id: number | string;
  mid?: number | string;
  text?: string;
  content?: string;
  created_at?: string;
  time?: number;
  sender_id?: number;
  from_uid?: number;
  sender_screen_name?: string;
  from_user?: WeiboUser;
  sender?: WeiboUser;
  recipient_id?: number;
  media_type?: number;
  is_redenvelope?: number;
  fids?: (number | string)[];
  pic_infos?: PictureInfo[];
  imageUrl?: string;
  type?: number;
  sub_type?: number;
  recall_status?: number;
  /** Upstream withdrawal notice, kept separate from an archived body for the same ID. */
  recallNotice?: string;
  /** The local store has a displayable copy from this account, conversation and message ID. */
  hasRecallArchive?: boolean;
  reactions?: WeiboReaction[];
  /**
   * The one kind this message has (ADR-0004 §I). Populated by `normalizeMessage`; consumers read
   * it instead of re-deriving anything from `type` / `sub_type` / body text.
   */
  kind?: MessageKind;
  /** @deprecated Read `kind === "recalled"`. Kept so existing callers keep compiling. */
  isRecalled?: boolean;
  /** @deprecated Read `kind === "join-notice"`. Kept so existing callers keep compiling. */
  isJoinNotice?: boolean;
  group_chat_xinfo?: {
    at?: number;
  };
  annotations?: {
    source_msg_id?: string | number;
    smart_search?: { is_complete?: number };
    video_pic_fid?: number | string;
  };
  url_objects?: WeiboUrlObject[];
  isSelf?: boolean;
}

export interface WeiboReaction {
  name: string;
  count: number;
  selected?: boolean;
}

export interface WeiboBulletin {
  bulletin_id?: number | string;
  content?: string;
  group_id?: number | string;
  sender_uid?: number;
  time?: number;
  is_top?: number;
  [key: string]: unknown;
}

export type ReminderMember = { id: string; name: string };
export interface DesktopGroupReminder {
  enabled: boolean;
  members: ReminderMember[];
  keywords: string[];
  mentions: boolean;
  redPackets: boolean;
  airborne: boolean;
}

export interface WeiboContact {
  bannerFilter?: BannerFilter;
  desktopReminder?: DesktopGroupReminder;
  groupNotificationSetting?: string;
  groupNotices?: Record<string, GroupNotice>;
  user: WeiboUser;
  message: WeiboMessage;
  unread_count: number;
  bulletin?: WeiboBulletin;
  is_top?: boolean;
  isMuted?: boolean;
  hasMention?: boolean;
}

export type IMFilterType = "all" | "unread" | "group" | "dm";

/** A person picked from the member directory for a speaker filter. */
export interface MemberChoice {
  id: string;
  name: string;
  avatar?: string;
  /** Occurrences in the loaded window, when this candidate came from its speaker ranking. */
  count?: number;
  /** Lower-case pinyin initials / Latin spelling used for local matching ("小大饼" -> "xdb"). */
  initials?: string;
}

export interface IMSettings {
  doNotDisturb: boolean;
  soundEnabled: boolean;
  desktopNotification: boolean;
  notifyOnMentionOnly: boolean;
}
