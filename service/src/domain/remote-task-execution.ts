/** Validates the authored remote placement and portable path syntax without choosing or contacting a worker. */
import {
  REMOTE_PROJECT_CONTEXT_MODES,
  type RemoteProjectContextMode,
} from "./remote-project-context.js";

/**
 * Exact Project Lead-authored placement for one executable Task.
 *
 * This value is part of the durable Task execution contract. Orchestra may
 * validate and transport it, but must never synthesize a worker, runtime, or
 * transfer mode on the Project Lead's behalf (FR-REMOTE-002/004/007).
 */
export interface RemoteTaskExecutionPlacement {
  readonly executionBackendId: string;
  readonly workerNodeId: string;
  readonly workerPeerId: string;
  readonly runtimeId: string;
  readonly capabilityId: string;
  readonly contextMode: RemoteProjectContextMode;
  readonly contextModeReasonRef: string;
  /** Portable project-relative paths. Required for partial/incremental modes. */
  readonly packagePaths?: readonly string[];
  /** Portable project-relative paths the remote runtime may read. */
  readonly readPaths: readonly string[];
  /** Portable project-relative paths the remote runtime may mutate. */
  readonly writePaths: readonly string[];
  /** Required when contextMode is gitNative. Never contains a credential. */
  readonly repositoryRef?: string;
  /** Immutable source revision selected by the Project Lead. */
  readonly baseRevision: string;
  /** Parent Project Package for an incremental transfer. */
  readonly parentPackageId?: string;
  readonly selectionExplanation: string;
  readonly policyVersion: string;
}

/** Requires exact runtime coordinates and the fields needed by each transfer mode; rejects duplicate or nonportable paths. */
export function validateRemoteTaskExecutionPlacement(
  placement: RemoteTaskExecutionPlacement,
): void {
  for (const [label, value] of [
    ["executionBackendId", placement.executionBackendId],
    ["workerNodeId", placement.workerNodeId],
    ["workerPeerId", placement.workerPeerId],
    ["runtimeId", placement.runtimeId],
    ["capabilityId", placement.capabilityId],
    ["contextModeReasonRef", placement.contextModeReasonRef],
    ["baseRevision", placement.baseRevision],
    ["selectionExplanation", placement.selectionExplanation],
    ["policyVersion", placement.policyVersion],
  ] as const) {
    requireRemoteText(value, label);
  }
  if (!placement.executionBackendId.startsWith("remote:")) {
    throw new Error("remote execution backend ID must use the remote namespace");
  }
  if (!REMOTE_PROJECT_CONTEXT_MODES.includes(placement.contextMode)) {
    throw new Error("remote project context mode is invalid");
  }
  const packagePaths = placement.packagePaths ?? [];
  if (
    (placement.contextMode === "partial" ||
      placement.contextMode === "incremental") &&
    packagePaths.length === 0
  ) {
    throw new Error("partial and incremental remote execution require package paths");
  }
  if (
    placement.contextMode === "gitNative" &&
    placement.repositoryRef === undefined
  ) {
    throw new Error("Git-native remote execution requires a repository reference");
  }
  if (
    placement.contextMode === "incremental" &&
    placement.parentPackageId === undefined
  ) {
    throw new Error("incremental remote execution requires a parent package");
  }
  if (placement.readPaths.length === 0 || placement.writePaths.length === 0) {
    throw new Error("remote execution requires explicit read and write paths");
  }
  for (const path of [
    ...packagePaths,
    ...placement.readPaths,
    ...placement.writePaths,
  ]) {
    validatePortableProjectPath(path);
  }
  if (
    new Set(packagePaths).size !== packagePaths.length ||
    new Set(placement.readPaths).size !== placement.readPaths.length ||
    new Set(placement.writePaths).size !== placement.writePaths.length
  ) {
    throw new Error("remote execution path lists must not contain duplicates");
  }
  if (placement.repositoryRef !== undefined) {
    requireRemoteText(placement.repositoryRef, "repositoryRef");
  }
  if (placement.parentPackageId !== undefined) {
    requireRemoteText(placement.parentPackageId, "parentPackageId");
  }
}

/** Accepts the project root marker or normalized slash-separated relative paths; filesystem containment is enforced elsewhere. */
function validatePortableProjectPath(value: string): void {
  requireRemoteText(value, "project path");
  if (value === ".") return;
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/u.test(value) ||
    value.includes("\\") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("remote execution paths must be normalized project-relative paths");
  }
}

/** Bounds placement text and rejects blank values or NUL before it enters the durable execution contract. */
function requireRemoteText(value: string, label: string): void {
  if (value.trim().length === 0 || value.includes("\0") || value.length > 2_048) {
    throw new Error(`remote execution ${label} is invalid`);
  }
}
