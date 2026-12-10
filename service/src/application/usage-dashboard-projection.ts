/** REQ-1/FR-COST-003: server-authored usage dashboard aggregation. Sums only trustworthy cost figures, labels every provenance, and never invents a benchmark or a guessed zero. */
import { projectPlanStageStatus, subagentProfileId } from "../domain/index.js";
import type {
  ProjectJiraSource,
  ProjectPlanStageStatus,
  ProjectPlanState,
  UsageTelemetryRecord,
  UsageProvider,
} from "../domain/index.js";

/** Dashboard time ranges exposed to the client. */
export type UsageRange = "24h" | "7d" | "30d" | "all";

/** Published model metadata with its source and freshness; absent when unknown. */
export interface UsageModelMetadata {
  readonly pricing: {
    readonly inputUsdPerMillion: number;
    readonly outputUsdPerMillion: number;
    readonly source: string;
    readonly updatedAt: string;
  } | null;
  readonly contextLength: number | null;
  readonly capabilities: readonly string[];
  readonly source: string | null;
  readonly updatedAt: string | null;
}

/** Resolve published metadata for one provider/model; absence is explicit, never fabricated. */
export interface UsageModelMetadataPort {
  lookup(
    provider: UsageProvider,
    model: string,
  ): Promise<UsageModelMetadata | undefined>;
}

/** How much to trust an aggregate cost figure. */
export type UsageCostProvenance = "providerReported" | "estimated" | "unknown" | "localZero";

/** One aggregated cost/token total with its provenance label. */
export interface UsageTotals {
  readonly requestCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** ADR-347: cache reads, cache writes and reasoning (already inside output), so views can show the token mix. */
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly costUsd: string | null;
  readonly costProvenance: UsageCostProvenance;
  readonly unknownCostRequestCount: number;
  readonly estimatedCostRequestCount: number;
  readonly providerReportedCostRequestCount: number;
  readonly localZeroCostRequestCount: number;
}

/** ADR-347: the range's totals plus the share of input the providers served from their caches. */
export interface UsageSummary extends UsageTotals {
  /** Cache reads ÷ (uncached input + cache reads + cache writes); null when the range has no input. */
  readonly cacheReadShare: number | null;
}

/** One trend bucket. ADR-347: every interval of the range appears, an interval without requests with zero counts. */
export interface UsageTrendBucket {
  readonly bucketStart: string;
  readonly requestCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: string | null;
}

/** Provider-level breakdown. */
export interface UsageProviderBreakdown extends UsageTotals {
  readonly provider: UsageProvider;
  /** ADR-347: this provider's share of the range's tokens. */
  readonly tokenShare: number;
}

/** Model-level breakdown with published metadata and freshness. */
export interface UsageModelBreakdown extends UsageTotals {
  readonly provider: UsageProvider;
  readonly model: string;
  /** ADR-347: this model's share of the range's tokens. */
  readonly tokenShare: number;
  readonly pricing: UsageModelMetadata["pricing"];
  readonly contextLength: number | null;
  readonly capabilities: readonly string[];
  readonly metadataSource: string | null;
  readonly metadataUpdatedAt: string | null;
}

/** ADR-347: the same-length period just before the range, and how the range changed from it. */
export interface UsageComparison {
  readonly since: string;
  readonly until: string;
  readonly requestCount: number;
  readonly totalTokens: number;
  readonly costUsd: string | null;
  readonly costProvenance: UsageCostProvenance;
  /** (range − previous) ÷ previous; null when the previous period has none to compare with. */
  readonly requestCountChange: number | null;
  readonly totalTokensChange: number | null;
  /** Null unless both periods have a spend figure and the previous one is above zero. */
  readonly costChange: number | null;
}

/** ADR-347: who spent the range's tokens — the Agent, consultations, the busiest Tasks and the rest. */
export interface UsageWorkBreakdown {
  readonly kind: "agent" | "consultations" | "task" | "otherTasks" | "unattributed";
  /** The Task for a `task` row. */
  readonly taskId?: string;
  /** The Task's title as Work shows it, when the Task could be read. */
  readonly title?: string;
  /** How many Tasks an `otherTasks` row rolls up. */
  readonly taskCount?: number;
  readonly requestCount: number;
  readonly totalTokens: number;
  readonly costUsd: string | null;
  readonly costProvenance: UsageCostProvenance;
  readonly tokenShare: number;
}

/** The fields every spend row shares: what it spent and its share of the range's tokens. */
interface UsageSpendRow {
  readonly requestCount: number;
  readonly totalTokens: number;
  readonly costUsd: string | null;
  readonly costProvenance: UsageCostProvenance;
  readonly tokenShare: number;
}

/**
 * ADR-352: the range's spend by plan phase, in plan order, then what fell outside the plan. A
 * phase counts its Tasks and the Agent's own turns while it was the current phase.
 */
export interface UsagePhaseBreakdown extends UsageSpendRow {
  readonly kind: "phase" | "outsidePlan";
  readonly stageId?: string;
  /** "Phase N", numbered from 0 in plan order. */
  readonly number?: number;
  readonly title?: string;
  readonly status?: ProjectPlanStageStatus;
  /** Tasks with spend in the range. */
  readonly taskCount: number;
  /** How many of the requests were the Agent's own turns. */
  readonly agentRequestCount: number;
}

/**
 * ADR-352: the range's spend by subagent profile: each Task's tokens go to the profile whose
 * subagent owned it when they were spent. The Agent's own turns and the Tasks it took itself,
 * consultations, profiles since removed from the team and measurements without an owner have rows
 * of their own.
 */
export interface UsageProfileBreakdown extends UsageSpendRow {
  readonly kind: "profile" | "agent" | "consultations" | "removedProfiles" | "unattributed";
  readonly profileId?: string;
  /** The profile's name as the team shows it. */
  readonly name?: string;
  /** How many removed profiles a `removedProfiles` row rolls up. */
  readonly profileCount?: number;
  /** The models its measurements ran, busiest first. */
  readonly models: readonly string[];
  readonly taskCount: number;
}

/** ADR-352: a Task as spend attribution needs it. */
export interface UsageAttributionTask {
  readonly id: string;
  /** The phase its request was filed under. */
  readonly stageId?: string;
  /** The planned task it files: it counts toward the phase holding that planned task now, as the plan shows it. */
  readonly planTaskId?: string;
  /** Who owned it from when, oldest first: its assignment generations. */
  readonly owners?: readonly { readonly ownerId: string; readonly assignedAt: string }[];
}

/** ADR-352: what the phase and profile views attribute the range's measurements to. */
export interface UsageAttribution {
  /** The project's plan; without one there is no phase view. */
  readonly plan?: ProjectPlanState;
  readonly tasks: readonly UsageAttributionTask[];
  /** The Agent's ID and the human-set subagent profiles, for the profile view. */
  readonly team?: {
    readonly managerId?: string;
    readonly profiles: readonly { readonly id: string; readonly name: string }[];
  };
}

/** Provider account/runtime facts are additive to the project-local telemetry projection. */
export interface UsageProviderAccount {
  readonly provider: UsageProvider;
  readonly scope: "apiKey" | "localRuntime";
  readonly status: "available" | "notConfigured" | "unavailable";
  readonly usageUsd: string | null;
  readonly usagePeriod: "daily" | "weekly" | "monthly" | "all" | "observed" | null;
  readonly limitUsd: string | null;
  readonly remainingUsd: string | null;
  readonly limitReset: "daily" | "weekly" | "monthly" | null;
  readonly source: string;
  readonly updatedAt: string | null;
  readonly detail: string | null;
}

/** The complete server-authored dashboard projection. */
export interface UsageDashboardProjection {
  readonly version: number;
  readonly range: UsageRange;
  readonly generatedAt: string;
  readonly summary: UsageSummary;
  readonly trends: readonly UsageTrendBucket[];
  readonly providers: readonly UsageProviderBreakdown[];
  readonly models: readonly UsageModelBreakdown[];
  readonly providerAccounts?: readonly UsageProviderAccount[];
  readonly comparison?: UsageComparison;
  readonly work?: readonly UsageWorkBreakdown[];
  /** ADR-352: present when the project has a plan. */
  readonly phases?: readonly UsagePhaseBreakdown[];
  /** ADR-352: present when the project's Tasks and team could be read. */
  readonly profiles?: readonly UsageProfileBreakdown[];
}

/** Read Task titles for the busiest Tasks; a Task that cannot be read is simply missing from the map. */
export type UsageTaskTitles = (taskIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

const RANGE_MS: Readonly<Record<Exclude<UsageRange, "all">, number>> = {
  "24h": DAY_MS,
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
};

/** The most trend buckets a projection carries; older intervals stay in the totals. */
const TREND_BUCKET_LIMIT = 400;

/** ADR-347: the busiest Tasks listed by name; the rest roll up into one row. */
export const USAGE_WORK_TASK_LIMIT = 8;

/** The longest Task title a work row carries. */
const WORK_TITLE_LIMIT = 160;

/** Inclusive lower bound for a range, or undefined for all time. */
export function usageRangeSince(range: UsageRange, now: number): string | undefined {
  if (range === "all") return undefined;
  return new Date(now - RANGE_MS[range]).toISOString();
}

/** ADR-347: the same-length period ending where the range begins, or undefined for all time. */
export function usagePreviousRange(range: UsageRange, now: number): { readonly since: string; readonly until: string } | undefined {
  if (range === "all") return undefined;
  return { since: new Date(now - 2 * RANGE_MS[range]).toISOString(), until: new Date(now - RANGE_MS[range]).toISOString() };
}

/** Build the dashboard from stored measurements and published model metadata. */
export async function buildUsageDashboard(input: {
  readonly records: readonly UsageTelemetryRecord[];
  readonly range: UsageRange;
  readonly now: number;
  readonly metadata: UsageModelMetadataPort;
  readonly providerAccounts?: readonly UsageProviderAccount[];
  /** ADR-347: the measurements of the period just before the range; omitted for all time. */
  readonly previousRecords?: readonly UsageTelemetryRecord[];
  /** ADR-347: names the busiest Tasks in the work breakdown. */
  readonly taskTitles?: UsageTaskTitles;
  /** ADR-352: the plan, Tasks and team behind the phase and profile views. */
  readonly attribution?: UsageAttribution;
}): Promise<UsageDashboardProjection> {
  const totalsOfRange = totals(input.records);
  const summary: UsageSummary = { ...totalsOfRange, cacheReadShare: cacheReadShare(totalsOfRange) };
  const providers = providerBreakdowns(input.records, summary.totalTokens);
  const models = await modelBreakdowns(input.records, input.metadata, summary.totalTokens);
  const previous = usagePreviousRange(input.range, input.now);
  return {
    version: 1,
    range: input.range,
    generatedAt: new Date(input.now).toISOString(),
    summary,
    trends: trendBuckets(input.records, input.range, input.now),
    providers,
    models,
    ...(input.providerAccounts === undefined ? {} : { providerAccounts: input.providerAccounts }),
    ...(previous === undefined || input.previousRecords === undefined ? {}
      : { comparison: comparison(summary, totals(input.previousRecords), previous) }),
    work: await workBreakdown(input.records, summary.totalTokens, input.taskTitles),
    ...(input.attribution?.plan === undefined ? {}
      : { phases: phaseBreakdown(input.records, input.attribution.plan, input.attribution.tasks, summary.totalTokens) }),
    ...(input.attribution === undefined ? {} : { profiles: profileBreakdown(input.records, input.attribution, summary.totalTokens) }),
  };
}

/** Sum tokens and trustworthy costs, tracking each provenance count. */
export function totals(records: readonly UsageTelemetryRecord[]): UsageTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let cost = 0;
  let hasCost = false;
  let unknown = 0;
  let estimated = 0;
  let providerReported = 0;
  let localZero = 0;
  for (const record of records) {
    inputTokens += record.inputTokens ?? 0;
    outputTokens += record.outputTokens ?? 0;
    cacheReadTokens += record.cacheReadTokens ?? 0;
    cacheWriteTokens += record.cacheWriteTokens ?? 0;
    reasoningTokens += record.reasoningTokens ?? 0;
    totalTokens += record.totalTokens ?? 0;
    if (typeof record.costUsd === "string" && Number.isFinite(Number(record.costUsd))) {
      cost += Number(record.costUsd);
      hasCost = true;
    }
    if (record.costProvenance === "unknown") unknown += 1;
    else if (record.costProvenance === "estimated") estimated += 1;
    else if (record.costProvenance === "providerReported") providerReported += 1;
    else localZero += 1;
  }
  return {
    requestCount: records.length,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    costUsd: hasCost ? cost.toFixed(6) : null,
    costProvenance: summaryProvenance({ unknown, estimated, providerReported, localZero }),
    unknownCostRequestCount: unknown,
    estimatedCostRequestCount: estimated,
    providerReportedCostRequestCount: providerReported,
    localZeroCostRequestCount: localZero,
  };
}

/** Label the aggregate: any unknown makes the total incomplete; otherwise the weakest known source wins. */
function summaryProvenance(counts: {
  readonly unknown: number;
  readonly estimated: number;
  readonly providerReported: number;
  readonly localZero: number;
}): UsageCostProvenance {
  if (counts.unknown > 0) return "unknown";
  if (counts.estimated > 0) return "estimated";
  if (counts.providerReported > 0) return "providerReported";
  if (counts.localZero > 0) return "localZero";
  return "unknown";
}

/** A part of a whole as a ratio with four decimals; zero when there is no whole. */
function share(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : 0;
}

/** ADR-347: cache reads as a share of every input token, or null when nothing was read. */
function cacheReadShare(total: UsageTotals): number | null {
  const input = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens;
  return input > 0 ? share(total.cacheReadTokens, input) : null;
}

/** ADR-347: (current − previous) ÷ previous with four decimals; null when there is no previous amount. */
function change(current: number, previous: number): number | null {
  return previous > 0 ? Math.round(((current - previous) / previous) * 10_000) / 10_000 : null;
}

/** ADR-347: compare the range with the period before it. */
function comparison(
  current: UsageTotals,
  previous: UsageTotals,
  period: { readonly since: string; readonly until: string },
): UsageComparison {
  return {
    since: period.since,
    until: period.until,
    requestCount: previous.requestCount,
    totalTokens: previous.totalTokens,
    costUsd: previous.costUsd,
    costProvenance: previous.costProvenance,
    requestCountChange: change(current.requestCount, previous.requestCount),
    totalTokensChange: change(current.totalTokens, previous.totalTokens),
    costChange: current.costUsd === null || previous.costUsd === null ? null : change(Number(current.costUsd), Number(previous.costUsd)),
  };
}

/** Group every recorded provider, ordered by usage so the busiest routes appear first. */
function providerBreakdowns(
  records: readonly UsageTelemetryRecord[],
  rangeTokens: number,
): readonly UsageProviderBreakdown[] {
  const groups = new Map<UsageProvider, UsageTelemetryRecord[]>();
  for (const record of records) {
    const group = groups.get(record.provider);
    if (group === undefined) groups.set(record.provider, [record]);
    else group.push(record);
  }
  return [...groups.entries()]
    .map(([provider, measurements]) => {
      const total = totals(measurements);
      return { provider, ...total, tokenShare: share(total.totalTokens, rangeTokens) };
    })
    .sort((left, right) => right.totalTokens - left.totalTokens || left.provider.localeCompare(right.provider));
}

/** Group by provider/model and join published metadata. */
async function modelBreakdowns(
  records: readonly UsageTelemetryRecord[],
  metadata: UsageModelMetadataPort,
  rangeTokens: number,
): Promise<readonly UsageModelBreakdown[]> {
  const groups = new Map<string, { provider: UsageProvider; model: string; records: UsageTelemetryRecord[] }>();
  for (const record of records) {
    const key = `${record.provider}\u0000${record.model}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { provider: record.provider, model: record.model, records: [record] });
    } else group.records.push(record);
  }
  const result: UsageModelBreakdown[] = [];
  for (const group of groups.values()) {
    const published = await metadata.lookup(group.provider, group.model);
    const total = totals(group.records);
    result.push({
      provider: group.provider,
      model: group.model,
      ...total,
      tokenShare: share(total.totalTokens, rangeTokens),
      pricing: published?.pricing ?? null,
      contextLength: published?.contextLength ?? null,
      capabilities: published?.capabilities ?? [],
      metadataSource: published?.source ?? null,
      metadataUpdatedAt: published?.updatedAt ?? null,
    });
  }
  return result.sort(
    (left, right) =>
      right.totalTokens - left.totalTokens ||
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model),
  );
}

/**
 * Bucket measurements by hour (24h) or day (7d/30d/all). ADR-347: every interval from the range's
 * start (for all time, the first measurement) to now appears, so a quiet interval reads as zero
 * rather than vanishing; at most the latest 400 intervals are carried.
 */
function trendBuckets(
  records: readonly UsageTelemetryRecord[],
  range: UsageRange,
  now: number,
): readonly UsageTrendBucket[] {
  const bucketMs = range === "24h" ? HOUR_MS : DAY_MS;
  const buckets = new Map<number, UsageTelemetryRecord[]>();
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Math.floor(now / bucketMs) * bucketMs;
  for (const record of records) {
    const measured = Date.parse(record.measuredAt);
    if (Number.isNaN(measured)) continue;
    const start = Math.floor(measured / bucketMs) * bucketMs;
    earliest = Math.min(earliest, start);
    latest = Math.max(latest, start);
    const bucket = buckets.get(start);
    if (bucket === undefined) buckets.set(start, [record]);
    else bucket.push(record);
  }
  const since = usageRangeSince(range, now);
  const first = since === undefined ? earliest : Math.min(earliest, Math.floor(Date.parse(since) / bucketMs) * bucketMs);
  if (!Number.isFinite(first)) return [];
  const start = Math.max(first, latest - (TREND_BUCKET_LIMIT - 1) * bucketMs);
  const result: UsageTrendBucket[] = [];
  for (let bucketStart = start; bucketStart <= latest; bucketStart += bucketMs) {
    const aggregate = totals(buckets.get(bucketStart) ?? []);
    result.push({
      bucketStart: new Date(bucketStart).toISOString(),
      requestCount: aggregate.requestCount,
      inputTokens: aggregate.inputTokens,
      outputTokens: aggregate.outputTokens,
      cacheReadTokens: aggregate.cacheReadTokens,
      cacheWriteTokens: aggregate.cacheWriteTokens,
      totalTokens: aggregate.totalTokens,
      costUsd: aggregate.costUsd,
    });
  }
  return result;
}

/** Add a value to its key's group. */
function append<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, [value]);
  else group.push(value);
}

/** ADR-347: which spender a measurement belongs to, from the Task its runtime was bound to. */
function workKind(taskId: string | null): "agent" | "consultations" | "task" | "unattributed" {
  // A Task identity the wire contract cannot carry is counted, not named.
  if (taskId === null || taskId.length === 0 || taskId.length > 256) return "unattributed";
  if (/^manager(?::|$)/u.test(taskId)) return "agent";
  if (taskId.startsWith("consultation:")) return "consultations";
  return "task";
}

/**
 * ADR-347: split the range's tokens by who spent them: the Agent's own turns, consultations,
 * each of the busiest Tasks (named when the Task can be read) and one row for the other Tasks,
 * busiest first with the roll-up last.
 */
async function workBreakdown(
  records: readonly UsageTelemetryRecord[],
  rangeTokens: number,
  taskTitles: UsageTaskTitles | undefined,
): Promise<readonly UsageWorkBreakdown[]> {
  const shared = new Map<"agent" | "consultations" | "unattributed", UsageTelemetryRecord[]>();
  const tasks = new Map<string, UsageTelemetryRecord[]>();
  for (const record of records) {
    const kind = workKind(record.taskId);
    if (kind === "task") append(tasks, record.taskId!, record);
    else append(shared, kind, record);
  }
  const row = (kind: UsageWorkBreakdown["kind"], measurements: readonly UsageTelemetryRecord[]) => {
    const total = totals(measurements);
    return { kind, requestCount: total.requestCount, totalTokens: total.totalTokens, costUsd: total.costUsd,
      costProvenance: total.costProvenance, tokenShare: share(total.totalTokens, rangeTokens) };
  };
  const ranked = [...tasks.entries()]
    .map(([taskId, measurements]) => ({ taskId, measurements, tokens: totals(measurements).totalTokens }))
    .sort((left, right) => right.tokens - left.tokens || left.taskId.localeCompare(right.taskId));
  const named = ranked.slice(0, USAGE_WORK_TASK_LIMIT);
  const rest = ranked.slice(USAGE_WORK_TASK_LIMIT);
  const titles = named.length === 0 || taskTitles === undefined ? new Map<string, string>()
    : await taskTitles(named.map(({ taskId }) => taskId)).catch(() => new Map<string, string>());
  const rows: UsageWorkBreakdown[] = [
    ...[...shared.entries()].map(([kind, measurements]) => row(kind, measurements)),
    ...named.map(({ taskId, measurements }) => {
      const title = titles.get(taskId)?.trim().slice(0, WORK_TITLE_LIMIT).trimEnd();
      return { ...row("task", measurements), taskId, ...(title === undefined || title.length === 0 ? {} : { title }) };
    }),
  ];
  rows.sort((left, right) => right.totalTokens - left.totalTokens || left.kind.localeCompare(right.kind) ||
    (left.taskId ?? "").localeCompare(right.taskId ?? ""));
  if (rest.length > 0) rows.push({ ...row("otherTasks", rest.flatMap(({ measurements }) => measurements)), taskCount: rest.length });
  return rows;
}

/** ADR-352: the profile view lists at most this many rows; the team holds at most 32 profiles. */
export const USAGE_PROFILE_ROW_LIMIT = 40;
const PROFILE_NAME_LIMIT = 80;
const PROFILE_MODELS = 3;
const MODEL_NAME_LIMIT = 128;

/** ADR-352: the attribution view of each recorded Task: its request's phase and planned task, and its owners from when. */
export function usageAttributionTasks(sources: readonly ProjectJiraSource[]): readonly UsageAttributionTask[] {
  return sources.map(({ state, request }) => ({
    id: state.id,
    ...(request?.stageId === undefined ? {} : { stageId: request.stageId }),
    ...(request?.planTaskId === undefined ? {} : { planTaskId: request.planTaskId }),
    owners: [...(state.assignments ?? [])].sort((left, right) => left.generation - right.generation)
      .map(({ owner, assignedAt }) => ({ ownerId: owner.id, assignedAt })),
  }));
}

/** The measurements of one phase (or of everything outside the plan) and the Tasks they came from. */
export interface UsagePhaseGroup {
  readonly records: UsageTelemetryRecord[];
  readonly tasks: Set<string>;
  agentRequests: number;
}

/**
 * ADR-352: split measurements by plan phase. A Task counts toward the phase holding its planned
 * task now, else the phase its request was filed under, as the plan board shows it. The Agent's
 * own turns count toward the phase that was current when they ran: from the plan's start or the
 * previous phase's approval until the phase's own approval. Everything else, and anything before
 * the plan or after its last phase, falls outside the plan.
 */
export function usageByPhase(records: readonly UsageTelemetryRecord[], plan: ProjectPlanState, tasks: readonly UsageAttributionTask[]): {
  readonly phases: ReadonlyMap<string, UsagePhaseGroup>;
  readonly outside: UsagePhaseGroup;
} {
  const stageOfTask = new Map<string, string>();
  for (const task of tasks) {
    const stageId = usageTaskPhase(plan, task);
    if (stageId !== undefined) stageOfTask.set(task.id, stageId);
  }
  const windows = phaseWindows(plan);
  const phases = new Map<string, UsagePhaseGroup>();
  const outside: UsagePhaseGroup = { records: [], tasks: new Set(), agentRequests: 0 };
  for (const record of records) {
    const kind = workKind(record.taskId);
    const stageId = kind === "task" ? stageOfTask.get(record.taskId!)
      : kind === "agent" ? windows.find(({ from, until }) => record.measuredAt >= from && (until === undefined || record.measuredAt < until))?.stageId
        : undefined;
    let group = stageId === undefined ? outside : phases.get(stageId);
    if (group === undefined) {
      group = { records: [], tasks: new Set(), agentRequests: 0 };
      phases.set(stageId!, group);
    }
    group.records.push(record);
    if (kind === "task") group.tasks.add(record.taskId!);
    if (kind === "agent") group.agentRequests += 1;
  }
  return { phases, outside };
}

/** ADR-352: the phase a Task counts toward, or undefined when it was filed outside the plan or under a phase since removed. */
export function usageTaskPhase(plan: ProjectPlanState, task: UsageAttributionTask): string | undefined {
  if (task.stageId === undefined) return undefined;
  if (task.planTaskId !== undefined) {
    const holder = plan.stages.find(({ tasks }) => tasks.some(({ id }) => id === task.planTaskId));
    if (holder !== undefined) return holder.id;
  }
  return plan.stages.some(({ id }) => id === task.stageId) ? task.stageId : undefined;
}

/**
 * When each phase was the current one: done phases in the order they were approved, each from the
 * previous approval (the first from the plan's start) until its own, then the current phase.
 */
function phaseWindows(plan: ProjectPlanState): readonly { readonly stageId: string; readonly from: string; readonly until?: string }[] {
  const done = plan.stages.filter(({ completion }) => completion !== undefined)
    .sort((left, right) => left.completion!.at.localeCompare(right.completion!.at));
  const windows: { readonly stageId: string; readonly from: string; readonly until?: string }[] = [];
  let from = plan.createdAt;
  for (const stage of done) {
    windows.push({ stageId: stage.id, from, until: stage.completion!.at });
    if (stage.completion!.at > from) from = stage.completion!.at;
  }
  // ADR-359: while several phases run, the Agent's own turns count toward the first active phase; Tasks count toward their own.
  if (plan.activeStageId !== undefined) windows.push({ stageId: plan.activeStageId, from });
  return windows;
}

/** One spend row's figures from its measurements. */
function spendRow(measurements: readonly UsageTelemetryRecord[], rangeTokens: number): UsageSpendRow {
  const total = totals(measurements);
  return { requestCount: total.requestCount, totalTokens: total.totalTokens, costUsd: total.costUsd,
    costProvenance: total.costProvenance, tokenShare: share(total.totalTokens, rangeTokens) };
}

/** ADR-352: the range's spend by phase with spend in it, in plan order, then outside the plan. */
function phaseBreakdown(records: readonly UsageTelemetryRecord[], plan: ProjectPlanState, tasks: readonly UsageAttributionTask[],
  rangeTokens: number): readonly UsagePhaseBreakdown[] {
  const { phases, outside } = usageByPhase(records, plan, tasks);
  const rows: UsagePhaseBreakdown[] = plan.stages.flatMap((stage, number) => {
    const group = phases.get(stage.id);
    if (group === undefined) return [];
    return [{ kind: "phase" as const, stageId: stage.id, number, title: stage.title, status: projectPlanStageStatus(plan, stage.id)!,
      taskCount: group.tasks.size, agentRequestCount: group.agentRequests, ...spendRow(group.records, rangeTokens) }];
  });
  if (outside.records.length > 0) {
    rows.push({ kind: "outsidePlan", taskCount: outside.tasks.size, agentRequestCount: outside.agentRequests, ...spendRow(outside.records, rangeTokens) });
  }
  return rows;
}

/** The owner of a Task at an instant: the assignment generation in force then, else its first. */
function ownerAt(owners: UsageAttributionTask["owners"], measuredAt: string): string | undefined {
  return (owners?.findLast(({ assignedAt }) => assignedAt <= measuredAt) ?? owners?.[0])?.ownerId;
}

/**
 * ADR-352: the range's spend by profile, busiest first with unattributed measurements last. A Task's
 * tokens go to the profile whose subagent owned it when they were spent (as the Task's attempt
 * ledger counts them, ADR-257); the Tasks the Agent took itself join its own turns.
 */
function profileBreakdown(records: readonly UsageTelemetryRecord[], attribution: UsageAttribution, rangeTokens: number): readonly UsageProfileBreakdown[] {
  const tasks = new Map(attribution.tasks.map(task => [task.id, task]));
  const profiles = new Map((attribution.team?.profiles ?? []).map(profile => [profile.id, profile]));
  const managerId = attribution.team?.managerId;
  const groups = new Map<string, { readonly kind: UsageProfileBreakdown["kind"]; readonly profileId?: string;
    readonly records: UsageTelemetryRecord[]; readonly tasks: Set<string>; readonly removed: Set<string> }>();
  for (const record of records) {
    const kind = workKind(record.taskId);
    const owner = kind === "task" ? ownerAt(tasks.get(record.taskId!)?.owners, record.measuredAt) : undefined;
    const profileId = owner === undefined || owner === managerId ? undefined : subagentProfileId(owner);
    const target: { kind: UsageProfileBreakdown["kind"]; profileId?: string } =
      kind === "agent" || (kind === "task" && owner !== undefined && owner === managerId) ? { kind: "agent" }
        : kind === "consultations" ? { kind: "consultations" }
          : profileId === undefined ? { kind: "unattributed" }
            : profiles.has(profileId) ? { kind: "profile", profileId } : { kind: "removedProfiles" };
    const key = target.profileId === undefined ? target.kind : `profile:${target.profileId}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { ...target, records: [], tasks: new Set(), removed: new Set() };
      groups.set(key, group);
    }
    group.records.push(record);
    if (kind === "task") group.tasks.add(record.taskId!);
    if (target.kind === "removedProfiles") group.removed.add(profileId!);
  }
  const rows = [...groups.values()].map((group): UsageProfileBreakdown => {
    const name = group.profileId === undefined ? undefined : profiles.get(group.profileId)!.name.trim().slice(0, PROFILE_NAME_LIMIT);
    return {
      kind: group.kind,
      ...(group.profileId === undefined ? {} : { profileId: group.profileId }),
      ...(name === undefined || name.length === 0 ? {} : { name }),
      ...(group.kind === "removedProfiles" ? { profileCount: group.removed.size } : {}),
      models: busiestModels(group.records),
      taskCount: group.tasks.size,
      ...spendRow(group.records, rangeTokens),
    };
  });
  rows.sort((left, right) => Number(left.kind === "unattributed") - Number(right.kind === "unattributed") ||
    right.totalTokens - left.totalTokens || left.kind.localeCompare(right.kind) || (left.name ?? "").localeCompare(right.name ?? ""));
  return rows.slice(0, USAGE_PROFILE_ROW_LIMIT);
}

/** The models a group's measurements ran, busiest first. */
function busiestModels(records: readonly UsageTelemetryRecord[]): readonly string[] {
  const tokens = new Map<string, number>();
  for (const record of records) {
    const model = record.model.slice(0, MODEL_NAME_LIMIT);
    if (model.length > 0) tokens.set(model, (tokens.get(model) ?? 0) + (record.totalTokens ?? 0));
  }
  return [...tokens.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, PROFILE_MODELS).map(([model]) => model);
}
