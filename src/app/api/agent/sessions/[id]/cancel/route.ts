import { NextRequest } from "next/server";
import { cancelSession, parseSessionId, requireAgentRequestOrigin } from "@/server/acp";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import type { AgentAckResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** `session/cancel`; permission requests still pending are answered `cancelled` (ADR-0003). */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    requireAgentRequestOrigin(request);
    const id = parseSessionId((await context.params).id);
    await cancelSession(id);
    const body: AgentAckResponse = { ok: true };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
