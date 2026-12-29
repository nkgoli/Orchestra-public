/** PM-125. Detect an accepted One shot plan that lost its next Manager turn.
 * A wake asks the current Manager to consult the plan. It cannot file work,
 * resume a stopped attempt, approve anything or choose an owner. */
import { projectPlanActiveStageIds, projectPlanLatestFiled, projectPlanOpenYouTasks, projectPlanReviews, projectPlanTaskDelivered,
  type ProjectJiraItem, type ProjectPlanState } from "../domain/index.js";
import { projectPlanRounds } from "./manager-plan-view.js";

export const ONE_SHOT_IDLE_PREFIX = "one-shot-idle:";

/** Use only changes in actual completion or phase activation to allow another
 * wake. A reply, plan edit, retry counter or service restart is not progress. */
export function oneShotIdleSource(input: {
  readonly mode: "oneShot" | "guided" | undefined;
  readonly plan: ProjectPlanState | undefined;
  readonly items: readonly ProjectJiraItem[];
  readonly held: boolean;
}, digest: (value: string) => string): string | undefined {
  const { plan, items } = input;
  if (input.mode !== "oneShot" || input.held || !plan?.acceptedAt || plan.proposal || projectPlanReviews(plan).length) return;
  const active = new Set(projectPlanActiveStageIds(plan));
  if (!active.size) return;
  const tasks = items.filter(item => item.level === "task");
  if (tasks.some(item => item.reconciliationRequired || item.takeover ||
    (item.state !== "CLOSED" && item.state !== "CANCELLED"))) return;
  if (projectPlanOpenYouTasks(plan, tasks).length) return;
  const filed = projectPlanLatestFiled(tasks);
  const progress: string[] = [];
  // A phase can have no planned tasks. Same-phase fixes can also be filed without
  // a planned task id. Count each delivered Task once, regardless of later edits.
  for (const item of tasks) {
    if (!item.request?.stageId || !active.has(item.request.stageId) || item.request.planTaskId) continue;
    if (!projectPlanTaskDelivered(item)) return;
    progress.push(JSON.stringify([item.request.stageId, item.id]));
  }
  for (const stage of plan.stages) {
    if (!active.has(stage.id)) continue;
    const done: string[] = [];
    for (const task of stage.tasks) {
      const latest = filed.get(task.id);
      if (latest && !projectPlanTaskDelivered(latest)) return;
      if (task.done || latest) done.push(task.id);
    }
    // Exhaustion is a decision for the Manager's existing recovery path. A
    // fully delivered phase can still be submitted after its last round.
    if (done.length < stage.tasks.length && projectPlanRounds(plan, tasks, stage.id) >= stage.roundLimit) return;
    progress.push(JSON.stringify([stage.id, stage.roundsSince ?? plan.roundsSince, done.sort()]));
  }
  return ONE_SHOT_IDLE_PREFIX + digest(JSON.stringify([plan.projectId, plan.acceptedAt, progress.sort()])).slice(0, 32);
}
