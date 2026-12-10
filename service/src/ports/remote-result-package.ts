/** Worker result capture: materialize the granted project package in an isolated workspace and capture the attempt's file operations. */
import type {
  RemoteProjectContextGrant,
  RemoteProjectPackageManifest,
  RemoteResultFileOperation,
} from "../domain/index.js";

/** Describes one normalized file operation with its base hash, bytes and classification. */
export interface RemoteWorkerResultEntry {
  readonly normalizedRelativePath: string;
  readonly operation: RemoteResultFileOperation;
  readonly bytes: Uint8Array | null;
  readonly baseContentSha256: string | null;
  readonly executable: boolean;
  readonly classification: string;
}

/** Binds captured file operations and evidence references to the worker workspace and resulting tree. */
export interface RemoteWorkerResultSnapshot {
  readonly workspaceId: string;
  readonly workspaceManifestSha256: string;
  readonly checkpointId: string | null;
  readonly resultingTreeSha256: string;
  readonly outputSummarySha256: string;
  readonly checkRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly workerCommitSha: string | null;
  readonly entries: readonly RemoteWorkerResultEntry[];
}

/** Carries an admitted package file into the worker workspace with executable and classification metadata. */
export interface RemoteWorkerMaterializedFile {
  readonly normalizedRelativePath: string;
  readonly bytes: Uint8Array;
  readonly executable: boolean;
  readonly classification: string;
}

/** Worker-owned isolated workspace. It receives no origin path or Git credential. */
export interface RemoteWorkerResultWorkspacePort {
  /** Creates a worker-owned workspace from the exact context grant and project package. */
  materializeProjectPackage(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly attemptId: string;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
    readonly files: readonly RemoteWorkerMaterializedFile[];
  }): Promise<{
    readonly workspaceId: string;
    readonly workspaceManifestSha256: string;
    readonly workspacePath: string;
  }>;

  /** Captures the worker result against its granted base and supplied evidence coordinates. */
  captureResult(input: {
    readonly organizationId: string;
    readonly projectId: string;
    readonly attemptId: string;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
    readonly checkpointId: string | null;
    readonly outputSummarySha256: string;
    readonly checkRefs: readonly string[];
    readonly evidenceRefs: readonly string[];
    readonly artifactRefs: readonly string[];
    readonly workerCommitSha: string | null;
  }): Promise<RemoteWorkerResultSnapshot>;
}
