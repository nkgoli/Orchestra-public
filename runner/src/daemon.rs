//! Supervised runnerd JSON-lines protocol (FR-GIT-001–004, FR-ORC-006, NFR-SEC-002).
//!
//! The control plane supplies pinned-SHA worktree commands and fencing tokens. The daemon
//! owns Git operations and process execution; model text never becomes a shell command.

use crate::{
    allocate, capture, cleanup, discard_captured_and_cleanup,
    run_native_windows_directory_cancellable_with_controls,
    run_native_windows_sandbox_cancellable_with_controls, CancellationToken, CleanupOutcome,
    CommandOutcome, CommandTermination, ExecutionPolicy, IsolationAttestation, IsolationMechanism,
    IsolationProfile, IsolationWarning, NativeWindowsSandboxConfig, RuntimeExecutionControls,
    SandboxIdentityLease, WorktreeRecord,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::env;
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

pub const PROTOCOL_VERSION: &str = "orchestra.runnerd.v1";

const MAX_REQUEST_BYTES: usize = 1024 * 1024;
const SANDBOX_ACCOUNT_ENV: &str = "ORCHESTRA_RUNNER_SANDBOX_ACCOUNT";
const SANDBOX_DOMAIN_ENV: &str = "ORCHESTRA_RUNNER_SANDBOX_DOMAIN";
const SANDBOX_PASSWORD_ENV: &str = "ORCHESTRA_RUNNER_SANDBOX_PASSWORD";
const SANDBOX_FIREWALL_RULE_ENV: &str = "ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE";

#[derive(Debug, Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "command"
)]
enum RunnerCommand {
    Ping,
    Allocate {
        attempt_id: String,
        fence: u64,
        repository: PathBuf,
        execution_root: PathBuf,
        base_sha: String,
    },
    Run {
        attempt_id: String,
        fence: u64,
        record: WorktreeRecord,
        trust: ProcessTrust,
        program: PathBuf,
        #[serde(default)]
        arguments: Vec<String>,
        wall_clock_ms: Option<u64>,
        #[serde(default)]
        environment: HashMap<String, String>,
    },
    PreviewStart {
        attempt_id: String,
        fence: u64,
        package_root: PathBuf,
        private_node_executable: PathBuf,
        private_node_sha256: String,
        entry_point: PathBuf,
        port: u16,
        environment_profile: PreviewEnvironmentProfile,
        wall_clock_ms: Option<u64>,
    },
    Cancel {
        attempt_id: String,
        fence: u64,
        reason: String,
    },
    Status {
        attempt_id: String,
        fence: u64,
    },
    Capture {
        attempt_id: String,
        fence: u64,
        record: WorktreeRecord,
    },
    Cleanup {
        attempt_id: String,
        fence: u64,
        record: WorktreeRecord,
        #[serde(default)]
        discard_captured: bool,
    },
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ProcessTrust {
    ModelGenerated,
    Untrusted,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum PreviewEnvironmentProfile {
    NodeWebV1,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunnerRequest {
    request_id: String,
    #[serde(flatten)]
    command: RunnerCommand,
}

#[derive(Clone)]
struct ActiveAttempt {
    fence: u64,
    cancellation: Option<CancellationToken>,
}

struct DaemonState {
    sandbox: Option<Arc<NativeWindowsSandboxConfig>>,
    attempts: Mutex<HashMap<String, ActiveAttempt>>,
}

impl DaemonState {
    fn from_environment() -> io::Result<Self> {
        Ok(Self {
            sandbox: sandbox_from_environment()?.map(Arc::new),
            attempts: Mutex::new(HashMap::new()),
        })
    }

    fn lock_attempts(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, HashMap<String, ActiveAttempt>>, ProtocolError> {
        self.attempts
            .lock()
            .map_err(|_| ProtocolError::internal("runner attempt registry is unavailable"))
    }

    fn register(&self, attempt_id: &str, fence: u64) -> Result<(), ProtocolError> {
        if fence == 0 {
            return Err(ProtocolError::invalid("fence must be greater than zero"));
        }
        let mut attempts = self.lock_attempts()?;
        if attempts.contains_key(attempt_id) {
            return Err(ProtocolError::known(
                "ATTEMPT_ALREADY_REGISTERED",
                "attempt is already registered",
                false,
            ));
        }
        attempts.insert(
            attempt_id.to_owned(),
            ActiveAttempt {
                fence,
                cancellation: None,
            },
        );
        Ok(())
    }

    fn validate_fence(&self, attempt_id: &str, fence: u64) -> Result<(), ProtocolError> {
        let attempts = self.lock_attempts()?;
        let attempt = attempts.get(attempt_id).ok_or_else(|| {
            ProtocolError::known(
                "ATTEMPT_NOT_REGISTERED",
                "attempt is not registered in this runner process",
                false,
            )
        })?;
        if attempt.fence != fence {
            return Err(ProtocolError::known(
                "STALE_FENCE",
                "runner rejected a stale fencing token",
                false,
            ));
        }
        Ok(())
    }

    fn begin_run(
        &self,
        attempt_id: &str,
        fence: u64,
        cancellation: CancellationToken,
    ) -> Result<(), ProtocolError> {
        let mut attempts = self.lock_attempts()?;
        let attempt = attempts.get_mut(attempt_id).ok_or_else(|| {
            ProtocolError::known(
                "ATTEMPT_NOT_REGISTERED",
                "attempt is not registered in this runner process",
                false,
            )
        })?;
        if attempt.fence != fence {
            return Err(ProtocolError::known(
                "STALE_FENCE",
                "runner rejected a stale fencing token",
                false,
            ));
        }
        if attempt.cancellation.is_some() {
            return Err(ProtocolError::known(
                "ATTEMPT_ALREADY_RUNNING",
                "attempt already has an active process",
                false,
            ));
        }
        attempt.cancellation = Some(cancellation);
        Ok(())
    }

    fn finish_run(&self, attempt_id: &str, fence: u64) {
        if let Ok(mut attempts) = self.attempts.lock() {
            if let Some(attempt) = attempts.get_mut(attempt_id) {
                if attempt.fence == fence {
                    attempt.cancellation = None;
                }
            }
        }
    }

    fn cancel(&self, attempt_id: &str, fence: u64) -> Result<(), ProtocolError> {
        let attempts = self.lock_attempts()?;
        let attempt = attempts.get(attempt_id).ok_or_else(|| {
            ProtocolError::known(
                "ATTEMPT_NOT_REGISTERED",
                "attempt is not registered in this runner process",
                false,
            )
        })?;
        if attempt.fence != fence {
            return Err(ProtocolError::known(
                "STALE_FENCE",
                "runner rejected a stale fencing token",
                false,
            ));
        }
        let cancellation = attempt.cancellation.as_ref().ok_or_else(|| {
            ProtocolError::known(
                "ATTEMPT_NOT_RUNNING",
                "attempt has no active process",
                false,
            )
        })?;
        cancellation.cancel();
        Ok(())
    }

    fn status(&self, attempt_id: &str, fence: u64) -> Result<&'static str, ProtocolError> {
        let attempts = self.lock_attempts()?;
        let attempt = attempts.get(attempt_id).ok_or_else(|| {
            ProtocolError::known(
                "ATTEMPT_NOT_REGISTERED",
                "attempt is not registered in this runner process",
                false,
            )
        })?;
        if attempt.fence != fence {
            return Err(ProtocolError::known(
                "STALE_FENCE",
                "runner rejected a stale fencing token",
                false,
            ));
        }
        Ok(match &attempt.cancellation {
            Some(cancellation) if cancellation.is_admitted() => "running",
            Some(_) => "starting",
            None => "idle",
        })
    }

    fn unregister(&self, attempt_id: &str, fence: u64) {
        if let Ok(mut attempts) = self.attempts.lock() {
            if attempts
                .get(attempt_id)
                .is_some_and(|attempt| attempt.fence == fence)
            {
                attempts.remove(attempt_id);
            }
        }
    }

    fn cancel_all(&self) {
        if let Ok(attempts) = self.attempts.lock() {
            for attempt in attempts.values() {
                if let Some(cancellation) = &attempt.cancellation {
                    cancellation.cancel();
                }
            }
        }
    }
}

#[derive(Debug)]
struct ProtocolError {
    code: &'static str,
    message: String,
    outcome_known: bool,
}

impl ProtocolError {
    fn invalid(message: impl Into<String>) -> Self {
        Self::known("INVALID_REQUEST", message, true)
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::known("RUNNER_ERROR", message, false)
    }

    fn known(code: &'static str, message: impl Into<String>, outcome_known: bool) -> Self {
        Self {
            code,
            message: message.into(),
            outcome_known,
        }
    }
}

type SharedWriter = Arc<Mutex<BufWriter<io::Stdout>>>;

pub fn serve_stdio() -> io::Result<()> {
    let state = Arc::new(DaemonState::from_environment()?);
    let stdin = io::stdin();
    let reader = BufReader::new(stdin.lock());
    let writer = Arc::new(Mutex::new(BufWriter::new(io::stdout())));
    let mut workers = Vec::new();

    for line_result in reader.lines() {
        let line = line_result?;
        if line.len() > MAX_REQUEST_BYTES {
            write_error(
                &writer,
                "",
                ProtocolError::invalid("request exceeds the protocol size limit"),
            )?;
            continue;
        }
        if line.trim().is_empty() {
            continue;
        }
        let request = match serde_json::from_str::<RunnerRequest>(&line) {
            Ok(request) if !request.request_id.trim().is_empty() => request,
            Ok(_) => {
                write_error(
                    &writer,
                    "",
                    ProtocolError::invalid("requestId must be non-empty"),
                )?;
                continue;
            }
            Err(error) => {
                write_error(
                    &writer,
                    "",
                    ProtocolError::invalid(format!("invalid JSON request: {error}")),
                )?;
                continue;
            }
        };

        match request.command {
            RunnerCommand::PreviewStart {
                attempt_id,
                fence,
                package_root,
                private_node_executable,
                private_node_sha256,
                entry_point,
                port,
                environment_profile,
                wall_clock_ms,
            } => {
                let prepared = match prepare_preview_start(
                    &package_root,
                    &private_node_executable,
                    &private_node_sha256,
                    &entry_point,
                    port,
                    environment_profile,
                    wall_clock_ms,
                ) {
                    Ok(prepared) => prepared,
                    Err(error) => {
                        write_error(&writer, &request.request_id, error)?;
                        continue;
                    }
                };
                let sandbox = match state.sandbox.as_ref().map(Arc::clone) {
                    Some(sandbox) => sandbox,
                    None => {
                        write_error(
                            &writer,
                            &request.request_id,
                            ProtocolError::known(
                                "SANDBOX_UNAVAILABLE",
                                "native Windows strong sandbox is not configured",
                                true,
                            ),
                        )?;
                        continue;
                    }
                };
                if let Err(error) = state.register(&attempt_id, fence) {
                    write_error(&writer, &request.request_id, error)?;
                    continue;
                }
                let cancellation = CancellationToken::new();
                if let Err(error) = state.begin_run(&attempt_id, fence, cancellation.clone()) {
                    state.unregister(&attempt_id, fence);
                    write_error(&writer, &request.request_id, error)?;
                    continue;
                }
                let worker_state = Arc::clone(&state);
                let worker_writer = Arc::clone(&writer);
                let request_id = request.request_id;
                workers.push(thread::spawn(move || {
                    let result = run_native_windows_directory_cancellable_with_controls(
                        &prepared.package_root,
                        &sandbox,
                        &ExecutionPolicy::untrusted(),
                        prepared.private_node_executable.as_os_str(),
                        [prepared.entry_point.as_os_str()],
                        RuntimeExecutionControls {
                            environment: &prepared.environment,
                            wall_clock_timeout: prepared.wall_clock_timeout,
                        },
                        &cancellation,
                    );
                    worker_state.finish_run(&attempt_id, fence);
                    worker_state.unregister(&attempt_id, fence);
                    let write_result = match result {
                        Ok(outcome) => write_success(
                            &worker_writer,
                            &request_id,
                            json!({
                                "attemptId": attempt_id,
                                "fence": fence,
                                "outcome": command_outcome_json(outcome),
                            }),
                        ),
                        Err(error) => write_error(
                            &worker_writer,
                            &request_id,
                            ProtocolError::internal(error.to_string()),
                        ),
                    };
                    if let Err(error) = write_result {
                        let _ = writeln!(io::stderr(), "runnerd response write failed: {error}");
                    }
                }));
            }
            RunnerCommand::Run {
                attempt_id,
                fence,
                record,
                trust,
                program,
                arguments,
                wall_clock_ms,
                environment,
            } => {
                if record.attempt_id != attempt_id {
                    write_error(
                        &writer,
                        &request.request_id,
                        ProtocolError::invalid("record attemptId does not match request"),
                    )?;
                    continue;
                }
                if let Err(error) = validate_runtime_environment(&environment, &attempt_id, &record)
                {
                    write_error(&writer, &request.request_id, error)?;
                    continue;
                }
                let wall_clock_timeout = match wall_clock_ms {
                    Some(0) => {
                        write_error(
                            &writer,
                            &request.request_id,
                            ProtocolError::invalid("wallClockMs must be greater than zero"),
                        )?;
                        continue;
                    }
                    Some(value) => std::time::Duration::from_millis(value),
                    None => std::time::Duration::from_secs(120),
                };
                let Some(sandbox) = state.sandbox.as_ref().map(Arc::clone) else {
                    write_error(
                        &writer,
                        &request.request_id,
                        ProtocolError::known(
                            "SANDBOX_UNAVAILABLE",
                            "native Windows strong sandbox is not configured",
                            true,
                        ),
                    )?;
                    continue;
                };
                let cancellation = CancellationToken::new();
                if let Err(error) = state.begin_run(&attempt_id, fence, cancellation.clone()) {
                    write_error(&writer, &request.request_id, error)?;
                    continue;
                }
                let worker_state = Arc::clone(&state);
                let worker_writer = Arc::clone(&writer);
                let request_id = request.request_id;
                workers.push(thread::spawn(move || {
                    let policy = match trust {
                        ProcessTrust::ModelGenerated => ExecutionPolicy::model_generated(),
                        ProcessTrust::Untrusted => ExecutionPolicy::untrusted(),
                    };
                    let result = run_native_windows_sandbox_cancellable_with_controls(
                        &record,
                        &sandbox,
                        &policy,
                        program.as_os_str(),
                        arguments,
                        RuntimeExecutionControls {
                            environment: &environment,
                            wall_clock_timeout,
                        },
                        &cancellation,
                    );
                    worker_state.finish_run(&attempt_id, fence);
                    let write_result = match result {
                        Ok(outcome) => write_success(
                            &worker_writer,
                            &request_id,
                            json!({
                                "attemptId": attempt_id,
                                "fence": fence,
                                "outcome": command_outcome_json(outcome),
                            }),
                        ),
                        Err(error) => write_error(
                            &worker_writer,
                            &request_id,
                            ProtocolError::internal(error.to_string()),
                        ),
                    };
                    if let Err(error) = write_result {
                        let _ = writeln!(io::stderr(), "runnerd response write failed: {error}");
                    }
                }));
            }
            command => {
                let result = execute_synchronous(&state, command);
                match result {
                    Ok(value) => write_success(&writer, &request.request_id, value)?,
                    Err(error) => write_error(&writer, &request.request_id, error)?,
                }
            }
        }
    }

    state.cancel_all();
    for worker in workers {
        if worker.join().is_err() {
            return Err(io::Error::other("runner worker thread panicked"));
        }
    }
    Ok(())
}

struct PreparedPreviewStart {
    package_root: PathBuf,
    private_node_executable: PathBuf,
    entry_point: PathBuf,
    environment: HashMap<String, String>,
    wall_clock_timeout: std::time::Duration,
}

fn prepare_preview_start(
    package_root: &Path,
    private_node_executable: &Path,
    private_node_sha256: &str,
    entry_point: &Path,
    port: u16,
    environment_profile: PreviewEnvironmentProfile,
    wall_clock_ms: Option<u64>,
) -> Result<PreparedPreviewStart, ProtocolError> {
    if port == 0 {
        return Err(ProtocolError::invalid(
            "preview port must be greater than zero",
        ));
    }
    if private_node_sha256.len() != 64
        || !private_node_sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(ProtocolError::invalid(
            "privateNodeSha256 must be a lowercase SHA-256 digest",
        ));
    }
    let package_root = package_root
        .canonicalize()
        .map_err(|_| ProtocolError::invalid("packageRoot is unavailable"))?;
    let private_node_executable = private_node_executable
        .canonicalize()
        .map_err(|_| ProtocolError::invalid("private Node executable is unavailable"))?;
    let entry_point = entry_point
        .canonicalize()
        .map_err(|_| ProtocolError::invalid("preview entry point is unavailable"))?;
    if !package_root.is_dir()
        || !private_node_executable.is_file()
        || !entry_point.is_file()
        || !entry_point.starts_with(&package_root)
    {
        return Err(ProtocolError::invalid(
            "preview paths do not identify an admitted package and entry point",
        ));
    }
    if sha256_file(&private_node_executable)? != private_node_sha256 {
        return Err(ProtocolError::known(
            "PRIVATE_NODE_DIGEST_MISMATCH",
            "packaged private Node digest does not match the admitted release",
            true,
        ));
    }
    let wall_clock_timeout = match wall_clock_ms {
        Some(0) => {
            return Err(ProtocolError::invalid(
                "wallClockMs must be greater than zero",
            ))
        }
        Some(value) if value > 8 * 60 * 60 * 1_000 => {
            return Err(ProtocolError::invalid(
                "wallClockMs exceeds the preview-session ceiling",
            ))
        }
        Some(value) => std::time::Duration::from_millis(value),
        None => std::time::Duration::from_secs(8 * 60 * 60),
    };
    let environment = match environment_profile {
        PreviewEnvironmentProfile::NodeWebV1 => HashMap::from([
            ("HOST".to_owned(), "127.0.0.1".to_owned()),
            ("PORT".to_owned(), port.to_string()),
            ("NODE_ENV".to_owned(), "production".to_owned()),
            ("ORCHESTRA_PREVIEW_PORT".to_owned(), port.to_string()),
        ]),
    };
    Ok(PreparedPreviewStart {
        package_root,
        private_node_executable,
        entry_point,
        environment,
        wall_clock_timeout,
    })
}

fn sha256_file(path: &Path) -> Result<String, ProtocolError> {
    let mut file = File::open(path)
        .map_err(|_| ProtocolError::invalid("private Node executable is unavailable"))?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| ProtocolError::invalid("private Node executable cannot be read"))?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

const SANDBOX_RUNTIME_ENV_ALLOWLIST: [&str; 7] = [
    "LANG",
    "LC_ALL",
    "TZ",
    "ORCHESTRA_WORKTREE_ROOT",
    "ORCHESTRA_ATTEMPT_ID",
    "ORCHESTRA_TASK_ID",
    "ORCHESTRA_RUN_DEADLINE",
];

fn validate_runtime_environment(
    environment: &HashMap<String, String>,
    attempt_id: &str,
    record: &WorktreeRecord,
) -> Result<(), ProtocolError> {
    for (name, value) in environment {
        if !SANDBOX_RUNTIME_ENV_ALLOWLIST.contains(&name.as_str()) {
            return Err(ProtocolError::invalid(format!(
                "runtime environment variable {name} is not allowlisted"
            )));
        }
        if value.contains('\0') {
            return Err(ProtocolError::invalid(format!(
                "runtime environment variable {name} contains NUL"
            )));
        }
    }
    if environment
        .get("ORCHESTRA_ATTEMPT_ID")
        .is_some_and(|value| value != attempt_id)
    {
        return Err(ProtocolError::invalid(
            "ORCHESTRA_ATTEMPT_ID does not match request",
        ));
    }
    if environment
        .get("ORCHESTRA_WORKTREE_ROOT")
        .is_some_and(|value| PathBuf::from(value) != record.path)
    {
        return Err(ProtocolError::invalid(
            "ORCHESTRA_WORKTREE_ROOT does not match the leased worktree",
        ));
    }
    Ok(())
}

fn execute_synchronous(
    state: &Arc<DaemonState>,
    command: RunnerCommand,
) -> Result<Value, ProtocolError> {
    match command {
        RunnerCommand::Ping => Ok(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "nativeSandboxConfigured": state.sandbox.is_some(),
        })),
        RunnerCommand::Allocate {
            attempt_id,
            fence,
            repository,
            execution_root,
            base_sha,
        } => {
            state.register(&attempt_id, fence)?;
            match allocate(&repository, &execution_root, &attempt_id, &base_sha) {
                Ok(record) => {
                    Ok(json!({ "attemptId": attempt_id, "fence": fence, "record": record }))
                }
                Err(error) => {
                    state.unregister(&attempt_id, fence);
                    Err(ProtocolError::internal(error.to_string()))
                }
            }
        }
        RunnerCommand::Cancel {
            attempt_id,
            fence,
            reason,
        } => {
            if reason.trim().is_empty() {
                return Err(ProtocolError::invalid(
                    "cancellation reason must be non-empty",
                ));
            }
            state.cancel(&attempt_id, fence)?;
            Ok(json!({ "attemptId": attempt_id, "fence": fence, "cancelled": true }))
        }
        RunnerCommand::Status { attempt_id, fence } => Ok(json!({
            "attemptId": attempt_id,
            "fence": fence,
            "status": state.status(&attempt_id, fence)?,
        })),
        RunnerCommand::Capture {
            attempt_id,
            fence,
            record,
        } => {
            validate_record_request(state, &attempt_id, fence, &record)?;
            let captured =
                capture(&record).map_err(|error| ProtocolError::internal(error.to_string()))?;
            Ok(json!({
                "attemptId": attempt_id,
                "fence": fence,
                "capture": {
                    "head": captured.head,
                    "statusPorcelainV2": captured.status_porcelain_v2,
                    "diffBase64": BASE64_STANDARD.encode(captured.diff),
                }
            }))
        }
        RunnerCommand::Cleanup {
            attempt_id,
            fence,
            record,
            discard_captured,
        } => {
            validate_record_request(state, &attempt_id, fence, &record)?;
            let outcome = if discard_captured {
                discard_captured_and_cleanup(&record)
            } else {
                cleanup(&record)
            }
            .map_err(|error| ProtocolError::internal(error.to_string()))?;
            let value = match outcome {
                CleanupOutcome::Removed => {
                    state.unregister(&attempt_id, fence);
                    json!({ "status": "removed" })
                }
                CleanupOutcome::RetainedDirty {
                    status_porcelain_v2,
                } => json!({
                    "status": "retainedDirty",
                    "statusPorcelainV2": status_porcelain_v2,
                }),
            };
            Ok(json!({ "attemptId": attempt_id, "fence": fence, "cleanup": value }))
        }
        RunnerCommand::Run { .. } | RunnerCommand::PreviewStart { .. } => {
            Err(ProtocolError::internal(
                "asynchronous command was dispatched through the wrong protocol path",
            ))
        }
    }
}

fn validate_record_request(
    state: &Arc<DaemonState>,
    attempt_id: &str,
    fence: u64,
    record: &WorktreeRecord,
) -> Result<(), ProtocolError> {
    if record.attempt_id != attempt_id {
        return Err(ProtocolError::invalid(
            "record attemptId does not match request",
        ));
    }
    state.validate_fence(attempt_id, fence)
}

fn command_outcome_json(outcome: CommandOutcome) -> Value {
    json!({
        "isolation": isolation_json(outcome.isolation),
        "warnings": outcome.warnings.into_iter().map(warning_json).collect::<Vec<_>>(),
        "termination": match outcome.termination {
            CommandTermination::Exited => "exited",
            CommandTermination::TimedOut => "timedOut",
            CommandTermination::Cancelled => "cancelled",
        },
        "statusCode": outcome.status_code,
        "stdoutBase64": BASE64_STANDARD.encode(outcome.stdout),
        "stderrBase64": BASE64_STANDARD.encode(outcome.stderr),
    })
}

fn isolation_json(attestation: IsolationAttestation) -> Value {
    json!({
        "profile": match attestation.profile {
            IsolationProfile::ReadOnlyInspect => "readOnlyInspect",
            IsolationProfile::TrustedLocalProcess => "trustedLocalProcess",
            IsolationProfile::ContainerStrong => "containerStrong",
            IsolationProfile::MicroVmHardened => "microvmHardened",
        },
        "mechanism": match attestation.mechanism {
            IsolationMechanism::WindowsJobObject => "windowsJobObject",
            IsolationMechanism::WindowsNativeRestrictedUser => "windowsNativeRestrictedUser",
            IsolationMechanism::WindowsHyperVContainer => "windowsHyperVContainer",
        },
        "evidence": attestation.evidence,
    })
}

fn warning_json(warning: IsolationWarning) -> Value {
    match warning {
        IsolationWarning::NotAHostileCodeBoundary { trust_evidence_ref } => json!({
            "code": "notAHostileCodeBoundary",
            "trustEvidenceRef": trust_evidence_ref,
        }),
    }
}

fn write_success(writer: &SharedWriter, request_id: &str, result: Value) -> io::Result<()> {
    write_response(
        writer,
        json!({ "requestId": request_id, "ok": true, "result": result }),
    )
}

fn write_error(writer: &SharedWriter, request_id: &str, error: ProtocolError) -> io::Result<()> {
    write_response(
        writer,
        json!({
            "requestId": request_id,
            "ok": false,
            "error": {
                "code": error.code,
                "message": error.message,
                "retryable": false,
                "outcomeKnown": error.outcome_known,
            }
        }),
    )
}

fn write_response(writer: &SharedWriter, value: Value) -> io::Result<()> {
    let mut writer = writer
        .lock()
        .map_err(|_| io::Error::other("runner response writer is unavailable"))?;
    serde_json::to_writer(&mut *writer, &value)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn sandbox_from_environment() -> io::Result<Option<NativeWindowsSandboxConfig>> {
    let account = env::var(SANDBOX_ACCOUNT_ENV).ok();
    let domain = env::var(SANDBOX_DOMAIN_ENV).ok();
    let password = env::var(SANDBOX_PASSWORD_ENV).ok();
    env::remove_var(SANDBOX_PASSWORD_ENV);
    let firewall_rule = env::var(SANDBOX_FIREWALL_RULE_ENV).ok();

    if account.is_none() && domain.is_none() && password.is_none() && firewall_rule.is_none() {
        return Ok(None);
    }
    let (account, domain, password, firewall_rule) =
        match (account, domain, password, firewall_rule) {
            (Some(account), Some(domain), Some(password), Some(firewall_rule)) => {
                (account, domain, password, firewall_rule)
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "native sandbox configuration is incomplete",
                ))
            }
        };
    let identity = SandboxIdentityLease::new(account, domain, password, firewall_rule)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error.to_string()))?;
    Ok(Some(NativeWindowsSandboxConfig::development_default(
        identity,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]

    fn protocol_parses_camel_case_and_requires_typed_trust() {
        let request: RunnerRequest = serde_json::from_value(json!({
            "requestId": "request-1",
            "command": "run",
            "attemptId": "attempt-1",
            "fence": 7,
            "record": {
                "repository": "C:\\repo",
                "executionRoot": "C:\\runs",
                "path": "C:\\runs\\attempt-1",
                "attemptId": "attempt-1",
                "branch": "agent/attempt/attempt-1",
                "baseSha": "a".repeat(40),
                "initialHead": "a".repeat(40)
            },
            "trust": "modelGenerated",
            "program": "cmd.exe",
            "arguments": ["/c", "exit 0"]
        }))
        .expect("valid request");
        assert!(matches!(
            request.command,
            RunnerCommand::Run {
                trust: ProcessTrust::ModelGenerated,
                ..
            }
        ));
    }

    #[test]

    fn protocol_refuses_the_retired_external_managed_trust() {
        // ADR-419: agents run through their ACP connectors, never as runnerd commands.
        let refused = serde_json::from_value::<RunnerRequest>(json!({
            "requestId": "request-1",
            "command": "run",
            "attemptId": "attempt-1",
            "fence": 7,
            "record": {
                "repository": "C:\\repo",
                "executionRoot": "C:\\runs",
                "path": "C:\\runs\\attempt-1",
                "attemptId": "attempt-1",
                "branch": "agent/attempt/attempt-1",
                "baseSha": "a".repeat(40),
                "initialHead": "a".repeat(40)
            },
            "trust": "externalManaged",
            "program": "codex.exe",
            "arguments": ["exec", "--json", "implement the task"]
        }));
        assert!(refused.is_err());
    }

    #[test]

    fn protocol_accepts_only_the_release_owned_preview_profile() {
        let request: RunnerRequest = serde_json::from_value(json!({
            "requestId": "request-preview",
            "command": "previewStart",
            "attemptId": "preview-attempt",
            "fence": 4,
            "packageRoot": "C:\\preview",
            "privateNodeExecutable": "C:\\runtime\\node.exe",
            "privateNodeSha256": "a".repeat(64),
            "entryPoint": "C:\\preview\\server.mjs",
            "port": 43171,
            "environmentProfile": "nodeWebV1"
        }))
        .expect("valid preview request");
        assert!(matches!(
            request.command,
            RunnerCommand::PreviewStart {
                environment_profile: PreviewEnvironmentProfile::NodeWebV1,
                ..
            }
        ));

        let invalid = serde_json::from_value::<RunnerRequest>(json!({
            "requestId": "request-preview",
            "command": "previewStart",
            "attemptId": "preview-attempt",
            "fence": 4,
            "packageRoot": "C:\\preview",
            "privateNodeExecutable": "C:\\runtime\\node.exe",
            "privateNodeSha256": "a".repeat(64),
            "entryPoint": "C:\\preview\\server.mjs",
            "port": 43171,
            "environmentProfile": "agentSelected"
        }));
        assert!(invalid.is_err());
    }

    #[test]

    fn unknown_trust_class_fails_closed_at_the_boundary() {
        let result = serde_json::from_value::<RunnerRequest>(json!({
            "requestId": "request-1",
            "command": "run",
            "attemptId": "attempt-1",
            "fence": 7,
            "record": {
                "repository": "C:\\repo",
                "executionRoot": "C:\\runs",
                "path": "C:\\runs\\attempt-1",
                "attemptId": "attempt-1",
                "branch": "agent/attempt/attempt-1",
                "baseSha": "a".repeat(40),
                "initialHead": "a".repeat(40)
            },
            "trust": "trusted",
            "program": "cmd.exe"
        }));
        assert!(result.is_err());
    }
}
