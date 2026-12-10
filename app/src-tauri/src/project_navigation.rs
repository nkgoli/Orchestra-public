//! UI-105/106: durable backup of one presentation coordinate outside the WebView cache.
//! No project content, authorization or execution state is read or written here.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, Webview};

static ACCESS: Mutex<()> = Mutex::new(());
const MAX_BYTES: u64 = 512;
const ERROR: &str = "PROJECT_NAVIGATION_UNAVAILABLE";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    version: u8,
    project_id: String,
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
}

/// Restrict the fixed preference file to the first-party main WebView.
fn preference_path(webview: &Webview) -> Result<PathBuf, &'static str> {
    crate::window_chrome::authorized_main_window(webview)
        .map_err(|_| "PROJECT_NAVIGATION_CALLER_DENIED")?;
    Ok(webview
        .app_handle()
        .path()
        .app_local_data_dir()
        .map_err(|_| ERROR)?
        .join("last-project.json"))
}

/// Read a navigation hint only; the renderer must validate it through the service registry.
#[tauri::command]
pub fn project_navigation_read(webview: Webview) -> Result<Option<String>, &'static str> {
    let path = preference_path(&webview)?;
    let _guard = ACCESS.lock().map_err(|_| ERROR)?;
    read_selection(&path)
}

/// Persist only one validated ID using a serialized atomic replacement.
#[tauri::command]
pub fn project_navigation_write(webview: Webview, project_id: String) -> Result<(), &'static str> {
    let path = preference_path(&webview)?;
    let _guard = ACCESS.lock().map_err(|_| ERROR)?;
    write_selection(&path, &project_id)
}

fn read_selection(path: &Path) -> Result<Option<String>, &'static str> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ERROR),
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_BYTES {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|_| ERROR)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ERROR)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Ok(None);
    }
    Ok(serde_json::from_slice::<Selection>(&bytes)
        .ok()
        .filter(|s| s.version == 1 && valid_id(&s.project_id))
        .map(|s| s.project_id))
}

fn write_selection(path: &Path, project_id: &str) -> Result<(), &'static str> {
    if !valid_id(project_id) {
        return Err("PROJECT_NAVIGATION_INVALID");
    }
    let parent = path.parent().ok_or(ERROR)?;
    fs::create_dir_all(parent).map_err(|_| ERROR)?;
    let staging = parent.join(format!(".last-project-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staging)
            .map_err(|_| ERROR)?;
        let bytes = serde_json::to_vec(&Selection {
            version: 1,
            project_id: project_id.into(),
        })
        .map_err(|_| ERROR)?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| ERROR)?;
        drop(file);
        promote(&staging, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staging);
    }
    result
}

#[cfg(windows)]
fn promote(from: &Path, to: &Path) -> Result<(), &'static str> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from: Vec<_> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<_> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        Err(ERROR)
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn promote(from: &Path, to: &Path) -> Result<(), &'static str> {
    fs::rename(from, to).map_err(|_| ERROR)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ui_105_navigation_survives_restart_and_rejects_invalid_preferences() {
        let root =
            std::env::temp_dir().join(format!("orchestra-navigation-{}", uuid::Uuid::new_v4()));
        let path = root.join("last-project.json");
        assert_eq!(read_selection(&path).unwrap(), None);
        write_selection(&path, "project-1").unwrap();
        assert_eq!(read_selection(&path).unwrap().as_deref(), Some("project-1"));
        write_selection(&path, "project-2").unwrap();
        assert_eq!(read_selection(&path).unwrap().as_deref(), Some("project-2"));
        for invalid in [
            "",
            "../outside",
            "project/path",
            "project\\path",
            " project",
            "project\n",
        ] {
            assert!(write_selection(&path, invalid).is_err());
            assert_eq!(read_selection(&path).unwrap().as_deref(), Some("project-2"));
        }
        assert!(write_selection(&path, &"x".repeat(129)).is_err());
        for invalid in [
            "{",
            r#"{"version":2,"projectId":"project-1"}"#,
            r#"{"version":1,"projectId":"../outside"}"#,
        ] {
            fs::write(&path, invalid).unwrap();
            assert_eq!(read_selection(&path).unwrap(), None);
        }
        fs::write(&path, vec![b'x'; 513]).unwrap();
        assert_eq!(read_selection(&path).unwrap(), None);
        // An interrupted staging write does not alter the last completed selection.
        write_selection(&path, "project-3").unwrap();
        fs::write(root.join(".last-project-interrupted.tmp"), b"{").unwrap();
        assert_eq!(read_selection(&path).unwrap().as_deref(), Some("project-3"));
        fs::remove_dir_all(root).unwrap();
    }
}
