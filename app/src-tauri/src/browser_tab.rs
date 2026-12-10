//! Own isolated browser-tab WebViews and enforce public-HTTPS policy on navigation and Windows resource requests.

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    net::IpAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    AppHandle, LogicalPosition, LogicalSize, Manager, State, WebviewUrl,
};

#[path = "browser_privacy.rs"]
mod privacy;
#[path = "browser_public_address.rs"]
mod public_address;
#[path = "browser_proxy.rs"]
mod transport;
use public_address::{host_is_reserved_name, ip_is_public};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Logical placement and dimensions for a browser child view.
pub struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Tab identity, requested URL and initial bounds supplied by the shell client.
pub struct OpenBrowserTabRequest {
    tab_id: String,
    url: String,
    bounds: BrowserBounds,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Placement and visibility update for an existing browser tab.
pub struct LayoutBrowserTabRequest {
    tab_id: String,
    bounds: BrowserBounds,
    visible: bool,
}

#[derive(Clone)]
/// Exact generation-owned native labels and directory; cancellation never addresses a replacement.
struct BrowserOwner {
    tab_id: String,
    generation: String,
    label: String,
    privacy_label: String,
    data_directory: PathBuf,
    cancelled: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    cleanup_started: Arc<AtomicBool>,
}
#[derive(Clone)]
struct BrowserSession {
    owner: BrowserOwner,
    proxy: Arc<transport::BrowserProxy>,
    network_policy: Arc<BrowserNetworkPolicy>,
}
struct BrowserEntry {
    owner: BrowserOwner,
    session: Option<BrowserSession>,
    ready: bool,
}
#[derive(Default)]
struct BrowserRegistry {
    entries: HashMap<String, BrowserEntry>,
    retiring: HashMap<String, BrowserOwner>,
    closed: bool,
}
enum BrowserAdmission {
    Existing(BrowserSession),
    Opening(BrowserOwner),
}
/// Signal completion even when cancellation or an early failure returns through '?'.
struct OpeningFinished(Arc<AtomicBool>);
impl Drop for OpeningFinished {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

/// UI callbacks perform only syntax checks. The native authenticated CONNECT proxy
/// resolves, validates and connects the same SocketAddr away from the UI thread.
struct BrowserNetworkPolicy {
    privacy: Option<Arc<privacy::PrivacyGuard>>,
    cancelled: Option<Arc<AtomicBool>>,
}
impl BrowserNetworkPolicy {
    fn system() -> Self {
        Self {
            privacy: None,
            cancelled: None,
        }
    }
    fn ready(&self) -> bool {
        !self
            .cancelled
            .as_ref()
            .is_some_and(|cancelled| cancelled.load(Ordering::Acquire))
            && self
                .privacy
                .as_ref()
                .map(|guard| guard.is_ready())
                .unwrap_or(true)
    }
    fn navigation_allowed(&self, value: &str) -> bool {
        value == "about:blank" || self.https_url_allowed(value)
    }
    fn resource_allowed(&self, value: &str) -> bool {
        if value == "about:blank" {
            return true;
        }
        if !self.ready() {
            return false;
        }
        if value.starts_with("data:") {
            return true;
        }
        self.https_url_allowed(value.strip_prefix("blob:").unwrap_or(value))
    }
    fn https_url_allowed(&self, value: &str) -> bool {
        if !self.ready() {
            return false;
        }
        let Ok(url) = tauri::Url::parse(value) else {
            return false;
        };
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
        if host_is_reserved_name(&host) {
            return false;
        }
        host.parse::<IpAddr>().map(ip_is_public).unwrap_or(true)
    }
}

#[derive(Default)]
/// Mutex-protected registry of native browser views owned by this shell process.
pub struct BrowserTabWebviewHost {
    registry: Mutex<BrowserRegistry>,
    exit_started: AtomicBool,
    exit_ready: AtomicBool,
}
impl BrowserTabWebviewHost {
    /// Reserve before native creation; duplicate opens cannot clean up another generation.
    fn admit(
        &self,
        tab_id: &str,
        profile_root: &std::path::Path,
    ) -> Result<BrowserAdmission, &'static str> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| "BROWSER_TAB_STATE_POISONED")?;
        if registry.closed {
            return Err("BROWSER_TAB_HOST_CLOSED");
        }
        if let Some(entry) = registry.entries.get(tab_id) {
            return if entry.ready {
                entry
                    .session
                    .clone()
                    .map(BrowserAdmission::Existing)
                    .ok_or("BROWSER_TAB_WEBVIEW_MISSING")
            } else {
                Err("BROWSER_TAB_OPEN_IN_PROGRESS")
            };
        }
        let digest = hex::encode(Sha256::digest(tab_id.as_bytes()));
        let generation = uuid::Uuid::new_v4().simple().to_string();
        let label = format!("browser-tab-{}-{generation}", &digest[..24]);
        let owner = BrowserOwner {
            tab_id: tab_id.to_owned(),
            generation: generation.clone(),
            privacy_label: format!("{label}-policy"),
            label,
            data_directory: profile_root.join(format!("{}-{generation}", &digest[..24])),
            cancelled: Arc::new(AtomicBool::new(false)),
            finished: Arc::new(AtomicBool::new(false)),
            cleanup_started: Arc::new(AtomicBool::new(false)),
        };
        registry.entries.insert(
            tab_id.to_owned(),
            BrowserEntry {
                owner: owner.clone(),
                session: None,
                ready: false,
            },
        );
        Ok(BrowserAdmission::Opening(owner))
    }
    fn current(&self, owner: &BrowserOwner) -> Result<(), &'static str> {
        let registry = self
            .registry
            .lock()
            .map_err(|_| "BROWSER_TAB_STATE_POISONED")?;
        if registry.closed
            || owner.cancelled.load(Ordering::Acquire)
            || registry
                .entries
                .get(&owner.tab_id)
                .is_none_or(|entry| entry.owner.generation != owner.generation)
        {
            return Err("BROWSER_TAB_OPEN_CANCELLED");
        }
        Ok(())
    }
    /// Publish resources while opening, so cancellation can stop an in-flight readiness wait.
    fn track(&self, session: BrowserSession) -> Result<(), &'static str> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| "BROWSER_TAB_STATE_POISONED")?;
        if registry.closed || session.owner.cancelled.load(Ordering::Acquire) {
            return Err("BROWSER_TAB_OPEN_CANCELLED");
        }
        let entry = registry
            .entries
            .get_mut(&session.owner.tab_id)
            .filter(|entry| entry.owner.generation == session.owner.generation)
            .ok_or("BROWSER_TAB_OPEN_CANCELLED")?;
        entry.session = Some(session);
        Ok(())
    }
    fn publish(&self, owner: &BrowserOwner) -> Result<(), &'static str> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| "BROWSER_TAB_STATE_POISONED")?;
        if registry.closed || owner.cancelled.load(Ordering::Acquire) {
            return Err("BROWSER_TAB_OPEN_CANCELLED");
        }
        let entry = registry
            .entries
            .get_mut(&owner.tab_id)
            .filter(|entry| entry.owner.generation == owner.generation)
            .ok_or("BROWSER_TAB_OPEN_CANCELLED")?;
        if entry.session.is_none() {
            return Err("BROWSER_TAB_WEBVIEW_MISSING");
        }
        entry.ready = true;
        Ok(())
    }
    /// Revoke ownership under the mutex before stopping transport or dispatching native cleanup.
    fn retire(
        &self,
        tab_id: &str,
        generation: Option<&str>,
    ) -> Result<Option<BrowserEntry>, &'static str> {
        let mut registry = self
            .registry
            .lock()
            .map_err(|_| "BROWSER_TAB_STATE_POISONED")?;
        if !registry.entries.get(tab_id).is_some_and(|entry| {
            generation.is_none_or(|generation| entry.owner.generation == generation)
        }) {
            return Ok(None);
        }
        let entry = registry
            .entries
            .remove(tab_id)
            .expect("entry checked under registry lock");
        entry.owner.cancelled.store(true, Ordering::Release);
        registry
            .retiring
            .insert(entry.owner.generation.clone(), entry.owner.clone());
        Ok(Some(entry))
    }
    fn cleanup_finished(&self, generation: &str) {
        if let Ok(mut registry) = self.registry.lock() {
            registry.retiring.remove(generation);
        }
    }
    /// Revoke vanished child views without closing admission for the replacement
    /// main window. Old opening workers cannot publish into the new generation.
    fn retire_parent_views(&self) -> Vec<BrowserEntry> {
        let mut registry = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        let entries: Vec<_> = registry.entries.drain().map(|(_, entry)| entry).collect();
        for entry in &entries {
            entry.owner.cancelled.store(true, Ordering::Release);
            registry.retiring.insert(entry.owner.generation.clone(), entry.owner.clone());
        }
        entries
    }

    pub(crate) fn parent_destroyed(&self, app: &AppHandle) {
        let entries = self.retire_parent_views();
        let app = app.clone();
        if !entries.is_empty() {
            tauri::async_runtime::spawn_blocking(move || {
                for entry in entries {
                    if let Some(session) = &entry.session { session.proxy.stop(); }
                    let _ = destroy_owned_views(&app, &entry.owner);
                    discard_profile(app.clone(), entry.owner);
                }
            });
        }
    }

    /// Return true until normal shell-exit cleanup finishes off the UI thread.
    pub fn defer_exit(&self, app: AppHandle, code: i32) -> bool {
        if self.exit_ready.load(Ordering::Acquire) {
            return false;
        }
        if self.exit_started.swap(true, Ordering::AcqRel) {
            return true;
        }
        let owners: Vec<_> = match self.registry.lock() {
            Ok(mut registry) => {
                registry.closed = true;
                let mut owners: Vec<_> = registry
                    .entries
                    .drain()
                    .map(|(_, entry)| {
                        entry.owner.cancelled.store(true, Ordering::Release);
                        if let Some(session) = &entry.session {
                            session.proxy.stop();
                        }
                        entry.owner
                    })
                    .collect();
                owners.extend(registry.retiring.drain().map(|(_, owner)| owner));
                owners
            }
            Err(_) => Vec::new(),
        };
        let exit_app = app.clone();
        let worker = std::thread::Builder::new()
            .name("orchestra-browser-shutdown".into())
            .spawn(move || {
                for owner in &owners {
                    let _ = destroy_owned_views(&exit_app, owner);
                }
                let deadline = Instant::now() + Duration::from_secs(8);
                while owners
                    .iter()
                    .any(|owner| !owner.finished.load(Ordering::Acquire))
                    && Instant::now() < deadline
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                for owner in &owners {
                    let _ = destroy_owned_views(&exit_app, owner);
                }
                remove_profiles(
                    owners
                        .iter()
                        .map(|owner| owner.data_directory.clone())
                        .collect(),
                );
                exit_app
                    .state::<BrowserTabWebviewHost>()
                    .exit_ready
                    .store(true, Ordering::Release);
                exit_app.exit(code);
            });
        if worker.is_err() {
            // Admission and transport are already revoked even if OS thread creation fails.
            self.exit_ready.store(true, Ordering::Release);
            app.exit(code);
        }
        true
    }
}

/// Run the asynchronous IPC entry and record bounded open-stage diagnostics without including page content or addresses.
#[tauri::command]
pub async fn browser_tab_webview_open(
    request: OpenBrowserTabRequest,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
    diagnostics: State<'_, NativeDiagnostics>,
) -> Result<(), &'static str> {
    // UI-161/NFR-REL-003: WebView2 creation must not run inside the synchronous
    // IPC callback. Like Delivery Preview, it needs the native UI loop to keep
    // processing creation callbacks and the shell's lazy-loaded asset requests.
    let operation_id = format!("browser-open:{}", uuid::Uuid::new_v4());
    let _ = diagnostics.record_internal(
        DiagnosticSeverity::Info,
        "BROWSER_TAB_WEBVIEW_OPEN_STARTED",
        None,
        Some(&operation_id),
    );
    let result = open_browser_webview(request, &app, &state, &diagnostics, &operation_id);
    let (severity, code, reason) = match result {
        Ok(()) => (
            DiagnosticSeverity::Info,
            "BROWSER_TAB_WEBVIEW_OPEN_COMPLETED",
            None,
        ),
        Err(reason) => (
            DiagnosticSeverity::Error,
            "BROWSER_TAB_WEBVIEW_OPEN_FAILED",
            Some(reason),
        ),
    };
    let _ = diagnostics.record_internal(severity, code, reason, Some(&operation_id));
    result
}

/// Reuse an existing tab or create an isolated blank view, installing the resource guard before navigating to the requested page.
fn open_browser_webview(
    request: OpenBrowserTabRequest,
    app: &AppHandle,
    state: &State<'_, BrowserTabWebviewHost>,
    diagnostics: &NativeDiagnostics,
    operation_id: &str,
) -> Result<(), &'static str> {
    validate_tab_id(&request.tab_id)?;
    validate_bounds(&request.bounds)?;
    let url = validate_browser_url(&request.url, &BrowserNetworkPolicy::system())?;
    let profile_root = app
        .path()
        .app_cache_dir()
        .map_err(|_| "BROWSER_TAB_PROFILE_UNAVAILABLE")?
        .join("browser-tab-profiles");
    let owner = match state.admit(&request.tab_id, &profile_root)? {
        BrowserAdmission::Existing(existing) => {
            let url = validate_browser_url(&request.url, &existing.network_policy)?;
            let webview = app
                .get_webview(&existing.owner.label)
                .ok_or("BROWSER_TAB_WEBVIEW_MISSING")?;
            set_bounds(&webview, &request.bounds)?;
            webview
                .navigate(url)
                .map_err(|_| "BROWSER_TAB_NAVIGATION_FAILED")?;
            return webview.show().map_err(|_| "BROWSER_TAB_LAYOUT_FAILED");
        }
        BrowserAdmission::Opening(owner) => owner,
    };
    let _finished = OpeningFinished(owner.finished.clone());
    let mut started_proxy: Option<Arc<transport::BrowserProxy>> = None;
    // Readiness waits execute on the async command worker; native callbacks never wait on DNS.
    let outcome = (|| -> Result<(), &'static str> {
        state.current(&owner)?;
        let main = app.get_window("main").ok_or("BROWSER_TAB_PARENT_MISSING")?;
        fs::create_dir_all(&owner.data_directory).map_err(|_| "BROWSER_TAB_PROFILE_UNAVAILABLE")?;
        let proxy = Arc::new(transport::BrowserProxy::start()?);
        started_proxy = Some(proxy.clone());
        let guard = privacy::PrivacyGuard::prepare(&owner.data_directory)?;
        let network_policy = Arc::new(BrowserNetworkPolicy {
            privacy: Some(guard.clone()),
            cancelled: Some(owner.cancelled.clone()),
        });
        state.track(BrowserSession {
            owner: owner.clone(),
            network_policy: network_policy.clone(),
            proxy: proxy.clone(),
        })?;
        let arguments = format!(
            "--proxy-server={} --proxy-bypass-list=<-loopback> --disable-quic",
            proxy.url()
        );
        let control_navigation = guard.clone();
        state.current(&owner)?;
        let control = tauri::WebviewWindowBuilder::new(
            app,
            &owner.privacy_label,
            WebviewUrl::External("about:blank".parse().expect("static URL")),
        )
        .visible(false)
        .data_directory(owner.data_directory.clone())
        .browser_extensions_enabled(true)
        .devtools(false)
        .additional_browser_args(&arguments)
        .on_navigation(move |url| control_navigation.navigation_allowed(url.as_str()))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()
        .map_err(|_| "BROWSER_PRIVACY_UNAVAILABLE")?;
        state.current(&owner)?;
        let revoke_proxy = proxy.clone();
        let revoke_app = app.clone();
        let revoke_owner = owner.clone();
        privacy::install(
            control.as_ref(),
            guard,
            Arc::new(move || {
                revoke_proxy.stop();
                if let Ok(Some(entry)) = revoke_app
                    .state::<BrowserTabWebviewHost>()
                    .retire(&revoke_owner.tab_id, Some(&revoke_owner.generation))
                {
                    cleanup_entry(&revoke_app, entry);
                }
            }),
        )?;
        state.current(&owner)?;
        let navigation_policy = network_policy.clone();
        let page_diagnostics = diagnostics.clone();
        let page_operation_id = operation_id.to_owned();
        let builder = WebviewBuilder::new(
            &owner.label,
            WebviewUrl::External("about:blank".parse().expect("static URL")),
        )
        .data_directory(owner.data_directory.clone())
        .devtools(false)
        .browser_extensions_enabled(true)
        .additional_browser_args(&arguments)
        .general_autofill_enabled(false)
        .zoom_hotkeys_enabled(false)
        .on_navigation(move |url| navigation_policy.navigation_allowed(url.as_str()))
        .on_page_load(move |_, payload| {
            let code = match payload.event() {
                tauri::webview::PageLoadEvent::Started => "BROWSER_TAB_WEBVIEW_PAGE_LOAD_STARTED",
                tauri::webview::PageLoadEvent::Finished => "BROWSER_TAB_WEBVIEW_PAGE_LOAD_FINISHED",
            };
            let _ = page_diagnostics.record_internal(
                DiagnosticSeverity::Info,
                code,
                None,
                Some(&page_operation_id),
            );
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
        let webview = main
            .add_child(
                builder,
                LogicalPosition::new(request.bounds.x, request.bounds.y),
                LogicalSize::new(request.bounds.width, request.bounds.height),
            )
            .map_err(|_| "BROWSER_TAB_WEBVIEW_CREATE_FAILED")?;
        state.current(&owner)?;
        let _ = diagnostics.record_internal(
            DiagnosticSeverity::Info,
            "BROWSER_TAB_WEBVIEW_CREATED",
            None,
            Some(operation_id),
        );
        transport::install_credentials(&webview, proxy.credentials())?;
        state.current(&owner)?;
        install_resource_guard(&webview, network_policy.clone())?;
        state.current(&owner)?;
        if !network_policy.ready() {
            return Err("BROWSER_PRIVACY_UNAVAILABLE");
        }
        webview
            .navigate(url)
            .map_err(|_| "BROWSER_TAB_NAVIGATION_FAILED")?;
        state.current(&owner)?;
        webview.show().map_err(|_| "BROWSER_TAB_LAYOUT_FAILED")?;
        state.publish(&owner)
    })();
    if outcome.is_err() {
        // Do not rely on Arc drop: the control's native handlers can retain another proxy reference.
        if let Some(proxy) = started_proxy {
            proxy.stop();
        }
        let _ = state.retire(&owner.tab_id, Some(&owner.generation));
        owner.cancelled.store(true, Ordering::Release);
        let _ = destroy_owned_views(app, &owner);
        discard_profile(app.clone(), owner.clone());
    }
    outcome
}

/// Validate bounds and apply placement plus visibility to the exact registered tab.
#[tauri::command]
pub fn browser_tab_webview_layout(
    request: LayoutBrowserTabRequest,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    validate_tab_id(&request.tab_id)?;
    validate_bounds(&request.bounds)?;
    let session = session(&state, &request.tab_id)?;
    let webview = app
        .get_webview(&session.owner.label)
        .ok_or("BROWSER_TAB_WEBVIEW_MISSING")?;
    set_bounds(&webview, &request.bounds)?;
    if request.visible {
        webview.show().map_err(|_| "BROWSER_TAB_LAYOUT_FAILED")
    } else {
        webview.hide().map_err(|_| "BROWSER_TAB_LAYOUT_FAILED")
    }
}

/// Revalidate a requested destination against the tab policy before native navigation.
#[tauri::command]
pub async fn browser_tab_webview_navigate(
    tab_id: String,
    url: String,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    validate_tab_id(&tab_id)?;
    let current = session(&state, &tab_id)?;
    let url = validate_browser_url(&url, &current.network_policy)?;
    app.get_webview(&current.owner.label)
        .ok_or("BROWSER_TAB_WEBVIEW_MISSING")?
        .navigate(url)
        .map_err(|_| "BROWSER_TAB_NAVIGATION_FAILED")
}

/// Apply only the fixed backward-history action to the addressed tab.
#[tauri::command]
pub fn browser_tab_webview_back(
    tab_id: String,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    fixed_history_action(&tab_id, "history.back()", &app, &state)
}

/// Apply only the fixed forward-history action to the addressed tab.
#[tauri::command]
pub fn browser_tab_webview_forward(
    tab_id: String,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    fixed_history_action(&tab_id, "history.forward()", &app, &state)
}

/// Reload the registered tab through its native WebView handle.
#[tauri::command]
pub fn browser_tab_webview_reload(
    tab_id: String,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    validate_tab_id(&tab_id)?;
    let current = session(&state, &tab_id)?;
    app.get_webview(&current.owner.label)
        .ok_or("BROWSER_TAB_WEBVIEW_MISSING")?
        .reload()
        .map_err(|_| "BROWSER_TAB_NAVIGATION_FAILED")
}

/// Remove the session, close its native view and attempt to discard its profile directory.
#[tauri::command]
pub fn browser_tab_webview_close(
    tab_id: String,
    app: AppHandle,
    state: State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    validate_tab_id(&tab_id)?;
    if let Some(entry) = state.retire(&tab_id, None)? {
        if let Some(session) = &entry.session {
            session.proxy.stop();
        }
        let result = destroy_owned_views(&app, &entry.owner);
        discard_profile(app.clone(), entry.owner);
        result?;
    }
    Ok(())
}

/// Evaluate a caller-selected static history command in the exact registered tab.
fn fixed_history_action(
    tab_id: &str,
    script: &'static str,
    app: &AppHandle,
    state: &State<'_, BrowserTabWebviewHost>,
) -> Result<(), &'static str> {
    validate_tab_id(tab_id)?;
    let current = session(state, tab_id)?;
    app.get_webview(&current.owner.label)
        .ok_or("BROWSER_TAB_WEBVIEW_MISSING")?
        .eval(script)
        .map_err(|_| "BROWSER_TAB_NAVIGATION_FAILED")
}

/// Clone the addressed session metadata under the host mutex or report a missing view.
fn session(
    state: &State<'_, BrowserTabWebviewHost>,
    tab_id: &str,
) -> Result<BrowserSession, &'static str> {
    state
        .registry
        .lock()
        .map_err(|_| "BROWSER_TAB_STATE_POISONED")?
        .entries
        .get(tab_id)
        .filter(|entry| entry.ready && !entry.owner.cancelled.load(Ordering::Acquire))
        .and_then(|entry| entry.session.clone())
        .ok_or("BROWSER_TAB_WEBVIEW_MISSING")
}

/// Apply logical position then size, preserving layout failure as one shell error.
fn set_bounds(webview: &tauri::Webview, bounds: &BrowserBounds) -> Result<(), &'static str> {
    webview
        .set_position(LogicalPosition::new(bounds.x, bounds.y))
        .and_then(|_| webview.set_size(LogicalSize::new(bounds.width, bounds.height)))
        .map_err(|_| "BROWSER_TAB_LAYOUT_FAILED")
}

/// Bound the input URL and require its normalized form to pass the tab’s HTTPS policy.
fn validate_browser_url(
    value: &str,
    policy: &BrowserNetworkPolicy,
) -> Result<tauri::Url, &'static str> {
    if value.len() > 2_048 {
        return Err("BROWSER_TAB_URL_INVALID");
    }
    let url = tauri::Url::parse(value).map_err(|_| "BROWSER_TAB_URL_INVALID")?;
    if !policy.https_url_allowed(url.as_str()) {
        return Err("BROWSER_TAB_URL_REFUSED");
    }
    Ok(url)
}

/// Stop first, then dispose only this exact generation; a late callback cannot affect a reopened tab.
fn cleanup_entry(app: &AppHandle, entry: BrowserEntry) {
    if let Some(session) = &entry.session {
        session.proxy.stop();
    }
    let _ = destroy_owned_views(app, &entry.owner);
    discard_profile(app.clone(), entry.owner);
}
fn destroy_owned_views(app: &AppHandle, owner: &BrowserOwner) -> Result<(), &'static str> {
    let visible = app
        .get_webview(&owner.label)
        .map(|view| view.close())
        .transpose();
    // close() can be vetoed by tray lifetime policy. An owned hidden controller must be destroyed.
    let control = app
        .get_webview_window(&owner.privacy_label)
        .map(|view| view.destroy())
        .transpose();
    if visible.is_err() || control.is_err() {
        return Err("BROWSER_TAB_WEBVIEW_CLOSE_FAILED");
    }
    Ok(())
}
/// Retain retired ownership until cleanup finishes so immediate shell exit can join it.
fn discard_profile(app: AppHandle, owner: BrowserOwner) {
    if owner.cleanup_started.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("orchestra-browser-profile-cleanup".into())
        .spawn(move || {
            while !owner.finished.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(10));
            }
            // A cancelled pending creation may have produced its final native handle after close.
            let _ = destroy_owned_views(&app, &owner);
            remove_profiles(vec![owner.data_directory]);
            app.state::<BrowserTabWebviewHost>()
                .cleanup_finished(&owner.generation);
        });
}
/// Delete only exact native-owned profiles, with one bounded retry budget for the whole batch.
fn remove_profiles(mut directories: Vec<PathBuf>) {
    directories.retain(|directory| owned_profile_path(directory));
    for _ in 0..10 {
        directories.retain(|directory| match fs::remove_dir_all(directory) {
            Ok(()) => false,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(_) => true,
        });
        if directories.is_empty() {
            return;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}
fn owned_profile_path(directory: &std::path::Path) -> bool {
    let name = directory
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    directory.is_absolute()
        && directory
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            == Some("browser-tab-profiles")
        && name.len() == 57
        && name.as_bytes()[24] == b'-'
        && name
            .bytes()
            .enumerate()
            .all(|(index, byte)| index == 24 || byte.is_ascii_hexdigit())
}

#[cfg(windows)]
/// Install the WebView2 resource callback and wait at most two seconds for registration; rejected requests receive a local 403 response.
fn install_resource_guard(
    webview: &tauri::Webview,
    policy: Arc<BrowserNetworkPolicy>,
) -> Result<(), &'static str> {
    use std::sync::mpsc;
    use webview2_com::{
        take_pwstr,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL},
        WebResourceRequestedEventHandler,
    };
    use windows::core::{HSTRING, PWSTR};

    let (sender, receiver) = mpsc::sync_channel(1);
    webview
        .with_webview(move |platform| {
            let outcome = (|| -> windows::core::Result<()> {
                let core: ICoreWebView2 = unsafe { platform.controller().CoreWebView2()? };
                let environment = platform.environment();
                unsafe {
                    core.Settings()?.SetAreHostObjectsAllowed(false)?;
                    let deny = webview2_com::PermissionRequestedEventHandler::create(Box::new(|_, args| {
                        if let Some(args) = args { args.SetState(webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PERMISSION_STATE_DENY)?; }
                        Ok(())
                    }));
                    let mut permission_token = 0;
                    core.add_PermissionRequested(&deny, &mut permission_token)?;
                    core.AddWebResourceRequestedFilter(
                        &HSTRING::from("*"),
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    )?;
                    let handler =
                        WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                            let Some(args) = args else {
                                return Ok(());
                            };
                            let request = args.Request()?;
                            let mut uri = PWSTR::null();
                            request.Uri(&mut uri)?;
                            let uri = take_pwstr(uri);
                            if !policy.resource_allowed(&uri) {
                                let response = environment.CreateWebResourceResponse(
                                    None,
                                    403,
                                    &HSTRING::from("Forbidden"),
                                    &HSTRING::from(
                                        "Content-Type: text/plain\r\nCache-Control: no-store",
                                    ),
                                )?;
                                args.SetResponse(&response)?;
                            }
                            Ok(())
                        }));
                    let mut token = 0;
                    core.add_WebResourceRequested(&handler, &mut token)?;
                }
                Ok(())
            })();
            let _ = sender.send(outcome.map_err(|_| ()));
        })
        .map_err(|_| "BROWSER_TAB_RESOURCE_GUARD_UNAVAILABLE")?;
    receiver
        .recv_timeout(Duration::from_secs(2))
        .map_err(|_| "BROWSER_TAB_RESOURCE_GUARD_UNAVAILABLE")?
        .map_err(|_| "BROWSER_TAB_RESOURCE_GUARD_UNAVAILABLE")
}

#[cfg(not(windows))]

/// Refuse browser creation on platforms without an implemented resource guard.
fn install_resource_guard(
    _webview: &tauri::Webview,
    _policy: Arc<BrowserNetworkPolicy>,
) -> Result<(), &'static str> {
    Err("BROWSER_TAB_RESOURCE_GUARD_UNAVAILABLE")
}

/// Bound the opaque tab ID and reject empty or NUL-bearing values.
fn validate_tab_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty() || value.len() > 2_048 || value.contains('\0') {
        return Err("BROWSER_TAB_ID_INVALID");
    }
    Ok(())
}

/// Require finite nonnegative coordinates and positive dimensions within the shell’s fixed bounds.
fn validate_bounds(bounds: &BrowserBounds) -> Result<(), &'static str> {
    let values = [bounds.x, bounds.y, bounds.width, bounds.height];
    if values.iter().any(|value| !value.is_finite())
        || bounds.x < 0.0
        || bounds.y < 0.0
        || bounds.width < 1.0
        || bounds.height < 1.0
        || values.iter().any(|value| *value > 16_384.0)
    {
        return Err("BROWSER_TAB_BOUNDS_INVALID");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nfr_rel_001_parent_loss_retires_old_views_but_allows_the_new_window_to_open_tabs() {
        let host = BrowserTabWebviewHost::default();
        let root = std::path::Path::new("fixture-profile-root");
        let BrowserAdmission::Opening(first) = host.admit("tab", root).unwrap() else { panic!("new open"); };
        let retired = host.retire_parent_views();
        assert_eq!(retired.len(), 1);
        assert_eq!(host.current(&first), Err("BROWSER_TAB_OPEN_CANCELLED"));
        let BrowserAdmission::Opening(replacement) = host.admit("tab", root).unwrap() else { panic!("replacement open"); };
        host.cleanup_finished(&first.generation);
        assert_eq!(host.current(&replacement), Ok(()));
        assert_ne!(first.data_directory, replacement.data_directory);
        assert!(!host.registry.lock().unwrap().closed);
    }
    /// No native views are needed to prove exact-generation cancellation and shutdown admission.
    #[test]
    fn pending_open_close_and_stale_callbacks_preserve_replacements() {
        let host = BrowserTabWebviewHost::default();
        let root = std::path::Path::new("fixture-profile-root");
        let BrowserAdmission::Opening(first) = host.admit("tab", root).unwrap() else {
            panic!("new open");
        };
        assert!(matches!(
            host.admit("tab", root),
            Err("BROWSER_TAB_OPEN_IN_PROGRESS")
        ));
        let first_completion = OpeningFinished(first.finished.clone());
        let retired = host
            .retire("tab", Some(&first.generation))
            .unwrap()
            .unwrap();
        assert!(retired.owner.cancelled.load(Ordering::Acquire));
        assert_eq!(host.current(&first), Err("BROWSER_TAB_OPEN_CANCELLED"));
        let BrowserAdmission::Opening(second) = host.admit("tab", root).unwrap() else {
            panic!("replacement open");
        };
        assert_ne!(first.label, second.label);
        assert_ne!(first.data_directory, second.data_directory);
        assert!(host
            .retire("tab", Some(&first.generation))
            .unwrap()
            .is_none());
        assert_eq!(host.current(&second), Ok(()));
        assert!(!first.finished.load(Ordering::Acquire));
        drop(first_completion);
        assert!(first.finished.load(Ordering::Acquire));
        assert!(host
            .registry
            .lock()
            .unwrap()
            .retiring
            .contains_key(&first.generation));
        host.cleanup_finished("stale-generation");
        assert!(host
            .registry
            .lock()
            .unwrap()
            .retiring
            .contains_key(&first.generation));
        host.cleanup_finished(&first.generation);
        assert!(host.registry.lock().unwrap().retiring.is_empty());
        assert_eq!(host.current(&second), Ok(()));
        host.registry.lock().unwrap().closed = true;
        assert_eq!(host.current(&second), Err("BROWSER_TAB_OPEN_CANCELLED"));
        assert!(matches!(
            host.admit("different", root),
            Err("BROWSER_TAB_HOST_CLOSED")
        ));
    }
    #[test]
    fn cancelled_generation_closes_syntax_gate_immediately() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let policy = BrowserNetworkPolicy {
            privacy: None,
            cancelled: Some(cancelled.clone()),
        };
        assert!(policy.navigation_allowed("https://example.com"));
        cancelled.store(true, Ordering::Release);
        assert!(!policy.navigation_allowed("https://example.com"));
        assert!(!policy.resource_allowed("data:text/plain,fixture"));
    }
    #[test]
    fn callbacks_apply_only_bounded_syntax_policy() {
        let policy = BrowserNetworkPolicy::system();
        assert!(policy.navigation_allowed("https://example.com"));
        // DNS is deliberately deferred to the authenticated transport, where it is pinned.
        assert!(policy.navigation_allowed("https://not-resolved.example"));
        for value in [
            "http://example.com",
            "file:///C:/Windows",
            "https://127.0.0.1",
            "https://localhost.",
            "https://user:secret@example.com",
            "chrome-extension://other/page",
        ] {
            assert!(!policy.navigation_allowed(value), "{value}");
        }
        assert!(policy.resource_allowed("data:image/png;base64,AA=="));
        assert!(policy.resource_allowed("blob:https://example.com/id"));
        assert!(!policy.resource_allowed("blob:http://example.com/id"));
    }
}
