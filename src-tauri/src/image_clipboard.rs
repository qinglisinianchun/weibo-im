#[derive(Default)]
pub(crate) struct ClipboardFile(std::sync::Mutex<Option<tempfile::NamedTempFile>>);

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) fn copy_original_image(
    request: tauri::ipc::Request<'_>,
    state: tauri::State<'_, ClipboardFile>,
) -> Result<(), String> {
    use objc2_app_kit::NSPasteboard;
    use objc2_foundation::{NSData, NSString};
    use std::io::Write;
    use tauri::ipc::InvokeBody;

    // File-paste consumers need a file URL; image-paste consumers need the original UTI.
    // Keep just the current private file, including while the user switches applications.
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected original image bytes".into());
    };
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("Image exceeds the clipboard size limit".into());
    }
    let (uti, extension) = if bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a") {
        ("com.compuserve.gif", ".gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("org.webmproject.webp", ".webp")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        ("public.png", ".png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        ("public.jpeg", ".jpg")
    } else {
        return Err("Unsupported clipboard image format".into());
    };
    let mut file = tempfile::Builder::new()
        .prefix("weibo-image-")
        .suffix(extension)
        .tempfile()
        .map_err(|err| err.to_string())?;
    file.write_all(bytes).map_err(|err| err.to_string())?;
    let url = tauri::Url::from_file_path(file.path()).map_err(|_| "Invalid temporary path")?;
    let mut previous = state.0.lock().map_err(|_| "Clipboard unavailable")?;
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    if !board.setData_forType(Some(&NSData::with_bytes(bytes)), &NSString::from_str(uti))
        || !board.setString_forType(
            &NSString::from_str(url.as_str()),
            &NSString::from_str("public.file-url"),
        )
    {
        return Err("Could not copy the original image".into());
    }
    *previous = Some(file);
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub(crate) fn copy_original_image() -> Result<(), String> {
    Err("Native image pasteboard is only available on macOS".into())
}
