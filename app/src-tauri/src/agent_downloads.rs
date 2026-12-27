//! Open an agent's official download page in the system browser. The window names an agent from this closed list and never
//! supplies an address, so nothing in the renderer can send the browser anywhere else.

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};

/// The official page for one agent; keep in step with `app/src/core/agent-downloads.ts`.
fn download_page(agent: &str) -> Result<&'static str, &'static str> {
    match agent {
        "claude-code-cli" => Ok("https://code.claude.com/docs/en/setup"),
        "codex-cli" => Ok("https://developers.openai.com/codex/cli/"),
        "github-copilot-cli" => Ok("https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli"),
        "muse-code-cli" => Ok("https://dev.meta.ai/docs/muse-code"),
        "ollama-local" => Ok("https://docs.ollama.com/windows"),
        _ => Err("AGENT_DOWNLOAD_UNKNOWN"),
    }
}

/// Open the page off the UI thread; an unknown agent or a browser that will not open returns a closed code.
#[tauri::command]
pub async fn agent_download_open(
    agent: String,
    diagnostics: tauri::State<'_, NativeDiagnostics>,
) -> Result<(), &'static str> {
    let diagnostics = diagnostics.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        open_page(&agent, &diagnostics, |page| {
            crate::mcp_oauth_browser::open(page).map_err(|_| "AGENT_DOWNLOAD_BROWSER_UNAVAILABLE")
        })
    })
    .await
    .map_err(|_| "AGENT_DOWNLOAD_BROWSER_UNAVAILABLE")?
}

/// Record only whether the page opened, never the requested value or the address.
fn open_page(
    agent: &str,
    diagnostics: &NativeDiagnostics,
    launch: impl FnOnce(&'static str) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let result = download_page(agent).and_then(launch);
    let _ = diagnostics.record_internal(
        if result.is_ok() {
            DiagnosticSeverity::Info
        } else {
            DiagnosticSeverity::Warning
        },
        if result.is_ok() {
            "AGENT_DOWNLOAD_PAGE_OPENED"
        } else {
            "AGENT_DOWNLOAD_PAGE_OPEN_FAILED"
        },
        result.as_ref().err().copied(),
        None,
    );
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nfr_sec_001_opens_only_listed_agent_pages_and_logs_no_address() {
        let root =
            std::env::temp_dir().join(format!("orchestra-agent-download-{}", uuid::Uuid::new_v4()));
        let diagnostics = NativeDiagnostics::new(root.clone());
        assert_eq!(
            open_page("codex-cli", &diagnostics, |page| {
                assert_eq!(page, "https://developers.openai.com/codex/cli/");
                Ok(())
            }),
            Ok(())
        );
        assert_eq!(
            open_page("https://example.test/", &diagnostics, |_| panic!(
                "an unlisted value reached the browser"
            )),
            Err("AGENT_DOWNLOAD_UNKNOWN")
        );
        assert_eq!(
            open_page("ollama-local", &diagnostics, |_| Err(
                "AGENT_DOWNLOAD_BROWSER_UNAVAILABLE"
            )),
            Err("AGENT_DOWNLOAD_BROWSER_UNAVAILABLE")
        );
        let log = std::fs::read_to_string(root.join("logs/desktop.jsonl")).unwrap();
        assert!(log.contains("AGENT_DOWNLOAD_PAGE_OPENED"));
        assert!(log.contains("AGENT_DOWNLOAD_UNKNOWN"));
        assert!(!log.contains("https://"));
        drop(diagnostics);
        std::fs::remove_dir_all(root).unwrap();
    }
}
