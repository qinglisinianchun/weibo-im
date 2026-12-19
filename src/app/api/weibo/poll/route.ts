import { NextRequest } from "next/server";
import type { PollResponse } from "@/types/api";
import { getServerSession } from "@/server/weibo/session";
import { readLatestMessages } from "@/server/im/read-through";
import {
  parseStringId,
  parseBooleanParam,
  parseSinceTime,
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
    const activeId = parseStringId(searchParams.get("activeId"), "activeId");
    const isGroup = parseBooleanParam(searchParams.get("isGroup"), "isGroup");
    // Validated for contract stability only: a wall-clock second is not a reliable cursor
    // (ADR-0001), so the poll serves the same latest page the store read-through produces.
    parseSinceTime(searchParams.get("sinceTime"));

    const result = await readLatestMessages(session, { id: activeId, isGroup });

    const body: PollResponse = {
      ok: true,
      accountId: session.accountId,
      conversationKey: result.conversationKey,
      newMessages: result.newMessages,
      upstream: result.upstream,
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
