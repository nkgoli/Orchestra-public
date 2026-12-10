//! ADR-376: `orchestra`, the terminal command for the person who runs Orchestra. It reaches the running app's local service
//! through the shell's validated rendezvous record and the authenticated handshake, then calls the routes the app calls, as the
//! local human. Readable output by default, `--json` for scripts.

mod args;
mod chat;
mod commands;
mod error;
mod http;
mod open;
mod project;
mod render;
mod service;
mod sse;

use std::process::ExitCode;

fn main() -> ExitCode {
    match args::parse(std::env::args_os().skip(1)) {
        Ok(invocation) => {
            let as_json = invocation.json;
            match commands::run(invocation) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => error::report(&error, as_json),
            }
        }
        Err(error) => error::report(&error, false),
    }
}
