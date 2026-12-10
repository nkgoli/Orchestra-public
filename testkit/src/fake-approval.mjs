/** Deterministic exact parked action for ADR-013 aggregate/service tests. */
export class FakeApprovalFactory {
  /** Build a requirement-acceptance action with fixed version/hash coordinates and detached overrides. */
  parkedAction(overrides = {}) {
    return {
      kind: "acceptRequirementSet",
      requirementSetId: "requirements-1",
      versionId: "requirements-v1",
      expectedVersion: 2,
      semanticDiffHash: `sha256:${"1".repeat(64)}`,
      impactHash: `sha256:${"2".repeat(64)}`,
      actionHash: `sha256:${"3".repeat(64)}`,
      requestedAction: "Accept Requirement Set version requirements-v1",
      evidenceCoordinate: "requirement-review:requirements-1:requirements-v1",
      ...structuredClone(overrides),
    };
  }
}
