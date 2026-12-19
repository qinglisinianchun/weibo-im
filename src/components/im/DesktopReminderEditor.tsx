"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter, DialogTrigger } from "@/components/ui/dialog";
import type { DesktopGroupReminder } from "@/types/im";
import { MemberPicker } from "./MemberPicker";

type Props = {
  accountId: string; id: string; name: string; reminder: DesktopGroupReminder;
  onSaveDesktop: (accountId: string, id: string, rule: DesktopGroupReminder) => void;
  close: () => void; accountSettings: ReactNode;
};

export function DesktopReminderEditor({ accountId, id, reminder, onSaveDesktop, close, accountSettings }: Props) {
  const [rule, setRule] = useState(reminder);
  const [picking, setPicking] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const change = (patch: Partial<DesktopGroupReminder>) => setRule(r => ({ ...r, ...patch }));
  const word = input.trim();
  const keywords = word && !rule.keywords.some(k => k.toLowerCase() === word.toLowerCase()) ? [...rule.keywords, word] : rule.keywords;
  const addKeyword = () => { change({ keywords }); setInput(""); };

  function save() {
    try {
      onSaveDesktop(accountId, id, { ...rule, keywords });
      close();
    } catch { setError("未能保存，请重新打开群通知后再试。"); }
  }
  return <section aria-label="这台设备上的群通知" className="space-y-4">
    <h3 className="font-medium">这台设备上的群通知</h3>
    <div className="min-h-0 space-y-4 overflow-y-auto">
      <fieldset className="divide-y rounded-lg border">
        <legend className="sr-only">通知方式</legend>
        {([[false, "全部通知"], [true, "静音普通消息"]] as const).map(([mute, label]) =>
          <label key={label} className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm">
            <input type="radio" name="desktop-group-mode" checked={rule.enabled === mute} onChange={() => change({ enabled: mute })} />{label}
          </label>)}
      </fieldset>
      {rule.enabled && <fieldset className="space-y-4">
        <legend className="mb-1 text-sm font-semibold">仍然提醒我</legend>
        <p className="text-xs text-muted-foreground">留空即可将本群完全静音。</p>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0"><p className="text-sm font-medium">指定成员发言</p>
            <p className="mt-1 break-words text-xs text-muted-foreground">{rule.members.map(m => m.name).join("、") || "未选择成员"}</p></div>
          <Dialog open={picking} onOpenChange={setPicking}>
            <DialogTrigger render={<Button size="sm" variant="outline" />}>选择成员</DialogTrigger>
            {picking && <MemberPicker accountId={accountId} id={id} initial={rule.members}
              cancel={() => setPicking(false)} apply={members => { change({ members }); setPicking(false); }} />}
          </Dialog>
        </div>
        <div className="space-y-2">
          <label htmlFor="local-reminder-keyword" className="text-sm font-medium">提醒关键词</label>
          <div className="flex gap-2"><input id="local-reminder-keyword" className="min-w-0 flex-1 rounded-md border px-2 py-1 text-sm"
            value={input} placeholder="输入关键词，按回车添加" onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); addKeyword(); } }} />
            <Button size="sm" variant="outline" disabled={!word} onClick={addKeyword}>添加</Button></div>
          {!!rule.keywords.length && <div className="flex flex-wrap gap-1">{rule.keywords.map(k =>
            <Button key={k} size="xs" variant="secondary" aria-label={"移除关键词 " + k}
              onClick={() => change({ keywords: rule.keywords.filter(w => w !== k) })}>{k} ×</Button>)}</div>}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          {([["mentions", "@我的消息"], ["redPackets", "红包通知"], ["airborne", "空降通知"]] as const).map(([key, label]) =>
            <label key={key} className="flex items-center gap-1.5"><input type="checkbox" checked={rule[key]} onChange={e => change({ [key]: e.target.checked })} />{label}</label>)}
        </div>
      </fieldset>}
      <div className="border-t pt-2">{accountSettings}</div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
    <DialogFooter><Button variant="outline" onClick={close}>取消</Button><Button onClick={save}>保存</Button></DialogFooter>
  </section>;
}
