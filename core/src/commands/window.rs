//! Native window tweaks that Tauri doesn't expose as config.

/// Match system-drawn chrome to the app theme. `None` (the "system" theme)
/// follows the OS setting again; a forced appearance would also be what the
/// webview's `prefers-color-scheme` reports.
///
/// - macOS: the NSWindow's appearance, so the title-bar top-edge highlight and
///   traffic-light hover states blend in. Without this, a dark-themed app on a
///   default-appearance NSWindow gets a bright 1px highlight at the very top,
///   because macOS draws the highlight for *light* windows. No-op on versions
///   predating `NSAppearance`.
/// - iOS: the UIWindow's interface style, so status-bar text, the on-screen
///   keyboard, share sheets and alerts match. A dark theme on a light system
///   otherwise leaves black status-bar text on a black page.
/// - Elsewhere: no-op.
#[tauri::command]
#[specta::specta]
pub fn set_window_appearance(window: tauri::WebviewWindow, dark: Option<bool>) {
    #[cfg(target_os = "macos")]
    {
        use objc::runtime::{Object, Sel};
        use objc::{class, msg_send, sel, sel_impl};

        let ptr = match window.ns_window() {
            Ok(p) => p,
            Err(_) => return,
        };
        let ns_window = ptr as *mut Object;
        unsafe {
            let sel: Sel = sel!(setAppearance:);
            let responds: bool = msg_send![ns_window, respondsToSelector: sel];
            if !responds {
                return;
            }
            let Some(dark) = dark else {
                let inherit: *mut Object = std::ptr::null_mut();
                let _: () = msg_send![ns_window, setAppearance: inherit];
                return;
            };
            // NSAppearanceNameDarkAqua / NSAppearanceNameAqua
            let name_cls = class!(NSString);
            let name_bytes: &[u8] = if dark {
                b"NSAppearanceNameDarkAqua\0"
            } else {
                b"NSAppearanceNameAqua\0"
            };
            let name_ptr: *mut Object =
                msg_send![name_cls, stringWithUTF8String: name_bytes.as_ptr()];
            let appearance_cls = class!(NSAppearance);
            let appearance: *mut Object = msg_send![appearance_cls, appearanceNamed: name_ptr];
            if !appearance.is_null() {
                let _: () = msg_send![ns_window, setAppearance: appearance];
            }
        }
    }
    #[cfg(target_os = "ios")]
    {
        use tauri_plugin_mobile_support::MobileSupportExt;

        // This command runs on the main thread, which UIKit also needs.
        tauri::async_runtime::spawn(async move {
            let _ = window.mobile_support().set_interface_style(dark).await;
        });
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        let _ = (window, dark);
    }
}

/// Open the native WebView developer tools for this window. Desktop builds
/// enable Tauri's `devtools` feature (see Cargo.toml); the UI gates the
/// command behind Developer Mode (F12). iOS/Android have no in-app inspector:
/// debug builds are inspected remotely (Safari / Chrome), release builds not
/// at all.
#[tauri::command]
#[specta::specta]
pub fn open_devtools(window: tauri::WebviewWindow) -> Result<(), crate::error::AppError> {
    #[cfg(desktop)]
    {
        window.open_devtools();
        Ok(())
    }
    #[cfg(mobile)]
    {
        let _ = window;
        Err(crate::error::AppError::Unsupported(
            "In-app developer tools",
        ))
    }
}
