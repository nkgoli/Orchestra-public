/** Synthetic check-evidence records use fixed scope, digests, timestamps, and outcomes for work-item tests. */

/** Build check evidence with deterministic generated IDs unless an explicit ID is supplied. */
export class FakeCheckEvidenceFactory {
  #next = 1;

  /** Return a passing evidence fixture with shallow overrides; no real check or isolation verification occurs. */
  create(overrides = {}) {
    const id = overrides.id ?? `evidence-${this.#next++}`;
    return {
      id,
      schemaId: "urn:test:evidence:v1",
      contentHash: `sha256:${"d".repeat(64)}`,
      tenantId: "tenant-1",
      projectId: "project-1",
      classification: ["internal"],
      retentionPolicyId: "retention-1",
      workItemId: "work-item-1",
      workItemVersion: 1,
      checkKey: "tests",
      checkVersion: 1,
      subjectKind: "commit",
      subjectHash: `sha256:${"a".repeat(64)}`,
      actionHash: `sha256:${"b".repeat(64)}`,
      toolId: "test-runner",
      toolVersion: "1.0.0",
      environmentFingerprint: `sha256:${"c".repeat(64)}`,
      effectiveIsolation: "container_strong",
      producer: { kind: "agent", id: "agent-owner" },
      agentAttemptId: "attempt-1",
      executorId: "executor-1",
      fence: 1,
      verifier: { kind: "agent", id: "agent-verifier" },
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      outcome: "passed",
      logArtifactRefs: ["artifact-log-1"],
      causalCommandId: "command-1",
      policyDecisionId: "policy-1",
      quarantined: false,
      ...overrides,
    };
  }
}
