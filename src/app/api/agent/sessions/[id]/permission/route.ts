import {
  answerSessionPermission,
  parsePermissionBody,
  parseSessionId,
  readJsonBody,
  requireAgentRequestOrigin,
} from "@/server/acp";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import type { AgentAckResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(request: Request, context: RouteContext) {
  try {
    requireAgentRequestOrigin(request);
    const id = parseSessionId((await context.params).id);
    const input = parsePermissionBody(await readJsonBody(request));
    answerSessionPermission(id, input);
    const body: AgentAckResponse = { ok: true };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
