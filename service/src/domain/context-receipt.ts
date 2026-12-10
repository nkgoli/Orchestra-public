/** Compiles authorized context into signed manifests and receipts. Compilation prepares disclosure; the caller must persist the receipt and recheck invalidation before egress. */
import {
  canonicalize,
  type CanonicalValue,
} from "./action-hash.js";
import type { DecisionDigestContextBinding } from "./review-digest.js";
import type { TrustLevel } from "./memory-record.js";
import {
  validateTaskWorkingSetContextBinding,
  type TaskWorkingSetContextBinding,
} from "./task-working-set.js";

/** Versioned content with provenance and trust that must survive selection into a context receipt. */
export interface ContextCandidate {
  readonly tenantId: string;
  readonly projectId: string;
  readonly recordId: string;
  readonly version: number;
  readonly content: string;
  readonly contentHash: string;
  readonly provenanceRef: string;
  readonly classification: string;
  readonly epistemicState: "proposed" | "unverified" | "verified" | "disputed";
  /** Standing survives retrieval, citation, task-packet delivery, and repetition. */
  readonly trust?: TrustLevel;
  readonly freshness: string;
  /** Additive receipt discriminator; omitted by pre-P10 context producers. */
  readonly itemKind?: "turnContext" | "taskPacket" | "projectMemory";
  readonly decisionDigest?: DecisionDigestContextBinding;
}

/** Binds one compilation to an exact recipient, turn, authority versions and selection budget. */
export interface ContextQuery {
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly turnId: string;
  readonly purpose: string;
  readonly destination: string;
  readonly operation: string;
  readonly runFeedPosition: string;
  readonly assignmentVersion: number;
  readonly responsibilityVersion: number;
  readonly grantVersion: number;
  readonly membershipVersion: number;
  readonly policyVersion: string;
  readonly destinationCapabilityVersion: string;
  readonly compilerVersion: string;
  readonly rankingVersion: string;
  readonly rendererVersion: string;
  readonly tokenCounterVersion: string;
  readonly adapterVersion: string;
  readonly invalidationPosition: string;
  readonly currentInvalidationPosition: string;
  readonly maxResults: number;
  readonly maxTokens: number;
  readonly createdAt: string;
  /**
   * Present for Project Lead turns. Generic worker turns remain valid without it, while
   * ADR-053 requires every Lead receipt to bind the exact current responsibility
   * generation rather than merely the logical agent and attempt identities.
   */
  readonly projectLeadBinding?: ProjectLeadContextBinding;
  /** Present only when this compilation discloses an ADR-115 Task working set. */
  readonly workingSetBinding?: TaskWorkingSetContextBinding;
  /** Optional digest binding a content-minimized ADR-115 audit projection. */
  readonly workingSetAuditHash?: string;
}

/** Captures the Lead responsibility and grant generations used for this disclosure. */
export interface ProjectLeadContextBinding {
  readonly bindingGeneration: number;
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly responsibilityAssignmentId: string;
  readonly responsibilityGeneration: number;
  readonly grantGeneration: number;
}

/** Signs canonical preimages without exposing signing-key ownership to the compiler. */
export interface ContextSigner {
  readonly algorithm: "Ed25519";
  readonly issuer: string;
  readonly keyId: string;
  sign(preimage: string): string;
}

/** Signed manifest of selected record versions and the authorization state used to select them. */
export interface MemorySnapshot {
  readonly snapshotId: string;
  readonly manifestHash: string;
  readonly signature: string;
  readonly algorithm: "Ed25519";
  readonly issuer: string;
  readonly keyId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly runFeedPosition: string;
  readonly itemSetHash: string;
  readonly items: readonly {
    readonly recordId: string;
    readonly version: number;
    readonly contentHash: string;
    readonly provenanceRef: string;
    readonly classification: string;
    readonly epistemicState: ContextCandidate["epistemicState"];
    readonly trust?: ContextCandidate["trust"];
    readonly freshness: string;
    readonly itemKind?: ContextCandidate["itemKind"];
  }[];
  readonly authorizationVersions: {
    readonly assignment: number;
    readonly responsibility: number;
    readonly grant: number;
    readonly membership: number;
    readonly policy: string;
    readonly destinationCapability: string;
  };
}

/** Signed disclosure plan binding selected content to the exact turn and rendered payload; preparation alone does not prove delivery. */
export interface ContextReceipt {
  readonly receiptId: string;
  readonly receiptHash: string;
  readonly signature: string;
  readonly algorithm: "Ed25519";
  readonly issuer: string;
  readonly keyId: string;
  readonly snapshotId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly turnId: string;
  readonly purpose: string;
  readonly destination: string;
  readonly operation: string;
  readonly delivered: readonly {
    readonly recordId: string;
    readonly version: number;
    readonly contentHash: string;
    readonly tokenCount: number;
    readonly inclusionReason: string;
    readonly trust?: ContextCandidate["trust"];
    readonly itemKind?: ContextCandidate["itemKind"];
    readonly decisionDigest?: DecisionDigestContextBinding;
  }[];
  readonly visibleExclusions: readonly {
    readonly recordId: string;
    readonly reason: string;
  }[];
  readonly compilerVersion: string;
  readonly rankingVersion: string;
  readonly rendererVersion: string;
  readonly tokenCounterVersion: string;
  readonly adapterVersion: string;
  readonly policyVersion: string;
  readonly canonicalContextHash: string;
  readonly renderedPayloadHash: string;
  readonly invalidationPosition: string;
  readonly projectLeadBinding?: ProjectLeadContextBinding;
  readonly workingSetBinding?: TaskWorkingSetContextBinding;
  readonly workingSetAuditHash?: string;
  readonly state: "preparedNotDisclosed";
  readonly createdAt: string;
}

/** Separates the outbound payload from signed evidence and the protected audit of selection decisions. */
export interface CompiledContext {
  readonly snapshot: MemorySnapshot;
  readonly receipt: ContextReceipt;
  readonly canonicalContext: string;
  readonly renderedPayload: string;
  readonly protectedAudit: readonly {
    readonly recordId: string;
    readonly version: number;
    readonly outcome: "included" | "excluded";
    readonly reason: string;
  }[];
}

/** Rejects invalid context bindings or dispatch evidence before content can leave the service. */
export class ContextCompilationError extends Error {

  /** Preserves the validation reason while identifying context failures to callers. */
  constructor(message: string) {
    super(message);
    this.name = "ContextCompilationError";
  }
}

/** Authorizes before ranking, selects within both budgets, then signs the manifest and exact rendered-payload receipt. Persistence and dispatch remain caller responsibilities. */
export function compileContext(
  query: ContextQuery,
  candidates: readonly ContextCandidate[],
  ports: {
    readonly authorize: (
      candidate: ContextCandidate,
    ) => {
      readonly allowed: boolean;
      readonly reason: string;
      readonly mayRevealExistence: boolean;
    };
    readonly score: (candidate: ContextCandidate) => number;
    readonly countTokens: (canonicalItem: string) => number;
    readonly render: (canonicalContext: string) => string;
    readonly digest: (preimage: string) => string;
    readonly signer: ContextSigner;
  },
): CompiledContext {
  validateQuery(query);
  if (query.invalidationPosition !== query.currentInvalidationPosition) {
    throw new ContextCompilationError("invalidation cursor is not current");
  }
  const audit: CompiledContext["protectedAudit"][number][] = [];
  const visibleExclusions: ContextReceipt["visibleExclusions"][number][] = [];
  /** Keep denied record identities in the protected audit unless authorization explicitly permits revealing their existence. */
  const authorized: { candidate: ContextCandidate; reason: string }[] = [];
  for (const candidate of candidates) {
    if (
      candidate.tenantId !== query.tenantId ||
      candidate.projectId !== query.projectId
    ) {
      audit.push({
        recordId: candidate.recordId,
        version: candidate.version,
        outcome: "excluded",
        reason: "PROJECT_SCOPE",
      });
      continue;
    }
    const decision = ports.authorize(candidate);
    audit.push({
      recordId: candidate.recordId,
      version: candidate.version,
      outcome: decision.allowed ? "included" : "excluded",
      reason: decision.reason,
    });
    if (decision.allowed) {
      validateDecisionDigestCandidate(candidate, ports.digest);
      authorized.push({ candidate, reason: decision.reason });
    } else if (decision.mayRevealExistence) {
      visibleExclusions.push({
        recordId: candidate.recordId,
        reason: decision.reason,
      });
    }
  }
  const ranked = authorized
    .map((entry) => ({ ...entry, score: ports.score(entry.candidate) }))
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.candidate.recordId.localeCompare(
          right.candidate.recordId,
          "en",
        ),
    );
  const selected: {
    candidate: ContextCandidate;
    reason: string;
    canonicalItem: string;
    tokenCount: number;
  }[] = [];
  let tokens = 0;
  for (const entry of ranked) {
    if (selected.length >= query.maxResults) break;
    const canonicalItem = canonicalize({
      content: entry.candidate.content,
      epistemicState: entry.candidate.epistemicState,
      recordId: entry.candidate.recordId,
      version: entry.candidate.version,
      ...(entry.candidate.trust === undefined
        ? {}
        : { trust: entry.candidate.trust }),
      ...(entry.candidate.itemKind === undefined
        ? {}
        : { itemKind: entry.candidate.itemKind }),
    });
    const tokenCount = ports.countTokens(canonicalItem);
    if (!Number.isSafeInteger(tokenCount) || tokenCount < 0) {
      throw new ContextCompilationError("token counter returned invalid value");
    }
    if (tokens + tokenCount > query.maxTokens) continue;
    selected.push({ ...entry, canonicalItem, tokenCount });
    tokens += tokenCount;
  }
  const canonicalContext = canonicalize(
    selected.map(({ canonicalItem }) => canonicalItem),
  );
  const renderedPayload = ports.render(canonicalContext);
  const items = selected.map(({ candidate }) => ({
    recordId: candidate.recordId,
    version: candidate.version,
    contentHash: candidate.contentHash,
    provenanceRef: candidate.provenanceRef,
    classification: candidate.classification,
    epistemicState: candidate.epistemicState,
    ...(candidate.trust === undefined ? {} : { trust: candidate.trust }),
    freshness: candidate.freshness,
    ...(candidate.itemKind === undefined
      ? {}
      : { itemKind: candidate.itemKind }),
  }));
  const itemSetHash = ports.digest(canonicalize(items));
  const snapshotId = ports.digest(
    canonicalize([
      "orchestra-memory-snapshot-v1",
      query.tenantId,
      query.projectId,
      query.runFeedPosition,
      itemSetHash,
      query.compilerVersion,
      query.policyVersion,
    ]),
  );
  const unsignedSnapshot = {
    snapshotId,
    tenantId: query.tenantId,
    projectId: query.projectId,
    runFeedPosition: query.runFeedPosition,
    itemSetHash,
    items,
    authorizationVersions: {
      assignment: query.assignmentVersion,
      responsibility: query.responsibilityVersion,
      grant: query.grantVersion,
      membership: query.membershipVersion,
      policy: query.policyVersion,
      destinationCapability: query.destinationCapabilityVersion,
    },
  } as const;
  const snapshotPreimage = canonicalize(unsignedSnapshot);
  const snapshot: MemorySnapshot = {
    ...unsignedSnapshot,
    manifestHash: ports.digest(snapshotPreimage),
    algorithm: ports.signer.algorithm,
    issuer: ports.signer.issuer,
    keyId: ports.signer.keyId,
    signature: ports.signer.sign(snapshotPreimage),
  };
  const receiptId = ports.digest(
    canonicalize([
      "orchestra-context-receipt-v1",
      query.tenantId,
      query.projectId,
      query.turnId,
      snapshotId,
      ...(query.workingSetBinding === undefined
        ? []
        : [query.workingSetBinding.checkpointManifestSha256]),
      ...(query.workingSetAuditHash === undefined
        ? []
        : [query.workingSetAuditHash]),
    ]),
  );
  const unsignedReceipt = {
    receiptId,
    snapshotId,
    tenantId: query.tenantId,
    projectId: query.projectId,
    runId: query.runId,
    workItemId: query.workItemId,
    logicalAgentId: query.logicalAgentId,
    attemptId: query.attemptId,
    turnId: query.turnId,
    purpose: query.purpose,
    destination: query.destination,
    operation: query.operation,
    delivered: selected.map(({ candidate, reason, tokenCount }) => ({
      recordId: candidate.recordId,
      version: candidate.version,
      contentHash: candidate.contentHash,
      tokenCount,
      inclusionReason: reason,
      ...(candidate.trust === undefined ? {} : { trust: candidate.trust }),
      ...(candidate.itemKind === undefined
        ? {}
        : { itemKind: candidate.itemKind }),
      ...(candidate.decisionDigest === undefined
        ? {}
        : { decisionDigest: candidate.decisionDigest }),
    })),
    visibleExclusions,
    compilerVersion: query.compilerVersion,
    rankingVersion: query.rankingVersion,
    rendererVersion: query.rendererVersion,
    tokenCounterVersion: query.tokenCounterVersion,
    adapterVersion: query.adapterVersion,
    policyVersion: query.policyVersion,
    canonicalContextHash: ports.digest(canonicalContext),
    renderedPayloadHash: ports.digest(renderedPayload),
    invalidationPosition: query.invalidationPosition,
    ...(query.projectLeadBinding === undefined
      ? {}
      : { projectLeadBinding: query.projectLeadBinding }),
    ...(query.workingSetBinding === undefined
      ? {}
      : { workingSetBinding: structuredClone(query.workingSetBinding) }),
    ...(query.workingSetAuditHash === undefined
      ? {}
      : { workingSetAuditHash: query.workingSetAuditHash }),
    state: "preparedNotDisclosed" as const,
    createdAt: query.createdAt,
  };
  const receiptPreimage = canonicalize(
    JSON.parse(JSON.stringify(unsignedReceipt)) as CanonicalValue,
  );
  const receipt: ContextReceipt = {
    ...unsignedReceipt,
    receiptHash: ports.digest(receiptPreimage),
    algorithm: ports.signer.algorithm,
    issuer: ports.signer.issuer,
    keyId: ports.signer.keyId,
    signature: ports.signer.sign(receiptPreimage),
  };
  audit.sort(
    (left, right) =>
      left.recordId.localeCompare(right.recordId, "en") ||
      left.version - right.version,
  );
  return {
    snapshot,
    receipt,
    canonicalContext,
    renderedPayload,
    protectedAudit: audit,
  };
}

/** Checks that digest provenance names this candidate and hashes its actual rendered content. */
function validateDecisionDigestCandidate(
  candidate: ContextCandidate,
  digest: (preimage: string) => string,
): void {
  const binding = candidate.decisionDigest;
  if (binding === undefined) return;
  if (
    binding.contextForm !== "digest" ||
    binding.renderedDigestHash !== digest(candidate.content) ||
    candidate.contentHash !== binding.renderedDigestHash ||
    binding.digestId !== candidate.recordId ||
    binding.authorizationGeneration < 1 ||
    binding.sourceGeneration < 1 ||
    !binding.coveredAuthorizedSourceHash.trim() ||
    !binding.canonicalDigestHash.trim() ||
    !binding.fullArtifactRoute.trim() ||
    !binding.placement.trim()
  ) {
    throw new ContextCompilationError(
      "decision digest provenance does not match the context candidate",
    );
  }
}

/** Rejects egress unless the prepared receipt is committed, the payload matches and its invalidation position is still current. */
export function admitContextDispatch(input: {
  readonly receipt: ContextReceipt;
  readonly receiptCommitted: boolean;
  readonly renderedPayloadHash: string;
  readonly currentInvalidationPosition: string;
}): void {
  if (!input.receiptCommitted) {
    throw new ContextCompilationError("context receipt is not committed");
  }
  if (input.receipt.state !== "preparedNotDisclosed") {
    throw new ContextCompilationError("context receipt is not dispatchable");
  }
  if (input.renderedPayloadHash !== input.receipt.renderedPayloadHash) {
    throw new ContextCompilationError("rendered payload hash mismatch");
  }
  if (
    input.currentInvalidationPosition !== input.receipt.invalidationPosition
  ) {
    throw new ContextCompilationError("context invalidated before egress");
  }
}

/** Validates positive budgets and authority versions, then checks optional Lead and working-set bindings. */
function validateQuery(query: ContextQuery): void {
  for (const [name, value] of Object.entries(query)) {
    if (typeof value === "string" && !value.trim()) {
      throw new ContextCompilationError(`${name} must be non-empty`);
    }
  }
  for (const [name, value] of [
    ["maxResults", query.maxResults],
    ["maxTokens", query.maxTokens],
    ["assignmentVersion", query.assignmentVersion],
    ["responsibilityVersion", query.responsibilityVersion],
    ["grantVersion", query.grantVersion],
    ["membershipVersion", query.membershipVersion],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ContextCompilationError(`${name} must be positive`);
    }
  }
  if (query.projectLeadBinding !== undefined) {
    validateProjectLeadBinding(query.projectLeadBinding);
  }
  if (query.workingSetBinding !== undefined) {
    validateTaskWorkingSetContextBinding({
      binding: query.workingSetBinding,
      projectId: query.projectId,
      taskId: query.workItemId,
    });
  }
  if (
    query.workingSetAuditHash !== undefined &&
    (query.workingSetBinding === undefined ||
      !/^[a-f0-9]{64}$/u.test(query.workingSetAuditHash))
  ) {
    throw new ContextCompilationError(
      "workingSetAuditHash requires a working-set binding and exact SHA-256",
    );
  }
}

/** Requires concrete responsibility identities and positive generations for Lead context. */
function validateProjectLeadBinding(
  binding: ProjectLeadContextBinding,
): void {
  for (const [name, value] of [
    ["bindingGeneration", binding.bindingGeneration],
    ["assignmentGeneration", binding.assignmentGeneration],
    ["responsibilityGeneration", binding.responsibilityGeneration],
    ["grantGeneration", binding.grantGeneration],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ContextCompilationError(`${name} must be positive`);
    }
  }
  for (const [name, value] of [
    ["assignmentId", binding.assignmentId],
    [
      "responsibilityAssignmentId",
      binding.responsibilityAssignmentId,
    ],
  ] as const) {
    if (!value.trim()) {
      throw new ContextCompilationError(`${name} must be non-empty`);
    }
  }
}
