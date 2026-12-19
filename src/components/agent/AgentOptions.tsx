"use client";

import { useMemo } from "react";
import { Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Spinner } from "@/components/ui/spinner";
import type { AcpConfigOption, AgentDescriptor } from "@/types/agent";
import { agentModelOptions, type AgentDraftSession, type AgentSessionView } from "@/client/agent/controller";

const FOLLOW_AGENT = "__weibo_im_follow_agent";

function ConfigSelect({
  option,
  pending,
  value,
  defaultAllowed = false,
  label,
  onChange,
  testId,
}: {
  option: AcpConfigOption;
  pending: boolean;
  value: string | null;
  defaultAllowed?: boolean;
  label?: string;
  onChange(value: string | null): void;
  testId?: string;
}) {
  const items = useMemo(() => {
    const labels = Object.fromEntries((option.options ?? []).map(({ value, group, name }) => [
      value,
      group ? `${group} · ${name}` : name,
    ]));
    if (defaultAllowed) labels[FOLLOW_AGENT] = "跟随 Agent 默认";
    if (value && !Object.hasOwn(labels, value)) labels[value] = `${value}（当前不可用）`;
    return labels;
  }, [defaultAllowed, option.options, value]);
  const hasCurrentChoice = option.options?.some((choice) => choice.value === value);

  return (
    <Select
      size="sm"
      items={items}
      value={value ?? (defaultAllowed ? FOLLOW_AGENT : null)}
      disabled={pending}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next === FOLLOW_AGENT ? null : next);
      }}
    >
      <SelectTrigger
        data-testid={testId}
        title={label ?? option.name}
        aria-label={label ?? option.name}
        className="w-auto max-w-full min-w-0 gap-1 border-transparent bg-secondary px-1.5 text-xs"
      >
        {label && <span className="shrink-0 text-muted-foreground">{label}</span>}
        <SelectValue placeholder={option.name} className="max-w-36" />
      </SelectTrigger>
      <SelectContent>
        {defaultAllowed && <SelectItem value={FOLLOW_AGENT}>跟随 Agent 默认</SelectItem>}
        {value && !hasCurrentChoice && <SelectItem value={value} disabled>{items[value]}</SelectItem>}
        {option.options?.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>{items[choice.value]}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

interface AgentOptionsProps {
  agents: AgentDescriptor[];
  view: AgentSessionView | null;
  draft: AgentDraftSession;
  draftOptions: AcpConfigOption[] | null;
  draftOptionsLoading: boolean;
  loading: boolean;
  locked: boolean;
  onDraftChange(patch: Partial<AgentDraftSession>): void;
  onSetConfig(id: string, value: string | boolean): void;
}

export function AgentOptions({
  agents, view, draft, draftOptions, draftOptionsLoading, loading, locked, onDraftChange, onSetConfig,
}: AgentOptionsProps) {
  const options = view ? view.configOptions : draftOptions;
  const { model, effort } = agentModelOptions(options);
  const other = view ? options?.filter((option) => option !== model && option !== effort) : [];
  const activeAgentId = view?.record?.agentId;
  const activeAgentName = agents.find((agent) => agent.id === activeAgentId)?.name ?? activeAgentId ?? "ACP";
  const selectValue = (option: AcpConfigOption) => typeof option.currentValue === "string" ? option.currentValue : null;
  const setChoice = (option: AcpConfigOption, value: string | null) => {
    if (value !== null) onSetConfig(option.id, value);
  };

  return (
    <>
      {view ? (
        <span className="max-w-28 truncate px-1 text-xs text-muted-foreground">
          {activeAgentName}
        </span>
      ) : (
        <Select
          size="sm"
          items={Object.fromEntries(agents.map((agent) => [agent.id, agent.name]))}
          value={draft.agentId}
          disabled={locked || !agents.length}
          onValueChange={(next) => {
            const agent = agents.find((item) => item.id === next);
            if (agent?.available) onDraftChange({ agentId: agent.id });
          }}
        >
          <SelectTrigger
            className="w-auto max-w-32 min-w-0 border-transparent bg-secondary px-1.5 text-xs"
            aria-label="选择 Agent"
            data-testid="agent-select"
          >
            <SelectValue placeholder={loading ? "正在检查 Agent" : agents.length ? "选择 Agent" : "未安装 ACP Agent"} />
          </SelectTrigger>
          <SelectContent>
            {agents.map((agent) => (
              <SelectItem key={agent.id} value={agent.id} disabled={!agent.available} data-testid={`agent-choice-${agent.id}`}>
                <span>{agent.name}</span>
                {!agent.available && <small className="ml-1 text-muted-foreground">{agent.reasonCode === "AUTH_REQUIRED" ? "需要登录" : agent.reason ?? "不可用"}</small>}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {model && (
        <ConfigSelect
          option={model}
          pending={locked || Boolean(view?.configPending)}
          value={view ? selectValue(model) : draft.model}
          defaultAllowed={!view}
          label="模型"
          onChange={(value) => view ? setChoice(model, value) : onDraftChange({ model: value, effort: null })}
          testId={view ? "agent-model-select" : "agent-draft-model-select"}
        />
      )}
      {!view && draftOptionsLoading && (
        <span role="status" className="flex items-center gap-1 px-1 text-xs text-muted-foreground" data-testid="agent-draft-options-loading">
          <Spinner className="size-3" /> 正在读取推理强度
        </span>
      )}
      {effort && effort.options?.length ? (
        <ConfigSelect
          option={effort}
          pending={locked || Boolean(view?.configPending)}
          value={view ? selectValue(effort) : draft.effort}
          defaultAllowed={!view}
          label="推理强度"
          onChange={(value) => view ? setChoice(effort, value) : onDraftChange({ effort: value })}
          testId={view ? "agent-effort-select" : "agent-draft-effort-select"}
        />
      ) : null}
      {view && other && other.length > 0 && (
        <Dialog>
          <DialogTrigger render={<Button type="button" size="xs" variant="ghost" />}>
            <Settings2 className="size-3.5" aria-hidden /> 会话设置
          </DialogTrigger>
          <DialogContent className="max-h-[85dvh] overflow-auto">
            <DialogHeader>
              <DialogTitle>会话设置</DialogTitle>
              <DialogDescription className="text-sm">调整当前会话的运行方式。选项由 {activeAgentName} 提供。</DialogDescription>
            </DialogHeader>
            {other.map((option) => (
              <div key={option.id} className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{option.category === "mode" ? "执行模式" : option.name}</p>
                  {option.description && <p className="text-xs text-muted-foreground">{option.description}</p>}
                </div>
                {option.type === "boolean" ? (
                  <Switch
                    aria-label={option.name}
                    checked={option.currentValue === true}
                    disabled={locked || Boolean(view.configPending)}
                    onCheckedChange={(value) => onSetConfig(option.id, value)}
                  />
                ) : (
                  <ConfigSelect
                    option={option}
                    pending={locked || Boolean(view.configPending)}
                    value={selectValue(option)}
                    onChange={(value) => setChoice(option, value)}
                  />
                )}
              </div>
            ))}
          </DialogContent>
        </Dialog>
      )}
      {view?.configPending && (
        <span role="status" className="flex items-center gap-1 px-1 text-xs text-muted-foreground">
          <Spinner className="size-3" /> 正在应用设置
        </span>
      )}
    </>
  );
}
