/**
 * Message bodies as segment sequences (ADR-0004 §II).
 *
 * Upstream sends "some text plus a fid", but the body used to be modelled as one string, so the
 * render layer had to choose between the text and the image by comparing the body against a single
 * placeholder spelling. Text and image are parallel segments here: a mixed message yields both,
 * and neither can suppress the other.
 *
 * Kept separate from `message-kind.ts` because segment construction needs `resolveImageUrl` from
 * `./message`, and `./message` imports the classifier — folding the two together would close that
 * loop into an import cycle. The classifier stays a leaf module.
 */

import type { WeiboMessage, WeiboUrlObject } from "@/types/im";
import { type MessageImageFields, resolveImageUrl, resolveMessageImage, VIDEO_MEDIA_TYPE, weiboFileUrl } from "./message";
import { collectionPictureId, type MessageImageSource } from "./message-image";

export type MessageContentSegment =
  | { kind: "text"; text: string; expandedLinks?: ReadonlyMap<string, string> }
  | { kind: "image"; source: MessageImageSource; sourceText?: string }
  | { kind: "video"; fid: string; posterUrl?: string; sourceText?: string }
  /** A non-image attachment. `url` is the upstream `msget` address; we do not fetch it. */
  | { kind: "file"; url: string; label: string }
  | {
      kind: "link-card";
      url: string;
      title: string;
      /** Original URL when the card replaces a link-only body; retained for history and search. */
      sourceText?: string;
      summary?: string;
      imageUrl?: string;
      fallbackImageUrl?: string;
      imageWidth?: number;
      imageHeight?: number;
    };

/**
 * The body fields this module reads. Structural for the same reason as `ClassifiableMessage`:
 * both the raw wire record and the normalized message satisfy it.
 */
export interface MessageBodySource extends MessageImageFields {
  text?: string;
  content?: string;
  annotations?: WeiboMessage["annotations"];
  url_objects?: WeiboUrlObject[];
}

/**
 * What an attachment `fid` actually points at.
 *
 * `fids` is a generic attachment id, not a picture id — this cost us the bug the user reported as
 * "分享图片没能成功展示" (S-45). The message they pointed at carries `media_type: 5` and the body
 * "文件消息", and upstream serves those bytes as `application/x-rar-compressed`. Rendering every
 * `fids` as an `<img>` therefore produced a broken image for every file anyone ever sent, and the
 * image proxy — correctly — refused to hand back a 10 MB archive as a picture.
 *
 * So the fid alone never decides; `media_type` does.
 */
const ATTACHMENT_MEDIA_TYPE = {
  image: 1,
  file: 5,
} as const;

/**
 * Whether this attachment is a picture.
 *
 * A video fid identifies movie bytes and its poster has a separate fid. For other messages an explicit `imageUrl` is trusted on its
 * own, `media_type: 1` is a picture, a *missing* `media_type` stays a picture, and any other
 * explicit value is not. That asymmetry is deliberate — every attachment in real traffic carries a
 * `media_type`, so the missing case is a fixture/legacy shape rather than something upstream
 * actually sends, and demoting it would change how existing stored history renders for no
 * evidence. Every explicitly-typed non-image (5 = file, and whatever upstream adds next) stops
 * being rendered as an `<img>`, which is the defect being fixed.
 */
export function isImageAttachment(message: MessageBodySource): boolean {
  if (message.media_type === VIDEO_MEDIA_TYPE) return false;
  if (resolveMessageImage(message)) return true;
  if (message.imageUrl) {
    return true;
  }
  return message.media_type === undefined || message.media_type === ATTACHMENT_MEDIA_TYPE.image;
}

function videoFid(value?: string | number): string | undefined {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return undefined;
  return value !== undefined && /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : undefined;
}

/**
 * Bodies upstream sends in place of an image caption. They are the degenerate spelling of an
 * image segment, not content: dropped when an image source exists, kept as literal text when
 * there is nothing to replace them with.
 */
const IMAGE_PLACEHOLDER_BODIES = new Set<string>(["分享图片", "「图片」", "[图片]", "图片", "[动画表情]"]);

function bodyOf(message: MessageBodySource): string {
  // Only the outer edges are trimmed. Interior newlines and blank lines are content: collapsing
  // them is what used to swallow line breaks before the render layer ever saw them.
  return (message.content || message.text || "").trim();
}

type LinkCard = Extract<MessageContentSegment, { kind: "link-card" }>;

export const DEFAULT_POST_COVER = "https://h5.sinaimg.cn/m/pcweibochat/img/card_default.db1db0bb.gif";

const SINA_CARD_IMAGE_HOST = /^([a-z0-9-]+\.)?sinaimg\.cn$/i;

function cardImageUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  // Old shared posts still return HTTP or scheme-relative Sina CDN URLs.
  // Keep the proxy's HTTPS-only policy and all of its destination checks intact.
  const candidate = raw.startsWith("//") ? "https:" + raw : raw;
  if (!URL.canParse(candidate)) return undefined;
  const url = new URL(candidate);
  if (url.username || url.password || url.port) return undefined;
  if (url.protocol === "http:" && SINA_CARD_IMAGE_HOST.test(url.hostname)) {
    url.protocol = "https:";
  }
  return url.protocol === "https:" ? url.href : undefined;
}

function sharedPostCover(post: NonNullable<WeiboUrlObject["status"]>): Pick<LinkCard, "imageUrl" | "fallbackImageUrl"> {
  const source = cardImageUrl(post.thumbnail_pic) || cardImageUrl(post.bmiddle_pic) || cardImageUrl(post.original_pic);
  if (!source) return { imageUrl: DEFAULT_POST_COVER };
  const cover = new URL(source);
  if (SINA_CARD_IMAGE_HOST.test(cover.hostname) && /^\/(?:thumbnail|bmiddle|large)\/[^/]+$/.test(cover.pathname)) {
    cover.pathname = cover.pathname.replace(/^\/[^/]+\//, "/thumb150/");
    return { imageUrl: cover.href, fallbackImageUrl: source };
  }
  return { imageUrl: source };
}

function toLinkCard(urlObject: WeiboUrlObject, body: string): LinkCard | null {
  const article = urlObject.object?.object;
  const post = urlObject.status;
  const image = article?.image;
  const articleCover = cardImageUrl(image?.url);
  const url = [article?.target_url, urlObject.info?.url_long, article?.url, urlObject.url_ori, urlObject.info?.url_short]
    .find(candidate => candidate && /^https?:\/\//i.test(candidate) && URL.canParse(candidate));
  if (!url) {
    return null;
  }
  return {
    kind: "link-card",
    url,
    // Empty when upstream sends no name; the label for an unnamed card is display copy and
    // belongs to the render layer, not to the domain.
    title: post?.user?.screen_name || article?.display_name || urlObject.object?.display_name || urlObject.info?.title || "",
    summary: post?.text || article?.summary || urlObject.info?.description,
    ...(post && !articleCover ? sharedPostCover(post) : { imageUrl: articleCover }),
    imageWidth: image?.width,
    imageHeight: image?.height,
    ...(body && [url, urlObject.url_ori, urlObject.info?.url_short].includes(body) ? { sourceText: body } : {}),
  };
}

/**
 * Translates one upstream record into its body segments, in render order: text, image, then any
 * link cards. Returns an empty array for a message with no body at all.
 */
export function parseMessageContent(message: MessageBodySource): MessageContentSegment[] {
  const segments: MessageContentSegment[] = [];
  const body = bodyOf(message);
  const attachmentUrl = resolveImageUrl(message);
  const image = resolveMessageImage(message);
  const isImage = isImageAttachment(message);
  const video = message.media_type === VIDEO_MEDIA_TYPE ? videoFid(message.fids?.[0]) : undefined;
  const videoPlaceholder = video && body === "分享视频";
  // Only an image placeholder is redundant with the segment that replaces it. "文件消息" is the
  // only label a file attachment carries, so it is kept and shown on the chip instead.
  const bodyIsPlaceholder = IMAGE_PLACEHOLDER_BODIES.has(body);
  const cards: LinkCard[] = [];
  let expandedLinks: Map<string, string> | undefined;
  let collectionBody = false;
  for (const urlObject of message.url_objects ?? []) {
    if (image?.kind === "pid" && collectionPictureId(urlObject) === image.pid) {
      collectionBody ||= [urlObject.url_ori, urlObject.info?.url_short, urlObject.info?.url_long,
        urlObject.object?.object?.target_url].includes(body);
      continue;
    }
    const expanded = urlObject.info?.url_long;
    const aliases = [urlObject.url_ori, urlObject.info?.url_short, expanded];
    if (!message.media_type && !urlObject.object && !urlObject.status &&
        aliases.some(alias => alias && body.includes(alias))) {
      if (expanded && /^https?:\/\//i.test(expanded) && URL.canParse(expanded)) {
        const redirect = "https://weibo.cn/sinaurl?u=" + encodeURIComponent(expanded);
        expandedLinks ??= new Map();
        for (const alias of aliases) {
          if (alias) expandedLinks.set(alias, redirect);
        }
      }
    } else {
      const card = toLinkCard(urlObject, body);
      if (card) cards.push(card);
    }
  }

  if (body.length > 0 && !videoPlaceholder && !(bodyIsPlaceholder && image) && !collectionBody && !cards.some(card => card.sourceText)) {
    segments.push({ kind: "text", text: body, expandedLinks });
  }
  if (video) {
    const posterFid = videoFid(message.annotations?.video_pic_fid);
    segments.push({
      kind: "video", fid: video,
      ...(posterFid ? { posterUrl: weiboFileUrl(posterFid) } : {}),
      ...(videoPlaceholder ? { sourceText: body } : {}),
    });
  } else if (image) {
    segments.push({ kind: "image", source: image, ...(collectionBody && body ? { sourceText: body } : {}) });
  } else if (attachmentUrl && !isImage) {
    segments.push({ kind: "file", url: attachmentUrl, label: body.length > 0 ? body : "文件" });
  }
  segments.push(...cards);
  return segments;
}

/** Text kept in the archive and searched in a loaded conversation, including a replaced card URL. */
export function messageBodyPlainText(segments: readonly MessageContentSegment[]): string {
  return segments.flatMap(segment => {
    if (segment.kind === "text") return [segment.text];
    if ((segment.kind === "link-card" || segment.kind === "video" || segment.kind === "image") && segment.sourceText) return [segment.sourceText];
    return [];
  }).join("\n");
}

export function getMessageBodyText(message: MessageBodySource): string {
  return messageBodyPlainText(parseMessageContent(message));
}
