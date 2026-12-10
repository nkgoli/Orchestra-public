/** ADR-311/312: the shared plan comes from the service projection; the human changes it only through these typed decisions and edits. */
import type { WorkPlanNode, WorkPlanProjection, WorkPlanReview } from '@orchestra/schemas/wire';
export type { WorkPlanCompletion, WorkPlanCriterion, WorkPlanDecision, WorkPlanNode, WorkPlanPhase, WorkPlanPlaybook, WorkPlanProgress, WorkPlanProjection, WorkPlanProposal, WorkPlanReview, WorkPlanTaskCompletion, WorkPlanYourTask } from '@orchestra/schemas/wire';

/** The plan edits the app sends as the human (ADR-311 step 3); the service validates each against the current plan. */
export type ProjectPlanEditOp =
  | { readonly op: "completeTask"; readonly taskId: string; readonly choice?: string; readonly note?: string }
  | { readonly op: "updateTask"; readonly taskId: string; readonly title?: string; readonly owner?: WorkPlanNode["owner"] }
  | { readonly op: "moveTask"; readonly taskId: string; readonly stageId: string; readonly before?: string }
  /** ADR-311 step 4: start the plan from a built-in playbook. */
  | { readonly op: "applyPlaybook"; readonly playbookId: string }
  /** Rename a phase, or change the phases it comes after (ADR-359); both are the human's to choose. */
  | { readonly op: "updateStage"; readonly stageId: string; readonly title?: string; readonly after?: readonly string[] }
  /** Start a project already underway at a later phase; the phases before it count as done. */
  | { readonly op: "startAt"; readonly stageId: string }
  /** Plan mode's direct edits: the plan's title, and adding or deleting a task or a phase. */
  | { readonly op: "setGoal"; readonly goal: string }
  | { readonly op: "addTask"; readonly stageId: string; readonly id: string; readonly title: string; readonly after?: readonly string[] }
  | { readonly op: "removeTask"; readonly taskId: string }
  | { readonly op: "addStage"; readonly id: string; readonly title: string; readonly before?: string }
  | { readonly op: "removeStage"; readonly stageId: string }
  /** Replace a draft plan's phases and tasks with another playbook's. */
  | { readonly op: "switchPlaybook"; readonly playbookId: string };

/** Approve a submitted phase or ask for another round, accept or decline the Agent's proposed change, or edit the plan. */
export type ProjectPlanDecision =
  | {
      readonly kind: "stage";
      readonly expectedVersion: number;
      readonly stageId: string;
      readonly approvalId: string;
      readonly decision: "approve" | "anotherRound";
      readonly feedback?: string;
    }
  | {
      readonly kind: "proposal";
      readonly expectedVersion: number;
      readonly proposalId: string;
      readonly decision: "accept" | "decline";
      readonly reason?: string;
    }
  | { readonly kind: "edit"; readonly expectedVersion: number; readonly ops: readonly ProjectPlanEditOp[] }
  /** ADR-312 Outline: the plan typed as text; the service turns it into edits. */
  | { readonly kind: "outline"; readonly expectedVersion: number; readonly text: string };

/** A plan with Phase 0 alone and nothing in it, which a template starts rather than replaces. */
export const isEmptyPlan = (plan: WorkPlanProjection): boolean =>
  !plan.accepted && plan.review === undefined && plan.phases.length === 1 && plan.phases[0]!.nodes.length === 0;

/** ADR-359: every phase waiting for the human's review, oldest first; an older service sends only `review`. */
export function planReviews(plan: Pick<WorkPlanProjection, "review" | "reviews">): readonly WorkPlanReview[] {
  return plan.reviews ?? (plan.review === undefined ? [] : [plan.review]);
}

/** "Phase N: title" for a phase id, as the board and the conversation name a phase. */
export function phaseName(plan: WorkPlanProjection, stageId: string): string {
  const phase = plan.phases.find(({ id }) => id === stageId);
  return phase === undefined ? stageId : `Phase ${phase.number}: ${phase.title}`;
}
