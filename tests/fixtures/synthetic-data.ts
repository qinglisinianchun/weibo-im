export interface SyntheticUser {
  id: string;
  name: string;
  screen_name: string;
  profile_image_url: string;
  avatar_large?: string;
  verified: boolean;
  verified_type?: number;
  type: number;
  remindSetting?: number;
}

export interface SyntheticMessage {
  id: string;
  mid?: string;
  text: string;
  content?: string;
  created_at?: string;
  time: number;
  sender_id: string;
  from_uid?: string;
  sender_screen_name: string;
  imageUrl?: string;
  fids?: string[];
  type?: number;
  sub_type?: number;
  recall_status?: number;
  isRecalled?: boolean;
  isJoinNotice?: boolean;
  isSelf?: boolean;
}

export interface SyntheticContact {
  user: SyntheticUser;
  message: SyntheticMessage;
  unread_count: number;
  hasMention?: boolean;
  isMuted?: boolean;
}

export const SYNTHETIC_ACCOUNT_ID = "test-account";

/** Read-through envelope for a successful upstream refresh (ADR-0003 `UpstreamStatus`). */
export const SYNTHETIC_UPSTREAM_OK = {
  status: "ok" as const,
  fetchedAt: 1700000000,
};

export const SYNTHETIC_UPSTREAM_UNREACHABLE = {
  status: "unreachable" as const,
  fetchedAt: 1700000000,
  error: { code: "UPSTREAM_TIMEOUT", message: "Upstream request timed out" },
};

export const SYNTHETIC_CONTACT_GROUP_101: SyntheticContact = {
  user: {
    id: "101",
    name: "河湾读书群",
    screen_name: "河湾读书群",
    profile_image_url: "https://avatar.example.com/101.png",
    verified: false,
    type: 2,
    remindSetting: 2,
  },
  message: {
    id: "1003",
    mid: "1003",
    text: "群A最新消息",
    content: "群A最新消息",
    time: 1700000100,
    sender_id: "9001",
    from_uid: "9001",
    sender_screen_name: "成员A",
    isSelf: false,
  },
  unread_count: 3,
  hasMention: false,
};

export const SYNTHETIC_CONTACT_GROUP_202: SyntheticContact = {
  user: {
    id: "202",
    name: "河湾分享群",
    screen_name: "河湾分享群",
    profile_image_url: "https://avatar.example.com/202.png",
    verified: false,
    type: 2,
    remindSetting: 2,
  },
  message: {
    id: "2001",
    mid: "2001",
    text: "群B最新消息",
    content: "群B最新消息",
    time: 1700000200,
    sender_id: "9002",
    from_uid: "9002",
    sender_screen_name: "成员B",
    isSelf: false,
  },
  unread_count: 5,
  hasMention: true,
};

export const SYNTHETIC_CONTACT_DM_303: SyntheticContact = {
  user: {
    id: "303",
    name: "用户小明",
    screen_name: "用户小明",
    profile_image_url: "https://avatar.example.com/303.png",
    verified: true,
    verified_type: 0,
    type: 1,
    remindSetting: 2,
  },
  message: {
    id: "3001",
    mid: "3001",
    text: "私信最新消息",
    content: "私信最新消息",
    time: 1700000300,
    sender_id: "303",
    from_uid: "303",
    sender_screen_name: "用户小明",
    isSelf: false,
  },
  unread_count: 2,
  hasMention: false,
};

export const SYNTHETIC_CONTACTS_RESPONSE = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  contacts: [
    SYNTHETIC_CONTACT_GROUP_101,
    SYNTHETIC_CONTACT_GROUP_202,
    SYNTHETIC_CONTACT_DM_303,
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
};

export const SYNTHETIC_MESSAGES_GROUP_101 = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:101",
  messages: [
    {
      id: "1001",
      mid: "1001",
      text: "群A第一条消息",
      content: "群A第一条消息",
      time: 1700000050,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "成员A",
      isSelf: false,
    },
    {
      id: "1002",
      mid: "1002",
      text: "群A第二条消息（未读起点）",
      content: "群A第二条消息（未读起点）",
      time: 1700000070,
      sender_id: "9002",
      from_uid: "9002",
      sender_screen_name: "成员B",
      isSelf: false,
    },
    {
      id: "1003",
      mid: "1003",
      text: "群A最新消息",
      content: "群A最新消息",
      time: 1700000100,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "成员A",
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: true,
  nextCursor: "1001",
};

export const SYNTHETIC_MESSAGES_GROUP_202 = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:202",
  messages: [
    {
      id: "2001",
      mid: "2001",
      text: "群B专属消息",
      content: "群B专属消息",
      time: 1700000200,
      sender_id: "9003",
      from_uid: "9003",
      sender_screen_name: "成员C",
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: false,
  nextCursor: null,
};

export const SYNTHETIC_MESSAGES_DM_303 = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "dm:303",
  messages: [
    {
      id: "3001",
      mid: "3001",
      text: "私信消息内容",
      content: "私信消息内容",
      time: 1700000300,
      sender_id: "303",
      from_uid: "303",
      sender_screen_name: "用户小明",
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: false,
  nextCursor: null,
};
