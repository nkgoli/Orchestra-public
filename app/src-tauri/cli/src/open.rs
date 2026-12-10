//! `orchestra open`: start the desktop app found beside this command and wait until its service answers (ADR-376 §2).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::error::CliError;
use crate::render;
use crate::service::Service;

/// First launch may install agent tools before the service starts (ADR-329).
const START_WAIT: Duration = Duration::from_secs(120);
const CHECK_EVERY: Duration = Duration::from_millis(500);

#[cfg(windows)]
const DESKTOP_EXECUTABLE: &str = "orchestra-app.exe";
#[cfg(not(windows))]
const DESKTOP_EXECUTABLE: &str = "orchestra-app";

pub fn run(as_json: bool) -> Result<(), CliError> {
    if Service::connect().is_ok() {
        report(as_json, false, "Orchestra is already running.");
        return Ok(());
    }
    let app = desktop_app().ok_or_else(|| {
        CliError::NotRunning(
            "Orchestra is not running, and its app is not next to this command. Start Orchestra from the Start menu."
                .to_owned(),
        )
    })?;
    start(&app).map_err(|_| CliError::Failed("Could not start the Orchestra app.".to_owned()))?;
    if !as_json {
        render::note("Starting Orchestra…");
    }
    let started = Instant::now();
    loop {
        std::thread::sleep(CHECK_EVERY);
        if Service::connect().is_ok() {
            report(as_json, true, "Orchestra is running.");
            return Ok(());
        }
        if started.elapsed() >= START_WAIT {
            return Err(CliError::NotRunning(
                "Orchestra started but its service did not answer within two minutes. Check the app window.".to_owned(),
            ));
        }
    }
}

fn report(as_json: bool, started: bool, message: &str) {
    if as_json {
        render::json(&json!({ "running": true, "started": started }));
    } else {
        render::out(message);
    }
}

/// The desktop app installed beside this command.
fn desktop_app() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let candidate = executable.parent()?.join(DESKTOP_EXECUTABLE);
    candidate.is_file().then_some(candidate)
}

/// Start the app on its own, so it outlives this command and a Ctrl+C here never reaches it.
#[allow(clippy::zombie_processes)] // The app is meant to outlive the command; it is never waited for.
fn start(app: &Path) -> std::io::Result<()> {
    let mut command = Command::new(app);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command.spawn().map(drop)
}
