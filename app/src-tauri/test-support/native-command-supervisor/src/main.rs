//! FR-RUNTIME-004/NFR-SEC-001: test-only entry for the exact native command owner.
//! No GUI, installed service, or alternate supervision implementation.

#[path = "../../../src/acp_supervision.rs"]
mod acp_supervision;
// The test entry exercises the exact production inventory without the GUI startup owner.
#[allow(dead_code)]
#[path = "../../../src/installed_codex.rs"]
mod installed_codex;
#[allow(dead_code)]
#[path = "../../../src/installed_muse.rs"]
mod installed_muse;

fn main() {
    let arguments = std::env::args_os().skip(1).collect::<Vec<_>>();
    let exit_code = acp_supervision::command(&arguments).unwrap_or_else(|| {
        eprintln!("TEST_SUPERVISOR_COMMAND_INVALID");
        64
    });
    std::process::exit(exit_code);
}
