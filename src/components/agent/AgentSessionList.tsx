"use client";

import { AlertCircle, MessageSquare, RefreshCw, Trash2 } from "lucide-react";
import { formatSmartTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { AgentDescriptor, AgentSessionRecord } from "@/types/agent";

interface AgentSessionListProps {
  sessions: AgentSessionRecord[];
  agents: AgentDescriptor[];
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  onSelect(sessionId: string): void;
  onDelete(sessionId: string): void;
  onRetry(): void;
}

export function AgentSessionList({
  sessions, agents, loading, error, selectedId, onSelect, onDelete, onRetry,
}: AgentSessionListProps) {
  if (error) {
    return (
      <div className="px-3 py-3 text-xs text-destructive" data-testid="agent-sessions-error">
        <p role="alert" className="flex items-start gap-1.5">
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="break-words">{error}</span>
        </p>
        <Button type="button" size="xs" variant="outline" onClick={onRetry} className="mt-2">
          <RefreshCw className="size-3" /> 重试
        </Button>
      </div>
    );
  }

  if (loading && !sessions.length) {
    return (
      <p role="status" className="flex items-center gap-1.5 px-3 py-3 text-xs text-muted-foreground">
        <Spinner className="size-3.5" /> 正在读取历史对话
      </p>
    );
  }

  if (!sessions.length) {
    return <p className="px-3 py-4 text-xs text-muted-foreground">还没有历史对话。</p>;
  }

  return (
    <ul className="divide-y divide-border border-y border-border" data-testid="agent-session-list">
      {sessions.map((session) => {
        const active = session.id === selectedId;
        const agentName = agents.find((agent) => agent.id === session.agentId)?.name ?? session.agentId;
        const detail = [agentName, session.model, formatSmartTime(session.updatedAt)].filter(Boolean).join(" · ");
        const title = session.title ?? "未命名对话";

        return (
          <li key={session.id} className={`group flex items-center gap-1 pr-2 hover:bg-muted/50 ${active ? "bg-accent" : ""}`}>
            <button
              type="button"
              data-testid={`agent-session-${session.id}`}
              aria-current={active ? "true" : undefined}
              onClick={() => onSelect(session.id)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium text-foreground">{title}</span>
                <span className="block truncate text-xs text-muted-foreground">{detail}</span>
              </span>
            </button>
            <Button type="button" size="icon-xs" variant="ghost"
              title="删除对话" aria-label={`删除对话 ${title}`}
              data-testid={`agent-session-delete-${session.id}`}
              onClick={() => onDelete(session.id)}
              className="text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-destructive">
              <Trash2 className="size-3" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
