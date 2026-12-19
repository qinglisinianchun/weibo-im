import { NextRequest } from "next/server";
import {
  downloadAs,
  downloadRecordedAttachment,
  findValidDownload,
  revealRecordedAttachment,
  toDownloadedAttachment,
  type DownloadIdentity,
} from "@/server/file-download/download-records";
import { inspectFile } from "@/server/file-download/service";
import { openOriginalImage, saveOriginalImage } from "@/server/file-download/save-image";
import { getServerSession } from "@/server/weibo/session";
import { InvalidParamsError, SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { messageImageSession, parseImageSource, resolveServerImage } from "@/server/image-proxy/message-image";

export const dynamic = "force-dynamic";

/**
 * The packaged standalone server may construct `nextUrl` from its internal base URL even though
 * the WebView reached it at `127.0.0.1:43183`. `Host` is the actual request authority and is
 * already restricted to this server's exact loopback host/port by `src/proxy.ts`, so compare the
 * browser Origin against that authority rather than against the synthesized `nextUrl.origin`.
 */
function hasTrustedSaveOrigin(request: NextRequest): boolean {
  const rawOrigin = request.headers.get("origin");
  const requestHost = request.headers.get("host")?.trim().toLowerCase();
  if (!rawOrigin || !requestHost) return false;

  try {
    const origin = new URL(rawOrigin);
    return origin.protocol === request.nextUrl.protocol &&
      origin.host.toLowerCase() === requestHost &&
      !origin.username &&
      !origin.password &&
      origin.pathname === "/" &&
      !origin.search &&
      !origin.hash;
  } catch {
    return false;
  }
}

export async function GET(request: NextRequest) {
  const targetUrl = request.nextUrl.searchParams.get("url");
  if (!targetUrl) return toErrorResponse(new InvalidParamsError("Missing url query parameter"));

  try {
    const messageId = request.nextUrl.searchParams.get("messageId");
    if (messageId) {
      const identity = { messageId, attachmentUrl: targetUrl };
      const saved = await findValidDownload(identity);
      if (saved) {
        return jsonResponse({
          ok: true,
          file: toDownloadedAttachment(saved),
          download: { status: "saved" as const },
        });
      }
      if (request.nextUrl.searchParams.get("statusOnly") === "1") {
        return jsonResponse({ ok: true, file: null, download: null });
      }
    } else if (request.nextUrl.searchParams.get("statusOnly") === "1") {
      throw new InvalidParamsError("Missing messageId query parameter");
    }

    const file = await inspectFile(targetUrl, getServerSession()?.cookie);
    return jsonResponse({ ok: true, file, download: null });
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  if (!hasTrustedSaveOrigin(request)) {
    return toErrorResponse(new InvalidParamsError("Cross-origin file saves are not permitted"));
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return toErrorResponse(new InvalidParamsError("File save body must be JSON"));
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return toErrorResponse(new InvalidParamsError("Invalid JSON body"));
  }
  if (!body || typeof body !== "object") {
    return toErrorResponse(new InvalidParamsError("File action body must be an object"));
  }
  const { action = "download", messageId, url: targetUrl, source, accountId } = body as {
    action?: unknown;
    messageId?: unknown;
    url?: unknown;
    source?: unknown;
    accountId?: unknown;
  };
  try {
    if ((action === "openImage" || action === "saveImage") && source !== undefined) {
      const imageSource = parseImageSource(source);
      const { url, session } = await resolveServerImage(imageSource, accountId);
      // Saving happens only after image acquisition and another account check.
      const guard = () => { messageImageSession(accountId); };
      if (action === "openImage") {
        await openOriginalImage(url, session.cookie, guard);
        return jsonResponse({ ok: true });
      }
      const filename = await saveOriginalImage(url, session.cookie, guard, {
        account: session.accountId,
        source: imageSource.kind === "pid" ? imageSource.pid : imageSource.url,
      });
      return jsonResponse({ ok: true, file: { filename } });
    }
    if (typeof targetUrl !== "string" || targetUrl.length === 0) throw new InvalidParamsError("Missing url field");
    if (action === "openImage") {
      await openOriginalImage(targetUrl, getServerSession()?.cookie);
      return jsonResponse({ ok: true });
    }
    if (action === "saveImage") {
      const filename = await saveOriginalImage(targetUrl, getServerSession()?.cookie);
      return jsonResponse({ ok: true, file: { filename } });
    }
    if (typeof messageId !== "string" || messageId.length === 0) {
      throw new InvalidParamsError("Missing messageId field");
    }
    if (action !== "download" && action !== "saveAs" && action !== "reveal") throw new InvalidParamsError("Unknown file action");
    const session = getServerSession();
    const identity: DownloadIdentity = { messageId, attachmentUrl: targetUrl, accountId: session?.accountId };
    if (action === "saveAs" || (action === "download" && process.env.WEIBO_DESKTOP_PARENT_PID)) {
      const { suggestedName } = body as { suggestedName?: unknown };
      const cookie = () => {
        const current = getServerSession();
        if (!current || current.accountId !== identity.accountId) throw new SessionMissingError();
        return current.cookie;
      };
      const file = await downloadAs(identity, typeof suggestedName === "string" ? suggestedName : "attachment", cookie);
      if (!file) return jsonResponse({ ok: true, download: { status: "cancelled" } });
      return jsonResponse({ ok: true, file, download: { status: "saved" } });
    }
    const file = action === "reveal"
      ? await revealRecordedAttachment(identity)
      : toDownloadedAttachment(await downloadRecordedAttachment(
        identity,
        session?.cookie
      ));
    return jsonResponse({ ok: true, file, download: { status: "saved" as const } });
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
