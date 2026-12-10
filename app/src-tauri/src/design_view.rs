//! Own the native design view (ADR-404): one isolated WebView that shows an HTML design from the design view listener,
//! fenced by project/session generation and locked to one loopback capability path, with scripts off.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl,
};

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};

const DESIGN_VIEW_LABEL: &str = "design-view";
/// Tells the app which screen the view has loaded, so its screen tabs follow the human's clicks through the design.
const DESIGN_VIEW_SCREEN_EVENT: &str = "orchestra-design-view-screen";
/// The design view listener's capability path: `/d/` and 32 random bytes in base64url.
const CAPABILITY_PREFIX: &str = "/d/";
const CAPABILITY_TOKEN_LENGTH: usize = 43;
/// A design screen's id, as the design document names it.
const SCREEN_ID_MAX_LENGTH: usize = 40;
/// Device layouts are drawn smaller to fit the canvas, never larger (ADR-402); WebView2 zooms down to a quarter.
const MIN_ZOOM: f64 = 0.25;
const MAX_ZOOM: f64 = 1.0;
static DESIGN_VIEW_PROFILE_SWEEP: OnceLock<Result<(), &'static str>> = OnceLock::new();

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Logical geometry for the design view child.
pub struct DesignViewBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Project/session identity, the listener's capability URL, bounds and zoom for opening the design view.
pub struct OpenDesignViewRequest {
    project_id: String,
    session_generation: u64,
    url: String,
    bounds: DesignViewBounds,
    zoom: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Generation-fenced layout, zoom and visibility update for the current design view.
pub struct LayoutDesignViewRequest {
    project_id: String,
    session_generation: u64,
    bounds: DesignViewBounds,
    zoom: f64,
    visible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
/// The screen a page load showed, for the project session that opened the view: a screen id, or none for the design's first.
/// It carries no address and nothing the page wrote.
struct DesignViewScreenEvent {
    project_id: String,
    session_generation: u64,
    screen: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
/// The one capability the view may navigate within: the listener's origin and a grant's exact path.
struct DesignViewCapability {
    origin: String,
    path: String,
}

#[derive(Debug, Clone)]
/// Current design view binding, the capability its navigation filter reads and its disposable profile directory.
struct DesignViewSession {
    project_id: String,
    session_generation: u64,
    capability: Arc<Mutex<DesignViewCapability>>,
    data_directory: PathBuf,
}

#[derive(Default)]
/// Own one design view session and its separate requested/modal visibility state.
pub struct DesignViewWebviewHost {
    session: Mutex<Option<DesignViewSession>>,
    visibility: Mutex<DesignViewVisibility>,
}

impl DesignViewWebviewHost {
    /// Retire the vanished parent's capability binding before creating another
    /// main window. Keep its reusable cache; deleting it asynchronously could
    /// race the replacement controller's use of the same deterministic path.
    pub(crate) fn parent_destroyed(&self) {
        self.session.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.visibility.lock().unwrap_or_else(|e| e.into_inner()).requested_visible = false;
    }
}

#[derive(Debug, Default)]
/// Keep pane visibility intent separate from the shell's temporary obscuring gate.
struct DesignViewVisibility {
    requested_visible: bool,
    shell_obscured: bool,
}

/// Validate the listener's capability URL and create or reuse the design view through the asynchronous IPC entry.
#[tauri::command]
pub async fn design_view_webview_open(
    request: OpenDesignViewRequest,
    app: AppHandle,
    state: State<'_, DesignViewWebviewHost>,
    diagnostics: State<'_, NativeDiagnostics>,
) -> Result<(), &'static str> {
    validate_project_id(&request.project_id)?;
    validate_generation(request.session_generation)?;
    validate_bounds(&request.bounds)?;
    validate_zoom(request.zoom)?;
    let url = validate_design_view_url(&request.url)?;
    let operation_id = design_view_operation_id(&request.project_id, request.session_generation);
    let _ = diagnostics.record_internal(
        DiagnosticSeverity::Info,
        "DESIGN_VIEW_WEBVIEW_OPEN_STARTED",
        None,
        Some(&operation_id),
    );
    let result = open_design_view(request, url, &app, &state, &diagnostics, &operation_id);
    let (severity, code, reason_code) = match result {
        Ok(()) => (
            DiagnosticSeverity::Info,
            "DESIGN_VIEW_WEBVIEW_OPEN_COMPLETED",
            None,
        ),
        Err(reason_code) => (
            DiagnosticSeverity::Error,
            "DESIGN_VIEW_WEBVIEW_OPEN_FAILED",
            Some(reason_code),
        ),
    };
    let _ = diagnostics.record_internal(severity, code, reason_code, Some(&operation_id));
    result
}

// WebViewBuilder::new must be reached from an async Tauri command on Windows.
// Tauri documents that creating a WebView from a synchronous command can
// deadlock the UI thread before navigation and page-load callbacks run.
/// Navigate the binding of the same project session in place, moving its filter to the new grant, or replace it with a fresh
/// view and profile whose navigation stays on that grant's exact capability path and whose scripts never run.
fn open_design_view(
    request: OpenDesignViewRequest,
    url: tauri::Url,
    app: &AppHandle,
    state: &State<'_, DesignViewWebviewHost>,
    diagnostics: &State<'_, NativeDiagnostics>,
    operation_id: &str,
) -> Result<(), &'static str> {
    let capability = capability_of(&url)?;
    let existing = state
        .session
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?
        .clone();
    if let Some(existing) = existing {
        if existing.project_id == request.project_id
            && existing.session_generation == request.session_generation
        {
            let webview = app
                .get_webview(DESIGN_VIEW_LABEL)
                .ok_or("DESIGN_VIEW_WEBVIEW_MISSING")?;
            *existing
                .capability
                .lock()
                .map_err(|_| "DESIGN_VIEW_STATE_POISONED")? = capability;
            set_bounds(&webview, &request.bounds)?;
            set_zoom(&webview, request.zoom)?;
            webview
                .navigate(url)
                .map_err(|_| "DESIGN_VIEW_WEBVIEW_NAVIGATION_FAILED")?;
            request_visibility(state, true)?;
            return apply_visibility(&webview, state);
        }
        close_existing(app, state)?;
    }

    let main = app.get_window("main").ok_or("DESIGN_VIEW_PARENT_MISSING")?;
    let data_directory =
        design_view_data_directory(app, &request.project_id, request.session_generation)?;
    let allowed = Arc::new(Mutex::new(capability));
    let navigation = Arc::clone(&allowed);
    let page_load_diagnostics = diagnostics.inner().clone();
    let page_load_operation_id = operation_id.to_string();
    let page_load_project_id = request.project_id.clone();
    let page_load_generation = request.session_generation;
    let builder = WebviewBuilder::new(DESIGN_VIEW_LABEL, WebviewUrl::External(url))
        .data_directory(data_directory.clone())
        .disable_javascript()
        .devtools(false)
        .browser_extensions_enabled(false)
        .general_autofill_enabled(false)
        .zoom_hotkeys_enabled(false)
        .on_page_load(move |webview, payload| {
            let code = match payload.event() {
                PageLoadEvent::Started => "DESIGN_VIEW_WEBVIEW_LOAD_STARTED",
                PageLoadEvent::Finished => "DESIGN_VIEW_WEBVIEW_LOAD_FINISHED",
            };
            let _ = page_load_diagnostics.record_internal(
                DiagnosticSeverity::Info,
                code,
                None,
                Some(&page_load_operation_id),
            );
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Some(screen) = loaded_screen(payload.url()) {
                    let _ = webview.emit(
                        DESIGN_VIEW_SCREEN_EVENT,
                        DesignViewScreenEvent {
                            project_id: page_load_project_id.clone(),
                            session_generation: page_load_generation,
                            screen,
                        },
                    );
                }
            }
        })
        .on_navigation(move |candidate| {
            navigation
                .lock()
                .is_ok_and(|allowed| navigation_allowed(candidate.as_str(), &allowed))
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
    if main
        .add_child(
            builder,
            LogicalPosition::new(request.bounds.x, request.bounds.y),
            LogicalSize::new(request.bounds.width, request.bounds.height),
        )
        .is_err()
    {
        let _ = fs::remove_dir_all(&data_directory);
        return Err("DESIGN_VIEW_WEBVIEW_CREATE_FAILED");
    }
    *state
        .session
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")? = Some(DesignViewSession {
        project_id: request.project_id,
        session_generation: request.session_generation,
        capability: allowed,
        data_directory,
    });
    request_visibility(state, true)?;
    let webview = app
        .get_webview(DESIGN_VIEW_LABEL)
        .ok_or("DESIGN_VIEW_WEBVIEW_MISSING")?;
    set_zoom(&webview, request.zoom)?;
    apply_visibility(&webview, state)
}

/// Reject stale session coordinates before changing the design view's geometry, zoom and visibility intent.
#[tauri::command]
pub fn design_view_webview_layout(
    request: LayoutDesignViewRequest,
    app: AppHandle,
    state: State<'_, DesignViewWebviewHost>,
) -> Result<(), &'static str> {
    validate_project_id(&request.project_id)?;
    validate_generation(request.session_generation)?;
    validate_bounds(&request.bounds)?;
    validate_zoom(request.zoom)?;
    let current = state
        .session
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?
        .clone()
        .ok_or("DESIGN_VIEW_WEBVIEW_MISSING")?;
    if current.project_id != request.project_id
        || current.session_generation != request.session_generation
    {
        return Err("DESIGN_VIEW_SESSION_STALE");
    }
    let webview = app
        .get_webview(DESIGN_VIEW_LABEL)
        .ok_or("DESIGN_VIEW_WEBVIEW_MISSING")?;
    set_bounds(&webview, &request.bounds)?;
    set_zoom(&webview, request.zoom)?;
    request_visibility(&state, request.visible)?;
    apply_visibility(&webview, &state)
}

/// Gives the privileged React shell a project-independent stacking gate, as the Preview's does: a native view cannot be covered by
/// a DOM modal, so dialogs hide it while the pane's requested visibility is kept for when they close.
#[tauri::command]
pub fn design_view_webview_set_shell_obscured(
    obscured: bool,
    app: AppHandle,
    state: State<'_, DesignViewWebviewHost>,
) -> Result<(), &'static str> {
    {
        let mut visibility = state
            .visibility
            .lock()
            .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?;
        visibility.shell_obscured = obscured;
    }
    if let Some(webview) = app.get_webview(DESIGN_VIEW_LABEL) {
        apply_visibility(&webview, &state)?;
    }
    Ok(())
}

/// Allow close only for the project currently owning the design view, or when no session exists.
#[tauri::command]
pub fn design_view_webview_close(
    project_id: String,
    app: AppHandle,
    state: State<'_, DesignViewWebviewHost>,
) -> Result<(), &'static str> {
    validate_project_id(&project_id)?;
    let current = state
        .session
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?
        .clone();
    if current
        .as_ref()
        .is_some_and(|session| session.project_id != project_id)
    {
        return Err("DESIGN_VIEW_SESSION_STALE");
    }
    close_existing(&app, &state)
}

/// Close the native view, clear its binding/visibility intent and attempt profile-directory cleanup.
fn close_existing(
    app: &AppHandle,
    state: &State<'_, DesignViewWebviewHost>,
) -> Result<(), &'static str> {
    if let Some(webview) = app.get_webview(DESIGN_VIEW_LABEL) {
        webview
            .close()
            .map_err(|_| "DESIGN_VIEW_WEBVIEW_CLOSE_FAILED")?;
    }
    let prior = state
        .session
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?
        .take();
    request_visibility(state, false)?;
    if let Some(prior) = prior {
        let _ = fs::remove_dir_all(prior.data_directory);
    }
    Ok(())
}

/// Update pane visibility intent without changing whether the shell currently obscures it.
fn request_visibility(
    state: &State<'_, DesignViewWebviewHost>,
    visible: bool,
) -> Result<(), &'static str> {
    state
        .visibility
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?
        .requested_visible = visible;
    Ok(())
}

/// Show the design view only when requested and no shell overlay is obscuring native content.
fn effective_visibility(visibility: &DesignViewVisibility) -> bool {
    visibility.requested_visible && !visibility.shell_obscured
}

/// Read effective visibility under the mutex, then show or hide the native view outside the lock.
fn apply_visibility(
    webview: &tauri::Webview,
    state: &State<'_, DesignViewWebviewHost>,
) -> Result<(), &'static str> {
    let visibility = state
        .visibility
        .lock()
        .map_err(|_| "DESIGN_VIEW_STATE_POISONED")?;
    let visible = effective_visibility(&visibility);
    drop(visibility);
    if visible {
        webview
            .show()
            .map_err(|_| "DESIGN_VIEW_WEBVIEW_LAYOUT_FAILED")
    } else {
        webview
            .hide()
            .map_err(|_| "DESIGN_VIEW_WEBVIEW_LAYOUT_FAILED")
    }
}

/// Sweep the owned design-view profile root once per process and create a fresh profile for this session.
fn design_view_data_directory(
    app: &AppHandle,
    project_id: &str,
    session_generation: u64,
) -> Result<PathBuf, &'static str> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|_| "DESIGN_VIEW_PROFILE_UNAVAILABLE")?
        .join("design-view-profiles");
    (*DESIGN_VIEW_PROFILE_SWEEP.get_or_init(|| {
        if root.exists() {
            fs::remove_dir_all(&root).map_err(|_| "DESIGN_VIEW_PROFILE_UNAVAILABLE")?;
        }
        fs::create_dir_all(&root).map_err(|_| "DESIGN_VIEW_PROFILE_UNAVAILABLE")
    }))?;
    let profile_digest = hex::encode(Sha256::digest(
        format!(
            "{}:{}:{}",
            project_id,
            session_generation,
            uuid::Uuid::new_v4()
        )
        .as_bytes(),
    ));
    let data_directory = root.join(profile_digest);
    fs::create_dir_all(&data_directory).map_err(|_| "DESIGN_VIEW_PROFILE_UNAVAILABLE")?;
    Ok(data_directory)
}

/// Use a project digest and session generation for bounded diagnostic correlation without the raw project ID or any URL.
fn design_view_operation_id(project_id: &str, session_generation: u64) -> String {
    let digest = hex::encode(Sha256::digest(project_id.as_bytes()));
    format!("design-view:{}:{}", &digest[..24], session_generation)
}

/// Apply the design view's position then size and map native layout failures to a stable code.
fn set_bounds(webview: &tauri::Webview, bounds: &DesignViewBounds) -> Result<(), &'static str> {
    webview
        .set_position(LogicalPosition::new(bounds.x, bounds.y))
        .and_then(|_| webview.set_size(LogicalSize::new(bounds.width, bounds.height)))
        .map_err(|_| "DESIGN_VIEW_WEBVIEW_LAYOUT_FAILED")
}

/// Lay the design out at its device's width inside smaller bounds; the host-set zoom holds across the view's navigations.
fn set_zoom(webview: &tauri::Webview, zoom: f64) -> Result<(), &'static str> {
    webview
        .set_zoom(zoom)
        .map_err(|_| "DESIGN_VIEW_WEBVIEW_LAYOUT_FAILED")
}

/// Require an explicit IPv4 loopback HTTP port and the listener's exact capability path, optionally naming one screen, without
/// userinfo or fragment.
fn validate_design_view_url(value: &str) -> Result<tauri::Url, &'static str> {
    if value.len() > 512 {
        return Err("DESIGN_VIEW_URL_INVALID");
    }
    let url = tauri::Url::parse(value).map_err(|_| "DESIGN_VIEW_URL_INVALID")?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !valid_capability_path(url.path())
        || !valid_screen_query(url.query())
    {
        return Err("DESIGN_VIEW_URL_INVALID");
    }
    Ok(url)
}

/// The origin and exact capability path of a validated design view URL.
fn capability_of(url: &tauri::Url) -> Result<DesignViewCapability, &'static str> {
    Ok(DesignViewCapability {
        origin: format!(
            "{}://{}:{}",
            url.scheme(),
            url.host_str().ok_or("DESIGN_VIEW_URL_INVALID")?,
            url.port().ok_or("DESIGN_VIEW_URL_INVALID")?,
        ),
        path: url.path().to_string(),
    })
}

/// Validate the listener's fixed path prefix and 43-character base64url capability token.
fn valid_capability_path(path: &str) -> bool {
    let Some(token) = path
        .strip_prefix(CAPABILITY_PREFIX)
        .and_then(|value| value.strip_suffix('/'))
    else {
        return false;
    };
    token.len() == CAPABILITY_TOKEN_LENGTH
        && token
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || value == '_' || value == '-')
}

/// Admit no query, or exactly one screen of the design: `screen=<id>`.
fn valid_screen_query(query: Option<&str>) -> bool {
    match query {
        None => true,
        Some(query) => query.strip_prefix("screen=").is_some_and(valid_screen_id),
    }
}

/// A screen id: lowercase letters, digits and inner hyphens, at most forty characters.
fn valid_screen_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= SCREEN_ID_MAX_LENGTH
        && value.chars().enumerate().all(|(index, character)| {
            character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || (index > 0 && character == '-')
        })
}

/// The screen a loaded design page shows: none for the design's first, a screen id, or nothing to report for any other address.
fn loaded_screen(url: &tauri::Url) -> Option<Option<String>> {
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || !valid_capability_path(url.path())
        || !valid_screen_query(url.query())
    {
        return None;
    }
    Some(
        url.query()
            .and_then(|query| query.strip_prefix("screen="))
            .map(str::to_string),
    )
}

/// Keep top-level navigation on the grant's origin and exact capability path, moving only between its screens and within a page.
fn navigation_allowed(candidate: &str, allowed: &DesignViewCapability) -> bool {
    let Ok(candidate) = tauri::Url::parse(candidate) else {
        return false;
    };
    let candidate_origin = match (candidate.host_str(), candidate.port()) {
        (Some(host), Some(port)) => format!("{}://{}:{}", candidate.scheme(), host, port),
        _ => return false,
    };
    candidate_origin == allowed.origin
        && candidate.path() == allowed.path
        && candidate.username().is_empty()
        && candidate.password().is_none()
        && valid_screen_query(candidate.query())
}

/// Require a bounded project identifier with no leading punctuation.
fn validate_project_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > 128
        || !value.chars().enumerate().all(|(index, character)| {
            character.is_ascii_alphanumeric()
                || (index > 0 && matches!(character, '.' | '_' | ':' | '@' | '-'))
        })
    {
        return Err("DESIGN_VIEW_PROJECT_INVALID");
    }
    Ok(())
}

/// Require a positive session generation representable exactly by the JavaScript client.
fn validate_generation(value: u64) -> Result<(), &'static str> {
    if value == 0 || value > 9_007_199_254_740_991 {
        return Err("DESIGN_VIEW_GENERATION_INVALID");
    }
    Ok(())
}

/// Require finite nonnegative coordinates and positive dimensions within the native geometry limit.
fn validate_bounds(bounds: &DesignViewBounds) -> Result<(), &'static str> {
    let values = [bounds.x, bounds.y, bounds.width, bounds.height];
    if values.iter().any(|value| !value.is_finite())
        || bounds.x < 0.0
        || bounds.y < 0.0
        || bounds.width < 1.0
        || bounds.height < 1.0
        || values.iter().any(|value| *value > 16_384.0)
    {
        return Err("DESIGN_VIEW_BOUNDS_INVALID");
    }
    Ok(())
}

/// Require a finite zoom that draws the design at its size or smaller, down to a quarter.
fn validate_zoom(value: f64) -> Result<(), &'static str> {
    if !value.is_finite() || !(MIN_ZOOM..=MAX_ZOOM).contains(&value) {
        return Err("DESIGN_VIEW_ZOOM_INVALID");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        capability_of, design_view_operation_id, effective_visibility, loaded_screen,
        navigation_allowed, valid_capability_path, valid_screen_id, validate_bounds,
        validate_design_view_url, validate_zoom, DesignViewBounds, DesignViewCapability,
        DesignViewScreenEvent, DesignViewVisibility, LayoutDesignViewRequest,
        OpenDesignViewRequest,
    };

    const TOKEN: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Z";

    /// The grant every navigation test is held to.
    fn capability() -> DesignViewCapability {
        DesignViewCapability {
            origin: "http://127.0.0.1:49152".to_string(),
            path: format!("/d/{TOKEN}/"),
        }
    }

    #[test]
    /// Verify shell overlays hide the design view without replacing pane visibility intent.
    fn shell_obscuring_overrides_requested_visibility() {
        assert!(effective_visibility(&DesignViewVisibility {
            requested_visible: true,
            shell_obscured: false,
        }));
        assert!(!effective_visibility(&DesignViewVisibility {
            requested_visible: true,
            shell_obscured: true,
        }));
        assert!(!effective_visibility(&DesignViewVisibility {
            requested_visible: false,
            shell_obscured: false,
        }));
    }

    #[test]
    /// Admit only the listener's loopback capability, alone or naming one screen, and reject every other address.
    fn only_design_view_capability_urls_are_admitted() {
        assert_eq!(TOKEN.len(), 43);
        assert!(validate_design_view_url(&format!("http://127.0.0.1:49152/d/{TOKEN}/")).is_ok());
        assert!(validate_design_view_url(&format!(
            "http://127.0.0.1:49152/d/{TOKEN}/?screen=home"
        ))
        .is_ok());
        assert!(validate_design_view_url(&format!(
            "http://127.0.0.1:49152/d/{TOKEN}/?screen=order-details-2"
        ))
        .is_ok());
        for refused in [
            format!("https://127.0.0.1:49152/d/{TOKEN}/"),
            format!("http://localhost:49152/d/{TOKEN}/"),
            format!("http://example.com:49152/d/{TOKEN}/"),
            format!("http://127.0.0.1/d/{TOKEN}/"),
            format!("http://user:secret@127.0.0.1:49152/d/{TOKEN}/"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/#top"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/design.css"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/image?ref=input:abc"),
            format!("http://127.0.0.1:49152/d/{TOKEN}"),
            format!("http://127.0.0.1:49152/d/{TOKEN}x/"),
            format!("http://127.0.0.1:49152/d/{}/", &TOKEN[..42]),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?screen="),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?screen=Home"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?screen=-home"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?screen=home&x=1"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?ref=home"),
            format!("http://127.0.0.1:49152/d/{TOKEN}/?screen=home%2Fx"),
            "http://127.0.0.1:49152/orchestra-preview/abcdefghijklmnopqrstuvwxyzABCDEF/"
                .to_string(),
            "javascript:alert(1)".to_string(),
            "data:text/html,hi".to_string(),
            format!(
                "http://127.0.0.1:49152/d/{TOKEN}/?screen={}",
                "a".repeat(41)
            ),
            format!(
                "http://127.0.0.1:49152/d/{TOKEN}/?screen={}",
                "a".repeat(600)
            ),
        ] {
            assert!(validate_design_view_url(&refused).is_err(), "{refused}");
        }
        assert!(valid_capability_path(&format!("/d/{TOKEN}/")));
        assert!(!valid_capability_path(&format!("/d/{TOKEN}/../")));
        assert!(valid_screen_id("checkout-2"));
        assert!(!valid_screen_id(""));
    }

    #[test]
    /// Keep navigation on the grant's exact path, between its screens and within a page, and nowhere else.
    fn navigation_stays_on_the_exact_design_view_capability() {
        let allowed = capability();
        let page = format!("http://127.0.0.1:49152/d/{TOKEN}/");
        assert!(navigation_allowed(&page, &allowed));
        assert!(navigation_allowed(&format!("{page}?screen=cart"), &allowed));
        assert!(navigation_allowed(
            &format!("{page}?screen=cart#reviews"),
            &allowed
        ));
        for refused in [
            format!("{page}design.css"),
            format!("{page}image?ref=input:abc"),
            format!("{page}assets/design-fonts.css"),
            format!("{page}?screen=cart&next=1"),
            format!("{page}?screen=../x"),
            format!("http://127.0.0.1:49153/d/{TOKEN}/"),
            format!("https://127.0.0.1:49152/d/{TOKEN}/"),
            format!("http://user@127.0.0.1:49152/d/{TOKEN}/"),
            "http://127.0.0.1:49152/d/other/".to_string(),
            "https://example.com/".to_string(),
            "about:blank".to_string(),
            "not a url".to_string(),
        ] {
            assert!(!navigation_allowed(&refused, &allowed), "{refused}");
        }
    }

    #[test]
    /// A validated URL yields the origin and path its navigation filter is held to, without the screen.
    fn capability_is_the_origin_and_exact_path() {
        let url =
            validate_design_view_url(&format!("http://127.0.0.1:49152/d/{TOKEN}/?screen=home"))
                .expect("design view url");
        assert_eq!(capability_of(&url), Ok(capability()));
    }

    #[test]
    /// Draw the design at its size or smaller, never larger, and refuse values a WebView cannot zoom to.
    fn zoom_draws_the_design_at_its_size_or_smaller() {
        for zoom in [0.25, 0.5, 0.7031, 1.0] {
            assert!(validate_zoom(zoom).is_ok(), "{zoom}");
        }
        for zoom in [0.0, 0.2, 1.01, 2.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(validate_zoom(zoom).is_err(), "{zoom}");
        }
    }

    #[test]
    /// Cover valid geometry and rejection of negative, empty or unbounded placement.
    fn invalid_or_unbounded_layouts_fail_closed() {
        assert!(validate_bounds(&DesignViewBounds {
            x: 10.0,
            y: 20.0,
            width: 390.0,
            height: 844.0,
        })
        .is_ok());
        for bounds in [
            DesignViewBounds {
                x: -1.0,
                y: 0.0,
                width: 390.0,
                height: 844.0,
            },
            DesignViewBounds {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 844.0,
            },
            DesignViewBounds {
                x: 0.0,
                y: 0.0,
                width: 390.0,
                height: 20_000.0,
            },
            DesignViewBounds {
                x: f64::NAN,
                y: 0.0,
                width: 390.0,
                height: 844.0,
            },
        ] {
            assert!(validate_bounds(&bounds).is_err());
        }
    }

    #[test]
    /// The requests carry identity, geometry, zoom and an address only; no browser operation or script crosses.
    fn requests_carry_no_browser_operation() {
        let open: OpenDesignViewRequest = serde_json::from_value(serde_json::json!({
            "projectId": "project:one",
            "sessionGeneration": 3,
            "url": format!("http://127.0.0.1:49152/d/{TOKEN}/"),
            "bounds": { "x": 0, "y": 0, "width": 390, "height": 844 },
            "zoom": 0.5
        }))
        .expect("open request");
        assert_eq!(open.session_generation, 3);
        assert!(
            serde_json::from_value::<OpenDesignViewRequest>(serde_json::json!({
                "projectId": "project:one",
                "sessionGeneration": 3,
                "url": format!("http://127.0.0.1:49152/d/{TOKEN}/"),
                "bounds": { "x": 0, "y": 0, "width": 390, "height": 844 },
                "zoom": 0.5,
                "script": "document.title"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<LayoutDesignViewRequest>(serde_json::json!({
                "projectId": "project:one",
                "sessionGeneration": 3,
                "bounds": { "x": 0, "y": 0, "width": 390, "height": 844 },
                "zoom": 0.5,
                "visible": true,
                "url": format!("http://127.0.0.1:49152/d/{TOKEN}/")
            }))
            .is_err()
        );
    }

    #[test]
    /// A loaded page reports only its screen: none for the design's first, an id, or nothing for another address.
    fn loaded_pages_report_only_their_screen() {
        let page = format!("http://127.0.0.1:49152/d/{TOKEN}/");
        let parse = |value: &str| tauri::Url::parse(value).expect("url");
        assert_eq!(loaded_screen(&parse(&page)), Some(None));
        assert_eq!(
            loaded_screen(&parse(&format!("{page}?screen=cart"))),
            Some(Some("cart".to_string()))
        );
        assert_eq!(
            loaded_screen(&parse(&format!("{page}?screen=cart#reviews"))),
            Some(Some("cart".to_string()))
        );
        for other in [
            format!("{page}?screen=Cart"),
            format!("{page}?screen=cart&x=1"),
            format!("{page}design.css"),
            "https://example.com/?screen=cart".to_string(),
            "about:blank".to_string(),
        ] {
            assert_eq!(loaded_screen(&parse(&other)), None, "{other}");
        }
        let event = serde_json::to_value(DesignViewScreenEvent {
            project_id: "project:one".to_string(),
            session_generation: 3,
            screen: Some("cart".to_string()),
        })
        .expect("event");
        assert_eq!(
            event,
            serde_json::json!({ "projectId": "project:one", "sessionGeneration": 3, "screen": "cart" })
        );
    }

    #[test]
    /// Verify diagnostic coordinates contain the generation and digest without the raw project identifier.
    fn design_view_diagnostic_operation_ids_are_bounded_and_content_free() {
        let value = design_view_operation_id("project:customer-secret", 42);
        assert!(value.starts_with("design-view:"));
        assert!(value.ends_with(":42"));
        assert!(!value.contains("customer-secret"));
        assert!(value.len() <= 128);
    }
}
