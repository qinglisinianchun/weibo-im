import { NextRequest } from "next/server";
import { SSE_HEADERS, SessionNotFoundError, createEventStream, parseSessionId, requireAgentRequestOrigin, runSubscription } from "@/server/acp";
import { getAgentSession } from "@/server/store";
import { toErrorResponse } from "@/server/weibo/http";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** SSE subscription (ADR-0003 D9); unknown sessions fail as JSON before any stream opens. */
export async function GET(request: NextRequest, context: RouteContext) {
  let id: string;
  try {
    requireAgentRequestOrigin(request);
    id = parseSessionId((await context.params).id);
    if (!getAgentSession(id)) {
      throw new SessionNotFoundError();
    }
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
  const stream = createEventStream(id, request.signal, (sink) => runSubscription(id, sink));
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}
