import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  isImageAttachment,
  parseMessageContent,
  type MessageContentSegment,
} from "@/domain/im/message-content";
import { originalImageSource, parsePictureInfos } from "@/domain/im/message-image";
import { resolveMessageImage, weiboFileUrl } from "@/domain/im/message";
import { downloadDirectory, downloadFile } from "@/server/file-download/service";
import { getDownloadedFile, isSelectedDownload, matchesDownloadFile, type DownloadedFileRecord } from "@/server/store/downloads";
import { proxyMessageImage } from "@/server/image-proxy/message-image";
import { localPublicImage } from "@/server/image-proxy/service";
import type { ServerSession } from "@/server/weibo/session";
import { limits, type Attachment, type ChatRecord, type MediaReason } from "./protocol";
import { portableAddress } from "./snapshot";

export const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function legacySegments(record: ChatRecord) {
  const body = record.original ?? record.message;
  const message =
    record.image && isImageAttachment(body) ? { ...body, imageUrl: body.imageUrl ?? record.image } : body;
  const media = parseMessageContent(message).filter(
    (segment): segment is Media =>
      segment.kind !== "text" && (segment.kind !== "link-card" || !!segment.imageUrl),
  );
  // The live bubble displays a single gallery item. Archive remaining protocol attachments
  // after the live segment slots so a move does not discard a multi-file message.
  const pictures = parsePictureInfos(body.pic_infos);
  for (const pic of pictures?.slice(1) ?? []) {
    const source = resolveMessageImage({ pic_infos: [pic] });
    if (source) media.push({ kind: "image", source });
  }
  if (!pictures?.length) {
    for (const fid of body.fids?.slice(1) ?? []) {
      if (body.media_type === 5) media.push({ kind: "file", url: weiboFileUrl(fid), label: "文件" });
      else if (body.media_type === 10) media.push({ kind: "video", fid });
      else if (body.media_type === 1) {
        const source = resolveMessageImage({ media_type: 1, fids: [fid] });
        if (source) media.push({ kind: "image", source });
      }
    }
  }
  const pictureIds = new Map<string, string>();
  for (const picture of pictures ?? []) {
    if (!picture.pid) continue;
    for (const url of [picture.original_pic, picture.bmiddle_pic, picture.thumbnail_pic])
      if (url) pictureIds.set(url, picture.pid);
  }
  const cards = mediaSegments(record).filter((m) => m.kind === "link-card");
  return media.map((segment) => {
    if (segment.kind === "image" && segment.source.kind === "url")
      return { ...segment, pictureId: pictureIds.get(segment.source.url) };
    if (segment.kind === "link-card") {
      // v1 can refer to the computed thumb150 cover for the supplied card.
      const url = segment.fallbackImageUrl ?? segment.imageUrl;
      const candidate = cards.find(
        (card) =>
          card.url === segment.url &&
          card.imageUrl &&
          URL.canParse(card.imageUrl, "https://invalid.invalid") &&
          new URL(card.imageUrl, "https://invalid.invalid").href.replace(/^http:/, "https:") === url,
      );
      if (candidate) return candidate;
    }
    return segment;
  });
}
type Media = Exclude<MessageContentSegment, { kind: "text" }> & { pictureId?: string };

// Protocol order is independent of gallery size, placeholders and live card rendering.
export function mediaSegments(record: ChatRecord): Media[] {
  const body = record.original ?? record.message;
  const media: Media[] = [];
  const addresses = new Set<string>();
  for (const pic of body.pic_infos ?? []) {
    const source = resolveMessageImage({ pic_infos: [pic] });
    if (source) {
      media.push({ kind: "image", source, pictureId: pic.pid });
      for (const url of [pic.original_pic, pic.bmiddle_pic, pic.thumbnail_pic]) if (url) addresses.add(url);
    } else if (pic.pid) media.push({ kind: "image", source: { kind: "pid", pid: pic.pid } });
  }
  for (const [index, fid] of (body.fids ?? []).entries()) {
    const url = weiboFileUrl(fid);
    addresses.add(url);
    if (body.media_type === 10) {
      const poster = index === 0 && body.annotations?.video_pic_fid;
      media.push({ kind: "video", fid, ...(poster && { posterUrl: weiboFileUrl(poster) }) });
    } else if (body.media_type === 1 || body.media_type === undefined) {
      media.push({ kind: "image", source: { kind: "url", url } });
    } else media.push({ kind: "file", url, label: body.text || body.content || "文件" });
  }
  const image = body.imageUrl || record.image;
  if (image && !addresses.has(image) && body.media_type !== 5 && body.media_type !== 10) {
    const source = resolveMessageImage({ imageUrl: image });
    if (source) media.push({ kind: "image", source });
  }
  for (const card of body.url_objects ?? []) {
    if (card.object?.object_type === "collection") {
      for (const pid of card.object.object?.pic_ids ?? card.object.pic_ids ?? []) {
        if (
          !media.some(
            (m) =>
              m.kind === "image" &&
              (m.pictureId === pid || (m.source.kind === "pid" && m.source.pid === pid)),
          )
        )
          media.push({ kind: "image", source: { kind: "pid", pid } });
      }
    }
    const article = card.object?.object;
    const imageUrl =
      article?.image?.url ||
      card.status?.thumbnail_pic ||
      card.status?.bmiddle_pic ||
      card.status?.original_pic;
    if (imageUrl && /^(?:https?:)?\/\//i.test(imageUrl)) {
      const url =
        article?.target_url || card.info?.url_long || article?.url || card.url_ori || card.info?.url_short;
      media.push({ kind: "link-card", url: url || imageUrl, title: "", imageUrl });
    }
  }
  return media;
}

export function mediaIdentity(thread: string, message: string, media: Media) {
  const key =
    media.kind === "video"
      ? media.fid
      : media.kind === "image"
        ? media.source.kind === "pid"
          ? media.source.pid
          : media.pictureId || portableAddress(media.source.url)
        : media.kind === "link-card"
          ? [portableAddress(media.url), portableAddress(media.imageUrl!)]
          : portableAddress(media.url);
  return hash(Buffer.from(JSON.stringify([thread, message, media.kind, key])));
}
type Bytes = { bytes: Uint8Array; name: string; mime: string; quality: "original" | "thumbnail" };

async function localFile(name: string, download?: DownloadedFileRecord) {
  const selected = download && isSelectedDownload(download);
  if (!selected && (!name || name !== path.basename(name) || /[/\\:\x00]/.test(name) || name === "..")) return;
  let file;
  try {
    const filename = selected
      ? download.localPath : path.join(/* turbopackIgnore: true */ downloadDirectory(), name);
    const expected = await lstat(filename, { bigint: true });
    if (download?.operationId && !matchesDownloadFile(download, expected)) return;
    if (!expected.isFile()) return;
    file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await file.stat({ bigint: true });
    if (download?.operationId && !matchesDownloadFile(download, stat)) return;
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > limits.resource ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino ||
      (download && Number(stat.size) !== download.byteLength)
    )
      return;
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset);
      if (!read.bytesRead) return;
      offset += read.bytesRead;
    }
    return bytes;
  } catch {
    return;
  } finally {
    await file?.close();
  }
}

// Old databases number the first bubble item, then cards, then remaining
// gallery items. Resolve that order only for rows without a stored identity.
export function storedMedia(
  db: DatabaseSync,
  account: string,
  thread: string,
  record: ChatRecord,
  occupied?: Set<number>,
) {
  const rows = db
    .prepare(
      `select slot,quality,digest,name,mime,identity,reason
    from (select * from backup_attachments where account_id=? and conversation_key=? and message_id=?) a
    full outer join (select * from backup_media_identity where account_id=? and conversation_key=? and message_id=?) i
    using(account_id,conversation_key,message_id,slot) order by slot`,
    )
    .all(account, thread, record.id, account, thread, record.id);
  const mapped = new Map<number, (typeof rows)[number]>();
  if (!rows.length) return mapped;
  const current = mediaSegments(record).map((segment) => mediaIdentity(thread, record.id, segment));
  const legacy = rows.some((row) => !row.identity) ? legacySegments(record) : [];
  for (const row of rows) {
    const position = Number(row.slot);
    occupied?.add(position);
    const old = legacy[position];
    const identity = row.identity ?? (old && mediaIdentity(thread, record.id, old));
    const slot =
      current[position] === identity && !mapped.has(position)
        ? position
        : current.findIndex((v, i) => v === identity && !mapped.has(i));
    if (identity && slot >= 0) mapped.set(slot, { ...row, identity });
  }
  return mapped;
}

export async function readMedia(
  db: DatabaseSync,
  session: ServerSession,
  thread: string,
  record: ChatRecord,
  slot: number,
  media: Media,
  fill: boolean,
  problem: { reason?: MediaReason } = {},
  files = storedMedia(db, session.accountId, thread, record),
): Promise<Bytes | undefined> {
  const saved = files.get(slot);
  if (saved?.reason && saved.reason !== "thumbnail") problem.reason = saved.reason as MediaReason;
  let previous: Bytes | undefined;
  if (saved?.digest) {
    const bytes = db
      .prepare("select bytes from backup_blobs where account_id=? and digest=?")
      .get(session.accountId, saved.digest)?.bytes;
    if (bytes instanceof Uint8Array && hash(bytes) === saved.digest) {
      previous = {
        quality: saved.quality as Bytes["quality"],
        name: String(saved.name),
        mime: String(saved.mime),
        bytes,
      };
      if (previous.quality === "original") return previous;
    } else problem.reason = "unreadable";
  }

  if (media.kind === "image" || media.kind === "link-card") {
    const source =
      media.kind === "image"
        ? originalImageSource(media.source)
        : { kind: "url" as const, url: media.imageUrl! };
    const identity = source.kind === "pid" ? source.pid : source.url;
    const tracked = db
      .prepare("select filename,mime,digest from backup_saved_images where account_id=? and source=?")
      .get(session.accountId, identity);
    const onlyPreview =
      media.kind === "link-card" ||
      (source.kind === "url" &&
        parsePictureInfos((record.original ?? record.message).pic_infos)?.some(
          (pic) => !pic.original_pic && [pic.bmiddle_pic, pic.thumbnail_pic].includes(source.url),
        ));
    const quality = onlyPreview ? "thumbnail" : "original";
    const cached = source.kind === "url" && localPublicImage(source.url);
    if (cached)
      return {
        bytes: cached.bytes,
        mime: cached.contentType,
        quality,
        name: "image." + cached.contentType.split("/")[1],
      };
    if (tracked) {
      const bytes = await localFile(String(tracked.filename));
      if (bytes && hash(bytes) === tracked.digest)
        return { bytes, quality, name: String(tracked.filename), mime: String(tracked.mime) };
      problem.reason = "unreadable";
    }
    if (fill) {
      const fetchImage = async (target: typeof source, tier: Bytes["quality"]): Promise<Bytes> => {
        const response = await proxyMessageImage(target, session.accountId);
        const mime = response.headers.get("content-type")?.split(";")[0] || "image/jpeg";
        return {
          bytes: new Uint8Array(await response.arrayBuffer()),
          mime,
          name: "image." + mime.split("/")[1],
          quality: tier,
        };
      };
      try {
        return await fetchImage(source, quality);
      } catch {
        if (media.kind === "image" && media.source.kind === "url" && media.source.previewUrl) {
          try {
            return await fetchImage({ kind: "url", url: media.source.previewUrl }, "thumbnail");
          } catch {
            /* Missing. */
          }
        }
      }
    }
    if (media.kind === "image" && media.source.kind === "url" && media.source.previewUrl) {
      const preview = db
        .prepare("select filename,mime,digest from backup_saved_images where account_id=? and source=?")
        .get(session.accountId, media.source.previewUrl);
      if (preview) {
        const bytes = await localFile(String(preview.filename));
        if (bytes && hash(bytes) === preview.digest)
          return { bytes, quality: "thumbnail", name: String(preview.filename), mime: String(preview.mime) };
        problem.reason = "unreadable";
      }
      const thumbnail = localPublicImage(media.source.previewUrl);
      if (thumbnail)
        return {
          bytes: thumbnail.bytes,
          mime: thumbnail.contentType,
          quality: "thumbnail",
          name: "preview." + thumbnail.contentType.split("/")[1],
        };
    }
    return previous || undefined;
  }
  const url = media.kind === "file" ? media.url : weiboFileUrl(media.fid);
  const existing = getDownloadedFile(record.id, url, db, session.accountId);
  if (
    !existing &&
    db
      .prepare(
        "select 1 from backup_download_owners where account_id=? and message_id=? and attachment_url=?",
      )
      .get(session.accountId, record.id, url)
  )
    problem.reason = "unreadable";
  if (existing && (isSelectedDownload(existing) || existing.localPath === path.join(downloadDirectory(), existing.filename))) {
    problem.reason = existing.byteLength > limits.resource ? "oversize" : "unreadable";
    const bytes = await localFile(existing.filename, existing);
    // A concurrent reader can retire this operation while the handle is open.
    if (
      bytes &&
      (!existing.operationId ||
        getDownloadedFile(record.id, url, db, session.accountId)?.operationId === existing.operationId)
    )
      return {
        bytes,
        mime: existing.contentType,
        name: existing.filename.replace(/[\\:]/g, "_"),
        quality: "original",
      };
  }
  if (fill) {
    try {
      const file = await downloadFile(url, session.cookie);
      return { bytes: file.bytes, mime: file.contentType, name: file.filename, quality: "original" };
    } catch {
      /* Keep the message even when its file can no longer be acquired. */
    }
  }
  if (media.kind === "video" && media.posterUrl) {
    const poster = await readMedia(
      db,
      session,
      thread,
      record,
      slot,
      { kind: "image", source: { kind: "url", url: media.posterUrl } },
      fill,
    );
    if (poster) return { ...poster, quality: "thumbnail" };
  }
  return previous || undefined;
}

export function missingAttachment(slot: number): Attachment {
  return { slot, quality: "missing", name: "", mime: "", path: null };
}
