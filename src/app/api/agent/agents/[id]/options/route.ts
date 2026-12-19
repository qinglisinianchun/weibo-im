import { isAgentId } from "@/server/acp/adapters";
import { optionsForAgentModel } from "@/server/acp/probe";
import { requireAgentRequestOrigin } from "@/server/acp/validation";
import { InvalidParamsError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    requireAgentRequestOrigin(request);
    const { id } = await context.params;
    const model = new URL(request.url).searchParams.get("model");
    if (!isAgentId(id) || !model?.trim() || model.length > 200) {
      throw new InvalidParamsError("An Agent identifier and model are required");
    }
    const configOptions = await optionsForAgentModel(id, model);
    return jsonResponse({ ok: true, configOptions });
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
