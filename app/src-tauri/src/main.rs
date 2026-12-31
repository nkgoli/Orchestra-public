//! Route native helper commands before starting the desktop GUI.
//! ACP supervision and dependency installation must also work as headless subprocesses.

// Release and standalone Development desktops are GUI apps, including --debug
// Development bundles. Ordinary Tauri dev keeps its diagnostic console; desktop
// operational diagnostics remain available through the existing bounded logs.
#![cfg_attr(
    any(not(debug_assertions), feature = "development-bundle"),
    windows_subsystem = "windows"
)]

/// Dispatch an explicitly selected helper mode, otherwise run the Tauri application.
fn main() {
    let arguments = std::env::args_os().skip(1).collect::<Vec<_>>();
    if let Some(exit_code) = orchestra_app_lib::gpu_pressure::command(&arguments) {
        std::process::exit(exit_code);
    }
    if let Some(exit_code) = orchestra_app_lib::checkout_idle::command(&arguments) {
        std::process::exit(exit_code);
    }
    if let Some(exit_code) = orchestra_app_lib::development_quit::command(&arguments) {
        std::process::exit(exit_code);
    }
    if let Some(exit_code) = orchestra_app_lib::acp_supervision::command(&arguments) {
        std::process::exit(exit_code);
    }
    if let Some(exit_code) = orchestra_app_lib::runtime_dependency_installer_command(&arguments) {
        std::process::exit(exit_code);
    }
    orchestra_app_lib::run();
}
