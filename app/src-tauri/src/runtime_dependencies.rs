//! Release-pinned downloadable ACP runtime dependencies (ADR-137, ADR-329).
//!
//! The signed package carries only this manifest. Heavy third-party runtime bytes are
//! fetched from exact HTTPS URLs in that manifest, size/hash checked before expansion,
//! verified file-by-file, and atomically activated as one immutable generation. The MSIX app
//! runs this on first launch and on the human's Try again or Repair (ADR-329).

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MANIFEST_SCHEMA: &str = "orchestra.acp-runtime.v4";
const ACTIVATION_RECEIPT_SCHEMA: &str = "orchestra.runtime-dependency-activation.v1";
const ACTIVATION_RECEIPT_FILE: &str = "activation-receipt.json";
const MAX_MANIFEST_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ACTIVATION_RECEIPT_BYTES: u64 = 4 * 1024;
const MAX_PACK_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_INSTALLED_BYTES: u64 = 6 * 1024 * 1024 * 1024;
// Installation-only reuse inspects bounded, receipt-bound metadata, never an unbounded runtime tree.
const MAX_REUSE_GENERATIONS: usize = 16;
const MAX_REUSE_MANIFEST_BYTES: u64 = MAX_MANIFEST_BYTES;
const REQUIRED_PACKS: [(&str, &str); 2] = [
    ("agent-core", "agent-core.pack.gz"),
    ("managed-mcp", "managed-mcp.pack.gz"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeDependencyError {
    Unavailable,
    ManifestInvalid,
    DownloadUnavailable,
    DownloadFailed,
    IntegrityFailed,
    InstallFailed,
    InstallInProgress,
}

impl RuntimeDependencyError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable => "RUNTIME_DEPENDENCIES_UNAVAILABLE",
            Self::ManifestInvalid => "RUNTIME_DEPENDENCY_MANIFEST_INVALID",
            Self::DownloadUnavailable => "RUNTIME_DEPENDENCY_DOWNLOAD_UNAVAILABLE",
            Self::DownloadFailed => "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED",
            Self::IntegrityFailed => "RUNTIME_DEPENDENCY_INTEGRITY_FAILED",
            Self::InstallFailed => "RUNTIME_DEPENDENCY_INSTALL_FAILED",
            Self::InstallInProgress => "RUNTIME_DEPENDENCY_INSTALL_IN_PROGRESS",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDependencyObservation {
    pub state: String,
    pub pack_count: usize,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    pub restart_required: bool,
}

/// ADR-329: which part of an acquisition is running, for the app's progress card.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeDependencyStage {
    Downloading,
    Verifying,
}

/// ADR-329: how far an acquisition has got. Byte counts only; no path, URL or file name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDependencyProgress {
    pub stage: RuntimeDependencyStage,
    pub completed_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDependencyInstallOutcome {
    pub state: String,
    pub pack_count: usize,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    pub restart_required: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    schema_version: String,
    packs: Vec<RuntimePack>,
    files: Vec<RuntimeFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePack {
    id: String,
    file_name: String,
    size_bytes: u64,
    sha256: String,
    #[serde(default)]
    download_url: Option<String>,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct RuntimeFile {
    path: String,
    pack: String,
    size_bytes: u64,
    sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RuntimeDependencySummary {
    pack_count: usize,
    download_bytes: u64,
    installed_bytes: u64,
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeDependencyActivationReceipt {
    schema_version: String,
    manifest_sha256: String,
    pack_count: usize,
    download_bytes: u64,
    installed_bytes: u64,
}

#[derive(Clone)]
pub struct NativeRuntimeDependencies {
    inner: Arc<RuntimeDependencyInstaller>,
}

struct RuntimeDependencyInstaller {
    data_root: PathBuf,
    manifest_path: Option<PathBuf>,
    development_pack_root: Option<PathBuf>,
    installing: AtomicBool,
}

impl Default for NativeRuntimeDependencies {
    fn default() -> Self {
        Self {
            inner: Arc::new(RuntimeDependencyInstaller {
                data_root: orchestra_data_root().unwrap_or_default(),
                manifest_path: packaged_manifest_path(),
                development_pack_root: development_pack_root(),
                installing: AtomicBool::new(false),
            }),
        }
    }
}

impl NativeRuntimeDependencies {
    #[cfg(test)]
    fn new(data_root: PathBuf, manifest_path: PathBuf, pack_root: PathBuf) -> Self {
        Self {
            inner: Arc::new(RuntimeDependencyInstaller {
                data_root,
                manifest_path: Some(manifest_path),
                development_pack_root: Some(pack_root),
                installing: AtomicBool::new(false),
            }),
        }
    }

    pub(crate) fn for_installer(local_pack_root: Option<PathBuf>) -> Self {
        Self {
            inner: Arc::new(RuntimeDependencyInstaller {
                data_root: orchestra_data_root().unwrap_or_default(),
                manifest_path: packaged_manifest_path(),
                development_pack_root: local_pack_root,
                installing: AtomicBool::new(false),
            }),
        }
    }

    pub fn observe(
        &self,
        expected_manifest_sha256: &str,
    ) -> Result<RuntimeDependencyObservation, RuntimeDependencyError> {
        self.inner.observe(expected_manifest_sha256)
    }

    pub fn install(
        &self,
        expected_manifest_sha256: &str,
    ) -> Result<RuntimeDependencyInstallOutcome, RuntimeDependencyError> {
        self.install_with_progress(expected_manifest_sha256, None, &mut |_| {})
    }

    /// ADR-329: install or repair, reporting progress. A human-chosen folder of packs is tried
    /// before the manifest's URLs; only the manifest-named files are read from it.
    pub fn install_with_progress(
        &self,
        expected_manifest_sha256: &str,
        local_pack_root: Option<&Path>,
        progress: &mut dyn FnMut(RuntimeDependencyProgress),
    ) -> Result<RuntimeDependencyInstallOutcome, RuntimeDependencyError> {
        if self.inner.installing.swap(true, Ordering::AcqRel) {
            return Err(RuntimeDependencyError::InstallInProgress);
        }
        let result = self
            .inner
            .install(expected_manifest_sha256, local_pack_root, progress);
        self.inner.installing.store(false, Ordering::Release);
        result
    }

    /// Explicit Development preparation may reuse an unchanged installer receipt.
    /// Ordinary launch never calls this; explicit install/repair always re-verifies.
    pub fn prepare_development_installation(
        &self,
        expected_manifest_sha256: &str,
    ) -> Result<(), RuntimeDependencyError> {
        if self.observe(expected_manifest_sha256)?.state == "installed" {
            return Ok(());
        }
        self.install(expected_manifest_sha256).map(|_| ())
    }
}

impl RuntimeDependencyInstaller {
    fn manifest(&self) -> Result<(Vec<u8>, RuntimeManifest, String), RuntimeDependencyError> {
        let manifest_path = self
            .manifest_path
            .as_ref()
            .ok_or(RuntimeDependencyError::Unavailable)?;
        let bytes = read_bounded(manifest_path, MAX_MANIFEST_BYTES)
            .map_err(|_| RuntimeDependencyError::ManifestInvalid)?;
        let manifest: RuntimeManifest =
            serde_json::from_slice(&bytes).map_err(|_| RuntimeDependencyError::ManifestInvalid)?;
        validate_manifest(&manifest)?;
        let digest = hex::encode(Sha256::digest(&bytes));
        Ok((bytes, manifest, digest))
    }

    fn observe(
        &self,
        expected_manifest_sha256: &str,
    ) -> Result<RuntimeDependencyObservation, RuntimeDependencyError> {
        let (_, manifest, digest) = self.manifest()?;
        if expected_manifest_sha256 != format!("sha256:{digest}") {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
        let summary = manifest_summary(&manifest)?;
        // Settings is display-only. It reads the bounded receipt written after the
        // installer's full verification instead of hashing the complete generation.
        // Full verification belongs to installation/repair, not app startup (ADR-158).
        let installed = activation_receipt_matches(
            &dependency_root(&self.data_root).join(&digest),
            &digest,
            summary,
        );
        Ok(RuntimeDependencyObservation {
            state: if self.installing.load(Ordering::Acquire) {
                "installing"
            } else if installed {
                "installed"
            } else {
                "notInstalled"
            }
            .to_owned(),
            pack_count: summary.pack_count,
            download_bytes: summary.download_bytes,
            installed_bytes: summary.installed_bytes,
            restart_required: false,
        })
    }

    fn install(
        &self,
        expected_manifest_sha256: &str,
        local_pack_root: Option<&Path>,
        progress: &mut dyn FnMut(RuntimeDependencyProgress),
    ) -> Result<RuntimeDependencyInstallOutcome, RuntimeDependencyError> {
        let (manifest_bytes, manifest, digest) = self.manifest()?;
        if expected_manifest_sha256 != format!("sha256:{digest}") {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
        let total_bytes = manifest_summary(&manifest)?.download_bytes;
        let root = dependency_root(&self.data_root);
        let cache = root.join("cache").join(&digest);
        progress(RuntimeDependencyProgress {
            stage: RuntimeDependencyStage::Verifying,
            completed_bytes: 0,
            total_bytes,
        });
        if verify_installed_generation(&self.data_root, &digest, &manifest).is_ok() {
            write_activation_receipt(&root.join(&digest), &digest, &manifest)?;
            let _ = fs::remove_dir_all(&cache);
            return install_outcome(&manifest);
        }
        fs::create_dir_all(&root).map_err(|_| RuntimeDependencyError::InstallFailed)?;
        fs::create_dir_all(&cache).map_err(|_| RuntimeDependencyError::InstallFailed)?;
        let destination = root.join(&digest);
        let temporary = root.join(format!(".{digest}.{}.tmp", uuid::Uuid::new_v4().simple()));
        fs::create_dir(&temporary).map_err(|_| RuntimeDependencyError::InstallFailed)?;
        let local_pack_root = local_pack_root.or(self.development_pack_root.as_deref());
        let result = self.stage_generation(
            &temporary,
            &cache,
            &manifest_bytes,
            &manifest,
            &digest,
            local_pack_root,
            progress,
        );
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&temporary);
            return Err(error);
        }
        if destination.exists()
            && verify_installed_generation(&self.data_root, &digest, &manifest).is_ok()
        {
            write_activation_receipt(&destination, &digest, &manifest)?;
            let _ = fs::remove_dir_all(&temporary);
        } else if destination.exists() {
            replace_corrupt_generation(&destination, &temporary)?;
        } else if fs::rename(&temporary, &destination).is_err() {
            let _ = fs::remove_dir_all(&temporary);
            return Err(RuntimeDependencyError::InstallFailed);
        }
        verify_installed_generation(&self.data_root, &digest, &manifest)?;
        if !activation_receipt_matches(&destination, &digest, manifest_summary(&manifest)?) {
            return Err(RuntimeDependencyError::InstallFailed);
        }
        let _ = fs::remove_dir_all(&cache);
        install_outcome(&manifest)
    }

    #[allow(clippy::too_many_arguments)]
    fn stage_generation(
        &self,
        destination: &Path,
        cache: &Path,
        manifest_bytes: &[u8],
        manifest: &RuntimeManifest,
        digest: &str,
        local_pack_root: Option<&Path>,
        progress: &mut dyn FnMut(RuntimeDependencyProgress),
    ) -> Result<(), RuntimeDependencyError> {
        let runtime_root = destination.join("runtime");
        fs::create_dir(&runtime_root).map_err(|_| RuntimeDependencyError::InstallFailed)?;
        let total_bytes = manifest_summary(manifest)?.download_bytes;
        let mut completed_bytes = 0_u64;
        let reusable = reusable_pack_sources(&dependency_root(&self.data_root), digest, manifest);
        for pack in &manifest.packs {
            if reusable.get(&pack.id).is_some_and(|source| {
                copy_reusable_pack(source, &runtime_root, &pack.id, &manifest.files)
            }) {
                completed_bytes = completed_bytes.saturating_add(pack.size_bytes);
                progress(RuntimeDependencyProgress {
                    stage: RuntimeDependencyStage::Verifying,
                    completed_bytes,
                    total_bytes,
                });
                continue;
            }
            let local_source = local_pack_root
                .map(|root| root.join(&pack.file_name))
                .filter(|source| source.is_file());
            let archive =
                acquire_verified_pack(cache, pack, local_source.as_deref(), &mut |bytes| {
                    progress(RuntimeDependencyProgress {
                        stage: RuntimeDependencyStage::Downloading,
                        completed_bytes: completed_bytes.saturating_add(bytes),
                        total_bytes,
                    })
                })?;
            completed_bytes = completed_bytes.saturating_add(pack.size_bytes);
            extract_pack(&archive, &runtime_root, &pack.id, &manifest.files)?;
        }
        progress(RuntimeDependencyProgress {
            stage: RuntimeDependencyStage::Verifying,
            completed_bytes: total_bytes,
            total_bytes,
        });
        fs::write(runtime_root.join("runtime-manifest.json"), manifest_bytes)
            .map_err(|_| RuntimeDependencyError::InstallFailed)?;
        verify_runtime_root(&runtime_root, manifest)?;
        write_activation_receipt(destination, digest, manifest)?;
        Ok(())
    }
}

/// A metadata-only update may reuse an exactly matching pack from an earlier activated generation.
/// Never used by observe/startup lookup: receipts select candidates, then copied bytes are verified.
fn reusable_pack_sources(
    root: &Path,
    current_digest: &str,
    manifest: &RuntimeManifest,
) -> HashMap<String, PathBuf> {
    let mut sources = HashMap::new();
    let Ok(entries) = fs::read_dir(root) else {
        return sources;
    };
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(digest) = name.to_str() else {
            continue;
        };
        if digest == current_digest || !is_sha256(digest) || !is_real_directory(&entry.path()) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok();
        candidates.push((modified, digest.to_owned(), entry.path()));
        // Bound retained coordinates even if the human has kept many old installations.
        candidates.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
        candidates.truncate(MAX_REUSE_GENERATIONS);
    }
    // Prefer recent installations, but a timestamp never grants trust or selects different bytes.
    let mut remaining = MAX_REUSE_MANIFEST_BYTES;
    for (_, digest, generation) in candidates.into_iter().take(MAX_REUSE_GENERATIONS) {
        let runtime = generation.join("runtime");
        let path = runtime.join("runtime-manifest.json");
        if !is_real_directory(&runtime) {
            continue;
        }
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        // Charge the entire attempted read (including the overflow sentinel) even on failure.
        let allowance = metadata.len().saturating_add(1);
        if is_link(&metadata) || !metadata.is_file() || allowance > remaining {
            continue;
        }
        remaining -= allowance;
        let Ok(bytes) = read_bounded(&path, metadata.len()) else {
            continue;
        };
        if hex::encode(Sha256::digest(&bytes)) != digest {
            continue;
        }
        let Ok(prior) = serde_json::from_slice::<RuntimeManifest>(&bytes) else {
            continue;
        };
        if validate_manifest(&prior).is_err() {
            continue;
        }
        let Ok(summary) = manifest_summary(&prior) else {
            continue;
        };
        if !activation_receipt_matches(&generation, &digest, summary) {
            continue;
        }
        for pack in &manifest.packs {
            if sources.contains_key(&pack.id) {
                continue;
            }
            let identical = prior.packs.iter().any(|candidate| {
                candidate.id == pack.id
                    && candidate.file_name == pack.file_name
                    && candidate.size_bytes == pack.size_bytes
                    && candidate.sha256 == pack.sha256
            }) && prior
                .files
                .iter()
                .filter(|file| file.pack == pack.id)
                .eq(manifest.files.iter().filter(|file| file.pack == pack.id));
            if identical {
                sources.insert(pack.id.clone(), runtime.clone());
            }
        }
        if sources.len() == manifest.packs.len() {
            break;
        }
    }
    sources
}

/// Copy into private staging files rather than hard-linking mutable generations. A damaged or linked
/// source discards only this partial pack and falls back to the authenticated archive acquisition.
fn copy_reusable_pack(
    source: &Path,
    destination: &Path,
    pack_id: &str,
    files: &[RuntimeFile],
) -> bool {
    let entries: Vec<_> = files.iter().filter(|entry| entry.pack == pack_id).collect();
    let mut created = Vec::new();
    let copied = (|| -> Result<(), RuntimeDependencyError> {
        if !is_real_directory(source) {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
        for entry in &entries {
            let relative = validate_relative_path(&entry.path)?;
            let candidate = source.join(&relative);
            // Reject every source ancestor below the admitted generation, including Windows junctions.
            let mut cursor = candidate.as_path();
            loop {
                let metadata = fs::symlink_metadata(cursor)
                    .map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
                if is_link(&metadata) {
                    return Err(RuntimeDependencyError::IntegrityFailed);
                }
                if cursor == source {
                    break;
                }
                cursor = cursor
                    .parent()
                    .ok_or(RuntimeDependencyError::IntegrityFailed)?;
            }
            let metadata = fs::symlink_metadata(&candidate)
                .map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
            if !metadata.is_file() || metadata.len() != entry.size_bytes {
                return Err(RuntimeDependencyError::IntegrityFailed);
            }
            let target = destination.join(relative);
            fs::create_dir_all(
                target
                    .parent()
                    .ok_or(RuntimeDependencyError::ManifestInvalid)?,
            )
            .map_err(|_| RuntimeDependencyError::InstallFailed)?;
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|_| RuntimeDependencyError::InstallFailed)?;
            created.push(target);
            let mut input =
                File::open(&candidate).map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
            let mut digest = Sha256::new();
            let mut remaining = entry.size_bytes;
            let mut buffer = [0_u8; 128 * 1024];
            while remaining > 0 {
                let maximum = remaining.min(buffer.len() as u64) as usize;
                let length = input
                    .read(&mut buffer[..maximum])
                    .map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
                if length == 0 {
                    return Err(RuntimeDependencyError::IntegrityFailed);
                }
                output
                    .write_all(&buffer[..length])
                    .map_err(|_| RuntimeDependencyError::InstallFailed)?;
                digest.update(&buffer[..length]);
                remaining -= length as u64;
            }
            if input
                .read(&mut buffer[..1])
                .map_err(|_| RuntimeDependencyError::IntegrityFailed)?
                != 0
                || hex::encode(digest.finalize()) != entry.sha256
            {
                return Err(RuntimeDependencyError::IntegrityFailed);
            }
            output
                .sync_all()
                .map_err(|_| RuntimeDependencyError::InstallFailed)?;
        }
        Ok(())
    })();
    if copied.is_err() {
        for path in created {
            let _ = fs::remove_file(path);
        }
    }
    copied.is_ok()
}

fn acquire_verified_pack(
    cache: &Path,
    pack: &RuntimePack,
    local_source: Option<&Path>,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<PathBuf, RuntimeDependencyError> {
    let archive = cache.join(&pack.file_name);
    let expected = (pack.size_bytes, pack.sha256.clone());
    if archive.is_file() {
        if file_size_and_sha256(&archive)? == expected {
            on_bytes(pack.size_bytes);
            return Ok(archive);
        }
        fs::remove_file(&archive).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    }

    // A process interruption can leave only this bounded partial file. It is
    // never trusted or extracted; the next attempt replaces it while retaining
    // previously completed, digest-verified packs in the same cache.
    let partial = cache.join(format!(".{}.partial", pack.file_name));
    if partial.exists() {
        fs::remove_file(&partial).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    }
    if let Some(source) = local_source {
        fs::copy(source, &partial).map_err(|_| RuntimeDependencyError::DownloadUnavailable)?;
        on_bytes(pack.size_bytes);
    } else {
        let url = pack
            .download_url
            .as_deref()
            .ok_or(RuntimeDependencyError::DownloadUnavailable)?;
        download_https(url, &partial, pack.size_bytes, on_bytes)?;
    }
    if file_size_and_sha256(&partial)? != expected {
        let _ = fs::remove_file(&partial);
        return Err(RuntimeDependencyError::IntegrityFailed);
    }
    fs::rename(&partial, &archive).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    Ok(archive)
}

fn replace_corrupt_generation(
    destination: &Path,
    prepared: &Path,
) -> Result<(), RuntimeDependencyError> {
    let parent = destination
        .parent()
        .ok_or(RuntimeDependencyError::InstallFailed)?;
    let name = destination
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or(RuntimeDependencyError::InstallFailed)?;
    let displaced = parent.join(format!(".{name}.{}.corrupt", uuid::Uuid::new_v4().simple()));
    fs::rename(destination, &displaced).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    if fs::rename(prepared, destination).is_err() {
        let _ = fs::rename(&displaced, destination);
        return Err(RuntimeDependencyError::InstallFailed);
    }
    let _ = fs::remove_dir_all(displaced);
    Ok(())
}

fn install_outcome(
    manifest: &RuntimeManifest,
) -> Result<RuntimeDependencyInstallOutcome, RuntimeDependencyError> {
    let summary = manifest_summary(manifest)?;
    Ok(RuntimeDependencyInstallOutcome {
        state: "installed".to_owned(),
        pack_count: summary.pack_count,
        download_bytes: summary.download_bytes,
        installed_bytes: summary.installed_bytes,
        restart_required: true,
    })
}

fn manifest_summary(
    manifest: &RuntimeManifest,
) -> Result<RuntimeDependencySummary, RuntimeDependencyError> {
    let installed_bytes = manifest
        .files
        .iter()
        .try_fold(0_u64, |total, entry| total.checked_add(entry.size_bytes))
        .ok_or(RuntimeDependencyError::ManifestInvalid)?;
    let download_bytes = manifest
        .packs
        .iter()
        .try_fold(0_u64, |total, pack| total.checked_add(pack.size_bytes))
        .ok_or(RuntimeDependencyError::ManifestInvalid)?;
    Ok(RuntimeDependencySummary {
        pack_count: manifest.packs.len(),
        download_bytes,
        installed_bytes,
    })
}

fn expected_activation_receipt(
    digest: &str,
    summary: RuntimeDependencySummary,
) -> RuntimeDependencyActivationReceipt {
    RuntimeDependencyActivationReceipt {
        schema_version: ACTIVATION_RECEIPT_SCHEMA.to_owned(),
        manifest_sha256: format!("sha256:{digest}"),
        pack_count: summary.pack_count,
        download_bytes: summary.download_bytes,
        installed_bytes: summary.installed_bytes,
    }
}

fn activation_receipt_matches(
    generation: &Path,
    digest: &str,
    summary: RuntimeDependencySummary,
) -> bool {
    if !is_real_directory(generation) || !is_real_directory(&generation.join("runtime")) {
        return false;
    }
    let receipt_path = generation.join(ACTIVATION_RECEIPT_FILE);
    let Ok(metadata) = fs::symlink_metadata(&receipt_path) else {
        return false;
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return false;
    }
    let Ok(bytes) = read_bounded(&receipt_path, MAX_ACTIVATION_RECEIPT_BYTES) else {
        return false;
    };
    let Ok(receipt) = serde_json::from_slice::<RuntimeDependencyActivationReceipt>(&bytes) else {
        return false;
    };
    receipt == expected_activation_receipt(digest, summary)
}

fn write_activation_receipt(
    generation: &Path,
    digest: &str,
    manifest: &RuntimeManifest,
) -> Result<(), RuntimeDependencyError> {
    let summary = manifest_summary(manifest)?;
    if activation_receipt_matches(generation, digest, summary) {
        return Ok(());
    }
    let receipt = expected_activation_receipt(digest, summary);
    let bytes = serde_json::to_vec(&receipt).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    if bytes.len() as u64 > MAX_ACTIVATION_RECEIPT_BYTES || !is_real_directory(generation) {
        return Err(RuntimeDependencyError::InstallFailed);
    }
    let receipt_path = generation.join(ACTIVATION_RECEIPT_FILE);
    let temporary = generation.join(format!(
        ".activation-receipt.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| RuntimeDependencyError::InstallFailed)?;
    if file
        .write_all(&bytes)
        .and_then(|_| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = fs::remove_file(&temporary);
        return Err(RuntimeDependencyError::InstallFailed);
    }
    drop(file);
    if receipt_path.exists() {
        fs::remove_file(&receipt_path).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    }
    if fs::rename(&temporary, &receipt_path).is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(RuntimeDependencyError::InstallFailed);
    }
    Ok(())
}

fn is_link(metadata: &fs::Metadata) -> bool {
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

fn is_real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir() && !is_link(&metadata))
}

/// Locate a previously activated installation without auditing its dependency tree.
/// ADR-329: the exact generation folder this release's manifest names, whether or not it is
/// active yet. The service checks that folder each time an agent starts, so agents can use the
/// tools as soon as acquisition activates them, without a service restart. Nothing is installed,
/// walked or hashed here (ADR-158); the folder only appears through atomic activation.
pub(crate) fn expected_runtime(
    data_root: &Path,
    manifest_path: &Path,
) -> Result<(PathBuf, String), RuntimeDependencyError> {
    let bytes = read_bounded(manifest_path, MAX_MANIFEST_BYTES)
        .map_err(|_| RuntimeDependencyError::ManifestInvalid)?;
    let manifest: RuntimeManifest =
        serde_json::from_slice(&bytes).map_err(|_| RuntimeDependencyError::ManifestInvalid)?;
    validate_manifest(&manifest)?;
    let digest = hex::encode(Sha256::digest(&bytes));
    Ok((
        dependency_root(data_root).join(&digest).join("runtime"),
        format!("sha256:{digest}"),
    ))
}

/// This receipt is installation history, not fresh evidence about executable bytes;
/// the existing runtime/tool launch boundaries retain their exact entry-point checks.
#[cfg(test)]
pub(crate) fn activated_runtime(
    data_root: &Path,
    manifest_path: &Path,
) -> Result<Option<(PathBuf, String)>, RuntimeDependencyError> {
    let bytes = read_bounded(manifest_path, MAX_MANIFEST_BYTES)
        .map_err(|_| RuntimeDependencyError::ManifestInvalid)?;
    let manifest: RuntimeManifest =
        serde_json::from_slice(&bytes).map_err(|_| RuntimeDependencyError::ManifestInvalid)?;
    validate_manifest(&manifest)?;
    let digest = hex::encode(Sha256::digest(&bytes));
    let generation = dependency_root(data_root).join(&digest);
    if !activation_receipt_matches(&generation, &digest, manifest_summary(&manifest)?) {
        return Ok(None);
    }
    Ok(Some((
        generation.join("runtime"),
        format!("sha256:{digest}"),
    )))
}

fn verify_installed_generation(
    data_root: &Path,
    digest: &str,
    manifest: &RuntimeManifest,
) -> Result<PathBuf, RuntimeDependencyError> {
    let generation = dependency_root(data_root).join(digest);
    if !is_real_directory(&generation) {
        return Err(RuntimeDependencyError::Unavailable);
    }
    let runtime_root = generation.join("runtime");
    if !is_real_directory(&runtime_root) {
        return Err(RuntimeDependencyError::IntegrityFailed);
    }
    verify_runtime_root(&runtime_root, manifest)?;
    if file_size_and_sha256(&runtime_root.join("runtime-manifest.json"))?.1 != digest {
        return Err(RuntimeDependencyError::IntegrityFailed);
    }
    Ok(runtime_root)
}

fn verify_runtime_root(
    root: &Path,
    manifest: &RuntimeManifest,
) -> Result<(), RuntimeDependencyError> {
    if !root.is_dir() {
        return Err(RuntimeDependencyError::Unavailable);
    }
    let mut expected = HashSet::new();
    for entry in &manifest.files {
        let relative = validate_relative_path(&entry.path)?;
        expected.insert(relative.clone());
        let candidate = root.join(relative);
        let metadata = fs::symlink_metadata(&candidate)
            .map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
        if metadata.file_type().is_symlink()
            || !metadata.is_file()
            || metadata.len() != entry.size_bytes
            || file_size_and_sha256(&candidate)?.1 != entry.sha256
        {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
    }
    expected.insert(PathBuf::from("runtime-manifest.json"));
    let mut actual = HashSet::new();
    collect_files(root, root, &mut actual)?;
    if actual != expected {
        return Err(RuntimeDependencyError::IntegrityFailed);
    }
    Ok(())
}

fn validate_manifest(manifest: &RuntimeManifest) -> Result<(), RuntimeDependencyError> {
    if manifest.schema_version != MANIFEST_SCHEMA
        || manifest.packs.len() != REQUIRED_PACKS.len()
        || manifest.files.is_empty()
    {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    let mut packs = HashMap::new();
    let mut download_total = 0_u64;
    for pack in &manifest.packs {
        if !is_token(&pack.id)
            || !REQUIRED_PACKS
                .iter()
                .any(|(id, file_name)| *id == pack.id && *file_name == pack.file_name)
            || packs.insert(pack.id.as_str(), pack).is_some()
            || pack.size_bytes == 0
            || pack.size_bytes > MAX_PACK_BYTES
            || !is_sha256(&pack.sha256)
            || pack
                .download_url
                .as_deref()
                .is_some_and(|url| validate_https_url(url, &pack.file_name).is_err())
        {
            return Err(RuntimeDependencyError::ManifestInvalid);
        }
        download_total = download_total
            .checked_add(pack.size_bytes)
            .ok_or(RuntimeDependencyError::ManifestInvalid)?;
    }
    if download_total > MAX_INSTALLED_BYTES {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    let mut paths = HashSet::new();
    let mut pack_file_counts = HashMap::new();
    let mut installed_total = 0_u64;
    for entry in &manifest.files {
        let relative = validate_relative_path(&entry.path)?;
        if !paths.insert(relative)
            || !packs.contains_key(entry.pack.as_str())
            || !is_sha256(&entry.sha256)
        {
            return Err(RuntimeDependencyError::ManifestInvalid);
        }
        *pack_file_counts
            .entry(entry.pack.as_str())
            .or_insert(0_usize) += 1;
        installed_total = installed_total
            .checked_add(entry.size_bytes)
            .ok_or(RuntimeDependencyError::ManifestInvalid)?;
    }
    if installed_total == 0
        || installed_total > MAX_INSTALLED_BYTES
        || manifest
            .packs
            .iter()
            .any(|pack| !pack_file_counts.contains_key(pack.id.as_str()))
    {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    Ok(())
}

fn extract_pack(
    archive: &Path,
    runtime_root: &Path,
    pack_id: &str,
    files: &[RuntimeFile],
) -> Result<(), RuntimeDependencyError> {
    let input = File::open(archive).map_err(|_| RuntimeDependencyError::InstallFailed)?;
    let mut input = GzDecoder::new(BufReader::new(input));
    for entry in files.iter().filter(|entry| entry.pack == pack_id) {
        let relative = validate_relative_path(&entry.path)?;
        let destination = runtime_root.join(relative);
        fs::create_dir_all(
            destination
                .parent()
                .ok_or(RuntimeDependencyError::ManifestInvalid)?,
        )
        .map_err(|_| RuntimeDependencyError::InstallFailed)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination)
            .map_err(|_| RuntimeDependencyError::InstallFailed)?;
        let copied = {
            let mut bounded = input.by_ref().take(entry.size_bytes);
            std::io::copy(&mut bounded, &mut output)
                .map_err(|_| RuntimeDependencyError::IntegrityFailed)?
        };
        if copied != entry.size_bytes {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
        output
            .flush()
            .and_then(|_| output.sync_all())
            .map_err(|_| RuntimeDependencyError::InstallFailed)?;
    }
    let mut trailing = [0_u8; 1];
    if input
        .read(&mut trailing)
        .map_err(|_| RuntimeDependencyError::IntegrityFailed)?
        != 0
    {
        return Err(RuntimeDependencyError::IntegrityFailed);
    }
    Ok(())
}

#[cfg(windows)]
fn download_https(
    url: &str,
    destination: &Path,
    expected_size: u64,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<(), RuntimeDependencyError> {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryHeaders,
        WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
        WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE,
        WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
        WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };

    struct Handle(*mut c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { WinHttpCloseHandle(self.0) };
            }
        }
    }

    let (host, path) = split_https_url(url)?;
    let agent = wide("Orchestra-runtime-dependencies/1");
    let host = wide(&host);
    let path = wide(&path);
    let get = wide("GET");
    let session = Handle(unsafe {
        WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        )
    });
    if session.0.is_null() {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    if unsafe { WinHttpSetTimeouts(session.0, 30_000, 30_000, 30_000, 120_000) } == 0 {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    let connection = Handle(unsafe { WinHttpConnect(session.0, host.as_ptr(), 443, 0) });
    if connection.0.is_null() {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    let request = Handle(unsafe {
        WinHttpOpenRequest(
            connection.0,
            get.as_ptr(),
            path.as_ptr(),
            null(),
            null(),
            null(),
            WINHTTP_FLAG_SECURE,
        )
    });
    if request.0.is_null() {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    let redirect_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    if unsafe {
        WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_REDIRECT_POLICY,
            (&redirect_policy as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    } == 0
    {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    if unsafe { WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0) } == 0
        || unsafe { WinHttpReceiveResponse(request.0, null_mut()) } == 0
    {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    let mut status = 0_u32;
    let mut status_bytes = std::mem::size_of::<u32>() as u32;
    let mut index = 0_u32;
    if unsafe {
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut status_bytes,
            &mut index,
        )
    } == 0
        || status != 200
    {
        return Err(RuntimeDependencyError::DownloadFailed);
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|_| RuntimeDependencyError::InstallFailed)?;
    let mut total = 0_u64;
    let mut buffer = vec![0_u8; 256 * 1024];
    loop {
        let mut read = 0_u32;
        if unsafe {
            WinHttpReadData(
                request.0,
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                &mut read,
            )
        } == 0
        {
            return Err(RuntimeDependencyError::DownloadFailed);
        }
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .ok_or(RuntimeDependencyError::IntegrityFailed)?;
        if total > expected_size {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
        output
            .write_all(&buffer[..read as usize])
            .map_err(|_| RuntimeDependencyError::InstallFailed)?;
        on_bytes(total);
    }
    output
        .flush()
        .and_then(|_| output.sync_all())
        .map_err(|_| RuntimeDependencyError::InstallFailed)?;
    if total != expected_size {
        return Err(RuntimeDependencyError::IntegrityFailed);
    }
    Ok(())
}

#[cfg(not(windows))]

fn download_https(
    _url: &str,
    _destination: &Path,
    _expected_size: u64,
    _on_bytes: &mut dyn FnMut(u64),
) -> Result<(), RuntimeDependencyError> {
    Err(RuntimeDependencyError::DownloadUnavailable)
}

fn validate_https_url(url: &str, file_name: &str) -> Result<(), RuntimeDependencyError> {
    let (_, path) = split_https_url(url)?;
    if !path.ends_with(&format!("/{file_name}")) {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    Ok(())
}

fn split_https_url(url: &str) -> Result<(String, String), RuntimeDependencyError> {
    if url.len() > 2048 || url.contains(['?', '#', '@']) {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    let remainder = url
        .strip_prefix("https://")
        .ok_or(RuntimeDependencyError::ManifestInvalid)?;
    let (authority, path) = remainder
        .split_once('/')
        .ok_or(RuntimeDependencyError::ManifestInvalid)?;
    let host = authority.strip_suffix(":443").unwrap_or(authority);
    if host.is_empty()
        || host.len() > 253
        || host.starts_with('.')
        || host.ends_with('.')
        || host
            .bytes()
            .any(|byte| !(byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-')))
        || path.is_empty()
        || path.contains('\\')
        || path.split('/').any(|part| part == "." || part == "..")
    {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    Ok((host.to_owned(), format!("/{path}")))
}

fn validate_relative_path(value: &str) -> Result<PathBuf, RuntimeDependencyError> {
    let path = Path::new(value);
    if value.is_empty()
        || value.len() > 2048
        || value.contains(['\\', ':'])
        || path.is_absolute()
        || !path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
        || value == "runtime-manifest.json"
    {
        return Err(RuntimeDependencyError::ManifestInvalid);
    }
    Ok(path.to_path_buf())
}

fn collect_files(
    root: &Path,
    directory: &Path,
    files: &mut HashSet<PathBuf>,
) -> Result<(), RuntimeDependencyError> {
    for entry in fs::read_dir(directory).map_err(|_| RuntimeDependencyError::IntegrityFailed)? {
        let entry = entry.map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
        let file_type = entry
            .file_type()
            .map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
        if file_type.is_symlink() {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
        if file_type.is_dir() {
            collect_files(root, &entry.path(), files)?;
        } else if file_type.is_file() {
            files.insert(
                entry
                    .path()
                    .strip_prefix(root)
                    .map_err(|_| RuntimeDependencyError::IntegrityFailed)?
                    .to_path_buf(),
            );
        } else {
            return Err(RuntimeDependencyError::IntegrityFailed);
        }
    }
    Ok(())
}

fn file_size_and_sha256(path: &Path) -> Result<(u64, String), RuntimeDependencyError> {
    let mut file = File::open(path).map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
    let size = file
        .metadata()
        .map_err(|_| RuntimeDependencyError::IntegrityFailed)?
        .len();
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 128 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| RuntimeDependencyError::IntegrityFailed)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok((size, hex::encode(digest.finalize())))
}

fn read_bounded(path: &Path, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    let file = File::open(path)?;
    if file.metadata()?.len() > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "bounded file too large",
        ));
    }
    let mut bytes = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "bounded file too large",
        ));
    }
    Ok(bytes)
}

fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => true,
            b'.' | b'_' | b'-' => index > 0,
            _ => false,
        })
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn dependency_root(data_root: &Path) -> PathBuf {
    data_root.join("runtime-dependencies")
}

fn packaged_manifest_path() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(Path::to_path_buf))
        .map(|directory| directory.join("agent-runtime-manifest.json"))
}

fn development_pack_root() -> Option<PathBuf> {
    if !cfg!(feature = "development-bundle") {
        return None;
    }
    // ADR-329: a registered Development package carries its exact packs beside the executable.
    let packaged = std::env::current_exe()
        .ok()
        .and_then(|executable| {
            executable
                .parent()
                .map(|directory| directory.join("runtime-packs"))
        })
        .filter(|directory| directory.is_dir());
    if packaged.is_some() {
        return packaged;
    }
    std::env::current_dir().ok().and_then(|current| {
        current
            .ancestors()
            .find(|path| path.join("AGENTS.md").is_file() && path.join(".git").exists())
            .map(|root| {
                root.join("app")
                    .join("src-tauri")
                    .join("resources")
                    .join("agent-runtime-packs")
            })
    })
}

/// ADR-329: the shell's one data folder.
fn orchestra_data_root() -> Option<PathBuf> {
    crate::data_root::orchestra_data_root()
}

#[cfg(windows)]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use serde_json::json;
    use std::io::Write;

    struct TestRoot(PathBuf);

    impl TestRoot {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "orchestra-runtime-dependencies-{}",
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir(&path).expect("temp root");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fixture() -> (TestRoot, NativeRuntimeDependencies, PathBuf) {
        let root = TestRoot::new();
        let pack_root = root.path().join("packs");
        fs::create_dir(&pack_root).expect("pack root");
        let files = [
            ("agent-core", "agent.txt", b"agent".as_slice()),
            ("managed-mcp", "managed.txt", b"managed".as_slice()),
        ];
        assert_eq!(
            files.len(),
            REQUIRED_PACKS.len(),
            "fixture must cover every required pack"
        );
        let mut packs = Vec::new();
        let mut manifest_files = Vec::new();
        for ((id, file_name), (_, path, bytes)) in REQUIRED_PACKS.iter().zip(files.iter()) {
            let archive = pack_root.join(file_name);
            let output = File::create(&archive).expect("archive");
            let mut gzip = GzEncoder::new(output, Compression::best());
            gzip.write_all(bytes).expect("pack bytes");
            gzip.finish().expect("finish pack");
            let (size_bytes, sha256) = file_size_and_sha256(&archive).expect("pack hash");
            packs.push(json!({
                "id": id,
                "fileName": file_name,
                "sizeBytes": size_bytes,
                "sha256": sha256,
            }));
            manifest_files.push(json!({
                "path": path,
                "pack": id,
                "sizeBytes": bytes.len(),
                "sha256": hex::encode(Sha256::digest(bytes)),
            }));
        }
        let manifest_path = root.path().join("runtime-manifest.json");
        fs::write(
            &manifest_path,
            serde_json::to_vec(&json!({
                "schemaVersion": MANIFEST_SCHEMA,
                "packs": packs,
                "files": manifest_files,
            }))
            .expect("manifest"),
        )
        .expect("write manifest");
        let installer =
            NativeRuntimeDependencies::new(root.path().join("data"), manifest_path, pack_root);
        (root, installer, PathBuf::from("unused"))
    }

    fn expected_manifest_sha256(installer: &NativeRuntimeDependencies) -> String {
        let manifest_path = installer
            .inner
            .manifest_path
            .as_ref()
            .expect("manifest path");
        let digest = file_size_and_sha256(manifest_path)
            .expect("manifest hash")
            .1;
        format!("sha256:{digest}")
    }

    #[test]
    #[ignore = "read-only installed-generation timing; requires explicit measurement paths"]
    fn adr_158_measure_installed_activation_lookup() {
        let data_root = PathBuf::from(
            std::env::var_os("ORCHESTRA_STARTUP_MEASURE_DATA_ROOT")
                .expect("explicit measurement data root"),
        );
        let manifest = PathBuf::from(
            std::env::var_os("ORCHESTRA_STARTUP_MEASURE_MANIFEST")
                .expect("explicit measurement manifest"),
        );
        assert!(data_root.is_absolute() && manifest.is_absolute());
        for sample in 1..=5 {
            let started = std::time::Instant::now();
            assert!(activated_runtime(&data_root, &manifest)
                .expect("installed activation lookup")
                .is_some());
            println!(
                "activation_lookup sample={sample} elapsed_ms={:.3}",
                started.elapsed().as_secs_f64() * 1000.0
            );
        }
    }

    #[test]

    fn exact_local_packs_install_and_reverify_atomically() {
        let (_root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "notInstalled"
        );
        let outcome = installer.install(&expected).expect("install");
        assert_eq!(outcome.state, "installed");
        assert!(outcome.restart_required);
        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "installed"
        );
        assert!(
            !installer
                .observe(&expected)
                .expect("observe")
                .restart_required
        );
        let (_, _, digest) = installer.inner.manifest().expect("manifest");
        assert!(dependency_root(&installer.inner.data_root)
            .join(digest)
            .join(ACTIVATION_RECEIPT_FILE)
            .is_file());
        installer.install(&expected).expect("idempotent install");
    }

    #[test]
    /// ADR-329: the first-launch card sees verification, rising download bytes up to the total,
    /// then the final verification; a human-chosen folder replaces the development packs.
    fn adr_329_install_reports_progress_and_reads_a_chosen_folder() {
        let (root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        let chosen = root.path().join("chosen");
        fs::rename(root.path().join("packs"), &chosen).expect("move packs to the chosen folder");
        assert_eq!(
            installer
                .install(&expected)
                .expect_err("development packs moved away"),
            RuntimeDependencyError::DownloadUnavailable
        );

        let mut seen = Vec::new();
        installer
            .install_with_progress(&expected, Some(&chosen), &mut |progress| {
                seen.push(progress)
            })
            .expect("install from the chosen folder");
        let total = seen[0].total_bytes;
        assert!(total > 0);
        assert_eq!(
            seen.first().map(|progress| progress.stage),
            Some(RuntimeDependencyStage::Verifying)
        );
        assert_eq!(
            seen.last(),
            Some(&RuntimeDependencyProgress {
                stage: RuntimeDependencyStage::Verifying,
                completed_bytes: total,
                total_bytes: total,
            })
        );
        let downloaded: Vec<u64> = seen
            .iter()
            .filter(|progress| progress.stage == RuntimeDependencyStage::Downloading)
            .map(|progress| progress.completed_bytes)
            .collect();
        assert_eq!(downloaded.len(), REQUIRED_PACKS.len());
        assert!(downloaded.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(downloaded.last(), Some(&total));
        assert!(seen.iter().all(|progress| progress.total_bytes == total));
        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "installed"
        );
    }

    #[test]
    /// ADR-329: the service is told the exact generation folder before it exists, and the folder
    /// appears only when acquisition activates it.
    fn adr_329_expected_runtime_names_the_exact_folder_before_activation() {
        let (_root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        let manifest_path = installer
            .inner
            .manifest_path
            .clone()
            .expect("manifest path");
        let (runtime_root, digest) =
            expected_runtime(&installer.inner.data_root, &manifest_path).expect("expected runtime");
        assert_eq!(digest, expected);
        assert!(!runtime_root.exists());
        assert!(
            activated_runtime(&installer.inner.data_root, &manifest_path)
                .expect("lookup")
                .is_none()
        );

        installer.install(&expected).expect("install");
        assert!(runtime_root.join("runtime-manifest.json").is_file());
        assert_eq!(
            activated_runtime(&installer.inner.data_root, &manifest_path)
                .expect("lookup")
                .map(|(root, _)| root),
            Some(runtime_root)
        );
    }

    #[test]

    fn adr_158_startup_locates_the_activated_generation_without_a_dependency_audit() {
        let (root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        let manifest_path = installer
            .inner
            .manifest_path
            .as_ref()
            .expect("manifest path");
        assert!(activated_runtime(&installer.inner.data_root, manifest_path)
            .expect("uninstalled runtime")
            .is_none());
        installer
            .prepare_development_installation(&expected)
            .expect("explicit preparation");
        let (runtime_root, actual) = activated_runtime(&installer.inner.data_root, manifest_path)
            .expect("activated runtime")
            .expect("installed generation");

        assert_eq!(actual, expected);
        assert_eq!(
            runtime_root,
            dependency_root(&installer.inner.data_root)
                .join(expected.trim_start_matches("sha256:"))
                .join("runtime"),
        );
        assert_eq!(
            fs::read(runtime_root.join("agent.txt")).expect("verified agent file"),
            b"agent",
        );
        // None of these runtime-tree changes is read, repaired or reclassified by
        // ordinary launch. Full install/repair still detects them in the next case.
        fs::remove_file(runtime_root.join("agent.txt")).expect("missing unused file");
        fs::write(runtime_root.join("extra.txt"), b"unused").expect("unused runtime file");
        fs::write(runtime_root.join("agent.txt"), b"other").expect("same-sized changed file");
        fs::remove_dir_all(root.path().join("packs")).expect("no install media at launch");
        assert_eq!(
            activated_runtime(&installer.inner.data_root, manifest_path)
                .expect("receipt-only startup"),
            Some((runtime_root.clone(), expected.clone()))
        );
        installer
            .prepare_development_installation(&expected)
            .expect("unchanged preparation receipt");
        assert_eq!(
            fs::read(runtime_root.join("agent.txt")).expect("unchanged bytes"),
            b"other"
        );
    }

    #[test]

    fn damaged_generation_is_replaced_by_verified_pack_bytes() {
        let (_root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        installer.install(&expected).expect("initial install");
        let (_, _, digest) = installer.inner.manifest().expect("manifest");
        let runtime_root = dependency_root(&installer.inner.data_root)
            .join(digest)
            .join("runtime");
        fs::write(runtime_root.join("agent.txt"), b"damaged").expect("damage generation");

        // Settings reports the last installer-verified activation from its bounded
        // receipt. Explicit installation/repair still catches and repairs later damage.
        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "installed"
        );
        let (_, manifest, digest) = installer.inner.manifest().expect("manifest");
        assert!(matches!(
            verify_installed_generation(&installer.inner.data_root, &digest, &manifest),
            Err(RuntimeDependencyError::IntegrityFailed)
        ));
        installer.install(&expected).expect("repair install");
        assert_eq!(
            fs::read(runtime_root.join("agent.txt")).expect("repaired file"),
            b"agent"
        );
    }

    #[test]

    fn settings_requires_an_installer_activation_receipt_without_rehashing_runtime_files() {
        let (_root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        installer.install(&expected).expect("install");
        let (_, _, digest) = installer.inner.manifest().expect("manifest");
        let receipt = dependency_root(&installer.inner.data_root)
            .join(&digest)
            .join(ACTIVATION_RECEIPT_FILE);
        let receipt_bytes = fs::read(&receipt).expect("activation receipt");
        fs::remove_file(&receipt).expect("remove receipt");

        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "notInstalled"
        );
        let manifest_path = installer
            .inner
            .manifest_path
            .as_ref()
            .expect("manifest path");
        assert!(activated_runtime(&installer.inner.data_root, manifest_path)
            .expect("startup refuses an unreceipted generation")
            .is_none());
        let mut wrong_digest: serde_json::Value =
            serde_json::from_slice(&receipt_bytes).expect("receipt json");
        wrong_digest["manifestSha256"] = json!(format!("sha256:{}", "0".repeat(64)));
        let mut extra_field: serde_json::Value =
            serde_json::from_slice(&receipt_bytes).expect("receipt json");
        extra_field["untrusted"] = json!(true);
        for malformed in [
            b"not json".to_vec(),
            vec![b' '; MAX_ACTIVATION_RECEIPT_BYTES as usize + 1],
            serde_json::to_vec(&wrong_digest).expect("wrong receipt"),
            serde_json::to_vec(&extra_field).expect("unknown field"),
        ] {
            fs::write(&receipt, malformed).expect("bad receipt fixture");
            assert!(activated_runtime(&installer.inner.data_root, manifest_path)
                .expect("bad receipt is not an installation")
                .is_none());
        }
        fs::write(&receipt, receipt_bytes).expect("restore activation receipt");
        let generation = dependency_root(&installer.inner.data_root).join(&digest);
        fs::rename(
            generation.join("runtime"),
            generation.join("runtime-missing"),
        )
        .expect("missing generation root");
        assert!(activated_runtime(&installer.inner.data_root, manifest_path)
            .expect("incomplete generation")
            .is_none());
        fs::rename(
            generation.join("runtime-missing"),
            generation.join("runtime"),
        )
        .expect("restore generation");
        let manifest_bytes = fs::read(manifest_path).expect("manifest bytes");
        let mut changed: serde_json::Value =
            serde_json::from_slice(&manifest_bytes).expect("manifest json");
        changed["files"][0]["sha256"] = json!("1".repeat(64));
        fs::write(
            manifest_path,
            serde_json::to_vec(&changed).expect("new generation manifest"),
        )
        .expect("change manifest");
        assert!(activated_runtime(&installer.inner.data_root, manifest_path)
            .expect("no fallback to prior activated generation")
            .is_none());
        fs::write(manifest_path, manifest_bytes).expect("restore manifest");
        assert!(activated_runtime(&installer.inner.data_root, manifest_path)
            .expect("exact activated generation")
            .is_some());
    }

    /// Change release metadata without touching any installed generation or source pack.
    fn update_manifest(
        installer: &NativeRuntimeDependencies,
        change: impl FnOnce(&mut serde_json::Value),
    ) -> String {
        let path = installer
            .inner
            .manifest_path
            .as_ref()
            .expect("fixture manifest");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(path).expect("manifest bytes"))
                .expect("manifest json");
        change(&mut manifest);
        fs::write(
            path,
            serde_json::to_vec(&manifest).expect("updated manifest"),
        )
        .expect("write manifest");
        expected_manifest_sha256(installer)
    }

    fn generation_runtime(installer: &NativeRuntimeDependencies, expected: &str) -> PathBuf {
        dependency_root(&installer.inner.data_root)
            .join(expected.trim_start_matches("sha256:"))
            .join("runtime")
    }

    #[test]
    fn p10toolsetup_metadata_only_update_reuses_exact_packs_without_media_or_shared_mutability() {
        let (root, installer, _) = fixture();
        let prior = expected_manifest_sha256(&installer);
        installer.install(&prior).expect("initial install");
        let expected = update_manifest(&installer, |manifest| {
            for pack in manifest["packs"].as_array_mut().expect("packs") {
                pack["downloadUrl"] = json!(format!(
                    "https://downloads.example.test/next/{}",
                    pack["fileName"].as_str().expect("pack name")
                ));
            }
        });
        assert_ne!(
            prior, expected,
            "release manifest remains exact, not content-normalized"
        );
        fs::remove_dir_all(root.path().join("packs")).expect("remove all source archives");
        let mut progress = Vec::new();
        installer
            .install_with_progress(&expected, None, &mut |event| progress.push(event))
            .expect("reuse same authenticated pack content");
        assert!(
            progress
                .iter()
                .all(|event| event.stage == RuntimeDependencyStage::Verifying),
            "no archive was fetched or expanded"
        );
        assert_eq!(
            installer
                .observe(&expected)
                .expect("new exact receipt")
                .state,
            "installed"
        );
        let current = generation_runtime(&installer, &expected);
        let old = generation_runtime(&installer, &prior);
        assert_ne!(old, current);
        assert_eq!(
            file_size_and_sha256(&current.join("runtime-manifest.json"))
                .expect("new exact manifest")
                .1,
            expected.trim_start_matches("sha256:")
        );
        fs::write(old.join("agent.txt"), b"other").expect("change prior generation");
        assert_eq!(
            fs::read(current.join("agent.txt")).expect("private new file"),
            b"agent",
            "no cross-generation hardlinks"
        );
        assert_eq!(
            fs::read(current.join("managed.txt")).expect("managed file"),
            b"managed"
        );
    }

    #[test]
    fn p10toolsetup_changed_core_reuses_only_the_identical_managed_pack() {
        let (root, installer, _) = fixture();
        let prior = expected_manifest_sha256(&installer);
        installer.install(&prior).expect("initial install");
        let replacement = b"new agent bytes";
        let pack_path = root.path().join("packs").join("agent-core.pack.gz");
        let mut gzip = GzEncoder::new(
            File::create(&pack_path).expect("new archive"),
            Compression::best(),
        );
        gzip.write_all(replacement).expect("new packed bytes");
        gzip.finish().expect("finish archive");
        let (pack_size, pack_digest) =
            file_size_and_sha256(&pack_path).expect("new archive identity");
        let expected = update_manifest(&installer, |manifest| {
            manifest["packs"][0]["sizeBytes"] = json!(pack_size);
            manifest["packs"][0]["sha256"] = json!(pack_digest);
            manifest["files"][0]["sizeBytes"] = json!(replacement.len());
            manifest["files"][0]["sha256"] = json!(hex::encode(Sha256::digest(replacement)));
        });
        fs::remove_file(root.path().join("packs").join("managed-mcp.pack.gz"))
            .expect("unchanged archive unavailable");
        let mut progress = Vec::new();
        installer
            .install_with_progress(&expected, None, &mut |event| progress.push(event))
            .expect("partial pack reuse");
        let downloaded: Vec<_> = progress
            .iter()
            .filter(|event| event.stage == RuntimeDependencyStage::Downloading)
            .map(|event| event.completed_bytes)
            .collect();
        assert_eq!(
            downloaded,
            vec![pack_size],
            "only the changed core archive was acquired"
        );
        let current = generation_runtime(&installer, &expected);
        assert_eq!(
            fs::read(current.join("agent.txt")).expect("new core"),
            replacement
        );
        assert_eq!(
            fs::read(current.join("managed.txt")).expect("old exact managed bytes"),
            b"managed"
        );
        assert_eq!(
            fs::read(generation_runtime(&installer, &prior).join("agent.txt"))
                .expect("old core preserved"),
            b"agent"
        );
    }

    #[test]
    fn p10toolsetup_damaged_reuse_falls_back_to_authenticated_archive_and_repair_still_audits() {
        let (_root, installer, _) = fixture();
        let prior = expected_manifest_sha256(&installer);
        installer.install(&prior).expect("initial install");
        fs::write(
            generation_runtime(&installer, &prior).join("agent.txt"),
            b"other",
        )
        .expect("same-sized source damage");
        let expected = update_manifest(&installer, |manifest| {
            manifest["packs"][0]["downloadUrl"] =
                json!("https://downloads.example.test/next/agent-core.pack.gz")
        });
        let mut progress = Vec::new();
        installer
            .install_with_progress(&expected, None, &mut |event| progress.push(event))
            .expect("damaged reuse falls back");
        assert_eq!(
            progress
                .iter()
                .filter(|event| event.stage == RuntimeDependencyStage::Downloading)
                .count(),
            1
        );
        let current = generation_runtime(&installer, &expected);
        assert_eq!(
            fs::read(current.join("agent.txt")).expect("authenticated replacement"),
            b"agent"
        );
        fs::write(current.join("managed.txt"), b"damaged").expect("damage exact active generation");
        installer
            .install(&expected)
            .expect("explicit repair rehashes and restores damage");
        assert_eq!(
            fs::read(current.join("managed.txt")).expect("repaired managed file"),
            b"managed"
        );
    }

    #[test]
    fn p10toolsetup_reuse_requires_a_matching_activation_and_raw_manifest_digest() {
        for fault in [
            "missingReceipt",
            "badReceipt",
            "wrongGeneration",
            "changedManifest",
        ] {
            let (root, installer, _) = fixture();
            let prior = expected_manifest_sha256(&installer);
            installer.install(&prior).expect("initial install");
            let generation = generation_runtime(&installer, &prior)
                .parent()
                .expect("generation")
                .to_owned();
            match fault {
                "missingReceipt" => fs::remove_file(generation.join(ACTIVATION_RECEIPT_FILE))
                    .expect("remove receipt"),
                "badReceipt" => fs::write(generation.join(ACTIVATION_RECEIPT_FILE), b"{}")
                    .expect("damage receipt"),
                "wrongGeneration" => fs::rename(
                    &generation,
                    generation.parent().expect("root").join("0".repeat(64)),
                )
                .expect("wrong digest folder"),
                "changedManifest" => {
                    fs::write(generation.join("runtime/runtime-manifest.json"), b"{}")
                        .expect("alter retained manifest")
                }
                _ => unreachable!(),
            }
            let expected = update_manifest(&installer, |manifest| {
                manifest["packs"][0]["downloadUrl"] =
                    json!("https://downloads.example.test/next/agent-core.pack.gz");
                // Keep URLs absent in the acquisition attempt: only raw formatting changes now.
                manifest["packs"][0]
                    .as_object_mut()
                    .expect("pack")
                    .remove("downloadUrl");
                manifest["provenance"] = json!("metadata-only fixture");
            });
            fs::remove_dir_all(root.path().join("packs")).expect("no archive fallback media");
            assert_eq!(
                installer
                    .install(&expected)
                    .expect_err("unbound source cannot supply files"),
                RuntimeDependencyError::DownloadUnavailable,
                "{fault}"
            );
            assert_eq!(
                installer.observe(&expected).expect("not admitted").state,
                "notInstalled",
                "{fault}"
            );
        }
    }

    #[test]
    fn p10toolsetup_pack_reuse_requires_the_entire_matching_file_inventory() {
        for changed in ["path", "size", "hash", "packSize", "packHash"] {
            let (_root, installer, _) = fixture();
            installer
                .install(&expected_manifest_sha256(&installer))
                .expect("initial install");
            update_manifest(&installer, |manifest| match changed {
                "path" => manifest["files"][0]["path"] = json!("renamed-agent.txt"),
                "size" => manifest["files"][0]["sizeBytes"] = json!(6),
                "hash" => manifest["files"][0]["sha256"] = json!("1".repeat(64)),
                "packSize" => manifest["packs"][0]["sizeBytes"] = json!(1),
                "packHash" => manifest["packs"][0]["sha256"] = json!("2".repeat(64)),
                _ => unreachable!(),
            });
            let (_, manifest, digest) = installer.inner.manifest().expect("changed valid manifest");
            let sources = reusable_pack_sources(
                &dependency_root(&installer.inner.data_root),
                &digest,
                &manifest,
            );
            assert!(
                !sources.contains_key("agent-core"),
                "{changed} must not inherit a different pack or file inventory"
            );
            assert!(
                sources.contains_key("managed-mcp"),
                "independent unchanged pack remains reusable: {changed}"
            );
        }
    }

    #[test]
    fn p10toolsetup_reuse_rejects_linked_source_ancestors() {
        let root = TestRoot::new();
        let source = root.path().join("source");
        let outside = root.path().join("outside");
        let target = root.path().join("staging");
        fs::create_dir(&source).expect("source");
        fs::create_dir(&outside).expect("outside");
        fs::create_dir(&target).expect("target");
        fs::write(outside.join("agent.txt"), b"agent").expect("outside bytes");
        let link = source.join("linked");
        #[cfg(windows)]
        {
            // Junction creation is unprivileged and needs neither Developer Mode nor a UAC prompt.
            use std::os::windows::process::CommandExt;
            let result = std::process::Command::new("cmd.exe")
                .args(["/d", "/c", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .creation_flags(0x08000000)
                .output()
                .expect("fixture junction command");
            assert!(
                result.status.success(),
                "unprivileged junction fixture failed: {}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).expect("source symlink");
        let files = [RuntimeFile {
            path: "linked/agent.txt".into(),
            pack: "agent-core".into(),
            size_bytes: 5,
            sha256: hex::encode(Sha256::digest(b"agent")),
        }];
        assert!(!copy_reusable_pack(&source, &target, "agent-core", &files));
        assert!(
            !target.join("linked/agent.txt").exists(),
            "even exact external bytes cannot satisfy containment"
        );
        assert_eq!(
            fs::read(outside.join("agent.txt")).expect("external file preserved"),
            b"agent"
        );
        #[cfg(windows)]
        fs::remove_dir(&link).expect("remove junction only");
        #[cfg(unix)]
        fs::remove_file(&link).expect("remove source symlink only");
    }

    #[test]
    fn p10toolsetup_partial_reuse_copy_removes_only_its_own_files() {
        let root = TestRoot::new();
        let source = root.path().join("source");
        let target = root.path().join("staging");
        fs::create_dir(&source).expect("source");
        fs::create_dir(&target).expect("target");
        fs::write(source.join("first"), b"first").expect("first");
        fs::write(source.join("second"), b"wrong").expect("damaged second");
        fs::write(target.join("other-pack"), b"keep").expect("another pack");
        let files = [
            RuntimeFile {
                path: "first".into(),
                pack: "agent-core".into(),
                size_bytes: 5,
                sha256: hex::encode(Sha256::digest(b"first")),
            },
            RuntimeFile {
                path: "second".into(),
                pack: "agent-core".into(),
                size_bytes: 6,
                sha256: hex::encode(Sha256::digest(b"second")),
            },
        ];
        assert!(!copy_reusable_pack(&source, &target, "agent-core", &files));
        assert!(!target.join("first").exists());
        assert!(!target.join("second").exists());
        assert_eq!(
            fs::read(target.join("other-pack")).expect("untouched pack"),
            b"keep"
        );
    }

    #[test]

    fn changed_pack_is_rejected_without_activating_a_generation() {
        let (root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        fs::write(
            root.path().join("packs").join("agent-core.pack.gz"),
            b"changed",
        )
        .expect("change pack");
        assert!(matches!(
            installer.install(&expected),
            Err(RuntimeDependencyError::IntegrityFailed)
        ));
        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "notInstalled"
        );
    }

    #[test]

    fn verified_pack_cache_survives_failure_and_completes_offline_retry() {
        let (root, installer, _) = fixture();
        let expected = expected_manifest_sha256(&installer);
        let pack_root = root.path().join("packs");
        let agent_pack = pack_root.join("agent-core.pack.gz");
        let agent_bytes = fs::read(&agent_pack).expect("agent pack bytes");
        fs::remove_file(&agent_pack).expect("simulate interrupted offline media");

        assert!(matches!(
            installer.install(&expected),
            Err(RuntimeDependencyError::DownloadUnavailable)
        ));
        let (_, _, digest) = installer.inner.manifest().expect("manifest");
        let cache = dependency_root(&installer.inner.data_root)
            .join("cache")
            .join(digest);
        assert!(!cache.join("agent-core.pack.gz").is_file());
        // Reproduce a crash after verification but before generation activation.
        fs::create_dir_all(&cache).expect("cache directory");
        fs::write(cache.join("agent-core.pack.gz"), &agent_bytes).expect("verified cached pack");
        assert!(!dependency_root(&installer.inner.data_root)
            .join(expected.trim_start_matches("sha256:"))
            .exists());

        // Retry must use the verified cached pack despite damaged offline media.
        fs::write(pack_root.join("agent-core.pack.gz"), b"damaged source")
            .expect("damage first source pack");

        assert_eq!(
            installer.install(&expected).expect("offline retry").state,
            "installed"
        );
        assert!(!cache.exists());
    }

    #[test]

    fn untrusted_manifest_digest_is_rejected_before_installation() {
        let (_root, installer, _) = fixture();
        assert!(matches!(
            installer
                .install("sha256:0000000000000000000000000000000000000000000000000000000000000000"),
            Err(RuntimeDependencyError::IntegrityFailed)
        ));
        let expected = expected_manifest_sha256(&installer);
        assert_eq!(
            installer.observe(&expected).expect("observe").state,
            "notInstalled"
        );
    }

    #[test]

    fn download_urls_are_closed_https_coordinates() {
        assert!(
            split_https_url("https://downloads.example.test/release/agent-core.pack.gz").is_ok()
        );
        for invalid in [
            "http://downloads.example.test/release/agent-core.pack.gz",
            "https://user@downloads.example.test/release/agent-core.pack.gz",
            "https://downloads.example.test:8443/release/agent-core.pack.gz",
            "https://downloads.example.test/release/../agent-core.pack.gz",
            "https://downloads.example.test/release/agent-core.pack.gz?latest=1",
        ] {
            assert_eq!(
                split_https_url(invalid),
                Err(RuntimeDependencyError::ManifestInvalid)
            );
        }
    }
}
