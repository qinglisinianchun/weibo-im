import { NextRequest } from "next/server";
import { parsePromptBody, parseSessionId, promptSession, readJsonBody, requireAgentRequestOrigin } from "@/server/acp";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import type { PromptResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    requireAgentRequestOrigin(request);
    const id = parseSessionId((await context.params).id);
    const input = parsePromptBody(await readJsonBody(request));
    const { turnId } = await promptSession(id, input);
    const body: PromptResponse = { ok: true, turnId };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
