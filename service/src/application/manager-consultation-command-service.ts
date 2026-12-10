/** Creates bounded consultations from exact Manager-authored participants and requirement bindings. Returns activation coordinates only after each consultation is durably created. */
import {
  canonicalize,
  createConsultationSpecification,
  DEFAULT_ADJUSTABLE_LIMITS,
  limitAmount,
  type AdjustableLimitsPort,
  isSubagentId,
  spawnSubagentId,
  subagentProfileId,
  type CanonicalValue,
  type ProjectAgentBinding,
  type RequirementSetState,
} from "../domain/index.js";
import type { ManagerConsultationAction } from "../ports/index.js";
import type { ConsultationAuthority, ConsultationService } from "./consultation-service.js";


/** Addresses one participant in one persisted consultation round. */
export interface ManagerConsultationActivation {
  readonly consultationId: string;
  readonly participantId: string;
  readonly round: number;
}

/** Validates authored consultation scope against the current roster and fixed policy limits. */
export class ManagerConsultationCommandService {
  readonly #consultations: Pick<ConsultationService, "create">;
  readonly #digest: (value: string) => string;
  readonly #uuid: (scope: string) => string;
  readonly #limits: AdjustableLimitsPort;

  /** Retains consultation persistence and deterministic identity/fingerprint functions. */
  constructor(dependencies: {
    readonly consultations: Pick<ConsultationService, "create">;
    readonly digest: (value: string) => string;
    readonly uuid: (scope: string) => string;
    /** ADR-327: the longest consultation (one day by default) is the human's. */
    readonly limits?: AdjustableLimitsPort;
  }) {
    this.#consultations = dependencies.consultations;
    this.#digest = dependencies.digest;
    this.#uuid = dependencies.uuid;
    this.#limits = dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  }

  /** Rejects retired batch commands, resolves exact participants and requirement versions, and creates replay-stable consultations. */
  async apply(input: {
    readonly projectId: string;
    readonly projectRevision: number;
    readonly sourceMessageId: string;
    readonly contextReceiptId: string;
    readonly actions: readonly ManagerConsultationAction[];
    readonly consultants: readonly ProjectAgentBinding[];
    readonly requirementSets: readonly RequirementSetState[];
    readonly createdAt: string;
    readonly authority: ConsultationAuthority;
  }): Promise<readonly ManagerConsultationActivation[]> {
    // ADR-154: retain the historical command vocabulary for a typed rejection,
    // but reject the whole batch before creating even a preceding consultation.
    if (input.actions.some(({ action }) => action === "startPlanningStudio")) {
      throw new Error("MANAGER_PLANNING_STUDIO_RETIRED");
    }
    const activations: ManagerConsultationActivation[] = [];
    for (const action of input.actions) {
      const consultationId = `consultation:${this.#uuid([
        "manager-consultation-v1",
        input.projectId,
        input.sourceMessageId,
        action.clientRef,
      ].join("\0"))}`;
      const requirementSet = input.requirementSets.find(({ id }) => id === action.requirementSetId);
      if (
        requirementSet === undefined ||
        !requirementSet.versions.some(({ id }) => id === action.requirementSetVersionId)
      ) throw new Error("MANAGER_CONSULTATION_REQUIREMENT_VERSION_INVALID");
      const selected = action.participants.map(({ agentId, perspectives }) => {
        const consultant = input.consultants.find(({ id }) => id === subagentProfileId(agentId));
        if (consultant === undefined || consultant.runtimeKind === undefined) {
          throw new Error("MANAGER_CONSULTATION_PARTICIPANT_INVALID");
        }
        // ADR-273: each consultation participant is a subagent spawned from the named profile.
        const subagentId = isSubagentId(agentId) ? agentId : spawnSubagentId(agentId, "consultation", input.sourceMessageId, action.clientRef);
        return {
          logicalAgentId: subagentId,
          assignmentId: `project-consultant:${subagentId}`,
          assignmentGeneration: input.projectRevision,
          responsibilityGeneration: input.projectRevision,
          perspectives: [...perspectives],
        };
      });
      const decision = createConsultationSpecification({
        consultationId,
        projectId: input.projectId,
        purpose: action.purpose,
        question: action.question,
        requirementSetVersionId: action.requirementSetVersionId,
        ...(action.planVersionId === undefined ? {} : { planVersionId: action.planVersionId }),
        templateKind: action.templateKind,
        requiredPerspectives: action.requiredPerspectives,
        participants: selected,
        evidenceRequirements: action.evidenceRequirements,
        outputSchemaId: action.outputSchemaId,
        evidenceSchemaId: action.evidenceSchemaId,
        bounds: action.bounds,
        policyBounds: {
          maxParticipants: 8,
          maxRounds: 3,
          maxTokens: 250_000,
          maxCostMinor: 1_000_000,
          maxWallTimeMs: limitAmount(this.#limits, "consultationHours"),
        },
        stopCondition: action.stopCondition,
        independentCommitRequired: action.independentResponses,
        interactionMode: "independentResponses",
        createdAt: input.createdAt,
      });
      if (decision.status !== "ready") throw new Error(`MANAGER_CONSULTATION_${decision.reason}`);
      await this.#consultations.create({
        consultationId,
        expectedVersion: 0,
        sourceMessageId: input.sourceMessageId,
        contextReceiptId: input.contextReceiptId,
        specification: decision.specification,
        idempotencyKey: `manager-consultation:${this.#uuid(`${consultationId}\0create`)}`,
        idempotencyFingerprint: this.#digest(canonicalize(action as unknown as CanonicalValue)),
      }, input.authority);
      activations.push(...selected.map(({ logicalAgentId }) => ({
        consultationId,
        participantId: logicalAgentId,
        round: 1,
      })));
    }
    return activations;
  }
}
