// P9-08 — immutable worker Result Packages and hostile origin quarantine.

import {
  canonicalRemoteProjectContextGrant,
  normalizeRemoteProjectPath,
  type RemoteProjectContextCryptography,
  type RemoteProjectContextGrant,
} from "./remote-project-context.js";

/** Result deltas describe file addition, modification or deletion relative to the granted base. */
export type RemoteResultFileOperation = "added" | "modified" | "deleted";

/** One normalized delta with content/chunk hashes; deletion entries carry only base-content evidence. */
export interface RemoteResultPackageEntry {
  readonly normalizedRelativePath: string;
  readonly operation: RemoteResultFileOperation;
  readonly byteLength: number;
  readonly contentSha256: string | null;
  readonly baseContentSha256: string | null;
  readonly chunkSha256: readonly string[];
  readonly executable: boolean;
  readonly classification: string;
}

/** Signed worker result binding file deltas to the exact attempt, lease, context grant and source package. */
export interface RemoteResultPackageManifest {
  readonly manifestId: string;
  readonly packageKind: "result";
  readonly organizationId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly assignmentGeneration: number;
  readonly workerNodeId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly contextGrantId: string;
  readonly contextGrantVersion: number;
  readonly contextGrantSha256: string;
  readonly projectPackageManifestSha256: string;
  readonly baseRepositoryId: string;
  readonly baseRevision: string;
  readonly workspaceId: string;
  readonly workspaceManifestSha256: string;
  readonly checkpointId: string | null;
  readonly resultingTreeSha256: string;
  readonly outputSummarySha256: string;
  readonly checkRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly entries: readonly RemoteResultPackageEntry[];
  readonly totalFileCount: number;
  readonly totalByteLength: number;
  readonly chunkByteLimit: number;
  readonly policyVersion: string;
  readonly workerCommitSha: string | null;
  readonly createdAtUnixMs: number;
  readonly manifestSha256: string;
  readonly signingKeyId: string;
  readonly issuerSignature: string;
}

/** Origin limits for result sizes, classifications, executable paths and quarantine retention. */
export interface RemoteResultPackagePolicy {
  readonly policyVersion: string;
  readonly maximumFileCount: number;
  readonly maximumFileBytes: number;
  readonly maximumTotalBytes: number;
  readonly maximumChunkBytes: number;
  readonly allowedClassifications: readonly string[];
  readonly allowedExecutablePathPrefixes: readonly string[];
  readonly quarantineRetentionMs: number;
}

/** Content and executable state used to hash the reconstructed result tree. */
export interface RemoteResultTreeEntry {
  readonly normalizedRelativePath: string;
  readonly contentSha256: string;
  readonly executable: boolean;
}

/** Connects the owner's terminal notification to one immutable result manifest and lease generation. */
export interface RemoteResultPackageSubmission {
  readonly attemptId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly resultManifestId: string;
  readonly resultManifestSha256: string;
  readonly taskNotificationMessageId: string;
  readonly baseRevision: string;
  readonly resultingTreeSha256: string;
  readonly submittedAtUnixMs: number;
}

/** Signals invalid package content or provenance separately from transport availability. */
export class RemoteResultPackageInvariantError extends Error {
  override readonly name = "RemoteResultPackageInvariantError";
}

/** Verifies the grant, normalizes scoped entries, enforces creation budgets, then hashes and signs the canonical manifest. */
export function createRemoteResultPackageManifest(input: {
  readonly manifest: Omit<
    RemoteResultPackageManifest,
    "packageKind" | "totalFileCount" | "totalByteLength" | "manifestSha256" |
      "signingKeyId" | "issuerSignature"
  >;
  readonly grant: RemoteProjectContextGrant;
  readonly policy: RemoteResultPackagePolicy;
  readonly cryptography: RemoteProjectContextCryptography;
}): RemoteResultPackageManifest {
  validatePolicy(input.policy);
  validateGrantSignature(input.grant, input.cryptography);
  const entries = normalizeEntries(input.manifest.entries, input.grant, input.policy);
  const totalByteLength = entries.reduce((sum, entry) => sum + entry.byteLength, 0);
  if (entries.length > input.policy.maximumFileCount) fail("Result Package file ceiling exceeded");
  if (totalByteLength > input.policy.maximumTotalBytes) fail("Result Package byte ceiling exceeded");
  if (totalByteLength > input.grant.budgets.resultLimitBytes) {
    fail("Result Package exceeds its Project Context Grant result budget");
  }
  if (
    !Number.isSafeInteger(input.manifest.chunkByteLimit) ||
    input.manifest.chunkByteLimit < 1 ||
    input.manifest.chunkByteLimit > input.policy.maximumChunkBytes
  ) fail("Result Package chunk ceiling is invalid");
  const unsigned = {
    ...structuredClone(input.manifest),
    packageKind: "result" as const,
    entries,
    totalFileCount: entries.length,
    totalByteLength,
  };
  validateManifestCoordinates(unsigned, input.grant);
  const preimage = canonicalRemoteResultPackageManifest(unsigned);
  const manifestSha256 = input.cryptography.digest(preimage);
  exactSha256(manifestSha256);
  const signature = input.cryptography.sign(preimage);
  required(signature.signingKeyId, "signingKeyId");
  required(signature.issuerSignature, "issuerSignature");
  return { ...unsigned, manifestSha256, ...signature };
}

/** Verifies signatures, canonical entry order, grant coordinates and declared totals; chunk bytes and live authority are checked by ingestion. */
export function validateRemoteResultPackageManifest(input: {
  readonly manifest: RemoteResultPackageManifest;
  readonly grant: RemoteProjectContextGrant;
  readonly policy: RemoteResultPackagePolicy;
  readonly cryptography: RemoteProjectContextCryptography;
}): void {
  validatePolicy(input.policy);
  validateGrantSignature(input.grant, input.cryptography);
  const unsigned = omitManifestSignature(input.manifest);
  const preimage = canonicalRemoteResultPackageManifest(unsigned);
  if (
    input.cryptography.digest(preimage) !== input.manifest.manifestSha256 ||
    !input.cryptography.verify({
      preimage,
      signingKeyId: input.manifest.signingKeyId,
      issuerSignature: input.manifest.issuerSignature,
    })
  ) fail("Result Package signature or digest is invalid");
  const entries = normalizeEntries(input.manifest.entries, input.grant, input.policy);
  if (canonicalize(entries) !== canonicalize(input.manifest.entries)) {
    fail("Result Package entries are not canonical");
  }
  validateManifestCoordinates(unsigned, input.grant);
  if (
    input.manifest.totalFileCount !== entries.length ||
    input.manifest.totalByteLength !== entries.reduce((sum, entry) => sum + entry.byteLength, 0)
  ) fail("Result Package totals are invalid");
  if (input.manifest.totalByteLength > input.grant.budgets.resultLimitBytes) {
    fail("Result Package exceeds its Project Context Grant result budget");
  }
}

/** Validates submission identifiers, hashes and lease generation, then detaches the record from caller-owned data. */
export function createRemoteResultPackageSubmission(
  input: RemoteResultPackageSubmission,
): RemoteResultPackageSubmission {
  for (const value of [
    input.attemptId,
    input.leaseId,
    input.resultManifestId,
    input.resultManifestSha256,
    input.taskNotificationMessageId,
    input.baseRevision,
    input.resultingTreeSha256,
  ]) required(value, "submission field");
  positiveInteger(input.leaseGeneration, "leaseGeneration");
  exactSha256(input.resultManifestSha256);
  exactSha256(input.resultingTreeSha256);
  nonNegativeInteger(input.submittedAtUnixMs, "submittedAtUnixMs");
  return structuredClone(input);
}

/** Produces the unsigned manifest preimage shared by digest and signature verification. */
export function canonicalRemoteResultPackageManifest(
  manifest: Omit<RemoteResultPackageManifest, "manifestSha256" | "signingKeyId" | "issuerSignature">,
): string {
  return canonicalize(manifest);
}

/** Normalizes and sorts unique tree paths before hashing file digests and executable flags. */
export function canonicalRemoteResultTree(entries: readonly RemoteResultTreeEntry[]): string {
  const seen = new Set<string>();
  const normalized = entries.map((entry) => {
    const normalizedRelativePath = normalizeRemoteProjectPath(entry.normalizedRelativePath);
    if (seen.has(normalizedRelativePath)) fail("duplicate Result tree path");
    seen.add(normalizedRelativePath);
    exactSha256(entry.contentSha256);
    return {
      normalizedRelativePath,
      contentSha256: entry.contentSha256,
      executable: entry.executable,
    };
  }).sort((left, right) => left.normalizedRelativePath.localeCompare(right.normalizedRelativePath));
  return canonicalize(normalized);
}

/** Enforces write scope and per-file policy, validates operation-specific content, and sorts a detached entry list by normalized path. */
function normalizeEntries(
  values: readonly RemoteResultPackageEntry[],
  grant: RemoteProjectContextGrant,
  policy: RemoteResultPackagePolicy,
): readonly RemoteResultPackageEntry[] {
  const seen = new Set<string>();
  return values.map((entry) => {
    const normalizedRelativePath = normalizeRemoteProjectPath(entry.normalizedRelativePath);
    if (seen.has(normalizedRelativePath)) fail("duplicate Result Package path");
    seen.add(normalizedRelativePath);
    if (!pathAllowed(normalizedRelativePath, grant.writePaths)) fail("Result Package path exceeds write scope");
    if (!policy.allowedClassifications.includes(entry.classification)) {
      fail("Result Package classification exceeds policy");
    }
    if (entry.executable && !pathAllowed(normalizedRelativePath, policy.allowedExecutablePathPrefixes)) {
      fail("Result Package executable path exceeds policy");
    }
    nonNegativeInteger(entry.byteLength, "entry.byteLength");
    if (entry.byteLength > policy.maximumFileBytes) fail("Result Package file ceiling exceeded");
    if (entry.baseContentSha256 !== null) exactSha256(entry.baseContentSha256);
    if (entry.operation === "added" && entry.baseContentSha256 !== null) {
      fail("added Result Package entry cannot name base content");
    }
    if (entry.operation !== "added" && entry.baseContentSha256 === null) {
      fail("modified or deleted Result Package entry requires base content");
    }
    if (entry.operation === "deleted") {
      if (
        entry.byteLength !== 0 ||
        entry.contentSha256 !== null ||
        entry.chunkSha256.length !== 0 ||
        entry.executable
      ) fail("deleted Result Package entry cannot carry content");
    } else {
      if (entry.contentSha256 === null) fail("changed Result Package entry requires content");
      exactSha256(entry.contentSha256);
      if (entry.operation === "modified" && entry.contentSha256 === entry.baseContentSha256) {
        fail("modified Result Package entry must change content");
      }
      if (entry.byteLength > 0 && entry.chunkSha256.length === 0) {
        fail("non-empty Result Package entry requires chunks");
      }
      if (entry.byteLength === 0 && entry.chunkSha256.length !== 0) {
        fail("empty Result Package entry cannot carry chunks");
      }
      for (const digest of entry.chunkSha256) exactSha256(digest);
    }
    return {
      ...structuredClone(entry),
      normalizedRelativePath,
      chunkSha256: [...entry.chunkSha256],
    };
  }).sort((left, right) => left.normalizedRelativePath.localeCompare(right.normalizedRelativePath));
}

/** Binds package provenance to its signed grant and rejects ungranted or duplicate evidence coordinates; it does not query current authority. */
function validateManifestCoordinates(
  manifest: Omit<RemoteResultPackageManifest, "manifestSha256" | "signingKeyId" | "issuerSignature">,
  grant: RemoteProjectContextGrant,
): void {
  for (const value of [
    manifest.manifestId,
    manifest.organizationId,
    manifest.projectId,
    manifest.taskId,
    manifest.workItemId,
    manifest.attemptId,
    manifest.workerNodeId,
    manifest.workerPeerId,
    manifest.runtimeId,
    manifest.leaseId,
    manifest.contextGrantId,
    manifest.contextGrantSha256,
    manifest.projectPackageManifestSha256,
    manifest.baseRepositoryId,
    manifest.baseRevision,
    manifest.workspaceId,
    manifest.workspaceManifestSha256,
    manifest.policyVersion,
    manifest.resultingTreeSha256,
    manifest.outputSummarySha256,
  ]) required(value, "manifest field");
  positiveInteger(manifest.assignmentGeneration, "assignmentGeneration");
  positiveInteger(manifest.leaseGeneration, "leaseGeneration");
  positiveInteger(manifest.contextGrantVersion, "contextGrantVersion");
  nonNegativeInteger(manifest.createdAtUnixMs, "createdAtUnixMs");
  for (const digest of [
    manifest.contextGrantSha256,
    manifest.projectPackageManifestSha256,
    manifest.workspaceManifestSha256,
    manifest.resultingTreeSha256,
    manifest.outputSummarySha256,
  ]) exactSha256(digest);
  if (
    manifest.organizationId !== grant.organizationId ||
    manifest.projectId !== grant.projectId ||
    manifest.taskId !== grant.taskId ||
    manifest.workItemId !== grant.workItemId ||
    manifest.attemptId !== grant.attemptId ||
    manifest.assignmentGeneration !== grant.assignmentGeneration ||
    manifest.workerNodeId !== grant.workerNodeId ||
    manifest.workerPeerId !== grant.workerPeerId ||
    manifest.runtimeId !== grant.runtimeId ||
    manifest.leaseId !== grant.leaseId ||
    manifest.leaseGeneration !== grant.leaseGeneration ||
    manifest.contextGrantId !== grant.grantId ||
    manifest.contextGrantVersion !== grant.grantVersion ||
    manifest.contextGrantSha256 !== grant.grantSha256 ||
    manifest.projectPackageManifestSha256 !== grant.projectPackageManifestSha256 ||
    manifest.baseRepositoryId !== grant.baseRepositoryId ||
    manifest.baseRevision !== grant.baseRevision ||
    manifest.policyVersion !== grant.policyVersion
  ) fail("Result Package differs from its Project Context Grant");
  const checkSet = new Set(grant.requiredCheckIds);
  if (manifest.checkRefs.some((value) => !checkSet.has(value))) fail("Result Package names an ungranted check");
  normalizedOpaqueSet(manifest.checkRefs, "checkRefs");
  normalizedOpaqueSet(manifest.evidenceRefs, "evidenceRefs");
  normalizedOpaqueSet(manifest.artifactRefs, "artifactRefs");
  if (manifest.workerCommitSha !== null && !/^[a-f0-9]{40,64}$/u.test(manifest.workerCommitSha)) {
    fail("worker commit provenance is invalid");
  }
}

/** Recomputes the unsigned grant preimage and requires both digest equality and a valid issuer signature. */
function validateGrantSignature(
  grant: RemoteProjectContextGrant,
  cryptography: RemoteProjectContextCryptography,
): void {
  const { grantSha256, signingKeyId, issuerSignature, ...unsigned } = grant;
  const preimage = canonicalRemoteProjectContextGrant(unsigned);
  if (
    cryptography.digest(preimage) !== grantSha256 ||
    !cryptography.verify({ preimage, signingKeyId, issuerSignature })
  ) fail("Project Context Grant signature or digest is invalid");
}

/** Validates positive policy limits and executable-prefix syntax before package processing. */
function validatePolicy(policy: RemoteResultPackagePolicy): void {
  required(policy.policyVersion, "policyVersion");
  positiveInteger(policy.maximumFileCount, "maximumFileCount");
  positiveInteger(policy.maximumFileBytes, "maximumFileBytes");
  positiveInteger(policy.maximumTotalBytes, "maximumTotalBytes");
  positiveInteger(policy.maximumChunkBytes, "maximumChunkBytes");
  positiveInteger(policy.quarantineRetentionMs, "quarantineRetentionMs");
  for (const prefix of policy.allowedExecutablePathPrefixes) normalizeRemoteProjectPath(prefix);
}

/** Excludes only signature metadata and the manifest digest from the canonical signing input. */
function omitManifestSignature(
  manifest: RemoteResultPackageManifest,
): Omit<RemoteResultPackageManifest, "manifestSha256" | "signingKeyId" | "issuerSignature"> {
  const { manifestSha256: _hash, signingKeyId: _key, issuerSignature: _signature, ...unsigned } = manifest;
  return unsigned;
}

/** Matches normalized path components, with the dot prefix granting the entire project-relative tree. */
function pathAllowed(path: string, prefixes: readonly string[]): boolean {
  return prefixes.map(normalizeRemoteProjectPath).some(
    (prefix) => prefix === "." || path === prefix || path.startsWith(`${prefix}/`),
  );
}

/** Requires bounded nonblank references and exact uniqueness without rewriting their text. */
function normalizedOpaqueSet(values: readonly string[], name: string): void {
  for (const value of values) required(value, name);
  if (new Set(values).size !== values.length) fail(`${name} must be unique`);
}

/** Serializes arrays in order and object keys in locale-sorted order for this package protocol's signing preimage. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`).join(",")}}`;
}

/** Requires a sha256-prefixed lowercase digest rather than a bare hash. */
function exactSha256(value: string): void {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) fail("expected canonical SHA-256 digest");
}

/** Bounds manifest reference text to 1024 characters and rejects blank values. */
function required(value: string, name: string): void {
  if (value.trim().length === 0 || value.length > 1024) fail(`${name} is invalid`);
}

/** Requires positive safe integer budgets and generations. */
function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) fail(`${name} must be a positive integer`);
}

/** Allows zero-byte content and epoch timestamps while rejecting negative or unsafe values. */
function nonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} must be non-negative`);
}

/** Raises a package invariant failure before the caller can admit or reconstruct the result. */
function fail(message: string): never {
  throw new RemoteResultPackageInvariantError(message);
}
