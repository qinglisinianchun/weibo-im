import { NextRequest } from "next/server";
import type { MessagesResponse } from "@/types/api";
import { getServerSession } from "@/server/weibo/session";
import { readMessages } from "@/server/im/read-through";
import {
  parseStringId,
  parseBooleanParam,
  parseMaxMid,
  parsePaginationCount,
} from "@/server/weibo/validation";
import { SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = getServerSession();
  if (!session) {
    return toErrorResponse(new SessionMissingError());
  }

  const searchParams = request.nextUrl.searchParams;

  try {
    const targetId = parseStringId(searchParams.get("id"), "id");
    const isGroup = parseBooleanParam(searchParams.get("isGroup"), "isGroup");
    const maxMid = parseMaxMid(searchParams.get("maxMid"));
    const count = parsePaginationCount(searchParams.get("count"), 20, 100);

    const result = await readMessages(session, {
      id: targetId,
      isGroup,
      before: maxMid === "0" ? null : maxMid,
      count,
    });

    const body: MessagesResponse = {
      ok: true,
      accountId: session.accountId,
      conversationKey: result.conversationKey,
      messages: result.messages,
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
      upstream: result.upstream,
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
