//! ADR-353/P10ARCHIVE-01, UI-106: native picks for project export and import; the renderer receives only an opaque grant
//! and the file's name, and the service writes or reads the file itself.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};
use crate::project_workspace::{
    is_link, local_path, path_within, post_native_selection, protected_roots, safe_identifier,
    safe_label, NativeSelectionCodes,
};

const EXTENSION: &str = "orchestra-project";
const INVALID_SELECTION: &str = "PROJECT_ARCHIVE_SELECTION_INVALID";
const INVALID_RESPONSE: &str = "PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID";
const CODES: NativeSelectionCodes = NativeSelectionCodes {
    invalid_response: INVALID_RESPONSE,
    service_unavailable: "PROJECT_ARCHIVE_SELECTION_SERVICE_UNAVAILABLE",
    connection_invalid: "PROJECT_ARCHIVE_SELECTION_CONNECTION_INVALID",
    refused: "PROJECT_ARCHIVE_SELECTION_REFUSED",
    unauthorized: "PROJECT_ARCHIVE_SELECTION_UNAUTHORIZED",
    changed: "PROJECT_ARCHIVE_SELECTION_CHANGED",
    service_refused: "PROJECT_ARCHIVE_SELECTION_SERVICE_REFUSED",
};
const PRIVATE_SEGMENTS: [&str; 5] = [".git", ".orchestra", ".codex", ".ssh", ".gnupg"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectArchiveSelectionMode {
    ExportArchive,
    ImportArchive,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SelectionReceipt {
    selection_id: String,
    label: String,
    mode: ProjectArchiveSelectionMode,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProjectArchiveSelectionOutcome {
    Cancelled,
    Selected {
        selection_id: String,
        label: String,
        mode: ProjectArchiveSelectionMode,
    },
}

/// Show the save dialog (export) or the open dialog (import) and turn the pick into a single-use service grant.
#[tauri::command]
pub async fn project_archive_select(
    app: AppHandle,
    diagnostics: State<'_, NativeDiagnostics>,
    mode: ProjectArchiveSelectionMode,
    suggested_name: Option<String>,
) -> Result<ProjectArchiveSelectionOutcome, &'static str> {
    let dialog = app
        .dialog()
        .file()
        .add_filter("Orchestra project", &[EXTENSION]);
    let selected = match mode {
        ProjectArchiveSelectionMode::ExportArchive => dialog
            .set_title("Export project")
            .set_file_name(suggested_file_name(suggested_name.as_deref()))
            .blocking_save_file(),
        ProjectArchiveSelectionMode::ImportArchive => {
            dialog.set_title("Import a project").blocking_pick_file()
        }
    };
    let Some(selected) = selected else {
        return Ok(ProjectArchiveSelectionOutcome::Cancelled);
    };
    let path = selected.into_path().map_err(|_| INVALID_SELECTION)?;
    let result = tauri::async_runtime::spawn_blocking(move || select_file(&path, mode))
        .await
        .map_err(|_| "PROJECT_ARCHIVE_SELECTION_NATIVE_FAILED")?;
    match result {
        Ok(receipt) => Ok(ProjectArchiveSelectionOutcome::Selected {
            selection_id: receipt.selection_id,
            label: receipt.label,
            mode: receipt.mode,
        }),
        Err(code) => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Error,
                "PROJECT_ARCHIVE_SELECTION_FAILED",
                Some(code),
                None,
            );
            Err(code)
        }
    }
}

fn select_file(
    path: &Path,
    mode: ProjectArchiveSelectionMode,
) -> Result<SelectionReceipt, &'static str> {
    let selected = canonical_file(path, mode, &protected_roots())?;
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
        "/native/project-archive-selections",
        &body,
        &CODES,
    )?;
    let receipt: SelectionReceipt =
        serde_json::from_slice(&response).map_err(|_| INVALID_RESPONSE)?;
    if receipt.mode != mode
        || receipt.label != label
        || !receipt.selection_id.starts_with("archive-selection:")
        || !safe_identifier(&receipt.selection_id)
    {
        return Err(INVALID_RESPONSE);
    }
    Ok(receipt)
}

/// A project name as a file name every machine can create, with the archive extension.
fn suggested_file_name(name: Option<&str>) -> String {
    let cleaned: String = name
        .unwrap_or_default()
        .chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                '-'
            } else {
                character
            }
        })
        .take(100)
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    let stem = if trimmed.is_empty() || trimmed.chars().all(|character| character == '-') {
        "Project"
    } else {
        trimmed
    };
    format!("{stem}.{EXTENSION}")
}

fn has_extension(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.len() > EXTENSION.len() + 1
                && name.is_char_boundary(name.len() - EXTENSION.len() - 1)
                && name[name.len() - EXTENSION.len() - 1..]
                    .eq_ignore_ascii_case(&format!(".{EXTENSION}"))
        })
}

/// A regular `.orchestra-project` file on a fixed local disk, reached through real folders only. An export target may
/// not exist yet; an import source must.
fn canonical_file(
    path: &Path,
    mode: ProjectArchiveSelectionMode,
    protected: &[(PathBuf, bool)],
) -> Result<PathBuf, &'static str> {
    if !path.is_absolute() || !local_path(path, false) {
        return Err(INVALID_SELECTION);
    }
    let mut path = path.to_path_buf();
    if mode == ProjectArchiveSelectionMode::ExportArchive && !has_extension(&path) {
        // A save dialog that did not add the filter's extension: add it, but never onto a name that exists,
        // because the dialog asked about replacing only the name typed.
        let mut name = path.file_name().ok_or(INVALID_SELECTION)?.to_os_string();
        name.push(format!(".{EXTENSION}"));
        path.set_file_name(name);
        if fs::symlink_metadata(&path).is_ok() {
            return Err(INVALID_SELECTION);
        }
    }
    if !has_extension(&path) {
        return Err(INVALID_SELECTION);
    }
    let name = path.file_name().ok_or(INVALID_SELECTION)?.to_os_string();
    let parent = path.parent().ok_or(INVALID_SELECTION)?;
    real_folders(parent)?;
    let folder = fs::canonicalize(parent).map_err(|_| INVALID_SELECTION)?;
    if !local_path(&folder, true) {
        return Err(INVALID_SELECTION);
    }
    real_folders(&folder)?;
    let selected = folder.join(name);
    if selected.components().any(|component| {
        PRIVATE_SEGMENTS.iter().any(|segment| {
            component
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(segment)
        })
    }) || protected
        .iter()
        .any(|(root, descendants)| *descendants && path_within(&selected, root))
    {
        return Err(INVALID_SELECTION);
    }
    match fs::symlink_metadata(&selected) {
        Ok(metadata) if metadata.is_file() && !is_link(&metadata) => Ok(selected),
        Err(error)
            if error.kind() == ErrorKind::NotFound
                && mode == ProjectArchiveSelectionMode::ExportArchive =>
        {
            Ok(selected)
        }
        _ => Err(INVALID_SELECTION),
    }
}

/// Every folder from the pick up to the root must be a real folder, never a link or junction.
fn real_folders(folder: &Path) -> Result<(), &'static str> {
    for ancestor in folder.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|_| INVALID_SELECTION)?;
        if !metadata.is_dir() || is_link(&metadata) {
            return Err(INVALID_SELECTION);
        }
    }
    Ok(())
}

fn wire_path(path: &Path) -> Result<&str, &'static str> {
    let text = path.to_str().ok_or(INVALID_SELECTION)?;
    if text.len() > 4096 {
        return Err(INVALID_SELECTION);
    }
    // canonical_file has already admitted only a fixed local disk. Strip the canonicalizer's verbatim marker.
    #[cfg(windows)]
    {
        Ok(text.strip_prefix(r"\\?\").unwrap_or(text))
    }
    #[cfg(not(windows))]
    {
        Ok(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_contract_contains_only_opaque_identity_and_label() {
        let value = serde_json::to_value(ProjectArchiveSelectionOutcome::Selected {
            selection_id: "archive-selection:123".into(),
            label: "Moving day.orchestra-project".into(),
            mode: ProjectArchiveSelectionMode::ExportArchive,
        })
        .expect("serialize");
        assert_eq!(
            value,
            serde_json::json!({ "status": "selected", "selectionId": "archive-selection:123",
                "label": "Moving day.orchestra-project", "mode": "exportArchive" })
        );
        assert_eq!(
            serde_json::to_value(ProjectArchiveSelectionOutcome::Cancelled).expect("serialize"),
            serde_json::json!({ "status": "cancelled" })
        );
        assert!(serde_json::from_value::<SelectionReceipt>(serde_json::json!({
            "selectionId": "archive-selection:1", "label": "a.orchestra-project", "mode": "importArchive", "selectedPath": "hidden"
        }))
        .is_err());
        assert!(
            serde_json::from_value::<ProjectArchiveSelectionMode>(serde_json::json!("useFolder"))
                .is_err()
        );
    }

    #[test]
    fn suggested_names_are_portable_file_names() {
        assert_eq!(
            suggested_file_name(Some("Moving day")),
            "Moving day.orchestra-project"
        );
        assert_eq!(
            suggested_file_name(Some("a/b:c*d")),
            "a-b-c-d.orchestra-project"
        );
        assert_eq!(
            suggested_file_name(Some("  Trailing dots... ")),
            "Trailing dots.orchestra-project"
        );
        assert_eq!(
            suggested_file_name(Some("///")),
            "Project.orchestra-project"
        );
        assert_eq!(suggested_file_name(None), "Project.orchestra-project");
        assert_eq!(
            suggested_file_name(Some(&"x".repeat(300))).len(),
            100 + 1 + EXTENSION.len()
        );
    }

    #[test]
    fn picks_are_archive_files_in_real_local_folders() {
        let root =
            std::env::temp_dir().join(format!("orchestra-archive-picker-{}", uuid::Uuid::new_v4()));
        let folder = root.join("carried");
        fs::create_dir_all(&folder).expect("fixture");
        let existing = folder.join("Moving day.orchestra-project");
        fs::write(&existing, b"archive").expect("fixture archive");
        let export = ProjectArchiveSelectionMode::ExportArchive;
        let import = ProjectArchiveSelectionMode::ImportArchive;

        assert!(
            canonical_file(&folder.join("New.orchestra-project"), export, &[]).is_ok(),
            "a new export target"
        );
        assert!(
            canonical_file(&existing, export, &[]).is_ok(),
            "the dialog already asked about replacing it"
        );
        assert!(canonical_file(&existing, import, &[]).is_ok());
        assert!(canonical_file(&folder.join("Missing.orchestra-project"), import, &[]).is_err());
        let appended = canonical_file(&folder.join("Typed"), export, &[]).expect("extension added");
        assert_eq!(
            appended.file_name().and_then(|name| name.to_str()),
            Some("Typed.orchestra-project")
        );
        assert!(
            canonical_file(&folder.join("Moving day"), export, &[]).is_err(),
            "never replace a name that was not typed"
        );
        assert!(canonical_file(&folder.join("notes.zip"), import, &[]).is_err());
        assert!(canonical_file(Path::new("relative.orchestra-project"), import, &[]).is_err());
        let folder_named = folder.join("folder.orchestra-project");
        fs::create_dir(&folder_named).expect("fixture folder");
        assert!(
            canonical_file(&folder_named, import, &[]).is_err(),
            "a folder is not an archive"
        );
        assert!(canonical_file(&folder_named, export, &[]).is_err());
        let private = folder.join(".orchestra");
        fs::create_dir(&private).expect("fixture private folder");
        assert!(canonical_file(&private.join("x.orchestra-project"), export, &[]).is_err());
        let protected = fs::canonicalize(&root).expect("canonical root");
        assert!(
            canonical_file(&existing, import, &[(protected.clone(), true)]).is_err(),
            "inside a protected root"
        );
        assert!(
            canonical_file(&existing, import, &[(protected, false)]).is_ok(),
            "a protected folder itself, not what it holds"
        );
        #[cfg(unix)]
        {
            let link = folder.join("link.orchestra-project");
            std::os::unix::fs::symlink(&existing, &link).expect("fixture link");
            assert!(
                canonical_file(&link, import, &[]).is_err(),
                "a link is never followed"
            );
            let linked_folder = root.join("linked");
            std::os::unix::fs::symlink(&folder, &linked_folder).expect("fixture folder link");
            assert!(canonical_file(
                &linked_folder.join("Moving day.orchestra-project"),
                import,
                &[]
            )
            .is_err());
        }
        assert_eq!(fs::read(&existing).expect("preserved"), b"archive");
        fs::remove_dir_all(root).expect("fixture cleanup");
    }
}
