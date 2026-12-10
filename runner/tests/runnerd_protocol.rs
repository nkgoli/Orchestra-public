//! Process-boundary contract for P1-38 (FR-GIT-001–004, NFR-SEC-002).

use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(0);

struct Fixture {
    root: PathBuf,
    repository: PathBuf,
    execution_root: PathBuf,
    sha: String,
}

impl Fixture {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is after Unix epoch")
            .as_nanos();
        let sequence = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "orchestra-runnerd-{}-{nonce}-{sequence}",
            std::process::id()
        ));
        let repository = root.join("repository");
        let execution_root = root.join("attempts");
        fs::create_dir_all(&repository).expect("create fixture repository");
        git(&repository, ["init"]);
        git(&repository, ["config", "user.name", "Orchestra Test"]);
        git(
            &repository,
            ["config", "user.email", "orchestra-test@example.invalid"],
        );
        fs::write(repository.join("tracked.txt"), "tracked\n").expect("write tracked file");
        git(&repository, ["add", "tracked.txt"]);
        git(&repository, ["commit", "-m", "fixture"]);
        let sha = git_text(&repository, ["rev-parse", "HEAD"]);
        Self {
            root,
            repository,
            execution_root,
            sha,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.root.exists() {
            fs::remove_dir_all(&self.root).expect("remove fixture root");
        }
    }
}

struct Runnerd {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Runnerd {
    fn start() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_orchestra-runner"))
            .env_remove("ORCHESTRA_RUNNER_SANDBOX_ACCOUNT")
            .env_remove("ORCHESTRA_RUNNER_SANDBOX_DOMAIN")
            .env_remove("ORCHESTRA_RUNNER_SANDBOX_PASSWORD")
            .env_remove("ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start runnerd");
        let stdin = child.stdin.take().expect("runnerd stdin");
        let stdout = child.stdout.take().expect("runnerd stdout");
        Self {
            child,
            stdin: Some(stdin),
            stdout: BufReader::new(stdout),
        }
    }

    fn request(&mut self, request: Value) -> Value {
        let stdin = self.stdin.as_mut().expect("runnerd stdin remains open");
        serde_json::to_writer(&mut *stdin, &request).expect("write request JSON");
        stdin.write_all(b"\n").expect("write request delimiter");
        stdin.flush().expect("flush request");
        let mut line = String::new();
        self.stdout.read_line(&mut line).expect("read response");
        assert!(!line.is_empty(), "runnerd must return one response");
        serde_json::from_str(&line).expect("parse runnerd response")
    }

    fn stop(mut self) {
        drop(self.stdin.take());
        assert!(self.child.wait().expect("wait runnerd").success());
    }
}

#[test]

fn p1_38_runnerd_owns_worktree_lifecycle_and_fails_closed_without_sandbox() {
    let fixture = Fixture::new();
    let mut runnerd = Runnerd::start();

    let ping = runnerd.request(json!({ "requestId": "ping", "command": "ping" }));
    assert_eq!(ping["ok"], true);
    assert_eq!(ping["result"]["protocolVersion"], "orchestra.runnerd.v1");
    assert_eq!(ping["result"]["nativeSandboxConfigured"], false);
    // ADR-419: agents run through their ACP connectors; runnerd has no current-user mode.
    assert!(ping["result"].get("externalManagedConfigured").is_none());

    let preview_root = fixture.root.join("preview");
    fs::create_dir_all(&preview_root).expect("preview root");
    let private_node = preview_root.join("private-node.exe");
    let entry_point = preview_root.join("server.mjs");
    fs::write(&private_node, []).expect("private node fixture");
    fs::write(&entry_point, "// fixture").expect("preview entry fixture");
    let preview = runnerd.request(json!({
        "requestId": "preview-start",
        "command": "previewStart",
        "attemptId": "preview-attempt",
        "fence": 1,
        "packageRoot": preview_root,
        "privateNodeExecutable": private_node,
        "privateNodeSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "entryPoint": entry_point,
        "port": 43171,
        "environmentProfile": "nodeWebV1"
    }));
    assert_eq!(preview["ok"], false);
    assert_eq!(preview["error"]["code"], "SANDBOX_UNAVAILABLE");

    let allocated = runnerd.request(json!({
        "requestId": "allocate",
        "command": "allocate",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "repository": fixture.repository,
        "executionRoot": fixture.execution_root,
        "baseSha": fixture.sha,
    }));
    assert_eq!(allocated["ok"], true);
    let record = allocated["result"]["record"].clone();
    assert_eq!(record["attemptId"], "protocol-attempt");
    let status = runnerd.request(json!({
        "requestId": "status",
        "command": "status",
        "attemptId": "protocol-attempt",
        "fence": 11,
    }));
    assert_eq!(status["ok"], true);
    assert_eq!(status["result"]["status"], "idle");

    let stale = runnerd.request(json!({
        "requestId": "stale",
        "command": "capture",
        "attemptId": "protocol-attempt",
        "fence": 10,
        "record": record,
    }));
    assert_eq!(stale["ok"], false);
    assert_eq!(stale["error"]["code"], "STALE_FENCE");

    let run = runnerd.request(json!({
        "requestId": "run",
        "command": "run",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "trust": "modelGenerated",
        "program": "cmd.exe",
        "arguments": ["/d", "/c", "exit 0"],
    }));
    assert_eq!(run["ok"], false);
    assert_eq!(
        run["error"]["code"], "SANDBOX_UNAVAILABLE",
        "unexpected run response: {run}"
    );
    assert_eq!(run["error"]["outcomeKnown"], true);

    let retired_trust = runnerd.request(json!({
        "requestId": "external-managed-refused",
        "command": "run",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "trust": "externalManaged",
        "program": "codex.exe",
        "arguments": ["exec", "--json", "implement the task"],
    }));
    assert_eq!(retired_trust["ok"], false);
    assert_eq!(retired_trust["error"]["code"], "INVALID_REQUEST");

    let inherited_secret = runnerd.request(json!({
        "requestId": "environment-denied",
        "command": "run",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "trust": "untrusted",
        "program": "cmd.exe",
        "arguments": ["/d", "/c", "exit 0"],
        "wallClockMs": 1_000,
        "environment": {
            "OPENAI_API_KEY": "must-not-cross-the-boundary"
        }
    }));
    assert_eq!(inherited_secret["ok"], false);
    assert_eq!(inherited_secret["error"]["code"], "INVALID_REQUEST");
    assert!(inherited_secret["error"]["message"]
        .as_str()
        .expect("message")
        .contains("not allowlisted"));

    let sandbox_profile_override = runnerd.request(json!({
        "requestId": "sandbox-profile-override-denied",
        "command": "run",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "trust": "untrusted",
        "program": "cmd.exe",
        "arguments": ["/d", "/c", "exit 0"],
        "wallClockMs": 1_000,
        "environment": {
            "USERPROFILE": "C:\\Users\\interactive-owner",
            "PATH": "C:\\interactive-tools"
        }
    }));
    assert_eq!(sandbox_profile_override["ok"], false);
    assert_eq!(sandbox_profile_override["error"]["code"], "INVALID_REQUEST");

    let mismatched_binding = runnerd.request(json!({
        "requestId": "environment-binding",
        "command": "run",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "trust": "untrusted",
        "program": "cmd.exe",
        "arguments": ["/d", "/c", "exit 0"],
        "wallClockMs": 1_000,
        "environment": {
            "ORCHESTRA_ATTEMPT_ID": "other-attempt"
        }
    }));
    assert_eq!(mismatched_binding["ok"], false);
    assert_eq!(mismatched_binding["error"]["code"], "INVALID_REQUEST");

    let unbounded = runnerd.request(json!({
        "requestId": "unbounded",
        "command": "run",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "trust": "untrusted",
        "program": "cmd.exe",
        "arguments": ["/d", "/c", "exit 0"],
        "wallClockMs": 0
    }));
    assert_eq!(unbounded["ok"], false);
    assert_eq!(unbounded["error"]["code"], "INVALID_REQUEST");

    let attempt_path = PathBuf::from(
        record["path"]
            .as_str()
            .expect("record path is a protocol string"),
    );
    fs::write(attempt_path.join("tracked.txt"), "protocol change\n")
        .expect("modify protocol worktree");
    let captured = runnerd.request(json!({
        "requestId": "capture",
        "command": "capture",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
    }));
    assert_eq!(captured["ok"], true);
    assert_eq!(captured["result"]["capture"]["head"], fixture.sha);
    assert_ne!(captured["result"]["capture"]["diffBase64"], "");

    let cleaned = runnerd.request(json!({
        "requestId": "cleanup",
        "command": "cleanup",
        "attemptId": "protocol-attempt",
        "fence": 11,
        "record": record,
        "discardCaptured": true,
    }));
    assert_eq!(cleaned["ok"], true);
    assert_eq!(cleaned["result"]["cleanup"]["status"], "removed");

    runnerd.stop();
}

fn git<I, S>(repository: &Path, arguments: I)
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let output = Command::new("git")
        .current_dir(repository)
        .args(arguments)
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "git failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn git_text<I, S>(repository: &Path, arguments: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let output = Command::new("git")
        .current_dir(repository)
        .args(arguments)
        .output()
        .expect("run git");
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
