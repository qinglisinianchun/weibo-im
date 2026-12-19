import { NextRequest } from "next/server";
import { createSession, listSessions, parseCreateSessionBody, readJsonBody, requireAgentRequestOrigin } from "@/server/acp";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import type { AgentSessionsResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

export function GET() {
  try {
    const body: AgentSessionsResponse = { ok: true, sessions: listSessions() };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    requireAgentRequestOrigin(request);
    const input = parseCreateSessionBody(await readJsonBody(request));
    return jsonResponse(await createSession(input));
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
