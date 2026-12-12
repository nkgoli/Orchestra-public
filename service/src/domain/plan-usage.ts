/**
 * ADR-496: how much of a subscription plan's usage windows an agent's own account has used, as the agent last reported it.
 * Claude Code reports a window with each model reply on a Claude plan; Codex answers its rate-limit read. Orchestra keeps the
 * latest report per window to show; it never limits, schedules or switches work by it.
 */

/** The windows a plan reports: the rolling five hours, the week, the week of one model family, and paid extra usage. */
export const PLAN_USAGE_WINDOW_KINDS = ["fiveHour", "weekly", "weeklyOpus", "weeklySonnet", "extraUsage", "other"] as const;
export type PlanUsageWindowKind = typeof PLAN_USAGE_WINDOW_KINDS[number];

/** Where the account stands in a window, when the agent said so: within it, near its end, or stopped until it resets. */
export const PLAN_USAGE_WINDOW_STATES = ["allowed", "warning", "limited"] as const;
export type PlanUsageWindowState = typeof PLAN_USAGE_WINDOW_STATES[number];

export interface PlanUsageWindow {
  readonly kind: PlanUsageWindowKind;
  /** Whole percent of the window used, 0 to 100. */
  readonly usedPercent?: number;
  /** When the window starts again. */
  readonly resetsAt?: string;
  readonly state?: PlanUsageWindowState;
  /** The window's length, for a window the plan names by length alone. */
  readonly minutes?: number;
}

/** One report: the windows it names and whether paid extra usage is in use. */
export interface PlanUsageReport {
  readonly windows: readonly PlanUsageWindow[];
  readonly extraUsageInUse?: boolean;
}

/** The latest report per window, with when Orchestra received it. */
export interface PlanUsageObservation extends PlanUsageReport {
  readonly observedAt: string;
}

const MAX_WINDOWS = PLAN_USAGE_WINDOW_KINDS.length + 4;
const MAX_WINDOW_MINUTES = 60 * 24 * 62;

/** A report exactly as this contract states it; anything else is no report. */
export function isPlanUsageReport(value: unknown): value is PlanUsageReport {
  if (!isRecord(value) || !onlyKeys(value, ["windows", "extraUsageInUse"])) return false;
  if (value["extraUsageInUse"] !== undefined && typeof value["extraUsageInUse"] !== "boolean") return false;
  const windows = value["windows"];
  return Array.isArray(windows) && windows.length <= MAX_WINDOWS && windows.every(isPlanUsageWindow) &&
    (windows.length > 0 || value["extraUsageInUse"] !== undefined);
}

function isPlanUsageWindow(value: unknown): value is PlanUsageWindow {
  if (!isRecord(value) || !onlyKeys(value, ["kind", "usedPercent", "resetsAt", "state", "minutes"])) return false;
  const { kind, usedPercent, resetsAt, state, minutes } = value;
  return (PLAN_USAGE_WINDOW_KINDS as readonly unknown[]).includes(kind) &&
    (usedPercent === undefined || (Number.isInteger(usedPercent) && (usedPercent as number) >= 0 && (usedPercent as number) <= 100)) &&
    (resetsAt === undefined || (typeof resetsAt === "string" && resetsAt.length <= 40 && Number.isFinite(Date.parse(resetsAt)))) &&
    (state === undefined || (PLAN_USAGE_WINDOW_STATES as readonly unknown[]).includes(state)) &&
    (minutes === undefined || (Number.isInteger(minutes) && (minutes as number) > 0 && (minutes as number) <= MAX_WINDOW_MINUTES)) &&
    (usedPercent !== undefined || state !== undefined);
}

/**
 * Fold a new report into the last observation: each window it names replaces that window, the others stay as they were
 * last reported, and the extra-usage flag follows the newest report that states it. `replace` starts from nothing, for a
 * source that always reports every window at once.
 */
export function mergePlanUsage(
  previous: PlanUsageObservation | undefined,
  report: PlanUsageReport,
  observedAt: string,
  replace = false,
): PlanUsageObservation {
  const key = (window: PlanUsageWindow) => window.kind === "other" ? `other:${window.minutes ?? 0}` : window.kind;
  const windows = new Map((replace ? [] : previous?.windows ?? []).map((window) => [key(window), window] as const));
  for (const window of report.windows) windows.set(key(window), window);
  const extraUsageInUse = report.extraUsageInUse ?? (replace ? undefined : previous?.extraUsageInUse);
  return {
    observedAt,
    windows: [...windows.values()].sort((left, right) =>
      PLAN_USAGE_WINDOW_KINDS.indexOf(left.kind) - PLAN_USAGE_WINDOW_KINDS.indexOf(right.kind) ||
      (left.minutes ?? 0) - (right.minutes ?? 0)),
    ...(extraUsageInUse === undefined ? {} : { extraUsageInUse }),
  };
}

/** Codex's window length as one of the plan's named windows, or `other` with its minutes. */
export function planUsageWindowKindForMinutes(minutes: number): PlanUsageWindowKind {
  return minutes === 300 ? "fiveHour" : minutes === 10_080 ? "weekly" : "other";
}

/**
 * ADR-496: Codex's `account/rateLimits/read` answer as a report: each limit's primary and secondary windows with their
 * used percent and reset time. Credits and spend limits are not windows and stay out. Undefined when the answer has none.
 */
export function codexPlanUsageReport(answer: unknown): PlanUsageReport | undefined {
  const result = isRecord(answer) && isRecord(answer["result"]) ? answer["result"] : undefined;
  if (result === undefined) return undefined;
  const byId = isRecord(result["rateLimitsByLimitId"]) ? Object.values(result["rateLimitsByLimitId"]) : [];
  const snapshots = (byId.length > 0 ? byId : [result["rateLimits"]]).filter(isRecord).slice(0, 4);
  const windows: PlanUsageWindow[] = [];
  for (const snapshot of snapshots) {
    for (const slot of ["primary", "secondary"] as const) {
      const window = snapshot[slot];
      if (!isRecord(window)) continue;
      const used = window["usedPercent"];
      const minutes = window["windowDurationMins"];
      if (typeof used !== "number" || !Number.isFinite(used)) continue;
      const kind = typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_WINDOW_MINUTES
        ? planUsageWindowKindForMinutes(minutes) : "other";
      const resetsAt = epochToIso(window["resetsAt"]);
      windows.push({
        kind,
        usedPercent: Math.min(100, Math.max(0, Math.round(used))),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(kind === "other" && typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_WINDOW_MINUTES
          ? { minutes } : {}),
        ...(used >= 100 ? { state: "limited" as const } : {}),
      });
    }
  }
  const unique = new Map(windows.map((window) => [window.kind === "other" ? `other:${window.minutes ?? 0}` : window.kind, window]));
  const report = { windows: [...unique.values()].slice(0, MAX_WINDOWS) };
  return report.windows.length === 0 ? undefined : report;
}

/** A reset time in seconds or milliseconds since 1970 as an ISO time; anything else is unknown. */
export function epochToIso(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const milliseconds = value < 1e12 ? value * 1_000 : value;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() < 10_000 ? date.toISOString() : undefined;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
