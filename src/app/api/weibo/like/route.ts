import type { NextRequest } from "next/server";
import { invalidateAfterSend, readGroupReactions } from "@/server/im/read-through";
import { activeMessageRaw } from "@/server/store/messages";
import { InvalidParamsError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";
import { setGroupLike } from "@/server/weibo/service";
import { parseConversationKeyParam, parseStringId } from "@/server/weibo/validation";

export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    const body = await request.json().catch(() => null);
    const key = parseConversationKeyParam(body?.conversationKey);
    if (!key?.startsWith("group:") || typeof body?.selected !== "boolean") {
      throw new InvalidParamsError("Expected a group conversation and a like state");
    }
    const session = sessionForAccount(body.accountId);
    const mid = parseStringId(body.messageId, "messageId");
    if (!activeMessageRaw(session.accountId, key, mid)) throw new InvalidParamsError("群消息不存在或已撤回");
    const gid = key.slice(6);
    await setGroupLike(session.cookie, gid, mid, body.selected);
    await invalidateAfterSend(session.accountId, key);
    const reactions = await readGroupReactions(session, gid, mid);
    return jsonResponse({ ok: true, accountId: session.accountId, conversationKey: key, messageId: mid, reactions });
  } catch (error) {
    return toErrorResponse(error);
  }
}
