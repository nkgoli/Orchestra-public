//! ADR-025 — release manifest verification, channel trust, anti-rollback and anti-freeze.
//!
//! This module owns the decision "may this release be installed at all". It is deliberately
//! separate from the ADR-021 §7 upgrade orchestration, which decides how an accepted
//! release is applied.
//!
//! The platform-neutral policy exposes cryptographic ports; the Windows release build
//! supplies their concrete pinned-root and Authenticode implementations. There is no
//! permissive default: a missing verifier fails closed, because an unavailable security
//! check must never read as satisfied.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Release channels are distinct trust domains (§3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Dev,
    Canary,
    Stable,
}

impl Channel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::Canary => "canary",
            Self::Stable => "stable",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestArtifact {
    pub role: String,
    pub platform: String,
    pub size: u64,
    /// Lowercase hex SHA-256.
    pub digest: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub manifest_version: u64,
    pub release_version: String,
    pub channel: Channel,
    /// Strictly monotonic across releases on a channel (§4).
    pub release_ordinal: u64,
    /// Exact reviewed source commit recorded by release provenance (P10-02).
    pub source_commit: String,
    pub artifacts: Vec<ManifestArtifact>,
    pub schema_baseline: String,
    /// Ordered forward migrations carried by this exact release.
    pub migration_ids: Vec<String>,
    /// Oldest release this one may upgrade from.
    pub min_upgrade_from_ordinal: u64,
    pub rollback_eligible_ordinals: Vec<u64>,
    /// Prior release ordinals revoked by this authenticated manifest.
    pub revoked_ordinals: Vec<u64>,
    /// Epoch seconds.
    pub issued_at: i64,
    /// Epoch seconds; past this the manifest is no longer accepted as current.
    pub expires_at: i64,
}

/// Durable per-installation trust state (§4).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationTrustState {
    pub channel: Channel,
    /// Highest ordinal ever accepted. Never decreases.
    pub highest_accepted_ordinal: u64,
    /// Exact signed manifest accepted at the highest ordinal. Prevents ordinal reuse with
    /// different bytes after descriptor loss, restore, or reinstall.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_accepted_manifest_sha256: Option<String>,
    /// Trusted-time floor in epoch seconds. Never decreases.
    pub trusted_time_floor: i64,
    /// Ordinals whose revocation has been authenticated and persisted.
    pub revoked_ordinals: Vec<u64>,
}

/// Separately signed ADR-025 section 4 authorization for recovering from an accidentally
/// advanced trusted-time floor. It cannot name arbitrary time: the only permitted reset
/// point is the exact higher manifest's already authenticated issue time.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimeRecoveryStatement {
    pub statement_version: u64,
    pub channel: Channel,
    pub release_ordinal: u64,
    pub manifest_sha256: String,
    pub recovered_trusted_time: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerificationError {
    /// No signature verifier was supplied; the check is unimplemented, so it fails closed.
    VerifierUnavailable,
    Malformed,
    UntrustedSignature,
    /// Signature valid, but not the publisher identity expected for this channel.
    UnexpectedPublisher,
    /// Signature valid, but produced by the key role for a different channel.
    UnexpectedSignerRole,
    /// Signed release metadata does not name the executing packaged application version.
    ReleaseVersionMismatch,
    ChannelMismatch,
    /// Valid but older than the highest ordinal ever accepted (replay).
    RollbackRefused,
    /// A different authentic manifest attempted to reuse the accepted ordinal.
    ReleaseOrdinalConflict,
    /// Older than this release's declared minimum upgrade floor.
    UpgradeFloorRefused,
    /// Manifest is past its freshness window (freeze).
    ManifestExpired,
    /// This release has been revoked.
    ReleaseRevoked,
    ArtifactMissing,
    ArtifactDigestMismatch,
    /// The artifact is built for another platform than this host.
    ArtifactPlatformMismatch,
    /// Byte length differs from what the manifest declares.
    ArtifactSizeMismatch,
    /// Platform-native signature (Authenticode) failed.
    NativeSignatureInvalid,
    /// A recovery object was supplied without its separate signature verifier.
    TimeRecoveryVerifierUnavailable,
    /// The recovery object's detached signature or signing role was not trusted.
    TimeRecoveryUntrustedSignature,
    TimeRecoveryMalformed,
    /// The recovery object did not bind the exact higher-ordinal manifest.
    TimeRecoveryBindingMismatch,
}

impl VerificationError {
    /// Stable, non-disclosing codes.
    pub fn code(&self) -> &'static str {
        match self {
            Self::VerifierUnavailable => "RELEASE_VERIFIER_UNAVAILABLE",
            Self::Malformed => "RELEASE_MANIFEST_MALFORMED",
            Self::UntrustedSignature => "RELEASE_UNTRUSTED_SIGNATURE",
            Self::UnexpectedPublisher => "RELEASE_UNEXPECTED_PUBLISHER",
            Self::UnexpectedSignerRole => "RELEASE_UNEXPECTED_SIGNER_ROLE",
            Self::ReleaseVersionMismatch => "RELEASE_VERSION_MISMATCH",
            Self::ChannelMismatch => "RELEASE_CHANNEL_MISMATCH",
            Self::RollbackRefused => "RELEASE_ROLLBACK_REFUSED",
            Self::ReleaseOrdinalConflict => "RELEASE_ORDINAL_CONFLICT",
            Self::UpgradeFloorRefused => "RELEASE_UPGRADE_FLOOR_REFUSED",
            Self::ManifestExpired => "RELEASE_MANIFEST_EXPIRED",
            Self::ReleaseRevoked => "RELEASE_REVOKED",
            Self::ArtifactMissing => "RELEASE_ARTIFACT_MISSING",
            Self::ArtifactDigestMismatch => "RELEASE_ARTIFACT_DIGEST_MISMATCH",
            Self::ArtifactPlatformMismatch => "RELEASE_ARTIFACT_PLATFORM_MISMATCH",
            Self::ArtifactSizeMismatch => "RELEASE_ARTIFACT_SIZE_MISMATCH",
            Self::NativeSignatureInvalid => "RELEASE_NATIVE_SIGNATURE_INVALID",
            Self::TimeRecoveryVerifierUnavailable => "RELEASE_TIME_RECOVERY_VERIFIER_UNAVAILABLE",
            Self::TimeRecoveryUntrustedSignature => "RELEASE_TIME_RECOVERY_UNTRUSTED_SIGNATURE",
            Self::TimeRecoveryMalformed => "RELEASE_TIME_RECOVERY_MALFORMED",
            Self::TimeRecoveryBindingMismatch => "RELEASE_TIME_RECOVERY_BINDING_MISMATCH",
        }
    }
}

/// Outcome of verifying the manifest signature against the pinned release root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignatureOutcome {
    /// Chains to the pinned root; carries the publisher identity it was signed under.
    Trusted {
        publisher: String,
        signing_channel: Channel,
    },
    Untrusted,
}

/// Port for the manifest signature check (§2 step 1–2).
///
/// The concrete implementation lands with P0-22. No blanket implementation is provided,
/// so an installation without a verifier cannot accept a release.
pub trait ManifestSignatureVerifier {
    fn verify(&self, manifest_bytes: &[u8], signature: &[u8]) -> SignatureOutcome;
    /// The publisher identity expected for a channel (§2 step 2).
    fn expected_publisher(&self, channel: Channel) -> &str;
}

/// A separate signing role for trusted-time recovery statements. Concrete release builds
/// pin this role independently from the ordinary channel signing leaf.
pub trait TimeRecoverySignatureVerifier {
    fn verify(&self, statement_bytes: &[u8], signature: &[u8]) -> SignatureOutcome;

    fn expected_publisher(&self, channel: Channel) -> &str;
}

pub struct SignedTimeRecovery<'a> {
    pub statement_bytes: &'a [u8],
    pub signature: &'a [u8],
    pub signature_verifier: Option<&'a dyn TimeRecoverySignatureVerifier>,
}

/// Port for the platform-native signature check (§2 step 6), e.g. Authenticode.
pub trait NativeSignatureVerifier {
    fn verify_artifact(&self, role: &str, digest: &str) -> bool;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRelease {
    pub release_version: String,
    pub release_ordinal: u64,
    pub channel: Channel,
    pub schema_baseline: String,
    /// The trust state to persist after a successful verification.
    pub next_state: InstallationTrustState,
    /// Private authority bit: only exact, separately signed time-recovery verification
    /// can authorize the persistence layer to lower an existing floor.
    trusted_time_recovered: bool,
}

impl VerifiedRelease {
    pub(crate) fn trusted_time_recovered(&self) -> bool {
        self.trusted_time_recovered
    }
}

/// Compute the durable trusted-time floor (§4, as clarified by peer review).
///
/// The floor is the greatest of the local wall clock, the highest reading used in any prior
/// successful verification, and the issue time of the latest authenticated manifest. It
/// never decreases, so winding the system clock back cannot revive an expired manifest,
/// while winding it forward causes conservative staleness rather than acceptance.
pub fn trusted_time_floor(
    local_wall_clock: i64,
    previous_floor: i64,
    latest_authenticated_issue_time: i64,
) -> i64 {
    local_wall_clock
        .max(previous_floor)
        .max(latest_authenticated_issue_time)
}

/// An artifact as measured on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeasuredArtifact {
    pub digest: String,
    pub size: u64,
}

/// Artifacts as measured on disk, keyed by role.
pub type MeasuredArtifacts = BTreeMap<String, MeasuredArtifact>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VerificationPurpose {
    AcceptNewRelease,
    ReverifyInstalledCurrent,
}

fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => true,
            b'.' | b'_' | b':' | b'-' => index > 0,
            _ => false,
        })
}

fn is_lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn validate_manifest(manifest: &ReleaseManifest) -> Result<(), VerificationError> {
    if manifest.manifest_version != 1
        || !is_token(&manifest.release_version)
        || !is_lower_hex(&manifest.source_commit, 40)
        || !is_token(&manifest.schema_baseline)
        || manifest.artifacts.is_empty()
        || manifest.artifacts.len() > 256
        || manifest.migration_ids.len() > 1_024
        || manifest.revoked_ordinals.len() > 256
        || manifest.min_upgrade_from_ordinal > manifest.release_ordinal
        || manifest.issued_at < 0
        || manifest.expires_at <= manifest.issued_at
    {
        return Err(VerificationError::Malformed);
    }

    let mut roles = BTreeSet::new();
    for artifact in &manifest.artifacts {
        if !is_token(&artifact.role)
            || !roles.insert(artifact.role.as_str())
            || !is_token(&artifact.platform)
            || artifact.size == 0
            || !is_lower_hex(&artifact.digest, 64)
        {
            return Err(VerificationError::Malformed);
        }
    }

    let mut migrations = BTreeSet::new();
    if manifest
        .migration_ids
        .iter()
        .any(|id| !is_token(id) || !migrations.insert(id.as_str()))
    {
        return Err(VerificationError::Malformed);
    }

    let mut revoked_ordinals = BTreeSet::new();
    if manifest.revoked_ordinals.iter().any(|ordinal| {
        *ordinal == 0 || *ordinal >= manifest.release_ordinal || !revoked_ordinals.insert(*ordinal)
    }) {
        return Err(VerificationError::Malformed);
    }
    let mut rollback_ordinals = BTreeSet::new();
    if manifest
        .rollback_eligible_ordinals
        .iter()
        .any(|ordinal| *ordinal >= manifest.release_ordinal || !rollback_ordinals.insert(*ordinal))
    {
        return Err(VerificationError::Malformed);
    }
    if manifest
        .revoked_ordinals
        .iter()
        .any(|ordinal| rollback_ordinals.contains(ordinal))
    {
        return Err(VerificationError::Malformed);
    }

    Ok(())
}

/// Verify a manifest in the fixed order of §2, stopping at the first failure.
#[allow(clippy::too_many_arguments)]
pub fn verify_release(
    manifest_bytes: &[u8],
    signature: &[u8],
    state: &InstallationTrustState,
    local_wall_clock: i64,
    host_platform: &str,
    measured: &MeasuredArtifacts,
    signature_verifier: Option<&dyn ManifestSignatureVerifier>,
    native_verifier: Option<&dyn NativeSignatureVerifier>,
) -> Result<VerifiedRelease, VerificationError> {
    verify_release_for_purpose(
        manifest_bytes,
        signature,
        state,
        local_wall_clock,
        host_platform,
        measured,
        signature_verifier,
        native_verifier,
        VerificationPurpose::AcceptNewRelease,
        None,
    )
}

/// Verify a new release with the exceptional, separately signed authority needed to
/// recover from an accidentally advanced trusted-time floor.
#[allow(clippy::too_many_arguments)]
pub fn verify_release_with_time_recovery(
    manifest_bytes: &[u8],
    signature: &[u8],
    state: &InstallationTrustState,
    local_wall_clock: i64,
    host_platform: &str,
    measured: &MeasuredArtifacts,
    signature_verifier: Option<&dyn ManifestSignatureVerifier>,
    native_verifier: Option<&dyn NativeSignatureVerifier>,
    time_recovery: SignedTimeRecovery<'_>,
) -> Result<VerifiedRelease, VerificationError> {
    verify_release_for_purpose(
        manifest_bytes,
        signature,
        state,
        local_wall_clock,
        host_platform,
        measured,
        signature_verifier,
        native_verifier,
        VerificationPurpose::AcceptNewRelease,
        Some(time_recovery),
    )
}

/// Re-verify the already accepted current release before local execution. Freshness is
/// deliberately not re-applied: ADR-025 makes staleness visible and non-blocking. The
/// manifest must match the durable highest accepted ordinal exactly, while every
/// cryptographic, channel, revocation, digest, size, and platform check remains active.
#[allow(clippy::too_many_arguments)]
pub fn verify_installed_release(
    manifest_bytes: &[u8],
    signature: &[u8],
    state: &InstallationTrustState,
    local_wall_clock: i64,
    host_platform: &str,
    measured: &MeasuredArtifacts,
    signature_verifier: Option<&dyn ManifestSignatureVerifier>,
    native_verifier: Option<&dyn NativeSignatureVerifier>,
) -> Result<VerifiedRelease, VerificationError> {
    verify_release_for_purpose(
        manifest_bytes,
        signature,
        state,
        local_wall_clock,
        host_platform,
        measured,
        signature_verifier,
        native_verifier,
        VerificationPurpose::ReverifyInstalledCurrent,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn verify_release_for_purpose(
    manifest_bytes: &[u8],
    signature: &[u8],
    state: &InstallationTrustState,
    local_wall_clock: i64,
    host_platform: &str,
    measured: &MeasuredArtifacts,
    signature_verifier: Option<&dyn ManifestSignatureVerifier>,
    native_verifier: Option<&dyn NativeSignatureVerifier>,
    purpose: VerificationPurpose,
    mut time_recovery: Option<SignedTimeRecovery<'_>>,
) -> Result<VerifiedRelease, VerificationError> {
    // A missing primitive is a refusal, never a pass.
    let signature_verifier = signature_verifier.ok_or(VerificationError::VerifierUnavailable)?;
    let native_verifier = native_verifier.ok_or(VerificationError::VerifierUnavailable)?;

    // Step 1 — signature chains to the pinned release root.
    let (publisher, signing_channel) = match signature_verifier.verify(manifest_bytes, signature) {
        SignatureOutcome::Trusted {
            publisher,
            signing_channel,
        } => (publisher, signing_channel),
        SignatureOutcome::Untrusted => return Err(VerificationError::UntrustedSignature),
    };

    // Parse only after the signature is trusted, so unsigned bytes never drive logic.
    let manifest: ReleaseManifest =
        serde_json::from_slice(manifest_bytes).map_err(|_| VerificationError::Malformed)?;
    validate_manifest(&manifest)?;
    let manifest_sha256 = hex::encode(Sha256::digest(manifest_bytes));

    // Step 2 — the publisher is the one expected for the declared channel.
    if signing_channel != manifest.channel {
        return Err(VerificationError::UnexpectedSignerRole);
    }
    if publisher != signature_verifier.expected_publisher(manifest.channel) {
        return Err(VerificationError::UnexpectedPublisher);
    }

    // Step 3 — channel binding. No server response can move a stable installation.
    if manifest.channel != state.channel {
        return Err(VerificationError::ChannelMismatch);
    }

    // Step 4 — anti-rollback, upgrade floor, revocation, and anti-freeze.
    if state.revoked_ordinals.contains(&manifest.release_ordinal) {
        // Revocation is enforced from persisted authenticated metadata, so it still holds
        // offline.
        return Err(VerificationError::ReleaseRevoked);
    }
    let mut recovered_time_floor = None;
    match purpose {
        VerificationPurpose::AcceptNewRelease => {
            if manifest.release_ordinal < state.highest_accepted_ordinal {
                return Err(VerificationError::RollbackRefused);
            }
            if manifest.release_ordinal == state.highest_accepted_ordinal
                && state.highest_accepted_manifest_sha256.as_deref()
                    != Some(manifest_sha256.as_str())
            {
                return Err(VerificationError::ReleaseOrdinalConflict);
            }
            if state.highest_accepted_ordinal < manifest.min_upgrade_from_ordinal {
                return Err(VerificationError::UpgradeFloorRefused);
            }
            let floor = trusted_time_floor(local_wall_clock, state.trusted_time_floor, 0);
            if manifest.expires_at <= floor {
                recovered_time_floor = Some(verify_time_recovery(
                    time_recovery
                        .take()
                        .ok_or(VerificationError::ManifestExpired)?,
                    &manifest,
                    &manifest_sha256,
                    state,
                )?);
            }
        }
        VerificationPurpose::ReverifyInstalledCurrent => {
            if manifest.release_ordinal != state.highest_accepted_ordinal {
                return Err(VerificationError::RollbackRefused);
            }
            if state.highest_accepted_manifest_sha256.as_deref() != Some(manifest_sha256.as_str()) {
                return Err(VerificationError::ReleaseOrdinalConflict);
            }
        }
    }

    // Step 5 — every artifact matches the manifest in platform, size, and digest.
    for artifact in &manifest.artifacts {
        // An artifact built for another platform belongs to a different release build;
        // accepting it is the cross-platform form of mix-and-match (§1).
        if artifact.platform != host_platform {
            return Err(VerificationError::ArtifactPlatformMismatch);
        }
        let Some(measured_artifact) = measured.get(&artifact.role) else {
            return Err(VerificationError::ArtifactMissing);
        };
        if measured_artifact.size != artifact.size {
            return Err(VerificationError::ArtifactSizeMismatch);
        }
        if !measured_artifact
            .digest
            .eq_ignore_ascii_case(&artifact.digest)
        {
            return Err(VerificationError::ArtifactDigestMismatch);
        }
    }

    // An artifact present on disk but absent from the manifest is not part of this
    // release; accepting it would permit mix-and-match across releases (§1).
    for role in measured.keys() {
        if !manifest.artifacts.iter().any(|a| &a.role == role) {
            return Err(VerificationError::ArtifactMissing);
        }
    }

    // Step 6 — platform-native signatures are additionally required.
    for artifact in &manifest.artifacts {
        if !native_verifier.verify_artifact(&artifact.role, &artifact.digest) {
            return Err(VerificationError::NativeSignatureInvalid);
        }
    }

    let next_floor = match purpose {
        VerificationPurpose::AcceptNewRelease => recovered_time_floor.unwrap_or_else(|| {
            trusted_time_floor(
                local_wall_clock,
                state.trusted_time_floor,
                manifest.issued_at,
            )
        }),
        VerificationPurpose::ReverifyInstalledCurrent => state.trusted_time_floor,
    };

    let mut revoked_ordinals = state.revoked_ordinals.clone();
    revoked_ordinals.extend_from_slice(&manifest.revoked_ordinals);
    revoked_ordinals.sort_unstable();
    revoked_ordinals.dedup();
    if revoked_ordinals.len() > 256 {
        return Err(VerificationError::Malformed);
    }

    Ok(VerifiedRelease {
        release_version: manifest.release_version.clone(),
        release_ordinal: manifest.release_ordinal,
        channel: manifest.channel,
        schema_baseline: manifest.schema_baseline.clone(),
        next_state: InstallationTrustState {
            channel: state.channel,
            highest_accepted_ordinal: state.highest_accepted_ordinal.max(manifest.release_ordinal),
            highest_accepted_manifest_sha256: Some(manifest_sha256),
            trusted_time_floor: next_floor,
            revoked_ordinals,
        },
        trusted_time_recovered: recovered_time_floor.is_some(),
    })
}

fn verify_time_recovery(
    recovery: SignedTimeRecovery<'_>,
    manifest: &ReleaseManifest,
    manifest_sha256: &str,
    state: &InstallationTrustState,
) -> Result<i64, VerificationError> {
    let verifier = recovery
        .signature_verifier
        .ok_or(VerificationError::TimeRecoveryVerifierUnavailable)?;
    let (publisher, signing_channel) =
        match verifier.verify(recovery.statement_bytes, recovery.signature) {
            SignatureOutcome::Trusted {
                publisher,
                signing_channel,
            } => (publisher, signing_channel),
            SignatureOutcome::Untrusted => {
                return Err(VerificationError::TimeRecoveryUntrustedSignature);
            }
        };
    let statement: TimeRecoveryStatement = serde_json::from_slice(recovery.statement_bytes)
        .map_err(|_| VerificationError::TimeRecoveryMalformed)?;
    if statement.statement_version != 1
        || !is_lower_hex(&statement.manifest_sha256, 64)
        || statement.recovered_trusted_time < 0
    {
        return Err(VerificationError::TimeRecoveryMalformed);
    }
    if signing_channel != manifest.channel
        || publisher != verifier.expected_publisher(manifest.channel)
    {
        return Err(VerificationError::TimeRecoveryUntrustedSignature);
    }
    if manifest.release_ordinal <= state.highest_accepted_ordinal
        || statement.channel != manifest.channel
        || statement.release_ordinal != manifest.release_ordinal
        || statement.manifest_sha256 != manifest_sha256
        || statement.recovered_trusted_time != manifest.issued_at
        || statement.recovered_trusted_time >= manifest.expires_at
    {
        return Err(VerificationError::TimeRecoveryBindingMismatch);
    }
    Ok(statement.recovered_trusted_time)
}

/// Whether a rollback to `target_ordinal` is permitted (§5).
///
/// Eligibility is declared by the *current* release's manifest. This is the trust decision
/// only; restoring a pre-upgrade backup across a committed incompatible migration is the
/// ADR-021 §7 / ADR-027 §2 operation.
pub fn rollback_is_eligible(
    current: &ReleaseManifest,
    state: &InstallationTrustState,
    target_ordinal: u64,
    target_is_retained: bool,
) -> bool {
    target_is_retained
        && current.rollback_eligible_ordinals.contains(&target_ordinal)
        && !state.revoked_ordinals.contains(&target_ordinal)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestVerifier {
        trusted: bool,
        publisher: String,
        expected: String,
        signing_channel: Channel,
    }

    impl ManifestSignatureVerifier for TestVerifier {
        fn verify(&self, _bytes: &[u8], _signature: &[u8]) -> SignatureOutcome {
            if self.trusted {
                SignatureOutcome::Trusted {
                    publisher: self.publisher.clone(),
                    signing_channel: self.signing_channel,
                }
            } else {
                SignatureOutcome::Untrusted
            }
        }

        fn expected_publisher(&self, _channel: Channel) -> &str {
            &self.expected
        }
    }

    impl TimeRecoverySignatureVerifier for TestVerifier {
        fn verify(&self, _bytes: &[u8], _signature: &[u8]) -> SignatureOutcome {
            if self.trusted {
                SignatureOutcome::Trusted {
                    publisher: self.publisher.clone(),
                    signing_channel: self.signing_channel,
                }
            } else {
                SignatureOutcome::Untrusted
            }
        }

        fn expected_publisher(&self, _channel: Channel) -> &str {
            &self.expected
        }
    }

    struct TestNative {
        valid: bool,
    }

    impl NativeSignatureVerifier for TestNative {
        fn verify_artifact(&self, _role: &str, _digest: &str) -> bool {
            self.valid
        }
    }

    fn verifier() -> TestVerifier {
        TestVerifier {
            trusted: true,
            publisher: "Orchestra".into(),
            expected: "Orchestra".into(),
            signing_channel: Channel::Stable,
        }
    }

    fn native() -> TestNative {
        TestNative { valid: true }
    }

    fn manifest_json(channel: &str, ordinal: u64, expires_at: i64) -> Vec<u8> {
        let rollback_ordinal = ordinal.saturating_sub(1);
        format!(
            r#"{{"manifestVersion":1,"releaseVersion":"1.4.0","channel":"{channel}","releaseOrdinal":{ordinal},
                 "sourceCommit":"{source}",
                 "artifacts":[{{"role":"sidecar","platform":"windows-x64","size":100,
                 "digest":"{d}"}}],
                 "schemaBaseline":"schemas-v1.0.0","migrationIds":["001-initial"],"minUpgradeFromOrdinal":0,
                 "rollbackEligibleOrdinals":[{rollback_ordinal}],"revokedOrdinals":[],
                 "issuedAt":100,"expiresAt":{expires_at}}}"#,
            source = "b".repeat(40),
            d = "a".repeat(64)
        )
        .into_bytes()
    }

    fn state() -> InstallationTrustState {
        InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 10,
            highest_accepted_manifest_sha256: Some("c".repeat(64)),
            trusted_time_floor: 500,
            revoked_ordinals: vec![],
        }
    }

    fn time_recovery_json(manifest_bytes: &[u8], channel: &str, ordinal: u64) -> Vec<u8> {
        format!(
            r#"{{"statementVersion":1,"channel":"{channel}","releaseOrdinal":{ordinal},"manifestSha256":"{digest}","recoveredTrustedTime":100}}"#,
            digest = hex::encode(Sha256::digest(manifest_bytes))
        )
        .into_bytes()
    }

    const HOST: &str = "windows-x64";

    fn measured() -> MeasuredArtifacts {
        let mut map = MeasuredArtifacts::new();
        map.insert(
            "sidecar".into(),
            MeasuredArtifact {
                digest: "a".repeat(64),
                size: 100,
            },
        );
        map
    }

    fn verify(
        bytes: &[u8],
        state: &InstallationTrustState,
        clock: i64,
        measured: &MeasuredArtifacts,
    ) -> Result<VerifiedRelease, VerificationError> {
        verify_release(
            bytes,
            b"sig",
            state,
            clock,
            HOST,
            measured,
            Some(&verifier()),
            Some(&native()),
        )
    }

    #[test]

    fn accepts_a_well_formed_current_release() {
        let result = verify(
            &manifest_json("stable", 11, 5000),
            &state(),
            900,
            &measured(),
        )
        .expect("valid release");
        assert_eq!(result.release_ordinal, 11);
        assert_eq!(result.next_state.highest_accepted_ordinal, 11);
    }

    #[test]

    fn a_missing_verifier_fails_closed_rather_than_passing() {
        let bytes = manifest_json("stable", 11, 5000);
        assert_eq!(
            verify_release(
                &bytes,
                b"s",
                &state(),
                900,
                HOST,
                &measured(),
                None,
                Some(&native())
            ),
            Err(VerificationError::VerifierUnavailable)
        );
        assert_eq!(
            verify_release(
                &bytes,
                b"s",
                &state(),
                900,
                HOST,
                &measured(),
                Some(&verifier()),
                None
            ),
            Err(VerificationError::VerifierUnavailable)
        );
    }

    #[test]

    fn an_untrusted_signature_is_refused_before_the_manifest_is_parsed() {
        let untrusted = TestVerifier {
            trusted: false,
            publisher: String::new(),
            expected: "Orchestra".into(),
            signing_channel: Channel::Stable,
        };
        // Deliberately malformed bytes: if parsing happened first this would report
        // Malformed, proving unsigned bytes drove logic.
        let result = verify_release(
            b"not json at all",
            b"sig",
            &state(),
            900,
            HOST,
            &measured(),
            Some(&untrusted),
            Some(&native()),
        );
        assert_eq!(result, Err(VerificationError::UntrustedSignature));
    }

    #[test]

    fn a_valid_signature_from_an_unexpected_publisher_is_refused() {
        let other = TestVerifier {
            trusted: true,
            publisher: "SomebodyElse".into(),
            expected: "Orchestra".into(),
            signing_channel: Channel::Stable,
        };
        let result = verify_release(
            &manifest_json("stable", 11, 5000),
            b"sig",
            &state(),
            900,
            HOST,
            &measured(),
            Some(&other),
            Some(&native()),
        );
        // Authenticode validity alone is not enough: a trusted CA vouching for someone
        // else must not install our release.
        assert_eq!(result, Err(VerificationError::UnexpectedPublisher));
    }

    #[test]

    fn a_stable_signing_role_refuses_a_canary_manifest() {
        assert_eq!(
            verify(
                &manifest_json("canary", 11, 5000),
                &state(),
                900,
                &measured()
            ),
            Err(VerificationError::UnexpectedSignerRole)
        );
    }

    #[test]

    fn a_stable_installation_refuses_an_authentic_canary_release() {
        let canary = TestVerifier {
            trusted: true,
            publisher: "Orchestra".into(),
            expected: "Orchestra".into(),
            signing_channel: Channel::Canary,
        };
        assert_eq!(
            verify_release(
                &manifest_json("canary", 11, 5000),
                b"sig",
                &state(),
                900,
                HOST,
                &measured(),
                Some(&canary),
                Some(&native()),
            ),
            Err(VerificationError::ChannelMismatch)
        );
    }

    #[test]

    fn replaying_an_older_authentic_release_is_refused() {
        // Ordinal 9 is validly signed and older than the accepted floor of 10.
        assert_eq!(
            verify(
                &manifest_json("stable", 9, 5000),
                &state(),
                900,
                &measured()
            ),
            Err(VerificationError::RollbackRefused)
        );
    }

    #[test]

    fn an_accepted_ordinal_can_only_be_reused_by_the_identical_manifest() {
        let bytes = manifest_json("stable", 11, 5000);
        let accepted = verify(&bytes, &state(), 900, &measured())
            .expect("first acceptance")
            .next_state;
        assert!(verify(&bytes, &accepted, 900, &measured()).is_ok());
        let conflicting = String::from_utf8(bytes)
            .unwrap()
            .replace(
                "\"releaseVersion\":\"1.4.0\"",
                "\"releaseVersion\":\"1.4.1\"",
            )
            .into_bytes();
        assert_eq!(
            verify(&conflicting, &accepted, 900, &measured()),
            Err(VerificationError::ReleaseOrdinalConflict)
        );
    }

    #[test]

    fn an_expired_manifest_is_not_accepted_as_current() {
        // expiresAt 800 is below the trusted floor of 900.
        assert_eq!(
            verify(
                &manifest_json("stable", 11, 800),
                &state(),
                900,
                &measured()
            ),
            Err(VerificationError::ManifestExpired)
        );
    }

    #[test]

    fn an_expired_already_accepted_release_remains_locally_runnable() {
        let mut accepted = state();
        accepted.highest_accepted_ordinal = 11;
        let bytes = manifest_json("stable", 11, 600);
        accepted.highest_accepted_manifest_sha256 = Some(hex::encode(Sha256::digest(&bytes)));
        let result = verify_installed_release(
            &bytes,
            b"sig",
            &accepted,
            900,
            HOST,
            &measured(),
            Some(&verifier()),
            Some(&native()),
        )
        .expect("staleness must not disable the installed product");
        assert_eq!(result.release_ordinal, 11);
        assert_eq!(result.next_state, accepted);
    }

    #[test]

    fn installed_reverification_requires_the_exact_durable_current_ordinal() {
        assert_eq!(
            verify_installed_release(
                &manifest_json("stable", 11, 5000),
                b"sig",
                &state(),
                900,
                HOST,
                &measured(),
                Some(&verifier()),
                Some(&native()),
            ),
            Err(VerificationError::RollbackRefused)
        );
    }

    #[test]

    fn winding_the_clock_backwards_cannot_revive_an_expired_manifest() {
        // Floor is 500 from prior verifications; the attacker sets the clock to 100.
        let mut trust = state();
        trust.trusted_time_floor = 5000;
        assert_eq!(
            verify(&manifest_json("stable", 11, 4000), &trust, 100, &measured()),
            Err(VerificationError::ManifestExpired)
        );
    }

    #[test]

    fn a_separately_signed_exact_higher_manifest_can_recover_an_advanced_time_floor() {
        let mut trust = state();
        trust.trusted_time_floor = 5_000;
        let manifest = manifest_json("stable", 11, 4_000);
        let statement = time_recovery_json(&manifest, "stable", 11);
        let verified = verify_release_with_time_recovery(
            &manifest,
            b"manifest-signature",
            &trust,
            5_000,
            HOST,
            &measured(),
            Some(&verifier()),
            Some(&native()),
            SignedTimeRecovery {
                statement_bytes: &statement,
                signature: b"recovery-signature",
                signature_verifier: Some(&verifier()),
            },
        )
        .expect("separate recovery authority");
        assert_eq!(verified.release_ordinal, 11);
        assert_eq!(verified.next_state.trusted_time_floor, 100);
    }

    #[test]

    fn time_recovery_refuses_missing_authority_and_wrong_binding_but_is_inert_when_unneeded() {
        let mut trust = state();
        trust.trusted_time_floor = 5_000;
        let manifest = manifest_json("stable", 11, 4_000);
        let statement = time_recovery_json(&manifest, "stable", 11);
        let attempt =
            |statement_bytes: &[u8],
             recovery_verifier: Option<&dyn TimeRecoverySignatureVerifier>| {
                verify_release_with_time_recovery(
                    &manifest,
                    b"manifest-signature",
                    &trust,
                    5_000,
                    HOST,
                    &measured(),
                    Some(&verifier()),
                    Some(&native()),
                    SignedTimeRecovery {
                        statement_bytes,
                        signature: b"recovery-signature",
                        signature_verifier: recovery_verifier,
                    },
                )
            };
        assert_eq!(
            attempt(&statement, None),
            Err(VerificationError::TimeRecoveryVerifierUnavailable)
        );
        let wrong_digest = String::from_utf8(statement.clone())
            .unwrap()
            .replace(&hex::encode(Sha256::digest(&manifest)), &"d".repeat(64))
            .into_bytes();
        assert_eq!(
            attempt(&wrong_digest, Some(&verifier())),
            Err(VerificationError::TimeRecoveryBindingMismatch)
        );

        let fresh_manifest = manifest_json("stable", 11, 6_000);
        let fresh_statement = time_recovery_json(&fresh_manifest, "stable", 11);
        let fresh = verify_release_with_time_recovery(
            &fresh_manifest,
            b"manifest-signature",
            &trust,
            5_000,
            HOST,
            &measured(),
            Some(&verifier()),
            Some(&native()),
            SignedTimeRecovery {
                statement_bytes: &fresh_statement,
                signature: b"recovery-signature",
                signature_verifier: Some(&verifier()),
            },
        )
        .expect("unused recovery metadata must not block an otherwise fresh release");
        assert_eq!(fresh.next_state.trusted_time_floor, 5_000);
    }

    #[test]

    fn the_trusted_time_floor_never_decreases() {
        assert_eq!(trusted_time_floor(100, 500, 300), 500);
        assert_eq!(trusted_time_floor(900, 500, 300), 900);
        assert_eq!(trusted_time_floor(100, 500, 700), 700);

        // A successful verification carries the floor forward.
        let result = verify(
            &manifest_json("stable", 11, 5000),
            &state(),
            900,
            &measured(),
        )
        .expect("valid");
        assert!(result.next_state.trusted_time_floor >= state().trusted_time_floor);
    }

    #[test]

    fn a_revoked_release_is_refused_offline_from_persisted_metadata() {
        let mut trust = state();
        trust.revoked_ordinals = vec![11];
        assert_eq!(
            verify(&manifest_json("stable", 11, 5000), &trust, 900, &measured()),
            Err(VerificationError::ReleaseRevoked)
        );
    }

    #[test]

    fn a_higher_authenticated_manifest_advances_persisted_revocations() {
        let mut trust = state();
        trust.revoked_ordinals = vec![3];
        let bytes = String::from_utf8(manifest_json("stable", 11, 5000))
            .unwrap()
            .replace("\"revokedOrdinals\":[]", "\"revokedOrdinals\":[7]")
            .into_bytes();
        let verified = verify(&bytes, &trust, 900, &measured()).expect("authenticated update");
        assert_eq!(verified.next_state.revoked_ordinals, vec![3, 7]);
    }

    #[test]

    fn an_installation_below_the_upgrade_floor_is_refused() {
        let mut trust = state();
        trust.highest_accepted_ordinal = 1;
        let bytes = format!(
            r#"{{"manifestVersion":1,"releaseVersion":"2.0.0","channel":"stable","releaseOrdinal":20,
                 "sourceCommit":"{source}",
                 "artifacts":[{{"role":"sidecar","platform":"windows-x64","size":100,
                 "digest":"{d}"}}],
                 "schemaBaseline":"schemas-v2.0.0","migrationIds":["002-upgrade"],"minUpgradeFromOrdinal":10,
                 "rollbackEligibleOrdinals":[],"revokedOrdinals":[],
                 "issuedAt":1000,"expiresAt":5000}}"#,
            source = "b".repeat(40),
            d = "a".repeat(64)
        )
        .into_bytes();
        assert_eq!(
            verify(&bytes, &trust, 900, &measured()),
            Err(VerificationError::UpgradeFloorRefused)
        );
    }

    #[test]

    fn an_artifact_digest_mismatch_is_refused() {
        let mut wrong = MeasuredArtifacts::new();
        wrong.insert(
            "sidecar".into(),
            MeasuredArtifact {
                digest: "b".repeat(64),
                size: 100,
            },
        );
        assert_eq!(
            verify(&manifest_json("stable", 11, 5000), &state(), 900, &wrong),
            Err(VerificationError::ArtifactDigestMismatch)
        );
    }

    #[test]

    fn an_artifact_absent_from_the_manifest_blocks_mix_and_match() {
        // A validly signed binary from another release, present on disk.
        let mut extra = measured();
        extra.insert(
            "smuggled".into(),
            MeasuredArtifact {
                digest: "c".repeat(64),
                size: 100,
            },
        );
        assert_eq!(
            verify(&manifest_json("stable", 11, 5000), &state(), 900, &extra),
            Err(VerificationError::ArtifactMissing)
        );
    }

    #[test]

    fn a_manifest_artifact_missing_on_disk_is_refused() {
        let empty = MeasuredArtifacts::new();
        assert_eq!(
            verify(&manifest_json("stable", 11, 5000), &state(), 900, &empty),
            Err(VerificationError::ArtifactMissing)
        );
    }

    #[test]

    fn an_artifact_built_for_another_platform_is_refused() {
        // Cross-platform mix-and-match: the artifact may be authentic and still not belong
        // on this host.
        let result = verify_release(
            &manifest_json("stable", 11, 5000),
            b"sig",
            &state(),
            900,
            "linux-x64",
            &measured(),
            Some(&verifier()),
            Some(&native()),
        );
        assert_eq!(result, Err(VerificationError::ArtifactPlatformMismatch));
    }

    #[test]

    fn a_size_that_disagrees_with_the_manifest_is_refused() {
        let mut wrong_size = MeasuredArtifacts::new();
        wrong_size.insert(
            "sidecar".into(),
            MeasuredArtifact {
                digest: "a".repeat(64),
                size: 999,
            },
        );
        assert_eq!(
            verify(
                &manifest_json("stable", 11, 5000),
                &state(),
                900,
                &wrong_size
            ),
            Err(VerificationError::ArtifactSizeMismatch)
        );
    }

    #[test]

    fn channel_names_are_stable_for_audit_records() {
        assert_eq!(Channel::Stable.as_str(), "stable");
        assert_eq!(Channel::Canary.as_str(), "canary");
        assert_eq!(Channel::Dev.as_str(), "dev");
    }

    #[test]

    fn a_failed_native_signature_is_refused_even_when_the_manifest_is_trusted() {
        let result = verify_release(
            &manifest_json("stable", 11, 5000),
            b"sig",
            &state(),
            900,
            HOST,
            &measured(),
            Some(&verifier()),
            Some(&TestNative { valid: false }),
        );
        assert_eq!(result, Err(VerificationError::NativeSignatureInvalid));
    }

    #[test]

    fn rollback_requires_both_retention_and_declared_eligibility() {
        let manifest: ReleaseManifest =
            serde_json::from_slice(&manifest_json("stable", 11, 5000)).unwrap();
        let mut trust = state();
        assert!(rollback_is_eligible(&manifest, &trust, 10, true));
        // Declared eligible but not retained.
        assert!(!rollback_is_eligible(&manifest, &trust, 10, false));
        // Retained but not declared eligible.
        assert!(!rollback_is_eligible(&manifest, &trust, 9, true));
        // A later authenticated revocation always overrides earlier rollback eligibility.
        trust.revoked_ordinals = vec![10];
        assert!(!rollback_is_eligible(&manifest, &trust, 10, true));
    }

    /// Round-trip guard: the generator in `scripts/release-manifest.mjs` and this verifier
    /// must agree on the manifest shape. The fixture is produced by that generator, so a
    /// field rename on either side fails here rather than at install time.
    #[test]

    fn a_manifest_from_the_release_generator_verifies() {
        let fixture = include_str!("../tests/fixtures/release-manifest.json");

        let parsed: ReleaseManifest =
            serde_json::from_str(fixture).expect("generator output must deserialize");
        assert_eq!(parsed.channel, Channel::Stable);
        assert_eq!(parsed.release_ordinal, 11);
        assert_eq!(parsed.min_upgrade_from_ordinal, 5);
        assert_eq!(parsed.rollback_eligible_ordinals, vec![9, 10]);
        assert_eq!(parsed.revoked_ordinals, vec![4]);
        assert!(
            parsed.expires_at > parsed.issued_at,
            "the freshness window must actually close"
        );

        let mut measured = MeasuredArtifacts::new();
        measured.insert(
            "sidecar".into(),
            MeasuredArtifact {
                digest: "a".repeat(64),
                size: 100,
            },
        );
        let state = InstallationTrustState {
            channel: Channel::Stable,
            highest_accepted_ordinal: 10,
            highest_accepted_manifest_sha256: Some("c".repeat(64)),
            trusted_time_floor: 0,
            revoked_ordinals: vec![],
        };
        let verified = verify_release(
            fixture.as_bytes(),
            b"sig",
            &state,
            parsed.issued_at,
            HOST,
            &measured,
            Some(&verifier()),
            Some(&native()),
        )
        .expect("the generator must produce a verifiable manifest");
        assert_eq!(verified.release_ordinal, 11);
        assert_eq!(verified.next_state.highest_accepted_ordinal, 11);
    }

    #[test]

    fn error_codes_are_stable_and_disclose_nothing() {
        for error in [
            VerificationError::VerifierUnavailable,
            VerificationError::Malformed,
            VerificationError::UntrustedSignature,
            VerificationError::UnexpectedPublisher,
            VerificationError::UnexpectedSignerRole,
            VerificationError::ReleaseVersionMismatch,
            VerificationError::ChannelMismatch,
            VerificationError::RollbackRefused,
            VerificationError::ReleaseOrdinalConflict,
            VerificationError::UpgradeFloorRefused,
            VerificationError::ManifestExpired,
            VerificationError::ReleaseRevoked,
            VerificationError::ArtifactMissing,
            VerificationError::ArtifactDigestMismatch,
            VerificationError::ArtifactPlatformMismatch,
            VerificationError::ArtifactSizeMismatch,
            VerificationError::NativeSignatureInvalid,
            VerificationError::TimeRecoveryVerifierUnavailable,
            VerificationError::TimeRecoveryUntrustedSignature,
            VerificationError::TimeRecoveryMalformed,
            VerificationError::TimeRecoveryBindingMismatch,
        ] {
            let code = error.code();
            assert!(code.starts_with("RELEASE_"));
            assert!(!code.contains('/') && !code.contains('\\'));
        }
    }
}
