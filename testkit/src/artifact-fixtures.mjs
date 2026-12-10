/** Overridable artifact records contain synthetic identities and scan assertions; they are test data, not verified attestations. */

/** Build a digest-shaped repeated-character fixture; this does not hash content. */
export const sha256 = (character) => `sha256:${character.repeat(64)}`;

/** Build an artifact version linked to synthetic producer, subject, custody, and scan metadata. */
export function artifactVersion(overrides = {}) {
  return {
    artifactId: "artifact-1",
    versionId: "artifact-version-1",
    version: 1,
    kind: "log_segment",
    tenantId: "tenant-1",
    projectId: "project-1",
    contentDigest: sha256("b"),
    byteLength: 12,
    detectedMimeType: "text/plain",
    encoding: "utf-8",
    opaqueContentRef: "c".repeat(64),
    classification: ["internal"],
    allowedDestinations: [],
    residency: "local-us",
    encryptionKeyRef: "key-1",
    retentionPolicyId: "retention-1",
    producer: {
      actorId: "user-1",
      executorId: "runner-1",
      attemptId: "attempt-1",
      fence: 7,
      operationId: "operation-1",
    },
    subject: {
      runId: "run-1",
      workItemId: "work-1",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    },
    completeness: "complete",
    scan: {
      assessmentId: "assessment-1",
      integrity: "verified",
      disposition: "clean",
      secret: "not_detected",
      malware: "not_detected",
      archive: "not_applicable",
      activeContent: "not_detected",
      scannerId: "scanner-1",
      scannerVersion: "1.0.0",
      isolationProfile: "container_strong",
      isolationAttestationId: "attestation-1",
      assessedAt: "2026-06-01T00:00:00.000Z",
    },
    causalCommandId: "command-1",
    causalEventId: "event-0",
    policyDecisionId: "policy-1",
    createdAt: "2026-06-01T00:00:00.000Z",
    legalHoldIds: [],
    ...overrides,
  };
}

/** Yield each supplied value as a newly created buffer for streamed-ingestion tests. */
export async function* byteChunks(...values) {
  for (const value of values) yield Buffer.from(value);
}
