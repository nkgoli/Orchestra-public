/** P9-12: installed origin/worker composition for authenticated remote AgentBackend execution, native pairing custody and signed workspace/result exchange. */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

import {
  STANDARD_SINGLE_FILE_BYTES,
  AGENT_BACKEND_PROTOCOL_VERSION,
  approveWorkerEnrollment,
  discoverWorker,
  isLaunchableRuntimeKind,
  publishRemoteCapabilitySnapshot,
  recordWorkerConnection,
  remoteCapabilityPreimage,
  requestWorkerEnrollment,
  revokeWorkerEnrollment,
  validateRemoteProjectContextGrant,
  type AgentCapability,
  type RemoteAgentRuntimeCapability,
  type RemoteProjectContextGrant,
  type RemoteProjectContextPolicy,
  type RemoteProjectPackageManifest,
  type WorkerNode,
} from "../../domain/index.js";
import {
  Ed25519RemoteProjectCryptography,
  FileRemoteAgentBackendSessionStore,
  FileRemoteAgentRouteAuthority,
  FileRemoteWorkerCatalog,
  FilesystemRemoteWorkerResultWorkspace,
  NearbyRemoteWorkerDiscovery,
  nativeRemotePairingCredentialStoreFromEnvironment,
  RemoteAgentBackend,
  RemoteOriginResultReceiver,
  RemoteTaskWorkspaceProvisioner,
  RemoteWorkerBridgeProxy,
  RemoteWorkerResultSealer,
  SecureTcpRemoteAgentBackendTransport,
  loadOrCreateRemoteSigningIdentity,
  remotePublicKeyId,
  startSecureRemoteAgentWorkerServer,
  remoteAgentRouteKey as routeKey,
  type RemoteBridgeRequest,
  type RemoteBridgeResponse,
  type RemoteWorkerResultCollector,
  type NearbyRemoteWorkerAdvertisement,
  type NearbyRemoteWorkerObservation,
  type SecureRemoteAgentEndpoint,
  type SecureRemoteAgentPrincipal,
  type SecureRemoteAgentWorkerServer,
} from "../../infrastructure/index.js";
import type {
  CodingAgentReadinessKind,
  RemoteAgentBackendRoute,
  RemotePairingCredentialHandle,
  RemotePairingCredentialStorePort,
  RemoteWorkerConnectionCredential,
} from "../../ports/index.js";
import type {
  InstalledAcpAgentRuntime,
  InstalledRemoteAgentRoute,
} from "./installed-acp-agent-runtime.js";

const FORMAT = "orchestra.remote-worker-pairing.v2";
const ORGANIZATION_ID = "local";
const TENANT_ID = "local";
const MAX_PAIRING_BYTES = 256 * 1024;
const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000;
const QUALIFICATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000;

interface WorkerInvitationState {
  readonly schemaVersion: 2;
  readonly nodeId: string;
  readonly displayName: string;
  readonly workerPeerId: string;
  readonly discoverySaltBase64: string;
  readonly listenPort: number;
  readonly enabled: boolean;
  readonly createdAt: string;
}

interface WorkerPairingCredentialRecord {
  readonly credentialId: string;
  readonly originPeerId: string | null;
  readonly credentialRef: string;
  readonly vaultVersion: number;
  readonly state: "pending" | "enrolled" | "revoked";
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly authenticatedAt: string | null;
  readonly revokedAt: string | null;
}

interface WorkerPairingCredentialState {
  readonly schemaVersion: 1;
  readonly records: readonly WorkerPairingCredentialRecord[];
}

interface PairingRuntimeProfile {
  readonly runtimeId: string;
  readonly capabilityId: string;
  readonly runtimeKind: Exclude<CodingAgentReadinessKind, "nvidia-kimi-api" | "openrouter-api" | "custom-api">;
  readonly displayName: string;
  readonly configuredModel: string | null;
  readonly version: string | null;
}

interface RemoteSharingQualificationRecord {
  readonly runtimeKind?: CodingAgentReadinessKind;
  readonly capabilityId: string;
  readonly fingerprint: string;
  readonly status: "qualified" | "failed";
  readonly reasonCode: string;
  readonly evaluatedAt: string;
  readonly expiresAt: string;
}

interface RemoteSharingQualificationState {
  readonly schemaVersion: 1;
  readonly records: readonly RemoteSharingQualificationRecord[];
}

interface LocalRemoteSharingCandidate {
  readonly profile: PairingRuntimeProfile;
  readonly fingerprint: string;
}

export interface RemoteSharingProfileProjection extends PairingRuntimeProfile {
  readonly qualificationStatus:
    | "qualificationRequired"
    | "qualified"
    | "failed"
    | "stale";
  readonly reasonCode: string | null;
  readonly evaluatedAt: string | null;
  readonly expiresAt: string | null;
}

interface PairingDocument {
  readonly format: typeof FORMAT;
  readonly organizationId: typeof ORGANIZATION_ID;
  readonly nodeId: string;
  readonly displayName: string;
  readonly host: string;
  readonly port: number;
  readonly workerPeerId: string;
  readonly credentialId: string;
  readonly sharedSecretBase64: string;
  readonly workerSigningPublicKeyId: string;
  readonly workerSigningPublicKeyPem: string;
  readonly runtimeProfiles: readonly PairingRuntimeProfile[];
  readonly issuedAt: string;
  readonly expiresAt: string;
}

type RemoteWorkerEndpointMetadata = Omit<
  RemoteWorkerConnectionCredential,
  "credentialRef" | "vaultVersion"
>;

export interface RemoteWorkerProjection {
  readonly nodeId: string;
  readonly displayName: string;
  readonly enrollmentStatus: WorkerNode["enrollmentStatus"];
  readonly connectionState: WorkerNode["connectionState"];
  readonly runtimeProfiles: readonly PairingRuntimeProfile[];
  readonly lastConnectedAt: string | null;
}

export interface NearbyRemoteWorkerProjection {
  readonly discoveryId: string;
  readonly displayName: string;
  readonly address: string;
  readonly lastSeenAt: string;
}

export interface NearbyRemoteWorkerScanProjection {
  readonly localDiscoveryId: string;
  readonly nearby: readonly NearbyRemoteWorkerProjection[];
}

export interface NearbyRemoteWorkerDiscoveryPort {
  start(): Promise<void>;
  scan(): Promise<readonly NearbyRemoteWorkerObservation[]>;
  close(): Promise<void>;
}

export interface RemoteExecutionCoordinates {
  readonly executionBackendId: string;
  readonly workerNodeId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly capabilityId: string;
}

/** Carries the stable pairing, enrollment or remote-route failure code used by service adapters. */
export class InstalledRemoteExecutionError extends Error {
  override readonly name = "InstalledRemoteExecutionError";
  readonly code: string;

  /** Preserve the same typed reason in the error message and code field. */
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** Owns this installation’s origin and worker roles: pairing custody, qualified capabilities, exact routes, workspace grants and result relay. */
export class InstalledRemoteExecutionCoordinator {
  readonly #remoteRoot: string;
  readonly #catalog: FileRemoteWorkerCatalog;
  readonly #credentials: RemotePairingCredentialStorePort;
  readonly #authority: FileRemoteAgentRouteAuthority;
  readonly #transport: SecureTcpRemoteAgentBackendTransport;
  readonly #originIdentity;
  readonly #workerIdentity;
  readonly #invitationPath: string;
  readonly #pairingCredentialPath: string;
  readonly #qualificationPath: string;
  readonly #trustPath: string;
  readonly #bridge = new RemoteWorkerBridgeProxy();
  readonly #workerWorkspace: FilesystemRemoteWorkerResultWorkspace;
  readonly #workerBackends = new Map<string, ReturnType<InstalledAcpAgentRuntime["remoteWorkerBackend"]>>();
  readonly #originRoutes = new Map<string, InstalledRemoteAgentRoute>();
  readonly #originCoordinates = new Map<string, RemoteExecutionCoordinates>();
  readonly #activeWorkerRoutes = new Map<string, { readonly originPeerId: string; readonly grant: RemoteProjectContextGrant }>();
  #workerSharingEpoch = 0;
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #workerAdmissions = new Set<Promise<boolean>>();
  readonly #workerCapabilityIds = new Set<string>();
  readonly #originSecrets = new Map<string, Uint8Array>();
  readonly #workerSecrets = new Map<string, Uint8Array>();
  #workerCredentialQueue: Promise<unknown> = Promise.resolve();
  readonly #nearbyDiscovery: NearbyRemoteWorkerDiscoveryPort;
  #invitation: WorkerInvitationState;
  #workerCredentials: WorkerPairingCredentialState;
  #qualifications: RemoteSharingQualificationState;
  #runtime: InstalledAcpAgentRuntime | undefined;
  #workerServer: SecureRemoteAgentWorkerServer | undefined;
  #workerServerStarting: { readonly epoch: number; readonly promise: Promise<SecureRemoteAgentWorkerServer> } | undefined;
  #workerResultSealer: RemoteWorkerResultSealer | undefined;

  /** Compose encrypted transport, signed worker output storage, local custody files and nearby discovery from restored identities. */
  private constructor(input: {
    readonly dataRoot: string;
    readonly catalog: FileRemoteWorkerCatalog;
    readonly credentials: RemotePairingCredentialStorePort;
    readonly authority: FileRemoteAgentRouteAuthority;
    readonly originIdentity: Awaited<ReturnType<typeof loadOrCreateRemoteSigningIdentity>>;
    readonly workerIdentity: Awaited<ReturnType<typeof loadOrCreateRemoteSigningIdentity>>;
    readonly invitation: WorkerInvitationState;
    readonly workerCredentials: WorkerPairingCredentialState;
    readonly qualifications: RemoteSharingQualificationState;
    readonly nearbyDiscovery?: NearbyRemoteWorkerDiscoveryPort;
  }) {
    this.#remoteRoot = join(input.dataRoot, "remote-execution");
    this.#catalog = input.catalog;
    this.#credentials = input.credentials;
    this.#authority = input.authority;
    this.#transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: (route) => this.#resolveOriginEndpoint(route),
    });
    this.#originIdentity = input.originIdentity;
    this.#workerIdentity = input.workerIdentity;
    this.#invitation = input.invitation;
    this.#workerCredentials = input.workerCredentials;
    this.#qualifications = input.qualifications;
    this.#invitationPath = join(this.#remoteRoot, "worker-invitation.json");
    this.#pairingCredentialPath = join(
      this.#remoteRoot,
      "worker-pairing-credentials.json",
    );
    this.#qualificationPath = join(
      this.#remoteRoot,
      "remote-sharing-qualifications.json",
    );
    this.#trustPath = join(this.#remoteRoot, "worker-origin-trust.json");
    this.#workerWorkspace = new FilesystemRemoteWorkerResultWorkspace({
      executionRoot: join(this.#remoteRoot, "worker-workspaces"),
      cryptography: new Ed25519RemoteProjectCryptography({
        privateKeyPem: input.workerIdentity.privateKeyPem,
        publicKeys: [input.workerIdentity.publicKeyPem],
      }),
      maximumFileCount: 4_096,
      maximumFileBytes: STANDARD_SINGLE_FILE_BYTES,
    });
    this.#nearbyDiscovery = input.nearbyDiscovery ?? new NearbyRemoteWorkerDiscovery({
      advertisement: () => this.#nearbyAdvertisement(),
    });
  }

  /** Restore Orchestra-owned identities, enrollment/qualification state and native credential caches before rebuilding origin routes. */
  static async open(
    dataRoot: string,
    options: {
      readonly nearbyDiscovery?: NearbyRemoteWorkerDiscoveryPort;
      readonly credentials?: RemotePairingCredentialStorePort;
    } = {},
  ): Promise<InstalledRemoteExecutionCoordinator> {
    if (!isAbsolute(dataRoot)) fail("REMOTE_EXECUTION_DATA_ROOT_INVALID");
    const remoteRoot = join(dataRoot, "remote-execution");
    await mkdir(remoteRoot, { recursive: true });
    const qualificationPath = join(remoteRoot, "remote-sharing-qualifications.json");
    const [originIdentity, workerIdentity, invitation, workerCredentials, qualifications] = await Promise.all([
      loadOrCreateRemoteSigningIdentity(join(remoteRoot, "origin-signing.json")),
      loadOrCreateRemoteSigningIdentity(join(remoteRoot, "worker-signing.json")),
      loadOrCreateInvitation(join(remoteRoot, "worker-invitation.json")),
      loadWorkerPairingCredentialState(join(remoteRoot, "worker-pairing-credentials.json")),
      loadQualificationState(qualificationPath),
    ]);
    const catalog = new FileRemoteWorkerCatalog(remoteRoot);
    await catalog.initialize();
    const authority = new FileRemoteAgentRouteAuthority(join(remoteRoot, "origin-route-authority.json"));
    const coordinator = new InstalledRemoteExecutionCoordinator({
      dataRoot,
      catalog,
      credentials: options.credentials ??
        nativeRemotePairingCredentialStoreFromEnvironment(process.env),
      authority,
      originIdentity,
      workerIdentity,
      invitation,
      workerCredentials,
      qualifications,
      ...(options.nearbyDiscovery === undefined
        ? {}
        : { nearbyDiscovery: options.nearbyDiscovery }),
    });
    await coordinator.#restoreCredentialCaches();
    await coordinator.#loadOriginRoutes();
    return coordinator;
  }

  /** Expose restored enrolled routes for initial ACP runtime composition. */
  initialRemoteRoutes(): readonly InstalledRemoteAgentRoute[] {
    return [...this.#originRoutes.values()];
  }

  /** Resolve the attempt-specific worker bridge environment established during workspace activation. */
  workerEnvironment(attemptId: string): Readonly<Record<string, string>> {
    return this.#bridge.environment(attemptId);
  }

  /** Return a detached exact backend/worker/capability binding for Task dispatch. */
  executionCoordinates(executionBackendId: string): RemoteExecutionCoordinates | undefined {
    const coordinates = this.#originCoordinates.get(executionBackendId);
    return coordinates === undefined ? undefined : structuredClone(coordinates);
  }

  /** Restore only explicitly enabled sharing. Legacy opaque receipts require their former catalog scan. */
  startupRuntimeKinds(): readonly CodingAgentReadinessKind[] {
    if (!this.#invitation.enabled) return [];
    const records = this.#qualifications.records.filter(record => record.status === "qualified" && Date.parse(record.expiresAt) > Date.now());
    if (records.some(record => record.runtimeKind === undefined)) {
      return ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "ollama-local"];
    }
    return [...new Set(records.map(record => record.runtimeKind!))];
  }

  /** Attach the installed runtime once and restart sharing only when enabled with currently qualified capabilities. */
  async attachRuntime(runtime: InstalledAcpAgentRuntime): Promise<void> {
    if (this.#closed) fail("REMOTE_EXECUTION_CLOSED");
    const epoch = this.#workerSharingEpoch;
    if (this.#runtime !== undefined) fail("REMOTE_EXECUTION_RUNTIME_ALREADY_ATTACHED");
    this.#runtime = runtime;
    const candidates = await remoteSharingCandidates(
      runtime,
      this.#invitation.nodeId,
    );
    // Migrate only fingerprint-matching legacy receipts; no new qualification or provider choice.
    let migrated = false;
    const records = this.#qualifications.records.map(record => {
      const candidate = candidates.find(value => value.profile.capabilityId === record.capabilityId && value.fingerprint === record.fingerprint);
      if (record.runtimeKind !== undefined || candidate === undefined) return record;
      migrated = true; return { ...record, runtimeKind: candidate.profile.runtimeKind };
    });
    if (migrated) { this.#qualifications = { schemaVersion: 1, records }; await atomicJson(this.#qualificationPath, this.#qualifications); }
    this.#replaceQualifiedCapabilities(candidates);
    if (this.#invitation.enabled && this.#hasCurrentWorkerCapabilities()) {
      await this.#startWorkerServer(epoch);
      await this.#nearbyDiscovery.start().catch(() => undefined);
    }
  }

  /** Project qualification status for currently advertised local runtime capabilities. */
  async sharingProfiles(): Promise<readonly RemoteSharingProfileProjection[]> {
    const runtime = this.#runtime;
    if (runtime === undefined) return [];
    return this.#projectQualificationCandidates(await remoteSharingCandidates(
      runtime,
      this.#invitation.nodeId,
    ));
  }

  /** Start the authenticated worker listener; discovery is read-only and execution requires an activated exact route. */
  async #startWorkerServer(epoch = this.#workerSharingEpoch): Promise<SecureRemoteAgentWorkerServer> {
    if (this.#closed) fail("REMOTE_EXECUTION_CLOSED");
    if (epoch !== this.#workerSharingEpoch) fail("REMOTE_WORKER_SHARING_STOPPED");
    if (this.#workerServer !== undefined) return this.#workerServer;
    if (this.#workerServerStarting?.epoch === epoch) return this.#workerServerStarting.promise;
    const pending = { epoch, promise: this.#openWorkerServer(epoch) };
    this.#workerServerStarting = pending;
    try { return await pending.promise; }
    finally { if (this.#workerServerStarting === pending) this.#workerServerStarting = undefined; }
  }

  /** Publish a newly bound listener only while the sharing generation that requested it remains current. */
  async #openWorkerServer(epoch: number): Promise<SecureRemoteAgentWorkerServer> {
    if (this.#runtime === undefined) fail("REMOTE_WORKER_NOT_READY");
    const server = await startSecureRemoteAgentWorkerServer({
      host: "0.0.0.0",
      port: this.#invitation.listenPort,
      workerPeerId: this.#invitation.workerPeerId,
      resolveCredential: async (originPeerId, credentialId) => {
        const record = this.#workerCredentials.records.find(
          (candidate) => candidate.credentialId === credentialId,
        );
        if (
          record === undefined ||
          record.state === "revoked" ||
          (record.state === "pending" &&
            Date.parse(record.expiresAt) <= Date.now()) ||
          (record.state === "enrolled" && record.originPeerId !== originPeerId)
        ) return null;
        const secret = this.#workerSecrets.get(credentialId);
        return secret === undefined ? null : new Uint8Array(secret);
      },
      credentialAuthenticated: (originPeerId, credentialId) =>
        this.#recordWorkerCredentialAuthenticated(originPeerId, credentialId),
      backend: (route) => this.#workerBackend(route),
      workspace: this.#workerWorkspace,
      bridge: this.#bridge,
      result: this.#lazyResultCollector(),
      digest: (bytes) => sha256(bytes),
      verifyWorkspace: (input) => {
        const pending = this.#verifyAndActivateWorkspace(input, epoch);
        this.#workerAdmissions.add(pending);
        void pending.then(() => this.#workerAdmissions.delete(pending), () => this.#workerAdmissions.delete(pending));
        return pending;
      },
      releaseWorkspace: async (route) => {
        this.#activeWorkerRoutes.delete(routeKey(route));
        this.#bridge.revoke(route);
      },
      authorize: async ({ principal, route, action, request }) => {
        if (epoch !== this.#workerSharingEpoch || !this.#currentWorkerPrincipal(principal) || !this.#knownWorkerRoute(route)) return "revoked";
        if (
          (action === "health" || action === "capabilities") &&
          route.leaseId.startsWith("discovery:")
        ) return "authorized";
        const owner = this.#activeWorkerRoutes.get(routeKey(route));
        if (owner?.originPeerId !== principal.originPeerId || owner.grant.expiresAtUnixMs <= Date.now()) return "revoked";
        if (action === "start" && (request === undefined ||
            request.binding.tenantId !== TENANT_ID || request.binding.projectId !== owner.grant.projectId ||
            request.binding.taskId !== owner.grant.taskId || request.binding.attemptId !== owner.grant.attemptId ||
            request.manifest.workspace.attemptId !== owner.grant.attemptId || request.capabilityId !== route.capabilityId)) return "revoked";
        return "authorized";
      },
    });
    if (epoch !== this.#workerSharingEpoch) { await server.close(); fail("REMOTE_WORKER_SHARING_STOPPED"); }
    this.#workerServer = server;
    if (this.#invitation.listenPort !== server.port || !this.#invitation.enabled) {
      this.#invitation = {
        ...this.#invitation,
        listenPort: server.port,
        enabled: true,
      };
      await this.#exclusiveWorkerCredentialState(() => atomicJson(this.#invitationPath, this.#invitation));
    }
    if (epoch !== this.#workerSharingEpoch) { await server.close(); fail("REMOTE_WORKER_SHARING_STOPPED"); }
    return server;
  }

  /** Qualify available capabilities and create a seven-day pairing invitation whose secret is held in native custody and the explicit returned code. */
  async pairingCode(advertiseHost?: string): Promise<string> {
    if (this.#closed) fail("REMOTE_EXECUTION_CLOSED");
    const epoch = this.#workerSharingEpoch;
    const runtime = this.#runtime;
    if (runtime === undefined) fail("REMOTE_WORKER_NOT_READY");
    await runtime.readiness.refresh();
    const candidates = await remoteSharingCandidates(
      runtime,
      this.#invitation.nodeId,
    );
    if (candidates.length === 0) fail("REMOTE_WORKER_HAS_NO_AVAILABLE_RUNTIMES");
    await this.#qualifyCandidates(runtime, candidates);
    this.#replaceQualifiedCapabilities(candidates);
    const profiles = candidates
      .filter(({ profile }) => this.#qualifiedWorkerCapability(profile.capabilityId))
      .map(({ profile }) => profile);
    if (profiles.length === 0) fail("REMOTE_WORKER_HAS_NO_QUALIFIED_RUNTIMES");
    const server = await this.#startWorkerServer(epoch);
    await this.#nearbyDiscovery.start().catch(() => undefined);
    const issuedAt = new Date().toISOString();
    await this.#pruneExpiredWorkerCredentials(Date.parse(issuedAt));
    const expiresAt = new Date(
      Date.parse(issuedAt) + INVITATION_LIFETIME_MS,
    ).toISOString();
    const credentialId = randomUUID();
    const sharedSecret = randomPairingSecret();
    let handle: RemotePairingCredentialHandle | undefined;
    try {
      handle = await this.#credentials.create(sharedSecret);
      if (epoch !== this.#workerSharingEpoch) fail("REMOTE_WORKER_SHARING_STOPPED");
      await this.#appendWorkerCredential({
        credentialId,
        originPeerId: null,
        ...handle,
        state: "pending",
        issuedAt,
        expiresAt,
        authenticatedAt: null,
        revokedAt: null,
      }, epoch);
      if (epoch !== this.#workerSharingEpoch) fail("REMOTE_WORKER_SHARING_STOPPED");
      this.#workerSecrets.set(credentialId, new Uint8Array(sharedSecret));
    } catch (error) {
      if (handle !== undefined) {
        await this.#credentials.delete(handle).catch(() => undefined);
      }
      sharedSecret.fill(0);
      throw error;
    }
    const document: PairingDocument = {
      format: FORMAT,
      organizationId: ORGANIZATION_ID,
      nodeId: this.#invitation.nodeId,
      displayName: this.#invitation.displayName,
      host: validateHost(advertiseHost ?? process.env["ORCHESTRA_REMOTE_WORKER_ADVERTISE_HOST"] ?? hostname()),
      port: server.port,
      workerPeerId: this.#invitation.workerPeerId,
      credentialId,
      sharedSecretBase64: sharedSecret.toString("base64"),
      workerSigningPublicKeyId: this.#workerIdentity.keyId,
      workerSigningPublicKeyPem: this.#workerIdentity.publicKeyPem,
      runtimeProfiles: profiles,
      issuedAt,
      expiresAt,
    };
    const bytes = Buffer.from(JSON.stringify(document), "utf8");
    sharedSecret.fill(0);
    if (bytes.byteLength > MAX_PAIRING_BYTES) fail("REMOTE_PAIRING_CODE_BOUNDS");
    return bytes.toString("base64url");
  }

  /** Reuse current qualification evidence, otherwise exercise each exact capability and persist its bounded result and expiry. */
  async #qualifyCandidates(
    runtime: InstalledAcpAgentRuntime,
    candidates: readonly LocalRemoteSharingCandidate[],
  ): Promise<void> {
    const now = new Date();
    for (const candidate of candidates) {
      if (qualificationIsCurrent(
        this.#qualificationFor(candidate.profile.capabilityId),
        candidate,
        now.getTime(),
      )) continue;
      const result = await runtime.qualifyRemoteSharing(
        candidate.profile.capabilityId,
      ).catch(() => ({
        capabilityId: candidate.profile.capabilityId,
        qualified: false,
        reasonCode: "REMOTE_SHARE_QUALIFICATION_FAILED",
      }));
      const exactCapability = result.capabilityId === candidate.profile.capabilityId;
      const qualified = result.qualified && exactCapability;
      const resultReasonCode = /^[A-Z][A-Z0-9_]{1,127}$/u.test(result.reasonCode)
        ? result.reasonCode
        : "REMOTE_SHARE_QUALIFICATION_FAILED";
      const evaluatedAt = new Date().toISOString();
      const record: RemoteSharingQualificationRecord = {
        runtimeKind: candidate.profile.runtimeKind,
        capabilityId: candidate.profile.capabilityId,
        fingerprint: candidate.fingerprint,
        status: qualified ? "qualified" : "failed",
        reasonCode: qualified
          ? "REMOTE_SHARE_QUALIFIED"
          : exactCapability
          ? resultReasonCode
          : "REMOTE_SHARE_QUALIFICATION_CAPABILITY_MISMATCH",
        evaluatedAt,
        expiresAt: new Date(
          Date.parse(evaluatedAt) + QUALIFICATION_LIFETIME_MS,
        ).toISOString(),
      };
      this.#qualifications = {
        schemaVersion: 1,
        records: [
          ...this.#qualifications.records.filter(
            ({ capabilityId }) => capabilityId !== record.capabilityId,
          ),
          record,
        ].sort((left, right) => left.capabilityId.localeCompare(right.capabilityId)),
      };
      await atomicJson(this.#qualificationPath, this.#qualifications);
    }
  }

  /** Rebuild the worker allow-list from successful, unexpired qualifications with matching capability fingerprints. */
  #replaceQualifiedCapabilities(
    candidates: readonly LocalRemoteSharingCandidate[],
  ): void {
    this.#workerCapabilityIds.clear();
    const now = Date.now();
    for (const candidate of candidates) {
      if (qualificationIsCurrent(
        this.#qualificationFor(candidate.profile.capabilityId),
        candidate,
        now,
      )) {
        this.#workerCapabilityIds.add(candidate.profile.capabilityId);
      }
    }
  }

  /** Distinguish missing, failed and stale qualification evidence for the sharing settings view. */
  #projectQualificationCandidates(
    candidates: readonly LocalRemoteSharingCandidate[],
  ): readonly RemoteSharingProfileProjection[] {
    const now = Date.now();
    return candidates.map((candidate) => {
      const record = this.#qualificationFor(candidate.profile.capabilityId);
      const exactFingerprint = record?.fingerprint === candidate.fingerprint;
      const expired = record !== undefined && Date.parse(record.expiresAt) <= now;
      const qualificationStatus = record === undefined
        ? "qualificationRequired" as const
        : !exactFingerprint || expired
          ? "stale" as const
          : record.status;
      return {
        ...candidate.profile,
        qualificationStatus,
        reasonCode: record?.reasonCode ?? null,
        evaluatedAt: record?.evaluatedAt ?? null,
        expiresAt: record?.expiresAt ?? null,
      };
    });
  }

  /** Find retained qualification evidence for one capability ID. */
  #qualificationFor(
    capabilityId: string,
  ): RemoteSharingQualificationRecord | undefined {
    return this.#qualifications.records.find(
      (record) => record.capabilityId === capabilityId,
    );
  }

  /** Require both current allow-list membership and an unexpired successful qualification. */
  #qualifiedWorkerCapability(capabilityId: string): boolean {
    const record = this.#qualificationFor(capabilityId);
    return this.#workerCapabilityIds.has(capabilityId) &&
      record?.status === "qualified" &&
      Date.parse(record.expiresAt) > Date.now();
  }

  /** Check whether any allowed capability still has valid qualification evidence. */
  #hasCurrentWorkerCapabilities(): boolean {
    return [...this.#workerCapabilityIds].some((capabilityId) =>
      this.#qualifiedWorkerCapability(capabilityId)
    );
  }

  /** Decode the explicit pairing invitation and clear the temporary decoded secret after import. */
  async importAndApprove(pairingCode: string): Promise<RemoteWorkerProjection> {
    const document = parsePairingCode(pairingCode);
    const sharedSecret = decodeSecret(document.sharedSecretBase64);
    try {
      return await this.#importAndApproveDocument(document, sharedSecret);
    } finally {
      sharedSecret.fill(0);
    }
  }

  /** Verify the endpoint and identity, commit enrollment/capability facts, store the native credential and install exact origin routes. */
  async #importAndApproveDocument(
    document: PairingDocument,
    sharedSecret: Uint8Array,
  ): Promise<RemoteWorkerProjection> {
    const now = new Date().toISOString();
    if (Date.parse(document.expiresAt) <= Date.parse(now)) fail("REMOTE_PAIRING_CODE_EXPIRED");
    if (document.organizationId !== ORGANIZATION_ID) fail("REMOTE_PAIRING_ORGANIZATION_MISMATCH");
    const endpointMetadata: RemoteWorkerEndpointMetadata = {
      organizationId: ORGANIZATION_ID,
      nodeId: document.nodeId,
      workerPeerId: document.workerPeerId,
      originPeerId: localOriginPeerId(this.#originIdentity.keyId),
      credentialId: document.credentialId,
      host: document.host,
      port: document.port,
      workerSigningPublicKeyId: document.workerSigningPublicKeyId,
      workerSigningPublicKeyPem: document.workerSigningPublicKeyPem,
      runtimeProfiles: document.runtimeProfiles,
      importedAt: now,
      revokedAt: null,
    };
    // Endpoint authentication precedes enrollment. Catalog transitions and native credential changes remain separate durable operations.
    await this.#verifyEndpoint(endpointMetadata, sharedSecret);
    const existing = await this.#catalog.loadWorker({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      nodeId: document.nodeId,
    });
    if (existing !== null && existing.identity.peerId !== document.workerPeerId) {
      fail("REMOTE_PAIRING_IDENTITY_CHANGED");
    }
    if (existing?.enrollmentStatus === "revoked") {
      fail("REMOTE_WORKER_REENROLLMENT_REQUIRES_NEW_IDENTITY");
    }
    if (existing?.enrollmentStatus === "suspended") {
      fail("REMOTE_WORKER_ENROLLMENT_SUSPENDED");
    }
    let enrolledWorker = existing;
    if (enrolledWorker === null) {
      enrolledWorker = discoverWorker({
        nodeId: document.nodeId,
        organizationId: ORGANIZATION_ID,
        ownerPrincipalId: "local-user",
        displayName: document.displayName,
        identity: {
          peerId: document.workerPeerId,
          algorithm: "ed25519",
          publicKeyDigest: document.workerSigningPublicKeyId,
          generation: 1,
          issuedAt: document.issuedAt,
        },
      });
      await requireSaved(this.#catalog.saveWorker({
        tenantId: TENANT_ID,
        worker: enrolledWorker,
        expectedVersion: 0,
      }));
    }
    if (enrolledWorker.enrollmentStatus === "discovered") {
      const priorVersion = enrolledWorker.version;
      enrolledWorker = requestWorkerEnrollment(enrolledWorker, {
        expectedVersion: priorVersion,
      });
      await requireSaved(this.#catalog.saveWorker({
        tenantId: TENANT_ID,
        worker: enrolledWorker,
        expectedVersion: priorVersion,
      }));
    }
    if (enrolledWorker.enrollmentStatus === "pendingApproval") {
      const priorVersion = enrolledWorker.version;
      enrolledWorker = approveWorkerEnrollment(enrolledWorker, {
        expectedVersion: priorVersion,
        enrollmentId: `enrollment:${document.nodeId}`,
        scope: { kind: "organization", organizationId: ORGANIZATION_ID },
        trustLevel: "organizationUnmanaged",
        approvedProjectIds: [],
        allowedRoleIds: ["project-manager", "consultant"],
        securityLabels: ["local-network"],
        dataResidencies: ["worker-local"],
        approvedByHumanId: "local-user",
        approvalRef: `pairing:${document.workerPeerId}`,
        approvedAt: now,
      });
      await requireSaved(this.#catalog.saveWorker({
        tenantId: TENANT_ID,
        worker: enrolledWorker,
        expectedVersion: priorVersion,
      }));
    }
    if (enrolledWorker.enrollmentStatus !== "enrolled") {
      fail("REMOTE_WORKER_ENROLLMENT_INVALID");
    }
    let priorVersion = enrolledWorker.version;
    enrolledWorker = publishRemoteCapabilitySnapshot(enrolledWorker, {
      expectedVersion: priorVersion,
      snapshot: capabilitySnapshot(
        document,
        now,
        (enrolledWorker.capabilitySnapshot?.snapshotGeneration ?? 0) + 1,
      ),
    });
    await requireSaved(this.#catalog.saveWorker({
      tenantId: TENANT_ID,
      worker: enrolledWorker,
      expectedVersion: priorVersion,
    }));
    priorVersion = enrolledWorker.version;
    enrolledWorker = recordWorkerConnection(enrolledWorker, {
      expectedVersion: priorVersion,
      peerId: document.workerPeerId,
      peerGeneration: enrolledWorker.identity.generation,
      connectedAt: now,
      state: "online",
    });
    await requireSaved(this.#catalog.saveWorker({
      tenantId: TENANT_ID,
      worker: enrolledWorker,
      expectedVersion: priorVersion,
    }));
    const oldEndpoint = await this.#catalog.loadEndpoint({
      organizationId: ORGANIZATION_ID,
      nodeId: document.nodeId,
    });
    const handle = await this.#credentials.create(sharedSecret);
    const endpoint: RemoteWorkerConnectionCredential = {
      ...endpointMetadata,
      ...handle,
    };
    if (
      oldEndpoint !== null &&
      (oldEndpoint.credentialRef !== handle.credentialRef ||
        oldEndpoint.vaultVersion !== handle.vaultVersion)
    ) {
      try {
        await this.#credentials.delete(oldEndpoint);
        const oldKey = originSecretKey(
          oldEndpoint.organizationId,
          oldEndpoint.nodeId,
        );
        this.#originSecrets.get(oldKey)?.fill(0);
        this.#originSecrets.delete(oldKey);
      } catch (error) {
        await this.#credentials.delete(handle).catch(() => undefined);
        throw error;
      }
    }
    try {
      const savedEndpoint = await this.#catalog.saveEndpoint({
        endpoint,
        expectedPeerId: existing?.identity.peerId ?? null,
      });
      if (savedEndpoint !== "saved") fail("REMOTE_PAIRING_ENDPOINT_CONFLICT");
      const key = originSecretKey(endpoint.organizationId, endpoint.nodeId);
      const priorSecret = this.#originSecrets.get(key);
      priorSecret?.fill(0);
      this.#originSecrets.set(key, new Uint8Array(sharedSecret));
    } catch (error) {
      await this.#credentials.delete(handle).catch(() => undefined);
      throw error;
    }
    for (const profile of document.runtimeProfiles) {
      const route = this.#createOriginRoute(endpoint, profile, document.displayName);
      if (!this.#originRoutes.has(route.executionBackendId)) {
        this.#originRoutes.set(route.executionBackendId, route);
        this.#runtime?.addRemoteRoute(route);
      }
    }
    const worker = await this.#catalog.loadWorker({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      nodeId: document.nodeId,
    });
    if (worker === null) fail("REMOTE_PAIRING_WORKER_NOT_FOUND");
    return projectWorker(worker, endpoint.runtimeProfiles ?? []);
  }

  /** Join durable enrollment with a current endpoint health observation for each saved worker. */
  async listWorkers(): Promise<readonly RemoteWorkerProjection[]> {
    const workers = await this.#catalog.listWorkers({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    });
    return Promise.all(workers.map(async (worker) => {
      const endpoint = await this.#catalog.loadEndpoint({
        organizationId: ORGANIZATION_ID,
        nodeId: worker.nodeId,
      });
      const online = endpoint !== null && endpoint.revokedAt === null
        ? await this.#endpointReady(endpoint)
        : false;
      return projectWorker(
        worker,
        endpoint?.runtimeProfiles ?? [],
        online ? "online" : "offline",
      );
    }));
  }

  /** Return discovery-only computer labels and addresses without granting pairing or execution authority. */
  async scanNearbyWorkers(): Promise<NearbyRemoteWorkerScanProjection> {
    let observations: readonly NearbyRemoteWorkerObservation[];
    try {
      observations = await this.#nearbyDiscovery.scan();
    } catch {
      fail("REMOTE_WORKER_DISCOVERY_UNAVAILABLE");
    }
    return {
      localDiscoveryId: this.#nearbyDiscoveryId(),
      nearby: observations.map((observation) => ({
        ...observation,
        displayName: `Orchestra computer ${observation.discoveryId.slice(-4).toUpperCase()}`,
      })),
    };
  }

  /** Persist origin-side revocation, remove installed routes and sessions, clear the cached secret and delete its native credential. */
  async revoke(nodeId: string): Promise<void> {
    const worker = await this.#catalog.loadWorker({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      nodeId,
    });
    const endpoint = await this.#catalog.loadEndpoint({ organizationId: ORGANIZATION_ID, nodeId });
    if (worker === null || endpoint === null) fail("REMOTE_WORKER_NOT_FOUND");
    const now = new Date().toISOString();
    const revoked = worker.enrollmentStatus === "revoked"
      ? worker
      : revokeWorkerEnrollment(worker, {
          expectedVersion: worker.version,
          revokedAt: now,
          approvedByHumanId: "local-user",
        });
    if (revoked !== worker) {
      await requireSaved(this.#catalog.saveWorker({
        tenantId: TENANT_ID,
        worker: revoked,
        expectedVersion: worker.version,
      }));
    }
    if ((await this.#catalog.saveEndpoint({
      endpoint: { ...endpoint, revokedAt: now },
      expectedPeerId: endpoint.workerPeerId,
    })) !== "saved") fail("REMOTE_WORKER_REVOKE_CONFLICT");
    for (const profile of endpoint.runtimeProfiles ?? []) {
      const executionBackendId = remoteExecutionBackendId(nodeId, profile.capabilityId);
      this.#originRoutes.delete(executionBackendId);
      this.#originCoordinates.delete(executionBackendId);
      await this.#runtime?.removeRemoteRoute(executionBackendId);
    }
    const secretKey = originSecretKey(endpoint.organizationId, endpoint.nodeId);
    this.#originSecrets.get(secretKey)?.fill(0);
    this.#originSecrets.delete(secretKey);
    await this.#credentials.delete(endpoint);
  }

  /** Stop worker execution and sharing, revoke pairing credentials, and rotate discovery identity; this differs from ordinary app shutdown. */
  async stopSharing(): Promise<void> {
    const server = this.#workerServer;
    this.#workerServer = undefined;
    // Revoke before waiting for network or provider cleanup; no pending admission can reactivate this generation.
    this.#workerSharingEpoch += 1;
    this.#activeWorkerRoutes.clear();
    this.#bridge.revokeAll();
    const stopping = Promise.allSettled([
      ...(server === undefined ? [] : [server.close()]),
      ...(this.#workerServerStarting === undefined ? [] : [this.#workerServerStarting.promise.catch(() => undefined)]),
      ...[...this.#workerBackends.values()].map((backend) => backend.closeAll()),
    ]);
    this.#workerBackends.clear();
    for (const secret of this.#workerSecrets.values()) secret.fill(0);
    this.#workerSecrets.clear();
    this.#invitation = {
      ...this.#invitation,
      discoverySaltBase64: randomBytes(32).toString("base64"),
      listenPort: 0,
      enabled: false,
      createdAt: new Date().toISOString(),
    };
    const revokedAt = new Date().toISOString();
    const records = await this.#exclusiveWorkerCredentialState(async () => {
      const revoked = this.#workerCredentials.records.map((record) => ({
        ...record,
        state: "revoked" as const,
        revokedAt,
      }));
      const next = { schemaVersion: 1 as const, records: revoked };
      await atomicJson(this.#pairingCredentialPath, next);
      this.#workerCredentials = next;
      return revoked;
    });
    const deletions = await Promise.allSettled(records.map((record) =>
      this.#credentials.delete(record)
    ));
    for (const secret of this.#workerSecrets.values()) secret.fill(0);
    this.#workerSecrets.clear();
    await this.#exclusiveWorkerCredentialState(() => atomicJson(this.#invitationPath, this.#invitation));
    if (deletions.some(({ status }) => status === "rejected")) {
      fail("REMOTE_PAIRING_CREDENTIAL_DELETE_FAILED");
    }
    await boundedWorkerStop(stopping);
  }

  /** Permanently fence admission before joining teardown; ordinary shutdown preserves durable enrollment. */
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    this.#workerSharingEpoch += 1;
    const server = this.#workerServer;
    this.#workerServer = undefined;
    this.#activeWorkerRoutes.clear();
    this.#bridge.revokeAll();
    // A workspace verification can still be awaiting its bridge listener. Close that listener
    // after every already-entered admission settles so none can outlive coordinator shutdown.
    const admissions = Promise.allSettled([...this.#workerAdmissions]);
    const stopping = Promise.allSettled([
      this.#nearbyDiscovery.close(),
      ...(server === undefined ? [] : [server.close()]),
      ...(this.#workerServerStarting === undefined ? [] : [this.#workerServerStarting.promise.catch(() => undefined)]),
      admissions.then(() => this.#bridge.close()),
      ...[...this.#workerBackends.values()].map((backend) => backend.closeAll()),
    ]);
    this.#workerBackends.clear();
    for (const secret of this.#originSecrets.values()) secret.fill(0);
    for (const secret of this.#workerSecrets.values()) secret.fill(0);
    this.#originSecrets.clear();
    this.#workerSecrets.clear();
    this.#closing = boundedWorkerStop(stopping);
    return this.#closing;
  }

  /** Advertise only while sharing is enabled, the listener exists and at least one qualification remains current. */
  #nearbyAdvertisement(): NearbyRemoteWorkerAdvertisement | null {
    return this.#invitation.enabled &&
      this.#workerServer !== undefined &&
      this.#hasCurrentWorkerCapabilities()
      ? { discoveryId: this.#nearbyDiscoveryId() }
      : null;
  }

  /** Derive a salted discovery identifier that changes when sharing is reset. */
  #nearbyDiscoveryId(): string {
    return createHash("sha256")
      .update("orchestra.nearby-worker-discovery.v1\0", "utf8")
      .update(this.#invitation.nodeId, "utf8")
      .update("\0", "utf8")
      .update(decodeSecret(this.#invitation.discoverySaltBase64))
      .digest("hex")
      .slice(0, 12);
  }

  /** Materialize non-revoked native credentials; missing custody disables only the corresponding route or invitation. */
  async #restoreCredentialCaches(): Promise<void> {
    const workers = await this.#catalog.listWorkers({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    });
    for (const worker of workers) {
      const endpoint = await this.#catalog.loadEndpoint({
        organizationId: ORGANIZATION_ID,
        nodeId: worker.nodeId,
      });
      if (endpoint === null || endpoint.revokedAt !== null) continue;
      try {
        const secret = await this.#credentials.materialize(endpoint);
        validateMaterializedSecret(secret);
        this.#originSecrets.set(
          originSecretKey(endpoint.organizationId, endpoint.nodeId),
          secret,
        );
      } catch {
        // Missing native custody makes only this remote route unavailable.
      }
    }
    const now = Date.now();
    for (const record of this.#workerCredentials.records) {
      if (
        record.state === "revoked" ||
        (record.state === "pending" && Date.parse(record.expiresAt) <= now)
      ) continue;
      try {
        const secret = await this.#credentials.materialize(record);
        validateMaterializedSecret(secret);
        this.#workerSecrets.set(record.credentialId, secret);
      } catch {
        // The listener remains fail-closed for an unavailable exact credential.
      }
    }
  }

  /** Resolve the exact non-revoked worker peer and cached credential before an authenticated transport request. */
  async #resolveOriginEndpoint(
    route: RemoteAgentBackendRoute,
  ): Promise<SecureRemoteAgentEndpoint> {
    const endpoint = await this.#catalog.loadEndpoint({
      organizationId: route.organizationId,
      nodeId: route.workerNodeId,
    });
    const secret = endpoint === null
      ? undefined
      : this.#originSecrets.get(originSecretKey(
          endpoint.organizationId,
          endpoint.nodeId,
        ));
    if (
      endpoint === null ||
      endpoint.revokedAt !== null ||
      endpoint.workerPeerId !== route.workerPeerId ||
      secret === undefined
    ) fail("REMOTE_WORKER_ENDPOINT_UNAVAILABLE");
    return {
      host: endpoint.host,
      port: endpoint.port,
      originPeerId: endpoint.originPeerId,
      workerPeerId: endpoint.workerPeerId,
      credentialId: endpoint.credentialId,
      sharedSecret: new Uint8Array(secret),
    };
  }

  /** Serialize addition of a unique credential record within the 256-record limit. */
  async #appendWorkerCredential(
    record: WorkerPairingCredentialRecord,
    epoch: number,
  ): Promise<void> {
    await this.#exclusiveWorkerCredentialState(async () => {
      if (epoch !== this.#workerSharingEpoch) fail("REMOTE_WORKER_SHARING_STOPPED");
      if (
        this.#workerCredentials.records.length >= 256 ||
        this.#workerCredentials.records.some(
          ({ credentialId }) => credentialId === record.credentialId,
        )
      ) fail("REMOTE_PAIRING_CREDENTIAL_BOUNDS");
      const next = {
        schemaVersion: 1,
        records: [...this.#workerCredentials.records, structuredClone(record)],
      } as const;
      await atomicJson(this.#pairingCredentialPath, next);
      this.#workerCredentials = next;
    });
  }

  /** Bind an unexpired invitation to its first origin and rotate prior credentials enrolled to that same origin. */
  async #recordWorkerCredentialAuthenticated(
    originPeerId: string,
    credentialId: string,
  ): Promise<void> {
    await this.#exclusiveWorkerCredentialState(async () => {
      const current = this.#workerCredentials.records.find(
        (record) => record.credentialId === credentialId,
      );
      if (current === undefined) fail("REMOTE_PAIRING_CREDENTIAL_UNAVAILABLE");
      if (current.state === "revoked") fail("REMOTE_PAIRING_CREDENTIAL_REVOKED");
      if (current.state === "enrolled") {
        if (current.originPeerId !== originPeerId) {
          fail("REMOTE_PAIRING_CREDENTIAL_ORIGIN_MISMATCH");
        }
        return;
      }
      const authenticatedAt = new Date().toISOString();
      if (Date.parse(current.expiresAt) <= Date.parse(authenticatedAt)) {
        fail("REMOTE_PAIRING_CODE_EXPIRED");
      }
      const rotated = this.#workerCredentials.records.filter(
        (record) => record.state === "enrolled" &&
          record.originPeerId === originPeerId &&
          record.credentialId !== credentialId,
      );
      for (const record of rotated) {
        await this.#credentials.delete(record);
      }
      const rotatedIds = new Set(rotated.map((record) => record.credentialId));
      for (const record of rotated) {
        this.#workerSecrets.get(record.credentialId)?.fill(0);
        this.#workerSecrets.delete(record.credentialId);
      }
      const records = this.#workerCredentials.records
        .filter((record) => !rotatedIds.has(record.credentialId))
        .map((record) => record.credentialId === credentialId
          ? {
              ...record,
              originPeerId,
              state: "enrolled" as const,
              authenticatedAt,
            }
          : record);
      const next = { schemaVersion: 1 as const, records };
      await atomicJson(this.#pairingCredentialPath, next);
      this.#workerCredentials = next;
    });
  }

  /** Remove expired pending/revoked credentials; retain revoked metadata if native deletion fails so a later pass can retry. */
  async #pruneExpiredWorkerCredentials(nowUnixMs: number): Promise<void> {
    await this.#exclusiveWorkerCredentialState(async () => {
      const retained: WorkerPairingCredentialRecord[] = [];
      let changed = false;
      for (const record of this.#workerCredentials.records) {
        const expired = record.state === "pending" &&
          Date.parse(record.expiresAt) <= nowUnixMs;
        if (!expired && record.state !== "revoked") {
          retained.push(record);
          continue;
        }
        const secret = this.#workerSecrets.get(record.credentialId);
        secret?.fill(0);
        this.#workerSecrets.delete(record.credentialId);
        try {
          await this.#credentials.delete(record);
          changed = true;
        } catch {
          retained.push({
            ...record,
            state: "revoked",
            revokedAt: record.revokedAt ?? new Date(nowUnixMs).toISOString(),
          });
          changed ||= expired || record.state !== "revoked";
        }
      }
      if (retained.length >= 256) fail("REMOTE_PAIRING_CREDENTIAL_BOUNDS");
      if (changed || retained.length !== this.#workerCredentials.records.length) {
        const next = { schemaVersion: 1 as const, records: retained };
        await atomicJson(this.#pairingCredentialPath, next);
        this.#workerCredentials = next;
      }
    });
  }

  /** Serialize credential-state mutations within this coordinator and keep the queue usable after a failed operation. */
  #exclusiveWorkerCredentialState<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#workerCredentialQueue.then(operation, operation);
    this.#workerCredentialQueue = result.catch(() => undefined);
    return result;
  }

  /** Restore routes only for enrolled workers with non-revoked endpoints and materialized native secrets. */
  async #loadOriginRoutes(): Promise<void> {
    const workers = await this.#catalog.listWorkers({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID });
    for (const worker of workers) {
      if (worker.enrollmentStatus !== "enrolled") continue;
      const endpoint = await this.#catalog.loadEndpoint({ organizationId: ORGANIZATION_ID, nodeId: worker.nodeId });
      if (
        endpoint === null ||
        endpoint.revokedAt !== null ||
        !this.#originSecrets.has(originSecretKey(
          endpoint.organizationId,
          endpoint.nodeId,
        ))
      ) continue;
      for (const profile of endpoint.runtimeProfiles ?? []) {
        const route = this.#createOriginRoute(endpoint, profile, worker.displayName);
        this.#originRoutes.set(route.executionBackendId, route);
      }
    }
  }

  /** Compose an exact remote backend with durable sessions, signed workspace provisioning, result reception and an attempt-bound bridge relay. */
  #createOriginRoute(
    endpoint: RemoteWorkerConnectionCredential,
    profile: PairingRuntimeProfile,
    workerDisplayName: string,
  ): InstalledRemoteAgentRoute {
    const executionBackendId = remoteExecutionBackendId(endpoint.nodeId, profile.capabilityId);
    this.#originCoordinates.set(executionBackendId, {
      executionBackendId,
      workerNodeId: endpoint.nodeId,
      workerPeerId: endpoint.workerPeerId,
      runtimeId: profile.runtimeId,
      capabilityId: profile.capabilityId,
    });
    const discoveryRoute = discoveryRouteFor(endpoint, profile);
    const backend = new RemoteAgentBackend({
      backendId: executionBackendId,
      discoveryRoute,
      authority: this.#authority,
      transport: this.#transport,
      sessions: new FileRemoteAgentBackendSessionStore(join(
        this.#remoteRoot,
        "origin-sessions",
        `${safeName(executionBackendId)}.json`,
      )),
      nextId: randomUUID,
    });
    const cryptography = new Ed25519RemoteProjectCryptography({
      privateKeyPem: this.#originIdentity.privateKeyPem,
      publicKeys: [
        this.#originIdentity.publicKeyPem,
        endpoint.workerSigningPublicKeyPem,
      ],
    });
    const receiver = new RemoteOriginResultReceiver({
      stateRoot: join(this.#remoteRoot, "origin-results", safeName(endpoint.nodeId)),
      cryptography,
    });
    const provisioner = new RemoteTaskWorkspaceProvisioner({
      organizationId: ORGANIZATION_ID,
      workerNodeId: endpoint.nodeId,
      workerPeerId: endpoint.workerPeerId,
      executionBackendId,
      projectLeadAgentId: "agent:project-lead",
      stateRoot: join(this.#remoteRoot, "origin-provision", safeName(endpoint.nodeId)),
      cryptography,
      originSigningPublicKeyPem: this.#originIdentity.publicKeyPem,
      transport: this.#transport,
      authority: this.#authority,
      resolveCapability: async (config) => exactCapability(
        await backend.capabilities(),
        profile,
        config.profile.target.configuredModel,
      ),
    });
    return {
      executionBackendId,
      backend,
      readiness: {
        runtimeKind: profile.runtimeKind,
        executionBackendId,
        connectionMode: "managedGateway",
        displayName: `${workerDisplayName} · ${profile.displayName}`,
        state: "available",
        reason: "authenticated",
        ...(profile.version === null ? {} : { version: profile.version }),
        ...(profile.configuredModel === null ? {} : { configuredModel: profile.configuredModel }),
      },
      provision: async (config) => {
        const provisioned = await provisioner.provision(config);
        const controller = new AbortController();
        const relay = this.#transport.relayBridge({
          route: provisioned.route,
          signal: controller.signal,
          handle: (request) => this.#handleOriginBridge({
            request,
            config,
            provisioned,
            receiver,
          }),
        });
        relay.catch(() => undefined);
        return {
          cwd: provisioned.cwd,
          release: async () => {
            controller.abort();
            await provisioned.release();
            await Promise.allSettled([
              relay,
              this.#transport.releaseWorkspace(provisioned.route),
            ]);
          },
        };
      },
    };
  }

  /** Authenticate the pairing endpoint and require every advertised runtime/capability/model tuple to remain present. */
  async #verifyEndpoint(
    endpoint: RemoteWorkerEndpointMetadata,
    sharedSecret: Uint8Array,
  ): Promise<void> {
    const transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: endpoint.host,
        port: endpoint.port,
        originPeerId: endpoint.originPeerId,
        workerPeerId: endpoint.workerPeerId,
        credentialId: endpoint.credentialId,
        sharedSecret: new Uint8Array(sharedSecret),
      }),
    });
    for (const profile of endpoint.runtimeProfiles ?? []) {
      const route = discoveryRouteFor(endpoint, profile);
      const health = await transport.invoke({
        route,
        commandId: `pairing-health:${randomUUID()}`,
        idempotencyKey: `pairing-health:${randomUUID()}`,
        command: { kind: "health" },
      });
      if (health.kind !== "health" || health.health.status !== "ready") {
        fail("REMOTE_PAIRING_WORKER_NOT_READY");
      }
      const capabilities = await transport.invoke({
        route,
        commandId: `pairing-capabilities:${randomUUID()}`,
        idempotencyKey: `pairing-capabilities:${randomUUID()}`,
        command: { kind: "capabilities" },
      });
      if (
        capabilities.kind !== "capabilities" ||
        !capabilities.capabilities.some((capability) =>
          capability.capabilityId === profile.capabilityId &&
          capability.runtime.runtimeId === profile.runtimeId &&
          (profile.configuredModel === null || capability.modelId === profile.configuredModel)
        )
      ) fail("REMOTE_PAIRING_RUNTIME_CHANGED");
    }
  }

  /** Probe the first saved profile’s discovery route for a current worker-list health indicator. */
  async #endpointReady(endpoint: RemoteWorkerConnectionCredential): Promise<boolean> {
    const profile = endpoint.runtimeProfiles?.[0];
    if (profile === undefined) return false;
    try {
      const response = await this.#transport.invoke({
        route: discoveryRouteFor(endpoint, profile),
        commandId: `worker-list-health:${randomUUID()}`,
        idempotencyKey: `worker-list-health:${randomUUID()}`,
        command: { kind: "health" },
      });
      return response.kind === "health" && response.health.status === "ready";
    } catch {
      return false;
    }
  }

  /** Receive signed worker output before submissions or Preview publication, then forward the request with the origin’s scoped bridge credential. */
  async #handleOriginBridge(input: {
    readonly request: RemoteBridgeRequest;
    readonly config: Parameters<InstalledRemoteAgentRoute["provision"]>[0];
    readonly provisioned: Awaited<ReturnType<RemoteTaskWorkspaceProvisioner["provision"]>>;
    readonly receiver: RemoteOriginResultReceiver;
  }): Promise<RemoteBridgeResponse> {
    const base = input.config.env["ORCHESTRA_AGENT_BRIDGE_URL"];
    const token = input.config.env["ORCHESTRA_AGENT_BRIDGE_TOKEN"];
    if (base === undefined || token === undefined) fail("REMOTE_ORIGIN_BRIDGE_AUTHORITY_MISSING");
    const body = Buffer.from(input.request.bodyBase64, "base64");
    const parsed = parseJsonObject(body);
    const resultRequired =
      (input.request.path === "/agent/v1/updates" && parsed?.["kind"] === "submission") ||
      (input.request.method === "POST" && (
        input.request.path === "/agent/v1/delivery-preview/static" ||
        input.request.path === "/agent/v1/delivery-preview/node"
      ));
    // A submitted completion or Preview must not reach the origin before the corresponding worker files arrive.
    if (resultRequired) {
      const marker = typeof parsed?.["idempotencyKey"] === "string"
        ? parsed["idempotencyKey"]
        : sha256(body);
      const summary = typeof parsed?.["summary"] === "string"
        ? parsed["summary"]
        : input.request.path;
      const collection = await this.#transport.collectResult({
        route: input.provisioned.route,
        request: {
          attemptId: input.provisioned.grant.attemptId,
          manifestId: `result:${input.provisioned.grant.attemptId}:${safeName(marker).slice(0, 64)}`,
          taskNotificationMessageId: `remote-notification:${safeName(marker).slice(0, 96)}`,
          chunkByteLimit: 1024 * 1024,
          checkpointId: null,
          outputSummarySha256: sha256(summary),
          checkRefs: [],
          evidenceRefs: [],
          artifactRefs: [],
          workerCommitSha: null,
        },
      });
      await input.receiver.receive({
        route: input.provisioned.route,
        grant: input.provisioned.grant,
        projectPackage: input.provisioned.projectPackage,
        originWorkspacePath: input.config.cwd,
        ...(input.config.additionalWritableDirectories?.[0] === undefined
          ? {}
          : { originOutputPath: input.config.additionalWritableDirectories[0] }),
        collection,
      });
    }
    const response = await fetch(new URL(input.request.path, base), {
      method: input.request.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(input.request.contentType === null ? {} : { "Content-Type": input.request.contentType }),
        ...(input.request.path.startsWith("/agent/v1/mcp/") ? { Accept: "application/json, text/event-stream" } : {}),
      },
      ...(input.request.method === "GET" ? {} : { body }),
      cache: "no-store",
    });
    return {
      statusCode: response.status,
      contentType: response.headers.get("content-type") ?? "application/json",
      bodyBase64: Buffer.from(await response.arrayBuffer()).toString("base64"),
    };
  }

  /** Require this worker’s organization, node, peer and currently qualified capability. */
  #knownWorkerRoute(route: RemoteAgentBackendRoute): boolean {
    return route.organizationId === ORGANIZATION_ID &&
      route.workerNodeId === this.#invitation.nodeId &&
      route.workerPeerId === this.#invitation.workerPeerId &&
      this.#qualifiedWorkerCapability(route.capabilityId);
  }

  /** Cache a worker backend restricted to the exact qualified capability in the route. */
  #workerBackend(route: RemoteAgentBackendRoute) {
    const runtime = this.#runtime;
    if (runtime === undefined || !this.#knownWorkerRoute(route)) fail("REMOTE_WORKER_ROUTE_INVALID");
    const backendId = remoteExecutionBackendId(route.workerNodeId, route.capabilityId);
    let backend = this.#workerBackends.get(backendId);
    if (backend === undefined) {
      backend = runtime.remoteWorkerBackend(backendId, [route.capabilityId]);
      this.#workerBackends.set(backendId, backend);
    }
    return backend;
  }

  /** Recheck the credential on every operation so rotation invalidates already-authenticated old connections. */
  #currentWorkerPrincipal(principal: SecureRemoteAgentPrincipal): boolean {
    return !this.#closed && this.#workerCredentials.records.some((record) => record.state === "enrolled" &&
      record.credentialId === principal.credentialId && record.originPeerId === principal.originPeerId);
  }

  /** Validate the signed context package, pin the origin key, register its Task bridge and activate the exact route. */
  async #verifyAndActivateWorkspace(input: {
    readonly principal: SecureRemoteAgentPrincipal;
    readonly route: RemoteAgentBackendRoute;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
    readonly originSigningPublicKeyPem: string;
  }, epoch: number): Promise<boolean> {
    const current = () => epoch === this.#workerSharingEpoch && this.#currentWorkerPrincipal(input.principal);
    if (!current() || !this.#knownWorkerRoute(input.route) ||
        input.principal.originPeerId !== localOriginPeerId(remotePublicKeyId(input.originSigningPublicKeyPem))) return false;
    const prior = this.#activeWorkerRoutes.get(routeKey(input.route));
    if (prior !== undefined && prior.originPeerId !== input.principal.originPeerId) return false;
    const cryptography = new Ed25519RemoteProjectCryptography({
      privateKeyPem: this.#workerIdentity.privateKeyPem,
      publicKeys: [
        this.#workerIdentity.publicKeyPem,
        input.originSigningPublicKeyPem,
      ],
    });
    try {
      validateRemoteProjectContextGrant({
        grant: input.grant,
        manifest: input.projectPackage,
        policy: contextPolicyFor(input.grant, input.projectPackage),
        cryptography,
        observedAtUnixMs: Date.now(),
      });
    } catch {
      return false;
    }
    await pinOriginKey(this.#trustPath, input.originSigningPublicKeyPem);
    if (!current()) return false;
    this.#workerResultSealer ??= new RemoteWorkerResultSealer({
      workspace: this.#workerWorkspace,
      cryptography,
    });
    await this.#bridge.register({ attemptId: input.grant.attemptId, route: input.route });
    if (!current()) {
      this.#bridge.revoke(input.route);
      return false;
    }
    this.#activeWorkerRoutes.set(routeKey(input.route), { originPeerId: input.principal.originPeerId, grant: structuredClone(input.grant) });
    return true;
  }

  /** Resolve the result sealer only after workspace activation establishes its signing context. */
  #lazyResultCollector(): RemoteWorkerResultCollector {
    return {
      registerWorkspace: async (input) => {
        const sealer = this.#workerResultSealer;
        if (sealer === undefined) fail("REMOTE_RESULT_SIGNER_NOT_READY");
        await sealer.registerWorkspace(input);
      },
      collect: async (input) => {
        const sealer = this.#workerResultSealer;
        if (sealer === undefined) fail("REMOTE_RESULT_SIGNER_NOT_READY");
        return sealer.collect(input);
      },
    };
  }
}

/** Join advertised local capabilities to display observations and derive fingerprints for explicit sharing qualification. */
async function remoteSharingCandidates(
  runtime: InstalledAcpAgentRuntime,
  nodeId: string,
): Promise<readonly LocalRemoteSharingCandidate[]> {
  const capabilities = await runtime.backend?.capabilities() ?? [];
  const observations = runtime.readiness.snapshot();
  return capabilities
    .filter(({ readiness }) => readiness !== "unavailable")
    .map((capability) => {
      const runtimeKind = runtimeKindFor(capability.runtime.runtimeId);
      const observation = observations.find((candidate) =>
        candidate.runtimeKind === runtimeKind &&
        (candidate.configuredModel ?? null) === capability.modelId
      ) ?? observations.find((candidate) => candidate.runtimeKind === runtimeKind);
      const profile: PairingRuntimeProfile = {
          runtimeId: capability.runtime.runtimeId,
          capabilityId: capability.capabilityId,
          runtimeKind,
          displayName: observation?.displayName ?? capability.runtime.runtimeId,
          configuredModel: capability.modelId,
          version: capability.runtime.version,
        };
      return {
        profile,
        fingerprint: remoteSharingFingerprint(nodeId, capability),
      };
    })
    .sort((left, right) =>
      left.profile.displayName.localeCompare(right.profile.displayName) ||
      left.profile.capabilityId.localeCompare(right.profile.capabilityId)
    );
}

/** Bind qualification reuse to the worker, backend protocol, runtime/model, permissions, tools and capability contract. */
function remoteSharingFingerprint(nodeId: string, capability: AgentCapability): string {
  return sha256(JSON.stringify({
    schemaVersion: "orchestra.remote-sharing-qualification.v1",
    nodeId,
    backendProtocolVersion: AGENT_BACKEND_PROTOCOL_VERSION,
    capabilityId: capability.capabilityId,
    runtime: capability.runtime,
    modelId: capability.modelId,
    contextWindowTokens: capability.contextWindowTokens,
    tools: [...capability.tools].sort(),
    permissions: [...capability.permissions].sort(),
    approvalModes: [...capability.approvalModes].sort(),
    workspace: capability.workspace,
    supports: capability.supports,
    quality: capability.quality,
    admission: capability.admission ?? null,
  }));
}

/** Require successful qualification, an exact current fingerprint and an unexpired record. */
function qualificationIsCurrent(
  record: RemoteSharingQualificationRecord | undefined,
  candidate: LocalRemoteSharingCandidate,
  observedAtUnixMs: number,
): boolean {
  return record?.status === "qualified" &&
    record.fingerprint === candidate.fingerprint &&
    Date.parse(record.expiresAt) > observedAtUnixMs;
}

/** Build the enrollment catalog snapshot from paired profiles and installed worker-contract defaults; resource fields are placeholders, not live capacity measurements. */
function capabilitySnapshot(
  document: PairingDocument,
  observedAt: string,
  snapshotGeneration: number,
) {
  const grouped = new Map<string, PairingRuntimeProfile[]>();
  for (const profile of document.runtimeProfiles) {
    const values = grouped.get(profile.runtimeId) ?? [];
    values.push(profile);
    grouped.set(profile.runtimeId, values);
  }
  const runtimes: RemoteAgentRuntimeCapability[] = [...grouped].map(([runtimeId, profiles]) => ({
    runtimeId,
    backendProtocolVersion: AGENT_BACKEND_PROTOCOL_VERSION,
    runtimeFamily: profiles[0]!.runtimeKind === "ollama-local"
      ? "localModel"
      : "nativeCodingAgent",
    adapterVersion: profiles[0]!.version ?? "unknown",
    executableDigest: sha256(JSON.stringify(profiles.map(({ capabilityId }) => capabilityId))),
    modelIds: [...new Set(profiles.flatMap(({ configuredModel }) => configuredModel === null ? [] : [configuredModel]))],
    reasoningProfiles: [],
    skillIds: ["managed-preview", "browser"],
    toolCapabilityIds: ["workspace", "process", "browser"],
    sandboxProfileId: "orchestra-remote-worker-v1",
    operatingSystem: process.platform,
    architecture: process.arch,
    supports: {
      send: true,
      cancel: true,
      resume: false,
      toolEvents: true,
      approvals: false,
      usage: true,
      artifacts: true,
      consultations: true,
    },
    readiness: "runtimeAvailable",
  }));
  const unsigned = {
    snapshotGeneration,
    nodeId: document.nodeId,
    peerId: document.workerPeerId,
    observedAt,
    securityLabels: ["local-network"],
    dataResidencies: ["worker-local"],
    resources: {
      logicalProcessors: 1,
      memoryBytes: 1,
      acceleratorMemoryBytes: 0,
      diskAvailableBytes: 1,
      maxConcurrentAttempts: 4,
    },
    runtimes,
  };
  return {
    ...unsigned,
    snapshotDigest: sha256(remoteCapabilityPreimage({ ...unsigned, snapshotDigest: undefined } as never)),
  };
}

/** Construct validation limits from the supplied grant and package; this helper does not independently expand the grant’s authority. */
function contextPolicyFor(
  grant: RemoteProjectContextGrant,
  manifest: RemoteProjectPackageManifest,
): RemoteProjectContextPolicy {
  return {
    policyVersion: grant.policyVersion,
    allowedModes: [grant.mode],
    allowedRepositoryIds: [grant.baseRepositoryId],
    allowedClassifications: [grant.classification],
    allowedResidencies: [grant.residency],
    allowedWorkerNodeIds: [grant.workerNodeId],
    allowedReadPathPrefixes: grant.readPaths,
    allowedWritePathPrefixes: grant.writePaths,
    allowedTools: grant.allowedTools,
    allowedNetworkTargets: grant.allowedNetworkTargets,
    allowedSecretReferenceIds: grant.secretReferenceIds,
    allowedCheckIds: grant.requiredCheckIds,
    allowedActionCapabilities: grant.actionCapabilities,
    allowedArtifactPolicies: [grant.artifactPolicy],
    maximumBudgets: grant.budgets,
    maximumDeadlineUnixMs: grant.deadlineUnixMs,
    maximumFileCount: Math.max(1, manifest.totalFileCount),
    maximumFileBytes: Math.max(1, ...manifest.entries.map(({ byteLength }) => byteLength)),
    maximumTotalBytes: Math.max(1, manifest.totalByteLength),
    maximumChunkBytes: manifest.chunkByteLimit,
  };
}

/** Require one capability matching the paired runtime identity and explicitly selected model. */
function exactCapability(
  capabilities: readonly AgentCapability[],
  profile: PairingRuntimeProfile,
  configuredModel: string,
): AgentCapability {
  const matches = capabilities.filter((capability) =>
    capability.capabilityId === profile.capabilityId &&
    capability.runtime.runtimeId === profile.runtimeId &&
    (configuredModel === "user-configured" || capability.modelId === configuredModel)
  );
  if (matches.length !== 1) fail("REMOTE_RUNTIME_CAPABILITY_CHANGED");
  return matches[0]!;
}

/** Construct a capability-scoped discovery lease used for health and capability reads before Task provisioning. */
function discoveryRouteFor(
  endpoint: RemoteWorkerEndpointMetadata,
  profile: PairingRuntimeProfile,
): RemoteAgentBackendRoute {
  return {
    organizationId: ORGANIZATION_ID,
    projectId: "remote-discovery",
    workerNodeId: endpoint.nodeId,
    workerPeerId: endpoint.workerPeerId,
    runtimeId: profile.runtimeId,
    leaseId: `discovery:${profile.capabilityId}`,
    leaseGeneration: 1,
    contextGrantSha256: sha256(JSON.stringify({
      purpose: "remote-capability-discovery",
      nodeId: endpoint.nodeId,
      capabilityId: profile.capabilityId,
    })),
    capabilityId: profile.capabilityId,
    runtimeConfigurationSha256: sha256(JSON.stringify(profile)),
  };
}

/** Expose enrollment and connection facts with detached runtime profiles, omitting credential material. */
function projectWorker(
  worker: WorkerNode,
  profiles: readonly PairingRuntimeProfile[],
  connectionState: WorkerNode["connectionState"] = worker.connectionState,
): RemoteWorkerProjection {
  return {
    nodeId: worker.nodeId,
    displayName: worker.displayName,
    enrollmentStatus: worker.enrollmentStatus,
    connectionState,
    runtimeProfiles: structuredClone(profiles),
    lastConnectedAt: worker.lastConnectedAt,
  };
}

/** Restore the worker identity, create missing state, or reset a recognized older invitation to disabled sharing with a new discovery salt. */
async function loadOrCreateInvitation(path: string): Promise<WorkerInvitationState> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (isLegacyInvitation(value)) {
      const migrated: WorkerInvitationState = {
        schemaVersion: 2,
        nodeId: value.nodeId,
        displayName: value.displayName,
        workerPeerId: value.workerPeerId,
        discoverySaltBase64: randomBytes(32).toString("base64"),
        listenPort: 0,
        enabled: false,
        createdAt: new Date().toISOString(),
      };
      await atomicJson(path, migrated);
      return migrated;
    }
    return validateInvitation(value);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const state: WorkerInvitationState = {
    schemaVersion: 2,
    nodeId: `worker:${randomUUID()}`,
    displayName: hostname(),
    workerPeerId: `worker-peer:${randomUUID()}`,
    discoverySaltBase64: randomBytes(32).toString("base64"),
    listenPort: 0,
    enabled: false,
    createdAt: new Date().toISOString(),
  };
  await atomicJson(path, state);
  return state;
}

/** Load bounded credential metadata and validate unique IDs, per-origin enrollment and lifecycle timestamps; absent storage starts empty. */
async function loadWorkerPairingCredentialState(
  path: string,
): Promise<WorkerPairingCredentialState> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { schemaVersion: 1, records: [] };
    }
    throw error;
  }
  if (
    !isRecord(value) ||
    value["schemaVersion"] !== 1 ||
    !Array.isArray(value["records"]) ||
    value["records"].length > 256
  ) fail("REMOTE_PAIRING_CREDENTIAL_STATE_INVALID");
  const credentialIds = new Set<string>();
  const enrolledOrigins = new Set<string>();
  const records = value["records"].map((record) => {
    if (!isRecord(record)) fail("REMOTE_PAIRING_CREDENTIAL_STATE_INVALID");
    const candidate = record as unknown as WorkerPairingCredentialRecord;
    if (
      !validCredentialId(candidate.credentialId) ||
      credentialIds.has(candidate.credentialId) ||
      (candidate.originPeerId !== null && !candidate.originPeerId.trim()) ||
      !validCredentialHandle(candidate) ||
      !["pending", "enrolled", "revoked"].includes(candidate.state) ||
      !Number.isFinite(Date.parse(candidate.issuedAt)) ||
      !Number.isFinite(Date.parse(candidate.expiresAt)) ||
      Date.parse(candidate.expiresAt) <= Date.parse(candidate.issuedAt) ||
      (candidate.authenticatedAt !== null &&
        !Number.isFinite(Date.parse(candidate.authenticatedAt))) ||
      (candidate.revokedAt !== null &&
        !Number.isFinite(Date.parse(candidate.revokedAt))) ||
      (candidate.state === "pending" &&
        (candidate.originPeerId !== null ||
          candidate.authenticatedAt !== null || candidate.revokedAt !== null)) ||
      (candidate.state === "enrolled" &&
        (candidate.originPeerId === null ||
          enrolledOrigins.has(candidate.originPeerId) ||
          candidate.authenticatedAt === null || candidate.revokedAt !== null)) ||
      (candidate.state === "revoked" && candidate.revokedAt === null)
    ) fail("REMOTE_PAIRING_CREDENTIAL_STATE_INVALID");
    credentialIds.add(candidate.credentialId);
    if (candidate.state === "enrolled") {
      enrolledOrigins.add(candidate.originPeerId!);
    }
    return structuredClone(candidate);
  });
  return { schemaVersion: 1, records };
}

/** Load reusable bounded qualification evidence; missing or rejected cached evidence returns an empty qualification set. */
async function loadQualificationState(
  path: string,
): Promise<RemoteSharingQualificationState> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return emptyQualificationState();
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return emptyQualificationState();
    }
    throw error;
  }
  if (!isRecord(value) || value["schemaVersion"] !== 1 || !Array.isArray(value["records"])) {
    return emptyQualificationState();
  }
  if (value["records"].length > 256) return emptyQualificationState();
  const records: RemoteSharingQualificationRecord[] = [];
  const ids = new Set<string>();
  for (const item of value["records"]) {
    if (!isRecord(item)) return emptyQualificationState();
    const candidate = item as unknown as RemoteSharingQualificationRecord;
    // ADR-399: drop a qualification for a retired runtime and keep the others.
    if (typeof candidate.runtimeKind === "string" && !isLaunchableRuntimeKind(candidate.runtimeKind)) continue;
    if (
      !candidate.capabilityId?.trim() || ids.has(candidate.capabilityId) ||
      (candidate.runtimeKind !== undefined && !["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "ollama-local"].includes(candidate.runtimeKind)) ||
      !/^sha256:[a-f0-9]{64}$/u.test(candidate.fingerprint) ||
      !["qualified", "failed"].includes(candidate.status) ||
      !/^[A-Z][A-Z0-9_]{1,127}$/u.test(candidate.reasonCode) ||
      !Number.isFinite(Date.parse(candidate.evaluatedAt)) ||
      !Number.isFinite(Date.parse(candidate.expiresAt)) ||
      Date.parse(candidate.expiresAt) <= Date.parse(candidate.evaluatedAt)
    ) return emptyQualificationState();
    ids.add(candidate.capabilityId);
    records.push(structuredClone(candidate));
  }
  return { schemaVersion: 1, records };
}

/** Represent no retained qualification, so sharing must be exercised again before admission. */
function emptyQualificationState(): RemoteSharingQualificationState {
  return { schemaVersion: 1, records: [] };
}

/** Check the stored invitation version, identity fields, discovery salt, port and timestamp, defaulting omitted enablement to false. */
function validateInvitation(value: unknown): WorkerInvitationState {
  if (!isRecord(value)) fail("REMOTE_WORKER_INVITATION_INVALID");
  const candidate = value as unknown as WorkerInvitationState;
  if (
    candidate.schemaVersion !== 2 ||
    !candidate.nodeId?.trim() ||
    !candidate.displayName?.trim() ||
    !candidate.workerPeerId?.trim() ||
    decodeSecret(candidate.discoverySaltBase64).byteLength !== 32 ||
    !Number.isSafeInteger(candidate.listenPort) ||
    candidate.listenPort < 0 || candidate.listenPort > 65_535 ||
    (candidate.enabled !== undefined && typeof candidate.enabled !== "boolean") ||
    !Number.isFinite(Date.parse(candidate.createdAt))
  ) fail("REMOTE_WORKER_INVITATION_INVALID");
  return structuredClone({
    ...candidate,
    enabled: candidate.enabled ?? false,
  });
}

/** Recognize the older invitation shape whose identity can be retained while its sharing state is reset. */
function isLegacyInvitation(value: unknown): value is {
  readonly schemaVersion: 1;
  readonly nodeId: string;
  readonly displayName: string;
  readonly workerPeerId: string;
  readonly originPeerId: string;
  readonly sharedSecretBase64: string;
} {
  if (!isRecord(value) || value["schemaVersion"] !== 1) return false;
  return typeof value["nodeId"] === "string" && !!value["nodeId"].trim() &&
    typeof value["displayName"] === "string" && !!value["displayName"].trim() &&
    typeof value["workerPeerId"] === "string" && !!value["workerPeerId"].trim() &&
    typeof value["originPeerId"] === "string" && !!value["originPeerId"].trim() &&
    typeof value["sharedSecretBase64"] === "string" &&
    decodeSecret(value["sharedSecretBase64"]).byteLength === 32;
}

/** Require bounded canonical base64url JSON, matching signing-key identity, endpoint fields and a nonempty profile list. */
function parsePairingCode(code: string): PairingDocument {
  if (!/^[A-Za-z0-9_-]+$/u.test(code) || code.length > MAX_PAIRING_BYTES * 2) {
    fail("REMOTE_PAIRING_CODE_INVALID");
  }
  let value: unknown;
  try {
    const bytes = Buffer.from(code, "base64url");
    if (bytes.byteLength > MAX_PAIRING_BYTES || bytes.toString("base64url") !== code) fail("REMOTE_PAIRING_CODE_INVALID");
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof InstalledRemoteExecutionError) throw error;
    fail("REMOTE_PAIRING_CODE_INVALID");
  }
  if (!isRecord(value)) fail("REMOTE_PAIRING_CODE_INVALID");
  const document = value as unknown as PairingDocument;
  if (
    document.format !== FORMAT ||
    document.organizationId !== ORGANIZATION_ID ||
    !document.nodeId?.trim() ||
    !document.displayName?.trim() ||
    !document.workerPeerId?.trim() ||
    !validCredentialId(document.credentialId) ||
    !document.workerSigningPublicKeyPem?.includes("PUBLIC KEY") ||
    remotePublicKeyId(document.workerSigningPublicKeyPem) !== document.workerSigningPublicKeyId ||
    validateHost(document.host) !== document.host ||
    !Number.isSafeInteger(document.port) || document.port < 1 || document.port > 65_535 ||
    decodeSecret(document.sharedSecretBase64).byteLength !== 32 ||
    !Array.isArray(document.runtimeProfiles) || document.runtimeProfiles.length < 1 || document.runtimeProfiles.length > 256 ||
    document.runtimeProfiles.some((profile) => !validProfile(profile)) ||
    !Number.isFinite(Date.parse(document.issuedAt)) ||
    !Number.isFinite(Date.parse(document.expiresAt))
  ) fail("REMOTE_PAIRING_CODE_INVALID");
  return structuredClone(document);
}

/** Check required profile text and nullable model/version fields; runtime-kind mapping is handled separately. */
function validProfile(profile: PairingRuntimeProfile): boolean {
  return !!profile.runtimeId?.trim() && !!profile.capabilityId?.trim() &&
    !!profile.runtimeKind?.trim() && !!profile.displayName?.trim() &&
    (profile.configuredModel === null || !!profile.configuredModel.trim()) &&
    (profile.version === null || !!profile.version.trim());
}

/** Persist the first origin signing key and reject later changes to that stored trust identity. */
async function pinOriginKey(path: string, publicKeyPem: string): Promise<void> {
  const keyId = remotePublicKeyId(publicKeyPem);
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(value) || value["keyId"] !== keyId || value["publicKeyPem"] !== publicKeyPem) {
      fail("REMOTE_ORIGIN_SIGNING_KEY_CHANGED");
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    await atomicJson(path, { keyId, publicKeyPem });
  }
}

/** Write a uniquely named private temporary file and rename it over the state file; this helper does not fsync or serialize callers. */
async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
}

/** Combine a bounded worker label with a capability digest for installed backend identity. */
function remoteExecutionBackendId(nodeId: string, capabilityId: string): string {
  return `remote:${safeName(nodeId).slice(0, 40)}:${sha256(capabilityId).slice(7, 31)}`;
}

/** Validate a native credential’s UUID reference and positive vault version without reading its secret. */
function validCredentialHandle(handle: {
  readonly credentialRef?: unknown;
  readonly vaultVersion?: unknown;
}): boolean {
  return typeof handle.credentialRef === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      handle.credentialRef,
    ) &&
    Number.isSafeInteger(handle.vaultVersion) &&
    (handle.vaultVersion as number) >= 1;
}

/** Require the lowercase UUIDv4 format used for pairing credential identities. */
function validCredentialId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      value,
    );
}

/** Generate 32 nonzero secret bytes, clearing rejected samples. */
function randomPairingSecret(): Buffer {
  for (;;) {
    const secret = randomBytes(32);
    if (!secret.includes(0)) return secret;
    secret.fill(0);
  }
}

/** Derive the local origin peer identifier from its signing-key identity. */
function localOriginPeerId(keyId: string): string {
  return `origin-peer:${keyId}`;
}

/** Separate organization and node coordinates in the process-local secret cache. */
function originSecretKey(organizationId: string, nodeId: string): string {
  return `${organizationId}\0${nodeId}`;
}

/** Require native custody to return 32 secret bytes and clear a wrong-sized buffer before rejecting it. */
function validateMaterializedSecret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.byteLength !== 32) {
    secret.fill(0);
    fail("REMOTE_PAIRING_SECRET_INVALID");
  }
}

/** Replace non-filename label characters for storage names; this normalization is not an identity or containment check. */
function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, "-");
}

/** Map supported shareable installed-agent and Ollama runtime IDs and reject unknown kinds. */
function runtimeKindFor(
  runtimeId: string,
): Exclude<CodingAgentReadinessKind, "nvidia-kimi-api" | "openrouter-api" | "custom-api"> {
  switch (runtimeId) {
    case "codex": return "codex-cli";
    case "claude": return "claude-code-cli";
    case "copilot": return "github-copilot-cli";
    case "muse": return "muse-code-cli";
    case "ollama": return "ollama-local";
    default: return fail("REMOTE_RUNTIME_KIND_UNKNOWN");
  }
}

/** Decode a bridge body when it is a JSON record, returning null for empty, malformed or non-record bodies. */
function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  if (bytes.byteLength === 0) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Require the canonical base64 representation of exactly 32 secret bytes. */
function decodeSecret(value: string): Uint8Array {
  const bytes = Buffer.from(value, "base64");
  if (bytes.byteLength !== 32 || bytes.toString("base64") !== value) fail("REMOTE_PAIRING_SECRET_INVALID");
  return new Uint8Array(bytes);
}

/** Validate an IP address or bounded DNS-label hostname, removing brackets from literal IP input. */
function validateHost(value: string): string {
  if (value.length < 1 || value.length > 253) fail("REMOTE_PAIRING_HOST_INVALID");
  const candidate = value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value;
  if (isIP(candidate) !== 0) return candidate;
  const labels = value.split(".");
  if (
    labels.some((label) =>
      label.length < 1 || label.length > 63 ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(label)
    )
  ) fail("REMOTE_PAIRING_HOST_INVALID");
  return value;
}

/** Digest text or bytes using the prefixed SHA-256 contract shared by grants and result manifests. */
function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

/** Convert an optimistic catalog save conflict into the typed remote-worker failure. */
async function requireSaved(result: Promise<{ readonly status: string }>): Promise<void> {
  if ((await result).status !== "saved") fail("REMOTE_WORKER_CATALOG_CONFLICT");
}

/** Recognize non-null JSON objects while excluding arrays. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throw the stable installed-remote error code at the validation boundary. */
function fail(code: string): never {
  throw new InstalledRemoteExecutionError(code);
}

/** Bound provider cleanup without delaying the prior durable and in-memory revocation. */
async function boundedWorkerStop(stopping: Promise<readonly PromiseSettledResult<unknown>[]>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([stopping, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new InstalledRemoteExecutionError("REMOTE_WORKER_STOP_TIMEOUT")), 5_000);
    })]);
    if (results.some(({ status }) => status === "rejected")) fail("REMOTE_WORKER_STOP_FAILED");
  } finally { clearTimeout(timer); }
}
