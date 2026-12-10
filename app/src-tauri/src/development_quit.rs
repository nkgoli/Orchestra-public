//! Explicit Development-shell quit requests for the rebuild launcher. The existing
//! single-instance transport delivers the request; the addressed shell exits through
//! Tauri cleanup, leaving the independent sidecar and its work running.

use std::ffi::OsString;

const QUIT_FLAG: &str = "--quit-for-rebuild";

/// Recognize only a complete, PID-addressed quit command. A malformed command must
/// not accidentally launch or focus a window, and cannot select a different process.
fn target(arguments: &[OsString]) -> Result<Option<u32>, ()> {
    if !arguments.iter().any(|argument| argument == QUIT_FLAG) {
        return Ok(None);
    }
    if arguments.len() != 2 || arguments[0] != QUIT_FLAG {
        return Err(());
    }
    let pid = arguments[1].to_str().ok_or(())?;
    if pid.is_empty() || !pid.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(());
    }
    let pid = pid.parse::<u32>().map_err(|_| ())?;
    if pid == 0 {
        return Err(());
    }
    Ok(Some(pid))
}

/// Handle the secondary process before native brokers or a renderer are started.
/// If no shell remains, the helper exits quietly. The launcher independently waits
/// for its original process handle, so helper success alone is never proof of exit.
pub fn command(arguments: &[OsString]) -> Option<i32> {
    match target(arguments) {
        Ok(None) => return None,
        Err(()) => return Some(2),
        Ok(Some(_)) if !cfg!(feature = "development-bundle") => return Some(2),
        Ok(Some(_)) => {}
    }
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|_, _, _| {}))
        .setup(|app| {
            app.handle().exit(0);
            Ok(())
        })
        .run(tauri::generate_context!());
    Some(if result.is_ok() { 0 } else { 1 })
}

/// Consume a quit invocation instead of treating it as ordinary window activation.
/// Only a Development build with the exact requested PID takes the quit action.
pub fn secondary_action(argv: &[String], process_id: u32) -> Option<bool> {
    let arguments = argv.iter().skip(1).map(OsString::from).collect::<Vec<_>>();
    match target(&arguments) {
        Ok(None) => None,
        Ok(Some(pid)) => Some(cfg!(feature = "development-bundle") && pid == process_id),
        Err(()) => Some(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nfr_rel_001_quit_requires_an_exact_development_process() {
        let request = vec!["orchestra-app.exe".into(), QUIT_FLAG.into(), "1234".into()];
        assert_eq!(
            secondary_action(&request, 1234),
            Some(cfg!(feature = "development-bundle"))
        );
        assert_eq!(secondary_action(&request, 1235), Some(false));
        assert_eq!(secondary_action(&["orchestra-app.exe".into()], 1234), None);
        assert_eq!(
            secondary_action(
                &["orchestra-app.exe".into(), "orchestra:///dashboard".into()],
                1234
            ),
            None
        );
        for args in [
            vec![QUIT_FLAG],
            vec![QUIT_FLAG, "0"],
            vec![QUIT_FLAG, "-1"],
            vec![QUIT_FLAG, "1234", "extra"],
            vec!["other", QUIT_FLAG],
            vec![QUIT_FLAG, "4294967296"],
            vec![QUIT_FLAG, "1234 "],
        ] {
            let arguments = args.iter().map(OsString::from).collect::<Vec<_>>();
            assert_eq!(target(&arguments), Err(()));
        }
    }
}
