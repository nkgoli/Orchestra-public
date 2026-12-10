//! FR-GIT-006 / ADR-163: publish existing Git objects, never synthesize remote history.
//! The vault callback or native-owned gh credential helper supplies authentication. Source configuration, hooks,
//! remotes and alternates never enter the temporary, native-owned transport repository.
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;
use zeroize::Zeroizing;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const MAX_HISTORY_BYTES: u64 = 256 * 1024 * 1024;
const MAX_OBJECT_FILES: usize = 100_000;
const MAX_OUTPUT_BYTES: u64 = 64 * 1024;
const OPERATION_DEADLINE: Duration = Duration::from_secs(150);
const INVALID: &str = "GITHUB_PUBLICATION_REQUEST_INVALID";
const UNAVAILABLE: &str = "GITHUB_PUBLICATION_UNAVAILABLE";

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GitHubPublishAction {
    Publish,
    Observe,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitHubPublishRequest {
    pub action: GitHubPublishAction,
    pub operation_id: String,
    pub project_id: String,
    pub work_item_id: String,
    pub attempt_id: String,
    pub fence: u64,
    pub repository_id: String,
    pub repository_generation: u64,
    pub repository_path: String,
    pub commit_sha: String,
    pub branch: String,
    #[serde(deserialize_with = "required_remote_commit")]
    pub expected_remote_commit: Option<String>,
    pub expected_default_branch: String,
}

/// The caller must re-read GitHub repository metadata and require its current
/// default branch to equal expected_default_branch inside the same vault callback.
pub fn publish(
    owner: &str,
    name: &str,
    secret: &str,
    input: &GitHubPublishRequest,
) -> Result<Value, &'static str> {
    validate(owner, name, input)?;
    let deadline = Instant::now() + OPERATION_DEADLINE;
    let source = canonical_directory(Path::new(&input.repository_path))?;
    if source.file_name().and_then(|value| value.to_str()) != Some("repository.git") {
        return Err(INVALID);
    }
    let scratch = TransportRepository::create(input.commit_sha.len())?;
    if input.action == GitHubPublishAction::Publish {
        copy_objects(&source.join("objects"), &scratch.path.join("objects"))?;
    }
    let executable = git_executable()?;
    let mut runner = NativeGit {
        executable,
        directory: scratch.path.clone(),
        deadline,
        cli: None,
    };
    execute(&mut runner, owner, name, secret, input)
}

/// Reuse gh's own helper pipe; Orchestra never reads the helper's token response.
pub(crate) fn publish_cli(
    owner: &str,
    name: &str,
    cli: &mut crate::github_cli::NativeCli,
    account: &crate::github_cli::Account,
    input: &GitHubPublishRequest,
) -> Result<Value, &'static str> {
    validate(owner, name, input)?;
    let source = canonical_directory(Path::new(&input.repository_path))?;
    if source.file_name().and_then(|value| value.to_str()) != Some("repository.git") {
        return Err(INVALID);
    }
    let scratch = TransportRepository::create(input.commit_sha.len())?;
    if input.action == GitHubPublishAction::Publish {
        copy_objects(&source.join("objects"), &scratch.path.join("objects"))?;
    }
    let mut runner = NativeGit {
        executable: git_executable()?,
        directory: scratch.path.clone(),
        deadline: Instant::now() + OPERATION_DEADLINE,
        cli: Some((cli, account)),
    };
    // A non-secret marker retains the existing checked publication algorithm;
    // the runner selects the CLI helper, never a synthetic authorization header.
    execute(&mut runner, owner, name, "", input)
}

#[derive(Debug)]
struct GitOutput {
    success: bool,
    stdout: String,
}
trait GitRunner {
    fn run(
        &mut self,
        arguments: &[String],
        secret: Option<&str>,
        url: &str,
    ) -> Result<GitOutput, &'static str>;
}

fn execute(
    runner: &mut impl GitRunner,
    owner: &str,
    name: &str,
    secret: &str,
    input: &GitHubPublishRequest,
) -> Result<Value, &'static str> {
    let url = format!("https://github.com/{owner}/{name}.git");
    let target = format!("refs/heads/{}", input.branch);
    let observed = runner.run(
        &strings(&["ls-remote", "--symref", "--", &url, "HEAD", &target]),
        Some(secret),
        &url,
    )?;
    if !observed.success {
        return Err("GITHUB_PUBLICATION_OBSERVATION_UNAVAILABLE");
    }
    let actual = remote_head(&observed.stdout, &target, &input.expected_default_branch)?;
    if actual.as_deref() == Some(&input.commit_sha) {
        return Ok(receipt(input, "alreadyApplied", actual, None));
    }
    if actual != input.expected_remote_commit {
        return Ok(receipt(
            input,
            "conflict",
            actual,
            Some("GITHUB_REMOTE_REF_CONFLICT"),
        ));
    }
    if input.action == GitHubPublishAction::Observe {
        return Ok(receipt(input, "notApplied", actual, None));
    }

    let commit = runner.run(&strings(&["cat-file", "-t", &input.commit_sha]), None, &url)?;
    if !commit.success || commit.stdout.trim() != "commit" {
        return Err("GITHUB_PUBLICATION_COMMIT_UNAVAILABLE");
    }
    if let Some(expected) = &input.expected_remote_commit {
        // The explicit lease is a CAS, not permission to replace divergent history.
        // Its expected object must already belong to the sealed source history.
        let ancestor = runner.run(
            &strings(&["merge-base", "--is-ancestor", expected, &input.commit_sha]),
            None,
            &url,
        )?;
        if !ancestor.success {
            return Ok(receipt(
                input,
                "conflict",
                actual,
                Some("GITHUB_NON_FAST_FORWARD_FORBIDDEN"),
            ));
        }
    }
    let lease = format!(
        "--force-with-lease={target}:{}",
        input.expected_remote_commit.as_deref().unwrap_or("")
    );
    let refspec = format!("{}:{target}", input.commit_sha);
    let result = runner.run(
        &strings(&[
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--no-signed",
            "--recurse-submodules=no",
            &lease,
            "--",
            &url,
            &refspec,
        ]),
        Some(secret),
        &url,
    );
    match result {
        Ok(result) if result.success => Ok(receipt(
            input,
            "applied",
            Some(input.commit_sha.clone()),
            None,
        )),
        // A nonzero transport result is not proof that the remote did not commit.
        // Only a separately authorized observation can make retry eligible.
        _ => Ok(receipt(
            input,
            "unknown",
            actual,
            Some("GITHUB_PUBLICATION_OUTCOME_UNKNOWN"),
        )),
    }
}

fn receipt(
    input: &GitHubPublishRequest,
    status: &str,
    actual: Option<String>,
    reason: Option<&str>,
) -> Value {
    let mut result = json!({ "status": status, "operationId": input.operation_id, "commitSha": input.commit_sha,
        "branch": input.branch, "actualRemoteCommit": actual });
    if let Some(reason) = reason {
        result["reasonCode"] = json!(reason);
    }
    result
}

fn remote_head(
    output: &str,
    target: &str,
    expected_default: &str,
) -> Result<Option<String>, &'static str> {
    let mut actual = None;
    let mut saw_target = false;
    let mut saw_head = false;
    let mut saw_symbolic = false;
    for line in output.lines() {
        let (left, right) = line
            .split_once('\t')
            .ok_or("GITHUB_PUBLICATION_OBSERVATION_INVALID")?;
        if right == "HEAD" && left.starts_with("ref: ") {
            if saw_symbolic
                || left != format!("ref: refs/heads/{expected_default}")
                || left == format!("ref: {target}")
            {
                return Err("GITHUB_DEFAULT_BRANCH_CHANGED");
            }
            saw_symbolic = true;
        } else if right == "HEAD" {
            if saw_head || !oid(left) {
                return Err("GITHUB_PUBLICATION_OBSERVATION_INVALID");
            }
            saw_head = true;
        } else if right == target {
            if saw_target || !oid(left) {
                return Err("GITHUB_PUBLICATION_OBSERVATION_INVALID");
            }
            saw_target = true;
            actual = Some(left.to_owned());
        } else {
            return Err("GITHUB_PUBLICATION_OBSERVATION_INVALID");
        }
    }
    // An empty repository has no advertised HEAD; its default was verified through
    // the native GitHub metadata request. A populated HEAD must be symbolic.
    if saw_head && !saw_symbolic {
        return Err("GITHUB_PUBLICATION_OBSERVATION_INVALID");
    }
    Ok(actual)
}

fn validate(owner: &str, name: &str, input: &GitHubPublishRequest) -> Result<(), &'static str> {
    if owner.is_empty()
        || owner.len() > 39
        || !owner.as_bytes()[0].is_ascii_alphanumeric()
        || !owner.as_bytes()[owner.len() - 1].is_ascii_alphanumeric()
        || !owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        || name.is_empty()
        || name.len() > 100
        || [".", ".."].contains(&name)
        || name.to_ascii_lowercase().ends_with(".git")
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(INVALID);
    }
    for id in [
        &input.project_id,
        &input.work_item_id,
        &input.attempt_id,
        &input.repository_id,
    ] {
        identifier(id, 512)?;
    }
    identifier(&input.operation_id, 128)?;
    if input.operation_id.contains('/')
        || input.fence == 0
        || input.repository_generation == 0
        || input.fence > 9_007_199_254_740_991
        || input.repository_generation > 9_007_199_254_740_991
        || !oid(&input.commit_sha)
        || input
            .expected_remote_commit
            .as_deref()
            .is_some_and(|value| !oid(value) || value.len() != input.commit_sha.len())
    {
        return Err(INVALID);
    }
    branch(&input.branch)?;
    branch(&input.expected_default_branch)?;
    if ["main", "master", &input.expected_default_branch]
        .iter()
        .any(|value| input.branch.eq_ignore_ascii_case(value))
    {
        return Err("GITHUB_PROTECTED_BRANCH");
    }
    if input.repository_path.len() > 4_096
        || input.repository_path.chars().any(char::is_control)
        || !Path::new(&input.repository_path).is_absolute()
    {
        return Err(INVALID);
    }
    Ok(())
}

fn identifier(value: &str, limit: usize) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > limit
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:@/-".contains(&byte))
    {
        return Err(INVALID);
    }
    Ok(())
}

fn branch(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > 200
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
        || value.contains("..")
        || value.starts_with("refs/")
        || value.contains("//")
        || value.ends_with('/')
        || value.ends_with('.')
        || value
            .split('/')
            .any(|part| part.starts_with('.') || part.ends_with(".lock"))
    {
        return Err(INVALID);
    }
    Ok(())
}

fn oid(value: &str) -> bool {
    [40, 64].contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn required_remote_commit<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(deserializer)
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

struct TransportRepository {
    path: PathBuf,
}
impl TransportRepository {
    fn create(oid_length: usize) -> Result<Self, &'static str> {
        let parent = canonical_directory(&std::env::temp_dir())?;
        let path = parent.join(format!(
            "orchestra-github-publish-{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir(&path).map_err(|_| UNAVAILABLE)?;
        let result = Self { path };
        for directory in ["objects", "objects/pack", "refs", "refs/heads"] {
            fs::create_dir(result.path.join(directory)).map_err(|_| UNAVAILABLE)?;
        }
        fs::write(result.path.join("HEAD"), b"ref: refs/heads/transport\n")
            .map_err(|_| UNAVAILABLE)?;
        let config = if oid_length == 64 {
            "[core]\nrepositoryformatversion=1\nbare=true\n[extensions]\nobjectformat=sha256\n"
        } else {
            "[core]\nrepositoryformatversion=0\nbare=true\n"
        };
        fs::write(result.path.join("config"), config).map_err(|_| UNAVAILABLE)?;
        Ok(result)
    }
}
impl Drop for TransportRepository {
    fn drop(&mut self) {
        // A create-new UUID directory owned by this operation, never the source.
        if self.path.file_name().is_some_and(|value| {
            value
                .to_string_lossy()
                .starts_with("orchestra-github-publish-")
        }) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn copy_objects(source: &Path, destination: &Path) -> Result<(), &'static str> {
    canonical_directory(source)?;
    let mut bytes = 0;
    let mut count = 0;
    for entry in fs::read_dir(source).map_err(|_| UNAVAILABLE)? {
        let entry = entry.map_err(|_| UNAVAILABLE)?;
        let name = entry.file_name().into_string().map_err(|_| INVALID)?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(|_| INVALID)?;
        if linked(&metadata) || !metadata.is_dir() {
            return Err("GITHUB_PUBLICATION_OBJECT_STORE_INVALID");
        }
        if name == "info" {
            if entry.path().join("alternates").exists()
                || entry.path().join("http-alternates").exists()
            {
                return Err("GITHUB_PUBLICATION_OBJECT_STORE_INVALID");
            }
            continue;
        }
        let pack = name == "pack";
        if !(pack
            || (name.len() == 2
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())))
        {
            return Err("GITHUB_PUBLICATION_OBJECT_STORE_INVALID");
        }
        let target = destination.join(&name);
        if !pack {
            fs::create_dir(&target).map_err(|_| UNAVAILABLE)?;
        }
        for object in fs::read_dir(entry.path()).map_err(|_| UNAVAILABLE)? {
            let object = object.map_err(|_| UNAVAILABLE)?;
            let filename = object.file_name().into_string().map_err(|_| INVALID)?;
            let metadata = fs::symlink_metadata(object.path()).map_err(|_| INVALID)?;
            if linked(&metadata) || !metadata.is_file() {
                return Err("GITHUB_PUBLICATION_OBJECT_STORE_INVALID");
            }
            let admitted = if pack {
                filename
                    .strip_prefix("pack-")
                    .and_then(|value| value.rsplit_once('.'))
                    .is_some_and(|(hash, extension)| {
                        oid(hash) && ["pack", "idx", "rev", "bitmap"].contains(&extension)
                    })
            } else {
                [38, 62].contains(&filename.len())
                    && filename
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            };
            if !admitted {
                return Err("GITHUB_PUBLICATION_OBJECT_STORE_INVALID");
            }
            bytes += metadata.len();
            count += 1;
            if bytes > MAX_HISTORY_BYTES || count > MAX_OBJECT_FILES {
                return Err("GITHUB_PUBLICATION_HISTORY_LIMIT");
            }
            if fs::copy(object.path(), target.join(filename)).map_err(|_| UNAVAILABLE)?
                != metadata.len()
            {
                return Err("GITHUB_PUBLICATION_OBJECT_STORE_CHANGED");
            }
        }
    }
    Ok(())
}

fn canonical_directory(path: &Path) -> Result<PathBuf, &'static str> {
    if !path.is_absolute() {
        return Err(INVALID);
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        #[cfg(windows)]
        if let Component::Prefix(prefix) = component {
            if !matches!(
                prefix.kind(),
                std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
            ) {
                return Err(INVALID);
            }
        }
        if matches!(component, Component::ParentDir | Component::CurDir) {
            return Err(INVALID);
        }
        current.push(component.as_os_str());
        if current.has_root() && !matches!(component, Component::RootDir | Component::Prefix(_)) {
            let metadata = fs::symlink_metadata(&current).map_err(|_| UNAVAILABLE)?;
            if linked(&metadata) || !metadata.is_dir() {
                return Err(INVALID);
            }
        }
    }
    fs::canonicalize(path).map_err(|_| UNAVAILABLE)
}

fn linked(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn git_executable() -> Result<PathBuf, &'static str> {
    #[cfg(windows)]
    {
        // Native installation location only: neither an agent PATH nor a request
        // can select the program that will receive the protected credential.
        for name in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(name) {
                let candidate = PathBuf::from(root).join("Git/cmd/git.exe");
                if let Ok(metadata) = fs::symlink_metadata(&candidate) {
                    if metadata.is_file() && !linked(&metadata) {
                        return fs::canonicalize(candidate).map_err(|_| UNAVAILABLE);
                    }
                }
            }
        }
        Err(UNAVAILABLE)
    }
    #[cfg(not(windows))]
    {
        Err(UNAVAILABLE)
    }
}

struct NativeGit<'a> {
    executable: PathBuf,
    directory: PathBuf,
    deadline: Instant,
    cli: Option<(
        &'a mut crate::github_cli::NativeCli,
        &'a crate::github_cli::Account,
    )>,
}
impl GitRunner for NativeGit<'_> {
    fn run(
        &mut self,
        arguments: &[String],
        secret: Option<&str>,
        url: &str,
    ) -> Result<GitOutput, &'static str> {
        if Instant::now() >= self.deadline {
            return Err("GITHUB_PUBLICATION_TIMEOUT");
        }
        if secret.is_some() {
            if let Some((cli, account)) = &mut self.cli {
                crate::github_cli::check_account(*cli, account)?;
            }
        }
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .current_dir(&self.directory)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        #[cfg(windows)]
        {
            let installation = self
                .executable
                .parent()
                .and_then(Path::parent)
                .ok_or(UNAVAILABLE)?;
            command.env(
                "GIT_EXEC_PATH",
                installation.join("mingw64/libexec/git-core"),
            );
            let mut entries = vec![
                installation.join("cmd"),
                installation.join("mingw64/bin"),
                installation.join("usr/bin"),
            ];
            if let Some(system) = std::env::var_os("SystemRoot") {
                entries.push(PathBuf::from(system).join("System32"));
            }
            command.env(
                "PATH",
                std::env::join_paths(entries).map_err(|_| UNAVAILABLE)?,
            );
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", null_device())
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "")
            .env("GIT_SSH_COMMAND", "")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_PAGER", "")
            .env("HOME", &self.directory)
            .env("XDG_CONFIG_HOME", &self.directory);
        command.arg("--no-replace-objects");
        for setting in [
            format!("core.hooksPath={}", null_device()),
            "credential.helper=".into(),
            "core.fsmonitor=false".into(),
            "protocol.allow=never".into(),
            "protocol.https.allow=always".into(),
            "http.sslVerify=true".into(),
            "http.followRedirects=false".into(),
            "http.proxy=".into(),
            "http.extraHeader=".into(),
            "http.cookieFile=".into(),
            "http.saveCookies=false".into(),
            "http.lowSpeedLimit=1".into(),
            "http.lowSpeedTime=20".into(),
            "push.followTags=false".into(),
            "push.gpgSign=false".into(),
            "core.longpaths=true".into(),
            "gc.auto=0".into(),
            "maintenance.auto=false".into(),
        ] {
            command.args(["-c", &setting]);
        }
        if secret.is_some() && self.cli.is_some() {
            let (cli, account) = self.cli.as_ref().ok_or(UNAVAILABLE)?;
            crate::github_cli::cli_environment(&mut command);
            let helper = cli_helper(&cli.executable)?;
            command.args([
                "-c",
                &format!("credential.{url}.helper={helper}"),
                "-c",
                &format!("credential.{url}.username={}", account.login),
            ]);
        } else if let Some(secret) = secret {
            let credential = Zeroizing::new(format!("x-access-token:{secret}"));
            let authorization = Zeroizing::new(format!(
                "AUTHORIZATION: basic {}",
                BASE64.encode(credential.as_bytes())
            ));
            // Git reads this scoped header from the native child environment;
            // neither a command line nor any persisted configuration contains it.
            command
                .env("GIT_CONFIG_COUNT", "1")
                .env("GIT_CONFIG_KEY_0", format!("http.{url}.extraHeader"))
                .env("GIT_CONFIG_VALUE_0", authorization.as_str());
        }
        command.args(arguments);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let mut child = command.spawn().map_err(|_| UNAVAILABLE)?;
        drop(command);
        let stdout = child.stdout.take().ok_or(UNAVAILABLE)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let reader = thread::Builder::new()
            .name("orchestra-github-git-result".into())
            .spawn(move || {
                let mut bytes = Zeroizing::new(Vec::new());
                let result = stdout
                    .take(MAX_OUTPUT_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| UNAVAILABLE)
                    .and_then(|_| {
                        if bytes.len() as u64 > MAX_OUTPUT_BYTES {
                            return Err("GITHUB_PUBLICATION_RESULT_LIMIT");
                        }
                        String::from_utf8(bytes.to_vec())
                            .map_err(|_| "GITHUB_PUBLICATION_RESULT_INVALID")
                    });
                let _ = sender.send(result);
            });
        if reader.is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(UNAVAILABLE);
        }
        let outcome = (|| {
            let stdout = receiver
                .recv_timeout(self.deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| "GITHUB_PUBLICATION_TIMEOUT")??;
            loop {
                if let Some(status) = child.try_wait().map_err(|_| UNAVAILABLE)? {
                    return Ok(GitOutput {
                        success: status.success(),
                        stdout,
                    });
                }
                if Instant::now() >= self.deadline {
                    return Err("GITHUB_PUBLICATION_TIMEOUT");
                }
                thread::sleep(Duration::from_millis(10));
            }
        })();
        if outcome.is_err() {
            let _ = child.kill();
        }
        let _ = child.wait();
        if secret.is_some() {
            if let Some((cli, account)) = &mut self.cli {
                // A post-write drift/error is consumed by execute as an unknown
                // publication outcome. Neither transport failure nor drift retries.
                crate::github_cli::check_account(*cli, account)?;
            }
        }
        outcome
    }
}

fn cli_helper(executable: &Path) -> Result<String, &'static str> {
    // Git's credential-helper protocol necessarily invokes a helper command.
    // Only this fixed native-owned executable and literal subcommand participate;
    // no repository, branch, task argument or credential is interpolated here.
    let path = executable.to_str().ok_or(UNAVAILABLE)?.replace('\\', "/");
    let path = path.strip_prefix("//?/").unwrap_or(&path);
    if !executable.is_absolute()
        || path
            .chars()
            .any(|value| value.is_control() || "'\"`$;&|<>!{}[]".contains(value))
    {
        return Err(UNAVAILABLE);
    }
    Ok(format!("!\"{path}\" auth git-credential"))
}

fn null_device() -> &'static str {
    if cfg!(windows) {
        "NUL"
    } else {
        "/dev/null"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    struct FakeGit {
        results: VecDeque<Result<GitOutput, &'static str>>,
        calls: Vec<(Vec<String>, bool)>,
    }
    impl GitRunner for FakeGit {
        fn run(
            &mut self,
            arguments: &[String],
            secret: Option<&str>,
            _: &str,
        ) -> Result<GitOutput, &'static str> {
            self.calls.push((arguments.to_vec(), secret.is_some()));
            self.results
                .pop_front()
                .expect("exact native operation script")
        }
    }

    fn input() -> GitHubPublishRequest {
        GitHubPublishRequest {
            action: GitHubPublishAction::Publish,
            operation_id: "publish:one".into(),
            project_id: "project".into(),
            work_item_id: "task".into(),
            attempt_id: "attempt".into(),
            fence: 1,
            repository_id: "repository".into(),
            repository_generation: 1,
            repository_path: std::env::temp_dir()
                .join("repository.git")
                .to_string_lossy()
                .into_owned(),
            commit_sha: "b".repeat(40),
            branch: "feature/review".into(),
            expected_remote_commit: Some("a".repeat(40)),
            expected_default_branch: "main".into(),
        }
    }

    fn output(success: bool, stdout: String) -> Result<GitOutput, &'static str> {
        Ok(GitOutput { success, stdout })
    }

    fn observed(actual: Option<&str>) -> String {
        format!(
            "ref: refs/heads/main\tHEAD\n{}\tHEAD\n{}",
            "a".repeat(40),
            actual
                .map(|value| format!("{value}\trefs/heads/feature/review\n"))
                .unwrap_or_default()
        )
    }

    #[test]

    fn fr_git_006_publication_transfers_exact_history_with_remote_cas_and_no_other_refs() {
        let request = input();
        let mut git = FakeGit {
            results: VecDeque::from([
                output(true, observed(Some(&"a".repeat(40)))),
                output(true, "commit\n".into()),
                output(true, String::new()),
                output(true, String::new()),
            ]),
            calls: vec![],
        };
        let receipt = execute(
            &mut git,
            "owner",
            "repository",
            "native-only-test-value",
            &request,
        )
        .unwrap();
        assert_eq!(receipt["status"], "applied");
        assert_eq!(git.calls.len(), 4);
        assert_eq!(
            git.calls[2].0,
            strings(&[
                "merge-base",
                "--is-ancestor",
                &"a".repeat(40),
                &"b".repeat(40)
            ])
        );
        assert_eq!(
            git.calls[3].0.last().unwrap(),
            &format!("{}:refs/heads/feature/review", "b".repeat(40))
        );
        assert!(git.calls[3].0.contains(&format!(
            "--force-with-lease=refs/heads/feature/review:{}",
            "a".repeat(40)
        )));
        assert!(git.calls.iter().all(|(arguments, _)| !arguments
            .iter()
            .any(|argument| argument.contains("native-only-test-value")
                || ["--force", "--mirror", "--tags", "--all"].contains(&argument.as_str()))));
        assert_eq!(
            git.calls
                .iter()
                .map(|(_, secret)| *secret)
                .collect::<Vec<_>>(),
            [true, false, false, true]
        );
    }
    #[test]

    fn fr_git_006_observation_conflict_divergence_and_uncertainty_never_retry_push() {
        for (actual, status) in [
            (Some("b".repeat(40)), "alreadyApplied"),
            (Some("c".repeat(40)), "conflict"),
            (None, "conflict"),
        ] {
            let mut git = FakeGit {
                results: VecDeque::from([output(true, observed(actual.as_deref()))]),
                calls: vec![],
            };
            assert_eq!(
                execute(
                    &mut git,
                    "owner",
                    "repository",
                    "native-only-test-value",
                    &input()
                )
                .unwrap()["status"],
                status
            );
            assert_eq!(git.calls.len(), 1);
        }
        let mut request = input();
        request.action = GitHubPublishAction::Observe;
        let mut git = FakeGit {
            results: VecDeque::from([output(true, observed(Some(&"a".repeat(40))))]),
            calls: vec![],
        };
        assert_eq!(
            execute(
                &mut git,
                "owner",
                "repository",
                "native-only-test-value",
                &request
            )
            .unwrap()["status"],
            "notApplied"
        );
        assert_eq!(git.calls.len(), 1);
        for last in [
            output(false, String::new()),
            Err("GITHUB_PUBLICATION_TIMEOUT"),
        ] {
            let mut git = FakeGit {
                results: VecDeque::from([
                    output(true, observed(Some(&"a".repeat(40)))),
                    output(true, "commit\n".into()),
                    output(true, String::new()),
                    last,
                ]),
                calls: vec![],
            };
            assert_eq!(
                execute(
                    &mut git,
                    "owner",
                    "repository",
                    "native-only-test-value",
                    &input()
                )
                .unwrap()["status"],
                "unknown"
            );
            assert_eq!(git.calls.len(), 4);
        }
        let mut git = FakeGit {
            results: VecDeque::from([
                output(true, observed(Some(&"a".repeat(40)))),
                output(true, "commit\n".into()),
                output(false, String::new()),
            ]),
            calls: vec![],
        };
        assert_eq!(
            execute(
                &mut git,
                "owner",
                "repository",
                "native-only-test-value",
                &input()
            )
            .unwrap()["reasonCode"],
            "GITHUB_NON_FAST_FORWARD_FORBIDDEN"
        );
        assert_eq!(git.calls.len(), 3);
    }
    #[test]

    fn fr_git_006_native_input_and_remote_ref_parsing_are_closed() {
        #[cfg(windows)]
        {
            assert_eq!(
                cli_helper(Path::new("C:/Program Files/GitHub CLI/gh.exe")).unwrap(),
                "!\"C:/Program Files/GitHub CLI/gh.exe\" auth git-credential"
            );
            assert!(cli_helper(Path::new("C:/Program Files (x86)/GitHub CLI/gh.exe")).is_ok());
            for path in [
                "task/gh.exe",
                "C:/untrusted;command/gh.exe",
                "C:/untrusted$command/gh.exe",
                "C:/untrusted\"command/gh.exe",
            ] {
                assert!(cli_helper(Path::new(path)).is_err());
            }
        }
        for invalid in [
            "main",
            "master",
            "-all",
            "refs/heads/main",
            "feature/../other",
            "feature//other",
            "feature.lock/x",
            "branch:other",
            "feature/@{x}",
        ] {
            let mut request = input();
            request.branch = invalid.into();
            assert!(
                validate("owner", "repository", &request).is_err(),
                "{invalid}"
            );
        }
        let request = input();
        assert!(validate("owner", "repository", &request).is_ok());
        assert!(remote_head(
            "ref: refs/heads/changed\tHEAD\n",
            "refs/heads/feature/review",
            "main"
        )
        .is_err());
        assert!(remote_head("untrusted output", "refs/heads/feature/review", "main").is_err());
        assert!(remote_head(
            &format!("{}\tHEAD\n", "a".repeat(40)),
            "refs/heads/feature/review",
            "main"
        )
        .is_err());
        let mut json = json!({"action":"observe","operationId":"one","projectId":"project","workItemId":"task","attemptId":"attempt",
            "fence":1,"repositoryId":"repository","repositoryGeneration":1,"repositoryPath":input().repository_path,
            "commitSha":"b".repeat(40),"branch":"feature/review","expectedDefaultBranch":"main"});
        assert!(serde_json::from_value::<GitHubPublishRequest>(json.clone()).is_err());
        json["expectedRemoteCommit"] = Value::Null;
        assert!(serde_json::from_value::<GitHubPublishRequest>(json).is_ok());
    }
    #[test]
    #[cfg(windows)]
    fn fr_git_006_real_git_copies_existing_objects_but_not_source_configuration() {
        let source = TransportRepository::create(40).unwrap();
        let executable = git_executable().unwrap();
        let mut git = NativeGit {
            executable: executable.clone(),
            directory: source.path.clone(),
            deadline: Instant::now() + Duration::from_secs(30),
            cli: None,
        };
        let tree = git.run(&strings(&["mktree"]), None, "").unwrap();
        assert!(tree.success);
        let first = git
            .run(
                &strings(&[
                    "-c",
                    "user.name=Orchestra Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "commit-tree",
                    tree.stdout.trim(),
                    "-m",
                    "sealed parent",
                ]),
                None,
                "",
            )
            .unwrap();
        assert!(first.success);
        let second = git
            .run(
                &strings(&[
                    "-c",
                    "user.name=Orchestra Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "commit-tree",
                    tree.stdout.trim(),
                    "-p",
                    first.stdout.trim(),
                    "-m",
                    "sealed child",
                ]),
                None,
                "",
            )
            .unwrap();
        assert!(second.success);
        let source_config = "[core]\nrepositoryformatversion=0\nbare=true\nhooksPath=untrusted-hook\n[credential]\nhelper=untrusted-helper\n[url \"https://untrusted.invalid/\"]\ninsteadOf=https://github.com/\n";
        fs::write(source.path.join("config"), source_config).unwrap();
        let target = TransportRepository::create(40).unwrap();
        copy_objects(&source.path.join("objects"), &target.path.join("objects")).unwrap();
        assert!(!fs::read_to_string(target.path.join("config"))
            .unwrap()
            .contains("untrusted"));
        assert_eq!(
            fs::read_to_string(source.path.join("config")).unwrap(),
            source_config
        );
        let mut git = NativeGit {
            executable,
            directory: target.path.clone(),
            deadline: Instant::now() + Duration::from_secs(30),
            cli: None,
        };
        assert_eq!(
            git.run(
                &strings(&["cat-file", "-t", second.stdout.trim()]),
                None,
                ""
            )
            .unwrap()
            .stdout
            .trim(),
            "commit"
        );
        assert!(
            git.run(
                &strings(&[
                    "merge-base",
                    "--is-ancestor",
                    first.stdout.trim(),
                    second.stdout.trim()
                ]),
                None,
                ""
            )
            .unwrap()
            .success
        );
        let url = "https://github.com/owner/repository.git";
        let header = git
            .run(
                &strings(&[
                    "config",
                    "--get-urlmatch",
                    "http.extraHeader",
                    &format!("{url}/info/refs"),
                ]),
                Some("native-only-test-value"),
                url,
            )
            .unwrap();
        assert!(header.success);
        assert_eq!(
            header.stdout.trim(),
            format!(
                "AUTHORIZATION: basic {}",
                BASE64.encode(["x-access-token", "native-only-test-value"].join(":"))
            )
        );
        let unrelated = git
            .run(
                &strings(&[
                    "config",
                    "--get-urlmatch",
                    "http.extraHeader",
                    "https://untrusted.invalid/",
                ]),
                Some("native-only-test-value"),
                url,
            )
            .unwrap();
        assert!(unrelated.stdout.trim().is_empty());
        fs::create_dir(source.path.join("objects/info")).unwrap();
        fs::write(
            source.path.join("objects/info/alternates"),
            b"untrusted-path",
        )
        .unwrap();
        let blocked = TransportRepository::create(40).unwrap();
        assert!(copy_objects(&source.path.join("objects"), &blocked.path.join("objects")).is_err());
    }
}
