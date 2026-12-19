import type { NextRequest } from "next/server";
import { lookupQuote } from "@/server/im/quote-lookup";
import { InvalidParamsError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { sessionForAccount } from "@/server/weibo/mutation";
import { parseBooleanParam, parseConversationKeyParam, parseStringId } from "@/server/weibo/validation";

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const session = sessionForAccount(params.get("accountId"));
    const key = parseConversationKeyParam(params.get("conversationKey"));
    if (!key) throw new InvalidParamsError("Missing conversation key");
    const id = parseStringId(params.get("messageId"), "messageId");
    const upstream = parseBooleanParam(params.get("upstream"), "upstream");
    const result = await lookupQuote(session, key, id, upstream, params.get("resolveReply") === "true", request.signal);
    return jsonResponse({ ok: true, accountId: session.accountId, conversationKey: key, ...result });
  } catch (error) {
    return toErrorResponse(error);
  }
}
