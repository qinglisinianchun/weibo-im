import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static created: { title: string; options: NotificationOptions | undefined }[] = [];

  constructor(title: string, options?: NotificationOptions) {
    FakeNotification.created.push({ title, options });
  }
}

/** The desktop shell is recognised by the Tauri bridge, exactly as desktop login recognises it. */
function runInDesktopShell() {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
}

function runInBrowser(permission: NotificationPermission | "missing") {
  if (permission === "missing") {
    vi.stubGlobal("window", {});
    return;
  }
  FakeNotification.permission = permission;
  vi.stubGlobal("window", { Notification: FakeNotification });
  vi.stubGlobal("Notification", FakeNotification);
}

beforeEach(() => {
  vi.resetModules();
  invoke.mockReset();
  invoke.mockResolvedValue(null);
  FakeNotification.created = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("operating-system notifications", () => {
  it("posts through the native plugin in the desktop shell, where the Web API does not exist", async () => {
    runInDesktopShell();
    const { sendDesktopNotification } = await import("@/client/im/notifications");

    expect(await sendDesktopNotification("张三", { body: "张三: 在吗", tag: "user:1:1014" }))
      .toEqual({ status: "submitted" });
    expect(invoke).toHaveBeenNthCalledWith(1, "plugin:notification|notify", {
      // `tag` has no counterpart in the plugin's payload; sending it would be silently dropped.
      options: { title: "张三", body: "张三: 在吗" },
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "record_notification_diagnostic", {
      event: "notification_delivery",
      result: "submitted",
      elapsedMs: expect.any(Number),
    });
    expect(FakeNotification.created).toHaveLength(0);
  });

  it("reports a refused native delivery instead of losing it", async () => {
    runInDesktopShell();
    invoke.mockRejectedValueOnce("notification.notify not allowed");
    const { sendDesktopNotification } = await import("@/client/im/notifications");

    expect(await sendDesktopNotification("张三", { body: "张三: 在吗" })).toEqual({
      status: "failed",
      reason: "not-allowed",
      message: "应用没有调用系统通知的权限，请更新或重新安装当前版本后重试。",
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "record_notification_diagnostic", {
      event: "notification_delivery",
      result: "not_allowed",
      elapsedMs: expect.any(Number),
    });
  });

  it("bounds a native bridge that never answers, so the test button cannot wait forever", async () => {
    vi.useFakeTimers();
    runInDesktopShell();
    invoke.mockImplementationOnce(() => new Promise(() => {}));
    const { sendDesktopNotification } = await import("@/client/im/notifications");

    const outcome = sendDesktopNotification("测试", { body: "合成通知" });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(outcome).resolves.toEqual({
      status: "failed",
      reason: "bridge-timeout",
      message: "系统通知请求超时，桌面桥接未确认接收。请重试；若仍失败，请重启应用。",
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "record_notification_diagnostic", {
      event: "notification_delivery",
      result: "bridge_timeout",
      elapsedMs: 5_000,
    });
  });

  it("does not let a desktop.log failure change a submitted notification result", async () => {
    runInDesktopShell();
    invoke.mockResolvedValueOnce(null).mockRejectedValueOnce("diagnostic_unavailable");
    const { sendDesktopNotification } = await import("@/client/im/notifications");

    await expect(sendDesktopNotification("测试", { body: "合成通知" }))
      .resolves.toEqual({ status: "submitted" });
    expect(invoke).toHaveBeenNthCalledWith(2, "record_notification_diagnostic", {
      event: "notification_delivery",
      result: "submitted",
      elapsedMs: expect.any(Number),
    });
  });

  it("never asks the desktop for a permission it cannot grant", async () => {
    runInDesktopShell();
    const { readNotificationPermission, requestNotificationPermission } =
      await import("@/client/im/notifications");

    expect(readNotificationPermission()).toBe("system-managed");
    expect(await requestNotificationPermission()).toBe("system-managed");
    // `request-permission` is absent from the capability precisely because nothing calls it.
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps using the Web API in a plain browser, with the tag that collapses repeats", async () => {
    runInBrowser("granted");
    const { readNotificationPermission, sendDesktopNotification } =
      await import("@/client/im/notifications");

    expect(readNotificationPermission()).toBe("granted");
    expect(await sendDesktopNotification("张三", { body: "张三: 在吗", tag: "user:1:1014" }))
      .toEqual({ status: "delivered" });
    expect(FakeNotification.created).toEqual([
      { title: "张三", options: { body: "张三: 在吗", icon: undefined, tag: "user:1:1014" } },
    ]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("separates an unauthorised browser from one that has no notifications at all", async () => {
    runInBrowser("default");
    const denied = await import("@/client/im/notifications");
    expect(await denied.sendDesktopNotification("张三", { body: "在吗" }))
      .toEqual({ status: "denied" });
    expect(FakeNotification.created).toHaveLength(0);

    vi.resetModules();
    runInBrowser("missing");
    const unsupported = await import("@/client/im/notifications");
    expect(await unsupported.sendDesktopNotification("张三", { body: "在吗" }))
      .toEqual({ status: "unsupported" });
    expect(unsupported.readNotificationPermission()).toBe("default");
  });

  it("lets the message loop fire and forget: a failed banner never breaks polling", async () => {
    runInDesktopShell();
    invoke.mockRejectedValue("state_failed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { notifyDesktop } = await import("@/client/im/notifications");

    expect(() => notifyDesktop("张三", { body: "在吗" })).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
      "Desktop notification failed: 系统未接受这次通知请求，请重试并检查系统通知设置。"
    ));
    warn.mockRestore();
  });
});
