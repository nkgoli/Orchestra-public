/** PM-125/UI-157: inspect evidence and costs on demand without loading every closed Task at activation. */
import { useEffect, useMemo, useState } from "react";
import type { GitChangeReference, WorkHierarchyItem } from "@orchestra/schemas/wire";
import type { TaskExecutionView } from "@orchestra/schemas/wire/task-execution";
import type { TaskUsageProjection } from "@orchestra/schemas/wire/task-usage";
import { TaskUsageClient } from "../client/task-usage.js";
import type { OverviewProps } from "./ProjectOverview.js";
import { projectHealth, recentChanges } from "./project-overview-model.js";
import { deviceSkills, setDeviceSkill, verificationEvidence, type VerificationSkill } from "./verification-skills.js";
import { useTaskDetail, withTaskDetail } from "./work-task-detail.js";

const stateLabel = (state: string) => state[0] + state.slice(1).toLowerCase().replaceAll("_", " ");
const duration = (ms?: number) => ms === undefined ? "—" : ms < 1000 ? ms + " ms" :
  ms < 60000 ? Number((ms / 1000).toFixed(1)) + " s" : Math.floor(ms / 60000) + " min " + Math.floor(ms / 1000) % 60 + " s";

/** Save a bounded, versioned recipe only after showing exactly what will travel. */
function SaveSkill({ skill }: { skill: VerificationSkill }) {
  const [saved, setSaved] = useState(() => deviceSkills().some(value => value.id === skill.id));
  const [error, setError] = useState(false);
  return <details className="reliability-skill">
    <summary>Reuse these checks · {skill.name}</summary>
    <p className="overview-pre">{skill.instructions}</p>
    <p>Only this checklist is available to other projects on this device. You choose when to use it.</p>
    <div className="overview-actions"><button onClick={() => {
      const ok = setDeviceSkill(skill.id, !saved);
      setError(!ok);
      if (ok) setSaved(!saved);
    }}>{saved ? "Forget on device" : "Save verification skill"}</button>
    {saved && <small role="status">Saved in Workflows and new project briefs.</small>}
    {error && <small role="alert">Couldn’t update device storage.</small>}</div>
  </details>;
}

/** A Task summary, timing and usage may arrive independently. Ignore stale data after a switch or retry. */
function TaskReport({ client, project, item, changes, stale }: {
  client: TaskUsageClient; project: string; item: WorkHierarchyItem; changes: readonly GitChangeReference[]; stale: boolean;
}) {
  const [usage, setUsage] = useState<TaskUsageProjection | null>();
  const [timing, setTiming] = useState<TaskExecutionView | null>();
  const detail = useTaskDetail({ projectId: project, client }, item.id, item.version, item.detail === "summary");
  useEffect(() => {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]);
    void client.loadTask(project, item.id, signal).then(value => {
      if (!abort.signal.aborted) setUsage(value.taskId === item.id && value.projectId === project &&
        (value.workItemVersion === undefined || value.workItemVersion === item.version) ? value : null);
    }, () => { if (!abort.signal.aborted) setUsage(null); });
    void client.loadExecution(project, item.id, signal).then(value => {
      if (!abort.signal.aborted) setTiming(value.taskId === item.id && value.projectId === project ? value : null);
    }, () => { if (!abort.signal.aborted) setTiming(null); });
    return () => abort.abort();
  }, [client, project, item.id, item.version]);
  const task = detail.item ? withTaskDetail(item, detail.item) : item;
  const { bound, recorded, skill } = verificationEvidence(task, changes);
  const report = task.submissions.at(-1)?.workReport;
  const checks = report?.taskId === task.id ? report.checks : [];
  const turns = timing?.turns;
  const totals = usage?.totals;
  const attempts = usage?.attempts ?? [];
  const activity = turns?.outputMs !== undefined && turns.reasoningMs !== undefined
    ? [["Output", turns.outputMs], ["Reasoning", turns.reasoningMs]] as const
    : [["Model", turns?.modelMs]] as const;
  // Provider latency is a subset of quiet time in the wire format. Split
  // it out once here, including a zero measurement when the host saw one.
  const unknown = turns ? turns.quietMs - (turns.providerWaitMs ?? 0) : undefined;
  const waits = [["Tools", turns?.toolWaitMs], ["Permissions", turns?.permissionWaitMs],
    ["Provider", turns?.providerWaitMs]] as const;
  const largest = waits.filter(([, ms]) => ms && ms > 0).sort((a, b) => b[1]! - a[1]!)[0];
  const measurements = [["Preparation", timing?.preparationMs], ...activity, ...waits, ["Unclassified", unknown]] as const;
  const timeout = turns?.timeouts;
  const previous = task.submissions.slice(0, -1).flatMap(s => s.workReport?.taskId === task.id ?
    s.workReport.checks.filter(c => c.outcome === "failed").map(c => c.name) : []);
  return <>
    {(usage === undefined || timing === undefined) && <p role="status">Reading Task measurements…</p>}
    {(usage === null || timing === null) && <p role="alert">Some measurements could not be loaded. Refresh to try again.</p>}
    <dl className="reliability-metrics">
      <div><dt>Measured time</dt><dd>{duration(timing?.observedMs)}</dd></div>
      <div><dt>Weighted tokens</dt><dd>{totals?.measurements ? totals.weightedTokens.toLocaleString() : "—"}</dd></div>
      <div><dt>Attempts</dt><dd>{usage ? attempts.length : "—"}</dd></div>
      <div><dt>Failed helpers</dt><dd>{timing ? timing.helpers.filter(h => h.outcome === "failed").length : "—"}</dd></div>
    </dl>
    {largest && <p><strong>Longest measured wait · {largest[0]} · {duration(largest[1])}</strong>{" "}
      {largest[0] === "Permissions" ? "Review Tool approvals in Settings to check which actions need your input."
        : largest[0] === "Tools" ? "Check tool calls in Task activity for slow steps."
        : "This measures time to the first response bytes on requests Orchestra can observe."}</p>}
    {timeout && <p><strong>Confirmed timeouts</strong> · Model {timeout.model} · Tool {timeout.tool} · Context compaction {timeout.compaction}</p>}
    {timing && <div className="reliability-time">{measurements.map(([name, ms]) =>
      <div key={name}><span>{name}</span><meter aria-label={name} min={0}
        max={Math.max(1, ...measurements.map(([, n]) => n ?? 0))} value={ms ?? 0} /><small>{duration(ms)}</small></div>)}</div>}
    {timing && <p>Bars compare recorded durations. Work may overlap. {timing.partial && "Only partial timing is available."}</p>}
    {turns && <details><summary>How to read these times</summary>
      <p>Output and reasoning measure observed streams. Provider time covers measured waits for the first response bytes.
        A dash means no measurement. Unclassified gaps can include hidden provider work and do not prove a stall.
        Only recorded deadline failures count as timeouts.</p></details>}
    {totals && totals.measurements > 0 && <p>{totals.inputTokens.toLocaleString()} input · {totals.outputTokens.toLocaleString()} output
      {" · "}{totals.cacheReadTokens.toLocaleString()} cache reads · {totals.cacheWriteTokens.toLocaleString()} cache writes</p>}
    {attempts.length > 0 && <details open={attempts.length > 1}><summary>Attempts and recovery</summary>
      <ol>{attempts.map(a => <li key={a.generation}>{a.trigger === "humanContinue" ? "User continued" : a.trigger}
        {" · "}{a.start?.reasonCode ?? (a.start?.status === "completed" ? "Start completed" : a.start?.status ?? "No start record")}
        {a.usage.measurements > 0 && " · " + a.usage.weightedTokens.toLocaleString() + " weighted tokens"}</li>)}</ol>
    </details>}
    <h4>Completion evidence</h4>
    {task.detail === "summary" ? <p role="status">{detail.status === "failed" ? "Task details unavailable. Refresh to retry." : "Reading evidence…"}</p> : <>
      {task.latestResolution && <p>Resolution · {stateLabel(task.latestResolution.code)}</p>}
      {previous.length > 0 && <p>Earlier failed checks · {[...new Set(previous)].join(", ")}</p>}
      {bound.map(c => <div key={c.candidateId}>
        <strong>Revision {c.commitSha.slice(0, 8)} · {c.revertedBy ? "reverted" : c.status}</strong>
        <p>Project checks · {c.checks?.status ?? "No checks recorded"}</p>
        {c.checks?.results.map((check, i) => <p key={i}>{check.name} · {check.status}</p>)}
      </div>)}
      {task.checks.length > 0 && <details open><summary>Recorded checks ({task.checks.length})</summary>
        {task.checks.map(c => <p key={c.key}>{c.key} · {stateLabel(c.state)}
          {recorded.includes(c) && " · evidence linked"}</p>)}</details>}
      {checks.length > 0 && <details><summary>Owner reports ({checks.filter(c => c.outcome === "passed").length}/{checks.length} passed)</summary>
        {checks.map(c => <p key={c.referenceId}>{c.name} · {c.outcome}</p>)}</details>}
      {!task.checks.length && !bound.length && !checks.length && <p>No checks recorded for the latest submission.</p>}
      {!stale && skill && <SaveSkill key={skill.id} skill={skill} />}
    </>}
  </>;
}

/** Load just one Task's detailed records. Project counters are scoped to the visible history. */
export default function ReliabilityDashboard(props: OverviewProps) {
  const { projection, connection } = props;
  const client = useMemo(() => new TaskUsageClient(connection), [connection]);
  const [selected, choose] = useState("");
  const [revision, refresh] = useState(0);
  const { attention, failures } = projectHealth(projection);
  const changes = recentChanges(projection.gitChanges);
  const items = (projection.workHierarchy?.items ?? []).filter(item => item.level === "task");
  const states = new Map<string, boolean>();
  const recovered = new Set<string>();
  for (const change of changes) {
    if (!states.has(change.workItemId)) states.set(change.workItemId, !change.revertedBy &&
      change.status === "integrated" && change.checks?.status === "passed");
    else if (states.get(change.workItemId) && (change.checks?.status === "failed" || change.status === "blocked"))
      recovered.add(change.workItemId);
  }
  const current = items.find(t => t.id === selected) ?? items.find(t => t.id === failures[0]?.workItemId) ??
    attention[0]?.item ?? items.find(t => recovered.has(t.id)) ?? items[0];
  const stats = [["Tasks", items.length], ["Need attention", attention.length], ["Blocked or failed changes", failures.length],
    ["Recovered merges", recovered.size]];
  return <div className="overview-stack">
    <div className="overview-actions"><h3>Reliability</h3>
      <button onClick={() => refresh(n => n + 1)}>Refresh</button>
      <button onClick={() => { props.onClose(); props.onUsage(); }}>Project usage</button>
    </div>
    <dl className="overview-stats">{stats.map(([name, count]) => <div key={name}><dt>{name}</dt><dd>{count}</dd></div>)}</dl>
    <p>Loaded history only. Recovered merges passed project checks after an earlier failed or blocked submission.</p>
    {!current ? <p>No Tasks loaded.</p> : <section>
      <label>Inspect a Task
        <select className="reliability-select" title={current.title} value={current.id} onChange={event => choose(event.target.value)}>
          {items.map(item => <option key={item.id} value={item.id}>{item.title} · {item.key}</option>)}
        </select>
      </label>
      <div className="overview-actions"><strong>{current.key} · {stateLabel(current.state)}</strong>
        {recovered.has(current.id) && <span>Merge recovered</span>}
        <button onClick={() => { props.onClose(); props.onTask(current); }}>Open Task</button></div>
      {current.waitReason && <p>{current.waitReason}</p>}
      <TaskReport key={JSON.stringify([current.id, current.version, revision])} client={client}
        project={projection.loadedProjectId} item={current} changes={changes} stale={props.stale} />
    </section>}
  </div>;
}
