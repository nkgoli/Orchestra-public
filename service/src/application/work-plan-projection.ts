/**
 * ADR-311/312: the planning board's plan, derived from committed state. Each phase lists its
 * sub-nodes in display order: planned tasks, each showing the latest Task that filed it, then
 * Tasks filed under the phase without a planned task. Status, rounds, progress, who is up and
 * each task's execution state are projected here so the renderer only draws them (UI-157).
 */
import { browserCheckScreenshots, projectPlanActiveStageIds, projectPlanOpenYouTasks, projectPlanOutline, projectPlanReviews, projectPlanStagePrerequisites,
  projectPlanStageStatus, projectPlanTask, projectPlanTaskDelivered, projectPlaybook,
  type ProjectDesignDocument, type ProjectDesignState, type ProjectJiraItem, type ProjectJiraProjection,
  type ProjectPlanState, type ProjectPlanTaskCompletion } from "../domain/index.js";
import { projectPlanRounds, projectPlanStageAfter, projectPlanWaitingOnYou } from "./manager-plan-view.js";
import { projectDesignCitations, projectDesignScreensNamed } from "./project-design-view.js";
import type { WorkPlanReviewSpend } from "./phase-forecast.js";

/**
 * Where a planned task's execution stands, stated rather than inferred by the renderer (ADR-312, not started
 * until a Task files it, then queued, running, in review, waiting on you, failed, done, or stopped when its
 * Task was cancelled or closed without doing its work.
 */
export type WorkPlanExecutionState = "notStarted" | "queued" | "running" | "inReview" | "waitingOnYou" | "failed" | "done" | "stopped";

/** Inputs beyond the plan and its Tasks. */
export interface WorkPlanProjectionOptions {
  /** When each Task entered its current lifecycle state, by Task id, for "since". */
  readonly stateSince?: ReadonlyMap<string, string>;
  /** ADR-352: what the first phase under review spent and the next phase's forecast, from the project's usage. */
  readonly reviewSpend?: WorkPlanReviewSpend;
  /** ADR-359: each phase under review's spend, by phase id, when several wait for review. */
  readonly reviewSpends?: ReadonlyMap<string, WorkPlanReviewSpend>;
  /** ADR-360 step 4: the recorded states of the designs the reviews cite, so each shows as it stood when its phase was submitted. */
  readonly designs?: readonly ProjectDesignState[];
}

interface Node {
  readonly key: string;
  readonly title: string;
  readonly owner: "you" | "agent" | "team";
  readonly doneWhen: string;
  after: string[];
  readonly planTaskId?: string;
  readonly workItemId?: string;
  readonly round?: number;
  readonly choices?: readonly string[];
  readonly done?: ProjectPlanTaskCompletion;
}

/** ADR-350: one browser check of a phase's Task, as the review shows it. */
export interface WorkPlanBrowserCheck {
  readonly workItemId: string;
  readonly task: string;
  readonly name: string;
  readonly outcome: "passed" | "failed" | "inconclusive" | "notRun";
  readonly details: string;
  readonly screenshots: readonly { readonly sha256: string; readonly name: string }[];
  /** ADR-360 step 5: the design screen the check's own words cite, at the revision the review shows, drawn beside its screenshots. */
  readonly design?: WorkPlanBrowserCheckDesign;
}

/** ADR-360 step 5: the design, and the screen of it, a browser check says it compared with. */
export interface WorkPlanBrowserCheckDesign {
  readonly name: string;
  readonly title: string;
  /** The revision the review shows, current when the phase was submitted. */
  readonly revision: number;
  /** The screen the check names by id or title; absent when it names none. */
  readonly screen?: { readonly id: string; readonly title: string };
}

/** ADR-350: at most this many browser checks appear on one review. */
export const WORK_PLAN_BROWSER_CHECKS = 24;

/** ADR-360 step 4: one design a phase built from, as its review shows it beside what was built. */
export interface WorkPlanReviewDesign {
  readonly name: string;
  readonly title: string;
  /** The revision current when the phase was submitted for review. */
  readonly revision: number;
  /** The screens the phase's words name, in the design's order; every screen when they name none. */
  readonly screens: readonly { readonly id: string; readonly title: string }[];
  /** The latest revision, when one was saved after the phase was submitted. */
  readonly latestRevision?: number;
  /** The design was removed after the phase was submitted, so it can no longer be drawn. */
  readonly removed?: true;
}

/** ADR-360 step 4: at most this many designs appear on one review, as the wire contract allows, from at most this many it cites. */
export const WORK_PLAN_REVIEW_DESIGNS = 4;
const WORK_PLAN_REVIEW_CITED = 12;

/** ADR-360 step 5: a design a review shows, with its document at the revision shown, so a browser check finds the screen it names. */
export interface WorkPlanReviewDesignDocument {
  readonly design: WorkPlanReviewDesign;
  readonly document: ProjectDesignDocument;
}

/** Tasks filed under plan phases, in filing order. */
function filedUnderPhases(items: readonly ProjectJiraItem[]): ProjectJiraItem[] {
  return items.filter(item => item.request?.stageId !== undefined)
    .sort((a, b) => (a.request!.filedAt ?? "").localeCompare(b.request!.filedAt ?? "") || a.key.localeCompare(b.key) || a.id.localeCompare(b.id));
}

/**
 * ADR-350: the browser checks in the latest report of each Task filed under the phase, in filing
 * order, each with the screenshots it cites. They are the subagents' own reports, never a verdict.
 */
export function projectPlanBrowserChecks(items: readonly ProjectJiraItem[], stageId: string,
  shown: readonly WorkPlanReviewDesignDocument[] = []): readonly WorkPlanBrowserCheck[] {
  return filedUnderPhases(items).filter(item => item.request!.stageId === stageId).flatMap(item => {
    const report = item.submissions.at(-1)?.workReport;
    if (report === undefined) return [];
    return report.checks.filter(check => check.kind === "browser").map(check => {
      const design = browserCheckDesign([check.name, check.details], shown);
      return {
        workItemId: item.id, task: item.title.slice(0, 120), name: check.name, outcome: check.outcome, details: check.details,
        screenshots: browserCheckScreenshots(report, check).map(({ path, sha256 }) => ({ sha256, name: path.slice(path.lastIndexOf("/") + 1) })),
        ...(design === undefined ? {} : { design }),
      };
    });
  }).slice(0, WORK_PLAN_BROWSER_CHECKS);
}

/**
 * ADR-360 step 5: the first design a browser check's own words cite that its review shows, at the
 * revision shown, with the screen those words name. A design removed since is not drawn, so a check
 * citing only that one names none. It says what the subagent compared with, never a verdict.
 */
function browserCheckDesign(words: readonly string[], shown: readonly WorkPlanReviewDesignDocument[]): WorkPlanBrowserCheckDesign | undefined {
  for (const name of projectDesignCitations(words)) {
    const entry = shown.find(({ design }) => design.name === name && design.removed !== true);
    if (entry === undefined) continue;
    const [screen] = projectDesignScreensNamed(entry.document.screens, words);
    return { name, title: entry.design.title, revision: entry.design.revision,
      ...(screen === undefined ? {} : { screen: { id: screen.id, title: screen.title } }) };
  }
  return undefined;
}

/** The words of a Task where it cites designs and names their screens, as its packet's words are read (ADR-360 step 3); a field it lacks adds none. */
function taskWords(item: ProjectJiraItem): string[] {
  const contract = item.executionContract;
  return [item.title, item.description, ...(contract?.acceptanceCriteria ?? []), ...(contract?.evidenceRequirements ?? []),
    contract?.stopCondition, contract?.humanDirection?.followup?.instructions].filter((text): text is string => typeof text === "string");
}

/** ADR-360 step 5: the words of the browser checks in a Task's latest report, where a check names the design screen it compared with. */
function browserCheckWords(item: ProjectJiraItem): string[] {
  return (item.submissions.at(-1)?.workReport?.checks ?? []).filter(check => check.kind === "browser").flatMap(check => [check.name, check.details]);
}

/** ADR-360 step 4: the words a phase's review reads designs from: its filed Tasks' words and browser checks (step 5), then its own plan text. */
function phaseWords(plan: ProjectPlanState, items: readonly ProjectJiraItem[], stageId: string): string[] {
  const stage = plan.stages.find(({ id }) => id === stageId);
  return [...filedUnderPhases(items).filter(item => item.request!.stageId === stageId).flatMap(item => [...taskWords(item), ...browserCheckWords(item)]),
    ...(stage === undefined ? [] : [stage.goal, ...stage.doneWhen, ...stage.tasks.flatMap(task => [task.title, task.doneWhen])])]
    .filter((text): text is string => typeof text === "string");
}

/** ADR-360 step 4: the designs the plan's waiting reviews cite, whose recorded states the caller reads before projecting the plan. */
export function projectPlanReviewDesignNames(plan: ProjectPlanState | undefined, items: readonly ProjectJiraItem[]): readonly string[] {
  if (plan === undefined) return [];
  return [...new Set(projectPlanReviews(plan).flatMap(({ stageId }) => projectDesignCitations(phaseWords(plan, items, stageId)).slice(0, WORK_PLAN_REVIEW_CITED)))];
}

/**
 * ADR-360 step 4: the designs a phase built from, as its review shows them. Each design its
 * filed Tasks or its own plan text cite appears at the revision current when the phase was
 * submitted, with the screens those words name. A design that did not exist then is left out,
 * and one changed or removed since says so. It shows what the words cite, never a verdict.
 * `designs` holds the cited designs' recorded states, removals too.
 */
export function projectPlanReviewDesigns(plan: ProjectPlanState, items: readonly ProjectJiraItem[], stageId: string, submittedAt: string,
  designs: readonly ProjectDesignState[]): readonly WorkPlanReviewDesign[] {
  return projectPlanReviewDesignDocuments(plan, items, stageId, submittedAt, designs).map(({ design }) => design);
}

/** ADR-360 step 5: the designs a review shows, as `projectPlanReviewDesigns` names them, each with its document at the revision shown. */
export function projectPlanReviewDesignDocuments(plan: ProjectPlanState, items: readonly ProjectJiraItem[], stageId: string, submittedAt: string,
  designs: readonly ProjectDesignState[]): readonly WorkPlanReviewDesignDocument[] {
  const words = phaseWords(plan, items, stageId);
  return projectDesignCitations(words).slice(0, WORK_PLAN_REVIEW_CITED).flatMap((name): WorkPlanReviewDesignDocument[] => {
    const history = designs.filter(state => state.name === name).sort((left, right) => left.version - right.version);
    const shown = history.filter(state => state.savedAt <= submittedAt).at(-1);
    if (shown?.document === undefined) return [];
    const latest = history.at(-1)!;
    const named = projectDesignScreensNamed(shown.document.screens, words);
    return [{ document: shown.document, design: { name, title: shown.document.title, revision: shown.version,
      screens: (named.length === 0 ? shown.document.screens : named).map(({ id, title }) => ({ id, title })),
      ...(latest.document === undefined ? { removed: true as const } : latest.version > shown.version ? { latestRevision: latest.version } : {}) } }];
  }).slice(0, WORK_PLAN_REVIEW_DESIGNS);
}

/** The plan as the Work view draws it; absent when the project has no plan. */
export function projectWorkPlan(plan: ProjectPlanState | undefined, jira: ProjectJiraProjection, managerId?: string,
  options: WorkPlanProjectionOptions = {}) {
  if (plan === undefined) return undefined;
  const filedUnder = filedUnderPhases(jira.items);
  // A planned task keeps its id when it moves between phases, so its Tasks join by that id alone.
  const byPlanTask = new Map<string, ProjectJiraItem[]>();
  const unplanned = new Map<string, ProjectJiraItem[]>();
  for (const item of filedUnder) {
    const planTaskId = item.request!.planTaskId;
    if (planTaskId !== undefined && projectPlanTask(plan, planTaskId) !== undefined) byPlanTask.set(planTaskId, [...byPlanTask.get(planTaskId) ?? [], item]);
    else unplanned.set(item.request!.stageId!, [...unplanned.get(item.request!.stageId!) ?? [], item]);
  }
  const nodeOfTask = new Map<string, string>();
  const byId = new Map(jira.items.map(item => [item.id, item]));
  const phases = plan.stages.map((stage, number) => {
    const nodes: { node: Node; items: readonly ProjectJiraItem[] }[] = [];
    for (const task of stage.tasks) {
      const items = byPlanTask.get(task.id) ?? [];
      const latest = items.at(-1);
      for (const item of items) nodeOfTask.set(item.id, `plan:${task.id}`);
      nodes.push({ items, node: { key: `plan:${task.id}`, title: task.title, owner: task.owner, doneWhen: task.doneWhen,
        after: task.after.map(id => `plan:${id}`), planTaskId: task.id,
        ...(task.choices === undefined ? {} : { choices: [...task.choices] }), ...(task.done === undefined ? {} : { done: { ...task.done } }),
        ...(latest === undefined ? {} : { workItemId: latest.id, round: taskRound(latest) }) } });
    }
    for (const item of unplanned.get(stage.id) ?? []) {
      nodeOfTask.set(item.id, `task:${item.id}`);
      nodes.push({ items: [item], node: { key: `task:${item.id}`, title: item.title.slice(0, 120),
        owner: managerId !== undefined && item.assignedTo?.id === managerId ? "agent" : "team", doneWhen: "", after: [],
        workItemId: item.id, round: taskRound(item) } });
    }
    return { stage, number, nodes };
  });
  // Filed Tasks also come after the Tasks of the same phase they depend on.
  for (const { nodes } of phases) {
    const keys = new Set(nodes.map(({ node }) => node.key));
    for (const { node, items } of nodes) {
      const dependencies = items.flatMap(item => item.dependencyWorkItemIds).map(id => nodeOfTask.get(id))
        .filter((key): key is string => key !== undefined && key !== node.key && keys.has(key));
      node.after = [...new Set([...node.after, ...dependencies])];
    }
  }
  // A You task is asked once the tasks it comes after are done.
  const yours = projectPlanOpenYouTasks(plan, jira.items);
  const asked = new Set(yours.map(({ id }) => id));
  // A planned task is done when its Task closes having delivered its work, or, for a You task, when the human completes it.
  const done = (nodes: readonly { node: Node }[]) => nodes.filter(({ node }) => {
    const item = node.workItemId === undefined ? undefined : byId.get(node.workItemId);
    return node.done !== undefined || (item !== undefined && projectPlanTaskDelivered(item));
  }).length;
  /** Each node's execution in its phase, with the phase's own summary: counts by state, and what it starts after. */
  const executed = phases.map(({ stage, nodes }) => {
    const active = projectPlanStageStatus(plan, stage.id) === "active";
    const states = nodes.map(({ node }) => nodeExecution(node, node.workItemId === undefined ? undefined : byId.get(node.workItemId),
      active && node.planTaskId !== undefined && asked.has(node.planTaskId), options.stateSince));
    const counts: Partial<Record<WorkPlanExecutionState, number>> = {};
    for (const { state } of states) counts[state] = (counts[state] ?? 0) + 1;
    const status = projectPlanStageStatus(plan, stage.id);
    // ADR-359: a phase not running waits for its unfinished prerequisites; phase is the last of them, as the board said before.
    const waiting = status !== "next" && status !== "later" ? [] : projectPlanStagePrerequisites(plan, stage.id)
      .map(id => plan.stages.findIndex(candidate => candidate.id === id)).filter(number => number >= 0 && plan.stages[number]!.completion === undefined)
      .sort((left, right) => left - right);
    return { states, execution: { counts,
      ...(waiting.length === 0 ? {} : { startsAfter: { phase: waiting.at(-1)!, approval: waiting.every(number => plan.stages[number]!.gate === "human"),
        ...(waiting.length > 1 ? { phases: waiting } : {}) } }) } };
  });
  const reviews = projectPlanReviews(plan).map((review, position) => {
    // ADR-360 step 4: the design screens the phase built from, beside what it built; step 5: a browser check names the screen it compared with.
    const shown = projectPlanReviewDesignDocuments(plan, jira.items, review.stageId, review.submittedAt, options.designs ?? []);
    // ADR-350: what the phase's Tasks tried in the browser; the phase takes no new work while it waits.
    const browserChecks = projectPlanBrowserChecks(jira.items, review.stageId, shown);
    return { stageId: review.stageId, approvalId: review.approvalId, summary: review.summary,
      submittedAt: review.submittedAt, artifacts: [...review.artifacts], criteria: review.criteria.map(criterion => ({ ...criterion })),
      ...((previews) => previews.length === 0 ? {} : { previews })(previewArtifacts(review.artifacts)),
      ...(browserChecks.length === 0 ? {} : { browserChecks }),
      ...(shown.length === 0 ? {} : { designs: shown.map(({ design }) => design) }),
      // ADR-352: what the phase spent and what the phases its approval starts may cost.
      ...((spend) => spend === undefined ? {} : { spend })(options.reviewSpends?.get(review.stageId) ?? (position === 0 ? options.reviewSpend : undefined)) };
  });
  const proposal = plan.proposal;
  return {
    version: plan.version, goal: plan.goal, guardrails: [...plan.guardrails], accepted: plan.acceptedAt !== undefined,
    // The playbook the plan came from, and whether it changed since, so switching can warn before losing changes.
    ...(plan.playbook === undefined ? {} : { playbook: { id: plan.playbook.id, title: projectPlaybook(plan.playbook.id)?.title ?? plan.playbook.id,
      changed: plan.version > plan.playbook.version } }),
    activeStageId: plan.activeStageId ?? null, activeStageIds: [...projectPlanActiveStageIds(plan)], waitingOnYou: [...projectPlanWaitingOnYou(plan, jira.items)],
    progress: { done: phases.reduce((sum, { nodes }) => sum + done(nodes), 0), total: phases.reduce((sum, { nodes }) => sum + nodes.length, 0) },
    phases: phases.map(({ stage, number, nodes }, index) => ({
      id: stage.id, number, title: stage.title, goal: stage.goal, doneWhen: [...stage.doneWhen], gate: stage.gate,
      roundLimit: stage.roundLimit, status: projectPlanStageStatus(plan, stage.id)!, rounds: projectPlanRounds(plan, jira.items, stage.id),
      ...(index === 0 ? {} : { after: [...projectPlanStageAfter(plan, stage.id)] }),
      progress: { done: done(nodes), total: nodes.length }, execution: executed[index]!.execution,
      nodes: nodes.map(({ node }, position) => ({ ...node, after: [...node.after], execution: executed[index]!.states[position]! })),
      ...(stage.completion === undefined ? {} : { completion: { at: stage.completion.at, by: stage.completion.by, artifacts: [...stage.completion.artifacts],
        ...(stage.completion.headCommit === undefined ? {} : { headCommit: stage.completion.headCommit }),
        ...(stage.completion.byDefault === true ? { byDefault: true as const } : {}) } }),
    })),
    decisions: plan.decisions.slice(-10).map(decision => ({ ...decision })),
    // ADR-359: every phase waiting for review; review is the first, for readers of one.
    ...(reviews.length === 0 ? {} : { review: reviews[0]!, reviews }),
    ...(proposal === undefined ? {} : { proposal: { proposalId: proposal.id, summary: proposal.summary, proposedAt: proposal.proposedAt } }),
    // ADR-312: the plan as outline text for the Outline tab; the service parses what the human types.
    outline: projectPlanOutline(plan),
    // ADR-311 step 3: the human's open tasks in the active phases, answered in the conversation once the tasks they come after are done.
    ...(yours.length === 0 ? {} : { yourTasks: yours.map(task => ({ taskId: task.id, stageId: projectPlanTask(plan, task.id)!.stage.id, title: task.title,
      doneWhen: task.doneWhen, ...(task.choices === undefined ? {} : { choices: [...task.choices] }) })) }),
  };
}

/**
 * One planned task's execution from its latest Task: a Task waiting on the human's input or
 * approval, or blocked, says so before its lifecycle does (as the project status answer
 * classifies them). An unfiled task of yours waits on you once you are asked it: its phase runs
 * and the tasks it comes after are done.
 */
function nodeExecution(node: Node, item: ProjectJiraItem | undefined, asked: boolean, stateSince?: ReadonlyMap<string, string>):
  { readonly state: WorkPlanExecutionState; readonly since?: string } {
  if (item === undefined) {
    if (node.done !== undefined) return { state: "done" };
    return { state: node.owner === "you" && asked ? "waitingOnYou" : "notStarted" };
  }
  // A Task closed without delivering its work is not done: stopped (settled as WONT_DO) or failed.
  if (item.state === "CLOSED") return { state: projectPlanTaskDelivered(item) ? "done" : item.latestResolution?.code === "FAILED" ? "failed" : "stopped" };
  if (item.state === "CANCELLED") return { state: "stopped" };
  const since = (state: WorkPlanExecutionState, from = stateSince?.get(item.id)) => from === undefined ? { state } : { state, since: from };
  if (item.attention === "NEEDS_INPUT" || item.waitKind === "USER_INPUT" || item.waitKind === "APPROVAL") return since("waitingOnYou", item.overlay?.startedAt);
  if (item.attention === "BLOCKED" || item.reconciliationRequired) return since("failed", item.overlay?.startedAt);
  if (item.state === "IN_PROGRESS") return since("running");
  if (item.state === "VERIFYING" || item.state === "RESOLVED") return since("inReview");
  return since("queued");
}

/** ADR-311 step 4: what the review offers to play, from the artifacts named "Preview: what to play" (a path such as preview/ is not one). */
function previewArtifacts(artifacts: readonly string[]): string[] {
  return artifacts.flatMap(artifact => {
    const named = /^preview\s*(?:[:–—-]\s*(.*))?$/iu.exec(artifact.trim());
    return named === null ? [] : [named[1]?.trim() || "The latest build"];
  });
}

/** Which attempt at the result a Task is on: each submission ends one, and being sent back starts the next. */
function taskRound(item: ProjectJiraItem): number {
  const working = item.state === "READY" || item.state === "CLAIMED" || item.state === "IN_PROGRESS";
  return Math.max(1, item.submissions.length + (working ? 1 : 0));
}
