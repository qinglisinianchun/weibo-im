import { sanitizeErrorMessage } from "@/server/weibo/errors";

export const CODEX_DIAGNOSTIC_CAPABILITY = {
  jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } },
};

export interface CodexDiagnostic {
  severity: "warning" | "error";
  code: "CODEX_NOTICE" | "MODEL_UNAVAILABLE" | "PROMPT_FAILED";
  message: string;
}

export const CODEX_MODEL_UNAVAILABLE = "当前 Codex 账号或运行时无法使用所选模型。请选择其他模型，再重试这条问题。";
const MODEL_REJECTION = /\bmodel_not_in_accessible_catalog\b|model is not supported when using Codex with a ChatGPT account/i;
const RAW_RESPONSE = /^(?:[{[]|(?:unexpected|http) (?:status )?\d{3}\b)/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function describeFailure(category: unknown): string {
  switch (category) {
    case "access":
      return "Codex 登录或访问权限有问题。请检查 Codex 登录状态后再试。";
    case "connection":
      return "与 Codex 的连接中断。请重新连接后重试这条问题。";
    case "limit":
      return "Codex 达到用量或会话限制。请检查用量，或开启新对话后重试。";
    case "request":
      return "Codex 拒绝了这次请求。请检查模型或调整问题后再试。";
    default:
      return "Codex 未能完成这次请求。请重试，或在 Agent 设置中检查 Codex 状态。";
  }
}

function noticeMessage(body: string): string {
  const firstLine = body.trim().split(/\r?\n/, 1)[0];
  if (!firstLine || RAW_RESPONSE.test(firstLine)) {
    return "Codex 报告了一条运行提示。请在 Agent 设置中检查 Codex 状态。";
  }
  return sanitizeErrorMessage(firstLine).slice(0, 240);
}

/** codex-acp's typed sessionFailure extension is stable on the installed adapter. */
export function readCodexDiagnostic(meta: unknown): CodexDiagnostic | null {
  const jetbrains = record(record(meta)?.jetbrains);
  const air = record(jetbrains?.air);
  const failure = record(air?.sessionFailure);
  if (air?.version !== 1 || typeof failure?.title !== "string") return null;
  if (failure.severity === "warning") {
    return { severity: "warning", code: "CODEX_NOTICE", message: noticeMessage(failure.title) };
  }
  if (failure.severity !== "error") return null;
  if (MODEL_REJECTION.test(failure.title)) {
    return { severity: "error", code: "MODEL_UNAVAILABLE", message: CODEX_MODEL_UNAVAILABLE };
  }
  return { severity: "error", code: "PROMPT_FAILED", message: describeFailure(failure.category) };
}

/** Older adapters emit standalone warnings and HTTP failures as untagged assistant chunks. */
export function readLegacyCodexChunk(update: {
  sessionUpdate: string;
  [key: string]: unknown;
}): CodexDiagnostic | null {
  if (update.sessionUpdate !== "agent_message_chunk" || update.messageId != null || update._meta != null) {
    return null;
  }
  const content = record(update.content);
  if (content?.type !== "text" || typeof content.text !== "string" || !content.text.endsWith("\n\n")) {
    return null;
  }
  const warning = /^(?:Config warning|Warning):\s*/.exec(content.text);
  if (warning) {
    return { severity: "warning", code: "CODEX_NOTICE", message: noticeMessage(content.text.slice(warning[0].length)) };
  }
  if (RAW_RESPONSE.test(content.text.trimStart()) && MODEL_REJECTION.test(content.text)) {
    return { severity: "error", code: "MODEL_UNAVAILABLE", message: CODEX_MODEL_UNAVAILABLE };
  }
  return null;
}

export function isCodexModelRejection(text: string): boolean {
  return MODEL_REJECTION.test(text);
}
