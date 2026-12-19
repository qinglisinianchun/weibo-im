import { NextRequest } from "next/server";
import type { SpeakersResponse } from "@/types/api";
import { getServerSession } from "@/server/weibo/session";
import { searchSpeakers } from "@/server/im/read-through";
import { parseConversationKeyParam } from "@/server/weibo/validation";
import { SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";

export const dynamic = "force-dynamic";

/** Senders seen in the stored history (optionally one conversation), for the speaker filter. */
export async function GET(request: NextRequest) {
  const session = getServerSession();
  if (!session) {
    return toErrorResponse(new SessionMissingError());
  }

  try {
    const conversationKey = parseConversationKeyParam(request.nextUrl.searchParams.get("key"));
    const body: SpeakersResponse = {
      ok: true,
      accountId: session.accountId,
      speakers: await searchSpeakers(session, { conversationKey, limit: 200 }),
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
