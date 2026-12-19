//! Native desktop regression: uses the production login-window factory, synthetic cookies only.
//! One request goes to weibo.com/robots.txt: a reopened data store loads its persisted cookies
//! only once its network session starts, which in production is the navigation to weibo.com.
//! Run: cargo run --manifest-path src-tauri/Cargo.toml --example login-isolation
#![allow(dead_code)]
#[path = "../src/desktop_log.rs"]
mod desktop_log;
#[path = "../src/login.rs"]
mod login;
#[path = "../src/login_flow.rs"]
mod login_flow;
#[path = "../src/login_validation.rs"]
mod login_validation;

use std::sync::{atomic::AtomicBool, Arc};
use std::time::Duration;
use tauri::webview::cookie::time::{self, OffsetDateTime};
use tauri::{webview::Cookie, AppHandle, Manager, WebviewUrl, WebviewWindow};

/// Fresh identifiers each run, so an interrupted run leaves nothing a later one could observe.
fn random_store(salt: u8) -> [u8; 16] {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let mut store = nanos.to_le_bytes();
    store[15] = salt;
    store
}

fn open(app: &AppHandle, id: u64, store: [u8; 16]) -> Result<WebviewWindow, String> {
    open_at(app, id, store, "about:blank")
}

fn open_at(app: &AppHandle, id: u64, store: [u8; 16], url: &str) -> Result<WebviewWindow, String> {
    login::build_login_window(
        app,
        format!("weibo-login-{id}"),
        WebviewUrl::External(url.parse().unwrap()),
        store,
        Arc::new(AtomicBool::new(false)),
    )
}

async fn assert_cookie(window: &WebviewWindow, expected: Option<&str>) -> Result<(), String> {
    let label = window.label().to_string();
    for _ in 0..50 {
        let cookies = window
            .cookies()
            .map_err(|_| "cookie_read_failed".to_string())?;
        let value = cookies
            .iter()
            .find(|cookie| cookie.name() == "SUB")
            .map(|cookie| cookie.value());
        if value == expected {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(format!("{label}: expected SUB {expected:?}"))
}

fn seed(window: &WebviewWindow, value: &str) -> Result<(), String> {
    window
        .set_cookie(
            Cookie::build(("SUB", value))
                .domain(".weibo.com")
                .path("/")
                .secure(true)
                .http_only(true)
                // Weibo's long-lived cookies carry an expiry; only those outlive their windows.
                .expires(OffsetDateTime::now_utc() + time::Duration::days(30))
                .build(),
        )
        .map_err(|_| "cookie_seed_failed".to_string())
}

async fn close(app: &AppHandle, window: WebviewWindow) -> Result<(), String> {
    let label = window.label().to_string();
    window.close().map_err(|_| "close_failed".to_string())?;
    for _ in 0..20 {
        if app.get_webview_window(&label).is_none() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("close_timeout".into())
}

async fn remove(app: &AppHandle, store: [u8; 16]) -> Result<(), String> {
    if login::remove_store(app, store).await {
        Ok(())
    } else {
        Err("remove_store_failed".into())
    }
}

async fn probe(app: &AppHandle) -> Result<(), String> {
    let (first_store, second_store) = (random_store(1), random_store(2));
    let first = open(app, 1001, first_store)?;
    seed(&first, "synthetic-first-account")?;
    assert_cookie(&first, Some("synthetic-first-account")).await?;
    let second = open(app, 1002, second_store)?;
    assert_cookie(&second, None).await?;
    seed(&second, "synthetic-second-account")?;
    assert_cookie(&second, Some("synthetic-second-account")).await?;
    assert_cookie(&first, Some("synthetic-first-account")).await?;
    close(app, first).await?;
    close(app, second).await?;

    // Renewal depends on this: the jar outlives its window.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let reopened = open_at(app, 1003, first_store, "https://weibo.com/robots.txt")?;
    assert_cookie(&reopened, Some("synthetic-first-account")).await?;
    close(app, reopened).await?;

    // Logout depends on this: a removed store comes back empty.
    remove(app, first_store).await?;
    let fresh = open(app, 1004, first_store)?;
    assert_cookie(&fresh, None).await?;
    close(app, fresh).await?;
    remove(app, first_store).await?;
    remove(app, second_store).await?;
    println!("PASS: login data stores isolate accounts, persist across windows, and are empty once removed");
    Ok(())
}

fn main() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "com.someblue.weibo-im.login-regression".into();
    let app = tauri::Builder::default()
        .setup(|app| {
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let result = tokio::time::timeout(Duration::from_secs(60), probe(&app)).await;
                let success = matches!(result, Ok(Ok(())));
                if !success {
                    eprintln!("Native login isolation failed: {result:?}");
                }
                // Every window belongs to this isolated process; never touch the installed app.
                for (_, window) in app.webview_windows() {
                    let _ = window.close();
                }
                app.exit(if success { 0 } else { 1 });
            });
            Ok(())
        })
        .build(context)
        .expect("build native regression app");
    app.run(|_, event| {
        if let tauri::RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
}
