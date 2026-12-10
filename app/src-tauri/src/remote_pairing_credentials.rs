//! Native keychain broker for remote pairing credentials (ADR-113/P9-19).
//!
//! The broker binds an ephemeral loopback port, authenticates every bounded one-shot
//! request with a process-scoped startup capability, and exposes only create,
//! exact-version materialize, and exact-version delete operations. The renderer never
//! receives the endpoint, capability, handle, or secret bytes.

use crate::credential::{CredentialMetadata, CredentialVault, SecretBytes, VaultError};
use crate::diagnostics::{DiagnosticSeverity, NativeDiagnostics};
use crate::materialization::{
    AdapterLaunch, LeaseVerificationKey, MaterializationAuthority, MaterializationError,
    MaterializationLease, NativeCredentialBroker, SignedMaterializationLease,
};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use uuid::Uuid;
use zeroize::Zeroize;

const MAX_REQUEST_BYTES: u64 = 64 * 1024;
const MAX_CONNECTIONS: usize = 16;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct CredentialBrokerLaunch {
    pub port: u16,
    pub token: String,
    pub instance_id: String,
}

impl Drop for CredentialBrokerLaunch {
    fn drop(&mut self) {
        self.token.zeroize();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialBrokerError {
    Unavailable,
}

pub struct RemotePairingCredentialBroker {
    launch: Option<CredentialBrokerLaunch>,
    stop: Arc<AtomicBool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl RemotePairingCredentialBroker {
    pub fn start<V: CredentialVault + 'static>(vault: V) -> Result<Self, CredentialBrokerError> {
        Self::start_with_diagnostics(vault, None)
    }

    pub fn start_with_diagnostics<V: CredentialVault + 'static>(
        vault: V,
        diagnostics: Option<NativeDiagnostics>,
    ) -> Result<Self, CredentialBrokerError> {
        Self::start_shared(Arc::new(vault), diagnostics)
    }

    fn start_shared(
        vault: Arc<dyn CredentialVault>,
        diagnostics: Option<NativeDiagnostics>,
    ) -> Result<Self, CredentialBrokerError> {
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(|_| CredentialBrokerError::Unavailable)?;
        listener
            .set_nonblocking(true)
            .map_err(|_| CredentialBrokerError::Unavailable)?;
        let port = listener
            .local_addr()
            .map_err(|_| CredentialBrokerError::Unavailable)?
            .port();
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let mut verification_key = [0_u8; 32];
        hex::decode_to_slice(&token, &mut verification_key)
            .map_err(|_| CredentialBrokerError::Unavailable)?;
        let instance_id = format!("native-broker-{}", Uuid::new_v4().simple());
        let materializer = Arc::new(
            NativeCredentialBroker::new(
                SharedCredentialVault(Arc::clone(&vault)),
                BrokerMaterializationAuthority,
                LeaseVerificationKey::new(verification_key),
                instance_id.clone(),
            )
            .map_err(|_| CredentialBrokerError::Unavailable)?,
        );
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker_token = token.clone();
        let worker = thread::Builder::new()
            .name("orchestra-native-credential-broker".into())
            .spawn(move || {
                serve(
                    listener,
                    vault,
                    materializer,
                    worker_token,
                    worker_stop,
                    diagnostics,
                )
            })
            .map_err(|_| CredentialBrokerError::Unavailable)?;
        Ok(Self {
            launch: Some(CredentialBrokerLaunch {
                port,
                token,
                instance_id,
            }),
            stop,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub fn unavailable() -> Self {
        Self {
            launch: None,
            stop: Arc::new(AtomicBool::new(true)),
            worker: Mutex::new(None),
        }
    }

    pub fn launch(&self) -> Option<CredentialBrokerLaunch> {
        self.launch.clone()
    }
}

impl Drop for RemotePairingCredentialBroker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(launch) = &self.launch {
            let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, launch.port));
        }
        if let Ok(worker) = self.worker.get_mut() {
            if let Some(worker) = worker.take() {
                let _ = worker.join();
            }
        }
    }
}

fn serve(
    listener: TcpListener,
    vault: Arc<dyn CredentialVault>,
    materializer: Arc<ProviderMaterializer>,
    mut token: String,
    stop: Arc<AtomicBool>,
    diagnostics: Option<NativeDiagnostics>,
) {
    let active = Arc::new(AtomicUsize::new(0));
    while !stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((stream, _)) => {
                if active
                    .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                        (count < MAX_CONNECTIONS).then_some(count + 1)
                    })
                    .is_err()
                {
                    if let Some(log) = &diagnostics {
                        let _ = log.record_broker(
                            DiagnosticSeverity::Warning,
                            "NATIVE_CREDENTIAL_BROKER_CAPACITY_EXCEEDED",
                            None,
                            None,
                            0,
                        );
                    }
                    drop(stream);
                    continue;
                }
                let connection_vault = Arc::clone(&vault);
                let connection_materializer = Arc::clone(&materializer);
                let mut connection_token = token.clone();
                let connection_active = Arc::clone(&active);
                let connection_diagnostics = diagnostics.clone();
                if thread::Builder::new()
                    .name("orchestra-native-credential-request".into())
                    .spawn(move || {
                        let _guard = ActiveConnection(connection_active);
                        handle_connection(
                            stream,
                            connection_vault.as_ref(),
                            connection_materializer.as_ref(),
                            &connection_token,
                            connection_diagnostics.as_ref(),
                        );
                        connection_token.zeroize();
                    })
                    .is_err()
                {
                    if let Some(log) = &diagnostics {
                        let _ = log.record_broker(
                            DiagnosticSeverity::Warning,
                            "NATIVE_CREDENTIAL_BROKER_WORKER_FAILED",
                            None,
                            None,
                            0,
                        );
                    }
                    active.fetch_sub(1, Ordering::AcqRel);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                if let Some(log) = &diagnostics {
                    let _ = log.record_broker(
                        DiagnosticSeverity::Warning,
                        "NATIVE_CREDENTIAL_BROKER_ACCEPT_FAILED",
                        None,
                        None,
                        0,
                    );
                }
                break;
            }
        }
    }
    token.zeroize();
}

struct ActiveConnection(Arc<AtomicUsize>);

impl Drop for ActiveConnection {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn handle_connection(
    mut stream: TcpStream,
    vault: &dyn CredentialVault,
    materializer: &ProviderMaterializer,
    token: &str,
    diagnostics: Option<&NativeDiagnostics>,
) {
    let started = Instant::now();
    // Winsock can inherit nonblocking mode from the listener. Each accepted
    // stream has its own worker and must wait for the request within its deadline.
    if stream
        .set_nonblocking(false)
        .and_then(|()| stream.set_write_timeout(Some(IO_TIMEOUT)))
        .is_err()
    {
        if let Some(log) = diagnostics {
            let _ = log.record_broker(
                DiagnosticSeverity::Warning,
                "NATIVE_CREDENTIAL_BROKER_SOCKET_SETUP_FAILED",
                None,
                None,
                started.elapsed().as_millis() as u64,
            );
        }
        return;
    }
    let mut bytes = Vec::new();
    let read = read_request_frame(&stream, &mut bytes, started + IO_TIMEOUT);
    // Only an authenticated opaque request ID crosses the trace boundary.
    let request_id = serde_json::from_slice::<BrokerRequest>(&bytes)
        .ok()
        .and_then(|request| {
            if !constant_time_equal(request.token.as_bytes(), token.as_bytes()) {
                return None;
            }
            request
                .request_id
                .as_ref()
                .filter(|value| {
                    value
                        .strip_prefix("broker-request-")
                        .is_some_and(|id| id.len() == 36 && Uuid::parse_str(id).is_ok())
                })
                .cloned()
        });
    if let Some(log) = diagnostics {
        let _ = log.record_broker(
            DiagnosticSeverity::Info,
            "NATIVE_CREDENTIAL_BROKER_RECEIVED",
            None,
            request_id.as_deref(),
            started.elapsed().as_millis() as u64,
        );
    }
    let mut response = match read {
        Ok(count)
            if count > 1 && count as u64 <= MAX_REQUEST_BYTES && bytes.last() == Some(&b'\n') =>
        {
            bytes.pop();
            handle_request_with_materializer(&bytes, vault, Some(materializer), token)
        }
        _ => BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID"),
    };
    bytes.zeroize();
    if let Some(log) = diagnostics {
        let _ = log.record_broker(
            if response.status == "ok" {
                DiagnosticSeverity::Info
            } else {
                DiagnosticSeverity::Warning
            },
            "NATIVE_CREDENTIAL_BROKER_HANDLED",
            response.code,
            request_id.as_deref(),
            started.elapsed().as_millis() as u64,
        );
    }
    let mut response_bytes = match serde_json::to_vec(&response) {
        Ok(mut value) => {
            value.push(b'\n');
            value
        }
        Err(_) => {
            b"{\"status\":\"error\",\"code\":\"NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID\"}\n"
                .to_vec()
        }
    };
    if let Some(secret) = &mut response.secret_base64 {
        secret.zeroize();
    }
    if let Err(error) = stream
        .write_all(&response_bytes)
        .and_then(|_| stream.flush())
    {
        if let Some(log) = diagnostics {
            let reason = match error.kind() {
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe => {
                    "BROKER_CONNECTION_RESET"
                }
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => {
                    "BROKER_RESPONSE_TIMEOUT"
                }
                _ => "BROKER_RESPONSE_WRITE_FAILED",
            };
            let _ = log.record_broker(
                DiagnosticSeverity::Warning,
                "NATIVE_CREDENTIAL_BROKER_RESPONSE_FAILED",
                Some(reason),
                request_id.as_deref(),
                started.elapsed().as_millis() as u64,
            );
        }
    }
    response_bytes.zeroize();
}

/// Read one bounded frame under a single deadline, even if the peer trickles bytes.
fn read_request_frame(
    stream: &TcpStream,
    bytes: &mut Vec<u8>,
    deadline: Instant,
) -> std::io::Result<usize> {
    let mut reader = BufReader::new(stream).take(MAX_REQUEST_BYTES + 1);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(remaining))?;
        let available = match reader.fill_buf() {
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if available.is_empty() {
            return Ok(bytes.len());
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        bytes.extend_from_slice(&available[..count]);
        reader.consume(count);
        if newline.is_some() {
            return Ok(bytes.len());
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrokerRequest {
    #[serde(default)]
    request_id: Option<String>,
    token: String,
    operation: String,
    #[serde(default)]
    secret_base64: Option<String>,
    #[serde(default)]
    mcp_endpoint: Option<String>,
    #[serde(default)]
    credential_ref: Option<String>,
    #[serde(default)]
    vault_version: Option<u64>,
    #[serde(default)]
    signed_lease: Option<SignedMaterializationLease>,
    #[serde(default)]
    executable: Option<String>,
    #[serde(default)]
    arguments: Option<Vec<String>>,
    #[serde(default)]
    github: Option<crate::github::GitHubRequest>,
}

impl Drop for BrokerRequest {
    fn drop(&mut self) {
        self.token.zeroize();
        self.operation.zeroize();
        if let Some(secret) = &mut self.secret_base64 {
            secret.zeroize();
        }
        if let Some(credential_ref) = &mut self.credential_ref {
            credential_ref.zeroize();
        }
        if let Some(executable) = &mut self.executable {
            executable.zeroize();
        }
        if let Some(arguments) = &mut self.arguments {
            for argument in arguments {
                argument.zeroize();
            }
        }
    }
}

enum BrokerOperation {
    Create {
        secret_base64: String,
    },
    Materialize {
        credential_ref: String,
        vault_version: u64,
    },
    Delete {
        credential_ref: String,
        vault_version: u64,
    },
    ExecuteAdapter {
        signed_lease: SignedMaterializationLease,
        launch: AdapterLaunch,
    },
    LaunchAdapter {
        signed_lease: SignedMaterializationLease,
        launch: AdapterLaunch,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrokerResponse {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vault_version: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    process_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    adapter_ready: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    github_result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    broker_instance_id: Option<String>,
}

impl BrokerResponse {
    fn ok() -> Self {
        Self {
            status: "ok",
            code: None,
            credential_ref: None,
            vault_version: None,
            secret_base64: None,
            process_id: None,
            adapter_ready: None,
            github_result: None,
            broker_instance_id: None,
        }
    }

    fn error(code: &'static str) -> Self {
        Self {
            status: "error",
            code: Some(code),
            ..Self::ok()
        }
    }
}

#[cfg(test)]
fn handle_request(
    bytes: &[u8],
    vault: &dyn CredentialVault,
    expected_token: &str,
) -> BrokerResponse {
    handle_request_with_materializer(bytes, vault, None, expected_token)
}

fn handle_request_with_materializer(
    bytes: &[u8],
    vault: &dyn CredentialVault,
    materializer: Option<&ProviderMaterializer>,
    expected_token: &str,
) -> BrokerResponse {
    let mut request = match serde_json::from_slice::<BrokerRequest>(bytes) {
        Ok(request) => request,
        Err(_) => return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID"),
    };
    if !constant_time_equal(request.token.as_bytes(), expected_token.as_bytes()) {
        request.token.zeroize();
        return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_UNAUTHORIZED");
    }
    request.token.zeroize();
    if request.operation == "createMcpOAuth" {
        if request.github.is_some()
            || request.secret_base64.is_some()
            || request.credential_ref.is_some()
            || request.vault_version.is_some()
            || request.signed_lease.is_some()
            || request.executable.is_some()
            || request.arguments.is_some()
        {
            return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID");
        }
        let Some(endpoint) = request.mcp_endpoint.as_deref() else {
            return BrokerResponse::error("MCP_URL_INVALID");
        };
        let endpoint = match tauri::Url::parse(endpoint) {
            Ok(url)
                if endpoint.len() <= 2048
                    && ["https", "http"].contains(&url.scheme())
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
                    && !url.query_pairs().any(|(key, _)| {
                        [
                            "key",
                            "token",
                            "access_token",
                            "refresh_token",
                            "id_token",
                            "api_key",
                            "apikey",
                            "client_secret",
                            "authorization",
                            "password",
                            "code_verifier",
                        ]
                        .contains(&key.to_lowercase().as_str())
                    }) =>
            {
                url
            }
            _ => return BrokerResponse::error("MCP_URL_INVALID"),
        };
        use sha2::{Digest, Sha256};
        let mut entropy = [0_u8; 48];
        for chunk in entropy.chunks_exact_mut(16) {
            chunk.copy_from_slice(Uuid::new_v4().as_bytes());
        }
        let mut key = hex::encode(Sha256::digest(entropy));
        entropy.zeroize();
        let mut envelope = format!(
            "{{\"type\":\"orchestra.mcp-oauth-key.v1\",\"endpointSha256\":\"{}\",\"key\":\"{}\"}}",
            hex::encode(Sha256::digest(endpoint.as_str().as_bytes())),
            key
        )
        .into_bytes();
        key.zeroize();
        let secret = match SecretBytes::new(std::mem::take(&mut envelope)) {
            Ok(secret) => secret,
            Err(error) => return BrokerResponse::error(error.code()),
        };
        return match vault.create(&secret) {
            Ok(metadata) => BrokerResponse {
                credential_ref: Some(metadata.credential_ref),
                vault_version: Some(metadata.vault_version),
                ..BrokerResponse::ok()
            },
            Err(error) => BrokerResponse::error(error.code()),
        };
    }
    if request.mcp_endpoint.is_some() {
        return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID");
    }
    if request.operation == "status" {
        if request.github.is_some()
            || request.secret_base64.is_some()
            || request.credential_ref.is_some()
            || request.vault_version.is_some()
            || request.signed_lease.is_some()
            || request.executable.is_some()
            || request.arguments.is_some()
        {
            return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID");
        }
        return match materializer {
            Some(value) => BrokerResponse {
                broker_instance_id: Some(value.instance_id().to_owned()),
                ..BrokerResponse::ok()
            },
            None => BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_UNAVAILABLE"),
        };
    }
    if let Some(github) = request.github.take() {
        if request.operation != "github"
            || request.secret_base64.is_some()
            || request.credential_ref.is_some()
            || request.vault_version.is_some()
            || request.signed_lease.is_some()
            || request.executable.is_some()
            || request.arguments.is_some()
        {
            return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID");
        }
        return match crate::github::execute(&github, vault) {
            Ok(result) => BrokerResponse {
                github_result: Some(result),
                ..BrokerResponse::ok()
            },
            Err(code) => BrokerResponse::error(code),
        };
    }
    let operation = match request.operation.as_str() {
        "create"
            if request.credential_ref.is_none()
                && request.vault_version.is_none()
                && request.secret_base64.is_some()
                && request.signed_lease.is_none()
                && request.executable.is_none()
                && request.arguments.is_none() =>
        {
            BrokerOperation::Create {
                secret_base64: request.secret_base64.take().unwrap_or_default(),
            }
        }
        "materialize"
            if request.secret_base64.is_none()
                && request.credential_ref.is_some()
                && request.vault_version.is_some()
                && request.signed_lease.is_none()
                && request.executable.is_none()
                && request.arguments.is_none() =>
        {
            BrokerOperation::Materialize {
                credential_ref: request.credential_ref.take().unwrap_or_default(),
                vault_version: request.vault_version.unwrap_or_default(),
            }
        }
        "delete"
            if request.secret_base64.is_none()
                && request.credential_ref.is_some()
                && request.vault_version.is_some()
                && request.signed_lease.is_none()
                && request.executable.is_none()
                && request.arguments.is_none() =>
        {
            BrokerOperation::Delete {
                credential_ref: request.credential_ref.take().unwrap_or_default(),
                vault_version: request.vault_version.unwrap_or_default(),
            }
        }
        "executeMaterializedAdapter" | "launchMaterializedAdapter"
            if request.secret_base64.is_none()
                && request.credential_ref.is_none()
                && request.vault_version.is_none()
                && request.signed_lease.is_some()
                && request.executable.is_some()
                && request.arguments.is_some() =>
        {
            let executable = PathBuf::from(request.executable.take().unwrap_or_default());
            if !executable.is_absolute() {
                return BrokerResponse::error("NATIVE_CREDENTIAL_ADAPTER_INVALID");
            }
            let launch = AdapterLaunch {
                executable,
                arguments: request
                    .arguments
                    .take()
                    .unwrap_or_default()
                    .into_iter()
                    .map(Into::into)
                    .collect(),
            };
            let signed_lease = request.signed_lease.take().expect("guarded above");
            if request.operation == "executeMaterializedAdapter" {
                BrokerOperation::ExecuteAdapter {
                    signed_lease,
                    launch,
                }
            } else {
                BrokerOperation::LaunchAdapter {
                    signed_lease,
                    launch,
                }
            }
        }
        _ => return BrokerResponse::error("NATIVE_CREDENTIAL_BROKER_REQUEST_INVALID"),
    };
    request.operation.zeroize();
    match operation {
        BrokerOperation::Create { mut secret_base64 } => {
            let mut bytes = match BASE64.decode(secret_base64.as_bytes()) {
                Ok(bytes) if bytes.len() == 32 && BASE64.encode(&bytes) == secret_base64 => bytes,
                _ => {
                    secret_base64.zeroize();
                    return BrokerResponse::error("INVALID_CREDENTIAL_REQUEST");
                }
            };
            secret_base64.zeroize();
            let secret = match SecretBytes::new(std::mem::take(&mut bytes)) {
                Ok(secret) => secret,
                Err(error) => return BrokerResponse::error(error.code()),
            };
            match vault.create(&secret) {
                Ok(metadata) => BrokerResponse {
                    credential_ref: Some(metadata.credential_ref),
                    vault_version: Some(metadata.vault_version),
                    ..BrokerResponse::ok()
                },
                Err(error) => BrokerResponse::error(error.code()),
            }
        }
        BrokerOperation::Materialize {
            credential_ref,
            vault_version,
        } => {
            let mut materialized = Vec::new();
            let result = vault.materialize_exact(&credential_ref, vault_version, &mut |secret| {
                materialized.extend_from_slice(secret);
                Ok(())
            });
            match result {
                Ok(()) if !materialized.is_empty() && materialized.len() <= 2_547 => {
                    let response = BrokerResponse {
                        secret_base64: Some(BASE64.encode(&materialized)),
                        ..BrokerResponse::ok()
                    };
                    materialized.zeroize();
                    response
                }
                Ok(()) => {
                    materialized.zeroize();
                    BrokerResponse::error("CREDENTIAL_UNAVAILABLE")
                }
                Err(error) => {
                    materialized.zeroize();
                    BrokerResponse::error(error.code())
                }
            }
        }
        BrokerOperation::Delete {
            credential_ref,
            vault_version,
        } => match vault.delete(&credential_ref, vault_version) {
            Ok(()) => BrokerResponse::ok(),
            Err(error) => BrokerResponse::error(error.code()),
        },
        BrokerOperation::ExecuteAdapter {
            signed_lease,
            launch,
        } => match materializer {
            Some(materializer) => {
                match materializer.materialize(&signed_lease, &launch, current_time_millis()) {
                    Ok(receipt) => BrokerResponse {
                        process_id: Some(receipt.process_id),
                        ..BrokerResponse::ok()
                    },
                    Err(error) => BrokerResponse::error(materialization_error_code(error)),
                }
            }
            None => BrokerResponse::error("NATIVE_CREDENTIAL_ADAPTER_UNAVAILABLE"),
        },
        BrokerOperation::LaunchAdapter {
            signed_lease,
            launch,
        } => match materializer {
            Some(materializer) => match materializer.materialize_background(
                &signed_lease,
                &launch,
                current_time_millis(),
            ) {
                Ok(receipt) => BrokerResponse {
                    process_id: Some(receipt.process_id),
                    adapter_ready: Some(receipt.ready),
                    ..BrokerResponse::ok()
                },
                Err(error) => BrokerResponse::error(materialization_error_code(error)),
            },
            None => BrokerResponse::error("NATIVE_CREDENTIAL_ADAPTER_UNAVAILABLE"),
        },
    }
}

type ProviderMaterializer =
    NativeCredentialBroker<SharedCredentialVault, BrokerMaterializationAuthority>;

#[derive(Clone)]
struct SharedCredentialVault(Arc<dyn CredentialVault>);

impl CredentialVault for SharedCredentialVault {
    fn create(&self, secret: &SecretBytes) -> Result<CredentialMetadata, VaultError> {
        self.0.create(secret)
    }

    fn replace(
        &self,
        credential_ref: &str,
        expected_version: u64,
        secret: &SecretBytes,
    ) -> Result<CredentialMetadata, VaultError> {
        self.0.replace(credential_ref, expected_version, secret)
    }

    fn delete(&self, credential_ref: &str, expected_version: u64) -> Result<(), VaultError> {
        self.0.delete(credential_ref, expected_version)
    }

    fn metadata(&self, credential_ref: &str) -> Result<CredentialMetadata, VaultError> {
        self.0.metadata(credential_ref)
    }

    fn materialize_exact(
        &self,
        credential_ref: &str,
        expected_version: u64,
        sink: &mut dyn FnMut(&[u8]) -> Result<(), VaultError>,
    ) -> Result<(), VaultError> {
        self.0
            .materialize_exact(credential_ref, expected_version, sink)
    }
}

struct BrokerMaterializationAuthority;

impl MaterializationAuthority for BrokerMaterializationAuthority {
    fn admit(&self, lease: &MaterializationLease) -> bool {
        lease.generation > 0 && !lease.dispatch_fence.is_empty()
    }
}

fn current_time_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn materialization_error_code(error: MaterializationError) -> &'static str {
    match error {
        MaterializationError::InvalidLease => "NATIVE_CREDENTIAL_LEASE_INVALID",
        MaterializationError::ExpiredLease => "NATIVE_CREDENTIAL_LEASE_EXPIRED",
        MaterializationError::Replay => "NATIVE_CREDENTIAL_LEASE_REPLAYED",
        MaterializationError::StaleAuthority => "NATIVE_CREDENTIAL_LEASE_STALE",
        MaterializationError::WrongAdapter => "NATIVE_CREDENTIAL_ADAPTER_IDENTITY_MISMATCH",
        MaterializationError::Vault(error) => error.code(),
        MaterializationError::AdapterUnavailable => "NATIVE_CREDENTIAL_ADAPTER_UNAVAILABLE",
        MaterializationError::AdapterRejected => "NATIVE_CREDENTIAL_ADAPTER_REJECTED",
        MaterializationError::AdapterVerificationFailed(code) => code,
        MaterializationError::TimedOut => "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT",
    }
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    let mut difference = left.len() ^ right.len();
    let maximum = left.len().max(right.len());
    for index in 0..maximum {
        difference |= usize::from(
            left.get(index).copied().unwrap_or(0) ^ right.get(index).copied().unwrap_or(0),
        );
    }
    difference == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential::{MemoryCredentialVault, VaultError};

    #[test]
    fn mcp_oauth_broker_returns_only_a_stable_endpoint_bound_key_reference() {
        let vault = MemoryCredentialVault::default();
        let request = serde_json::json!({"token":"expected-token","operation":"createMcpOAuth","mcpEndpoint":"https://mcp.supabase.com/mcp?project_ref=fixture&features=docs%2Cdatabase"});
        let receipt = handle_request(
            &serde_json::to_vec(&request).unwrap(),
            &vault,
            "expected-token",
        );
        assert!(receipt.secret_base64.is_none());
        let reference = receipt.credential_ref.unwrap();
        let mut envelope = Vec::new();
        vault
            .materialize_exact(&reference, receipt.vault_version.unwrap(), &mut |bytes| {
                envelope.extend_from_slice(bytes);
                Ok(())
            })
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&envelope).unwrap();
        assert_eq!(value["type"], "orchestra.mcp-oauth-key.v1");
        assert_eq!(value["key"].as_str().unwrap().len(), 64);
        assert_eq!(value["endpointSha256"].as_str().unwrap().len(), 64);
        assert!(handle_request(
            &serde_json::to_vec(&request).unwrap(),
            &vault,
            "wrong-token"
        )
        .credential_ref
        .is_none());
        let mut invalid = request;
        invalid["mcpEndpoint"] =
            serde_json::json!("https://example.test/mcp?access_token=forbidden");
        assert!(handle_request(
            &serde_json::to_vec(&invalid).unwrap(),
            &vault,
            "expected-token"
        )
        .credential_ref
        .is_none());
        envelope.zeroize();
    }

    #[test]
    fn broker_waits_for_the_end_of_a_split_request() {
        let broker =
            RemotePairingCredentialBroker::start(MemoryCredentialVault::default()).unwrap();
        let launch = broker.launch().unwrap();
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, launch.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_millis(250)))
            .unwrap();
        let request = serde_json::json!({ "token": launch.token, "operation": "status" });
        stream.write_all(request.to_string().as_bytes()).unwrap();
        let error = stream.peek(&mut [0]).unwrap_err();
        assert!(matches!(
            error.kind(),
            std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
        ));
        stream.set_read_timeout(Some(IO_TIMEOUT)).unwrap();
        stream.write_all(b"\n").unwrap();
        let response: serde_json::Value = serde_json::from_reader(stream).unwrap();
        assert_eq!(response["status"], "ok");
        assert_eq!(response["brokerInstanceId"], launch.instance_id);
    }

    #[test]
    fn broker_status_authenticates_and_rejects_materialization_payloads() {
        let broker =
            RemotePairingCredentialBroker::start(MemoryCredentialVault::default()).unwrap();
        let launch = broker.launch().unwrap();
        for (token, extra, succeeds) in [
            (&launch.token[..], false, true),
            ("wrong", false, false),
            (&launch.token[..], true, false),
        ] {
            let mut request = serde_json::json!({"token":token,"operation":"status"});
            if extra {
                request["credentialRef"] = serde_json::json!("credential");
            }
            let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, launch.port)).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            stream.write_all(format!("{request}\n").as_bytes()).unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            let response: serde_json::Value = serde_json::from_str(&response).unwrap();
            assert_eq!(response["status"] == "ok", succeeds);
            if succeeds {
                assert_eq!(response["brokerInstanceId"], launch.instance_id);
            }
            assert!(!response.to_string().contains(&launch.token));
        }
    }

    #[test]
    fn nfr_sup_001_broker_traces_are_correlated_and_do_not_contain_credentials() {
        let root = std::env::temp_dir().join(format!("orchestra-broker-trace-{}", Uuid::new_v4()));
        let broker = RemotePairingCredentialBroker::start_with_diagnostics(
            MemoryCredentialVault::default(),
            Some(NativeDiagnostics::new(root.clone())),
        )
        .unwrap();
        let launch = broker.launch().unwrap();
        let request_id = format!("broker-request-{}", Uuid::new_v4());
        let request = serde_json::json!({ "token": launch.token, "requestId": request_id,
            "operation": "materialize", "credentialRef": "nvapi-canary-must-not-be-logged", "vaultVersion": 1 });
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, launch.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(format!("{request}\n").as_bytes()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.contains("error"));
        let log = std::fs::read_to_string(root.join("logs").join("desktop.jsonl")).unwrap();
        assert!(!log.contains("nvapi-canary"));
        assert!(!log.contains(&launch.token));
        let records: Vec<serde_json::Value> = log
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(records.len(), 2);
        for record in &records {
            assert_eq!(record["correlationId"], request_id);
            assert_eq!(record["requestId"], request_id);
            assert!(record["durationMs"].is_u64());
        }
        assert_eq!(records[1]["code"], "NATIVE_CREDENTIAL_BROKER_HANDLED");
        assert!(records[1]["reasonCode"].is_string());
        drop(broker);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]

    fn fr_git_006_broker_keeps_github_metadata_separate_from_materialization() {
        let vault = MemoryCredentialVault::default();
        let saved = vault
            .create(&SecretBytes::new(vec![7_u8; 32]).unwrap())
            .unwrap();
        let mut request = serde_json::json!({
            "token": "expected-token", "operation": "github", "github": {
                "operation": "metadata", "credentialRef": saved.credential_ref, "vaultVersion": saved.vault_version
            }
        });
        let execute = |value: &serde_json::Value| {
            handle_request(
                &serde_json::to_vec(value).unwrap(),
                &vault,
                "expected-token",
            )
        };
        let response = execute(&request);
        assert_eq!(response.status, "ok");
        assert_eq!(
            response.github_result,
            Some(serde_json::json!({"available": true}))
        );
        assert!(response.secret_base64.is_none());
        request["token"] = serde_json::json!("wrong");
        assert_eq!(
            execute(&request).code,
            Some("NATIVE_CREDENTIAL_BROKER_UNAUTHORIZED")
        );
        request["token"] = serde_json::json!("expected-token");
        request["secretBase64"] = serde_json::json!("forbidden");
        assert_eq!(execute(&request).status, "error");
        request.as_object_mut().unwrap().remove("secretBase64");
        request["github"]["vaultVersion"] = serde_json::json!(2);
        assert_eq!(
            execute(&request).code,
            Some("GITHUB_CREDENTIAL_UNAVAILABLE")
        );
    }

    #[test]

    fn fr_remote_008_broker_requires_auth_and_preserves_exact_handle_lifecycle() {
        let vault = MemoryCredentialVault::default();
        let secret = [7_u8; 32];
        let encoded = BASE64.encode(secret);
        let unauthorized = serde_json::json!({
            "token": "wrong",
            "operation": "create",
            "secretBase64": encoded.clone(),
        });
        assert_eq!(
            handle_request(
                &serde_json::to_vec(&unauthorized).expect("request"),
                &vault,
                "expected-token",
            )
            .code,
            Some("NATIVE_CREDENTIAL_BROKER_UNAUTHORIZED"),
        );

        let create = serde_json::json!({
            "token": "expected-token",
            "operation": "create",
            "secretBase64": encoded,
        });
        let created = handle_request(
            &serde_json::to_vec(&create).expect("request"),
            &vault,
            "expected-token",
        );
        let credential_ref = created.credential_ref.expect("credential ref");
        let vault_version = created.vault_version.expect("vault version");
        let materialize = serde_json::json!({
            "token": "expected-token",
            "operation": "materialize",
            "credentialRef": credential_ref,
            "vaultVersion": vault_version,
        });
        assert_eq!(
            handle_request(
                &serde_json::to_vec(&materialize).expect("request"),
                &vault,
                "expected-token",
            )
            .secret_base64,
            Some(BASE64.encode(secret)),
        );
        let delete = serde_json::json!({
            "token": "expected-token",
            "operation": "delete",
            "credentialRef": materialize["credentialRef"],
            "vaultVersion": vault_version,
        });
        assert_eq!(
            handle_request(
                &serde_json::to_vec(&delete).expect("request"),
                &vault,
                "expected-token",
            )
            .status,
            "ok",
        );
        assert_eq!(
            handle_request(
                &serde_json::to_vec(&materialize).expect("request"),
                &vault,
                "expected-token",
            )
            .code,
            Some(VaultError::Missing.code()),
        );
    }

    #[test]

    fn adr_122_broker_materializes_exact_bounded_api_key_without_changing_pairing_create() {
        let vault = MemoryCredentialVault::default();
        let secret = b"human-entered-research-api-key";
        let metadata = vault
            .create(&SecretBytes::new(secret.to_vec()).expect("bounded secret"))
            .expect("credential metadata");
        let request = serde_json::json!({
            "token": "expected-token",
            "operation": "materialize",
            "credentialRef": metadata.credential_ref,
            "vaultVersion": metadata.vault_version,
        });
        assert_eq!(
            handle_request(
                &serde_json::to_vec(&request).expect("request"),
                &vault,
                "expected-token",
            )
            .secret_base64,
            Some(BASE64.encode(secret)),
        );
    }
}
