//! Open only a PKCE authorization page in the system browser. No secrets or project state cross IPC.

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};

fn authorization_url(value: &str) -> Result<tauri::Url, &'static str> {
    let url = tauri::Url::parse(value).map_err(|_| "MCP_OAUTH_BROWSER_URL_INVALID")?;
    let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    let redirect = params
        .get("redirect_uri")
        .and_then(|value| tauri::Url::parse(value).ok());
    if value.len() > 8192
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || params.get("response_type").map(String::as_str) != Some("code")
        || params.get("code_challenge_method").map(String::as_str) != Some("S256")
        || params
            .get("code_challenge")
            .is_none_or(|value| value.len() < 43 || value.len() > 128)
        || params
            .get("state")
            .is_none_or(|value| value.len() < 32 || value.len() > 256)
        || redirect.as_ref().is_none_or(|redirect| {
            redirect.scheme() != "http"
                || redirect.host_str() != Some("127.0.0.1")
                || redirect.path() != "/oauth/callback"
                || redirect.port().is_none()
                || !redirect.username().is_empty()
                || redirect.password().is_some()
                || redirect.query().is_some()
                || redirect.fragment().is_some()
        })
        || params.keys().any(|key| {
            [
                "access_token",
                "refresh_token",
                "client_secret",
                "code_verifier",
            ]
            .contains(&key.as_str())
        })
    {
        return Err("MCP_OAUTH_BROWSER_URL_INVALID");
    }
    Ok(url)
}

#[tauri::command]
pub async fn mcp_oauth_open_browser(
    url: String,
    diagnostics: tauri::State<'_, NativeDiagnostics>,
) -> Result<(), &'static str> {
    let diagnostics = diagnostics.inner().clone();
    tauri::async_runtime::spawn_blocking(move || launch_authorization(&url, &diagnostics, open))
        .await
        .map_err(|_| "MCP_OAUTH_BROWSER_UNAVAILABLE")?
}

/// Trace only the local launch operation and closed result, never the consent URL or its query.
fn launch_authorization(
    value: &str,
    diagnostics: &NativeDiagnostics,
    launch: impl FnOnce(&str) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let operation = uuid::Uuid::new_v4().to_string();
    let _ = diagnostics.record_internal(
        DiagnosticSeverity::Info,
        "MCP_OAUTH_BROWSER_OPEN_REQUESTED",
        None,
        Some(&operation),
    );
    let result = authorization_url(value).and_then(|url| launch(url.as_str()));
    let _ = diagnostics.record_internal(
        if result.is_ok() {
            DiagnosticSeverity::Info
        } else {
            DiagnosticSeverity::Warning
        },
        if result.is_ok() {
            "MCP_OAUTH_BROWSER_OPENED"
        } else {
            "MCP_OAUTH_BROWSER_OPEN_FAILED"
        },
        result.as_ref().err().copied(),
        Some(&operation),
    );
    result
}

/// Hand an already validated or fixed HTTPS address to the system browser. Callers own that validation.
#[cfg(windows)]
pub(crate) fn open(url: &str) -> Result<(), &'static str> {
    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut std::ffi::c_void, flags: u32) -> i32;
        fn CoUninitialize();
    }
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            window: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> isize;
    }
    let operation: Vec<u16> = "open\0".encode_utf16().collect();
    let file: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
    // Shell URL handlers can use COM; this blocking worker is not the UI apartment.
    let initialized = unsafe { CoInitializeEx(std::ptr::null_mut(), 0x2 | 0x4) };
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if initialized >= 0 {
        unsafe {
            CoUninitialize();
        }
    }
    if result > 32 {
        Ok(())
    } else {
        Err("MCP_OAUTH_BROWSER_UNAVAILABLE")
    }
}
#[cfg(not(windows))]
pub(crate) fn open(_url: &str) -> Result<(), &'static str> {
    Err("MCP_OAUTH_BROWSER_UNAVAILABLE")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nfr_sec_001_opens_only_pkce_loopback_oauth_pages() {
        let valid = format!("https://example.test/authorize?response_type=code&code_challenge_method=S256&code_challenge={}&state={}&redirect_uri=http%3A%2F%2F127.0.0.1%3A43000%2Foauth%2Fcallback", "a".repeat(43), "b".repeat(43));
        assert!(authorization_url(&valid).is_ok());
        for invalid in [
            valid.replace("https://", "file://"),
            valid.replace("127.0.0.1", "example.test"),
            valid.replace("S256", "plain"),
            valid.replace("&code_challenge=", "&missing_challenge="),
            valid.replace("&state=", "&missing_state="),
            valid.replace("&redirect_uri=", "&missing_redirect="),
            format!("{valid}&client_secret=forbidden"),
        ] {
            assert!(authorization_url(&invalid).is_err());
        }
    }

    #[test]
    fn nfr_sup_001_traces_browser_outcomes_without_authorization_content() {
        let root =
            std::env::temp_dir().join(format!("orchestra-oauth-browser-{}", uuid::Uuid::new_v4()));
        let diagnostics = NativeDiagnostics::new(root.clone());
        let valid = format!("https://example.test/authorize?client_id=private-client&response_type=code&code_challenge_method=S256&code_challenge={}&state={}&redirect_uri=http%3A%2F%2F127.0.0.1%3A43000%2Foauth%2Fcallback", "a".repeat(43), "b".repeat(43));
        assert_eq!(
            launch_authorization(&valid, &diagnostics, |_| Ok(())),
            Ok(())
        );
        assert_eq!(
            launch_authorization(&valid, &diagnostics, |_| Err(
                "MCP_OAUTH_BROWSER_UNAVAILABLE"
            )),
            Err("MCP_OAUTH_BROWSER_UNAVAILABLE")
        );
        assert_eq!(
            launch_authorization("file:///invalid", &diagnostics, |_| panic!(
                "invalid URL reached OS"
            )),
            Err("MCP_OAUTH_BROWSER_URL_INVALID")
        );
        let log = std::fs::read_to_string(root.join("logs/desktop.jsonl")).unwrap();
        let records: Vec<serde_json::Value> = log
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let launches: Vec<_> = records
            .iter()
            .filter(|record| {
                record["code"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("MCP_OAUTH_BROWSER_")
            })
            .collect();
        assert_eq!(launches.len(), 6);
        assert_eq!(launches[1]["code"], "MCP_OAUTH_BROWSER_OPENED");
        assert_eq!(launches[3]["reasonCode"], "MCP_OAUTH_BROWSER_UNAVAILABLE");
        assert_eq!(launches[5]["reasonCode"], "MCP_OAUTH_BROWSER_URL_INVALID");
        for pair in launches.chunks_exact(2) {
            assert!(pair[0]["operationId"].is_string());
            assert_eq!(pair[0]["operationId"], pair[1]["operationId"]);
        }
        for forbidden in [
            "private-client",
            "example.test",
            "redirect_uri",
            "file:///invalid",
            &"a".repeat(43),
            &"b".repeat(43),
        ] {
            assert!(!log.contains(forbidden));
        }
        drop(diagnostics);
        std::fs::remove_dir_all(root).unwrap();
    }
}
