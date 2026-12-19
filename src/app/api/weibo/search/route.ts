import { NextRequest } from "next/server";
import type { SearchResponse } from "@/types/api";
import { getServerSession } from "@/server/weibo/session";
import { searchMessagesAsync } from "@/server/im/read-through";
import {
  parseConversationKeyParam,
  parsePaginationCount,
  parseSearchKeyword,
  parseSearchOffset,
  parseSenderFilter,
} from "@/server/weibo/validation";
import { InvalidParamsError, SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = getServerSession();
  if (!session) {
    return toErrorResponse(new SessionMissingError());
  }

  const searchParams = request.nextUrl.searchParams;

  try {
    const query = parseSearchKeyword(searchParams.get("q"));
    // `sender` restricts to one speaker; with an empty `q` it lists that speaker's messages.
    const senderId = parseSenderFilter(searchParams.get("sender"));
    if (query.length === 0 && !senderId) {
      throw new InvalidParamsError("q or sender is required");
    }
    const conversationKey = parseConversationKeyParam(searchParams.get("key"));
    const count = parsePaginationCount(searchParams.get("count"), 20, 100);
    const offset = parseSearchOffset(searchParams.get("offset"));

    const body: SearchResponse = {
      ok: true,
      accountId: session.accountId,
      query,
      hits: await searchMessagesAsync(session, { query, conversationKey, count, senderId, offset }),
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
