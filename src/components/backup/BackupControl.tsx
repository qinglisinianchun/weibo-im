"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { BackupStatus } from "@/server/backup/jobs";
import { backupRequest } from "./api";
import { HistoryDialog } from "./HistoryDialog";

export function BackupControl({ account }: { account: string }) {
  const [mode, setMode] = useState<"export" | "import" | "history" | null>(null);
  const [password, setPassword] = useState("");
  const [fill, setFill] = useState(false);
  const [file, setFile] = useState<File>();
  const [job, setJob] = useState<BackupStatus>();
  const [note, setNote] = useState("");
  const [requestError, setRequestError] = useState("");
  const [pending, setPending] = useState(false);
  const active = useRef<{ abort: AbortController; id?: string } | null>(null);
  function stop() {
    const operation = active.current;
    active.current = null;
    operation?.abort.abort();
    if (operation?.id) void backupRequest(account, { action: "cancel", id: operation.id }).catch(() => {});
  }
  useEffect(
    () => () => {
      const operation = active.current;
      operation?.abort.abort();
      if (operation?.id) void backupRequest(account, { action: "cancel", id: operation.id }).catch(() => {});
    },
    [account],
  );
  function close() {
    if (job?.phase === "committing") return;
    stop();
    setMode(null);
    setJob(undefined);
    setNote("");
    setRequestError("");
    setPassword("");
    setFill(false);
    setFile(undefined);
    setPending(false);
  }
  async function begin() {
    if (pending) return;
    stop();
    const op: NonNullable<typeof active.current> = { abort: new AbortController() };
    active.current = op;
    setNote("");
    setPending(true);
    setJob(undefined);
    const request = (data: object) => backupRequest<BackupStatus>(account, data, op.abort.signal);
    try {
      // Receive the job ID even if the dialog closes while the start request is in flight.
      let s = await backupRequest<BackupStatus>(
        account,
        mode === "export" ? { action: "export", password, fill } : { action: "import" },
      );
      op.id = s.id;
      if (op.abort.signal.aborted) {
        await backupRequest(account, { action: "cancel", id: s.id });
        return;
      }
      setJob(s);
      if (mode === "import" && file) {
        const chunk = 4 * 1024 * 1024;
        for (let offset = 0; offset < file.size; offset += chunk) {
          const res = await fetch("/api/backup", {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "X-Backup-Account": account,
              "X-Backup-Job": s.id,
              "X-Backup-Offset": String(offset),
            },
            body: file.slice(offset, offset + chunk),
            signal: op.abort.signal,
          });
          const next = await res.json();
          if (!res.ok) throw new Error(next.error || "上传失败");
          setNote(`已读取 ${Math.round((next.offset / file.size) * 100)}%`);
        }
        s = await request({ action: "preview", id: s.id, password, size: file.size });
      }
      setPassword("");
      setNote("");
      let pollDelay = 500;
      while (s.phase === "validating" || s.phase === "exporting") {
        setJob(s);
        await new Promise((resolve) => setTimeout(resolve, pollDelay));
        if (op.abort.signal.aborted) return;
        try {
          s = await request({ action: "status", id: s.id });
        } catch (error) {
          if (op.abort.signal.aborted) return;
          if (!(error instanceof TypeError)) throw error;
          // The service owns the running job. Losing a status response must not
          // cancel it or start another export. Reconnect using the same job ID.
          setNote("正在重新连接本地服务，确认任务结果…");
          pollDelay = Math.min(pollDelay * 2, 4000);
          continue;
        }
        if (op.abort.signal.aborted) return;
        setNote("");
        pollDelay = 500;
      }
      setJob(s);
    } catch (e) {
      if (!op.abort.signal.aborted) {
        setRequestError(e instanceof Error ? e.message : "操作失败");
        stop();
      }
    } finally {
      if (!op.abort.signal.aborted || active.current === null) setPending(false);
    }
  }
  async function apply() {
    if (!job || pending) return;
    setJob({ ...job, phase: "committing", label: "正在合并" });
    setPending(true);
    try {
      setJob(await backupRequest<BackupStatus>(account, { action: "commit", id: job.id }));
    } catch (e) {
      setRequestError(e instanceof Error ? e.message : "导入失败");
      setJob(undefined);
    } finally {
      setPending(false);
    }
  }
  const backup = job?.backup;
  const losses = backup?.losses;
  const failure = requestError || (job?.phase === "error" ? job.label : "");
  return (
    <section className="space-y-2 rounded-xl border bg-background p-3.5">
      <h3 className="text-sm font-semibold">聊天记录</h3>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setMode("export")}>
          导出备份
        </Button>
        <Button size="sm" variant="outline" onClick={() => setMode("import")}>
          导入备份
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setMode("history")}>
          本地历史
        </Button>
      </div>
      {mode === "history" && <HistoryDialog account={account} close={close} />}
      {(mode === "export" || mode === "import") && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <DialogContent className="max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{mode === "export" ? "导出聊天备份" : "导入聊天备份"}</DialogTitle>
              <DialogDescription>
                当前账号 {account.slice(4)} ·{" "}
                {mode === "export" ? "ZIP 文件将保存到下载文件夹。" : "选择同账号的 ZIP 文件，预览后合并。"}
              </DialogDescription>
            </DialogHeader>
            {!pending && !failure && job?.phase !== "done" && job?.phase !== "preview" && (
              <>
                {mode === "import" && (
                  <Input
                    type="file"
                    accept=".zip,application/zip"
                    aria-label="备份文件"
                    onChange={(e) => setFile(e.target.files?.[0])}
                  />
                )}
                <label className="space-y-1 text-sm">
                  {mode === "export" ? "设置压缩包密码（可选）" : "压缩包密码（如有）"}
                  <Input
                    type="password"
                    autoComplete="off"
                    maxLength={1024}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
                {mode === "export" && (
                  <>
                    <p className="text-xs text-muted-foreground">
                      留空将生成未加密的备份。设置后请妥善保存密码，遗忘密码将无法打开备份。
                    </p>
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={fill} onChange={(e) => setFill(e.target.checked)} />
                      在线补齐缺失媒体
                    </label>
                  </>
                )}
                <Button disabled={mode === "import" && !file} onClick={() => void begin()}>
                  {mode === "import" ? "校验并预览" : "开始导出"}
                </Button>
              </>
            )}
            {failure && (
              <div role="alert" className="space-y-2 rounded border border-destructive/40 p-3 text-sm">
                <p className="font-semibold">
                  {requestError
                    ? mode === "export"
                      ? "无法确认导出结果，请检查下载文件夹"
                      : "无法确认导入结果"
                    : mode === "export"
                      ? "导出失败，未生成备份文件"
                      : "导入失败"}
                </p>
                <p>{failure}</p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    stop();
                    setRequestError("");
                    setJob(undefined);
                    setNote("");
                    setFile(undefined);
                  }}
                >
                  返回重试
                </Button>
              </div>
            )}
            <div role="status" className="space-y-1 text-sm">
              {!failure && (job?.label || pending) && <p>{job?.label || "正在准备备份任务…"}</p>}
              {!failure && note && <p>{note}</p>}
              {job?.filename && <p className="break-all">{job.filename}</p>}
              {backup && (
                <>
                  <p>
                    {backup.threads} 个会话 · {backup.count} 条消息 · 协议 v{backup.version}
                  </p>
                  {mode === "import" && (
                    <p>
                      来源 {backup.source.platform} · 客户端 {backup.source.version} ·{" "}
                      {new Date(backup.exportedAt).toLocaleDateString()}
                    </p>
                  )}
                  {backup.period?.first != null && backup.period.last != null && (
                    <p>
                      {new Date(backup.period.first * 1000).toLocaleDateString()} 至{" "}
                      {new Date(backup.period.last * 1000).toLocaleDateString()}
                    </p>
                  )}
                  <p>
                    原件 {backup.coverage.original} · 仅缩略图 {backup.coverage.thumbnail} · 缺失{" "}
                    {backup.coverage.missing}
                  </p>
                  {losses && Object.values(losses).some(Boolean) && (
                    <div className="space-y-1 rounded border p-2" role="status">
                      <p>
                        跳过 {losses.threads} 个会话、{losses.skipped} 条消息 · 会话资料不全 {losses.metadata}{" "}
                        个
                      </p>
                      <p>
                        核心信息不全 {losses.core} 条 · 预览降级 {losses.preview} 条
                      </p>
                      <p>
                        未下载 {losses.offline} · 补齐失败 {losses.unavailable} · 无法读取 {losses.unreadable}{" "}
                        · 超限 {losses.oversize}
                      </p>
                      {!!(losses.offline || losses.unavailable || losses.unreadable || losses.thumbnail) && (
                        <p>可在原电脑检查文件权限和网络，选择「在线补齐缺失媒体」重新导出。</p>
                      )}
                      {!!(losses.skipped || losses.threads || losses.core || losses.oversize) && (
                        <p>请保留原电脑上的记录和超限文件，核对后再换机。</p>
                      )}
                    </div>
                  )}
                </>
              )}
              {job?.summary && (
                <>
                  <p>
                    新增 {job.summary.added} · 补充 {job.summary.updated} · 重复 {job.summary.unchanged} ·
                    冲突 {job.summary.conflicts}
                  </p>
                  {job.summary.examples.map((ex) => (
                    <p key={ex}>{ex}</p>
                  ))}
                  {!!job.summary.conflicts && <p>冲突消息保留本机内容，仅合并其余消息。</p>}
                </>
              )}
            </div>
            {job?.phase === "preview" && (
              <Button disabled={pending} onClick={() => void apply()}>
                {job.summary?.conflicts ? "跳过冲突并合并" : "确认合并"}
              </Button>
            )}
            <Button variant="outline" disabled={job?.phase === "committing"} onClick={close}>
              {pending || job?.phase === "preview" ? "取消" : "关闭"}
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
