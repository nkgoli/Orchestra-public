//! Own the native delivery Preview surface, fenced by project/session generation and the loopback capability route.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    sync::{mpsc, Mutex, OnceLock},
    time::Duration,
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, LogicalPosition, LogicalSize, Manager, State, WebviewUrl,
};

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};

const PREVIEW_LABEL: &str = "delivery-preview";
static PREVIEW_PROFILE_SWEEP: OnceLock<Result<(), &'static str>> = OnceLock::new();

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Logical geometry for the Preview child view.
pub struct PreviewBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Project/session identity, capability URL and bounds for opening Preview.
pub struct OpenPreviewRequest {
    project_id: String,
    session_generation: u64,
    url: String,
    bounds: PreviewBounds,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Generation-fenced layout and visibility update for the current Preview.
pub struct LayoutPreviewRequest {
    project_id: String,
    session_generation: u64,
    bounds: PreviewBounds,
    visible: bool,
}

#[derive(Debug, Clone)]
/// Current Preview binding and its disposable WebView profile directory.
struct PreviewSession {
    instance: uuid::Uuid,
    project_id: String,
    session_generation: u64,
    url: String,
    data_directory: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Identify the exact session to probe without allowing an arbitrary browser operation.
pub struct PreviewReadinessRequest {
    project_id: String,
    session_generation: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Bounded DOM readiness observations; these do not assert application correctness.
pub struct PreviewReadinessResult {
    ready_state: String,
    path: String,
    body_child_element_count: u64,
}

#[derive(Default)]
/// Own one Preview session and its separate requested/modal visibility state.
pub struct DeliveryPreviewWebviewHost {
    session: Mutex<Option<PreviewSession>>,
    visibility: Mutex<PreviewVisibility>,
}

impl DeliveryPreviewWebviewHost {
    /// The native parent is gone. Forget only its view binding so reopening can
    /// create a fresh child. Its deterministic cache may be reused immediately;
    /// do not race a new controller by deleting that cache asynchronously.
    pub(crate) fn parent_destroyed(&self) {
        self.session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        self.visibility
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .requested_visible = false;
    }
}

#[derive(Debug, Default)]
/// Keep pane visibility intent separate from the shell’s temporary obscuring gate.
struct PreviewVisibility {
    requested_visible: bool,
    shell_obscured: bool,
}

/// Validate the exact loopback capability URL and create or reuse Preview through the asynchronous IPC entry.
#[tauri::command]
pub async fn delivery_preview_webview_open(
    request: OpenPreviewRequest,
    app: AppHandle,
    state: State<'_, DeliveryPreviewWebviewHost>,
    diagnostics: State<'_, NativeDiagnostics>,
) -> Result<(), &'static str> {
    validate_project_id(&request.project_id)?;
    validate_generation(request.session_generation)?;
    validate_bounds(&request.bounds)?;
    let url = validate_preview_url(&request.url)?;
    let operation_id = preview_operation_id(&request.project_id, request.session_generation);
    let _ = diagnostics.record_internal(
        DiagnosticSeverity::Info,
        "DELIVERY_PREVIEW_WEBVIEW_OPEN_STARTED",
        None,
        Some(&operation_id),
    );
    let result = open_preview_webview(request, url, &app, &state, &diagnostics, &operation_id);
    let (severity, code, reason_code) = match result {
        Ok(()) => (
            DiagnosticSeverity::Info,
            "DELIVERY_PREVIEW_WEBVIEW_OPEN_COMPLETED",
            None,
        ),
        Err(reason_code) => (
            DiagnosticSeverity::Error,
            "DELIVERY_PREVIEW_WEBVIEW_OPEN_FAILED",
            Some(reason_code),
        ),
    };
    let _ = diagnostics.record_internal(severity, code, reason_code, Some(&operation_id));
    result
}

// WebViewBuilder::new must be reached from an async Tauri command on Windows.
// Tauri documents that creating a WebView from a synchronous command can
// deadlock the UI thread before navigation and page-load callbacks run.
/// Reuse the identical binding or replace it, restricting navigation to its origin and capability-path prefix.
fn open_preview_webview(
    request: OpenPreviewRequest,
    url: tauri::Url,
    app: &AppHandle,
    state: &State<'_, DeliveryPreviewWebviewHost>,
    diagnostics: &State<'_, NativeDiagnostics>,
    operation_id: &str,
) -> Result<(), &'static str> {
    let existing = state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?
        .clone();
    if let Some(existing) = existing {
        if existing.project_id == request.project_id
            && existing.session_generation == request.session_generation
            && existing.url == request.url
        {
            let webview = app
                .get_webview(PREVIEW_LABEL)
                .ok_or("DELIVERY_PREVIEW_WEBVIEW_MISSING")?;
            set_bounds(&webview, &request.bounds)?;
            webview
                .navigate(url)
                .map_err(|_| "DELIVERY_PREVIEW_WEBVIEW_NAVIGATION_FAILED")?;
            request_visibility(state, true)?;
            apply_visibility(&webview, state)?;
            return Ok(());
        }
        close_existing(app, state)?;
    }

    let main = app
        .get_window("main")
        .ok_or("DELIVERY_PREVIEW_PARENT_MISSING")?;
    let data_directory =
        preview_data_directory(app, &request.project_id, request.session_generation)?;

    let allowed_origin = format!(
        "{}://{}:{}",
        url.scheme(),
        url.host_str().ok_or("DELIVERY_PREVIEW_URL_INVALID")?,
        url.port().ok_or("DELIVERY_PREVIEW_URL_INVALID")?,
    );
    let allowed_path = url.path().to_string();
    let page_load_diagnostics = diagnostics.inner().clone();
    let page_load_operation_id = operation_id.to_string();
    let builder = WebviewBuilder::new(PREVIEW_LABEL, WebviewUrl::External(url))
        .data_directory(data_directory.clone())
        .devtools(false)
        .browser_extensions_enabled(false)
        .general_autofill_enabled(false)
        .zoom_hotkeys_enabled(false)
        .on_page_load(move |_, payload| {
            let code = match payload.event() {
                PageLoadEvent::Started => "DELIVERY_PREVIEW_WEBVIEW_LOAD_STARTED",
                PageLoadEvent::Finished => "DELIVERY_PREVIEW_WEBVIEW_LOAD_FINISHED",
            };
            let _ = page_load_diagnostics.record_internal(
                DiagnosticSeverity::Info,
                code,
                None,
                Some(&page_load_operation_id),
            );
        })
        .on_navigation(move |candidate| {
            navigation_allowed(candidate.as_str(), &allowed_origin, &allowed_path)
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false);
    main.add_child(
        builder,
        LogicalPosition::new(request.bounds.x, request.bounds.y),
        LogicalSize::new(request.bounds.width, request.bounds.height),
    )
    .map_err(|_| "DELIVERY_PREVIEW_WEBVIEW_CREATE_FAILED")?;
    *state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")? = Some(PreviewSession {
        instance: uuid::Uuid::new_v4(),
        project_id: request.project_id,
        session_generation: request.session_generation,
        url: request.url,
        data_directory,
    });
    request_visibility(state, true)?;
    let webview = app
        .get_webview(PREVIEW_LABEL)
        .ok_or("DELIVERY_PREVIEW_WEBVIEW_MISSING")?;
    apply_visibility(&webview, state)?;
    Ok(())
}

/// Check project/session generation, execute the fixed probe and validate its bounded result shape.
#[tauri::command]
pub async fn delivery_preview_webview_probe_readiness(
    request: PreviewReadinessRequest,
    app: AppHandle,
    state: State<'_, DeliveryPreviewWebviewHost>,
) -> Result<PreviewReadinessResult, String> {
    validate_project_id(&request.project_id).map_err(str::to_owned)?;
    validate_generation(request.session_generation).map_err(str::to_owned)?;
    let current = state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED".to_string())?
        .clone()
        .ok_or_else(|| "DELIVERY_PREVIEW_WEBVIEW_MISSING".to_string())?;
    if current.project_id != request.project_id
        || current.session_generation != request.session_generation
    {
        return Err("DELIVERY_PREVIEW_SESSION_STALE".to_string());
    }
    let webview = app
        .get_webview(PREVIEW_LABEL)
        .ok_or_else(|| "DELIVERY_PREVIEW_WEBVIEW_MISSING".to_string())?;

    let value = execute_readiness_probe(&webview).await?;
    let readiness: PreviewReadinessResult = serde_json::from_value(value)
        .map_err(|_| "DELIVERY_PREVIEW_READINESS_RESULT_INVALID".to_string())?;
    validate_readiness(&readiness)?;
    Ok(readiness)
}

/// Reject a stale generation, a hidden pane, or a close/reopen during an in-flight capture.
fn visible_instance(
    state: &DeliveryPreviewWebviewHost,
    request: &PreviewReadinessRequest,
) -> Result<uuid::Uuid, &'static str> {
    let session = state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?;
    let current = session.as_ref().ok_or("DELIVERY_PREVIEW_WEBVIEW_MISSING")?;
    if current.project_id != request.project_id
        || current.session_generation != request.session_generation
    {
        return Err("DELIVERY_PREVIEW_SESSION_STALE");
    }
    let visibility = state
        .visibility
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?;
    if !effective_visibility(&visibility) {
        return Err("DELIVERY_PREVIEW_HIDDEN");
    }
    Ok(current.instance)
}

/// The main UI can request a PNG of its own visible Preview. No URL, script, path or label is accepted.
#[tauri::command]
pub async fn delivery_preview_webview_capture(
    request: PreviewReadinessRequest,
    webview: tauri::Webview,
    state: State<'_, DeliveryPreviewWebviewHost>,
) -> Result<tauri::ipc::Response, &'static str> {
    if webview.label() != "main" {
        return Err("DELIVERY_PREVIEW_CAPTURE_DENIED");
    }
    validate_project_id(&request.project_id)?;
    validate_generation(request.session_generation)?;
    let instance = visible_instance(&state, &request)?;
    let child = webview
        .app_handle()
        .get_webview(PREVIEW_LABEL)
        .ok_or("DELIVERY_PREVIEW_WEBVIEW_MISSING")?;
    let bytes = tauri::async_runtime::spawn_blocking(move || capture_visible_frame(child))
        .await
        .map_err(|_| "DELIVERY_PREVIEW_CAPTURE_FAILED")??;
    if visible_instance(&state, &request)? != instance {
        return Err("DELIVERY_PREVIEW_SESSION_STALE");
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(not(windows))]
fn capture_visible_frame(_: tauri::Webview) -> Result<Vec<u8>, &'static str> {
    Err("DELIVERY_PREVIEW_CAPTURE_UNAVAILABLE")
}

#[cfg(windows)]
fn capture_visible_frame(child: tauri::Webview) -> Result<Vec<u8>, &'static str> {
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::System::Com::{
        IStream, StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET,
    };

    fn read_png(stream: &IStream) -> Option<Vec<u8>> {
        let mut size = 0;
        // SAFETY: only the completed WebView2 stream is read, on its original UI thread.
        // The exact allocation below covers the bounded byte count passed to Read.
        unsafe {
            stream.Seek(0, STREAM_SEEK_END, Some(&mut size)).ok()?;
            if !(8..=16 * 1024 * 1024).contains(&size) {
                return None;
            }
            stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
            let mut bytes = vec![0; size as usize];
            let mut read = 0;
            stream
                .Read(bytes.as_mut_ptr().cast(), size as u32, Some(&mut read))
                .ok()
                .ok()?;
            (u64::from(read) == size).then_some(bytes)
        }
    }

    let (send, receive) = mpsc::sync_channel(1);
    child
        .with_webview(move |platform| {
            // SAFETY: WebView2 lives on this thread. COM owns and releases the in-memory buffer.
            let capture = || -> windows::core::Result<()> {
                let core = unsafe { platform.controller().CoreWebView2()? };
                let stream = unsafe { CreateStreamOnHGlobal(Default::default(), true)? };
                let result = stream.clone();
                let completed = send.clone();
                let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                    let _ = completed.try_send(status.ok().and_then(|_| read_png(&result)));
                    Ok(())
                }));
                unsafe {
                    core.CapturePreview(
                        COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        &stream,
                        &handler,
                    )
                }
            };
            if capture().is_err() {
                let _ = send.try_send(None);
            }
        })
        .map_err(|_| "DELIVERY_PREVIEW_CAPTURE_FAILED")?;
    receive
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "DELIVERY_PREVIEW_CAPTURE_TIMEOUT")?
        .ok_or("DELIVERY_PREVIEW_CAPTURE_FAILED")
}

const PREVIEW_READINESS_SCRIPT: &str =
    "(()=>({readyState:document.readyState,path:location.pathname,bodyChildElementCount:document.body?.childElementCount??0}))()";

/// Wait for the native script callback on a blocking worker rather than the IPC caller.
async fn execute_readiness_probe(webview: &tauri::Webview) -> Result<serde_json::Value, String> {
    let webview = webview.clone();
    tauri::async_runtime::spawn_blocking(move || execute_readiness_probe_sync(&webview))
        .await
        .map_err(|_| "DELIVERY_PREVIEW_READINESS_DISPATCH_FAILED".to_string())?
}

/// Run the fixed WebView2 readiness script with a five-second callback deadline and a post-parse size bound.
fn execute_readiness_probe_sync(webview: &tauri::Webview) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        use webview2_com::{
            ExecuteScriptCompletedHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2,
        };
        use windows::core::HSTRING;
        let (sender, receiver) = mpsc::sync_channel(1);
        webview
            .with_webview(move |platform| {
                let outcome = (|| -> windows::core::Result<()> {
                    let core: ICoreWebView2 = unsafe { platform.controller().CoreWebView2()? };
                    let callback_sender = sender.clone();
                    let handler =
                        ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
                            let value = status.map(|_| result).map_err(|error| error.to_string());
                            let _ = callback_sender.send(value);
                            Ok(())
                        }));
                    unsafe {
                        core.ExecuteScript(&HSTRING::from(PREVIEW_READINESS_SCRIPT), &handler)?
                    };
                    Ok(())
                })();
                if let Err(error) = outcome {
                    let _ = sender.send(Err(error.to_string()));
                }
            })
            .map_err(|_| "DELIVERY_PREVIEW_READINESS_DISPATCH_FAILED".to_string())?;
        let raw = receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "DELIVERY_PREVIEW_READINESS_TIMEOUT".to_string())?
            .map_err(|_| "DELIVERY_PREVIEW_READINESS_EXECUTION_FAILED".to_string())?;
        let value: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|_| "DELIVERY_PREVIEW_READINESS_RESULT_INVALID".to_string())?;
        if encoded_json_size(&value) > 64 * 1024 {
            return Err("DELIVERY_PREVIEW_READINESS_RESULT_TOO_LARGE".to_string());
        }
        Ok(value)
    }
    #[cfg(not(windows))]
    {
        let _ = webview;
        Err("DELIVERY_PREVIEW_READINESS_PLATFORM_UNAVAILABLE".to_string())
    }
}

/// Measure serialized result size, treating serialization failure as oversized.
fn encoded_json_size(value: &serde_json::Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |encoded| encoded.len())
}

/// Validate DOM readiness state, path shape and element-count bounds without evaluating page quality.
fn validate_readiness(value: &PreviewReadinessResult) -> Result<(), String> {
    if !matches!(
        value.ready_state.as_str(),
        "loading" | "interactive" | "complete"
    ) || value.path.is_empty()
        || value.path.len() > 2_048
        || !value.path.starts_with('/')
        || value.path.contains('\0')
        || value.body_child_element_count > 1_000_000
    {
        return Err("DELIVERY_PREVIEW_READINESS_RESULT_INVALID".to_string());
    }
    Ok(())
}

/// Reject stale session coordinates before changing Preview geometry and visibility intent.
#[tauri::command]
pub fn delivery_preview_webview_layout(
    request: LayoutPreviewRequest,
    app: AppHandle,
    state: State<'_, DeliveryPreviewWebviewHost>,
) -> Result<(), &'static str> {
    validate_project_id(&request.project_id)?;
    validate_generation(request.session_generation)?;
    validate_bounds(&request.bounds)?;
    let current = state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?
        .clone()
        .ok_or("DELIVERY_PREVIEW_WEBVIEW_MISSING")?;
    if current.project_id != request.project_id
        || current.session_generation != request.session_generation
    {
        return Err("DELIVERY_PREVIEW_SESSION_STALE");
    }
    let webview = app
        .get_webview(PREVIEW_LABEL)
        .ok_or("DELIVERY_PREVIEW_WEBVIEW_MISSING")?;
    // A hidden review uses a placeholder rectangle. Do not resize the running page to 1x1
    // and trigger responsive layout changes while the user is marking its captured state.
    if request.visible {
        set_bounds(&webview, &request.bounds)?;
    }
    request_visibility(&state, request.visible)?;
    apply_visibility(&webview, &state)
}

/// Gives the privileged React shell a project-independent stacking gate.
///
/// Child WebViews are native surfaces and cannot be covered by a DOM modal. This
/// gate deliberately does not take a project ID: setup/project-switch dialogs must
/// also hide a stale Preview owned by the previously selected project. The requested
/// pane visibility is retained so clearing the gate restores only a Preview that the
/// active tab had already asked to show.

#[tauri::command]
pub fn delivery_preview_webview_set_shell_obscured(
    obscured: bool,
    app: AppHandle,
    state: State<'_, DeliveryPreviewWebviewHost>,
) -> Result<(), &'static str> {
    {
        let mut visibility = state
            .visibility
            .lock()
            .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?;
        visibility.shell_obscured = obscured;
    }
    if let Some(webview) = app.get_webview(PREVIEW_LABEL) {
        apply_visibility(&webview, &state)?;
    }
    Ok(())
}

/// Allow close only for the project currently owning Preview, or when no session exists.
#[tauri::command]
pub fn delivery_preview_webview_close(
    project_id: String,
    app: AppHandle,
    state: State<'_, DeliveryPreviewWebviewHost>,
) -> Result<(), &'static str> {
    validate_project_id(&project_id)?;
    let current = state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?
        .clone();
    if current
        .as_ref()
        .is_some_and(|session| session.project_id != project_id)
    {
        return Err("DELIVERY_PREVIEW_SESSION_STALE");
    }
    close_existing(&app, &state)
}

/// Close the native view, clear its binding/visibility intent and attempt profile-directory cleanup.
fn close_existing(
    app: &AppHandle,
    state: &State<'_, DeliveryPreviewWebviewHost>,
) -> Result<(), &'static str> {
    if let Some(webview) = app.get_webview(PREVIEW_LABEL) {
        webview
            .close()
            .map_err(|_| "DELIVERY_PREVIEW_WEBVIEW_CLOSE_FAILED")?;
    }
    let prior = state
        .session
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?
        .take();
    request_visibility(state, false)?;
    if let Some(prior) = prior {
        let _ = fs::remove_dir_all(prior.data_directory);
    }
    Ok(())
}

/// Update pane visibility intent without changing whether the shell currently obscures it.
fn request_visibility(
    state: &State<'_, DeliveryPreviewWebviewHost>,
    visible: bool,
) -> Result<(), &'static str> {
    state
        .visibility
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?
        .requested_visible = visible;
    Ok(())
}

/// Show Preview only when requested and no shell overlay is obscuring native content.
fn effective_visibility(visibility: &PreviewVisibility) -> bool {
    visibility.requested_visible && !visibility.shell_obscured
}

/// Read effective visibility under the mutex, then show or hide the native view outside the lock.
fn apply_visibility(
    webview: &tauri::Webview,
    state: &State<'_, DeliveryPreviewWebviewHost>,
) -> Result<(), &'static str> {
    let visibility = state
        .visibility
        .lock()
        .map_err(|_| "DELIVERY_PREVIEW_STATE_POISONED")?;
    let visible = effective_visibility(&visibility);
    drop(visibility);
    if visible {
        webview
            .show()
            .map_err(|_| "DELIVERY_PREVIEW_WEBVIEW_LAYOUT_FAILED")
    } else {
        webview
            .hide()
            .map_err(|_| "DELIVERY_PREVIEW_WEBVIEW_LAYOUT_FAILED")
    }
}

/// Sweep the owned Preview-profile root once per process and create a fresh profile for this session.
fn preview_data_directory(
    app: &AppHandle,
    project_id: &str,
    session_generation: u64,
) -> Result<PathBuf, &'static str> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|_| "DELIVERY_PREVIEW_PROFILE_UNAVAILABLE")?
        .join("preview-profiles");
    (*PREVIEW_PROFILE_SWEEP.get_or_init(|| {
        if root.exists() {
            fs::remove_dir_all(&root).map_err(|_| "DELIVERY_PREVIEW_PROFILE_UNAVAILABLE")?;
        }
        fs::create_dir_all(&root).map_err(|_| "DELIVERY_PREVIEW_PROFILE_UNAVAILABLE")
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
    fs::create_dir_all(&data_directory).map_err(|_| "DELIVERY_PREVIEW_PROFILE_UNAVAILABLE")?;
    Ok(data_directory)
}

/// Use a project digest and session generation for bounded diagnostic correlation without the raw project ID.
fn preview_operation_id(project_id: &str, session_generation: u64) -> String {
    let digest = hex::encode(Sha256::digest(project_id.as_bytes()));
    format!("preview:{}:{}", &digest[..24], session_generation)
}

/// Apply Preview position then size and map native layout failures to a stable code.
fn set_bounds(webview: &tauri::Webview, bounds: &PreviewBounds) -> Result<(), &'static str> {
    webview
        .set_position(LogicalPosition::new(bounds.x, bounds.y))
        .and_then(|_| webview.set_size(LogicalSize::new(bounds.width, bounds.height)))
        .map_err(|_| "DELIVERY_PREVIEW_WEBVIEW_LAYOUT_FAILED")
}

/// Require an explicit IPv4 loopback HTTP port and exact capability path without userinfo, query or fragment.
fn validate_preview_url(value: &str) -> Result<tauri::Url, &'static str> {
    if value.len() > 512 {
        return Err("DELIVERY_PREVIEW_URL_INVALID");
    }
    let url = tauri::Url::parse(value).map_err(|_| "DELIVERY_PREVIEW_URL_INVALID")?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !valid_capability_path(url.path())
    {
        return Err("DELIVERY_PREVIEW_URL_INVALID");
    }
    Ok(url)
}

/// Validate the fixed Preview path prefix and 32-character capability token shape.
fn valid_capability_path(path: &str) -> bool {
    let Some(token) = path
        .strip_prefix("/orchestra-preview/")
        .and_then(|value| value.strip_suffix('/'))
    else {
        return false;
    };
    token.len() == 32
        && token
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || value == '_' || value == '-')
}

/// Keep top-level navigation on the configured origin and capability-path prefix.
fn navigation_allowed(candidate: &str, allowed_origin: &str, allowed_path: &str) -> bool {
    let Ok(candidate) = tauri::Url::parse(candidate) else {
        return false;
    };
    let candidate_origin = match (candidate.host_str(), candidate.port()) {
        (Some(host), Some(port)) => {
            format!("{}://{}:{}", candidate.scheme(), host, port)
        }
        _ => return false,
    };
    candidate_origin == allowed_origin && candidate.path().starts_with(allowed_path)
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
        return Err("DELIVERY_PREVIEW_PROJECT_INVALID");
    }
    Ok(())
}

/// Require a positive session generation representable exactly by the JavaScript client.
fn validate_generation(value: u64) -> Result<(), &'static str> {
    if value == 0 || value > 9_007_199_254_740_991 {
        return Err("DELIVERY_PREVIEW_GENERATION_INVALID");
    }
    Ok(())
}

/// Require finite nonnegative coordinates and positive dimensions within the native geometry limit.
fn validate_bounds(bounds: &PreviewBounds) -> Result<(), &'static str> {
    let values = [bounds.x, bounds.y, bounds.width, bounds.height];
    if values.iter().any(|value| !value.is_finite())
        || bounds.x < 0.0
        || bounds.y < 0.0
        || bounds.width < 1.0
        || bounds.height < 1.0
        || values.iter().any(|value| *value > 16_384.0)
    {
        return Err("DELIVERY_PREVIEW_BOUNDS_INVALID");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        effective_visibility, navigation_allowed, preview_operation_id, valid_capability_path,
        validate_bounds, validate_preview_url, validate_readiness, PreviewBounds,
        PreviewReadinessRequest, PreviewReadinessResult, PreviewVisibility,
        PREVIEW_READINESS_SCRIPT,
    };

    const TOKEN: &str = "abcdefghijklmnopqrstuvwxyzABCDEF";

    #[test]

    fn capture_requires_current_visible_preview() {
        let state = super::DeliveryPreviewWebviewHost::default();
        let mut request = PreviewReadinessRequest {
            project_id: "one".into(),
            session_generation: 7,
        };
        assert!(super::visible_instance(&state, &request).is_err());
        let instance = uuid::Uuid::new_v4();
        *state.session.lock().unwrap() = Some(super::PreviewSession {
            instance,
            project_id: "one".into(),
            session_generation: 7,
            url: String::new(),
            data_directory: Default::default(),
        });
        assert!(super::visible_instance(&state, &request).is_err());
        state.visibility.lock().unwrap().requested_visible = true;
        assert_eq!(super::visible_instance(&state, &request), Ok(instance));
        request.session_generation = 8;
        assert!(super::visible_instance(&state, &request).is_err());
        request.session_generation = 7;
        request.project_id = "two".into();
        assert!(super::visible_instance(&state, &request).is_err());
        request.project_id = "one".into();
        state.visibility.lock().unwrap().shell_obscured = true;
        assert!(super::visible_instance(&state, &request).is_err());
    }

    #[test]
    /// Verify shell overlays hide Preview without replacing pane visibility intent.
    fn shell_obscuring_overrides_requested_preview_visibility() {
        assert!(effective_visibility(&PreviewVisibility {
            requested_visible: true,
            shell_obscured: false,
        }));
        assert!(!effective_visibility(&PreviewVisibility {
            requested_visible: true,
            shell_obscured: true,
        }));
        assert!(!effective_visibility(&PreviewVisibility {
            requested_visible: false,
            shell_obscured: false,
        }));
    }

    #[test]

    /// Admit the exact loopback capability shape and reject external or unscoped URLs.
    fn only_loopback_capability_urls_are_admitted() {
        let allowed = format!("http://127.0.0.1:49152/orchestra-preview/{TOKEN}/");
        assert!(validate_preview_url(&allowed).is_ok());
        assert!(validate_preview_url(
            "https://example.com/orchestra-preview/abcdefghijklmnopqrstuvwxyzABCDEF/"
        )
        .is_err());
        assert!(validate_preview_url("http://127.0.0.1:49152/").is_err());
        assert!(valid_capability_path(&format!(
            "/orchestra-preview/{TOKEN}/"
        )));
    }

    #[test]

    /// Verify nested routes remain confined to the configured Preview origin and token prefix.
    fn navigation_stays_inside_the_exact_preview_capability() {
        let origin = "http://127.0.0.1:49152";
        let prefix = "/orchestra-preview/abcdefghijklmnopqrstuvwxyzABCDEF/";
        assert!(navigation_allowed(
            &format!("{origin}{prefix}settings"),
            origin,
            prefix,
        ));
        assert!(!navigation_allowed(
            "http://127.0.0.1:49152/orchestra-preview/other/",
            origin,
            prefix,
        ));
        assert!(!navigation_allowed("https://example.com/", origin, prefix,));
    }

    #[test]

    /// Cover valid geometry and rejection of negative placement.
    fn invalid_or_unbounded_layouts_fail_closed() {
        assert!(validate_bounds(&PreviewBounds {
            x: 10.0,
            y: 20.0,
            width: 640.0,
            height: 480.0,
        })
        .is_ok());
        assert!(validate_bounds(&PreviewBounds {
            x: -1.0,
            y: 0.0,
            width: 640.0,
            height: 480.0,
        })
        .is_err());
    }

    #[test]

    /// Reject extra browser-operation fields in the fixed readiness request.
    fn readiness_probe_wire_shape_has_no_browser_operation() {
        let request: PreviewReadinessRequest = serde_json::from_value(serde_json::json!({
            "projectId": "project:one",
            "sessionGeneration": 3
        }))
        .expect("readiness request");
        assert_eq!(request.project_id, "project:one");
        assert_eq!(request.session_generation, 3);
        assert!(
            serde_json::from_value::<PreviewReadinessRequest>(serde_json::json!({
                "projectId": "project:one",
                "sessionGeneration": 3,
                "operation": { "kind": "click" }
            }))
            .is_err()
        );
    }

    #[test]

    /// Pin the limited DOM observations and reject oversized paths or invalid readiness states.
    fn readiness_result_is_content_minimized_and_bounded() {
        assert!(PREVIEW_READINESS_SCRIPT.contains("document.readyState"));
        assert!(PREVIEW_READINESS_SCRIPT.contains("location.pathname"));
        assert!(!PREVIEW_READINESS_SCRIPT.contains("querySelector"));
        assert!(!PREVIEW_READINESS_SCRIPT.contains("innerText"));
        assert!(!PREVIEW_READINESS_SCRIPT.contains("localStorage"));
        assert!(validate_readiness(&PreviewReadinessResult {
            ready_state: "complete".to_string(),
            path: format!("/orchestra-preview/{TOKEN}/"),
            body_child_element_count: 1,
        })
        .is_ok());
        assert!(validate_readiness(&PreviewReadinessResult {
            ready_state: "complete".to_string(),
            path: "x".repeat(2_049),
            body_child_element_count: 1,
        })
        .is_err());
        assert!(validate_readiness(&PreviewReadinessResult {
            ready_state: "executed".to_string(),
            path: "/".to_string(),
            body_child_element_count: 1,
        })
        .is_err());
    }

    #[test]

    /// Verify diagnostic coordinates contain the generation and digest without the raw project identifier.
    fn preview_diagnostic_operation_ids_are_bounded_and_content_free() {
        let value = preview_operation_id("project:customer-secret", 42);
        assert!(value.starts_with("preview:"));
        assert!(value.ends_with(":42"));
        assert!(!value.contains("customer-secret"));
        assert!(value.len() <= 128);
    }
}
