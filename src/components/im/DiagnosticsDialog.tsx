"use client";

import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isDesktopApp } from "@/client/desktop/login";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";

function DiagnosticActions({ summary }: { summary: string }) {
  const preview = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(summary);
      setStatus("已复制诊断信息");
    } catch {
      preview.current?.focus();
      preview.current?.select();
      setStatus("请按 ⌘C 或 Ctrl+C 手动复制已选中的文字。");
    }
  }

  async function reveal() {
    setPending(true);
    setStatus("");
    try {
      await invoke("reveal_desktop_log");
      setStatus("已在文件管理器中显示 desktop.log");
    } catch (error) {
      setStatus(error === "missing" ? "未找到本次启动日志。仍可使用摘要反馈问题。" : "无法显示日志文件。可以重试，或直接使用摘要反馈问题。");
    } finally {
      setPending(false);
    }
  }

  return <>
    <textarea aria-label="诊断摘要" ref={preview} value={summary} readOnly rows={6}
      className="w-full resize-none select-text rounded-md border border-border bg-muted p-2 font-mono text-xs" />
    {isDesktopApp() && <p className="text-xs text-muted-foreground">
      维护者需要日志时，请先在本机检查，只分享故障时间附近的片段。原始日志可能包含路径或私人信息。
    </p>}
    <p role="status" className="empty:hidden text-xs text-muted-foreground">{status}</p>
    <DialogFooter>
      {isDesktopApp() && <Button type="button" size="sm" variant="outline" disabled={pending} onClick={reveal}>
        {pending ? "正在定位…" : "显示日志文件"}
      </Button>}
      <Button type="button" size="sm" onClick={copy}>复制诊断信息</Button>
    </DialogFooter>
  </>;
}

export function DiagnosticsDialog({ summary }: { summary: string }) {
  return <Dialog>
    <DialogTrigger render={<Button type="button" size="sm" variant="ghost" />}>诊断信息</DialogTrigger>
    <DialogContent className="max-h-[85dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>诊断信息</DialogTitle>
        <DialogDescription>「反馈问题」会自动填入以下摘要，也可以复制到群聊。</DialogDescription>
      </DialogHeader>
      <DiagnosticActions summary={summary} />
    </DialogContent>
  </Dialog>;
}
