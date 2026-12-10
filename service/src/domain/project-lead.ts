/** Project Lead designation history and turn admission, plus contracts for explicitly chosen consultations, observed status and forecasts. These rules validate authority and bounds without choosing agents or work. */
import type { ActorRef } from "./platform-event.js";

export const PROJECT_LEAD_EVENT_SCHEMA =
  "orchestra.project-lead.transitioned.v1";
export const PROJECT_LEAD_RESPONSIBILITY = "projectLead";

export interface ProjectLeadAssignmentRef {
  readonly logicalAgentId: string;
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly responsibilityAssignmentId: string;
  readonly responsibilityGeneration: number;
  readonly roleVersion: string;
  readonly grantGeneration: number;
}

export interface ProjectLeadBinding {
  readonly generation: number;
  readonly assignment: ProjectLeadAssignmentRef;
  readonly designatedBy: ActorRef;
  readonly designationReasonRef: string;
  readonly responsibilityCatalogVersion: string;
  readonly scopeVersion: string;
  readonly policyVersion: string;
  readonly activatedAt: string;
  readonly currentAttemptId?: string;
  readonly predecessorGeneration?: number;
  readonly staffingTransitionId?: string;
  readonly replacedAt?: string;
  readonly endedAt?: string;
  readonly endedBy?: ActorRef;
  readonly endReasonRef?: string;
}

/** Retain every designation generation while identifying at most one current Project Lead. */
export interface ProjectLeadBindingState {
  readonly tenantId: string;
  readonly projectId: string;
  readonly version: number;
  readonly generation: number;
  readonly currentGeneration?: number;
  readonly bindings: readonly ProjectLeadBinding[];
}

export interface ProjectLeadTransition {
  readonly type: typeof PROJECT_LEAD_EVENT_SCHEMA;
  readonly action:
    | "designate"
    | "replace"
    | "end"
    | "redelivery_probe";
  readonly previousVersion: number;
  readonly state: ProjectLeadBindingState;
}

export interface DesignateProjectLeadInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly assignment: ProjectLeadAssignmentRef;
  readonly designatedBy: ActorRef;
  readonly designationReasonRef: string;
  readonly responsibilityCatalogVersion: string;
  readonly scopeVersion: string;
  readonly policyVersion: string;
  readonly activatedAt: string;
  readonly currentAttemptId?: string;
}

export interface ReplaceProjectLeadInput {
  readonly assignment: ProjectLeadAssignmentRef;
  readonly designatedBy: ActorRef;
  readonly designationReasonRef: string;
  readonly responsibilityCatalogVersion: string;
  readonly scopeVersion: string;
  readonly policyVersion: string;
  readonly activatedAt: string;
  readonly successorAttemptId?: string;
  readonly staffingTransitionId?: string;
}

export interface EndProjectLeadInput {
  readonly endedBy: ActorRef;
  readonly endedAt: string;
  readonly reasonRef: string;
}

export type ProjectLeadAttention =
  | {
      readonly status: "needsProjectLead";
      readonly projectId: string;
    }
  | {
      readonly status: "active";
      readonly projectId: string;
      readonly bindingGeneration: number;
      readonly logicalAgentId: string;
      readonly currentAttemptId?: string;
    };

/** Carry the exact designation, assignment, responsibility, grant and attempt fences presented by a manager turn. */
export interface ProjectLeadTurnBinding {
  readonly bindingGeneration: number;
  readonly logicalAgentId: string;
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly responsibilityAssignmentId: string;
  readonly responsibilityGeneration: number;
  readonly grantGeneration: number;
  readonly attemptId: string;
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
}

export type ProjectLeadTurnAdmission =
  | {
      readonly status: "admitted";
      readonly binding: ProjectLeadBinding;
    }
  | {
      readonly status: "refused";
      readonly reason:
        | "NEEDS_PROJECT_LEAD"
        | "STALE_BINDING"
        | "WRONG_LOGICAL_AGENT"
        | "STALE_ASSIGNMENT"
        | "STALE_RESPONSIBILITY"
        | "STALE_GRANT"
        | "STALE_ATTEMPT"
        | "INVALID_CONTEXT_RECEIPT";
    };

export interface ConsultationCandidate {
  readonly logicalAgentId: string;
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly responsibilityGeneration: number;
  readonly perspectives: readonly string[];
}

export interface ConsultationBounds {
  readonly maxParticipants: number;
  readonly maxRounds: number;
  readonly maxTokens: number;
  readonly maxCostMinor: number;
  readonly maxWallTimeMs: number;
}

export interface ConsultationSpecificationInput {
  readonly consultationId: string;
  readonly projectId: string;
  readonly purpose: string;
  readonly requirementSetVersionId: string;
  readonly planVersionId?: string;
  readonly templateKind: "softwareDelivery" | "research" | "managerAuthored";
  readonly question: string;
  readonly requiredPerspectives: readonly string[];
  /** Exact Project Lead-selected participants. Orchestra never selects from a candidate pool. */
  readonly participants: readonly ConsultationCandidate[];
  readonly evidenceRequirements: readonly string[];
  readonly outputSchemaId: string;
  readonly evidenceSchemaId: string;
  readonly bounds: ConsultationBounds;
  readonly policyBounds: ConsultationBounds;
  readonly stopCondition: string;
  readonly independentCommitRequired: boolean;
  /** One-shot independent advice or a predeclared multi-round Planning Studio. */
  readonly interactionMode?: "independentResponses" | "planningStudio";
  readonly createdAt: string;
}

export interface ConsultationSpecification {
  readonly consultationId: string;
  readonly projectId: string;
  readonly purpose: string;
  readonly requirementSetVersionId: string;
  readonly planVersionId?: string;
  readonly templateKind: "softwareDelivery" | "research" | "managerAuthored";
  readonly question: string;
  readonly requiredPerspectives: readonly string[];
  readonly participants: readonly ConsultationCandidate[];
  readonly evidenceRequirements: readonly string[];
  readonly outputSchemaId: string;
  readonly evidenceSchemaId: string;
  readonly bounds: ConsultationBounds;
  readonly stopCondition: string;
  readonly independentCommitRequired: boolean;
  readonly interactionMode?: "independentResponses" | "planningStudio";
  readonly createdAt: string;
}

export type ConsultationDecision =
  | {
      readonly status: "ready";
      readonly specification: ConsultationSpecification;
    }
  | {
      readonly status: "gap";
      readonly reason:
        | "NO_REQUIRED_PERSPECTIVE"
        | "NO_ELIGIBLE_ASSIGNMENT";
      readonly missingPerspectives: readonly string[];
    };

export interface ObservedStatusClaim {
  readonly key: string;
  readonly kind:
    | "completion"
    | "activeWork"
    | "blocker"
    | "risk"
    | "budget"
    | "nextDecision"
    | "schedule";
  readonly valueRef: string;
  readonly evidenceRef: string;
  readonly asOf: string;
}

export interface ProjectStatusView {
  readonly projectId: string;
  readonly asOf: string;
  readonly claims: readonly ObservedStatusClaim[];
}

export interface ForecastScenario {
  readonly scenarioId: string;
  readonly version: number;
  readonly projectId: string;
  readonly inputBoundary: string;
  readonly affectedWorkRefs: readonly string[];
  readonly assumptions: readonly string[];
  readonly excludedUncertainties: readonly string[];
  readonly methodVersion: string;
  readonly confidenceClass: string;
  readonly range: {
    readonly earliest: string;
    readonly latest: string;
  };
  readonly budgetInputRef: string;
  readonly capacityInputRef: string;
  readonly dependencyInputRefs: readonly string[];
  readonly riskRefs: readonly string[];
  readonly invalidationSubjects: readonly string[];
}

/** Reject malformed or internally inconsistent Project Lead state and command bindings. */
export class ProjectLeadInvariantError extends Error {
  override readonly name = "ProjectLeadInvariantError";
}

/** Refuse a well-formed operation whose actor, lifecycle or declared policy does not permit it. */
export class ProjectLeadGateError extends Error {
  override readonly name = "ProjectLeadGateError";
}

/** Create the first designation from a human actor and an explicitly supplied assignment. */
export function designateProjectLead(
  input: DesignateProjectLeadInput,
): ProjectLeadTransition {
  requireHuman(input.designatedBy);
  validateIdentity(input.tenantId, "tenantId");
  validateIdentity(input.projectId, "projectId");
  const binding = bindingFrom(input, 1);
  return transition("designate", 0, {
    tenantId: input.tenantId,
    projectId: input.projectId,
    version: 1,
    generation: 1,
    currentGeneration: 1,
    bindings: [binding],
  });
}

/** Supersede the current designation, requiring staffing cutover coordinates when it has an active attempt. */
export function replaceProjectLead(
  state: ProjectLeadBindingState,
  input: ReplaceProjectLeadInput,
): ProjectLeadTransition {
  validateState(state);
  requireHuman(input.designatedBy);
  const current = currentBinding(state);
  if (current === undefined) {
    throw new ProjectLeadGateError(
      "replacement requires a current Project Lead",
    );
  }
  if (
    current.assignment.logicalAgentId === input.assignment.logicalAgentId &&
    current.assignment.assignmentId === input.assignment.assignmentId
  ) {
    throw new ProjectLeadGateError(
      "provider continuity does not replace the Project Lead binding",
    );
  }
  const activeReplacement = current.currentAttemptId !== undefined;
  if (
    activeReplacement !==
    (input.staffingTransitionId !== undefined &&
      input.successorAttemptId !== undefined)
  ) {
    throw new ProjectLeadGateError(
      "active replacement requires one atomic staffing cutover",
    );
  }
  if (input.staffingTransitionId !== undefined) {
    validateIdentity(input.staffingTransitionId, "staffingTransitionId");
  }
  if (input.successorAttemptId !== undefined) {
    validateIdentity(input.successorAttemptId, "successorAttemptId");
  }
  const generation = state.generation + 1;
  const replacement: ProjectLeadBinding = {
    ...bindingFrom(input, generation),
    predecessorGeneration: current.generation,
    ...(input.successorAttemptId === undefined
      ? {}
      : { currentAttemptId: input.successorAttemptId }),
    ...(input.staffingTransitionId === undefined
      ? {}
      : { staffingTransitionId: input.staffingTransitionId }),
  };
  return transition("replace", state.version, {
    ...state,
    version: state.version + 1,
    generation,
    currentGeneration: generation,
    bindings: [
      ...state.bindings.map((binding) =>
        binding.generation === current.generation
          ? { ...binding, replacedAt: input.activatedAt }
          : binding,
      ),
      replacement,
    ],
  });
}

/** End the human-selected designation while retaining its history and removing current authority. */
export function endProjectLead(
  state: ProjectLeadBindingState,
  input: EndProjectLeadInput,
): ProjectLeadTransition {
  validateState(state);
  requireHuman(input.endedBy);
  validateIdentity(input.reasonRef, "reasonRef");
  validateIdentity(input.endedAt, "endedAt");
  const current = currentBinding(state);
  if (current === undefined) {
    throw new ProjectLeadGateError("project already needs a Project Lead");
  }
  const { currentGeneration: _currentGeneration, ...withoutCurrent } =
    state;
  return transition("end", state.version, {
    ...withoutCurrent,
    version: state.version + 1,
    bindings: state.bindings.map((binding) =>
      binding.generation === current.generation
        ? {
            ...binding,
            endedAt: input.endedAt,
            endedBy: input.endedBy,
            endReasonRef: input.reasonRef,
          }
        : binding,
    ),
  });
}

/** Project whether a designation is present; active here describes the binding, not runtime readiness. */
export function projectLeadAttention(
  projectId: string,
  state?: ProjectLeadBindingState,
): ProjectLeadAttention {
  validateIdentity(projectId, "projectId");
  if (state === undefined || state.currentGeneration === undefined) {
    return { status: "needsProjectLead", projectId };
  }
  validateState(state);
  if (state.projectId !== projectId) {
    throw new ProjectLeadInvariantError("Project Lead project mismatch");
  }
  const current = currentBinding(state);
  if (current === undefined) {
    return { status: "needsProjectLead", projectId };
  }
  return {
    status: "active",
    projectId,
    bindingGeneration: current.generation,
    logicalAgentId: current.assignment.logicalAgentId,
    ...(current.currentAttemptId === undefined
      ? {}
      : { currentAttemptId: current.currentAttemptId }),
  };
}

/** Refuse stale authority coordinates in order, then require the caller’s verified context receipt before admitting the turn. */
export function evaluateProjectLeadTurn(
  state: ProjectLeadBindingState | undefined,
  input: ProjectLeadTurnBinding,
  contextReceiptValid: boolean,
): ProjectLeadTurnAdmission {
  if (state === undefined) {
    return { status: "refused", reason: "NEEDS_PROJECT_LEAD" };
  }
  validateState(state);
  const current = currentBinding(state);
  if (current === undefined) {
    return { status: "refused", reason: "NEEDS_PROJECT_LEAD" };
  }
  if (input.bindingGeneration !== current.generation) {
    return { status: "refused", reason: "STALE_BINDING" };
  }
  if (input.logicalAgentId !== current.assignment.logicalAgentId) {
    return { status: "refused", reason: "WRONG_LOGICAL_AGENT" };
  }
  if (
    input.assignmentId !== current.assignment.assignmentId ||
    input.assignmentGeneration !==
      current.assignment.assignmentGeneration
  ) {
    return { status: "refused", reason: "STALE_ASSIGNMENT" };
  }
  if (
    input.responsibilityAssignmentId !==
      current.assignment.responsibilityAssignmentId ||
    input.responsibilityGeneration !==
      current.assignment.responsibilityGeneration
  ) {
    return { status: "refused", reason: "STALE_RESPONSIBILITY" };
  }
  if (input.grantGeneration !== current.assignment.grantGeneration) {
    return { status: "refused", reason: "STALE_GRANT" };
  }
  if (
    current.currentAttemptId === undefined ||
    input.attemptId !== current.currentAttemptId
  ) {
    return { status: "refused", reason: "STALE_ATTEMPT" };
  }
  if (!contextReceiptValid) {
    return { status: "refused", reason: "INVALID_CONTEXT_RECEIPT" };
  }
  return { status: "admitted", binding: current };
}

/** Validate the Lead’s exact participants and policy-bounded specification; report missing perspective coverage without selecting substitutes. */
export function createConsultationSpecification(
  input: ConsultationSpecificationInput,
): ConsultationDecision {
  for (const value of [
    input.consultationId,
    input.projectId,
    input.purpose,
    input.question,
    input.requirementSetVersionId,
    input.outputSchemaId,
    input.evidenceSchemaId,
    input.stopCondition,
    input.createdAt,
    ...(input.planVersionId === undefined ? [] : [input.planVersionId]),
    ...input.requiredPerspectives,
    ...input.evidenceRequirements,
  ]) {
    validateIdentity(value, "consultation binding");
  }
  validateBounds(input.bounds, "consultation bounds");
  validateBounds(input.policyBounds, "consultation policy bounds");
  for (const key of Object.keys(input.bounds) as (keyof ConsultationBounds)[]) {
    if (input.bounds[key] > input.policyBounds[key]) {
      throw new ProjectLeadGateError(
        `consultation ${key} exceeds policy`,
      );
    }
  }
  const required = uniqueSorted(input.requiredPerspectives);
  if (required.length === 0) {
    return {
      status: "gap",
      reason: "NO_REQUIRED_PERSPECTIVE",
      missingPerspectives: [],
    };
  }
  if (input.participants.length > input.bounds.maxParticipants) {
    throw new ProjectLeadGateError("consultation participant bound exceeded");
  }
  const assignmentIds = new Set<string>();
  const logicalAgentIds = new Set<string>();
  const participants = input.participants.map((participant) => {
    validateAssignment(participant);
    if (
      assignmentIds.has(participant.assignmentId) ||
      logicalAgentIds.has(participant.logicalAgentId)
    ) {
      throw new ProjectLeadInvariantError(
        "consultation participants must be unique",
      );
    }
    assignmentIds.add(participant.assignmentId);
    logicalAgentIds.add(participant.logicalAgentId);
    return {
      ...participant,
      perspectives: uniqueSorted(participant.perspectives),
    };
  });
  const covered = new Set(
    participants.flatMap(({ perspectives }) => perspectives),
  );
  const missingPerspectives = required.filter(
    (perspective) => !covered.has(perspective),
  );
  if (participants.length === 0 || missingPerspectives.length > 0) {
    return {
      status: "gap",
      reason: "NO_ELIGIBLE_ASSIGNMENT",
      missingPerspectives,
    };
  }
  return {
    status: "ready",
    specification: {
      consultationId: input.consultationId,
      projectId: input.projectId,
      purpose: input.purpose,
      requirementSetVersionId: input.requirementSetVersionId,
      ...(input.planVersionId === undefined
        ? {}
        : { planVersionId: input.planVersionId }),
      templateKind: input.templateKind,
      question: input.question,
      requiredPerspectives: required,
      participants,
      evidenceRequirements: uniqueSorted(input.evidenceRequirements),
      outputSchemaId: input.outputSchemaId,
      evidenceSchemaId: input.evidenceSchemaId,
      bounds: { ...input.bounds },
      stopCondition: input.stopCondition,
      independentCommitRequired: input.independentCommitRequired,
      interactionMode: input.interactionMode ?? "independentResponses",
      createdAt: input.createdAt,
    },
  };
}

/** Require unique evidence-backed status keys at one as-of boundary and copy the observed claims. */
export function createProjectStatusView(
  projectId: string,
  asOf: string,
  claims: readonly ObservedStatusClaim[],
): ProjectStatusView {
  validateIdentity(projectId, "projectId");
  validateIdentity(asOf, "asOf");
  const keys = new Set<string>();
  for (const claim of claims) {
    for (const value of [
      claim.key,
      claim.valueRef,
      claim.evidenceRef,
      claim.asOf,
    ]) {
      validateIdentity(value, "status claim");
    }
    if (claim.asOf !== asOf) {
      throw new ProjectLeadGateError(
        "all observed status claims require one as-of boundary",
      );
    }
    if (keys.has(claim.key)) {
      throw new ProjectLeadInvariantError("status claim keys must be unique");
    }
    keys.add(claim.key);
  }
  return {
    projectId,
    asOf,
    claims: claims.map((claim) => ({ ...claim })),
  };
}

/** Require versioned forecast inputs, ordered dates, assumptions and invalidation subjects before copying the scenario. */
export function validateForecastScenario(
  scenario: ForecastScenario,
): ForecastScenario {
  for (const value of [
    scenario.scenarioId,
    scenario.projectId,
    scenario.inputBoundary,
    scenario.methodVersion,
    scenario.confidenceClass,
    scenario.range.earliest,
    scenario.range.latest,
    scenario.budgetInputRef,
    scenario.capacityInputRef,
    ...scenario.affectedWorkRefs,
    ...scenario.assumptions,
    ...scenario.excludedUncertainties,
    ...scenario.dependencyInputRefs,
    ...scenario.riskRefs,
    ...scenario.invalidationSubjects,
  ]) {
    validateIdentity(value, "forecast binding");
  }
  if (!Number.isSafeInteger(scenario.version) || scenario.version < 1) {
    throw new ProjectLeadInvariantError(
      "forecast version must be positive",
    );
  }
  if (
    !Number.isFinite(Date.parse(scenario.range.earliest)) ||
    !Number.isFinite(Date.parse(scenario.range.latest)) ||
    Date.parse(scenario.range.earliest) > Date.parse(scenario.range.latest)
  ) {
    throw new ProjectLeadGateError("forecast range is invalid");
  }
  if (
    scenario.assumptions.length === 0 ||
    scenario.invalidationSubjects.length === 0
  ) {
    throw new ProjectLeadGateError(
      "forecast assumptions and invalidation subjects are required",
    );
  }
  return structuredClone(scenario);
}

/** Replay a nonempty sequence of version-contiguous designation snapshots and reject inconsistent authority state. */
export function replayProjectLeadBinding(
  events: readonly { readonly payload: unknown }[],
): ProjectLeadBindingState {
  if (events.length === 0) {
    throw new ProjectLeadInvariantError(
      "cannot replay an empty Project Lead binding",
    );
  }
  let expectedVersion = 1;
  let state: ProjectLeadBindingState | undefined;
  for (const event of events) {
    const payload = event.payload as {
      readonly type?: unknown;
      readonly state?: ProjectLeadBindingState;
    };
    if (
      payload.type !== PROJECT_LEAD_EVENT_SCHEMA ||
      payload.state === undefined ||
      payload.state.version !== expectedVersion
    ) {
      throw new ProjectLeadInvariantError(
        `Project Lead event version gap: expected ${expectedVersion}`,
      );
    }
    validateState(payload.state);
    state = payload.state;
    expectedVersion += 1;
  }
  return state as ProjectLeadBindingState;
}

/** Serialize the transition’s schema, action and state for the event payload; prior version stays on the transition envelope. */
export function projectLeadPayload(event: ProjectLeadTransition): {
  readonly type: typeof PROJECT_LEAD_EVENT_SCHEMA;
  readonly action: ProjectLeadTransition["action"];
  readonly state: ProjectLeadBindingState;
} {
  return { type: event.type, action: event.action, state: event.state };
}

/** Validate designation coordinates and copy the supplied assignment and actor into a new generation. */
function bindingFrom(
  input: DesignateProjectLeadInput | ReplaceProjectLeadInput,
  generation: number,
): ProjectLeadBinding {
  validateAssignment(input.assignment);
  for (const value of [
    input.designationReasonRef,
    input.responsibilityCatalogVersion,
    input.scopeVersion,
    input.policyVersion,
    input.activatedAt,
  ]) {
    validateIdentity(value, "Project Lead binding");
  }
  if ("currentAttemptId" in input && input.currentAttemptId !== undefined) {
    validateIdentity(input.currentAttemptId, "currentAttemptId");
  }
  return {
    generation,
    assignment: structuredClone(input.assignment),
    designatedBy: { ...input.designatedBy },
    designationReasonRef: input.designationReasonRef,
    responsibilityCatalogVersion: input.responsibilityCatalogVersion,
    scopeVersion: input.scopeVersion,
    policyVersion: input.policyVersion,
    activatedAt: input.activatedAt,
    ...("currentAttemptId" in input &&
    input.currentAttemptId !== undefined
      ? { currentAttemptId: input.currentAttemptId }
      : {}),
  };
}

/** Require assignment identities and positive generation fences for Lead and consultation participant references. */
function validateAssignment(
  assignment:
    | ProjectLeadAssignmentRef
    | ConsultationCandidate,
): void {
  for (const value of [
    assignment.logicalAgentId,
    assignment.assignmentId,
    ...("responsibilityAssignmentId" in assignment
      ? [
          assignment.responsibilityAssignmentId,
          assignment.roleVersion,
        ]
      : []),
    ...("perspectives" in assignment ? assignment.perspectives : []),
  ]) {
    validateIdentity(value, "assignment binding");
  }
  for (const generation of [
    assignment.assignmentGeneration,
    assignment.responsibilityGeneration,
    ...("grantGeneration" in assignment
      ? [assignment.grantGeneration]
      : []),
  ]) {
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new ProjectLeadInvariantError(
        "assignment generations must be positive",
      );
    }
  }
}

/** Resolve only the generation explicitly designated current; absence is not repaired by selecting a historical binding. */
function currentBinding(
  state: ProjectLeadBindingState,
): ProjectLeadBinding | undefined {
  return state.currentGeneration === undefined
    ? undefined
    : state.bindings.find(
        ({ generation }) => generation === state.currentGeneration,
      );
}

/** Validate the resulting binding history before emitting the version-fenced transition. */
function transition(
  action: ProjectLeadTransition["action"],
  previousVersion: number,
  state: ProjectLeadBindingState,
): ProjectLeadTransition {
  validateState(state);
  return {
    type: PROJECT_LEAD_EVENT_SCHEMA,
    action,
    previousVersion,
    state,
  };
}

/** Enforce contiguous designation generations and exactly one open newest binding whenever current authority exists. */
function validateState(state: ProjectLeadBindingState): void {
  validateIdentity(state.tenantId, "tenantId");
  validateIdentity(state.projectId, "projectId");
  if (
    !Number.isSafeInteger(state.version) ||
    state.version < 1 ||
    !Number.isSafeInteger(state.generation) ||
    state.generation < 1 ||
    state.bindings.length !== state.generation
  ) {
    throw new ProjectLeadInvariantError(
      "Project Lead versions and generations must be gap-free",
    );
  }
  for (let index = 0; index < state.bindings.length; index += 1) {
    const binding = state.bindings[index];
    if (binding === undefined || binding.generation !== index + 1) {
      throw new ProjectLeadInvariantError(
        "Project Lead binding generations must be gap-free",
      );
    }
    validateAssignment(binding.assignment);
  }
  if (
    state.currentGeneration !== undefined &&
    (state.currentGeneration !== state.generation ||
      currentBinding(state) === undefined)
  ) {
    throw new ProjectLeadInvariantError(
      "only the newest Project Lead binding may be current",
    );
  }
  const openBindings = state.bindings.filter(
    ({ replacedAt, endedAt }) =>
      replacedAt === undefined && endedAt === undefined,
  );
  if (
    openBindings.length > 1 ||
    (state.currentGeneration === undefined && openBindings.length !== 0) ||
    (state.currentGeneration !== undefined &&
      (openBindings.length !== 1 ||
        openBindings[0]?.generation !== state.currentGeneration))
  ) {
    throw new ProjectLeadInvariantError(
      "Project Lead binding has dual or orphaned current authority",
    );
  }
}

/** Require each declared consultation resource bound to be a positive safe integer. */
function validateBounds(
  bounds: ConsultationBounds,
  field: string,
): void {
  for (const value of Object.values(bounds)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ProjectLeadInvariantError(`${field} must be positive`);
    }
  }
}

/** Require a human/user actor category and identity; authentication is established by the caller. */
function requireHuman(actor: ActorRef): void {
  if (actor.kind !== "human" && actor.kind !== "user") {
    throw new ProjectLeadGateError(
      "only an authenticated human may change the Project Lead",
    );
  }
  validateIdentity(actor.id, "actor.id");
}

/** Reject empty or NUL-containing binding strings without rewriting their identity. */
function validateIdentity(value: string, field: string): void {
  if (value.length === 0 || value.includes("\0")) {
    throw new ProjectLeadInvariantError(`${field} is invalid`);
  }
}

/** Deduplicate and sort declared perspectives or evidence requirements for stable specifications. */
function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}
