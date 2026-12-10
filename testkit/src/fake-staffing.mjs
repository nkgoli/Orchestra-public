/**
 * Fakes for the ADR-040 staffing cutover seam.
 *
 * `FakeStaffingGrants` records the full call history rather than just final state,
 * because the properties worth testing are about *ordering and repetition* — revoke
 * before issue, issue idempotent across a replay — not about what the grant table ends
 * up holding.
 */

export class FakeStaffingGrants {
  /** Every call in order: {kind: "revoke"|"issue", ...}. */
  calls = [];
  #issued = new Map();
  #revoked = new Set();

  /** Record issuance and reuse the existing grants for a successor attempt on replay. */
  async issueGrants({ tenantId, transitionId, successorAttemptId, targetRoleVersion, grantGeneration }) {
    this.calls.push({ kind: "issue", successorAttemptId, targetRoleVersion, grantGeneration });
    const existing = this.#issued.get(successorAttemptId);
    if (existing !== undefined) {
      // A replayed cutover re-issues for the same derived successor. Same grants, not a
      // second set — this is what makes crash recovery safe rather than duplicative.
      return structuredClone(existing);
    }
    const issued = {
      grantIds: [`${successorAttemptId}:grant:1`, `${successorAttemptId}:grant:2`],
      roleVersion: targetRoleVersion,
      issuedAt: "2026-07-25T00:00:00.000Z",
      tenantId,
      transitionId,
    };
    this.#issued.set(successorAttemptId, issued);
    return structuredClone(issued);
  }

  /** Record revocation ordering and mark the predecessor attempt revoked. */
  async revokeGrants({ attemptId, grantGeneration }) {
    this.calls.push({ kind: "revoke", attemptId, grantGeneration });
    this.#revoked.add(attemptId);
  }

  /** Check whether revocation was observed for an attempt. */
  wasRevoked(attemptId) {
    return this.#revoked.has(attemptId);
  }

  /** Return detached grants for a successor or undefined. */
  grantsFor(successorAttemptId) {
    const issued = this.#issued.get(successorAttemptId);
    return issued ? structuredClone(issued) : undefined;
  }

  /** How many distinct successors were ever granted. More than one is a §4 failure. */
  get successorCount() {
    return this.#issued.size;
  }
}

/**
 * Observed activation agreement (§5).
 *
 * Defaults to all five agreeing so a test states only the one it is negating.
 */
export class FakeStaffingActivation {
  #agreement;

  /** Start with every agreement component true, then apply caller overrides. */
  constructor(overrides = {}) {
    this.#agreement = {
      committedStaffingState: true,
      contextReceipt: true,
      grants: true,
      attemptLease: true,
      workflowBinding: true,
      ...overrides,
    };
  }

  /** Replace selected agreement observations without validating real staffing state. */
  set(overrides) {
    this.#agreement = { ...this.#agreement, ...overrides };
  }

  /** Return a fresh copy of the configured activation agreement. */
  async observeAgreement() {
    return { ...this.#agreement };
  }
}
