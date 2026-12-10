// P9-03 — remote worker identity, enrollment, capability, pool, and dispatch admission
// (FR-REMOTE-001/002/008; ADR-107). Pure domain: no I/O and no ambient clock.

import { canonicalize } from "./action-hash.js";
import { AGENT_BACKEND_PROTOCOL_VERSION } from "./agent-backend.js";

const WORKER_IDENTITY_PREFIX = "orchestra.remote-worker-identity.v1\n";
const CAPABILITY_PREFIX = "orchestra.remote-worker-capabilities.v1\n";

export const WORKER_TRUST_LEVELS = [
  "organizationManaged",
  "organizationUnmanaged",
  "externalRestricted",
] as const;

export const WORKER_POOL_DISPOSITIONS = [
  "preferred",
  "dedicated",
  "fallback",
  "specialist",
  "prohibited",
] as const;

export const REMOTE_DISPATCH_MODES = [
  "manual",
  "recommend",
  "automatic",
  "policyBased",
] as const;

export type WorkerTrustLevel = (typeof WORKER_TRUST_LEVELS)[number];
export type WorkerPoolDisposition = (typeof WORKER_POOL_DISPOSITIONS)[number];
export type RemoteDispatchMode = (typeof REMOTE_DISPATCH_MODES)[number];
export type WorkerEnrollmentStatus =
  | "discovered"
  | "pendingApproval"
  | "enrolled"
  | "suspended"
  | "revoked";
export type WorkerConnectionState = "offline" | "online" | "degraded";
export type RemoteRuntimeReadiness =
  | "enrolled"
  | "provisioning"
  | "runtimeAvailable"
  | "startingModel"
  | "working"
  | "needsAttention"
  | "offline"
  | "revoked";

export type EnrollmentScope =
  | {
      readonly kind: "organization";
      readonly organizationId: string;
    }
  | {
      readonly kind: "project";
      readonly organizationId: string;
      readonly projectId: string;
    }
  | {
      readonly kind: "session";
      readonly organizationId: string;
      readonly projectId: string;
      readonly sessionId: string;
      readonly expiresAt: string;
    };

export interface PeerIdentity {
  readonly peerId: string;
  readonly algorithm: "ed25519";
  readonly publicKeyDigest: string;
  readonly generation: number;
  readonly issuedAt: string;
  readonly previousPeerId?: string;
}

export interface AgentRuntimeCapability {
  readonly runtimeId: string;
  readonly backendProtocolVersion: typeof AGENT_BACKEND_PROTOCOL_VERSION;
  readonly runtimeFamily: "nativeCodingAgent" | "externalHarness" | "localModel";
  readonly adapterVersion: string;
  readonly executableDigest: string;
  readonly modelIds: readonly string[];
  readonly reasoningProfiles: readonly string[];
  readonly skillIds: readonly string[];
  readonly toolCapabilityIds: readonly string[];
  readonly sandboxProfileId: string;
  readonly operatingSystem: string;
  readonly architecture: string;
  readonly supports: {
    readonly send: boolean;
    readonly cancel: boolean;
    readonly resume: boolean;
    readonly toolEvents: boolean;
    readonly approvals: boolean;
    readonly usage: boolean;
    readonly artifacts: boolean;
    readonly consultations: boolean;
  };
  readonly readiness: RemoteRuntimeReadiness;
}

export interface WorkerResourceCapacity {
  readonly logicalProcessors: number;
  readonly memoryBytes: number;
  readonly acceleratorMemoryBytes: number;
  readonly diskAvailableBytes: number;
  readonly maxConcurrentAttempts: number;
}

/** Self-description only. Scheduling still requires pool, policy, and Project Lead admission. */
export interface RemoteCapabilitySnapshot {
  readonly snapshotGeneration: number;
  readonly snapshotDigest: string;
  readonly nodeId: string;
  readonly peerId: string;
  readonly observedAt: string;
  readonly securityLabels: readonly string[];
  readonly dataResidencies: readonly string[];
  readonly resources: WorkerResourceCapacity;
  readonly runtimes: readonly AgentRuntimeCapability[];
}

export interface AgentEnrollment {
  readonly enrollmentId: string;
  readonly organizationId: string;
  readonly nodeId: string;
  readonly peerId: string;
  readonly peerGeneration: number;
  readonly scope: EnrollmentScope;
  readonly trustLevel: WorkerTrustLevel;
  readonly approvedProjectIds: readonly string[];
  readonly allowedRoleIds: readonly string[];
  readonly securityLabels: readonly string[];
  readonly dataResidencies: readonly string[];
  readonly approvedByHumanId: string;
  readonly approvalRef: string;
  readonly approvedAt: string;
  readonly expiresAt: string | null;
}

export interface WorkerNode {
  readonly nodeId: string;
  readonly organizationId: string;
  readonly ownerPrincipalId: string;
  readonly displayName: string;
  readonly version: number;
  readonly enrollmentStatus: WorkerEnrollmentStatus;
  readonly connectionState: WorkerConnectionState;
  readonly identity: PeerIdentity;
  readonly enrollment: AgentEnrollment | null;
  readonly capabilitySnapshot: RemoteCapabilitySnapshot | null;
  readonly lastConnectedAt: string | null;
  readonly suspendedReason: string | null;
  readonly revokedAt: string | null;
}

export interface ProjectWorkerPoolEntry {
  readonly nodeId: string;
  readonly runtimeId: string;
  readonly disposition: WorkerPoolDisposition;
  readonly allowedRoleIds: readonly string[];
  readonly maximumDataClassification: string;
  readonly requiredResidency: string | null;
  readonly repositoryPermissionIds: readonly string[];
  readonly maximumConcurrentAttempts: number;
  readonly addedByHumanId: string;
  readonly approvalRef: string;
  readonly addedAt: string;
}

export interface RemoteDispatchPolicy {
  readonly policyVersion: string;
  readonly allowedTrustLevels: readonly WorkerTrustLevel[];
  readonly maximumDataClassification: string;
  readonly allowedResidencies: readonly string[];
  readonly maximumWorkerWorkload: number;
  readonly maximumCostMicros: number;
  readonly maximumTokenBudget: number;
  readonly maximumExpectedDurationSeconds: number;
  readonly minimumReliabilityPermille: number;
  readonly maximumFileOverlapCount: number;
  readonly approvedByHumanId: string;
  readonly approvalRef: string;
  readonly approvedAt: string;
}

export interface ProjectWorkerPool {
  readonly organizationId: string;
  readonly projectId: string;
  readonly version: number;
  readonly dispatchMode: RemoteDispatchMode;
  readonly policy: RemoteDispatchPolicy;
  readonly entries: readonly ProjectWorkerPoolEntry[];
}

export interface RemoteDispatchEvaluation {
  readonly workerWorkload: number;
  readonly costMicros: number;
  readonly tokenBudget: number;
  readonly expectedDurationSeconds: number;
  readonly reliabilityPermille: number;
  readonly fileOverlapCount: number;
  readonly requiredRepositoryPermissionIds: readonly string[];
}

export interface ProjectLeadDispatchDecision {
  readonly decisionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly projectLeadAgentId: string;
  readonly mode: RemoteDispatchMode;
  readonly selectedNodeId: string;
  readonly selectedRuntimeId: string;
  readonly requiredRoleId: string;
  readonly requiredModelId: string | null;
  readonly requiredSkillIds: readonly string[];
  readonly requiredToolCapabilityIds: readonly string[];
  readonly dataClassification: string;
  readonly requiredResidency: string | null;
  readonly explanation: string;
  readonly significantAlternatives: readonly {
    readonly nodeId: string;
    readonly runtimeId: string;
    readonly rejectionReason: string;
  }[];
  readonly evaluation: RemoteDispatchEvaluation;
  readonly userApprovalRef: string | null;
  readonly decidedAt: string;
}

export type RemoteDispatchRefusal =
  | "versionConflict"
  | "projectMismatch"
  | "notEnrolled"
  | "enrollmentExpired"
  | "workerOffline"
  | "workerNotInPool"
  | "workerProhibited"
  | "roleNotApproved"
  | "classificationNotApproved"
  | "residencyNotApproved"
  | "trustNotApproved"
  | "repositoryPermissionNotApproved"
  | "workloadLimitExceeded"
  | "costLimitExceeded"
  | "tokenLimitExceeded"
  | "durationLimitExceeded"
  | "reliabilityBelowMinimum"
  | "fileOverlapLimitExceeded"
  | "runtimeNotAdvertised"
  | "runtimeNotReady"
  | "modelNotAdvertised"
  | "skillsNotAdvertised"
  | "toolsNotAdvertised"
  | "modeMismatch"
  | "userApprovalRequired"
  | "explanationRequired";

export type RemoteDispatchAdmission =
  | {
      readonly admitted: true;
      readonly nodeId: string;
      readonly peerId: string;
      readonly runtime: AgentRuntimeCapability;
      readonly capabilitySnapshotDigest: string;
      readonly explanation: string;
    }
  | {
      readonly admitted: false;
      readonly reason: RemoteDispatchRefusal;
    };

export type RemoteWorkerInvariantCode =
  | "REMOTE_WORKER_INVALID_INPUT"
  | "REMOTE_WORKER_VERSION_CONFLICT"
  | "REMOTE_WORKER_IDENTITY_MISMATCH"
  | "REMOTE_WORKER_ENROLLMENT_REQUIRED"
  | "REMOTE_WORKER_ENROLLMENT_REVOKED"
  | "REMOTE_WORKER_CAPABILITY_STALE";

/** Carry typed worker identity, lifecycle, capability and optimistic-version failures. */
export class RemoteWorkerInvariantError extends Error {
  override readonly name = "RemoteWorkerInvariantError";

  /** Retain the symbolic failure code alongside the explanation for the invoking service. */
  constructor(
    readonly code: RemoteWorkerInvariantCode,
    message: string,
  ) {
    super(message);
  }
}

/** Validate identity metadata and build a domain-separated canonical preimage for external cryptographic handling. */
export function peerIdentityPreimage(identity: PeerIdentity): string {
  validatePeerIdentity(identity);
  return `${WORKER_IDENTITY_PREFIX}${canonicalize({
    algorithm: identity.algorithm,
    generation: identity.generation,
    issuedAt: identity.issuedAt,
    peerId: identity.peerId,
    previousPeerId: identity.previousPeerId ?? null,
    publicKeyDigest: identity.publicKeyDigest,
  })}`;
}

/** Canonicalize validated capability metadata with stable runtime and set ordering before external digest/signature handling. */
export function remoteCapabilityPreimage(
  snapshot: Omit<RemoteCapabilitySnapshot, "snapshotDigest">,
): string {
  validateCapabilitySnapshot({ ...snapshot, snapshotDigest: "pending" });
  return `${CAPABILITY_PREFIX}${canonicalize({
    dataResidencies: sortedUnique(snapshot.dataResidencies, "dataResidencies"),
    nodeId: snapshot.nodeId,
    observedAt: snapshot.observedAt,
    peerId: snapshot.peerId,
    resources: {
      acceleratorMemoryBytes: snapshot.resources.acceleratorMemoryBytes,
      diskAvailableBytes: snapshot.resources.diskAvailableBytes,
      logicalProcessors: snapshot.resources.logicalProcessors,
      maxConcurrentAttempts: snapshot.resources.maxConcurrentAttempts,
      memoryBytes: snapshot.resources.memoryBytes,
    },
    runtimes: [...snapshot.runtimes]
      .sort((a, b) => a.runtimeId.localeCompare(b.runtimeId))
      .map((runtime) => ({
        adapterVersion: runtime.adapterVersion,
        architecture: runtime.architecture,
        backendProtocolVersion: runtime.backendProtocolVersion,
        executableDigest: runtime.executableDigest,
        modelIds: sortedUnique(runtime.modelIds, "modelIds"),
        operatingSystem: runtime.operatingSystem,
        reasoningProfiles: sortedUnique(runtime.reasoningProfiles, "reasoningProfiles"),
        readiness: runtime.readiness,
        runtimeFamily: runtime.runtimeFamily,
        runtimeId: runtime.runtimeId,
        sandboxProfileId: runtime.sandboxProfileId,
        skillIds: sortedUnique(runtime.skillIds, "skillIds"),
        supports: {
          approvals: runtime.supports.approvals,
          artifacts: runtime.supports.artifacts,
          cancel: runtime.supports.cancel,
          consultations: runtime.supports.consultations,
          resume: runtime.supports.resume,
          send: runtime.supports.send,
          toolEvents: runtime.supports.toolEvents,
          usage: runtime.supports.usage,
        },
        toolCapabilityIds: sortedUnique(runtime.toolCapabilityIds, "toolCapabilityIds"),
      })),
    securityLabels: sortedUnique(snapshot.securityLabels, "securityLabels"),
    snapshotGeneration: snapshot.snapshotGeneration,
  })}`;
}

/** Record an offline, unapproved worker identity; discovery grants no execution authority. */
export function discoverWorker(input: {
  readonly nodeId: string;
  readonly organizationId: string;
  readonly ownerPrincipalId: string;
  readonly displayName: string;
  readonly identity: PeerIdentity;
}): WorkerNode {
  required(input.nodeId, "nodeId");
  required(input.organizationId, "organizationId");
  required(input.ownerPrincipalId, "ownerPrincipalId");
  required(input.displayName, "displayName");
  validatePeerIdentity(input.identity);
  return {
    ...input,
    version: 1,
    enrollmentStatus: "discovered",
    connectionState: "offline",
    enrollment: null,
    capabilitySnapshot: null,
    lastConnectedAt: null,
    suspendedReason: null,
    revokedAt: null,
  };
}

/** Move a discovered worker into pending approval under its expected version. */
export function requestWorkerEnrollment(
  worker: WorkerNode,
  input: { readonly expectedVersion: number },
): WorkerNode {
  expectVersion(worker, input.expectedVersion);
  if (worker.enrollmentStatus !== "discovered") {
    invalid("only a discovered worker may request enrollment");
  }
  return {
    ...worker,
    version: worker.version + 1,
    enrollmentStatus: "pendingApproval",
  };
}

/** Record the supplied human approval, current peer generation and exact project/role scope, including session expiry. */
export function approveWorkerEnrollment(
  worker: WorkerNode,
  input: {
    readonly expectedVersion: number;
    readonly enrollmentId: string;
    readonly scope: EnrollmentScope;
    readonly trustLevel: WorkerTrustLevel;
    readonly approvedProjectIds: readonly string[];
    readonly allowedRoleIds: readonly string[];
    readonly securityLabels: readonly string[];
    readonly dataResidencies: readonly string[];
    readonly approvedByHumanId: string;
    readonly approvalRef: string;
    readonly approvedAt: string;
  },
): WorkerNode {
  expectVersion(worker, input.expectedVersion);
  if (worker.enrollmentStatus !== "pendingApproval") {
    invalid("worker enrollment requires pending human approval");
  }
  required(input.enrollmentId, "enrollmentId");
  required(input.approvedByHumanId, "approvedByHumanId");
  required(input.approvalRef, "approvalRef");
  instant(input.approvedAt, "approvedAt");
  validateScope(worker.organizationId, input.scope);
  if (!WORKER_TRUST_LEVELS.includes(input.trustLevel)) invalid("unknown trustLevel");

  const approvedProjectIds = sortedUnique(input.approvedProjectIds, "approvedProjectIds");
  const allowedRoleIds = sortedUnique(input.allowedRoleIds, "allowedRoleIds");
  if (allowedRoleIds.length === 0) invalid("allowedRoleIds must not be empty");
  validateApprovedProjects(input.scope, approvedProjectIds);
  const expiresAt = input.scope.kind === "session" ? input.scope.expiresAt : null;
  if (expiresAt !== null && Date.parse(expiresAt) <= Date.parse(input.approvedAt)) {
    invalid("session enrollment must expire after approval");
  }

  const enrollment: AgentEnrollment = {
    enrollmentId: input.enrollmentId,
    organizationId: worker.organizationId,
    nodeId: worker.nodeId,
    peerId: worker.identity.peerId,
    peerGeneration: worker.identity.generation,
    scope: input.scope,
    trustLevel: input.trustLevel,
    approvedProjectIds,
    allowedRoleIds,
    securityLabels: sortedUnique(input.securityLabels, "securityLabels"),
    dataResidencies: sortedUnique(input.dataResidencies, "dataResidencies"),
    approvedByHumanId: input.approvedByHumanId,
    approvalRef: input.approvalRef,
    approvedAt: input.approvedAt,
    expiresAt,
  };
  return {
    ...worker,
    version: worker.version + 1,
    enrollmentStatus: "enrolled",
    enrollment,
  };
}

/** Record online/degraded connectivity only for the currently enrolled peer generation. */
export function recordWorkerConnection(
  worker: WorkerNode,
  input: {
    readonly expectedVersion: number;
    readonly peerId: string;
    readonly peerGeneration: number;
    readonly connectedAt: string;
    readonly state: "online" | "degraded";
  },
): WorkerNode {
  expectVersion(worker, input.expectedVersion);
  requireCurrentEnrollment(worker);
  if (
    input.peerId !== worker.identity.peerId ||
    input.peerGeneration !== worker.identity.generation
  ) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_IDENTITY_MISMATCH",
      "connection identity does not match the enrolled peer generation",
    );
  }
  instant(input.connectedAt, "connectedAt");
  return {
    ...worker,
    version: worker.version + 1,
    connectionState: input.state,
    lastConnectedAt: input.connectedAt,
  };
}

/** Accept a newer capability generation for the enrolled node and peer; digest verification belongs to the surrounding transport. */
export function publishRemoteCapabilitySnapshot(
  worker: WorkerNode,
  input: {
    readonly expectedVersion: number;
    readonly snapshot: RemoteCapabilitySnapshot;
  },
): WorkerNode {
  expectVersion(worker, input.expectedVersion);
  requireCurrentEnrollment(worker);
  validateCapabilitySnapshot(input.snapshot);
  if (
    input.snapshot.nodeId !== worker.nodeId ||
    input.snapshot.peerId !== worker.identity.peerId
  ) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_IDENTITY_MISMATCH",
      "capability snapshot is bound to another node or peer",
    );
  }
  if (
    input.snapshot.snapshotGeneration <=
    (worker.capabilitySnapshot?.snapshotGeneration ?? 0)
  ) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_CAPABILITY_STALE",
      "capability generation must advance monotonically",
    );
  }
  return {
    ...worker,
    version: worker.version + 1,
    capabilitySnapshot: input.snapshot,
  };
}

/** Mark enrollment revoked, force offline state and remove advertised capabilities while retaining enrollment history. */
export function revokeWorkerEnrollment(
  worker: WorkerNode,
  input: {
    readonly expectedVersion: number;
    readonly revokedAt: string;
    readonly approvedByHumanId: string;
  },
): WorkerNode {
  expectVersion(worker, input.expectedVersion);
  required(input.approvedByHumanId, "approvedByHumanId");
  instant(input.revokedAt, "revokedAt");
  if (worker.enrollmentStatus === "revoked") {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_ENROLLMENT_REVOKED",
      "worker enrollment is already revoked",
    );
  }
  return {
    ...worker,
    version: worker.version + 1,
    enrollmentStatus: "revoked",
    connectionState: "offline",
    capabilitySnapshot: null,
    revokedAt: input.revokedAt,
  };
}

/** Require an exact successor peer generation and clear enrollment/connectivity so the new identity requires approval. */
export function rotatePeerIdentity(
  worker: WorkerNode,
  input: {
    readonly expectedVersion: number;
    readonly identity: PeerIdentity;
    readonly approvedByHumanId: string;
  },
): WorkerNode {
  expectVersion(worker, input.expectedVersion);
  required(input.approvedByHumanId, "approvedByHumanId");
  validatePeerIdentity(input.identity);
  if (
    input.identity.previousPeerId !== worker.identity.peerId ||
    input.identity.generation !== worker.identity.generation + 1
  ) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_IDENTITY_MISMATCH",
      "identity rotation must name the current peer and advance one generation",
    );
  }
  return {
    ...worker,
    version: worker.version + 1,
    identity: input.identity,
    enrollmentStatus: "pendingApproval",
    connectionState: "offline",
    enrollment: null,
    capabilitySnapshot: null,
    lastConnectedAt: null,
  };
}

/** Create an empty project pool with a validated dispatch policy and explicit or default policy-based mode. */
export function createProjectWorkerPool(input: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly policy: RemoteDispatchPolicy;
  readonly dispatchMode?: RemoteDispatchMode;
}): ProjectWorkerPool {
  required(input.organizationId, "organizationId");
  required(input.projectId, "projectId");
  const dispatchMode = input.dispatchMode ?? "policyBased";
  if (!REMOTE_DISPATCH_MODES.includes(dispatchMode)) invalid("unknown dispatchMode");
  validateDispatchPolicy(input.policy);
  return {
    organizationId: input.organizationId,
    projectId: input.projectId,
    version: 1,
    dispatchMode,
    policy: input.policy,
    entries: [],
  };
}

/** Replace policy under the expected pool version without changing entries or selecting a worker. */
export function setRemoteDispatchPolicy(
  pool: ProjectWorkerPool,
  input: {
    readonly expectedVersion: number;
    readonly policy: RemoteDispatchPolicy;
  },
): ProjectWorkerPool {
  expectPoolVersion(pool, input.expectedVersion);
  validateDispatchPolicy(input.policy);
  return {
    ...pool,
    version: pool.version + 1,
    policy: input.policy,
  };
}

/** Replace one exact node/runtime entry and retain deterministic pool ordering. */
export function setProjectWorkerPoolEntry(
  pool: ProjectWorkerPool,
  input: {
    readonly expectedVersion: number;
    readonly entry: ProjectWorkerPoolEntry;
  },
): ProjectWorkerPool {
  expectPoolVersion(pool, input.expectedVersion);
  validatePoolEntry(input.entry);
  const entries = pool.entries.filter(
    (entry) =>
      !(entry.nodeId === input.entry.nodeId && entry.runtimeId === input.entry.runtimeId),
  );
  return {
    ...pool,
    version: pool.version + 1,
    entries: [...entries, input.entry].sort(comparePoolEntries),
  };
}

/** Validates a Project Lead-authored selection; it never selects or ranks a worker. */
export function admitProjectLeadRemoteDispatch(input: {
  readonly pool: ProjectWorkerPool;
  readonly expectedPoolVersion: number;
  readonly worker: WorkerNode;
  readonly decision: ProjectLeadDispatchDecision;
  readonly observedAt: string;
}): RemoteDispatchAdmission {
  const { pool, worker, decision } = input;
  if (pool.version !== input.expectedPoolVersion) return refused("versionConflict");
  if (pool.projectId !== decision.projectId) return refused("projectMismatch");
  if (pool.dispatchMode !== decision.mode) return refused("modeMismatch");
  if (worker.enrollmentStatus !== "enrolled" || worker.enrollment === null) {
    return refused("notEnrolled");
  }
  if (
    worker.enrollment.expiresAt !== null &&
    Date.parse(worker.enrollment.expiresAt) <= Date.parse(input.observedAt)
  ) {
    return refused("enrollmentExpired");
  }
  if (worker.connectionState !== "online") return refused("workerOffline");
  if (!enrollmentAllowsProject(worker.enrollment, pool.projectId)) {
    return refused("projectMismatch");
  }
  const entry = pool.entries.find(
    (candidate) =>
      candidate.nodeId === decision.selectedNodeId &&
      candidate.runtimeId === decision.selectedRuntimeId,
  );
  if (entry === undefined || decision.selectedNodeId !== worker.nodeId) {
    return refused("workerNotInPool");
  }
  if (entry.disposition === "prohibited") return refused("workerProhibited");
  if (!pool.policy.allowedTrustLevels.includes(worker.enrollment.trustLevel)) {
    return refused("trustNotApproved");
  }
  if (
    !worker.enrollment.allowedRoleIds.includes(decision.requiredRoleId) ||
    !entry.allowedRoleIds.includes(decision.requiredRoleId)
  ) {
    return refused("roleNotApproved");
  }
  if (!classificationAtOrBelow(decision.dataClassification, entry.maximumDataClassification)) {
    return refused("classificationNotApproved");
  }
  if (!classificationAtOrBelow(decision.dataClassification, pool.policy.maximumDataClassification)) {
    return refused("classificationNotApproved");
  }
  if (
    decision.requiredResidency !== null &&
    (entry.requiredResidency !== decision.requiredResidency ||
      !worker.enrollment.dataResidencies.includes(decision.requiredResidency))
  ) {
    return refused("residencyNotApproved");
  }
  if (
    decision.requiredResidency !== null &&
    !pool.policy.allowedResidencies.includes(decision.requiredResidency)
  ) {
    return refused("residencyNotApproved");
  }
  if (
    !containsAll(
      entry.repositoryPermissionIds,
      decision.evaluation.requiredRepositoryPermissionIds,
    )
  ) {
    return refused("repositoryPermissionNotApproved");
  }
  if (decision.evaluation.workerWorkload > pool.policy.maximumWorkerWorkload) {
    return refused("workloadLimitExceeded");
  }
  if (decision.evaluation.costMicros > pool.policy.maximumCostMicros) {
    return refused("costLimitExceeded");
  }
  if (decision.evaluation.tokenBudget > pool.policy.maximumTokenBudget) {
    return refused("tokenLimitExceeded");
  }
  if (
    decision.evaluation.expectedDurationSeconds >
    pool.policy.maximumExpectedDurationSeconds
  ) {
    return refused("durationLimitExceeded");
  }
  if (decision.evaluation.reliabilityPermille < pool.policy.minimumReliabilityPermille) {
    return refused("reliabilityBelowMinimum");
  }
  if (decision.evaluation.fileOverlapCount > pool.policy.maximumFileOverlapCount) {
    return refused("fileOverlapLimitExceeded");
  }
  // Enrollment and pool permission are necessary but insufficient: the exact selected runtime must advertise the requested model, skills and tools.
  const snapshot = worker.capabilitySnapshot;
  const runtime = snapshot?.runtimes.find(
    (candidate) => candidate.runtimeId === decision.selectedRuntimeId,
  );
  if (snapshot === null || snapshot === undefined || runtime === undefined) {
    return refused("runtimeNotAdvertised");
  }
  if (runtime.readiness !== "runtimeAvailable") return refused("runtimeNotReady");
  if (decision.requiredModelId !== null && !runtime.modelIds.includes(decision.requiredModelId)) {
    return refused("modelNotAdvertised");
  }
  if (!containsAll(runtime.skillIds, decision.requiredSkillIds)) {
    return refused("skillsNotAdvertised");
  }
  if (!containsAll(runtime.toolCapabilityIds, decision.requiredToolCapabilityIds)) {
    return refused("toolsNotAdvertised");
  }
  if (
    (decision.mode === "manual" || decision.mode === "recommend") &&
    decision.userApprovalRef === null
  ) {
    return refused("userApprovalRequired");
  }
  if (
    (decision.mode === "automatic" || decision.mode === "policyBased") &&
    (decision.explanation.trim().length === 0 ||
      decision.significantAlternatives.some(
        (alternative) => alternative.rejectionReason.trim().length === 0,
      ))
  ) {
    return refused("explanationRequired");
  }
  return {
    admitted: true,
    nodeId: worker.nodeId,
    peerId: worker.identity.peerId,
    runtime,
    capabilitySnapshotDigest: snapshot.snapshotDigest,
    explanation: decision.explanation,
  };
}

/** Require peer metadata, a positive generation, a parseable issue time and the supported Ed25519 algorithm. */
function validatePeerIdentity(identity: PeerIdentity): void {
  required(identity.peerId, "peerId");
  required(identity.publicKeyDigest, "publicKeyDigest");
  positiveInteger(identity.generation, "peer generation");
  instant(identity.issuedAt, "issuedAt");
  if (identity.algorithm !== "ed25519") invalid("peer algorithm must be ed25519");
}

/** Require matching organization scope and the project/session coordinates applicable to the chosen scope kind. */
function validateScope(organizationId: string, scope: EnrollmentScope): void {
  if (scope.organizationId !== organizationId) invalid("scope organization mismatch");
  if (scope.kind === "project") required(scope.projectId, "scope.projectId");
  if (scope.kind === "session") {
    required(scope.projectId, "scope.projectId");
    required(scope.sessionId, "scope.sessionId");
    instant(scope.expiresAt, "scope.expiresAt");
  }
}

/** Constrain project/session enrollment to its single scoped project; organization enrollment is broader. */
function validateApprovedProjects(
  scope: EnrollmentScope,
  approvedProjectIds: readonly string[],
): void {
  if (scope.kind === "organization") return;
  if (
    approvedProjectIds.length !== 1 ||
    approvedProjectIds[0] !== scope.projectId
  ) {
    invalid(`${scope.kind} enrollment must approve only its scoped project`);
  }
}

/** Check snapshot identity, resource values and unique protocol-compatible runtimes with valid advertised reference sets. */
function validateCapabilitySnapshot(snapshot: RemoteCapabilitySnapshot): void {
  positiveInteger(snapshot.snapshotGeneration, "snapshotGeneration");
  required(snapshot.snapshotDigest, "snapshotDigest");
  required(snapshot.nodeId, "snapshot.nodeId");
  required(snapshot.peerId, "snapshot.peerId");
  instant(snapshot.observedAt, "snapshot.observedAt");
  sortedUnique(snapshot.securityLabels, "securityLabels");
  sortedUnique(snapshot.dataResidencies, "dataResidencies");
  positiveInteger(snapshot.resources.logicalProcessors, "logicalProcessors");
  positiveInteger(snapshot.resources.memoryBytes, "memoryBytes");
  nonNegativeInteger(
    snapshot.resources.acceleratorMemoryBytes,
    "acceleratorMemoryBytes",
  );
  positiveInteger(snapshot.resources.diskAvailableBytes, "diskAvailableBytes");
  positiveInteger(snapshot.resources.maxConcurrentAttempts, "maxConcurrentAttempts");
  if (snapshot.runtimes.length === 0) invalid("runtimes must not be empty");
  const runtimeIds = new Set<string>();
  for (const runtime of snapshot.runtimes) {
    required(runtime.runtimeId, "runtimeId");
    if (runtimeIds.has(runtime.runtimeId)) invalid("runtimeId must be unique");
    runtimeIds.add(runtime.runtimeId);
    if (runtime.backendProtocolVersion !== AGENT_BACKEND_PROTOCOL_VERSION) {
      invalid("runtime must implement the current AgentBackend protocol");
    }
    required(runtime.adapterVersion, "adapterVersion");
    required(runtime.executableDigest, "executableDigest");
    required(runtime.sandboxProfileId, "sandboxProfileId");
    required(runtime.operatingSystem, "operatingSystem");
    required(runtime.architecture, "architecture");
    sortedUnique(runtime.modelIds, "modelIds");
    sortedUnique(runtime.reasoningProfiles, "reasoningProfiles");
    sortedUnique(runtime.skillIds, "skillIds");
    sortedUnique(runtime.toolCapabilityIds, "toolCapabilityIds");
  }
}

/** Validate the supplied node/runtime disposition, role and repository scope, concurrency ceiling and approval coordinates. */
function validatePoolEntry(entry: ProjectWorkerPoolEntry): void {
  required(entry.nodeId, "entry.nodeId");
  required(entry.runtimeId, "entry.runtimeId");
  if (!WORKER_POOL_DISPOSITIONS.includes(entry.disposition)) invalid("unknown disposition");
  if (entry.allowedRoleIds.length === 0) invalid("entry.allowedRoleIds must not be empty");
  sortedUnique(entry.allowedRoleIds, "entry.allowedRoleIds");
  required(entry.maximumDataClassification, "maximumDataClassification");
  sortedUnique(entry.repositoryPermissionIds, "repositoryPermissionIds");
  positiveInteger(entry.maximumConcurrentAttempts, "maximumConcurrentAttempts");
  required(entry.addedByHumanId, "addedByHumanId");
  required(entry.approvalRef, "approvalRef");
  instant(entry.addedAt, "addedAt");
}

/** Require supported trust/classification rules, bounded numeric ceilings and the policy’s human approval references. */
function validateDispatchPolicy(policy: RemoteDispatchPolicy): void {
  required(policy.policyVersion, "policyVersion");
  if (policy.allowedTrustLevels.length === 0) {
    invalid("allowedTrustLevels must not be empty");
  }
  const trustLevels = sortedUnique(policy.allowedTrustLevels, "allowedTrustLevels");
  if (trustLevels.some((value) => !WORKER_TRUST_LEVELS.includes(value as WorkerTrustLevel))) {
    invalid("allowedTrustLevels contains an unknown trust level");
  }
  required(policy.maximumDataClassification, "maximumDataClassification");
  if (!classificationAtOrBelow("public", policy.maximumDataClassification)) {
    invalid("maximumDataClassification is unknown");
  }
  sortedUnique(policy.allowedResidencies, "allowedResidencies");
  nonNegativeInteger(policy.maximumWorkerWorkload, "maximumWorkerWorkload");
  nonNegativeInteger(policy.maximumCostMicros, "maximumCostMicros");
  nonNegativeInteger(policy.maximumTokenBudget, "maximumTokenBudget");
  nonNegativeInteger(
    policy.maximumExpectedDurationSeconds,
    "maximumExpectedDurationSeconds",
  );
  if (
    !Number.isSafeInteger(policy.minimumReliabilityPermille) ||
    policy.minimumReliabilityPermille < 0 ||
    policy.minimumReliabilityPermille > 1_000
  ) {
    invalid("minimumReliabilityPermille must be between 0 and 1000");
  }
  nonNegativeInteger(policy.maximumFileOverlapCount, "maximumFileOverlapCount");
  required(policy.approvedByHumanId, "policy.approvedByHumanId");
  required(policy.approvalRef, "policy.approvalRef");
  instant(policy.approvedAt, "policy.approvedAt");
}

/** Admit any project for organization scope, otherwise require explicit membership in approved project IDs. */
function enrollmentAllowsProject(enrollment: AgentEnrollment, projectId: string): boolean {
  return (
    enrollment.scope.kind === "organization" ||
    enrollment.approvedProjectIds.includes(projectId)
  );
}

/** Compare only the known public-to-restricted classification order; unknown labels fail closed. */
function classificationAtOrBelow(actual: string, maximum: string): boolean {
  const levels = ["public", "internal", "confidential", "restricted"];
  const actualIndex = levels.indexOf(actual);
  const maximumIndex = levels.indexOf(maximum);
  return actualIndex >= 0 && maximumIndex >= 0 && actualIndex <= maximumIndex;
}

/** Require every selected skill, tool or repository permission to be present in the declared available set. */
function containsAll(haystack: readonly string[], needles: readonly string[]): boolean {
  const available = new Set(haystack);
  return needles.every((needle) => available.has(needle));
}

/** Sort pool entries by node and runtime identity without ranking their scheduling desirability. */
function comparePoolEntries(a: ProjectWorkerPoolEntry, b: ProjectWorkerPoolEntry): number {
  const byNode = a.nodeId.localeCompare(b.nodeId);
  return byNode === 0 ? a.runtimeId.localeCompare(b.runtimeId) : byNode;
}

/** Distinguish revoked from unenrolled workers; time-based expiry is evaluated during dispatch admission. */
function requireCurrentEnrollment(worker: WorkerNode): AgentEnrollment {
  if (worker.enrollmentStatus === "revoked") {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_ENROLLMENT_REVOKED",
      "worker enrollment is revoked",
    );
  }
  if (worker.enrollmentStatus !== "enrolled" || worker.enrollment === null) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_ENROLLMENT_REQUIRED",
      "worker must have a current enrollment",
    );
  }
  return worker.enrollment;
}

/** Fence a worker mutation against concurrent enrollment, identity or capability updates. */
function expectVersion(worker: WorkerNode, expectedVersion: number): void {
  if (worker.version !== expectedVersion) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_VERSION_CONFLICT",
      `worker version conflict: expected ${expectedVersion}, actual ${worker.version}`,
    );
  }
}

/** Fence policy and membership mutations against concurrent pool updates. */
function expectPoolVersion(pool: ProjectWorkerPool, expectedVersion: number): void {
  if (pool.version !== expectedVersion) {
    throw new RemoteWorkerInvariantError(
      "REMOTE_WORKER_VERSION_CONFLICT",
      `worker pool version conflict: expected ${expectedVersion}, actual ${pool.version}`,
    );
  }
}

/** Return a typed dispatch refusal without selecting an alternative worker. */
function refused(reason: RemoteDispatchRefusal): RemoteDispatchAdmission {
  return { admitted: false, reason };
}

/** Require substantive worker metadata no longer than 512 characters. */
function required(value: string, name: string): void {
  if (value.trim().length === 0 || value.length > 512) invalid(`${name} is required and bounded`);
}

/** Require a date string parseable as a finite instant. */
function instant(value: string, name: string): void {
  if (!Number.isFinite(Date.parse(value))) invalid(`${name} must be an RFC 3339 instant`);
}

/** Require a positive safe-integer generation or capacity. */
function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) invalid(`${name} must be a positive integer`);
}

/** Require a nonnegative safe-integer resource or policy limit. */
function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`${name} must be non-negative`);
}

/** Validate bounded reference strings, reject duplicates and return stable ordering. */
function sortedUnique(values: readonly string[], name: string): readonly string[] {
  const normalized = values.map((value) => {
    required(value, name);
    return value;
  });
  if (new Set(normalized).size !== normalized.length) invalid(`${name} must be unique`);
  return [...normalized].sort();
}

/** Normalize malformed worker input into the typed invalid-input error. */
function invalid(message: string): never {
  throw new RemoteWorkerInvariantError("REMOTE_WORKER_INVALID_INPUT", message);
}
