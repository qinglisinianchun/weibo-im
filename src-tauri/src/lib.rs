mod agent_settings;
mod desktop_log;
mod image_clipboard;
mod login;
mod login_env;
mod login_flow;
mod login_validation;
mod notification_diagnostics;
mod runtime;
mod update;
#[cfg(windows)]
mod windows_desktop;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
fn reveal_desktop_log(app: tauri::AppHandle) -> Result<(), &'static str> {
    let path = desktop_log::current_directory(&app)?.join("desktop.log");
    match path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => {
            #[cfg(windows)]
            {
                windows_desktop::reveal_log(&path)
            }
            #[cfg(not(windows))]
            {
                tauri_plugin_opener::reveal_item_in_dir(path).map_err(|_| "unavailable")
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err("missing"),
        _ => Err("unavailable"),
    }
}

fn configured_dev_url(url: Option<tauri::Url>) -> std::io::Result<tauri::Url> {
    url.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Tauri build.devUrl is required for a debug window",
        )
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            windows_desktop::show_main(app)
        }))
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_filter(|label| label == "main")
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        );
    let app = builder
        .manage(image_clipboard::ClipboardFile::default())
        .manage(update::PendingUpdate::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        // The WebView has no usable Web Notification API of its own (WKWebView omits it
        // entirely), so new-message banners reach the notification centre through this plugin.
        // `capabilities/notification.json` is what lets the loopback page call it.
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            update::check_desktop_update,
            reveal_desktop_log,
            image_clipboard::copy_original_image,
            update::install_desktop_update,
            login::start_weibo_login,
            login::renew_weibo_session,
            login::weibo_logout,
            agent_settings::get_agent_settings,
            agent_settings::save_custom_agent,
            agent_settings::remove_desktop_agent,
            notification_diagnostics::record_notification_diagnostic
        ])
        .setup(|app| {
            if let Err(error) = setup_desktop(app) {
                // Tauri panics if setup returns Err from the native launch callback.
                let busy = error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::AddrInUse);
                #[cfg(target_os = "macos")]
                if busy && activate_existing_instance(app) {
                    app.handle().exit(0);
                    return Ok(());
                }
                report_startup_failure(app, error.as_ref(), busy);
                app.handle().exit(1);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Desktop startup failed; see application data directory desktop.log");
    app.run(|app, event| match event {
        #[cfg(any(windows, target_os = "macos"))]
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            if let Some(window) = app.get_webview_window(&label) {
                api.prevent_close();
                if let Err(error) = window.hide() {
                    eprintln!("Could not hide main window: {error}");
                }
            }
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            if let Some(window) = app.get_webview_window("main") {
                if matches!(window.is_visible(), Ok(false)) {
                    if let Err(error) = window.show().and_then(|()| window.set_focus()) {
                        eprintln!("Could not reopen main window: {error}");
                    }
                }
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(service) = app.try_state::<runtime::DesktopRuntime>() {
                service.stop();
            }
        }
        _ => {}
    });
}

fn setup_desktop(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // The notification plugin's NSUserNotificationCenter delegate omits the optional
    // foreground-presentation callback. macOS therefore records notifications while the
    // app is frontmost but suppresses their banners. Install that one callback before the
    // main window can send anything; failure leaves the plugin's original behavior intact.
    let _ = notification_diagnostics::enable_foreground_notification_presentation();
    let (url, owner) = if cfg!(debug_assertions) {
        // The CLI can override `build.devUrl` for a parallel instance. Reading the merged
        // config here is essential: a hard-coded port can silently display an unrelated
        // local service while the intended frontend is healthy on a different port.
        (
            configured_dev_url(app.config().build.dev_url.clone())?,
            None,
        )
    } else {
        let service = runtime::DesktopRuntime::start(app.handle())?;
        (service.url.clone(), Some(service))
    };
    if let Some(service) = owner {
        app.manage(service);
    }
    let allowed_origin = url.origin();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("微博私信")
        .visible(false)
        .disable_drag_drop_handler()
        .inner_size(1080.0, 720.0)
        .min_inner_size(840.0, 560.0)
        .on_navigation(move |target| target.origin() == allowed_origin)
        .build()?;
    #[cfg(target_os = "macos")]
    {
        let name = objc2_foundation::NSString::from_str("WeiboIMMain");
        // Tauri setup runs on the main thread. The WebviewWindow owns this NSWindow.
        let native: &objc2_app_kit::NSWindow = unsafe { &*window.ns_window()?.cast() };
        native.setFrameUsingName(&name);
        native.setFrameAutosaveName(&name);
        window.with_webview(|webview| {
            // The main WKWebView owns its preferences. Enable WebKit's video fullscreen control.
            unsafe {
                let view = &*webview.inner().cast::<objc2_web_kit::WKWebView>();
                view.configuration()
                    .preferences()
                    .setElementFullscreenEnabled(true);
            }
        })?;
    }
    #[cfg(windows)]
    windows_desktop::install(app)?;
    window.show()?;
    login::start_renewal(app.handle().clone());
    Ok(())
}

#[cfg(target_os = "macos")]
fn activate_existing_instance(app: &tauri::App) -> bool {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;

    let id = NSString::from_str(&app.config().identifier);
    for other in NSRunningApplication::runningApplicationsWithBundleIdentifier(&id).iter() {
        if other.processIdentifier() == std::process::id() as i32 || other.isTerminated() {
            continue;
        }
        if let Some(path) = other.bundleURL().and_then(|url| url.to_file_path()) {
            // Ask LaunchServices to reopen the exact running copy (it may be installed elsewhere).
            // This restores its window even when the duplicate has no active window of its own.
            if std::process::Command::new("/usr/bin/open")
                .arg("-a")
                .arg(path)
                .status()
                .is_ok_and(|s| s.success())
            {
                return true;
            }
        }
    }
    false
}

fn report_startup_failure(app: &tauri::App, error: &dyn std::error::Error, busy: bool) {
    use std::io::Write;
    eprintln!("Desktop startup failed: {error}");
    // Only append window/setup failures once this instance owns a runtime.
    // A failed reservation must not make a previous or another owner's log look current.
    if app.try_state::<runtime::DesktopRuntime>().is_some() {
        if let Ok(data) = desktop_log::current_directory(app.handle()) {
            if let Ok(mut log) = std::fs::OpenOptions::new()
                .append(true)
                .open(data.join("desktop.log"))
            {
                let _ = writeln!(log, "Desktop startup failed: {error}");
            }
        }
    }
    let message = if busy {
        format!(
            "另一个客户端正在启动，或本地端口 {} 已被占用。请稍后重试。",
            runtime::PORT
        )
    } else {
        format!("启动失败：{error}")
    };
    #[cfg(target_os = "macos")]
    if let Some(main) = objc2_foundation::MainThreadMarker::new() {
        let alert = objc2_app_kit::NSAlert::new(main);
        alert.setMessageText(&objc2_foundation::NSString::from_str("Weibo IM 无法启动"));
        alert.setInformativeText(&objc2_foundation::NSString::from_str(&message));
        alert.runModal();
    }
    #[cfg(windows)]
    windows_desktop::show_startup_error(&message);
    #[cfg(not(any(windows, target_os = "macos")))]
    eprintln!("{message}");
}

#[cfg(test)]
mod tests {
    use super::configured_dev_url;

    #[test]
    fn debug_window_uses_the_configured_origin() {
        let expected: tauri::Url = "http://localhost:3108".parse().unwrap();
        assert_eq!(
            configured_dev_url(Some(expected.clone())).unwrap(),
            expected
        );
    }

    #[test]
    fn debug_window_refuses_to_guess_a_local_service() {
        assert_eq!(
            configured_dev_url(None).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
    }
}
