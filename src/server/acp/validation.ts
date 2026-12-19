import { InvalidParamsError } from "@/server/weibo/errors";
import { parseConversationKeyParam } from "@/server/weibo/validation";
import type {
  CreateAgentSessionRequest,
  PromptRequest,
  ResolveAgentPermissionRequest,
  SetSessionConfigRequest,
} from "@/types/agent";
import { isAgentId } from "./adapters";
import { AcpError } from "./errors";

const MAX_PROMPT_LENGTH = 200_000;
const MAX_OPTION_VALUE_LENGTH = 200;
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

/** A browser from another origin must not trigger an installed Agent or answer its prompts. */
export function requireAgentRequestOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const addressedHost = request.headers.get("host")?.trim().toLowerCase();
  const expected = addressedHost ? `http://${addressedHost}` : new URL(request.url).origin;
  if (request.headers.get("sec-fetch-site") === "cross-site" || (origin && origin !== expected)) {
    throw new AcpError("The request did not originate from Weibo IM", 403, "ORIGIN_FORBIDDEN");
  }
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new InvalidParamsError("Request body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new InvalidParamsError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

export function parseSessionId(value: string): string {
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new InvalidParamsError("Session id is malformed");
  }
  return value;
}

function optionalShortString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new InvalidParamsError(`${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_OPTION_VALUE_LENGTH) {
    throw new InvalidParamsError(
      `${fieldName} must be between 1 and ${MAX_OPTION_VALUE_LENGTH} characters`
    );
  }
  return trimmed;
}

export function parseCreateSessionBody(body: Record<string, unknown>): CreateAgentSessionRequest {
  if (!isAgentId(body.agentId)) {
    throw new InvalidParamsError("agentId is not a valid Agent identifier");
  }
  const conversationKey = parseConversationKeyParam(body.conversationKey ?? null);
  return {
    agentId: body.agentId,
    model: optionalShortString(body.model, "model"),
    effort: optionalShortString(body.effort, "effort"),
    conversationKey: conversationKey ?? undefined,
  };
}

export function parsePromptBody(body: Record<string, unknown>): PromptRequest {
  if (typeof body.text !== "string" || body.text.trim().length === 0) {
    throw new InvalidParamsError("text is required");
  }
  if (body.text.length > MAX_PROMPT_LENGTH) {
    throw new InvalidParamsError(`text must be at most ${MAX_PROMPT_LENGTH} characters`);
  }
  if (body.conversationKeys !== undefined) {
    if (!Array.isArray(body.conversationKeys)) throw new InvalidParamsError("conversationKeys must be an array");
    const keys = body.conversationKeys.map((value: unknown) => {
      const key = parseConversationKeyParam(value);
      if (!key) throw new InvalidParamsError("A conversation reference requires a key");
      return key;
    });
    return { text: body.text, conversationKeys: [...new Set(keys)] };
  }
  const conversationKey = body.conversationKey === undefined
    ? undefined
    : parseConversationKeyParam(body.conversationKey);
  return { text: body.text, conversationKey };
}

export function parsePermissionBody(body: Record<string, unknown>): ResolveAgentPermissionRequest {
  if (typeof body.requestId !== "string") throw new InvalidParamsError("requestId is required");
  const requestId = parseSessionId(body.requestId);
  if (body.optionId === null) return { requestId, optionId: null };
  if (typeof body.optionId !== "string" || body.optionId.length === 0 || body.optionId.length > 2048) {
    throw new InvalidParamsError("optionId must be an offered identifier or null");
  }
  return { requestId, optionId: body.optionId };
}

export function parseSetConfigBody(body: Record<string, unknown>): SetSessionConfigRequest {
  const configId = optionalShortString(body.configId, "configId");
  if (configId === undefined) {
    throw new InvalidParamsError("configId is required");
  }
  if (typeof body.value === "boolean") {
    return { configId, value: body.value };
  }
  const value = optionalShortString(body.value, "value");
  if (value === undefined) {
    throw new InvalidParamsError("value must be a string or a boolean");
  }
  return { configId, value };
}
