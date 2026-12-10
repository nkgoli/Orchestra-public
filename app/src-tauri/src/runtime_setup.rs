//! ADR-329: the MSIX app installs its agent tools itself — on first launch when the activation
//! receipt for the packaged manifest is missing, and when the human asks to try again, repair, or
//! use a folder of downloaded packs. The acquisition is ADR-137's; this module only runs it on a
//! worker thread and tells the window how it is going. The window supplies no URL, path, digest or
//! command; the offline folder comes from the native picker.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};
use crate::runtime_dependencies::{
    NativeRuntimeDependencies, RuntimeDependencyError, RuntimeDependencyProgress,
    RuntimeDependencyStage,
};
use crate::service_lifecycle::NativeServiceLifecycle;

/// The window event that carries every status change.
pub const RUNTIME_SETUP_EVENT: &str = "orchestra-runtime-dependencies";
/// Download progress reaches the window at most this often; stage changes always do.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// What the window shows about the agent tools: a state, byte counts and closed codes only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RuntimeSetupStatus {
    /// Nothing has run in this session.
    Idle,
    /// Acquisition or repair is running.
    #[serde(rename_all = "camelCase")]
    Running {
        stage: RuntimeDependencyStage,
        completed_bytes: u64,
        total_bytes: u64,
    },
    /// The exact generation is verified and active.
    Installed,
    /// The last attempt failed with this closed code.
    Failed { code: String },
}

/// One acquisition at a time for this window, with its latest status for late subscribers.
#[derive(Clone)]
pub struct NativeRuntimeSetup {
    status: Arc<Mutex<RuntimeSetupStatus>>,
}

impl Default for NativeRuntimeSetup {
    fn default() -> Self {
        Self {
            status: Arc::new(Mutex::new(RuntimeSetupStatus::Idle)),
        }
    }
}

impl NativeRuntimeSetup {
    /// The latest status, for a window that subscribes after work began.
    pub fn status(&self) -> RuntimeSetupStatus {
        self.status
            .lock()
            .map(|status| status.clone())
            .unwrap_or(RuntimeSetupStatus::Idle)
    }

    /// Start one acquisition on a worker thread unless one is already running. A human-chosen
    /// folder of packs is read before the manifest's URLs.
    pub fn start(
        &self,
        app: &AppHandle,
        local_pack_root: Option<PathBuf>,
    ) -> Result<(), &'static str> {
        if !self.claim() {
            return Err(RuntimeDependencyError::InstallInProgress.code());
        }
        let worker = self.clone();
        let worker_app = app.clone();
        std::thread::Builder::new()
            .name("orchestra-runtime-setup".into())
            .spawn(move || worker.run(&worker_app, local_pack_root.as_deref()))
            .map(|_| ())
            .map_err(|_| {
                let code = RuntimeDependencyError::Unavailable.code();
                self.publish(app, RuntimeSetupStatus::Failed { code: code.into() });
                code
            })
    }

    /// First launch, or an update with a new manifest: install when the receipt is missing.
    pub fn start_if_missing(&self, app: &AppHandle) {
        let setup = self.clone();
        let app = app.clone();
        let _ = std::thread::Builder::new()
            .name("orchestra-runtime-setup-check".into())
            .spawn(move || {
                let lifecycle = app.state::<NativeServiceLifecycle>().inner().clone();
                let dependencies = app.state::<NativeRuntimeDependencies>().inner().clone();
                // A build without a packaged manifest (plain `tauri dev`) has nothing to install.
                let Ok(expected) = lifecycle.verified_runtime_dependency_manifest_sha256() else {
                    return;
                };
                match dependencies
                    .observe(&expected)
                    .map(|observation| observation.state)
                {
                    Ok(state) if state == "notInstalled" => {
                        let _ = setup.start(&app, None);
                    }
                    Ok(state) if state == "installed" => {
                        setup.publish_if_idle(&app, RuntimeSetupStatus::Installed);
                    }
                    _ => {}
                }
            });
    }

    /// Mark the session busy; false when an acquisition is already running.
    fn claim(&self) -> bool {
        let Ok(mut status) = self.status.lock() else {
            return false;
        };
        if matches!(*status, RuntimeSetupStatus::Running { .. }) {
            return false;
        }
        *status = RuntimeSetupStatus::Running {
            stage: RuntimeDependencyStage::Verifying,
            completed_bytes: 0,
            total_bytes: 0,
        };
        true
    }

    fn run(&self, app: &AppHandle, local_pack_root: Option<&Path>) {
        let lifecycle = app.state::<NativeServiceLifecycle>().inner().clone();
        let dependencies = app.state::<NativeRuntimeDependencies>().inner().clone();
        let mut throttle = ProgressThrottle::default();
        let outcome = lifecycle
            .verified_runtime_dependency_manifest_sha256()
            .map_err(|_| RuntimeDependencyError::Unavailable)
            .and_then(|expected| {
                dependencies.install_with_progress(&expected, local_pack_root, &mut |progress| {
                    if throttle.admit(&progress, Instant::now()) {
                        self.publish(app, running(progress));
                    }
                })
            });
        let diagnostics = app.try_state::<NativeDiagnostics>();
        match outcome {
            Ok(_) => {
                if let Some(diagnostics) = diagnostics {
                    let _ = diagnostics.record_internal(
                        DiagnosticSeverity::Info,
                        "RUNTIME_DEPENDENCIES_INSTALLED",
                        None,
                        None,
                    );
                }
                self.publish(app, RuntimeSetupStatus::Installed);
            }
            Err(error) => {
                if let Some(diagnostics) = diagnostics {
                    let _ = diagnostics.record_internal(
                        DiagnosticSeverity::Warning,
                        "RUNTIME_DEPENDENCY_INSTALL_FAILED",
                        Some(error.code()),
                        None,
                    );
                }
                self.publish(
                    app,
                    RuntimeSetupStatus::Failed {
                        code: error.code().into(),
                    },
                );
            }
        }
    }

    fn publish(&self, app: &AppHandle, next: RuntimeSetupStatus) {
        if let Ok(mut status) = self.status.lock() {
            *status = next.clone();
        }
        let _ = app.emit(RUNTIME_SETUP_EVENT, next);
    }

    fn publish_if_idle(&self, app: &AppHandle, next: RuntimeSetupStatus) {
        let idle = self
            .status
            .lock()
            .map(|status| *status == RuntimeSetupStatus::Idle)
            .unwrap_or(false);
        if idle {
            self.publish(app, next);
        }
    }
}

fn running(progress: RuntimeDependencyProgress) -> RuntimeSetupStatus {
    RuntimeSetupStatus::Running {
        stage: progress.stage,
        completed_bytes: progress.completed_bytes,
        total_bytes: progress.total_bytes,
    }
}

/// Lets every stage change and the final byte through, and other download ticks at most once
/// per interval.
#[derive(Default)]
struct ProgressThrottle {
    last: Option<(RuntimeDependencyStage, Instant)>,
}

impl ProgressThrottle {
    fn admit(&mut self, progress: &RuntimeDependencyProgress, now: Instant) -> bool {
        let finished = progress.completed_bytes >= progress.total_bytes;
        let admitted = match self.last {
            Some((stage, at)) => {
                stage != progress.stage || finished || now.duration_since(at) >= PROGRESS_INTERVAL
            }
            None => true,
        };
        if admitted {
            self.last = Some((progress.stage, now));
        }
        admitted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn downloading(completed_bytes: u64) -> RuntimeDependencyProgress {
        RuntimeDependencyProgress {
            stage: RuntimeDependencyStage::Downloading,
            completed_bytes,
            total_bytes: 100,
        }
    }

    #[test]
    /// Ticks inside the interval are dropped; stage changes and the final byte always pass.
    fn progress_reaches_the_window_at_a_bounded_rate() {
        let start = Instant::now();
        let mut throttle = ProgressThrottle::default();
        assert!(throttle.admit(&downloading(1), start));
        assert!(!throttle.admit(&downloading(2), start + Duration::from_millis(100)));
        assert!(throttle.admit(&downloading(3), start + Duration::from_millis(260)));
        assert!(throttle.admit(&downloading(100), start + Duration::from_millis(270)));
        let verifying = RuntimeDependencyProgress {
            stage: RuntimeDependencyStage::Verifying,
            completed_bytes: 100,
            total_bytes: 100,
        };
        assert!(throttle.admit(&verifying, start + Duration::from_millis(271)));
    }

    #[test]
    /// The window sees a state and byte counts only.
    fn status_serializes_without_paths() {
        let running = serde_json::to_value(running(downloading(40))).expect("running");
        assert_eq!(
            running,
            serde_json::json!({ "state": "running", "stage": "downloading", "completedBytes": 40, "totalBytes": 100 })
        );
        assert_eq!(
            serde_json::to_value(RuntimeSetupStatus::Failed {
                code: "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED".into()
            })
            .expect("failed"),
            serde_json::json!({ "state": "failed", "code": "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED" })
        );
        assert_eq!(
            serde_json::to_value(RuntimeSetupStatus::Idle).expect("idle"),
            serde_json::json!({ "state": "idle" })
        );
    }

    #[test]
    /// A second start while one runs is refused; a finished attempt frees the session.
    fn one_acquisition_runs_at_a_time() {
        let setup = NativeRuntimeSetup::default();
        assert!(setup.claim());
        assert!(!setup.claim());
        *setup.status.lock().expect("status") = RuntimeSetupStatus::Failed { code: "X".into() };
        assert!(setup.claim());
    }
}
