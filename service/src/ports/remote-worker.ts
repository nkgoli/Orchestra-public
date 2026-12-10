/** Separates authoritative worker state, private endpoint routing and native pairing-secret custody. Client-supplied worker descriptions do not establish execution authority. */
import type { WorkerNode } from "../domain/index.js";

/** Origin-owned worker read model. Commands never accept a caller-supplied WorkerNode. */
export interface RemoteWorkerDirectoryPort {
  /** Reads the origin-owned worker record under its tenant and organization. */
  loadWorker(input: {
    readonly tenantId: string;
    readonly organizationId: string;
    readonly nodeId: string;
  }): Promise<WorkerNode | null>;
}

/** Adds version-checked worker persistence and organization-scoped enumeration. */
export interface RemoteWorkerRegistryPort extends RemoteWorkerDirectoryPort {
  /** Updates a worker only against the expected stored version. */
  saveWorker(input: {
    readonly tenantId: string;
    readonly worker: WorkerNode;
    readonly expectedVersion: number;
  }): Promise<
    | { readonly status: "saved"; readonly version: number }
    | { readonly status: "versionConflict"; readonly actualVersion: number }
  >;
  /** Lists registered workers within the selected tenant and organization. */
  listWorkers(input: {
    readonly tenantId: string;
    readonly organizationId: string;
  }): Promise<readonly WorkerNode[]>;
}

/** Opaque native-vault coordinate. Secret bytes never enter service persistence. */
export interface RemotePairingCredentialHandle {
  readonly credentialRef: string;
  readonly vaultVersion: number;
}

/** Native shell keychain boundary used only by installed remote pairing. */
export interface RemotePairingCredentialStorePort {
  /** Stores pairing secret bytes in native custody and returns an opaque versioned handle. */
  create(secret: Uint8Array): Promise<RemotePairingCredentialHandle>;
  /** Resolves a handle for immediate authenticated pairing or transport use. */
  materialize(
    handle: RemotePairingCredentialHandle,
  ): Promise<Uint8Array>;
  /** Removes native credential custody, distinguishing prior absence from deletion. */
  delete(
    handle: RemotePairingCredentialHandle,
  ): Promise<"deleted" | "missing">;
}

/** Handle-only local routing record; never returned by a projection. */
export interface RemoteWorkerConnectionCredential {
  readonly organizationId: string;
  readonly nodeId: string;
  readonly workerPeerId: string;
  readonly originPeerId: string;
  readonly credentialId: string;
  readonly host: string;
  readonly port: number;
  readonly credentialRef: string;
  readonly vaultVersion: number;
  readonly workerSigningPublicKeyId: string;
  readonly workerSigningPublicKeyPem: string;
  readonly runtimeProfiles?: readonly {
    readonly runtimeId: string;
    readonly capabilityId: string;
    readonly runtimeKind:
      | "codex-cli"
      | "claude-code-cli"
      | "github-copilot-cli"
      | "gemini-cli"
      | "qwen-code-cli"
      | "muse-code-cli"
      | "grok-build-cli"
      | "ollama-local";
    readonly displayName: string;
    readonly configuredModel: string | null;
    readonly version: string | null;
  }[];
  readonly importedAt: string;
  readonly revokedAt: string | null;
}

/** Stores private routing records with peer-identity concurrency checks. */
export interface RemoteWorkerEndpointCatalogPort {
  /** Resolves the locally retained endpoint for one organization and worker. */
  loadEndpoint(input: {
    readonly organizationId: string;
    readonly nodeId: string;
  }): Promise<RemoteWorkerConnectionCredential | null>;
  /** Replaces an endpoint only when its prior peer identity matches the caller's expectation. */
  saveEndpoint(input: {
    readonly endpoint: RemoteWorkerConnectionCredential;
    readonly expectedPeerId: string | null;
  }): Promise<"saved" | "conflict">;
}
