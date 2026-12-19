//! Privacy-preserving breadcrumbs for native notification delivery.
//!
//! The WebView may report only a fixed event/result pair and a short elapsed time. Notification
//! titles, bodies, account details, raw errors, and paths never cross this command boundary.

use serde::Deserialize;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_ELAPSED_MS: u64 = 60_000;

/// The desktop notification backend uses `NSUserNotificationCenter`, which suppresses banners
/// while the sending app is frontmost unless its delegate opts in. The backend already installs a
/// private `NotificationCenterDelegate` for delivery/click callbacks, so adding this optional
/// method preserves those callbacks and changes only foreground presentation.
#[cfg(target_os = "macos")]
mod foreground_presentation {
    use std::ffi::{c_char, c_void};

    type ObjcClass = *mut c_void;
    type ObjcMethod = *mut c_void;
    type ObjcSelector = *mut c_void;

    #[cfg(target_arch = "aarch64")]
    type ObjcBool = bool;
    #[cfg(not(target_arch = "aarch64"))]
    type ObjcBool = i8;

    #[cfg(target_arch = "aarch64")]
    const YES: ObjcBool = true;
    #[cfg(not(target_arch = "aarch64"))]
    const YES: ObjcBool = 1;

    const DELEGATE_CLASS: &[u8] = b"NotificationCenterDelegate\0";
    const SHOULD_PRESENT_SELECTOR: &[u8] = b"userNotificationCenter:shouldPresentNotification:\0";
    #[cfg(target_arch = "aarch64")]
    const METHOD_TYPES: &[u8] = b"B@:@@\0";
    #[cfg(not(target_arch = "aarch64"))]
    const METHOD_TYPES: &[u8] = b"c@:@@\0";

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> ObjcClass;
        fn sel_registerName(name: *const c_char) -> ObjcSelector;
        fn class_getInstanceMethod(class: ObjcClass, selector: ObjcSelector) -> ObjcMethod;
        fn class_addMethod(
            class: ObjcClass,
            selector: ObjcSelector,
            implementation: *const c_void,
            types: *const c_char,
        ) -> ObjcBool;
    }

    unsafe extern "C" fn should_present_notification(
        _delegate: *mut c_void,
        _selector: ObjcSelector,
        _center: *mut c_void,
        _notification: *mut c_void,
    ) -> ObjcBool {
        YES
    }

    fn runtime_targets() -> Option<(ObjcClass, ObjcSelector)> {
        // SAFETY: Both inputs are static NUL-terminated strings. Objective-C runtime class and
        // selector lookups are thread-safe and return stable runtime-owned pointers.
        let class = unsafe { objc_getClass(DELEGATE_CLASS.as_ptr().cast()) };
        let selector = unsafe { sel_registerName(SHOULD_PRESENT_SELECTOR.as_ptr().cast()) };
        (!class.is_null() && !selector.is_null()).then_some((class, selector))
    }

    pub fn install() -> bool {
        let Some((class, selector)) = runtime_targets() else {
            return false;
        };

        // If a future backend implements this itself, preserve its implementation.
        // SAFETY: `class` and `selector` came from the Objective-C runtime above.
        if !unsafe { class_getInstanceMethod(class, selector) }.is_null() {
            return true;
        }

        // SAFETY: The callback has the ABI described by METHOD_TYPES: BOOL return, implicit
        // object/selector arguments, followed by two Objective-C object arguments. The runtime
        // copies the method metadata and the function has process lifetime.
        unsafe {
            class_addMethod(
                class,
                selector,
                should_present_notification as *const () as *const c_void,
                METHOD_TYPES.as_ptr().cast(),
            ) == YES
        }
    }

    #[cfg(test)]
    pub fn is_installed() -> bool {
        runtime_targets().is_some_and(|(class, selector)| {
            // SAFETY: `class` and `selector` are runtime-owned valid pointers.
            !unsafe { class_getInstanceMethod(class, selector) }.is_null()
        })
    }

    #[cfg(test)]
    pub fn callback_requests_presentation() -> bool {
        // The implementation ignores all Objective-C objects and always opts into presentation.
        unsafe {
            should_present_notification(
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ) == YES
        }
    }
}

#[cfg(target_os = "macos")]
pub fn enable_foreground_notification_presentation() -> bool {
    foreground_presentation::install()
}

#[cfg(not(target_os = "macos"))]
pub fn enable_foreground_notification_presentation() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum NotificationDiagnosticEvent {
    NotificationDelivery,
}

impl NotificationDiagnosticEvent {
    fn as_str(self) -> &'static str {
        match self {
            Self::NotificationDelivery => "notification_delivery",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum NotificationDiagnosticResult {
    Submitted,
    BridgeTimeout,
    NotAllowed,
    NativeError,
}

impl NotificationDiagnosticResult {
    fn as_str(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::BridgeTimeout => "bridge_timeout",
            Self::NotAllowed => "not_allowed",
            Self::NativeError => "native_error",
        }
    }
}

fn append_diagnostic(
    directory: &Path,
    event: NotificationDiagnosticEvent,
    result: NotificationDiagnosticResult,
    elapsed_ms: u64,
) -> Result<(), &'static str> {
    if elapsed_ms > MAX_ELAPSED_MS {
        return Err("invalid_elapsed_ms");
    }

    fs::create_dir_all(directory).map_err(|_| "diagnostic_unavailable")?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("desktop.log"))
        .map_err(|_| "diagnostic_unavailable")?;
    let at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    writeln!(
        file,
        "{}",
        serde_json::json!({
            "event": event.as_str(),
            "result": result.as_str(),
            "elapsed_ms": elapsed_ms,
            "at_ms": at_ms,
        })
    )
    .map_err(|_| "diagnostic_unavailable")
}

#[tauri::command(rename_all = "camelCase")]
pub fn record_notification_diagnostic(
    app: tauri::AppHandle,
    event: NotificationDiagnosticEvent,
    result: NotificationDiagnosticResult,
    elapsed_ms: u64,
) -> Result<(), &'static str> {
    let directory =
        crate::desktop_log::current_directory(&app).map_err(|_| "diagnostic_unavailable")?;
    append_diagnostic(&directory, event, result, elapsed_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_directory(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "weibo-notification-diagnostic-{}-{name}",
            std::process::id()
        ))
    }

    #[test]
    fn writes_only_fixed_notification_fields_to_desktop_log() {
        let directory = test_directory("write");
        let _ = fs::remove_dir_all(&directory);

        append_diagnostic(
            &directory,
            NotificationDiagnosticEvent::NotificationDelivery,
            NotificationDiagnosticResult::BridgeTimeout,
            5_000,
        )
        .unwrap();

        let line = fs::read_to_string(directory.join("desktop.log")).unwrap();
        let value: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        let fields = value.as_object().unwrap();
        assert_eq!(fields.len(), 4);
        assert_eq!(value["event"], "notification_delivery");
        assert_eq!(value["result"], "bridge_timeout");
        assert_eq!(value["elapsed_ms"], 5_000);
        assert!(value["at_ms"].is_u64());

        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn rejects_unbounded_elapsed_time_before_opening_the_log() {
        let directory = test_directory("bounds");
        let _ = fs::remove_dir_all(&directory);

        assert_eq!(
            append_diagnostic(
                &directory,
                NotificationDiagnosticEvent::NotificationDelivery,
                NotificationDiagnosticResult::Submitted,
                MAX_ELAPSED_MS + 1,
            ),
            Err("invalid_elapsed_ms")
        );
        assert!(!directory.exists());
    }

    #[test]
    fn rejects_arbitrary_event_and_result_strings() {
        assert!(serde_json::from_str::<NotificationDiagnosticEvent>("\"message_body\"").is_err());
        assert!(serde_json::from_str::<NotificationDiagnosticResult>("\"raw_error\"").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn installs_the_plugin_delegates_foreground_presentation_callback() {
        assert!(enable_foreground_notification_presentation());
        assert!(foreground_presentation::is_installed());
        assert!(foreground_presentation::callback_requests_presentation());
    }
}
