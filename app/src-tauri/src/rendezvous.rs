//! ADR-021 §2 — rendezvous validation, shell-host only.
//!
//! The renderer never reads this file. The shell host validates its location,
//! owner/access boundary, process identity, and shape, then hands the renderer an
//! in-memory bootstrap object carrying nothing but connection facts.
//!
//! Validation here is deliberately *not* proof of identity or health. ADR-021 §6 is
//! explicit that rendezvous presence alone proves neither, so everything this module
//! produces stays provisional until the authenticated handshake succeeds. What this
//! module does is refuse to hand the renderer a bootstrap built from a file that is
//! obviously not ours.

use serde::{Deserialize, Serialize};

/// The connection facts the renderer is permitted to receive (ADR-021 §2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionBootstrap {
    pub service_base_url: String,
    pub session_authorization: String,
    pub contract_version: String,
    pub service_version: String,
    pub instance_id: String,
}

/// The on-disk record written by the sidecar (ADR-006 §2).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RendezvousRecord {
    port: u32,
    session_token: String,
    pid: u32,
    contract_version: String,
    service_version: String,
    /// Additive: present so the renderer has a provisional instance identity before the
    /// handshake. Absent in older records, which stay valid (NFR-COMP-001).
    #[serde(default)]
    instance_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RendezvousError {
    /// The file is not where a per-user rendezvous file must live.
    UntrustedLocation,
    /// Owner or ACL check failed: another principal could have written this.
    UntrustedOwner,
    Unreadable,
    Malformed,
    /// Port outside the ephemeral/valid range, or a privileged port.
    InvalidPort,
    /// Token below the service's minimum entropy, so it cannot be the real session token.
    WeakSessionToken,
    InvalidVersion,
    /// The recorded process is not alive; the record is stale.
    StaleProcess,
    /// The recorded process is alive but is not running the trusted installed sidecar
    /// binary. Liveness alone never proves identity (ADR-021 §6); this closes that gap by
    /// requiring the process image to match the hash-verified installed binary.
    UntrustedProcessImage,
    /// The trusted sidecar image does not own the exact loopback listener named by the
    /// record. A genuine PID cannot vouch for an attacker-controlled port.
    UntrustedProcessEndpoint,
}

impl RendezvousError {
    /// Stable, non-disclosing codes. These reach the renderer, so they never carry a
    /// path, a token, or a port.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UntrustedLocation => "RENDEZVOUS_UNTRUSTED_LOCATION",
            Self::UntrustedOwner => "RENDEZVOUS_UNTRUSTED_OWNER",
            Self::Unreadable => "RENDEZVOUS_UNREADABLE",
            Self::Malformed => "RENDEZVOUS_MALFORMED",
            Self::InvalidPort => "RENDEZVOUS_INVALID_PORT",
            Self::WeakSessionToken => "RENDEZVOUS_WEAK_TOKEN",
            Self::InvalidVersion => "RENDEZVOUS_INVALID_VERSION",
            Self::StaleProcess => "RENDEZVOUS_STALE_PROCESS",
            Self::UntrustedProcessImage => "RENDEZVOUS_UNTRUSTED_PROCESS_IMAGE",
            Self::UntrustedProcessEndpoint => "RENDEZVOUS_UNTRUSTED_PROCESS_ENDPOINT",
        }
    }
}

/// Matches the service's own floor in `service/src/transport/auth.ts`: a local session
/// token must carry at least 32 UTF-8 bytes.
const MIN_SESSION_TOKEN_BYTES: usize = 32;

/// A rendezvous file is small. Anything larger is not ours and is refused before parsing
/// so a hostile file cannot force unbounded work.
pub const MAX_RENDEZVOUS_BYTES: usize = 8 * 1024;

fn is_semver(value: &str) -> bool {
    let mut parts = 0;
    for part in value.split('.') {
        parts += 1;
        if parts > 3 || part.is_empty() || part.len() > 6 {
            return false;
        }
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    parts == 3
}

/// Validate an already-read rendezvous document.
///
/// Split from the filesystem so the whole decision table is unit-testable without
/// creating files or depending on the host OS.
pub fn validate_record(
    contents: &str,
    process_is_alive: impl Fn(u32) -> bool,
    process_identity_trusted: impl Fn(u32) -> bool,
    process_owns_listener: impl Fn(u32, u16) -> bool,
) -> Result<ConnectionBootstrap, RendezvousError> {
    if contents.len() > MAX_RENDEZVOUS_BYTES {
        return Err(RendezvousError::Malformed);
    }

    let record: RendezvousRecord =
        serde_json::from_str(contents).map_err(|_| RendezvousError::Malformed)?;

    // Never a privileged port, never out of range. The sidecar binds an OS-assigned
    // ephemeral port (ADR-006 §2), so a low port means this is not our service.
    if record.port < 1024 || record.port > 65_535 {
        return Err(RendezvousError::InvalidPort);
    }

    if record.session_token.len() < MIN_SESSION_TOKEN_BYTES {
        return Err(RendezvousError::WeakSessionToken);
    }

    if !is_semver(&record.contract_version) || !is_semver(&record.service_version) {
        return Err(RendezvousError::InvalidVersion);
    }

    if record.pid == 0 || !process_is_alive(record.pid) {
        return Err(RendezvousError::StaleProcess);
    }

    // Liveness proves a process exists at this PID, not that it is ours (ADR-021 §6): any
    // same-user process can win the race to write this file with its own real, live PID.
    // Require the PID to be running the hash-verified installed sidecar binary.
    if !process_identity_trusted(record.pid) {
        return Err(RendezvousError::UntrustedProcessImage);
    }

    // A genuine sidecar PID proves only which executable is running. Bind that process
    // identity to the exact loopback listener before trusting the record's port or token;
    // otherwise a forged record can pair the genuine PID with an attacker's endpoint.
    if !process_owns_listener(record.pid, record.port as u16) {
        return Err(RendezvousError::UntrustedProcessEndpoint);
    }

    Ok(ConnectionBootstrap {
        // Loopback only, always. The base URL is constructed here rather than read from
        // the file so a hostile record cannot redirect the renderer off-host.
        service_base_url: format!("http://127.0.0.1:{}/", record.port),
        session_authorization: record.session_token,
        contract_version: record.contract_version,
        service_version: record.service_version,
        // Provisional until the authenticated handshake confirms it (ADR-021 §6).
        instance_id: record.instance_id.unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "rendezvous-session-token-with-thirty-two-bytes";

    fn record_json(overrides: &[(&str, &str)]) -> String {
        let mut fields: Vec<(String, String)> = vec![
            ("port".into(), "49812".into()),
            ("sessionToken".into(), format!("\"{TOKEN}\"")),
            ("pid".into(), "4242".into()),
            ("contractVersion".into(), "\"1.2.0\"".into()),
            ("serviceVersion".into(), "\"0.4.0\"".into()),
            ("instanceId".into(), "\"instance-1\"".into()),
        ];
        for (key, value) in overrides {
            if let Some(entry) = fields.iter_mut().find(|(k, _)| k == key) {
                entry.1 = (*value).into();
            }
        }
        let body = fields
            .iter()
            .map(|(k, v)| format!("\"{k}\":{v}"))
            .collect::<Vec<_>>()
            .join(",");
        format!("{{{body}}}")
    }

    fn alive(_pid: u32) -> bool {
        true
    }

    fn dead(_pid: u32) -> bool {
        false
    }

    fn trusted_image(_pid: u32) -> bool {
        true
    }

    fn untrusted_image(_pid: u32) -> bool {
        false
    }

    fn owns_listener(_pid: u32, _port: u16) -> bool {
        true
    }

    fn owns_expected_listener(pid: u32, port: u16) -> bool {
        pid == 4242 && port == 49_812
    }

    #[test]

    fn accepts_a_well_formed_record_and_pins_the_loopback_origin() {
        let bootstrap = validate_record(&record_json(&[]), alive, trusted_image, owns_listener)
            .expect("valid record");
        assert_eq!(bootstrap.service_base_url, "http://127.0.0.1:49812/");
        assert_eq!(bootstrap.session_authorization, TOKEN);
        assert_eq!(bootstrap.contract_version, "1.2.0");
        assert_eq!(bootstrap.instance_id, "instance-1");
    }

    #[test]

    fn a_record_cannot_redirect_the_renderer_off_loopback() {
        // Even if the file carries a host or URL, the base URL is constructed from the
        // port alone, so an off-host redirect is not expressible.
        let hostile = r#"{"port":49812,"sessionToken":"rendezvous-session-token-with-thirty-two-bytes","pid":4242,"contractVersion":"1.2.0","serviceVersion":"0.4.0","host":"evil.example.com","serviceBaseUrl":"https://evil.example.com/"}"#;
        let bootstrap = validate_record(hostile, alive, trusted_image, owns_listener)
            .expect("extra fields are additive");
        assert_eq!(bootstrap.service_base_url, "http://127.0.0.1:49812/");
    }

    #[test]

    fn rejects_privileged_and_out_of_range_ports() {
        for port in ["0", "80", "443", "1023", "65536", "999999"] {
            assert_eq!(
                validate_record(
                    &record_json(&[("port", port)]),
                    alive,
                    trusted_image,
                    owns_listener,
                ),
                Err(RendezvousError::InvalidPort),
                "port {port} must be refused"
            );
        }
    }

    #[test]

    fn rejects_a_session_token_below_the_service_entropy_floor() {
        assert_eq!(
            validate_record(
                &record_json(&[("sessionToken", "\"short\"")]),
                alive,
                trusted_image,
                owns_listener,
            ),
            Err(RendezvousError::WeakSessionToken)
        );
    }

    #[test]

    fn rejects_a_stale_record_whose_process_is_gone() {
        assert_eq!(
            validate_record(&record_json(&[]), dead, trusted_image, owns_listener),
            Err(RendezvousError::StaleProcess)
        );
        assert_eq!(
            validate_record(
                &record_json(&[("pid", "0")]),
                alive,
                trusted_image,
                owns_listener,
            ),
            Err(RendezvousError::StaleProcess)
        );
    }

    #[test]

    fn rejects_a_live_process_that_is_not_the_trusted_sidecar_image() {
        // A same-user process can win the race to plant a rendezvous file naming its own
        // real, live PID (ADR-021 §6). Liveness alone must never be treated as identity.
        assert_eq!(
            validate_record(&record_json(&[]), alive, untrusted_image, owns_listener),
            Err(RendezvousError::UntrustedProcessImage)
        );
    }

    #[test]

    fn rejects_a_genuine_process_paired_with_an_attacker_listener() {
        assert_eq!(
            validate_record(
                &record_json(&[("port", "49813")]),
                alive,
                trusted_image,
                owns_expected_listener,
            ),
            Err(RendezvousError::UntrustedProcessEndpoint)
        );
    }

    #[test]

    fn rejects_malformed_versions() {
        for version in ["\"1.2\"", "\"1.2.3.4\"", "\"v1.2.3\"", "\"\"", "\"a.b.c\""] {
            assert_eq!(
                validate_record(
                    &record_json(&[("contractVersion", version)]),
                    alive,
                    trusted_image,
                    owns_listener,
                ),
                Err(RendezvousError::InvalidVersion),
                "version {version} must be refused"
            );
        }
    }

    #[test]

    fn rejects_malformed_and_oversized_documents() {
        assert_eq!(
            validate_record("not json", alive, trusted_image, owns_listener),
            Err(RendezvousError::Malformed)
        );
        assert_eq!(
            validate_record("", alive, trusted_image, owns_listener),
            Err(RendezvousError::Malformed)
        );
        assert_eq!(
            validate_record("{}", alive, trusted_image, owns_listener),
            Err(RendezvousError::Malformed)
        );
        let oversized = "x".repeat(MAX_RENDEZVOUS_BYTES + 1);
        assert_eq!(
            validate_record(&oversized, alive, trusted_image, owns_listener),
            Err(RendezvousError::Malformed)
        );
    }

    #[test]

    fn treats_a_missing_instance_id_as_additive_rather_than_fatal() {
        let older = r#"{"port":49812,"sessionToken":"rendezvous-session-token-with-thirty-two-bytes","pid":4242,"contractVersion":"1.2.0","serviceVersion":"0.4.0"}"#;
        let bootstrap = validate_record(older, alive, trusted_image, owns_listener)
            .expect("older records stay valid");
        assert_eq!(bootstrap.instance_id, "");
    }

    #[test]

    fn error_codes_disclose_no_path_token_or_port() {
        for error in [
            RendezvousError::UntrustedLocation,
            RendezvousError::UntrustedOwner,
            RendezvousError::Unreadable,
            RendezvousError::Malformed,
            RendezvousError::InvalidPort,
            RendezvousError::WeakSessionToken,
            RendezvousError::InvalidVersion,
            RendezvousError::StaleProcess,
            RendezvousError::UntrustedProcessImage,
            RendezvousError::UntrustedProcessEndpoint,
        ] {
            let code = error.code();
            assert!(code.starts_with("RENDEZVOUS_"));
            assert!(!code.contains('/') && !code.contains('\\'));
            assert!(!code.contains(TOKEN));
        }
    }
}
