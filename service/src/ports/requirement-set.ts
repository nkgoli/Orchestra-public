/** Separates requirement hashing and acceptance evidence from domain transitions. Plan materialization reads its requirement binding through an authoritative port. */
import type {
  JsonValue,
  PlanRequirementBindingDecision,
  PlanRequirementBindingInput,
  RequirementChangeImpact,
  RequirementSetVersion,
} from "../domain/index.js";

/** Runtime crypto stays outside the domain; callers provide canonical JSON values. */
export interface RequirementHasherPort {
  /** Hashes the supplied canonical JSON value using the configured runtime implementation. */
  hash(value: JsonValue): string;
}

/** Collects source, criterion, approval and policy evidence needed to decide requirement acceptance. */
export interface RequirementAcceptanceGuardPort {
  /** Evaluates the exact proposed version and change impact without performing acceptance itself. */
  evaluate(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly version: RequirementSetVersion;
    readonly impact: Omit<
      RequirementChangeImpact,
      "impactHash" | "semanticDiffHash"
    >;
  }): Promise<{
    readonly missingRequiredSourceKeys: readonly string[];
    readonly invalidCriterionKeys: readonly string[];
    readonly policyHold: boolean;
    readonly requiredApprovalsSatisfied: boolean;
    readonly unknownImpactBlocks: boolean;
  }>;
}

/** Authoritative read boundary used by Plan materialization. */
export interface RequirementSetBindingPort {
  /** Checks whether a Plan still binds the authoritative requirement state. */
  validatePlanBinding(
    input: PlanRequirementBindingInput,
  ): Promise<PlanRequirementBindingDecision>;
}
