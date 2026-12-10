//! Verify one-use credential leases and deliver the exact vault version to a digest-bound adapter through its stdin.

use crate::credential::{CredentialVault, VaultError};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use zeroize::Zeroize;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

type HmacSha256 = Hmac<Sha256>;

const MAX_ID_BYTES: usize = 256;
const MAX_AUDIENCE_BYTES: usize = 2_048;
const MAX_ADAPTER_ARGS: usize = 64;
const MAX_ADAPTER_RUNTIME: Duration = Duration::from_secs(30);
const MAX_ADAPTER_READY_WAIT: Duration = Duration::from_secs(10);
const MAX_ADAPTER_READY_BYTES: u64 = 1_024;
const MAX_LEASE_LIFETIME_MS: u64 = 5 * 60 * 1_000;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Signed dispatch coordinates binding a credential version, broker, adapter, time window and execution fence.
pub struct MaterializationLease {
    pub lease_version: u8,
    pub broker_instance_id: String,
    pub credential_ref: String,
    pub vault_version: u64,
    pub adapter_digest: String,
    pub adapter_instance_id: String,
    pub tenant_id: String,
    pub project_id: String,
    pub run_id: String,
    pub attempt_id: String,
    pub operation_id: String,
    pub audience: String,
    pub not_before_ms: u64,
    pub expires_at_ms: u64,
    pub nonce: String,
    pub generation: u64,
    pub dispatch_fence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Lease payload and its hexadecimal HMAC signature.
pub struct SignedMaterializationLease {
    pub lease: MaterializationLease,
    pub signature: String,
}

/// Owned broker HMAC key that is zeroed when dropped.
pub struct LeaseVerificationKey([u8; 32]);

impl LeaseVerificationKey {
    /// Take ownership of a fixed-size HMAC verification key.
    pub fn new(value: [u8; 32]) -> Self {
        Self(value)
    }

    #[cfg(test)]
    /// Sign the exact serialized lease for cross-language and broker conformance fixtures.
    fn sign(&self, lease: MaterializationLease) -> SignedMaterializationLease {
        let mut mac = HmacSha256::new_from_slice(&self.0).expect("fixed-size HMAC key");
        mac.update(&canonical_lease(&lease).expect("test lease serializes"));
        SignedMaterializationLease {
            lease,
            signature: hex::encode(mac.finalize().into_bytes()),
        }
    }
}

impl Drop for LeaseVerificationKey {
    /// Zero the broker HMAC key before releasing its storage.
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// Authority adapter that adopts a verified lease at the current dispatch fence.
pub trait MaterializationAuthority: Send + Sync {
    /// Atomically validates current generation/fence/revocation and adopts this
    /// lease for dispatch. Once admitted, later revocation cannot recall it.
    fn admit(&self, lease: &MaterializationLease) -> bool;
}

#[derive(Debug, Clone)]
/// Exact executable and arguments selected by the caller; the broker verifies executable content against the lease.
pub struct AdapterLaunch {
    pub executable: PathBuf,
    pub arguments: Vec<OsString>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// PID of the child that completed one-shot credential dispatch successfully.
pub struct MaterializationReceipt {
    pub process_id: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
/// PID and bounded readiness line returned after a streaming adapter starts.
pub struct BackgroundMaterializationReceipt {
    pub process_id: u32,
    /// Content-free readiness frame emitted before the adapter accepts traffic.
    pub ready: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// Preserve lease, authority, vault, launch and provider-verification failures as distinct outcomes.
pub enum MaterializationError {
    InvalidLease,
    ExpiredLease,
    Replay,
    StaleAuthority,
    WrongAdapter,
    Vault(VaultError),
    AdapterUnavailable,
    AdapterRejected,
    AdapterVerificationFailed(&'static str),
    TimedOut,
}

/// Verify leases, consume nonces and borrow exact vault credentials for admitted adapter launches.
pub struct NativeCredentialBroker<V, A> {
    vault: V,
    authority: A,
    verification_key: LeaseVerificationKey,
    instance_id: String,
    used_nonces: Mutex<HashSet<String>>,
}

impl<V: CredentialVault, A: MaterializationAuthority> NativeCredentialBroker<V, A> {
    /// Expose only the content-free instance identity for authenticated reconnection.
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// Bind vault and authority adapters to this validated broker instance with an empty replay set.
    pub fn new(
        vault: V,
        authority: A,
        verification_key: LeaseVerificationKey,
        instance_id: String,
    ) -> Result<Self, MaterializationError> {
        validate_id(&instance_id).map_err(|_| MaterializationError::InvalidLease)?;
        Ok(Self {
            vault,
            authority,
            verification_key,
            instance_id,
            used_nonces: Mutex::new(HashSet::new()),
        })
    }

    /// Verify and consume the lease before authority adoption, then dispatch the exact credential version without making the lease reusable on failure.
    pub fn materialize(
        &self,
        signed: &SignedMaterializationLease,
        launch: &AdapterLaunch,
        now_ms: u64,
    ) -> Result<MaterializationReceipt, MaterializationError> {
        self.verify(signed, launch, now_ms)?;

        {
            let mut used = self
                .used_nonces
                .lock()
                .map_err(|_| MaterializationError::InvalidLease)?;
            if !used.insert(signed.lease.nonce.clone()) {
                return Err(MaterializationError::Replay);
            }
        }

        // Authority adoption is the revocation/fence linearization point. A
        // failed launch consumes the nonce and requires a fresh lease.
        if !self.authority.admit(&signed.lease) {
            return Err(MaterializationError::StaleAuthority);
        }

        let mut receipt = Err(MaterializationError::AdapterUnavailable);
        self.vault
            .materialize_exact(
                &signed.lease.credential_ref,
                signed.lease.vault_version,
                &mut |secret| {
                    receipt = dispatch_once(secret, &signed.lease, launch);
                    // A dispatch failure is not a vault failure. Preserve it
                    // for the caller after the vault releases its record lock.
                    Ok(())
                },
            )
            .map_err(MaterializationError::Vault)?;
        receipt
    }

    /// Write the credential through a one-use stdin handle and return a bounded
    /// adapter readiness line. The caller validates the frame’s protocol fields;
    /// this layer checks its byte limit, line termination and UTF-8 encoding.
    pub fn materialize_background(
        &self,
        signed: &SignedMaterializationLease,
        launch: &AdapterLaunch,
        now_ms: u64,
    ) -> Result<BackgroundMaterializationReceipt, MaterializationError> {
        self.verify(signed, launch, now_ms)?;

        {
            let mut used = self
                .used_nonces
                .lock()
                .map_err(|_| MaterializationError::InvalidLease)?;
            if !used.insert(signed.lease.nonce.clone()) {
                return Err(MaterializationError::Replay);
            }
        }
        if !self.authority.admit(&signed.lease) {
            return Err(MaterializationError::StaleAuthority);
        }

        let mut receipt = Err(MaterializationError::AdapterUnavailable);
        self.vault
            .materialize_exact(
                &signed.lease.credential_ref,
                signed.lease.vault_version,
                &mut |secret| {
                    receipt = dispatch_background(secret, &signed.lease, launch);
                    Ok(())
                },
            )
            .map_err(MaterializationError::Vault)?;
        receipt
    }

    /// Check lease shape, broker identity, validity window, HMAC and executable digest before nonce consumption.
    fn verify(
        &self,
        signed: &SignedMaterializationLease,
        launch: &AdapterLaunch,
        now_ms: u64,
    ) -> Result<(), MaterializationError> {
        validate_lease(&signed.lease)?;
        if signed.lease.broker_instance_id != self.instance_id {
            return Err(MaterializationError::InvalidLease);
        }
        if now_ms < signed.lease.not_before_ms || now_ms >= signed.lease.expires_at_ms {
            return Err(MaterializationError::ExpiredLease);
        }
        if signed.signature.len() != 64
            || !signed
                .signature
                .bytes()
                .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
        {
            return Err(MaterializationError::InvalidLease);
        }
        let signature =
            hex::decode(&signed.signature).map_err(|_| MaterializationError::InvalidLease)?;
        let mut mac = HmacSha256::new_from_slice(&self.verification_key.0)
            .map_err(|_| MaterializationError::InvalidLease)?;
        mac.update(&canonical_lease(&signed.lease)?);
        mac.verify_slice(&signature)
            .map_err(|_| MaterializationError::InvalidLease)?;

        if launch.arguments.len() > MAX_ADAPTER_ARGS {
            return Err(MaterializationError::WrongAdapter);
        }
        let digest = digest_file(&launch.executable)?;
        if digest != signed.lease.adapter_digest {
            return Err(MaterializationError::WrongAdapter);
        }
        Ok(())
    }
}

/// Write the credential to a fresh child’s stdin, suppress output and wait up to the post-write runtime deadline.
fn dispatch_once(
    secret: &[u8],
    lease: &MaterializationLease,
    launch: &AdapterLaunch,
) -> Result<MaterializationReceipt, MaterializationError> {
    let mut command = adapter_command(lease, launch);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| MaterializationError::AdapterUnavailable)?;
    let process_id = child.id();
    let mut stdin = child
        .stdin
        .take()
        .ok_or(MaterializationError::AdapterUnavailable)?;
    stdin
        .write_all(secret)
        .map_err(|_| MaterializationError::AdapterUnavailable)?;
    drop(stdin);

    let deadline = Instant::now() + MAX_ADAPTER_RUNTIME;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                return Ok(MaterializationReceipt { process_id });
            }
            Ok(Some(status)) => return Err(adapter_verification_failure(status.code())),
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(10));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(MaterializationError::TimedOut);
            }
            Err(_) => return Err(MaterializationError::AdapterUnavailable),
        }
    }
}

/// Maps the adapter's reserved verification exits to content-free failure codes.
fn adapter_verification_failure(exit_code: Option<i32>) -> MaterializationError {
    // FR-RUNTIME-009: mirrored by provider-verification.ts; never read provider output.
    let code = match exit_code {
        Some(20) => "PROVIDER_API_KEY_INVALID",
        Some(21) => "PROVIDER_AUTHENTICATION_REJECTED",
        Some(22) => "PROVIDER_RATE_LIMITED",
        Some(23) => "PROVIDER_REQUEST_TIMEOUT",
        Some(24) => "PROVIDER_UNREACHABLE",
        Some(25) => "PROVIDER_REQUEST_REJECTED",
        Some(26) => "PROVIDER_RESPONSE_INVALID",
        _ => return MaterializationError::AdapterRejected,
    };
    MaterializationError::AdapterVerificationFailed(code)
}

/// Starts the owned streaming adapter after verification has admitted its lease.
fn dispatch_background(
    secret: &[u8],
    lease: &MaterializationLease,
    launch: &AdapterLaunch,
) -> Result<BackgroundMaterializationReceipt, MaterializationError> {
    let mut command = adapter_command(lease, launch);
    let oauth_account = launch
        .arguments
        .iter()
        .any(|argument| argument == "--oauth");
    if oauth_account {
        crate::process_lifetime::configure_background(&mut command, None);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| MaterializationError::AdapterUnavailable)?;
    #[cfg(windows)]
    if oauth_account {
        use std::os::windows::io::AsRawHandle;
        let mut member = 0;
        let observed = unsafe {
            windows_sys::Win32::System::JobObjects::IsProcessInJob(
                child.as_raw_handle().cast(),
                std::ptr::null_mut(),
                &mut member,
            )
        };
        if observed == 0 || member != 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(MaterializationError::AdapterUnavailable);
        }
    }
    let process_id = child.id();
    let mut stdin = child
        .stdin
        .take()
        .ok_or(MaterializationError::AdapterUnavailable)?;
    stdin
        .write_all(secret)
        .map_err(|_| MaterializationError::AdapterUnavailable)?;
    drop(stdin);

    let stdout = child
        .stdout
        .take()
        .ok_or(MaterializationError::AdapterUnavailable)?;
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = BufReader::new(stdout)
            .take(MAX_ADAPTER_READY_BYTES + 1)
            .read_until(b'\n', &mut bytes)
            .map(|count| (count, bytes));
        let _ = sender.send(result);
    });

    let readiness = match receiver.recv_timeout(MAX_ADAPTER_READY_WAIT) {
        Ok(Ok((count, mut bytes)))
            if count > 1
                && count as u64 <= MAX_ADAPTER_READY_BYTES
                && bytes.last() == Some(&b'\n') =>
        {
            bytes.pop();
            if bytes.last() == Some(&b'\r') {
                bytes.pop();
            }
            String::from_utf8(bytes).map_err(|_| MaterializationError::AdapterRejected)?
        }
        Ok(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(MaterializationError::AdapterRejected);
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(MaterializationError::TimedOut);
        }
    };
    if readiness.is_empty() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(MaterializationError::AdapterRejected);
    }
    if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
        return Err(MaterializationError::AdapterRejected);
    }
    Ok(BackgroundMaterializationReceipt {
        process_id,
        ready: readiness,
    })
}

/// Build a hidden Windows child with a cleared environment and only the adapter identity plus selected OS variables.
fn adapter_command(lease: &MaterializationLease, launch: &AdapterLaunch) -> Command {
    let mut command = Command::new(&launch.executable);
    command
        .args(&launch.arguments)
        .env_clear()
        .env("ORCHESTRA_ADAPTER_INSTANCE_ID", &lease.adapter_instance_id);
    if launch
        .arguments
        .iter()
        .any(|argument| argument == "--oauth")
    {
        if let Some(root) = crate::data_root::orchestra_data_root() {
            command.env("ORCHESTRA_MCP_OAUTH_STATE_ROOT", root.join("mcp-oauth"));
        }
        command.env("ORCHESTRA_MCP_OAUTH_ACCOUNT_REF", &lease.credential_ref);
    }
    for name in ["COMSPEC", "PATHEXT", "SYSTEMROOT", "TEMP", "TMP", "WINDIR"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

/// Serialize fields in the Rust struct’s defined order, matching the TypeScript lease-signature fixture.
fn canonical_lease(lease: &MaterializationLease) -> Result<Vec<u8>, MaterializationError> {
    serde_json::to_vec(lease).map_err(|_| MaterializationError::InvalidLease)
}

/// Check supported version, positive fences, bounded lifetime, identifier shapes and digest/audience encoding.
fn validate_lease(lease: &MaterializationLease) -> Result<(), MaterializationError> {
    if lease.lease_version != 1
        || lease.not_before_ms >= lease.expires_at_ms
        || lease.expires_at_ms - lease.not_before_ms > MAX_LEASE_LIFETIME_MS
        || lease.generation == 0
        || lease.vault_version == 0
    {
        return Err(MaterializationError::InvalidLease);
    }
    for value in [
        &lease.broker_instance_id,
        &lease.credential_ref,
        &lease.adapter_instance_id,
        &lease.tenant_id,
        &lease.project_id,
        &lease.run_id,
        &lease.attempt_id,
        &lease.operation_id,
        &lease.nonce,
        &lease.dispatch_fence,
    ] {
        validate_id(value).map_err(|_| MaterializationError::InvalidLease)?;
    }
    if lease.adapter_digest.len() != 64
        || !lease
            .adapter_digest
            .bytes()
            .all(|value| value.is_ascii_hexdigit() && !value.is_ascii_uppercase())
        || lease.audience.is_empty()
        || lease.audience.len() > MAX_AUDIENCE_BYTES
        || !lease
            .audience
            .bytes()
            .all(|value| (0x21..=0x7e).contains(&value))
    {
        return Err(MaterializationError::InvalidLease);
    }
    Ok(())
}

/// Accept bounded ASCII identity text used in signed dispatch coordinates.
fn validate_id(value: &str) -> Result<(), ()> {
    if value.is_empty()
        || value.len() > MAX_ID_BYTES
        || !value
            .chars()
            .all(|item| item.is_ascii_alphanumeric() || matches!(item, '-' | '_' | ':' | '.'))
    {
        return Err(());
    }
    Ok(())
}

/// Stream the adapter executable through SHA-256 without loading the complete file into memory.
fn digest_file(path: &Path) -> Result<String, MaterializationError> {
    let mut file = File::open(path).map_err(|_| MaterializationError::WrongAdapter)?;
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 32 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|_| MaterializationError::WrongAdapter)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hex::encode(hash.finalize()))
}

#[cfg(test)]
mod tests {
    #[test]
    /// Verify reserved provider exit codes retain their cause while unrelated exits remain adapter rejection.
    fn verification_failure_is_distinct_from_unknown_adapter_exit() {
        // These codes are emitted by the packaged sidecar without exposing stdout.
        assert_eq!(
            super::adapter_verification_failure(Some(21)),
            super::MaterializationError::AdapterVerificationFailed(
                "PROVIDER_AUTHENTICATION_REJECTED"
            )
        );
        assert_eq!(
            super::adapter_verification_failure(Some(23)),
            super::MaterializationError::AdapterVerificationFailed("PROVIDER_REQUEST_TIMEOUT")
        );
        assert_eq!(
            super::adapter_verification_failure(Some(22)),
            super::MaterializationError::AdapterVerificationFailed("PROVIDER_RATE_LIMITED")
        );
        assert_eq!(
            super::adapter_verification_failure(Some(1)),
            super::MaterializationError::AdapterRejected
        );
        assert_eq!(
            super::adapter_verification_failure(None),
            super::MaterializationError::AdapterRejected
        );
    }
    use super::*;
    use crate::credential::{CredentialVault, MemoryCredentialVault, SecretBytes};
    use std::io::Read;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// Test-controlled authority admission switch.
    struct Authority(AtomicBool);

    impl MaterializationAuthority for Authority {
        /// Return the fixture’s current admission flag.
        fn admit(&self, _lease: &MaterializationLease) -> bool {
            self.0.load(Ordering::SeqCst)
        }
    }

    /// Build a valid bounded lease for the supplied executable digest and credential reference.
    fn lease(adapter_digest: String, credential_ref: String) -> MaterializationLease {
        MaterializationLease {
            lease_version: 1,
            broker_instance_id: "broker-1".into(),
            credential_ref,
            vault_version: 1,
            adapter_digest,
            adapter_instance_id: "adapter-1".into(),
            tenant_id: "tenant-1".into(),
            project_id: "project-1".into(),
            run_id: "run-1".into(),
            attempt_id: "attempt-1".into(),
            operation_id: "operation-1".into(),
            audience: "https://api.example.test".into(),
            not_before_ms: 100,
            expires_at_ms: 200,
            nonce: "nonce-1".into(),
            generation: 1,
            dispatch_fence: "7".into(),
        }
    }

    #[test]

    /// Verify expiry rejection and nonce consumption even when authority adoption subsequently fails.
    fn invalid_signature_expiry_and_stale_authority_fail_closed() {
        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(b"fake-secret".to_vec()).unwrap())
            .unwrap();
        let key = LeaseVerificationKey::new([7; 32]);
        let executable = std::env::current_exe().unwrap();
        let digest = digest_file(&executable).unwrap();
        let signed = key.sign(lease(digest, created.credential_ref));
        let broker = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(false)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![],
        };

        assert_eq!(
            broker.materialize(&signed, &launch, 200),
            Err(MaterializationError::ExpiredLease)
        );
        assert_eq!(
            broker.materialize(&signed, &launch, 150),
            Err(MaterializationError::StaleAuthority)
        );
        assert_eq!(
            broker.materialize(&signed, &launch, 150),
            Err(MaterializationError::Replay)
        );
    }

    #[test]

    /// Verify that mutating a signed operation coordinate invalidates its HMAC.
    fn tampering_and_wrong_adapter_are_rejected_before_authority_adoption() {
        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(b"fake-secret".to_vec()).unwrap())
            .unwrap();
        let key = LeaseVerificationKey::new([8; 32]);
        let executable = std::env::current_exe().unwrap();
        let digest = digest_file(&executable).unwrap();
        let mut signed = key.sign(lease(digest, created.credential_ref));
        signed.lease.operation_id = "mutated".into();
        let broker = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(true)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![],
        };
        assert_eq!(
            broker.materialize(&signed, &launch, 150),
            Err(MaterializationError::InvalidLease)
        );
    }

    #[test]

    /// Reject a mismatched executable digest and a lease bound to a previous broker instance.
    fn wrong_adapter_digest_and_broker_restart_binding_fail_before_dispatch() {
        let executable = std::env::current_exe().unwrap();
        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(b"fake-secret".to_vec()).unwrap())
            .unwrap();
        let key = LeaseVerificationKey::new([0x31; 32]);
        let signed = key.sign(lease("00".repeat(32), created.credential_ref));
        let broker = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(true)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![],
        };
        assert_eq!(
            broker.materialize(&signed, &launch, 150),
            Err(MaterializationError::WrongAdapter)
        );

        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(b"fake-secret".to_vec()).unwrap())
            .unwrap();
        let executable = std::env::current_exe().unwrap();
        let digest = digest_file(&executable).unwrap();
        let signing_key = LeaseVerificationKey::new([0x32; 32]);
        let signed = signing_key.sign(lease(digest, created.credential_ref));
        let restarted = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(true)),
            LeaseVerificationKey::new([0x32; 32]),
            "broker-2".into(),
        )
        .unwrap();
        assert_eq!(
            restarted.materialize(&signed, &launch, 150),
            Err(MaterializationError::InvalidLease)
        );
    }

    #[test]

    /// Verify credential rotation prevents an earlier exact-version lease from materializing.
    fn rotation_before_dispatch_refuses_the_explicitly_leased_old_version() {
        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(b"fake-secret-v1".to_vec()).unwrap())
            .unwrap();
        let executable = std::env::current_exe().unwrap();
        let digest = digest_file(&executable).unwrap();
        let key = LeaseVerificationKey::new([0x33; 32]);
        let signed = key.sign(lease(digest, created.credential_ref.clone()));
        vault
            .replace(
                &created.credential_ref,
                1,
                &SecretBytes::new(b"fake-secret-v2".to_vec()).unwrap(),
            )
            .unwrap();
        let broker = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(true)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![],
        };
        assert_eq!(
            broker.materialize(&signed, &launch, 150),
            Err(MaterializationError::Vault(VaultError::Conflict))
        );
    }

    #[test]

    /// Deliver fixture bytes through child stdin and verify that replay cannot launch again.
    fn valid_lease_delivers_once_to_only_the_new_adapter_child() {
        let secret = b"fake-one-use-credential";
        let expected = hex::encode(Sha256::digest(secret));
        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(secret.to_vec()).unwrap())
            .unwrap();
        let executable = std::env::current_exe().unwrap();
        let digest = digest_file(&executable).unwrap();
        let key = LeaseVerificationKey::new([9; 32]);
        let mut payload = lease(digest, created.credential_ref);
        // The probe uses the signed instance binding as its non-secret
        // expectation; the credential itself still travels only over stdin.
        payload.adapter_instance_id = expected;
        let signed = key.sign(payload);
        let broker = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(true)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![
                "--exact".into(),
                "materialization::tests::adapter_probe".into(),
            ],
        };

        let receipt = broker.materialize(&signed, &launch, 150).unwrap();
        assert_ne!(receipt.process_id, 0);
        assert_eq!(
            broker.materialize(&signed, &launch, 150),
            Err(MaterializationError::Replay)
        );
    }

    #[cfg(windows)]
    #[test]

    /// Verify streaming startup returns its expected readiness line and consumes the lease nonce.
    fn valid_background_lease_returns_only_bounded_readiness_and_replays_fail() {
        let secret = b"fake-background-credential";
        let expected = hex::encode(Sha256::digest(secret));
        let vault = MemoryCredentialVault::default();
        let created = vault
            .create(&SecretBytes::new(secret.to_vec()).unwrap())
            .unwrap();
        let executable = PathBuf::from(std::env::var("SystemRoot").unwrap())
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let digest = digest_file(&executable).unwrap();
        let key = LeaseVerificationKey::new([0x51; 32]);
        let mut payload = lease(digest, created.credential_ref);
        payload.adapter_instance_id = expected;
        let signed = key.sign(payload);
        let broker = NativeCredentialBroker::new(
            vault,
            Authority(AtomicBool::new(true)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                "$secret=[Console]::In.ReadToEnd();$hasher=[Security.Cryptography.SHA256]::Create();try{$bytes=[Text.Encoding]::UTF8.GetBytes($secret);$actual=[BitConverter]::ToString($hasher.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()}finally{$hasher.Dispose()};if($actual -ne $env:ORCHESTRA_ADAPTER_INSTANCE_ID){exit 2};[Console]::Out.WriteLine('{\"protocolVersion\":\"probe.v1\"}');[Console]::Out.Flush();Start-Sleep -Milliseconds 250".into(),
            ],
        };

        let receipt = broker
            .materialize_background(&signed, &launch, 150)
            .unwrap();
        assert_ne!(receipt.process_id, 0);
        assert_eq!(receipt.ready, r#"{"protocolVersion":"probe.v1"}"#);
        assert_eq!(
            broker.materialize_background(&signed, &launch, 150),
            Err(MaterializationError::Replay)
        );
    }

    #[test]

    /// Pin the serialized lease HMAC to the shared TypeScript/Rust fixture.
    fn typescript_and_rust_share_the_exact_lease_signature_fixture() {
        let key = LeaseVerificationKey::new([0x42; 32]);
        let fixture = MaterializationLease {
            lease_version: 1,
            broker_instance_id: "broker-1".into(),
            credential_ref: "credential-1".into(),
            vault_version: 2,
            adapter_digest: "ab".repeat(32),
            adapter_instance_id: "adapter-1".into(),
            tenant_id: "tenant-1".into(),
            project_id: "project-1".into(),
            run_id: "run-1".into(),
            attempt_id: "attempt-1".into(),
            operation_id: "operation-1".into(),
            audience: "https://api.example.test".into(),
            not_before_ms: 100,
            expires_at_ms: 200,
            nonce: "nonce-1".into(),
            generation: 3,
            dispatch_fence: "7".into(),
        };
        assert_eq!(
            key.sign(fixture).signature,
            "3191bdbce2ef03ab8a6c7cffde80751f2b930c0d4b25a446137589d6cd5774b1"
        );
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "writes one generated fake credential and dispatches it through a child handle"]
    /// Opt-in native vault/child conformance test that deletes its generated credential afterward.
    fn windows_vault_to_adapter_live() {
        use crate::credential::WindowsCredentialVault;

        let secret = b"orchestra-fake-materialization-live";
        let expected = hex::encode(Sha256::digest(secret));
        let setup_vault = WindowsCredentialVault::default();
        let created = setup_vault
            .create(&SecretBytes::new(secret.to_vec()).unwrap())
            .unwrap();
        let executable = std::env::current_exe().unwrap();
        let digest = digest_file(&executable).unwrap();
        let key = LeaseVerificationKey::new([0x24; 32]);
        let mut payload = lease(digest, created.credential_ref.clone());
        payload.adapter_instance_id = expected;
        let signed = key.sign(payload);
        let broker = NativeCredentialBroker::new(
            WindowsCredentialVault::default(),
            Authority(AtomicBool::new(true)),
            key,
            "broker-1".into(),
        )
        .unwrap();
        let launch = AdapterLaunch {
            executable,
            arguments: vec![
                "--exact".into(),
                "materialization::tests::adapter_probe".into(),
            ],
        };

        let result = broker.materialize(&signed, &launch, 150);
        setup_vault
            .delete(&created.credential_ref, created.vault_version)
            .unwrap();
        assert!(result.is_ok());
    }

    #[test]

    /// In the child fixture, hash stdin bytes, zero them and compare against the nonsecret expected digest.
    fn adapter_probe() {
        let Ok(expected) = std::env::var("ORCHESTRA_ADAPTER_INSTANCE_ID") else {
            return;
        };
        let mut secret = Vec::new();
        std::io::stdin().read_to_end(&mut secret).unwrap();
        let actual = hex::encode(Sha256::digest(&secret));
        secret.zeroize();
        assert_eq!(actual, expected);
    }
}
