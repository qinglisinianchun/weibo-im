"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { useState } from "react";
import { Button } from "@/components/ui/button";

interface Release {
  version: string;
  notes: string | null;
}

export function DesktopUpdateControl() {
  const [release, setRelease] = useState<Release | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  if (typeof window === "undefined" || !isTauri()) return null;

  async function run() {
    setBusy(true);
    try {
      if (release) {
        setMessage("正在下载并校验更新…");
        await invoke("install_desktop_update", { version: release.version });
      } else {
        setMessage("正在检查更新…");
        const available = await invoke<Release | null>("check_desktop_update");
        setRelease(available);
        setMessage(available ? `新版本 ${available.version}` : "已是最新版本");
      }
    } catch (error) {
      setMessage(typeof error === "string" ? error : "更新暂时不可用，请稍后重试");
      setRelease(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2 border-t border-border px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">软件更新</span>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={run}>
          {release ? "安装并重启" : "检查更新"}
        </Button>
      </div>
      <p role="status" className="empty:hidden text-xs text-muted-foreground">{message}</p>
      {release?.notes && <p className="max-h-28 overflow-auto whitespace-pre-wrap text-xs">{release.notes}</p>}
    </section>
  );
}
