/**
 * Sound and operating-system notifications for new messages.
 *
 * There are two delivery channels, and which one exists is decided by where the page runs.
 * A plain browser has the Web Notification API. The desktop shell does not: its WebView is
 * WKWebView on macOS and WebView2 on Windows, and neither exposes that API reliably, which is
 * why `new Notification(...)` used to be a silent no-op in the packaged app. There the native
 * `tauri-plugin-notification` command is the channel, reached the same way as desktop login
 * (`@/client/desktop/login`): loopback HTTP is a *remote* origin to Tauri, so the command is
 * only allowed because `src-tauri/capabilities/notification.json` names our own origins.
 */

import { isDesktopApp } from "@/client/desktop/login";
import { IMSettings } from "@/types/im";

export function playMessageSound(): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const AudioConstructor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioConstructor) {
      return;
    }
    const audioContext = new AudioConstructor();
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();

    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(880, audioContext.currentTime);
    oscillator.frequency.exponentialRampToValueAtTime(1320, audioContext.currentTime + 0.08);

    gainNode.gain.setValueAtTime(0.08, audioContext.currentTime);
    gainNode.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.15);

    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);

    oscillator.start();
    oscillator.onended = () => { void audioContext.close(); };
    oscillator.stop(audioContext.currentTime + 0.15);
  } catch {
    return;
  }
}

/**
 * Where the permission actually lives.
 *
 * `system-managed` is the honest desktop answer: the plugin's desktop backend reports every
 * request as granted, and the real switch is in the operating system's own notification
 * settings, which no in-app button can flip on the user's behalf. Showing "待授权" there — as
 * this app did — invites the user to press a button that cannot change anything.
 */
export type NotificationPermissionState = NotificationPermission | "system-managed";

/** Resolved rather than thrown: a notification that did not appear is a state, not a crash. */
export type NotificationOutcome =
  /** The browser constructor accepted the notification synchronously. */
  | { status: "delivered" }
  /**
   * The desktop bridge accepted the request. macOS does not tell this plugin whether the banner
   * was visible, so this must never be presented as proof that the user saw it.
   */
  | { status: "submitted" }
  /** No notification channel at all: a browser whose WebView lacks the Web Notification API. */
  | { status: "unsupported" }
  /** A browser that has the API but was refused permission. */
  | { status: "denied" }
  | {
      status: "failed";
      reason: "bridge-timeout" | "not-allowed" | "native-error" | "web-error";
      message: string;
    };

type NativeFailureReason = "bridge-timeout" | "not-allowed" | "native-error";
type NativeNotificationFailure = {
  status: "failed";
  reason: NativeFailureReason;
  message: string;
};
type NativeDiagnosticResult = "submitted" | "bridge_timeout" | "not_allowed" | "native_error";

const MAX_DIAGNOSTIC_ELAPSED_MS = 60_000;
const DIAGNOSTIC_RESULT_BY_FAILURE: Record<NativeFailureReason, NativeDiagnosticResult> = {
  "bridge-timeout": "bridge_timeout",
  "not-allowed": "not_allowed",
  "native-error": "native_error",
};

export interface NotificationContent {
  body: string;
  icon?: string;
  /**
   * Collapses repeats of the same message in a browser. The desktop plugin has no equivalent
   * field and ignores it, so a desktop notification is always a new banner.
   */
  tag?: string;
}

export function readNotificationPermission(): NotificationPermissionState {
  if (isDesktopApp()) {
    return "system-managed";
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    return Notification.permission;
  }
  return "default";
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  if (isDesktopApp()) {
    return "system-managed";
  }
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "denied";
  }
  if (Notification.permission === "granted") {
    return "granted";
  }
  return await Notification.requestPermission();
}

export async function sendDesktopNotification(
  title: string,
  content: NotificationContent
): Promise<NotificationOutcome> {
  return isDesktopApp()
    ? await sendNativeNotification(title, content)
    : sendWebNotification(title, content);
}

/**
 * Delivery for the message loop, where nothing is waiting on the result: the in-app toast is
 * raised either way, so a failure needs to be recorded rather than surfaced twice.
 */
export function notifyDesktop(title: string, content: NotificationContent): void {
  void sendDesktopNotification(title, content).then(outcome => {
    if (outcome.status === "failed") {
      console.warn(`Desktop notification failed: ${outcome.message}`);
    }
  });
}

async function sendNativeNotification(
  title: string,
  content: NotificationContent
): Promise<NotificationOutcome> {
  const startedAt = Date.now();
  let nativeInvoke: typeof import("@tauri-apps/api/core").invoke | undefined;
  try {
    // Imported lazily so this module still loads in a plain browser, as desktop login does.
    const { invoke } = await import("@tauri-apps/api/core");
    nativeInvoke = invoke;
    // The plugin's own JS wrapper is `new window.Notification(...)` over a polyfill it injects:
    // fire-and-forget, so a rejected command would vanish. Calling the command directly lets us
    // distinguish a bridge failure from a request macOS accepted (but may still suppress).
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        invoke("plugin:notification|notify", { options: { title, body: content.body } }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new NotificationBridgeTimeout()), 5_000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    recordNativeDiagnostic(invoke, "submitted", elapsedSince(startedAt));
    return { status: "submitted" };
  } catch (error) {
    const failure = describeNativeFailure(error);
    if (nativeInvoke) {
      recordNativeDiagnostic(
        nativeInvoke,
        DIAGNOSTIC_RESULT_BY_FAILURE[failure.reason],
        elapsedSince(startedAt)
      );
    }
    return failure;
  }
}

class NotificationBridgeTimeout extends Error {}

/**
 * Deliberately sends no title, body, account, URL, or raw exception. Rust accepts only this fixed
 * result enum and a bounded duration, then appends the breadcrumb to desktop.log. Logging stays
 * fire-and-forget so a full or unavailable log cannot turn a successful notification into a
 * visible failure.
 */
function recordNativeDiagnostic(
  invoke: typeof import("@tauri-apps/api/core").invoke,
  result: NativeDiagnosticResult,
  elapsedMs: number
): void {
  void invoke("record_notification_diagnostic", {
    event: "notification_delivery",
    result,
    elapsedMs,
  }).catch(() => {});
}

function elapsedSince(startedAt: number): number {
  const elapsedMs = Math.round(Date.now() - startedAt);
  if (!Number.isFinite(elapsedMs)) return 0;
  return Math.min(MAX_DIAGNOSTIC_ELAPSED_MS, Math.max(0, elapsedMs));
}

function describeNativeFailure(error: unknown): NativeNotificationFailure {
  if (error instanceof NotificationBridgeTimeout) {
    return {
      status: "failed",
      reason: "bridge-timeout",
      message: "系统通知请求超时，桌面桥接未确认接收。请重试；若仍失败，请重启应用。",
    };
  }

  const rawMessage = describeFailure(error).toLowerCase();
  if (rawMessage.includes("not allowed") || rawMessage.includes("permission")) {
    return {
      status: "failed",
      reason: "not-allowed",
      message: "应用没有调用系统通知的权限，请更新或重新安装当前版本后重试。",
    };
  }

  return {
    status: "failed",
    reason: "native-error",
    message: "系统未接受这次通知请求，请重试并检查系统通知设置。",
  };
}

function sendWebNotification(title: string, content: NotificationContent): NotificationOutcome {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return { status: "unsupported" };
  }
  if (Notification.permission !== "granted") {
    return { status: "denied" };
  }
  try {
    new Notification(title, { body: content.body, icon: content.icon, tag: content.tag });
    return { status: "delivered" };
  } catch (error) {
    return { status: "failed", reason: "web-error", message: describeFailure(error) };
  }
}

function describeFailure(error: unknown): string {
  return typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
}

export const DEFAULT_SETTINGS: IMSettings = {
  doNotDisturb: false,
  soundEnabled: true,
  desktopNotification: true,
  notifyOnMentionOnly: false,
};
