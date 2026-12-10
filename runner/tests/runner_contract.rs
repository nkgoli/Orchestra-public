//! Keeper tests for FR-GIT-001/002 and baseline sections 12.2/12.6.

use orchestra_runner::{
    allocate, attest_host, capture, cleanup, discard_captured_and_cleanup, run,
    run_native_windows_sandbox, CleanupOutcome, ExecutionPolicy, IsolationError,
    IsolationMechanism, IsolationProfile, IsolationWarning, NativeWindowsSandboxConfig,
    RunnerError, SandboxIdentityLease, WorktreeError,
};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(0);

struct Fixture {
    root: PathBuf,
    repository: PathBuf,
    execution_root: PathBuf,
    first_sha: String,
    second_sha: String,
}

impl Fixture {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is after Unix epoch")
            .as_nanos();
        let sequence = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "orchestra-p0-17-{}-{nonce}-{sequence}",
            std::process::id()
        ));
        let repository = root.join("user-checkout");
        let execution_root = root.join("attempts");
        fs::create_dir_all(&repository).expect("create fixture repository");

        git(&repository, ["init"]);
        git(&repository, ["config", "user.name", "Orchestra Test"]);
        git(
            &repository,
            ["config", "user.email", "orchestra-test@example.invalid"],
        );
        fs::write(repository.join("tracked.txt"), "first\n").expect("write first revision");
        git(&repository, ["add", "tracked.txt"]);
        git(&repository, ["commit", "-m", "first"]);
        let first_sha = git_text(&repository, ["rev-parse", "HEAD"]);

        fs::write(repository.join("tracked.txt"), "second\n").expect("write second revision");
        git(&repository, ["commit", "-am", "second"]);
        let second_sha = git_text(&repository, ["rev-parse", "HEAD"]);

        Self {
            root,
            repository,
            execution_root,
            first_sha,
            second_sha,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.root.exists() {
            fs::remove_dir_all(&self.root).expect("remove known test fixture root");
        }
    }
}

#[test]

fn fr_git_001_allocation_from_pinned_sha_preserves_dirty_user_checkout() {
    let fixture = Fixture::new();
    fs::write(
        fixture.repository.join("tracked.txt"),
        "user dirty change\n",
    )
    .expect("make user checkout dirty");
    let before = git_text(
        &fixture.repository,
        ["status", "--porcelain=v2", "--untracked-files=all"],
    );

    let record = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "pinned-attempt",
        &fixture.first_sha,
    )
    .expect("allocate worktree");

    assert_eq!(record.base_sha, fixture.first_sha);
    assert_eq!(record.initial_head, fixture.first_sha);
    assert_eq!(
        fs::read_to_string(record.path.join("tracked.txt")).expect("read pinned content"),
        "first\n"
    );
    assert_eq!(
        git_text(
            &fixture.repository,
            ["status", "--porcelain=v2", "--untracked-files=all"]
        ),
        before,
        "allocation must not stash, reset, clean, move, or adopt the dirty checkout"
    );
    assert_eq!(cleanup(&record).expect("cleanup"), CleanupOutcome::Removed);
    assert_eq!(
        fs::read_to_string(fixture.repository.join("tracked.txt"))
            .expect("read dirty checkout after cleanup"),
        "user dirty change\n"
    );
}

#[test]

fn fr_git_002_capture_reports_tracked_and_untracked_changes() {
    let fixture = Fixture::new();
    let record = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "capture-attempt",
        &fixture.second_sha,
    )
    .expect("allocate worktree");

    fs::write(record.path.join("tracked.txt"), "attempt change\n").expect("modify tracked file");
    fs::write(record.path.join("new.txt"), "untracked\n").expect("write untracked file");

    let evidence = capture(&record).expect("capture evidence");
    assert_eq!(evidence.head, fixture.second_sha);
    assert!(
        evidence.status_porcelain_v2.contains("tracked.txt"),
        "structured status must name tracked changes"
    );
    assert!(
        evidence.status_porcelain_v2.contains("new.txt"),
        "structured status must name untracked changes"
    );
    let diff = String::from_utf8(evidence.diff).expect("text fixture has UTF-8 diff");
    assert!(diff.contains("-second"));
    assert!(diff.contains("+attempt change"));

    match cleanup(&record).expect("dirty cleanup decision") {
        CleanupOutcome::RetainedDirty {
            status_porcelain_v2,
        } => assert!(status_porcelain_v2.contains("tracked.txt")),
        CleanupOutcome::Removed => panic!("material changes must be retained"),
    }
    assert!(record.path.exists());

    fs::write(record.path.join("tracked.txt"), "second\n").expect("restore tracked file");
    fs::remove_file(record.path.join("new.txt")).expect("remove fixture untracked file");
    assert_eq!(
        cleanup(&record).expect("clean cleanup"),
        CleanupOutcome::Removed
    );
}

#[test]

fn fr_git_002_captured_attempt_can_be_discarded_and_exactly_cleaned() {
    let fixture = Fixture::new();
    let record = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "discard-captured",
        &fixture.second_sha,
    )
    .expect("allocate worktree");
    fs::write(record.path.join("tracked.txt"), "captured change\n").expect("modify tracked file");
    fs::write(record.path.join("generated.log"), "captured output\n")
        .expect("write untracked output");
    let captured = capture(&record).expect("capture before discard");
    assert!(captured.status_porcelain_v2.contains("tracked.txt"));
    assert!(captured.status_porcelain_v2.contains("generated.log"));

    assert_eq!(
        discard_captured_and_cleanup(&record).expect("discard and cleanup"),
        CleanupOutcome::Removed
    );
    assert!(!record.path.exists());
    assert_eq!(
        git_text(
            &fixture.repository,
            ["status", "--porcelain=v2", "--untracked-files=all"]
        ),
        "",
        "attempt cleanup must not alter the user checkout"
    );
}

#[test]

fn section_12_6_cleanup_removes_only_the_recorded_worktree() {
    let fixture = Fixture::new();
    let first = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "owned-one",
        &fixture.second_sha,
    )
    .expect("allocate first worktree");
    let second = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "owned-two",
        &fixture.second_sha,
    )
    .expect("allocate second worktree");
    let sibling = fixture.execution_root.join("human-files");
    fs::create_dir_all(&sibling).expect("create unrelated sibling");
    fs::write(sibling.join("keep.txt"), "keep\n").expect("create unrelated file");

    assert_eq!(
        cleanup(&first).expect("cleanup first"),
        CleanupOutcome::Removed
    );
    assert!(!first.path.exists());
    assert!(second.path.exists(), "another attempt must remain");
    assert_eq!(
        fs::read_to_string(sibling.join("keep.txt")).expect("read unrelated file"),
        "keep\n"
    );

    assert_eq!(
        cleanup(&second).expect("cleanup second"),
        CleanupOutcome::Removed
    );
}

#[test]

fn section_12_2_rejects_unpinned_and_unsafe_attempt_inputs() {
    let fixture = Fixture::new();
    assert!(matches!(
        allocate(
            &fixture.repository,
            &fixture.execution_root,
            "../escape",
            &fixture.second_sha
        ),
        Err(WorktreeError::InvalidAttemptId)
    ));
    assert!(matches!(
        allocate(
            &fixture.repository,
            &fixture.execution_root,
            "short-sha",
            &fixture.second_sha[..12]
        ),
        Err(WorktreeError::InvalidBaseSha)
    ));
}

#[test]

fn section_12_2_execution_reports_effective_isolation() {
    let fixture = Fixture::new();
    let record = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "sandbox-attempt",
        &fixture.second_sha,
    )
    .expect("allocate worktree");

    let (program, arguments): (&OsStr, Vec<&OsStr>) = if cfg!(windows) {
        (
            OsStr::new("cmd"),
            vec![OsStr::new("/C"), OsStr::new("echo sandbox-proof")],
        )
    } else {
        (
            OsStr::new("sh"),
            vec![OsStr::new("-c"), OsStr::new("printf sandbox-proof")],
        )
    };
    if cfg!(windows) {
        let policy =
            ExecutionPolicy::explicitly_trusted("approval:trusted-fixture").expect("trust policy");
        let outcome = run(&record, &policy, program, arguments).expect("run sandbox proof");
        assert_eq!(outcome.status_code, Some(0));
        assert!(String::from_utf8_lossy(&outcome.stdout).contains("sandbox-proof"));
        assert_eq!(
            outcome.isolation.profile,
            IsolationProfile::TrustedLocalProcess
        );
        assert_eq!(
            outcome.isolation.mechanism,
            IsolationMechanism::WindowsJobObject
        );
        assert!(outcome
            .isolation
            .evidence
            .iter()
            .any(|evidence| evidence == "childAssignedToJob"));
        assert_eq!(
            outcome.warnings,
            vec![IsolationWarning::NotAHostileCodeBoundary {
                trust_evidence_ref: "approval:trusted-fixture".to_owned()
            }]
        );
    } else {
        let policy =
            ExecutionPolicy::explicitly_trusted("approval:trusted-fixture").expect("trust policy");
        assert!(matches!(
            run(&record, &policy, program, arguments),
            Err(RunnerError::Isolation(IsolationError::Unavailable {
                required: IsolationProfile::TrustedLocalProcess,
                ..
            }))
        ));
    }

    assert_eq!(cleanup(&record).expect("cleanup"), CleanupOutcome::Removed);
}

#[test]

fn nfr_sec_002_model_generated_execution_fails_closed_without_strong_attestation() {
    let fixture = Fixture::new();
    let record = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "untrusted-fail-closed",
        &fixture.second_sha,
    )
    .expect("allocate worktree");
    let marker = record.path.join("must-not-exist.txt");

    let (program, arguments): (&OsStr, Vec<&OsStr>) = if cfg!(windows) {
        (
            OsStr::new("cmd"),
            vec![
                OsStr::new("/C"),
                OsStr::new("echo escaped>must-not-exist.txt"),
            ],
        )
    } else {
        (
            OsStr::new("sh"),
            vec![
                OsStr::new("-c"),
                OsStr::new("printf escaped > must-not-exist.txt"),
            ],
        )
    };

    let result = run(
        &record,
        &ExecutionPolicy::model_generated(),
        program,
        arguments,
    );
    assert!(matches!(
        result,
        Err(RunnerError::Isolation(IsolationError::Unavailable {
            required: IsolationProfile::ContainerStrong,
            ..
        }))
    ));
    assert!(
        !marker.exists(),
        "refused untrusted commands must never be spawned"
    );
    assert_eq!(cleanup(&record).expect("cleanup"), CleanupOutcome::Removed);
}

#[cfg(windows)]
#[test]

fn adr_018_native_windows_sandbox_executes_and_attests_strong_controls() {
    let Some(identity) = native_test_identity() else {
        eprintln!(
            "skipping live restricted-user test: ORCHESTRA_TEST_SANDBOX_* identity variables are not configured"
        );
        return;
    };
    let fixture = Fixture::new();
    let record = allocate(
        &fixture.repository,
        &fixture.execution_root,
        "native-strong",
        &fixture.second_sha,
    )
    .expect("allocate worktree");
    let denied_input = fixture.repository.join("host-secret.txt");
    fs::write(&denied_input, "must remain outside the sandbox\n")
        .expect("write denied host fixture");
    let probe = record.path.join("orchestra-sandbox-probe.exe");
    fs::copy(env!("CARGO_BIN_EXE_orchestra-sandbox-probe"), &probe)
        .expect("copy sandbox probe into worktree");
    let denied_network = denied_external_address();
    let runtime = NativeWindowsSandboxConfig::new(
        identity,
        256 * 1024 * 1024,
        8,
        50,
        Duration::from_secs(20),
        1024 * 1024,
    )
    .expect("native sandbox config");
    let arguments = vec![
        OsString::from("native-proof.txt"),
        denied_input.as_os_str().to_owned(),
        OsString::from(denied_network.to_string()),
    ];

    std::env::set_var("ORCHESTRA_HOST_SECRET", "must-not-enter-child");
    let outcome = run_native_windows_sandbox(
        &record,
        &runtime,
        &ExecutionPolicy::model_generated(),
        probe.as_os_str(),
        &arguments,
    );
    std::env::remove_var("ORCHESTRA_HOST_SECRET");
    let outcome = outcome.expect("run native Windows sandbox");

    assert_eq!(
        outcome.status_code,
        Some(0),
        "stdout: {}\nstderr: {}\nevidence: {:?}",
        String::from_utf8_lossy(&outcome.stdout),
        String::from_utf8_lossy(&outcome.stderr),
        outcome.isolation.evidence
    );
    assert_eq!(outcome.isolation.profile, IsolationProfile::ContainerStrong);
    assert_eq!(
        outcome.isolation.mechanism,
        IsolationMechanism::WindowsNativeRestrictedUser
    );
    for required in [
        "network=deny_external_by_identity_firewall",
        "loopback=authenticated_service_boundary",
        "tokenMatchesDedicatedIdentity=true",
        "tokenElevated=false",
        "jobKillOnClose=true",
        "jobBreakaway=false",
        "standardHandles=stdin,stdout,stderr",
        "environment=minimal",
    ] {
        assert!(
            outcome
                .isolation
                .evidence
                .iter()
                .any(|evidence| evidence == required),
            "missing attestation evidence: {required}"
        );
    }
    assert_eq!(
        fs::read_to_string(record.path.join("native-proof.txt"))
            .expect("read sandbox-created marker")
            .trim(),
        "native-sandbox-proof"
    );

    let timeout_runtime = NativeWindowsSandboxConfig::new(
        native_test_identity().expect("reload live sandbox identity"),
        256 * 1024 * 1024,
        8,
        50,
        Duration::from_millis(500),
        1024 * 1024,
    )
    .expect("timeout sandbox config");
    let timeout_outcome = run_native_windows_sandbox(
        &record,
        &timeout_runtime,
        &ExecutionPolicy::model_generated(),
        OsStr::new("cmd.exe"),
        [
            OsStr::new("/D"),
            OsStr::new("/S"),
            OsStr::new("/C"),
            OsStr::new("ping -n 30 127.0.0.1 >nul"),
        ],
    )
    .expect("terminate sandbox process tree on timeout");
    assert!(
        timeout_outcome
            .isolation
            .evidence
            .iter()
            .any(|evidence| evidence == "terminatedByTimeout=true"),
        "timeout must be measured in attestation evidence"
    );

    let drift_identity = SandboxIdentityLease::new(
        std::env::var("ORCHESTRA_TEST_SANDBOX_ACCOUNT").expect("live sandbox account"),
        ".",
        std::env::var("ORCHESTRA_TEST_SANDBOX_PASSWORD").expect("live sandbox password"),
        "Orchestra-P113-Deliberately-Missing",
    )
    .expect("drift identity");
    let drift_runtime = NativeWindowsSandboxConfig::new(
        drift_identity,
        256 * 1024 * 1024,
        8,
        50,
        Duration::from_secs(5),
        1024 * 1024,
    )
    .expect("drift sandbox config");
    let drift_error = run_native_windows_sandbox(
        &record,
        &drift_runtime,
        &ExecutionPolicy::model_generated(),
        OsStr::new("cmd.exe"),
        [
            OsStr::new("/D"),
            OsStr::new("/S"),
            OsStr::new("/C"),
            OsStr::new("echo must-not-run>drift-marker.txt"),
        ],
    )
    .expect_err("missing firewall policy must fail before process creation");
    assert!(
        drift_error.to_string().contains("missing or drifted"),
        "unexpected drift error: {drift_error}"
    );
    assert!(
        !record.path.join("drift-marker.txt").exists(),
        "drifted setup must fail before the requested command starts"
    );

    fs::remove_file(record.path.join("native-proof.txt")).expect("remove sandbox marker");
    fs::remove_file(&probe).expect("remove sandbox probe");
    assert_eq!(cleanup(&record).expect("cleanup"), CleanupOutcome::Removed);
}

#[cfg(windows)]
fn native_test_identity() -> Option<SandboxIdentityLease> {
    let account = std::env::var("ORCHESTRA_TEST_SANDBOX_ACCOUNT").ok()?;
    let password = std::env::var("ORCHESTRA_TEST_SANDBOX_PASSWORD").ok()?;
    let firewall_rule = std::env::var("ORCHESTRA_TEST_SANDBOX_FIREWALL_RULE").ok()?;
    SandboxIdentityLease::new(account, ".", password, firewall_rule).ok()
}

#[cfg(windows)]
fn denied_external_address() -> SocketAddr {
    let address = "1.1.1.1:443"
        .parse()
        .expect("parse external verification address");
    TcpStream::connect_timeout(&address, Duration::from_secs(5))
        .expect("live sandbox verification requires reachable external control endpoint");
    address
}

#[test]

fn adr_003_explicit_trust_requires_durable_evidence_and_never_lowers_a_floor() {
    assert!(matches!(
        ExecutionPolicy::explicitly_trusted("  "),
        Err(IsolationError::MissingTrustEvidence)
    ));
    let policy = ExecutionPolicy::explicitly_trusted("approval:123")
        .expect("trust evidence")
        .require_at_least(IsolationProfile::MicroVmHardened)
        .require_at_least(IsolationProfile::TrustedLocalProcess);
    assert_eq!(policy.minimum_profile(), IsolationProfile::MicroVmHardened);
}

#[test]

fn adr_003_host_capabilities_never_claim_a_strong_profile_without_a_backend() {
    let capabilities = attest_host().expect("host capability probe");
    assert!(!capabilities.supports(IsolationProfile::ContainerStrong));
    assert!(!capabilities.supports(IsolationProfile::MicroVmHardened));
    if cfg!(windows) {
        assert!(capabilities.supports(IsolationProfile::TrustedLocalProcess));
    } else {
        assert!(capabilities.profiles().is_empty());
    }
}

fn git<I, S>(repository: &Path, arguments: I)
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = Command::new("git")
        .current_dir(repository)
        .args(arguments)
        .output()
        .expect("launch git");
    assert!(
        output.status.success(),
        "git failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn git_text<I, S>(repository: &Path, arguments: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = Command::new("git")
        .current_dir(repository)
        .args(arguments)
        .output()
        .expect("launch git");
    assert!(
        output.status.success(),
        "git failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .expect("git output is UTF-8")
        .trim()
        .to_owned()
}
