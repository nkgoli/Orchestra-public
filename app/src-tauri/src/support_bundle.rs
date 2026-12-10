//! Native support-bundle save boundary (NFR-SUP-001, ADR-069 §8).
//!
//! The renderer supplies the exact service preview, never a destination or archive bytes.
//! This boundary opens the native Save As dialog, reloads the trusted loopback rendezvous,
//! asks the service to rebuild the confirmed selection, verifies its hash and byte count,
//! and atomically promotes a same-directory sibling.

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};

const BUNDLE_CEILING_BYTES: usize = 20 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u64 = 29 * 1024 * 1024;
const MAX_REQUEST_BYTES: usize = 64 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupportBundleScope {
    diagnostic_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_records: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link_depth: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_segments: Option<u8>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupportBundlePreview {
    diagnostic_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trace_id: Option<String>,
    from: String,
    to: String,
    window_minutes: u32,
    max_records: u32,
    link_depth: u8,
    max_segments: u8,
    records: u32,
    omitted_records: u32,
    segments: u8,
    archive_bytes: u64,
    archive_sha256: String,
    selection_sha256: String,
    previewed_at: String,
    included_categories: Vec<String>,
    omitted_categories: Vec<String>,
    retention_notice: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupportBundleSaveRequest {
    scope: SupportBundleScope,
    confirmed: SupportBundlePreview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SupportBundleSaveOutcome {
    Cancelled,
    Created {
        bytes: u64,
        sha256: String,
        records: u32,
        omitted_records: u32,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceBuildResponse {
    status: String,
    #[serde(default)]
    archive_base64: Option<String>,
    #[serde(default)]
    bytes: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    records: Option<u32>,
    #[serde(default)]
    omitted_records: Option<u32>,
    #[serde(default)]
    reason_code: Option<String>,
}

struct VerifiedBundle {
    bytes: Vec<u8>,
    sha256: String,
    records: u32,
    omitted_records: u32,
}

#[tauri::command]
pub async fn support_bundle_save(
    app: AppHandle,
    diagnostics: State<'_, NativeDiagnostics>,
    request: SupportBundleSaveRequest,
) -> Result<SupportBundleSaveOutcome, &'static str> {
    validate_request(&request)?;
    let destination = app
        .dialog()
        .file()
        .set_title("Save Orchestra support bundle")
        .set_file_name("orchestra-support-bundle.json.gz")
        .add_filter("Orchestra support bundle", &["gz"])
        .blocking_save_file();
    let Some(destination) = destination else {
        return Ok(SupportBundleSaveOutcome::Cancelled);
    };
    let destination = destination
        .into_path()
        .map_err(|_| "SUPPORT_BUNDLE_DESTINATION_INVALID")?;

    let result = save_verified(&destination, &request);
    match result {
        Ok(bundle) => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Info,
                "SUPPORT_BUNDLE_SAVED",
                None,
                None,
            );
            Ok(SupportBundleSaveOutcome::Created {
                bytes: bundle.bytes.len() as u64,
                sha256: bundle.sha256,
                records: bundle.records,
                omitted_records: bundle.omitted_records,
            })
        }
        Err(code) => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Error,
                "SUPPORT_BUNDLE_SAVE_FAILED",
                Some(code),
                None,
            );
            Err(code)
        }
    }
}

fn validate_request(request: &SupportBundleSaveRequest) -> Result<(), &'static str> {
    if !safe_identifier(&request.scope.diagnostic_id)
        || request.scope.diagnostic_id != request.confirmed.diagnostic_id
        || request
            .scope
            .window_minutes
            .is_some_and(|value| value == 0 || value > 1_440)
        || request
            .scope
            .max_records
            .is_some_and(|value| value == 0 || value > 50_000)
        || request.scope.link_depth.is_some_and(|value| value > 2)
        || request
            .scope
            .max_segments
            .is_some_and(|value| value == 0 || value > 8)
        || !safe_identifier_optional(request.confirmed.trace_id.as_deref())
        || request.confirmed.window_minutes == 0
        || request.confirmed.window_minutes > 1_440
        || request.confirmed.max_records == 0
        || request.confirmed.max_records > 50_000
        || request.confirmed.link_depth > 2
        || request.confirmed.max_segments == 0
        || request.confirmed.max_segments > 8
        || request.confirmed.segments > 8
        || request.confirmed.archive_bytes == 0
        || request.confirmed.archive_bytes > BUNDLE_CEILING_BYTES as u64
        || !safe_hash(&request.confirmed.archive_sha256)
        || !safe_hash(&request.confirmed.selection_sha256)
        || !bounded_text(&request.confirmed.from, 64)
        || !bounded_text(&request.confirmed.to, 64)
        || !bounded_text(&request.confirmed.previewed_at, 64)
        || !bounded_text(&request.confirmed.retention_notice, 512)
        || !safe_categories(&request.confirmed.included_categories)
        || !safe_categories(&request.confirmed.omitted_categories)
    {
        return Err("SUPPORT_BUNDLE_REQUEST_INVALID");
    }
    let encoded = serde_json::to_vec(request).map_err(|_| "SUPPORT_BUNDLE_REQUEST_INVALID")?;
    if encoded.len() > MAX_REQUEST_BYTES {
        return Err("SUPPORT_BUNDLE_REQUEST_INVALID");
    }
    Ok(())
}

fn save_verified(
    destination: &Path,
    request: &SupportBundleSaveRequest,
) -> Result<VerifiedBundle, &'static str> {
    let bootstrap = crate::rendezvous_fs::load_bootstrap().map_err(|error| error.code())?;
    let bundle = request_bundle(&bootstrap, request)?;
    write_sibling_and_promote(destination, &bundle.bytes)?;
    Ok(bundle)
}

fn request_bundle(
    bootstrap: &crate::ConnectionBootstrap,
    request: &SupportBundleSaveRequest,
) -> Result<VerifiedBundle, &'static str> {
    if !bootstrap
        .session_authorization
        .bytes()
        .all(|value| value.is_ascii_alphanumeric() || value == b'-' || value == b'_')
    {
        return Err("SUPPORT_BUNDLE_CONNECTION_INVALID");
    }
    let port = bootstrap
        .service_base_url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|value| value.strip_suffix('/'))
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|value| *value >= 1_024)
        .ok_or("SUPPORT_BUNDLE_CONNECTION_INVALID")?;
    let body = serde_json::to_vec(&serde_json::json!({
        "scope": &request.scope,
        "confirmed": &request.confirmed,
    }))
    .map_err(|_| "SUPPORT_BUNDLE_REQUEST_INVALID")?;
    if body.len() > MAX_REQUEST_BYTES {
        return Err("SUPPORT_BUNDLE_REQUEST_INVALID");
    }

    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))
        .map_err(|_| "SUPPORT_BUNDLE_SERVICE_UNAVAILABLE")?;
    stream
        .set_read_timeout(Some(IO_TIMEOUT))
        .map_err(|_| "SUPPORT_BUNDLE_SERVICE_UNAVAILABLE")?;
    stream
        .set_write_timeout(Some(IO_TIMEOUT))
        .map_err(|_| "SUPPORT_BUNDLE_SERVICE_UNAVAILABLE")?;
    let head = format!(
        "POST /diagnostics/support-bundle/build HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Orchestra-Session: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bootstrap.session_authorization,
        body.len(),
    );
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(&body))
        .map_err(|_| "SUPPORT_BUNDLE_SERVICE_UNAVAILABLE")?;
    let mut response = Vec::new();
    stream
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut response)
        .map_err(|_| "SUPPORT_BUNDLE_SERVICE_UNAVAILABLE")?;
    if response.len() as u64 > MAX_RESPONSE_BYTES {
        return Err("SUPPORT_BUNDLE_RESPONSE_TOO_LARGE");
    }
    let response_body = parse_http_response(&response)?;
    let response: ServiceBuildResponse =
        serde_json::from_slice(&response_body).map_err(|_| "SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    if response.status == "refused" {
        return Err(refusal_code(response.reason_code.as_deref()));
    }
    if response.status != "built" {
        return Err("SUPPORT_BUNDLE_RESPONSE_INVALID");
    }
    let encoded = response
        .archive_base64
        .ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    let declared_bytes = response.bytes.ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    let declared_hash = response.sha256.ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    if bytes.is_empty()
        || bytes.len() > BUNDLE_CEILING_BYTES
        || bytes.len() as u64 != declared_bytes
        || declared_bytes != request.confirmed.archive_bytes
        || !safe_hash(&declared_hash)
    {
        return Err("SUPPORT_BUNDLE_RESPONSE_INVALID");
    }
    let actual_hash = hex::encode(Sha256::digest(&bytes));
    if actual_hash != declared_hash || actual_hash != request.confirmed.archive_sha256 {
        return Err("SUPPORT_BUNDLE_HASH_MISMATCH");
    }
    Ok(VerifiedBundle {
        bytes,
        sha256: actual_hash,
        records: response.records.ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?,
        omitted_records: response
            .omitted_records
            .ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?,
    })
}

fn parse_http_response(response: &[u8]) -> Result<Vec<u8>, &'static str> {
    let split = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    let header =
        std::str::from_utf8(&response[..split]).map_err(|_| "SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    let mut lines = header.split("\r\n");
    let status = lines.next().ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
    if !status.starts_with("HTTP/1.1 200 ") && !status.starts_with("HTTP/1.0 200 ") {
        return Err("SUPPORT_BUNDLE_SERVICE_REFUSED");
    }
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| {
            (
                name.trim().to_ascii_lowercase(),
                value.trim().to_ascii_lowercase(),
            )
        })
        .collect::<Vec<_>>();
    let body = &response[split + 4..];
    if headers.iter().any(|(name, value)| {
        name == "transfer-encoding" && value.split(',').any(|item| item.trim() == "chunked")
    }) {
        return decode_chunked(body);
    }
    if let Some((_, value)) = headers.iter().find(|(name, _)| name == "content-length") {
        let length = value
            .parse::<usize>()
            .map_err(|_| "SUPPORT_BUNDLE_RESPONSE_INVALID")?;
        if length != body.len() {
            return Err("SUPPORT_BUNDLE_RESPONSE_INVALID");
        }
    }
    Ok(body.to_vec())
}

fn decode_chunked(mut body: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut decoded = Vec::new();
    loop {
        let line_end = body
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
        let size_text = std::str::from_utf8(&body[..line_end])
            .map_err(|_| "SUPPORT_BUNDLE_RESPONSE_INVALID")?
            .split(';')
            .next()
            .ok_or("SUPPORT_BUNDLE_RESPONSE_INVALID")?;
        let size =
            usize::from_str_radix(size_text, 16).map_err(|_| "SUPPORT_BUNDLE_RESPONSE_INVALID")?;
        body = &body[line_end + 2..];
        if size == 0 {
            return Ok(decoded);
        }
        if size > body.len() || body.len() < size + 2 || &body[size..size + 2] != b"\r\n" {
            return Err("SUPPORT_BUNDLE_RESPONSE_INVALID");
        }
        decoded.extend_from_slice(&body[..size]);
        if decoded.len() as u64 > MAX_RESPONSE_BYTES {
            return Err("SUPPORT_BUNDLE_RESPONSE_TOO_LARGE");
        }
        body = &body[size + 2..];
    }
}

fn write_sibling_and_promote(destination: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    let parent = destination
        .parent()
        .filter(|value| !value.as_os_str().is_empty())
        .ok_or("SUPPORT_BUNDLE_DESTINATION_INVALID")?;
    let name = destination
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .ok_or("SUPPORT_BUNDLE_DESTINATION_INVALID")?;
    let staging = parent.join(format!(".{name}.{}.partial", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&staging)
            .map_err(|_| "SUPPORT_BUNDLE_WRITE_FAILED")?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "SUPPORT_BUNDLE_WRITE_FAILED")?;
        if file
            .metadata()
            .map_err(|_| "SUPPORT_BUNDLE_WRITE_FAILED")?
            .len()
            != bytes.len() as u64
        {
            return Err("SUPPORT_BUNDLE_WRITE_FAILED");
        }
        drop(file);
        atomic_promote(&staging, destination)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staging);
    }
    result
}

#[cfg(windows)]
fn atomic_promote(staging: &Path, destination: &Path) -> Result<(), &'static str> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let from = staging
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let to = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let result = unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        return Err("SUPPORT_BUNDLE_PROMOTION_FAILED");
    }
    Ok(())
}

#[cfg(not(windows))]

fn atomic_promote(staging: &Path, destination: &Path) -> Result<(), &'static str> {
    fs::rename(staging, destination).map_err(|_| "SUPPORT_BUNDLE_PROMOTION_FAILED")
}

fn refusal_code(value: Option<&str>) -> &'static str {
    match value {
        Some("SUPPORT_SCOPE_TOO_LARGE") => "SUPPORT_SCOPE_TOO_LARGE",
        Some("SUPPORT_SCOPE_CHANGED") => "SUPPORT_SCOPE_CHANGED",
        Some("SUPPORT_BUNDLE_TOO_LARGE") => "SUPPORT_BUNDLE_TOO_LARGE",
        Some("DIAGNOSTIC_RECORD_UNAVAILABLE") => "DIAGNOSTIC_RECORD_UNAVAILABLE",
        _ => "SUPPORT_BUNDLE_SERVICE_REFUSED",
    }
}

fn safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphanumeric() || (index > 0 && matches!(byte, b':' | b'.' | b'_' | b'-'))
        })
}

fn safe_identifier_optional(value: Option<&str>) -> bool {
    value.is_none_or(safe_identifier)
}

fn safe_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn bounded_text(value: &str, maximum: usize) -> bool {
    !value.is_empty() && value.len() <= maximum && !value.chars().any(char::is_control)
}

fn safe_categories(values: &[String]) -> bool {
    values.len() <= 32 && values.iter().all(|value| bounded_text(value, 64))
}

#[cfg(test)]
mod tests {
    use super::{
        decode_chunked, parse_http_response, safe_hash, safe_identifier, SupportBundleSaveOutcome,
    };

    #[test]

    fn accepts_only_bounded_identifiers_and_lowercase_hashes() {
        assert!(safe_identifier("diagnostic-1234"));
        assert!(!safe_identifier("../diagnostic"));
        assert!(!safe_identifier("diagnostic\r\nheader"));
        assert!(safe_hash(&"a".repeat(64)));
        assert!(!safe_hash(&"A".repeat(64)));
    }

    #[test]

    fn parses_content_length_and_chunked_http_responses() {
        assert_eq!(
            parse_http_response(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .expect("content length"),
            b"{}"
        );
        assert_eq!(
            decode_chunked(b"2\r\n{}\r\n0\r\n\r\n").expect("chunked"),
            b"{}"
        );
    }

    #[test]

    fn save_receipt_is_content_free_and_uses_the_renderer_contract() {
        let value = serde_json::to_value(SupportBundleSaveOutcome::Created {
            bytes: 42,
            sha256: "a".repeat(64),
            records: 3,
            omitted_records: 1,
        })
        .expect("serialize");
        assert_eq!(value["status"], "created");
        assert_eq!(value["omittedRecords"], 1);
        assert!(value.get("path").is_none());
        assert!(value.get("archiveBase64").is_none());
    }
}
