import type { AgentConversationScope } from "@/client/agent/controller";
import type { AgentCliEndpoint } from "@/client/agent/transport";

function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function externalPromptQuestion(scope: AgentConversationScope, draft: string): string {
  return draft.trim() || (scope.length ? "梳理所选聊天最近讨论的核心议题和主要观点，为重点发言附上原消息。" : "列出未读私信会话，并询问我想查看哪一段。");
}

/** The receiving Agent discovers the same loopback service as the packaged CLI. */
export function formatExternalPrompt({ command, server }: AgentCliEndpoint, scope: AgentConversationScope, draft: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(command);
  const quote = windows ? (value: string) => "'" + value.replaceAll("'", "''") + "'" : shellWord;
  const serverFlag = /^http:\/\/(?:localhost|127\.0\.0\.1):43183$/.test(server)
    ? ""
    : ` --server ${quote(server)}`;
  const cli = (windows ? "& " : "") + quote(command) + serverFlag;
  const read = scope.length
    ? scope.map(({ key }) => `${cli} messages ${quote(key)} --count 50 --json`).join("\n")
    : `${cli} contacts --filter unread --json`;
  return [
    externalPromptQuestion(scope, draft),
    scope.length ? `本次引用的聊天：${scope.map(({ key }) => key).join("、")}。` : "本次没有引用聊天，请根据问题确认需要查看的会话。",
    windows ? "保持 Weibo IM 打开，在本机 PowerShell 中使用随应用提供的只读 CLI：" : "保持 Weibo IM 打开，在同一台电脑上使用随应用提供的只读 CLI：",
    read,
    `需要检查连接时，运行 ${cli} whoami --json。如果 App 未运行或微博登录过期，请提示我处理。`,
    "如需更早的消息，请将返回的 nextCursor 作为 --before 参数。请为关键结论附上消息时间和消息 ID，并说明可用历史的缺口。",
  ].join("\n\n");
}
