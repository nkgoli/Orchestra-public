/** Defines committed Project Lead authority and exact-binding validation. Replacing the Lead and staffing cutover share one atomic boundary. */
import type {
  AppendDomainEventRequest,
  AppendDomainEventResult,
} from "./event-store.js";
import type {
  CommittedDomainEvent,
  ProjectLeadAssignmentRef,
  ProjectLeadTurnBinding,
} from "../domain/index.js";

/** Distinguishes an existing identical Lead command from a conflicting key or absent receipt. */
export type ProjectLeadReceiptLookup =
  | { readonly status: "deduplicated"; readonly event: CommittedDomainEvent }
  | { readonly status: "idempotencyConflict" }
  | undefined;

/**
 * Project Lead event authority. Replacement includes the ADR-040 cutover so both
 * authority changes commit or neither does.
 */
export interface ProjectLeadStorePort {
  /** Reads the project's authoritative Lead event history within tenant scope. */
  load(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly CommittedDomainEvent[]>;

  /** Looks up the exact scoped command fingerprint before applying another Lead transition. */
  lookupReceipt(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly idempotencyKey: string;
    readonly idempotencyFingerprint: string;
  }): Promise<ProjectLeadReceiptLookup>;

  /** Commits a Lead event with ordinary version and idempotency checks. */
  append(
    request: AppendDomainEventRequest,
  ): Promise<AppendDomainEventResult>;

  /** Commits Lead replacement together with the exact staffing and grant-generation transition. */
  replaceAtStaffingCutover(input: {
    readonly leadAppend: AppendDomainEventRequest;
    readonly staffing: {
      readonly transitionId: string;
      readonly expectedVersion: number;
      readonly predecessorAttemptId: string;
      readonly successorAttemptId: string;
      readonly sourceRoleVersion: string;
      readonly targetRoleVersion: string;
      readonly grantGeneration: number;
    };
  }): Promise<AppendDomainEventResult>;
}

/** Server-derived roster/assignment lookup. */
export interface ProjectLeadEligibilityPort {
  /** Resolves current roster eligibility against the expected assignment and responsibility generations. */
  resolve(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly assignmentId: string;
    readonly expectedAssignmentGeneration: number;
    readonly expectedResponsibilityGeneration: number;
    readonly requiredResponsibility: "projectLead";
    readonly policyVersion: string;
  }): Promise<
    | {
        readonly status: "eligible";
        readonly assignment: ProjectLeadAssignmentRef;
        readonly currentAttemptId?: string;
      }
    | {
        readonly status: "ineligible";
        readonly reason:
          | "NOT_IN_ROSTER"
          | "ASSIGNMENT_INACTIVE"
          | "RESPONSIBILITY_INACTIVE"
          | "GENERATION_CHANGED"
          | "POLICY_DENIED";
      }
  >;
}

/** Validates a committed, signed receipt against the exact current Lead binding. */
export interface ProjectLeadContextReceiptPort {
  /** Checks the turn receipt against the exact current Lead binding before disclosure. */
  validate(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly turn: ProjectLeadTurnBinding;
  }): Promise<boolean>;
}
