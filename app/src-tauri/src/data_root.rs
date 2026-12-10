//! ADR-329: the one place the native shell decides where Orchestra keeps its data.
//!
//! Windows builds use `%USERPROFILE%\.orchestra`. The folder is outside AppData, so an MSIX
//! install does not redirect it into a private package copy, and Explorer, editors and
//! terminals see the same files as Orchestra. A folder left at the pre-MSIX
//! `%LOCALAPPDATA%\Orchestra` is moved there once, before anything in this process opens
//! either folder.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// What the first resolution in this process did with a pre-MSIX data folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyDataMove {
    /// There was no old folder, or the new folder already existed.
    NotNeeded,
    /// The old folder became the new one.
    Moved,
    /// The old folder could not be moved; this launch keeps using it and the next one retries.
    Deferred,
}

struct Resolved {
    root: Option<PathBuf>,
    legacy_move: LegacyDataMove,
}

static RESOLVED: OnceLock<Resolved> = OnceLock::new();

/// Orchestra's data folder for this process; the first call moves a pre-MSIX folder.
pub fn orchestra_data_root() -> Option<PathBuf> {
    resolved().root.clone()
}

/// The outcome of the one-time move, for the shell's startup diagnostics.
pub fn legacy_data_move() -> LegacyDataMove {
    resolved().legacy_move
}

/// Supply the native-owned former coordinate only when the default target won and
/// the old folder is absent. The runtime must still prove a cwd-only digest change.
pub fn previous_data_root() -> Option<PathBuf> {
    let target = default_data_root()?;
    let legacy = legacy_data_root()?;
    previous_root_candidate(&target, &legacy, resolved().root.as_deref())
}

fn previous_root_candidate(
    target: &Path,
    legacy: &Path,
    selected: Option<&Path>,
) -> Option<PathBuf> {
    let legacy_absent = matches!(std::fs::symlink_metadata(legacy), Err(error) if error.kind() == std::io::ErrorKind::NotFound);
    (selected == Some(target) && is_real_directory(target) && legacy_absent)
        .then(|| legacy.to_path_buf())
}

fn resolved() -> &'static Resolved {
    RESOLVED.get_or_init(|| resolve(default_data_root(), legacy_data_root()))
}

/// Prefer the new folder; a deferred move keeps the old one for this launch only.
fn resolve(target: Option<PathBuf>, legacy: Option<PathBuf>) -> Resolved {
    let Some(target) = target else {
        return Resolved {
            root: None,
            legacy_move: LegacyDataMove::NotNeeded,
        };
    };
    let Some(legacy) = legacy else {
        return Resolved {
            root: Some(target),
            legacy_move: LegacyDataMove::NotNeeded,
        };
    };
    let legacy_move = move_legacy_data_root(&legacy, &target);
    Resolved {
        root: Some(if legacy_move == LegacyDataMove::Deferred {
            legacy
        } else {
            target
        }),
        legacy_move,
    }
}

/// `%USERPROFILE%\.orchestra` on Windows. Development on other platforms keeps
/// `$XDG_DATA_HOME/Orchestra` or `~/.local/share/Orchestra`.
fn default_data_root() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        absolute_env("USERPROFILE").map(|home| home.join(".orchestra"))
    }
    #[cfg(not(windows))]
    {
        absolute_env("XDG_DATA_HOME")
            .or_else(|| absolute_env("HOME").map(|home| home.join(".local/share")))
            .map(|base| base.join("Orchestra"))
    }
}

/// The pre-ADR-329 Windows folder; other platforms never move.
fn legacy_data_root() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        absolute_env("LOCALAPPDATA").map(|base| base.join("Orchestra"))
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn absolute_env(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

/// Move a real old folder onto a missing new one with a single rename. A launch racing another
/// sees the new folder and keeps it; any other failure leaves both folders untouched.
fn move_legacy_data_root(legacy: &Path, target: &Path) -> LegacyDataMove {
    if exists(target) || !is_real_directory(legacy) {
        return LegacyDataMove::NotNeeded;
    }
    if let Some(parent) = target.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return LegacyDataMove::Deferred;
        }
    }
    match std::fs::rename(legacy, target) {
        Ok(()) => LegacyDataMove::Moved,
        Err(_) if exists(target) => LegacyDataMove::NotNeeded,
        Err(_) => LegacyDataMove::Deferred,
    }
}

fn exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

fn is_real_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "orchestra-data-root-{name}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&root).expect("scratch root");
        root
    }

    #[test]
    fn relocation_candidate_requires_the_selected_real_target_and_missing_legacy() {
        let root = scratch("relocation");
        let target = root.join(".orchestra");
        let legacy = root.join("Orchestra");
        std::fs::create_dir_all(&target).expect("target");
        assert_eq!(
            previous_root_candidate(&target, &legacy, Some(&target)),
            Some(legacy.clone())
        );
        assert_eq!(
            previous_root_candidate(&target, &legacy, Some(&legacy)),
            None
        );
        std::fs::create_dir_all(&legacy).expect("legacy");
        assert_eq!(
            previous_root_candidate(&target, &legacy, Some(&target)),
            None
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    /// A pre-MSIX folder becomes the new data folder with its contents, once.
    fn the_old_folder_moves_once_with_its_contents() {
        let root = scratch("move");
        let legacy = root.join("AppData").join("Orchestra");
        let target = root.join("profile").join(".orchestra");
        std::fs::create_dir_all(legacy.join("logs")).expect("legacy folder");
        std::fs::write(legacy.join("logs").join("desktop.jsonl"), b"{}\n").expect("log");

        let first = resolve(Some(target.clone()), Some(legacy.clone()));
        assert_eq!(first.legacy_move, LegacyDataMove::Moved);
        assert_eq!(first.root.as_deref(), Some(target.as_path()));
        assert_eq!(
            std::fs::read(target.join("logs").join("desktop.jsonl")).expect("moved log"),
            b"{}\n"
        );
        assert!(!exists(&legacy));

        let second = resolve(Some(target.clone()), Some(legacy));
        assert_eq!(second.legacy_move, LegacyDataMove::NotNeeded);
        assert_eq!(second.root.as_deref(), Some(target.as_path()));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    /// An existing new folder wins; the old folder is left exactly as it was.
    fn an_existing_new_folder_is_never_overwritten() {
        let root = scratch("existing");
        let legacy = root.join("Orchestra");
        let target = root.join(".orchestra");
        std::fs::create_dir_all(&legacy).expect("legacy folder");
        std::fs::write(legacy.join("old.txt"), b"old").expect("old file");
        std::fs::create_dir_all(&target).expect("new folder");

        let resolved = resolve(Some(target.clone()), Some(legacy.clone()));
        assert_eq!(resolved.legacy_move, LegacyDataMove::NotNeeded);
        assert_eq!(resolved.root.as_deref(), Some(target.as_path()));
        assert_eq!(
            std::fs::read(legacy.join("old.txt")).expect("old file kept"),
            b"old"
        );
        assert!(!exists(&target.join("old.txt")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    /// No old folder, or no usable home, leaves nothing to move.
    fn nothing_moves_without_an_old_folder() {
        let root = scratch("missing");
        let target = root.join(".orchestra");
        let resolved = resolve(Some(target.clone()), Some(root.join("Orchestra")));
        assert_eq!(resolved.legacy_move, LegacyDataMove::NotNeeded);
        assert_eq!(resolved.root.as_deref(), Some(target.as_path()));
        assert!(!exists(&target));
        assert_eq!(
            resolve(Some(target.clone()), None).root.as_deref(),
            Some(target.as_path())
        );
        assert!(resolve(None, Some(root.join("Orchestra"))).root.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    /// A link standing in for the old folder is not followed or moved.
    fn a_linked_old_folder_is_not_moved() {
        let root = scratch("link");
        let real = root.join("elsewhere");
        let legacy = root.join("Orchestra");
        let target = root.join(".orchestra");
        std::fs::create_dir_all(&real).expect("link target");
        std::os::unix::fs::symlink(&real, &legacy).expect("link");

        let resolved = resolve(Some(target.clone()), Some(legacy.clone()));
        assert_eq!(resolved.legacy_move, LegacyDataMove::NotNeeded);
        assert!(!exists(&target));
        assert!(exists(&legacy));
        let _ = std::fs::remove_dir_all(root);
    }
}
