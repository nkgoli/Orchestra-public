//! FR-GIT-001/002, UI-106: native folder custody; the renderer receives only an opaque grant.

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};

const MAX_RESPONSE_BYTES: u64 = 8 * 1024;
const INVALID_SELECTION: &str = "PROJECT_WORKSPACE_SELECTION_INVALID";
const INVALID_RESPONSE: &str = "PROJECT_WORKSPACE_SELECTION_RESPONSE_INVALID";
const WORKSPACE_CODES: NativeSelectionCodes = NativeSelectionCodes {
    invalid_response: INVALID_RESPONSE,
    service_unavailable: "PROJECT_WORKSPACE_SELECTION_SERVICE_UNAVAILABLE",
    connection_invalid: "PROJECT_WORKSPACE_SELECTION_CONNECTION_INVALID",
    refused: "PROJECT_WORKSPACE_SELECTION_REFUSED",
    unauthorized: "PROJECT_WORKSPACE_SELECTION_UNAUTHORIZED",
    changed: "PROJECT_WORKSPACE_SELECTION_CHANGED",
    service_refused: "PROJECT_WORKSPACE_SELECTION_SERVICE_REFUSED",
};

/// The stable failure codes one native selection reports; never the service's response text.
pub(crate) struct NativeSelectionCodes {
    pub(crate) invalid_response: &'static str,
    pub(crate) service_unavailable: &'static str,
    pub(crate) connection_invalid: &'static str,
    pub(crate) refused: &'static str,
    pub(crate) unauthorized: &'static str,
    pub(crate) changed: &'static str,
    pub(crate) service_refused: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectWorkspaceSelectionMode {
    UseFolder,
    ImportFolder,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SelectionReceipt {
    selection_id: String,
    label: String,
    mode: ProjectWorkspaceSelectionMode,
    #[serde(default)]
    inspection: Option<WorkspaceInspection>,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceInspection {
    observed_at: String,
    has_files: bool,
    git: WorkspaceGitStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    head_commit: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum WorkspaceGitStatus {
    None,
    Clean,
    Dirty,
    Unchecked,
    Unborn,
    Unavailable,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProjectWorkspaceSelectionOutcome {
    Cancelled,
    Selected {
        selection_id: String,
        label: String,
        mode: ProjectWorkspaceSelectionMode,
        #[serde(skip_serializing_if = "Option::is_none")]
        inspection: Option<WorkspaceInspection>,
    },
}

#[tauri::command]
pub async fn project_workspace_select(
    app: AppHandle,
    diagnostics: State<'_, NativeDiagnostics>,
    mode: ProjectWorkspaceSelectionMode,
) -> Result<ProjectWorkspaceSelectionOutcome, &'static str> {
    let selected = app
        .dialog()
        .file()
        .set_title(match mode {
            ProjectWorkspaceSelectionMode::UseFolder => "Use an existing project folder",
            ProjectWorkspaceSelectionMode::ImportFolder => "Import a project folder",
        })
        .blocking_pick_folder();
    let Some(selected) = selected else {
        return Ok(ProjectWorkspaceSelectionOutcome::Cancelled);
    };
    let path = selected.into_path().map_err(|_| INVALID_SELECTION)?;
    let result = tauri::async_runtime::spawn_blocking(move || select_folder(&path, mode))
        .await
        .map_err(|_| "PROJECT_WORKSPACE_SELECTION_NATIVE_FAILED")?;
    match result {
        Ok(receipt) => Ok(ProjectWorkspaceSelectionOutcome::Selected {
            selection_id: receipt.selection_id,
            label: receipt.label,
            mode: receipt.mode,
            inspection: receipt.inspection,
        }),
        Err(code) => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Error,
                "PROJECT_WORKSPACE_SELECTION_FAILED",
                Some(code),
                None,
            );
            Err(code)
        }
    }
}

fn select_folder(
    path: &Path,
    mode: ProjectWorkspaceSelectionMode,
) -> Result<SelectionReceipt, &'static str> {
    let selected = canonical_folder(path, &protected_roots())?;
    let label = selected
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| safe_label(name))
        .ok_or(INVALID_SELECTION)?;
    let bootstrap = crate::rendezvous_fs::load_bootstrap().map_err(|error| error.code())?;
    let body = serde_json::to_vec(
        &serde_json::json!({ "mode": mode, "selectedPath": wire_path(&selected)? }),
    )
    .map_err(|_| INVALID_SELECTION)?;
    let response = post_native_selection(
        &bootstrap,
        "/native/project-workspace-selections",
        &body,
        &WORKSPACE_CODES,
    )?;
    let receipt: SelectionReceipt =
        serde_json::from_slice(&response).map_err(|_| INVALID_RESPONSE)?;
    if receipt.mode != mode || receipt.label != label || !safe_identifier(&receipt.selection_id) {
        return Err(INVALID_RESPONSE);
    }
    Ok(receipt)
}

fn wire_path(path: &Path) -> Result<&str, &'static str> {
    let text = path.to_str().ok_or(INVALID_SELECTION)?;
    if text.len() > 4096 {
        return Err(INVALID_SELECTION);
    }
    // canonical_folder has already admitted only a fixed local disk. Strip the
    // canonicalizer's verbatim marker; never admit a renderer-provided device path.
    #[cfg(windows)]
    {
        Ok(text.strip_prefix(r"\\?\").unwrap_or(text))
    }
    #[cfg(not(windows))]
    {
        Ok(text)
    }
}

fn canonical_folder(path: &Path, protected: &[(PathBuf, bool)]) -> Result<PathBuf, &'static str> {
    if !path.is_absolute() || !local_path(path, false) {
        return Err(INVALID_SELECTION);
    }
    // Check every ancestor before canonicalization, which otherwise hides junctions.
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|_| INVALID_SELECTION)?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err(INVALID_SELECTION);
        }
    }
    let selected = fs::canonicalize(path).map_err(|_| INVALID_SELECTION)?;
    if !local_path(&selected, true)
        || selected.parent().is_none()
        || selected.file_name().is_none()
        || selected.components().any(|component| {
            [".git", ".orchestra", ".codex", ".ssh", ".gnupg"]
                .iter()
                .any(|name| {
                    component
                        .as_os_str()
                        .to_string_lossy()
                        .eq_ignore_ascii_case(name)
                })
        })
        || protected.iter().any(|(root, descendants)| {
            path_within(root, &selected) || (*descendants && path_within(&selected, root))
        })
    {
        return Err(INVALID_SELECTION);
    }
    // Re-check the resolved ancestors as well; the service revalidates before consuming the grant.
    for ancestor in selected.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|_| INVALID_SELECTION)?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err(INVALID_SELECTION);
        }
    }
    Ok(selected)
}

pub(crate) fn path_within(path: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        let mut components = path.components();
        root.components().all(|expected| {
            components.next().is_some_and(|actual| {
                actual
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&expected.as_os_str().to_string_lossy())
            })
        })
    }
    #[cfg(not(windows))]
    {
        path.starts_with(root)
    }
}

pub(crate) fn protected_roots() -> Vec<(PathBuf, bool)> {
    [
        ("USERPROFILE", false),
        ("HOME", false),
        ("LOCALAPPDATA", true),
        ("APPDATA", true),
        ("PROGRAMDATA", true),
        ("PROGRAMFILES", true),
        ("PROGRAMFILES(X86)", true),
        ("SYSTEMROOT", true),
        ("WINDIR", true),
    ]
    .iter()
    .filter_map(|(name, descendants)| {
        std::env::var_os(name)
            .and_then(|path| fs::canonicalize(path).ok())
            .map(|path| (path, *descendants))
    })
    .collect()
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_type().is_symlink()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(windows)]
pub(crate) fn local_path(path: &Path, canonical: bool) -> bool {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let drive = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) => drive,
            Prefix::VerbatimDisk(drive) if canonical => drive,
            _ => return false,
        },
        _ => return false,
    };
    let root = format!("{}:\\", char::from(drive))
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    unsafe { GetDriveTypeW(root.as_ptr()) == 3 }
}

#[cfg(not(windows))]

pub(crate) fn local_path(path: &Path, _canonical: bool) -> bool {
    path.is_absolute()
}

pub(crate) fn safe_label(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= 255
        && value != "."
        && value != ".."
        && !value
            .chars()
            .any(|character| character.is_control() || matches!(character, '/' | '\\'))
}

pub(crate) fn safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphanumeric() || (index > 0 && matches!(byte, b':' | b'.' | b'_' | b'-'))
        })
}

/// POST one native pick to its loopback selection route and return the bounded receipt body.
pub(crate) fn post_native_selection(
    bootstrap: &crate::ConnectionBootstrap,
    route: &str,
    body: &[u8],
    codes: &NativeSelectionCodes,
) -> Result<Vec<u8>, &'static str> {
    let token = &bootstrap.session_authorization;
    if !(16..=512).contains(&token.len())
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(codes.connection_invalid);
    }
    if !route.starts_with("/native/")
        || !route
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || matches!(byte, b'/' | b'-'))
    {
        return Err(codes.connection_invalid);
    }
    let port = bootstrap
        .service_base_url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|value| value.strip_suffix('/'))
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|value| *value >= 1024)
        .ok_or(codes.connection_invalid)?;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))
        .map_err(|_| codes.service_unavailable)?;
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .and_then(|_| stream.set_write_timeout(Some(Duration::from_secs(15))))
        .map_err(|_| codes.service_unavailable)?;
    let head = format!("POST {route} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Orchestra-Session: {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(body))
        .map_err(|_| codes.service_unavailable)?;
    let mut response = Vec::new();
    stream
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut response)
        .map_err(|_| codes.service_unavailable)?;
    parse_native_response(&response, codes)
}

#[cfg(test)]
fn parse_response(response: &[u8]) -> Result<Vec<u8>, &'static str> {
    parse_native_response(response, &WORKSPACE_CODES)
}

/// Accept only a complete, bounded 200/201 response with one exact Content-Length.
pub(crate) fn parse_native_response(
    response: &[u8],
    codes: &NativeSelectionCodes,
) -> Result<Vec<u8>, &'static str> {
    let invalid = codes.invalid_response;
    if response.len() as u64 > MAX_RESPONSE_BYTES {
        return Err(invalid);
    }
    let split = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or(invalid)?;
    let head = std::str::from_utf8(&response[..split]).map_err(|_| invalid)?;
    let mut lines = head.split("\r\n");
    let mut status = lines.next().ok_or(invalid)?.split_ascii_whitespace();
    if !matches!(status.next(), Some("HTTP/1.1" | "HTTP/1.0")) {
        return Err(invalid);
    }
    let code = status
        .next()
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or(invalid)?;
    if !matches!(code, 200 | 201) {
        return Err(match code {
            400 => codes.refused,
            401 | 403 => codes.unauthorized,
            409 => codes.changed,
            _ => codes.service_refused,
        });
    }
    let body = &response[split + 4..];
    let mut length = None;
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(invalid)?;
        if name.eq_ignore_ascii_case("transfer-encoding") {
            return Err(invalid);
        }
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() {
                return Err(invalid);
            }
            length = Some(value.trim().parse::<usize>().map_err(|_| invalid)?);
        }
    }
    if length != Some(body.len()) {
        return Err(invalid);
    }
    Ok(body.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]

    fn selection_contract_contains_only_opaque_identity_and_label() {
        let value = serde_json::to_value(ProjectWorkspaceSelectionOutcome::Selected {
            selection_id: "workspace-selection:123".into(),
            label: "Project".into(),
            mode: ProjectWorkspaceSelectionMode::UseFolder,
            inspection: None,
        })
        .expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({ "status": "selected", "selectionId": "workspace-selection:123", "label": "Project", "mode": "useFolder" })
        );
        assert!(serde_json::from_value::<SelectionReceipt>(serde_json::json!({ "selectionId": "id", "label": "Project", "mode": "useFolder", "selectedPath": "hidden" })).is_err());
        for label in ["", "..", "C:\\Project", "/Project", "bad\nname"] {
            assert!(!safe_label(label));
        }
        assert!(!safe_identifier("../selection"));
    }

    #[test]
    fn selection_receipt_preserves_metadata_only_git_inspection() {
        // FR-GIT-001/UI-106: existing Git selection must survive the native hop.
        let receipt = serde_json::json!({
            "selectionId": "workspace-selection:123", "label": "Project", "mode": "useFolder",
            "inspection": { "observedAt": "2026-09-18T21:27:37.686Z", "hasFiles": true,
                "git": "unchecked", "branch": "main", "headCommit": "a".repeat(40) }
        });
        let parsed: SelectionReceipt =
            serde_json::from_value(receipt.clone()).expect("metadata-only receipt");
        let outcome = ProjectWorkspaceSelectionOutcome::Selected {
            selection_id: parsed.selection_id,
            label: parsed.label,
            mode: parsed.mode,
            inspection: parsed.inspection,
        };
        let mut expected = receipt.clone();
        expected["status"] = serde_json::json!("selected");
        assert_eq!(
            serde_json::to_value(outcome).expect("renderer receipt"),
            expected
        );
        let mut invalid = receipt;
        invalid["inspection"]["git"] = serde_json::json!("unknown");
        assert!(serde_json::from_value::<SelectionReceipt>(invalid).is_err());
    }

    #[test]

    fn native_selection_rejects_roots_and_non_directories() {
        let root = std::env::temp_dir().join(format!(
            "orchestra-workspace-picker-{}",
            uuid::Uuid::new_v4()
        ));
        let folder = root.join("project");
        fs::create_dir_all(&folder).expect("fixture");
        let file = folder.join("source.txt");
        fs::write(&file, b"unchanged").expect("fixture file");
        assert!(canonical_folder(&folder, &[]).is_ok());
        assert!(canonical_folder(&file, &[]).is_err());
        assert!(canonical_folder(Path::new("relative"), &[]).is_err());
        let protected = fs::canonicalize(&folder).expect("canonical fixture");
        assert!(canonical_folder(&folder, &[(protected.clone(), false)]).is_err());
        assert!(canonical_folder(&root, &[(protected, false)]).is_err());
        let protected_parent = fs::canonicalize(&root).expect("canonical parent");
        assert!(canonical_folder(&folder, &[(protected_parent.clone(), false)]).is_ok());
        assert!(canonical_folder(&folder, &[(protected_parent, true)]).is_err());
        let reserved = folder.join(".codex");
        fs::create_dir(&reserved).expect("reserved fixture");
        assert!(canonical_folder(&reserved, &[]).is_err());
        fs::remove_dir(reserved).expect("reserved fixture cleanup");
        assert_eq!(fs::read(&file).expect("preserved"), b"unchanged");
        fs::remove_file(file).expect("fixture file cleanup");
        fs::remove_dir(folder).expect("fixture directory cleanup");
        fs::remove_dir(root).expect("fixture root cleanup");
        #[cfg(windows)]
        assert_eq!(
            wire_path(Path::new(r"\\?\C:\project")).expect("canonical local wire path"),
            r"C:\project"
        );
        #[cfg(windows)]
        for path in [
            r"C:\",
            r"\\server\share\folder",
            r"\\?\C:\folder",
            r"\\.\C:\folder",
        ] {
            assert!(canonical_folder(Path::new(path), &[]).is_err());
        }
    }

    #[test]

    fn service_receipts_are_bounded_and_redirects_are_not_followed() {
        assert_eq!(
            parse_response(b"HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\n{}")
                .expect("receipt"),
            b"{}"
        );
        for response in [
            b"HTTP/1.1 302 Found\r\nContent-Length: 0\r\n\r\n".as_slice(),
            b"HTTP/1.1 201 Created\r\nContent-Length: 4\r\n\r\n{}".as_slice(),
            b"HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".as_slice(),
        ] {
            assert!(parse_response(response).is_err());
        }
        assert!(parse_response(&vec![b'x'; MAX_RESPONSE_BYTES as usize + 1]).is_err());
    }
}
