"use client";

import type { WeiboContact } from "@/types/im";

import { useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  AlertCircle, Bot, History, PanelRightClose, PanelRightOpen, Plus, RefreshCw, ShieldAlert,
} from "lucide-react";
import { useAgentController } from "@/client/agent/useAgentController";
import { AgentComposer } from "@/components/agent/AgentComposer";
import type { OpenAgentMessage } from "@/components/agent/AgentMarkdown";
import { AgentOptions } from "@/components/agent/AgentOptions";
import { AgentPromptDialog } from "@/components/agent/AgentPromptDialog";
import { AgentSessionList } from "@/components/agent/AgentSessionList";
import { AgentSettingsDialog } from "@/components/agent/AgentSettingsDialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { AgentPermissionRequest, AgentSessionView } from "@/client/agent/controller";
import type { ConversationKey } from "@/types/api";

// Keep the Markdown renderer off the initial IM route until a transcript opens.
const AgentTranscript = dynamic(
  () => import("@/components/agent/AgentTranscript").then((module) => module.AgentTranscript),
  { loading: () => <div className="min-h-0 flex-1" /> }
);

interface AgentPanelProps {
  contacts: WeiboContact[];
  open: boolean;
  onToggle: () => void;
  conversationKey: ConversationKey | null;
  conversationName: string | null;
  onOpenMessage?: OpenAgentMessage;
}

function AgentSessionStatus({ view, reconnect }: { view: AgentSessionView; reconnect: () => void }) {
  if (view.phase === "connecting" || view.phase === "reconnecting") {
    return <p role="status" className="flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-xs text-muted-foreground">
      <Spinner className="size-3" /> {view.phase === "connecting" ? "正在连接 Agent" : "正在重新连接 Agent"}
    </p>;
  }
  if (view.phase !== "disconnected") return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-1.5">
      <p role="status" data-testid="agent-disconnected" className="min-w-0 flex-1 break-words text-xs text-destructive">
        {view.error ?? "Agent 连接已断开"}
      </p>
      <Button type="button" variant="outline" size="xs" onClick={reconnect} data-testid="agent-reconnect">
        <RefreshCw className="size-3" /> 重新连接
      </Button>
    </div>
  );
}

const QUICK_PROMPTS = [
  { label: "总结聊天", prompt: "群里最近讨论了哪些核心议题？梳理各方的主要观点，并附上关键发言。" },
  { label: "提取待办", prompt: "这段聊天有哪些待办？列出事项、负责人和截止时间。" },
  { label: "查找消息", prompt: "帮我找这段聊天里关于「」的消息。" },
];

function EmptyAgentPanel({
  scoped,
  creating,
  onPrompt,
}: {
  scoped: boolean;
  creating: boolean;
  onPrompt(prompt: string): void;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-[min(9vh,4rem)] pb-4">
      <div className="mx-auto max-w-84 space-y-3">
        <div className="flex size-9 items-center justify-center rounded-xl bg-accent text-primary">
          <Bot className="size-5" aria-hidden />
        </div>
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {scoped ? "想了解这段聊天的什么？" : "想查看哪些私信？"}
          </h2>
          {!scoped && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">选中一段聊天，或直接说出你想查看的范围。</p>}
        </div>
        {scoped && (
          <div className="flex flex-wrap gap-1.5">
            {QUICK_PROMPTS.map(({ label, prompt }) => (
              <Button key={label} type="button" variant="outline" size="xs" disabled={creating} onClick={() => onPrompt(prompt)}>{label}</Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PermissionRequests({
  requests,
  error,
  onResolve,
}: {
  requests: AgentPermissionRequest[];
  error: string | null;
  onResolve(requestId: string, optionId: string | null): Promise<void>;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const resolve = async (requestId: string, optionId: string | null) => {
    setPending(requestId);
    try {
      await onResolve(requestId, optionId);
    } finally {
      setPending(null);
    }
  };
  if (!requests.length) return null;
  return (
    <div className="max-h-[30%] shrink-0 space-y-1 overflow-auto px-3 py-2">
      {requests.map((request) => (
        <div key={request.requestId} className="rounded-lg border border-border bg-card p-2"
          role="group" aria-label="Agent 权限请求" data-testid="agent-permission-request">
          <p className="flex items-start gap-1.5 text-xs font-medium">
            <ShieldAlert className="size-3.5 shrink-0 text-warning" /> {request.title}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {request.options.map((option) => (
              <Button key={option.id} type="button" size="xs" variant="outline" disabled={pending !== null}
                onClick={() => void resolve(request.requestId, option.id)}>{option.label}</Button>
            ))}
            <Button type="button" size="xs" variant="ghost" disabled={pending !== null}
              onClick={() => void resolve(request.requestId, null)}>取消请求</Button>
          </div>
        </div>
      ))}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

export function AgentPanel({ contacts, open, onToggle, conversationKey, conversationName, onOpenMessage }: AgentPanelProps) {
  const { controller, snapshot } = useAgentController({ conversationKey, conversationName, enabled: open });
  const [historyOpen, setHistoryOpen] = useState(false);
  const [allHistory, setAllHistory] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  if (!open) {
    return (
      <div data-agent-surface="" className="flex w-10 shrink-0 flex-col items-center border-l border-border bg-secondary py-2">
        <Button type="button" size="icon-sm" variant="ghost" onClick={onToggle}
          data-testid="agent-panel-toggle" title="展开 Agent 面板" aria-label="展开 Agent 面板">
          <PanelRightOpen className="size-4" />
        </Button>
      </div>
    );
  }

  const current = conversationKey ? [{ key: conversationKey, name: conversationName }] : [];
  const scope = controller.composerScope(current);
  const view = snapshot.composing ? null : snapshot.view;
  const draft = view ? view.draft : snapshot.newDraft;
  const selectedAgent = snapshot.agents.find((agent) => agent.id === snapshot.draftSession.agentId);
  const draftConfigUnavailable = !view && controller.draftConfigUnavailable();
  const draftOptionsLoading = !view && snapshot.draftModelOptions?.state === "loading";
  const waitingForPinnedEffort = draftOptionsLoading && snapshot.draftSession.effort !== null;
  const canSend = view ? view.phase !== "unavailable" && !view.configPending
    : Boolean(selectedAgent?.available) && !draftConfigUnavailable && !waitingForPinnedEffort;
  const running = Boolean(view?.busy || view?.sending);
  const error = view?.sendError ?? view?.configError ?? snapshot.createError ?? snapshot.agentsError;
  const shownSessions = allHistory
    ? snapshot.sessions
    : snapshot.sessions.filter((session) => session.conversationKey === conversationKey);

  const newConversation = () => {
    setHistoryOpen(false);
    controller.openComposer();
    requestAnimationFrame(() => input.current?.focus());
  };

  return (
    <aside data-testid="agent-panel" data-agent-surface="" data-agent-phase={view?.phase}
      className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-card px-3 py-2">
        <h1 className="mr-auto whitespace-nowrap text-sm font-semibold">问 Agent</h1>
        <div className="flex items-center gap-0.5">
          <Button type="button" size="icon-xs" variant="ghost" onClick={() => {
            setHistoryOpen(!historyOpen);
            if (!historyOpen) void controller.refreshSessions();
          }} aria-label="Agent 历史" title="Agent 历史" aria-expanded={historyOpen}
            data-testid="agent-history-toggle">
            <History className="size-3.5" />
          </Button>
          <Button type="button" size="icon-xs" variant="ghost" onClick={newConversation}
            aria-label="新建 Agent 对话" title="新建 Agent 对话" data-testid="agent-new-session">
            <Plus className="size-3.5" />
          </Button>
          <AgentSettingsDialog agents={snapshot.agents} onChanged={() => void controller.refreshAgents(true)} />
          <Button type="button" size="icon-xs" variant="ghost" onClick={onToggle}
            aria-label="收起 Agent 面板" title="收起 Agent 面板" data-testid="agent-panel-toggle">
            <PanelRightClose className="size-3.5" />
          </Button>
        </div>
      </header>
      {historyOpen ? (
        <section className="min-h-0 flex-1 overflow-y-auto" data-testid="agent-history">
          <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2">
            <h2 className="text-xs font-semibold">历史对话</h2>
            <div className="flex items-center gap-1">
              <Button type="button" size="xs" variant={allHistory ? "ghost" : "secondary"}
                aria-pressed={!allHistory} onClick={() => setAllHistory(false)}>当前会话</Button>
              <Button type="button" size="xs" variant={allHistory ? "secondary" : "ghost"}
                aria-pressed={allHistory} onClick={() => setAllHistory(true)}>全部</Button>
            </div>
          </div>
          <AgentSessionList sessions={shownSessions} agents={snapshot.agents}
            loading={snapshot.sessionsLoading} error={snapshot.sessionsError} selectedId={snapshot.selectedId}
            onRetry={() => void controller.refreshSessions()} onDelete={(id) => void controller.deleteSession(id)}
            onSelect={(id) => {
              setHistoryOpen(false);
              controller.selectSession(id);
            }}
          />
        </section>
      ) : view ? (
        <>
          <AgentSessionStatus view={view} reconnect={controller.reconnect} />
          {view.phase === "unavailable" ? (
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              <p className="flex items-start gap-1.5 text-xs text-destructive" role="alert" data-testid="agent-disconnected">
                <AlertCircle className="size-3.5 shrink-0" /> {view.error ?? "无法加载这段对话"}
              </p>
              <Button type="button" variant="outline" size="xs" className="mt-2" onClick={newConversation}>
                新建对话
              </Button>
            </div>
          ) : (
            <AgentTranscript key={view.sessionId} entries={view.entries} busy={view.busy}
              replaying={view.replaying} replayProgress={view.replayProgress} onOpenMessage={onOpenMessage}
              emptyHint="开始提问，或打开历史对话。" />
          )}
        </>
      ) : (
        <EmptyAgentPanel scoped={scope.length > 0} creating={snapshot.creating} onPrompt={(prompt) => {
          controller.updateDraft(prompt);
          input.current?.focus();
          const insertion = prompt.indexOf("」");
          if (insertion >= 0) requestAnimationFrame(() => input.current?.setSelectionRange(insertion, insertion));
        }} />
      )}
      {view && <PermissionRequests requests={view.permissions} error={view.permissionError} onResolve={controller.resolvePermission} />}
      {!historyOpen && (
        <AgentComposer
          draft={draft}
          inputRef={input}
          contacts={contacts}
          references={scope}
          onReferencesChange={controller.setDraftScope}
          canSend={canSend && !snapshot.creating}
          creating={snapshot.creating}
          running={running}
          sendError={draftConfigUnavailable ? "所选模型或推理强度已不可用。请重新选择或恢复默认。" :
            error ?? (!view && !snapshot.agentsLoading && !selectedAgent?.available ? selectedAgent?.reason ?? null : null)}
          onDraftChange={controller.updateDraft}
          onSend={() => void controller.submitDraft()}
          onCancel={() => void controller.cancel()}
          externalAction={<AgentPromptDialog scope={scope} draft={draft} />}
          options={(
            <>
              <AgentOptions agents={snapshot.agents} view={view} draft={snapshot.draftSession}
                draftOptions={controller.optionsForDraft()}
                draftOptionsLoading={draftOptionsLoading}
                loading={snapshot.agentsLoading} locked={snapshot.creating || running}
                onDraftChange={controller.updateDraftSession}
                onSetConfig={(id, value) => void controller.setConfig(id, value)} />
              {draftConfigUnavailable && (
                <Button type="button" size="xs" variant="outline" disabled={snapshot.creating}
                  onClick={controller.resetDraftConfig} data-testid="agent-reset-draft-config">
                  恢复 Agent 默认
                </Button>
              )}
            </>
          )}
        />
      )}
    </aside>
  );
}
