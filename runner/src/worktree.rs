//! Allocate, verify and capture pinned attempt worktrees, retaining ordinary dirty work unless explicit discard is requested.

use crate::git;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Recorded repository, root and branch coordinates used to verify an attempt workspace before later operations.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecord {
    pub repository: PathBuf,
    pub execution_root: PathBuf,
    pub path: PathBuf,
    pub attempt_id: String,
    pub branch: String,
    pub base_sha: String,
    pub initial_head: String,
}

/// Capture of the pinned HEAD, porcelain status and tracked binary diff; untracked file bodies are not included.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Capture {
    pub head: String,
    pub status_porcelain_v2: String,
    pub diff: Vec<u8>,
}

/// Distinguish successful removal from preservation of status-reported dirty work.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CleanupOutcome {
    Removed,
    RetainedDirty { status_porcelain_v2: String },
}

/// Carry I/O, Git-operation and workspace-identity failures to the runner boundary.
#[derive(Debug)]
pub enum WorktreeError {
    Io(io::Error),
    Git {
        operation: &'static str,
        stderr: String,
    },
    InvalidAttemptId,
    InvalidBaseSha,
    PathEscapesRoot,
    RecordMismatch(&'static str),
}

/// Format local error context; callers must not copy unrestricted Git stderr into operational logs.
impl fmt::Display for WorktreeError {
    /// Render the specific I/O, Git or record-validation failure.
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "{error}"),
            Self::Git { operation, stderr } => write!(formatter, "{operation}: {stderr}"),
            Self::InvalidAttemptId => write!(formatter, "attempt ID must match [A-Za-z0-9_-]+"),
            Self::InvalidBaseSha => {
                write!(formatter, "base must be a full 40-character commit SHA")
            }
            Self::PathEscapesRoot => {
                write!(formatter, "resolved worktree path escapes execution root")
            }
            Self::RecordMismatch(field) => write!(formatter, "worktree record mismatch: {field}"),
        }
    }
}

impl std::error::Error for WorktreeError {}

/// Preserve filesystem/process I/O failures in the worktree error type.
impl From<io::Error> for WorktreeError {
    /// Wrap the original I/O failure without discarding its context.
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Create a new attempt branch/worktree at a verified full commit SHA beneath the canonical execution root.
/// Existing paths are refused; post-creation path and initial-HEAD checks fence the returned record.
pub(crate) fn allocate(
    repository: &Path,
    execution_root: &Path,
    attempt_id: &str,
    base_sha: &str,
) -> Result<WorktreeRecord, WorktreeError> {
    if attempt_id.is_empty()
        || !attempt_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(WorktreeError::InvalidAttemptId);
    }
    if base_sha.len() != 40 || !base_sha.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(WorktreeError::InvalidBaseSha);
    }

    let repository = repository.canonicalize()?;
    let verified_base = git_text(
        &repository,
        ["rev-parse", "--verify", &format!("{base_sha}^{{commit}}")],
        "verify pinned base SHA",
    )?;
    if !verified_base.eq_ignore_ascii_case(base_sha) {
        return Err(WorktreeError::InvalidBaseSha);
    }

    fs::create_dir_all(execution_root)?;
    let execution_root = execution_root.canonicalize()?;
    let path = execution_root.join(attempt_id);
    if path.exists() {
        return Err(WorktreeError::RecordMismatch("attempt path already exists"));
    }
    let parent = path
        .parent()
        .ok_or(WorktreeError::PathEscapesRoot)?
        .canonicalize()?;
    if parent != execution_root {
        return Err(WorktreeError::PathEscapesRoot);
    }

    let branch = format!("agent/attempt/{attempt_id}");
    let path_text = git_path_argument(&path);
    git_ok(
        &repository,
        ["worktree", "add", "-b", &branch, &path_text, base_sha],
        "create pinned attempt worktree",
    )?;

    let resolved_path = path.canonicalize()?;
    if !resolved_path.starts_with(&execution_root) {
        let _ = git::run(&repository, ["worktree", "remove", "--force", &path_text]);
        return Err(WorktreeError::PathEscapesRoot);
    }
    let initial_head = git_text(&resolved_path, ["rev-parse", "HEAD"], "read initial HEAD")?;
    if !initial_head.eq_ignore_ascii_case(base_sha) {
        let _ = git::run(&repository, ["worktree", "remove", "--force", &path_text]);
        return Err(WorktreeError::RecordMismatch("initial HEAD"));
    }

    Ok(WorktreeRecord {
        repository,
        execution_root,
        path: resolved_path,
        attempt_id: attempt_id.to_owned(),
        branch,
        base_sha: verified_base,
        initial_head,
    })
}

/// Require a direct child of the recorded root, canonical repository, unchanged initial HEAD and exact attempt branch.
pub(crate) fn verify_record(record: &WorktreeRecord) -> Result<(), WorktreeError> {
    let root = record.execution_root.canonicalize()?;
    let path = record.path.canonicalize()?;
    if !path.starts_with(&root) || path.parent() != Some(root.as_path()) {
        return Err(WorktreeError::PathEscapesRoot);
    }
    if record.repository.canonicalize()? != record.repository {
        return Err(WorktreeError::RecordMismatch("repository"));
    }
    let head = git_text(&path, ["rev-parse", "HEAD"], "verify worktree HEAD")?;
    if head != record.initial_head {
        return Err(WorktreeError::RecordMismatch("HEAD"));
    }
    let branch = git_text(
        &path,
        ["branch", "--show-current"],
        "verify worktree branch",
    )?;
    if branch != record.branch {
        return Err(WorktreeError::RecordMismatch("branch"));
    }
    Ok(())
}

/// Verify custody before collecting status and the tracked diff against the unchanged pinned HEAD.
pub(crate) fn capture(record: &WorktreeRecord) -> Result<Capture, WorktreeError> {
    verify_record(record)?;
    Ok(Capture {
        head: record.initial_head.clone(),
        status_porcelain_v2: git_text(
            &record.path,
            ["status", "--porcelain=v2", "--untracked-files=all"],
            "capture status",
        )?,
        diff: git_bytes(
            &record.path,
            ["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD"],
            "capture diff",
        )?,
    })
}

/// Refuse mismatched custody, retain reported dirty work and remove only the registered attempt worktree and branch.
pub(crate) fn cleanup(record: &WorktreeRecord) -> Result<CleanupOutcome, WorktreeError> {
    verify_record(record)?;
    let status = git_text(
        &record.path,
        ["status", "--porcelain=v2", "--untracked-files=all"],
        "inspect cleanup state",
    )?;
    if !status.is_empty() {
        return Ok(CleanupOutcome::RetainedDirty {
            status_porcelain_v2: status,
        });
    }

    let registered = git_text(
        &record.repository,
        ["worktree", "list", "--porcelain"],
        "list registered worktrees",
    )?;
    let is_registered = registered
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .filter_map(|path| Path::new(path).canonicalize().ok())
        .any(|path| path == record.path);
    if !is_registered {
        return Err(WorktreeError::RecordMismatch("worktree registration"));
    }

    let path_text = git_path_argument(&record.path);
    git_ok(
        &record.repository,
        ["worktree", "remove", &path_text],
        "remove exact worktree",
    )?;
    git_ok(
        &record.repository,
        ["branch", "-D", &record.branch],
        "remove exact attempt branch",
    )?;
    Ok(CleanupOutcome::Removed)
}

/// Discard tracked, untracked and ignored files in the verified attempt before cleanup.
/// The caller must already have captured required evidence and authorized discard; this function does not capture it.
pub(crate) fn discard_captured_and_cleanup(
    record: &WorktreeRecord,
) -> Result<CleanupOutcome, WorktreeError> {
    verify_record(record)?;
    git_ok(
        &record.path,
        ["reset", "--hard", &record.initial_head],
        "discard captured tracked changes",
    )?;
    git_ok(
        &record.path,
        ["clean", "-fdx"],
        "discard captured untracked changes",
    )?;
    cleanup(record)
}

/// Require successful Git execution and return trimmed, lossily decoded text with operation context on failure.
fn git_text<I, S>(
    repository: &Path,
    arguments: I,
    operation: &'static str,
) -> Result<String, WorktreeError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let output = git::run(repository, arguments)?;
    if !output.status.success() {
        return Err(WorktreeError::Git {
            operation,
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// Require successful Git execution and preserve raw stdout bytes for binary diff capture.
fn git_bytes<I, S>(
    repository: &Path,
    arguments: I,
    operation: &'static str,
) -> Result<Vec<u8>, WorktreeError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let output = git::run(repository, arguments)?;
    if !output.status.success() {
        return Err(WorktreeError::Git {
            operation,
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        });
    }
    Ok(output.stdout)
}

/// Check a Git operation’s exit status while discarding successful stdout.
fn git_ok<I, S>(
    repository: &Path,
    arguments: I,
    operation: &'static str,
) -> Result<(), WorktreeError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    git_bytes(repository, arguments, operation).map(drop)
}

/// Convert canonical Windows extended path prefixes to Git-compatible drive/UNC spellings; other paths pass through.
fn git_path_argument(path: &Path) -> String {
    let path = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(drive_path) = path.strip_prefix(r"\\?\") {
            return drive_path.to_owned();
        }
    }
    path.into_owned()
}
