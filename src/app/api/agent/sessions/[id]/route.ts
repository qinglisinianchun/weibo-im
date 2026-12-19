import { NextRequest } from "next/server";
import { closeSession, getSessionDetail, parseSessionId, requireAgentRequestOrigin } from "@/server/acp";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import type { AgentAckResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  try {
    const id = parseSessionId((await context.params).id);
    return jsonResponse(getSessionDetail(id));
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  try {
    requireAgentRequestOrigin(request);
    const id = parseSessionId((await context.params).id);
    await closeSession(id);
    const body: AgentAckResponse = { ok: true };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
