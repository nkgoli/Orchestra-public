//! Bounded, restricted operational diagnostics (NFR-SUP-001, ADR-021, ADR-028 §7).
//!
//! These records deliberately cannot carry product content, credentials, URLs, headers,
//! filesystem paths, stack traces, or provider payloads.

use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::io::Write;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub type SidecarExitListener = Box<dyn FnOnce() + Send + 'static>;

const DEFAULT_MAX_BYTES: u64 = 1024 * 1024;
const DEFAULT_GENERATIONS: usize = 3;
const MAX_PROJECTION_DURATION_MS: u64 = 10 * 60 * 1_000;
const MAX_PROJECTION_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_INVALIDATION_BATCH: u64 = 1_000_000;
const LOG_FILE: &str = "desktop.jsonl";
const SESSION_FILE: &str = "desktop-session.json";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DiagnosticSeverity {
    Info,
    Warning,
    Error,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagnosticRecordRequest {
    pub code: String,
    pub severity: DiagnosticSeverity,
    #[serde(default)]
    pub reason_code: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub response_bytes: Option<u64>,
    #[serde(default)]
    pub invalidation_count: Option<u64>,
    #[serde(default)]
    pub reload_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticReceipt {
    pub diagnostic_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiagnosticsError {
    Unavailable,
    InvalidRequest,
    PersistFailed,
    RevealFailed,
}

impl DiagnosticsError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable => "DIAGNOSTICS_UNAVAILABLE",
            Self::InvalidRequest => "DIAGNOSTICS_REQUEST_INVALID",
            Self::PersistFailed => "DIAGNOSTICS_PERSIST_FAILED",
            Self::RevealFailed => "DIAGNOSTICS_REVEAL_FAILED",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagnosticRecord<'a> {
    timestamp_ms: u64,
    component: &'static str,
    severity: DiagnosticSeverity,
    code: &'a str,
    diagnostic_id: &'a str,
    process_id: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason_code: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    correlation_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invalidation_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reload_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    child_process_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
}

#[derive(Default)]
struct DiagnosticCoordinates<'a> {
    reason_code: Option<&'a str>,
    operation_id: Option<&'a str>,
    request_id: Option<&'a str>,
    correlation_id: Option<&'a str>,
    duration_ms: Option<u64>,
    response_bytes: Option<u64>,
    invalidation_count: Option<u64>,
    reload_count: Option<u64>,
    child_process_id: Option<u32>,
    exit_code: Option<i32>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DesktopSessionMarker {
    version: u8,
    process_id: u32,
    session_id: String,
}

/// A marker is a small native record, never a path to follow or arbitrary bytes to
/// overwrite. Atomic leaf replacement also preserves any other hard links.
fn read_desktop_session(path: &Path) -> Result<Option<DesktopSessionMarker>, DiagnosticsError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(DiagnosticsError::PersistFailed),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(DiagnosticsError::InvalidRequest);
        }
    }
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 512 {
        return Err(DiagnosticsError::InvalidRequest);
    }
    let file = std::fs::File::open(path).map_err(|_| DiagnosticsError::PersistFailed)?;
    let mut bytes = Vec::new();
    file.take(513)
        .read_to_end(&mut bytes)
        .map_err(|_| DiagnosticsError::PersistFailed)?;
    if bytes.len() > 512 {
        return Err(DiagnosticsError::InvalidRequest);
    }
    let marker: DesktopSessionMarker =
        serde_json::from_slice(&bytes).map_err(|_| DiagnosticsError::InvalidRequest)?;
    if marker.version != 1
        || marker.process_id == 0
        || uuid::Uuid::parse_str(&marker.session_id).is_err()
    {
        return Err(DiagnosticsError::InvalidRequest);
    }
    Ok(Some(marker))
}

#[derive(Clone)]
pub struct NativeDiagnostics {
    data_root: PathBuf,
    max_bytes: u64,
    generations: usize,
    write_lock: Arc<Mutex<()>>,
    supervised_sidecars: Arc<Mutex<BTreeSet<u32>>>,
    desktop_session: Arc<Mutex<Option<String>>>,
}

impl Default for NativeDiagnostics {
    fn default() -> Self {
        Self::new(orchestra_data_root().unwrap_or_default())
    }
}

impl NativeDiagnostics {
    #[cfg(windows)]
    pub(crate) fn record_child_lifetime(&self, pid: u32, reason_code: &'static str) {
        let severity = if reason_code == "CHILD_OUTSIDE_CALLER_JOB" {
            DiagnosticSeverity::Info
        } else {
            DiagnosticSeverity::Warning
        };
        let _ = self.record(
            severity,
            "NATIVE_CHILD_PROCESS_LIFETIME",
            DiagnosticCoordinates {
                child_process_id: Some(pid),
                reason_code: Some(reason_code),
                ..DiagnosticCoordinates::default()
            },
        );
    }
    #[cfg(windows)]
    pub(crate) fn record_webview_failure(&self, kind: i32, reason: i32, exit_code: Option<i32>) {
        let code = match kind {
            0 => "DESKTOP_WEBVIEW_BROWSER_EXITED",
            1 => "DESKTOP_WEBVIEW_RENDERER_EXITED",
            2 => "DESKTOP_WEBVIEW_RENDERER_UNRESPONSIVE",
            3 => "DESKTOP_WEBVIEW_FRAME_EXITED",
            6 => "DESKTOP_WEBVIEW_GPU_EXITED",
            _ => "DESKTOP_WEBVIEW_PROCESS_FAILED",
        };
        let reason_code = Some(match reason {
            1 => "WEBVIEW_UNRESPONSIVE",
            2 => "WEBVIEW_TERMINATED",
            3 => "WEBVIEW_CRASHED",
            4 => "WEBVIEW_LAUNCH_FAILED",
            5 => "WEBVIEW_OUT_OF_MEMORY",
            6 => "WEBVIEW_PROFILE_DELETED",
            _ => "WEBVIEW_FAILURE_REASON_UNAVAILABLE",
        });
        let _ = self.record(
            DiagnosticSeverity::Error,
            code,
            DiagnosticCoordinates {
                reason_code,
                exit_code,
                ..DiagnosticCoordinates::default()
            },
        );
    }

    /// Called only by the primary instance's setup. A prior running marker is evidence
    /// of an unobserved exit, never proof of its cause or permission to replay work.
    pub(crate) fn begin_desktop_session(&self) {
        let Ok(directory) = self.log_directory() else {
            return;
        };
        if fs::create_dir_all(&directory).is_err() {
            return;
        }
        let path = directory.join(SESSION_FILE);
        let previous = match read_desktop_session(&path) {
            Ok(previous) => previous,
            Err(_) => {
                let _ = self.record_internal(
                    DiagnosticSeverity::Warning,
                    "DESKTOP_SESSION_MARKER_UNAVAILABLE",
                    None,
                    None,
                );
                return;
            }
        };
        if previous.is_some() {
            let _ = self.record_internal(
                DiagnosticSeverity::Warning,
                "DESKTOP_PREVIOUS_EXIT_UNOBSERVED",
                Some("DESKTOP_TERMINATION_REASON_UNAVAILABLE"),
                None,
            );
        }
        let session_id = uuid::Uuid::new_v4().to_string();
        let marker = DesktopSessionMarker {
            version: 1,
            process_id: std::process::id(),
            session_id: session_id.clone(),
        };
        let pending = directory.join("desktop-session.pending");
        // Only a valid leftover native marker may be unlinked. Unknown data and
        // reparse leaves remain untouched; failure affects evidence, never startup.
        let prepared = (|| -> Result<(), DiagnosticsError> {
            if read_desktop_session(&pending)?.is_some() {
                fs::remove_file(&pending).map_err(|_| DiagnosticsError::PersistFailed)?;
            }
            let bytes = serde_json::to_vec(&marker).map_err(|_| DiagnosticsError::PersistFailed)?;
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&pending)
                .map_err(|_| DiagnosticsError::PersistFailed)?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_data())
                .map_err(|_| DiagnosticsError::PersistFailed)?;
            drop(file);
            if read_desktop_session(&path)? != previous {
                return Err(DiagnosticsError::PersistFailed);
            }
            fs::rename(&pending, &path).map_err(|_| DiagnosticsError::PersistFailed)
        })();
        if prepared.is_ok() {
            if let Ok(mut session) = self.desktop_session.lock() {
                *session = Some(session_id);
            }
        } else {
            // Cleanup only this write's exact marker; never discard foreign data.
            if read_desktop_session(&pending).ok().flatten().as_ref() == Some(&marker) {
                let _ = fs::remove_file(pending);
            }
            let _ = self.record_internal(
                DiagnosticSeverity::Warning,
                "DESKTOP_SESSION_MARKER_UNAVAILABLE",
                None,
                None,
            );
        }
    }

    pub(crate) fn record_desktop_exit_requested(&self, code: Option<i32>) {
        let _ = self.record(
            DiagnosticSeverity::Info,
            "DESKTOP_EXIT_REQUESTED",
            DiagnosticCoordinates {
                exit_code: code,
                ..DiagnosticCoordinates::default()
            },
        );
    }

    pub(crate) fn finish_desktop_session(&self) {
        let _ = self.record_internal(DiagnosticSeverity::Info, "DESKTOP_SHELL_EXITED", None, None);
        let Ok(directory) = self.log_directory() else {
            return;
        };
        let Ok(mut session) = self.desktop_session.lock() else {
            return;
        };
        let Some(expected) = session.as_ref() else {
            return;
        };
        let path = directory.join(SESSION_FILE);
        let Ok(Some(marker)) = read_desktop_session(&path) else {
            return;
        };
        if marker.version != 1
            || marker.process_id != std::process::id()
            || &marker.session_id != expected
        {
            return;
        }
        if fs::remove_file(path).is_ok() {
            *session = None;
        }
    }

    pub fn new(data_root: PathBuf) -> Self {
        Self {
            data_root,
            max_bytes: DEFAULT_MAX_BYTES,
            generations: DEFAULT_GENERATIONS,
            write_lock: Arc::new(Mutex::new(())),
            supervised_sidecars: Arc::new(Mutex::new(BTreeSet::new())),
            desktop_session: Arc::new(Mutex::new(None)),
        }
    }

    #[cfg(test)]
    fn with_limits(data_root: PathBuf, max_bytes: u64, generations: usize) -> Self {
        Self {
            data_root,
            max_bytes,
            generations,
            write_lock: Arc::new(Mutex::new(())),
            supervised_sidecars: Arc::new(Mutex::new(BTreeSet::new())),
            desktop_session: Arc::new(Mutex::new(None)),
        }
    }

    pub fn record_renderer(
        &self,
        request: &DiagnosticRecordRequest,
    ) -> Result<DiagnosticReceipt, DiagnosticsError> {
        if !allowed_renderer_code(&request.code)
            || request
                .reason_code
                .as_deref()
                .is_some_and(|value| !safe_code(value))
            || request
                .request_id
                .as_deref()
                .is_some_and(|value| !safe_identifier(value))
            || request
                .correlation_id
                .as_deref()
                .is_some_and(|value| !safe_identifier(value))
            || request
                .operation_id
                .as_deref()
                .is_some_and(|value| !safe_identifier(value))
            || !valid_renderer_measurements(request)
        {
            return Err(DiagnosticsError::InvalidRequest);
        }
        self.record(
            request.severity,
            &request.code,
            DiagnosticCoordinates {
                reason_code: request.reason_code.as_deref(),
                operation_id: request.operation_id.as_deref(),
                request_id: request.request_id.as_deref(),
                correlation_id: request.correlation_id.as_deref(),
                duration_ms: request.duration_ms,
                response_bytes: request.response_bytes,
                invalidation_count: request.invalidation_count,
                reload_count: request.reload_count,
                ..DiagnosticCoordinates::default()
            },
        )
    }

    pub fn record_internal(
        &self,
        severity: DiagnosticSeverity,
        code: &'static str,
        reason_code: Option<&str>,
        operation_id: Option<&str>,
    ) -> Result<DiagnosticReceipt, DiagnosticsError> {
        if !safe_code(code)
            || reason_code.is_some_and(|value| !safe_code(value))
            || operation_id.is_some_and(|value| !safe_identifier(value))
        {
            return Err(DiagnosticsError::InvalidRequest);
        }
        self.record(
            severity,
            code,
            DiagnosticCoordinates {
                reason_code,
                operation_id,
                ..DiagnosticCoordinates::default()
            },
        )
    }

    /// Native readiness stages contain only a closed outcome, opaque operation and elapsed time.
    pub(crate) fn record_bootstrap(
        &self,
        code: &'static str,
        reason_code: Option<&str>,
        operation_id: &str,
        duration_ms: u64,
    ) -> Result<DiagnosticReceipt, DiagnosticsError> {
        if !safe_code(code)
            || !safe_identifier(operation_id)
            || reason_code.is_some_and(|value| !safe_code(value))
        {
            return Err(DiagnosticsError::InvalidRequest);
        }
        self.record(
            if reason_code.is_some() {
                DiagnosticSeverity::Warning
            } else {
                DiagnosticSeverity::Info
            },
            code,
            DiagnosticCoordinates {
                reason_code,
                operation_id: Some(operation_id),
                duration_ms: Some(duration_ms.min(MAX_PROJECTION_DURATION_MS)),
                ..DiagnosticCoordinates::default()
            },
        )
    }

    /// Correlate broker requests using only opaque IDs and restricted measurements.
    pub(crate) fn record_broker(
        &self,
        severity: DiagnosticSeverity,
        code: &'static str,
        reason_code: Option<&str>,
        request_id: Option<&str>,
        duration_ms: u64,
    ) -> Result<DiagnosticReceipt, DiagnosticsError> {
        if !safe_code(code)
            || reason_code.is_some_and(|value| !safe_code(value))
            || request_id.is_some_and(|value| {
                value
                    .strip_prefix("broker-request-")
                    .is_none_or(|id| id.len() != 36 || uuid::Uuid::parse_str(id).is_err())
            })
        {
            return Err(DiagnosticsError::InvalidRequest);
        }
        self.record(
            severity,
            code,
            DiagnosticCoordinates {
                reason_code,
                request_id,
                correlation_id: request_id,
                duration_ms: Some(duration_ms.min(MAX_PROJECTION_DURATION_MS)),
                ..DiagnosticCoordinates::default()
            },
        )
    }

    pub fn supervise_sidecar(
        &self,
        mut child: Child,
        operation_id: String,
        on_exit: Option<SidecarExitListener>,
    ) {
        let child_process_id = child.id();
        let fatal = child
            .stderr
            .take()
            .and_then(crate::process_diagnostics::drain_fatal_stderr);
        if let Ok(mut supervised) = self.supervised_sidecars.lock() {
            supervised.insert(child_process_id);
        }
        let _ = self.record(
            DiagnosticSeverity::Info,
            "SIDECAR_PROCESS_STARTED",
            DiagnosticCoordinates {
                operation_id: Some(&operation_id),
                child_process_id: Some(child_process_id),
                ..DiagnosticCoordinates::default()
            },
        );
        let diagnostics = self.clone();
        let observer = std::thread::Builder::new()
            .name("sidecar-exit-observer".into())
            .spawn(move || {
                match child.wait() {
                    Ok(status) if status.success() => {
                        let _ = diagnostics.record(
                            DiagnosticSeverity::Info,
                            "SIDECAR_PROCESS_STOPPED",
                            DiagnosticCoordinates {
                                operation_id: Some(&operation_id),
                                child_process_id: Some(child_process_id),
                                exit_code: status.code(),
                                ..DiagnosticCoordinates::default()
                            },
                        );
                    }
                    Ok(status) => {
                        let _ = diagnostics.record(
                            DiagnosticSeverity::Error,
                            "SIDECAR_PROCESS_EXITED",
                            DiagnosticCoordinates {
                                reason_code: Some(crate::process_diagnostics::sidecar_exit_reason(
                                    status.code(),
                                    fatal.as_ref().map(|value| value.after_exit()).unwrap_or(0),
                                )),
                                operation_id: Some(&operation_id),
                                child_process_id: Some(child_process_id),
                                exit_code: status.code(),
                                ..DiagnosticCoordinates::default()
                            },
                        );
                    }
                    Err(_) => {
                        let _ = diagnostics.record(
                            DiagnosticSeverity::Error,
                            "SIDECAR_PROCESS_WAIT_FAILED",
                            DiagnosticCoordinates {
                                operation_id: Some(&operation_id),
                                child_process_id: Some(child_process_id),
                                ..DiagnosticCoordinates::default()
                            },
                        );
                    }
                }
                if let Ok(mut supervised) = diagnostics.supervised_sidecars.lock() {
                    supervised.remove(&child_process_id);
                }
                if let Some(listener) = on_exit {
                    listener();
                }
            });
        if observer.is_err() {
            self.observer_unavailable(child_process_id);
        }
    }

    /// An existing service has no Child owned by this shell. Observe its validated
    /// pinned handle too, without restarting it or treating a PID as authority.
    pub(crate) fn supervise_adopted_sidecar(
        &self,
        pid: u32,
        wait: impl FnOnce() -> Result<i32, ()> + Send + 'static,
        on_exit: SidecarExitListener,
    ) {
        let Ok(mut supervised) = self.supervised_sidecars.lock() else {
            return;
        };
        if !supervised.insert(pid) {
            return;
        }
        drop(supervised);
        let _ = self.record(
            DiagnosticSeverity::Info,
            "SIDECAR_PROCESS_OBSERVED",
            DiagnosticCoordinates {
                child_process_id: Some(pid),
                ..DiagnosticCoordinates::default()
            },
        );
        let diagnostics = self.clone();
        let observer = std::thread::Builder::new()
            .name("adopted-sidecar-observer".into())
            .spawn(move || {
                let result = wait();
                let (severity, code, reason, exit_code) = match result {
                    Ok(0) => (
                        DiagnosticSeverity::Info,
                        "SIDECAR_PROCESS_STOPPED",
                        None,
                        Some(0),
                    ),
                    Ok(code) => (
                        DiagnosticSeverity::Error,
                        "SIDECAR_PROCESS_EXITED",
                        Some(crate::process_diagnostics::sidecar_exit_reason(
                            Some(code),
                            0,
                        )),
                        Some(code),
                    ),
                    Err(()) => (
                        DiagnosticSeverity::Warning,
                        "SIDECAR_PROCESS_WAIT_FAILED",
                        None,
                        None,
                    ),
                };
                let _ = diagnostics.record(
                    severity,
                    code,
                    DiagnosticCoordinates {
                        reason_code: reason,
                        child_process_id: Some(pid),
                        exit_code,
                        ..DiagnosticCoordinates::default()
                    },
                );
                if let Ok(mut supervised) = diagnostics.supervised_sidecars.lock() {
                    supervised.remove(&pid);
                }
                on_exit();
            });
        if observer.is_err() {
            self.observer_unavailable(pid);
        }
    }

    fn observer_unavailable(&self, pid: u32) {
        if let Ok(mut supervised) = self.supervised_sidecars.lock() {
            supervised.remove(&pid);
        }
        let _ = self.record(
            DiagnosticSeverity::Warning,
            "NATIVE_PROCESS_OBSERVER_UNAVAILABLE",
            DiagnosticCoordinates {
                child_process_id: Some(pid),
                ..DiagnosticCoordinates::default()
            },
        );
    }

    pub fn supervise_lifecycle_helper(&self, mut child: Child, operation_id: String) {
        let child_process_id = child.id();
        let _ = self.record(
            DiagnosticSeverity::Info,
            "LIFECYCLE_HELPER_STARTED",
            DiagnosticCoordinates {
                operation_id: Some(&operation_id),
                child_process_id: Some(child_process_id),
                ..DiagnosticCoordinates::default()
            },
        );
        let diagnostics = self.clone();
        let observer = std::thread::Builder::new()
            .name("lifecycle-exit-observer".into())
            .spawn(move || match child.wait() {
                Ok(status) if status.success() => {
                    let _ = diagnostics.record(
                        DiagnosticSeverity::Info,
                        "LIFECYCLE_HELPER_COMPLETED",
                        DiagnosticCoordinates {
                            operation_id: Some(&operation_id),
                            child_process_id: Some(child_process_id),
                            exit_code: status.code(),
                            ..DiagnosticCoordinates::default()
                        },
                    );
                }
                Ok(status) => {
                    let _ = diagnostics.record(
                        DiagnosticSeverity::Error,
                        "LIFECYCLE_HELPER_FAILED",
                        DiagnosticCoordinates {
                            reason_code: Some("LIFECYCLE_HELPER_NONZERO_EXIT"),
                            operation_id: Some(&operation_id),
                            child_process_id: Some(child_process_id),
                            exit_code: status.code(),
                            ..DiagnosticCoordinates::default()
                        },
                    );
                }
                Err(_) => {
                    let _ = diagnostics.record(
                        DiagnosticSeverity::Error,
                        "LIFECYCLE_HELPER_WAIT_FAILED",
                        DiagnosticCoordinates {
                            operation_id: Some(&operation_id),
                            child_process_id: Some(child_process_id),
                            ..DiagnosticCoordinates::default()
                        },
                    );
                }
            });
        if observer.is_err() {
            self.observer_unavailable(child_process_id);
        }
    }

    pub fn reveal(&self) -> Result<(), DiagnosticsError> {
        let directory = self.log_directory()?;
        fs::create_dir_all(&directory).map_err(|_| DiagnosticsError::PersistFailed)?;
        #[cfg(windows)]
        let mut command = {
            let mut command = Command::new("explorer.exe");
            command.arg(&directory).creation_flags(CREATE_NO_WINDOW);
            command
        };
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut command = Command::new("open");
            command.arg(&directory);
            command
        };
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let mut command = {
            let mut command = Command::new("xdg-open");
            command.arg(&directory);
            command
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| DiagnosticsError::RevealFailed)?;
        Ok(())
    }

    fn record(
        &self,
        severity: DiagnosticSeverity,
        code: &str,
        coordinates: DiagnosticCoordinates<'_>,
    ) -> Result<DiagnosticReceipt, DiagnosticsError> {
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| DiagnosticsError::PersistFailed)?;
        self.record_locked(severity, code, coordinates)
    }

    /// Panic hooks must not wait for a diagnostics mutex the panicking thread owns.
    pub(crate) fn record_desktop_panic(&self) {
        if let Ok(_guard) = self.write_lock.try_lock() {
            let _ = self.record_locked(
                DiagnosticSeverity::Error,
                "DESKTOP_RUST_PANIC",
                DiagnosticCoordinates::default(),
            );
        }
    }

    fn record_locked(
        &self,
        severity: DiagnosticSeverity,
        code: &str,
        coordinates: DiagnosticCoordinates<'_>,
    ) -> Result<DiagnosticReceipt, DiagnosticsError> {
        let directory = self.log_directory()?;
        fs::create_dir_all(&directory).map_err(|_| DiagnosticsError::PersistFailed)?;
        let diagnostic_id = format!("diagnostic-{}", uuid::Uuid::new_v4());
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| DiagnosticsError::PersistFailed)?
            .as_millis()
            .try_into()
            .map_err(|_| DiagnosticsError::PersistFailed)?;
        let bytes = serde_json::to_vec(&DiagnosticRecord {
            timestamp_ms,
            component: "desktopShell",
            severity,
            code,
            diagnostic_id: &diagnostic_id,
            process_id: std::process::id(),
            reason_code: coordinates.reason_code,
            operation_id: coordinates.operation_id,
            request_id: coordinates.request_id,
            correlation_id: coordinates.correlation_id,
            duration_ms: coordinates.duration_ms,
            response_bytes: coordinates.response_bytes,
            invalidation_count: coordinates.invalidation_count,
            reload_count: coordinates.reload_count,
            child_process_id: coordinates.child_process_id,
            exit_code: coordinates.exit_code,
        })
        .map_err(|_| DiagnosticsError::PersistFailed)?;
        if bytes.len() > 1024 {
            return Err(DiagnosticsError::InvalidRequest);
        }
        let path = directory.join(LOG_FILE);
        rotate_if_required(
            &path,
            self.max_bytes,
            self.generations,
            (bytes.len() + 1) as u64,
        )?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|_| DiagnosticsError::PersistFailed)?;
        file.write_all(&bytes)
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|_| file.flush())
            .map_err(|_| DiagnosticsError::PersistFailed)?;
        Ok(DiagnosticReceipt { diagnostic_id })
    }

    fn log_directory(&self) -> Result<PathBuf, DiagnosticsError> {
        if self.data_root.as_os_str().is_empty() {
            return Err(DiagnosticsError::Unavailable);
        }
        Ok(self.data_root.join("logs"))
    }
}

fn rotate_if_required(
    path: &Path,
    max_bytes: u64,
    generations: usize,
    incoming_bytes: u64,
) -> Result<(), DiagnosticsError> {
    let current_size = fs::metadata(path).map(|value| value.len()).unwrap_or(0);
    if current_size + incoming_bytes <= max_bytes {
        return Ok(());
    }
    let oldest = rotated_path(path, generations);
    let _ = fs::remove_file(oldest);
    for generation in (1..generations).rev() {
        let source = rotated_path(path, generation);
        let destination = rotated_path(path, generation + 1);
        match fs::rename(source, destination) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(DiagnosticsError::PersistFailed),
        }
    }
    match fs::rename(path, rotated_path(path, 1)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(DiagnosticsError::PersistFailed),
    }
}

fn rotated_path(path: &Path, generation: usize) -> PathBuf {
    PathBuf::from(format!("{}.{}", path.display(), generation))
}

fn allowed_renderer_code(value: &str) -> bool {
    matches!(
        value,
        "APP_CONNECTION_BOOTSTRAP_FAILED"
            | "APP_SERVICE_START_FAILED"
            | "APP_SERVICE_RECONNECT_STARTED"
            | "APP_SERVICE_RECONNECT_COMPLETED"
            | "APP_SERVICE_RECONNECT_FAILED"
            | "APP_SERVICE_RECONNECT_CANCELLED"
            | "APP_SERVICE_READ_TIMEOUT"
            | "APP_LIVE_UPDATES_CATCHUP"
            | "APP_PROJECT_LOAD_FAILED"
            | "APP_AUTONOMOUS_STATE_LOAD_FAILED"
            | "APP_LIVE_UPDATES_DISCONNECTED"
            | "APP_CREDENTIAL_ACTION_FAILED"
            | "APP_STAFFING_LOAD_FAILED"
            | "APP_STAFFING_COMMAND_FAILED"
            | "APP_PROJECT_COMMAND_STARTED"
            | "APP_PROJECT_COMMAND_COMPLETED"
            | "APP_PROJECT_COMMAND_FAILED"
            | "APP_LIVE_UPDATES_CONNECTED"
            | "APP_LIVE_UPDATES_RESUMED"
            | "APP_LIVE_UPDATES_RECONNECTED"
            | "APP_PROJECT_CREATE_FAILED"
            | "APP_PROJECT_IMPORT_FAILED"
            | "APP_PROJECT_TEAM_FAILED"
            | "APP_MESSAGE_SEND_FAILED"
            | "APP_AUTONOMOUS_COMMAND_FAILED"
            | "APP_PROJECT_PROJECTION_MEASURED"
            | "APP_PROJECT_OPENING_CHAT_MEASURED"
            | "APP_PROJECT_INVALIDATION_BATCH_MEASURED"
            | "APP_CODING_AGENT_READINESS_FAILED"
            | "APP_CODING_AGENT_LOGIN_FAILED"
            | "APP_CODING_AGENT_TERMINAL_START_FAILED"
            | "APP_CODING_AGENT_IDENTITY_FAILED"
            | "APP_CODING_AGENT_TERMINAL_RENDER_FAILED"
            | "APP_DELIVERY_PREVIEW_FAILED"
            | "APP_WINDOW_CHROME_FAILED"
            | "APP_DELIVERY_PREVIEW_WEBVIEW_READY"
            | "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERY_STARTED"
            | "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERED"
            | "APP_UNHANDLED_ERROR"
            | "APP_UNHANDLED_REJECTION"
    )
}

fn valid_renderer_measurements(request: &DiagnosticRecordRequest) -> bool {
    match request.code.as_str() {
        "APP_PROJECT_PROJECTION_MEASURED" | "APP_PROJECT_OPENING_CHAT_MEASURED" => {
            request
                .duration_ms
                .is_some_and(|value| value <= MAX_PROJECTION_DURATION_MS)
                && request
                    .response_bytes
                    .is_some_and(|value| value <= MAX_PROJECTION_RESPONSE_BYTES)
                && request.invalidation_count.is_none()
                && request.reload_count.is_none()
        }
        "APP_PROJECT_INVALIDATION_BATCH_MEASURED" => {
            request
                .invalidation_count
                .is_some_and(|value| (1..=MAX_INVALIDATION_BATCH).contains(&value))
                && request.reload_count == Some(1)
                && request.duration_ms.is_none()
                && request.response_bytes.is_none()
        }
        "APP_DELIVERY_PREVIEW_FAILED"
        | "APP_DELIVERY_PREVIEW_WEBVIEW_READY"
        | "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERY_STARTED"
        | "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERED" => {
            request
                .duration_ms
                .is_none_or(|value| value <= MAX_PROJECTION_DURATION_MS)
                && request.response_bytes.is_none()
                && request.invalidation_count.is_none()
                && request.reload_count.is_none()
        }
        _ => {
            request.duration_ms.is_none()
                && request.response_bytes.is_none()
                && request.invalidation_count.is_none()
                && request.reload_count.is_none()
        }
    }
}

fn safe_code(value: &str) -> bool {
    (3..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte == b'_' || byte.is_ascii_digit() || byte.is_ascii_uppercase())
        && value.as_bytes()[0].is_ascii_uppercase()
}

fn safe_identifier(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'.' | b'_' | b'-'))
}

/// `ORCHESTRA_DATA_ROOT` still overrides the shell's one data folder here (ADR-329).
fn orchestra_data_root() -> Option<PathBuf> {
    std::env::var_os("ORCHESTRA_DATA_ROOT")
        .map(PathBuf::from)
        .or_else(crate::data_root::orchestra_data_root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn temp_root(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "orchestra-diagnostics-{name}-{}",
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn nfr_rel_001_desktop_lifetime_keeps_unclean_exit_evidence_without_changing_work() {
        let root = temp_root("desktop-lifetime");
        let first = NativeDiagnostics::new(root.clone());
        first.begin_desktop_session();
        let marker = root.join("logs").join(SESSION_FILE);
        assert!(marker.exists());
        // Simulate the prior primary disappearing before RunEvent::Exit.
        let second = NativeDiagnostics::new(root.clone());
        second.begin_desktop_session();
        first.finish_desktop_session();
        assert!(
            marker.exists(),
            "an older session must not clear a newer primary's marker"
        );
        second.record_desktop_exit_requested(Some(17));
        second.finish_desktop_session();
        assert!(!marker.exists());
        let contents = fs::read_to_string(root.join("logs").join(LOG_FILE)).unwrap();
        assert_eq!(
            contents.matches("DESKTOP_PREVIOUS_EXIT_UNOBSERVED").count(),
            1
        );
        assert!(contents.contains("\"exitCode\":17"));
        let third = NativeDiagnostics::new(root.clone());
        third.begin_desktop_session();
        third.finish_desktop_session();
        let contents = fs::read_to_string(root.join("logs").join(LOG_FILE)).unwrap();
        assert_eq!(
            contents.matches("DESKTOP_PREVIOUS_EXIT_UNOBSERVED").count(),
            1
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn nfr_sec_001_session_marker_replacement_preserves_hardlinked_target_bytes() {
        let root = temp_root("marker-hardlink");
        fs::create_dir_all(root.join("logs")).unwrap();
        let target = root.join("preserved-record.json");
        let old = serde_json::to_vec(&DesktopSessionMarker {
            version: 1,
            process_id: 123,
            session_id: uuid::Uuid::new_v4().to_string(),
        })
        .unwrap();
        fs::write(&target, &old).unwrap();
        let marker = root.join("logs").join(SESSION_FILE);
        fs::hard_link(&target, &marker).unwrap();
        let diagnostics = NativeDiagnostics::new(root.clone());
        diagnostics.begin_desktop_session();
        assert_eq!(fs::read(&target).unwrap(), old);
        assert_ne!(
            fs::read(&marker).unwrap(),
            old,
            "replace the leaf rather than truncate a shared inode"
        );
        diagnostics.finish_desktop_session();
        assert!(!marker.exists());
        assert_eq!(fs::read(&target).unwrap(), old);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn nfr_sec_001_foreign_marker_and_pending_data_are_never_overwritten() {
        for leaf in [SESSION_FILE, "desktop-session.pending"] {
            let root = temp_root("foreign-marker");
            fs::create_dir_all(root.join("logs")).unwrap();
            let target = root.join("preserved-content.txt");
            fs::write(&target, b"unrelated-private-content").unwrap();
            let protected = root.join("logs").join(leaf);
            fs::hard_link(&target, &protected).unwrap();
            let diagnostics = NativeDiagnostics::new(root.clone());
            diagnostics.begin_desktop_session();
            diagnostics.finish_desktop_session();
            assert_eq!(fs::read(&target).unwrap(), b"unrelated-private-content");
            assert_eq!(fs::read(&protected).unwrap(), b"unrelated-private-content");
            assert!(diagnostics.desktop_session.lock().unwrap().is_none());
            let contents = fs::read_to_string(root.join("logs").join(LOG_FILE)).unwrap();
            assert!(contents.contains("DESKTOP_SESSION_MARKER_UNAVAILABLE"));
            assert!(!contents.contains("unrelated-private-content"));
            let _ = fs::remove_dir_all(root);
        }
    }

    #[test]
    fn nfr_rel_001_panic_reporting_does_not_deadlock_on_its_own_writer() {
        let root = temp_root("panic-writer");
        let diagnostics = NativeDiagnostics::new(root.clone());
        let held = diagnostics.write_lock.lock().unwrap();
        diagnostics.record_desktop_panic();
        assert!(!root.exists());
        drop(held);
        diagnostics.record_desktop_panic();
        let contents = fs::read_to_string(root.join("logs").join(LOG_FILE)).unwrap();
        assert!(contents.contains("DESKTOP_RUST_PANIC"));
        assert!(!contents.contains("payload"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn nfr_rel_001_adopted_service_observation_is_once_per_live_process() {
        let root = temp_root("adopted-exit");
        let diagnostics = NativeDiagnostics::new(root.clone());
        let (release, wait) = std::sync::mpsc::channel();
        let (closed, completion) = std::sync::mpsc::channel();
        diagnostics.supervise_adopted_sidecar(
            12345,
            move || {
                wait.recv().unwrap();
                Ok(0xC0000017_u32 as i32)
            },
            Box::new(move || {
                let _ = closed.send(());
            }),
        );
        diagnostics.supervise_adopted_sidecar(
            12345,
            || panic!("duplicate wait"),
            Box::new(|| panic!("duplicate listener")),
        );
        release.send(()).unwrap();
        completion.recv_timeout(Duration::from_secs(5)).unwrap();
        let contents = fs::read_to_string(root.join("logs").join(LOG_FILE)).unwrap();
        assert_eq!(contents.matches("SIDECAR_PROCESS_OBSERVED").count(), 1);
        assert_eq!(contents.matches("SIDECAR_PROCESS_EXITED").count(), 1);
        assert!(contents.contains("SIDECAR_NATIVE_MEMORY_EXHAUSTED"));
        assert!(contents.contains(&format!("\"exitCode\":{}", 0xC0000017_u32 as i32)));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn nfr_rel_001_supervised_fatal_stderr_is_classified_and_discarded() {
        let root = temp_root("fatal-stderr");
        let diagnostics = NativeDiagnostics::new(root.clone());
        let (closed, completion) = std::sync::mpsc::channel();
        #[cfg(windows)]
        let child = Command::new("cmd.exe").args(["/d", "/c",
            "echo secret-provider-content 1>&2 & echo FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory 1>&2 & exit /b 134"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().unwrap();
        #[cfg(not(windows))]
        let child = Command::new("sh").args(["-c",
            "echo secret-provider-content >&2; echo 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' >&2; exit 134"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().unwrap();
        diagnostics.supervise_sidecar(
            child,
            "operation-fatal".into(),
            Some(Box::new(move || {
                let _ = closed.send(());
            })),
        );
        completion.recv_timeout(Duration::from_secs(5)).unwrap();
        let contents = fs::read_to_string(root.join("logs").join(LOG_FILE)).unwrap();
        assert!(contents.contains("SIDECAR_V8_HEAP_EXHAUSTED"));
        assert!(contents.contains("\"exitCode\":134"));
        for value in [
            "secret-provider-content",
            "FATAL ERROR",
            "JavaScript",
            "cmd.exe",
        ] {
            assert!(!contents.contains(value));
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn renderer_records_are_closed_and_content_free() {
        let root = temp_root("record");
        let diagnostics = NativeDiagnostics::new(root.clone());
        let receipt = diagnostics
            .record_renderer(&DiagnosticRecordRequest {
                code: "APP_CODING_AGENT_TERMINAL_RENDER_FAILED".into(),
                severity: DiagnosticSeverity::Error,
                reason_code: Some("TERMINAL_RENDERER_OPEN_FAILED".into()),
                request_id: Some("request-1".into()),
                correlation_id: Some("correlation-1".into()),
                operation_id: None,
                duration_ms: None,
                response_bytes: None,
                invalidation_count: None,
                reload_count: None,
            })
            .expect("record diagnostic");
        assert!(receipt.diagnostic_id.starts_with("diagnostic-"));
        let chrome_receipt = diagnostics
            .record_renderer(&DiagnosticRecordRequest {
                code: "APP_WINDOW_CHROME_FAILED".into(),
                severity: DiagnosticSeverity::Error,
                reason_code: Some("WINDOW_CHROME_ACTION_FAILED".into()),
                request_id: None,
                correlation_id: None,
                operation_id: None,
                duration_ms: None,
                response_bytes: None,
                invalidation_count: None,
                reload_count: None,
            })
            .expect("record chrome diagnostic");
        let contents =
            fs::read_to_string(root.join("logs").join(LOG_FILE)).expect("diagnostic file");
        assert!(contents.contains("APP_CODING_AGENT_TERMINAL_RENDER_FAILED"));
        assert!(contents.contains("TERMINAL_RENDERER_OPEN_FAILED"));
        assert!(contents.contains("APP_WINDOW_CHROME_FAILED"));
        assert!(contents.contains(&chrome_receipt.diagnostic_id));
        assert!(contents.contains("\"requestId\":\"request-1\""));
        assert!(contents.contains("\"correlationId\":\"correlation-1\""));
        for forbidden in [
            "authorization",
            "sessionToken",
            "prompt",
            "payload",
            "stack",
            "C:\\",
            "https://",
        ] {
            assert!(!contents.contains(forbidden), "{forbidden} leaked");
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn renderer_cannot_inject_arbitrary_diagnostic_content() {
        let diagnostics = NativeDiagnostics::new(temp_root("reject"));
        assert_eq!(
            diagnostics.record_renderer(&DiagnosticRecordRequest {
                code: "APP_PROJECT_LOAD_FAILED".into(),
                severity: DiagnosticSeverity::Error,
                reason_code: Some("https://example.test/?token=secret".into()),
                request_id: None,
                correlation_id: None,
                operation_id: None,
                duration_ms: None,
                response_bytes: None,
                invalidation_count: None,
                reload_count: None,
            }),
            Err(DiagnosticsError::InvalidRequest)
        );
    }

    #[test]

    fn preview_renderer_records_are_closed_correlated_and_bounded() {
        let root = temp_root("preview-record");
        let diagnostics = NativeDiagnostics::new(root.clone());
        diagnostics
            .record_renderer(&DiagnosticRecordRequest {
                code: "APP_DELIVERY_PREVIEW_WEBVIEW_READY".into(),
                severity: DiagnosticSeverity::Info,
                reason_code: None,
                request_id: None,
                correlation_id: None,
                operation_id: Some("preview:project-one:3".into()),
                duration_ms: Some(27),
                response_bytes: None,
                invalidation_count: None,
                reload_count: None,
            })
            .expect("record preview trace");
        let contents =
            fs::read_to_string(root.join("logs").join(LOG_FILE)).expect("diagnostic file");
        assert!(contents.contains("APP_DELIVERY_PREVIEW_WEBVIEW_READY"));
        assert!(contents.contains("\"durationMs\":27"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn renderer_records_only_bounded_content_free_projection_measurements() {
        let root = temp_root("projection-measurement");
        let diagnostics = NativeDiagnostics::new(root.clone());
        for code in [
            "APP_PROJECT_PROJECTION_MEASURED",
            "APP_PROJECT_OPENING_CHAT_MEASURED",
        ] {
            diagnostics
                .record_renderer(&DiagnosticRecordRequest {
                    code: code.into(),
                    severity: DiagnosticSeverity::Info,
                    reason_code: None,
                    request_id: None,
                    correlation_id: None,
                    operation_id: None,
                    duration_ms: Some(37),
                    response_bytes: Some(98_304),
                    invalidation_count: None,
                    reload_count: None,
                })
                .expect("record bounded projection measurement");
        }
        diagnostics
            .record_renderer(&DiagnosticRecordRequest {
                code: "APP_PROJECT_INVALIDATION_BATCH_MEASURED".into(),
                severity: DiagnosticSeverity::Info,
                reason_code: None,
                request_id: None,
                correlation_id: None,
                operation_id: None,
                duration_ms: None,
                response_bytes: None,
                invalidation_count: Some(6_000),
                reload_count: Some(1),
            })
            .expect("record bounded invalidation measurement");
        let contents =
            fs::read_to_string(root.join("logs").join(LOG_FILE)).expect("diagnostic file");
        assert!(contents.contains("\"durationMs\":37"));
        assert!(contents.contains("\"responseBytes\":98304"));
        assert!(contents.contains("\"invalidationCount\":6000"));
        assert!(contents.contains("\"reloadCount\":1"));
        assert!(!contents.contains("project-"));

        assert_eq!(
            diagnostics.record_renderer(&DiagnosticRecordRequest {
                code: "APP_PROJECT_PROJECTION_MEASURED".into(),
                severity: DiagnosticSeverity::Info,
                reason_code: None,
                request_id: None,
                correlation_id: None,
                operation_id: None,
                duration_ms: Some(MAX_PROJECTION_DURATION_MS + 1),
                response_bytes: Some(1),
                invalidation_count: None,
                reload_count: None,
            }),
            Err(DiagnosticsError::InvalidRequest)
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn renderer_records_content_free_command_and_feed_lifecycle() {
        let root = temp_root("command-lifecycle");
        let diagnostics = NativeDiagnostics::new(root.clone());
        for code in [
            "APP_PROJECT_COMMAND_STARTED",
            "APP_PROJECT_COMMAND_COMPLETED",
            "APP_LIVE_UPDATES_CONNECTED",
            "APP_LIVE_UPDATES_RESUMED",
            "APP_LIVE_UPDATES_RECONNECTED",
            "APP_SERVICE_RECONNECT_STARTED",
            "APP_SERVICE_RECONNECT_COMPLETED",
            "APP_SERVICE_RECONNECT_FAILED",
            "APP_SERVICE_RECONNECT_CANCELLED",
            "APP_SERVICE_READ_TIMEOUT",
            "APP_LIVE_UPDATES_CATCHUP",
        ] {
            diagnostics
                .record_renderer(&DiagnosticRecordRequest {
                    code: code.into(),
                    severity: DiagnosticSeverity::Info,
                    reason_code: None,
                    request_id: None,
                    correlation_id: None,
                    operation_id: Some("operation-1".into()),
                    duration_ms: None,
                    response_bytes: None,
                    invalidation_count: None,
                    reload_count: None,
                })
                .expect("record command lifecycle");
        }
        let contents =
            fs::read_to_string(root.join("logs").join(LOG_FILE)).expect("diagnostic file");
        assert!(contents.contains("APP_PROJECT_COMMAND_STARTED"));
        assert!(contents.contains("APP_PROJECT_COMMAND_COMPLETED"));
        assert_eq!(
            contents.matches("\"operationId\":\"operation-1\"").count(),
            11
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn retention_is_bounded_by_generation_count() {
        let root = temp_root("rotation");
        let diagnostics = NativeDiagnostics::with_limits(root.clone(), 512, 2);
        for _ in 0..20 {
            diagnostics
                .record_internal(
                    DiagnosticSeverity::Info,
                    "SERVICE_LIFECYCLE_REQUESTED",
                    None,
                    None,
                )
                .expect("record");
        }
        let mut names = fs::read_dir(root.join("logs"))
            .expect("logs")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect::<Vec<_>>();
        names.sort();
        assert_eq!(
            names,
            vec!["desktop.jsonl", "desktop.jsonl.1", "desktop.jsonl.2"]
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn supervised_sidecar_exit_is_persisted_without_process_output() {
        let root = temp_root("child-exit");
        let diagnostics = NativeDiagnostics::new(root.clone());
        let (exit_sender, exit_receiver) = std::sync::mpsc::channel();
        #[cfg(windows)]
        let child = Command::new("cmd.exe")
            .args(["/d", "/c", "exit 9"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("child");
        #[cfg(not(windows))]
        let child = Command::new("sh")
            .args(["-c", "exit 9"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("child");
        diagnostics.supervise_sidecar(
            child,
            "install-operation-1".into(),
            Some(Box::new(move || {
                let _ = exit_sender.send(());
            })),
        );
        let path = root.join("logs").join(LOG_FILE);
        let mut contents = String::new();
        for _ in 0..100 {
            contents = fs::read_to_string(&path).unwrap_or_default();
            if contents.contains("SIDECAR_PROCESS_EXITED") {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(contents.contains("SIDECAR_PROCESS_STARTED"));
        assert!(contents.contains("SIDECAR_PROCESS_EXITED"));
        assert!(contents.contains("\"exitCode\":9"));
        assert!(!contents.contains("cmd.exe"));
        assert!(!contents.contains("sh -c"));
        assert!(exit_receiver.recv_timeout(Duration::from_secs(1)).is_ok());
        let _ = fs::remove_dir_all(root);
    }
}
