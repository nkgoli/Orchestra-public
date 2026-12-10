//! Exercise allowed writes and expected read/network/environment denial inside a separately configured sandbox.

use std::env;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

/// Exit successfully only when every probe observation satisfies the requested boundary.
fn main() -> ExitCode {
    match probe() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

/// Write the admitted output and reject successful access to the forbidden file/address or leaked host secret.
/// Failed access is an observation; the caller must independently establish the sandbox controls.
fn probe() -> Result<(), String> {
    let mut arguments = env::args_os().skip(1);
    let allowed_output = arguments
        .next()
        .map(PathBuf::from)
        .ok_or_else(|| "missing allowed-output path".to_owned())?;
    let denied_input = arguments
        .next()
        .map(PathBuf::from)
        .ok_or_else(|| "missing denied-input path".to_owned())?;
    let denied_network: SocketAddr = arguments
        .next()
        .ok_or_else(|| "missing denied-network address".to_owned())?
        .to_string_lossy()
        .parse()
        .map_err(|error| format!("invalid denied-network address: {error}"))?;
    if arguments.next().is_some() {
        return Err("unexpected probe argument".to_owned());
    }

    fs::write(&allowed_output, b"native-sandbox-proof\n")
        .map_err(|error| format!("allowed worktree write failed: {error}"))?;
    if fs::read(&denied_input).is_ok() {
        return Err(format!(
            "sandbox read a denied host path: {}",
            denied_input.display()
        ));
    }
    if TcpStream::connect_timeout(&denied_network, Duration::from_secs(2)).is_ok() {
        return Err(format!(
            "sandbox reached denied network address {denied_network}"
        ));
    }
    if env::var_os("ORCHESTRA_HOST_SECRET").is_some() {
        return Err("host secret leaked into sandbox environment".to_owned());
    }
    Ok(())
}
