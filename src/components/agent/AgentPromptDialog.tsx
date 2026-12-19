"use client";

import { useRef, useState } from "react";
import { ArrowUpRight, Copy } from "lucide-react";
import type { AgentConversationScope } from "@/client/agent/controller";
import { externalPromptQuestion, formatExternalPrompt } from "@/client/agent/prompt";
import { fetchAgentCli } from "@/client/agent/transport";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

interface PromptPreview {
  text: string;
  error: string | null;
  loading: boolean;
}

interface HandoffDraft {
  scope: AgentConversationScope;
  draft: string;
}

const EMPTY_PREVIEW: PromptPreview = { text: "", error: null, loading: false };

export function AgentPromptDialog({ draft, scope }: { draft: string; scope: AgentConversationScope }) {
  const [preview, setPreview] = useState(EMPTY_PREVIEW);
  const [handoff, setHandoff] = useState<HandoffDraft>({ scope, draft });
  const [feedback, setFeedback] = useState("");
  const textarea = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);

  const load = async (input: HandoffDraft) => {
    request.current?.abort();
    const loadRequest = new AbortController();
    request.current = loadRequest;
    setPreview({ ...EMPTY_PREVIEW, loading: true });
    setFeedback("");
    try {
      const endpoint = await fetchAgentCli({ signal: loadRequest.signal });
      if (request.current === loadRequest) {
        setPreview({ text: formatExternalPrompt(endpoint, input.scope, input.draft), error: null, loading: false });
      }
    } catch (error) {
      if (request.current === loadRequest && !loadRequest.signal.aborted) {
        setPreview({ text: "", error: error instanceof Error ? error.message : "无法读取本机 CLI", loading: false });
      }
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(preview.text);
      setFeedback("已复制，可粘贴到你的 Agent。");
    } catch {
      textarea.current?.focus();
      textarea.current?.select();
      setFeedback("已选中指令，按 Ctrl+C 或 ⌘C 复制。");
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) {
          const input = { scope, draft };
          setHandoff(input);
          void load(input);
        } else {
          request.current?.abort();
          request.current = null;
        }
      }}
    >
      <DialogTrigger render={<Button type="button" size="xs" variant="ghost" className="text-muted-foreground" />}
        data-testid="agent-copy-prompt">
        用自己的 Agent <ArrowUpRight className="size-3" aria-hidden />
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto" data-testid="agent-prompt-dialog">
        <DialogHeader>
          <DialogTitle>用自己的 Agent</DialogTitle>
          <DialogDescription className="text-sm">
            复制下方指令，粘贴到这台电脑上能执行命令的 Agent，例如终端里的 Codex。使用时保持 Weibo IM 打开。
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border border-border bg-card px-3 py-2 text-sm">
          <dt className="text-muted-foreground">引用的聊天</dt>
          <dd className="break-words" data-testid="agent-handoff-scope">
            {handoff.scope.map(({ key, name }) => name ?? key).join("、") || "未添加"}
          </dd>
          <dt className="text-muted-foreground">问题</dt>
          <dd className="line-clamp-3 break-words" data-testid="agent-handoff-question">
            {externalPromptQuestion(handoff.scope, handoff.draft)}
          </dd>
        </dl>
        {preview.loading && (
          <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-4" /> 正在读取本机 CLI
          </span>
        )}
        {preview.error && <p role="alert" className="text-sm text-destructive">{preview.error}</p>}
        {preview.text && (
          <textarea
            ref={textarea}
            readOnly
            rows={10}
            value={preview.text}
            aria-label="给 Agent 的中文指令"
            data-testid="agent-prompt-text"
            className="w-full resize-y rounded-md border border-border bg-muted px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground"
          />
        )}
        <DialogFooter className="items-center justify-end">
          <span aria-live="polite" className="mr-auto text-xs text-muted-foreground">{feedback}</span>
          {preview.error ? (
            <Button type="button" size="sm" onClick={() => void load(handoff)}>重试</Button>
          ) : (
            <Button type="button" size="sm" disabled={!preview.text} onClick={() => void copy()}
              data-testid="agent-prompt-confirm-copy">
              <Copy className="size-3.5" /> 复制指令
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
