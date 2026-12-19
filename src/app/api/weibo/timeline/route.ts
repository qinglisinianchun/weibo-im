import type { NextRequest } from "next/server";
import { readTimeline } from "@/server/im/timeline";
import { InvalidParamsError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { sessionForAccount } from "@/server/weibo/mutation";
import { parseConversationKeyParam, parseStringId } from "@/server/weibo/validation";

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const session = sessionForAccount(params.get("accountId"));
    const key = parseConversationKeyParam(params.get("conversationKey"));
    const id = parseStringId(params.get("messageId"), "messageId");
    const direction = params.get("direction");
    if (!key || (direction !== "around" && direction !== "older" && direction !== "newer")) {
      throw new InvalidParamsError("Invalid timeline query");
    }
    const page = await readTimeline(session, key, id, direction, request.signal);
    return jsonResponse({ ok: true, accountId: session.accountId, conversationKey: key, page });
  } catch (error) {
    return toErrorResponse(error);
  }
}
