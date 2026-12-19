"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import type { ReminderMember } from "@/types/im";
import { WeiboAvatar } from "./WeiboAvatar";

type Member = ReminderMember & { avatar?: string };

export function MemberPicker({ accountId, id, initial, apply, cancel }: {
  accountId: string; id: string; initial: ReminderMember[]; cancel: () => void; apply: (members: ReminderMember[]) => void;
}) {
  const [selected, change] = useState(initial);
  const [roster, setRoster] = useState<Member[]>([]);
  const [status, setStatus] = useState("正在读取群成员…");
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(40);
  useEffect(() => {
    const request = new AbortController();
    async function load() {
      setFailed(false);
      setStatus("正在读取群成员…");
      try {
        const response = await fetch("/api/weibo/group-members?" + new URLSearchParams({ accountId, id }), { signal: request.signal });
        const data = await response.json();
        if (!response.ok || data.accountId !== accountId || data.id !== id || !Array.isArray(data.members)) throw new Error();
        if (request.signal.aborted) return;
        setRoster(data.members);
        setStatus(data.truncated ? "微博仅返回了部分群成员。" : "");
      } catch {
        if (request.signal.aborted) return;
        setStatus("暂时无法读取群成员，可以重试。");
        setFailed(true);
      }
    }
    void load();
    return () => request.abort();
  }, [accountId, id, retry]);

  const query = search.trim().toLowerCase();
  const visible = roster.filter(m => m.name.toLowerCase().includes(query));
  const remove = (id: string) => change(selected.filter(m => m.id !== id));
  return <DialogContent className="max-h-[85dvh]">
    <div><DialogTitle>选择成员</DialogTitle><DialogDescription className="text-sm">这些成员发言时提醒我</DialogDescription></div>
    <div className="min-h-0 space-y-3 overflow-y-auto">
    <span className="text-sm font-medium">已选 {selected.length} 人</span>
    {selected.length > 0 && <div className="flex flex-wrap gap-1">{selected.map(m =>
      <Button key={m.id} size="xs" variant="secondary" aria-label={"移除成员 " + m.name}
        onClick={() => remove(m.id)}>{m.name} ×</Button>)}</div>}
    <input aria-label="搜索群成员" placeholder="搜索群成员昵称" className="w-full rounded-md border px-2 py-1.5 text-sm"
      value={search} onChange={e => { setSearch(e.target.value); setLimit(40); }} />
    <div className="space-y-0.5">
      {visible.slice(0, limit).map(m => {
        const checked = selected.some(s => s.id === m.id);
        return <label key={m.id} className="flex items-center gap-2 rounded px-1 py-1 hover:bg-muted">
          <input type="checkbox" checked={checked} onChange={() => checked ? remove(m.id) : change([...selected, { id: m.id, name: m.name }])} />
          <WeiboAvatar src={m.avatar || ""} name={m.name} size="xs" />{m.name}
        </label>;
      })}
      {visible.length > limit && <Button size="sm" variant="link" onClick={() => setLimit(limit + 40)}>显示更多成员</Button>}
    </div>
    {(status || !visible.length) && <p role="status" className="text-xs text-muted-foreground">{status || "没有匹配的群成员"}
      {failed && <Button size="xs" variant="link" onClick={() => setRetry(retry + 1)}>重试</Button>}</p>}
    </div>
    <DialogFooter><Button variant="outline" onClick={cancel}>取消</Button><Button onClick={() => apply(selected)}>完成</Button></DialogFooter>
  </DialogContent>;
}
