use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

pub fn native_architecture() -> &'static str {
    use windows_sys::Win32::{
        Foundation::HANDLE,
        System::{
            LibraryLoader::{GetModuleHandleA, GetProcAddress},
            SystemInformation::{IMAGE_FILE_MACHINE_AMD64, IMAGE_FILE_MACHINE_ARM64},
            Threading::GetCurrentProcess,
        },
    };
    let mut process = 0;
    let mut native = 0;
    // The x64 installer can run on ARM64 under emulation. Ask for the host machine.
    // Resolve the optional API at runtime so a diagnostic field cannot prevent startup.
    unsafe {
        let kernel = GetModuleHandleA(c"kernel32.dll".as_ptr().cast());
        let Some(function) = GetProcAddress(kernel, c"IsWow64Process2".as_ptr().cast()) else {
            return "unknown";
        };
        type GetMachines = unsafe extern "system" fn(HANDLE, *mut u16, *mut u16) -> i32;
        let get_machines: GetMachines = std::mem::transmute(function);
        if get_machines(GetCurrentProcess(), &mut process, &mut native) == 0 {
            return "unknown";
        }
    }
    match native {
        IMAGE_FILE_MACHINE_ARM64 => "arm64",
        IMAGE_FILE_MACHINE_AMD64 => "x86_64",
        _ => "unknown",
    }
}

pub fn reveal_log(path: &std::path::Path) -> Result<(), &'static str> {
    use std::{os::windows::ffi::OsStrExt, ptr};
    use windows_sys::Win32::{
        System::Com::{CoInitialize, CoUninitialize},
        UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems},
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // The opener plugin drops some Explorer HRESULTs. Use the single-item form
    // so the caller can distinguish a failed shell request and offer a retry.
    unsafe {
        if CoInitialize(ptr::null()).is_negative() {
            return Err("unavailable");
        }
        let item = ILCreateFromPathW(wide.as_ptr());
        let opened = !item.is_null() && SHOpenFolderAndSelectItems(item, 0, ptr::null(), 0) == 0;
        if !item.is_null() {
            ILFree(item);
        }
        CoUninitialize();
        if opened {
            Ok(())
        } else {
            Err("unavailable")
        }
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn install(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开微博私信", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出微博私信", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id("weibo-im")
        .tooltip("微博私信")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|icon, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(icon.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

pub fn show_startup_error(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let text: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = "Weibo IM 无法启动".encode_utf16().chain(Some(0)).collect();
    // The main window may not exist yet. Both strings remain valid until the dialog closes.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        )
    };
}
