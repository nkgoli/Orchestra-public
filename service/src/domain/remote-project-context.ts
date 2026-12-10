// P9-07 — Manager-authored Project Context Grants and signed Project Packages.
// Pure domain: validates an exact decision and byte manifest; it never chooses context scope.

export const REMOTE_PROJECT_CONTEXT_MODES = [
  "partial",
  "fullProject",
  "gitNative",
  "incremental",
] as const;

export type RemoteProjectContextMode = (typeof REMOTE_PROJECT_CONTEXT_MODES)[number];
export type RemoteArtifactPolicy = "evidenceOnly" | "workspaceChanges" | "projectOutput";

export interface RemoteProjectResourceBudgets {
  readonly inputTokenLimit: number;
  readonly outputTokenLimit: number;
  readonly durationLimitMs: number;
  readonly cpuTimeLimitMs: number;
  readonly memoryLimitBytes: number;
  readonly diskLimitBytes: number;
  readonly transferLimitBytes: number;
  readonly resultLimitBytes: number;
  readonly monetaryCurrency: string;
  readonly monetaryDecimalLimit: string;
}

export interface RemoteProjectContextGrant {
  readonly organizationId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly assignmentGeneration: number;
  readonly projectLeadAgentId: string;
  readonly workerNodeId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly parentGrantSha256: string | null;
  readonly expansionRequestMessageId: string | null;
  readonly mode: RemoteProjectContextMode;
  readonly contextModeReasonRef: string;
  readonly baseRepositoryId: string;
  readonly baseRevision: string;
  readonly gitAttemptRef: string | null;
  readonly gitCapabilityRef: string | null;
  readonly packagePaths: readonly string[];
  readonly readPaths: readonly string[];
  readonly writePaths: readonly string[];
  readonly allowedTools: readonly string[];
  readonly allowedNetworkTargets: readonly string[];
  readonly secretReferenceIds: readonly string[];
  readonly requiredCheckIds: readonly string[];
  readonly actionCapabilities: readonly string[];
  readonly taskPacketId: string;
  readonly taskPacketSha256: string;
  readonly taskObjectiveRef: string;
  readonly acceptanceCriterionRefs: readonly string[];
  readonly evidenceRequirementRefs: readonly string[];
  readonly artifactPolicy: RemoteArtifactPolicy;
  readonly stopConditionRef: string;
  readonly outputContractRef: string;
  readonly budgets: RemoteProjectResourceBudgets;
  readonly classification: string;
  readonly residency: string;
  readonly deadlineUnixMs: number;
  readonly projectPackageManifestId: string;
  readonly projectPackageManifestSha256: string;
  readonly policyVersion: string;
  readonly compilerVersion: string;
  readonly createdAtUnixMs: number;
  readonly expiresAtUnixMs: number;
  readonly grantSha256: string;
  readonly signingKeyId: string;
  readonly issuerSignature: string;
}

export interface RemoteProjectContextPolicy {
  readonly policyVersion: string;
  readonly allowedModes: readonly RemoteProjectContextMode[];
  readonly allowedRepositoryIds: readonly string[];
  readonly allowedClassifications: readonly string[];
  readonly allowedResidencies: readonly string[];
  readonly allowedWorkerNodeIds: readonly string[];
  readonly allowedReadPathPrefixes: readonly string[];
  readonly allowedWritePathPrefixes: readonly string[];
  readonly allowedTools: readonly string[];
  readonly allowedNetworkTargets: readonly string[];
  readonly allowedSecretReferenceIds: readonly string[];
  readonly allowedCheckIds: readonly string[];
  readonly allowedActionCapabilities: readonly string[];
  readonly allowedArtifactPolicies: readonly RemoteArtifactPolicy[];
  readonly maximumBudgets: RemoteProjectResourceBudgets;
  readonly maximumDeadlineUnixMs: number;
  readonly maximumFileCount: number;
  readonly maximumFileBytes: number;
  readonly maximumTotalBytes: number;
  readonly maximumChunkBytes: number;
}

export interface RemoteProjectPackageEntry {
  readonly normalizedRelativePath: string;
  readonly byteLength: number;
  readonly contentSha256: string;
  readonly chunkSha256: readonly string[];
  readonly executable: boolean;
  readonly classification: string;
}

export interface RemoteProjectPackageManifest {
  readonly manifestId: string;
  readonly packageKind: "project";
  readonly organizationId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly assignmentGeneration: number;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly contextGrantId: string;
  readonly contextGrantVersion: number;
  readonly baseRepositoryId: string;
  readonly baseRevision: string;
  readonly entries: readonly RemoteProjectPackageEntry[];
  readonly totalFileCount: number;
  readonly totalByteLength: number;
  readonly chunkByteLimit: number;
  readonly policyVersion: string;
  readonly manifestSha256: string;
  readonly signingKeyId: string;
  readonly issuerSignature: string;
}

export type RemoteProjectPackageReceiptState = "offered" | "transferring" | "complete";

export interface RemoteProjectPackageReceipt {
  readonly receiptId: string;
  readonly manifestId: string;
  readonly manifestSha256: string;
  readonly contextGrantSha256: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly classification: string;
  readonly destinationWorkerNodeId: string;
  readonly committedChunkSha256: readonly string[];
  readonly state: RemoteProjectPackageReceiptState;
  readonly version: number;
  readonly offeredAtUnixMs: number;
  readonly completedAtUnixMs: number | null;
}

export interface RemoteContextExpansionRequest {
  readonly organizationId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly currentGrantId: string;
  readonly currentGrantVersion: number;
  readonly questionMessageId: string;
  readonly requestedResourceRefs: readonly string[];
  readonly boundedReasonCode: string;
  readonly requestedAtUnixMs: number;
}

export interface RemoteContextExpansionDenial {
  readonly organizationId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly requestMessageId: string;
  readonly decisionMessageId: string;
  readonly projectLeadAgentId: string;
  readonly reasonCode: string;
  readonly decidedAtUnixMs: number;
}

export interface RemoteProjectContextCryptography {
  digest(preimage: string | Uint8Array): string;

  sign(preimage: string): { readonly signingKeyId: string; readonly issuerSignature: string };
  verify(input: {
    readonly preimage: string;
    readonly signingKeyId: string;
    readonly issuerSignature: string;
  }): boolean;
}

/** Reject package, grant, transfer or policy coordinates that cannot be admitted under the declared remote context. */
export class RemoteProjectContextInvariantError extends Error {
  override readonly name = "RemoteProjectContextInvariantError";
}

/** Normalize file declarations, enforce package ceilings and sign the manifest preimage; byte collection and content hashing happen outside this domain. */
export function createRemoteProjectPackageManifest(input: {
  readonly manifest: Omit<
    RemoteProjectPackageManifest,
    "packageKind" | "totalFileCount" | "totalByteLength" | "manifestSha256" |
      "signingKeyId" | "issuerSignature"
  >;
  readonly policy: RemoteProjectContextPolicy;
  readonly cryptography: RemoteProjectContextCryptography;
}): RemoteProjectPackageManifest {
  validatePolicyIdentity(input.policy);
  const entries = normalizePackageEntries(input.manifest.entries);
  if (entries.length > input.policy.maximumFileCount) fail("Project Package file ceiling exceeded");
  const totalByteLength = entries.reduce((sum, entry) => sum + entry.byteLength, 0);
  if (totalByteLength > input.policy.maximumTotalBytes) fail("Project Package byte ceiling exceeded");
  if (
    !Number.isSafeInteger(input.manifest.chunkByteLimit) ||
    input.manifest.chunkByteLimit < 1 ||
    input.manifest.chunkByteLimit > input.policy.maximumChunkBytes
  ) fail("Project Package chunk ceiling is invalid");
  for (const entry of entries) {
    if (entry.byteLength > input.policy.maximumFileBytes) fail("Project Package file ceiling exceeded");
    if (!input.policy.allowedClassifications.includes(entry.classification)) {
      fail("Project Package entry classification exceeds policy");
    }
  }
  const unsigned = {
    ...structuredClone(input.manifest),
    packageKind: "project" as const,
    entries,
    totalFileCount: entries.length,
    totalByteLength,
  };
  validateManifestCoordinates(unsigned);
  const preimage = canonicalRemoteProjectPackageManifest(unsigned);
  const manifestSha256 = input.cryptography.digest(preimage);
  exactSha256(manifestSha256);
  const signature = input.cryptography.sign(preimage);
  required(signature.signingKeyId, "signingKeyId");
  required(signature.issuerSignature, "issuerSignature");
  return { ...unsigned, manifestSha256, ...signature };
}

/** Normalize the Lead’s exact grant, bind it to the supplied manifest and policy, then issue its digest and signature. */
export function createRemoteProjectContextGrant(input: {
  readonly grant: Omit<
    RemoteProjectContextGrant,
    "grantSha256" | "signingKeyId" | "issuerSignature"
  >;
  readonly manifest: RemoteProjectPackageManifest;
  readonly policy: RemoteProjectContextPolicy;
  readonly cryptography: RemoteProjectContextCryptography;
}): RemoteProjectContextGrant {
  const grant = normalizeGrant(input.grant);
  validateGrantAgainstManifest(grant, input.manifest);
  validateGrantAgainstPolicy(grant, input.policy);
  const preimage = canonicalRemoteProjectContextGrant(grant);
  const grantSha256 = input.cryptography.digest(preimage);
  exactSha256(grantSha256);
  const signature = input.cryptography.sign(preimage);
  required(signature.signingKeyId, "signingKeyId");
  required(signature.issuerSignature, "issuerSignature");
  return { ...grant, grantSha256, ...signature };
}

/** Verify grant and manifest signatures/digests, matching coordinates, policy scope and grant validity at the supplied observation time. */
export function validateRemoteProjectContextGrant(input: {
  readonly grant: RemoteProjectContextGrant;
  readonly manifest: RemoteProjectPackageManifest;
  readonly policy: RemoteProjectContextPolicy;
  readonly cryptography: RemoteProjectContextCryptography;
  readonly observedAtUnixMs: number;
}): void {
  const unsignedGrant = omitGrantSignature(input.grant);
  const grantPreimage = canonicalRemoteProjectContextGrant(unsignedGrant);
  if (
    input.cryptography.digest(grantPreimage) !== input.grant.grantSha256 ||
    !input.cryptography.verify({
      preimage: grantPreimage,
      signingKeyId: input.grant.signingKeyId,
      issuerSignature: input.grant.issuerSignature,
    })
  ) fail("Project Context Grant signature or digest is invalid");
  const unsignedManifest = omitManifestSignature(input.manifest);
  const manifestPreimage = canonicalRemoteProjectPackageManifest(unsignedManifest);
  if (
    input.cryptography.digest(manifestPreimage) !== input.manifest.manifestSha256 ||
    !input.cryptography.verify({
      preimage: manifestPreimage,
      signingKeyId: input.manifest.signingKeyId,
      issuerSignature: input.manifest.issuerSignature,
    })
  ) fail("Project Package signature or digest is invalid");
  validateGrantAgainstManifest(unsignedGrant, input.manifest);
  validateGrantAgainstPolicy(unsignedGrant, input.policy);
  if (input.observedAtUnixMs < input.grant.createdAtUnixMs) fail("grant is not yet valid");
  if (input.observedAtUnixMs >= input.grant.expiresAtUnixMs) fail("grant has expired");
}

/** Record bounded resource references requested under the current remote lease and grant; a request does not expand authority. */
export function createRemoteContextExpansionRequest(
  input: RemoteContextExpansionRequest,
): RemoteContextExpansionRequest {
  for (const value of [
    input.organizationId,
    input.projectId,
    input.attemptId,
    input.workerPeerId,
    input.runtimeId,
    input.leaseId,
    input.currentGrantId,
    input.questionMessageId,
    input.boundedReasonCode,
  ]) required(value, "expansion request field");
  positiveInteger(input.leaseGeneration, "leaseGeneration");
  positiveInteger(input.currentGrantVersion, "currentGrantVersion");
  nonNegativeInteger(input.requestedAtUnixMs, "requestedAtUnixMs");
  const requestedResourceRefs = normalizedOpaqueSet(
    input.requestedResourceRefs,
    "requestedResourceRefs",
    true,
  );
  return { ...structuredClone(input), requestedResourceRefs };
}

/** Validate and copy the Lead’s explicit denial linked to its request and decision messages. */
export function denyRemoteContextExpansion(
  input: RemoteContextExpansionDenial,
): RemoteContextExpansionDenial {
  for (const value of [
    input.organizationId,
    input.projectId,
    input.attemptId,
    input.requestMessageId,
    input.decisionMessageId,
    input.projectLeadAgentId,
    input.reasonCode,
  ]) required(value, "expansion denial field");
  nonNegativeInteger(input.decidedAtUnixMs, "decidedAtUnixMs");
  return structuredClone(input);
}

/** Record a declared chunk acknowledgement and complete when all distinct hashes are present; replay of a known completed chunk leaves the receipt unchanged. */
export function acknowledgeRemoteProjectPackageChunk(input: {
  readonly receipt: RemoteProjectPackageReceipt;
  readonly manifest: RemoteProjectPackageManifest;
  readonly chunkSha256: string;
  readonly acknowledgedAtUnixMs: number;
}): RemoteProjectPackageReceipt {
  exactSha256(input.chunkSha256);
  nonNegativeInteger(input.acknowledgedAtUnixMs, "acknowledgedAtUnixMs");
  if (input.acknowledgedAtUnixMs < input.receipt.offeredAtUnixMs) {
    fail("Project Package acknowledgement predates its offer");
  }
  if (input.receipt.state === "complete") {
    if (input.receipt.committedChunkSha256.includes(input.chunkSha256)) {
      return structuredClone(input.receipt);
    }
    fail("complete Project Package receipt cannot change");
  }
  if (
    input.receipt.manifestId !== input.manifest.manifestId ||
    input.receipt.manifestSha256 !== input.manifest.manifestSha256
  ) fail("Project Package receipt does not name this manifest");
  // Transfer receipts track content-addressed chunks once even when several files reuse the same bytes.
  const expectedChunks = new Set(input.manifest.entries.flatMap((entry) => entry.chunkSha256));
  if (!expectedChunks.has(input.chunkSha256)) fail("undeclared Project Package chunk");
  const committed = new Set(input.receipt.committedChunkSha256);
  committed.add(input.chunkSha256);
  const committedChunkSha256 = [...committed].sort();
  const complete = committedChunkSha256.length === expectedChunks.size;
  return {
    ...structuredClone(input.receipt),
    committedChunkSha256,
    state: complete ? "complete" : "transferring",
    version: input.receipt.version + 1,
    completedAtUnixMs: complete ? input.acknowledgedAtUnixMs : null,
  };
}

/** Serialize the unsigned manifest deterministically for its digest and issuer signature. */
export function canonicalRemoteProjectPackageManifest(
  manifest: Omit<RemoteProjectPackageManifest, "manifestSha256" | "signingKeyId" | "issuerSignature">,
): string {
  return canonicalize(manifest);
}

/** Serialize the unsigned grant deterministically so scope and execution fences share one signed preimage. */
export function canonicalRemoteProjectContextGrant(
  grant: Omit<RemoteProjectContextGrant, "grantSha256" | "signingKeyId" | "issuerSignature">,
): string {
  return canonicalize(grant);
}

/** Require portable relative path syntax, rejecting traversal, Windows aliases and protected top-level origin directories. */
export function normalizeRemoteProjectPath(value: string): string {
  required(value, "project path");
  if (value === ".") return value;
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /^[a-zA-Z]:/u.test(value)
  ) fail("project path must be normalized and relative");
  const segments = value.split("/");
  if (
    segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.length > 255) ||
    value.length > 1024
  ) fail("project path contains an unsafe segment");
  for (const segment of segments) {
    if (segment.includes(":")) fail("project path contains an unsafe Windows stream");
    if (/[. ]$/u.test(segment)) fail("project path contains an unsafe Windows alias");
    const deviceName = segment.split(".", 1)[0]!.toUpperCase();
    if (/^(?:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9]|LPT[1-9])$/u.test(deviceName)) {
      fail("project path contains a reserved Windows device");
    }
  }
  const first = segments[0]!.toLowerCase();
  if ([".git", ".orchestra", ".ssh"].includes(first)) {
    fail("project path names protected origin state");
  }
  return segments.join("/");
}

/** Validate generation, parent, mode, time and budget structure, then normalize the explicitly granted resource sets. */
function normalizeGrant(
  grant: Omit<RemoteProjectContextGrant, "grantSha256" | "signingKeyId" | "issuerSignature">,
): Omit<RemoteProjectContextGrant, "grantSha256" | "signingKeyId" | "issuerSignature"> {
  for (const value of [
    grant.organizationId,
    grant.projectId,
    grant.taskId,
    grant.workItemId,
    grant.attemptId,
    grant.projectLeadAgentId,
    grant.workerNodeId,
    grant.workerPeerId,
    grant.runtimeId,
    grant.leaseId,
    grant.grantId,
    grant.contextModeReasonRef,
    grant.baseRepositoryId,
    grant.baseRevision,
    grant.taskPacketId,
    grant.taskPacketSha256,
    grant.taskObjectiveRef,
    grant.stopConditionRef,
    grant.outputContractRef,
    grant.classification,
    grant.residency,
    grant.projectPackageManifestId,
    grant.projectPackageManifestSha256,
    grant.policyVersion,
    grant.compilerVersion,
  ]) required(value, "grant field");
  if (!REMOTE_PROJECT_CONTEXT_MODES.includes(grant.mode)) fail("unknown Project Context mode");
  positiveInteger(grant.assignmentGeneration, "assignmentGeneration");
  positiveInteger(grant.leaseGeneration, "leaseGeneration");
  positiveInteger(grant.grantVersion, "grantVersion");
  nonNegativeInteger(grant.createdAtUnixMs, "createdAtUnixMs");
  if (grant.expiresAtUnixMs <= grant.createdAtUnixMs) fail("grant expiry must follow creation");
  if (grant.deadlineUnixMs > grant.expiresAtUnixMs || grant.deadlineUnixMs <= grant.createdAtUnixMs) {
    fail("grant deadline must be inside its validity window");
  }
  exactSha256(grant.taskPacketSha256);
  exactSha256(grant.projectPackageManifestSha256);
  if (grant.grantVersion === 1 && grant.parentGrantSha256 !== null) {
    fail("first grant cannot name a parent");
  }
  if (grant.grantVersion > 1) {
    if (grant.parentGrantSha256 === null) fail("replacement grant must name its parent");
    exactSha256(grant.parentGrantSha256);
  }
  if (grant.grantVersion === 1 && grant.expansionRequestMessageId !== null) {
    fail("first grant cannot answer an expansion request");
  }
  if (grant.grantVersion > 1) required(
    grant.expansionRequestMessageId ?? "",
    "expansionRequestMessageId",
  );
  if (grant.mode === "incremental" && grant.grantVersion === 1) {
    fail("incremental grant requires a prior version");
  }
  if (grant.mode === "gitNative") {
    required(grant.gitAttemptRef ?? "", "gitAttemptRef");
    required(grant.gitCapabilityRef ?? "", "gitCapabilityRef");
  } else if (grant.gitAttemptRef !== null || grant.gitCapabilityRef !== null) {
    fail("non-Git-native grant cannot carry Git capability");
  }
  validateBudgets(grant.budgets);
  const packagePaths = normalizedPathSet(grant.packagePaths, "packagePaths", grant.mode !== "gitNative");
  const readPaths = normalizedPathSet(grant.readPaths, "readPaths", grant.mode !== "gitNative");
  const writePaths = normalizedPathSet(grant.writePaths, "writePaths", false);
  if (
    grant.mode !== "gitNative" &&
    packagePaths.some((path) => !readPaths.some((prefix) => pathWithin(path, prefix)))
  ) {
    fail("every packaged path requires explicit read authority");
  }
  return {
    ...structuredClone(grant),
    packagePaths,
    readPaths,
    writePaths,
    allowedTools: normalizedOpaqueSet(grant.allowedTools, "allowedTools", false),
    allowedNetworkTargets: normalizedOpaqueSet(
      grant.allowedNetworkTargets,
      "allowedNetworkTargets",
      false,
    ),
    secretReferenceIds: normalizedOpaqueSet(
      grant.secretReferenceIds,
      "secretReferenceIds",
      false,
    ),
    requiredCheckIds: normalizedOpaqueSet(grant.requiredCheckIds, "requiredCheckIds", false),
    actionCapabilities: normalizedOpaqueSet(
      grant.actionCapabilities,
      "actionCapabilities",
      true,
    ),
    acceptanceCriterionRefs: normalizedOpaqueSet(
      grant.acceptanceCriterionRefs,
      "acceptanceCriterionRefs",
      true,
    ),
    evidenceRequirementRefs: normalizedOpaqueSet(
      grant.evidenceRequirementRefs,
      "evidenceRequirementRefs",
      false,
    ),
  };
}

/** Require grant and manifest execution coordinates, source revision, policy and exact package path list to agree. */
function validateGrantAgainstManifest(
  grant: Omit<RemoteProjectContextGrant, "grantSha256" | "signingKeyId" | "issuerSignature">,
  manifest: RemoteProjectPackageManifest,
): void {
  if (
    grant.organizationId !== manifest.organizationId ||
    grant.projectId !== manifest.projectId ||
    grant.attemptId !== manifest.attemptId ||
    grant.assignmentGeneration !== manifest.assignmentGeneration ||
    grant.workerPeerId !== manifest.workerPeerId ||
    grant.runtimeId !== manifest.runtimeId ||
    grant.leaseId !== manifest.leaseId ||
    grant.leaseGeneration !== manifest.leaseGeneration ||
    grant.grantId !== manifest.contextGrantId ||
    grant.grantVersion !== manifest.contextGrantVersion ||
    grant.baseRepositoryId !== manifest.baseRepositoryId ||
    grant.baseRevision !== manifest.baseRevision ||
    grant.projectPackageManifestId !== manifest.manifestId ||
    grant.projectPackageManifestSha256 !== manifest.manifestSha256 ||
    grant.policyVersion !== manifest.policyVersion
  ) fail("Project Context Grant and Project Package coordinates differ");
  const manifestPaths = manifest.entries.map((entry) => entry.normalizedRelativePath).sort();
  if (canonicalize(grant.packagePaths) !== canonicalize(manifestPaths)) {
    fail("Project Context Grant package paths differ from signed manifest");
  }
}

/** Enforce the current policy’s destination, resource, path, deadline and budget ceilings without broadening the grant. */
function validateGrantAgainstPolicy(
  grant: Omit<RemoteProjectContextGrant, "grantSha256" | "signingKeyId" | "issuerSignature">,
  policy: RemoteProjectContextPolicy,
): void {
  validatePolicyIdentity(policy);
  if (grant.policyVersion !== policy.policyVersion) fail("stale project context policy");
  if (!policy.allowedModes.includes(grant.mode)) fail("Project Context mode exceeds policy");
  if (!policy.allowedRepositoryIds.includes(grant.baseRepositoryId)) fail("repository exceeds policy");
  if (!policy.allowedClassifications.includes(grant.classification)) fail("classification exceeds policy");
  if (!policy.allowedResidencies.includes(grant.residency)) fail("residency exceeds policy");
  if (!policy.allowedWorkerNodeIds.includes(grant.workerNodeId)) fail("destination exceeds policy");
  pathsWithin(grant.readPaths, policy.allowedReadPathPrefixes, "read path");
  pathsWithin(grant.writePaths, policy.allowedWritePathPrefixes, "write path");
  subset(grant.allowedTools, policy.allowedTools, "tool");
  subset(grant.allowedNetworkTargets, policy.allowedNetworkTargets, "network target");
  subset(grant.secretReferenceIds, policy.allowedSecretReferenceIds, "secret reference");
  subset(grant.requiredCheckIds, policy.allowedCheckIds, "check");
  subset(grant.actionCapabilities, policy.allowedActionCapabilities, "action capability");
  if (!policy.allowedArtifactPolicies.includes(grant.artifactPolicy)) fail("artifact policy exceeds policy");
  if (grant.deadlineUnixMs > policy.maximumDeadlineUnixMs) fail("deadline exceeds policy");
  budgetsAtMost(grant.budgets, policy.maximumBudgets);
}

/** Validate file declarations and unique relative paths, retaining ordered chunk hashes while sorting file entries. */
function normalizePackageEntries(
  values: readonly RemoteProjectPackageEntry[],
): readonly RemoteProjectPackageEntry[] {
  const seen = new Set<string>();
  return values.map((entry) => {
    const normalizedRelativePath = normalizeRemoteProjectPath(entry.normalizedRelativePath);
    if (seen.has(normalizedRelativePath)) fail("duplicate Project Package path");
    seen.add(normalizedRelativePath);
    nonNegativeInteger(entry.byteLength, "entry.byteLength");
    exactSha256(entry.contentSha256);
    const chunkSha256 = normalizedSha256Set(entry.chunkSha256, entry.byteLength > 0);
    if (entry.byteLength === 0 && chunkSha256.length !== 0) fail("empty file cannot name chunks");
    required(entry.classification, "entry.classification");
    return { ...structuredClone(entry), normalizedRelativePath, chunkSha256 };
  }).sort((left, right) => left.normalizedRelativePath.localeCompare(right.normalizedRelativePath));
}

/** Require manifest execution/source identities and positive assignment, lease and grant generations. */
function validateManifestCoordinates(
  manifest: Omit<RemoteProjectPackageManifest, "manifestSha256" | "signingKeyId" | "issuerSignature">,
): void {
  for (const value of [
    manifest.manifestId,
    manifest.organizationId,
    manifest.projectId,
    manifest.attemptId,
    manifest.workerPeerId,
    manifest.runtimeId,
    manifest.leaseId,
    manifest.contextGrantId,
    manifest.baseRepositoryId,
    manifest.baseRevision,
    manifest.policyVersion,
  ]) required(value, "manifest field");
  positiveInteger(manifest.assignmentGeneration, "assignmentGeneration");
  positiveInteger(manifest.leaseGeneration, "leaseGeneration");
  positiveInteger(manifest.contextGrantVersion, "contextGrantVersion");
}

/** Require a policy identity and valid package/deadline/resource ceilings before comparing a grant. */
function validatePolicyIdentity(policy: RemoteProjectContextPolicy): void {
  required(policy.policyVersion, "policyVersion");
  positiveInteger(policy.maximumFileCount, "maximumFileCount");
  positiveInteger(policy.maximumFileBytes, "maximumFileBytes");
  positiveInteger(policy.maximumTotalBytes, "maximumTotalBytes");
  positiveInteger(policy.maximumChunkBytes, "maximumChunkBytes");
  nonNegativeInteger(policy.maximumDeadlineUnixMs, "maximumDeadlineUnixMs");
  validateBudgets(policy.maximumBudgets);
}

/** Require nonnegative integer resource limits and unsigned decimal monetary syntax. */
function validateBudgets(budgets: RemoteProjectResourceBudgets): void {
  for (const [name, value] of Object.entries(budgets)) {
    if (name === "monetaryCurrency" || name === "monetaryDecimalLimit") continue;
    nonNegativeInteger(value as number, name);
  }
  required(budgets.monetaryCurrency, "monetaryCurrency");
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,9})?$/u.test(budgets.monetaryDecimalLimit)) {
    fail("monetaryDecimalLimit must be an unsigned decimal");
  }
}

/** Compare declared resource and monetary limits with policy maxima in the same currency. */
function budgetsAtMost(actual: RemoteProjectResourceBudgets, maximum: RemoteProjectResourceBudgets): void {
  for (const name of [
    "inputTokenLimit",
    "outputTokenLimit",
    "durationLimitMs",
    "cpuTimeLimitMs",
    "memoryLimitBytes",
    "diskLimitBytes",
    "transferLimitBytes",
    "resultLimitBytes",
  ] as const) {
    if (actual[name] > maximum[name]) fail(`${name} exceeds policy`);
  }
  if (actual.monetaryCurrency !== maximum.monetaryCurrency) fail("monetary currency exceeds policy");
  if (Number(actual.monetaryDecimalLimit) > Number(maximum.monetaryDecimalLimit)) {
    fail("monetary limit exceeds policy");
  }
}

/** Remove digest and signing metadata to reconstruct the grant’s signed payload. */
function omitGrantSignature(
  grant: RemoteProjectContextGrant,
): Omit<RemoteProjectContextGrant, "grantSha256" | "signingKeyId" | "issuerSignature"> {
  const { grantSha256: _digest, signingKeyId: _key, issuerSignature: _signature, ...unsigned } = grant;
  return unsigned;
}

/** Remove digest and signing metadata to reconstruct the manifest’s signed payload. */
function omitManifestSignature(
  manifest: RemoteProjectPackageManifest,
): Omit<RemoteProjectPackageManifest, "manifestSha256" | "signingKeyId" | "issuerSignature"> {
  const { manifestSha256: _digest, signingKeyId: _key, issuerSignature: _signature, ...unsigned } = manifest;
  return unsigned;
}

/** Validate, sort and reject duplicate granted paths, with optional nonempty enforcement. */
function normalizedPathSet(values: readonly string[], name: string, requiredSet: boolean): readonly string[] {
  const normalized = [...new Set(values.map(normalizeRemoteProjectPath))].sort();
  if (normalized.length !== values.length) fail(`${name} must be unique`);
  if (requiredSet && normalized.length === 0) fail(`${name} must not be empty`);
  return normalized;
}

/** Require bounded opaque references, sort them and reject duplicates without interpreting their authority. */
function normalizedOpaqueSet(values: readonly string[], name: string, requiredSet: boolean): readonly string[] {
  for (const value of values) required(value, name);
  const normalized = [...new Set(values)].sort();
  if (normalized.length !== values.length) fail(`${name} must be unique`);
  if (requiredSet && normalized.length === 0) fail(`${name} must not be empty`);
  return normalized;
}

/** Validate chunk hashes while preserving order and repetitions needed to reconstruct file bytes. */
function normalizedSha256Set(values: readonly string[], requiredSet: boolean): readonly string[] {
  for (const value of values) exactSha256(value);
  const normalized = [...values];
  if (requiredSet && normalized.length === 0) fail("non-empty file requires chunks");
  return normalized;
}

/** Reject any exact resource name absent from the policy allowlist. */
function subset(actual: readonly string[], allowed: readonly string[], name: string): void {
  const allowedSet = new Set(allowed);
  if (actual.some((value) => !allowedSet.has(value))) fail(`${name} exceeds policy`);
}

/** Require every granted path to fall under a normalized policy prefix. */
function pathsWithin(actual: readonly string[], allowedPrefixes: readonly string[], name: string): void {
  const normalizedPrefixes = allowedPrefixes.map(normalizeRemoteProjectPath);
  if (actual.some((path) => !normalizedPrefixes.some(
    (prefix) => pathWithin(path, prefix),
  ))) fail(`${name} exceeds policy`);
}

/** Match a whole relative path or descendant segment, with dot denoting the granted project root. */
function pathWithin(path: string, prefix: string): boolean {
  return prefix === "." || path === prefix || path.startsWith(`${prefix}/`);
}

/** Recursively sort object keys while preserving array order for deterministic signed JSON payloads. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`).join(",")}}`;
}

/** Require the canonical lowercase prefixed SHA-256 representation. */
function exactSha256(value: string): void {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) fail("expected canonical SHA-256 digest");
}

/** Require substantive grant metadata of at most 1024 characters. */
function required(value: string, name: string): void {
  if (value.trim().length === 0 || value.length > 1024) fail(`${name} is invalid`);
}

/** Require a positive safe-integer generation or policy ceiling. */
function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) fail(`${name} must be a positive integer`);
}

/** Require a nonnegative safe-integer size, timestamp or resource budget. */
function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} must be non-negative`);
}

/** Return a domain-specific invariant failure instead of repairing invalid remote authority. */
function fail(message: string): never {
  throw new RemoteProjectContextInvariantError(message);
}
