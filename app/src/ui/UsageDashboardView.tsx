/** REQ-1/FR-COST-003/ADR-347: render the server-authored usage dashboard. The client only formats and draws; every figure keeps its provenance label and unknown values are never shown as zero. */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  CostProvenance,
  UsageDashboardProjection,
  UsageModelBreakdown,
  UsagePhaseBreakdown,
  UsageProfileBreakdown,
  UsageProviderBreakdown,
  UsageProviderAccount,
  UsageRange,
  UsageSummary,
  UsageTrendBucket,
  UsageWorkBreakdown,
} from "../core/usage-dashboard.js";
import type { UsageDashboardClient } from "../client/usage-dashboard.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { FactoryIcon, type FactoryIconName } from "./FactoryWorkspaceShared.js";
import { ServiceRequestError } from "../client/service-request-error.js";
import {
  ColumnChart, Donut, Meter, ScreenReaderText, ShareBar, Sparkline,
  formatChange, formatCompact, formatCost, formatShare, providerTone,
  type ColumnDatum, type ColumnSeries,
} from "./usage-charts.js";

const RANGES: readonly { readonly value: UsageRange; readonly label: string; readonly span: string }[] = [
  { value: "24h", label: "24h", span: "the last 24 hours" },
  { value: "7d", label: "7d", span: "the last 7 days" },
  { value: "30d", label: "30d", span: "the last 30 days" },
  { value: "all", label: "All", span: "all time" },
];

const PREVIOUS: Readonly<Record<Exclude<UsageRange, "all">, string>> = {
  "24h": "the previous 24 hours",
  "7d": "the previous 7 days",
  "30d": "the previous 30 days",
};

const PROVENANCE_LABELS: Readonly<Record<CostProvenance, string>> = {
  providerReported: "Provider-reported",
  estimated: "Estimated",
  unknown: "Unknown",
  localZero: "$0 local",
};

const TOKEN_SERIES: readonly ColumnSeries[] = [
  { key: "input", label: "Input", tone: "input" },
  { key: "cacheRead", label: "Cache read", tone: "cache-read" },
  { key: "cacheWrite", label: "Cache write", tone: "cache-write" },
  { key: "output", label: "Output", tone: "output" },
];

type SortKey = "tokens" | "cost" | "requests" | "model";
type ActivityMetric = "tokens" | "cost" | "requests";

export interface UsageDashboardViewProps {
  readonly projectId: string;
  readonly client?: UsageDashboardClient;
  /** Authenticated bootstrap used to lazily construct the client when one is not supplied. */
  readonly bootstrap?: ConnectionBootstrap;
}

/** Load and render the usage dashboard with explicit loading, empty, error and missing-field states. */
export function UsageDashboardView({ projectId, client, bootstrap }: UsageDashboardViewProps) {
  const [range, setRange] = useState<UsageRange>("24h");
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly dashboard: UsageDashboardProjection }
    | { readonly status: "failed"; readonly message: string }
  >({ status: "loading" });
  const [sort, setSort] = useState<SortKey>("tokens");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (client === undefined && bootstrap === undefined) {
      setState({ status: "failed", message: "Usage data is unavailable in this connection." });
      return;
    }
    const abort = new AbortController();
    setState({ status: "loading" });
    // REQ-1/FR-COST-003: load the authenticated client lazily so the wire validator stays out of the main bundle.
    const loading = client === undefined
      ? import("../client/usage-dashboard.js").then(({ UsageDashboardClient }) => new UsageDashboardClient(bootstrap!))
      : Promise.resolve(client);
    void loading
      .then((resolved) => resolved.load(projectId, range, abort.signal))
      .then(
        (dashboard) => {
          if (!abort.signal.aborted) setState({ status: "ready", dashboard });
        },
        (error: unknown) => {
          if (abort.signal.aborted) return;
          // Say what happened in words; a request reference helps support, a code does not.
          const reference = error instanceof ServiceRequestError ? error.requestId : undefined;
          setState({
            status: "failed",
            message: `Usage data could not be loaded. Try again in a moment.${reference === undefined ? "" : ` Reference: ${reference}.`}`,
          });
        },
      );
    return () => abort.abort();
  }, [client, bootstrap, projectId, range, reload]);

  const sortedModels = useMemo(
    () => (state.status === "ready" ? sortModels(state.dashboard.models, sort) : []),
    [state, sort],
  );
  const span = RANGES.find(({ value }) => value === range)!.span;

  return (
    <section className="usage-telemetry usage-dashboard" aria-label="Usage dashboard" aria-busy={state.status === "loading"}>
      <header className="usage-dashboard__header">
        <div>
          <p className="usage-dashboard__eyebrow">Token telemetry</p>
          <h1>Usage dashboard</h1>
          <p className="usage-dashboard__intro">
            Tokens and spend of this project's agents over {span}.
            {state.status === "ready" && <> <span className="usage-dashboard__updated">Updated {formatClock(state.dashboard.generatedAt)}</span></>}
          </p>
        </div>
        <div className="usage-dashboard__header-actions">
          <div className="usage-dashboard__ranges" role="group" aria-label="Time range">
            {RANGES.map(({ value, label }) => (
              <button key={value} type="button" aria-pressed={range === value} onClick={() => setRange(value)}>{label}</button>
            ))}
          </div>
          <button className="usage-dashboard__refresh" type="button" onClick={() => setReload((value) => value + 1)} disabled={state.status === "loading"}>
            <FactoryIcon name="refresh" size={15} />
            <span>Refresh</span>
          </button>
        </div>
      </header>

      {state.status === "loading" ? (
        <DashboardSkeleton />
      ) : state.status === "failed" ? (
        <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
          <strong>Usage unavailable</strong>
          <p>{state.message}</p>
          <button type="button" onClick={() => setReload((value) => value + 1)}>Try again</button>
        </div>
      ) : state.dashboard.summary.requestCount === 0 && (state.dashboard.providerAccounts ?? []).length === 0 ? (
        <section className="usage-dashboard__empty" role="status">
          <span className="usage-dashboard__empty-mark"><FactoryIcon name="activity" size={26} /></span>
          <h2>No usage recorded</h2>
          <p>Token use appears here when the Agent or a subagent runs a model. Nothing ran in {span}.</p>
        </section>
      ) : (
        <>
          {state.dashboard.summary.requestCount === 0 && (
            <p className="usage-dashboard__notice" role="status">
              No project requests were recorded in this range. Provider account data is shown separately.
            </p>
          )}
          {state.dashboard.summary.requestCount > 0 && (
            <>
              <SummaryTiles dashboard={state.dashboard} />
              <Activity buckets={state.dashboard.trends} range={state.dashboard.range} />
              <div className={`usage-dashboard__pair${state.dashboard.work === undefined ? " usage-dashboard__pair--single" : ""}`}>
                <WorkBreakdown work={state.dashboard.work} phases={state.dashboard.phases} profiles={state.dashboard.profiles} />
                <div className="usage-dashboard__stack">
                  <ProviderBreakdown providers={state.dashboard.providers} summary={state.dashboard.summary} />
                  <CostCoverage summary={state.dashboard.summary} />
                </div>
              </div>
              <ModelBreakdown models={sortedModels} sort={sort} onSort={setSort} />
            </>
          )}
          <ProviderAccounts accounts={state.dashboard.providerAccounts ?? []} />
        </>
      )}
    </section>
  );
}

/** Placeholder blocks in the dashboard's shape while it loads. */
function DashboardSkeleton() {
  return (
    <div className="usage-skeleton" role="status">
      <ScreenReaderText>Loading usage…</ScreenReaderText>
      <div className="usage-skeleton__tiles" aria-hidden="true">{[0, 1, 2, 3].map((index) => <span key={index} />)}</div>
      <span className="usage-skeleton__chart" aria-hidden="true" />
      <div className="usage-skeleton__pair" aria-hidden="true"><span /><span /></div>
    </div>
  );
}

/** The four headline figures with their change from the previous period and a trend line. */
function SummaryTiles({ dashboard }: { readonly dashboard: UsageDashboardProjection }) {
  const { summary, comparison, trends, range } = dashboard;
  const previous = range === "all" ? undefined : PREVIOUS[range];
  const unknownCost = summary.unknownCostRequestCount;
  return (
    <section className="usage-kpis" aria-label="Summary">
      <article className="usage-kpi usage-kpi--tokens">
        <header><span className="usage-kpi__icon"><FactoryIcon name="activity" size={15} /></span>Tokens</header>
        <strong className="usage-kpi__value">
          <span aria-hidden="true">{formatCompact(summary.totalTokens)}</span>
          <ScreenReaderText>{summary.totalTokens.toLocaleString()} tokens</ScreenReaderText>
        </strong>
        <Change ratio={comparison?.totalTokensChange} previous={previous} />
        <Sparkline values={trends.map(({ totalTokens }) => totalTokens)} tone="input" />
        <p className="usage-kpi__note usage-kpi__note--optional">
          {formatCompact(summary.inputTokens)} input · {formatCompact((summary.cacheReadTokens ?? 0) + (summary.cacheWriteTokens ?? 0))} cache · {formatCompact(summary.outputTokens)} output
        </p>
      </article>
      <article className="usage-kpi usage-kpi--spend usage-dashboard__metric--spend">
        <header><span className="usage-kpi__icon usage-kpi__icon--text" aria-hidden="true">$</span>Spend</header>
        <strong className="usage-kpi__value">{summary.costUsd === null ? "Not reported" : formatCost(summary.costUsd)}</strong>
        <Change ratio={comparison?.costChange} previous={previous} />
        <Sparkline values={trends.map(({ costUsd, requestCount }) => costUsd === null ? requestCount === 0 ? 0 : null : Number(costUsd))} tone="output" />
        <p className="usage-kpi__note">
          <span className={`usage-badge usage-badge--${summary.costProvenance}`}>
            {summary.costProvenance === "unknown" ? "Incomplete cost data" : PROVENANCE_LABELS[summary.costProvenance]}
          </span>
          {unknownCost > 0 && <span className="usage-kpi__detail"> {unknownCost.toLocaleString()} {unknownCost === 1 ? "request has" : "requests have"} no cost</span>}
        </p>
      </article>
      <article className="usage-kpi usage-kpi--requests">
        <header><span className="usage-kpi__icon"><FactoryIcon name="send" size={14} /></span>Requests</header>
        <strong className="usage-kpi__value">{summary.requestCount.toLocaleString()}</strong>
        <Change ratio={comparison?.requestCountChange} previous={previous} />
        <Sparkline values={trends.map(({ requestCount }) => requestCount)} tone="cache-write" />
        <p className="usage-kpi__note usage-kpi__note--optional">Recorded model calls</p>
      </article>
      <article className="usage-kpi usage-kpi--cache">
        <header><span className="usage-kpi__icon"><FactoryIcon name="memory" size={15} /></span>Cache reuse</header>
        <strong className="usage-kpi__value">{summary.cacheReadShare === undefined || summary.cacheReadShare === null ? "—" : formatShare(summary.cacheReadShare)}</strong>
        {summary.cacheReadShare !== undefined && summary.cacheReadShare !== null && <Meter fraction={summary.cacheReadShare} tone="cache-read" />}
        <p className="usage-kpi__note">
          {summary.cacheReadShare === undefined || summary.cacheReadShare === null
            ? "No input tokens in this range"
            : <>of input read from cache · {formatCompact(summary.cacheReadTokens ?? 0)} tokens</>}
        </p>
      </article>
    </section>
  );
}

/** The service's change from the previous period, or why there is none. */
function Change({ ratio, previous }: { readonly ratio: number | null | undefined; readonly previous: string | undefined }) {
  if (previous === undefined || ratio === undefined) return <p className="usage-change usage-change--none">All recorded activity</p>;
  if (ratio === null) return <p className="usage-change usage-change--none">Nothing to compare in {previous}</p>;
  const direction = Math.round(ratio * 100) === 0 ? "flat" : ratio > 0 ? "up" : "down";
  return (
    <p className={`usage-change usage-change--${direction}`}>
      <span className="usage-change__chip">{direction === "up" ? "▲ " : direction === "down" ? "▼ " : ""}{formatChange(ratio)}</span>
      <span className="usage-change__context"> vs {previous}</span>
    </p>
  );
}

/** The activity chart over every interval of the range, as tokens by kind, spend or requests. */
function Activity({ buckets, range }: { readonly buckets: readonly UsageTrendBucket[]; readonly range: UsageRange }) {
  const [metric, setMetric] = useState<ActivityMetric>("tokens");
  const hourly = range === "24h";
  const every = Math.max(1, Math.ceil(buckets.length / (hourly ? 8 : 9)));
  const data: ColumnDatum[] = buckets.map((bucket, index) => {
    const readout = [
      ...(metric === "tokens" ? [
        { label: "Input", value: (bucket.inputTokens).toLocaleString(), tone: "input" },
        { label: "Cache read", value: (bucket.cacheReadTokens ?? 0).toLocaleString(), tone: "cache-read" },
        { label: "Cache write", value: (bucket.cacheWriteTokens ?? 0).toLocaleString(), tone: "cache-write" },
        { label: "Output", value: bucket.outputTokens.toLocaleString(), tone: "output" },
      ] : []),
      { label: "Tokens", value: bucket.totalTokens.toLocaleString() },
      { label: "Requests", value: bucket.requestCount.toLocaleString() },
      { label: "Spend", value: bucket.requestCount === 0 ? "None" : bucket.costUsd === null ? "Not reported" : formatCost(bucket.costUsd) },
    ];
    return {
      key: bucket.bucketStart,
      axisLabel: index % every === (buckets.length - 1) % every ? formatTick(bucket.bucketStart, range) : null,
      title: formatBucketTitle(bucket.bucketStart, range),
      values: metric === "tokens"
        ? [bucket.inputTokens, bucket.cacheReadTokens ?? 0, bucket.cacheWriteTokens ?? 0, bucket.outputTokens]
        : metric === "requests" ? [bucket.requestCount]
          : [bucket.costUsd === null ? null : Number(bucket.costUsd)],
      readout,
    };
  });
  const series = metric === "tokens" ? TOKEN_SERIES
    : metric === "requests" ? [{ key: "requests", label: "Requests", tone: "cache-write" }]
      : [{ key: "spend", label: "Spend", tone: "output" }];
  const unit = metric === "tokens" ? "Tokens" : metric === "requests" ? "Requests" : "Spend";
  return (
    <section className="usage-card usage-activity" aria-label="Activity">
      <div className="usage-card__heading">
        <div>
          <h2>Activity</h2>
          <p>{unit} per {hourly ? "hour" : "day"}</p>
        </div>
        <div className="usage-segmented" role="group" aria-label="Chart shows">
          {(["tokens", "cost", "requests"] as const).map((value) => (
            <button key={value} type="button" aria-pressed={metric === value} onClick={() => setMetric(value)}>
              {value === "tokens" ? "Tokens" : value === "cost" ? "Spend" : "Requests"}
            </button>
          ))}
        </div>
      </div>
      {metric === "tokens" && (
        <ul className="usage-legend" aria-label="Token kinds">
          {TOKEN_SERIES.map(({ key, label, tone }) => <li key={key}><span className={`usage-swatch usage-tone--${tone}`} />{label}</li>)}
        </ul>
      )}
      {buckets.length === 0 ? <p className="usage-card__empty">No activity intervals in this range.</p> : (
        <ColumnChart
          label={`${unit} per ${hourly ? "hour" : "day"}`}
          series={series}
          data={data}
          formatAxis={(value) => metric === "cost" ? `$${value < 1 && value > 0 ? value.toFixed(2) : formatCompact(value)}` : formatCompact(value)}
          table={{
            caption: `${unit} per ${hourly ? "hour" : "day"}`,
            columns: ["Interval", "Tokens", "Requests", "Spend"],
            rows: buckets.map((bucket) => [formatBucketTitle(bucket.bucketStart, range), bucket.totalTokens.toLocaleString(),
              bucket.requestCount.toLocaleString(), bucket.requestCount === 0 ? "None" : bucket.costUsd === null ? "Not reported" : formatCost(bucket.costUsd)]),
          }}
        />
      )}
    </section>
  );
}

const WORK_ICONS: Readonly<Record<UsageWorkBreakdown["kind"], FactoryIconName>> = {
  agent: "brain",
  task: "check",
  consultations: "messages",
  otherTasks: "plus",
  unattributed: "hash",
};

const PROFILE_ICONS: Readonly<Record<UsageProfileBreakdown["kind"], FactoryIconName>> = {
  profile: "bot",
  agent: "brain",
  consultations: "messages",
  removedProfiles: "minus",
  unattributed: "hash",
};

const PHASE_STATUS: Readonly<Record<NonNullable<UsagePhaseBreakdown["status"]>, string>> = {
  done: "Done",
  active: "Active",
  inReview: "In review",
  next: "Next",
  later: "Later",
};

/** ADR-352: how "Where the tokens went" splits the range's spend. */
type SpendView = "tasks" | "phases" | "profiles";

const SPEND_VIEWS: readonly { readonly value: SpendView; readonly label: string; readonly caption: string }[] = [
  { value: "tasks", label: "Tasks", caption: "By the Agent, consultations and Tasks" },
  { value: "phases", label: "Phases", caption: "By plan phase: its Tasks and the Agent's turns while it was current" },
  { value: "profiles", label: "Profiles", caption: "By subagent profile: each Task counts for whoever owned it when it spent" },
];

/** One row's figures, drawn the same way in every split. */
interface SpendRowProps {
  readonly kind: string;
  readonly mark: ReactNode;
  readonly name: string;
  readonly title?: string | undefined;
  readonly detail: string;
  readonly row: { readonly tokenShare: number; readonly totalTokens: number; readonly costUsd: string | null; readonly costProvenance: CostProvenance };
}

/** A spender, its share of the range's tokens, its tokens and what it cost. */
function SpendRow({ kind, mark, name, title, detail, row }: SpendRowProps) {
  return (
    <li className={`usage-work__row usage-work__row--${kind}`}>
      <span className="usage-work__icon">{mark}</span>
      <span className="usage-work__name">
        <strong title={title}>{name}</strong>
        <small>{detail}</small>
      </span>
      <span className="usage-work__bar"><span style={{ width: `${Math.max(row.tokenShare * 100, row.totalTokens > 0 ? 1 : 0)}%` }} /></span>
      <span className="usage-work__share">{formatShare(row.tokenShare)}</span>
      <span className="usage-work__tokens">
        <span aria-hidden="true">{formatCompact(row.totalTokens)}</span>
        <ScreenReaderText>{row.totalTokens.toLocaleString()} tokens</ScreenReaderText>
      </span>
      <span className="usage-work__cost"><CostDisplay value={row.costUsd} provenance={row.costProvenance} /></span>
    </li>
  );
}

/**
 * Who spent the range's tokens: by default the Agent, consultations, the busiest Tasks and the
 * rest; ADR-352 adds the same spend by plan phase and by subagent profile.
 */
function WorkBreakdown({ work, phases, profiles }: {
  readonly work: readonly UsageWorkBreakdown[] | undefined;
  readonly phases: readonly UsagePhaseBreakdown[] | undefined;
  readonly profiles: readonly UsageProfileBreakdown[] | undefined;
}) {
  const [view, setView] = useState<SpendView>("tasks");
  if (work === undefined) return null;
  const caption = SPEND_VIEWS.find(({ value }) => value === view)!.caption;
  return (
    <section className="usage-card usage-work" aria-label="Where the tokens went">
      <div className="usage-card__heading">
        <div>
          <h2>Where the tokens went</h2>
          <p>{caption}</p>
        </div>
        <div className="usage-segmented" role="group" aria-label="Split by">
          {SPEND_VIEWS.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={view === value} onClick={() => setView(value)}>{label}</button>
          ))}
        </div>
      </div>
      {view === "tasks" && (work.length === 0 ? <p className="usage-card__empty">No work was recorded in this range.</p> : (
        <ol className="usage-work__list">
          {work.map((row) => (
            <SpendRow key={`${row.kind}:${row.taskId ?? ""}`} kind={row.kind} mark={<FactoryIcon name={WORK_ICONS[row.kind]} size={14} />}
              name={workName(row)} title={row.title} detail={workDetail(row)} row={row} />
          ))}
        </ol>
      ))}
      {view === "phases" && (phases === undefined ? <p className="usage-card__empty">This project has no plan yet, so its spend is not split by phase.</p>
        : phases.length === 0 ? <p className="usage-card__empty">No work was recorded in this range.</p> : (
          <ol className="usage-work__list" aria-label="Spend by phase">
            {phases.map((row) => (
              <SpendRow key={row.stageId ?? row.kind} kind={row.kind}
                mark={row.kind === "phase" ? <span className="usage-work__number"><span aria-hidden="true">{row.number}</span><ScreenReaderText>Phase {row.number}</ScreenReaderText></span>
                  : <FactoryIcon name="hash" size={14} />}
                name={row.kind === "phase" ? row.title ?? row.stageId ?? "" : "Outside the plan"} detail={phaseDetail(row)} row={row} />
            ))}
          </ol>
        ))}
      {view === "profiles" && (profiles === undefined ? <p className="usage-card__empty">Spend by profile is not available right now.</p>
        : profiles.length === 0 ? <p className="usage-card__empty">No work was recorded in this range.</p> : (
          <ol className="usage-work__list" aria-label="Spend by profile">
            {profiles.map((row) => (
              <SpendRow key={row.profileId ?? row.kind} kind={row.kind} mark={<FactoryIcon name={PROFILE_ICONS[row.kind]} size={14} />}
                name={profileName(row)} detail={profileDetail(row)} row={row} />
            ))}
          </ol>
        ))}
    </section>
  );
}

/** "N requests", singular for one. */
function requests(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "request" : "requests"}`;
}

/** "N Tasks", singular for one. */
function tasks(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "Task" : "Tasks"}`;
}

/** A phase row's line: its status, its Tasks and how many requests were the Agent's own; its number is on its badge. */
function phaseDetail(row: UsagePhaseBreakdown): string {
  const agent = row.agentRequestCount === 0 ? "" : `, ${row.agentRequestCount.toLocaleString()} by the Agent`;
  return `${row.status === undefined ? "" : `${PHASE_STATUS[row.status]} · `}${tasks(row.taskCount)} · ${requests(row.requestCount)}${agent}`;
}

/** A profile row's name as the team knows it. */
function profileName(row: UsageProfileBreakdown): string {
  if (row.kind === "agent") return "The Agent";
  if (row.kind === "consultations") return "Consultations";
  if (row.kind === "unattributed") return "Not linked to a profile";
  if (row.kind === "removedProfiles") return row.profileCount === 1 ? "A removed profile" : `${(row.profileCount ?? 0).toLocaleString()} removed profiles`;
  return row.name ?? row.profileId ?? "A profile";
}

/** A profile row's line: the models it ran, its Tasks and requests; the Agent's row counts its own turns too. */
function profileDetail(row: UsageProfileBreakdown): string {
  const models = row.models.length === 0 ? [] : [row.models.join(", ")];
  if (row.kind === "agent") return [row.taskCount === 0 ? "Its own turns" : `Its own turns and ${tasks(row.taskCount)}`, ...models, requests(row.requestCount)].join(" · ");
  return [...models, ...(row.kind === "consultations" ? [] : [tasks(row.taskCount)]), requests(row.requestCount)].join(" · ");
}

/** The row's name as the human knows it. */
function workName(row: UsageWorkBreakdown): string {
  if (row.kind === "agent") return "The Agent";
  if (row.kind === "consultations") return "Consultations";
  if (row.kind === "unattributed") return "Not linked to a Task";
  if (row.kind === "otherTasks") return `${(row.taskCount ?? 0).toLocaleString()} other ${row.taskCount === 1 ? "Task" : "Tasks"}`;
  return row.title ?? `Task ${(row.taskId ?? "").slice(0, 8)}`;
}

/** A short line under the row's name. */
function workDetail(row: UsageWorkBreakdown): string {
  const requests = `${row.requestCount.toLocaleString()} ${row.requestCount === 1 ? "request" : "requests"}`;
  if (row.kind === "agent") return `Planning and replies · ${requests}`;
  if (row.kind === "task") return `Task · ${requests}`;
  return requests;
}

/** Each provider's share of the range's tokens, as a ring and a legend with spend. */
function ProviderBreakdown({ providers, summary }: { readonly providers: readonly UsageProviderBreakdown[]; readonly summary: UsageSummary }) {
  return (
    <section className="usage-card usage-providers" aria-label="Providers">
      <div className="usage-card__heading">
        <div>
          <h2>Providers</h2>
          <p>Share of tokens and spend</p>
        </div>
      </div>
      {providers.length === 0 ? <p className="usage-card__empty">No provider breakdown is available in this range.</p> : (
        <div className="usage-providers__body">
          <Donut segments={providers.map(({ provider, totalTokens }) => ({ key: provider, value: totalTokens, tone: providerTone(provider) }))}>
            <strong>{formatCompact(summary.totalTokens)}</strong>
            <span>tokens</span>
          </Donut>
          <ul className="usage-providers__legend">
            {providers.map((provider) => (
              <li key={provider.provider} className="usage-dashboard__provider-card">
                <span className={`usage-swatch usage-tone--${providerTone(provider.provider)}`} />
                <span className="usage-providers__name">
                  <strong>{providerLabel(provider.provider)}</strong>
                  <small>{formatCompact(provider.totalTokens)} tokens</small>
                </span>
                {provider.tokenShare !== undefined && <span className="usage-providers__share">{formatShare(provider.tokenShare)}</span>}
                <span className="usage-providers__cost"><CostDisplay value={provider.costUsd} provenance={provider.costProvenance} /></span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** The sortable model table with published metadata source and freshness. */
function ModelBreakdown({ models, sort, onSort }: {
  readonly models: readonly UsageModelBreakdown[];
  readonly sort: SortKey;
  readonly onSort: (key: SortKey) => void;
}) {
  const sortChoices: readonly { readonly key: SortKey; readonly label: string }[] = [
    { key: "tokens", label: "Tokens" },
    { key: "requests", label: "Requests" },
    { key: "cost", label: "Spend" },
    { key: "model", label: "Name" },
  ];
  const peak = Math.max(1, ...models.map(({ totalTokens }) => totalTokens));
  return (
    <section className="usage-card usage-models" aria-label="Models">
      <div className="usage-card__heading">
        <div>
          <h2>Models</h2>
          <p>Tokens, input and output, and spend by model</p>
        </div>
        <div className="usage-segmented usage-dashboard__sort" role="group" aria-label="Sort models by">
          {sortChoices.map(({ key, label }) => (
            <button key={key} type="button" aria-pressed={sort === key} onClick={() => onSort(key)}>{label}</button>
          ))}
        </div>
      </div>
      {models.length === 0 ? <p className="usage-card__empty">No model breakdown is available in this range.</p> : (
        <>
          <div className="usage-models__head" aria-hidden="true">
            <span>Model</span><span>Tokens</span><span>Requests</span><span>Input · output</span><span>Spend</span>
          </div>
          <ol className="usage-models__list">
            {models.map((model) => (
              <li key={`${model.provider}:${model.model}`}>
                <article className="usage-model usage-dashboard__model-card">
                  <div className="usage-model__name">
                    <span className={`usage-model__provider usage-tone--${providerTone(model.provider)}`}>{providerLabel(model.provider)}</span>
                    <h3>{model.model}</h3>
                  </div>
                  <div className="usage-model__tokens">
                    <span className="usage-model__bar" aria-hidden="true">
                      <span className={`usage-tone--${providerTone(model.provider)}`} style={{ width: `${(model.totalTokens / peak) * 100}%` }} />
                    </span>
                    <span><strong>{formatCompact(model.totalTokens)}</strong>{model.tokenShare !== undefined && <small> · {formatShare(model.tokenShare)}</small>}</span>
                    <ScreenReaderText>{model.totalTokens.toLocaleString()} tokens</ScreenReaderText>
                  </div>
                  <span className="usage-model__requests">{model.requestCount.toLocaleString()} <small>{model.requestCount === 1 ? "request" : "requests"}</small></span>
                  <div className="usage-model__split">
                    <ShareBar segments={[
                      { key: "input", value: model.inputTokens, tone: "input" },
                      { key: "output", value: model.outputTokens, tone: "output" },
                    ]} />
                    <small>{formatCompact(model.inputTokens)} in · {formatCompact(model.outputTokens)} out</small>
                  </div>
                  <span className="usage-model__spend"><CostDisplay value={model.costUsd} provenance={model.costProvenance} /></span>
                  <details className="usage-model__details usage-dashboard__model-details">
                    <summary>Model details</summary>
                    <dl>
                      <div><dt>Context</dt><dd>{model.contextLength === null ? "Not available" : model.contextLength.toLocaleString()}</dd></div>
                      <div><dt>Capabilities</dt><dd>{model.capabilities.length === 0 ? "Not available" : model.capabilities.join(", ")}</dd></div>
                      <div><dt>Metadata source</dt><dd>{model.metadataSource ?? "Not available"}</dd></div>
                      <div><dt>Updated</dt><dd>{model.metadataUpdatedAt === null ? "Not available" : formatInstant(model.metadataUpdatedAt)}</dd></div>
                      {model.pricing !== null && (
                        <div><dt>Catalog pricing</dt><dd>${model.pricing.inputUsdPerMillion} input · ${model.pricing.outputUsdPerMillion} output / 1M tokens</dd></div>
                      )}
                    </dl>
                  </details>
                </article>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

/** How the range's spend was measured, request by request. */
function CostCoverage({ summary }: { readonly summary: UsageSummary }) {
  const parts = [
    { key: "providerReported", label: "provider-reported", value: summary.providerReportedCostRequestCount, tone: "provider-reported" },
    { key: "estimated", label: "estimated", value: summary.estimatedCostRequestCount, tone: "estimated" },
    { key: "unknown", label: "without cost data", value: summary.unknownCostRequestCount, tone: "unknown" },
    { key: "localZero", label: "local $0", value: summary.localZeroCostRequestCount, tone: "local-zero" },
  ];
  return (
    <section className="usage-card usage-coverage" aria-label="Cost coverage">
      <div className="usage-card__heading">
        <div>
          <h2>Cost coverage</h2>
          <p>How each request's spend was measured</p>
        </div>
      </div>
      <ShareBar className="usage-coverage__bar" segments={parts} />
      <ul className="usage-legend usage-coverage__legend">
        {parts.map(({ key, label, value, tone }) => (
          <li key={key}><span className={`usage-swatch usage-tone--${tone}`} /><strong>{value.toLocaleString()}</strong> {label}</li>
        ))}
      </ul>
      {summary.unknownCostRequestCount > 0 && (
        <p className="usage-coverage__note">
          Spend cannot be totaled for {summary.unknownCostRequestCount.toLocaleString()} {summary.unknownCostRequestCount === 1 ? "request" : "requests"} without cost data.
        </p>
      )}
    </section>
  );
}

/** Authenticated provider account data, kept apart from this project's activity. */
function ProviderAccounts({ accounts }: { readonly accounts: readonly UsageProviderAccount[] }) {
  if (accounts.length === 0) return null;
  return (
    <section className="usage-card usage-accounts" aria-label="Provider accounts">
      <div className="usage-card__heading">
        <div>
          <h2>Provider accounts</h2>
          <p>Account usage is separate from this project's activity · {accounts.length} {accounts.length === 1 ? "connection" : "connections"}</p>
        </div>
      </div>
      <div className="usage-accounts__grid">
        {accounts.map((account, index) => {
          const limit = account.limitUsd === null ? null : Number(account.limitUsd);
          const remaining = account.remainingUsd === null ? null : Number(account.remainingUsd);
          const gauged = limit !== null && remaining !== null && Number.isFinite(limit) && Number.isFinite(remaining) && limit > 0;
          return (
            <article className="usage-account" key={`${account.provider}:${account.scope}:${index}`}>
              <div className="usage-account__heading">
                <span className={`usage-swatch usage-tone--${providerTone(account.provider)}`} />
                <strong>{providerLabel(account.provider)}</strong>
                <span className={`usage-status usage-status--${account.status}`}>{accountStatus(account.status)}</span>
              </div>
              <p className="usage-account__scope">{account.scope === "localRuntime" ? "Local runtime" : "API key"} · {account.usagePeriod ?? "Period unknown"}</p>
              {gauged && (
                <div className="usage-account__limit">
                  <Meter fraction={(limit - remaining) / limit} tone={providerTone(account.provider)} />
                  <span>{formatCost(account.remainingUsd)} left of {formatCost(account.limitUsd)}{account.limitReset === null ? "" : ` · resets ${account.limitReset}`}</span>
                </div>
              )}
              <dl>
                <div><dt>Account usage</dt><dd>{formatCost(account.usageUsd)}</dd></div>
                <div><dt>Remaining</dt><dd>{formatCost(account.remainingUsd)}</dd></div>
              </dl>
              <p className="usage-account__detail">{account.detail ?? account.source}</p>
              <p className="usage-account__detail">Updated {account.updatedAt === null ? "unknown" : formatInstant(account.updatedAt)}</p>
            </article>
          );
        })}
      </div>
    </section>
  );
}

/** A cost with its provenance; a group without any cost reads as unavailable, not $0. */
function CostDisplay({ value, provenance }: { readonly value: string | null; readonly provenance: CostProvenance }) {
  if (value === null) return <span className="usage-cost usage-cost--none">Cost unavailable</span>;
  return (
    <span className="usage-cost">
      <strong>{formatCost(value)}</strong>
      <small className={`usage-cost__provenance usage-cost__provenance--${provenance}`}>{provenance === "unknown" ? "Partial spend" : PROVENANCE_LABELS[provenance]}</small>
    </span>
  );
}

/** A full local date and time. */
function formatInstant(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** The generated time as a short local time, with the date when it is not today. */
function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** A short axis label for an interval, without changing the server's boundaries. */
function formatTick(value: string, range: UsageRange): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (range === "24h") return date.toLocaleTimeString(undefined, { hour: "numeric" });
  if (range === "7d") return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The readout heading for an interval. */
function formatBucketTitle(value: string, range: UsageRange): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return range === "24h"
    ? date.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

/** Use the provider identity from the projection instead of treating every non-Ollama route as OpenRouter. */
function providerLabel(provider: UsageModelBreakdown["provider"]): string {
  const names: Readonly<Record<UsageModelBreakdown["provider"], string>> = {
    openrouter: "OpenRouter",
    ollama: "Ollama",
    custom: "Custom",
    nvidia: "NVIDIA",
    codex: "Codex",
    claude: "Claude",
    copilot: "GitHub Copilot",
    gemini: "Gemini",
    qwen: "Qwen",
    muse: "Muse Code",
    grok: "Grok",
  };
  return names[provider];
}

/** Keep unavailable and not-configured provider states visible in the dashboard. */
function accountStatus(status: UsageProviderAccount["status"]): string {
  if (status === "available") return "Available";
  if (status === "notConfigured") return "Not configured";
  return "Unavailable";
}

/** Sort models by the selected key, defaulting to total tokens. */
function sortModels(models: readonly UsageModelBreakdown[], sort: SortKey): readonly UsageModelBreakdown[] {
  const copy = [...models];
  copy.sort((left, right) => {
    if (sort === "model") return left.model.localeCompare(right.model);
    if (sort === "requests") return right.requestCount - left.requestCount;
    if (sort === "cost") {
      if (left.costUsd === null) return right.costUsd === null ? 0 : 1;
      if (right.costUsd === null) return -1;
      return Number(right.costUsd) - Number(left.costUsd);
    }
    return right.totalTokens - left.totalTokens;
  });
  return copy;
}
