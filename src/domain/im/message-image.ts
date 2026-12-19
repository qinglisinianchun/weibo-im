import type { WeiboUrlObject } from "@/types/im";

/** A protocol address, never a guessed rendition or a photo-page URL. */
export type MessageImageSource =
  | { kind: "url"; url: string; originalUrl?: string; previewUrl?: string }
  | { kind: "pid"; pid: string };

export interface PictureInfo {
  pid?: string;
  thumbnail_pic?: string;
  bmiddle_pic?: string;
  original_pic?: string;
}

export function isPictureId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Old protocol records use HTTP and scheme-relative Sina image addresses. */
export function protocolPictureUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  const candidate = value.startsWith("//") ? "https:" + value : value;
  if (!URL.canParse(candidate)) return undefined;
  const url = new URL(candidate);
  if (url.username || url.password || url.port) return undefined;
  if (!/^([a-z0-9-]+\.)?sinaimg\.cn$/i.test(url.hostname)) return undefined;
  if (url.protocol === "http:") url.protocol = "https:";
  return url.protocol === "https:" ? url.href : undefined;
}

export function parsePictureInfos(value: unknown): PictureInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pictures: PictureInfo[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const pid = "pid" in item && isPictureId(item.pid) ? item.pid : undefined;
    const thumbnail_pic = protocolPictureUrl("thumbnail_pic" in item ? item.thumbnail_pic : undefined);
    const bmiddle_pic = protocolPictureUrl("bmiddle_pic" in item ? item.bmiddle_pic : undefined);
    const original_pic = protocolPictureUrl("original_pic" in item ? item.original_pic : undefined);
    if (thumbnail_pic || bmiddle_pic || original_pic) pictures.push({ pid, thumbnail_pic, bmiddle_pic, original_pic });
  }
  return pictures.length ? pictures : undefined;
}

export function collectionPictureId(value: WeiboUrlObject): string | undefined {
  if (value.object?.object_type !== "collection") return undefined;
  const ids = value.object.object?.pic_ids ?? value.object.pic_ids;
  return Array.isArray(ids) ? ids.find(isPictureId) : undefined;
}

export function originalImageSource(source: MessageImageSource): MessageImageSource {
  if (source.kind === "pid") return source;
  return { kind: "url", url: source.originalUrl ?? source.url };
}
