/** Versioned requirement content, proposal/acceptance transitions and exact Plan bindings. Authored versions remain distinct from the accepted head; material replacements carry declared impact and dispatch holds. */
import { canonicalize, type CanonicalValue } from "./action-hash.js";
import type { ActorRef } from "./platform-event.js";

export const REQUIREMENT_SET_EVENT_SCHEMA =
  "orchestra.requirement-set.transitioned.v1";
export const REQUIREMENT_SET_SCHEMA_VERSION = "requirement-set-v1";

export type RequirementLifecycle =
  | "draft"
  | "proposed"
  | "accepted"
  | "superseded"
  | "withdrawn";

export interface RequirementSourceReference {
  readonly key: string;
  readonly kind: "chatMessage" | "decision" | "evidence" | "artifact";
  readonly ref: string;
  readonly contentHash?: string;
  readonly required: boolean;
}

export interface RequirementStatement {
  readonly key: string;
  readonly text: string;
  readonly sourceKeys: readonly string[];
}

export interface RequirementRecord extends RequirementStatement {
  readonly priority: string;
  readonly priorityRationale: string;
}

export interface RequirementAssumption extends RequirementStatement {
  readonly status: "open" | "validated" | "rejected";
}

export interface RequirementQuestion extends RequirementStatement {
  readonly blocking: boolean;
  readonly status: "open" | "answered" | "deferred";
  readonly affectsDecision: string;
}

export interface AcceptanceCriterion extends RequirementStatement {
  readonly requirementKeys: readonly string[];
  readonly verifierKind: string;
  readonly evidenceSchemaId: string;
}

export interface SoftwareDeliveryExtension {
  readonly kind: "softwareDelivery";
  readonly version: "softwareDelivery-v1";
  readonly repositories: readonly string[];
  readonly targetSurfaces: readonly string[];
  readonly supportedEnvironments: readonly string[];
  readonly interfaceConstraints: readonly string[];
  readonly qualityGates: readonly string[];
  readonly securityGates: readonly string[];
  readonly releaseExpectations: readonly string[];
}

export interface ResearchExtension {
  readonly kind: "research";
  readonly version: "research-v1";
  readonly claimTypes: readonly string[];
  readonly sourceQualityRules: readonly string[];
  readonly recencyWindowDays?: number;
  readonly comparisonDimensions: readonly string[];
  readonly citationExpectations: readonly string[];
  readonly synthesisCriteria: readonly string[];
}

export interface ManagerAuthoredExtension {
  readonly kind: "managerAuthored";
  readonly version: "managerAuthored-v1";
  /** Optional human-readable categories; they do not select a workflow. */
  readonly categories: readonly string[];
}

export type RequirementExtension =
  | SoftwareDeliveryExtension
  | ResearchExtension
  | ManagerAuthoredExtension;

export interface RequirementSetContent {
  readonly desiredOutcome: string;
  readonly functionalRequirements: readonly RequirementRecord[];
  readonly nonfunctionalRequirements: readonly RequirementRecord[];
  readonly constraints: readonly RequirementStatement[];
  readonly exclusions: readonly RequirementStatement[];
  readonly priorities: readonly RequirementStatement[];
  readonly assumptions: readonly RequirementAssumption[];
  readonly openQuestions: readonly RequirementQuestion[];
  readonly acceptanceCriteria: readonly AcceptanceCriterion[];
  readonly risks: readonly RequirementStatement[];
  readonly dependencies: readonly RequirementStatement[];
  readonly sources: readonly RequirementSourceReference[];
  readonly extension: RequirementExtension;
}

export interface RequirementSetVersion {
  readonly id: string;
  readonly ordinal: number;
  readonly parentVersionId?: string;
  readonly contentHash: string;
  readonly content: RequirementSetContent;
  readonly authoredBy: ActorRef;
  readonly contextReceiptId: string;
  readonly classification: readonly string[];
  readonly retentionPolicyId: string;
  readonly policyVersion: string;
  readonly schemaVersion: typeof REQUIREMENT_SET_SCHEMA_VERSION;
  readonly createdAt: string;
  /** Project Lead-authored forecast/decision impact for a successor of accepted requirements. */
  readonly impactAssessment?: RequirementImpactAssessment;
}

export interface RequirementVersionStanding {
  readonly versionId: string;
  readonly lifecycle: RequirementLifecycle;
  readonly changedAt: string;
  readonly changedBy: ActorRef;
  readonly reasonRef?: string;
}

export interface RequirementVersionRef {
  readonly requirementSetId: string;
  readonly versionId: string;
  readonly ordinal: number;
  readonly contentHash: string;
}

export interface RequirementChange {
  readonly section: string;
  readonly key: string;
  readonly kind: "added" | "removed" | "changed";
}

export interface RequirementSemanticDiff {
  readonly fromVersionId?: string;
  readonly toVersionId: string;
  readonly desiredOutcomeChanged: boolean;
  readonly changes: readonly RequirementChange[];
  readonly sourceKeysAdded: readonly string[];
  readonly sourceKeysRemoved: readonly string[];
  readonly extensionChanged: boolean;
  readonly materiality: "material" | "nonMaterial";
  readonly materialReasons: readonly string[];
}

export interface RequirementChangeImpact {
  readonly id: string;
  readonly impactHash: string;
  readonly semanticDiffHash: string;
  readonly asOf: string;
  readonly materiality: "material" | "nonMaterial";
  readonly affectedPlanVersionIds: readonly string[];
  readonly affectedPlanTaskIds: readonly string[];
  readonly affectedWorkItemIds: readonly string[];
  readonly affectedAttemptIds: readonly string[];
  readonly affectedCheckIds: readonly string[];
  readonly affectedEvidenceIds: readonly string[];
  readonly scheduleEffects: readonly string[];
  readonly budgetEffects: readonly string[];
  readonly reworkRefs: readonly string[];
  readonly riskRefs: readonly string[];
  readonly approvalRefs: readonly string[];
  readonly safeBoundaryHolds: readonly string[];
  readonly unknownCategories: readonly string[];
}

/**
 * Project Lead-authored impact fields. Orchestra derives affected canonical
 * coordinates and semantic materiality; it never invents these forecasts or
 * recovery decisions.
 */
export interface RequirementImpactAssessment {
  readonly scheduleEffects: readonly string[];
  readonly budgetEffects: readonly string[];
  readonly reworkRefs: readonly string[];
  readonly riskRefs: readonly string[];
  readonly approvalRefs: readonly string[];
  readonly safeBoundaryHolds: readonly string[];
  readonly unknownCategories: readonly string[];
}

export interface RequirementAcceptance {
  readonly version: RequirementVersionRef;
  readonly priorAcceptedVersion?: RequirementVersionRef;
  readonly semanticDiffHash: string;
  readonly impact: RequirementChangeImpact;
  readonly actionHash: string;
  readonly policyVersion: string;
  readonly approvalVersion: string;
  readonly acceptedBy: ActorRef;
  readonly acceptedAt: string;
  readonly reasonRef: string;
}

export interface RequirementSetState {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string;
  /** Event-stream version. */
  readonly version: number;
  /** Advances only when the accepted head changes. */
  readonly headGeneration: number;
  readonly versions: readonly RequirementSetVersion[];
  readonly standings: readonly RequirementVersionStanding[];
  readonly acceptedHead?: RequirementVersionRef;
  readonly acceptances: readonly RequirementAcceptance[];
  readonly requirementsOutdatedPlanVersionIds: readonly string[];
  readonly dispatchHolds: readonly string[];
}

export interface RequirementSetTransition {
  readonly type: typeof REQUIREMENT_SET_EVENT_SCHEMA;
  readonly action:
    | "create"
    | "revise"
    | "propose"
    | "withdraw"
    | "accept"
    | "redelivery_probe";
  readonly previousVersion: number;
  readonly state: RequirementSetState;
}

export interface CreateRequirementSetInput {
  readonly requirementSetId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly versionId: string;
  readonly contentHash: string;
  readonly content: RequirementSetContent;
  readonly authoredBy: ActorRef;
  readonly contextReceiptId: string;
  readonly classification: readonly string[];
  readonly retentionPolicyId: string;
  readonly policyVersion: string;
  readonly createdAt: string;
}

export interface ReviseRequirementSetInput {
  readonly versionId: string;
  readonly parentVersionId: string;
  readonly contentHash: string;
  readonly content: RequirementSetContent;
  readonly authoredBy: ActorRef;
  readonly contextReceiptId: string;
  readonly classification: readonly string[];
  readonly retentionPolicyId: string;
  readonly policyVersion: string;
  readonly createdAt: string;
  readonly impactAssessment?: RequirementImpactAssessment;
}

export interface AcceptRequirementVersionInput {
  readonly versionId: string;
  readonly expectedContentHash: string;
  readonly parentAcceptedVersionId?: string;
  readonly semanticDiff: RequirementSemanticDiff;
  readonly semanticDiffHash: string;
  readonly expectedSemanticDiffHash: string;
  readonly impact: RequirementChangeImpact;
  readonly expectedImpactHash: string;
  readonly actionHash: string;
  readonly expectedActionHash: string;
  readonly policyVersion: string;
  readonly approvalVersion: string;
  readonly requiredApprovalsSatisfied: boolean;
  readonly policyHold: boolean;
  readonly missingRequiredSourceKeys: readonly string[];
  readonly invalidCriterionKeys: readonly string[];
  readonly unknownImpactBlocks: boolean;
  readonly actor: ActorRef;
  readonly acceptedAt: string;
  readonly reasonRef: string;
}

export interface PlanRequirementBinding {
  readonly tenantId: string;
  readonly projectId: string;
  readonly requirementSetId: string;
  readonly requirementSetVersionId: string;
  readonly requirementSetOrdinal: number;
  readonly requirementSetContentHash: string;
}

export interface PlanTaskRequirementMapping {
  readonly taskKey: string;
  readonly requirementKeys: readonly string[];
  readonly acceptanceCriterionKeys: readonly string[];
}

export interface PlanRequirementBindingInput {
  readonly binding: PlanRequirementBinding;
  readonly taskMappings: readonly PlanTaskRequirementMapping[];
  readonly allowHistoricalAcceptedVersion: boolean;
}

export type PlanRequirementBindingDecision =
  | { readonly status: "accepted"; readonly version: RequirementVersionRef }
  | {
      readonly status:
        | "notFound"
        | "notAccepted"
        | "hashMismatch"
        | "unmappedTask"
        | "unknownRequirement"
        | "unknownCriterion"
        | "historicalVersionRequiresPolicy";
      readonly detail: string;
    };

export interface DiscoveryProjection {
  readonly requirementSetId: string;
  readonly versionId: string;
  readonly aggregateVersion: number;
  readonly desiredOutcome: string;
  readonly establishedScopeKeys: readonly string[];
  readonly blockingQuestions: readonly RequirementQuestion[];
  readonly nonBlockingQuestions: readonly RequirementQuestion[];
  readonly assumptions: readonly RequirementAssumption[];
  readonly contradictions: readonly string[];
  readonly changedKeysSinceParent: readonly string[];
  readonly minimumInformationStillRequired: readonly string[];
}

export interface RequirementCheckpointReferences {
  readonly requirementSetId: string;
  readonly acceptedVersionId: string;
  readonly acceptedVersionOrdinal: number;
  readonly acceptedContentHash: string;
  readonly boundPlanVersionId: string;
  readonly boundPlanVersionHash: string;
  readonly dispatchHeld: boolean;
}

/** Reject inconsistent requirement content, identities or accepted-head state. */
export class RequirementSetInvariantError extends Error {
  override readonly name = "RequirementSetInvariantError";
}

/** Refuse lifecycle transitions or bindings whose reviewed content and policy conditions no longer hold. */
export class RequirementSetGateError extends Error {
  override readonly name = "RequirementSetGateError";
}

/** Create the initial draft and standing without establishing an accepted requirement head. */
export function createRequirementSet(
  input: CreateRequirementSetInput,
): RequirementSetTransition {
  validateIdentity(input.requirementSetId, "requirementSetId");
  validateIdentity(input.tenantId, "tenantId");
  validateIdentity(input.projectId, "projectId");
  validateVersionInput(input);
  const version = toVersion(input, 1);
  const state: RequirementSetState = {
    id: input.requirementSetId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    version: 1,
    headGeneration: 0,
    versions: [version],
    standings: [
      {
        versionId: version.id,
        lifecycle: "draft",
        changedAt: version.createdAt,
        changedBy: version.authoredBy,
      },
    ],
    acceptances: [],
    requirementsOutdatedPlanVersionIds: [],
    dispatchHolds: [],
  };
  return transition("create", 0, state);
}

/** Append a new draft from an existing non-withdrawn parent while preserving the accepted head. */
export function reviseRequirementSet(
  state: RequirementSetState,
  input: ReviseRequirementSetInput,
): RequirementSetTransition {
  validateState(state);
  validateVersionInput(input);
  if (versionById(state, input.versionId) !== undefined) {
    throw new RequirementSetInvariantError("Requirement Set version ID already exists");
  }
  const parent = requireVersion(state, input.parentVersionId);
  const parentStanding = standingFor(state, parent.id);
  if (parentStanding.lifecycle === "withdrawn") {
    throw new RequirementSetGateError("cannot revise a withdrawn version");
  }
  const version = toVersion(input, nextOrdinal(state));
  return transition("revise", state.version, {
    ...state,
    version: state.version + 1,
    versions: [...state.versions, version],
    standings: [
      ...state.standings,
      {
        versionId: version.id,
        lifecycle: "draft",
        changedAt: version.createdAt,
        changedBy: version.authoredBy,
      },
    ],
  });
}

/** Move only a draft version into the proposed state for acceptance. */
export function proposeRequirementVersion(
  state: RequirementSetState,
  versionId: string,
  actor: ActorRef,
  occurredAt: string,
): RequirementSetTransition {
  return changeStanding(
    state,
    versionId,
    "draft",
    "proposed",
    actor,
    occurredAt,
    "propose",
  );
}

/** Withdraw a draft or proposal with a reason, leaving accepted and superseded history intact. */
export function withdrawRequirementVersion(
  state: RequirementSetState,
  versionId: string,
  actor: ActorRef,
  occurredAt: string,
  reasonRef: string,
): RequirementSetTransition {
  validateIdentity(reasonRef, "reasonRef");
  const current = standingFor(state, versionId).lifecycle;
  if (current !== "draft" && current !== "proposed") {
    throw new RequirementSetGateError(
      "only draft or proposed requirements may be withdrawn",
    );
  }
  return replaceStanding(
    state,
    versionId,
    "withdrawn",
    actor,
    occurredAt,
    "withdraw",
    reasonRef,
  );
}

/** Accept a human-reviewed proposal only while head, content, diff, impact and action fences match and declared gates are satisfied. */
export function acceptRequirementVersion(
  state: RequirementSetState,
  input: AcceptRequirementVersionInput,
): RequirementSetTransition {
  validateState(state);
  if (input.actor.kind !== "human") {
    throw new RequirementSetGateError(
      "only a human may accept a Requirement Set",
    );
  }
  validateIdentity(input.reasonRef, "reasonRef");
  const target = requireVersion(state, input.versionId);
  if (standingFor(state, target.id).lifecycle !== "proposed") {
    throw new RequirementSetGateError(
      "only a proposed Requirement Set version may be accepted",
    );
  }
  if (target.contentHash !== input.expectedContentHash) {
    throw new RequirementSetGateError("Requirement Set content hash mismatch");
  }

  const currentHead = state.acceptedHead;
  if (currentHead === undefined) {
    if (input.parentAcceptedVersionId !== undefined) {
      throw new RequirementSetGateError("no accepted parent exists");
    }
  } else if (input.parentAcceptedVersionId !== currentHead.versionId) {
    throw new RequirementSetGateError("accepted head generation changed");
  }

  // Recompute against the current accepted content; a stale reviewed diff cannot approve a changed head.
  const expectedDiff = computeRequirementSemanticDiff(
    currentHead === undefined
      ? undefined
      : requireVersion(state, currentHead.versionId),
    target,
  );
  if (canonical(expectedDiff) !== canonical(input.semanticDiff)) {
    throw new RequirementSetGateError("semantic diff does not match content");
  }
  if (
    input.semanticDiffHash !== input.expectedSemanticDiffHash ||
    input.impact.semanticDiffHash !== input.semanticDiffHash
  ) {
    throw new RequirementSetGateError("semantic diff hash mismatch");
  }
  if (input.impact.impactHash !== input.expectedImpactHash) {
    throw new RequirementSetGateError("change-impact hash mismatch");
  }
  if (input.impact.materiality !== input.semanticDiff.materiality) {
    throw new RequirementSetGateError("change-impact materiality mismatch");
  }
  if (input.actionHash !== input.expectedActionHash) {
    throw new RequirementSetGateError("acceptance action hash mismatch");
  }
  if (input.policyHold) {
    throw new RequirementSetGateError("requirement acceptance is policy-held");
  }
  if (!input.requiredApprovalsSatisfied) {
    throw new RequirementSetGateError("required approval is unresolved");
  }
  if (input.missingRequiredSourceKeys.length > 0) {
    throw new RequirementSetGateError("required source is unavailable");
  }
  if (input.invalidCriterionKeys.length > 0) {
    throw new RequirementSetGateError("acceptance criterion is invalid");
  }
  if (
    target.content.openQuestions.some(
      ({ blocking, status }) => blocking && status === "open",
    )
  ) {
    throw new RequirementSetGateError("blocking question remains open");
  }
  if (
    input.unknownImpactBlocks &&
    input.impact.unknownCategories.length > 0
  ) {
    throw new RequirementSetGateError("change impact remains unknown");
  }

  const acceptedRef = versionRef(state.id, target);
  // Initial acceptance establishes a head. Only a material replacement accumulates affected-Plan markers and authored holds.
  const replacementIsMaterial =
    currentHead !== undefined &&
    input.semanticDiff.materiality === "material";
  const standings = state.standings.map((standing) => {
    if (
      currentHead !== undefined &&
      standing.versionId === currentHead.versionId
    ) {
      return {
        versionId: standing.versionId,
        lifecycle: "superseded" as const,
        changedAt: input.acceptedAt,
        changedBy: input.actor,
        reasonRef: input.reasonRef,
      };
    }
    if (standing.versionId === target.id) {
      return {
        versionId: standing.versionId,
        lifecycle: "accepted" as const,
        changedAt: input.acceptedAt,
        changedBy: input.actor,
        reasonRef: input.reasonRef,
      };
    }
    return standing;
  });
  const acceptance: RequirementAcceptance = {
    version: acceptedRef,
    ...(currentHead === undefined
      ? {}
      : { priorAcceptedVersion: currentHead }),
    semanticDiffHash: input.semanticDiffHash,
    impact: input.impact,
    actionHash: input.actionHash,
    policyVersion: input.policyVersion,
    approvalVersion: input.approvalVersion,
    acceptedBy: input.actor,
    acceptedAt: input.acceptedAt,
    reasonRef: input.reasonRef,
  };
  return transition("accept", state.version, {
    ...state,
    version: state.version + 1,
    headGeneration: state.headGeneration + 1,
    standings,
    acceptedHead: acceptedRef,
    acceptances: [...state.acceptances, acceptance],
    requirementsOutdatedPlanVersionIds: replacementIsMaterial
      ? uniqueSorted([
          ...state.requirementsOutdatedPlanVersionIds,
          ...input.impact.affectedPlanVersionIds,
        ])
      : state.requirementsOutdatedPlanVersionIds,
    dispatchHolds: replacementIsMaterial
      ? uniqueSorted([
          ...state.dispatchHolds,
          ...input.impact.safeBoundaryHolds,
        ])
      : state.dispatchHolds,
  });
}

/** Compare keyed sections, outcome, source-key membership and template extension; classify materiality using the explicit section rules. */
export function computeRequirementSemanticDiff(
  from: RequirementSetVersion | undefined,
  to: RequirementSetVersion,
): RequirementSemanticDiff {
  const changes: RequirementChange[] = [];
  const sections: readonly [
    string,
    readonly { readonly key: string }[],
    readonly { readonly key: string }[],
  ][] = [
    [
      "functionalRequirements",
      from?.content.functionalRequirements ?? [],
      to.content.functionalRequirements,
    ],
    [
      "nonfunctionalRequirements",
      from?.content.nonfunctionalRequirements ?? [],
      to.content.nonfunctionalRequirements,
    ],
    ["constraints", from?.content.constraints ?? [], to.content.constraints],
    ["exclusions", from?.content.exclusions ?? [], to.content.exclusions],
    ["priorities", from?.content.priorities ?? [], to.content.priorities],
    ["assumptions", from?.content.assumptions ?? [], to.content.assumptions],
    ["openQuestions", from?.content.openQuestions ?? [], to.content.openQuestions],
    [
      "acceptanceCriteria",
      from?.content.acceptanceCriteria ?? [],
      to.content.acceptanceCriteria,
    ],
    ["risks", from?.content.risks ?? [], to.content.risks],
    ["dependencies", from?.content.dependencies ?? [], to.content.dependencies],
  ];
  for (const [section, prior, next] of sections) {
    changes.push(...diffKeyed(section, prior, next));
  }
  changes.sort((left, right) =>
    `${left.section}\0${left.key}\0${left.kind}`.localeCompare(
      `${right.section}\0${right.key}\0${right.kind}`,
    ),
  );

  const fromSources = new Set(
    (from?.content.sources ?? []).map(({ key }) => key),
  );
  const toSources = new Set(to.content.sources.map(({ key }) => key));
  const sourceKeysAdded = [...toSources]
    .filter((key) => !fromSources.has(key))
    .sort();
  const sourceKeysRemoved = [...fromSources]
    .filter((key) => !toSources.has(key))
    .sort();
  const desiredOutcomeChanged =
    from === undefined ||
    from.content.desiredOutcome !== to.content.desiredOutcome;
  const extensionChanged =
    from === undefined ||
    canonical(from.content.extension) !== canonical(to.content.extension);

  // Priority, assumption, question and risk edits appear in the diff without automatically making it material.
  const materialSections = new Set([
    "functionalRequirements",
    "nonfunctionalRequirements",
    "constraints",
    "exclusions",
    "acceptanceCriteria",
    "dependencies",
  ]);
  const materialReasons = uniqueSorted([
    ...(desiredOutcomeChanged ? ["desiredOutcome"] : []),
    ...changes
      .filter(({ section }) => materialSections.has(section))
      .map(({ section }) => section),
    ...(sourceKeysRemoved.length > 0 ? ["requiredSourceRemoval"] : []),
    ...(extensionChanged ? ["templateExtension"] : []),
  ]);
  return {
    ...(from === undefined ? {} : { fromVersionId: from.id }),
    toVersionId: to.id,
    desiredOutcomeChanged,
    changes,
    sourceKeysAdded,
    sourceKeysRemoved,
    extensionChanged,
    materiality: materialReasons.length === 0 ? "nonMaterial" : "material",
    materialReasons,
  };
}

/** Check exact tenant/project/version/hash scope and Task mappings, allowing historical accepted versions only under explicit policy. */
export function validatePlanRequirementBinding(
  state: RequirementSetState,
  input: PlanRequirementBindingInput,
): PlanRequirementBindingDecision {
  if (
    input.binding.tenantId !== state.tenantId ||
    input.binding.projectId !== state.projectId ||
    input.binding.requirementSetId !== state.id
  ) {
    return { status: "notFound", detail: "Requirement Set is not in scope" };
  }
  const version = versionById(
    state,
    input.binding.requirementSetVersionId,
  );
  if (version === undefined) {
    return { status: "notFound", detail: "Requirement Set version not found" };
  }
  if (
    version.ordinal !== input.binding.requirementSetOrdinal ||
    version.contentHash !== input.binding.requirementSetContentHash
  ) {
    return { status: "hashMismatch", detail: "Requirement Set binding changed" };
  }
  const standing = standingFor(state, version.id).lifecycle;
  if (standing !== "accepted" && standing !== "superseded") {
    return {
      status: "notAccepted",
      detail: "Plan must bind an accepted Requirement Set",
    };
  }
  if (
    standing === "superseded" &&
    !input.allowHistoricalAcceptedVersion
  ) {
    return {
      status: "historicalVersionRequiresPolicy",
      detail: "historical accepted Requirement Set requires explicit policy",
    };
  }
  if (
    state.acceptedHead?.versionId !== version.id &&
    !input.allowHistoricalAcceptedVersion
  ) {
    return {
      status: "historicalVersionRequiresPolicy",
      detail: "binding is not the current accepted head",
    };
  }
  const requirementKeys = new Set([
    ...version.content.functionalRequirements.map(({ key }) => key),
    ...version.content.nonfunctionalRequirements.map(({ key }) => key),
  ]);
  const criterionKeys = new Set(
    version.content.acceptanceCriteria.map(({ key }) => key),
  );
  for (const mapping of input.taskMappings) {
    if (
      mapping.requirementKeys.length === 0 ||
      mapping.acceptanceCriterionKeys.length === 0
    ) {
      return {
        status: "unmappedTask",
        detail: `task ${mapping.taskKey} has incomplete requirement mapping`,
      };
    }
    const unknownRequirement = mapping.requirementKeys.find(
      (key) => !requirementKeys.has(key),
    );
    if (unknownRequirement !== undefined) {
      return {
        status: "unknownRequirement",
        detail: unknownRequirement,
      };
    }
    const unknownCriterion = mapping.acceptanceCriterionKeys.find(
      (key) => !criterionKeys.has(key),
    );
    if (unknownCriterion !== undefined) {
      return { status: "unknownCriterion", detail: unknownCriterion };
    }
  }
  return { status: "accepted", version: versionRef(state.id, version) };
}

/** Project open questions, assumptions and declared information gaps relative to the parent; no contradiction inference is performed. */
export function projectDiscovery(
  state: RequirementSetState,
  versionId: string,
): DiscoveryProjection {
  const version = requireVersion(state, versionId);
  const parent =
    version.parentVersionId === undefined
      ? undefined
      : requireVersion(state, version.parentVersionId);
  const diff = computeRequirementSemanticDiff(parent, version);
  const blockingQuestions = version.content.openQuestions.filter(
    ({ blocking, status }) => blocking && status === "open",
  );
  const nonBlockingQuestions = version.content.openQuestions.filter(
    ({ blocking, status }) => !blocking && status === "open",
  );
  const minimumInformationStillRequired = uniqueSorted([
    ...blockingQuestions.map(({ key }) => `question:${key}`),
    ...(version.content.desiredOutcome.length === 0 ? ["desiredOutcome"] : []),
    ...(version.content.acceptanceCriteria.length === 0
      ? ["acceptanceCriteria"]
      : []),
    ...missingRequiredSources(version.content).map(
      (key) => `requiredSource:${key}`,
    ),
  ]);
  return {
    requirementSetId: state.id,
    versionId: version.id,
    aggregateVersion: state.version,
    desiredOutcome: version.content.desiredOutcome,
    establishedScopeKeys: uniqueSorted([
      ...version.content.functionalRequirements.map(({ key }) => key),
      ...version.content.nonfunctionalRequirements.map(({ key }) => key),
      ...version.content.constraints.map(({ key }) => key),
      ...version.content.exclusions.map(({ key }) => key),
    ]),
    blockingQuestions,
    nonBlockingQuestions,
    assumptions: version.content.assumptions.filter(
      ({ status }) => status === "open",
    ),
    contradictions: [],
    changedKeysSinceParent: diff.changes.map(
      ({ section, key }) => `${section}:${key}`,
    ),
    minimumInformationStillRequired,
  };
}

/** Capture an accepted or historically accepted Plan binding and whether any dispatch holds are recorded. */
export function requirementCheckpointReferences(
  state: RequirementSetState,
  plan: {
    readonly planVersionId: string;
    readonly planVersionHash: string;
    readonly binding: PlanRequirementBinding;
  },
): RequirementCheckpointReferences {
  const decision = validatePlanRequirementBinding(state, {
    binding: plan.binding,
    taskMappings: [],
    allowHistoricalAcceptedVersion: true,
  });
  if (decision.status !== "accepted") {
    throw new RequirementSetGateError(
      `cannot checkpoint invalid Plan binding: ${decision.status}`,
    );
  }
  validateIdentity(plan.planVersionId, "planVersionId");
  validateIdentity(plan.planVersionHash, "planVersionHash");
  return {
    requirementSetId: state.id,
    acceptedVersionId: decision.version.versionId,
    acceptedVersionOrdinal: decision.version.ordinal,
    acceptedContentHash: decision.version.contentHash,
    boundPlanVersionId: plan.planVersionId,
    boundPlanVersionHash: plan.planVersionHash,
    dispatchHeld: state.dispatchHolds.length > 0,
  };
}

/** Replay version-contiguous requirement snapshots, checking each resulting state rather than inferring omitted events. */
export function replayRequirementSet(
  events: readonly { readonly payload: unknown }[],
): RequirementSetState {
  if (events.length === 0) {
    throw new RequirementSetInvariantError(
      "cannot replay an empty Requirement Set",
    );
  }
  let expectedVersion = 1;
  let state: RequirementSetState | undefined;
  for (const stored of events) {
    const payload = stored.payload as {
      readonly type?: unknown;
      readonly state?: RequirementSetState;
    };
    if (
      payload.type !== REQUIREMENT_SET_EVENT_SCHEMA ||
      payload.state === undefined ||
      payload.state.version !== expectedVersion
    ) {
      throw new RequirementSetInvariantError(
        `Requirement Set event version gap: expected ${expectedVersion}`,
      );
    }
    validateState(payload.state);
    state = payload.state;
    expectedVersion += 1;
  }
  return state as RequirementSetState;
}

/** Extract schema, action and state for persistence; the transition envelope retains the prior version fence. */
export function requirementSetPayload(
  event: RequirementSetTransition,
): {
  readonly type: typeof REQUIREMENT_SET_EVENT_SCHEMA;
  readonly action: RequirementSetTransition["action"];
  readonly state: RequirementSetState;
} {
  return { type: event.type, action: event.action, state: event.state };
}

/** Require the expected prior lifecycle before replacing one version’s standing. */
function changeStanding(
  state: RequirementSetState,
  versionId: string,
  from: RequirementLifecycle,
  to: RequirementLifecycle,
  actor: ActorRef,
  occurredAt: string,
  action: RequirementSetTransition["action"],
): RequirementSetTransition {
  if (standingFor(state, versionId).lifecycle !== from) {
    throw new RequirementSetGateError(
      `Requirement Set version must be ${from} before ${to}`,
    );
  }
  return replaceStanding(state, versionId, to, actor, occurredAt, action);
}

/** Record the actor and time on one standing and advance the event-stream version. */
function replaceStanding(
  state: RequirementSetState,
  versionId: string,
  lifecycle: RequirementLifecycle,
  actor: ActorRef,
  occurredAt: string,
  action: RequirementSetTransition["action"],
  reasonRef?: string,
): RequirementSetTransition {
  requireVersion(state, versionId);
  validateIdentity(occurredAt, "occurredAt");
  return transition(action, state.version, {
    ...state,
    version: state.version + 1,
    standings: state.standings.map((standing) =>
      standing.versionId === versionId
        ? {
            versionId,
            lifecycle,
            changedAt: occurredAt,
            changedBy: actor,
            ...(reasonRef === undefined ? {} : { reasonRef }),
          }
        : standing,
    ),
  });
}

/** Validate the resulting aggregate before returning its proposed event transition. */
function transition(
  action: RequirementSetTransition["action"],
  previousVersion: number,
  state: RequirementSetState,
): RequirementSetTransition {
  validateState(state);
  return {
    type: REQUIREMENT_SET_EVENT_SCHEMA,
    action,
    previousVersion,
    state,
  };
}

/** Assemble an authored version with its parent, policy and receipt references; copy classification and optional impact arrays. */
function toVersion(
  input: CreateRequirementSetInput | ReviseRequirementSetInput,
  ordinal: number,
): RequirementSetVersion {
  return {
    id: input.versionId,
    ordinal,
    ...("parentVersionId" in input
      ? { parentVersionId: input.parentVersionId }
      : {}),
    contentHash: input.contentHash,
    content: input.content,
    authoredBy: input.authoredBy,
    contextReceiptId: input.contextReceiptId,
    classification: [...input.classification],
    retentionPolicyId: input.retentionPolicyId,
    policyVersion: input.policyVersion,
    schemaVersion: REQUIREMENT_SET_SCHEMA_VERSION,
    createdAt: input.createdAt,
    ...("impactAssessment" in input && input.impactAssessment !== undefined
      ? { impactAssessment: cloneImpactAssessment(input.impactAssessment) }
      : {}),
  };
}

/** Require version metadata, nonempty classification and structurally consistent requirement content. */
function validateVersionInput(
  input: CreateRequirementSetInput | ReviseRequirementSetInput,
): void {
  validateIdentity(input.versionId, "versionId");
  validateIdentity(input.contentHash, "contentHash");
  validateIdentity(input.contextReceiptId, "contextReceiptId");
  validateIdentity(input.retentionPolicyId, "retentionPolicyId");
  validateIdentity(input.policyVersion, "policyVersion");
  validateIdentity(input.createdAt, "createdAt");
  if (input.classification.length === 0) {
    throw new RequirementSetInvariantError("classification must not be empty");
  }
  validateContent(input.content);
  if ("impactAssessment" in input && input.impactAssessment !== undefined) {
    validateImpactAssessment(input.impactAssessment);
  }
}

/** Copy each authored impact list so later caller mutation cannot rewrite the stored assessment arrays. */
function cloneImpactAssessment(
  value: RequirementImpactAssessment,
): RequirementImpactAssessment {
  return {
    scheduleEffects: [...value.scheduleEffects],
    budgetEffects: [...value.budgetEffects],
    reworkRefs: [...value.reworkRefs],
    riskRefs: [...value.riskRefs],
    approvalRefs: [...value.approvalRefs],
    safeBoundaryHolds: [...value.safeBoundaryHolds],
    unknownCategories: [...value.unknownCategories],
  };
}

/** Bound each supplied impact list to unique nonempty strings without inventing forecast content. */
function validateImpactAssessment(value: RequirementImpactAssessment): void {
  for (const [name, entries] of Object.entries(value)) {
    if (
      !Array.isArray(entries) ||
      entries.length > 128 ||
      entries.some((entry) => typeof entry !== "string" || entry.trim().length === 0) ||
      new Set(entries).size !== entries.length
    ) {
      throw new RequirementSetInvariantError(
        `impactAssessment.${name} must contain unique non-empty strings`,
      );
    }
  }
}

/** Check keyed sections, source references, priorities, criterion mappings and supported extension versions. */
function validateContent(content: RequirementSetContent): void {
  validateIdentity(content.desiredOutcome, "desiredOutcome");
  validateUniqueKeys(content.sources, "source");
  const sourceKeys = new Set(content.sources.map(({ key }) => key));
  const keyedSections: readonly [
    string,
    readonly RequirementStatement[],
  ][] = [
    ["functionalRequirements", content.functionalRequirements],
    ["nonfunctionalRequirements", content.nonfunctionalRequirements],
    ["constraints", content.constraints],
    ["exclusions", content.exclusions],
    ["priorities", content.priorities],
    ["assumptions", content.assumptions],
    ["openQuestions", content.openQuestions],
    ["acceptanceCriteria", content.acceptanceCriteria],
    ["risks", content.risks],
    ["dependencies", content.dependencies],
  ];
  for (const [section, records] of keyedSections) {
    validateUniqueKeys(records, section);
    for (const record of records) {
      validateIdentity(record.text, `${section}.${record.key}.text`);
      for (const sourceKey of record.sourceKeys) {
        if (!sourceKeys.has(sourceKey)) {
          throw new RequirementSetInvariantError(
            `${section}.${record.key} references unknown source ${sourceKey}`,
          );
        }
      }
    }
  }
  const requirementKeys = new Set([
    ...content.functionalRequirements.map(({ key }) => key),
    ...content.nonfunctionalRequirements.map(({ key }) => key),
  ]);
  for (const record of content.functionalRequirements) {
    validateIdentity(record.priority, `${record.key}.priority`);
    validateIdentity(record.priorityRationale, `${record.key}.priorityRationale`);
  }
  for (const record of content.nonfunctionalRequirements) {
    validateIdentity(record.priority, `${record.key}.priority`);
    validateIdentity(record.priorityRationale, `${record.key}.priorityRationale`);
  }
  for (const criterion of content.acceptanceCriteria) {
    validateIdentity(criterion.verifierKind, `${criterion.key}.verifierKind`);
    validateIdentity(
      criterion.evidenceSchemaId,
      `${criterion.key}.evidenceSchemaId`,
    );
    if (criterion.requirementKeys.length === 0) {
      throw new RequirementSetInvariantError(
        `${criterion.key} must map at least one requirement`,
      );
    }
    for (const requirementKey of criterion.requirementKeys) {
      if (!requirementKeys.has(requirementKey)) {
        throw new RequirementSetInvariantError(
          `${criterion.key} references unknown requirement ${requirementKey}`,
        );
      }
    }
  }
  if (content.extension.kind === "softwareDelivery") {
    if (content.extension.version !== "softwareDelivery-v1") {
      throw new RequirementSetInvariantError(
        "unsupported softwareDelivery extension version",
      );
    }
  } else if (content.extension.kind === "research") {
    if (content.extension.version !== "research-v1") {
      throw new RequirementSetInvariantError(
        "unsupported research extension version",
      );
    }
  } else {
    if (content.extension.version !== "managerAuthored-v1") {
      throw new RequirementSetInvariantError(
        "unsupported managerAuthored extension version",
      );
    }
    for (const category of content.extension.categories) {
      validateIdentity(category, "managerAuthored.category");
    }
  }
}

/** Require version identities and standings to agree with at most one accepted head, then validate every version’s content. */
function validateState(state: RequirementSetState): void {
  validateIdentity(state.id, "requirementSetId");
  validateIdentity(state.tenantId, "tenantId");
  validateIdentity(state.projectId, "projectId");
  if (state.version < 1 || state.versions.length === 0) {
    throw new RequirementSetInvariantError("invalid Requirement Set version");
  }
  validateUniqueKeys(state.versions, "version");
  if (state.standings.length !== state.versions.length) {
    throw new RequirementSetInvariantError(
      "every Requirement Set version requires one standing",
    );
  }
  const accepted = state.standings.filter(
    ({ lifecycle }) => lifecycle === "accepted",
  );
  if (accepted.length > 1) {
    throw new RequirementSetInvariantError(
      "more than one accepted Requirement Set head",
    );
  }
  if (
    (state.acceptedHead === undefined && accepted.length !== 0) ||
    (state.acceptedHead !== undefined &&
      (accepted.length !== 1 ||
        accepted[0]?.versionId !== state.acceptedHead.versionId))
  ) {
    throw new RequirementSetInvariantError(
      "accepted Requirement Set head does not match standing",
    );
  }
  for (const version of state.versions) {
    validateContent(version.content);
    const standing = standingFor(state, version.id);
    if (standing.versionId !== version.id) {
      throw new RequirementSetInvariantError("standing/version mismatch");
    }
  }
}

/** Compare records by stable key using canonical values, reporting additions, removals and changed content. */
function diffKeyed(
  section: string,
  from: readonly { readonly key: string }[],
  to: readonly { readonly key: string }[],
): RequirementChange[] {
  const prior = new Map(from.map((item) => [item.key, item]));
  const next = new Map(to.map((item) => [item.key, item]));
  const keys = uniqueSorted([...prior.keys(), ...next.keys()]);
  const changes: RequirementChange[] = [];
  for (const key of keys) {
    const before = prior.get(key);
    const after = next.get(key);
    if (before === undefined) {
      changes.push({ section, key, kind: "added" });
    } else if (after === undefined) {
      changes.push({ section, key, kind: "removed" });
    } else if (canonical(before) !== canonical(after)) {
      changes.push({ section, key, kind: "changed" });
    }
  }
  return changes;
}

/** Find required declared sources unused by any statement; this checks reference coverage, not external source availability. */
function missingRequiredSources(
  content: RequirementSetContent,
): readonly string[] {
  const referenced = new Set(
    [
      ...content.functionalRequirements,
      ...content.nonfunctionalRequirements,
      ...content.constraints,
      ...content.exclusions,
      ...content.priorities,
      ...content.assumptions,
      ...content.openQuestions,
      ...content.acceptanceCriteria,
      ...content.risks,
      ...content.dependencies,
    ].flatMap(({ sourceKeys }) => sourceKeys),
  );
  return content.sources
    .filter(({ key, required }) => required && !referenced.has(key))
    .map(({ key }) => key)
    .sort();
}

/** Require a lifecycle record for the exact version rather than defaulting it to draft. */
function standingFor(
  state: RequirementSetState,
  versionId: string,
): RequirementVersionStanding {
  const standing = state.standings.find(
    (candidate) => candidate.versionId === versionId,
  );
  if (standing === undefined) {
    throw new RequirementSetInvariantError(
      `missing standing for Requirement Set version ${versionId}`,
    );
  }
  return standing;
}

/** Find the exact authored version without substituting the newest or accepted version. */
function versionById(
  state: RequirementSetState,
  versionId: string,
): RequirementSetVersion | undefined {
  return state.versions.find((version) => version.id === versionId);
}

/** Resolve a version or return a typed gate failure for a missing command target. */
function requireVersion(
  state: RequirementSetState,
  versionId: string,
): RequirementSetVersion {
  const version = versionById(state, versionId);
  if (version === undefined) {
    throw new RequirementSetGateError(
      `Requirement Set version ${versionId} does not exist`,
    );
  }
  return version;
}

/** Pin a requirement version by aggregate identity, version identity, ordinal and content hash. */
function versionRef(
  requirementSetId: string,
  version: RequirementSetVersion,
): RequirementVersionRef {
  return {
    requirementSetId,
    versionId: version.id,
    ordinal: version.ordinal,
    contentHash: version.contentHash,
  };
}

/** Allocate the next authored-version ordinal independently of event-stream transitions. */
function nextOrdinal(state: RequirementSetState): number {
  return Math.max(...state.versions.map(({ ordinal }) => ordinal)) + 1;
}

/** Require nonblank, unique keys or version identities within each collection. */
function validateUniqueKeys(
  values: readonly { readonly key?: string; readonly id?: string }[],
  field: string,
): void {
  const keys = values.map((value) => value.key ?? value.id ?? "");
  for (const key of keys) validateIdentity(key, `${field} key`);
  if (new Set(keys).size !== keys.length) {
    throw new RequirementSetInvariantError(`${field} keys must be unique`);
  }
}

/** Require substantive binding text while preserving the caller’s original value. */
function validateIdentity(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new RequirementSetInvariantError(`${field} must not be empty`);
  }
}

/** Normalize JSON-compatible objects before deterministic comparison and hashing by callers. */
function canonical(value: object): string {
  return canonicalize(
    JSON.parse(JSON.stringify(value)) as CanonicalValue,
  );
}

/** Produce stable distinct coordinates for change reasons, discovery gaps and accumulated holds. */
function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}
