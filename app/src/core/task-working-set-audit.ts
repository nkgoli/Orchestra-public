/**
 * Content-minimized ADR-115 lineage prepared for human inspection.
 *
 * This view intentionally excludes checkpoint labels, summaries, next actions,
 * workspace bodies, prompts, provider output, and hidden reasoning. The client
 * derives only bounded counts and integrity coordinates from the verified service
 * audit response.
 */
export interface TaskWorkingSetAuditView {
  readonly taskId: string;
  readonly latestSequence: number;
  readonly truncatedBeforeSequence: number | null;
  readonly checkpoints: readonly TaskWorkingSetCheckpointAuditView[];
  readonly rehydrations: readonly TaskWorkingSetRehydrationAuditView[];
  readonly transitions: readonly TaskWorkingSetTransitionAuditView[];
}

/** Checkpoint custody, coverage and counts for the human lineage view, excluding the checkpoint body. */
export interface TaskWorkingSetCheckpointAuditView {
  readonly sequence: number;
  readonly checkpointId: string;
  readonly predecessorCheckpointId: string | null;
  readonly checkpointManifestSha256: string;
  readonly coveredSourceHash: string;
  readonly sourceFromSequence: number;
  readonly sourceThroughSequence: number;
  readonly taskVersion: number;
  readonly attemptId: string;
  readonly assignmentGeneration: number;
  readonly leaseGeneration: number;
  readonly fence: number;
  readonly logicalAgentId: string;
  readonly runtimeProfileId: string;
  readonly modelProfileId: string;
  readonly contextReceiptId: string;
  readonly createdAtUnixMs: number;
  readonly retentionExpiresAtUnixMs: number;
  readonly subjectRevisionCount: number;
  readonly unresolvedItemCount: number;
  readonly unknownSideEffectCount: number;
  readonly changedResourceCount: number;
  readonly integrityMethod: "signature" | "installationAuthenticated";
  readonly integrityAlgorithm: "Ed25519" | "installationAuthenticated";
}

/** Receipt coordinates and optional invalidation counts showing how continuity was admitted into a later context. */
export interface TaskWorkingSetRehydrationAuditView {
  readonly eventId: string;
  readonly receiptId: string;
  readonly receiptHash: string;
  readonly checkpointId: string;
  readonly checkpointSequence: number;
  readonly checkpointManifestSha256: string;
  readonly taskVersion: number;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly destination: string;
  readonly createdAt: string;
  readonly authorizationGeneration: number;
  readonly invalidationDetailAvailable: boolean;
  readonly changedAuthorityCount: number | null;
  readonly staleMemberCount: number | null;
  readonly changedResourceWarningCount: number | null;
  readonly integrityAlgorithm: "Ed25519";
}

/** Task lifecycle coordinates aligned with checkpoint history, without replaying submission content. */
export interface TaskWorkingSetTransitionAuditView {
  readonly eventId: string;
  readonly taskVersion: number;
  readonly action: string;
  readonly lifecycle: string;
  readonly occurredAt: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly assignmentGeneration: number;
  readonly ownerId: string | null;
  readonly submissionId: string | null;
}
