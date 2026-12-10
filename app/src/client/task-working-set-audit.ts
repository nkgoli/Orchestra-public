/** Read checkpoint and rehydration lineage for human inspection. Strictly parse the service response and project counts and coordinates rather than agent-authored checkpoint content. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type {
  TaskWorkingSetAuditView,
  TaskWorkingSetCheckpointAuditView,
  TaskWorkingSetRehydrationAuditView,
  TaskWorkingSetTransitionAuditView,
} from "../core/task-working-set-audit.js";
import { serviceRequestFailure } from "./service-request-error.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const SHA256 = /^(?:sha256:)?[a-f0-9]{64}$/iu;
const MEMBER_KINDS = new Set([
  "workUnit",
  "observation",
  "verification",
  "unresolvedItem",
]);
const MEMBER_STANDINGS = new Set([
  "current",
  "stale",
  "contradicted",
  "superseded",
  "unavailable",
]);

/** Authenticated, read-only client for the human ADR-115 lineage surface. */
export class TaskWorkingSetAuditClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation for read-only lineage queries. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Fetch this exact Task audit, treating absence separately from refusal and propagating caller cancellation. */
  async load(
    projectId: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<TaskWorkingSetAuditView | null> {
    identifier(projectId);
    identifier(taskId);

    const segment = (value: string) => encodeURIComponent(value);
    const response = await this.#fetch(
      new URL(
        `/projects/${segment(projectId)}/tasks/${segment(taskId)}/working-set-audit?limit=256`,
        this.#base,
      ),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Orchestra-Session": this.#session,
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw serviceRequestFailure(
        response,
        "COCKPIT_WORKING_SET_AUDIT_REFUSED",
      );
    }
    return parseAudit(await response.json(), taskId);
  }
}

/** Require the requested Task and contiguous retained checkpoint lineage before constructing the audit view. */
function parseAudit(
  value: unknown,
  expectedTaskId: string,
): TaskWorkingSetAuditView {
  const audit = record(value);
  exactKeys(audit, [
    "taskId",
    "latestSequence",
    "truncatedBeforeSequence",
    "entries",
    "rehydrations",
    "taskTransitions",
  ]);
  const taskId = identifier(audit["taskId"]);
  if (taskId !== expectedTaskId) invalid();
  const checkpoints = boundedArray(audit["entries"], 1_000).map(checkpoint);
  const rehydrations = boundedArray(audit["rehydrations"], 4_096).map((entry) =>
    rehydration(entry, taskId),
  );
  const transitions = boundedArray(audit["taskTransitions"], 4_096).map(
    transition,
  );
  const latestSequence = nonNegativeInteger(audit["latestSequence"]);
  if (latestSequence !== (checkpoints.at(-1)?.sequence ?? 0)) invalid();
  for (let index = 1; index < checkpoints.length; index += 1) {
    const previous = checkpoints[index - 1]!;
    const current = checkpoints[index]!;
    if (
      current.sequence !== previous.sequence + 1 ||
      current.predecessorCheckpointId !== previous.checkpointId
    )
      invalid();
  }
  const truncatedBeforeSequence =
    audit["truncatedBeforeSequence"] === null
      ? null
      : positiveInteger(audit["truncatedBeforeSequence"]);
  if (
    (truncatedBeforeSequence === null && checkpoints[0]?.sequence !== 1) ||
    (truncatedBeforeSequence !== null &&
      checkpoints[0]?.sequence !== truncatedBeforeSequence)
  )
    invalid();
  return {
    taskId,
    latestSequence,
    truncatedBeforeSequence,
    checkpoints,
    rehydrations,
    transitions,
  };
}

/** Validate checkpoint custody, retention and integrity metadata, reducing semantic collections to counts. */
function checkpoint(value: unknown): TaskWorkingSetCheckpointAuditView {
  const entry = record(value);
  exactKeys(entry, [
    "sequence",
    "checkpointId",
    "predecessorCheckpointId",
    "checkpointManifestSha256",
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
    "createdAtUnixMs",
    "retentionExpiresAtUnixMs",
    "subjectRevisions",
    "sourceCoverage",
    "unresolvedItems",
    "changedResources",
    "integrity",
  ]);
  const sourceCoverage = compactionCoverage(entry["sourceCoverage"]);
  const unresolvedItems = boundedArray(entry["unresolvedItems"], 256).map(
    unresolvedItem,
  );
  const changedResources = boundedArray(entry["changedResources"], 256);
  for (const candidate of changedResources) {
    const changed = record(candidate);
    exactKeys(changed, ["disposition", "resource"]);
    oneOf(changed["disposition"], ["produced", "changed"]);
    reference(changed["resource"]);
  }
  const integrity = checkpointIntegrity(entry["integrity"]);
  const sequence = positiveInteger(entry["sequence"]);
  const checkpointId = coordinate(entry["checkpointId"]);
  const predecessorCheckpointId = nullableCoordinate(
    entry["predecessorCheckpointId"],
  );
  if ((sequence === 1) !== (predecessorCheckpointId === null)) invalid();
  positiveInteger(entry["attemptVersion"]);
  coordinate(entry["leaseId"]);
  coordinate(entry["runtimeProfileVersion"]);
  coordinate(entry["modelProfileVersion"]);
  sha256(entry["contextReceiptHash"]);
  const createdAtUnixMs = nonNegativeInteger(entry["createdAtUnixMs"]);
  const retentionExpiresAtUnixMs = positiveInteger(
    entry["retentionExpiresAtUnixMs"],
  );
  if (retentionExpiresAtUnixMs <= createdAtUnixMs) invalid();
  return {
    sequence,
    checkpointId,
    predecessorCheckpointId,
    checkpointManifestSha256: sha256(entry["checkpointManifestSha256"]),
    coveredSourceHash: sourceCoverage.coveredSourceHash,
    sourceFromSequence: sourceCoverage.fromSequence,
    sourceThroughSequence: sourceCoverage.throughSequence,
    taskVersion: positiveInteger(entry["taskVersion"]),
    attemptId: coordinate(entry["attemptId"]),
    assignmentGeneration: positiveInteger(entry["assignmentGeneration"]),
    leaseGeneration: positiveInteger(entry["leaseGeneration"]),
    fence: positiveInteger(entry["fence"]),
    logicalAgentId: coordinate(entry["logicalAgentId"]),
    runtimeProfileId: coordinate(entry["runtimeProfileId"]),
    modelProfileId: coordinate(entry["modelProfileId"]),
    contextReceiptId: coordinate(entry["contextReceiptId"]),
    createdAtUnixMs,
    retentionExpiresAtUnixMs,
    subjectRevisionCount: references(entry["subjectRevisions"]).length,
    unresolvedItemCount: unresolvedItems.length,
    unknownSideEffectCount: unresolvedItems.filter(
      ({ kind }) => kind === "unknownSideEffect",
    ).length,
    changedResourceCount: changedResources.length,
    integrityMethod: integrity.method,
    integrityAlgorithm: integrity.algorithm,
  };
}

/** Validate a Task-bound rehydration receipt and derive stale-member and changed-authority counts only when detailed deltas are present. */
function rehydration(
  value: unknown,
  expectedTaskId: string,
): TaskWorkingSetRehydrationAuditView {
  const entry = record(value);
  exactKeys(entry, [
    "eventId",
    "projectFeedPosition",
    "receiptId",
    "receiptHash",
    "taskId",
    "taskVersion",
    "logicalAgentId",
    "attemptId",
    "destination",
    "createdAt",
    "checkpointId",
    "checkpointSequence",
    "checkpointManifestSha256",
    "coveredSourceHash",
    "workingSetCompilerVersion",
    "authorizationGeneration",
    "resourceVersions",
    "invalidationDetailAvailable",
    "authorityDelta",
    "memberDeltas",
    "changedResourceWarnings",
    "integrity",
  ]);
  coordinate(entry["eventId"]);
  boundedText(entry["projectFeedPosition"]);
  if (identifier(entry["taskId"]) !== expectedTaskId) invalid();
  sha256(entry["receiptHash"]);
  sha256(entry["checkpointManifestSha256"]);
  sha256(entry["coveredSourceHash"]);
  coordinate(entry["workingSetCompilerVersion"]);
  references(entry["resourceVersions"]);
  const invalidationDetailAvailable = boolean(
    entry["invalidationDetailAvailable"],
  );
  const authorityDelta =
    entry["authorityDelta"] === null
      ? null
      : rehydrationAuthority(entry["authorityDelta"]);
  const memberDeltas =
    entry["memberDeltas"] === null
      ? null
      : boundedArray(entry["memberDeltas"], 1_024).map(memberDelta);
  const warnings =
    entry["changedResourceWarnings"] === null
      ? null
      : boundedArray(entry["changedResourceWarnings"], 1_024).map(
          changedWarning,
        );
  if (
    invalidationDetailAvailable !==
    (authorityDelta !== null && memberDeltas !== null && warnings !== null)
  )
    invalid();
  const integrity = record(entry["integrity"]);
  exactKeys(integrity, ["algorithm", "issuer", "keyId", "signature"]);
  if (integrity["algorithm"] !== "Ed25519") invalid();
  boundedText(integrity["issuer"]);
  boundedText(integrity["keyId"]);
  boundedText(integrity["signature"]);
  return {
    eventId: coordinate(entry["eventId"]),
    receiptId: coordinate(entry["receiptId"]),
    receiptHash: sha256(entry["receiptHash"]),
    checkpointId: coordinate(entry["checkpointId"]),
    checkpointSequence: positiveInteger(entry["checkpointSequence"]),
    checkpointManifestSha256: sha256(entry["checkpointManifestSha256"]),
    taskVersion: positiveInteger(entry["taskVersion"]),
    logicalAgentId: coordinate(entry["logicalAgentId"]),
    attemptId: coordinate(entry["attemptId"]),
    destination: boundedText(entry["destination"]),
    createdAt: isoDate(entry["createdAt"]),
    authorizationGeneration: positiveInteger(entry["authorizationGeneration"]),
    invalidationDetailAvailable,
    changedAuthorityCount:
      authorityDelta === null
        ? null
        : Object.values(authorityDelta).filter((changed) => changed).length,
    staleMemberCount:
      memberDeltas === null
        ? null
        : memberDeltas.filter(({ standing }) => standing !== "current").length,
    changedResourceWarningCount: warnings?.length ?? null,
    integrityAlgorithm: "Ed25519",
  };
}

/** Project a lifecycle transition with actor, owner and submission coordinates for the lineage timeline. */
function transition(value: unknown): TaskWorkingSetTransitionAuditView {
  const entry = record(value);
  exactKeys(entry, [
    "eventId",
    "taskVersion",
    "action",
    "lifecycle",
    "occurredAt",
    "actor",
    "assignmentGeneration",
    "owner",
    "submission",
  ]);
  const actor = actorRef(entry["actor"]);
  const owner = entry["owner"] === null ? null : actorRef(entry["owner"]);
  const submission =
    entry["submission"] === null ? null : submissionAudit(entry["submission"]);
  return {
    eventId: coordinate(entry["eventId"]),
    taskVersion: positiveInteger(entry["taskVersion"]),
    action: boundedText(entry["action"]),
    lifecycle: boundedText(entry["lifecycle"]),
    occurredAt: isoDate(entry["occurredAt"]),
    actorKind: actor.kind,
    actorId: actor.id,
    assignmentGeneration: nonNegativeInteger(entry["assignmentGeneration"]),
    ownerId: owner?.id ?? null,
    submissionId: submission?.submissionId ?? null,
  };
}

/** Check the covered source interval and its digest without loading any of the referenced source bodies. */
function compactionCoverage(value: unknown): {
  readonly fromSequence: number;
  readonly throughSequence: number;
  readonly coveredSourceHash: string;
} {
  const coverage = record(value);
  exactKeys(coverage, [
    "sourceKind",
    "fromSequence",
    "throughSequence",
    "coveredSourceHash",
    "sources",
  ]);
  boundedText(coverage["sourceKind"]);
  const fromSequence = nonNegativeInteger(coverage["fromSequence"]);
  const throughSequence = nonNegativeInteger(coverage["throughSequence"]);
  if (throughSequence < fromSequence) invalid();
  references(coverage["sources"]);
  return {
    fromSequence,
    throughSequence,
    coveredSourceHash: sha256(coverage["coveredSourceHash"]),
  };
}

/** Validate an unresolved-item record and retain its kind for aggregate uncertainty counts. */
function unresolvedItem(value: unknown): { readonly kind: string } {
  const item = record(value);
  exactKeys(item, ["unresolvedItemId", "kind", "subjects", "evidence"]);
  coordinate(item["unresolvedItemId"]);
  const kind = oneOf(item["kind"], [
    "question",
    "blocker",
    "uncertainty",
    "unknownSideEffect",
  ]);
  references(item["subjects"]);
  references(item["evidence"]);
  return { kind };
}

/** Validate the declared signature or installation-authenticated proof shape; cryptographic verification belongs to the service. */
function checkpointIntegrity(value: unknown): {
  readonly method: "signature" | "installationAuthenticated";
  readonly algorithm: "Ed25519" | "installationAuthenticated";
} {
  const integrity = record(value);
  if (integrity["method"] === "signature") {
    exactKeys(integrity, [
      "method",
      "algorithm",
      "issuer",
      "keyId",
      "signature",
    ]);
    if (integrity["algorithm"] !== "Ed25519") invalid();
    boundedText(integrity["issuer"]);
    boundedText(integrity["keyId"]);
    boundedText(integrity["signature"]);
    return { method: "signature", algorithm: "Ed25519" };
  }
  exactKeys(integrity, [
    "method",
    "installationId",
    "authenticatorRef",
    "proof",
  ]);
  if (integrity["method"] !== "installationAuthenticated") invalid();
  boundedText(integrity["installationId"]);
  boundedText(integrity["authenticatorRef"]);
  boundedText(integrity["proof"]);
  return {
    method: "installationAuthenticated",
    algorithm: "installationAuthenticated",
  };
}

/** Validate checkpoint identity and extract the explicit authority-change flags from a rehydration delta. */
function rehydrationAuthority(value: unknown): Record<string, boolean> {
  const delta = record(value);
  exactKeys(delta, [
    "checkpointId",
    "checkpointSequence",
    "hierarchyChanged",
    "taskVersionChanged",
    "attemptChanged",
    "assignmentChanged",
    "leaseChanged",
    "fenceChanged",
    "contextReceiptChanged",
  ]);
  coordinate(delta["checkpointId"]);
  positiveInteger(delta["checkpointSequence"]);
  return Object.fromEntries(
    [
      "hierarchyChanged",
      "taskVersionChanged",
      "attemptChanged",
      "assignmentChanged",
      "leaseChanged",
      "fenceChanged",
      "contextReceiptChanged",
    ].map((key) => [key, boolean(delta[key])]),
  );
}

/** Validate member kind, standing and affected references before counting noncurrent continuity members. */
function memberDelta(value: unknown): { readonly standing: string } {
  const delta = record(value);
  exactKeys(delta, ["memberKind", "memberId", "standing", "affectedResources"]);
  if (!MEMBER_KINDS.has(String(delta["memberKind"]))) invalid();
  coordinate(delta["memberId"]);
  const standing = String(delta["standing"]);
  if (!MEMBER_STANDINGS.has(standing)) invalid();
  references(delta["affectedResources"]);
  return { standing };
}

/** Validate one stale or unavailable resource warning while discarding its content from the UI summary. */
function changedWarning(value: unknown): true {
  const warning = record(value);
  exactKeys(warning, ["reference", "currentRevision", "standing"]);
  reference(warning["reference"]);
  if (warning["currentRevision"] !== null)
    boundedText(warning["currentRevision"]);
  oneOf(warning["standing"], ["stale", "unavailable"]);
  return true;
}

/** Validate submission provenance and evidence counts, retaining only the submission identity for this view. */
function submissionAudit(value: unknown): { readonly submissionId: string } {
  const submission = record(value);
  exactKeys(submission, [
    "submissionId",
    "submittedBy",
    "submittedAt",
    "artifactRefCount",
    "checkRefCount",
    "evidenceRefCount",
  ]);
  actorRef(submission["submittedBy"]);
  isoDate(submission["submittedAt"]);
  nonNegativeInteger(submission["artifactRefCount"]);
  nonNegativeInteger(submission["checkRefCount"]);
  nonNegativeInteger(submission["evidenceRefCount"]);
  return { submissionId: coordinate(submission["submissionId"]) };
}

/** Parse actor identity and any optional attempt or executor coordinates, rejecting unexpected fields. */
function actorRef(value: unknown): {
  readonly kind: string;
  readonly id: string;
} {
  const actor = record(value);
  const expected = ["kind", "id"];
  if (actor["agentAttemptId"] !== undefined) expected.push("agentAttemptId");
  if (actor["executorId"] !== undefined) expected.push("executorId");
  exactKeys(actor, expected);
  if (actor["agentAttemptId"] !== undefined)
    coordinate(actor["agentAttemptId"]);
  if (actor["executorId"] !== undefined) coordinate(actor["executorId"]);
  return { kind: boundedText(actor["kind"]), id: coordinate(actor["id"]) };
}

/** Validate at most 1,024 resource references without resolving their bodies. */
function references(value: unknown): readonly true[] {
  return boundedArray(value, 1_024).map(reference);
}

/** Require a revision-bound project and Task reference in the closed audit wire shape. */
function reference(value: unknown): true {
  const candidate = record(value);
  exactKeys(candidate, [
    "referenceKind",
    "referenceId",
    "revision",
    "projectId",
    "taskId",
  ]);
  boundedText(candidate["referenceKind"]);
  boundedText(candidate["referenceId"]);
  boundedText(candidate["revision"]);
  identifier(candidate["projectId"]);
  identifier(candidate["taskId"]);
  return true;
}

/** Reject null, arrays and primitives before inspecting an audit object. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalid();
  return value as Record<string, unknown>;
}

/** Reject both omitted and extra fields at this closed audit boundary. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  )
    invalid();
}

/** Require an array within the collection-specific audit limit. */
function boundedArray(value: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  return value;
}

/** Restrict route identities to the bounded project and Task identifier grammar. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) invalid();
  return value;
}

/** Preserve explicit absence of a predecessor; otherwise validate its bounded coordinate. */
function nullableCoordinate(value: unknown): string | null {
  return value === null ? null : coordinate(value);
}

/** Accept opaque lineage coordinates as bounded text rather than assuming the route identifier grammar. */
function coordinate(value: unknown): string {
  return boundedText(value);
}

/** Reject empty, oversized or control-character-bearing audit text. */
function boundedText(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 1_024 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    invalid();
  return value;
}

/** Validate a SHA-256 representation, optionally prefixed, and normalize its letter case. */
function sha256(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) invalid();
  return value.toLowerCase();
}

/** Require a safely representable count or sequence with no negative values. */
function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
  return value as number;
}

/** Require a nonzero version, sequence or fence value. */
function positiveInteger(value: unknown): number {
  const result = nonNegativeInteger(value);
  if (result < 1) invalid();
  return result;
}

/** Require an explicit wire boolean rather than coercing an authority-change flag. */
function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalid();
  return value;
}

/** Require bounded text parseable as a timestamp; preserve the service representation. */
function isoDate(value: unknown): string {
  const date = boundedText(value);
  if (!Number.isFinite(Date.parse(date))) invalid();
  return date;
}

/** Admit only the enumerated wire values for a field. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) invalid();
  return value as T;
}

/** Report a stable parser refusal without including checkpoint or response content. */
function invalid(): never {
  throw new Error("COCKPIT_WORKING_SET_AUDIT_INVALID_RESPONSE");
}
