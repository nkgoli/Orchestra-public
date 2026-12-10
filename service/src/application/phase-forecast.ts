/**
 * ADR-352: what a phase under review spent, and a forecast for the phase its approval starts. The
 * forecast prices the next phase's planned tasks at what a planned task has cost in the phases
 * after planning that are done or in review, counting everything each spent: its Tasks, extra
 * Tasks, rounds and the Agent's turns while it was current. It is labeled as a forecast, with its
 * basis, range and confidence (PM-107), and it never shows an unknown cost as $0.
 */
import { formatUsd, PLANNING_STAGE_ID, projectPlanActiveStageIds, projectPlanReviews, projectPlanStageReview, type ProjectPlanStage, type ProjectPlanState,
  type UsageTelemetryRecord } from "../domain/index.js";
import { totals, usageByPhase, usageTaskPhase, type UsageAttributionTask, type UsageCostProvenance } from "./usage-dashboard-projection.js";

/** ADR-352: the spend line of a phase review. */
export interface WorkPlanReviewSpend {
  /** What the phase under review spent: its Tasks and the Agent's turns while it was current. */
  readonly phase: {
    readonly requestCount: number;
    readonly totalTokens: number;
    readonly costUsd: string | null;
    readonly costProvenance: UsageCostProvenance;
    /** Tasks filed under the phase. */
    readonly taskCount: number;
  };
  /** The phase approving starts; absent when the phase under review is the last one. */
  readonly next?: WorkPlanPhaseForecast;
}

/** ADR-352: a forecast for the next phase, or why there is none. */
export interface WorkPlanPhaseForecast {
  readonly stageId: string;
  /** Its planned tasks for the Agent or a subagent; the human's own tasks spend no tokens and are left out. */
  readonly plannedTasks: number;
  /** `noPlannedTasks`: nothing planned to price yet; `noHistory`: no phase after planning has spent anything per planned task yet. */
  readonly status: "forecast" | "noPlannedTasks" | "noHistory";
  /** Low from one basis phase, medium from two or three, high from four or more; one step lower when the phases' costs per task differ more than threefold. */
  readonly confidence?: "low" | "medium" | "high";
  /** Expected tokens, with the range from the cheapest and costliest basis phase per planned task when there are two or more. */
  readonly tokens?: { readonly expected: number; readonly low?: number; readonly high?: number };
  /** The same in USD; absent when a basis phase reported no cost at all. */
  readonly costUsd?: { readonly expected: string; readonly low?: string; readonly high?: string };
  /** What a planned task cost in the basis phases: tokens, and USD when the cost is known. */
  readonly perTask?: { readonly tokens: number; readonly costUsd?: string };
  /** How the basis cost was measured; `unknown` means some requests reported no cost, so the forecast may be low. */
  readonly costProvenance?: UsageCostProvenance;
  /** The phases the forecast is based on, their planned tasks and what they spent. */
  readonly basis?: {
    readonly stageIds: readonly string[];
    readonly plannedTasks: number;
    readonly totalTokens: number;
    readonly costUsd: string | null;
  };
}

/** Planned tasks the Agent or a subagent does; the human's own are left out. */
function agentTasks(stage: ProjectPlanStage): number {
  return stage.tasks.filter(({ owner }) => owner !== "you").length;
}

/**
 * A phase under review's spend and the forecast for the phase its approval starts; undefined when it
 * does not wait for review. ADR-359: `stageId` picks one of several waiting phases, the first by default.
 */
export function projectReviewSpend(input: {
  readonly plan: ProjectPlanState;
  readonly tasks: readonly UsageAttributionTask[];
  readonly records: readonly UsageTelemetryRecord[];
  readonly stageId?: string;
}): WorkPlanReviewSpend | undefined {
  const { plan } = input;
  const review = input.stageId === undefined ? projectPlanReviews(plan)[0] : projectPlanStageReview(plan, input.stageId);
  const index = plan.stages.findIndex(({ id }) => id === review?.stageId);
  if (review === undefined || index < 0) return undefined;
  const { phases } = usageByPhase(input.records, plan, input.tasks);
  const reviewed = totals(phases.get(review.stageId)?.records ?? []);
  const phase = {
    requestCount: reviewed.requestCount, totalTokens: reviewed.totalTokens, costUsd: reviewed.costUsd, costProvenance: reviewed.costProvenance,
    taskCount: input.tasks.filter(task => usageTaskPhase(plan, task) === review.stageId).length,
  };
  // ADR-359: the first phase its approval starts, which may be none while another phase it waits beside is unfinished.
  const running = new Set(projectPlanActiveStageIds(plan));
  const approved = { ...plan, stages: plan.stages.map(stage => stage.id === review.stageId
    ? { ...stage, completion: { at: review.submittedAt, by: "human" as const, summary: review.summary, artifacts: review.artifacts } } : stage) };
  const startedId = projectPlanActiveStageIds(approved).find(id => !running.has(id));
  const next = plan.stages.find(({ id }) => id === startedId);
  if (next === undefined) return { phase };
  const plannedTasks = agentTasks(next);
  if (plannedTasks === 0) return { phase, next: { stageId: next.id, plannedTasks, status: "noPlannedTasks" } };
  const basis = plan.stages
    .filter(stage => stage.id !== PLANNING_STAGE_ID && (stage.completion !== undefined || stage.id === review.stageId))
    .map(stage => ({ stage, planned: agentTasks(stage), records: phases.get(stage.id)?.records ?? [] }))
    .filter(({ planned, records }) => planned > 0 && records.length > 0);
  if (basis.length === 0) return { phase, next: { stageId: next.id, plannedTasks, status: "noHistory" } };
  const all = totals(basis.flatMap(({ records }) => records));
  const planned = basis.reduce((sum, { planned: count }) => sum + count, 0);
  const rates = basis.map(({ planned: count, records }) => {
    const spent = totals(records);
    return { tokens: spent.totalTokens / count, cost: spent.costUsd === null ? null : Number(spent.costUsd) / count };
  });
  const ranged = basis.length >= 2;
  const tokenRates = rates.map(({ tokens }) => tokens);
  const costRates = rates.flatMap(({ cost }) => cost === null ? [] : [cost]);
  const costKnown = all.costUsd !== null && costRates.length === rates.length;
  const usd = (value: number) => formatUsd(value) ?? "0.000000";
  return {
    phase,
    next: {
      stageId: next.id, plannedTasks, status: "forecast",
      confidence: forecastConfidence(basis.length, tokenRates),
      tokens: { expected: Math.round(plannedTasks * all.totalTokens / planned),
        ...(ranged ? { low: Math.round(plannedTasks * Math.min(...tokenRates)), high: Math.round(plannedTasks * Math.max(...tokenRates)) } : {}) },
      ...(costKnown ? { costUsd: { expected: usd(plannedTasks * Number(all.costUsd) / planned),
        ...(ranged ? { low: usd(plannedTasks * Math.min(...costRates)), high: usd(plannedTasks * Math.max(...costRates)) } : {}) } } : {}),
      perTask: { tokens: Math.round(all.totalTokens / planned), ...(costKnown ? { costUsd: usd(Number(all.costUsd) / planned) } : {}) },
      costProvenance: all.costProvenance,
      basis: { stageIds: basis.map(({ stage }) => stage.id), plannedTasks: planned, totalTokens: all.totalTokens, costUsd: all.costUsd },
    },
  };
}

/** Confidence from how many phases the forecast rests on, one step lower when their costs per task differ more than threefold. */
function forecastConfidence(phases: number, tokenRates: readonly number[]): "low" | "medium" | "high" {
  const levels = ["low", "medium", "high"] as const;
  let level = phases >= 4 ? 2 : phases >= 2 ? 1 : 0;
  const lowest = Math.min(...tokenRates);
  if (phases >= 2 && (lowest === 0 ? Math.max(...tokenRates) > 0 : Math.max(...tokenRates) / lowest > 3)) level = Math.max(0, level - 1);
  return levels[level]!;
}
