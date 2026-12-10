//! Native sidecar lifecycle capability (ADR-021 §§3, 5, 7).
//!
//! The renderer can request a named operation and observe its durable progress, but it
//! cannot supply an executable, path, argument, or state transition. A release-pinned
//! helper is resolved from the per-user install descriptor, hash-verified, and launched
//! with a fixed argument vocabulary. The P2-28 journal remains recovery authority.

#[cfg(windows)]
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Write};
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
};

use crate::diagnostics::{NativeDiagnostics, SidecarExitListener};
#[cfg(windows)]
use crate::release_trust::{
    verify_installed_release, verify_release, verify_release_with_time_recovery, Channel,
    MeasuredArtifact, MeasuredArtifacts, SignedTimeRecovery,
};
use crate::release_trust::{VerificationError, VerifiedRelease};
use crate::remote_pairing_credentials::CredentialBrokerLaunch;
use crate::runtime_dependencies::{expected_runtime, RuntimeDependencyError};
mod development_launch;
#[cfg(windows)]
use crate::windows_release_trust::{
    ReleaseTrustStoreError, WindowsManifestSignatureVerifier, WindowsNativeSignatureVerifier,
    WindowsReleaseTrustStore, WindowsTimeRecoverySignatureVerifier,
};

const MAX_DESCRIPTOR_BYTES: u64 = 16 * 1024;
const MAX_JOURNAL_BYTES: u64 = 32 * 1024;
const MAX_RELEASE_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_RELEASE_SIGNATURE_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LifecycleOperation {
    Install,
    Start,
    Repair,
    Stop,
    Upgrade,
}

impl LifecycleOperation {
    fn argument(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Start => "start",
            Self::Repair => "repair",
            Self::Stop => "stop",
            Self::Upgrade => "upgrade",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleObservation {
    pub state: String,
    pub generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleRequestAccepted {
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LifecycleError {
    Unavailable,
    InvalidRequest,
    InvalidDescriptor,
    UntrustedPayload,
    ReleaseTrustUnavailable,
    ReleaseTrustStateMalformed,
    ReleaseVerification(VerificationError),
    ReleaseTrustPersistFailed,
    ConfirmationPersistFailed,
    HelperLaunchFailed,
    JournalInvalid,
}

impl LifecycleError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable => "SERVICE_LIFECYCLE_UNAVAILABLE",
            Self::InvalidRequest => "SERVICE_LIFECYCLE_INVALID_REQUEST",
            Self::InvalidDescriptor => "SERVICE_INSTALL_DESCRIPTOR_INVALID",
            Self::UntrustedPayload => "SERVICE_HELPER_UNTRUSTED",
            Self::ReleaseTrustUnavailable => "SERVICE_RELEASE_TRUST_UNAVAILABLE",
            Self::ReleaseTrustStateMalformed => "RELEASE_TRUST_STATE_MALFORMED",
            Self::ReleaseVerification(error) => error.code(),
            Self::ReleaseTrustPersistFailed => "RELEASE_TRUST_STATE_PERSIST_FAILED",
            Self::ConfirmationPersistFailed => "SERVICE_CONFIRMATION_PERSIST_FAILED",
            Self::HelperLaunchFailed => "SERVICE_HELPER_LAUNCH_FAILED",
            Self::JournalInvalid => "SERVICE_LIFECYCLE_JOURNAL_INVALID",
        }
    }
}

#[cfg(windows)]
fn map_release_trust_store_error(error: ReleaseTrustStoreError) -> LifecycleError {
    match error {
        ReleaseTrustStoreError::Unavailable => LifecycleError::ReleaseTrustUnavailable,
        ReleaseTrustStoreError::Malformed => LifecycleError::ReleaseTrustStateMalformed,
        ReleaseTrustStoreError::PersistFailed => LifecycleError::ReleaseTrustPersistFailed,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallDescriptor {
    generation: u64,
    service_version: String,
    helper_relative_path: String,
    helper_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preview_node_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runner_sha256: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "openclawNodeSha256"
    )]
    agent_node_sha256: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "openclawRuntimeSha256"
    )]
    agent_runtime_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    release_ordinal: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    release_manifest_sha256: Option<String>,
    trust_mode: TrustMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum TrustMode {
    Development,
    Release,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpgradeJournalObservation {
    operation_id: String,
    old_generation: u64,
    target_generation: u64,
    checkpoint: String,
    #[serde(default)]
    failure_code: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LifecycleConfirmationRecord<'a> {
    confirmation_id: &'a str,
    operation: &'static str,
    operation_id: &'a str,
    expected_generation: u64,
}

#[derive(Debug, PartialEq, Eq)]
struct VerifiedLaunch {
    helper: PathBuf,
    arguments: Vec<String>,
    generation: u64,
}

struct VerifiedPackagedRelease {
    release: VerifiedRelease,
    manifest_sha256: String,
    newly_accepted: bool,
}

#[derive(Clone)]
pub struct NativeServiceLifecycle {
    data_root: PathBuf,
    packaged_sidecar: Option<PathBuf>,
    request_lock: Arc<Mutex<()>>,
    validated_service_port: Arc<Mutex<Option<u16>>>,
}

impl Default for NativeServiceLifecycle {
    fn default() -> Self {
        Self {
            data_root: orchestra_data_root().unwrap_or_default(),
            packaged_sidecar: packaged_sidecar_path(),
            request_lock: Arc::new(Mutex::new(())),
            validated_service_port: Arc::new(Mutex::new(None)),
        }
    }
}

impl NativeServiceLifecycle {
    #[cfg(test)]
    fn new(data_root: PathBuf) -> Self {
        Self {
            data_root,
            packaged_sidecar: None,
            request_lock: Arc::new(Mutex::new(())),
            validated_service_port: Arc::new(Mutex::new(None)),
        }
    }

    #[cfg(test)]
    fn with_packaged_sidecar(data_root: PathBuf, packaged_sidecar: PathBuf) -> Self {
        Self {
            data_root,
            packaged_sidecar: Some(packaged_sidecar),
            request_lock: Arc::new(Mutex::new(())),
            validated_service_port: Arc::new(Mutex::new(None)),
        }
    }

    pub fn remember_validated_service_origin(
        &self,
        service_base_url: &str,
    ) -> Result<(), LifecycleError> {
        let port = exact_loopback_service_port(service_base_url)
            .ok_or(LifecycleError::InvalidDescriptor)?;
        *self
            .validated_service_port
            .lock()
            .map_err(|_| LifecycleError::Unavailable)? = Some(port);
        Ok(())
    }

    fn validated_service_port(&self) -> Result<Option<u16>, LifecycleError> {
        self.validated_service_port
            .lock()
            .map(|port| *port)
            .map_err(|_| LifecycleError::Unavailable)
    }

    pub fn observe(&self) -> Result<LifecycleObservation, LifecycleError> {
        if self.data_root.as_os_str().is_empty() {
            return Err(LifecycleError::Unavailable);
        }
        let journal_path = self.data_root.join("upgrade-journal").join("current.json");
        if journal_path.exists() {
            return read_journal_observation(&journal_path);
        }
        let descriptor_path = self.data_root.join("install").join("current.json");
        if !descriptor_path.exists() {
            return Ok(LifecycleObservation {
                state: "absent".into(),
                generation: 0,
                operation_id: None,
                reason: None,
            });
        }
        let descriptor = read_descriptor(&descriptor_path)?;
        // A descriptor proves installation, not process health. Only a completed P2-28
        // operation (which includes authenticated health) may report `ready`.
        Ok(LifecycleObservation {
            state: "stopped".into(),
            generation: descriptor.generation,
            operation_id: None,
            reason: None,
        })
    }

    /// Return the digest of the runtime manifest only after the same release trust
    /// verification used for sidecar launch has authenticated the packaged bytes.
    pub fn verified_runtime_dependency_manifest_sha256(&self) -> Result<String, LifecycleError> {
        let packaged_sidecar = self
            .packaged_sidecar
            .as_ref()
            .ok_or(LifecycleError::Unavailable)?;
        let manifest = packaged_sidecar
            .parent()
            .ok_or(LifecycleError::InvalidDescriptor)?
            .join("agent-runtime-manifest.json");
        if cfg!(feature = "development-bundle") {
            return file_sha256(&manifest);
        }
        #[cfg(windows)]
        {
            self.verify_packaged_release()?;
            file_sha256(&manifest)
        }
        #[cfg(not(windows))]
        {
            Err(LifecycleError::ReleaseTrustUnavailable)
        }
    }

    pub fn request(
        &self,
        operation: LifecycleOperation,
        confirmation_id: &str,
        diagnostics: Option<&NativeDiagnostics>,
        on_sidecar_exit: Option<SidecarExitListener>,
    ) -> Result<LifecycleRequestAccepted, LifecycleError> {
        self.request_with_credential_broker(
            operation,
            confirmation_id,
            diagnostics,
            on_sidecar_exit,
            None,
        )
    }

    pub fn request_with_credential_broker(
        &self,
        operation: LifecycleOperation,
        confirmation_id: &str,
        diagnostics: Option<&NativeDiagnostics>,
        on_sidecar_exit: Option<SidecarExitListener>,
        credential_broker: Option<&CredentialBrokerLaunch>,
    ) -> Result<LifecycleRequestAccepted, LifecycleError> {
        // Async Tauri commands can overlap. Preserve the lifecycle's former
        // single-request mutation boundary while the blocking work runs off-window.
        let _request_guard = self
            .request_lock
            .lock()
            .map_err(|_| LifecycleError::Unavailable)?;
        validate_confirmation(confirmation_id)?;
        if matches!(
            operation,
            LifecycleOperation::Install | LifecycleOperation::Start | LifecycleOperation::Repair
        ) {
            return self.request_development_start(
                operation,
                confirmation_id,
                diagnostics,
                on_sidecar_exit,
                credential_broker,
            );
        }
        if matches!(operation, LifecycleOperation::Stop) {
            // Stop requires the authenticated graceful-maintenance endpoint. Never
            // substitute an arbitrary process kill from renderer input.
            return Err(LifecycleError::Unavailable);
        }
        let operation_id = format!("upgrade-{}", uuid::Uuid::new_v4().simple());
        let launch = self.verified_launch(operation, confirmation_id, &operation_id)?;
        let confirmation_path = self.persist_confirmation(
            operation,
            confirmation_id,
            &operation_id,
            launch.generation,
        )?;
        let mut command = Command::new(launch.helper);
        command
            .args(launch.arguments)
            .env("ORCHESTRA_DATA_ROOT", &self.data_root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_credential_broker_environment(&mut command, credential_broker);
        apply_data_root_relocation_environment(&mut command, &self.data_root);
        command.env(
            "ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR",
            install_runtime_supervisor(&self.data_root)?,
        );
        configure_background_command(&mut command, diagnostics);
        let child = command.spawn().map_err(|_| {
            // The helper never received the authority, so a corrected retry may use a
            // fresh confirmation rather than leaving a misleading pending permission.
            let _ = fs::remove_file(&confirmation_path);
            LifecycleError::HelperLaunchFailed
        })?;
        crate::process_lifetime::record_spawned_lifetime(&child, diagnostics);
        if let Some(diagnostics) = diagnostics {
            diagnostics.supervise_lifecycle_helper(child, operation_id.clone());
        }
        Ok(LifecycleRequestAccepted { operation_id })
    }

    fn request_development_start(
        &self,
        operation: LifecycleOperation,
        confirmation_id: &str,
        diagnostics: Option<&NativeDiagnostics>,
        on_sidecar_exit: Option<SidecarExitListener>,
        credential_broker: Option<&CredentialBrokerLaunch>,
    ) -> Result<LifecycleRequestAccepted, LifecycleError> {
        let operation_id = format!("{}-{}", operation.argument(), uuid::Uuid::new_v4().simple());
        let (descriptor, runtime, helper, supervisor) = if cfg!(feature = "development-bundle") {
            let executable = std::env::current_exe().map_err(|_| LifecycleError::Unavailable)?;
            let prepared = self.prepare_development_payload(
                &executable,
                !matches!(operation, LifecycleOperation::Start),
            )?;
            (
                prepared.descriptor,
                prepared.runtime,
                prepared.helper,
                prepared.supervisor,
            )
        } else {
            // Release builds accept only the packaged, signed installed-payload manifest.
            // P0-22 pin absence is a typed refusal, never a development fallback.
            let (descriptor, runtime) = self.prepare_release_launch()?;
            let helper = self.verified_installed_sidecar(&descriptor)?;
            let supervisor = install_runtime_supervisor(&self.data_root)?;
            (descriptor, runtime, helper, supervisor)
        };
        // The small native companions stay installer-owned. Heavy runtime dependencies
        // are a separately verified immutable generation and may truthfully be absent.
        let preview_node_sha256 = descriptor
            .preview_node_sha256
            .clone()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let runner_sha256 = descriptor
            .runner_sha256
            .clone()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let agent_node_sha256 = descriptor
            .agent_node_sha256
            .clone()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        if runtime.as_ref().map(|(_, digest)| digest.as_str())
            != descriptor.agent_runtime_sha256.as_deref()
        {
            return Err(LifecycleError::UntrustedPayload);
        }
        let confirmation_path = self.persist_confirmation(
            operation,
            confirmation_id,
            &operation_id,
            descriptor.generation,
        )?;
        let consumed = confirmation_path.with_extension("consumed");
        fs::rename(&confirmation_path, &consumed)
            .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        let mut command = Command::new(helper);
        command
            .env("ORCHESTRA_DATA_ROOT", &self.data_root)
            .env("ORCHESTRA_PRIVATE_NODE_SHA256", preview_node_sha256)
            .env("ORCHESTRA_RUNNER_SHA256", runner_sha256)
            .env("ORCHESTRA_ACP_NODE_SHA256", agent_node_sha256)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            // Only the native observer consumes this pipe. It discards every byte
            // after recognizing fixed fatal-runtime signatures; nothing raw persists.
            .stderr(if diagnostics.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            });
        apply_credential_broker_environment(&mut command, credential_broker);
        apply_data_root_relocation_environment(&mut command, &self.data_root);
        apply_runtime_dependency_environment(&mut command, runtime.as_ref());
        crate::installed_muse::apply_service_environment(&mut command);
        crate::installed_codex::apply_service_environment(&mut command);
        command.env("ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR", supervisor);
        apply_supervised_recovery_port_environment(&mut command, self.validated_service_port()?);
        if let Some(repository) = development_repository() {
            command.env("ORCHESTRA_DEVELOPMENT_REPOSITORY", repository);
        }
        configure_background_command(&mut command, diagnostics);
        let child = command
            .spawn()
            .map_err(|_| LifecycleError::HelperLaunchFailed)?;
        crate::process_lifetime::record_spawned_lifetime(&child, diagnostics);
        if let Some(diagnostics) = diagnostics {
            diagnostics.supervise_sidecar(child, operation_id.clone(), on_sidecar_exit);
        }
        Ok(LifecycleRequestAccepted { operation_id })
    }

    #[cfg(test)]
    fn prepare_development_descriptor(&self) -> Result<InstallDescriptor, LifecycleError> {
        self.prepare_development_launch()
            .map(|(descriptor, _)| descriptor)
    }

    fn prepare_development_launch(
        &self,
    ) -> Result<(InstallDescriptor, Option<(PathBuf, String)>), LifecycleError> {
        let runtime = self.install_packaged_sidecar()?;
        let descriptor = read_descriptor(&self.data_root.join("install").join("current.json"))?;
        if !matches!(descriptor.trust_mode, TrustMode::Development) {
            return Err(LifecycleError::UntrustedPayload);
        }
        Ok((descriptor, runtime))
    }

    fn prepare_release_descriptor(&self) -> Result<InstallDescriptor, LifecycleError> {
        self.prepare_release_launch()
            .map(|(descriptor, _)| descriptor)
    }

    fn prepare_release_launch(
        &self,
    ) -> Result<(InstallDescriptor, Option<(PathBuf, String)>), LifecycleError> {
        #[cfg(windows)]
        {
            let verified = self.verify_packaged_release()?;
            let runtime = self.install_packaged_release(&verified)?;
            if verified.newly_accepted {
                WindowsReleaseTrustStore::new(&self.data_root)
                    .persist_verified_release(&verified.release)
                    .map_err(map_release_trust_store_error)?;
            }
            let descriptor = read_descriptor(&self.data_root.join("install").join("current.json"))?;
            if descriptor.trust_mode != TrustMode::Release
                || descriptor.release_ordinal != Some(verified.release.release_ordinal)
                || descriptor.release_manifest_sha256.as_deref() != Some(&verified.manifest_sha256)
            {
                return Err(LifecycleError::UntrustedPayload);
            }
            Ok((descriptor, runtime))
        }
        #[cfg(not(windows))]
        {
            Err(LifecycleError::ReleaseTrustUnavailable)
        }
    }

    #[cfg(windows)]
    fn verify_packaged_release(&self) -> Result<VerifiedPackagedRelease, LifecycleError> {
        let packaged_sidecar = self
            .packaged_sidecar
            .as_ref()
            .ok_or(LifecycleError::Unavailable)?;
        let packaged_root = packaged_sidecar
            .parent()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let manifest_path = packaged_root.join("installed-payload-manifest.json");
        let signature_path = packaged_root.join("installed-payload-manifest.json.p7");
        let recovery_statement_path = packaged_root.join("trusted-time-recovery.json");
        let recovery_signature_path = packaged_root.join("trusted-time-recovery.json.p7");
        let manifest_bytes = read_bounded(&manifest_path, MAX_RELEASE_MANIFEST_BYTES)
            .map_err(|_| LifecycleError::ReleaseVerification(VerificationError::Malformed))?;
        let signature =
            read_bounded(&signature_path, MAX_RELEASE_SIGNATURE_BYTES).map_err(|_| {
                LifecycleError::ReleaseVerification(VerificationError::UntrustedSignature)
            })?;
        let recovery_statement =
            read_optional_bounded(&recovery_statement_path, MAX_RELEASE_MANIFEST_BYTES).map_err(
                |_| LifecycleError::ReleaseVerification(VerificationError::TimeRecoveryMalformed),
            )?;
        let recovery_signature =
            read_optional_bounded(&recovery_signature_path, MAX_RELEASE_SIGNATURE_BYTES).map_err(
                |_| LifecycleError::ReleaseVerification(VerificationError::TimeRecoveryMalformed),
            )?;
        let time_recovery = match (recovery_statement, recovery_signature) {
            (None, None) => None,
            (Some(statement), Some(signature)) => Some((statement, signature)),
            _ => {
                return Err(LifecycleError::ReleaseVerification(
                    VerificationError::TimeRecoveryMalformed,
                ));
            }
        };
        let manifest_sha256 = file_sha256(&manifest_path)?;
        let desktop = std::env::current_exe().map_err(|_| LifecycleError::Unavailable)?;
        let artifact_paths = BTreeMap::from([
            ("desktop".to_owned(), desktop),
            ("sidecar".to_owned(), packaged_sidecar.clone()),
            (
                "previewNode".to_owned(),
                packaged_root.join("orchestra-preview-node.exe"),
            ),
            (
                "runner".to_owned(),
                packaged_root.join("orchestra-runner.exe"),
            ),
            (
                "agentNode".to_owned(),
                packaged_root.join("orchestra-agent-node.exe"),
            ),
            (
                "agentRuntimeManifest".to_owned(),
                packaged_root.join("agent-runtime-manifest.json"),
            ),
        ]);
        let mut measured = MeasuredArtifacts::new();
        for (role, path) in &artifact_paths {
            measured.insert(role.clone(), measure_release_artifact(path)?);
        }
        let native_paths = artifact_paths
            .iter()
            .filter(|(role, _)| {
                matches!(
                    role.as_str(),
                    "desktop" | "sidecar" | "previewNode" | "runner" | "agentNode"
                )
            })
            .map(|(role, path)| (role.clone(), path.clone()))
            .collect();
        let native_verifier = WindowsNativeSignatureVerifier::new(native_paths);
        let manifest_verifier = WindowsManifestSignatureVerifier::from_build_pins()
            .ok_or(LifecycleError::ReleaseTrustUnavailable)?;
        let store = WindowsReleaseTrustStore::new(&self.data_root);
        let state = store
            .load(Channel::Stable)
            .map_err(map_release_trust_store_error)?;
        // The OS-protected trust state, not a restorable install descriptor, decides
        // whether this exact manifest was already accepted. This permits byte-identical
        // reinstall while refusing a different manifest that reuses the same ordinal.
        let already_accepted = state.highest_accepted_ordinal > 0
            && state.highest_accepted_manifest_sha256.as_deref() == Some(manifest_sha256.as_str());
        let manifest_verifier = if already_accepted {
            manifest_verifier.allow_certificate_expiry_for_previously_accepted_manifest()
        } else {
            manifest_verifier
        };
        let wall_clock = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| LifecycleError::ReleaseTrustUnavailable)?
            .as_secs()
            .try_into()
            .map_err(|_| LifecycleError::ReleaseTrustUnavailable)?;
        let release = if already_accepted {
            verify_installed_release(
                &manifest_bytes,
                &signature,
                &state,
                wall_clock,
                "windows-x64",
                &measured,
                Some(&manifest_verifier),
                Some(&native_verifier),
            )
        } else if let Some((statement, recovery_signature)) = time_recovery.as_ref() {
            let recovery_verifier = WindowsTimeRecoverySignatureVerifier::from_build_pins()
                .ok_or(LifecycleError::ReleaseTrustUnavailable)?;
            verify_release_with_time_recovery(
                &manifest_bytes,
                &signature,
                &state,
                wall_clock,
                "windows-x64",
                &measured,
                Some(&manifest_verifier),
                Some(&native_verifier),
                SignedTimeRecovery {
                    statement_bytes: statement,
                    signature: recovery_signature,
                    signature_verifier: Some(&recovery_verifier),
                },
            )
        } else {
            verify_release(
                &manifest_bytes,
                &signature,
                &state,
                wall_clock,
                "windows-x64",
                &measured,
                Some(&manifest_verifier),
                Some(&native_verifier),
            )
        }
        .map_err(LifecycleError::ReleaseVerification)?;
        if release.release_version != env!("CARGO_PKG_VERSION")
            || release.channel != Channel::Stable
        {
            return Err(LifecycleError::ReleaseVerification(
                VerificationError::ReleaseVersionMismatch,
            ));
        }
        Ok(VerifiedPackagedRelease {
            release,
            manifest_sha256,
            newly_accepted: !already_accepted,
        })
    }

    fn install_packaged_sidecar(&self) -> Result<Option<(PathBuf, String)>, LifecycleError> {
        self.install_packaged_sidecar_as(None)
    }

    #[cfg(windows)]
    fn install_packaged_release(
        &self,
        release: &VerifiedPackagedRelease,
    ) -> Result<Option<(PathBuf, String)>, LifecycleError> {
        self.install_packaged_sidecar_as(Some(release))
    }

    fn install_packaged_sidecar_as(
        &self,
        release: Option<&VerifiedPackagedRelease>,
    ) -> Result<Option<(PathBuf, String)>, LifecycleError> {
        let packaged = self
            .packaged_sidecar
            .as_ref()
            .ok_or(LifecycleError::Unavailable)?;
        if packaged.file_name().and_then(|value| value.to_str()) != Some("orchestra-sidecar.exe")
            || !packaged.is_file()
        {
            return Err(LifecycleError::InvalidDescriptor);
        }
        let service_version = release.map_or_else(
            || env!("CARGO_PKG_VERSION").to_owned(),
            |verified| verified.release.release_version.clone(),
        );
        let packaged_hash = file_sha256(packaged)?;
        let packaged_directory = packaged.parent().ok_or(LifecycleError::InvalidDescriptor)?;
        let packaged_preview_node = packaged_directory.join("orchestra-preview-node.exe");
        let packaged_runner = packaged_directory.join("orchestra-runner.exe");
        let packaged_agent_node = packaged_directory.join("orchestra-agent-node.exe");
        let packaged_agent_runtime_manifest =
            packaged_directory.join("agent-runtime-manifest.json");
        let preview_node_sha256 = file_sha256(&packaged_preview_node)?;
        let runner_sha256 = file_sha256(&packaged_runner)?;
        let agent_node_sha256 = file_sha256(&packaged_agent_node)?;
        let agent_runtime_sha256 = file_sha256(&packaged_agent_runtime_manifest)?;
        let mut release_hasher = Sha256::new();
        for component_hash in [
            &packaged_hash,
            &preview_node_sha256,
            &runner_sha256,
            &agent_node_sha256,
            &agent_runtime_sha256,
        ] {
            release_hasher.update(component_hash.as_bytes());
            release_hasher.update(b"\n");
        }
        let release_digest = hex::encode(release_hasher.finalize());
        // Development builds deliberately reuse the semver while iterating. Bind the
        // installed path to every release-owned executable so a sidecar-, private-Node-,
        // or runner-only build becomes a new immutable generation instead of colliding
        // with or overwriting an older companion set.
        let release_directory_name = release.map_or_else(
            || format!("{service_version}-dev-{release_digest}"),
            |verified| {
                format!(
                    "{}-stable-{}",
                    verified.release.release_version, verified.release.release_ordinal
                )
            },
        );
        let relative = PathBuf::from("releases")
            .join(release_directory_name)
            .join("orchestra-sidecar.exe");
        let install_root = self.data_root.join("install");
        let descriptor_path = install_root.join("current.json");
        let existing_descriptor = if descriptor_path.exists() {
            let existing = read_descriptor(&descriptor_path)?;
            let expected_trust_mode = if release.is_some() {
                TrustMode::Release
            } else {
                TrustMode::Development
            };
            if existing.trust_mode != expected_trust_mode {
                return Err(LifecycleError::UntrustedPayload);
            }
            Some(existing)
        } else {
            None
        };
        let installed = install_root.join(&relative);
        fs::create_dir_all(
            installed
                .parent()
                .ok_or(LifecycleError::InvalidDescriptor)?,
        )
        .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        if installed.exists() {
            if file_sha256(&installed)? != packaged_hash {
                return Err(LifecycleError::UntrustedPayload);
            }
        } else {
            let temporary =
                installed.with_extension(format!("exe.{}.tmp", uuid::Uuid::new_v4().simple()));
            fs::copy(packaged, &temporary)
                .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
            let temporary_file = OpenOptions::new()
                .read(true)
                .write(true)
                .open(&temporary)
                .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
            temporary_file
                .sync_all()
                .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
            drop(temporary_file);
            fs::rename(&temporary, &installed)
                .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        }
        let installed_directory = installed
            .parent()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let installed_preview_node_sha256 = install_release_companion(
            &packaged_preview_node,
            &installed_directory.join("orchestra-preview-node.exe"),
        )?;
        let installed_runner_sha256 = install_release_companion(
            &packaged_runner,
            &installed_directory.join("orchestra-runner.exe"),
        )?;
        let installed_agent_node_sha256 = install_release_companion(
            &packaged_agent_node,
            &installed_directory.join("orchestra-agent-node.exe"),
        )?;
        if installed_preview_node_sha256 != preview_node_sha256
            || installed_runner_sha256 != runner_sha256
            || installed_agent_node_sha256 != agent_node_sha256
        {
            return Err(LifecycleError::UntrustedPayload);
        }
        let helper_relative_path = relative
            .to_str()
            .ok_or(LifecycleError::InvalidDescriptor)?
            .replace('\\', "/");
        let installed_runtime =
            self.installed_runtime_for_manifest(&packaged_agent_runtime_manifest)?;
        if existing_descriptor.as_ref().is_some_and(|existing| {
            existing.service_version == service_version
                && existing.helper_relative_path == helper_relative_path
                && existing.helper_sha256 == packaged_hash
                && existing.preview_node_sha256.as_deref() == Some(&preview_node_sha256)
                && existing.runner_sha256.as_deref() == Some(&runner_sha256)
                && existing.agent_node_sha256.as_deref() == Some(&agent_node_sha256)
                && existing.agent_runtime_sha256.as_deref()
                    == installed_runtime
                        .as_ref()
                        .map(|(_, digest)| digest.as_str())
                && existing.release_ordinal
                    == release.map(|verified| verified.release.release_ordinal)
                && existing.release_manifest_sha256.as_deref()
                    == release.map(|verified| verified.manifest_sha256.as_str())
        }) {
            return Ok(installed_runtime);
        }
        let generation = if let Some(verified) = release {
            verified.release.release_ordinal
        } else {
            existing_descriptor.as_ref().map_or(Ok(1), |existing| {
                existing
                    .generation
                    .checked_add(1)
                    .ok_or(LifecycleError::InvalidDescriptor)
            })?
        };
        let descriptor = InstallDescriptor {
            generation,
            service_version,
            helper_relative_path,
            helper_sha256: packaged_hash,
            preview_node_sha256: Some(preview_node_sha256),
            runner_sha256: Some(runner_sha256),
            agent_node_sha256: Some(agent_node_sha256),
            agent_runtime_sha256: installed_runtime.as_ref().map(|(_, digest)| digest.clone()),
            release_ordinal: release.map(|verified| verified.release.release_ordinal),
            release_manifest_sha256: release.map(|verified| verified.manifest_sha256.clone()),
            trust_mode: if release.is_some() {
                TrustMode::Release
            } else {
                TrustMode::Development
            },
        };
        let descriptor_bytes =
            serde_json::to_vec(&descriptor).map_err(|_| LifecycleError::InvalidDescriptor)?;
        let temporary = install_root.join(format!("current.{}.tmp", uuid::Uuid::new_v4().simple()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        file.write_all(&descriptor_bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        drop(file);
        if let Err(error) = promote_descriptor(&temporary, &descriptor_path) {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
        Ok(installed_runtime)
    }

    fn verified_installed_sidecar(
        &self,
        descriptor: &InstallDescriptor,
    ) -> Result<PathBuf, LifecycleError> {
        verified_named_helper_path(&self.data_root.join("install"), descriptor)
    }

    fn installed_runtime_for_manifest(
        &self,
        manifest_path: &Path,
    ) -> Result<Option<(PathBuf, String)>, LifecycleError> {
        // ADR-158: starting the core service never installs, repairs, walks or hashes
        // the heavy dependency tree. ADR-329: the service receives the exact generation folder
        // the signed manifest names even before first-launch acquisition activates it; its
        // per-launch check keeps managed routes unavailable until the folder is complete.
        expected_runtime(&self.data_root, manifest_path)
            .map(Some)
            .map_err(map_runtime_dependency_error)
    }

    #[cfg(test)]
    fn verified_release_companions(
        &self,
        descriptor: &InstallDescriptor,
    ) -> Result<(String, String, String), LifecycleError> {
        let helper = self.verified_installed_sidecar(descriptor)?;
        let release_directory = helper.parent().ok_or(LifecycleError::InvalidDescriptor)?;
        let preview_node_sha256 = descriptor
            .preview_node_sha256
            .as_ref()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let runner_sha256 = descriptor
            .runner_sha256
            .as_ref()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        let agent_node_sha256 = descriptor
            .agent_node_sha256
            .as_ref()
            .ok_or(LifecycleError::InvalidDescriptor)?;
        if file_sha256(&release_directory.join("orchestra-preview-node.exe"))?
            != *preview_node_sha256
            || file_sha256(&release_directory.join("orchestra-runner.exe"))? != *runner_sha256
            || file_sha256(&release_directory.join("orchestra-agent-node.exe"))?
                != *agent_node_sha256
        {
            return Err(LifecycleError::UntrustedPayload);
        }
        Ok((
            preview_node_sha256.clone(),
            runner_sha256.clone(),
            agent_node_sha256.clone(),
        ))
    }

    fn verified_launch(
        &self,
        operation: LifecycleOperation,
        confirmation_id: &str,
        operation_id: &str,
    ) -> Result<VerifiedLaunch, LifecycleError> {
        let install_root = self.data_root.join("install");
        let descriptor = read_descriptor(&install_root.join("current.json"))?;
        match descriptor.trust_mode {
            TrustMode::Development if cfg!(debug_assertions) => {}
            TrustMode::Development => return Err(LifecycleError::UntrustedPayload),
            TrustMode::Release => {
                let verified = self.prepare_release_descriptor()?;
                if verified.generation != descriptor.generation
                    || verified.helper_sha256 != descriptor.helper_sha256
                    || verified.release_manifest_sha256 != descriptor.release_manifest_sha256
                {
                    return Err(LifecycleError::UntrustedPayload);
                }
            }
        }
        let helper = resolved_helper_path(&install_root, &descriptor)?;
        if file_sha256(&helper)? != descriptor.helper_sha256 {
            return Err(LifecycleError::UntrustedPayload);
        }
        Ok(VerifiedLaunch {
            helper,
            arguments: vec![
                "lifecycle".into(),
                "--operation".into(),
                operation.argument().into(),
                "--operation-id".into(),
                operation_id.into(),
                "--confirmation-id".into(),
                confirmation_id.into(),
                "--expected-generation".into(),
                descriptor.generation.to_string(),
                "--service-version".into(),
                descriptor.service_version,
            ],
            generation: descriptor.generation,
        })
    }

    fn persist_confirmation(
        &self,
        operation: LifecycleOperation,
        confirmation_id: &str,
        operation_id: &str,
        expected_generation: u64,
    ) -> Result<PathBuf, LifecycleError> {
        validate_confirmation(confirmation_id)?;
        if !is_operation_id(operation_id) {
            return Err(LifecycleError::InvalidRequest);
        }
        let root = self.data_root.join("lifecycle-confirmations");
        fs::create_dir_all(&root).map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        let path = root.join(format!("{confirmation_id}.json"));
        if root.join(format!("{confirmation_id}.consumed")).exists() {
            return Err(LifecycleError::ConfirmationPersistFailed);
        }
        let record = LifecycleConfirmationRecord {
            confirmation_id,
            operation: operation.argument(),
            operation_id,
            expected_generation,
        };
        let bytes =
            serde_json::to_vec(&record).map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
        if file
            .write_all(&bytes)
            .and_then(|_| file.sync_all())
            .is_err()
        {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(LifecycleError::ConfirmationPersistFailed);
        }
        Ok(path)
    }
}

fn install_runtime_supervisor(data_root: &Path) -> Result<PathBuf, LifecycleError> {
    let executable = std::env::current_exe().map_err(|_| LifecycleError::HelperLaunchFailed)?;
    install_runtime_supervisor_from(data_root, &executable)
}

fn install_runtime_supervisor_from(
    data_root: &Path,
    executable: &Path,
) -> Result<PathBuf, LifecycleError> {
    let digest = file_sha256(executable)?;
    // Attempt supervisors may outlive the desktop. Keep immutable exact app bytes
    // outside the update/build target, preserving its signature and headless mode.
    let directory = data_root.join("runtime-supervisor").join(&digest[7..]);
    fs::create_dir_all(&directory).map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
    for path in [data_root.join("runtime-supervisor"), directory.clone()] {
        if fs::symlink_metadata(path)
            .map_err(|_| LifecycleError::InvalidDescriptor)?
            .file_type()
            .is_symlink()
        {
            return Err(LifecycleError::UntrustedPayload);
        }
    }
    let installed = directory.join("orchestra-runtime-supervisor.exe");
    install_release_companion(executable, &installed)?;
    Ok(installed)
}

fn install_release_companion(packaged: &Path, installed: &Path) -> Result<String, LifecycleError> {
    if !packaged.is_file() {
        return Err(LifecycleError::InvalidDescriptor);
    }
    let packaged_hash = file_sha256(packaged)?;
    if installed.exists() {
        return if file_sha256(installed)? == packaged_hash {
            Ok(packaged_hash)
        } else {
            Err(LifecycleError::UntrustedPayload)
        };
    }
    let temporary = installed.with_extension(format!("exe.{}.tmp", uuid::Uuid::new_v4().simple()));
    fs::copy(packaged, &temporary).map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
    let temporary_file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&temporary)
        .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
    temporary_file
        .sync_all()
        .map_err(|_| LifecycleError::ConfirmationPersistFailed)?;
    drop(temporary_file);
    if fs::rename(&temporary, installed).is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(LifecycleError::ConfirmationPersistFailed);
    }
    Ok(packaged_hash)
}

fn map_runtime_dependency_error(error: RuntimeDependencyError) -> LifecycleError {
    match error {
        RuntimeDependencyError::ManifestInvalid => LifecycleError::InvalidDescriptor,
        RuntimeDependencyError::IntegrityFailed => LifecycleError::UntrustedPayload,
        RuntimeDependencyError::InstallFailed => LifecycleError::ConfirmationPersistFailed,
        RuntimeDependencyError::Unavailable
        | RuntimeDependencyError::DownloadUnavailable
        | RuntimeDependencyError::DownloadFailed
        | RuntimeDependencyError::InstallInProgress => LifecycleError::Unavailable,
    }
}

/// Native coordinates are launch configuration, never renderer input or agent environment.
fn apply_data_root_relocation_environment(command: &mut Command, data_root: &Path) {
    command.env_remove("ORCHESTRA_DATA_ROOT_RELOCATION_FROM");
    if crate::data_root::orchestra_data_root().as_deref() == Some(data_root) {
        if let Some(previous) = crate::data_root::previous_data_root() {
            command.env("ORCHESTRA_DATA_ROOT_RELOCATION_FROM", previous);
        }
    }
}

fn apply_credential_broker_environment(
    command: &mut Command,
    credential_broker: Option<&CredentialBrokerLaunch>,
) {
    if let Some(credential_broker) = credential_broker {
        command
            .env(
                "ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT",
                credential_broker.port.to_string(),
            )
            .env(
                "ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN",
                &credential_broker.token,
            )
            .env(
                "ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID",
                &credential_broker.instance_id,
            );
    }
}

fn apply_supervised_recovery_port_environment(command: &mut Command, port: Option<u16>) {
    // Recovery binding is native lifecycle authority. Never inherit an ambient value
    // into a cold start or allow a caller to select the service origin.
    command.env_remove("ORCHESTRA_SUPERVISED_RECOVERY_PORT");
    if let Some(port) = port {
        command.env("ORCHESTRA_SUPERVISED_RECOVERY_PORT", port.to_string());
    }
}

fn exact_loopback_service_port(service_base_url: &str) -> Option<u16> {
    service_base_url
        .strip_prefix("http://127.0.0.1:")?
        .strip_suffix('/')?
        .parse::<u16>()
        .ok()
        .filter(|port| *port >= 1_024)
}

fn apply_runtime_dependency_environment(
    command: &mut Command,
    runtime: Option<&(PathBuf, String)>,
) {
    // These coordinates are native-supervisor authority, never ambient process
    // configuration. Clearing them first makes a damaged/incomplete installation
    // fail closed instead of allowing a caller to select its own runtime root.
    command
        .env_remove("ORCHESTRA_ACP_RUNTIME_ROOT")
        .env_remove("ORCHESTRA_ACP_RUNTIME_SHA256");
    if let Some((runtime_root, manifest_sha256)) = runtime {
        command
            .env("ORCHESTRA_ACP_RUNTIME_ROOT", runtime_root)
            .env("ORCHESTRA_ACP_RUNTIME_SHA256", manifest_sha256);
    }
}

fn configure_background_command(command: &mut Command, diagnostics: Option<&NativeDiagnostics>) {
    crate::process_lifetime::configure_background(command, diagnostics);
}

/// ADR-329: the shell's one data folder.
fn orchestra_data_root() -> Option<PathBuf> {
    crate::data_root::orchestra_data_root()
}

fn packaged_sidecar_path() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(Path::to_path_buf))
        .map(|directory| directory.join("orchestra-sidecar.exe"))
}

fn development_repository() -> Option<PathBuf> {
    if !cfg!(feature = "development-bundle") {
        return None;
    }
    std::env::current_dir().ok().and_then(|current| {
        current
            .ancestors()
            .find(|path| path.join("AGENTS.md").is_file() && path.join(".git").exists())
            .map(Path::to_path_buf)
    })
}

fn read_descriptor(path: &Path) -> Result<InstallDescriptor, LifecycleError> {
    let bytes =
        read_bounded(path, MAX_DESCRIPTOR_BYTES).map_err(|_| LifecycleError::InvalidDescriptor)?;
    let descriptor: InstallDescriptor =
        serde_json::from_slice(&bytes).map_err(|_| LifecycleError::InvalidDescriptor)?;
    if descriptor.generation == 0
        || !is_version(&descriptor.service_version)
        || !is_sha256(&descriptor.helper_sha256)
        || descriptor
            .preview_node_sha256
            .as_ref()
            .is_some_and(|value| !is_sha256(value))
        || descriptor
            .runner_sha256
            .as_ref()
            .is_some_and(|value| !is_sha256(value))
        || descriptor
            .agent_node_sha256
            .as_ref()
            .is_some_and(|value| !is_sha256(value))
        || descriptor
            .agent_runtime_sha256
            .as_ref()
            .is_some_and(|value| !is_sha256(value))
        || match descriptor.trust_mode {
            TrustMode::Development => {
                descriptor.release_ordinal.is_some() || descriptor.release_manifest_sha256.is_some()
            }
            TrustMode::Release => {
                descriptor
                    .release_ordinal
                    .is_none_or(|ordinal| ordinal == 0)
                    || descriptor
                        .release_manifest_sha256
                        .as_ref()
                        .is_none_or(|value| !is_sha256(value))
            }
        }
    {
        return Err(LifecycleError::InvalidDescriptor);
    }
    Ok(descriptor)
}

/// Resolve `descriptor`'s relative helper path under `install_root`, canonicalized and
/// confirmed to stay inside the install root. Shared by every caller that needs the path a
/// descriptor names; callers that need the path *pinned to the sidecar binary* should use
/// [`verified_named_helper_path`] instead.
fn resolved_helper_path(
    install_root: &Path,
    descriptor: &InstallDescriptor,
) -> Result<PathBuf, LifecycleError> {
    let relative = validate_relative_helper(&descriptor.helper_relative_path)?;
    let canonical_root = install_root
        .canonicalize()
        .map_err(|_| LifecycleError::InvalidDescriptor)?;
    let helper = install_root
        .join(relative)
        .canonicalize()
        .map_err(|_| LifecycleError::InvalidDescriptor)?;
    if !helper.starts_with(&canonical_root) {
        return Err(LifecycleError::InvalidDescriptor);
    }
    Ok(helper)
}

/// Resolve the installed sidecar path named by `descriptor` under `install_root`, confirm its
/// filename is pinned to the sidecar binary, and confirm the on-disk bytes still match its
/// pinned hash.
fn verified_named_helper_path(
    install_root: &Path,
    descriptor: &InstallDescriptor,
) -> Result<PathBuf, LifecycleError> {
    let helper = resolved_helper_path(install_root, descriptor)?;
    if helper.file_name().and_then(|value| value.to_str()) != Some("orchestra-sidecar.exe")
        || file_sha256(&helper)? != descriptor.helper_sha256
    {
        return Err(LifecycleError::UntrustedPayload);
    }
    Ok(helper)
}

/// Resolve the currently installed sidecar binary path for `data_root`, for
/// callers outside this module that need to confirm a live process is genuinely running the
/// trusted binary rather than merely being alive (ADR-021 §6 process-identity binding).
/// Only Development builds can reuse matching prior installation evidence (ADR-225).
pub(crate) fn verified_installed_helper_path(data_root: &Path) -> Result<PathBuf, LifecycleError> {
    if cfg!(feature = "development-bundle") {
        let lifecycle = NativeServiceLifecycle {
            data_root: data_root.to_path_buf(),
            ..NativeServiceLifecycle::default()
        };
        if let Ok(executable) = std::env::current_exe() {
            if let Some(prepared) = lifecycle.recorded_development_payload(&executable) {
                return Ok(prepared.helper);
            }
        }
    }
    let install_root = data_root.join("install");
    let descriptor = read_descriptor(&install_root.join("current.json"))?;
    verified_named_helper_path(&install_root, &descriptor)
}

fn read_journal_observation(path: &Path) -> Result<LifecycleObservation, LifecycleError> {
    let bytes =
        read_bounded(path, MAX_JOURNAL_BYTES).map_err(|_| LifecycleError::JournalInvalid)?;
    let journal: UpgradeJournalObservation =
        serde_json::from_slice(&bytes).map_err(|_| LifecycleError::JournalInvalid)?;
    if !is_operation_id(&journal.operation_id)
        || journal.target_generation <= journal.old_generation
    {
        return Err(LifecycleError::JournalInvalid);
    }
    let (state, generation) = match journal.checkpoint.as_str() {
        "releaseVerified" | "releaseStaged" => ("upgrading", journal.target_generation),
        "quiesced" => ("quiescing", journal.target_generation),
        "backupVerified" => ("backing_up", journal.target_generation),
        "oldGenerationStopped" | "targetGenerationSelected" => {
            ("upgrading", journal.target_generation)
        }
        "migrationStarted" | "migrationCommitted" => ("migrating", journal.target_generation),
        "targetGenerationStarted" | "targetGenerationHealthy" | "targetGenerationCurrent" => {
            ("starting", journal.target_generation)
        }
        "completed" => ("ready", journal.target_generation),
        "recoveryRequired" => ("recovery_required", journal.target_generation),
        "rolledBack" => ("ready", journal.old_generation),
        _ => return Err(LifecycleError::JournalInvalid),
    };
    Ok(LifecycleObservation {
        state: state.into(),
        generation,
        operation_id: Some(journal.operation_id),
        reason: journal.failure_code,
    })
}

fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>, std::io::Error> {
    let file = File::open(path)?;
    if file.metadata()?.len() > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "file exceeds lifecycle bound",
        ));
    }
    let mut bytes = Vec::new();
    BufReader::new(file).take(max + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "file exceeds lifecycle bound",
        ));
    }
    Ok(bytes)
}

#[cfg(windows)]
fn read_optional_bounded(path: &Path, max: u64) -> Result<Option<Vec<u8>>, std::io::Error> {
    match read_bounded(path, max) {
        Ok(bytes) if bytes.is_empty() => Ok(None),
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn promote_descriptor(source: &Path, destination: &Path) -> Result<(), LifecycleError> {
    let source_wide = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let destination_wide = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    // SAFETY: both buffers are stable, NUL-terminated UTF-16 paths for the duration of
    // the call. MOVEFILE_WRITE_THROUGH makes the pointer promotion durable before return.
    let promoted = unsafe {
        MoveFileExW(
            source_wide.as_ptr(),
            destination_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if promoted == 0 {
        return Err(LifecycleError::ConfirmationPersistFailed);
    }
    Ok(())
}

#[cfg(not(windows))]

fn promote_descriptor(source: &Path, destination: &Path) -> Result<(), LifecycleError> {
    fs::rename(source, destination).map_err(|_| LifecycleError::ConfirmationPersistFailed)
}

fn validate_relative_helper(value: &str) -> Result<PathBuf, LifecycleError> {
    let path = Path::new(value);
    if value.is_empty()
        || value.len() > 260
        || path.is_absolute()
        || !path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
        || path.extension().and_then(|value| value.to_str()) != Some("exe")
    {
        return Err(LifecycleError::InvalidDescriptor);
    }
    Ok(path.to_path_buf())
}

fn validate_confirmation(value: &str) -> Result<(), LifecycleError> {
    if value.len() < 16
        || value.len() > 128
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(LifecycleError::InvalidRequest);
    }
    Ok(())
}

fn file_sha256(path: &Path) -> Result<String, LifecycleError> {
    #[cfg(test)]
    PAYLOAD_HASH_READS.with(|reads| reads.set(reads.get() + 1));
    let file = File::open(path).map_err(|_| LifecycleError::InvalidDescriptor)?;
    let mut reader = BufReader::new(file);
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|_| LifecycleError::InvalidDescriptor)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(format!("sha256:{}", hex::encode(digest.finalize())))
}

#[cfg(test)]
thread_local! {
    static PAYLOAD_HASH_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(windows)]
fn measure_release_artifact(path: &Path) -> Result<MeasuredArtifact, LifecycleError> {
    let metadata = fs::metadata(path).map_err(|_| LifecycleError::UntrustedPayload)?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(LifecycleError::UntrustedPayload);
    }
    let digest = file_sha256(path)?;
    Ok(MeasuredArtifact {
        digest: digest[7..].to_owned(),
        size: metadata.len(),
    })
}

fn is_sha256(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value[7..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
}

fn is_operation_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    fn prepared_launch_fixture(name: &str) -> (PathBuf, NativeServiceLifecycle, PathBuf) {
        let root = temp_root(name);
        let package = root.join("package");
        fs::create_dir_all(&package).unwrap();
        write_packaged_companions(&package);
        let sidecar = package.join("orchestra-sidecar.exe");
        fs::write(&sidecar, b"packaged sidecar").unwrap();
        let desktop = package.join("orchestra-app.exe");
        fs::write(&desktop, b"packaged desktop").unwrap();
        let lifecycle = NativeServiceLifecycle::with_packaged_sidecar(root.join("data"), sidecar);
        lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        (root, lifecycle, desktop)
    }

    #[test]
    fn unchanged_development_launch_and_reconnect_do_not_hash_executable_bodies() {
        let (root, first, desktop) = prepared_launch_fixture("launch-receipt");
        // A fresh instance models reopening the desktop; this is not an in-memory cache.
        let next = NativeServiceLifecycle::with_packaged_sidecar(
            first.data_root.clone(),
            first.packaged_sidecar.clone().unwrap(),
        );
        PAYLOAD_HASH_READS.with(|reads| reads.set(0));
        let prepared = next.prepare_development_payload(&desktop, false).unwrap();
        let reconnected = next.recorded_development_payload(&desktop).unwrap();
        assert_eq!(prepared.helper, reconnected.helper);
        assert_eq!(prepared.descriptor.generation, 1);
        assert_eq!(PAYLOAD_HASH_READS.with(|reads| reads.get()), 0);
        // Explicit Install/Repair must still recheck bytes even with a valid receipt.
        next.prepare_development_payload(&desktop, true).unwrap();
        assert!(PAYLOAD_HASH_READS.with(|reads| reads.get()) > 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn development_preparation_preserves_the_live_service_generation_until_restart() {
        let (root, lifecycle, desktop) = prepared_launch_fixture("launch-live-service");
        let descriptor = lifecycle.data_root.join("install/current.json");
        let before = fs::read(&descriptor).unwrap();
        fs::write(
            lifecycle.packaged_sidecar.as_ref().unwrap(),
            b"next sidecar build",
        )
        .unwrap();
        lifecycle
            .prepare_development_installation_when_stopped(&desktop, true)
            .unwrap();
        assert_eq!(fs::read(&descriptor).unwrap(), before);
        lifecycle
            .prepare_development_installation_when_stopped(&desktop, false)
            .unwrap();
        assert_eq!(read_descriptor(&descriptor).unwrap().generation, 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn changed_development_build_refreshes_only_once_and_rejects_installed_damage() {
        let (root, lifecycle, desktop) = prepared_launch_fixture("launch-changed");
        fs::write(
            lifecycle.packaged_sidecar.as_ref().unwrap(),
            b"new packaged sidecar build",
        )
        .unwrap();
        assert!(lifecycle.recorded_development_payload(&desktop).is_none());
        let refreshed = lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        assert_eq!(refreshed.descriptor.generation, 2);
        PAYLOAD_HASH_READS.with(|reads| reads.set(0));
        lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        assert_eq!(PAYLOAD_HASH_READS.with(|reads| reads.get()), 0);
        fs::write(&refreshed.helper, b"damaged installed sidecar").unwrap();
        assert!(lifecycle.recorded_development_payload(&desktop).is_none());
        assert!(matches!(
            lifecycle.prepare_development_payload(&desktop, false),
            Err(LifecycleError::UntrustedPayload)
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn desktop_and_companion_changes_invalidate_the_recorded_launch() {
        let (root, lifecycle, desktop) = prepared_launch_fixture("launch-companions");
        let old = lifecycle.recorded_development_payload(&desktop).unwrap();
        fs::write(&desktop, b"new desktop executable").unwrap();
        let new = lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        assert_ne!(new.supervisor, old.supervisor);
        assert_eq!(new.descriptor.generation, old.descriptor.generation);
        fs::write(
            desktop.parent().unwrap().join("orchestra-runner.exe"),
            b"new runner",
        )
        .unwrap();
        let changed = lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        assert_eq!(changed.descriptor.generation, old.descriptor.generation + 1);
        fs::write(&changed.supervisor, b"damaged supervisor").unwrap();
        assert!(lifecycle.recorded_development_payload(&desktop).is_none());
        assert!(matches!(
            lifecycle.prepare_development_payload(&desktop, false),
            Err(LifecycleError::UntrustedPayload)
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_malformed_or_unwritable_launch_receipts_do_not_block_verified_start() {
        let (root, lifecycle, desktop) = prepared_launch_fixture("launch-receipt-repair");
        let receipt = lifecycle.data_root.join("install/development-launch.json");
        for bytes in [
            vec![],
            b"not JSON".to_vec(),
            vec![b' '; MAX_JOURNAL_BYTES as usize + 1],
        ] {
            fs::write(&receipt, bytes).unwrap();
            assert!(lifecycle.recorded_development_payload(&desktop).is_none());
            lifecycle
                .prepare_development_payload(&desktop, false)
                .unwrap();
            assert!(lifecycle.recorded_development_payload(&desktop).is_some());
        }
        fs::remove_file(&receipt).unwrap();
        lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        fs::remove_file(&receipt).unwrap();
        fs::create_dir(&receipt).unwrap();
        lifecycle
            .prepare_development_payload(&desktop, false)
            .unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn launch_receipt_cannot_select_another_descriptor_or_arbitrary_supervisor() {
        let (root, lifecycle, desktop) = prepared_launch_fixture("launch-receipt-binding");
        let receipt = lifecycle.data_root.join("install/development-launch.json");
        let original: serde_json::Value =
            serde_json::from_slice(&fs::read(&receipt).unwrap()).unwrap();
        for (key, value) in [
            (
                "supervisorSha256",
                serde_json::json!("../../orchestra-app.exe"),
            ),
            ("version", serde_json::json!(2)),
            ("files", serde_json::json!([])),
        ] {
            let mut altered = original.clone();
            altered[key] = value;
            write_json(&receipt, altered);
            assert!(lifecycle.recorded_development_payload(&desktop).is_none());
        }
        write_json(&receipt, original);
        let descriptor_path = lifecycle.data_root.join("install/current.json");
        let mut descriptor = read_descriptor(&descriptor_path).unwrap();
        descriptor.generation += 1;
        fs::write(&descriptor_path, serde_json::to_vec(&descriptor).unwrap()).unwrap();
        assert!(lifecycle.recorded_development_payload(&desktop).is_none());
        fs::remove_dir_all(root).unwrap();
    }

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "orchestra-service-lifecycle-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).expect("temp root");
        root
    }

    fn write_json(path: &Path, value: serde_json::Value) {
        fs::create_dir_all(path.parent().expect("parent")).expect("create parent");
        let mut file = File::create(path).expect("create json");
        file.write_all(value.to_string().as_bytes())
            .expect("write json");
    }

    #[test]

    fn fr_remote_008_sidecar_launch_receives_only_ephemeral_native_broker_coordinates() {
        let launch = CredentialBrokerLaunch {
            port: 49_812,
            token: "x".repeat(64),
            instance_id: "native-broker-test".into(),
        };
        let mut command = Command::new("orchestra-sidecar.exe");
        apply_credential_broker_environment(&mut command, Some(&launch));
        let environment = command
            .get_envs()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(
            environment.get("ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"),
            Some(&Some("49812".into())),
        );
        assert_eq!(
            environment.get("ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"),
            Some(&Some("x".repeat(64))),
        );
        assert_eq!(
            environment.get("ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID"),
            Some(&Some("native-broker-test".into())),
        );
        assert_eq!(environment.len(), 3);
    }

    #[test]

    fn nfr_sec_001_runtime_coordinates_are_native_owned_and_never_ambient() {
        let mut command = Command::new("orchestra-sidecar.exe");
        command
            .env("ORCHESTRA_ACP_RUNTIME_ROOT", "ambient-runtime")
            .env("ORCHESTRA_ACP_RUNTIME_SHA256", "ambient-digest");
        apply_runtime_dependency_environment(&mut command, None);
        let absent = command
            .get_envs()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(absent.get("ORCHESTRA_ACP_RUNTIME_ROOT"), Some(&None));
        assert_eq!(absent.get("ORCHESTRA_ACP_RUNTIME_SHA256"), Some(&None));

        let runtime = (
            PathBuf::from(r"C:\Orchestra\verified-runtime"),
            "sha256:verified".into(),
        );
        apply_runtime_dependency_environment(&mut command, Some(&runtime));
        let verified = command
            .get_envs()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(
            verified.get("ORCHESTRA_ACP_RUNTIME_ROOT"),
            Some(&Some(r"C:\Orchestra\verified-runtime".into())),
        );
        assert_eq!(
            verified.get("ORCHESTRA_ACP_RUNTIME_SHA256"),
            Some(&Some("sha256:verified".into())),
        );
    }

    #[test]

    fn adr_142_supervised_recovery_uses_only_a_validated_exact_loopback_port() {
        let lifecycle = NativeServiceLifecycle::new(PathBuf::from("data-root"));
        assert!(lifecycle
            .validated_service_port()
            .expect("initial port")
            .is_none());

        let mut cold_start = Command::new("orchestra-sidecar.exe");
        cold_start.env("ORCHESTRA_SUPERVISED_RECOVERY_PORT", "49153");
        apply_supervised_recovery_port_environment(&mut cold_start, None);
        assert_eq!(
            cold_start
                .get_envs()
                .find(|(name, _)| *name == "ORCHESTRA_SUPERVISED_RECOVERY_PORT")
                .and_then(|(_, value)| value),
            None,
        );

        lifecycle
            .remember_validated_service_origin("http://127.0.0.1:49152/")
            .expect("remember validated origin");
        assert_eq!(
            lifecycle.validated_service_port().expect("remembered port"),
            Some(49_152),
        );

        let mut command = Command::new("orchestra-sidecar.exe");
        apply_supervised_recovery_port_environment(
            &mut command,
            lifecycle.validated_service_port().expect("launch port"),
        );
        let recovery_port = command
            .get_envs()
            .find(|(name, _)| *name == "ORCHESTRA_SUPERVISED_RECOVERY_PORT")
            .and_then(|(_, value)| value)
            .map(|value| value.to_string_lossy().into_owned());
        assert_eq!(recovery_port.as_deref(), Some("49152"));

        for origin in [
            "http://localhost:49152/",
            "https://127.0.0.1:49152/",
            "http://127.0.0.1:80/",
            "http://127.0.0.1:49152/path",
        ] {
            assert!(matches!(
                lifecycle.remember_validated_service_origin(origin),
                Err(LifecycleError::InvalidDescriptor)
            ));
        }
    }

    fn write_packaged_companions(package_root: &Path) {
        fs::write(
            package_root.join("orchestra-preview-node.exe"),
            b"packaged private Node bytes",
        )
        .expect("packaged private Node");
        fs::write(
            package_root.join("orchestra-runner.exe"),
            b"packaged runner bytes",
        )
        .expect("packaged runner");
        fs::write(
            package_root.join("orchestra-agent-node.exe"),
            b"packaged agent Node bytes",
        )
        .expect("packaged agent Node");
        write_json(
            &package_root.join("agent-runtime-manifest.json"),
            serde_json::json!({
                "schemaVersion": "orchestra.acp-runtime.v4",
                "packs": [
                    {"id": "agent-core", "fileName": "agent-core.pack.gz", "sizeBytes": 1, "sha256": "0".repeat(64)},
                    {"id": "managed-mcp", "fileName": "managed-mcp.pack.gz", "sizeBytes": 1, "sha256": "1".repeat(64)}
                ],
                "files": [
                    {"path": "agent.txt", "pack": "agent-core", "sizeBytes": 1, "sha256": "3".repeat(64)},
                    {"path": "mcp.txt", "pack": "managed-mcp", "sizeBytes": 1, "sha256": "4".repeat(64)}
                ]
            }),
        );
    }

    #[test]

    fn absent_install_is_observed_without_inventing_health() {
        let root = temp_root("absent");
        let state = NativeServiceLifecycle::new(root.clone());
        assert_eq!(
            state.observe().expect("observation"),
            LifecycleObservation {
                state: "absent".into(),
                generation: 0,
                operation_id: None,
                reason: None,
            }
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn durable_upgrade_checkpoints_map_to_observed_states() {
        let root = temp_root("journal");
        let journal = root.join("upgrade-journal").join("current.json");
        for (checkpoint, expected_state, expected_generation) in [
            ("releaseVerified", "upgrading", 8),
            ("quiesced", "quiescing", 8),
            ("backupVerified", "backing_up", 8),
            ("migrationStarted", "migrating", 8),
            ("targetGenerationStarted", "starting", 8),
            ("recoveryRequired", "recovery_required", 8),
            ("completed", "ready", 8),
            ("rolledBack", "ready", 7),
        ] {
            write_json(
                &journal,
                serde_json::json!({
                    "operationId": "upgrade-operation-0001",
                    "oldGeneration": 7,
                    "targetGeneration": 8,
                    "checkpoint": checkpoint
                }),
            );
            let observed = NativeServiceLifecycle::new(root.clone())
                .observe()
                .expect("valid journal");
            assert_eq!(observed.state, expected_state);
            assert_eq!(observed.generation, expected_generation);
            assert_eq!(
                observed.operation_id.as_deref(),
                Some("upgrade-operation-0001")
            );
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn helper_path_and_hash_are_pinned_and_arguments_are_fixed() {
        let root = temp_root("helper");
        let install = root.join("install");
        let helper = install.join("releases").join("2.0.0").join("helper.exe");
        fs::create_dir_all(helper.parent().expect("parent")).expect("release dir");
        fs::write(&helper, b"test helper bytes").expect("helper");
        let helper_hash = file_sha256(&helper).expect("digest");
        write_json(
            &install.join("current.json"),
            serde_json::json!({
                "generation": 8,
                "serviceVersion": "2.0.0",
                "helperRelativePath": "releases/2.0.0/helper.exe",
                "helperSha256": helper_hash,
                "trustMode": "development"
            }),
        );
        let state = NativeServiceLifecycle::new(root.clone());
        let launch = state
            .verified_launch(
                LifecycleOperation::Upgrade,
                "confirmation-0001",
                "upgrade-operation-0001",
            )
            .expect("verified launch");
        assert_eq!(
            launch.helper,
            helper.canonicalize().expect("canonical helper")
        );
        assert_eq!(launch.arguments[0], "lifecycle");
        assert_eq!(launch.arguments[2], "upgrade");
        assert_eq!(launch.generation, 8);
        assert!(!launch
            .arguments
            .iter()
            .any(|argument| argument.contains("..")));

        fs::write(&helper, b"tampered").expect("tamper helper");
        assert_eq!(
            state.verified_launch(
                LifecycleOperation::Upgrade,
                "confirmation-0001",
                "upgrade-operation-0001"
            ),
            Err(LifecycleError::UntrustedPayload)
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn in_app_confirmation_is_exact_bound_and_cannot_be_recreated() {
        let root = temp_root("confirmation");
        let state = NativeServiceLifecycle::new(root.clone());
        let path = state
            .persist_confirmation(
                LifecycleOperation::Upgrade,
                "confirmation-0001",
                "upgrade-operation-0001",
                8,
            )
            .expect("first confirmation");
        let record: serde_json::Value =
            serde_json::from_slice(&fs::read(path).expect("confirmation bytes"))
                .expect("confirmation json");
        assert_eq!(
            record,
            serde_json::json!({
                "confirmationId": "confirmation-0001",
                "operation": "upgrade",
                "operationId": "upgrade-operation-0001",
                "expectedGeneration": 8
            })
        );
        assert_eq!(
            state.persist_confirmation(
                LifecycleOperation::Upgrade,
                "confirmation-0001",
                "upgrade-operation-0001",
                8
            ),
            Err(LifecycleError::ConfirmationPersistFailed)
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn packaged_development_sidecar_is_copied_and_hash_pinned() {
        let root = temp_root("packaged-sidecar");
        let package_root = temp_root("package-source");
        let packaged = package_root.join("orchestra-sidecar.exe");
        fs::write(&packaged, b"packaged sidecar bytes").expect("packaged sidecar");
        write_packaged_companions(&package_root);
        let state = NativeServiceLifecycle::with_packaged_sidecar(root.clone(), packaged.clone());

        state.install_packaged_sidecar().expect("install package");
        let descriptor =
            read_descriptor(&root.join("install").join("current.json")).expect("descriptor");
        assert_eq!(descriptor.generation, 1);
        assert!(descriptor.helper_relative_path.contains("-dev-"));
        assert!(descriptor.agent_node_sha256.is_some());
        // ADR-329: the exact manifest's generation is named before it is activated.
        assert_eq!(
            descriptor.agent_runtime_sha256.as_deref(),
            Some(
                file_sha256(&package_root.join("agent-runtime-manifest.json"))
                    .expect("manifest digest")
                    .as_str()
            )
        );
        let installed = state
            .verified_installed_sidecar(&descriptor)
            .expect("verified installed sidecar");
        assert_eq!(
            fs::read(&installed).expect("installed bytes"),
            b"packaged sidecar bytes"
        );
        let installed_directory = installed.parent().expect("release directory");
        assert_eq!(
            fs::read(installed_directory.join("orchestra-preview-node.exe"))
                .expect("installed private Node"),
            b"packaged private Node bytes"
        );
        assert_eq!(
            fs::read(installed_directory.join("orchestra-runner.exe")).expect("installed runner"),
            b"packaged runner bytes"
        );
        assert_eq!(
            fs::read(installed_directory.join("orchestra-agent-node.exe"))
                .expect("installed agent Node"),
            b"packaged agent Node bytes"
        );
        assert!(!installed_directory.join("agent-runtime").exists());
        assert!(state.verified_release_companions(&descriptor).is_ok());
        fs::write(
            installed_directory.join("orchestra-runner.exe"),
            b"tampered runner",
        )
        .expect("tamper runner");
        assert_eq!(
            state.verified_release_companions(&descriptor),
            Err(LifecycleError::UntrustedPayload)
        );
        fs::write(
            installed_directory.join("orchestra-runner.exe"),
            b"packaged runner bytes",
        )
        .expect("restore runner");
        fs::write(&installed, b"tampered").expect("tamper");
        assert_eq!(
            state.verified_installed_sidecar(&descriptor),
            Err(LifecycleError::UntrustedPayload)
        );
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(package_root);
    }

    #[test]

    fn same_version_development_rebuild_advances_an_immutable_generation() {
        let root = temp_root("development-rebuild");
        let first_package_root = temp_root("first-package");
        let first_packaged = first_package_root.join("orchestra-sidecar.exe");
        fs::write(&first_packaged, b"first development build").expect("first package");
        write_packaged_companions(&first_package_root);
        let first = NativeServiceLifecycle::with_packaged_sidecar(root.clone(), first_packaged);
        first.install_packaged_sidecar().expect("first install");
        let first_descriptor =
            read_descriptor(&root.join("install").join("current.json")).expect("first descriptor");
        let first_installed = root
            .join("install")
            .join(&first_descriptor.helper_relative_path);

        let second_package_root = temp_root("second-package");
        let second_packaged = second_package_root.join("orchestra-sidecar.exe");
        fs::write(&second_packaged, b"second development build").expect("second package");
        write_packaged_companions(&second_package_root);
        let second = NativeServiceLifecycle::with_packaged_sidecar(root.clone(), second_packaged);
        second
            .install_packaged_sidecar()
            .expect("same-version rebuild");
        let second_descriptor =
            read_descriptor(&root.join("install").join("current.json")).expect("second descriptor");
        let second_installed = root
            .join("install")
            .join(&second_descriptor.helper_relative_path);

        assert_eq!(second_descriptor.generation, 2);
        assert_ne!(
            first_descriptor.helper_relative_path,
            second_descriptor.helper_relative_path
        );
        assert_eq!(
            fs::read(first_installed).expect("prior immutable generation"),
            b"first development build"
        );
        assert_eq!(
            fs::read(second_installed).expect("current immutable generation"),
            b"second development build"
        );

        second
            .install_packaged_sidecar()
            .expect("same bytes are idempotent");
        assert_eq!(
            read_descriptor(&root.join("install").join("current.json"))
                .expect("idempotent descriptor")
                .generation,
            2
        );
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(first_package_root);
        let _ = fs::remove_dir_all(second_package_root);
    }

    #[test]

    fn runner_only_rebuild_advances_the_companion_bound_generation() {
        let root = temp_root("runner-only-rebuild");
        let package_root = temp_root("runner-only-package");
        let packaged = package_root.join("orchestra-sidecar.exe");
        fs::write(&packaged, b"unchanged development sidecar").expect("sidecar package");
        write_packaged_companions(&package_root);
        let lifecycle =
            NativeServiceLifecycle::with_packaged_sidecar(root.clone(), packaged.clone());
        lifecycle
            .install_packaged_sidecar()
            .expect("first companion set");
        let first_descriptor =
            read_descriptor(&root.join("install").join("current.json")).expect("first descriptor");
        let first_release = root
            .join("install")
            .join(&first_descriptor.helper_relative_path)
            .parent()
            .expect("first release")
            .to_path_buf();

        fs::write(
            package_root.join("orchestra-runner.exe"),
            b"new runner bytes",
        )
        .expect("runner-only rebuild");
        lifecycle
            .install_packaged_sidecar()
            .expect("second companion set");
        let second_descriptor =
            read_descriptor(&root.join("install").join("current.json")).expect("second descriptor");
        let second_release = root
            .join("install")
            .join(&second_descriptor.helper_relative_path)
            .parent()
            .expect("second release")
            .to_path_buf();

        assert_eq!(second_descriptor.generation, 2);
        assert_ne!(first_release, second_release);
        assert_eq!(
            fs::read(first_release.join("orchestra-runner.exe")).expect("prior runner"),
            b"packaged runner bytes"
        );
        assert_eq!(
            fs::read(second_release.join("orchestra-runner.exe")).expect("current runner"),
            b"new runner bytes"
        );
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(package_root);
    }

    #[test]

    fn normal_development_start_preparation_refreshes_stale_packaged_bytes() {
        let root = temp_root("development-start-refresh");
        let first_package_root = temp_root("development-start-first");
        let first_packaged = first_package_root.join("orchestra-sidecar.exe");
        fs::write(&first_packaged, b"stale installed development build").expect("first package");
        write_packaged_companions(&first_package_root);
        NativeServiceLifecycle::with_packaged_sidecar(root.clone(), first_packaged)
            .prepare_development_descriptor()
            .expect("first preparation");

        let second_package_root = temp_root("development-start-second");
        let second_packaged = second_package_root.join("orchestra-sidecar.exe");
        fs::write(&second_packaged, b"current packaged development build").expect("second package");
        write_packaged_companions(&second_package_root);
        let current =
            NativeServiceLifecycle::with_packaged_sidecar(root.clone(), second_packaged.clone())
                .prepare_development_descriptor()
                .expect("normal start preparation");

        assert_eq!(current.generation, 2);
        assert_eq!(
            current.helper_sha256,
            file_sha256(&second_packaged).expect("hash")
        );
        assert_eq!(
            fs::read(root.join("install").join(&current.helper_relative_path))
                .expect("current installed bytes"),
            b"current packaged development build"
        );

        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(first_package_root);
        let _ = fs::remove_dir_all(second_package_root);
    }

    #[test]

    fn arbitrary_paths_incomplete_release_trust_and_bad_confirmations_fail_closed() {
        assert_eq!(
            validate_relative_helper("../../evil.exe"),
            Err(LifecycleError::InvalidDescriptor)
        );
        assert_eq!(
            validate_relative_helper("helper.cmd"),
            Err(LifecycleError::InvalidDescriptor)
        );
        assert_eq!(
            validate_confirmation("short"),
            Err(LifecycleError::InvalidRequest)
        );

        let root = temp_root("release");
        let install = root.join("install");
        let helper = install.join("helper.exe");
        fs::create_dir_all(&install).expect("install");
        fs::write(&helper, b"release helper").expect("helper");
        write_json(
            &install.join("current.json"),
            serde_json::json!({
                "generation": 2,
                "serviceVersion": "2.0.0",
                "helperRelativePath": "helper.exe",
                "helperSha256": file_sha256(&helper).expect("hash"),
                "trustMode": "release"
            }),
        );
        assert_eq!(
            NativeServiceLifecycle::new(root.clone()).verified_launch(
                LifecycleOperation::Start,
                "confirmation-0001",
                "upgrade-operation-0001"
            ),
            Err(LifecycleError::InvalidDescriptor)
        );
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(windows)]
    #[test]

    fn release_start_has_no_unpinned_or_development_fallback() {
        let root = temp_root("release-pins");
        let package = temp_root("release-package");
        let sidecar = package.join("orchestra-sidecar.exe");
        for (name, bytes) in [
            ("orchestra-sidecar.exe", b"sidecar".as_slice()),
            ("orchestra-preview-node.exe", b"preview".as_slice()),
            ("orchestra-runner.exe", b"runner".as_slice()),
            ("orchestra-agent-node.exe", b"agent".as_slice()),
            ("agent-runtime-manifest.json", b"{}".as_slice()),
            ("installed-payload-manifest.json", b"{}".as_slice()),
            (
                "installed-payload-manifest.json.p7",
                b"signature".as_slice(),
            ),
        ] {
            fs::write(package.join(name), bytes).unwrap();
        }
        assert!(matches!(
            NativeServiceLifecycle::with_packaged_sidecar(root.clone(), sidecar)
                .prepare_release_descriptor(),
            Err(LifecycleError::ReleaseTrustUnavailable)
        ));
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(package);
    }

    #[cfg(windows)]
    #[test]

    fn optional_time_recovery_resources_distinguish_absent_empty_present_and_oversized() {
        let root = temp_root("time-recovery-resource");
        let path = root.join("trusted-time-recovery.json");
        assert_eq!(read_optional_bounded(&path, 8).unwrap(), None);
        fs::write(&path, b"").unwrap();
        assert_eq!(read_optional_bounded(&path, 8).unwrap(), None);
        fs::write(&path, b"signed").unwrap();
        assert_eq!(
            read_optional_bounded(&path, 8).unwrap(),
            Some(b"signed".to_vec())
        );
        fs::write(&path, b"oversized").unwrap();
        assert_eq!(
            read_optional_bounded(&path, 8).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
        let _ = fs::remove_dir_all(root);
    }
}
