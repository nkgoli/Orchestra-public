//! UI-106/UI-157: main-WebView-only window presentation, behind ADR-021's shell port.
//!
//! The native frame stays enabled at startup. The first-party renderer explicitly
//! activates integrated chrome only after its accessible controls have mounted.

use serde::{Deserialize, Serialize};
use tauri::{Manager, Webview, Window};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowChromeAction {
    Activate,
    Restore,
    Drag,
    Minimize,
    ToggleMaximize,
    Close,
}

impl<'de> Deserialize<'de> for WindowChromeAction {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Derived unit enums also admit externally tagged objects. This IPC port
        // deliberately admits only one exact string, never an alternate shape.
        let action = String::deserialize(deserializer)?;
        match action.as_str() {
            "activate" => Ok(Self::Activate),
            "restore" => Ok(Self::Restore),
            "drag" => Ok(Self::Drag),
            "minimize" => Ok(Self::Minimize),
            "toggleMaximize" => Ok(Self::ToggleMaximize),
            "close" => Ok(Self::Close),
            _ => Err(serde::de::Error::custom("WINDOW_CHROME_ACTION_INVALID")),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChromeObservation {
    supported: bool,
    development: bool,
    decorated: bool,
    maximized: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WindowChromeRequest {
    action: WindowChromeAction,
}

#[tauri::command]
pub async fn window_chrome_observe(
    webview: Webview,
) -> Result<WindowChromeObservation, &'static str> {
    let window = authorized_main_window(&webview)?;
    Ok(WindowChromeObservation {
        supported: cfg!(windows),
        development: cfg!(feature = "development-bundle"),
        decorated: window
            .is_decorated()
            .map_err(|_| "WINDOW_CHROME_OBSERVE_FAILED")?,
        maximized: window
            .is_maximized()
            .map_err(|_| "WINDOW_CHROME_OBSERVE_FAILED")?,
    })
}

#[tauri::command]
pub async fn window_chrome_request(
    webview: Webview,
    request: WindowChromeRequest,
) -> Result<(), &'static str> {
    let window = authorized_main_window(&webview)?;
    request_window_action(&window, request.action)
}

pub(crate) fn authorized_main_window(webview: &Webview) -> Result<Window, &'static str> {
    let window = webview.window();
    // Child Preview/browser WebViews also live in the main window. Checking only
    // the parent window would accidentally give untrusted content chrome authority.
    validate_caller_labels(webview.label(), window.label())?;
    let url = webview.url().map_err(|_| "WINDOW_CHROME_CALLER_DENIED")?;
    let configured_dev_url = if cfg!(debug_assertions) {
        webview.app_handle().config().build.dev_url.as_ref()
    } else {
        None
    };
    if !is_application_origin(&url, configured_dev_url) {
        return Err("WINDOW_CHROME_CALLER_DENIED");
    }
    Ok(window)
}

fn validate_caller_labels(webview_label: &str, window_label: &str) -> Result<(), &'static str> {
    if webview_label == "main" && window_label == "main" {
        Ok(())
    } else {
        Err("WINDOW_CHROME_CALLER_DENIED")
    }
}

fn is_application_origin(url: &tauri::Url, configured_dev_url: Option<&tauri::Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let packaged_origin = url.port().is_none()
        && matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
        );
    packaged_origin
        || configured_dev_url.is_some_and(|configured| url.origin() == configured.origin())
}

#[cfg(windows)]
fn request_window_action(window: &Window, action: WindowChromeAction) -> Result<(), &'static str> {
    let result = match action {
        WindowChromeAction::Activate => window.set_decorations(false),
        WindowChromeAction::Restore => window.set_decorations(true),
        WindowChromeAction::Drag => window.start_dragging(),
        WindowChromeAction::Minimize => window.minimize(),
        WindowChromeAction::ToggleMaximize => {
            if window
                .is_maximized()
                .map_err(|_| "WINDOW_CHROME_OBSERVE_FAILED")?
            {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        // close() emits CloseRequested. lib.rs keeps the tray and independent
        // sidecar alive by intercepting that event; destroy()/exit() must not be used.
        WindowChromeAction::Close => window.close(),
    };
    result.map_err(|_| "WINDOW_CHROME_ACTION_FAILED")
}

#[cfg(not(windows))]

fn request_window_action(
    _window: &Window,
    _action: WindowChromeAction,
) -> Result<(), &'static str> {
    Err("WINDOW_CHROME_UNSUPPORTED")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]

    fn ui_106_accepts_only_the_exact_chrome_action_vocabulary() {
        assert_eq!(
            from_value::<WindowChromeRequest>(json!({ "action": "close" }))
                .unwrap()
                .action,
            WindowChromeAction::Close
        );
        for value in [
            json!({ "action": "close", "window": "main" }),
            json!({ "action": "close", "args": [] }),
            json!({}),
        ] {
            assert!(from_value::<WindowChromeRequest>(value).is_err());
        }
        for (wire, expected) in [
            ("activate", WindowChromeAction::Activate),
            ("restore", WindowChromeAction::Restore),
            ("drag", WindowChromeAction::Drag),
            ("minimize", WindowChromeAction::Minimize),
            ("toggleMaximize", WindowChromeAction::ToggleMaximize),
            ("close", WindowChromeAction::Close),
        ] {
            assert_eq!(
                from_value::<WindowChromeAction>(json!(wire)).unwrap(),
                expected
            );
        }
        for value in [
            json!("destroy"),
            json!("exit"),
            json!("setDecorations"),
            json!("toggle_maximize"),
            json!("Close"),
            json!({ "close": null }),
            json!(null),
        ] {
            assert!(from_value::<WindowChromeAction>(value).is_err());
        }
    }

    #[test]

    fn ui_106_denies_child_webviews_even_when_the_parent_is_main() {
        assert!(validate_caller_labels("main", "main").is_ok());
        for (webview, window) in [
            ("delivery-preview", "main"),
            ("browser-tab", "main"),
            ("main", "secondary"),
            ("", "main"),
            ("main", ""),
            ("Main", "main"),
        ] {
            assert_eq!(
                validate_caller_labels(webview, window),
                Err("WINDOW_CHROME_CALLER_DENIED")
            );
        }
    }

    #[test]

    fn ui_106_admits_packaged_app_origins_without_remote_or_preview_origins() {
        for url in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
        ] {
            assert!(is_application_origin(
                &tauri::Url::parse(url).unwrap(),
                None
            ));
        }
        for url in [
            "https://example.com/",
            "http://127.0.0.1:1420/",
            "http://127.0.0.1:49812/preview/session/",
            "http://tauri.localhost:4000/",
            "http://tauri.localhost.evil.example/",
            "http://user:secret@tauri.localhost/",
            "file:///index.html",
        ] {
            assert!(!is_application_origin(
                &tauri::Url::parse(url).unwrap(),
                None
            ));
        }
    }

    #[test]

    fn ui_106_development_admission_is_bound_to_the_exact_configured_origin() {
        let dev = tauri::Url::parse("http://127.0.0.1:1420/").unwrap();
        assert!(is_application_origin(
            &tauri::Url::parse("http://127.0.0.1:1420/index.html").unwrap(),
            Some(&dev)
        ));
        for url in [
            "http://127.0.0.1:1421/",
            "http://localhost:1420/",
            "https://127.0.0.1:1420/",
            "http://user@127.0.0.1:1420/",
        ] {
            assert!(!is_application_origin(
                &tauri::Url::parse(url).unwrap(),
                Some(&dev)
            ));
        }
    }

    #[test]

    fn ui_157_observation_contains_only_bounded_presentation_facts() {
        assert_eq!(
            to_value(WindowChromeObservation {
                supported: true,
                development: true,
                decorated: false,
                maximized: true,
            })
            .unwrap(),
            json!({ "supported": true, "development": true, "decorated": false, "maximized": true })
        );
    }
}
