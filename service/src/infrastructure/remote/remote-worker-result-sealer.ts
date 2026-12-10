/** Seal a captured worker result against its registered route, context grant and source package. The signed manifest and notification-bound submission reference content-addressed chunks for origin-side validation. */
// P9-12 — worker-side signed Result Package sealing for a materialized remote Attempt.

import {
  STANDARD_SINGLE_FILE_BYTES,
  createRemoteResultPackageManifest,
  createRemoteResultPackageSubmission,
  type RemoteProjectContextCryptography,
  type RemoteProjectContextGrant,
  type RemoteProjectPackageManifest,
  type RemoteResultPackageManifest,
  type RemoteResultPackagePolicy,
  type RemoteResultPackageSubmission,
} from "../../domain/index.js";
import type {
  RemoteAgentBackendRoute,
  RemoteWorkerResultWorkspacePort,
} from "../../ports/index.js";

export interface RemoteWorkerResultCollectionRequest {
  readonly attemptId: string;
  readonly manifestId: string;
  readonly taskNotificationMessageId: string;
  readonly chunkByteLimit: number;
  readonly checkpointId: string | null;
  readonly outputSummarySha256: string;
  readonly checkRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly workerCommitSha: string | null;
}

export interface RemoteWorkerSealedResult {
  readonly manifest: RemoteResultPackageManifest;
  readonly submission: RemoteResultPackageSubmission;
  readonly chunks: ReadonlyMap<string, Uint8Array>;
}

export interface RemoteWorkerResultCollector {
  registerWorkspace(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
  }): Promise<void>;
  collect(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly request: RemoteWorkerResultCollectionRequest;
  }): Promise<RemoteWorkerSealedResult>;
}

interface WorkspaceAuthority {
  readonly route: RemoteAgentBackendRoute;
  readonly grant: RemoteProjectContextGrant;
  readonly projectPackage: RemoteProjectPackageManifest;
}

/** Identify result authority, collection and content failures before a package is submitted. */
export class RemoteWorkerResultSealerError extends Error {
  override readonly name = "RemoteWorkerResultSealerError";
}

/** Retain exact workspace authorities and create signed result manifests from bounded workspace snapshots. */
export class RemoteWorkerResultSealer implements RemoteWorkerResultCollector {
  readonly #workspace: RemoteWorkerResultWorkspacePort;
  readonly #cryptography: RemoteProjectContextCryptography;
  readonly #policyFor: (grant: RemoteProjectContextGrant) => RemoteResultPackagePolicy;
  readonly #nowUnixMs: () => number;
  readonly #authorities = new Map<string, WorkspaceAuthority>();

  /** Inject the workspace reader, signing implementation and policy/clock used when sealing results. */
  constructor(options: {
    readonly workspace: RemoteWorkerResultWorkspacePort;
    readonly cryptography: RemoteProjectContextCryptography;
    readonly policyFor?: (grant: RemoteProjectContextGrant) => RemoteResultPackagePolicy;
    readonly nowUnixMs?: () => number;
  }) {
    this.#workspace = options.workspace;
    this.#cryptography = options.cryptography;
    this.#policyFor = options.policyFor ?? defaultPolicy;
    this.#nowUnixMs = options.nowUnixMs ?? Date.now;
  }

  /** Require matching route/grant/package coordinates and refuse changes to an already registered authority’s grant or package digest. */
  async registerWorkspace(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
  }): Promise<void> {
    if (!coordinatesMatch(input.route, input.grant, input.projectPackage)) {
      fail("REMOTE_RESULT_WORKSPACE_AUTHORITY_INVALID");
    }
    const key = authorityKey(input.route, input.grant.attemptId);
    const prior = this.#authorities.get(key);
    if (
      prior !== undefined &&
      (prior.grant.grantSha256 !== input.grant.grantSha256 ||
        prior.projectPackage.manifestSha256 !== input.projectPackage.manifestSha256)
    ) fail("REMOTE_RESULT_WORKSPACE_AUTHORITY_CHANGED");
    this.#authorities.set(key, {
      route: structuredClone(input.route),
      grant: structuredClone(input.grant),
      projectPackage: structuredClone(input.projectPackage),
    });
  }

  /** Resolve exact registered authority, capture its result, compile chunks and create the signed manifest plus typed submission metadata. */
  async collect(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly request: RemoteWorkerResultCollectionRequest;
  }): Promise<RemoteWorkerSealedResult> {
    const authority = this.#authorities.get(
      authorityKey(input.route, input.request.attemptId),
    );
    if (
      authority === undefined ||
      !sameRoute(authority.route, input.route) ||
      authority.grant.attemptId !== input.request.attemptId
    ) fail("REMOTE_RESULT_WORKSPACE_NOT_FOUND");
    validateCollectionRequest(input.request);
    const snapshot = await this.#workspace.captureResult({
      organizationId: input.route.organizationId,
      projectId: input.route.projectId,
      attemptId: input.request.attemptId,
      grant: authority.grant,
      projectPackage: authority.projectPackage,
      checkpointId: input.request.checkpointId,
      outputSummarySha256: input.request.outputSummarySha256,
      checkRefs: input.request.checkRefs,
      evidenceRefs: input.request.evidenceRefs,
      artifactRefs: input.request.artifactRefs,
      workerCommitSha: input.request.workerCommitSha,
    });
    const compiled = compileEntries(
      snapshot.entries,
      input.request.chunkByteLimit,
      this.#cryptography,
    );
    const manifest = createRemoteResultPackageManifest({
      manifest: {
        manifestId: input.request.manifestId,
        organizationId: authority.grant.organizationId,
        projectId: authority.grant.projectId,
        taskId: authority.grant.taskId,
        workItemId: authority.grant.workItemId,
        attemptId: authority.grant.attemptId,
        assignmentGeneration: authority.grant.assignmentGeneration,
        workerNodeId: authority.grant.workerNodeId,
        workerPeerId: authority.grant.workerPeerId,
        runtimeId: authority.grant.runtimeId,
        leaseId: authority.grant.leaseId,
        leaseGeneration: authority.grant.leaseGeneration,
        contextGrantId: authority.grant.grantId,
        contextGrantVersion: authority.grant.grantVersion,
        contextGrantSha256: authority.grant.grantSha256,
        projectPackageManifestSha256: authority.projectPackage.manifestSha256,
        baseRepositoryId: authority.grant.baseRepositoryId,
        baseRevision: authority.grant.baseRevision,
        workspaceId: snapshot.workspaceId,
        workspaceManifestSha256: snapshot.workspaceManifestSha256,
        checkpointId: snapshot.checkpointId,
        resultingTreeSha256: snapshot.resultingTreeSha256,
        outputSummarySha256: snapshot.outputSummarySha256,
        checkRefs: snapshot.checkRefs,
        evidenceRefs: snapshot.evidenceRefs,
        artifactRefs: snapshot.artifactRefs,
        entries: compiled.entries,
        chunkByteLimit: input.request.chunkByteLimit,
        policyVersion: authority.grant.policyVersion,
        workerCommitSha: snapshot.workerCommitSha,
        createdAtUnixMs: this.#nowUnixMs(),
      },
      grant: authority.grant,
      policy: this.#policyFor(authority.grant),
      cryptography: this.#cryptography,
    });
    const submission = createRemoteResultPackageSubmission({
      attemptId: manifest.attemptId,
      leaseId: manifest.leaseId,
      leaseGeneration: manifest.leaseGeneration,
      resultManifestId: manifest.manifestId,
      resultManifestSha256: manifest.manifestSha256,
      taskNotificationMessageId: input.request.taskNotificationMessageId,
      baseRevision: manifest.baseRevision,
      resultingTreeSha256: manifest.resultingTreeSha256,
      submittedAtUnixMs: this.#nowUnixMs(),
    });
    return { manifest, submission, chunks: compiled.chunks };
  }
}

/** Represent deletions without content and chunk added/modified bytes by digest, rejecting a digest collision with different bytes. */
function compileEntries(
  values: Awaited<ReturnType<RemoteWorkerResultWorkspacePort["captureResult"]>>["entries"],
  chunkByteLimit: number,
  cryptography: RemoteProjectContextCryptography,
): {
  readonly entries: RemoteResultPackageManifest["entries"];
  readonly chunks: ReadonlyMap<string, Uint8Array>;
} {
  const chunks = new Map<string, Uint8Array>();
  const entries = values.map((entry) => {
    if (entry.operation === "deleted") {
      return {
        normalizedRelativePath: entry.normalizedRelativePath,
        operation: entry.operation,
        byteLength: 0,
        contentSha256: null,
        baseContentSha256: entry.baseContentSha256,
        chunkSha256: [],
        executable: false,
        classification: entry.classification,
      };
    }
    if (entry.bytes === null) fail("REMOTE_RESULT_CONTENT_MISSING");
    const digests: string[] = [];
    for (let offset = 0; offset < entry.bytes.byteLength; offset += chunkByteLimit) {
      const bytes = entry.bytes.slice(offset, offset + chunkByteLimit);
      const digest = cryptography.digest(bytes);
      const prior = chunks.get(digest);
      if (prior !== undefined && !Buffer.from(prior).equals(Buffer.from(bytes))) {
        fail("REMOTE_RESULT_CHUNK_COLLISION");
      }
      chunks.set(digest, bytes);
      digests.push(digest);
    }
    return {
      normalizedRelativePath: entry.normalizedRelativePath,
      operation: entry.operation,
      byteLength: entry.bytes.byteLength,
      contentSha256: cryptography.digest(entry.bytes),
      baseContentSha256: entry.baseContentSha256,
      chunkSha256: digests,
      executable: entry.executable,
      classification: entry.classification,
    };
  });
  return { entries, chunks };
}

/** Bound result file/count/chunk limits by the grant’s result budget and retain its classification and executable-path scope. */
function defaultPolicy(grant: RemoteProjectContextGrant): RemoteResultPackagePolicy {
  return {
    policyVersion: grant.policyVersion,
    maximumFileCount: 4_096,
    maximumFileBytes: STANDARD_SINGLE_FILE_BYTES,
    maximumTotalBytes: Math.min(grant.budgets.resultLimitBytes, 256 * 1024 * 1024),
    maximumChunkBytes: 1024 * 1024,
    allowedClassifications: [grant.classification],
    allowedExecutablePathPrefixes: grant.writePaths,
    quarantineRetentionMs: 30 * 24 * 60 * 60 * 1_000,
  };
}

/** Bound required identifiers, require the summary digest spelling and cap each result chunk at one MiB. */
function validateCollectionRequest(request: RemoteWorkerResultCollectionRequest): void {
  for (const value of [
    request.attemptId,
    request.manifestId,
    request.taskNotificationMessageId,
    request.outputSummarySha256,
  ]) {
    if (value.trim().length === 0 || value.length > 512) {
      fail("REMOTE_RESULT_COLLECTION_REQUEST_INVALID");
    }
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(request.outputSummarySha256)) {
    fail("REMOTE_RESULT_COLLECTION_REQUEST_INVALID");
  }
  if (
    !Number.isSafeInteger(request.chunkByteLimit) ||
    request.chunkByteLimit < 1 ||
    request.chunkByteLimit > 1024 * 1024
  ) fail("REMOTE_RESULT_COLLECTION_REQUEST_INVALID");
}

/** Match worker, project, runtime, lease and context/package digests before registering result authority. */
function coordinatesMatch(
  route: RemoteAgentBackendRoute,
  grant: RemoteProjectContextGrant,
  projectPackage: RemoteProjectPackageManifest,
): boolean {
  return route.organizationId === grant.organizationId &&
    route.projectId === grant.projectId &&
    route.workerNodeId === grant.workerNodeId &&
    route.workerPeerId === grant.workerPeerId &&
    route.runtimeId === grant.runtimeId &&
    route.leaseId === grant.leaseId &&
    route.leaseGeneration === grant.leaseGeneration &&
    route.contextGrantSha256 === grant.grantSha256 &&
    projectPackage.manifestSha256 === grant.projectPackageManifestSha256;
}

/** Identify one attempt’s worker route and lease generation in the process-local authority map. */
function authorityKey(route: RemoteAgentBackendRoute, attemptId: string): string {
  return [
    route.organizationId,
    route.projectId,
    route.workerPeerId,
    route.runtimeId,
    route.leaseId,
    route.leaseGeneration,
    route.contextGrantSha256,
    attemptId,
  ].join("\0");
}

/** Compare the complete serialized route, including property order, before result collection. */
function sameRoute(left: RemoteAgentBackendRoute, right: RemoteAgentBackendRoute): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Raise a stable worker-result sealing error without embedding package bytes. */
function fail(code: string): never {
  throw new RemoteWorkerResultSealerError(code);
}
