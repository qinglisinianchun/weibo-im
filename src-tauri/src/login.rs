//! In-app Weibo authentication (ADR-0005).
//!
//! Weibo's own pages do the authenticating; we never reimplement its protocol. Each login owns a
//! persistent WebKit data store, and that cookie jar is the single source of truth for the
//! session: it holds the per-domain cookies, their expiry, and the rotating long-lived `ALC`
//! credential on `login.sina.com.cn`. The session file is only a cache derived from it — the
//! `Cookie:` header the API host needs plus the account UID — written for the Node server, which
//! re-reads it per request (`WEIBO_SESSION_FILE`).
//!
//! Login and renewal are one operation: load weibo.com in that store. When `ALC` is still valid,
//! Weibo's single sign-on silently issues fresh cookies; otherwise Weibo sends the window to its
//! sign-in page, and only an interactive attempt goes on to show it to the user.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::login_flow::{self, LoginHost, Phase};
use crate::login_validation::UpstreamValidator;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Hosts whose cookies belong to a Weibo session. A logged-in session spans both: `SUB` / `SUBP`
/// exist under `weibo.com` *and* `sina.com.cn`, and the API host we call needs them.
const SESSION_DOMAINS: [&str; 2] = ["weibo.com", "sina.com.cn"];

/// Hosts the login window may navigate to. Anything else is refused so the window cannot be
/// steered somewhere unrelated while it holds a real login form.
const NAVIGABLE_DOMAINS: [&str; 4] = ["weibo.com", "sina.com.cn", "sina.cn", "weibo.cn"];

const LOGIN_URL: &str = "https://passport.weibo.com/sso/signin";
/// Loading the home page is what makes Weibo renew an expired session from `ALC`.
const HOME_URL: &str = "https://weibo.com/";

const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const SILENT_TIMEOUT: Duration = Duration::from_secs(45);
/// A person is waiting behind the login button, so the silent try before sign-in stays short.
const SILENT_BEFORE_LOGIN_TIMEOUT: Duration = Duration::from_secs(15);

/// The API session lasts about seven days and `ALC` thirty, sliding with every renewal. Renewing
/// twice a day keeps a wide margin under both without touching Weibo more than a browser would.
const RENEW_AFTER: Duration = Duration::from_secs(12 * 60 * 60);
const RENEW_RETRY: Duration = Duration::from_secs(2 * 60 * 60);
const RENEW_CHECK: Duration = Duration::from_secs(30 * 60);
const RENEW_FIRST_CHECK: Duration = Duration::from_secs(15);

type StoreId = [u8; 16];

/// The session file. Written only here, read by the Node server and by renewal.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
struct StoredSession {
    cookie: String,
    uid: String,
    /// Hex identifier of the WebKit data store that holds this session's cookie jar.
    store: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Interactive,
    Silent,
}

impl Mode {
    fn code(self) -> &'static str {
        match self {
            Mode::Interactive => "interactive",
            Mode::Silent => "silent",
        }
    }
}

#[derive(Default)]
struct LoginState {
    generation: u64,
    active: Option<u64>,
}
impl LoginState {
    fn begin(&mut self) -> Result<u64, String> {
        if self.active.is_some() {
            return Err("already_running".into());
        }
        self.generation += 1;
        self.active = Some(self.generation);
        Ok(self.generation)
    }
    fn finish(&mut self, id: u64) {
        if self.active == Some(id) {
            self.active = None;
        }
    }
    fn cancel(&mut self) -> Option<u64> {
        self.active.take()
    }
    fn commit(&self, id: u64, path: &Path, session: &StoredSession) -> Result<(), String> {
        if self.active != Some(id) {
            return Err("cancelled".into());
        }
        write_session(path, session).map_err(|_| "save_failed".into())
    }
    /// Returns the cancelled attempt and the data store the removed session owned.
    fn logout(&mut self, path: &Path) -> (Option<u64>, Result<Option<StoreId>, String>) {
        let active = self.cancel();
        let store = read_session(path).and_then(|session| parse_store(&session.store));
        let result = match fs::remove_file(path) {
            Ok(()) => Ok(store),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(store),
            Err(_) => Err("logout_failed".to_string()),
        };
        (active, result)
    }
}
// The lock serializes commit and logout. Never hold it across .await or window dispatch.
static LOGIN_STATE: Mutex<LoginState> = Mutex::new(LoginState {
    generation: 0,
    active: None,
});

fn label(id: u64, mode: Mode) -> String {
    match mode {
        Mode::Interactive => format!("weibo-login-{id}"),
        Mode::Silent => format!("weibo-renew-{id}"),
    }
}

struct Attempt(u64);
impl Attempt {
    fn begin() -> Result<Self, String> {
        let id = LOGIN_STATE
            .lock()
            .map_err(|_| "state_failed".to_string())?
            .begin()?;
        Ok(Self(id))
    }
}
impl Drop for Attempt {
    fn drop(&mut self) {
        if let Ok(mut state) = LOGIN_STATE.lock() {
            state.finish(self.0);
        }
    }
}

fn diagnostic(app: &AppHandle, attempt: u64, mode: Option<Mode>, event: &str) {
    // All call sites use fixed codes. No URLs, cookies, response bodies or account IDs.
    if let Ok(directory) = crate::desktop_log::current_directory(app) {
        if fs::create_dir_all(&directory).is_ok() {
            if let Ok(mut file) = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(directory.join("desktop.log"))
            {
                let timestamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                let _ = writeln!(
                    file,
                    "{}",
                    serde_json::json!({"event":"weibo_login", "at_ms":timestamp, "attempt":attempt, "mode":mode.map(Mode::code), "phase":event})
                );
            }
        }
    }
}

/// What the UI learns about a completed login. Deliberately carries no cookie material.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct LoginSummary {
    pub cookie_count: usize,
    pub has_session: bool,
}

/// Normalises a cookie domain for comparison: WKWebView hands back `weibo.com` while
/// Chromium-style stores keep the leading dot (`.weibo.com`), and both reach this code.
fn normalize_domain(domain: &str) -> &str {
    domain.trim_start_matches('.')
}

fn matches_session_domain(domain: &str) -> bool {
    let host = normalize_domain(domain);
    SESSION_DOMAINS
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
}

pub fn is_navigable_host(host: &str) -> bool {
    NAVIGABLE_DOMAINS
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
}

/// Where Weibo sends a browser whose cookies cannot be turned into a session: its sign-in page,
/// or the visitor system that anonymous home-page loads end on.
fn is_sign_in_page(url: &tauri::Url) -> bool {
    url.host_str() == Some("passport.weibo.com")
        && (url.path().starts_with("/sso/signin") || url.path().starts_with("/visitor"))
}

/// Builds the `Cookie:` header from everything the WebView holds.
///
/// It takes the *whole* cookie store on purpose. `WebviewWindow::cookies_for_url` compares domains
/// by exact string equality with no parent/subdomain logic, so asking it for `api.weibo.com` — the
/// host this app actually calls — returns nothing at all, and login would silently produce an
/// empty credential (ADR-0005 §III). Filtering here is the fix.
///
/// SSO can update domains at different times. Prefer the API host, then weibo.com, then Sina.
/// Sort names so a native-store enumeration change does not look like a new login candidate.
pub fn build_cookie_header<'a, I>(cookies: I) -> String
where
    I: IntoIterator<Item = (&'a str, &'a str, &'a str)>,
{
    let mut taken = std::collections::BTreeMap::new();
    for (name, value, domain) in cookies {
        if name.is_empty() || value.is_empty() || !matches_session_domain(domain) {
            continue;
        }
        let priority = match normalize_domain(domain) {
            "api.weibo.com" => 0,
            "weibo.com" => 1,
            "sina.com.cn" => 2,
            _ => 3,
        };
        let entry = taken.entry(name).or_insert((priority, value));
        if priority < entry.0 {
            *entry = (priority, value);
        }
    }
    taken
        .into_iter()
        .map(|(name, (_, value))| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn session_file(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("could not resolve the application data directory: {error}"))?;
    Ok(directory.join("weibo-session.json"))
}

/// A file from before data stores existed, or one this code cannot read, has no jar to renew.
fn read_session(path: &Path) -> Option<StoredSession> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn format_store(store: &StoreId) -> String {
    store.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn parse_store(text: &str) -> Option<StoreId> {
    if text.len() != 32 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut store = [0u8; 16];
    for (index, byte) in store.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(store)
}

/// A random RFC 4122 version-4 identifier; the store name must not be guessable or reused.
fn new_store() -> Result<StoreId, String> {
    Ok(*uuid::Uuid::new_v4().as_bytes())
}

/// Writes the session atomically, so an interrupted write cannot leave a half-written cookie
/// that the server would then send upstream. Permissions are tightened before the rename, never
/// after, so the file is never briefly world-readable.
fn write_session(path: &Path, session: &StoredSession) -> Result<(), String> {
    let directory = path
        .parent()
        .ok_or_else(|| "session path has no parent directory".to_string())?;
    fs::create_dir_all(directory)
        .map_err(|error| format!("could not create {directory:?}: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|_| "could not restrict session directory".to_string())?;
    }

    let body = serde_json::to_string(session)
        .map_err(|error| format!("could not encode the session: {error}"))?;
    let temporary = directory.join("weibo-session.json.tmp");
    {
        let mut file = fs::File::create(&temporary)
            .map_err(|error| format!("could not open the temporary session file: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|error| format!("could not restrict the session file: {error}"))?;
        }
        file.write_all(body.as_bytes())
            .map_err(|error| format!("could not write the session file: {error}"))?;
        file.sync_all()
            .map_err(|error| format!("could not flush the session file: {error}"))?;
    }
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("could not install the session file: {error}")
    })
}

struct WindowHost {
    app: AppHandle,
    window: tauri::WebviewWindow,
    id: u64,
    mode: Mode,
    store: StoreId,
    sign_in_reached: Arc<AtomicBool>,
}
impl LoginHost for WindowHost {
    fn is_open(&self) -> bool {
        let current = LOGIN_STATE
            .lock()
            .map(|state| state.active == Some(self.id))
            .unwrap_or(false);
        current
            && self
                .app
                .get_webview_window(&label(self.id, self.mode))
                .is_some()
    }
    fn needs_user(&self) -> bool {
        // An interactive window starts on the sign-in page; there the user is the next step.
        self.mode == Mode::Silent && self.sign_in_reached.load(Ordering::Relaxed)
    }
    fn candidate(&self) -> Result<String, String> {
        let cookies = self
            .window
            .cookies()
            .map_err(|_| "cookie_read_failed".to_string())?;
        Ok(build_cookie_header(cookies.iter().map(|cookie| {
            (
                cookie.name(),
                cookie.value(),
                cookie.domain().unwrap_or_default(),
            )
        })))
    }
    fn commit(&self, header: &str, uid: &str) -> Result<(), String> {
        if self
            .app
            .get_webview_window(&label(self.id, self.mode))
            .is_none()
        {
            return Err("cancelled".into());
        }
        let session = StoredSession {
            cookie: header.into(),
            uid: uid.into(),
            store: format_store(&self.store),
        };
        let state = LOGIN_STATE.lock().map_err(|_| "state_failed".to_string())?;
        state.commit(
            self.id,
            &session_file(&self.app).map_err(|_| "save_failed".to_string())?,
            &session,
        )
    }
    fn phase(&self, phase: Phase) {
        let (code, title) = match phase {
            Phase::Waiting => ("waiting", "微博登录 · 请完成登录"),
            Phase::Checking => ("checking", "微博登录 · 正在验证登录状态"),
            Phase::Rejected => ("rejected", "微博登录 · 凭证未通过验证，请继续登录"),
            Phase::Offline => ("unavailable", "微博登录 · 暂时无法验证，稍后自动重试"),
        };
        diagnostic(&self.app, self.id, Some(self.mode), code);
        let _ = self.window.set_title(title);
    }
}

/// Shared with the native regression probe. No capability grants apply to these windows, so the
/// remote Weibo pages they show can reach no Tauri command.
pub(crate) fn build_login_window(
    app: &AppHandle,
    label: String,
    url: WebviewUrl,
    store: StoreId,
    sign_in_reached: Arc<AtomicBool>,
) -> Result<tauri::WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(app, label, url);
    #[cfg(target_os = "macos")]
    let builder = builder.data_store_identifier(store);
    #[cfg(windows)]
    let builder = builder.data_directory(profile_root(app)?.join(format_store(&store)));
    builder
        .visible(false)
        .title("微博登录")
        .inner_size(980.0, 720.0)
        .min_inner_size(720.0, 560.0)
        .on_navigation(move |target| {
            if is_sign_in_page(target) {
                sign_in_reached.store(true, Ordering::Relaxed);
            }
            target.host_str().is_some_and(is_navigable_host)
        })
        .build()
        .map_err(|_| "window_failed".to_string())
}

/// Runs one window over one data store until the flow settles, then closes the window.
async fn attempt_in(
    app: &AppHandle,
    id: u64,
    mode: Mode,
    store: StoreId,
    validator: &UpstreamValidator,
    timeout: Duration,
) -> Result<usize, String> {
    let url = match mode {
        Mode::Interactive => LOGIN_URL,
        Mode::Silent => HOME_URL,
    };
    let sign_in_reached = Arc::new(AtomicBool::new(false));
    let window = build_login_window(
        app,
        label(id, mode),
        WebviewUrl::External(url.parse().unwrap()),
        store,
        sign_in_reached.clone(),
    )?;
    if mode == Mode::Interactive {
        if window.show().is_err() {
            let _ = window.close();
            return Err("window_failed".into());
        }
        let _ = window.set_focus();
    }
    let host = WindowHost {
        app: app.clone(),
        window,
        id,
        mode,
        store,
        sign_in_reached,
    };
    let result = login_flow::run(&host, validator, timeout).await;
    if host.window.close().is_err() {
        diagnostic(app, id, Some(mode), "close_failed");
    }
    result
}

/// Login and renewal. A silent attempt only ever uses the saved session's jar and never shows a
/// window. An interactive attempt tries that first, so a renewable session needs no user at all,
/// and otherwise signs in on Weibo's page inside a brand-new store: an old account's cookies can
/// never leak into a different sign-in.
async fn authenticate(app: &AppHandle, mode: Mode) -> Result<LoginSummary, String> {
    let attempt = Attempt::begin()?;
    diagnostic(app, attempt.0, Some(mode), "started");
    let result = authenticate_in(app, attempt.0, mode).await;
    diagnostic(
        app,
        attempt.0,
        Some(mode),
        match &result {
            Ok(_) => "verified_and_saved",
            Err(code) => code.as_str(),
        },
    );
    result.map(|cookie_count| LoginSummary {
        cookie_count,
        has_session: true,
    })
}

async fn authenticate_in(app: &AppHandle, id: u64, mode: Mode) -> Result<usize, String> {
    let validator = UpstreamValidator::new()?;
    let saved = read_session(&session_file(app)?).and_then(|session| parse_store(&session.store));
    let silent_timeout = match mode {
        Mode::Interactive => SILENT_BEFORE_LOGIN_TIMEOUT,
        Mode::Silent => SILENT_TIMEOUT,
    };
    let renewed = match saved {
        Some(store) => attempt_in(app, id, Mode::Silent, store, &validator, silent_timeout).await,
        None => Err("login_required".into()),
    };
    let renewed = renewed.map_err(|code| match code.as_str() {
        // Nothing went wrong on the way; the jar simply holds no session Weibo will renew.
        "timeout" => "login_required".to_string(),
        _ => code,
    });
    match (&renewed, mode) {
        (Err(code), Mode::Interactive) if code == "login_required" || code == "unavailable" => {}
        _ => return renewed,
    }
    let store = new_store()?;
    let result = attempt_in(app, id, Mode::Interactive, store, &validator, LOGIN_TIMEOUT).await;
    if result.is_ok() {
        if let Some(previous) = saved {
            remove_store(app, previous).await;
        }
    }
    result
}

/// Best-effort cleanup; a store that outlives this is pruned on the next start. A store is never
/// reused once its session is gone, so isolation does not depend on this succeeding.
#[cfg(windows)]
fn profile_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|_| "store_failed".to_string())?
        .join("login-profiles"))
}

pub(crate) async fn remove_store(app: &AppHandle, store: StoreId) -> bool {
    // WebKit refuses to delete a store while a closing window still holds it.
    for _ in 0..10 {
        #[cfg(target_os = "macos")]
        let removed = app.remove_data_store(store).await.is_ok();
        #[cfg(windows)]
        let removed = match profile_root(app) {
            Ok(root) => match fs::remove_dir_all(root.join(format_store(&store))) {
                Ok(()) => true,
                Err(error) => error.kind() == std::io::ErrorKind::NotFound,
            },
            Err(_) => return false,
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let removed = true;
        if removed {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    false
}

async fn prune_stores(app: &AppHandle) {
    let Ok(_attempt) = Attempt::begin() else {
        return;
    };
    let keep = session_file(app)
        .ok()
        .and_then(|path| read_session(&path))
        .and_then(|session| parse_store(&session.store));
    #[cfg(windows)]
    if let Ok(entries) =
        profile_root(app).and_then(|root| fs::read_dir(root).map_err(|e| e.to_string()))
    {
        for entry in entries.flatten() {
            if let Some(store) = entry.file_name().to_str().and_then(parse_store) {
                if Some(store) != keep {
                    remove_store(app, store).await;
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(stores) = app.fetch_data_store_identifiers().await {
        for store in stores.into_iter().filter(|store| Some(*store) != keep) {
            let _ = app.remove_data_store(store).await;
        }
    }
}

/// Whether the background loop should renew now: the session has not been rewritten for
/// `RENEW_AFTER`, and a failed attempt is not retried more often than `RENEW_RETRY`. Wall-clock
/// time, because a monotonic timer stops while the Mac sleeps.
fn renewal_due(saved_at: SystemTime, last_attempt: Option<SystemTime>, now: SystemTime) -> bool {
    let elapsed = |since: SystemTime| now.duration_since(since).unwrap_or_default();
    elapsed(saved_at) >= RENEW_AFTER
        && last_attempt.map_or(true, |attempted| elapsed(attempted) >= RENEW_RETRY)
}

/// Keeps the session alive while the app runs, so neither the UI nor the CLI ever meets an
/// expired session that Weibo would have renewed for a browser.
pub fn start_renewal(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        // WebKit crashes if a data store is removed before its run loop exists; by now the main
        // window has long been created.
        tokio::time::sleep(RENEW_FIRST_CHECK).await;
        prune_stores(&app).await;
        let mut last_attempt = None;
        loop {
            let saved_at = session_file(&app)
                .ok()
                .and_then(|path| fs::metadata(path).ok())
                .and_then(|metadata| metadata.modified().ok());
            let now = SystemTime::now();
            if saved_at.is_some_and(|saved_at| renewal_due(saved_at, last_attempt, now)) {
                last_attempt = Some(now);
                let _ = authenticate(&app, Mode::Silent).await;
            }
            tokio::time::sleep(RENEW_CHECK).await;
        }
    });
}

#[tauri::command]
pub async fn start_weibo_login(app: AppHandle) -> Result<LoginSummary, String> {
    authenticate(&app, Mode::Interactive).await
}

/// Renews the saved session without showing anything; `login_required` means only the user can.
#[tauri::command]
pub async fn renew_weibo_session(app: AppHandle) -> Result<LoginSummary, String> {
    authenticate(&app, Mode::Silent).await
}

/// Logout invalidates any in-flight attempt before removing the saved session, then deletes the
/// session's cookie jar so nothing can renew it.
#[tauri::command]
pub async fn weibo_logout(app: AppHandle) -> Result<(), String> {
    let path = session_file(&app)?;
    let (active, result) = {
        let mut state = LOGIN_STATE.lock().map_err(|_| "state_failed".to_string())?;
        state.logout(&path)
    };
    if let Some(id) = active {
        for mode in [Mode::Interactive, Mode::Silent] {
            if let Some(window) = app.get_webview_window(&label(id, mode)) {
                if window.close().is_err() {
                    diagnostic(&app, id, Some(mode), "close_failed");
                }
            }
        }
    }
    diagnostic(
        &app,
        active.unwrap_or(0),
        None,
        if result.is_ok() {
            "logged_out"
        } else {
            "logout_failed"
        },
    );
    if let Ok(Some(store)) = result {
        remove_store(&app, store).await;
    }
    result.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_login_is_rejected_and_old_completion_cannot_finish_new_attempt() {
        let mut state = LoginState::default();
        let first = state.begin().unwrap();
        assert_eq!(state.begin(), Err("already_running".into()));
        assert_eq!(state.cancel(), Some(first));
        let second = state.begin().unwrap();
        assert_ne!(first, second);
        state.finish(first);
        assert_eq!(state.active, Some(second));
        state.finish(second);
        assert_eq!(state.active, None);
    }

    const STORE: StoreId = [0xab; 16];

    fn session(cookie: &str) -> StoredSession {
        StoredSession {
            cookie: cookie.into(),
            uid: "5551234".into(),
            store: format_store(&STORE),
        }
    }

    #[test]
    fn logout_prevents_late_commit_and_new_attempt_remains_independent() {
        let directory =
            std::env::temp_dir().join(format!("weibo-logout-test-{}", std::process::id()));
        let path = directory.join("weibo-session.json");
        let mut state = LoginState::default();
        let first = state.begin().unwrap();
        state
            .commit(first, &path, &session("SUB=verified-old"))
            .unwrap();
        assert!(path.exists());
        // Logout hands back the jar it orphaned so the caller can delete it.
        assert_eq!(state.logout(&path), (Some(first), Ok(Some(STORE))));
        assert!(!path.exists());
        assert_eq!(
            state.commit(first, &path, &session("SUB=late")),
            Err("cancelled".into())
        );
        let second = state.begin().unwrap();
        state.finish(first);
        assert_eq!(
            state.commit(first, &path, &session("SUB=late")),
            Err("cancelled".into())
        );
        state
            .commit(second, &path, &session("SUB=verified-new"))
            .unwrap();
        assert!(fs::read_to_string(&path).unwrap().contains("verified-new"));
        assert_eq!(state.logout(&path).1, Ok(Some(STORE)));
        assert_eq!(state.logout(&path).1, Ok(None));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn logout_failure_still_cancels_the_pending_login_and_is_reported() {
        let directory =
            std::env::temp_dir().join(format!("weibo-logout-failure-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let mut state = LoginState::default();
        let id = state.begin().unwrap();
        assert_eq!(
            state.logout(&directory),
            (Some(id), Err("logout_failed".into()))
        );
        assert!(state.active.is_none());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn keeps_session_cookies_from_both_weibo_and_sina() {
        // A real logged-in store holds SUB/SUBP under both sites; dropping either half is how a
        // login ends up looking successful while every upstream call returns 401.
        let header = build_cookie_header(vec![
            ("SUB", "aaa", ".weibo.com"),
            ("SUBP", "bbb", "sina.com.cn"),
            ("SINAGLOBAL", "ccc", ".sina.com.cn"),
        ]);
        assert_eq!(header, "SINAGLOBAL=ccc; SUB=aaa; SUBP=bbb");
    }

    #[test]
    fn conflicting_domain_credentials_have_stable_api_host_precedence() {
        let cookies = vec![
            ("SUB", "sina", ".sina.com.cn"),
            ("SUB", "weibo", ".weibo.com"),
            ("SUB", "api", "api.weibo.com"),
        ];
        assert_eq!(build_cookie_header(cookies.clone()), "SUB=api");
        assert_eq!(build_cookie_header(cookies.into_iter().rev()), "SUB=api");
    }

    #[test]
    fn treats_dotted_and_bare_domains_the_same() {
        // WKWebView normalises the leading dot away, Chromium-style stores keep it.
        assert!(matches_session_domain(".weibo.com"));
        assert!(matches_session_domain("weibo.com"));
        assert!(matches_session_domain("api.weibo.com"));
        assert!(matches_session_domain(".passport.weibo.com"));
        assert!(matches_session_domain("login.sina.com.cn"));
    }

    #[test]
    fn rejects_unrelated_and_lookalike_domains() {
        assert!(!matches_session_domain("example.com"));
        assert!(!matches_session_domain("notweibo.com"));
        assert!(!matches_session_domain("weibo.com.evil.test"));
    }

    #[test]
    fn drops_empty_names_and_values_and_deduplicates() {
        let header = build_cookie_header(vec![
            ("SUB", "first", ".weibo.com"),
            ("SUB", "second", ".sina.com.cn"),
            ("EMPTY", "", ".weibo.com"),
            ("", "novalue", ".weibo.com"),
        ]);
        assert_eq!(header, "SUB=first");
    }

    #[test]
    fn a_store_without_sub_is_not_a_candidate() {
        // Cookie presence is only a precondition for upstream validation.
        let header = build_cookie_header(vec![
            ("SINAGLOBAL", "x", ".weibo.com"),
            ("XSRF-TOKEN", "y", "weibo.com"),
        ]);
        assert!(!header.is_empty());
        assert!(!login_flow::has_candidate(&header));
    }

    #[test]
    fn a_store_with_a_non_empty_sub_is_only_a_candidate() {
        assert!(login_flow::has_candidate("SINAGLOBAL=x; SUB=abc; SUBP=def"));
        assert!(!login_flow::has_candidate("SUB=; SUBP=def"));
        assert!(!login_flow::has_candidate("SUBP=def"));
        // A name merely ending in SUB must not be mistaken for it.
        assert!(!login_flow::has_candidate("XSUB=abc"));
    }

    #[test]
    fn login_window_navigation_is_limited_to_weibo() {
        assert!(is_navigable_host("passport.weibo.com"));
        assert!(is_navigable_host("login.sina.com.cn"));
        assert!(is_navigable_host("weibo.cn"));
        assert!(!is_navigable_host("evil.test"));
        assert!(!is_navigable_host("weibo.com.evil.test"));
    }

    #[test]
    fn failed_replacement_preserves_the_previous_session_and_reports_failure() {
        let directory =
            std::env::temp_dir().join(format!("weibo-save-failure-{}", std::process::id()));
        let path = directory.join("weibo-session.json");
        let mut state = LoginState::default();
        let id = state.begin().unwrap();
        state.commit(id, &path, &session("SUB=previous")).unwrap();
        fs::create_dir(directory.join("weibo-session.json.tmp")).unwrap();
        assert_eq!(
            state.commit(id, &path, &session("SUB=replacement")),
            Err("save_failed".into())
        );
        assert_eq!(read_session(&path), Some(session("SUB=previous")));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn session_file_is_written_atomically_with_tight_permissions() {
        let directory =
            std::env::temp_dir().join(format!("weibo-login-test-{}", std::process::id()));
        let path = directory.join("weibo-session.json");
        write_session(&path, &session("SUB=abc")).expect("write should succeed");

        // The Node server reads exactly these three fields (src/server/weibo/session.ts).
        let body = fs::read_to_string(&path).expect("file should exist");
        assert_eq!(
            body,
            "{\"cookie\":\"SUB=abc\",\"uid\":\"5551234\",\"store\":\"abababababababababababababababab\"}"
        );
        assert!(!directory.join("weibo-session.json.tmp").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_session_without_a_readable_store_has_no_jar_to_renew() {
        let directory =
            std::env::temp_dir().join(format!("weibo-legacy-session-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("weibo-session.json");
        fs::write(&path, "{\"cookie\":\"SUB=from-before-data-stores\"}").unwrap();
        assert_eq!(read_session(&path), None);
        fs::write(
            &path,
            "{\"cookie\":\"SUB=x\",\"uid\":\"1\",\"store\":\"zz\"}",
        )
        .unwrap();
        let saved = read_session(&path).unwrap();
        assert_eq!(parse_store(&saved.store), None);
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn store_identifiers_round_trip_and_are_fresh_version_4_uuids() {
        let store = new_store().unwrap();
        assert_eq!(parse_store(&format_store(&store)), Some(store));
        assert_eq!(store[6] >> 4, 4);
        assert_eq!(store[8] >> 6, 0b10);
        assert_ne!(new_store().unwrap(), store);
        assert_eq!(parse_store("ab"), None);
        assert_eq!(parse_store(&"g".repeat(32)), None);
    }

    #[test]
    fn renewal_runs_twice_a_day_and_backs_off_after_a_failed_attempt() {
        let saved = UNIX_EPOCH + Duration::from_secs(1_000_000);
        let hours = |count: u64| Duration::from_secs(count * 60 * 60);
        assert!(!renewal_due(saved, None, saved + hours(11)));
        assert!(renewal_due(saved, None, saved + hours(12)));
        let attempted = saved + hours(12);
        assert!(!renewal_due(saved, Some(attempted), attempted + hours(1)));
        assert!(renewal_due(saved, Some(attempted), attempted + hours(2)));
        // A clock that moved backwards never triggers a renewal storm.
        assert!(!renewal_due(saved, None, saved - hours(1)));
    }

    #[test]
    fn only_weibo_sign_in_and_visitor_pages_mean_a_person_is_needed() {
        let page = |url: &str| is_sign_in_page(&url.parse().unwrap());
        assert!(page("https://passport.weibo.com/sso/signin?entry=miniblog"));
        assert!(page(
            "https://passport.weibo.com/visitor/visitor?entry=miniblog"
        ));
        // Single sign-on passes through these while it renews a session.
        assert!(!page("https://login.sina.com.cn/sso/login.php?gateway=1"));
        assert!(!page(
            "https://passport.weibo.com/sso/crossdomain?action=login"
        ));
        assert!(!page("https://weibo.com/"));
        assert!(!page("https://evil.test/sso/signin"));
    }
}
