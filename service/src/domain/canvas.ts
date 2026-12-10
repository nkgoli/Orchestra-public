/** Typed, bounded visual projections carry source provenance and explicit actions; envelope validation does not execute or authorize those actions. */
import {
  canonicalize,
  type CanonicalValue,
} from "./action-hash.js";

export const CANVAS_SCHEMA_VERSION = "canvas-envelope-v1";

export const CANVAS_VIEW_KINDS = [
  "vision",
  "blueprint",
  "progress",
  "factory",
  "review",
  "research",
  "briefing",
  "celebration",
] as const;

export const CANVAS_ACTION_IDS = [
  "openRequirement",
  "reviewChangeImpact",
  "openWorkItem",
  "inspectEvidence",
  "decideApproval",
  "pauseRun",
  "requestReplan",
] as const;

export const CANVAS_FACT_STATES = [
  "observed",
  "forecast",
  "waived",
  "provisional",
  "stale",
  "unknown",
  "failed",
  "passed",
] as const;

export const CANVAS_PRESENTATION_HINTS = [
  "quiet",
  "accent",
  "dense",
  "spacious",
  "celebratory",
] as const;

export type CanvasViewKind = (typeof CANVAS_VIEW_KINDS)[number];
export type CanvasActionId = (typeof CANVAS_ACTION_IDS)[number];
export type CanvasFactState = (typeof CANVAS_FACT_STATES)[number];
export type CanvasPresentationHint =
  (typeof CANVAS_PRESENTATION_HINTS)[number];
export type CanvasOccupancy = "hidden" | "compact" | "expanded";
export type CanvasTone = "professional" | "expressive";

/** Displayed fact with explicit standing, traceable sources and optional action/provenance metadata. */
export interface CanvasFact {
  readonly factId: string;
  readonly order: number;
  readonly label: string;
  readonly stateLabel: string;
  readonly state: CanvasFactState;
  readonly detail?: string;
  readonly sourceCoordinates: readonly string[];
  readonly evidenceCoordinates: readonly string[];
  readonly untrustedProvenance?: "tool" | "web" | "repository" | "provider";
  readonly actionId?: CanvasActionId;
}

/** Ordered group of facts; IDs and order values are unique within their defined scope. */
export interface CanvasGroup {
  readonly groupId: string;
  readonly order: number;
  readonly label: string;
  readonly facts: readonly CanvasFact[];
}

/** Shared fact groups across the supported visual view kinds. */
interface CanvasViewModelBase {
  readonly groups: readonly CanvasGroup[];
}

/** Closed view variants retain their own required context labels and celebration evidence. */
export type CanvasViewModel =
  | (CanvasViewModelBase & {
      readonly kind: "vision";
      readonly desiredOutcome: string;
    })
  | (CanvasViewModelBase & {
      readonly kind: "blueprint";
      readonly planVersionLabel: string;
    })
  | (CanvasViewModelBase & {
      readonly kind: "progress";
      readonly phaseLabel: string;
    })
  | (CanvasViewModelBase & {
      readonly kind: "factory";
      readonly activityBoundary: string;
      readonly connected: boolean;
    })
  | (CanvasViewModelBase & {
      readonly kind: "review";
      readonly reviewSubject: string;
    })
  | (CanvasViewModelBase & {
      readonly kind: "research";
      readonly researchQuestion: string;
    })
  | (CanvasViewModelBase & {
      readonly kind: "briefing";
      readonly headline: string;
    })
  | (CanvasViewModelBase & {
      readonly kind: "celebration";
      readonly outcomeLabel: string;
      readonly celebration: OutcomeCelebrationGate;
    });

/** References the resolution and check/evidence generations behind a supplied current-outcome gate. */
export interface OutcomeCelebrationGate {
  readonly celebrationKey: string;
  readonly subjectId: string;
  readonly resolutionGeneration: number;
  readonly checkVersions: readonly {
    readonly checkId: string;
    readonly version: number;
    readonly outcome: "passed" | "waived";
  }[];
  readonly evidenceVersions: readonly {
    readonly evidenceId: string;
    readonly version: number;
  }[];
  readonly integrationAcknowledgementRef?: string;
  readonly currentEvidenceGateSatisfied: true;
}

/** Explicit target and expected version for one named UI action; current command authority is checked on invocation. */
export interface CanvasAction {
  readonly actionId: CanvasActionId;
  readonly targetId: string;
  readonly expectedVersion: number;
  readonly sourceCoordinate: string;
}

/** Hashed projection bound to a viewer class, source snapshot and authorization generation. */
export interface CanvasEnvelope {
  readonly schemaVersion: typeof CANVAS_SCHEMA_VERSION;
  readonly viewKind: CanvasViewKind;
  readonly tenantId: string;
  readonly projectId: string;
  readonly authorizedViewerClass: string;
  readonly projectionName: string;
  readonly projectionVersion: string;
  readonly projectionGeneration: number;
  readonly snapshotGeneration: string;
  readonly authorizationGeneration: string;
  readonly asOf: string;
  readonly subjectIds: readonly string[];
  readonly sourceCoordinates: readonly string[];
  readonly evidenceCoordinates: readonly string[];
  readonly viewModel: CanvasViewModel;
  readonly actions: readonly CanvasAction[];
  readonly invalidationSubjects: readonly string[];
  readonly presentationHints: readonly CanvasPresentationHint[];
  readonly payloadHash: string;
  readonly auditCorrelationId: string;
}

/** Caller-provided projection before schema/view-kind derivation and canonical payload hashing. */
export interface CanvasEnvelopeDraft
  extends Omit<
    CanvasEnvelope,
    "schemaVersion" | "viewKind" | "payloadHash"
  > {
  readonly viewModel: CanvasViewModel;
}

/** Independent bounds for visual collections, text and serialized unsigned payload bytes. */
export interface CanvasLimits {
  readonly maxGroups: number;
  readonly maxFacts: number;
  readonly maxSourceCoordinates: number;
  readonly maxEvidenceCoordinates: number;
  readonly maxActions: number;
  readonly maxTextCharacters: number;
  readonly maxPayloadBytes: number;
}

export const DEFAULT_CANVAS_LIMITS: CanvasLimits = {
  maxGroups: 32,
  maxFacts: 256,
  maxSourceCoordinates: 1_024,
  maxEvidenceCoordinates: 1_024,
  maxActions: 32,
  maxTextCharacters: 64 * 1_024,
  maxPayloadBytes: 512 * 1_024,
};

/** Suggestion to present a current subject projection; user interaction state can prevent automatic opening. */
export interface CanvasPresentationProposal {
  readonly proposalId: string;
  readonly purpose:
    | "explain"
    | "compare"
    | "review"
    | "decide"
    | "report"
    | "celebrate";
  readonly viewKind: CanvasViewKind;
  readonly subjectId: string;
  readonly sourceCoordinate: string;
  readonly preferredOccupancy: "compact" | "expanded";
  readonly projectionGeneration: number;
  readonly introduction: string;
  readonly current: boolean;
}

/** Signals malformed, inconsistent or oversized visual projection data. */
export class CanvasInvariantError extends Error {
  override readonly name = "CanvasInvariantError";
}

/** Validates provenance and view content, normalizes ordering, checks UTF-8 payload size and hashes the unsigned envelope. */
export function buildCanvasEnvelope(
  draft: CanvasEnvelopeDraft,
  hash: (preimage: string) => string,
  limits: CanvasLimits = DEFAULT_CANVAS_LIMITS,
): CanvasEnvelope {
  validateLimits(limits);
  validateDraft(draft, limits);
  const unsigned = {
    schemaVersion: CANVAS_SCHEMA_VERSION,
    viewKind: draft.viewModel.kind,
    tenantId: draft.tenantId,
    projectId: draft.projectId,
    authorizedViewerClass: draft.authorizedViewerClass,
    projectionName: draft.projectionName,
    projectionVersion: draft.projectionVersion,
    projectionGeneration: draft.projectionGeneration,
    snapshotGeneration: draft.snapshotGeneration,
    authorizationGeneration: draft.authorizationGeneration,
    asOf: draft.asOf,
    subjectIds: normalized(draft.subjectIds),
    sourceCoordinates: normalized(draft.sourceCoordinates),
    evidenceCoordinates: normalized(draft.evidenceCoordinates),
    viewModel: normalizeViewModel(draft.viewModel),
    actions: [...draft.actions].sort(
      (left, right) =>
        left.actionId.localeCompare(right.actionId, "en") ||
        left.targetId.localeCompare(right.targetId, "en"),
    ),
    invalidationSubjects: normalized(draft.invalidationSubjects),
    presentationHints: normalizedHints(draft.presentationHints),
    auditCorrelationId: draft.auditCorrelationId,
  } as const;
  const canonicalPayload = canonical(unsigned);
  if (new TextEncoder().encode(canonicalPayload).byteLength > limits.maxPayloadBytes) {
    throw new CanvasInvariantError("canvas payload exceeds byte limit");
  }
  return {
    ...unsigned,
    payloadHash: hash(canonicalPayload),
  };
}

/** Resolves only an action already present in the envelope; missing action IDs fail rather than synthesizing a target. */
export function canvasAction(
  envelope: CanvasEnvelope,
  actionId: CanvasActionId,
): CanvasAction {
  const action = envelope.actions.find(
    (candidate) => candidate.actionId === actionId,
  );
  if (action === undefined) {
    throw new CanvasInvariantError("canvas action is not in the envelope");
  }
  return action;
}

/** Checks required projection coordinates, collection ceilings, action references and total string content before hashing. */
function validateDraft(
  draft: CanvasEnvelopeDraft,
  limits: CanvasLimits,
): void {
  for (const [label, value] of [
    ["tenantId", draft.tenantId],
    ["projectId", draft.projectId],
    ["authorizedViewerClass", draft.authorizedViewerClass],
    ["projectionName", draft.projectionName],
    ["projectionVersion", draft.projectionVersion],
    ["snapshotGeneration", draft.snapshotGeneration],
    ["authorizationGeneration", draft.authorizationGeneration],
    ["asOf", draft.asOf],
    ["auditCorrelationId", draft.auditCorrelationId],
  ] as const) {
    validateText(value, label);
  }
  if (Number.isNaN(Date.parse(draft.asOf))) {
    throw new CanvasInvariantError("asOf must be an ISO instant");
  }
  positiveInteger(draft.projectionGeneration, "projectionGeneration");
  nonEmptyUnique(draft.subjectIds, "subjectIds");
  nonEmptyUnique(draft.sourceCoordinates, "sourceCoordinates");
  unique(draft.evidenceCoordinates, "evidenceCoordinates");
  nonEmptyUnique(draft.invalidationSubjects, "invalidationSubjects");
  if (draft.sourceCoordinates.length > limits.maxSourceCoordinates) {
    throw new CanvasInvariantError("canvas source coordinate limit exceeded");
  }
  if (draft.evidenceCoordinates.length > limits.maxEvidenceCoordinates) {
    throw new CanvasInvariantError("canvas evidence coordinate limit exceeded");
  }
  if (draft.actions.length > limits.maxActions) {
    throw new CanvasInvariantError("canvas action limit exceeded");
  }
  if (draft.viewModel.groups.length > limits.maxGroups) {
    throw new CanvasInvariantError("canvas group limit exceeded");
  }
  const facts = draft.viewModel.groups.flatMap(({ facts: entries }) => entries);
  if (facts.length > limits.maxFacts) {
    throw new CanvasInvariantError("canvas fact limit exceeded");
  }
  validateViewModel(draft.viewModel);
  validateActions(draft.actions, facts);
  for (const hint of draft.presentationHints) {
    if (!CANVAS_PRESENTATION_HINTS.includes(hint)) {
      throw new CanvasInvariantError("unknown canvas presentation hint");
    }
  }
  const textCharacters = textValues(draft).reduce(
    (total, value) => total + value.length,
    0,
  );
  if (textCharacters > limits.maxTextCharacters) {
    throw new CanvasInvariantError("canvas text limit exceeded");
  }
}

/** Checks supported view kind, ordered unique groups/facts, standing and source references, then validates the selected view's required fields. */
function validateViewModel(viewModel: CanvasViewModel): void {
  if (!CANVAS_VIEW_KINDS.includes(viewModel.kind)) {
    throw new CanvasInvariantError("unknown canvas view kind");
  }
  const ids = new Set<string>();
  const orders = new Set<number>();
  for (const group of viewModel.groups) {
    validateText(group.groupId, "groupId");
    validateText(group.label, "group label");
    nonNegativeInteger(group.order, "group order");
    if (ids.has(group.groupId) || orders.has(group.order)) {
      throw new CanvasInvariantError(
        "canvas group ids and orders must be unique",
      );
    }
    ids.add(group.groupId);
    orders.add(group.order);
    const factIds = new Set<string>();
    const factOrders = new Set<number>();
    for (const fact of group.facts) {
      validateText(fact.factId, "factId");
      validateText(fact.label, "fact label");
      validateText(fact.stateLabel, "fact stateLabel");
      nonNegativeInteger(fact.order, "fact order");
      if (!CANVAS_FACT_STATES.includes(fact.state)) {
        throw new CanvasInvariantError("unknown canvas fact state");
      }
      nonEmptyUnique(
        fact.sourceCoordinates,
        "fact sourceCoordinates",
      );
      unique(fact.evidenceCoordinates, "fact evidenceCoordinates");
      if (factIds.has(fact.factId) || factOrders.has(fact.order)) {
        throw new CanvasInvariantError(
          "canvas fact ids and orders must be unique within a group",
        );
      }
      factIds.add(fact.factId);
      factOrders.add(fact.order);
    }
  }
  switch (viewModel.kind) {
    case "vision":
      validateText(viewModel.desiredOutcome, "desiredOutcome");
      break;
    case "blueprint":
      validateText(viewModel.planVersionLabel, "planVersionLabel");
      break;
    case "progress":
      validateText(viewModel.phaseLabel, "phaseLabel");
      break;
    case "factory":
      validateText(viewModel.activityBoundary, "activityBoundary");
      break;
    case "review":
      validateText(viewModel.reviewSubject, "reviewSubject");
      break;
    case "research":
      validateText(viewModel.researchQuestion, "researchQuestion");
      break;
    case "briefing":
      validateText(viewModel.headline, "headline");
      break;
    case "celebration":
      validateText(viewModel.outcomeLabel, "outcomeLabel");
      validateCelebration(viewModel.celebration);
      break;
  }
}

/** Requires supplied current-gate evidence and positive check/evidence versions; source truth is established by the projection producer. */
function validateCelebration(gate: OutcomeCelebrationGate): void {
  validateText(gate.celebrationKey, "celebrationKey");
  validateText(gate.subjectId, "celebration subjectId");
  positiveInteger(gate.resolutionGeneration, "resolutionGeneration");
  if (
    gate.currentEvidenceGateSatisfied !== true ||
    gate.checkVersions.length === 0 ||
    gate.evidenceVersions.length === 0
  ) {
    throw new CanvasInvariantError(
      "celebration requires a current evidence gate",
    );
  }
  for (const check of gate.checkVersions) {
    validateText(check.checkId, "celebration checkId");
    positiveInteger(check.version, "celebration check version");
    if (check.outcome !== "passed" && check.outcome !== "waived") {
      throw new CanvasInvariantError(
        "celebration check is not satisfied",
      );
    }
  }
  for (const evidence of gate.evidenceVersions) {
    validateText(evidence.evidenceId, "celebration evidenceId");
    positiveInteger(evidence.version, "celebration evidence version");
  }
}

/** Requires unique supported actions with versioned targets and rejects fact links to absent actions. */
function validateActions(
  actions: readonly CanvasAction[],
  facts: readonly CanvasFact[],
): void {
  const ids = new Set<CanvasActionId>();
  for (const action of actions) {
    if (!CANVAS_ACTION_IDS.includes(action.actionId)) {
      throw new CanvasInvariantError("unknown canvas action");
    }
    if (ids.has(action.actionId)) {
      throw new CanvasInvariantError("canvas action ids must be unique");
    }
    ids.add(action.actionId);
    validateText(action.targetId, "canvas action targetId");
    validateText(action.sourceCoordinate, "canvas action sourceCoordinate");
    positiveInteger(action.expectedVersion, "canvas action expectedVersion");
  }
  for (const fact of facts) {
    if (
      fact.actionId !== undefined &&
      !actions.some(({ actionId }) => actionId === fact.actionId)
    ) {
      throw new CanvasInvariantError(
        "canvas fact references an absent action",
      );
    }
  }
}

/** Creates sorted group/fact arrays and canonical coordinate ordering while preserving rendered fact values. */
function normalizeViewModel(viewModel: CanvasViewModel): CanvasViewModel {
  return {
    ...viewModel,
    groups: [...viewModel.groups]
      .sort(
        (left, right) =>
          left.order - right.order ||
          left.groupId.localeCompare(right.groupId, "en"),
      )
      .map((group) => ({
        ...group,
        facts: [...group.facts]
          .sort(
            (left, right) =>
              left.order - right.order ||
              left.factId.localeCompare(right.factId, "en"),
          )
          .map((fact) => ({
            ...fact,
            sourceCoordinates: normalized(fact.sourceCoordinates),
            evidenceCoordinates: normalized(fact.evidenceCoordinates),
          })),
      })),
  } as CanvasViewModel;
}

/** Deduplicates and sorts presentation hints for stable payload hashing. */
function normalizedHints(
  values: readonly CanvasPresentationHint[],
): CanvasPresentationHint[] {
  return [...new Set(values)].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
}

/** Deduplicates and sorts reference strings without trimming or rewriting coordinates. */
function normalized(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
}

/** Recursively collects string values to measure the whole draft's text budget. */
function textValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textValues);
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(textValues);
}

/** Requires every supplied visual limit to be a positive safe integer. */
function validateLimits(limits: CanvasLimits): void {
  for (const [label, value] of Object.entries(limits)) {
    positiveInteger(value, label);
  }
}

/** Requires at least one validated, distinct source or subject reference. */
function nonEmptyUnique(values: readonly string[], label: string): void {
  if (values.length === 0) {
    throw new CanvasInvariantError(`${label} must be non-empty`);
  }
  unique(values, label);
}

/** Rejects blank/NUL strings and exact duplicates in a reference collection. */
function unique(values: readonly string[], label: string): void {
  for (const value of values) validateText(value, label);
  if (new Set(values).size !== values.length) {
    throw new CanvasInvariantError(`${label} must be unique`);
  }
}

/** Requires nonblank, NUL-free display and coordinate text; total size is checked at the draft level. */
function validateText(value: string, label: string): void {
  if (!value.trim() || value.includes("\0")) {
    throw new CanvasInvariantError(`${label} must be non-empty`);
  }
}

/** Validates positive limits, versions and projection generations. */
function positiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CanvasInvariantError(
      `${label} must be a positive integer`,
    );
  }
}

/** Permits zero-based display ordering while rejecting unsafe or negative values. */
function nonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CanvasInvariantError(
      `${label} must be a non-negative integer`,
    );
  }
}

/** Drops undefined optional fields through JSON serialization before canonical hashing. */
function canonical(value: unknown): string {
  return canonicalize(
    JSON.parse(JSON.stringify(value)) as CanonicalValue,
  );
}
