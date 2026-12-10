//! Native-only inventory of the human's desktop Codex installs (FR-RUNTIME-002/005/006).
//!
//! Folder names are opaque installation identities, never versions. The service probes
//! these exact executables alongside its other candidates and chooses the observed version.

#[cfg(any(windows, test))]
use std::fs::{self, Metadata};
#[cfg(any(windows, test))]
use std::io;
#[cfg(any(windows, test))]
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;
use std::process::Command;

const INVENTORY_ENV: &str = "ORCHESTRA_CODEX_INSTALLED_CANDIDATES";
/// Fixed private environment contract, below Windows' single-variable environment ceiling.
#[cfg(any(windows, test))]
const MAX_INVENTORY_BYTES: usize = 16 * 1024;
#[cfg(any(windows, test))]
const MAX_CANDIDATES: usize = 32;
#[cfg(any(windows, test))]
const MAX_DIRECTORY_ENTRIES: usize = 256;

/// Ambient inventory is never trusted. Missing, linked or oversized installs do not gate startup.
pub(crate) fn apply_service_environment(command: &mut Command) {
    #[cfg(windows)]
    let observed = std::env::var_os("LOCALAPPDATA")
        .and_then(|local| installation_inventory(Path::new(&local)).ok());
    #[cfg(not(windows))]
    let observed: Option<String> = None;
    apply_observation(command, observed.as_deref());
}

fn apply_observation(command: &mut Command, observed: Option<&str>) {
    command.env_remove(INVENTORY_ENV);
    if let Some(observed) = observed {
        command.env(INVENTORY_ENV, observed);
    }
}

/// Scan one fixed installation directory, never PATH, project files or account records.
#[cfg(any(windows, test))]
fn installation_inventory(local_app_data: &Path) -> io::Result<String> {
    encode_inventory(&installation_candidates(local_app_data)?)
}

/// Fresh, read-only observation for the verified headless helper (ADR-459).
/// Serialize the complete observation before writing so refusals never publish a partial list.
#[cfg(any(windows, test))]
pub(crate) fn write_installation_inventory(
    local_app_data: &Path,
    writer: &mut impl io::Write,
) -> io::Result<()> {
    let candidates = installation_candidates(local_app_data)?;
    let response = encode_inventory_response(&candidates)?;
    writer.write_all(response.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

#[cfg(any(windows, test))]
fn installation_candidates(local_app_data: &Path) -> io::Result<Vec<String>> {
    if !local_app_data.is_absolute() {
        return Err(invalid_inventory());
    }
    reject_links(local_app_data)?;
    if !fs::symlink_metadata(local_app_data)?.is_dir() {
        return Err(invalid_inventory());
    }
    let mut root = local_app_data.to_path_buf();
    for component in ["OpenAI", "Codex", "bin"] {
        root.push(component);
        match fs::symlink_metadata(&root) {
            Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => {}
            // A valid local data directory with no desktop install still permits npm/PATH Codex.
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
            _ => return Err(invalid_inventory()),
        }
    }
    let mut candidates = Vec::new();
    for (index, entry) in fs::read_dir(&root)?.enumerate() {
        if index >= MAX_DIRECTORY_ENTRIES {
            return Err(invalid_inventory());
        }
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.is_empty()
            || name.len() > 128
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            continue;
        }
        let folder = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&folder) else {
            continue;
        };
        if !metadata.is_dir() || is_link(&metadata) {
            continue;
        }
        let executable = folder.join("codex.exe");
        let Ok(before) = fs::symlink_metadata(&executable) else {
            continue;
        };
        if !before.is_file() || before.len() == 0 || is_link(&before) {
            continue;
        }
        if reject_links(&executable).is_err() {
            continue;
        }
        let Ok(canonical) = executable.canonicalize() else {
            continue;
        };
        // Recheck custody after resolving the path; native observation grants no execution authority.
        if reject_links(&executable).is_err() || reject_links(&canonical).is_err() {
            continue;
        }
        let Ok(after) = fs::symlink_metadata(&executable) else {
            continue;
        };
        if !after.is_file()
            || is_link(&after)
            || before.len() != after.len()
            || before.modified().ok() != after.modified().ok()
        {
            continue;
        }
        let Some(program) = canonical.to_str() else {
            continue;
        };
        candidates.push(program.to_owned());
        if candidates.len() > MAX_CANDIDATES {
            return Err(invalid_inventory());
        }
    }
    // Stable serialization is not version precedence: every admitted candidate reaches the service.
    candidates.sort_unstable();
    Ok(candidates)
}

#[cfg(any(windows, test))]
fn encode_inventory(candidates: &[String]) -> io::Result<String> {
    if candidates.len() > MAX_CANDIDATES {
        return Err(invalid_inventory());
    }
    let json = serde_json::to_string(candidates).map_err(|_| invalid_inventory())?;
    if json.len() > MAX_INVENTORY_BYTES {
        return Err(invalid_inventory());
    }
    Ok(json)
}

#[cfg(any(windows, test))]
fn encode_inventory_response(candidates: &[String]) -> io::Result<String> {
    if candidates.len() > MAX_CANDIDATES {
        return Err(invalid_inventory());
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct InventoryResponse<'a> {
        schema_version: u8,
        candidates: &'a [String],
    }
    let json = serde_json::to_string(&InventoryResponse {
        schema_version: 1,
        candidates,
    })
    .map_err(|_| invalid_inventory())?;
    // The headless response's whole frame, including its newline, shares the IPC ceiling.
    if json.len() + 1 > MAX_INVENTORY_BYTES {
        return Err(invalid_inventory());
    }
    Ok(json)
}

#[cfg(any(windows, test))]
fn reject_links(path: &Path) -> io::Result<()> {
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)?;
        if is_link(&metadata) {
            return Err(invalid_inventory());
        }
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(any(windows, test))]
fn invalid_inventory() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "CODEX_INSTALLATION_INVENTORY_INVALID",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static FIXTURE_ID: AtomicUsize = AtomicUsize::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "orchestra-installed-codex-{}-{}",
                std::process::id(),
                FIXTURE_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(root.join("OpenAI/Codex/bin")).expect("create inventory fixture");
            Self(root)
        }
        fn bin(&self) -> PathBuf {
            self.0.join("OpenAI/Codex/bin")
        }
        fn install(&self, identity: &str) -> PathBuf {
            let directory = self.bin().join(identity);
            fs::create_dir(&directory).expect("create exact desktop install");
            let executable = directory.join("codex.exe");
            fs::write(&executable, b"native fixture is never executed")
                .expect("write fixture binary");
            executable
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn fr_runtime_002_lists_every_direct_desktop_install_without_path_or_folder_ranking() {
        let fixture = Fixture::new();
        let first = fixture.install("e78bad9887fa50cf");
        let second = fixture.install("d6efb6feb729707e");
        let observed: Vec<String> =
            serde_json::from_str(&installation_inventory(&fixture.0).unwrap()).unwrap();
        assert_eq!(observed.len(), 2);
        assert!(observed.contains(&first.canonicalize().unwrap().to_str().unwrap().to_owned()));
        assert!(observed.contains(&second.canonicalize().unwrap().to_str().unwrap().to_owned()));
        assert_eq!(
            fs::read(first).unwrap(),
            b"native fixture is never executed"
        );
        assert_eq!(
            fs::read(second).unwrap(),
            b"native fixture is never executed"
        );
    }

    #[test]
    fn fr_runtime_002_fresh_headless_inventory_observes_replaced_install_without_executing_it() {
        let fixture = Fixture::new();
        let old = fixture.install("old-install");
        let read = || {
            let mut output = Vec::new();
            write_installation_inventory(&fixture.0, &mut output).unwrap();
            assert_eq!(output.last(), Some(&b'\n'));
            assert!(output.len() <= MAX_INVENTORY_BYTES);
            let response: serde_json::Value = serde_json::from_slice(&output).unwrap();
            assert_eq!(response["schemaVersion"], 1);
            assert_eq!(response.as_object().unwrap().len(), 2);
            response["candidates"].clone()
        };
        assert_eq!(read(), serde_json::json!([old.canonicalize().unwrap()]));
        fs::remove_file(&old).unwrap();
        fs::remove_dir(old.parent().unwrap()).unwrap();
        let new = fixture.install("new-install");
        assert_eq!(read(), serde_json::json!([new.canonicalize().unwrap()]));
        assert_eq!(fs::read(new).unwrap(), b"native fixture is never executed");
    }

    #[test]
    fn fr_runtime_006_valid_local_data_without_desktop_installs_reports_an_empty_inventory() {
        let fixture = Fixture::new();
        for directory in ["OpenAI/Codex/bin", "OpenAI/Codex", "OpenAI"] {
            fs::remove_dir(fixture.0.join(directory)).unwrap();
            assert_eq!(installation_inventory(&fixture.0).unwrap(), "[]");
            let mut output = Vec::new();
            write_installation_inventory(&fixture.0, &mut output).unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&output).unwrap(),
                serde_json::json!({"schemaVersion": 1, "candidates": []})
            );
        }
        fs::write(fixture.0.join("OpenAI"), b"not a directory").unwrap();
        assert!(installation_inventory(&fixture.0).is_err());
        let mut output = Vec::new();
        assert!(write_installation_inventory(&fixture.0.join("missing"), &mut output).is_err());
        assert!(output.is_empty());
    }

    #[test]
    fn nfr_sec_001_headless_inventory_refuses_whole_oversized_or_unavailable_observations() {
        let fixture = Fixture::new();
        let mut output = Vec::new();
        assert!(write_installation_inventory(&fixture.0.join("missing"), &mut output).is_err());
        assert!(output.is_empty());
        for index in 0..=MAX_CANDIDATES {
            fixture.install(&format!("fixture-{index}"));
        }
        assert!(write_installation_inventory(&fixture.0, &mut output).is_err());
        assert!(output.is_empty());
        assert!(encode_inventory_response(&["x".repeat(MAX_INVENTORY_BYTES)]).is_err());
        assert!(encode_inventory_response(&vec![String::new(); MAX_CANDIDATES + 1]).is_err());
        let envelope_overhead = encode_inventory_response(&[String::new()]).unwrap().len() + 1;
        assert!(
            encode_inventory_response(&["x".repeat(MAX_INVENTORY_BYTES - envelope_overhead)])
                .is_ok()
        );
        assert!(encode_inventory_response(&[
            "x".repeat(MAX_INVENTORY_BYTES - envelope_overhead + 1)
        ])
        .is_err());
    }

    #[test]
    fn fr_runtime_006_missing_empty_malformed_and_wrapper_installs_do_not_become_candidates() {
        let fixture = Fixture::new();
        assert_eq!(installation_inventory(&fixture.0).unwrap(), "[]");
        for folder in ["missing", "wrapper-only", "empty", "unsafe$identity"] {
            fs::create_dir(fixture.bin().join(folder)).unwrap();
        }
        fs::write(
            fixture.bin().join("wrapper-only/codex.cmd"),
            b"do not execute",
        )
        .unwrap();
        fs::write(fixture.bin().join("empty/codex.exe"), b"").unwrap();
        fs::write(
            fixture.bin().join("unsafe$identity/codex.exe"),
            b"not admitted",
        )
        .unwrap();
        fs::write(
            fixture.bin().join("codex.exe"),
            b"root alias is not an install",
        )
        .unwrap();
        assert_eq!(installation_inventory(&fixture.0).unwrap(), "[]");
        assert!(installation_inventory(Path::new("relative")).is_err());
        assert!(installation_inventory(&fixture.0.join("missing-local-data")).is_err());
    }

    #[test]
    fn nfr_sec_001_native_inventory_replaces_ambient_metadata_and_preserves_exact_override() {
        let fixture = Fixture::new();
        fixture.install("native-observed");
        let inventory = installation_inventory(&fixture.0).unwrap();
        let mut command = Command::new("unlaunched-sidecar");
        command
            .env(INVENTORY_ENV, "forged-inventory")
            .env("ORCHESTRA_CODEX_BIN", "exact-human-override");
        apply_observation(&mut command, Some(&inventory));
        let actual = command
            .get_envs()
            .find(|(key, _)| *key == INVENTORY_ENV)
            .unwrap()
            .1
            .unwrap();
        assert_eq!(actual.to_str(), Some(inventory.as_str()));
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "ORCHESTRA_CODEX_BIN"
                && value.unwrap() == "exact-human-override"));
        apply_observation(&mut command, None);
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == INVENTORY_ENV)
                .unwrap()
                .1,
            None
        );
    }

    #[test]
    fn nfr_sec_001_candidate_and_directory_inventory_bounds_never_publish_a_partial_list() {
        let fixture = Fixture::new();
        for index in 0..MAX_CANDIDATES {
            fixture.install(&format!("fixture-{index}"));
        }
        let observed: Vec<String> =
            serde_json::from_str(&installation_inventory(&fixture.0).unwrap()).unwrap();
        assert_eq!(observed.len(), MAX_CANDIDATES);
        fixture.install("one-too-many");
        assert!(installation_inventory(&fixture.0).is_err());
        assert!(
            encode_inventory(&["\u{e9}".repeat(MAX_INVENTORY_BYTES / 2)]).is_err(),
            "the IPC limit counts serialized UTF-8 bytes, not characters"
        );
        let directory_fixture = Fixture::new();
        for index in 0..=MAX_DIRECTORY_ENTRIES {
            fs::write(
                directory_fixture.bin().join(format!("unrelated-{index}")),
                b"x",
            )
            .unwrap();
        }
        assert!(installation_inventory(&directory_fixture.0).is_err());
    }

    #[test]
    fn nfr_sec_001_linked_install_or_ancestor_is_not_observed_without_admin_rights() {
        let fixture = Fixture::new();
        fixture.install("genuine");
        let outside = Fixture::new();
        let outside_binary = outside.install("outside");
        let junction = fixture.bin().join("linked-install");
        #[cfg(windows)]
        {
            let result = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command",
                "New-Item -ItemType Junction -Path $env:ORCHESTRA_CODEX_TEST_LINK -Target $env:ORCHESTRA_CODEX_TEST_SOURCE -ErrorAction Stop | Out-Null"])
                .env("ORCHESTRA_CODEX_TEST_LINK", &junction)
                .env("ORCHESTRA_CODEX_TEST_SOURCE", outside_binary.parent().unwrap())
                .output().expect("create unprivileged fixture junction");
            assert!(result.status.success(), "junction fixture failed");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(outside_binary.parent().unwrap(), &junction).unwrap();
        let observed: Vec<String> =
            serde_json::from_str(&installation_inventory(&fixture.0).unwrap()).unwrap();
        assert_eq!(observed.len(), 1, "linked installation is omitted");

        #[cfg(windows)]
        fs::remove_dir(&junction).unwrap();
        #[cfg(not(windows))]
        fs::remove_file(&junction).unwrap();
        let ancestor = fixture.0.join("linked-local-data");
        #[cfg(windows)]
        {
            let result = Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command",
                "New-Item -ItemType Junction -Path $env:ORCHESTRA_CODEX_TEST_LINK -Target $env:ORCHESTRA_CODEX_TEST_SOURCE -ErrorAction Stop | Out-Null"])
                .env("ORCHESTRA_CODEX_TEST_LINK", &ancestor)
                .env("ORCHESTRA_CODEX_TEST_SOURCE", &outside.0)
                .output().expect("create unprivileged ancestor junction");
            assert!(result.status.success(), "ancestor fixture failed");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(&outside.0, &ancestor).unwrap();
        assert!(ancestor
            .join("OpenAI/Codex/bin/outside/codex.exe")
            .is_file());
        assert!(
            installation_inventory(&ancestor).is_err(),
            "existing linked ancestor is refused"
        );
        #[cfg(windows)]
        fs::remove_dir(&ancestor).unwrap();
        #[cfg(not(windows))]
        fs::remove_file(&ancestor).unwrap();
        assert!(outside_binary.is_file(), "outside files are preserved");
    }
}
