//! Windows implementations of ADR-025's cryptographic verification ports.
//!
//! Verification is offline and fail-closed. The detached manifest signature must be
//! cryptographically valid, chain to a build-pinned Orchestra root, use the exact
//! channel leaf certificate, and carry the expected publisher name. Authenticode is
//! checked separately for every native artifact named by the signed manifest.

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::{null_mut, NonNull};
use std::slice;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use windows::core::{w, HRESULT, PCWSTR, PWSTR};
use windows::Win32::Foundation::{LocalFree, ERROR_NOT_FOUND, HANDLE, HLOCAL, HWND};
use windows::Win32::Security::Credentials::{
    CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_FLAGS, CRED_PERSIST_LOCAL_MACHINE,
    CRED_TYPE_GENERIC,
};
use windows::Win32::Security::Cryptography::{
    CertFreeCertificateChain, CertFreeCertificateContext, CertGetCertificateChain,
    CertGetNameStringW, CertVerifyCertificateChainPolicy, CryptProtectData, CryptUnprotectData,
    CryptVerifyDetachedMessageSignature, CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL, CERT_CHAIN_CONTEXT,
    CERT_CHAIN_PARA, CERT_CHAIN_POLICY_AUTHENTICODE, CERT_CHAIN_POLICY_IGNORE_NOT_TIME_VALID_FLAG,
    CERT_CHAIN_POLICY_PARA, CERT_CHAIN_POLICY_STATUS, CERT_CONTEXT, CERT_NAME_SIMPLE_DISPLAY_TYPE,
    CERT_TRUST_IS_NOT_TIME_VALID, CERT_TRUST_NO_ERROR, CRYPTPROTECT_UI_FORBIDDEN,
    CRYPT_INTEGER_BLOB, CRYPT_VERIFY_MESSAGE_PARA, HCRYPTPROV_LEGACY, PKCS_7_ASN_ENCODING,
    X509_ASN_ENCODING,
};
use windows::Win32::Security::WinTrust::{
    WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0,
    WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOCATION_CHECK_NONE,
    WTD_REVOKE_NONE, WTD_STATEACTION_IGNORE, WTD_UICONTEXT_EXECUTE, WTD_UI_NONE,
};

use crate::release_trust::{
    Channel, InstallationTrustState, ManifestSignatureVerifier, NativeSignatureVerifier,
    SignatureOutcome, TimeRecoverySignatureVerifier, VerifiedRelease,
};

const MAX_PROTECTED_STATE_BYTES: u64 = 64 * 1024;
const MAX_REVOKED_ORDINALS: usize = 256;
const TRUST_ANCHOR_HEADER: &[u8] = b"ORCHRT\x02";
const TRUST_ANCHOR_TARGET: &str = "Orchestra/com.orchestra.desktop/v1/release-trust";

const STABLE_PUBLISHER: &str = "Orchestra";
const ROOT_PINS: &str = match option_env!("ORCHESTRA_RELEASE_ROOT_SHA256") {
    Some(value) => value,
    None => "",
};
const STABLE_LEAF_PINS: &str = match option_env!("ORCHESTRA_RELEASE_STABLE_CERT_SHA256") {
    Some(value) => value,
    None => "",
};
const TIME_RECOVERY_LEAF_PINS: &str =
    match option_env!("ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256") {
        Some(value) => value,
        None => "",
    };

#[derive(Debug, Clone)]
pub struct WindowsManifestSignatureVerifier {
    root_pins: Vec<[u8; 32]>,
    stable_leaf_pins: Vec<[u8; 32]>,
    certificate_time_policy: CertificateTimePolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CertificateTimePolicy {
    Current,
    IgnoreTimeValidityForBoundContent,
}

impl WindowsManifestSignatureVerifier {
    /// Returns `None` when P0-22 has not supplied both compile-time pins. A release
    /// consumer treats that as `VerifierUnavailable`; no OS-store-only fallback exists.
    pub fn from_build_pins() -> Option<Self> {
        Self::with_pins(ROOT_PINS, STABLE_LEAF_PINS)
    }

    /// This mode is only safe after the caller proves that the detached content's exact
    /// SHA-256 is already bound to the same release ordinal in OS-protected trust state.
    /// It preserves startup after certificate expiry without permitting new acceptance.
    pub(crate) fn allow_certificate_expiry_for_previously_accepted_manifest(mut self) -> Self {
        self.certificate_time_policy = CertificateTimePolicy::IgnoreTimeValidityForBoundContent;
        self
    }

    fn with_pins(root_pins: &str, stable_leaf_pins: &str) -> Option<Self> {
        let root_pins = parse_pins(root_pins)?;
        let stable_leaf_pins = parse_pins(stable_leaf_pins)?;
        if pin_sets_overlap(&root_pins, &stable_leaf_pins) {
            return None;
        }
        Some(Self {
            root_pins,
            stable_leaf_pins,
            certificate_time_policy: CertificateTimePolicy::Current,
        })
    }
}

#[derive(Debug, Clone)]
pub struct WindowsTimeRecoverySignatureVerifier {
    root_pins: Vec<[u8; 32]>,
    recovery_leaf_pins: Vec<[u8; 32]>,
}

impl WindowsTimeRecoverySignatureVerifier {
    pub fn from_build_pins() -> Option<Self> {
        Self::with_pin_sets(ROOT_PINS, STABLE_LEAF_PINS, TIME_RECOVERY_LEAF_PINS)
    }

    fn with_pin_sets(
        root_pins: &str,
        stable_leaf_pins: &str,
        recovery_leaf_pins: &str,
    ) -> Option<Self> {
        let root_pins = parse_pins(root_pins)?;
        let stable_leaf_pins = parse_pins(stable_leaf_pins)?;
        let recovery_leaf_pins = parse_pins(recovery_leaf_pins)?;
        if pin_sets_overlap(&root_pins, &stable_leaf_pins)
            || pin_sets_overlap(&root_pins, &recovery_leaf_pins)
            || pin_sets_overlap(&stable_leaf_pins, &recovery_leaf_pins)
        {
            return None;
        }
        Some(Self {
            root_pins,
            recovery_leaf_pins,
        })
    }
}

impl TimeRecoverySignatureVerifier for WindowsTimeRecoverySignatureVerifier {
    fn verify(&self, statement_bytes: &[u8], signature: &[u8]) -> SignatureOutcome {
        let Some(publisher) = verify_detached_signature(
            statement_bytes,
            signature,
            &self.root_pins,
            &self.recovery_leaf_pins,
            CertificateTimePolicy::IgnoreTimeValidityForBoundContent,
        ) else {
            return SignatureOutcome::Untrusted;
        };
        SignatureOutcome::Trusted {
            publisher,
            signing_channel: Channel::Stable,
        }
    }

    fn expected_publisher(&self, channel: Channel) -> &str {
        match channel {
            Channel::Stable => STABLE_PUBLISHER,
            Channel::Canary | Channel::Dev => "",
        }
    }
}

impl ManifestSignatureVerifier for WindowsManifestSignatureVerifier {
    fn verify(&self, manifest_bytes: &[u8], signature: &[u8]) -> SignatureOutcome {
        let Some(publisher) = verify_detached_signature(
            manifest_bytes,
            signature,
            &self.root_pins,
            &self.stable_leaf_pins,
            self.certificate_time_policy,
        ) else {
            return SignatureOutcome::Untrusted;
        };
        SignatureOutcome::Trusted {
            publisher,
            signing_channel: Channel::Stable,
        }
    }

    fn expected_publisher(&self, channel: Channel) -> &str {
        match channel {
            Channel::Stable => STABLE_PUBLISHER,
            Channel::Canary | Channel::Dev => "",
        }
    }
}

#[derive(Debug, Clone)]
pub struct WindowsNativeSignatureVerifier {
    artifacts: BTreeMap<String, PathBuf>,
}

impl WindowsNativeSignatureVerifier {
    pub fn new(artifacts: BTreeMap<String, PathBuf>) -> Self {
        Self { artifacts }
    }
}

impl NativeSignatureVerifier for WindowsNativeSignatureVerifier {
    fn verify_artifact(&self, role: &str, _digest: &str) -> bool {
        match role {
            "desktop" | "sidecar" | "previewNode" | "runner" | "agentNode" | "installerMsi"
            | "installerNsis" => self
                .artifacts
                .get(role)
                .is_some_and(|path| verify_authenticode_offline(path)),
            // JSON, packed resources, SBOM, provenance, and detached signatures have no
            // Authenticode envelope; their signed-manifest digest is their native check.
            _ => true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseTrustStoreError {
    Unavailable,
    Malformed,
    PersistFailed,
}

trait ReleaseTrustAnchor: Send + Sync {
    fn load(&self) -> Result<Option<InstallationTrustState>, ReleaseTrustStoreError>;

    fn persist(&self, state: &InstallationTrustState) -> Result<(), ReleaseTrustStoreError>;
}

#[derive(Debug, Default)]
struct WindowsCredentialTrustAnchor;

impl ReleaseTrustAnchor for WindowsCredentialTrustAnchor {
    fn load(&self) -> Result<Option<InstallationTrustState>, ReleaseTrustStoreError> {
        read_trust_anchor()
    }

    fn persist(&self, state: &InstallationTrustState) -> Result<(), ReleaseTrustStoreError> {
        write_trust_anchor(state)
    }
}

/// Current-user DPAPI-protected release trust state plus a Windows Credential Manager
/// anchor outside the application data root. Restoring or reinstalling application data
/// cannot lower the accepted ordinal or revocations. The time floor is monotonic except
/// for the exact higher-ordinal signed recovery transition authorized by ADR-025 section 4.
#[derive(Clone)]
pub struct WindowsReleaseTrustStore {
    path: PathBuf,
    anchor: Arc<dyn ReleaseTrustAnchor>,
}

impl std::fmt::Debug for WindowsReleaseTrustStore {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WindowsReleaseTrustStore")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl WindowsReleaseTrustStore {
    pub fn new(data_root: &Path) -> Self {
        Self {
            path: data_root.join("release-trust").join("state.dpapi"),
            anchor: Arc::new(WindowsCredentialTrustAnchor),
        }
    }

    #[cfg(test)]
    fn with_anchor(data_root: &Path, anchor: Arc<dyn ReleaseTrustAnchor>) -> Self {
        Self {
            path: data_root.join("release-trust").join("state.dpapi"),
            anchor,
        }
    }

    pub fn load(
        &self,
        initial_channel: Channel,
    ) -> Result<InstallationTrustState, ReleaseTrustStoreError> {
        let initial = InstallationTrustState {
            channel: initial_channel,
            highest_accepted_ordinal: 0,
            highest_accepted_manifest_sha256: None,
            trusted_time_floor: 0,
            revoked_ordinals: Vec::new(),
        };
        let local = self.load_file_state(initial_channel)?;
        let anchored = self.anchor.load()?;
        let merged = merge_states(
            local.as_ref().unwrap_or(&initial),
            anchored.as_ref().unwrap_or(&initial),
            initial_channel,
        )?;
        // Repair either side after an interrupted persist, an application-data restore,
        // or the first migration from the file-only trust store. The external anchor is
        // always advanced first so a crash cannot create a rollback window.
        if anchored.as_ref() != Some(&merged) {
            self.anchor.persist(&merged)?;
        }
        if local.as_ref() != Some(&merged) {
            self.persist_file_state(&merged)?;
        }
        Ok(merged)
    }

    fn load_file_state(
        &self,
        initial_channel: Channel,
    ) -> Result<Option<InstallationTrustState>, ReleaseTrustStoreError> {
        if !self.path.exists() {
            return Ok(None);
        }
        let metadata = fs::metadata(&self.path).map_err(|_| ReleaseTrustStoreError::Unavailable)?;
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_PROTECTED_STATE_BYTES
        {
            return Err(ReleaseTrustStoreError::Malformed);
        }
        let protected = fs::read(&self.path).map_err(|_| ReleaseTrustStoreError::Unavailable)?;
        let clear = unprotect(&protected).ok_or(ReleaseTrustStoreError::Malformed)?;
        let state: InstallationTrustState =
            serde_json::from_slice(&clear).map_err(|_| ReleaseTrustStoreError::Malformed)?;
        validate_state(&state, initial_channel)?;
        Ok(Some(state))
    }

    pub fn persist_verified_release(
        &self,
        release: &VerifiedRelease,
    ) -> Result<(), ReleaseTrustStoreError> {
        let current = self.load(release.next_state.channel)?;
        validate_state_transition(
            &current,
            &release.next_state,
            release.trusted_time_recovered(),
        )?;
        self.persist_state(&release.next_state)
    }

    fn persist_state(&self, state: &InstallationTrustState) -> Result<(), ReleaseTrustStoreError> {
        validate_state(state, state.channel)?;
        // Anchor first. If the file write then fails, the next load recovers the newer
        // monotonic state from Credential Manager instead of accepting an older snapshot.
        self.anchor.persist(state)?;
        self.persist_file_state(state)
    }

    fn persist_file_state(
        &self,
        state: &InstallationTrustState,
    ) -> Result<(), ReleaseTrustStoreError> {
        let clear = serde_json::to_vec(state).map_err(|_| ReleaseTrustStoreError::PersistFailed)?;
        let protected = protect(&clear).ok_or(ReleaseTrustStoreError::PersistFailed)?;
        let parent = self
            .path
            .parent()
            .ok_or(ReleaseTrustStoreError::PersistFailed)?;
        fs::create_dir_all(parent).map_err(|_| ReleaseTrustStoreError::PersistFailed)?;
        let temporary = parent.join(format!("state.{}.tmp", uuid::Uuid::new_v4().simple()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|_| ReleaseTrustStoreError::PersistFailed)?;
        if file
            .write_all(&protected)
            .and_then(|_| file.sync_all())
            .is_err()
        {
            drop(file);
            let _ = fs::remove_file(&temporary);
            return Err(ReleaseTrustStoreError::PersistFailed);
        }
        drop(file);
        if let Err(error) = replace_file(&temporary, &self.path) {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
        Ok(())
    }
}

fn validate_state_transition(
    current: &InstallationTrustState,
    next: &InstallationTrustState,
    trusted_time_recovered: bool,
) -> Result<(), ReleaseTrustStoreError> {
    validate_state(current, current.channel)?;
    validate_state(next, current.channel)?;
    if next.highest_accepted_ordinal < current.highest_accepted_ordinal
        || (next.highest_accepted_ordinal == current.highest_accepted_ordinal
            && next.highest_accepted_manifest_sha256 != current.highest_accepted_manifest_sha256)
        || current
            .revoked_ordinals
            .iter()
            .any(|ordinal| !next.revoked_ordinals.contains(ordinal))
        || (next.trusted_time_floor < current.trusted_time_floor && !trusted_time_recovered)
        || (trusted_time_recovered
            && next.highest_accepted_ordinal <= current.highest_accepted_ordinal)
    {
        return Err(ReleaseTrustStoreError::PersistFailed);
    }
    Ok(())
}

fn validate_state(
    state: &InstallationTrustState,
    expected_channel: Channel,
) -> Result<(), ReleaseTrustStoreError> {
    if state.channel != expected_channel
        || match (
            state.highest_accepted_ordinal,
            state.highest_accepted_manifest_sha256.as_deref(),
        ) {
            (0, None) => false,
            (0, Some(_)) | (_, None) => true,
            (_, Some(digest)) => !is_lower_sha256(digest),
        }
        || state.trusted_time_floor < 0
        || state
            .revoked_ordinals
            .windows(2)
            .any(|values| values[0] >= values[1])
        || state.revoked_ordinals.len() > MAX_REVOKED_ORDINALS
    {
        return Err(ReleaseTrustStoreError::Malformed);
    }
    Ok(())
}

fn is_lower_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn merge_states(
    local: &InstallationTrustState,
    anchored: &InstallationTrustState,
    expected_channel: Channel,
) -> Result<InstallationTrustState, ReleaseTrustStoreError> {
    validate_state(local, expected_channel)?;
    validate_state(anchored, expected_channel)?;
    let mut revoked_ordinals = local.revoked_ordinals.clone();
    revoked_ordinals.extend_from_slice(&anchored.revoked_ordinals);
    revoked_ordinals.sort_unstable();
    revoked_ordinals.dedup();
    let highest_accepted_ordinal = local
        .highest_accepted_ordinal
        .max(anchored.highest_accepted_ordinal);
    let (highest_accepted_manifest_sha256, trusted_time_floor) = match local
        .highest_accepted_ordinal
        .cmp(&anchored.highest_accepted_ordinal)
    {
        std::cmp::Ordering::Greater => (
            local.highest_accepted_manifest_sha256.clone(),
            local.trusted_time_floor,
        ),
        std::cmp::Ordering::Less => (
            anchored.highest_accepted_manifest_sha256.clone(),
            anchored.trusted_time_floor,
        ),
        std::cmp::Ordering::Equal => {
            if local.highest_accepted_manifest_sha256 != anchored.highest_accepted_manifest_sha256 {
                return Err(ReleaseTrustStoreError::Malformed);
            }
            (
                local.highest_accepted_manifest_sha256.clone(),
                local.trusted_time_floor.max(anchored.trusted_time_floor),
            )
        }
    };
    let merged = InstallationTrustState {
        channel: expected_channel,
        highest_accepted_ordinal,
        highest_accepted_manifest_sha256,
        trusted_time_floor,
        revoked_ordinals,
    };
    validate_state(&merged, expected_channel)?;
    Ok(merged)
}

fn encode_trust_anchor(state: &InstallationTrustState) -> Result<Vec<u8>, ReleaseTrustStoreError> {
    validate_state(state, state.channel)?;
    let count = u16::try_from(state.revoked_ordinals.len())
        .map_err(|_| ReleaseTrustStoreError::PersistFailed)?;
    let mut bytes = Vec::with_capacity(TRUST_ANCHOR_HEADER.len() + 52 + usize::from(count) * 8);
    bytes.extend_from_slice(TRUST_ANCHOR_HEADER);
    bytes.push(match state.channel {
        Channel::Dev => 1,
        Channel::Canary => 2,
        Channel::Stable => 3,
    });
    bytes.extend_from_slice(&state.highest_accepted_ordinal.to_le_bytes());
    match &state.highest_accepted_manifest_sha256 {
        Some(digest) => {
            bytes.push(1);
            bytes.extend_from_slice(
                &hex::decode(digest).map_err(|_| ReleaseTrustStoreError::PersistFailed)?,
            );
        }
        None => {
            bytes.push(0);
            bytes.extend_from_slice(&[0; 32]);
        }
    }
    bytes.extend_from_slice(&state.trusted_time_floor.to_le_bytes());
    bytes.extend_from_slice(&count.to_le_bytes());
    for ordinal in &state.revoked_ordinals {
        bytes.extend_from_slice(&ordinal.to_le_bytes());
    }
    Ok(bytes)
}

fn decode_trust_anchor(bytes: &[u8]) -> Result<InstallationTrustState, ReleaseTrustStoreError> {
    let fixed = TRUST_ANCHOR_HEADER.len() + 1 + 8 + 1 + 32 + 8 + 2;
    if bytes.len() < fixed || &bytes[..TRUST_ANCHOR_HEADER.len()] != TRUST_ANCHOR_HEADER {
        return Err(ReleaseTrustStoreError::Malformed);
    }
    let mut cursor = TRUST_ANCHOR_HEADER.len();
    let channel = match bytes[cursor] {
        1 => Channel::Dev,
        2 => Channel::Canary,
        3 => Channel::Stable,
        _ => return Err(ReleaseTrustStoreError::Malformed),
    };
    cursor += 1;
    let highest_accepted_ordinal = u64::from_le_bytes(
        bytes[cursor..cursor + 8]
            .try_into()
            .map_err(|_| ReleaseTrustStoreError::Malformed)?,
    );
    cursor += 8;
    let digest_present = bytes[cursor];
    cursor += 1;
    let digest_bytes = &bytes[cursor..cursor + 32];
    let highest_accepted_manifest_sha256 = match digest_present {
        0 if digest_bytes.iter().all(|byte| *byte == 0) => None,
        1 => Some(hex::encode(digest_bytes)),
        _ => return Err(ReleaseTrustStoreError::Malformed),
    };
    cursor += 32;
    let trusted_time_floor = i64::from_le_bytes(
        bytes[cursor..cursor + 8]
            .try_into()
            .map_err(|_| ReleaseTrustStoreError::Malformed)?,
    );
    cursor += 8;
    let count = usize::from(u16::from_le_bytes(
        bytes[cursor..cursor + 2]
            .try_into()
            .map_err(|_| ReleaseTrustStoreError::Malformed)?,
    ));
    cursor += 2;
    if count > MAX_REVOKED_ORDINALS || bytes.len() != cursor + count * 8 {
        return Err(ReleaseTrustStoreError::Malformed);
    }
    let mut revoked_ordinals = Vec::with_capacity(count);
    for chunk in bytes[cursor..].chunks_exact(8) {
        revoked_ordinals.push(u64::from_le_bytes(
            chunk
                .try_into()
                .map_err(|_| ReleaseTrustStoreError::Malformed)?,
        ));
    }
    let state = InstallationTrustState {
        channel,
        highest_accepted_ordinal,
        highest_accepted_manifest_sha256,
        trusted_time_floor,
        revoked_ordinals,
    };
    validate_state(&state, channel)?;
    Ok(state)
}

struct CredentialReadGuard(*mut CREDENTIALW);

impl Drop for CredentialReadGuard {
    fn drop(&mut self) {
        // SAFETY: the pointer was returned by CredReadW and is owned by this guard.
        unsafe { CredFree(self.0.cast()) };
    }
}

fn wide(value: &str) -> Vec<u16> {
    OsStr::new(value).encode_wide().chain(Some(0)).collect()
}

fn read_trust_anchor() -> Result<Option<InstallationTrustState>, ReleaseTrustStoreError> {
    let target = wide(TRUST_ANCHOR_TARGET);
    let mut raw: *mut CREDENTIALW = null_mut();
    // SAFETY: `target` remains live and `raw` is an out-pointer owned by the guard below.
    if let Err(error) =
        unsafe { CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, None, &mut raw) }
    {
        return if error.code() == HRESULT::from_win32(ERROR_NOT_FOUND.0) {
            Ok(None)
        } else {
            Err(ReleaseTrustStoreError::Unavailable)
        };
    }
    let guard = NonNull::new(raw)
        .map(|pointer| CredentialReadGuard(pointer.as_ptr()))
        .ok_or(ReleaseTrustStoreError::Unavailable)?;
    // SAFETY: the guard retains the live CREDENTIALW and its blob for this decode.
    let credential = unsafe { &*guard.0 };
    if credential.CredentialBlob.is_null() || credential.CredentialBlobSize == 0 {
        return Err(ReleaseTrustStoreError::Malformed);
    }
    // SAFETY: CredReadW reports the exact readable blob size retained by `guard`.
    let bytes = unsafe {
        slice::from_raw_parts(
            credential.CredentialBlob,
            credential.CredentialBlobSize as usize,
        )
    };
    decode_trust_anchor(bytes).map(Some)
}

fn write_trust_anchor(state: &InstallationTrustState) -> Result<(), ReleaseTrustStoreError> {
    let mut blob = encode_trust_anchor(state)?;
    let mut target = wide(TRUST_ANCHOR_TARGET);
    let mut username = wide(STABLE_PUBLISHER);
    let credential = CREDENTIALW {
        Flags: CRED_FLAGS(0),
        Type: CRED_TYPE_GENERIC,
        TargetName: PWSTR(target.as_mut_ptr()),
        CredentialBlobSize: u32::try_from(blob.len())
            .map_err(|_| ReleaseTrustStoreError::PersistFailed)?,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        UserName: PWSTR(username.as_mut_ptr()),
        ..Default::default()
    };
    // SAFETY: all buffers remain live for the synchronous Credential Manager write.
    unsafe { CredWriteW(&credential, 0) }.map_err(|_| ReleaseTrustStoreError::PersistFailed)
}

fn protect(clear: &[u8]) -> Option<Vec<u8>> {
    if clear.is_empty() || clear.len() > u32::MAX as usize {
        return None;
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: clear.len() as u32,
        pbData: clear.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: DPAPI reads `input` synchronously and allocates `output.pbData`; the latter
    // is copied and released with LocalFree before returning.
    if unsafe {
        CryptProtectData(
            &input,
            w!("Orchestra release trust state"),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    }
    .is_err()
        || output.pbData.is_null()
        || output.cbData == 0
        || output.cbData as u64 > MAX_PROTECTED_STATE_BYTES
    {
        return None;
    }
    // SAFETY: the successful DPAPI call returned `cbData` readable bytes at `pbData`.
    let bytes = unsafe { slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    // SAFETY: DPAPI documents LocalFree as the owner-release operation for `pbData`.
    unsafe {
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
    }
    Some(bytes)
}

fn unprotect(protected: &[u8]) -> Option<Vec<u8>> {
    if protected.is_empty() || protected.len() > u32::MAX as usize {
        return None;
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: protected.len() as u32,
        pbData: protected.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: DPAPI authenticates and decrypts the current-user blob synchronously,
    // allocating the output buffer that is copied and freed below.
    if unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    }
    .is_err()
        || output.pbData.is_null()
        || output.cbData == 0
        || output.cbData as u64 > MAX_PROTECTED_STATE_BYTES
    {
        return None;
    }
    // SAFETY: the successful DPAPI call returned `cbData` readable bytes at `pbData`.
    let bytes = unsafe { slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    // SAFETY: DPAPI documents LocalFree as the owner-release operation for `pbData`.
    unsafe {
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
    }
    Some(bytes)
}

fn replace_file(source: &Path, destination: &Path) -> Result<(), ReleaseTrustStoreError> {
    let source_wide: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination_wide: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // SAFETY: both null-terminated path buffers remain live for the synchronous call.
    let moved = unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(
            source_wide.as_ptr(),
            destination_wide.as_ptr(),
            windows_sys::Win32::Storage::FileSystem::MOVEFILE_REPLACE_EXISTING
                | windows_sys::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        Err(ReleaseTrustStoreError::PersistFailed)
    } else {
        Ok(())
    }
}

fn parse_pins(value: &str) -> Option<Vec<[u8; 32]>> {
    let values: Vec<_> = value.split(',').collect();
    if values.is_empty() || values.len() > 2 || values.iter().any(|value| value.len() != 64) {
        return None;
    }
    values
        .into_iter()
        .map(|value| {
            if !value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
            {
                return None;
            }
            let decoded = hex::decode(value).ok()?;
            decoded.try_into().ok()
        })
        .collect()
}

fn certificate_digest(context: *const CERT_CONTEXT) -> Option<[u8; 32]> {
    let context = NonNull::new(context.cast_mut())?;
    // SAFETY: callers retain the certificate or chain context while this borrowed slice
    // is hashed. Windows owns the encoded buffer and reports its exact byte length.
    let encoded = unsafe {
        let certificate = context.as_ref();
        if certificate.pbCertEncoded.is_null() || certificate.cbCertEncoded == 0 {
            return None;
        }
        slice::from_raw_parts(
            certificate.pbCertEncoded,
            certificate.cbCertEncoded as usize,
        )
    };
    Some(Sha256::digest(encoded).into())
}

fn certificate_publisher(context: *const CERT_CONTEXT) -> Option<String> {
    NonNull::new(context.cast_mut())?;
    // SAFETY: `context` is a live certificate returned by Crypt32. The first call obtains
    // the required UTF-16 length and the second writes into a buffer of that length.
    unsafe {
        let length = CertGetNameStringW(context, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, None, None);
        if length <= 1 || length > 512 {
            return None;
        }
        let mut buffer = vec![0u16; length as usize];
        if CertGetNameStringW(
            context,
            CERT_NAME_SIMPLE_DISPLAY_TYPE,
            0,
            None,
            Some(&mut buffer),
        ) != length
        {
            return None;
        }
        buffer.pop();
        String::from_utf16(&buffer).ok()
    }
}

fn verify_detached_signature(
    content: &[u8],
    signature: &[u8],
    root_pins: &[[u8; 32]],
    leaf_pins: &[[u8; 32]],
    certificate_time_policy: CertificateTimePolicy,
) -> Option<String> {
    if content.is_empty() || signature.is_empty() || content.len() > u32::MAX as usize {
        return None;
    }
    let verify = CRYPT_VERIFY_MESSAGE_PARA {
        cbSize: size_of::<CRYPT_VERIFY_MESSAGE_PARA>() as u32,
        dwMsgAndCertEncodingType: (X509_ASN_ENCODING | PKCS_7_ASN_ENCODING).0,
        hCryptProv: HCRYPTPROV_LEGACY::default(),
        pfnGetSignerCertificate: None,
        pvGetArg: null_mut(),
    };
    let content_pointer = [content.as_ptr()];
    let content_length = [content.len() as u32];
    let mut signer: *mut CERT_CONTEXT = null_mut();
    // SAFETY: all pointers refer to live slices for the duration of the synchronous API
    // call. Crypt32 allocates `signer`, which is released below on every later path.
    if unsafe {
        CryptVerifyDetachedMessageSignature(
            &verify,
            0,
            signature,
            1,
            content_pointer.as_ptr(),
            content_length.as_ptr(),
            Some(&mut signer),
        )
    }
    .is_err()
        || signer.is_null()
    {
        return None;
    }
    let result = verify_signer_chain(signer, root_pins, leaf_pins, certificate_time_policy)
        .then(|| certificate_publisher(signer))
        .flatten();
    // SAFETY: `signer` came from CryptVerifyDetachedMessageSignature and is owned here.
    unsafe {
        let _ = CertFreeCertificateContext(Some(signer));
    }
    result
}

fn verify_signer_chain(
    signer: *const CERT_CONTEXT,
    root_pins: &[[u8; 32]],
    leaf_pins: &[[u8; 32]],
    certificate_time_policy: CertificateTimePolicy,
) -> bool {
    if certificate_digest(signer).is_none_or(|digest| !leaf_pins.contains(&digest)) {
        return false;
    }
    let parameters = CERT_CHAIN_PARA {
        cbSize: size_of::<CERT_CHAIN_PARA>() as u32,
        ..Default::default()
    };
    let mut chain: *mut CERT_CHAIN_CONTEXT = null_mut();
    // Cache-only URL retrieval forbids AIA/OCSP/CRL network access. Orchestra's signed,
    // persisted release-revocation state is checked separately by `verify_release`.
    if unsafe {
        CertGetCertificateChain(
            None,
            signer,
            None,
            None,
            &parameters,
            CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL,
            None,
            &mut chain,
        )
    }
    .is_err()
        || chain.is_null()
    {
        return false;
    }
    let valid = chain_is_valid_and_pinned(chain, root_pins, certificate_time_policy);
    // SAFETY: `chain` was allocated by CertGetCertificateChain and is owned here.
    unsafe { CertFreeCertificateChain(chain) };
    valid
}

fn chain_is_valid_and_pinned(
    chain: *const CERT_CHAIN_CONTEXT,
    root_pins: &[[u8; 32]],
    certificate_time_policy: CertificateTimePolicy,
) -> bool {
    // SAFETY: the caller holds the live chain context. Every pointer and count is checked
    // before dereference, and all borrows end before the chain is freed.
    unsafe {
        let context = &*chain;
        if !chain_error_is_acceptable(context.TrustStatus.dwErrorStatus, certificate_time_policy)
            || context.cChain != 1
            || context.rgpChain.is_null()
        {
            return false;
        }
        let simple_pointer = *context.rgpChain;
        if simple_pointer.is_null() {
            return false;
        }
        let simple = &*simple_pointer;
        if simple.cElement < 2 || simple.rgpElement.is_null() {
            return false;
        }
        let root_element_pointer = *simple.rgpElement.add(simple.cElement as usize - 1);
        if root_element_pointer.is_null() {
            return false;
        }
        let root = &*root_element_pointer;
        if certificate_digest(root.pCertContext).is_none_or(|digest| !root_pins.contains(&digest)) {
            return false;
        }
        let policy_parameters = CERT_CHAIN_POLICY_PARA {
            cbSize: size_of::<CERT_CHAIN_POLICY_PARA>() as u32,
            dwFlags: match certificate_time_policy {
                CertificateTimePolicy::Current => Default::default(),
                CertificateTimePolicy::IgnoreTimeValidityForBoundContent => {
                    CERT_CHAIN_POLICY_IGNORE_NOT_TIME_VALID_FLAG
                }
            },
            ..Default::default()
        };
        let mut policy_status = CERT_CHAIN_POLICY_STATUS {
            cbSize: size_of::<CERT_CHAIN_POLICY_STATUS>() as u32,
            ..Default::default()
        };
        CertVerifyCertificateChainPolicy(
            CERT_CHAIN_POLICY_AUTHENTICODE,
            chain,
            &policy_parameters,
            &mut policy_status,
        )
        .as_bool()
            && policy_status.dwError == 0
    }
}

fn chain_error_is_acceptable(error_status: u32, policy: CertificateTimePolicy) -> bool {
    match policy {
        CertificateTimePolicy::Current => error_status == CERT_TRUST_NO_ERROR,
        CertificateTimePolicy::IgnoreTimeValidityForBoundContent => {
            error_status & !CERT_TRUST_IS_NOT_TIME_VALID == CERT_TRUST_NO_ERROR
        }
    }
}

fn pin_sets_overlap(left: &[[u8; 32]], right: &[[u8; 32]]) -> bool {
    left.iter().any(|pin| right.contains(pin))
}

fn verify_authenticode_offline(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(Some(0)).collect();
    let mut file = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(wide.as_ptr()),
        hFile: HANDLE::default(),
        pgKnownSubject: null_mut(),
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_IGNORE,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE,
        dwUIContext: WTD_UICONTEXT_EXECUTE,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: WinVerifyTrust consumes the live file/trust structures synchronously. UI
    // and network retrieval are disabled, and no provider state is retained.
    unsafe { WinVerifyTrust(HWND::default(), &mut action, &mut trust as *mut _ as _) == 0 }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::{Arc, Mutex};

    use windows::Win32::Security::Cryptography::{
        CERT_TRUST_IS_NOT_SIGNATURE_VALID, CERT_TRUST_IS_NOT_TIME_NESTED,
        CERT_TRUST_IS_NOT_TIME_VALID, CERT_TRUST_NO_ERROR,
    };

    use crate::release_trust::{Channel, InstallationTrustState};
    use crate::release_trust::{
        ManifestSignatureVerifier, NativeSignatureVerifier, SignatureOutcome,
    };

    use super::{
        chain_error_is_acceptable, decode_trust_anchor, encode_trust_anchor, parse_pins,
        validate_state_transition, CertificateTimePolicy, ReleaseTrustAnchor,
        ReleaseTrustStoreError, WindowsManifestSignatureVerifier, WindowsReleaseTrustStore,
        WindowsTimeRecoverySignatureVerifier,
    };

    #[derive(Default)]
    struct FakeTrustAnchor {
        state: Mutex<Option<InstallationTrustState>>,
    }

    impl ReleaseTrustAnchor for FakeTrustAnchor {
        fn load(&self) -> Result<Option<InstallationTrustState>, ReleaseTrustStoreError> {
            self.state
                .lock()
                .map(|state| state.clone())
                .map_err(|_| ReleaseTrustStoreError::Unavailable)
        }

        fn persist(&self, state: &InstallationTrustState) -> Result<(), ReleaseTrustStoreError> {
            *self
                .state
                .lock()
                .map_err(|_| ReleaseTrustStoreError::PersistFailed)? = Some(state.clone());
            Ok(())
        }
    }

    #[test]

    fn release_pins_are_closed_lowercase_sha256_sets_with_rotation_overlap_only() {
        assert_eq!(parse_pins(&"a".repeat(64)).unwrap().len(), 1);
        assert_eq!(
            parse_pins(&format!("{},{}", "a".repeat(64), "b".repeat(64)))
                .unwrap()
                .len(),
            2
        );
        assert!(parse_pins("").is_none());
        assert!(parse_pins(&"A".repeat(64)).is_none());
        assert!(parse_pins(&format!(
            "{},{},{}",
            "a".repeat(64),
            "b".repeat(64),
            "c".repeat(64)
        ))
        .is_none());
    }

    #[test]

    fn verifier_cannot_exist_without_both_root_and_stable_role_pins() {
        assert!(WindowsManifestSignatureVerifier::with_pins("", &"b".repeat(64)).is_none());
        assert!(WindowsManifestSignatureVerifier::with_pins(&"a".repeat(64), "").is_none());
        assert!(
            WindowsManifestSignatureVerifier::with_pins(&"a".repeat(64), &"a".repeat(64)).is_none()
        );
        assert!(
            WindowsManifestSignatureVerifier::with_pins(&"a".repeat(64), &"b".repeat(64)).is_some()
        );
    }

    #[test]

    fn time_recovery_requires_a_distinct_compile_pinned_signing_role() {
        let root = "a".repeat(64);
        let stable = "b".repeat(64);
        let recovery = "c".repeat(64);
        assert!(
            WindowsTimeRecoverySignatureVerifier::with_pin_sets(&root, &stable, &recovery)
                .is_some()
        );
        assert!(WindowsTimeRecoverySignatureVerifier::with_pin_sets(&root, &stable, "").is_none());
        assert!(
            WindowsTimeRecoverySignatureVerifier::with_pin_sets(&root, &stable, &stable).is_none()
        );
        assert!(
            WindowsTimeRecoverySignatureVerifier::with_pin_sets(&root, &stable, &root).is_none()
        );
    }

    #[test]

    fn installed_manifest_time_exception_rejects_every_non_time_chain_error() {
        assert!(chain_error_is_acceptable(
            CERT_TRUST_NO_ERROR,
            CertificateTimePolicy::Current
        ));
        assert!(!chain_error_is_acceptable(
            CERT_TRUST_IS_NOT_TIME_VALID,
            CertificateTimePolicy::Current
        ));
        assert!(chain_error_is_acceptable(
            CERT_TRUST_IS_NOT_TIME_VALID,
            CertificateTimePolicy::IgnoreTimeValidityForBoundContent
        ));
        assert!(!chain_error_is_acceptable(
            CERT_TRUST_IS_NOT_TIME_VALID | CERT_TRUST_IS_NOT_SIGNATURE_VALID,
            CertificateTimePolicy::IgnoreTimeValidityForBoundContent
        ));
        assert!(!chain_error_is_acceptable(
            CERT_TRUST_IS_NOT_TIME_VALID | CERT_TRUST_IS_NOT_TIME_NESTED,
            CertificateTimePolicy::IgnoreTimeValidityForBoundContent
        ));
    }

    #[test]

    fn malformed_detached_signature_is_rejected_by_the_real_windows_crypto_api() {
        let verifier =
            WindowsManifestSignatureVerifier::with_pins(&"a".repeat(64), &"b".repeat(64)).unwrap();
        assert_eq!(
            verifier.verify(b"authenticated content", b"not a pkcs7 signature"),
            SignatureOutcome::Untrusted
        );
    }

    #[test]

    fn unsigned_native_payload_is_rejected_by_the_real_wintrust_api() {
        let executable = std::env::current_exe().expect("test executable");
        let verifier = super::WindowsNativeSignatureVerifier::new(BTreeMap::from([(
            "desktop".to_owned(),
            executable,
        )]));
        assert!(!verifier.verify_artifact("desktop", &"a".repeat(64)));
    }

    #[test]

    fn trust_state_is_current_user_protected_and_tampering_fails_closed() {
        let root = std::env::temp_dir().join(format!(
            "orchestra-release-trust-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store =
            WindowsReleaseTrustStore::with_anchor(&root, Arc::new(FakeTrustAnchor::default()));
        let state = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 12,
            highest_accepted_manifest_sha256: Some("c".repeat(64)),
            trusted_time_floor: 1_800_000_000,
            revoked_ordinals: vec![3, 8],
        };
        store
            .persist_state(&state)
            .expect("persist protected state");
        assert_eq!(store.load(Channel::Stable).unwrap(), state);
        let path = root.join("release-trust").join("state.dpapi");
        let mut tampered = fs::read(&path).unwrap();
        let midpoint = tampered.len() / 2;
        tampered[midpoint] ^= 0x80;
        fs::write(&path, tampered).unwrap();
        assert_eq!(
            store.load(Channel::Stable),
            Err(ReleaseTrustStoreError::Malformed)
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn trust_anchor_encoding_is_strict_and_round_trips_monotonic_state() {
        let state = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 12,
            highest_accepted_manifest_sha256: Some("c".repeat(64)),
            trusted_time_floor: 1_800_000_000,
            revoked_ordinals: vec![3, 8],
        };
        let encoded = encode_trust_anchor(&state).unwrap();
        assert_eq!(decode_trust_anchor(&encoded).unwrap(), state);
        let mut trailing = encoded;
        trailing.push(0);
        assert_eq!(
            decode_trust_anchor(&trailing),
            Err(ReleaseTrustStoreError::Malformed)
        );
    }

    #[test]

    fn monotonic_anchor_survives_application_data_restore_and_reinstall() {
        let root = std::env::temp_dir().join(format!(
            "orchestra-release-restore-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let anchor = Arc::new(FakeTrustAnchor::default());
        let store = WindowsReleaseTrustStore::with_anchor(&root, anchor);
        let old_state = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 8,
            highest_accepted_manifest_sha256: Some("a".repeat(64)),
            trusted_time_floor: 1_700_000_000,
            revoked_ordinals: vec![2],
        };
        store.persist_state(&old_state).unwrap();
        let state_path = root.join("release-trust").join("state.dpapi");
        let old_snapshot = fs::read(&state_path).unwrap();
        let current_state = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 12,
            highest_accepted_manifest_sha256: Some("b".repeat(64)),
            trusted_time_floor: 1_800_000_000,
            revoked_ordinals: vec![2, 9],
        };
        store.persist_state(&current_state).unwrap();

        fs::write(&state_path, &old_snapshot).unwrap();
        assert_eq!(store.load(Channel::Stable).unwrap(), current_state);

        fs::remove_file(&state_path).unwrap();
        assert_eq!(store.load(Channel::Stable).unwrap(), current_state);
        assert!(state_path.is_file());
        let _ = fs::remove_dir_all(root);
    }

    #[test]

    fn persistence_rejects_floor_rollback_without_private_recovery_authority() {
        let current = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 12,
            highest_accepted_manifest_sha256: Some("a".repeat(64)),
            trusted_time_floor: 1_900_000_000,
            revoked_ordinals: vec![3, 8],
        };
        let recovered = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 13,
            highest_accepted_manifest_sha256: Some("b".repeat(64)),
            trusted_time_floor: 1_800_000_000,
            revoked_ordinals: vec![3, 8],
        };
        assert_eq!(
            validate_state_transition(&current, &recovered, false),
            Err(ReleaseTrustStoreError::PersistFailed)
        );
        assert_eq!(
            validate_state_transition(&current, &recovered, true),
            Ok(())
        );

        let same_ordinal = InstallationTrustState {
            highest_accepted_ordinal: 12,
            ..recovered.clone()
        };
        assert_eq!(
            validate_state_transition(&current, &same_ordinal, true),
            Err(ReleaseTrustStoreError::PersistFailed)
        );
        let lost_revocation = InstallationTrustState {
            revoked_ordinals: vec![3],
            trusted_time_floor: current.trusted_time_floor,
            ..recovered
        };
        assert_eq!(
            validate_state_transition(&current, &lost_revocation, false),
            Err(ReleaseTrustStoreError::PersistFailed)
        );
    }

    #[test]

    fn interrupted_signed_time_recovery_keeps_the_higher_ordinals_recovered_floor() {
        let root = std::env::temp_dir().join(format!(
            "orchestra-release-time-recovery-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let anchor = Arc::new(FakeTrustAnchor::default());
        let store = WindowsReleaseTrustStore::with_anchor(&root, anchor.clone());
        let advanced_clock_state = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 12,
            highest_accepted_manifest_sha256: Some("a".repeat(64)),
            trusted_time_floor: 2_100_000_000,
            revoked_ordinals: vec![3],
        };
        store.persist_state(&advanced_clock_state).unwrap();
        let recovered = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 13,
            highest_accepted_manifest_sha256: Some("b".repeat(64)),
            trusted_time_floor: 1_800_000_000,
            revoked_ordinals: vec![3, 8],
        };

        // Simulate the required anchor-first write completing and the file replacement
        // being interrupted. The higher authenticated ordinal owns its recovered floor.
        anchor.persist(&recovered).unwrap();
        assert_eq!(store.load(Channel::Stable).unwrap(), recovered);
        assert_eq!(
            store.load_file_state(Channel::Stable).unwrap(),
            Some(recovered)
        );
        let _ = fs::remove_dir_all(root);
    }
}
