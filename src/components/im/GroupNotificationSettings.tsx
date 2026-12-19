"use client";

import { useEffect, useRef, useState } from "react";
import type { DesktopGroupReminder } from "@/types/im";
import { DesktopReminderEditor } from "./DesktopReminderEditor";
import { ChevronRight, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  applyGroupSetting, defaultGroupRules, encodeGroupSetting, knownGroupSetting, officialReminderUrl, sameGroupSetting,
  type GroupMode, type GroupRules,
} from "@/domain/im/group-notifications";

type GroupData = {
  accountId: string; id: string; setting: string;
  availableTypes: string[]; keywordLimit: number | null;
};
type Props = {
  accountId: string; id: string; name: string;
  onSaved: (key: string, muted: boolean, setting?: string) => void;
};
const modes: [GroupMode, string][] = [["all", "接收全部消息"], ["custom", "自定义接收类型"], ["mute", "消息免打扰"]];
const types = [
  ["2", "mentions", "接收@我的消息"], ["4", "airborne", "接收空降通知"],
  ["5", "redPackets", "接收红包通知"], ["6", "special", "接收特别提醒"],
] as const;

async function requestGroup(accountId: string, id: string, signal?: AbortSignal,
  change?: { setting: string; expectedSetting: string }): Promise<GroupData> {
  const path = "/api/weibo/group-notifications";
  const response = change
    ? await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, id, ...change }) })
    : await fetch(path + "?" + new URLSearchParams({ accountId, id }), { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "微博暂时无法读取群设置");
  if (data.accountId !== accountId || data.id !== id) throw new Error("会话已切换，请重新打开");
  return data;
}

export function GroupNotificationSettings(props: Props & {
  close: () => void; reminder: DesktopGroupReminder;
  onSaveDesktop: (accountId: string, id: string, rule: DesktopGroupReminder) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [accountSettings, setAccountSettings] = useState(false);
  return <DesktopReminderEditor {...props} accountSettings={
    <Dialog open={accountSettings} onOpenChange={value => { if (!saving) setAccountSettings(value); }}>
      <DialogTrigger render={<Button variant="ghost" size="sm" className="px-0 text-sm text-muted-foreground" />}>微博账号通知设置<ChevronRight /></DialogTrigger>
      {accountSettings && <GroupEditor {...props} saving={saving} setSaving={setSaving} close={() => setAccountSettings(false)} />}
    </Dialog>
  } />;
}

function GroupEditor({ accountId, id, name, onSaved, saving, setSaving, close }: Props & {
  saving: boolean; setSaving: (value: boolean) => void; close: () => void;
}) {
  const [rules, setRules] = useState<GroupRules>(() => defaultGroupRules(false));
  const [group, setGroup] = useState<GroupData | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [modeEdited, setModeEdited] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const request = new AbortController();
    requestGroup(accountId, id, request.signal).then(data => {
      if (request.signal.aborted) return;
      setGroup(data);
      setModeEdited(false);
      setRules(current => applyGroupSetting(current, data.setting));
    }).catch(err => { if (!request.signal.aborted) setError(err.message); });
    return () => request.abort();
  }, [accountId, id, attempt]);

  const update = (patch: Partial<GroupRules>) => setRules(current => ({ ...current, ...patch }));
  const setting = group && modeEdited ? encodeGroupSetting(rules, group.setting, group.availableTypes) : group?.setting;
  const recognized = !group || modeEdited || knownGroupSetting(group.setting);

  function selectMode(mode: GroupMode) {
    if (!group) return;
    setModeEdited(true);
    const patch: Partial<GroupRules> = { mode };
    if (mode === "custom" && rules.mode !== "custom") {
      for (const [code, property] of types) {
        if (group.availableTypes.includes(code)) patch[property] = true;
      }
    }
    update(patch);
  }

  async function save() {
    if (!group || setting === undefined || saving) return;
    setError("");
    setSaving(true);
    try {
      const change = sameGroupSetting(group.setting, setting) ? undefined : { setting, expectedSetting: group.setting };
      const confirmed = await requestGroup(accountId, id, undefined, change);
      if (!mounted.current) return;
      const applied = applyGroupSetting(rules, confirmed.setting);
      onSaved("group:" + id, applied.mode !== "all", confirmed.setting);
      close();
    } catch (err) { if (mounted.current) setError(err instanceof Error ? err.message : "保存失败，请重试"); }
    finally { if (mounted.current) setSaving(false); }
  }

  return <DialogContent className="max-h-[88vh] overflow-y-auto" showCloseButton={!saving}>
    <div><DialogTitle>微博账号通知设置</DialogTitle><DialogDescription>{name}</DialogDescription></div>
    <fieldset disabled={!group || saving} className="grid gap-2">
      <legend className="mb-2 text-sm font-medium">群消息提醒</legend>
      {modes.map(([mode, label]) => <label key={mode} className="flex items-center gap-2 rounded-md border px-3 py-2">
        <input type="radio" name="group-notification-mode" checked={!!group && recognized && rules.mode === mode}
          onChange={() => selectMode(mode)} />{label}
      </label>)}
      {!recognized && <p className="text-xs text-muted-foreground">微博使用了其他接收类型。选择新模式后将替换当前模式。</p>}
      {group && recognized && rules.mode === "custom" && <div className="grid gap-2 rounded-md bg-muted/40 p-3">
        {types.filter(([code]) => group.availableTypes.includes(code)).map(([code, key, label]) =>
          <label key={code} className="flex items-center gap-2"><input type="checkbox" checked={rules[key]}
            onChange={e => { setModeEdited(true); update({ [key]: e.target.checked }); }} />{label}</label>)}
        {setting === "1" && <p className="text-xs text-muted-foreground">保存后将切换为「消息免打扰」。</p>}
      </div>}
      <p className="text-xs text-muted-foreground">接收模式和消息类型保存到微博，同账号手机可读取。</p>
    </fieldset>
    {group && <fieldset disabled={saving} className="grid gap-2 border-t pt-3">
      <legend className="sr-only">特别提醒规则</legend>
      <span className="text-sm font-medium">本群特别提醒</span>
      <a className="flex items-center gap-1 text-sm text-primary underline underline-offset-4" href={officialReminderUrl(id)}
        target="_blank" rel="noopener noreferrer">用微博扫码管理官方名单和关键词<ExternalLink className="size-3.5" /></a>
      <p className="text-xs text-muted-foreground">{group.keywordLimit == null
        ? "官方关键词名额以微博设置页为准。" : `按当前会员状态预计有 ${group.keywordLimit} 个官方关键词名额，以微博设置页为准。`}</p>
    </fieldset>}
    {!group && !error && <p role="status">正在读取群设置…</p>}
    {error && <div role="alert" className="text-sm text-destructive">{error}
      <Button variant="link" onClick={() => { setGroup(null); setError(""); setAttempt(a => a + 1); }}>重新读取微博设置</Button></div>}
    <DialogFooter><Button variant="outline" disabled={saving} onClick={close}>取消</Button>
      <Button disabled={!group || saving} onClick={save}>{saving ? "保存中…" : "保存"}</Button></DialogFooter>
  </DialogContent>;
}
