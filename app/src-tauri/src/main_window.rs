//! Restore the desktop independently of service/Task lifetime, including a lost WebView.

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder};

#[derive(Default)]
pub(crate) struct MainWindowRecovery(Mutex<RecoveryState>);

#[derive(Default)]
struct RecoveryState {
    generation: u64,
    probing: Option<Probe>,
    probe_invalidated: bool,
    awaiting_document: bool,
    rebuilding: bool,
    quitting: bool,
    operation_id: Option<String>,
    last_recovery: Option<Instant>,
}

/// Each Open gets at most one reload and one fresh window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Probe {
    Open,
    Reload,
    Replacement,
}

#[derive(Debug, PartialEq, Eq)]
enum ProbeResult {
    Ready,
    Reload,
    Rebuild,
    Failed,
}

impl RecoveryState {
    fn created(&mut self) -> u64 {
        self.generation += 1;
        self.probing = None;
        self.rebuilding = false;
        self.generation
    }

    fn begin_probe(&mut self, kind: Probe) -> Option<u64> {
        if self.probing.is_some() || self.rebuilding || self.quitting {
            return None;
        }
        self.probing = Some(kind);
        self.probe_invalidated = false;
        // A successful reload request says nothing about whether navigation
        // occurred. The old document's root cannot satisfy this health check.
        self.awaiting_document = kind == Probe::Reload;
        Some(self.generation)
    }

    fn document_loaded(&mut self, generation: u64) {
        if generation == self.generation {
            self.awaiting_document = false;
        }
    }

    fn finish_probe(&mut self, generation: u64, healthy: bool) -> Option<ProbeResult> {
        if self.generation != generation || self.quitting {
            return None;
        }
        let kind = self.probing.take()?;
        if healthy && !self.awaiting_document && !self.probe_invalidated {
            return Some(ProbeResult::Ready);
        }
        Some(match kind {
            Probe::Open => ProbeResult::Reload,
            Probe::Reload => ProbeResult::Rebuild,
            Probe::Replacement => ProbeResult::Failed,
        })
    }

    fn rebuild(&mut self) -> bool {
        if self.rebuilding || self.quitting {
            return false;
        }
        self.generation += 1;
        self.probing = None;
        self.rebuilding = true;
        self.last_recovery = Some(Instant::now());
        true
    }

    fn recover_failed(&mut self, generation: u64, now: Instant) -> bool {
        if generation != self.generation || self.quitting || self.rebuilding {
            return false;
        }
        if self.probing.is_some() {
            // The renderer can fail after replying but before the UI thread handles
            // that reply. Let the current probe take its one recovery step. While
            // navigation is pending the old document cannot pass the probe anyway.
            if !self.awaiting_document {
                self.probe_invalidated = true;
            }
            return false;
        }
        if self
            .last_recovery
            .is_some_and(|last| now.duration_since(last) < Duration::from_secs(10))
        {
            return false;
        }
        self.last_recovery = Some(now);
        self.operation_id = Some(format!("window-{}", uuid::Uuid::new_v4()));
        true
    }
}

/// Initial creation and recovery use the same configuration and exact service CSP binding.
pub(crate) fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .ok_or(tauri::Error::WindowNotFound)?;
    let generation = app
        .state::<MainWindowRecovery>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .created();
    let window = WebviewWindowBuilder::from_config(app, config)?
        .on_web_resource_request(|_, response| {
            crate::webview_security::bind_current_service_origin(response)
        })
        .on_page_load(move |window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                window
                    .app_handle()
                    .state::<MainWindowRecovery>()
                    .0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .document_loaded(generation);
                record(window.app_handle(), "DESKTOP_WINDOW_DOCUMENT_LOADED");
            }
        })
        .build()?;
    #[cfg(windows)]
    crate::process_diagnostics::observe_main_webview(
        &window,
        app.state::<NativeDiagnostics>().inner().clone(),
        generation,
    );
    record(app, "DESKTOP_WINDOW_CREATED");
    Ok(window)
}

/// Opening never silently succeeds with no main window. A responsive renderer keeps its document and drafts.
pub(crate) fn show(app: &AppHandle) {
    show_with_trace(app, false);
}

fn show_with_trace(app: &AppHandle, continue_trace: bool) {
    {
        let state = app.state::<MainWindowRecovery>();
        let mut state = state.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.quitting || state.rebuilding {
            return;
        }
        if !continue_trace && state.probing.is_none() {
            state.operation_id = Some(format!("window-{}", uuid::Uuid::new_v4()));
        }
    }
    record(app, "DESKTOP_WINDOW_OPEN_REQUESTED");
    // A native HWND can outlive its WebView; trying to build the same label
    // without first retiring that window would fail on every later launch.
    if app.get_webview_window("main").is_none() && app.get_window("main").is_some() {
        if continue_trace {
            record(app, "DESKTOP_WINDOW_REOPEN_FAILED");
        } else {
            rebuild(app);
        }
        return;
    }
    let window = match app
        .get_webview_window("main")
        .map(Ok)
        .unwrap_or_else(|| create(app))
    {
        Ok(window) => window,
        Err(_) => {
            record(app, "DESKTOP_WINDOW_REOPEN_FAILED");
            return;
        }
    };
    if window.unminimize().and_then(|_| window.show()).is_err() {
        if continue_trace {
            record(app, "DESKTOP_WINDOW_REOPEN_FAILED");
        } else {
            rebuild(app);
        }
        return;
    }
    // Windows may decline focus stealing; that alone is not a broken WebView.
    let _ = window.set_focus();
    #[cfg(windows)]
    probe(
        app,
        window,
        if continue_trace {
            Probe::Replacement
        } else {
            Probe::Open
        },
    );
}

/// Never block the window's event loop waiting for a stalled WebView2 callback.
#[cfg(windows)]
fn root_ready(window: &WebviewWindow, deadline: Instant) -> bool {
    use std::sync::mpsc;
    use webview2_com::ExecuteScriptCompletedHandler;
    use windows::core::HSTRING;
    let (sender, receiver) = mpsc::sync_channel(1);
    let dispatched = window.with_webview(move |platform| {
        let outcome = (|| -> windows::core::Result<()> {
            let core = unsafe { platform.controller().CoreWebView2()? };
            let completion = sender.clone();
            let handler = ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
                let _ = completion.try_send(status.is_ok() && result == "true");
                Ok(())
            }));
            unsafe {
                core.ExecuteScript(
                    &HSTRING::from("document.getElementById('root')?.hasChildNodes() === true"),
                    &handler,
                )?;
            }
            Ok(())
        })();
        if outcome.is_err() {
            let _ = sender.try_send(false);
        }
    });
    dispatched.is_ok()
        && receiver
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .unwrap_or(false)
}

/// Newly navigated pages can finish loading before React mounts the shell.
/// Both waits share one deadline. A retired worker cannot affect its successor.
#[cfg(windows)]
fn wait_for_root(window: &WebviewWindow, generation: u64, kind: Probe) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    let recovery = window.app_handle().state::<MainWindowRecovery>();
    loop {
        let loaded = {
            let state = recovery.0.lock().unwrap_or_else(|e| e.into_inner());
            if state.quitting || state.generation != generation || state.probe_invalidated {
                return false;
            }
            !state.awaiting_document
        };
        if loaded && root_ready(window, deadline) {
            return true;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if kind == Probe::Open || remaining.is_zero() {
            return false;
        }
        std::thread::sleep(remaining.min(Duration::from_millis(150)));
    }
}

#[cfg(windows)]
fn probe(app: &AppHandle, window: WebviewWindow, kind: Probe) {
    let Some(generation) = app
        .state::<MainWindowRecovery>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin_probe(kind)
    else {
        return;
    };
    if kind == Probe::Reload {
        record(app, "DESKTOP_WEBVIEW_RECOVERING");
        if window.reload().is_err() {
            rebuild(app);
            return;
        }
    }
    record(app, "DESKTOP_WINDOW_PROBE_STARTED");
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let healthy = wait_for_root(&window, generation, kind);
        let dispatcher = app.clone();
        let _ = dispatcher.run_on_main_thread(move || {
            let result = app
                .state::<MainWindowRecovery>()
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .finish_probe(generation, healthy);
            match result {
                Some(ProbeResult::Ready) => record(&app, "DESKTOP_WINDOW_PROBE_READY"),
                Some(ProbeResult::Reload) => {
                    record(&app, "DESKTOP_WINDOW_PROBE_FAILED");
                    reload(&app);
                }
                Some(ProbeResult::Rebuild) => {
                    record(&app, "DESKTOP_WEBVIEW_RELOAD_TIMEOUT");
                    rebuild(&app);
                }
                Some(ProbeResult::Failed) => record(&app, "DESKTOP_WINDOW_REOPEN_FAILED"),
                None => {}
            }
        });
    });
}

#[cfg(windows)]
fn reload(app: &AppHandle) {
    match app.get_webview_window("main") {
        Some(window) => probe(app, window, Probe::Reload),
        None => rebuild(app),
    }
}

/// Ignore failures from retired controllers and bound automatic reload storms.
/// An explicit Open still probes and can recover during this short cooldown.
#[cfg(windows)]
pub(crate) fn process_failed(app: &AppHandle, generation: u64, browser_exited: bool) {
    if !app
        .state::<MainWindowRecovery>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .recover_failed(generation, Instant::now())
    {
        return;
    }
    if browser_exited {
        rebuild(app);
    } else {
        reload(app);
    }
}

/// Browser-process failure requires a fresh WebView; destruction bypasses the human's hide-on-close action.
pub(crate) fn rebuild(app: &AppHandle) {
    if !app
        .state::<MainWindowRecovery>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .rebuild()
    {
        return;
    }
    record(app, "DESKTOP_WINDOW_RECREATING");
    if let Some(window) = app.get_window("main") {
        if window.destroy().is_err() {
            app.state::<MainWindowRecovery>()
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .rebuilding = false;
            record(app, "DESKTOP_WINDOW_REOPEN_FAILED");
        }
    } else {
        destroyed(app);
    }
}

/// Tauri has removed the old label before delivering Destroyed; only then may it be reused.
pub(crate) fn destroyed(app: &AppHandle) {
    app.state::<crate::delivery_preview::DeliveryPreviewWebviewHost>()
        .parent_destroyed();
    app.state::<crate::design_view::DesignViewWebviewHost>()
        .parent_destroyed();
    app.state::<crate::browser_tab::BrowserTabWebviewHost>()
        .parent_destroyed(app);
    let requested = {
        let state = app.state::<MainWindowRecovery>();
        let mut state = state.0.lock().unwrap_or_else(|e| e.into_inner());
        let requested = state.rebuilding && !state.quitting;
        state.rebuilding = false;
        requested
    };
    if requested {
        match create(app) {
            Ok(_) => show_with_trace(app, true),
            Err(_) => record(app, "DESKTOP_WINDOW_REOPEN_FAILED"),
        }
    }
}

pub(crate) fn quitting(app: &AppHandle) {
    app.state::<MainWindowRecovery>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .quitting = true;
}

fn record(app: &AppHandle, code: &'static str) {
    let operation = app
        .state::<MainWindowRecovery>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .operation_id
        .clone();
    let severity = match code {
        "DESKTOP_WINDOW_PROBE_FAILED"
        | "DESKTOP_WINDOW_REOPEN_FAILED"
        | "DESKTOP_WEBVIEW_RELOAD_TIMEOUT" => DiagnosticSeverity::Warning,
        _ => DiagnosticSeverity::Info,
    };
    let diagnostics = app.state::<NativeDiagnostics>().inner().clone();
    // Disk/antivirus latency must not block restoring the native window.
    tauri::async_runtime::spawn_blocking(move || {
        let _ = diagnostics.record_internal(severity, code, None, operation.as_deref());
    });
}

#[cfg(test)]
mod tests {
    use super::{Probe, ProbeResult, RecoveryState};
    use std::time::{Duration, Instant};

    /// A pending focus change is dispatched inside PeekMessage during key release.
    /// The window must return to its message loop even when the callback reenters Tao.
    #[cfg(windows)]
    #[test]
    fn ui_169_key_release_handles_a_nested_focus_change() {
        use std::{sync::mpsc, thread};
        use tauri_runtime_wry::tao::{
            event_loop::EventLoopBuilder,
            platform::windows::{EventLoopBuilderExtWindows, WindowExtWindows},
            window::WindowBuilder,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetQueueStatus, SendMessageW, SendNotifyMessageW, QS_SENDMESSAGE, WM_KEYUP,
            WM_KILLFOCUS,
        };

        // A regression can deadlock this thread. Keep the test runner on a bounded wait.
        let (done, result) = mpsc::channel();
        let desktop = thread::spawn(move || {
            let events = EventLoopBuilder::new().with_any_thread(true).build();
            let window = WindowBuilder::new()
                .with_visible(false)
                .build(&events)
                .unwrap();
            let hwnd = window.hwnd();
            // SAFETY: only the test's hidden window is addressed. It stays alive until
            // both sends return. Neither message passes pointers or changes system focus.
            thread::spawn(move || {
                let sent = unsafe { SendNotifyMessageW(hwnd as _, WM_KILLFOCUS, 0, 0) };
                assert_ne!(sent, 0);
            })
            .join()
            .unwrap();
            let pending = || unsafe { GetQueueStatus(QS_SENDMESSAGE) >> 16 & QS_SENDMESSAGE };
            assert_ne!(pending(), 0, "focus change was not queued");
            // Release A once (scan code 0x1e, previous state and transition bits set).
            unsafe { SendMessageW(hwnd as _, WM_KEYUP, 0x41, 0xc01e_0001_u32 as i32 as isize) };
            assert_eq!(pending(), 0, "nested focus change was not handled");
            drop(window);
            drop(events);
            done.send(()).unwrap();
        });
        if let Err(mpsc::RecvTimeoutError::Timeout) = result.recv_timeout(Duration::from_secs(10)) {
            panic!("keyboard processing stopped responding during a focus change");
        }
        desktop.join().unwrap();
    }

    #[test]
    fn nfr_rel_001_reopening_coalesces_probes_and_ignores_a_retired_window() {
        let mut state = RecoveryState::default();
        state.created();
        let first = state.begin_probe(Probe::Open).unwrap();
        assert_eq!(state.begin_probe(Probe::Open), None);
        assert!(state.rebuild());
        assert!(!state.rebuild());
        assert_eq!(state.finish_probe(first, false), None);
        state.created();
        let replacement = state.begin_probe(Probe::Open).unwrap();
        assert_eq!(state.finish_probe(first, false), None);
        assert_eq!(
            state.finish_probe(replacement, true),
            Some(ProbeResult::Ready)
        );
        assert!(state.begin_probe(Probe::Open).is_some());
    }

    #[test]
    fn nfr_rel_001_accepted_reload_needs_a_new_document_and_a_mounted_root() {
        for (loaded, mounted) in [(false, false), (false, true), (true, false), (true, true)] {
            let mut state = RecoveryState::default();
            let old = state.created();
            let current = state.created();
            state.document_loaded(current);
            assert_eq!(state.begin_probe(Probe::Open), Some(current));
            assert_eq!(
                state.finish_probe(current, false),
                Some(ProbeResult::Reload)
            );
            assert_eq!(state.begin_probe(Probe::Reload), Some(current));
            assert_eq!(state.begin_probe(Probe::Open), None);
            assert!(!state.recover_failed(current, Instant::now()));
            state.document_loaded(old);
            assert!(state.awaiting_document);
            if loaded {
                state.document_loaded(current);
            }
            let expected = if loaded && mounted {
                ProbeResult::Ready
            } else {
                ProbeResult::Rebuild
            };
            assert_eq!(state.finish_probe(current, mounted), Some(expected));
            assert_eq!(state.finish_probe(current, false), None);
        }
    }

    #[test]
    fn nfr_rel_001_renderer_failure_invalidates_a_queued_healthy_reply() {
        let mut state = RecoveryState::default();
        let retired = state.created();
        let current = state.created();
        for (probe, expected) in [
            (Probe::Open, ProbeResult::Reload),
            (Probe::Reload, ProbeResult::Rebuild),
            (Probe::Replacement, ProbeResult::Failed),
        ] {
            assert_eq!(state.begin_probe(probe), Some(current));
            state.document_loaded(current);
            assert!(!state.recover_failed(current, Instant::now()));
            assert_eq!(state.finish_probe(current, true), Some(expected));
        }
        assert_eq!(state.begin_probe(Probe::Open), Some(current));
        assert!(!state.recover_failed(retired, Instant::now()));
        assert_eq!(state.finish_probe(current, true), Some(ProbeResult::Ready));
    }

    #[test]
    fn nfr_rel_001_replacement_failure_stops_until_another_open() {
        let mut state = RecoveryState::default();
        let old = state.created();
        assert_eq!(state.begin_probe(Probe::Reload), Some(old));
        assert!(state.rebuild());
        let new = state.created();
        assert_eq!(state.begin_probe(Probe::Replacement), Some(new));
        assert_eq!(state.finish_probe(old, false), None);
        assert_eq!(state.finish_probe(new, false), Some(ProbeResult::Failed));
        assert!(!state.recover_failed(new, Instant::now()));
        assert_eq!(state.begin_probe(Probe::Open), Some(new));
    }

    #[test]
    fn nfr_rel_001_a_late_probe_cannot_reopen_after_explicit_quit() {
        let mut state = RecoveryState::default();
        let probe = state.begin_probe(Probe::Open).unwrap();
        state.quitting = true;
        assert_eq!(state.finish_probe(probe, false), None);
        assert!(!state.rebuild());
        assert_eq!(state.begin_probe(Probe::Open), None);
    }

    #[test]
    fn nfr_rel_001_retired_controller_failures_and_crash_storms_cannot_replace_a_healthy_window() {
        let mut state = RecoveryState::default();
        let first = state.created();
        let now = Instant::now();
        assert!(state.recover_failed(first, now));
        assert!(!state.recover_failed(first, now + Duration::from_secs(1)));
        let current = state.created();
        assert!(!state.recover_failed(first, now + Duration::from_secs(20)));
        assert!(!state.recover_failed(current, now + Duration::from_secs(2)));
        assert!(state.recover_failed(current, now + Duration::from_secs(10)));
        state.quitting = true;
        assert!(!state.recover_failed(current, now + Duration::from_secs(25)));
    }
}
