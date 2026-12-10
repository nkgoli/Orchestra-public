/**
 * ADR-352/PM-107: what a phase under review spent, and a forecast for the phase approving starts,
 * on its review card. The service measures the spend and makes the forecast (UI-157); this only
 * writes them. The forecast is labeled as one, with its basis and confidence, and an unknown cost
 * reads as unknown, never as $0.
 */
import type { WorkPlanCostProvenance, WorkPlanPhaseForecast, WorkPlanReviewSpend } from "@orchestra/schemas/wire";
import { formatCompact, formatCost } from "./usage-format.js";

const CONFIDENCE: Readonly<Record<NonNullable<WorkPlanPhaseForecast["confidence"]>, string>> = {
  low: "Low confidence",
  medium: "Medium confidence",
  high: "High confidence",
};

/** A count with its noun, singular for one. */
function count(value: number, noun: string): string {
  return `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
}

/** Names in a list: "A", "A and B", "A, B and C". */
function list(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What a cost's provenance adds to it, if anything. */
function provenanceNote(provenance: WorkPlanCostProvenance | undefined): string {
  if (provenance === "unknown") return " Some requests reported no cost, so it may be higher.";
  if (provenance === "estimated") return " Costs are estimated from published prices.";
  if (provenance === "localZero") return " Local models cost nothing to run here.";
  return "";
}

/** The spend line and forecast of a phase review. */
export function ReviewSpend({ spend, phaseName }: {
  readonly spend: WorkPlanReviewSpend;
  /** "Phase N: title" for a phase of the plan. */
  readonly phaseName: (stageId: string) => string;
}) {
  const { phase, next } = spend;
  const tasks = phase.taskCount === 0 ? "the Agent's turns" : `${count(phase.taskCount, "Task")} and the Agent's turns`;
  return (
    <section className="review-spend" aria-label="Spend">
      <h4>Spend</h4>
      <p>
        {phase.requestCount === 0 ? "Nothing measured for this phase yet."
          : <>This phase spent <strong>{phase.costUsd === null ? `${formatCompact(phase.totalTokens)} tokens` : formatCost(phase.costUsd)}</strong>
            {phase.costUsd === null ? "" : ` · ${formatCompact(phase.totalTokens)} tokens`} across {tasks}
            {phase.costUsd === null ? "; its cost was not reported." : `.${provenanceNote(phase.costProvenance)}`}</>}
      </p>
      {next !== undefined && <Forecast forecast={next} phaseName={phaseName} />}
    </section>
  );
}

/** The forecast for the next phase, or why there is none yet. */
function Forecast({ forecast, phaseName }: { readonly forecast: WorkPlanPhaseForecast; readonly phaseName: (stageId: string) => string }) {
  const name = phaseName(forecast.stageId);
  if (forecast.status !== "forecast" || forecast.tokens === undefined || forecast.basis === undefined || forecast.perTask === undefined) {
    return (
      <div className="review-spend__forecast" data-status={forecast.status}>
        <span className="review-spend__label">Forecast</span>
        <p>{forecast.status === "noPlannedTasks" ? `None yet for ${name}: it has no planned tasks for the agents.`
          : `None yet for ${name}. Forecasts start once a phase after planning is finished.`}</p>
      </div>
    );
  }
  const { tokens, costUsd, basis } = forecast;
  const tokenRange = tokens.low === undefined || tokens.high === undefined ? "" : ` (${formatCompact(tokens.low)}–${formatCompact(tokens.high)})`;
  const costRange = costUsd?.low === undefined || costUsd.high === undefined ? "" : ` (${formatCost(costUsd.low)}–${formatCost(costUsd.high)})`;
  const perTask = costUsd !== undefined && forecast.perTask.costUsd !== undefined ? formatCost(forecast.perTask.costUsd)
    : `${formatCompact(forecast.perTask.tokens)} tokens`;
  return (
    <div className="review-spend__forecast" data-status="forecast">
      <span className="review-spend__label">Forecast</span>
      <p>
        {name} would {costUsd === undefined ? "use" : "cost"} about <strong>{costUsd === undefined ? `${formatCompact(tokens.expected)} tokens` : formatCost(costUsd.expected)}</strong>
        {costUsd === undefined ? tokenRange : `${costRange} · ${formatCompact(tokens.expected)} tokens`}
      </p>
      <p className="action-flyout__caption">
        {count(forecast.plannedTasks, "planned task")} at {perTask} each, what a planned task cost in {list(basis.stageIds.map(phaseName))},
        including extra Tasks, rounds and the Agent's turns. {forecast.confidence === undefined ? "" : `${CONFIDENCE[forecast.confidence]}.`}
        {costUsd === undefined ? " Their cost was not reported, so this counts tokens." : provenanceNote(forecast.costProvenance)}
      </p>
    </div>
  );
}
