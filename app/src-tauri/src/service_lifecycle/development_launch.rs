//! Reuse completed Development installation evidence without rereading executable bodies.
//! Signed release verification remains in service_lifecycle (ADR-225).

use super::*;
use std::time::UNIX_EPOCH;

const RECEIPT_NAME: &str = "development-launch.json";
const EXECUTABLES: [&str; 4] = [
    "orchestra-sidecar.exe",
    "orchestra-preview-node.exe",
    "orchestra-runner.exe",
    "orchestra-agent-node.exe",
];

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileStamp {
    path: PathBuf,
    size: u64,
    modified_ns: u128,
    created_ns: Option<u128>,
}

impl FileStamp {
    fn read(path: &Path) -> Result<Self, LifecycleError> {
        let metadata = fs::symlink_metadata(path).map_err(|_| LifecycleError::InvalidDescriptor)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(LifecycleError::UntrustedPayload);
        }
        Ok(Self {
            path: path
                .canonicalize()
                .map_err(|_| LifecycleError::InvalidDescriptor)?,
            size: metadata.len(),
            modified_ns: metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .ok_or(LifecycleError::InvalidDescriptor)?
                .as_nanos(),
            created_ns: metadata
                .created()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|time| time.as_nanos()),
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchReceipt {
    version: u32,
    descriptor: InstallDescriptor,
    supervisor_sha256: String,
    files: Vec<FileStamp>,
}

pub(super) struct PreparedDevelopmentPayload {
    pub descriptor: InstallDescriptor,
    pub helper: PathBuf,
    pub supervisor: PathBuf,
    pub runtime: Option<(PathBuf, String)>,
}

impl NativeServiceLifecycle {
    /// The refresh launcher runs this before opening the GUI. Legacy/unprepared starts
    /// can still prepare once; an absent performance receipt never strands the service.
    pub(crate) fn prepare_development_installation(&self) -> Result<(), LifecycleError> {
        if !cfg!(feature = "development-bundle") {
            return Err(LifecycleError::Unavailable);
        }
        let executable = std::env::current_exe().map_err(|_| LifecycleError::Unavailable)?;
        self.prepare_development_installation_when_stopped(
            &executable,
            crate::rendezvous_fs::load_bootstrap().is_ok(),
        )
    }

    pub(super) fn prepare_development_installation_when_stopped(
        &self,
        executable: &Path,
        service_running: bool,
    ) -> Result<(), LifecycleError> {
        // A build preparation command must not change the descriptor underneath a
        // live service. Its current PID/image binding remains valid until restart.
        if service_running {
            return Ok(());
        }
        self.prepare_development_payload(executable, false)
            .map(|_| ())
    }

    pub(super) fn prepare_development_payload(
        &self,
        executable: &Path,
        force_verify: bool,
    ) -> Result<PreparedDevelopmentPayload, LifecycleError> {
        if !force_verify {
            if let Some(mut prepared) = self.recorded_development_payload(executable) {
                let runtime = self.installed_runtime_for_manifest(&self.packaged_manifest()?)?;
                if runtime.as_ref().map(|(_, digest)| digest.as_str())
                    == prepared.descriptor.agent_runtime_sha256.as_deref()
                {
                    prepared.runtime = runtime;
                    return Ok(prepared);
                }
            }
        }
        let source_before = self.source_stamps(executable)?;
        let (descriptor, runtime) = self.prepare_development_launch()?;
        let helper = self.verified_installed_sidecar(&descriptor)?;
        let supervisor = install_runtime_supervisor_from(&self.data_root, executable)?;
        if source_before != self.source_stamps(executable)? {
            return Err(LifecycleError::UntrustedPayload);
        }
        let digest = supervisor
            .parent()
            .and_then(Path::file_name)
            .and_then(|value| value.to_str())
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let supervisor_sha256 = format!("sha256:{digest}");
        let receipt = LaunchReceipt {
            version: 1,
            files: self.payload_stamps(&descriptor, executable, &supervisor_sha256)?,
            descriptor: descriptor.clone(),
            supervisor_sha256,
        };
        // An unwritable cache must not block a successfully verified launch.
        let _ = self.write_launch_receipt(&receipt);
        Ok(PreparedDevelopmentPayload {
            descriptor,
            helper,
            supervisor,
            runtime,
        })
    }

    pub(super) fn recorded_development_payload(
        &self,
        executable: &Path,
    ) -> Option<PreparedDevelopmentPayload> {
        let install = self.data_root.join("install");
        let receipt: LaunchReceipt = serde_json::from_slice(
            &read_bounded(&install.join(RECEIPT_NAME), MAX_JOURNAL_BYTES).ok()?,
        )
        .ok()?;
        let descriptor = read_descriptor(&install.join("current.json")).ok()?;
        if receipt.version != 1
            || descriptor.trust_mode != TrustMode::Development
            || receipt.descriptor != descriptor
            || receipt.files
                != self
                    .payload_stamps(&descriptor, executable, &receipt.supervisor_sha256)
                    .ok()?
        {
            return None;
        }
        Some(PreparedDevelopmentPayload {
            helper: resolved_helper_path(&install, &descriptor).ok()?,
            supervisor: self.supervisor_path(&receipt.supervisor_sha256).ok()?,
            descriptor,
            runtime: None,
        })
    }

    fn packaged_manifest(&self) -> Result<PathBuf, LifecycleError> {
        Ok(self
            .packaged_sidecar
            .as_ref()
            .and_then(|path| path.parent())
            .ok_or(LifecycleError::Unavailable)?
            .join("agent-runtime-manifest.json"))
    }

    fn source_stamps(&self, executable: &Path) -> Result<Vec<FileStamp>, LifecycleError> {
        let packaged = self
            .packaged_sidecar
            .as_ref()
            .ok_or(LifecycleError::Unavailable)?;
        if packaged.file_name().and_then(|name| name.to_str()) != Some(EXECUTABLES[0]) {
            return Err(LifecycleError::InvalidDescriptor);
        }
        let directory = packaged.parent().ok_or(LifecycleError::InvalidDescriptor)?;
        let mut files = EXECUTABLES
            .iter()
            .map(|name| FileStamp::read(&directory.join(name)))
            .collect::<Result<Vec<_>, _>>()?;
        files.push(FileStamp::read(&self.packaged_manifest()?)?);
        files.push(FileStamp::read(executable)?);
        Ok(files)
    }

    fn supervisor_path(&self, digest: &str) -> Result<PathBuf, LifecycleError> {
        if !is_sha256(digest) {
            return Err(LifecycleError::InvalidDescriptor);
        }
        let root = self.data_root.join("runtime-supervisor");
        let directory = root.join(&digest[7..]);
        for path in [&root, &directory] {
            let metadata =
                fs::symlink_metadata(path).map_err(|_| LifecycleError::InvalidDescriptor)?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(LifecycleError::UntrustedPayload);
            }
        }
        Ok(directory.join("orchestra-runtime-supervisor.exe"))
    }

    fn payload_stamps(
        &self,
        descriptor: &InstallDescriptor,
        executable: &Path,
        supervisor_digest: &str,
    ) -> Result<Vec<FileStamp>, LifecycleError> {
        let mut files = self.source_stamps(executable)?;
        let install = self.data_root.join("install");
        let helper = resolved_helper_path(&install, descriptor)?;
        if helper.file_name().and_then(|name| name.to_str()) != Some(EXECUTABLES[0]) {
            return Err(LifecycleError::UntrustedPayload);
        }
        let directory = helper.parent().ok_or(LifecycleError::InvalidDescriptor)?;
        let canonical_install = install
            .canonicalize()
            .map_err(|_| LifecycleError::InvalidDescriptor)?;
        for name in EXECUTABLES {
            let stamp = FileStamp::read(&directory.join(name))?;
            if !stamp.path.starts_with(&canonical_install) {
                return Err(LifecycleError::UntrustedPayload);
            }
            files.push(stamp);
        }
        files.push(FileStamp::read(&self.supervisor_path(supervisor_digest)?)?);
        Ok(files)
    }

    fn write_launch_receipt(&self, receipt: &LaunchReceipt) -> Result<(), LifecycleError> {
        let install = self.data_root.join("install");
        let temporary = install.join(format!(
            "development-launch.{}.tmp",
            uuid::Uuid::new_v4().simple()
        ));
        let result = (|| {
            let bytes =
                serde_json::to_vec(receipt).map_err(|_| LifecycleError::InvalidDescriptor)?;
            if bytes.len() as u64 > MAX_JOURNAL_BYTES {
                return Err(LifecycleError::InvalidDescriptor);
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)
                .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
            drop(file);
            promote_descriptor(&temporary, &install.join(RECEIPT_NAME))
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }
}
