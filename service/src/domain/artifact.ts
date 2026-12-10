/** Artifact custody contracts bind captured bytes, scan assessments and check evidence to an exact producer attempt and policy decision. */
export type ArtifactKind =
  | "execution_snapshot"
  | "unified_diff"
  | "log_segment"
  | "log_manifest"
  | "check_evidence"
  | "tool_result"
  | "generated_file"
  | "safe_preview"
  | "other";

export type ArtifactIntegrity = "pending" | "verified" | "failed" | "missing";
export type ArtifactDisposition =
  | "pending"
  | "clean"
  | "restricted"
  | "quarantined"
  | "rejected";
export type CaptureCompleteness =
  | "complete"
  | "partial"
  | "truncated"
  | "outcome_unknown";
export type StrongIsolationProfile = "container_strong" | "microvm_hardened";

/** Identifies the fenced operation that produced the artifact. */
export interface ArtifactProducer {
  readonly actorId: string;
  readonly agentId?: string;
  readonly executorId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly operationId: string;
}

/** Records the work, repository and check coordinates against which these bytes are evidence. */
export interface ArtifactSubject {
  readonly runId: string;
  readonly nodeId?: string;
  readonly workItemId?: string;
  readonly repositorySnapshotId?: string;
  readonly worktreeId?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly treeHash?: string;
  readonly commandHash?: string;
  readonly actionHash?: string;
  readonly environmentFingerprint?: string;
  readonly checkId?: string;
  readonly checkVersion?: number;
  readonly parentArtifactVersionIds?: readonly string[];
}

/** Separates content integrity from disposition and records the scanner and isolation evidence behind its findings. */
export interface ArtifactScanAssessment {
  readonly assessmentId: string;
  readonly integrity: ArtifactIntegrity;
  readonly disposition: ArtifactDisposition;
  readonly secret: "not_detected" | "detected" | "unknown";
  readonly malware: "not_detected" | "detected" | "unknown";
  readonly archive: "safe" | "hazardous" | "not_applicable" | "unknown";
  readonly activeContent: "not_detected" | "detected" | "unknown";
  readonly scannerId: string;
  readonly scannerVersion: string;
  readonly isolationProfile: StrongIsolationProfile;
  readonly isolationAttestationId: string;
  readonly assessedAt: string;
}

/** Immutable content identity and custody metadata; opaqueContentRef locates bytes without embedding them in this record. */
export interface ArtifactVersion {
  readonly artifactId: string;
  readonly versionId: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly tenantId: string;
  readonly projectId: string;
  readonly contentDigest: string;
  readonly byteLength: number;
  readonly detectedMimeType: string;
  readonly encoding?: string;
  readonly opaqueContentRef: string;
  readonly classification: readonly string[];
  readonly allowedDestinations: readonly string[];
  readonly residency: string;
  readonly encryptionKeyRef: string;
  readonly retentionPolicyId: string;
  readonly expiresAt?: string;
  readonly producer: ArtifactProducer;
  readonly subject: ArtifactSubject;
  readonly completeness: CaptureCompleteness;
  readonly scan: ArtifactScanAssessment;
  readonly causalCommandId: string;
  readonly causalEventId: string;
  readonly policyDecisionId: string;
  readonly approvalId?: string;
  readonly createdAt: string;
  readonly deletedAt?: string;
  readonly legalHoldIds: readonly string[];
}
