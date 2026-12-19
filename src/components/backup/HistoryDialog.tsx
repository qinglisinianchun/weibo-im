"use client";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { HistoryPage } from "@/server/backup/history";
import { OfflineFiles } from "./OfflineFiles";
import { backupRequest } from "./api";

export function HistoryDialog({
  account,
  close,
  initial,
}: {
  account: string;
  close(): void;
  initial?: { key: string; id: string };
}) {
  const [threads, setThreads] = useState<{ key: string; name: string }[]>([]);
  const [thread, setThread] = useState(initial?.key || "");
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState(initial?.id || "");
  const [offset, setOffset] = useState("0");
  const [page, setPage] = useState<HistoryPage>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    void backupRequest<typeof threads>(account, { action: "threads" }, abort.signal)
      .then(setThreads)
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [account]);
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      setError("");
      setPage(undefined);
      void backupRequest<HistoryPage>(
        account,
        {
          action: "history",
          thread: thread || null,
          query: query.trim(),
          target: target || null,
          before: offset,
        },
        abort.signal,
      )
        .then(setPage)
        .catch((e) => {
          if (!abort.signal.aborted) setError(e.message);
        });
    }, 100);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [account, thread, target, query, offset]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>本地历史</DialogTitle>
          <DialogDescription>浏览和搜索已导入的会话。</DialogDescription>
        </DialogHeader>
        <select
          aria-label="历史会话"
          className="w-full rounded border p-2"
          value={thread}
          onChange={(e) => {
            setThread(e.target.value);
            setTarget("");
            setOffset("0");
          }}
        >
          <option value="">所有已导入会话</option>
          {threads.map((t) => (
            <option key={t.key} value={t.key}>
              {t.name}
            </option>
          ))}
        </select>
        <Input
          aria-label="搜索本地消息"
          placeholder="搜索消息内容"
          maxLength={200}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setTarget("");
            setOffset("0");
          }}
        />
        {target && (
          <Button
            variant="outline"
            onClick={() => {
              setTarget("");
              setOffset("0");
            }}
          >
            返回最新消息
          </Button>
        )}
        {error && <p role="alert">{error}</p>}
        {page && !page.items.length && <p className="text-sm text-muted-foreground">没有匹配的本地消息</p>}
        {page?.items.map((m) => (
          <article key={m.key + "/" + m.id} className="rounded border p-3 text-sm">
            <header className="text-xs text-muted-foreground">
              {threads.find((t) => t.key === m.key)?.name || m.key} · {m.sender} ·{" "}
              {new Date(m.time * 1000).toLocaleString()}
              {m.recalled && " · 已撤回"}
              {m.summaryOnly && " · 仅摘要"}
            </header>
            {m.quoteText && (
              <blockquote className="mt-1 border-l-2 pl-2 whitespace-pre-wrap text-muted-foreground">
                {m.quoteText}
              </blockquote>
            )}
            <p className="mt-1 whitespace-pre-wrap break-words">{m.text}</p>
            {m.links.map((link, index) => (
              <a
                key={index}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-1 block break-all text-primary underline"
              >
                {link.title ? link.title + " · " : ""}
                {link.url}
              </a>
            ))}
            {!!m.attachments.length && <OfflineFiles files={m.attachments} />}
            {m.quote && (
              <Button
                size="sm"
                variant="link"
                onClick={() => {
                  setThread(m.key);
                  setQuery("");
                  setTarget(m.quote!);
                  setOffset("0");
                }}
              >
                定位引用原消息
              </Button>
            )}
            {query && (
              <Button
                size="sm"
                variant="link"
                onClick={() => {
                  setThread(m.key);
                  setQuery("");
                  setTarget(m.id);
                  setOffset("0");
                }}
              >
                查看上下文
              </Button>
            )}
          </article>
        ))}
        <div className="flex gap-2">
          {Number(offset) > 0 && (
            <Button variant="outline" onClick={() => setOffset(String(Math.max(0, Number(offset) - 50)))}>
              上一页
            </Button>
          )}
          {page?.next && (
            <Button variant="outline" onClick={() => setOffset(page.next!)}>
              更早消息
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
