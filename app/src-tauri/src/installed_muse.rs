//! Observe the human's installed Muse Code without executing its updater (FR-RUNTIME-002/005).
//!
//! Only the installation's bounded version marker selects its direct executable. The native
//! sidecar receives that executable and its observed digest; authentication remains Muse-owned.

#[cfg(any(windows, test))]
use std::fs::{self, File, Metadata};
#[cfg(any(windows, test))]
use std::io::{self, Read};
#[cfg(any(windows, test))]
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

#[cfg(any(windows, test))]
use sha2::{Digest, Sha256};

#[cfg(any(windows, test))]
const MAX_VERSION_BYTES: u64 = 96;
const BINARY_ENV: &str = "ORCHESTRA_MUSE_CODE_BIN";
const DIGEST_ENV: &str = "ORCHESTRA_MUSE_CODE_SHA256";
const CONFIG_HOME_ENV: &str = "ORCHESTRA_MUSE_CONFIG_HOME";

#[derive(Debug, PartialEq, Eq)]
struct InstalledMuse {
    executable: PathBuf,
    sha256: String,
    config_home: Option<PathBuf>,
}

/// Export native-observed coordinates only. A missing or changed installation never blocks
/// Orchestra startup and never substitutes a wrapper, PATH result or ambient executable.
pub(crate) fn apply_service_environment(command: &mut Command) {
    #[cfg(windows)]
    let installed = std::env::var_os("LOCALAPPDATA").and_then(|local| {
        let config_home = human_config_home(
            std::env::var_os("XDG_CONFIG_HOME")
                .as_deref()
                .map(Path::new),
            std::env::var_os("USERPROFILE").as_deref().map(Path::new),
        );
        observe_installation(
            &PathBuf::from(local).join("Programs").join("muse"),
            config_home,
        )
        .ok()
    });
    #[cfg(not(windows))]
    let installed = None;
    apply_observation(command, installed.as_ref());
}

fn apply_observation(command: &mut Command, installed: Option<&InstalledMuse>) {
    command
        .env_remove(BINARY_ENV)
        .env_remove(DIGEST_ENV)
        .env_remove(CONFIG_HOME_ENV);
    if let Some(installed) = installed {
        command
            .env(BINARY_ENV, &installed.executable)
            .env(DIGEST_ENV, &installed.sha256);
        if let Some(config_home) = &installed.config_home {
            // This is a private directory, never token material. The ACP child reads its own
            // existing credentials and the app never copies or changes the account.
            command.env(CONFIG_HOME_ENV, config_home);
        }
    }
}

/// Fresh bounded observation for the verified read-only headless helper. Never launch Muse's updater.
#[cfg(any(windows, test))]
pub(crate) fn write_installation_inventory(
    local_app_data: &Path,
    config_home: Option<&Path>,
    profile: Option<&Path>,
    writer: &mut impl io::Write,
) -> io::Result<()> {
    if !local_app_data.is_absolute() {
        return Err(invalid_installation());
    }
    reject_links(local_app_data)?;
    if !fs::symlink_metadata(local_app_data)?.is_dir() {
        return Err(invalid_installation());
    }
    let root = local_app_data.join("Programs").join("muse");
    reject_links(&root)?;
    let installation = match fs::symlink_metadata(&root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
        Ok(metadata) if metadata.is_dir() => Some(observe_installation(
            &root,
            human_config_home(config_home, profile),
        )?),
        _ => return Err(invalid_installation()),
    };
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Installation<'a> {
        executable: &'a Path,
        sha256: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        config_home: Option<&'a Path>,
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Inventory<'a> {
        schema_version: u8,
        installation: Option<Installation<'a>>,
    }
    let response = serde_json::to_vec(&Inventory {
        schema_version: 1,
        installation: installation.as_ref().map(|value| Installation {
            executable: &value.executable,
            sha256: &value.sha256,
            config_home: value.config_home.as_deref(),
        }),
    })
    .map_err(|_| invalid_installation())?;
    // Serialize the full frame before writing; errors cannot expose a partial observation.
    if response.len() + 1 > 16 * 1024 {
        return Err(invalid_installation());
    }
    writer.write_all(&response)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

#[cfg(any(windows, test))]
fn observe_installation(root: &Path, config_home: Option<PathBuf>) -> io::Result<InstalledMuse> {
    if !root.is_absolute() {
        return Err(invalid_installation());
    }
    let marker = root.join(".muse-version");
    let version = read_version(&marker)?;
    let executable = root.join(format!("muse-bin-{version}.exe"));
    reject_links(&executable)?;
    let before = fs::symlink_metadata(&executable)?;
    if !before.is_file() || before.len() == 0 {
        return Err(invalid_installation());
    }
    let mut input = File::open(&executable)?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let length = input.read(&mut buffer)?;
        if length == 0 {
            break;
        }
        digest.update(&buffer[..length]);
    }
    reject_links(&executable)?;
    let after = fs::symlink_metadata(&executable)?;
    if before.len() != after.len()
        || before.modified()? != after.modified()?
        || version != read_version(&marker)?
    {
        return Err(invalid_installation());
    }
    Ok(InstalledMuse {
        executable: executable.canonicalize()?,
        sha256: format!("sha256:{:x}", digest.finalize()),
        config_home,
    })
}

#[cfg(any(windows, test))]
fn read_version(marker: &Path) -> io::Result<String> {
    reject_links(marker)?;
    let metadata = fs::symlink_metadata(marker)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_VERSION_BYTES {
        return Err(invalid_installation());
    }
    let mut version = String::new();
    File::open(marker)?
        .take(MAX_VERSION_BYTES + 1)
        .read_to_string(&mut version)?;
    if version.len() as u64 > MAX_VERSION_BYTES {
        return Err(invalid_installation());
    }
    let version = version.trim();
    if !valid_version(version) {
        return Err(invalid_installation());
    }
    Ok(version.to_owned())
}

#[cfg(any(windows, test))]
fn valid_version(version: &str) -> bool {
    let Some((release, revision)) = version.split_once("-R") else {
        return false;
    };
    let release: Vec<_> = release.split('.').collect();
    let revision: Vec<_> = revision.split('.').collect();
    release.len() == 3
        && (revision.len() == 1 || revision.len() == 2)
        && release
            .iter()
            .chain(&revision)
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Preserve the installed host's documented config home for existing login and settings.
/// The launcher's MUSE_AUTH_PATH controls downloads only and is not native runtime auth.
#[cfg(any(windows, test))]
fn human_config_home(config_home: Option<&Path>, profile: Option<&Path>) -> Option<PathBuf> {
    let path = config_home
        .filter(|path| !path.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .or_else(|| profile.map(|root| root.join(".config")))?;
    if !path.is_absolute() || reject_links(&path).is_err() {
        return None;
    }
    Some(path)
}

#[cfg(any(windows, test))]
fn reject_links(path: &Path) -> io::Result<()> {
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) if is_link(&metadata) => return Err(invalid_installation()),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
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
fn invalid_installation() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "MUSE_INSTALLATION_INVALID")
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
                "orchestra-installed-muse-{}-{}",
                std::process::id(),
                FIXTURE_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).expect("create fixture");
            Self(root)
        }

        fn install(&self, version: &str) {
            fs::write(self.0.join(".muse-version"), version).expect("write version");
            fs::write(self.0.join(format!("muse-bin-{version}.exe")), b"abc")
                .expect("write direct binary");
            fs::write(
                self.0.join("muse.cmd"),
                b"fixture updater must never execute",
            )
            .expect("write unused wrapper");
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn fr_runtime_002_headless_inventory_refreshes_marker_and_digest_without_running_updater() {
        let local = Fixture::new();
        let root = local.0.join("Programs").join("muse");
        fs::create_dir_all(&root).unwrap();
        let config_home = local.0.join("config");
        fs::create_dir_all(config_home.join("muse")).unwrap();
        let account = config_home.join("muse/auth.json");
        fs::write(&account, b"private fixture stays untouched").unwrap();
        let observe = || {
            let mut output = Vec::new();
            write_installation_inventory(&local.0, Some(&config_home), None, &mut output).unwrap();
            assert_eq!(output.last(), Some(&b'\n'));
            assert!(output.len() <= 16 * 1024);
            serde_json::from_slice::<serde_json::Value>(&output).unwrap()
        };
        fs::write(root.join(".muse-version"), "1.4.6-R6000.1").unwrap();
        fs::write(root.join("muse-bin-1.4.6-R6000.1.exe"), b"abc").unwrap();
        fs::write(root.join("muse.cmd"), b"never execute updater").unwrap();
        let first = observe();
        assert_eq!(first["schemaVersion"], 1);
        assert_eq!(
            first["installation"]["configHome"],
            serde_json::json!(config_home)
        );
        assert_eq!(
            first["installation"]["sha256"],
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        fs::write(root.join(".muse-version"), "1.5.0-R6100").unwrap();
        fs::write(root.join("muse-bin-1.5.0-R6100.exe"), b"updated fixture").unwrap();
        let updated = observe();
        assert_ne!(
            first["installation"]["executable"],
            updated["installation"]["executable"]
        );
        assert_ne!(
            first["installation"]["sha256"],
            updated["installation"]["sha256"]
        );
        assert_eq!(
            fs::read(account).unwrap(),
            b"private fixture stays untouched"
        );
        fs::write(root.join(".muse-version"), "../muse.cmd").unwrap();
        let mut output = Vec::new();
        assert!(write_installation_inventory(&local.0, None, None, &mut output).is_err());
        assert!(output.is_empty());
        assert!(
            write_installation_inventory(Path::new("relative"), None, None, &mut output).is_err()
        );
        assert!(
            write_installation_inventory(&local.0.join("missing"), None, None, &mut output)
                .is_err()
        );
        let absent = Fixture::new();
        write_installation_inventory(&absent.0, None, None, &mut output).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&output).unwrap(),
            serde_json::json!({"schemaVersion": 1, "installation": null})
        );
    }

    #[test]
    fn fr_runtime_002_observes_exact_direct_binary_and_pins_bytes_without_path() {
        let fixture = Fixture::new();
        fixture.install("1.4.6-R6000.1");
        let observed = observe_installation(&fixture.0, None).expect("observe direct installation");
        assert_eq!(
            observed.executable,
            fixture
                .0
                .join("muse-bin-1.4.6-R6000.1.exe")
                .canonicalize()
                .unwrap()
        );
        assert_eq!(
            observed.sha256,
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        fixture.install("1.5.0-R6100");
        let updated =
            observe_installation(&fixture.0, None).expect("observe newly selected version");
        assert_ne!(updated.executable, observed.executable);
        assert!(
            observed.executable.is_file(),
            "existing launch stays pinned to retained old bytes"
        );
    }

    #[test]
    fn nfr_sec_001_rejects_wrapper_substitution_and_invalid_version_markers() {
        let fixture = Fixture::new();
        fixture.install("1.4.6-R6000.1");
        for value in [
            "../muse.cmd",
            "1.4.6-R6000.1.exe",
            "1.4.6-R6000/../../muse.cmd",
            "1.4.6",
            "1.4.6-R",
            "1.4.6-R6000.1.2",
            "1.4.6-R6000\n1.4.6-R6000",
            "",
        ] {
            assert!(!valid_version(value), "refuse {value:?}");
            fs::write(fixture.0.join(".muse-version"), value).unwrap();
            assert!(observe_installation(&fixture.0, None).is_err());
        }
        fs::write(fixture.0.join(".muse-version"), " ".repeat(200)).unwrap();
        assert!(observe_installation(&fixture.0, None).is_err());
        fs::write(fixture.0.join(".muse-version"), "9.9.9-R9999").unwrap();
        assert!(
            observe_installation(&fixture.0, None).is_err(),
            "never fall back to wrapper"
        );
        fixture.install("1.4.6-R6000.1");
        let linked_fixture = Fixture::new();
        let junction = linked_fixture.0.join("muse-linked");
        #[cfg(windows)]
        {
            let result = Command::new("powershell.exe")
                .args([
                    "-NoProfile", "-NonInteractive", "-Command",
                    "New-Item -ItemType Junction -Path $env:ORCHESTRA_MUSE_TEST_JUNCTION -Target $env:ORCHESTRA_MUSE_TEST_SOURCE -ErrorAction Stop | Out-Null",
                ])
                .env("ORCHESTRA_MUSE_TEST_JUNCTION", &junction)
                .env("ORCHESTRA_MUSE_TEST_SOURCE", &fixture.0)
                .output()
                .expect("create unprivileged test junction");
            assert!(result.status.success(), "junction fixture failed");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(&fixture.0, &junction).unwrap();
        assert_eq!(
            fs::read(junction.join(".muse-version")).unwrap(),
            b"1.4.6-R6000.1"
        );
        assert!(
            observe_installation(&junction, None).is_err(),
            "refuse linked installation ancestor"
        );
        assert_eq!(human_config_home(Some(&junction), None), None);
        #[cfg(windows)]
        fs::remove_dir(&junction).unwrap();
        #[cfg(not(windows))]
        fs::remove_file(&junction).unwrap();
    }

    #[test]
    fn fr_runtime_005_preserves_human_config_home_without_reading_account() {
        let fixture = Fixture::new();
        let config_home = fixture.0.join("config");
        let profile = fixture.0.join("human");
        fs::create_dir_all(config_home.join("muse")).unwrap();
        let selected = config_home.join("muse/auth.json");
        fs::write(&selected, b"private-account-fixture").unwrap();
        assert_eq!(
            human_config_home(Some(&config_home), Some(&profile)),
            Some(config_home.clone())
        );
        assert_eq!(
            human_config_home(None, Some(&profile)),
            Some(profile.join(".config"))
        );
        assert_eq!(
            human_config_home(Some(Path::new("relative")), Some(&profile)),
            None
        );
        assert_eq!(
            human_config_home(Some(Path::new("")), Some(&profile)),
            Some(profile.join(".config"))
        );
        assert_eq!(fs::read(&selected).unwrap(), b"private-account-fixture");
        fixture.install("1.4.6-R6000.1");
        let installed = observe_installation(&fixture.0, Some(config_home.clone())).unwrap();
        let mut command = Command::new("synthetic-sidecar");
        command
            .env(BINARY_ENV, "ambient-wrapper")
            .env(DIGEST_ENV, "ambient-digest")
            .env(CONFIG_HOME_ENV, "ambient-config-home");
        apply_observation(&mut command, Some(&installed));
        let environment: std::collections::HashMap<_, _> = command.get_envs().collect();
        assert_eq!(
            environment[std::ffi::OsStr::new(BINARY_ENV)],
            Some(installed.executable.as_os_str())
        );
        assert_eq!(
            environment[std::ffi::OsStr::new(CONFIG_HOME_ENV)],
            Some(config_home.as_os_str())
        );
        apply_observation(&mut command, None);
        assert!(
            command.get_envs().all(|(_, value)| value.is_none()),
            "damaged installation removes all ambient coordinates"
        );
    }
}
