/** Defines subject-scoped cockpit reads and typed human commands. UI actions carry version and authority coordinates rather than directly mutating projected state. */
/** Pairs a projection payload with its version for transport and client validation. */
export interface CockpitProjectionRecord {
  readonly version: number;
  readonly projection: unknown;
  /** Authenticated feed boundary sampled before this projection; older services may omit it. */
  readonly feedCursor?: string;
}

/** Reads only the views requested within the authenticated subject and optional project scope. */
export interface CockpitProjectionPort {
  /** Loads a subject-scoped projection, returning absence when no state is available. */
  read(request: { readonly tenantId: string; readonly subjectId: string; readonly projectId?: string; readonly views?: readonly CockpitDetailView[];
    readonly historyViews?: readonly CockpitDetailView[] }): Promise<CockpitProjectionRecord | undefined>;
}

/** Enumerates admitted cockpit actions and the exact concurrency, hash or generation fields required by each command. */
export type CockpitCommand =
  | { readonly kind: "approvalDecision"; readonly approvalId: string; readonly expectedVersion: number; readonly decision: "approve" | "deny" | "request_changes"; readonly actionHash: string; readonly reasonRef?: { readonly type: string; readonly id: string; readonly version?: number }; readonly changesRef?: { readonly type: string; readonly id: string; readonly version?: number }; readonly idempotencyKey: string }
  | { readonly kind: "attentionDecision"; readonly attentionId: string; readonly expectedGeneration: number; readonly projectId: string; readonly authorizationGeneration: string; readonly decision: "approve" | "reject"; readonly idempotencyKey: string }
  | { readonly kind: "intervention"; readonly verb: "pause" | "resume" | "stop" | "retry" | "changePriority" | "changeBudget" | "reassign"; readonly targetId: string; readonly expectedVersion: number; readonly idempotencyKey: string; readonly projectId: string; readonly authorizationGeneration: string }
  | { readonly kind: "promotion"; readonly sourceEventId: string; readonly sourceMessageId: string; readonly promotionKind: string; readonly idempotencyKey: string }
  | { readonly kind: "memoryPreview"; readonly recordId: string; readonly expectedVersion: number; readonly verb: string; readonly idempotencyKey: string; readonly projectId: string; readonly authorizationGeneration: string }
  | { readonly kind: "memoryCuration"; readonly recordId: string; readonly expectedVersion: number; readonly verb: string; readonly actionHash: string; readonly eventPosition: string; readonly policyVersion: string; readonly idempotencyKey: string; readonly projectId: string; readonly authorizationGeneration: string }
  | { readonly kind: "desktopStop"; readonly idempotencyKey: string }
  | { readonly kind: "canvasAction"; readonly actionId: "openRequirement" | "reviewChangeImpact" | "openWorkItem" | "inspectEvidence" | "decideApproval" | "pauseRun" | "requestReplan"; readonly targetId: string; readonly expectedVersion: number; readonly sourceCoordinate: string; readonly canvasPayloadHash: string; readonly idempotencyKey: string; readonly projectId: string; readonly authorizationGeneration: string };

/** Dispatches authenticated typed actions to application handlers instead of editing read models. */
export interface CockpitCommandPort {
  /** Returns the accepted command identity for the addressed tenant and subject. */
  dispatch(request: { readonly tenantId: string; readonly subjectId: string; readonly command: CockpitCommand }): Promise<{ readonly commandId: string }>;
}
import type { CockpitDetailView } from "@orchestra/schemas/wire/views";
