import { z } from "zod";

export const FORMAT = "weibo-im-history";
export const VERSION = 2;
export const limits = {
  entries: 100_000,
  archive: 16 * 1024 ** 3,
  resource: 100 * 1024 ** 2,
  json: 16 * 1024 ** 2,
  messagesPerPage: 256,
  uploadChunk: 4 * 1024 ** 2,
};
const text = z.string().max(1024 ** 2);
const number = z.number().int().safe();
const nonnegative = number.nonnegative();
export const id = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .refine((value) => BigInt(value) <= BigInt("9223372036854775807"));
const wireId = z.union([z.string().max(128), number]).transform(String);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const user = z.object({
  id: wireId.optional(),
  name: text.optional(),
  screen_name: text.optional(),
  profile_image_url: text.optional(),
  avatar_large: text.optional(),
  verified: z.boolean().optional(),
  verified_type: number.optional(),
  type: number.optional(),
});
const image = z.object({ url: text, width: number.optional(), height: number.optional() });
const card = z.object({
  url_ori: text.optional(),
  info: z
    .object({
      url_long: text.optional(),
      url_short: text.optional(),
      title: text.optional(),
      description: text.optional(),
    })
    .optional(),
  status: z
    .object({
      text: text.optional(),
      user: user.optional(),
      thumbnail_pic: text.optional(),
      bmiddle_pic: text.optional(),
      original_pic: text.optional(),
    })
    .optional(),
  object: z
    .object({
      object_type: text.optional(),
      display_name: text.optional(),
      gif_name: text.optional(),
      pic_ids: z.array(text).optional(),
      object: z
        .object({
          display_name: text.optional(),
          image: image.optional(),
          summary: text.optional(),
          url: text.optional(),
          target_url: text.optional(),
          gif_name: text.optional(),
          pic_ids: z.array(text).optional(),
          author: z.object({ display_name: text.optional() }).optional(),
        })
        .optional(),
    })
    .optional(),
});
const envelope = z.object({
  id: wireId.optional(),
  mid: wireId.optional(),
  text: text.optional(),
  content: text.optional(),
  time: z.union([number, text]).optional(),
  created_at: text.optional(),
  from_uid: wireId.optional(),
  sender_id: wireId.optional(),
  recipient_id: wireId.optional(),
  sender_screen_name: text.optional(),
  from_user: user.optional(),
  sender: user.optional(),
  type: number.optional(),
  sub_type: number.optional(),
  subtype: number.optional(),
  group_chat_message_type: number.optional(),
  media_type: number.optional(),
  is_redenvelope: number.optional(),
  recall_status: number.optional(),
  imageUrl: text.optional(),
  fids: z.array(wireId).max(1024).optional(),
  source_msg_id: wireId.optional(),
  pic_infos: z
    .array(
      z.object({
        pid: text.optional(),
        original_pic: text.optional(),
        bmiddle_pic: text.optional(),
        thumbnail_pic: text.optional(),
      }),
    )
    .max(1024)
    .optional(),
  group_chat_xinfo: z.object({ at: number.optional(), source_mid: wireId.optional() }).optional(),
  annotations: z.object({ source_msg_id: wireId.optional(), video_pic_fid: wireId.optional() }).optional(),
  url_objects: z.array(card).max(1024).optional(),
  attitude_info: z
    .object({
      attitudes: z
        .array(z.object({ name: text, count: nonnegative, selected: number.optional() }))
        .max(1024)
        .optional(),
    })
    .optional(),
});
export const messageBody = envelope.extend({ source_msg: envelope.optional() });
const issueSchema = z.enum(["core", "preview"]);
export type RecordIssue = z.infer<typeof issueSchema>;
const reasonSchema = z.enum(["offline", "unavailable", "unreadable", "oversize", "thumbnail"]);
export type MediaReason = z.infer<typeof reasonSchema>;
export const lossesSchema = z.object({
  core: nonnegative,
  preview: nonnegative,
  skipped: nonnegative,
  threads: nonnegative,
  metadata: nonnegative,
  offline: nonnegative,
  unavailable: nonnegative,
  unreadable: nonnegative,
  oversize: nonnegative,
  thumbnail: nonnegative,
});
export type Losses = z.infer<typeof lossesSchema>;
export function emptyLosses(): Losses {
  return {
    core: 0,
    preview: 0,
    skipped: 0,
    threads: 0,
    metadata: 0,
    offline: 0,
    unavailable: 0,
    unreadable: 0,
    oversize: 0,
    thumbnail: 0,
  };
}
export const coverageSchema = z.object({
  original: nonnegative,
  thumbnail: nonnegative,
  missing: nonnegative,
});
export const attachmentSchema = z
  .object({
    slot: nonnegative,
    identity: digest.optional(),
    reason: reasonSchema.optional(),
    quality: z.enum(["original", "thumbnail", "missing"]),
    path: z
      .string()
      .regex(/^resources\/[0-9]+$/)
      .nullable(),
    name: z.string().max(255),
    mime: z.string().max(128),
  })
  .refine((r) => (r.quality === "missing") === (r.path === null));
export const recordSchema = z
  .object({
    id,
    time: nonnegative,
    message: messageBody,
    original: messageBody.nullable(),
    quote: id.nullable(),
    // Older v1 readers ignore this optional evidence instead of promoting it to a protocol ID.
    outgoingQuote: id.optional(),
    text: text.nullable(),
    image: text.nullable(),
    recalled: z.boolean(),
    summaryOnly: z.boolean(),
    firstSeen: nonnegative,
    lastSeen: nonnegative,
    attachments: z.array(attachmentSchema).max(1024),
    issues: z.array(issueSchema).max(2).optional(),
  })
  .refine(
    (r) =>
      (!r.outgoingQuote || (r.outgoingQuote !== "0" && r.outgoingQuote !== r.id)) &&
      r.firstSeen <= r.lastSeen &&
      (r.message.id || r.message.mid) === r.id &&
      (!r.original || (r.original.id || r.original.mid) === r.id) &&
      new Set(r.attachments.map((a) => a.slot)).size === r.attachments.length,
  );
export const rangeSchema = z
  .object({ first: id, last: id, reachedStart: z.boolean() })
  .refine((r) => BigInt(r.first) <= BigInt(r.last));
export const keySchema = z.string().regex(/^(dm|group):[1-9]\d{0,31}$/);
export const threadSchema = z.object({
  key: keySchema,
  name: z.string().max(4096),
  ranges: z.array(rangeSchema),
  pages: z.array(z.string().regex(/^conversations\/[0-9]+\.json$/)),
});
export const pageSchema = z.object({
  account: z.string(),
  conversation: keySchema,
  messages: z.array(recordSchema).max(limits.messagesPerPage),
});
export const manifestSchema = z.object({
  format: z.literal(FORMAT),
  version: z.union([z.literal(1), z.literal(VERSION)]),
  losses: lossesSchema.optional(),
  omissions: z
    .array(z.object({ key: digest, reason: z.enum(["skipped", "threads", "metadata"]) }))
    .optional(),
  account: z.string().regex(/^uid:\d{1,20}$/),
  exportedAt: z.string().datetime(),
  source: z.object({ platform: z.string().max(64), version: z.string().max(128) }),
  period: z.object({ first: nonnegative.nullable(), last: nonnegative.nullable() }).optional(),
  count: nonnegative,
  coverage: coverageSchema,
  conversations: z.array(threadSchema),
  entries: z
    .array(
      z.object({
        path: z.string().regex(/^(conversations\/[0-9]+\.json|resources\/[0-9]+)$/),
        bytes: nonnegative,
        sha256: digest,
      }),
    )
    .max(limits.entries),
});
export type Manifest = z.infer<typeof manifestSchema>;
export type ChatRecord = z.infer<typeof recordSchema>;
export type Thread = z.infer<typeof threadSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
