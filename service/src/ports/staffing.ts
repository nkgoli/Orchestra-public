/**
 * ADR-040 §4 / ADR-041 §6 — the cutover seam.
 *
 * The shape of this port is the enforcement. A successor's grants are *issued*, never
 * *transferred*: there is no parameter here carrying the predecessor's grants, so
 * "reuse what the previous owner had" is not something an implementation can express
 * without inventing a second port and being seen to do it.
 */

/** Grants issued fresh for one successor attempt. */
export interface IssuedGrants {
  readonly grantIds: readonly string[];
  /** The role version the grants were derived from, for the audit record. */
  readonly roleVersion: string;
  readonly issuedAt: string;
}

/** Names the successor, target role and committed generation from which fresh grants must be issued. */
export interface IssueGrantsRequest {
  readonly tenantId: string;
  readonly transitionId: string;
  readonly successorAttemptId: string;
  /** Grants derive from the *target* role, not from anything the predecessor held. */
  readonly targetRoleVersion: string;
  /** Authoritative committed generation; stale materializers must be ignored. */
  readonly grantGeneration: number;
}

/** Materializes fresh successor grants and obsolete-generation revocation after authoritative staffing decisions. */
export interface StaffingGrantPort {
  /** Issues grants from the target role for the exact successor generation. */
  issueGrants(request: IssueGrantsRequest): Promise<IssuedGrants>;
  /**
   * Materialize revocation of the predecessor's obsolete grant generation.
   *
   * This is not the authoritative revoke. The staffing event atomically advances the
   * grant generation with the fence/successor; this post-commit projection is idempotent.
   */
  revokeGrants(request: {
    readonly tenantId: string;
    readonly attemptId: string;
    readonly grantGeneration: number;
  }): Promise<void>;
}

/**
 * The five independent agreements ADR-040 §5 requires before a successor may be admitted.
 *
 * A target's own claim to have taken over is deliberately not among them.
 */
export interface StaffingActivationPort {
  /** Reads independent activation evidence for the committed successor before admission. */
  observeAgreement(request: {
    readonly tenantId: string;
    readonly transitionId: string;
    readonly successorAttemptId: string;
    readonly grantGeneration: number;
  }): Promise<{
    readonly committedStaffingState: boolean;
    readonly contextReceipt: boolean;
    readonly grants: boolean;
    readonly attemptLease: boolean;
    readonly workflowBinding: boolean;
  }>;
}
