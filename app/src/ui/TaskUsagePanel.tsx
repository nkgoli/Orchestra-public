/** ADR-256/P10TOKENS-01/ADR-347: one Task's token usage — its budget, token mix, every measured turn and its attempts — with the human Continue for a Task paused at its budget. */
import { useEffect, useState } from "react";
import type { TaskAttempt, TaskUsageProjection, TokenCounts, TurnUsage } from "@orchestra/schemas/wire/task-usage";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import { isModelRequestTooLarge, REQUEST_SIZE_TITLE } from "./provider-request-size.js";
import { requiresSignIn } from "./ProviderSignIn.js";
import { ColumnChart, Ring, ShareBar, formatCompact, formatCost, type ColumnDatum } from "./usage-charts.js";

/** Tokens granted by Continue when the budget is off or its limit is unknown. */
const FALLBACK_GRANT = 1_000_000;

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly usage: TaskUsageProjection }
  | { readonly status: "failed" };

const PROVENANCE_LABELS: Readonly<Record<NonNullable<TaskUsageProjection["cost"]>["costProvenance"], string>> = {
  providerReported: "Provider-reported",
  estimated: "Estimated",
  unknown: "Partial: some turns report no cost",
  localZero: "$0 local",
};

/** Render the service-authored usage view; the panel never adds counts itself. */
export function TaskUsagePanel({ projectId, taskId, client }: {
  readonly projectId: string;
  readonly taskId: string;
  readonly client: TaskUsageClientPort;
}) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [continuing, setContinuing] = useState(false);
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    client.loadTask(projectId, taskId, controller.signal)
      .then((usage) => setState({ status: "loaded", usage }))
      .catch(() => { if (!controller.signal.aborted) setState({ status: "failed" }); });
    return () => controller.abort();
  }, [client, projectId, taskId]);

  /** Grant another full limit and resume the paused Task with its same owner. */
  const continueTask = async (grant: number): Promise<void> => {
    setContinuing(true);
    setNotice(undefined);
    try {
      const usage = await client.continueTask(projectId, taskId, grant);
      setState({ status: "loaded", usage });
      setNotice(usage.resume === "resumed" ? "Continued. The Task was handed back to its owner."
        : usage.resume === "running" ? "Tokens added. The running turn continues."
          : "Tokens added. This Task is not waiting to resume.");
    } catch {
      setNotice("The Task could not be continued. Nothing was changed if the budget still shows it paused.");
    } finally {
      setContinuing(false);
    }
  };

  const refresh = (): void => {
    void client.loadTask(projectId, taskId).then((usage) => setState({ status: "loaded", usage }), () => setState({ status: "failed" }));
  };

  return (
    <section className="usage-telemetry task-usage" aria-labelledby={`task-usage-${taskId}`}>
      <div className="work-hierarchy__continuity-heading">
        <div>
          <h3 id={`task-usage-${taskId}`}>Token usage</h3>
          <p>Measured provider tokens for every turn of this Task, across all attempts.</p>
        </div>
        <button type="button" disabled={state.status === "loading"} onClick={refresh}>Refresh</button>
      </div>
      {state.status === "loading" && <p className="work-hierarchy__continuity-state" role="status">Loading token usage…</p>}
      {state.status === "failed" && <p className="work-hierarchy__continuity-state" role="alert">Token usage could not be loaded.</p>}
      {state.status === "loaded" && (
        <TaskUsageBody usage={state.usage} continuing={continuing} onContinue={(grant) => void continueTask(grant)} />
      )}
      {notice !== undefined && <p className="work-hierarchy__continuity-state" role="status">{notice}</p>}
    </section>
  );
}

/** The budget gauge, token mix, turn chart, attempts and per-turn table for a loaded view. */
function TaskUsageBody({ usage, continuing, onContinue }: {
  readonly usage: TaskUsageProjection;
  readonly continuing: boolean;
  readonly onContinue: (grant: number) => void;
}) {
  const { budget } = usage;
  const grant = budget.limit ?? FALLBACK_GRANT;
  const allowance = budget.limit === null ? null : budget.limit + budget.granted;
  const fraction = allowance === null || allowance === 0 ? null : budget.spent / allowance;
  const tone = budget.reached ? "danger" : fraction !== null && fraction >= 0.8 ? "warning" : "input";
  return (
    <>
      <div className="task-usage__overview" data-reached={budget.reached}>
        <Ring fraction={fraction} tone={tone}>
          <strong>{formatCompact(budget.spent)}</strong>
          <span>{allowance === null ? "no limit" : `of ${formatCompact(allowance)}`}</span>
        </Ring>
        <div className="task-usage__summary">
          <p className="task-usage__budget" data-reached={budget.reached}>
            {budget.limit === null
              ? <>Budget off · {budget.spent.toLocaleString()} weighted tokens in this execution</>
              : <>{budget.spent.toLocaleString()} of {(budget.limit + budget.granted).toLocaleString()} weighted tokens in this execution
                {budget.granted > 0 && <> (limit {budget.limit.toLocaleString()} + {budget.granted.toLocaleString()} granted)</>}</>}
          </p>
          {budget.remaining !== null && !budget.reached && (
            <p className="task-usage__remaining">{budget.remaining.toLocaleString()} weighted tokens left before the Task pauses</p>
          )}
          {usage.cost !== undefined && (
            <p className="task-usage__cost">
              <strong>{usage.cost.costUsd === null ? "Cost not reported" : formatCost(usage.cost.costUsd)}</strong>
              <span className={`usage-badge usage-badge--${usage.cost.costProvenance}`}>{PROVENANCE_LABELS[usage.cost.costProvenance]}</span>
            </p>
          )}
        </div>
      </div>
      {budget.reached && (
        <div className="task-usage__paused" role="alert">
          <p>This Task reached its token budget. Grant more tokens to continue with the current owner.</p>
          <button type="button" disabled={continuing} onClick={() => onContinue(grant)}>
            {continuing ? "Continuing…" : `Continue with ${grant.toLocaleString()} more`}
          </button>
        </div>
      )}
      <TokenMix counts={usage.totals} cacheReadWeight={usage.cacheReadWeight} />
      <TurnChart turns={usage.turns} truncated={usage.turnsTruncated} />
      <AttemptLedger attempts={usage.attempts} retries={usage.retries} />
      {usage.turns.length === 0
        ? <p className="work-hierarchy__continuity-state">No measured turns yet.</p>
        : (
          <details className="task-usage__all-turns">
            <summary>{usage.turnsTruncated ? `Most recent ${usage.turns.length} turns` : `All ${usage.turns.length} turns`}</summary>
            <div className="usage-table-scroll">
              <table className="task-usage__turns usage-table">
                <caption>{usage.turnsTruncated ? `Most recent ${usage.turns.length} turns` : `${usage.turns.length} turns`}</caption>
                <thead>
                  <tr><th scope="col">Turn</th><th scope="col">Model</th><th scope="col">Input</th><th scope="col">Output</th>
                    <th scope="col">Cache read</th><th scope="col">Cache write</th><th scope="col">Weighted</th></tr>
                </thead>
                <tbody>
                  {[...usage.turns].reverse().map((turn) => (
                    <tr key={`${turn.attemptId ?? ""}:${turn.turnId ?? ""}`}>
                      <td><time dateTime={turn.lastMeasuredAt}>{formatInstant(turn.lastMeasuredAt)}</time></td>
                      <td>{turn.provider} · {turn.model}</td>
                      <td>{turn.usage.inputTokens.toLocaleString()}</td>
                      <td>{turn.usage.outputTokens.toLocaleString()}</td>
                      <td>{turn.usage.cacheReadTokens.toLocaleString()}</td>
                      <td>{turn.usage.cacheWriteTokens.toLocaleString()}</td>
                      <td>{turn.usage.weightedTokens.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
    </>
  );
}

/** The Task's totals by kind, drawn as one bar with its legend. */
function TokenMix({ counts, cacheReadWeight }: { readonly counts: TokenCounts; readonly cacheReadWeight: number }) {
  const parts = [
    { key: "input", label: "Input", value: counts.inputTokens, tone: "input" },
    { key: "cacheRead", label: "Cache read", value: counts.cacheReadTokens, tone: "cache-read" },
    { key: "cacheWrite", label: "Cache write", value: counts.cacheWriteTokens, tone: "cache-write" },
    { key: "output", label: "Output", value: counts.outputTokens, tone: "output" },
  ];
  return (
    <div className="task-usage__mix">
      <h4>Token mix</h4>
      <ShareBar segments={parts} className="task-usage__mix-bar" />
      <dl className="task-usage__totals">
        {parts.map(({ key, label, value, tone }) => (
          <div key={key}><dt><span className={`usage-swatch usage-tone--${tone}`} />{label}</dt><dd>{value.toLocaleString()}</dd></div>
        ))}
        <div><dt><span className="usage-swatch usage-swatch--hollow" />Reasoning</dt><dd>{counts.reasoningTokens.toLocaleString()}</dd></div>
        <div className="task-usage__weighted"><dt>Weighted</dt><dd>{counts.weightedTokens.toLocaleString()}</dd></div>
      </dl>
      <p className="task-usage__note">
        Weighted tokens count cache reads at {Math.round(cacheReadWeight * 100)}%. Reasoning is part of output.
      </p>
    </div>
  );
}

/** Weighted tokens per turn, oldest first, colored by the attempt that ran it. */
function TurnChart({ turns, truncated }: { readonly turns: readonly TurnUsage[]; readonly truncated: boolean }) {
  if (turns.length < 2) return null;
  const attempts = [...new Set(turns.map(({ attemptId }) => attemptId ?? ""))];
  const every = Math.max(1, Math.ceil(turns.length / 8));
  const data: ColumnDatum[] = turns.map((turn, index) => ({
    key: `${turn.attemptId ?? ""}:${turn.turnId ?? index}`,
    axisLabel: index % every === 0 ? String(index + 1) : null,
    title: `Turn ${index + 1} · ${formatTime(turn.lastMeasuredAt)}`,
    values: [turn.usage.weightedTokens],
    tone: `attempt-${attempts.indexOf(turn.attemptId ?? "") % 4}`,
    readout: [
      { label: "Model", value: turn.model },
      { label: "Input", value: turn.usage.inputTokens.toLocaleString(), tone: "input" },
      { label: "Cache read", value: turn.usage.cacheReadTokens.toLocaleString(), tone: "cache-read" },
      { label: "Output", value: turn.usage.outputTokens.toLocaleString(), tone: "output" },
      { label: "Weighted", value: turn.usage.weightedTokens.toLocaleString() },
    ],
  }));
  return (
    <div className="task-usage__chart">
      <div className="task-usage__chart-heading">
        <h4>Turns</h4>
        <p>Weighted tokens per turn{truncated ? `, latest ${turns.length}` : ""}</p>
      </div>
      {attempts.length > 1 && (
        <ul className="usage-legend" aria-label="Attempts">
          {attempts.map((attempt, index) => (
            <li key={attempt}><span className={`usage-swatch usage-tone--attempt-${index % 4}`} />Attempt {index + 1}</li>
          ))}
        </ul>
      )}
      <ColumnChart
        label="Weighted tokens per turn"
        series={[{ key: "weighted", label: "Weighted", tone: "attempt-0" }]}
        data={data}
        formatAxis={formatCompact}
        table={{
          caption: "Weighted tokens per turn",
          columns: ["Turn", "Model", "Weighted"],
          rows: turns.map((turn, index) => [`Turn ${index + 1}`, `${turn.provider} · ${turn.model}`, turn.usage.weightedTokens.toLocaleString()]),
        }}
      />
    </div>
  );
}

const TRIGGER_LABELS: Record<TaskAttempt["trigger"], string> = {
  dispatch: "Assigned",
  retry: "Retried",
  humanContinue: "Continued by you",
  handover: "Handed over",
};

const START_LABELS: Record<NonNullable<TaskAttempt["start"]>["status"], string> = {
  pending: "Starting",
  retry: "Start retry scheduled",
  completed: "Started",
  failed: "Start failed",
};

/** Keep provider interruptions visible without labelling them as agent failures. */
function interruption(start: TaskAttempt["start"] | undefined): "signIn" | "size" | undefined {
  if (start?.status !== "failed") return undefined;
  if (requiresSignIn(start.reasonCode)) return "signIn";
  return isModelRequestTooLarge(start.reasonCode) ? "size" : undefined;
}

/** A handover is still a handover even when the previous attempt hit an input limit. */
function triggerLabel(attempt: TaskAttempt, previous?: TaskAttempt): string {
  const cause = interruption(previous?.start);
  if (attempt.trigger === "humanContinue" && cause === "signIn") return "Continued after sign-in";
  if ((attempt.trigger === "retry" || attempt.trigger === "humanContinue") && cause === "size") {
    return "Continued with fresh context";
  }
  return TRIGGER_LABELS[attempt.trigger];
}

function AttemptStart({ start }: { readonly start: TaskAttempt["start"] }) {
  if (!start) return <>—</>;
  const cause = interruption(start);
  if (cause) return <span className="task-usage__start task-usage__start--pending">{cause === "signIn" ? "Sign-in required" : REQUEST_SIZE_TITLE}</span>;
  return (
    <span className={`task-usage__start task-usage__start--${start.status}`}>
      {START_LABELS[start.status]}
      {start.startAttempts > 1 && ` (${start.startAttempts}/${start.maximumStartAttempts})`}
      {start.reasonCode !== undefined && <> · <code>{start.reasonCode}</code></>}
    </span>
  );
}

/** Each assignment generation: how it began, its start record and what it spent. */
function AttemptLedger({ attempts, retries }: {
  readonly attempts: TaskUsageProjection["attempts"];
  readonly retries: TaskUsageProjection["retries"];
}) {
  if (attempts.length === 0) return null;
  return (
    <div className="usage-table-scroll">
      <table className="task-usage__turns task-usage__attempts usage-table">
        <caption>
          Attempts{retries === null ? "" : ` · Agent retries ${retries.usedWithoutSubmission} of ${retries.limit}`}
        </caption>
        <thead>
          <tr><th scope="col">#</th><th scope="col">Began</th><th scope="col">Owner</th><th scope="col">Start</th><th scope="col">Weighted</th></tr>
        </thead>
        <tbody>
          {attempts.map((attempt, index) => (
            <tr key={attempt.generation} aria-current={attempt.active ? "true" : undefined}>
              <td><span className="task-usage__generation">{attempt.generation}</span></td>
              <td>{triggerLabel(attempt, attempts[index - 1])} <time dateTime={attempt.assignedAt}>{formatInstant(attempt.assignedAt)}</time></td>
              <td>{attempt.ownerId}</td>
              <td><AttemptStart start={attempt.start} /></td>
              <td>{attempt.usage.weightedTokens.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A short local time for a turn. */
function formatInstant(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** A clock time for a chart readout. */
function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
