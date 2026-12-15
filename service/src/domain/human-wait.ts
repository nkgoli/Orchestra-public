/**
 * ADR-337: what waits on the human, since when, and when the human's default goes ahead. A
 * request's clock starts when it reaches the flyout (ADR-321): a phase review when submitted, a
 * plan change when proposed, a question when asked, a takeover when requested, and one of the
 * human's tasks when it opens. Every time comes from committed state, so a restart keeps it. Pure.
 */
import type { ProjectJiraItem } from "./project-jira.js";
import {
  isRoutinePhaseReview,
  projectPlanLatestFiled,
  projectPlanOpenYouTasks,
  projectPlanReviews,
  projectPlanRoundsSince,
  projectPlanTask,
  type ProjectPlanFiledTask,
  type ProjectPlanStageReview,
  type ProjectPlanState,
  type ProjectPlanTask,
} from "./project-plan.js";

/** Stable for the exact review, including recovery between the approval and the plan writes. */
export function oneShotReviewKey(projectId: string, approvalId: string, digest: (input: string) => string): string {
  return `one-shot-review:${digest(`${projectId}\0${approvalId}`).slice(0, 32)}`;
}

/** The flyout's kinds of request. */
export type HumanWaitKind = "review" | "proposal" | "question" | "takeover" | "task";

/** One request waiting on the human. */
export interface HumanWait {
  readonly kind: HumanWaitKind;
  /** Keep the pending review visible to recovery without scheduling an automatic decision. */
  readonly manualOnly?: true;
  /** A routine One shot review or a separately authorized quota takeover. */
  readonly immediate?: true;
  /** The phase approval, proposal, question, Task or planned task it is about. */
  readonly id: string;
  /** When it reached the human. */
  readonly since: string;
}

/** A waiting request and when the human's default goes ahead. */
export interface HumanWaitDeadline extends HumanWait {
  readonly decidesAt: string;
}

/** A filed Task as the waits read it: the plan's view, its takeover request and when its wait began. */
export type HumanWaitItem = ProjectPlanFiledTask & Pick<ProjectJiraItem, "takeover" | "overlay">;

/** The Manager and the decision queue must agree on who handles a submitted phase. */
export function phaseReviewWait(plan: ProjectPlanState, review: ProjectPlanStageReview, mode?: "oneShot" | "guided"): HumanWait {
  const wait = { kind: "review" as const, id: review.approvalId, since: review.submittedAt };
  if (mode === undefined) return wait;
  const stage = plan.stages.find(candidate => candidate.id === review.stageId);
  return mode === "oneShot" && stage && isRoutinePhaseReview(stage, review)
    ? { ...wait, immediate: true } : { ...wait, manualOnly: true };
}

/** Every request waiting on the human, in the flyout's order. A request without a valid time is left out. */
export function projectHumanWaits(input: {
  /** Guided reviews stay in the inbox until the human decides. Other clocks are independent. */
  readonly journeyMode?: "oneShot" | "guided" | undefined;
  /** Only the local user's separate opt-in can arm a takeover for this Manager. */
  readonly automaticManagerId?: string | undefined;
  readonly plan?: ProjectPlanState | undefined;
  readonly items: readonly HumanWaitItem[];
  readonly questions: readonly { readonly questionId: string; readonly askedAt: string }[];
  /** When each filed Task entered its current lifecycle state. */
  readonly stateSince?: ReadonlyMap<string, string>;
}): HumanWait[] {
  const plan = input.plan;
  const waits: HumanWait[] = [
    // ADR-359: each phase waiting for review has its own wait.
    ...(plan === undefined ? [] : projectPlanReviews(plan).map(review => phaseReviewWait(plan, review, input.journeyMode))),
    ...(plan?.proposal === undefined ? [] : [{ kind: "proposal" as const, id: plan.proposal.id, since: plan.proposal.proposedAt }]),
    ...input.questions.map(({ questionId, askedAt }) => ({ kind: "question" as const, id: questionId, since: askedAt })),
    ...input.items.flatMap((item) => item.takeover === undefined || item.overlay === undefined ? []
      : [{ kind: "takeover" as const, id: item.id, since: item.overlay.startedAt,
        ...(input.automaticManagerId && item.takeover.profileId === input.automaticManagerId ? {} : { manualOnly: true as const }) }]),
    ...(plan === undefined ? [] : projectPlanOpenYouTasks(plan, input.items)
      .map((task) => ({ kind: "task" as const, id: task.id, since: openedAt(plan, task, input.items, input.stateSince) }))),
  ];
  return waits.filter(({ since }) => Number.isFinite(Date.parse(since)));
}

/** When each request's default goes ahead after the human's wait of `minutes`. */
export function humanWaitDeadlines(waits: readonly HumanWait[], minutes: number, activeSince?: string): HumanWaitDeadline[] {
  // ADR-337: the wait counts while Orchestra runs and the project is active, so a request that reached the human before the
  // project last became active waits its full time from then.
  const activeAt = activeSince === undefined ? Number.NEGATIVE_INFINITY : Date.parse(activeSince);
  return waits.filter((wait) => !wait.manualOnly).map((wait) => ({ ...wait,
    decidesAt: wait.immediate ? wait.since : new Date(Math.max(Date.parse(wait.since), activeAt) + minutes * 60_000).toISOString() }));
}

/** The requests whose default is due at `now`. */
export function dueHumanWaits(deadlines: readonly HumanWaitDeadline[], now: string): HumanWaitDeadline[] {
  const at = Date.parse(now);
  return deadlines.filter(({ decidesAt }) => Date.parse(decidesAt) <= at);
}

/** A task opens once its phase is active, it is the human's, and every task it comes after is done: the latest of those times. */
function openedAt(plan: ProjectPlanState, task: ProjectPlanTask, items: readonly HumanWaitItem[], stateSince?: ReadonlyMap<string, string>): string {
  // ADR-359: the task's own phase, which may be one of several running.
  const stage = projectPlanTask(plan, task.id)?.stage;
  const filed = projectPlanLatestFiled(items);
  const started = stage === undefined ? undefined : projectPlanRoundsSince(plan, stage.id);
  const times = [...(started === undefined ? [] : [started]), ...(task.yoursSince === undefined ? [] : [task.yoursSince]), ...task.after.flatMap((id) => {
    const before = stage?.tasks.find((candidate) => candidate.id === id);
    if (before?.done !== undefined) return [before.done.at];
    const item = filed.get(id);
    const closed = item === undefined ? undefined : stateSince?.get(item.id);
    return closed === undefined ? [] : [closed];
  })].filter((time) => Number.isFinite(Date.parse(time)));
  return times.reduce((latest, time) => Date.parse(time) > Date.parse(latest) ? time : latest, times[0] ?? "");
}
