import type { NextRequest } from "next/server";
import { isSupportedImage, MAX_FILE_BYTES, MAX_IMAGE_BYTES, type UploadKind } from "@/domain/im/upload";
import { invalidateAfterSend, saveOutgoingQuote } from "@/server/im/read-through";
import { InvalidParamsError, WeiboApiError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { sendMessage } from "@/server/weibo/service";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";
import { uploadAttachment } from "@/server/weibo/upload";
import { parseConversationKeyParam, parseStringId } from "@/server/weibo/validation";
import { activeMessageRaw } from "@/server/store/messages";
import { normalizeMessage } from "@/server/weibo/normalize";

type MessageBody = {
  accountId: unknown;
  conversationKey: unknown;
  text: string;
  replyTo?: string;
  upload?: { kind: UploadKind; file: File };
};

async function readMessage(request: NextRequest): Promise<MessageBody> {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "application/json") {
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new InvalidParamsError("Expected a message object");
    }
    const { accountId, conversationKey, text, replyTo } = body as Record<string, unknown>;
    if (typeof text !== "string" || !text.trim()) throw new InvalidParamsError("A non-empty message is required");
    return { accountId, conversationKey, text, replyTo: replyTo === undefined ? undefined : parseStringId(replyTo, "replyTo") };
  }
  if (type !== "multipart/form-data") throw new InvalidParamsError("Expected JSON or a multipart upload");
  if (Number(request.headers.get("content-length")) > MAX_FILE_BYTES + 1024 * 1024) {
    throw new WeiboApiError("The file exceeds 100 MB", 413, "FILE_TOO_LARGE");
  }
  const form = await request.formData().catch(() => { throw new InvalidParamsError("Invalid multipart upload"); });
  for (const field of ["accountId", "conversationKey", "kind", "file"]) {
    if (form.getAll(field).length !== 1) throw new InvalidParamsError(`Expected one ${field}`);
  }
  const kind = form.get("kind");
  const file = form.get("file");
  if ((kind !== "image" && kind !== "file") || !file || typeof file === "string" || !file.size ||
      !file.name.trim() || /[\/\\\x00-\x1f\x7f]/.test(file.name)) {
    throw new InvalidParamsError("A named, non-empty image or file is required");
  }
  if (file.size > (kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) {
    throw new WeiboApiError("The attachment exceeds the upload limit", 413, "FILE_TOO_LARGE");
  }
  if (kind === "image" && !isSupportedImage(file)) throw new InvalidParamsError("Unsupported image format");
  return {
    accountId: form.get("accountId"), conversationKey: form.get("conversationKey"),
    text: kind === "image" ? "分享图片" : file.name, upload: { kind, file },
  };
}

export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    const { accountId, conversationKey, text, upload, replyTo } = await readMessage(request);
    const target = parseConversationKeyParam(conversationKey);
    if (!target) throw new InvalidParamsError("A conversation is required");
    const session = sessionForAccount(accountId);
    let quoteRelationStored: boolean | undefined;
    if (upload) {
      const fid = await uploadAttachment(session.cookie, target, upload.kind, upload.file);
      const activeSession = sessionForAccount(accountId);
      await sendMessage(activeSession.cookie, target, text, { fid, mediaType: upload.kind === "image" ? 1 : 5 });
    } else if (replyTo) {
      const raw = activeMessageRaw(session.accountId, target, replyTo);
      if (!raw) throw new InvalidParamsError("原消息已撤回或不在当前会话");
      const source = normalizeMessage(JSON.parse(raw), session.ownUserId);
      if (source.kind !== "chat") throw new InvalidParamsError("这条消息不支持引用");
      const replyId = await sendMessage(session.cookie, target, text, undefined, replyTo, session.ownUserId);
      quoteRelationStored = !!replyId && saveOutgoingQuote(session, target, replyId, replyTo);
    } else {
      await sendMessage(session.cookie, target, text);
    }
    await invalidateAfterSend(session.accountId, target);
    return jsonResponse({ ok: true, accountId: session.accountId, conversationKey: target, quoteRelationStored });
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
