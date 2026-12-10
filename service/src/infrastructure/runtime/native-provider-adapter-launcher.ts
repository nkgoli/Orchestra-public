/** Request native credential materialization using signed, short-lived leases bound to adapter digest, audience and attempt authority. The service receives a loopback route token, never the upstream credential. */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute } from "node:path";
import { connect } from "node:net";
import { normalizeCustomModelUrl } from "../../domain/index.js";
import { normalizeMcpUrl, DEFAULT_ADJUSTABLE_LIMITS, limitAmount } from "../../domain/index.js";
import type { McpCredentialReference } from "../../domain/index.js";
import type { OperationalDiagnosticsPort, OperationalDiagnosticEvent } from "../../ports/index.js";

// Verification has a 30-second native process deadline; allow its typed receipt to arrive.
const BROKER_TIMEOUT_MS = 35_000;
const MAX_BROKER_RESPONSE_BYTES = 8 * 1024;
const LEASE_LIFETIME_MS = 60_000;
const NVIDIA_AUDIENCE = "https://integrate.api.nvidia.com/v1/chat/completions";
export const NVIDIA_KIMI_MODEL = "moonshotai/kimi-k3";
export const NVIDIA_KIMI_CONTEXT_TOKENS = 1_048_576;

export interface ProviderCredentialBinding {
  readonly providerProfileId: string;
  readonly credentialRef: string;
  readonly vaultVersion: number;
  readonly profileRevision: number;
}

export interface ProviderAdapterAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly operationId: string;
  readonly dispatchFence: string;
}

export interface ProviderAdapterLease {
  readonly processId: number;
  readonly baseUrl: string;
  readonly routeToken: string;
  close(): Promise<void>;
}

export interface ProviderAdapterLauncherPort {
  createMcpOAuthAccount?(endpoint: string, authority: ProviderAdapterAuthority): Promise<McpCredentialReference>;
  verify(input: {
    readonly provider?: "nvidia" | "openrouter";
    readonly credential: ProviderCredentialBinding;
    readonly authority: ProviderAdapterAuthority;
  }): Promise<void>;
  launch(input: {
    readonly provider?: "nvidia" | "openrouter" | "custom" | "mcp";
    readonly purpose?: "inference" | "usage" | "image" | "oauth";
    readonly oauthLock?: { readonly executable: string; readonly sha256: string };
    readonly oauthLimits?: { readonly loginMs: number; readonly requestMs: number; readonly toolMs: number };
    readonly baseUrl?: string;
    readonly upstreamModelId?: string;
    readonly modelId?: string;
    readonly credential: ProviderCredentialBinding;
    readonly authority: ProviderAdapterAuthority;
  }): Promise<ProviderAdapterLease>;
}

/** Expose bounded native failure codes and retryability without retaining credential material. */
export class NativeProviderAdapterError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  /** Normalize the failure code while retaining a separate content-free transport reason. */
  constructor(code: string, retryable = false, readonly transportReason?: string) {
    super("Native provider adapter operation failed");
    this.name = "NativeProviderAdapterError";
    this.code = /^[A-Z][A-Z0-9_]{0,96}$/u.test(code)
      ? code
      : "NATIVE_PROVIDER_ADAPTER_FAILED";
    this.retryable = retryable;
  }
}

export interface NativeBrokerConfiguration {
  readonly port: number;
  readonly token: string;
  readonly instanceId: string;
}

interface MaterializationLease {
  readonly leaseVersion: 1;
  readonly brokerInstanceId: string;
  readonly credentialRef: string;
  readonly vaultVersion: number;
  readonly adapterDigest: string;
  readonly adapterInstanceId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly operationId: string;
  readonly audience: string;
  readonly notBeforeMs: number;
  readonly expiresAtMs: number;
  readonly nonce: string;
  readonly generation: number;
  readonly dispatchFence: string;
}

interface BrokerResponse {
  readonly status: "ok" | "error";
  readonly code?: string;
  readonly processId?: number;
  readonly adapterReady?: string;
  readonly brokerInstanceId?: string;
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
}

/** Bind verification and proxy launches to the configured native credential broker. */
export class NativeProviderAdapterLauncher
  implements ProviderAdapterLauncherPort
{
  readonly #broker: NativeBrokerConfiguration;
  readonly #adapterExecutable: string;
  readonly #now: () => number;
  readonly #request: ((payload: object) => Promise<BrokerResponse>) | undefined;
  readonly #diagnostics: OperationalDiagnosticsPort | undefined;
  #adapterDigest: Promise<string> | undefined;

  /** Validate broker coordinates and the exact adapter path, with injectable time/transport for contract checks. */
  constructor(options: {
    readonly broker: NativeBrokerConfiguration;
    readonly adapterExecutable: string;
    readonly now?: () => number;
    readonly request?: (payload: object) => Promise<BrokerResponse>;
    readonly diagnostics?: OperationalDiagnosticsPort;
  }) {
    if (
      !Number.isSafeInteger(options.broker.port) ||
      options.broker.port < 1 ||
      options.broker.port > 65_535 ||
      !/^[a-f0-9]{64}$/u.test(options.broker.token) ||
      !validIdentifier(options.broker.instanceId) ||
      !isAbsolute(options.adapterExecutable)
    ) {
      throw new Error("NATIVE_PROVIDER_ADAPTER_CONFIGURATION_INVALID");
    }
    this.#broker = options.broker;
    this.#adapterExecutable = options.adapterExecutable;
    this.#now = options.now ?? Date.now;
    this.#request = options.request;
    this.#diagnostics = options.diagnostics;
  }

  /** Execute one native provider verification under a freshly signed credential lease. */
  async verify(input: {
    readonly provider?: "nvidia" | "openrouter";
    readonly credential: ProviderCredentialBinding;
    readonly authority: ProviderAdapterAuthority;
  }): Promise<void> {
    const broker = { ...this.#broker };
    const { signedLease } = await this.#lease(input.credential, input.authority, input.provider, undefined, undefined, broker);
    await this.#exchange(input.authority, "verify", {
      token: broker.token,
      operation: "executeMaterializedAdapter",
      signedLease,
      executable: this.#adapterExecutable,
      arguments: ["provider-adapter", "verify", ...(input.provider === "openrouter" ? ["--provider=openrouter"] : [])],
    }, broker);
  }

  /** Create an endpoint-bound native encryption key. OAuth token bundles never cross the broker. */
  async createMcpOAuthAccount(endpoint: string, authority: ProviderAdapterAuthority): Promise<McpCredentialReference> {
    validateAuthority(authority);
    const broker = { ...this.#broker };
    const response = await this.#exchange(authority, "oauthAccount", { token: broker.token, operation: "createMcpOAuth", mcpEndpoint: normalizeMcpUrl(endpoint) }, broker);
    if (!response.credentialRef || !/^[a-f0-9-]{36}$/u.test(response.credentialRef) || !Number.isSafeInteger(response.vaultVersion) || response.vaultVersion! < 1) throw new NativeProviderAdapterError("NATIVE_PROVIDER_ADAPTER_RECEIPT_INVALID");
    return { credentialRef: response.credentialRef, vaultVersion: response.vaultVersion! };
  }

  /** Launch the exact provider/MCP adapter and require matching readiness before returning its loopback lease. */
  async launch(input: {
    readonly provider?: "nvidia" | "openrouter" | "custom" | "mcp";
    readonly purpose?: "inference" | "usage" | "image" | "oauth";
    readonly oauthLock?: { readonly executable: string; readonly sha256: string };
    readonly oauthLimits?: { readonly loginMs: number; readonly requestMs: number; readonly toolMs: number };
    readonly baseUrl?: string;
    readonly upstreamModelId?: string;
    readonly modelId?: string;
    readonly credential: ProviderCredentialBinding;
    readonly authority: ProviderAdapterAuthority;
  }): Promise<ProviderAdapterLease> {
    const broker = { ...this.#broker };
    const { adapterInstanceId, signedLease } = await this.#lease(
      input.credential,
      input.authority,
      input.provider,
      input.baseUrl,
      input.purpose,
      broker,
    );
    const response = await this.#exchange(input.authority, "launch", {
      token: broker.token,
      operation: "launchMaterializedAdapter",
      signedLease,
      executable: this.#adapterExecutable,
      arguments: ["provider-adapter", "serve", `--parent-pid=${process.pid}`, ...(input.provider === "mcp"
        ? ["--provider=mcp", "--model=mcp", `--base-url=${normalizeMcpUrl(input.baseUrl ?? "")}`,
          ...(input.purpose === "oauth" ? ["--oauth", `--oauth-lock=${input.oauthLock?.executable ?? ""}`, `--oauth-lock-sha256=${input.oauthLock?.sha256 ?? ""}`, `--oauth-login-ms=${input.oauthLimits?.loginMs ?? limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "mcpOAuthLoginSeconds")}`, `--oauth-request-ms=${input.oauthLimits?.requestMs ?? limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "mcpOAuthHttpSeconds")}`, `--oauth-tool-ms=${input.oauthLimits?.toolMs ?? limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "toolCallSeconds")}`] : [])]
        : input.provider === "custom"
        ? ["--provider=custom", `--model=${input.modelId ?? "discovery"}`, `--base-url=${normalizeCustomModelUrl(input.baseUrl ?? "")}`,
            ...(input.upstreamModelId === undefined ? [] : [`--upstream-model=${input.upstreamModelId}`])]
        : input.provider === "openrouter" ? ["--provider=openrouter", ...(input.purpose === "usage" ? ["--usage", "--model=usage"] :
          [...(input.purpose === "image" ? ["--image"] : []), `--model=${input.modelId ?? ""}`])] : [])],
    }, broker);
    if (!Number.isSafeInteger(response.processId) || response.processId! < 1) {
      throw new NativeProviderAdapterError("NATIVE_PROVIDER_ADAPTER_RECEIPT_INVALID");
    }
    const ready = parseReadiness(response.adapterReady, input.provider ?? "nvidia", input.purpose === "usage" ? "usage" : input.modelId ?? NVIDIA_KIMI_MODEL);
    const baseUrl = `http://127.0.0.1:${ready.port}/v1`;
    let closed = false;
    return {
      processId: response.processId!,
      baseUrl,
      routeToken: adapterInstanceId,

      /** Send one authenticated shutdown request for this lease and surface an unsuccessful response. */
      async close() {
        if (closed) return;
        closed = true;
        await fetch(`http://127.0.0.1:${ready.port}/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adapterInstanceId}` },
          signal: AbortSignal.timeout(5_000),
        }).then((result) => {
          if (!result.ok) {
            throw new NativeProviderAdapterError(
              "NATIVE_PROVIDER_ADAPTER_SHUTDOWN_FAILED",
              true,
            );
          }
        });
      },
    };
  }

  /** Correlate a broker request with content-free start/finish/failure diagnostics and preserve its actual outcome. */
  async #exchange(authority: ProviderAdapterAuthority, operation: "verify" | "launch" | "oauthAccount", payload: object, broker: NativeBrokerConfiguration): Promise<BrokerResponse> {
    const requestId = `broker-request-${randomUUID()}`;
    const started = this.#now();
    const coordinates = { requestId, correlationId: requestId, projectId: authority.projectId,
      workItemId: authority.runId, attemptId: authority.attemptId, operationId: authority.operationId,
      stage: `nativeCredentialBroker:${operation}`, subsystem: "runtime" as const };
    await this.#record({ ...coordinates, severity: "info", code: "NATIVE_CREDENTIAL_BROKER_REQUEST_STARTED", outcome: "started" });
    try {
      const result = await this.#expectSuccess(await (this.#request ?? (payload => brokerRequest(broker, payload)))({ ...payload, requestId }));
      await this.#record({ ...coordinates, severity: "info", code: "NATIVE_CREDENTIAL_BROKER_REQUEST_FINISHED",
        outcome: "succeeded", durationMs: Math.max(0, this.#now() - started) });
      return result;
    } catch (error) {
      const reasonCode = error instanceof NativeProviderAdapterError
        ? error.transportReason ?? error.code : "NATIVE_PROVIDER_ADAPTER_FAILED";
      await this.#record({ ...coordinates, severity: "warning", code: "NATIVE_CREDENTIAL_BROKER_REQUEST_FAILED",
        outcome: "failed", reasonCode, durationMs: Math.max(0, this.#now() - started),
        retryable: error instanceof NativeProviderAdapterError && error.retryable });
      throw error;
    }
  }

  /** Keep diagnostic failures from masking the broker operation result. */
  async #record(event: OperationalDiagnosticEvent): Promise<void> {
    try { await this.#diagnostics?.record(event); } catch { /* Diagnostics never replace the operation result. */ }
  }

  /** Bind credential revision, authority, audience and cached executable digest into a one-minute HMAC-signed materialization lease. */
  async #lease(
    credential: ProviderCredentialBinding,
    authority: ProviderAdapterAuthority,
    provider: "nvidia" | "openrouter" | "custom" | "mcp" = "nvidia",
    baseUrl?: string,
    purpose: "inference" | "usage" | "image" | "oauth" = "inference",
    broker: NativeBrokerConfiguration = this.#broker,
  ): Promise<{
    readonly adapterInstanceId: string;
    readonly signedLease: {
      readonly lease: MaterializationLease;
      readonly signature: string;
    };
  }> {
    validateCredential(credential);
    validateAuthority(authority);
    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("NATIVE_PROVIDER_ADAPTER_CLOCK_INVALID");
    }
    const adapterInstanceId = `provider-adapter-${randomUUID()}`;
    const lease: MaterializationLease = {
      leaseVersion: 1,
      brokerInstanceId: broker.instanceId,
      credentialRef: credential.credentialRef,
      vaultVersion: credential.vaultVersion,
      adapterDigest: await (this.#adapterDigest ??= digestFile(this.#adapterExecutable)),
      adapterInstanceId,
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      runId: authority.runId,
      attemptId: authority.attemptId,
      operationId: authority.operationId,
      audience: provider === "mcp" ? normalizeMcpUrl(baseUrl ?? "") : provider === "custom" ? `${normalizeCustomModelUrl(baseUrl ?? "")}/chat/completions`
        : provider === "openrouter" ? purpose === "usage" ? "https://openrouter.ai/api/v1/key" :
          purpose === "image" ? "https://openrouter.ai/api/v1/images" : "https://openrouter.ai/api/v1/chat/completions" : NVIDIA_AUDIENCE,
      notBeforeMs: now,
      expiresAtMs: now + LEASE_LIFETIME_MS,
      nonce: `provider-lease-${randomUUID()}`,
      generation: credential.profileRevision,
      dispatchFence: authority.dispatchFence,
    };
    return {
      adapterInstanceId,
      signedLease: {
        lease,
        signature: createHmac("sha256", Buffer.from(broker.token, "hex"))
          .update(JSON.stringify(lease), "utf8")
          .digest("hex"),
      },
    };
  }

  /** Return successful broker receipts or classify known temporary native/provider refusals as retryable. */
  async #expectSuccess(response: BrokerResponse): Promise<BrokerResponse> {
    if (response.status === "ok") return response;
    const code = response.code ?? "NATIVE_PROVIDER_ADAPTER_FAILED";
    throw new NativeProviderAdapterError(
      code,
      [
        "CREDENTIAL_VAULT_UNAVAILABLE",
        "NATIVE_CREDENTIAL_ADAPTER_UNAVAILABLE",
        "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT",
        "PROVIDER_RATE_LIMITED",
        "PROVIDER_REQUEST_TIMEOUT",
        "PROVIDER_UNREACHABLE",
      ].includes(code),
    );
  }
}

/** Construct the launcher only when broker coordinates are present, leaving full validation to its constructor. */
export function nativeProviderAdapterLauncherFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  adapterExecutable: string,
  diagnostics?: OperationalDiagnosticsPort,
): NativeProviderAdapterLauncher | undefined {
  const port = Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]);
  const token = environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"];
  const instanceId =
    environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID"];
  if (!Number.isSafeInteger(port) || token === undefined || instanceId === undefined) {
    return undefined;
  }
  return new NativeProviderAdapterLauncher({
    broker: { get port() { return Number(environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"]); },
      get token() { return environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"]!; },
      get instanceId() { return environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID"]!; } },
    adapterExecutable,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}

/** Exchange a single bounded JSON receipt over loopback TCP under separate connection/response timeout diagnostics. */
async function brokerRequest(
  broker: NativeBrokerConfiguration,
  payload: object,
  timeoutMs = BROKER_TIMEOUT_MS,
): Promise<BrokerResponse> {
  return await new Promise<BrokerResponse>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: broker.port });
    let response = "";
    let settled = false;
    let connected = false;

    /** Reject an unsettled broker exchange once while preserving its typed transport reason. */
    const fail = (error: NativeProviderAdapterError): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const timeout = setTimeout(() => {
      socket.destroy();
      fail(new NativeProviderAdapterError("NATIVE_CREDENTIAL_BROKER_TIMEOUT", true,
        connected ? "BROKER_RESPONSE_TIMEOUT" : "BROKER_CONNECT_TIMEOUT"));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => { connected = true; socket.end(`${JSON.stringify(payload)}\n`); });
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (Buffer.byteLength(response, "utf8") > MAX_BROKER_RESPONSE_BYTES) {
        socket.destroy();
        fail(new NativeProviderAdapterError("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID"));
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      const reasons: Readonly<Record<string, string>> = {
        ECONNREFUSED: "BROKER_CONNECTION_REFUSED", ECONNRESET: "BROKER_CONNECTION_RESET",
        EHOSTUNREACH: "BROKER_HOST_UNREACHABLE", ENETUNREACH: "BROKER_NETWORK_UNREACHABLE",
        EACCES: "BROKER_ACCESS_DENIED", EPERM: "BROKER_ACCESS_DENIED",
      };
      fail(new NativeProviderAdapterError("NATIVE_CREDENTIAL_BROKER_UNAVAILABLE", true,
        reasons[error.code ?? ""] ?? "BROKER_SOCKET_FAILED"));
    });
    socket.on("close", () => {
      clearTimeout(timeout);
      if (settled) return;
      try {
        const value: unknown = JSON.parse(response.trim());
        settled = true;
        resolve(brokerResponse(value));
      } catch {
        fail(new NativeProviderAdapterError("NATIVE_CREDENTIAL_BROKER_RESPONSE_INVALID"));
      }
    });
  });
}

/** Require a recognized receipt status and extract only supported optional fields. */
function brokerResponse(value: unknown): BrokerResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid broker response");
  }
  const item = value as Record<string, unknown>;
  if (item["status"] !== "ok" && item["status"] !== "error") {
    throw new Error("invalid broker response");
  }
  return {
    status: item["status"],
    ...(typeof item["credentialRef"] === "string" ? { credentialRef: item["credentialRef"] } : {}),
    ...(typeof item["vaultVersion"] === "number" ? { vaultVersion: item["vaultVersion"] } : {}),
    ...(typeof item["brokerInstanceId"] === "string" ? { brokerInstanceId: item["brokerInstanceId"] } : {}),
    ...(typeof item["code"] === "string" ? { code: item["code"] } : {}),
    ...(typeof item["processId"] === "number"
      ? { processId: item["processId"] }
      : {}),
    ...(typeof item["adapterReady"] === "string"
      ? { adapterReady: item["adapterReady"] }
      : {}),
  };
}

/** Require the exact readiness schema, provider, model and valid port before exposing a route. */
function parseReadiness(value: string | undefined, provider: string, model: string): { readonly port: number } {
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).sort().join(",") !== "model,port,protocolVersion,provider" ||
      (parsed as Record<string, unknown>)["protocolVersion"] !==
        "orchestra.provider-adapter.v1" ||
      (parsed as Record<string, unknown>)["provider"] !== provider ||
      (parsed as Record<string, unknown>)["model"] !== model ||
      !Number.isSafeInteger((parsed as Record<string, unknown>)["port"]) ||
      Number((parsed as Record<string, unknown>)["port"]) < 1 ||
      Number((parsed as Record<string, unknown>)["port"]) > 65_535
    ) throw new Error("invalid readiness");
    return { port: Number((parsed as Record<string, unknown>)["port"]) };
  } catch {
    throw new NativeProviderAdapterError("NATIVE_PROVIDER_ADAPTER_RECEIPT_INVALID");
  }
}

/** Stream the selected adapter binary into its materialization integrity digest. */
async function digestFile(path: string): Promise<string> {
  const digest = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  return digest.digest("hex");
}

/** Require bounded opaque credential/profile IDs and positive vault/profile revisions. */
function validateCredential(value: ProviderCredentialBinding): void {
  if (
    !validIdentifier(value.providerProfileId) ||
    !validIdentifier(value.credentialRef) ||
    !Number.isSafeInteger(value.vaultVersion) ||
    value.vaultVersion < 1 ||
    !Number.isSafeInteger(value.profileRevision) ||
    value.profileRevision < 1
  ) throw new Error("PROVIDER_CREDENTIAL_BINDING_INVALID");
}

/** Validate every attempt authority coordinate before it enters a signed lease. */
function validateAuthority(value: ProviderAdapterAuthority): void {
  for (const item of [
    value.tenantId,
    value.projectId,
    value.runId,
    value.attemptId,
    value.operationId,
    value.dispatchFence,
  ]) {
    if (!validIdentifier(item)) throw new Error("PROVIDER_ADAPTER_AUTHORITY_INVALID");
  }
}

/** Restrict lease identifiers to the bounded native broker wire alphabet. */
function validIdentifier(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
}

/** Verify one authenticated native broker before rotating service-only capabilities. */
export async function verifyNativeBrokerConnection(broker: NativeBrokerConfiguration): Promise<void> {
  const result = await brokerRequest(broker, { token: broker.token, operation: "status" }, 5_000);
  if (result.status !== "ok" || result.brokerInstanceId !== broker.instanceId) {
    throw new NativeProviderAdapterError("NATIVE_CREDENTIAL_BROKER_IDENTITY_INVALID");
  }
}

/** Verify a new native capability before atomically replacing the live environment view. */
export async function rebindNativeBrokerEnvironment(environment: NodeJS.ProcessEnv, broker: NativeBrokerConfiguration,
  expectedInstanceId: string, verify = verifyNativeBrokerConnection): Promise<void> {
  const current = () => environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID"];
  if (current() === broker.instanceId && environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"] === String(broker.port) &&
      environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"] === broker.token) return;
  if (current() !== expectedInstanceId) throw new Error("SERVICE_BROKER_BINDING_CHANGED");
  await verify(broker);
  if (current() !== expectedInstanceId) throw new Error("SERVICE_BROKER_BINDING_CHANGED");
  environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT"] = String(broker.port);
  environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN"] = broker.token;
  environment["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID"] = broker.instanceId;
}
