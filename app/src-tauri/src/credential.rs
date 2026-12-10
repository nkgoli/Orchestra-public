//! Native versioned credential custody, zeroing secret buffers and Windows secure entry; renderer-facing metadata contains no secret bytes.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use zeroize::Zeroize;

const MAX_SECRET_BYTES: usize = 2_547;

#[cfg(windows)]
mod native_prompt;

/// UI-106/NFR-REL-003: a native credential dialog must not hold the WebView's
/// synchronous IPC callback. Windows blocks there until the dialog is dismissed,
/// which also stalls window controls and custom-protocol module requests.
#[cfg(windows)]
pub async fn prompt_for_secret_async(
    provider: String,
    connection_label: String,
) -> Result<SecretBytes, VaultError> {
    run_secure_prompt(move || prompt_for_secret(&provider, &connection_label)).await
}

#[cfg(any(windows, test))]
/// Move the blocking native prompt off the IPC caller and preserve its result or cancellation.
async fn run_secure_prompt(
    prompt: impl FnOnce() -> Result<SecretBytes, VaultError> + Send + 'static,
) -> Result<SecretBytes, VaultError> {
    tauri::async_runtime::spawn_blocking(prompt)
        .await
        .map_err(|_| VaultError::Unavailable)?
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
/// Opaque vault reference and version safe to return without the stored credential.
pub struct CredentialMetadata {
    pub credential_ref: String,
    pub vault_version: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// Typed vault outcomes that preserve cancellation, stale versions and missing credentials.
pub enum VaultError {
    Cancelled,
    Conflict,
    InvalidRequest,
    Missing,
    Unavailable,
}

impl VaultError {
    /// Map native credential outcomes to stable bridge error codes.
    pub const fn code(self) -> &'static str {
        match self {
            Self::Cancelled => "CREDENTIAL_ENTRY_CANCELLED",
            Self::Conflict => "CREDENTIAL_VERSION_CONFLICT",
            Self::InvalidRequest => "INVALID_CREDENTIAL_REQUEST",
            Self::Missing => "CREDENTIAL_UNAVAILABLE",
            Self::Unavailable => "CREDENTIAL_VAULT_UNAVAILABLE",
        }
    }
}

/// Owned bounded secret bytes, redacted in Debug output and zeroed when dropped.
pub struct SecretBytes(Vec<u8>);

impl std::fmt::Debug for SecretBytes {
    /// Render a fixed redaction marker without inspecting or formatting secret contents.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("SecretBytes([REDACTED])")
    }
}

impl SecretBytes {
    /// Reject and zero invalid secret buffers before constructing an owned secret.
    pub fn new(mut bytes: Vec<u8>) -> Result<Self, VaultError> {
        if bytes.is_empty() || bytes.len() > MAX_SECRET_BYTES || bytes.contains(&0) {
            bytes.zeroize();
            return Err(VaultError::InvalidRequest);
        }
        Ok(Self(bytes))
    }

    /// Borrow the secret only for the lifetime of its owner; callers must not persist or log this slice.
    pub fn expose(&self) -> &[u8] {
        &self.0
    }
}

impl Drop for SecretBytes {
    /// Zero the owned secret buffer before releasing it.
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Version-fenced vault interface that materializes secrets only through a caller-supplied sink.
pub trait CredentialVault: Send + Sync {
    /// Store a new secret and return its opaque reference and initial version.
    fn create(&self, secret: &SecretBytes) -> Result<CredentialMetadata, VaultError>;

    /// Replace only the requested credential version and return its successor metadata.
    fn replace(
        &self,
        credential_ref: &str,
        expected_version: u64,
        secret: &SecretBytes,
    ) -> Result<CredentialMetadata, VaultError>;

    /// Delete only when the supplied version still identifies the stored credential.
    fn delete(&self, credential_ref: &str, expected_version: u64) -> Result<(), VaultError>;

    /// Return only the opaque reference and current vault version.
    fn metadata(&self, credential_ref: &str) -> Result<CredentialMetadata, VaultError>;

    /// Invoke the sink with secret bytes only when the exact reference/version is current.
    fn materialize_exact(
        &self,
        credential_ref: &str,
        expected_version: u64,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), VaultError>,
    ) -> Result<(), VaultError>;
}

#[derive(Default)]
/// Mutex-protected deterministic identity counter and fake credential records.
struct MemoryVaultState {
    next_ref: u64,
    records: HashMap<String, MemoryRecord>,
}

/// Versioned fake credential with explicit zeroing on record destruction.
struct MemoryRecord {
    version: u64,
    secret: Vec<u8>,
}

impl Drop for MemoryRecord {
    /// Zero a fake vault record’s stored secret before releasing it.
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

/** Deterministic cross-platform fake for native credential broker conformance. */
#[derive(Default)]
pub struct MemoryCredentialVault {
    state: Mutex<MemoryVaultState>,
}

impl CredentialVault for MemoryCredentialVault {
    /// Create a deterministic fake reference and retain an owned secret copy under the mutex.
    fn create(&self, secret: &SecretBytes) -> Result<CredentialMetadata, VaultError> {
        let mut state = self.state.lock().map_err(|_| VaultError::Unavailable)?;
        state.next_ref = state
            .next_ref
            .checked_add(1)
            .ok_or(VaultError::Unavailable)?;
        let credential_ref = format!("00000000-0000-4000-8000-{:012x}", state.next_ref);
        state.records.insert(
            credential_ref.clone(),
            MemoryRecord {
                version: 1,
                secret: secret.expose().to_vec(),
            },
        );
        Ok(CredentialMetadata {
            credential_ref,
            vault_version: 1,
        })
    }

    /// Reject a stale fake version, zero the previous bytes and retain the replacement.
    fn replace(
        &self,
        credential_ref: &str,
        expected_version: u64,
        secret: &SecretBytes,
    ) -> Result<CredentialMetadata, VaultError> {
        let mut state = self.state.lock().map_err(|_| VaultError::Unavailable)?;
        let record = state
            .records
            .get_mut(credential_ref)
            .ok_or(VaultError::Missing)?;
        if record.version != expected_version {
            return Err(VaultError::Conflict);
        }
        record.version = record.version.checked_add(1).ok_or(VaultError::Conflict)?;
        record.secret.zeroize();
        record.secret = secret.expose().to_vec();
        Ok(CredentialMetadata {
            credential_ref: credential_ref.to_owned(),
            vault_version: record.version,
        })
    }

    /// Remove the exact fake record version so its Drop implementation zeroes the bytes.
    fn delete(&self, credential_ref: &str, expected_version: u64) -> Result<(), VaultError> {
        let mut state = self.state.lock().map_err(|_| VaultError::Unavailable)?;
        let record = state
            .records
            .get(credential_ref)
            .ok_or(VaultError::Missing)?;
        if record.version != expected_version {
            return Err(VaultError::Conflict);
        }
        state.records.remove(credential_ref);
        Ok(())
    }

    /// Read fake record metadata under the mutex without returning its secret.
    fn metadata(&self, credential_ref: &str) -> Result<CredentialMetadata, VaultError> {
        let state = self.state.lock().map_err(|_| VaultError::Unavailable)?;
        let record = state
            .records
            .get(credential_ref)
            .ok_or(VaultError::Missing)?;
        Ok(CredentialMetadata {
            credential_ref: credential_ref.to_owned(),
            vault_version: record.version,
        })
    }

    /// Keep the fake record locked while validating its version and invoking the sink.
    fn materialize_exact(
        &self,
        credential_ref: &str,
        expected_version: u64,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), VaultError>,
    ) -> Result<(), VaultError> {
        let state = self.state.lock().map_err(|_| VaultError::Unavailable)?;
        let record = state
            .records
            .get(credential_ref)
            .ok_or(VaultError::Missing)?;
        if record.version != expected_version {
            return Err(VaultError::Conflict);
        }
        sink(&record.secret)
    }
}

#[cfg(windows)]
mod windows_vault {
    use super::{CredentialMetadata, CredentialVault, SecretBytes, VaultError};
    use std::ptr;
    use std::sync::Mutex;
    use uuid::Uuid;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_FLAGS,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    use zeroize::Zeroize;

    const HEADER: &[u8; 5] = b"ORCH\x01";
    const VERSION_BYTES: usize = 8;
    const TARGET_PREFIX: &str = "Orchestra/com.orchestra.desktop/v1/";

    /// Own the native credential allocation and its private cleanup strategy.
    struct CredentialReadGuard {
        raw: *mut CREDENTIALW,
        release: unsafe fn(*mut CREDENTIALW),
    }

    impl CredentialReadGuard {
        /// Wrap a CredReadW allocation with zero-before-free OS cleanup.
        fn from_os(raw: *mut CREDENTIALW) -> Result<Self, VaultError> {
            Self::new(raw, release_os_credential)
        }

        /// Reject a null OS record pointer before taking responsibility for its release callback.
        fn new(
            raw: *mut CREDENTIALW,
            release: unsafe fn(*mut CREDENTIALW),
        ) -> Result<Self, VaultError> {
            if raw.is_null() {
                return Err(VaultError::Unavailable);
            }
            Ok(Self { raw, release })
        }

        /// Borrow the native record while this guard owns its allocation.
        fn credential(&self) -> &CREDENTIALW {
            // SAFETY: construction rejects null and the guard owns the CredReadW
            // allocation until Drop invokes its release function.
            unsafe { &*self.raw }
        }
    }

    impl Drop for CredentialReadGuard {
        /// Release the owned credential allocation exactly once, including during unwinding.
        fn drop(&mut self) {
            // SAFETY: `release` is fixed by the private constructor and receives the
            // exact allocation owned by this guard exactly once.
            unsafe { (self.release)(self.raw) };
        }
    }

    /// Zero the live native record’s blob before freeing its allocation.
    unsafe fn zero_credential_blob(raw: *mut CREDENTIALW) {
        if raw.is_null() {
            return;
        }
        // SAFETY: callers retain ownership of a live CREDENTIALW allocation.
        let credential = unsafe { &*raw };
        let blob_ptr = credential.CredentialBlob;
        let blob_len = credential.CredentialBlobSize as usize;
        if !blob_ptr.is_null() && blob_len > 0 {
            // SAFETY: CredentialBlob is valid for CredentialBlobSize bytes while the
            // owning CREDENTIALW remains live.
            unsafe { ptr::write_bytes(blob_ptr, 0, blob_len) };
        }
    }

    /// Scrub the credential blob before returning the allocation to Windows.
    unsafe fn release_os_credential(raw: *mut CREDENTIALW) {
        // CredFree (LocalFree) does not scrub memory before releasing it. Always
        // zero the whole returned blob first, including during stack unwinding.
        unsafe { zero_credential_blob(raw) };
        unsafe { CredFree(raw.cast()) };
    }

    /// Windows Credential Manager adapter with per-instance operation serialization.
    pub struct WindowsCredentialVault {
        operation_lock: Mutex<()>,
    }

    impl Default for WindowsCredentialVault {
        /// Create a vault adapter with an unlocked operation mutex.
        fn default() -> Self {
            Self {
                operation_lock: Mutex::new(()),
            }
        }
    }

    impl CredentialVault for WindowsCredentialVault {
        /// Serialize UUID allocation and native storage, retrying up to four already-readable target collisions.
        fn create(&self, secret: &SecretBytes) -> Result<CredentialMetadata, VaultError> {
            let _guard = self
                .operation_lock
                .lock()
                .map_err(|_| VaultError::Unavailable)?;
            for _ in 0..4 {
                let credential_ref = Uuid::new_v4().to_string();
                if read_record(&credential_ref).is_ok() {
                    continue;
                }
                write_record(&credential_ref, 1, secret)?;
                return Ok(CredentialMetadata {
                    credential_ref,
                    vault_version: 1,
                });
            }
            Err(VaultError::Unavailable)
        }

        /// Validate the native target and expected version under this vault instance’s operation lock.
        fn replace(
            &self,
            credential_ref: &str,
            expected_version: u64,
            secret: &SecretBytes,
        ) -> Result<CredentialMetadata, VaultError> {
            validate_ref(credential_ref)?;
            let _guard = self
                .operation_lock
                .lock()
                .map_err(|_| VaultError::Unavailable)?;
            let current = read_record(credential_ref)?;
            if current != expected_version {
                return Err(VaultError::Conflict);
            }
            let vault_version = current.checked_add(1).ok_or(VaultError::Conflict)?;
            write_record(credential_ref, vault_version, secret)?;
            Ok(CredentialMetadata {
                credential_ref: credential_ref.to_owned(),
                vault_version,
            })
        }

        /// Delete the validated Windows target only after its stored version matches.
        fn delete(&self, credential_ref: &str, expected_version: u64) -> Result<(), VaultError> {
            validate_ref(credential_ref)?;
            let _guard = self
                .operation_lock
                .lock()
                .map_err(|_| VaultError::Unavailable)?;
            if read_record(credential_ref)? != expected_version {
                return Err(VaultError::Conflict);
            }
            let target = wide(&target_name(credential_ref));
            unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, None) }
                .map_err(|_| VaultError::Unavailable)
        }

        /// Read the native record version under the operation lock; the OS still materializes its blob internally.
        fn metadata(&self, credential_ref: &str) -> Result<CredentialMetadata, VaultError> {
            validate_ref(credential_ref)?;
            let _guard = self
                .operation_lock
                .lock()
                .map_err(|_| VaultError::Unavailable)?;
            Ok(CredentialMetadata {
                credential_ref: credential_ref.to_owned(),
                vault_version: read_record(credential_ref)?,
            })
        }

        /// Borrow the exact native record’s secret for the sink while its cleanup guard remains alive.
        fn materialize_exact(
            &self,
            credential_ref: &str,
            expected_version: u64,
            sink: &mut dyn FnMut(&[u8]) -> Result<(), VaultError>,
        ) -> Result<(), VaultError> {
            validate_ref(credential_ref)?;
            let _guard = self
                .operation_lock
                .lock()
                .map_err(|_| VaultError::Unavailable)?;
            with_record(credential_ref, |version, secret| {
                if version != expected_version {
                    return Err(VaultError::Conflict);
                }
                sink(secret)
            })
        }
    }

    /// Collect a bounded credential using native secure-entry UI and zero the UTF-16 password buffer after conversion.
    pub fn prompt_for_secret(
        provider: &str,
        connection_label: &str,
    ) -> Result<SecretBytes, VaultError> {
        validate_display(provider)?;
        validate_display(connection_label)?;
        super::native_prompt::prompt(provider, connection_label)
    }

    /// Store the versioned Orchestra blob under its validated Windows target, then zero the temporary serialized buffer.
    fn write_record(
        credential_ref: &str,
        version: u64,
        secret: &SecretBytes,
    ) -> Result<(), VaultError> {
        validate_ref(credential_ref)?;
        let mut blob = Vec::with_capacity(HEADER.len() + VERSION_BYTES + secret.expose().len());
        blob.extend_from_slice(HEADER);
        blob.extend_from_slice(&version.to_le_bytes());
        blob.extend_from_slice(secret.expose());
        let mut target = wide(&target_name(credential_ref));
        let mut username = wide("Orchestra");
        let credential = CREDENTIALW {
            Flags: CRED_FLAGS(0),
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target.as_mut_ptr()),
            CredentialBlobSize: u32::try_from(blob.len())
                .map_err(|_| VaultError::InvalidRequest)?,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: PWSTR(username.as_mut_ptr()),
            ..Default::default()
        };
        let result = unsafe { CredWriteW(&credential, 0) }.map_err(|_| VaultError::Unavailable);
        blob.zeroize();
        result
    }

    /// Read only the parsed version while the common record guard owns and cleans up the full OS blob.
    fn read_record(credential_ref: &str) -> Result<u64, VaultError> {
        with_record(credential_ref, |version, _secret| Ok(version))
    }

    /// Read and parse one native allocation, invoking the callback before its zeroing cleanup guard drops.
    fn with_record<T>(
        credential_ref: &str,
        operation: impl FnOnce(u64, &[u8]) -> Result<T, VaultError>,
    ) -> Result<T, VaultError> {
        validate_ref(credential_ref)?;
        let target = wide(&target_name(credential_ref));
        let mut raw: *mut CREDENTIALW = ptr::null_mut();
        unsafe { CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, None, &mut raw) }
            .map_err(|_| VaultError::Missing)?;
        let guard = CredentialReadGuard::from_os(raw)?;
        let credential = guard.credential();
        let blob_ptr = credential.CredentialBlob;
        let blob_len = credential.CredentialBlobSize as usize;
        if blob_ptr.is_null() || blob_len == 0 {
            return Err(VaultError::Unavailable);
        }
        let blob = unsafe { std::slice::from_raw_parts(blob_ptr, blob_len) };
        // The guard owns cleanup across success, error, and unwind. CredReadW has no
        // metadata-only fetch, so version lookup still materializes the full record;
        // the shortest safe residency is the lifetime of this parsing operation.
        parse_record(blob).and_then(|(version, secret)| operation(version, secret))
    }

    /// Validate the Orchestra blob header and split its version from the nonempty secret payload.
    fn parse_record(blob: &[u8]) -> Result<(u64, &[u8]), VaultError> {
        let version_end = HEADER.len() + VERSION_BYTES;
        if blob.len() <= version_end || &blob[..HEADER.len()] != HEADER {
            return Err(VaultError::Unavailable);
        }
        let bytes: [u8; VERSION_BYTES] = blob[HEADER.len()..version_end]
            .try_into()
            .map_err(|_| VaultError::Unavailable)?;
        Ok((u64::from_le_bytes(bytes), &blob[version_end..]))
    }

    /// Namespace a credential reference beneath Orchestra’s Windows vault prefix.
    fn target_name(credential_ref: &str) -> String {
        format!("{TARGET_PREFIX}{credential_ref}")
    }

    /// Require a parseable version-four UUID before constructing a native credential target.
    fn validate_ref(value: &str) -> Result<(), VaultError> {
        match Uuid::parse_str(value) {
            Ok(parsed) if parsed.get_version_num() == 4 => Ok(()),
            _ => Err(VaultError::InvalidRequest),
        }
    }

    /// Reject empty, oversized or control-bearing strings in native prompt labels.
    fn validate_display(value: &str) -> Result<(), VaultError> {
        if value.is_empty() || value.len() > 128 || value.chars().any(char::is_control) {
            return Err(VaultError::InvalidRequest);
        }
        Ok(())
    }

    /// Encode a null-terminated UTF-16 string for Windows credential APIs.
    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::panic::{catch_unwind, AssertUnwindSafe};
        use std::sync::atomic::{AtomicBool, Ordering};

        static TEST_RELEASED: AtomicBool = AtomicBool::new(false);

        /// Scrub and release the test-owned record while recording that cleanup ran.
        unsafe fn release_test_credential(raw: *mut CREDENTIALW) {
            unsafe { zero_credential_blob(raw) };
            // SAFETY: the test passes ownership from Box::into_raw exactly once.
            unsafe { drop(Box::from_raw(raw)) };
            TEST_RELEASED.store(true, Ordering::SeqCst);
        }

        #[test]

        /// Verify that panic unwinding invokes the release callback and clears every secret byte.
        fn credential_read_guard_zeroes_and_releases_during_unwind() {
            TEST_RELEASED.store(false, Ordering::SeqCst);
            let mut blob = b"ORCH\x01secret-material".to_vec();
            let raw = Box::into_raw(Box::new(CREDENTIALW {
                CredentialBlobSize: u32::try_from(blob.len()).unwrap(),
                CredentialBlob: blob.as_mut_ptr(),
                ..Default::default()
            }));

            let unwind = catch_unwind(AssertUnwindSafe(|| {
                let _guard = CredentialReadGuard::new(raw, release_test_credential).unwrap();
                panic!("exercise unwind cleanup");
            }));

            assert!(unwind.is_err());
            assert!(TEST_RELEASED.load(Ordering::SeqCst));
            assert!(blob.iter().all(|byte| *byte == 0));
        }

        #[test]
        #[ignore = "writes one generated fake credential to the current user's Windows Credential Manager"]
        /// Exercise create, rotation, stale-version rejection and deletion against an opt-in native test credential.
        fn windows_credential_manager_live() {
            let vault = WindowsCredentialVault::default();
            let secret = SecretBytes::new(b"orchestra-fake-live-secret".to_vec()).unwrap();
            let created = vault.create(&secret).unwrap();
            assert_eq!(created.vault_version, 1);
            assert_eq!(vault.metadata(&created.credential_ref).unwrap(), created);

            let replacement = SecretBytes::new(b"orchestra-fake-live-rotated".to_vec()).unwrap();
            let rotated = vault
                .replace(&created.credential_ref, 1, &replacement)
                .unwrap();
            assert_eq!(rotated.vault_version, 2);
            assert_eq!(
                vault.replace(&created.credential_ref, 1, &replacement),
                Err(VaultError::Conflict)
            );
            vault.delete(&created.credential_ref, 2).unwrap();
            assert_eq!(
                vault.metadata(&created.credential_ref),
                Err(VaultError::Missing)
            );
        }
    }
}

#[cfg(windows)]
pub use windows_vault::{prompt_for_secret, WindowsCredentialVault};

#[cfg(test)]
mod conformance_tests {
    use super::*;

    #[test]
    /// Verify that an unanswered prompt yields and that cancellation and secret results cross the blocking-worker boundary intact.
    fn ui_106_nfr_rel_003_secure_prompt_yields_and_preserves_cancel_and_secret_results() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        let caller = std::thread::current().id();
        let (release, wait) = std::sync::mpsc::channel();
        let mut prompt = Box::pin(run_secure_prompt(move || {
            assert_ne!(std::thread::current().id(), caller);
            wait.recv().unwrap();
            Err(VaultError::Cancelled)
        }));
        // An unanswered dialog must yield immediately so the caller can continue
        // processing native commands and WebView resource requests.
        assert!(matches!(
            prompt
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ));
        release.send(()).unwrap();
        assert_eq!(
            tauri::async_runtime::block_on(prompt).unwrap_err(),
            VaultError::Cancelled
        );
        let secret = tauri::async_runtime::block_on(run_secure_prompt(|| {
            SecretBytes::new(b"fake-native-credential".to_vec())
        }))
        .unwrap();
        assert_eq!(secret.expose(), b"fake-native-credential");
    }

    #[test]

    /// Verify deterministic metadata, version-fenced rotation and deletion in the fake vault.
    fn deterministic_fake_is_exact_target_versioned_and_has_no_read_back() {
        let vault = MemoryCredentialVault::default();
        let secret = SecretBytes::new(b"fake-secret-one".to_vec()).unwrap();
        let created = vault.create(&secret).unwrap();
        assert_eq!(
            created,
            CredentialMetadata {
                credential_ref: "00000000-0000-4000-8000-000000000001".to_owned(),
                vault_version: 1,
            }
        );
        assert_eq!(vault.metadata(&created.credential_ref).unwrap(), created);

        let replacement = SecretBytes::new(b"fake-secret-two".to_vec()).unwrap();
        assert_eq!(
            vault.replace(&created.credential_ref, 9, &replacement),
            Err(VaultError::Conflict)
        );
        let rotated = vault
            .replace(&created.credential_ref, 1, &replacement)
            .unwrap();
        assert_eq!(rotated.vault_version, 2);
        assert_eq!(
            vault.delete(&created.credential_ref, 1),
            Err(VaultError::Conflict)
        );
        vault.delete(&created.credential_ref, 2).unwrap();
        assert_eq!(
            vault.metadata(&created.credential_ref),
            Err(VaultError::Missing)
        );
    }

    #[test]

    /// Reject empty, oversized and NUL-bearing secret buffers before any vault call.
    fn secret_bounds_fail_before_vault_mutation() {
        assert_eq!(
            SecretBytes::new(Vec::new()).unwrap_err(),
            VaultError::InvalidRequest
        );
        assert_eq!(
            SecretBytes::new(vec![b'x'; MAX_SECRET_BYTES + 1]).unwrap_err(),
            VaultError::InvalidRequest
        );
        assert_eq!(
            SecretBytes::new(b"contains\0nul".to_vec()).unwrap_err(),
            VaultError::InvalidRequest
        );
    }
}
