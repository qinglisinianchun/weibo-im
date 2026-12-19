import { NextRequest } from "next/server";
import { parseSessionId, parseSetConfigBody, readJsonBody, requireAgentRequestOrigin, setSessionConfig } from "@/server/acp";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import type { SetSessionConfigResponse } from "@/types/agent";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    requireAgentRequestOrigin(request);
    const id = parseSessionId((await context.params).id);
    const input = parseSetConfigBody(await readJsonBody(request));
    const body: SetSessionConfigResponse = {
      ok: true,
      configOptions: await setSessionConfig(id, input),
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
