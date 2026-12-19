"use client";

import React, { useEffect, useState } from "react";
import { BackupControl } from "@/components/backup/BackupControl";
import { BuildStamp } from "./BuildStamp";
import { Bell, BellOff, LogIn, LogOut, SlidersHorizontal, Volume2, VolumeX } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  NotificationPermissionState,
  playMessageSound,
  readNotificationPermission,
  requestNotificationPermission,
  sendDesktopNotification,
} from "@/client/im/notifications";
import { cn } from "@/lib/utils";
import { IMSettings } from "@/types/im";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: IMSettings;
  onUpdateSettings: (newSettings: IMSettings) => void;
  /** Null before the first successful contacts read; the account namespace once signed in. */
  accountId?: string | null;
  contactsErrorCode?: string | null;
  onLogin?: () => void;
  onLogout?: () => void;
  loginPending?: boolean;
}

/** Every block in this dialog is the same inset card; only its contents differ. */
const SETTING_CARD_CLASSES = "rounded-xl border border-border bg-background p-3.5";

const PERMISSION_BADGES: Record<
  NotificationPermissionState,
  { label: string; className: string }
> = {
  granted: {
    label: "已授权 (Granted)",
    className: "border-success/40 bg-success/10 text-success",
  },
  denied: {
    label: "已拒绝 (Denied)",
    className: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  default: {
    label: "待授权 (Default)",
    className: "border-warning-border bg-warning-surface text-warning",
  },
  "system-managed": {
    label: "系统管理 (System)",
    className: "border-primary/40 bg-primary/10 text-primary",
  },
};

const DELIVERY_MESSAGES = {
  delivered: "已发送，请查看系统通知中心。",
  submitted:
    "请求已提交给系统，请查看通知中心。应用无法确认横幅是否显示；若没有记录，请在“系统设置 → 通知 → Weibo IM”中允许通知。",
  unsupported: "当前浏览器不支持系统通知，只能使用应用内提醒。",
  denied: "浏览器尚未授予通知权限。",
} as const;

function SettingRow({
  id,
  icon,
  title,
  description,
  checked,
  onCheckedChange,
}: {
  id: string;
  icon: React.ReactNode;
  title: string;
  description: string;
  checked: boolean;
  onCheckedChange: (nextChecked: boolean) => void;
}) {
  return (
    <div className={cn(SETTING_CARD_CLASSES, "flex items-center justify-between gap-4")}>
      <div className="space-y-0.5">
        <Label htmlFor={id} className="gap-1.5">
          {icon}
          {title}
        </Label>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        className="shrink-0"
      />
    </div>
  );
}

export function SettingsModal({
  isOpen,
  onClose,
  settings,
  onUpdateSettings,
  accountId = null,
  contactsErrorCode,
  onLogin,
  onLogout,
  loginPending = false,
}: SettingsModalProps) {
  const [permission, setPermission] = useState<NotificationPermissionState>(
    readNotificationPermission
  );
  const [deliveryNote, setDeliveryNote] = useState<string | null>(null);
  const [testPending, setTestPending] = useState(false);
  const [backupAccount, setBackupAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!isOpen || accountId) return;
    const abort = new AbortController();
    // A new machine may already be authenticated locally while its first contacts request is offline.
    void fetch("/api/backup", { headers: { "X-Backup-Session": "1" }, signal: abort.signal })
      .then(r => r.json()).then(r => { if (!abort.signal.aborted) setBackupAccount(r.account); }).catch(() => {});
    return () => { abort.abort(); setBackupAccount(null); };
  }, [accountId, isOpen]);
  const currentBackupAccount = accountId || backupAccount;
  const permissionBadge = PERMISSION_BADGES[permission];
  // On the desktop the plugin answers every permission request with "granted"; the switch that
  // decides whether a banner appears is in the operating system, so there is nothing to request.
  const canSendNotifications = permission === "granted" || permission === "system-managed";

  const handleRequestPermission = async () => {
    const result = await requestNotificationPermission();
    setPermission(result);
    if (result === "granted") {
      await sendDesktopNotification("微博私信桌面端", {
        body: "系统桌面通知已成功开启！新消息将实时推送提醒。",
      });
    }
  };

  /*
   * The only place a delivery failure can be seen. Everywhere else the in-app toast covers for it,
   * which is exactly how a broken notification channel stayed invisible before.
   */
  const handleTestNotification = async () => {
    if (testPending) return;
    if (settings.soundEnabled) {
      playMessageSound();
    }
    setTestPending(true);
    setDeliveryNote("正在请求系统发送测试通知…");
    try {
      const outcome = await sendDesktopNotification("微博即时通知", {
        body: "【测试通知】收到一条测试即时消息！",
      });
      setDeliveryNote(
        outcome.status === "failed"
          ? `发送失败：${outcome.message}`
          : DELIVERY_MESSAGES[outcome.status]
      );
    } finally {
      setTestPending(false);
    }
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose();
        }
      }}
    >
      <DialogContent className="max-h-[90vh] gap-0 overflow-y-auto p-0 select-none sm:max-w-md">
        <DialogHeader className="border-b border-border bg-background p-4">
          <DialogTitle className="flex items-center gap-2">
            <SlidersHorizontal className="size-4 text-primary" />
            通知与消息偏好设置
          </DialogTitle>
          <DialogDescription className="sr-only">
            设置全局免打扰、新消息提示音与系统原生桌面通知。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3.5 bg-card p-5 text-sm text-secondary-foreground">
          <SettingRow
            id="setting-do-not-disturb"
            icon={<BellOff className="size-3.5 text-destructive" />}
            title="全局消息免打扰 (Do Not Disturb)"
            description="开启后，所有会话不再推送桌面横幅通知与提示音（@我 消息仍保留视觉标记）。"
            checked={settings.doNotDisturb}
            onCheckedChange={(nextChecked) => {
              onUpdateSettings({ ...settings, doNotDisturb: nextChecked });
            }}
          />

          <SettingRow
            id="setting-sound-enabled"
            icon={
              settings.soundEnabled ? (
                <Volume2 className="size-3.5 text-success" />
              ) : (
                <VolumeX className="size-3.5 text-muted-foreground" />
              )
            }
            title="新消息提示音"
            description="收到未静音的新消息时播放轻柔声响提示。"
            checked={settings.soundEnabled}
            onCheckedChange={(nextChecked) => {
              // Play it on enable so the reader hears what they just turned on.
              if (nextChecked) {
                playMessageSound();
              }
              onUpdateSettings({ ...settings, soundEnabled: nextChecked });
            }}
          />

          <div className={cn(SETTING_CARD_CLASSES, "space-y-2.5")}>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <Bell className="size-3.5 text-primary" />
                系统原生桌面通知
              </span>
              <Badge
                variant="outline"
                className={cn("shrink-0 rounded-sm font-mono text-2xs", permissionBadge.className)}
              >
                {permissionBadge.label}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {permission === "system-managed"
                ? "在后台或窗口失焦时，通过系统通知中心弹出新消息横幅；是否允许由操作系统的通知设置决定。"
                : "在后台或窗口失焦时，通过操作系统通知中心弹出新消息横幅。"}
            </p>

            {canSendNotifications ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={testPending}
                onClick={() => {
                  void handleTestNotification();
                }}
                data-testid="settings-test-notification"
              >
                {testPending ? <Spinner /> : <Bell className="size-3 text-primary" />}
                {testPending ? "正在发送…" : "发送测试通知"}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  void handleRequestPermission();
                }}
              >
                授予系统通知权限
              </Button>
            )}

            {deliveryNote && (
              <p
                className="text-xs text-muted-foreground"
                role="status"
                aria-live="polite"
                data-testid="settings-test-notification-status"
              >
                {deliveryNote}
              </p>
            )}
          </div>
        </div>

        {(onLogin ?? onLogout) && (
          /*
           * The error banner offers a login when there is no session; this is the same action for
           * the other half of the lifecycle — signing out, and signing back in as someone else.
           * Without it `weibo_logout` would be a command nothing can reach.
           */
          <div className={SETTING_CARD_CLASSES} data-testid="settings-account">
            <p className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <LogIn className="size-3.5 text-primary" />
              微博账号
            </p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {currentBackupAccount
                ? "登录状态保存在当前用户的应用数据目录。退出后会清除登录凭证，本地历史会保留，重新登录同一账号可继续查看。"
                : "尚未登录。点击后会打开微博官方登录页，密码、扫码、短信都可以；本应用不经手你的密码。"}
            </p>
            <div className="mt-2 flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={loginPending}
                onClick={onLogin}
                data-testid="settings-login"
              >
                {loginPending ? <Spinner /> : <LogIn className="size-3" />}
                {currentBackupAccount ? "重新登录 / 切换账号" : "登录微博"}
              </Button>
              {currentBackupAccount && onLogout && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onLogout}
                  data-testid="settings-logout"
                >
                  <LogOut className="size-3" />
                  退出登录
                </Button>
              )}
            </div>
          </div>
        )}

        {currentBackupAccount && <BackupControl key={currentBackupAccount} account={currentBackupAccount} />}
        <DialogFooter className="border-t border-border bg-background p-3.5">
          <BuildStamp contactsErrorCode={contactsErrorCode} />
          <DialogClose render={<Button type="button" size="sm" />}>完成</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
