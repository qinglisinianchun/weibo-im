/**
 * The browser-side half of desktop login (ADR-0005).
 *
 * The page is served over loopback HTTP, so it is a *remote* origin as far as Tauri is concerned
 * and reaches these commands only because `capabilities/weibo-login.json` names our own loopback
 * origins. Outside the desktop app there is no bridge at all, which is the honest answer to give:
 * logging in is a thing the desktop app can do and a browser cannot.
 */

export type LoginOutcome =
  | { status: "ok"; cookieCount: number }
  | { status: "cancelled" }
  | { status: "unsupported" }
  | { status: "failed"; message: string };

/** Whether the page is running inside the desktop shell rather than a plain browser. */
export function isDesktopApp(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invokeCommand<Result>(command: string, args?: Record<string, unknown>) {
  // Imported lazily so the Tauri bridge never has to exist for the module to load — the dev
  // server and the Playwright suite both run this code in an ordinary browser.
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Result>(command, args);
}

/**
 * Opens Weibo's own sign-in page in a dedicated desktop window and waits for it to finish.
 *
 * Resolves rather than throwing: "the user closed the window" is an ordinary outcome, not an
 * error, and the caller renders all four cases the same way — as a state, not as a stack trace.
 */
let activeLogin: Promise<LoginOutcome> | null = null;
let sessionRevision = 0;

const LOGIN_ERRORS: Record<string, string> = {
  timeout: "登录超时，请重新打开登录窗口重试。",
  already_running: "登录正在进行，请稍候重试。",
  window_failed: "无法打开登录窗口，请重试。",
  cookie_read_failed: "无法读取登录结果，请重新登录。",
  validation_setup_failed: "无法启动登录验证，请重试。",
  save_failed: "无法保存登录状态，请检查应用数据目录是否可写后重试。",
  state_failed: "登录状态异常，请重启应用后重试。",
};

/** Coalesce double clicks; logout makes any late login response obsolete. */
export function startWeiboLogin(): Promise<LoginOutcome> {
  if (activeLogin) return activeLogin;
  const revision = sessionRevision;
  activeLogin = performLogin(revision).finally(() => { activeLogin = null; });
  return activeLogin;
}

async function performLogin(revision: number): Promise<LoginOutcome> {
  if (!isDesktopApp()) {
    return { status: "unsupported" };
  }
  try {
    const summary = await invokeCommand<{ cookie_count: number; has_session: boolean }>(
      "start_weibo_login"
    );
    if (revision !== sessionRevision) return { status: "cancelled" };
    if (!summary?.has_session || !Number.isInteger(summary.cookie_count) || summary.cookie_count < 1) {
      return { status: "failed", message: "登录尚未验证成功，请重试。" };
    }
    return { status: "ok", cookieCount: summary.cookie_count };
  } catch (error) {
    const message = typeof error === "string" ? error : String(error);
    if (message === "cancelled" || revision !== sessionRevision) {
      return { status: "cancelled" };
    }
    return { status: "failed", message: LOGIN_ERRORS[message] ?? "登录未完成，请重试。" };
  }
}

/**
 * Asks the host to renew the saved session from its cookie jar, showing nothing. Resolves false
 * when only the user can continue (`login_required`), when Weibo is unreachable, outside the
 * desktop app, and when a logout made the answer obsolete.
 */
export async function renewWeiboSession(): Promise<boolean> {
  if (!isDesktopApp()) return false;
  const revision = sessionRevision;
  try {
    const summary = await invokeCommand<{ cookie_count: number; has_session: boolean }>(
      "renew_weibo_session"
    );
    return summary?.has_session === true && revision === sessionRevision;
  } catch {
    return false;
  }
}

/** Cancels pending login and drops the credential. Local history remains on disk. */
export async function weiboLogout(): Promise<LoginOutcome> {
  if (!isDesktopApp()) {
    return { status: "unsupported" };
  }
  sessionRevision += 1;
  try {
    await invokeCommand<null>("weibo_logout");
    return { status: "ok", cookieCount: 0 };
  } catch {
    return { status: "failed", message: "退出登录失败，登录状态可能仍被保留，请重试。" };
  }
}
