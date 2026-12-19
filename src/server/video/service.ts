import { SessionMissingError, UpstreamNetworkError, UpstreamProtocolError, UpstreamTimeoutError } from "../weibo/errors";
import { checkBusinessError } from "../weibo/protocol";
import { fetchUpstreamJson } from "../weibo/service";
import type { ServerSession } from "../weibo/session";
import { parseStringId } from "../weibo/validation";

const MEDIA_ORIGIN = "https://upload.api.weibo.com/2/mss";

async function loadPlaybackSource(messageFid: string, cookie: string) {
  // WebIM requests the transcoded fid when one exists; a phone's original can be much larger.
  const url = `${MEDIA_ORIGIN}/meta_query.json?source=209678993&fid=${messageFid}&replace=true`;
  const payload = await fetchUpstreamJson(url, cookie, 8000);
  checkBusinessError(payload);
  const meta = payload as Record<string, unknown>;
  const fid = meta.fidstr ?? meta.fid;
  const size = Number(meta.filesize);
  if (!/^[1-9]\d{0,31}$/.test(String(fid)) || (typeof fid === "number" && !Number.isSafeInteger(fid)) ||
      meta.extension !== "mp4" || !Number.isSafeInteger(size) || size <= 0) {
    throw new UpstreamProtocolError("微博未返回可播放的 MP4");
  }
  const duration = Number(meta.videotime);
  const dimensions = typeof meta.videosize === "string" ? /^(\d{1,6})\*(\d{1,6})$/.exec(meta.videosize) : null;
  return {
    fid: String(fid), size,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    width: dimensions ? Number(dimensions[1]) || null : null,
    height: dimensions ? Number(dimensions[2]) || null : null,
  };
}

// Rendering a poster and WebKit's successive seek requests use the same transcoding decision.
// Cache metadata only; the media request always uses the active credential.
const playbackSources = new Map<string, { expires: number; source: ReturnType<typeof loadPlaybackSource> }>();
function playbackSource(messageFid: string, session: ServerSession) {
  const key = `${session.accountId}/${messageFid}`;
  const cached = playbackSources.get(key);
  if (cached && cached.expires > Date.now()) return cached.source;
  const source = loadPlaybackSource(messageFid, session.cookie).catch(error => {
    if (playbackSources.get(key)?.source === source) playbackSources.delete(key);
    throw error;
  });
  playbackSources.delete(key);
  if (playbackSources.size >= 256) playbackSources.delete(playbackSources.keys().next().value!);
  playbackSources.set(key, { source, expires: Date.now() + 5 * 60_000 });
  return source;
}

function byteRange(value: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return null;
  return { start, end };
}

export async function serveVideo(request: Request, session: ServerSession | null) {
  const params = new URL(request.url).searchParams;
  const messageFid = parseStringId(params.get("fid"), "fid");
  if (!session) throw new SessionMissingError();
  const { fid, size, duration, width, height } = await playbackSource(messageFid, session);
  if (params.get("info") === "1") {
    return Response.json({ duration, width, height }, { headers: { "Cache-Control": "private, no-store" } });
  }
  const headers = new Headers({
    "Content-Type": "video/mp4",
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  });
  const requested = request.headers.get("range");
  const range = requested === null ? null : byteRange(requested, size);
  if (requested !== null && !range) {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const length = range ? range.end - range.start + 1 : size;
  const status = range ? 206 : 200;
  headers.set("Content-Length", String(length));
  if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  if (request.method === "HEAD") return new Response(null, { status, headers });

  const handshake = new AbortController();
  const deadline = setTimeout(() => handshake.abort(), 10_000);
  let upstream: Response;
  try {
    upstream = await fetch(`${MEDIA_ORIGIN}/msget?source=209678993&fid=${fid}`, {
      headers: {
        Cookie: session.cookie,
        Referer: "https://api.weibo.com/chat",
        ...(range && { Range: `bytes=${range.start}-${range.end}` }),
      },
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.any([request.signal, handshake.signal]),
    });
  } catch {
    if (handshake.signal.aborted) throw new UpstreamTimeoutError();
    throw new UpstreamNetworkError("无法获取微博视频");
  } finally {
    // The playback itself may run for minutes. Only the wait for headers has a fixed deadline.
    clearTimeout(deadline);
  }
  const type = upstream.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const announcedLength = upstream.headers.get("content-length");
  if (!upstream.body || upstream.status !== status || type !== "video/mp4" ||
      (announcedLength !== null && Number(announcedLength) !== length) ||
      (range && upstream.headers.get("content-range") !== headers.get("content-range"))) {
    await upstream.body?.cancel();
    throw new UpstreamProtocolError("微博视频响应与请求的范围不符");
  }
  return new Response(upstream.body, { status, headers });
}
