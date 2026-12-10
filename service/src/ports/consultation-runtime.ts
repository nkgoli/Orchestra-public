/** Defines bounded consultation turns with settled prior responses and optional Task-follow-up context. Consultation output does not itself execute the suggested operation. */
import type {
  ConsultationResponse,
  ConsultationSpecification,
  RequirementSetVersion,
} from "../domain/index.js";

/** Addresses one participant and round with the authored specification and authorized contextual evidence. */
export interface ConsultationTurnInput {
  /** Exact human Task-reply scope. The recipient selects an operation; this turn cannot execute it. */
  readonly humanTaskFollowup?: {
    readonly envelope: import("../domain/index.js").HumanTaskFollowupEnvelope;
    readonly availableActions: readonly import("../domain/index.js").HumanTaskFollowupDecision["action"][];
  };
  readonly tenantId: string;
  readonly projectId: string;
  readonly consultationId: string;
  /** Durable consultation context receipt for project evidence reads. */
  readonly contextReceiptId?: string;
  readonly participantId: string;
  readonly participantName: string;
  readonly participantRole: string;
  readonly round: number;
  readonly specification: ConsultationSpecification;
  readonly requirementVersion?: RequirementSetVersion;
  readonly humanQuestion?: { readonly sourceMessageId: string;
    readonly taskContext?: { readonly workItemId: string; readonly version: number; readonly title: string; readonly description: string;
      readonly submission?: import("../domain/index.js").WorkItemState["submissions"][number];
      readonly sourceReport?: { readonly messageId: string; readonly summary: string } } };
  /** Complete public transcript from settled earlier rounds only. */
  readonly priorResponses: readonly ConsultationResponse[];
}

/** Returns participant-authored findings while the application supplies response identity, attribution and completion time. */
export type ConsultationTurnResult = Omit<
  ConsultationResponse,
  "responseId" | "participantId" | "round" | "completedAt"
>;

/** Executes only the exact participant turn authored by the Project Lead. */
export interface ConsultationExecutorPort {
  /** Runs only the addressed consultation turn and returns its structured response. */
  consult(input: ConsultationTurnInput): Promise<ConsultationTurnResult>;
}
