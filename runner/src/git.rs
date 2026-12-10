//! Run repository-scoped Git commands with noninteractive settings and selected ambient overrides removed.

use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::{Command, Output};

/// Launch Git in the supplied repository with hooks, external diff and credential helpers disabled.
/// Repository-local configuration still applies except for the explicit overrides; callers validate command outcomes.
pub(crate) fn run<I, S>(repository: &Path, arguments: I) -> io::Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let null_device = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let mut command = Command::new("git");
    command
        .current_dir(repository)
        .arg("-c")
        .arg(format!("core.hooksPath={null_device}"))
        .arg("-c")
        .arg("credential.helper=")
        .arg("-c")
        .arg("core.pager=cat")
        .arg("-c")
        .arg("interactive.singleKey=false")
        .arg("-c")
        .arg("diff.external=")
        .arg("-c")
        .arg("protocol.file.allow=never")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", null_device)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "")
        .env("GIT_SSH_COMMAND", "")
        .env("GIT_PAGER", "cat")
        .env_remove("GIT_CONFIG_SYSTEM")
        .env_remove("GIT_CONFIG_COUNT")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args(arguments);
    command.output()
}
