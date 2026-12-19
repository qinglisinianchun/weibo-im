"use client";

import { useEffect, useImperativeHandle, useRef, useState, type ComponentProps, type Ref } from "react";
import { Settings } from "lucide-react";
import { Tabs } from "@base-ui/react/tabs";
import { createPortal } from "react-dom";
import { GroupNotificationSettings } from "./GroupNotificationSettings";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { emptyBannerFilter, type BannerExample, type BannerFilter } from "@/domain/im/banner-filter";

export interface GroupSettingsActions { toggleBanner: (choice: BannerExample) => void }
type Props = Omit<ComponentProps<typeof GroupNotificationSettings>, "close"> & {
  ref?: Ref<GroupSettingsActions>; filter?: BannerFilter;
  fromRow?: { button: HTMLButtonElement; close: () => void };
  onFilterSaved: (accountId: string, id: string, filter: BannerFilter) => void;
};

export function GroupSettings({ ref, filter = emptyBannerFilter, onFilterSaved, fromRow, ...notifications }: Props) {
  const { accountId, id, name: groupName } = notifications;
  const [open, setOpen] = useState(!!fromRow);
  function changeOpen(value: boolean) {
    setOpen(value);
    setError("");
    if (!value) fromRow?.close();
  }
  const [choices, setChoices] = useState<BannerExample[]>([]);
  const [confirm, setConfirm] = useState<BannerExample | null>(null);
  const [undo, setUndo] = useState<{ before: BannerFilter; after: BannerFilter } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const path = "/api/weibo/banner-filter";
  const load = open || !!confirm;
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    fetch(path + "?" + new URLSearchParams({ accountId, id }), { signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok || data.id !== id || data.accountId !== accountId) throw new Error("无法读取本群横幅");
        if (!controller.signal.aborted) setChoices(data.choices);
      }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [load, accountId, id]);

  async function save(next: BannerFilter, expected = filter, reversing = false) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, id, filter: next, expected }) });
      const data = await response.json();
      if (!response.ok || data.id !== id || data.accountId !== accountId) throw new Error(data.error?.message || "无法保存本群横幅设置");
      onFilterSaved(accountId, id, data.filter);
      setUndo(reversing ? null : { before: expected, after: data.filter });
      setConfirm(null);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法保存"); }
    finally { busy.current = false; setSaving(false); }
  }

  function add(choice: BannerExample) {
    void save({ enabled: true, keys: [...new Set([...filter.keys, choice.key])] });
  }
  function choose(choice: BannerExample) {
    if (filter.enabled && filter.keys.includes(choice.key)) {
      const keys = filter.keys.filter(k => k !== choice.key);
      void save({ enabled: keys.length > 0, keys });
    } else if (choice.kind === "known") add(choice);
    else setConfirm(choice);
  }
  const name = (choice: BannerExample) => choice.kind === "known" ? choice.label : choice.label + " · " + choice.code;
  const examples = confirm && [...new Set([...confirm.examples, ...(choices.find(c => c.key === confirm.key)?.examples ?? [])])].slice(0, 3);
  useImperativeHandle(ref, () => ({ toggleBanner: choose }));
  const tabClass = "rounded-md px-3 py-1.5 text-sm text-muted-foreground data-active:bg-background data-active:text-foreground data-active:shadow-sm";
  const undoButton = undo && <Button size="xs" variant="outline" disabled={saving}
    onClick={() => void save(undo.before, undo.after, true)}>撤销过滤更改</Button>;

  const confirmation = <Dialog open={!!confirm} onOpenChange={v => { if (!v && !saving) setConfirm(null); }}><DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogTitle>{confirm && name(confirm)}</DialogTitle>
      <DialogDescription>{confirm?.kind === "number" ? "将隐藏本群这个编号下无法进一步区分的横幅。已识别类别和其他结构化模板仍按各自的设置处理。" : "将隐藏本群编号、模板原文和参数结构都相同的横幅。昵称等参数值可以不同。"}</DialogDescription>
      {examples?.map(text => <blockquote key={text} className="border-l-2 pl-3 text-sm">{text}</blockquote>)}
      <Button variant="outline" disabled={saving} onClick={() => setConfirm(null)}>取消</Button>
      <Button disabled={saving || !examples?.length} onClick={() => confirm && add(confirm)}>确认在本群隐藏</Button>
      {error && <p role="alert">{error}</p>}
    </DialogContent></Dialog>;
  return <>
    <Dialog open={open} onOpenChange={changeOpen}>
      {!fromRow && <DialogTrigger render={<Button size="sm" variant="outline" />}><Settings />群设置</DialogTrigger>}
      {open && <DialogContent className="max-h-[90dvh] overflow-hidden" finalFocus={fromRow && (() => fromRow.button)}>
        <div className="pr-6"><DialogTitle>群设置</DialogTitle><DialogDescription className="truncate text-sm">{groupName}</DialogDescription></div>
        <Tabs.Root defaultValue="notifications" className="flex min-h-0 flex-col gap-4">
          <Tabs.List aria-label="群设置分区" className="flex shrink-0 gap-1 rounded-lg bg-muted p-1">
            <Tabs.Tab value="notifications" className={tabClass}>群通知</Tabs.Tab>
            <Tabs.Tab value="banners" className={tabClass}>横幅过滤{filter.keys.length ? ` · ${filter.keys.length}` : ""}</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="notifications" keepMounted className="overflow-y-auto overscroll-contain">
            <GroupNotificationSettings {...notifications} close={() => changeOpen(false)} />
          </Tabs.Panel>
          <Tabs.Panel value="banners" className="space-y-2 overflow-y-auto overscroll-contain">
            <h3 className="font-medium">横幅消息过滤</h3>
            <p className="text-sm text-muted-foreground">{filter.keys.length ? `已隐藏 ${filter.keys.length} 类横幅` : "当前显示全部横幅"}。勾选后立即在本群隐藏，同时关闭这类提醒并从本机未读数中排除。也可以右键横幅选择同类消息。</p>
            {choices.map(choice => <div key={choice.key} className="border-t py-2">
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={filter.keys.includes(choice.key)}
                disabled={saving} onChange={() => choose(choice)} />{name(choice)}</label>
              <details className="ml-5 text-xs text-muted-foreground"><summary>协议 {choice.code} · 本群示例 {choice.examples.length}</summary>
                {choice.examples.map(text => <p className="break-words py-1" key={text}>{text}</p>)}</details>
            </div>)}
            {undoButton}{error && <p role="alert">{error}</p>}
          </Tabs.Panel>
        </Tabs.Root>
        {confirmation}
      </DialogContent>}
    </Dialog>
    {!open && confirmation}
    {!open && !confirm && (undo || error) && createPortal(<div className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-md border bg-popover p-2 text-sm shadow-md">
      {error ? <span role="alert">{error}</span> : <span role="status">已更新本群横幅过滤</span>}
      {undoButton}<Button size="xs" variant="ghost" aria-label="关闭提示" onClick={() => { setUndo(null); setError(""); }}>关闭</Button>
    </div>, document.body)}
  </>;
}
