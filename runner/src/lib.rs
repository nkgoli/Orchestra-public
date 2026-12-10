//! Runner worktree/sandbox core (FR-GIT-001/002, baseline §12.2/§12.6).
//!
//! Seeded from the P0-17 Phase 0 runner spike, whose integration tests were written against
//! this public contract and migrated here at M0. Phase 1 productionizes the isolation
//! profiles per ADR-003 (untrusted code requires a strong attested profile or fails closed).

mod daemon;
mod git;
mod hyperv;
#[path = "../../app/src-tauri/src/mcp_oauth_file_lease.rs"]
pub mod mcp_oauth_file_lease;
mod native_windows;
mod sandbox;
mod worktree;

pub use daemon::{serve_stdio, PROTOCOL_VERSION};
pub use hyperv::HyperVContainerConfig;
pub use native_windows::{
    CancellationToken, NativeWindowsSandboxConfig, RuntimeExecutionControls, SandboxIdentityLease,
};
pub use sandbox::{
    attest_host, CommandOutcome, CommandTermination, ExecutionPolicy, HostIsolationCapabilities,
    IsolationAttestation, IsolationError, IsolationMechanism, IsolationProfile, IsolationWarning,
    TrustClassification,
};
pub use worktree::{Capture, CleanupOutcome, WorktreeError, WorktreeRecord};

use std::ffi::OsStr;
use std::fmt;
use std::path::Path;

/// Execution failure retaining whether worktree custody or isolation admission failed.
#[derive(Debug)]
pub enum RunnerError {
    Worktree(WorktreeError),
    Isolation(IsolationError),
}

/// Delegate display to the underlying failure without flattening its error type.
impl fmt::Display for RunnerError {
    /// Format the originating worktree or isolation failure.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Worktree(error) => write!(formatter, "{error}"),
            Self::Isolation(error) => write!(formatter, "{error}"),
        }
    }
}

/// Expose the underlying failure for callers that inspect the error chain.
impl std::error::Error for RunnerError {
    /// Return the original typed failure as this error’s source.
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Worktree(error) => Some(error),
            Self::Isolation(error) => Some(error),
        }
    }
}

/// Retain worktree failures at the public execution boundary.
impl From<WorktreeError> for RunnerError {
    /// Wrap a worktree failure without converting it into an isolation failure.
    fn from(error: WorktreeError) -> Self {
        Self::Worktree(error)
    }
}

/// Retain isolation failures at the public execution boundary.
impl From<IsolationError> for RunnerError {
    /// Wrap an isolation failure without losing its typed cause.
    fn from(error: IsolationError) -> Self {
        Self::Isolation(error)
    }
}

/// Allocate a unique attempt worktree from an exact commit.
pub fn allocate(
    repository: &Path,
    execution_root: &Path,
    attempt_id: &str,
    base_sha: &str,
) -> Result<WorktreeRecord, WorktreeError> {
    worktree::allocate(repository, execution_root, attempt_id, base_sha)
}

/// Run one command with the allocated worktree as its current directory.
pub fn run<I, S>(
    record: &WorktreeRecord,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
) -> Result<CommandOutcome, RunnerError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    worktree::verify_record(record)?;
    sandbox::run(&record.path, policy, program, arguments).map_err(Into::into)
}

/// Run through a configured and per-attempt-attested Hyper-V container.
///
/// This is the Windows strong-profile path for untrusted/model-generated code.
pub fn run_hyperv_container<I, S>(
    record: &WorktreeRecord,
    runtime: &HyperVContainerConfig,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
) -> Result<CommandOutcome, RunnerError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    worktree::verify_record(record)?;
    runtime
        .execute(&record.path, policy, program, arguments)
        .map_err(Into::into)
}

/// Run through ADR-018's native Windows restricted-user + Job Object boundary.
///
/// The prepared non-administrator identity receives per-attempt access only to the leased
/// worktree and sandbox scratch root and is bound to an external-network deny firewall rule.
/// Missing or drifted controls fail before the untrusted command runs.
pub fn run_native_windows_sandbox<I, S>(
    record: &WorktreeRecord,
    runtime: &NativeWindowsSandboxConfig,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
) -> Result<CommandOutcome, RunnerError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    worktree::verify_record(record)?;
    runtime
        .execute(&record.path, policy, program, arguments)
        .map_err(Into::into)
}

/// Run through the native Windows boundary with externally triggered Job Object cancellation.
pub fn run_native_windows_sandbox_cancellable<I, S>(
    record: &WorktreeRecord,
    runtime: &NativeWindowsSandboxConfig,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
    cancellation: &CancellationToken,
) -> Result<CommandOutcome, RunnerError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    worktree::verify_record(record)?;
    runtime
        .execute_cancellable(&record.path, policy, program, arguments, cancellation)
        .map_err(Into::into)
}

/// Run through the native Windows boundary with an explicit, runner-validated environment.
///
/// The environment is additive to sandbox-owned HOME/PATH/TEMP coordinates and never inherits
/// the daemon's process environment.
pub fn run_native_windows_sandbox_cancellable_with_controls<I, S>(
    record: &WorktreeRecord,
    runtime: &NativeWindowsSandboxConfig,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
    controls: RuntimeExecutionControls<'_>,
    cancellation: &CancellationToken,
) -> Result<CommandOutcome, RunnerError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    worktree::verify_record(record)?;
    runtime
        .execute_cancellable_with_controls(
            &record.path,
            policy,
            program,
            arguments,
            controls,
            cancellation,
        )
        .map_err(Into::into)
}

/// Run a release-owned executable against an admitted directory without requiring Git.
///
/// Delivery previews are immutable project outputs rather than runner worktrees.  The
/// daemon validates and pins the directory, executable digest, entry point, environment,
/// and fence before calling this boundary.  The native sandbox still owns the restricted
/// identity, ACL lease, offline firewall rule, Job Object, token attestation, and cleanup.
pub fn run_native_windows_directory_cancellable_with_controls<I, S>(
    directory: &Path,
    runtime: &NativeWindowsSandboxConfig,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
    controls: RuntimeExecutionControls<'_>,
    cancellation: &CancellationToken,
) -> Result<CommandOutcome, RunnerError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    runtime
        .execute_cancellable_with_controls(
            directory,
            policy,
            program,
            arguments,
            controls,
            cancellation,
        )
        .map_err(Into::into)
}

/// Capture structured status plus a Git-native binary-safe unified diff.
pub fn capture(record: &WorktreeRecord) -> Result<Capture, WorktreeError> {
    worktree::capture(record)
}

/// Remove only the recorded worktree. Dirty attempts are retained for recovery.
pub fn cleanup(record: &WorktreeRecord) -> Result<CleanupOutcome, WorktreeError> {
    worktree::cleanup(record)
}

/// Discard an already-captured attempt diff, then remove only that exact worktree.
pub fn discard_captured_and_cleanup(
    record: &WorktreeRecord,
) -> Result<CleanupOutcome, WorktreeError> {
    worktree::discard_captured_and_cleanup(record)
}
