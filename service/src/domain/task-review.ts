/** Explicit review Task contracts, submitted findings and deterministic digest projection. Finding generations fence fixes and independent rechecks; the projector does not assign work or make review decisions. */
import type { ActorRef } from "./platform-event.js";
import { canonicalize, type CanonicalValue } from "./action-hash.js";
import type { DecisionDigestContextBinding } from "./review-digest.js";
import type { WorkItemState } from "./work-item.js";

export const TASK_REVIEW_DIGEST_SCHEMA_VERSION =
  "orchestra.task-review-digest.v1" as const;
export const TASK_REVIEW_POLICY_VERSION = "task-review-policy-v1" as const;
export const TASK_REVIEW_COMPILER_VERSION = "task-review-compiler-v1" as const;
/** Wire syntax only; a matching prefix does not itself prove source authority. */
export const REVIEW_AUTHORIZATION_REF_PATTERN =
  "^(?:human-message|requirement-set|plan-version):";
const reviewAuthorizationRefPattern = new RegExp(REVIEW_AUTHORIZATION_REF_PATTERN, "u");

export type ReviewFindingSeverity = "P0" | "P1" | "P2" | "P3";
export type ReviewFindingLifecycle =
  | "open"
  | "fixProposed"
  | "recheckRequested"
  | "resolved"
  | "partiallyResolved"
  | "rejected"
  | "stillOpen";

export interface ReviewFindingGenerationRef {
  readonly findingId: string;
  readonly expectedGeneration: number;
}

/** Exact Project Lead-authored review role for one executable Task. */
export type ReviewTaskContract =
  | {
      readonly kind: "consolidatedReview";
      readonly subjectWorkItemId: string;
      readonly subjectVersion: number;
      /** Committed human/Requirement Set/Plan coordinate authorizing review. */
      readonly authorizationRef: string;
      readonly fullArtifactRoute: string;
    }
  | {
      readonly kind: "findingFix";
      readonly reviewWorkItemId: string;
      readonly findings: readonly ReviewFindingGenerationRef[];
    }
  | {
      readonly kind: "focusedRecheck";
      readonly reviewWorkItemId: string;
      readonly fixWorkItemId: string;
      readonly findings: readonly ReviewFindingGenerationRef[];
    };

export interface ReviewFindingRecordInput {
  readonly findingId: string;
  readonly severity: ReviewFindingSeverity;
  readonly affectedObjectRefs: readonly string[];
  readonly affectedInvariantRefs: readonly string[];
  readonly requestedDisposition: string;
  readonly supportingCoordinates: readonly string[];
}

export interface ReviewFindingFixInput {
  readonly findingId: string;
  readonly expectedGeneration: number;
  readonly affectedVersions: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly diffRefs: readonly string[];
  readonly artifactRefs: readonly string[];
}

export interface ReviewFindingDispositionInput {
  readonly findingId: string;
  readonly expectedGeneration: number;
  readonly disposition:
    | "resolved"
    | "partiallyResolved"
    | "rejected"
    | "stillOpen";
  readonly evidenceRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly reasonRef: string;
}

export type ReviewTaskReport =
  | {
      readonly kind: "consolidatedReview";
      readonly findings: readonly ReviewFindingRecordInput[];
    }
  | {
      readonly kind: "findingFix";
      readonly fixes: readonly ReviewFindingFixInput[];
    }
  | {
      readonly kind: "focusedRecheck";
      readonly dispositions: readonly ReviewFindingDispositionInput[];
      /** New material findings are allowed only at ADR-056's three boundaries. */
      readonly newFindings?: readonly (ReviewFindingRecordInput & {
        readonly subjectVersion: string;
        readonly reason:
          | "fixIntroduced"
          | "affectedInvariant"
          | "independentlyMaterial";
      })[];
    };

export interface ProjectReviewFindingFix {
  readonly workItemId: string;
  readonly proposedBy: ActorRef;
  readonly affectedVersions: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly diffRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly proposedAt: string;
}

export interface ProjectReviewFindingRecheck {
  readonly workItemId: string;
  readonly reviewerId: string;
  readonly subjectVersion: string;
  readonly affectedObjectRefs: readonly string[];
  readonly affectedInvariantRefs: readonly string[];
  readonly diffRefs: readonly string[];
  readonly invalidatedCheckRefs: readonly string[];
}

export interface ProjectReviewFindingDisposition {
  readonly kind: ReviewFindingDispositionInput["disposition"];
  readonly reviewer: ActorRef;
  readonly evidenceRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly reasonRef: string;
  readonly recordedAt: string;
}

/** Current deterministic finding state projected from immutable Task records. */
export interface ProjectReviewFinding {
  readonly findingId: string;
  readonly generation: number;
  readonly lifecycle: ReviewFindingLifecycle;
  readonly sourceReviewWorkItemId: string;
  readonly subjectWorkItemId: string;
  readonly subjectVersion: string;
  readonly severity: ReviewFindingSeverity;
  readonly material: true;
  readonly affectedObjectRefs: readonly string[];
  readonly affectedInvariantRefs: readonly string[];
  readonly requestedDisposition: string;
  readonly author: ActorRef;
  readonly supportingCoordinates: readonly string[];
  readonly fullArtifactRoute: string;
  readonly createdAt: string;
  readonly fix?: ProjectReviewFindingFix;
  readonly recheck?: ProjectReviewFindingRecheck;
  readonly disposition?: ProjectReviewFindingDisposition;
}

export interface TaskReviewDigestDeclaration {
  readonly contextForm: "digest";
  readonly digestId: string;
  readonly canonicalDigestHash: string;
  readonly coveredAuthorizedSourceHash: string;
  readonly fullArtifactRoute: string;
  readonly placement: "task.reviewDigests";
}

/** Exact rendered digest delivered in the consultant Task packet. */
export interface TaskReviewDigestDelivery {
  readonly declaration: TaskReviewDigestDeclaration;
  readonly digest: {
    readonly digestId: string;
    readonly schemaVersion: typeof TASK_REVIEW_DIGEST_SCHEMA_VERSION;
    readonly policyVersion: typeof TASK_REVIEW_POLICY_VERSION;
    readonly compilerVersion: typeof TASK_REVIEW_COMPILER_VERSION;
    readonly tenantId: string;
    readonly projectId: string;
    readonly authorizedRecipientClass: string;
    readonly authorizationGeneration: number;
    readonly sourceId: string;
    readonly sourceGeneration: number;
    readonly subject: {
      readonly id: string;
      readonly type: "workItem";
      readonly version: string;
    };
    readonly kind: "review";
    readonly decision: "consolidatedReview";
    readonly currentDisposition:
      | "materialFindingsOpen"
      | "materialFindingsDisposed";
    readonly findings: readonly ProjectReviewFinding[];
    readonly fullArtifactRoute: string;
    readonly fullArtifactAccess: "available";
    readonly includedCoverage: readonly {
      readonly firstSequence: number;
      readonly lastSequence: number;
    }[];
    readonly omittedCoverage: readonly never[];
    readonly coveredAuthorizedSourceHash: string;
    readonly budget: DecisionDigestContextBinding["budget"];
    readonly canonicalDigestHash: string;
  };
}

export interface CompiledTaskReviewDigest {
  readonly delivery: TaskReviewDigestDelivery;
  readonly binding: DecisionDigestContextBinding;
  readonly content: string;
  readonly contentHash: string;
}

/** Reject malformed review contracts, inconsistent source scope or conflicting finding generations. */
export class TaskReviewInvariantError extends Error {
  override readonly name = "TaskReviewInvariantError";
  readonly reasonCode?: "REVIEW_AUTHORIZATION_REF_INVALID";

  /** Retain the optional typed authorization-reference failure for command receipts. */
  constructor(message: string, reasonCode?: "REVIEW_AUTHORIZATION_REF_INVALID") {
    super(message);
    if (reasonCode !== undefined) this.reasonCode = reasonCode;
  }
}

/** Parse an exact review/fix/recheck contract and its generation fences; authorization-reference syntax alone does not prove authority. */
export function parseReviewTaskContract(value: unknown): ReviewTaskContract {
  const record = object(value, "reviewTask");
  exactKeysByKind(record, {
    consolidatedReview: [
      "kind",
      "subjectWorkItemId",
      "subjectVersion",
      "authorizationRef",
      "fullArtifactRoute",
    ],
    findingFix: ["kind", "reviewWorkItemId", "findings"],
    focusedRecheck: [
      "kind",
      "reviewWorkItemId",
      "fixWorkItemId",
      "findings",
    ],
  });
  if (record.kind === "consolidatedReview") {
    const subjectVersion = positiveInteger(record.subjectVersion, "subjectVersion");
    const authorizationRef = coordinate(record.authorizationRef, "authorizationRef");
    if (!reviewAuthorizationRefPattern.test(authorizationRef)) {
      throw new TaskReviewInvariantError(
        "review authorizationRef is not authoritative",
        "REVIEW_AUTHORIZATION_REF_INVALID",
      );
    }
    return {
      kind: "consolidatedReview",
      subjectWorkItemId: coordinate(record.subjectWorkItemId, "subjectWorkItemId"),
      subjectVersion,
      authorizationRef,
      fullArtifactRoute: coordinate(record.fullArtifactRoute, "fullArtifactRoute"),
    };
  }
  if (record.kind === "findingFix") {
    return {
      kind: "findingFix",
      reviewWorkItemId: coordinate(record.reviewWorkItemId, "reviewWorkItemId"),
      findings: findingGenerationRefs(record.findings),
    };
  }
  if (record.kind === "focusedRecheck") {
    return {
      kind: "focusedRecheck",
      reviewWorkItemId: coordinate(record.reviewWorkItemId, "reviewWorkItemId"),
      fixWorkItemId: coordinate(record.fixWorkItemId, "fixWorkItemId"),
      findings: findingGenerationRefs(record.findings),
    };
  }
  throw new TaskReviewInvariantError("reviewTask kind is invalid");
}

/** Parse the submitted report, requiring observable fix evidence and both evidence and checks for resolved findings. */
export function parseReviewTaskReport(value: unknown): ReviewTaskReport {
  const record = object(value, "reviewReport");
  exactKeysByKind(record, {
    consolidatedReview: ["kind", "findings"],
    findingFix: ["kind", "fixes"],
    focusedRecheck: record.newFindings === undefined
      ? ["kind", "dispositions"]
      : ["kind", "dispositions", "newFindings"],
  });
  if (record.kind === "consolidatedReview") {
    return {
      kind: "consolidatedReview",
      findings: boundedArray(record.findings, 128, "findings")
        .map(parseFindingRecord),
    };
  }
  if (record.kind === "findingFix") {
    const fixes = boundedArray(record.fixes, 128, "fixes").map((value) => {
      const fix = object(value, "fix");
      exactKeys(fix, [
        "findingId",
        "expectedGeneration",
        "affectedVersions",
        "evidenceRefs",
        "checkRefs",
        "diffRefs",
        "artifactRefs",
      ], "fix");
      const result: ReviewFindingFixInput = {
        findingId: coordinate(fix.findingId, "findingId"),
        expectedGeneration: positiveInteger(
          fix.expectedGeneration,
          "expectedGeneration",
        ),
        affectedVersions: coordinates(fix.affectedVersions, 64, true),
        evidenceRefs: coordinates(fix.evidenceRefs, 64),
        checkRefs: coordinates(fix.checkRefs, 64),
        diffRefs: coordinates(fix.diffRefs, 64),
        artifactRefs: coordinates(fix.artifactRefs, 64),
      };
      if (
        result.evidenceRefs.length === 0 &&
        result.diffRefs.length === 0 &&
        result.artifactRefs.length === 0
      ) {
        throw new TaskReviewInvariantError("finding fix has no observable evidence");
      }
      return result;
    });
    requireUnique(fixes.map(({ findingId }) => findingId), "fix findingId");
    return { kind: "findingFix", fixes };
  }
  if (record.kind === "focusedRecheck") {
    const dispositions = boundedArray(
      record.dispositions,
      128,
      "dispositions",
    ).map((value) => {
      const disposition = object(value, "disposition");
      exactKeys(disposition, [
        "findingId",
        "expectedGeneration",
        "disposition",
        "evidenceRefs",
        "checkRefs",
        "reasonRef",
      ], "disposition");
      if (![
        "resolved",
        "partiallyResolved",
        "rejected",
        "stillOpen",
      ].includes(String(disposition.disposition))) {
        throw new TaskReviewInvariantError("finding disposition is invalid");
      }
      const result: ReviewFindingDispositionInput = {
        findingId: coordinate(disposition.findingId, "findingId"),
        expectedGeneration: positiveInteger(
          disposition.expectedGeneration,
          "expectedGeneration",
        ),
        disposition: disposition.disposition as ReviewFindingDispositionInput["disposition"],
        evidenceRefs: coordinates(disposition.evidenceRefs, 64),
        checkRefs: coordinates(disposition.checkRefs, 64),
        reasonRef: coordinate(disposition.reasonRef, "reasonRef"),
      };
      if (
        result.disposition === "resolved" &&
        (result.evidenceRefs.length === 0 || result.checkRefs.length === 0)
      ) {
        throw new TaskReviewInvariantError(
          "resolved finding requires evidence and checks",
        );
      }
      return result;
    });
    requireUnique(
      dispositions.map(({ findingId }) => findingId),
      "disposition findingId",
    );
    const newFindings = record.newFindings === undefined
      ? undefined
      : boundedArray(record.newFindings, 128, "newFindings").map((value) => {
          const finding = object(value, "newFinding");
          const allowed = [
            "findingId",
            "severity",
            "affectedObjectRefs",
            "affectedInvariantRefs",
            "requestedDisposition",
            "supportingCoordinates",
            "subjectVersion",
            "reason",
          ];
          exactKeys(finding, allowed, "newFinding");
          if (![
            "fixIntroduced",
            "affectedInvariant",
            "independentlyMaterial",
          ].includes(String(finding.reason))) {
            throw new TaskReviewInvariantError("new finding reason is invalid");
          }
          return {
            ...parseFindingRecordFields(finding),
            subjectVersion: coordinate(finding.subjectVersion, "subjectVersion"),
            reason: finding.reason as
              | "fixIntroduced"
              | "affectedInvariant"
              | "independentlyMaterial",
          };
        });
    return {
      kind: "focusedRecheck",
      dispositions,
      ...(newFindings === undefined ? {} : { newFindings }),
    };
  }
  throw new TaskReviewInvariantError("reviewReport kind is invalid");
}

/** Apply the same strict parser to an already-typed contract before admitting it to domain state. */
export function validateReviewTaskContract(value: ReviewTaskContract): void {
  parseReviewTaskContract(structuredClone(value));
}

/** Apply the wire report invariants to an already-typed submission. */
export function validateReviewTaskReport(value: ReviewTaskReport): void {
  parseReviewTaskReport(structuredClone(value));
}

/**
 * Deterministically compiles the live Jira finding projection into the exact
 * rendered digest and ADR-043 receipt binding for one authorized recipient.
 */
export function compileTaskReviewDigests(input: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly recipientAgentId: string;
  readonly authorizationGeneration: number;
  readonly findings: readonly ProjectReviewFinding[];
  readonly digest: (preimage: string) => string;
}): readonly CompiledTaskReviewDigest[] {
  if (!Number.isSafeInteger(input.authorizationGeneration) ||
    input.authorizationGeneration < 1) {
    throw new TaskReviewInvariantError("review authorization generation is invalid");
  }
  // Each source review gets a complete digest; distinct subject/version scopes may not be combined.
  const groups = new Map<string, ProjectReviewFinding[]>();
  for (const finding of input.findings) {
    const current = groups.get(finding.sourceReviewWorkItemId) ?? [];
    groups.set(finding.sourceReviewWorkItemId, [...current, structuredClone(finding)]);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([sourceId, sourceFindings]) => {
      const ordered = [...sourceFindings].sort((left, right) =>
        left.findingId.localeCompare(right.findingId, "en")
      );
      const subject = ordered[0]!;
      if (ordered.some((finding) =>
        finding.subjectWorkItemId !== subject.subjectWorkItemId ||
        finding.subjectVersion !== subject.subjectVersion ||
        finding.fullArtifactRoute !== subject.fullArtifactRoute
      )) {
        throw new TaskReviewInvariantError("review digest source scope is inconsistent");
      }
      const sourceGeneration = Math.max(...ordered.map(({ generation }) => generation));
      const findingsCanonical = canonicalReview(ordered);
      const coveredAuthorizedSourceHash = input.digest(findingsCanonical);
      const evidenceRefCount = ordered.reduce((total, finding) =>
        total + (finding.fix?.evidenceRefs.length ?? 0) +
          (finding.disposition?.evidenceRefs.length ?? 0), 0);
      const budget = {
        maxItems: ordered.length,
        maxTokens: Math.max(1, findingsCanonical.length),
        maxTextCharacters: Math.max(1, findingsCanonical.length),
        maxEvidenceRefs: Math.max(1, evidenceRefCount),
      };
      const includedCoverage = [{ firstSequence: 1, lastSequence: ordered.length }];
      const unsigned = {
        schemaVersion: TASK_REVIEW_DIGEST_SCHEMA_VERSION,
        policyVersion: TASK_REVIEW_POLICY_VERSION,
        compilerVersion: TASK_REVIEW_COMPILER_VERSION,
        tenantId: input.tenantId,
        projectId: input.projectId,
        authorizedRecipientClass: `assigned-agent:${input.recipientAgentId}`,
        authorizationGeneration: input.authorizationGeneration,
        sourceId,
        sourceGeneration,
        subject: {
          id: subject.subjectWorkItemId,
          type: "workItem" as const,
          version: subject.subjectVersion,
        },
        kind: "review" as const,
        decision: "consolidatedReview" as const,
        currentDisposition: ordered.some(({ lifecycle }) =>
            !["resolved", "rejected"].includes(lifecycle)
          )
          ? "materialFindingsOpen" as const
          : "materialFindingsDisposed" as const,
        findings: ordered,
        fullArtifactRoute: subject.fullArtifactRoute,
        fullArtifactAccess: "available" as const,
        includedCoverage,
        omittedCoverage: [] as const,
        coveredAuthorizedSourceHash,
        budget,
      };
      const canonicalDigestHash = input.digest(canonicalReview(unsigned));
      const digestId = input.digest(canonicalReview([
        "orchestra-task-review-digest-v1",
        sourceId,
        sourceGeneration,
        input.recipientAgentId,
        input.authorizationGeneration,
        canonicalDigestHash,
      ]));
      const digest = { digestId, ...unsigned, canonicalDigestHash };
      const placement = "task.reviewDigests" as const;
      const declaration = {
        contextForm: "digest" as const,
        digestId,
        canonicalDigestHash,
        coveredAuthorizedSourceHash,
        fullArtifactRoute: subject.fullArtifactRoute,
        placement,
      };
      const delivery = { declaration, digest };
      const content = canonicalReview(delivery);
      const contentHash = input.digest(content);
      return {
        delivery,
        content,
        contentHash,
        binding: {
          contextForm: "digest",
          digestId,
          schemaVersion: TASK_REVIEW_DIGEST_SCHEMA_VERSION,
          policyVersion: TASK_REVIEW_POLICY_VERSION,
          sourceGeneration,
          compilerVersion: TASK_REVIEW_COMPILER_VERSION,
          canonicalDigestHash,
          renderedDigestHash: contentHash,
          coveredAuthorizedSourceHash,
          subjectVersion: subject.subjectVersion,
          authorizationGeneration: input.authorizationGeneration,
          includedFindingGenerations: ordered.map(({ findingId, generation }) => ({
            findingId,
            generation,
          })),
          includedCoverage,
          omittedCoverage: [],
          budget,
          fullArtifactRoute: subject.fullArtifactRoute,
          placement,
        },
      } satisfies CompiledTaskReviewDigest;
    });
}

/**
 * Replays immutable Task contracts/submissions into current finding states.
 * The compiler performs no assignment or review decision; a gap or conflict
 * in the exact authored generations fails closed.
 */
export function projectTaskReviewFindings(
  states: readonly WorkItemState[],
): readonly ProjectReviewFinding[] {
  // Seed initial findings before collecting fixes and rechecks, so input Task order is not replay order.
  const findings = new Map<string, ProjectReviewFinding>();
  const byId = new Map(states.map((state) => [state.id, state]));
  for (const state of states) {
    const contract = state.executionContract?.reviewTask;
    for (const submission of state.submissions) {
      const report = submission.reviewReport;
      if (contract?.kind !== "consolidatedReview" || report?.kind !== contract.kind) {
        continue;
      }
      for (const finding of report.findings) {
        addFinding(findings, {
          findingId: finding.findingId,
          generation: 1,
          lifecycle: "open",
          sourceReviewWorkItemId: state.id,
          subjectWorkItemId: contract.subjectWorkItemId,
          subjectVersion: String(contract.subjectVersion),
          severity: finding.severity,
          material: true,
          affectedObjectRefs: [...finding.affectedObjectRefs],
          affectedInvariantRefs: [...finding.affectedInvariantRefs],
          requestedDisposition: finding.requestedDisposition,
          author: structuredClone(submission.submittedBy),
          supportingCoordinates: [...finding.supportingCoordinates],
          fullArtifactRoute: contract.fullArtifactRoute,
          createdAt: submission.submittedAt,
        });
      }
    }
  }

  const operations: {
    readonly expectedGeneration: number;
    readonly order: number;
    readonly findingId: string;
    readonly apply: (current: ProjectReviewFinding) => ProjectReviewFinding;
  }[] = [];
  for (const state of states) {
    const contract = state.executionContract?.reviewTask;
    for (const submission of state.submissions) {
      const report = submission.reviewReport;
      if (contract?.kind === "findingFix" && report?.kind === contract.kind) {
        for (const fix of report.fixes) {
          operations.push({
            findingId: fix.findingId,
            expectedGeneration: fix.expectedGeneration,
            order: 1,
            apply: (current) => {
              if (["resolved"].includes(current.lifecycle)) {
                throw new TaskReviewInvariantError("resolved finding received a fix");
              }
              // A new fix invalidates the prior recheck and disposition; the finding retains its original scope.
              const { recheck: _recheck, disposition: _disposition, ...base } = current;
              return {
                ...base,
                generation: current.generation + 1,
                lifecycle: "fixProposed",
                fix: {
                  workItemId: state.id,
                  proposedBy: structuredClone(submission.submittedBy),
                  affectedVersions: [...fix.affectedVersions],
                  evidenceRefs: [...fix.evidenceRefs],
                  checkRefs: [...fix.checkRefs],
                  diffRefs: [...fix.diffRefs],
                  artifactRefs: [...fix.artifactRefs],
                  proposedAt: submission.submittedAt,
                },
              };
            },
          });
        }
      }
      if (contract?.kind === "focusedRecheck" && report?.kind === contract.kind) {
        for (const disposition of report.dispositions) {
          operations.push({
            findingId: disposition.findingId,
            expectedGeneration: disposition.expectedGeneration,
            order: 3,
            apply: (current) => {
              if (current.lifecycle !== "recheckRequested" || current.recheck === undefined) {
                throw new TaskReviewInvariantError(
                  "finding disposition has no focused recheck",
                );
              }
              if (current.fix?.proposedBy.id === submission.submittedBy.id) {
                throw new TaskReviewInvariantError(
                  "fix contributor cannot dispose its own finding",
                );
              }
              return {
                ...current,
                generation: current.generation + 1,
                lifecycle: disposition.disposition,
                disposition: {
                  kind: disposition.disposition,
                  reviewer: structuredClone(submission.submittedBy),
                  evidenceRefs: [...disposition.evidenceRefs],
                  checkRefs: [...disposition.checkRefs],
                  reasonRef: disposition.reasonRef,
                  recordedAt: submission.submittedAt,
                },
              };
            },
          });
        }
        for (const finding of report.newFindings ?? []) {
          const source = contract.findings
            .map(({ findingId }) => findings.get(findingId))
            .find((candidate) => candidate !== undefined);
          if (source === undefined) {
            throw new TaskReviewInvariantError("new finding has no recheck subject");
          }
          addFinding(findings, {
            findingId: finding.findingId,
            generation: 1,
            lifecycle: "open",
            sourceReviewWorkItemId: state.id,
            subjectWorkItemId: source.subjectWorkItemId,
            subjectVersion: finding.subjectVersion,
            severity: finding.severity,
            material: true,
            affectedObjectRefs: [...finding.affectedObjectRefs],
            affectedInvariantRefs: [...finding.affectedInvariantRefs],
            requestedDisposition: finding.requestedDisposition,
            author: structuredClone(submission.submittedBy),
            supportingCoordinates: [...finding.supportingCoordinates],
            fullArtifactRoute: source.fullArtifactRoute,
            createdAt: submission.submittedAt,
          });
        }
      }
    }
    if (contract?.kind === "focusedRecheck") {
      const reviewerId = state.assignments.findLast(({ active }) => active)?.owner.id;
      if (reviewerId === undefined) continue;
      for (const reference of contract.findings) {
        operations.push({
          findingId: reference.findingId,
          expectedGeneration: reference.expectedGeneration,
          order: 2,
          apply: (current) => {
            if (current.lifecycle !== "fixProposed" || current.fix === undefined) {
              throw new TaskReviewInvariantError("focused recheck has no current fix");
            }
            if (current.fix.workItemId !== contract.fixWorkItemId) {
              throw new TaskReviewInvariantError("focused recheck fix source differs");
            }
            const subject = byId.get(current.subjectWorkItemId);
            const invalidatedCheckRefs = subject?.invalidations
              .map(({ checkKey }) => checkKey)
              .filter((key, index, values) => values.indexOf(key) === index)
              .sort() ?? [];
            const { disposition: _disposition, ...base } = current;
            return {
              ...base,
              generation: current.generation + 1,
              lifecycle: "recheckRequested",
              recheck: {
                workItemId: state.id,
                reviewerId,
                subjectVersion: current.fix.affectedVersions.at(-1)!,
                affectedObjectRefs: [...current.affectedObjectRefs],
                affectedInvariantRefs: [...current.affectedInvariantRefs],
                diffRefs: [...current.fix.diffRefs],
                invalidatedCheckRefs,
              },
            };
          },
        });
      }
    }
  }
  // Replay by expected generation, then fix, recheck request and disposition; any gap or duplicate fails closed.
  operations.sort((left, right) =>
    left.expectedGeneration - right.expectedGeneration ||
    left.order - right.order ||
    left.findingId.localeCompare(right.findingId, "en")
  );
  for (const operation of operations) {
    const current = findings.get(operation.findingId);
    if (current === undefined) {
      throw new TaskReviewInvariantError("review operation finding is missing");
    }
    if (current.generation !== operation.expectedGeneration) {
      throw new TaskReviewInvariantError("review finding generation conflict");
    }
    findings.set(operation.findingId, operation.apply(current));
  }
  return [...findings.values()].sort((left, right) =>
    severityRank(left.severity) - severityRank(right.severity) ||
    left.findingId.localeCompare(right.findingId, "en")
  );
}

/** Insert a new finding identity exactly once across the projected review history. */
function addFinding(
  findings: Map<string, ProjectReviewFinding>,
  finding: ProjectReviewFinding,
): void {
  if (findings.has(finding.findingId)) {
    throw new TaskReviewInvariantError("review finding ID already exists");
  }
  findings.set(finding.findingId, finding);
}

/** Normalize JSON values before canonical serialization so digest preimages exclude undefined fields. */
function canonicalReview(value: unknown): string {
  return canonicalize(JSON.parse(JSON.stringify(value)) as CanonicalValue);
}

/** Require the exact initial-finding fields before validating their values. */
function parseFindingRecord(value: unknown): ReviewFindingRecordInput {
  const finding = object(value, "finding");
  exactKeys(finding, [
    "findingId",
    "severity",
    "affectedObjectRefs",
    "affectedInvariantRefs",
    "requestedDisposition",
    "supportingCoordinates",
  ], "finding");
  return parseFindingRecordFields(finding);
}

/** Validate severity, affected objects/invariants and supporting evidence shared by initial and recheck findings. */
function parseFindingRecordFields(
  finding: Record<string, unknown>,
): ReviewFindingRecordInput {
  if (!(["P0", "P1", "P2", "P3"] as const).includes(
    finding.severity as ReviewFindingSeverity,
  )) {
    throw new TaskReviewInvariantError("finding severity is invalid");
  }
  return {
    findingId: coordinate(finding.findingId, "findingId"),
    severity: finding.severity as ReviewFindingSeverity,
    affectedObjectRefs: coordinates(finding.affectedObjectRefs, 128, true),
    affectedInvariantRefs: coordinates(finding.affectedInvariantRefs, 128, true),
    requestedDisposition: text(finding.requestedDisposition, 1_024, "requestedDisposition"),
    supportingCoordinates: coordinates(finding.supportingCoordinates, 128, true),
  };
}

/** Require a nonempty bounded set of unique finding identities with positive expected generations. */
function findingGenerationRefs(value: unknown): ReviewFindingGenerationRef[] {
  const refs = boundedArray(value, 128, "findings", true).map((entry) => {
    const reference = object(entry, "finding reference");
    exactKeys(reference, ["findingId", "expectedGeneration"], "finding reference");
    return {
      findingId: coordinate(reference.findingId, "findingId"),
      expectedGeneration: positiveInteger(
        reference.expectedGeneration,
        "expectedGeneration",
      ),
    };
  });
  requireUnique(refs.map(({ findingId }) => findingId), "finding reference");
  return refs;
}

/** Reject null, arrays and primitives before inspecting report fields. */
function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TaskReviewInvariantError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Select the allowed field set from the declared review kind and reject unsupported variants. */
function exactKeysByKind(
  value: Record<string, unknown>,
  keys: Readonly<Record<string, readonly string[]>>,
): void {
  const expected = keys[String(value.kind)];
  if (expected === undefined) {
    throw new TaskReviewInvariantError("review kind is invalid");
  }
  exactKeys(value, expected, "review value");
}

/** Reject missing or extra fields rather than silently accepting an expanded review contract. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  name: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw new TaskReviewInvariantError(`${name} fields are invalid`);
  }
}

/** Bound report collection sizes and enforce nonemptiness where the contract requires it. */
function boundedArray(
  value: unknown,
  maximum: number,
  name: string,
  requireOne = false,
): unknown[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    (requireOne && value.length === 0)
  ) {
    throw new TaskReviewInvariantError(`${name} is invalid`);
  }
  return value;
}

/** Validate and deduplicate-check a bounded list of exact evidence or source coordinates. */
function coordinates(
  value: unknown,
  maximum: number,
  requireOne = false,
): string[] {
  const result = boundedArray(value, maximum, "coordinates", requireOne)
    .map((entry) => coordinate(entry, "coordinate"));
  requireUnique(result, "coordinates");
  return result;
}

/** Preserve a bounded nonempty coordinate while rejecting NUL and line breaks. */
function coordinate(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1_024 ||
    /[\u0000\r\n]/u.test(value)
  ) {
    throw new TaskReviewInvariantError(`${name} is invalid`);
  }
  return value;
}

/** Validate substantive bounded report prose without trimming the submitted value. */
function text(value: unknown, maximum: number, name: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum ||
    value.includes("\0")
  ) {
    throw new TaskReviewInvariantError(`${name} is invalid`);
  }
  return value;
}

/** Require a positive safe-integer version or finding generation. */
function positiveInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new TaskReviewInvariantError(`${name} is invalid`);
  }
  return Number(value);
}

/** Reject repeated finding identities or evidence coordinates within one declared list. */
function requireUnique(values: readonly string[], name: string): void {
  if (new Set(values).size !== values.length) {
    throw new TaskReviewInvariantError(`${name} must be unique`);
  }
}

/** Order findings from P0 through P3 before the stable identity tiebreaker. */
function severityRank(value: ReviewFindingSeverity): number {
  return ({ P0: 0, P1: 1, P2: 2, P3: 3 })[value];
}
