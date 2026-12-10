/** Task-scoped continuity: seal bounded progress, revalidate it against current authority, and compact without discarding unresolved work. */
import {
  canonicalize,
  type CanonicalValue,
} from "./action-hash.js";
import { parseTaskWorkReport, type TaskWorkReport } from "./task-work-report.js";

/**
 * ADR-115 / FR-MEM-006 — provider-neutral, bounded continuity for one exact Task.
 * Contract schema: schemas/task-working-set/task-working-set-checkpoint.v1.schema.json
 */
export const TASK_WORKING_SET_SCHEMA_VERSION =
  "orchestra.task-working-set-checkpoint.v1";
const MAX_CONTEXT_BINDING_RESOURCE_VERSIONS = 256;

export const TASK_WORKING_SET_WORK_UNIT_STATUSES = [
  "completed",
  "active",
  "pending",
  "skipped",
] as const;

export type TaskWorkingSetWorkUnitStatus =
  (typeof TASK_WORKING_SET_WORK_UNIT_STATUSES)[number];

/** Exact resource revision and authorization scope retained with a checkpoint claim. */
export interface TaskWorkingSetReference {
  /** Open, work-kind-neutral discriminator such as file, source, dataset, or browserFlow. */
  readonly referenceKind: string;
  readonly referenceId: string;
  readonly revision: string;
  /** The scope in which this reference was authorized for checkpoint use. */
  readonly projectId: string;
  readonly taskId: string;
}

/** One owner-defined unit of progress, with a subject and evidence that can be revalidated independently. */
export interface TaskWorkingSetWorkUnit {
  readonly workUnitId: string;
  readonly workKind: string;
  readonly label: string;
  readonly status: TaskWorkingSetWorkUnitStatus;
  readonly subject: TaskWorkingSetReference;
  readonly evidence: readonly TaskWorkingSetReference[];
}

/** A bounded observation or provisional conclusion; checkpoint storage does not promote it to an authoritative fact. */
export interface TaskWorkingSetObservation {
  readonly observationId: string;
  readonly standing: "observation" | "provisionalConclusion";
  readonly summary: string;
  readonly subjects: readonly TaskWorkingSetReference[];
  readonly evidence: readonly TaskWorkingSetReference[];
}

/** Reported check outcome with an optional receipt and explicit limitations. */
export interface TaskWorkingSetVerification {
  readonly verificationId: string;
  readonly checkKind: string;
  readonly outcome: "passed" | "failed" | "inconclusive" | "notRun";
  readonly receipt: TaskWorkingSetReference | null;
  readonly limitations: readonly string[];
}

/** Unfinished questions, blockers, uncertainties and unknown effects that continuity must retain. */
export interface TaskWorkingSetUnresolvedItem {
  readonly unresolvedItemId: string;
  readonly kind:
    | "question"
    | "blocker"
    | "uncertainty"
    | "unknownSideEffect";
  readonly summary: string;
  readonly subjects: readonly TaskWorkingSetReference[];
  readonly evidence: readonly TaskWorkingSetReference[];
}

/** Records an affected resource revision so later restoration can detect changed or unavailable work. */
export interface TaskWorkingSetChangedResource {
  readonly disposition: "produced" | "changed";
  readonly resource: TaskWorkingSetReference;
}

/** Source range and content hash behind the checkpoint summary; source references preserve traceability after compaction. */
export interface TaskWorkingSetCompactionCoverage {
  readonly sourceKind: string;
  readonly fromSequence: number;
  readonly throughSequence: number;
  readonly coveredSourceHash: string;
  readonly sources: readonly TaskWorkingSetReference[];
}

/** Owner progress and next-step suggestions, separate from checkpoint authority and integrity metadata. */
export interface TaskWorkingSetPayload {
  readonly workReport?: TaskWorkReport;
  /** Hash of the original semantic input, retained across server binding/normalization. */
  readonly inputDigest?: string;
  readonly workUnits: readonly TaskWorkingSetWorkUnit[];
  readonly observations: readonly TaskWorkingSetObservation[];
  readonly verifications: readonly TaskWorkingSetVerification[];
  readonly unresolvedItems: readonly TaskWorkingSetUnresolvedItem[];
  readonly changedResources: readonly TaskWorkingSetChangedResource[];
  readonly nextAction: string;
  readonly stopConditionRef: string;
  readonly compactionCoverage: TaskWorkingSetCompactionCoverage;
}

/** Either an Ed25519 signature or an installation-authenticated proof seals the canonical checkpoint. */
export type TaskWorkingSetIntegrityEnvelope =
  | {
    readonly method: "signature";
    readonly algorithm: "Ed25519";
    readonly issuer: string;
    readonly keyId: string;
    readonly signature: string;
  }
  | {
    readonly method: "installationAuthenticated";
    readonly installationId: string;
    readonly authenticatorRef: string;
    readonly proof: string;
  };

/** Immutable continuity record for an exact hierarchy, owner, attempt, lease and context receipt. */
export interface TaskWorkingSetCheckpoint {
  readonly schemaVersion: typeof TASK_WORKING_SET_SCHEMA_VERSION;
  readonly checkpointId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly iterationId: string;
  readonly iterationVersion: number;
  readonly featureId: string;
  readonly featureVersion: number;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly attemptId: string;
  readonly attemptVersion: number;
  readonly assignmentGeneration: number;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly fence: number;
  readonly logicalAgentId: string;
  readonly runtimeProfileId: string;
  readonly runtimeProfileVersion: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: string;
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly sequence: number;
  readonly predecessorCheckpointId: string | null;
  readonly createdAtUnixMs: number;
  readonly retentionExpiresAtUnixMs: number;
  readonly classification: string;
  readonly subjectRevisions: readonly TaskWorkingSetReference[];
  readonly payload: TaskWorkingSetPayload;
  readonly checkpointManifestSha256: string;
  readonly integrity: TaskWorkingSetIntegrityEnvelope;
}

/**
 * Exact ADR-115 provenance copied into the ADR-043 receipt when a working set is
 * disclosed. The receipt owns rendered-context integrity; this binding names the
 * immutable checkpoint and revisions that contributed to that rendering.
 */
export interface TaskWorkingSetContextBinding {
  readonly taskId: string;
  readonly taskVersion: number;
  readonly checkpointId: string;
  readonly checkpointSequence: number;
  readonly checkpointManifestSha256: string;
  readonly coveredSourceHash: string;
  readonly workingSetCompilerVersion: string;
  readonly authorizationGeneration: number;
  readonly resourceVersions: readonly TaskWorkingSetReference[];
}

export type TaskWorkingSetMemberKind =
  | "workUnit"
  | "observation"
  | "verification"
  | "unresolvedItem";

/** Current resource availability used to assess an older checkpoint reference. */
export interface TaskWorkingSetResourceObservation {
  readonly referenceKind: string;
  readonly referenceId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly availability: "available" | "unavailable";
  readonly currentRevision: string | null;
}

/** Explicit contradiction or supersession supplied by current canonical state, with a reason reference. */
export interface TaskWorkingSetCanonicalOverride {
  readonly memberKind: TaskWorkingSetMemberKind;
  readonly memberId: string;
  readonly standing: "contradicted" | "superseded";
  readonly reasonRef: string;
}

/** Fresh execution coordinates compared with retained provenance before restoring context. */
export interface TaskWorkingSetCurrentAuthority {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly iterationId: string;
  readonly iterationVersion: number;
  readonly featureId: string;
  readonly featureVersion: number;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly attemptId: string;
  readonly attemptVersion: number;
  readonly assignmentGeneration: number;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly fence: number;
  readonly contextReceiptId: string;
}

/** Per-claim standing after revalidation; affected revisions explain stale or unavailable evidence. */
export interface TaskWorkingSetMemberDelta {
  readonly memberKind: TaskWorkingSetMemberKind;
  readonly memberId: string;
  readonly standing:
    | "current"
    | "stale"
    | "contradicted"
    | "superseded"
    | "unavailable";
  readonly reasonRefs: readonly string[];
  readonly affectedResources: readonly TaskWorkingSetReference[];
}

/** Warns when a resource produced or changed by the owner no longer matches the retained revision. */
export interface TaskWorkingSetChangedResourceWarning {
  readonly reference: TaskWorkingSetReference;
  readonly currentRevision: string | null;
  readonly standing: "stale" | "unavailable";
}

/** Separates authority drift from individual evidence drift so historical progress is not silently reused as current instruction. */
export interface TaskWorkingSetRehydrationDelta {
  readonly checkpointId: string;
  readonly checkpointSequence: number;
  readonly hierarchyChanged: boolean;
  readonly taskVersionChanged: boolean;
  readonly attemptChanged: boolean;
  readonly assignmentChanged: boolean;
  readonly leaseChanged: boolean;
  readonly fenceChanged: boolean;
  readonly contextReceiptChanged: boolean;
  readonly members: readonly TaskWorkingSetMemberDelta[];
  readonly changedResourceWarnings: readonly TaskWorkingSetChangedResourceWarning[];
  readonly revalidationRequiredMemberIds: readonly string[];
}

/** Context-ready continuity payload with current standing and explicit historical planning metadata. */
export interface TaskWorkingSetRehydratedProjection {
  readonly payload: TaskWorkingSetPayload;
  /** Historical suggestions remain available without directing the current turn. */
  readonly planningDelta?: {
    readonly standing: "historical";
    readonly reasonRefs: readonly string[];
  };
  readonly authorityDelta: Omit<
    TaskWorkingSetRehydrationDelta,
    "members" | "changedResourceWarnings" | "revalidationRequiredMemberIds"
  >;
  readonly memberDeltas: readonly TaskWorkingSetMemberDelta[];
  readonly changedResourceWarnings: readonly TaskWorkingSetChangedResourceWarning[];
}

/** Returns a bounded projection or a capacity refusal when the safe minimum cannot fit. */
export type TaskWorkingSetCompactionResult =
  | {
    readonly status: "compacted";
    readonly projection: TaskWorkingSetRehydratedProjection;
    readonly tokenCount: number;
    readonly omittedWorkUnitIds: readonly string[];
    readonly omittedObservationIds: readonly string[];
  }
  | {
    readonly status: "capacityBlocked";
    readonly reason: "SAFE_MINIMUM_EXCEEDS_CONTEXT";
    readonly requiredTokens: number;
    readonly maximumTokens: number;
  };

/** Runtime checkpoint support and reserve thresholds used to request continuity at a safe tool boundary. */
export interface TaskWorkingSetRuntimeQualification {
  readonly qualificationId: string;
  readonly supportsCheckpointTool: boolean;
  readonly providerUsage: "reliable" | "unavailable";
  readonly contextWindowTokens: number;
  readonly checkpointReserveTokens: number;
  readonly terminalNotificationReserveTokens: number;
  readonly maximumActivityUnitsWithoutCheckpoint: number;
  readonly maximumElapsedMsWithoutCheckpoint: number;
}

/** Observed context pressure and explicit shutdown, replacement or handover signals; these do not choose a new owner. */
export interface TaskWorkingSetPressureObservation {
  readonly safeToolBoundary: boolean;
  readonly providerUsedTokens: number | null;
  readonly activityUnitsSinceCheckpoint: number;
  readonly elapsedMsSinceCheckpoint: number;
  readonly controlledShutdownPending: boolean;
  readonly providerSessionReplacementPending: boolean;
  readonly projectLeadHandoverAuthorized: boolean;
  readonly agentRequestedCheckpoint: boolean;
}

export type TaskWorkingSetCheckpointRequestReason =
  | "contextPressure"
  | "boundedActivity"
  | "elapsedWork"
  | "controlledShutdown"
  | "providerSessionReplacement"
  | "projectLeadHandover"
  | "agentRequested";

export type TaskWorkingSetCheckpointRequestDecision =
  | { readonly status: "notRequired" }
  | {
    readonly status: "continuityUnavailable";
    readonly reason: "CHECKPOINT_TOOL_UNSUPPORTED";
  }
  | {
    readonly status: "capacityBlocked";
    readonly reason: "CHECKPOINT_RESERVE_EXCEEDS_CONTEXT";
  }
  | {
    readonly status: "deferredUntilSafeBoundary";
    readonly reason: TaskWorkingSetCheckpointRequestReason;
  }
  | {
    readonly status: "requestCheckpoint";
    readonly reason: TaskWorkingSetCheckpointRequestReason;
    readonly usableTokenCeiling: number;
  };

export type TaskWorkingSetCheckpointDraft = Omit<
  TaskWorkingSetCheckpoint,
  "schemaVersion" | "checkpointManifestSha256" | "integrity"
>;

/** Classification, retention and size ceilings applied before checkpoint sealing and on later validation. */
export interface TaskWorkingSetPolicy {
  readonly policyVersion: string;
  readonly allowedClassifications: readonly string[];
  readonly maxWorkUnits: number;
  readonly maxObservations: number;
  readonly maxVerifications: number;
  readonly maxUnresolvedItems: number;
  readonly maxChangedResources: number;
  readonly maxReferencesPerItem: number;
  readonly maxSubjectRevisions: number;
  readonly maxFieldCharacters: number;
  readonly maxCheckpointBytes: number;
  readonly maxRetentionMs: number;
}

export type TaskWorkingSetContentInspection =
  | { readonly status: "allowed" }
  | { readonly status: "rejected"; readonly reason: string };

/** Injected admission check for checkpoint text; a rejection prevents the checkpoint from being sealed or restored. */
export interface TaskWorkingSetContentInspector {
  inspect(input: {
    readonly fieldPath: string;
    readonly value: string;
    readonly classification: string;
  }): TaskWorkingSetContentInspection;
}

/** Cryptographic boundary for digesting, sealing and verifying canonical checkpoint preimages. */
export interface TaskWorkingSetIntegrityProvider {
  digest(preimage: string): string;
  seal(preimage: string): TaskWorkingSetIntegrityEnvelope;
  verify(input: {
    readonly preimage: string;
    readonly integrity: TaskWorkingSetIntegrityEnvelope;
  }): boolean;
}

/** Distinguishes invalid continuity state from execution or transport failures. */
export class TaskWorkingSetInvariantError extends Error {
  override readonly name = "TaskWorkingSetInvariantError";
}

/** Normalizes and inspects a detached draft, enforces its unsigned byte budget, then seals the exact canonical preimage. */
export function createTaskWorkingSetCheckpoint(input: {
  readonly checkpoint: TaskWorkingSetCheckpointDraft;
  readonly policy: TaskWorkingSetPolicy;
  readonly inspector: TaskWorkingSetContentInspector;
  readonly integrityProvider: TaskWorkingSetIntegrityProvider;
}): TaskWorkingSetCheckpoint {
  const unsigned = normalizeCheckpoint(
    {
      ...structuredClone(input.checkpoint),
      schemaVersion: TASK_WORKING_SET_SCHEMA_VERSION,
    },
    input.policy,
    input.inspector,
  );
  const preimage = taskWorkingSetCheckpointPreimage(unsigned);
  enforceByteLimit(preimage, input.policy.maxCheckpointBytes);
  const checkpointManifestSha256 = input.integrityProvider.digest(preimage);
  exactSha256(checkpointManifestSha256, "checkpointManifestSha256");
  const integrity = input.integrityProvider.seal(preimage);
  validateIntegrityEnvelope(integrity);
  return {
    ...unsigned,
    checkpointManifestSha256,
    integrity: structuredClone(integrity),
  };
}

/** Repeats policy/content validation and requires stored canonical form plus valid digest and seal; current authority is checked separately. */
export function validateTaskWorkingSetCheckpoint(input: {
  readonly checkpoint: TaskWorkingSetCheckpoint;
  readonly policy: TaskWorkingSetPolicy;
  readonly inspector: TaskWorkingSetContentInspector;
  readonly integrityProvider: TaskWorkingSetIntegrityProvider;
}): void {
  const {
    checkpointManifestSha256: _manifest,
    integrity: _integrity,
    ...unsignedCheckpoint
  } = input.checkpoint;
  const normalized = normalizeCheckpoint(
    unsignedCheckpoint,
    input.policy,
    input.inspector,
  );
  if (
    canonicalize(asCanonical(normalized)) !==
    canonicalize(asCanonical(unsignedCheckpoint))
  ) {
    fail("Task working-set checkpoint is not canonical");
  }
  const preimage = taskWorkingSetCheckpointPreimage(unsignedCheckpoint);
  enforceByteLimit(preimage, input.policy.maxCheckpointBytes);
  if (
    input.integrityProvider.digest(preimage) !==
      input.checkpoint.checkpointManifestSha256 ||
    !input.integrityProvider.verify({
      preimage,
      integrity: input.checkpoint.integrity,
    })
  ) {
    fail("Task working-set checkpoint integrity is invalid");
  }
  exactSha256(
    input.checkpoint.checkpointManifestSha256,
    "checkpointManifestSha256",
  );
  validateIntegrityEnvelope(input.checkpoint.integrity);
}

/** Prefixes canonical unsigned checkpoint content with its schema version to keep the integrity domain explicit. */
export function taskWorkingSetCheckpointPreimage(
  checkpoint: Omit<
    TaskWorkingSetCheckpoint,
    "checkpointManifestSha256" | "integrity"
  >,
): string {
  return `${TASK_WORKING_SET_SCHEMA_VERSION}\n${canonicalize(asCanonical(checkpoint))}`;
}

/** Checks receipt provenance and canonical resource revisions within the supplied project and Task scope. */
export function validateTaskWorkingSetContextBinding(input: {
  readonly binding: TaskWorkingSetContextBinding;
  readonly projectId: string;
  readonly taskId: string;
}): void {
  const { binding } = input;
  exactKeys(binding, [
    "taskId",
    "taskVersion",
    "checkpointId",
    "checkpointSequence",
    "checkpointManifestSha256",
    "coveredSourceHash",
    "workingSetCompilerVersion",
    "authorizationGeneration",
    "resourceVersions",
  ], "workingSetBinding");
  identifier(binding.taskId, "workingSetBinding.taskId");
  identifier(binding.checkpointId, "workingSetBinding.checkpointId");
  identifier(
    binding.workingSetCompilerVersion,
    "workingSetBinding.workingSetCompilerVersion",
  );
  positiveInteger(binding.taskVersion, "workingSetBinding.taskVersion");
  positiveInteger(
    binding.checkpointSequence,
    "workingSetBinding.checkpointSequence",
  );
  positiveInteger(
    binding.authorizationGeneration,
    "workingSetBinding.authorizationGeneration",
  );
  exactSha256(
    binding.checkpointManifestSha256,
    "workingSetBinding.checkpointManifestSha256",
  );
  exactSha256(
    binding.coveredSourceHash,
    "workingSetBinding.coveredSourceHash",
  );
  if (binding.taskId !== input.taskId) {
    fail("Task working-set context binding crossed its Task");
  }
  const resourceVersions = normalizeReferences(
    binding.resourceVersions,
    "workingSetBinding.resourceVersions",
    { projectId: input.projectId, taskId: input.taskId },
    MAX_CONTEXT_BINDING_RESOURCE_VERSIONS,
    true,
  );
  if (
    canonicalize(asCanonical(resourceVersions)) !==
    canonicalize(asCanonical(binding.resourceVersions))
  ) {
    fail("Task working-set context resource versions are not canonical");
  }
}

/**
 * Compare one validated immutable checkpoint with current canonical authority.
 * The result never mutates or promotes checkpoint content; it only describes what
 * a rehydrating compiler must label or revalidate before use.
 */
export function classifyTaskWorkingSetForRehydration(input: {
  readonly checkpoint: TaskWorkingSetCheckpoint;
  readonly currentAuthority: TaskWorkingSetCurrentAuthority;
  readonly resourceObservations: readonly TaskWorkingSetResourceObservation[];
  readonly canonicalOverrides: readonly TaskWorkingSetCanonicalOverride[];
}): TaskWorkingSetRehydrationDelta {
  const { checkpoint, currentAuthority } = input;
  exactKeys(currentAuthority, [
    "tenantId",
    "workspaceId",
    "projectId",
    "iterationId",
    "iterationVersion",
    "featureId",
    "featureVersion",
    "taskId",
    "taskVersion",
    "attemptId",
    "attemptVersion",
    "assignmentGeneration",
    "leaseId",
    "leaseGeneration",
    "fence",
    "contextReceiptId",
  ], "currentAuthority");
  if (
    checkpoint.tenantId !== currentAuthority.tenantId ||
    checkpoint.workspaceId !== currentAuthority.workspaceId ||
    checkpoint.projectId !== currentAuthority.projectId ||
    checkpoint.taskId !== currentAuthority.taskId
  ) {
    fail("Task working-set rehydration crossed its storage scope");
  }
  for (const [name, value] of Object.entries({
    iterationVersion: currentAuthority.iterationVersion,
    featureVersion: currentAuthority.featureVersion,
    taskVersion: currentAuthority.taskVersion,
    attemptVersion: currentAuthority.attemptVersion,
    assignmentGeneration: currentAuthority.assignmentGeneration,
    leaseGeneration: currentAuthority.leaseGeneration,
    fence: currentAuthority.fence,
  })) positiveInteger(value, `currentAuthority.${name}`);
  for (const [name, value] of Object.entries({
    iterationId: currentAuthority.iterationId,
    featureId: currentAuthority.featureId,
    attemptId: currentAuthority.attemptId,
    leaseId: currentAuthority.leaseId,
    contextReceiptId: currentAuthority.contextReceiptId,
  })) identifier(value, `currentAuthority.${name}`);

  const resources = new Map<string, TaskWorkingSetResourceObservation>();
  for (const observation of input.resourceObservations) {
    exactKeys(observation, [
      "referenceKind",
      "referenceId",
      "projectId",
      "taskId",
      "availability",
      "currentRevision",
    ], "resourceObservation");
    identifier(observation.referenceKind, "resourceObservation.referenceKind");
    identifier(observation.referenceId, "resourceObservation.referenceId");
    if (
      observation.projectId !== checkpoint.projectId ||
      observation.taskId !== checkpoint.taskId
    ) fail("Task working-set resource observation crossed its scope");
    if (
      observation.availability !== "available" &&
      observation.availability !== "unavailable"
    ) fail("resourceObservation.availability is invalid");
    if (
      observation.availability === "available" &&
      observation.currentRevision === null
    ) fail("available Task working-set resource lacks a revision");
    if (
      observation.availability === "unavailable" &&
      observation.currentRevision !== null
    ) fail("unavailable Task working-set resource disclosed a revision");
    if (observation.currentRevision !== null) {
      identifier(
        observation.currentRevision,
        "resourceObservation.currentRevision",
      );
    }
    const key = resourceIdentityKey(observation);
    if (resources.has(key)) fail("resource observations must be unique");
    resources.set(key, structuredClone(observation));
  }

  const overrides = new Map<string, TaskWorkingSetCanonicalOverride>();
  for (const override of input.canonicalOverrides) {
    exactKeys(override, [
      "memberKind",
      "memberId",
      "standing",
      "reasonRef",
    ], "canonicalOverride");
    identifier(override.memberId, "canonicalOverride.memberId");
    identifier(override.reasonRef, "canonicalOverride.reasonRef");
    if (!memberKinds().includes(override.memberKind)) {
      fail("canonicalOverride.memberKind is invalid");
    }
    if (
      override.standing !== "contradicted" &&
      override.standing !== "superseded"
    ) fail("canonicalOverride.standing is invalid");
    const key = memberKey(override.memberKind, override.memberId);
    if (overrides.has(key)) fail("canonical overrides must be unique");
    overrides.set(key, structuredClone(override));
  }

  const taskVersionChanged = checkpoint.taskVersion !== currentAuthority.taskVersion;
  const hierarchyChanged =
    checkpoint.iterationId !== currentAuthority.iterationId ||
    checkpoint.iterationVersion !== currentAuthority.iterationVersion ||
    checkpoint.featureId !== currentAuthority.featureId ||
    checkpoint.featureVersion !== currentAuthority.featureVersion;
  // Record bookkeeping changes in the authority delta. They do not invalidate
  // unrelated file observations, completed work, or verification evidence.
  const hierarchyMoved = checkpoint.iterationId !== currentAuthority.iterationId ||
    checkpoint.featureId !== currentAuthority.featureId;
  for (const [referenceKind, referenceId, version] of [
    ["task", currentAuthority.taskId, currentAuthority.taskVersion],
    ["feature", currentAuthority.featureId, currentAuthority.featureVersion],
    ["iteration", currentAuthority.iterationId, currentAuthority.iterationVersion],
  ] as const) {
    const observation = { referenceKind, referenceId, projectId: currentAuthority.projectId,
      taskId: currentAuthority.taskId, availability: "available" as const, currentRevision: `version:${version}` };
    resources.set(resourceIdentityKey(observation), observation);
  }
  const members = semanticMembers(checkpoint.payload).map((member) => {
    const override = overrides.get(memberKey(member.memberKind, member.memberId));
    const affectedResources: TaskWorkingSetReference[] = [];
    let unavailable = false;
    let stale = false;
    for (const reference of member.references) {
      const observed = resources.get(resourceIdentityKey(reference));
      if (observed === undefined || observed.availability === "unavailable") {
        unavailable = true;
        affectedResources.push(structuredClone(reference));
      } else if (observed.currentRevision !== reference.revision) {
        stale = true;
        affectedResources.push(structuredClone(reference));
      }
    }
    const standing = override?.standing ??
      (hierarchyMoved
        ? "stale"
        : unavailable
          ? "unavailable"
          : stale
            ? "stale"
            : "current");
    const reasonRefs = override === undefined
      ? [
        ...(hierarchyMoved ? ["canonical:hierarchy-moved"] : []),
        ...(unavailable ? ["canonical:resource-unavailable"] : []),
        ...(stale ? ["canonical:resource-revision-changed"] : []),
      ]
      : [override.reasonRef];
    return {
      memberKind: member.memberKind,
      memberId: member.memberId,
      standing,
      reasonRefs,
      affectedResources: uniqueReferences(affectedResources),
    } satisfies TaskWorkingSetMemberDelta;
  });
  const knownMembers = new Set(members.map((member) =>
    memberKey(member.memberKind, member.memberId)
  ));
  for (const key of overrides.keys()) {
    if (!knownMembers.has(key)) fail("canonical override names an unknown working-set member");
  }
  members.sort((left, right) =>
    memberKey(left.memberKind, left.memberId).localeCompare(
      memberKey(right.memberKind, right.memberId),
    )
  );

  const referenced = allCheckpointReferences(checkpoint);
  const changedResourceWarnings: TaskWorkingSetChangedResourceWarning[] = [];
  for (const reference of referenced) {
    const observed = resources.get(resourceIdentityKey(reference));
    if (observed === undefined || observed.availability === "unavailable") {
      changedResourceWarnings.push({
        reference,
        currentRevision: null,
        standing: "unavailable",
      });
      continue;
    }
    if (observed.currentRevision !== reference.revision) {
      changedResourceWarnings.push({
        reference,
        currentRevision: observed.currentRevision,
        standing: "stale",
      });
    }
  }
  const revalidationRequiredMemberIds = members
    .filter((member) => member.standing !== "current")
    .map((member) => `${member.memberKind}:${member.memberId}`);
  return {
    checkpointId: checkpoint.checkpointId,
    checkpointSequence: checkpoint.sequence,
    hierarchyChanged,
    taskVersionChanged,
    attemptChanged:
      checkpoint.attemptId !== currentAuthority.attemptId ||
      checkpoint.attemptVersion !== currentAuthority.attemptVersion,
    assignmentChanged:
      checkpoint.assignmentGeneration !== currentAuthority.assignmentGeneration,
    leaseChanged:
      checkpoint.leaseId !== currentAuthority.leaseId ||
      checkpoint.leaseGeneration !== currentAuthority.leaseGeneration,
    fenceChanged: checkpoint.fence !== currentAuthority.fence,
    contextReceiptChanged:
      checkpoint.contextReceiptId !== currentAuthority.contextReceiptId,
    members,
    changedResourceWarnings,
    revalidationRequiredMemberIds,
  };
}

/**
 * Deterministic, typed compaction. Every non-current delta, unresolved item,
 * active/pending unit, verification, changed resource, next action, stop condition,
 * and coverage record belongs to the safe minimum and is never silently dropped.
 */
export function compactTaskWorkingSetForRehydration(input: {
  readonly checkpoint: TaskWorkingSetCheckpoint;
  readonly delta: TaskWorkingSetRehydrationDelta;
  readonly maximumTokens: number;
  readonly countTokens: (canonicalProjection: string) => number;
}): TaskWorkingSetCompactionResult {
  positiveInteger(input.maximumTokens, "maximumTokens");
  if (
    input.delta.checkpointId !== input.checkpoint.checkpointId ||
    input.delta.checkpointSequence !== input.checkpoint.sequence
  ) fail("Task working-set compaction received a foreign rehydration delta");
  const requiredWorkUnits = input.checkpoint.payload.workUnits.filter(
    ({ status }) => status === "active" || status === "pending",
  );
  const optionalWorkUnits = input.checkpoint.payload.workUnits.filter(
    ({ status }) => status === "completed" || status === "skipped",
  );
  const authorityDelta = {
    checkpointId: input.delta.checkpointId,
    checkpointSequence: input.delta.checkpointSequence,
    hierarchyChanged: input.delta.hierarchyChanged,
    taskVersionChanged: input.delta.taskVersionChanged,
    attemptChanged: input.delta.attemptChanged,
    assignmentChanged: input.delta.assignmentChanged,
    leaseChanged: input.delta.leaseChanged,
    fenceChanged: input.delta.fenceChanged,
    contextReceiptChanged: input.delta.contextReceiptChanged,
  };
  const memberDeltas = input.delta.members.filter(
    ({ standing }) => standing !== "current",
  );
  const planningReasons = [
    ...(input.delta.taskVersionChanged ? ["canonical:task-version-changed"] : []),
    ...(input.delta.hierarchyChanged ? ["canonical:hierarchy-changed"] : []),
    ...(memberDeltas.length > 0 || input.delta.changedResourceWarnings.length > 0
      ? ["canonical:checkpoint-inputs-changed"] : []),
  ];
  let projection: TaskWorkingSetRehydratedProjection = {
    payload: {
      ...structuredClone(input.checkpoint.payload),
      workUnits: structuredClone(requiredWorkUnits),
      observations: [],
    },
    authorityDelta,
    ...(planningReasons.length === 0 ? {} : {
      planningDelta: { standing: "historical" as const, reasonRefs: planningReasons },
    }),
    memberDeltas: structuredClone(memberDeltas),
    changedResourceWarnings: structuredClone(
      input.delta.changedResourceWarnings,
    ),
  };
  let tokenCount = projectionTokens(projection, input.countTokens);
  if (tokenCount > input.maximumTokens) {
    return {
      status: "capacityBlocked",
      reason: "SAFE_MINIMUM_EXCEEDS_CONTEXT",
      requiredTokens: tokenCount,
      maximumTokens: input.maximumTokens,
    };
  }
  const retainedOptionalWorkUnits: TaskWorkingSetWorkUnit[] = [];
  for (const workUnit of optionalWorkUnits) {
    const candidate = {
      ...projection,
      payload: {
        ...projection.payload,
        workUnits: [...requiredWorkUnits, ...retainedOptionalWorkUnits, workUnit],
      },
    };
    const candidateTokens = projectionTokens(candidate, input.countTokens);
    if (candidateTokens <= input.maximumTokens) {
      retainedOptionalWorkUnits.push(structuredClone(workUnit));
      tokenCount = candidateTokens;
    }
  }
  projection = {
    ...projection,
    payload: {
      ...projection.payload,
      workUnits: [...requiredWorkUnits, ...retainedOptionalWorkUnits],
    },
  };
  const retainedObservations: TaskWorkingSetObservation[] = [];
  for (const observation of input.checkpoint.payload.observations) {
    const candidate = {
      ...projection,
      payload: {
        ...projection.payload,
        observations: [...retainedObservations, observation],
      },
    };
    const candidateTokens = projectionTokens(candidate, input.countTokens);
    if (candidateTokens <= input.maximumTokens) {
      retainedObservations.push(structuredClone(observation));
      tokenCount = candidateTokens;
    }
  }
  projection = {
    ...projection,
    payload: {
      ...projection.payload,
      observations: retainedObservations,
    },
  };
  const retainedWorkUnitIds = new Set(
    projection.payload.workUnits.map(({ workUnitId }) => workUnitId),
  );
  const retainedObservationIds = new Set(
    projection.payload.observations.map(({ observationId }) => observationId),
  );
  return {
    status: "compacted",
    projection,
    tokenCount,
    omittedWorkUnitIds: input.checkpoint.payload.workUnits
      .filter(({ workUnitId }) => !retainedWorkUnitIds.has(workUnitId))
      .map(({ workUnitId }) => workUnitId),
    omittedObservationIds: input.checkpoint.payload.observations
      .filter(({ observationId }) => !retainedObservationIds.has(observationId))
      .map(({ observationId }) => observationId),
  };
}

/**
 * Decide only whether the already-addressed Task should be asked for a checkpoint.
 * This policy never chooses compaction, retry, recovery, handover, or lifecycle action.
 */
export function decideTaskWorkingSetCheckpointRequest(input: {
  readonly qualification: TaskWorkingSetRuntimeQualification;
  readonly observation: TaskWorkingSetPressureObservation;
}): TaskWorkingSetCheckpointRequestDecision {
  const { qualification, observation } = input;
  exactKeys(qualification, [
    "qualificationId",
    "supportsCheckpointTool",
    "providerUsage",
    "contextWindowTokens",
    "checkpointReserveTokens",
    "terminalNotificationReserveTokens",
    "maximumActivityUnitsWithoutCheckpoint",
    "maximumElapsedMsWithoutCheckpoint",
  ], "workingSetQualification");
  exactKeys(observation, [
    "safeToolBoundary",
    "providerUsedTokens",
    "activityUnitsSinceCheckpoint",
    "elapsedMsSinceCheckpoint",
    "controlledShutdownPending",
    "providerSessionReplacementPending",
    "projectLeadHandoverAuthorized",
    "agentRequestedCheckpoint",
  ], "workingSetPressureObservation");
  identifier(qualification.qualificationId, "qualificationId");
  if (typeof qualification.supportsCheckpointTool !== "boolean") {
    fail("supportsCheckpointTool must be boolean");
  }
  if (
    qualification.providerUsage !== "reliable" &&
    qualification.providerUsage !== "unavailable"
  ) fail("providerUsage is invalid");
  for (const [name, value] of Object.entries({
    safeToolBoundary: observation.safeToolBoundary,
    controlledShutdownPending: observation.controlledShutdownPending,
    providerSessionReplacementPending:
      observation.providerSessionReplacementPending,
    projectLeadHandoverAuthorized:
      observation.projectLeadHandoverAuthorized,
    agentRequestedCheckpoint: observation.agentRequestedCheckpoint,
  })) {
    if (typeof value !== "boolean") fail(`${name} must be boolean`);
  }
  for (const [name, value] of Object.entries({
    contextWindowTokens: qualification.contextWindowTokens,
    checkpointReserveTokens: qualification.checkpointReserveTokens,
    terminalNotificationReserveTokens:
      qualification.terminalNotificationReserveTokens,
    maximumActivityUnitsWithoutCheckpoint:
      qualification.maximumActivityUnitsWithoutCheckpoint,
    maximumElapsedMsWithoutCheckpoint:
      qualification.maximumElapsedMsWithoutCheckpoint,
  })) positiveInteger(value, name);
  nonNegativeInteger(
    observation.activityUnitsSinceCheckpoint,
    "activityUnitsSinceCheckpoint",
  );
  nonNegativeInteger(
    observation.elapsedMsSinceCheckpoint,
    "elapsedMsSinceCheckpoint",
  );
  if (
    qualification.providerUsage === "reliable" &&
    observation.providerUsedTokens === null
  ) fail("reliable provider usage observation is missing");
  if (
    qualification.providerUsage === "unavailable" &&
    observation.providerUsedTokens !== null
  ) fail("unavailable provider usage cannot claim a token count");
  if (observation.providerUsedTokens !== null) {
    nonNegativeInteger(observation.providerUsedTokens, "providerUsedTokens");
  }
  if (!qualification.supportsCheckpointTool) {
    return {
      status: "continuityUnavailable",
      reason: "CHECKPOINT_TOOL_UNSUPPORTED",
    };
  }
  const reservedTokens =
    qualification.checkpointReserveTokens +
    qualification.terminalNotificationReserveTokens;
  if (reservedTokens >= qualification.contextWindowTokens) {
    return {
      status: "capacityBlocked",
      reason: "CHECKPOINT_RESERVE_EXCEEDS_CONTEXT",
    };
  }
  const usableTokenCeiling = qualification.contextWindowTokens - reservedTokens;
  const reason: TaskWorkingSetCheckpointRequestReason | undefined =
    observation.controlledShutdownPending
      ? "controlledShutdown"
      : observation.providerSessionReplacementPending
        ? "providerSessionReplacement"
        : observation.projectLeadHandoverAuthorized
          ? "projectLeadHandover"
          : observation.agentRequestedCheckpoint
            ? "agentRequested"
            : observation.providerUsedTokens !== null &&
                observation.providerUsedTokens >= usableTokenCeiling
              ? "contextPressure"
              : qualification.providerUsage === "unavailable" &&
                  observation.activityUnitsSinceCheckpoint >=
                    qualification.maximumActivityUnitsWithoutCheckpoint
                ? "boundedActivity"
                : observation.elapsedMsSinceCheckpoint >=
                    qualification.maximumElapsedMsWithoutCheckpoint
                  ? "elapsedWork"
                  : undefined;
  if (reason === undefined) return { status: "notRequired" };
  return observation.safeToolBoundary
    ? { status: "requestCheckpoint", reason, usableTokenCeiling }
    : { status: "deferredUntilSafeBoundary", reason };
}

/** Collects claim identities and their references across progress, observations, verification and unresolved work. */
function semanticMembers(payload: TaskWorkingSetPayload): readonly {
  readonly memberKind: TaskWorkingSetMemberKind;
  readonly memberId: string;
  readonly references: readonly TaskWorkingSetReference[];
}[] {
  return [
    ...payload.workUnits.map((unit) => ({
      memberKind: "workUnit" as const,
      memberId: unit.workUnitId,
      references: [unit.subject, ...unit.evidence],
    })),
    ...payload.observations.map((observation) => ({
      memberKind: "observation" as const,
      memberId: observation.observationId,
      references: [...observation.subjects, ...observation.evidence],
    })),
    ...payload.verifications.map((verification) => ({
      memberKind: "verification" as const,
      memberId: verification.verificationId,
      references: verification.receipt === null ? [] : [verification.receipt],
    })),
    ...payload.unresolvedItems.map((item) => ({
      memberKind: "unresolvedItem" as const,
      memberId: item.unresolvedItemId,
      references: [...item.subjects, ...item.evidence],
    })),
  ];
}

/** Unifies all claim, changed-resource and coverage references for current-state observation. */
function allCheckpointReferences(
  checkpoint: TaskWorkingSetCheckpoint,
): readonly TaskWorkingSetReference[] {
  return uniqueReferences([
    ...checkpoint.subjectRevisions,
    ...semanticMembers(checkpoint.payload).flatMap((member) => member.references),
    ...checkpoint.payload.changedResources.map(({ resource }) => resource),
    ...checkpoint.payload.compactionCoverage.sources,
  ]);
}

/** Keeps iteration over the four revalidatable claim categories consistent. */
function memberKinds(): readonly TaskWorkingSetMemberKind[] {
  return ["workUnit", "observation", "verification", "unresolvedItem"];
}

/** Separates claim kind from ID using a delimiter rejected by checkpoint identifier validation. */
function memberKey(kind: TaskWorkingSetMemberKind, id: string): string {
  return `${kind}\u0000${id}`;
}

/** Identifies a resource without its revision so current observations can be compared with older claims. */
function resourceIdentityKey(reference: {
  readonly referenceKind: string;
  readonly referenceId: string;
  readonly projectId: string;
  readonly taskId: string;
}): string {
  return [
    reference.referenceKind,
    reference.referenceId,
    reference.projectId,
    reference.taskId,
  ].join("\u0000");
}

/** Deduplicates exact revisions, clones them and sorts their composite keys for deterministic projection. */
function uniqueReferences(
  references: readonly TaskWorkingSetReference[],
): readonly TaskWorkingSetReference[] {
  const byKey = new Map<string, TaskWorkingSetReference>();
  for (const reference of references) byKey.set(referenceKey(reference), reference);
  return [...byKey.values()]
    .map((reference) => structuredClone(reference))
    .sort((left, right) => referenceKey(left).localeCompare(referenceKey(right)));
}

/** Counts the canonical projection through the supplied tokenizer and rejects invalid counter results. */
function projectionTokens(
  projection: TaskWorkingSetRehydratedProjection,
  countTokens: (canonicalProjection: string) => number,
): number {
  const count = countTokens(canonicalize(asCanonical(projection)));
  if (!Number.isSafeInteger(count) || count < 0) {
    fail("Task working-set token counter returned an invalid value");
  }
  return count;
}

/** Validates closed provenance, classification, retention and predecessor shape, then binds normalized payload content to this Task and attempt. */
function normalizeCheckpoint(
  checkpoint: Omit<
    TaskWorkingSetCheckpoint,
    "checkpointManifestSha256" | "integrity"
  >,
  policy: TaskWorkingSetPolicy,
  inspector: TaskWorkingSetContentInspector,
): Omit<
  TaskWorkingSetCheckpoint,
  "checkpointManifestSha256" | "integrity"
> {
  exactKeys(checkpoint, [
    "schemaVersion",
    "checkpointId",
    "tenantId",
    "workspaceId",
    "projectId",
    "iterationId",
    "iterationVersion",
    "featureId",
    "featureVersion",
    "taskId",
    "taskVersion",
    "attemptId",
    "attemptVersion",
    "assignmentGeneration",
    "leaseId",
    "leaseGeneration",
    "fence",
    "logicalAgentId",
    "runtimeProfileId",
    "runtimeProfileVersion",
    "modelProfileId",
    "modelProfileVersion",
    "contextReceiptId",
    "contextReceiptHash",
    "sequence",
    "predecessorCheckpointId",
    "createdAtUnixMs",
    "retentionExpiresAtUnixMs",
    "classification",
    "subjectRevisions",
    "payload",
  ], "checkpoint");
  validatePolicy(policy);
  if (checkpoint.schemaVersion !== TASK_WORKING_SET_SCHEMA_VERSION) {
    fail("Task working-set schema version changed");
  }
  for (const [name, value] of Object.entries({
    checkpointId: checkpoint.checkpointId,
    tenantId: checkpoint.tenantId,
    workspaceId: checkpoint.workspaceId,
    projectId: checkpoint.projectId,
    iterationId: checkpoint.iterationId,
    featureId: checkpoint.featureId,
    taskId: checkpoint.taskId,
    attemptId: checkpoint.attemptId,
    leaseId: checkpoint.leaseId,
    logicalAgentId: checkpoint.logicalAgentId,
    runtimeProfileId: checkpoint.runtimeProfileId,
    runtimeProfileVersion: checkpoint.runtimeProfileVersion,
    modelProfileId: checkpoint.modelProfileId,
    modelProfileVersion: checkpoint.modelProfileVersion,
    contextReceiptId: checkpoint.contextReceiptId,
    contextReceiptHash: checkpoint.contextReceiptHash,
    classification: checkpoint.classification,
  })) {
    identifier(value, name);
  }
  for (const [name, value] of Object.entries({
    iterationVersion: checkpoint.iterationVersion,
    featureVersion: checkpoint.featureVersion,
    taskVersion: checkpoint.taskVersion,
    attemptVersion: checkpoint.attemptVersion,
    assignmentGeneration: checkpoint.assignmentGeneration,
    leaseGeneration: checkpoint.leaseGeneration,
    fence: checkpoint.fence,
    sequence: checkpoint.sequence,
    createdAtUnixMs: checkpoint.createdAtUnixMs,
    retentionExpiresAtUnixMs: checkpoint.retentionExpiresAtUnixMs,
  })) {
    positiveInteger(value, name);
  }
  existingSha256(checkpoint.contextReceiptHash, "contextReceiptHash");
  if (!policy.allowedClassifications.includes(checkpoint.classification)) {
    fail("Task working-set classification exceeds policy");
  }
  if (
    checkpoint.retentionExpiresAtUnixMs <= checkpoint.createdAtUnixMs ||
    checkpoint.retentionExpiresAtUnixMs - checkpoint.createdAtUnixMs >
      policy.maxRetentionMs
  ) {
    fail("Task working-set retention exceeds policy");
  }
  if (checkpoint.sequence === 1) {
    if (checkpoint.predecessorCheckpointId !== null) {
      fail("First Task working-set checkpoint cannot name a predecessor");
    }
  } else {
    if (checkpoint.predecessorCheckpointId === null) {
      fail("Later Task working-set checkpoint must name its predecessor");
    }
    identifier(
      checkpoint.predecessorCheckpointId,
      "predecessorCheckpointId",
    );
  }
  const coordinates = {
    projectId: checkpoint.projectId,
    taskId: checkpoint.taskId,
  };
  const subjectRevisions = normalizeReferences(
    checkpoint.subjectRevisions,
    "subjectRevisions",
    coordinates,
    policy.maxSubjectRevisions,
    true,
    {
      inspector,
      classification: checkpoint.classification,
      maxFieldCharacters: policy.maxFieldCharacters,
    },
  );
  const payload = normalizePayload(
    checkpoint.payload,
    coordinates,
    checkpoint.classification,
    policy,
    inspector,
  );
  if (payload.workReport !== undefined && (payload.workReport.taskId !== checkpoint.taskId ||
    payload.workReport.attemptId !== checkpoint.attemptId)) fail("Owner report scope is invalid");
  return {
    ...structuredClone(checkpoint),
    subjectRevisions,
    payload,
  };
}

/** Inspects owner-authored content, bounds collections and canonicalizes member ordering without upgrading the standing of any claim. */
function normalizePayload(
  payload: TaskWorkingSetPayload,
  coordinates: { readonly projectId: string; readonly taskId: string },
  classification: string,
  policy: TaskWorkingSetPolicy,
  inspector: TaskWorkingSetContentInspector,
): TaskWorkingSetPayload {
  exactKeys(payload, [
    "workUnits",
    "observations",
    "verifications",
    "unresolvedItems",
    "changedResources",
    "nextAction",
    "stopConditionRef",
    "compactionCoverage",
    ...(payload.workReport === undefined ? [] : ["workReport"]),
    ...(payload.inputDigest === undefined ? [] : ["inputDigest"]),
  ], "payload");
  if (payload.workUnits.length < 1) {
    fail("Task working set must contain at least one work unit");
  }
  atMost(payload.workUnits.length, policy.maxWorkUnits, "workUnits");
  atMost(payload.observations.length, policy.maxObservations, "observations");
  atMost(
    payload.verifications.length,
    policy.maxVerifications,
    "verifications",
  );
  atMost(
    payload.unresolvedItems.length,
    policy.maxUnresolvedItems,
    "unresolvedItems",
  );
  atMost(
    payload.changedResources.length,
    policy.maxChangedResources,
    "changedResources",
  );

  const workUnits = payload.workUnits.map((unit, index) => {
    exactKeys(unit, [
      "workUnitId",
      "workKind",
      "label",
      "status",
      "subject",
      "evidence",
    ], `workUnits[${index}]`);
    inspectIdentifier(
      inspector,
      `workUnits[${index}].workUnitId`,
      unit.workUnitId,
      classification,
      policy.maxFieldCharacters,
    );
    inspectIdentifier(
      inspector,
      `workUnits[${index}].workKind`,
      unit.workKind,
      classification,
      policy.maxFieldCharacters,
    );
    if (!TASK_WORKING_SET_WORK_UNIT_STATUSES.includes(unit.status)) {
      fail(`workUnits[${index}].status is invalid`);
    }
    inspectText(
      inspector,
      `workUnits[${index}].label`,
      unit.label,
      classification,
      policy.maxFieldCharacters,
    );
    return {
      ...structuredClone(unit),
      subject: normalizeReference(
        unit.subject,
        `workUnits[${index}].subject`,
        coordinates,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
      evidence: normalizeReferences(
        unit.evidence,
        `workUnits[${index}].evidence`,
        coordinates,
        policy.maxReferencesPerItem,
        false,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
    };
  });

  uniqueBy(workUnits, (unit) => unit.workUnitId, "workUnitId");
  workUnits.sort((left, right) => left.workUnitId.localeCompare(right.workUnitId));

  const observations = payload.observations.map((observation, index) => {
    exactKeys(observation, [
      "observationId",
      "standing",
      "summary",
      "subjects",
      "evidence",
    ], `observations[${index}]`);
    inspectIdentifier(
      inspector,
      `observations[${index}].observationId`,
      observation.observationId,
      classification,
      policy.maxFieldCharacters,
    );
    if (
      observation.standing !== "observation" &&
      observation.standing !== "provisionalConclusion"
    ) {
      fail(`observations[${index}].standing is invalid`);
    }
    inspectText(
      inspector,
      `observations[${index}].summary`,
      observation.summary,
      classification,
      policy.maxFieldCharacters,
    );
    return {
      ...structuredClone(observation),
      subjects: normalizeReferences(
        observation.subjects,
        `observations[${index}].subjects`,
        coordinates,
        policy.maxReferencesPerItem,
        true,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
      evidence: normalizeReferences(
        observation.evidence,
        `observations[${index}].evidence`,
        coordinates,
        policy.maxReferencesPerItem,
        false,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
    };
  });
  uniqueBy(
    observations,
    (observation) => observation.observationId,
    "observationId",
  );
  observations.sort((left, right) =>
    left.observationId.localeCompare(right.observationId)
  );

  const verifications = payload.verifications.map((verification, index) => {
    exactKeys(verification, [
      "verificationId",
      "checkKind",
      "outcome",
      "receipt",
      "limitations",
    ], `verifications[${index}]`);
    inspectIdentifier(
      inspector,
      `verifications[${index}].verificationId`,
      verification.verificationId,
      classification,
      policy.maxFieldCharacters,
    );
    inspectIdentifier(
      inspector,
      `verifications[${index}].checkKind`,
      verification.checkKind,
      classification,
      policy.maxFieldCharacters,
    );
    if (
      !["passed", "failed", "inconclusive", "notRun"].includes(
        verification.outcome,
      )
    ) {
      fail(`verifications[${index}].outcome is invalid`);
    }
    const limitations = verification.limitations.map((limitation, itemIndex) => {
      inspectText(
        inspector,
        `verifications[${index}].limitations[${itemIndex}]`,
        limitation,
        classification,
        policy.maxFieldCharacters,
      );
      return limitation;
    });
    uniqueStrings(limitations, `verifications[${index}].limitations`);
    limitations.sort();
    return {
      ...structuredClone(verification),
      receipt:
        verification.receipt === null
          ? null
          : normalizeReference(
            verification.receipt,
            `verifications[${index}].receipt`,
            coordinates,
            {
              inspector,
              classification,
              maxFieldCharacters: policy.maxFieldCharacters,
            },
          ),
      limitations,
    };
  });
  uniqueBy(
    verifications,
    (verification) => verification.verificationId,
    "verificationId",
  );
  verifications.sort((left, right) =>
    left.verificationId.localeCompare(right.verificationId)
  );

  const unresolvedItems = payload.unresolvedItems.map((item, index) => {
    exactKeys(item, [
      "unresolvedItemId",
      "kind",
      "summary",
      "subjects",
      "evidence",
    ], `unresolvedItems[${index}]`);
    inspectIdentifier(
      inspector,
      `unresolvedItems[${index}].unresolvedItemId`,
      item.unresolvedItemId,
      classification,
      policy.maxFieldCharacters,
    );
    if (
      !["question", "blocker", "uncertainty", "unknownSideEffect"].includes(
        item.kind,
      )
    ) {
      fail(`unresolvedItems[${index}].kind is invalid`);
    }
    inspectText(
      inspector,
      `unresolvedItems[${index}].summary`,
      item.summary,
      classification,
      policy.maxFieldCharacters,
    );
    return {
      ...structuredClone(item),
      subjects: normalizeReferences(
        item.subjects,
        `unresolvedItems[${index}].subjects`,
        coordinates,
        policy.maxReferencesPerItem,
        false,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
      evidence: normalizeReferences(
        item.evidence,
        `unresolvedItems[${index}].evidence`,
        coordinates,
        policy.maxReferencesPerItem,
        false,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
    };
  });
  uniqueBy(
    unresolvedItems,
    (item) => item.unresolvedItemId,
    "unresolvedItemId",
  );
  unresolvedItems.sort((left, right) =>
    left.unresolvedItemId.localeCompare(right.unresolvedItemId)
  );

  const changedResources = payload.changedResources.map((entry, index) => {
    exactKeys(entry, ["disposition", "resource"], `changedResources[${index}]`);
    if (entry.disposition !== "produced" && entry.disposition !== "changed") {
      fail(`changedResources[${index}].disposition is invalid`);
    }
    return {
      ...structuredClone(entry),
      resource: normalizeReference(
        entry.resource,
        `changedResources[${index}].resource`,
        coordinates,
        {
          inspector,
          classification,
          maxFieldCharacters: policy.maxFieldCharacters,
        },
      ),
    };
  });
  uniqueBy(
    changedResources,
    (entry) => referenceKey(entry.resource),
    "changed resource",
  );
  changedResources.sort((left, right) =>
    referenceKey(left.resource).localeCompare(referenceKey(right.resource))
  );

  inspectText(
    inspector,
    "nextAction",
    payload.nextAction,
    classification,
    policy.maxFieldCharacters,
  );
  inspectIdentifier(
    inspector,
    "stopConditionRef",
    payload.stopConditionRef,
    classification,
    policy.maxFieldCharacters,
  );
  const coverage = payload.compactionCoverage;
  exactKeys(coverage, [
    "sourceKind",
    "fromSequence",
    "throughSequence",
    "coveredSourceHash",
    "sources",
  ], "compactionCoverage");
  inspectIdentifier(
    inspector,
    "compactionCoverage.sourceKind",
    coverage.sourceKind,
    classification,
    policy.maxFieldCharacters,
  );
  nonNegativeInteger(
    coverage.fromSequence,
    "compactionCoverage.fromSequence",
  );
  nonNegativeInteger(
    coverage.throughSequence,
    "compactionCoverage.throughSequence",
  );
  if (coverage.throughSequence < coverage.fromSequence) {
    fail("Task working-set compaction coverage regressed");
  }
  exactSha256(
    coverage.coveredSourceHash,
    "compactionCoverage.coveredSourceHash",
  );
  if (payload.inputDigest !== undefined) exactSha256(payload.inputDigest, "payload.inputDigest");
  const workReport = payload.workReport === undefined ? undefined : parseTaskWorkReport(payload.workReport);
  for (const [index, check] of (workReport?.checks ?? []).entries()) {
    inspectText(inspector, `workReport.checks[${index}].name`, check.name, classification, policy.maxFieldCharacters);
    inspectText(inspector, `workReport.checks[${index}].details`, check.details, classification, policy.maxFieldCharacters);
  }
  const compactionCoverage = {
    ...structuredClone(coverage),
    sources: normalizeReferences(
      coverage.sources,
      "compactionCoverage.sources",
      coordinates,
      policy.maxReferencesPerItem,
      true,
      {
        inspector,
        classification,
        maxFieldCharacters: policy.maxFieldCharacters,
      },
    ),
  };

  return {
    workUnits,
    observations,
    verifications,
    unresolvedItems,
    changedResources,
    nextAction: payload.nextAction,
    stopConditionRef: payload.stopConditionRef,
    compactionCoverage,
    ...(workReport === undefined ? {} : { workReport }),
    ...(payload.inputDigest === undefined ? {} : { inputDigest: payload.inputDigest }),
  };
}

/** Checks reference bounds and optional nonemptiness, rejects duplicate revisions and returns canonical ordering. */
function normalizeReferences(
  references: readonly TaskWorkingSetReference[],
  name: string,
  coordinates: { readonly projectId: string; readonly taskId: string },
  maximum: number,
  requiredSet: boolean,
  inspection?: {
    readonly inspector: TaskWorkingSetContentInspector;
    readonly classification: string;
    readonly maxFieldCharacters: number;
  },
): readonly TaskWorkingSetReference[] {
  atMost(references.length, maximum, name);
  if (requiredSet && references.length === 0) {
    fail(`${name} must not be empty`);
  }
  const normalized = references.map((reference, index) =>
    normalizeReference(reference, `${name}[${index}]`, coordinates, inspection)
  );
  uniqueBy(normalized, referenceKey, name);
  normalized.sort((left, right) =>
    referenceKey(left).localeCompare(referenceKey(right))
  );
  return normalized;
}

/** Validates reference fields, optionally inspects their content and rejects any reference outside the checkpoint's project/Task scope. */
function normalizeReference(
  reference: TaskWorkingSetReference,
  name: string,
  coordinates: { readonly projectId: string; readonly taskId: string },
  inspection?: {
    readonly inspector: TaskWorkingSetContentInspector;
    readonly classification: string;
    readonly maxFieldCharacters: number;
  },
): TaskWorkingSetReference {
  exactKeys(reference, [
    "referenceKind",
    "referenceId",
    "revision",
    "projectId",
    "taskId",
  ], name);
  identifier(reference.referenceKind, `${name}.referenceKind`);
  identifier(reference.referenceId, `${name}.referenceId`);
  identifier(reference.revision, `${name}.revision`);
  identifier(reference.projectId, `${name}.projectId`);
  identifier(reference.taskId, `${name}.taskId`);
  if (inspection !== undefined) {
    for (const [coordinateName, value] of [
      ["referenceKind", reference.referenceKind],
      ["referenceId", reference.referenceId],
      ["revision", reference.revision],
    ] as const) {
      inspectText(
        inspection.inspector,
        `${name}.${coordinateName}`,
        value,
        inspection.classification,
        inspection.maxFieldCharacters,
      );
    }
  }
  if (
    reference.projectId !== coordinates.projectId ||
    reference.taskId !== coordinates.taskId
  ) {
    fail(`${name} crosses the Task working-set scope`);
  }
  return structuredClone(reference);
}

/** Requires the exact supported policy fields, at least one classification and positive safe integer limits. */
function validatePolicy(policy: TaskWorkingSetPolicy): void {
  exactKeys(policy, [
    "policyVersion",
    "allowedClassifications",
    "maxWorkUnits",
    "maxObservations",
    "maxVerifications",
    "maxUnresolvedItems",
    "maxChangedResources",
    "maxReferencesPerItem",
    "maxSubjectRevisions",
    "maxFieldCharacters",
    "maxCheckpointBytes",
    "maxRetentionMs",
  ], "policy");
  identifier(policy.policyVersion, "policyVersion");
  if (policy.allowedClassifications.length === 0) {
    fail("Task working-set policy must admit a classification");
  }
  uniqueStrings(
    [...policy.allowedClassifications],
    "allowedClassifications",
  );
  for (const classification of policy.allowedClassifications) {
    identifier(classification, "allowedClassification");
  }
  for (const [name, value] of Object.entries({
    maxWorkUnits: policy.maxWorkUnits,
    maxObservations: policy.maxObservations,
    maxVerifications: policy.maxVerifications,
    maxUnresolvedItems: policy.maxUnresolvedItems,
    maxChangedResources: policy.maxChangedResources,
    maxReferencesPerItem: policy.maxReferencesPerItem,
    maxSubjectRevisions: policy.maxSubjectRevisions,
    maxFieldCharacters: policy.maxFieldCharacters,
    maxCheckpointBytes: policy.maxCheckpointBytes,
    maxRetentionMs: policy.maxRetentionMs,
  })) {
    positiveInteger(value, name);
  }
}

/** Bounds nonblank text before calling the injected inspector; malformed inspection outcomes and rejections both fail closed. */
function inspectText(
  inspector: TaskWorkingSetContentInspector,
  fieldPath: string,
  value: string,
  classification: string,
  maxFieldCharacters: number,
): void {
  if (
    value.trim().length === 0 ||
    value.length > maxFieldCharacters ||
    /\0/u.test(value)
  ) {
    fail(`${fieldPath} is invalid`);
  }
  const inspection = inspector.inspect({ fieldPath, value, classification });
  if (
    inspection.status !== "allowed" &&
    inspection.status !== "rejected"
  ) {
    fail(`${fieldPath} content inspection was invalid`);
  }
  if (inspection.status === "rejected") {
    if (inspection.reason.trim().length === 0) {
      fail(`${fieldPath} content rejection was invalid`);
    }
    fail(`${fieldPath} was rejected: ${inspection.reason}`);
  }
}

/** Combines single-line identifier syntax with classification-aware content inspection. */
function inspectIdentifier(
  inspector: TaskWorkingSetContentInspector,
  fieldPath: string,
  value: string,
  classification: string,
  maxFieldCharacters: number,
): void {
  identifier(value, fieldPath);
  inspectText(
    inspector,
    fieldPath,
    value,
    classification,
    maxFieldCharacters,
  );
}

/** Validates the closed proof shape and supported algorithm; cryptographic verification belongs to the integrity provider. */
function validateIntegrityEnvelope(
  integrity: TaskWorkingSetIntegrityEnvelope,
): void {
  if (integrity.method === "signature") {
    exactKeys(integrity, [
      "method",
      "algorithm",
      "issuer",
      "keyId",
      "signature",
    ], "integrity");
    if (integrity.algorithm !== "Ed25519") {
      fail("Task working-set signature algorithm is invalid");
    }
    identifier(integrity.issuer, "integrity.issuer");
    identifier(integrity.keyId, "integrity.keyId");
    identifier(integrity.signature, "integrity.signature");
    return;
  }
  if (integrity.method !== "installationAuthenticated") {
    fail("Task working-set integrity method is invalid");
  }
  exactKeys(integrity, [
    "method",
    "installationId",
    "authenticatorRef",
    "proof",
  ], "integrity");
  identifier(integrity.installationId, "integrity.installationId");
  identifier(integrity.authenticatorRef, "integrity.authenticatorRef");
  identifier(integrity.proof, "integrity.proof");
}

/** Measures UTF-8 preimage bytes, rather than JavaScript string length, against checkpoint storage policy. */
function enforceByteLimit(preimage: string, maximum: number): void {
  if (new TextEncoder().encode(preimage).byteLength > maximum) {
    fail("Task working-set checkpoint exceeds its byte ceiling");
  }
}

/** Includes revision as well as resource identity so distinct historical versions are not collapsed. */
function referenceKey(reference: TaskWorkingSetReference): string {
  return [
    reference.referenceKind,
    reference.referenceId,
    reference.revision,
    reference.projectId,
    reference.taskId,
  ].join("\u0000");
}

/** Rejects repeated semantic keys while leaving ordering and normalization to the caller. */
function uniqueBy<T>(
  values: readonly T[],
  key: (value: T) => string,
  name: string,
): void {
  const keys = values.map(key);
  if (new Set(keys).size !== keys.length) fail(`${name} must be unique`);
}

/** Rejects exact duplicate strings without trimming or changing caller data. */
function uniqueStrings(values: readonly string[], name: string): void {
  if (new Set(values).size !== values.length) fail(`${name} must be unique`);
}

/** Rejects both missing and additional own fields in closed checkpoint structures. */
function exactKeys(
  value: object,
  expected: readonly string[],
  name: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) fail(`${name} contains unknown or missing fields`);
}

/** Applies an upper collection bound after the caller has selected the relevant policy limit. */
function atMost(actual: number, maximum: number, name: string): void {
  if (actual > maximum) fail(`${name} exceeds policy`);
}

/** Requires the current sha256-prefixed lowercase digest format. */
function exactSha256(value: string, name: string): void {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) {
    fail(`${name} is not a canonical SHA-256 digest`);
  }
}

/** ADR-043 v1 hashes predate the canonical `sha256:` prefix. */
function existingSha256(value: string, name: string): void {
  if (!/^(?:sha256:)?[a-f0-9]{64}$/u.test(value)) {
    fail(`${name} is not a SHA-256 digest`);
  }
}

/** Bounds opaque identifiers and excludes NUL and line breaks used by composite keys and transport framing. */
function identifier(value: string, name: string): void {
  if (
    value.trim().length === 0 ||
    value.length > 1024 ||
    /[\0\r\n]/u.test(value)
  ) {
    fail(`${name} is invalid`);
  }
}

/** Validates positive, safely representable sequence, generation and policy values. */
function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${name} must be a positive integer`);
  }
}

/** Allows sequence-range zero while excluding negative, fractional and unsafe values. */
function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`${name} must be a non-negative integer`);
  }
}

/** Provides the canonical serializer's type view after domain validation; this cast performs no runtime validation. */
function asCanonical(value: unknown): CanonicalValue {
  return value as CanonicalValue;
}

/** Raises a continuity invariant error so invalid state cannot be silently admitted. */
function fail(message: string): never {
  throw new TaskWorkingSetInvariantError(message);
}
