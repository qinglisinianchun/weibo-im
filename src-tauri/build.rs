fn main() {
    // The Tauri executable has its own manifest. Cargo examples need Common Controls v6
    // as well, because the Windows webview depends on TaskDialogIndirect.
    if std::env::var("TARGET").is_ok_and(|target| target.ends_with("windows-msvc")) {
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!(
            r#"cargo:rustc-link-arg-examples=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"#
        );
    }
    // Declaring the app's own commands is what generates their `allow-*` permissions. Without it
    // the capability cannot name them, and Tauri rejects every call from the main window — which
    // is a *remote* origin (the loopback Next server), and therefore always ACL-checked.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "check_desktop_update",
            "reveal_desktop_log",
            "copy_original_image",
            "install_desktop_update",
            "start_weibo_login",
            "renew_weibo_session",
            "weibo_logout",
            "get_agent_settings",
            "save_custom_agent",
            "remove_desktop_agent",
        ]),
    ))
    .expect("failed to run tauri-build");
}
