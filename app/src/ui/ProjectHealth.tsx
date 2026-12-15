import { useContext, useEffect, useMemo, useState } from "react";
import type { ProjectDecisionInbox } from "@orchestra/schemas/wire/tool-permissions";
import type { ProjectBudgetView } from "@orchestra/schemas/wire/task-usage";
import { readDecisionInboxes } from "../client/decision-inbox.js";
import { TaskUsageClient } from "../client/task-usage.js";
import { ProjectArchiveClient } from "../client/project-archive.js";
import { DecisionNavigation } from "./decision-navigation.js";
import { teamAgentStatus } from "./agent-status-presentation.js";
import { agentRuntimeReadiness } from "./runtime-readiness-labels.js";
import { providerReset, taskLine, taskStatus, TaskTime } from "./task-execution.js";
import { EXECUTION_LABELS } from "./plan-execution.js";
import { projectHealth } from "./project-overview-model.js";
import { SettingsProjectStorage } from "./SettingsProjectStorage.js";
import type { OverviewProps } from "./ProjectOverview.js";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function budgetLabel(budget: ProjectBudgetView) {
  if (!budget.startedAt) return "No shared budget set. Open Usage for past spending.";
  const parts = [budget.tokens.toLocaleString() + (budget.tokenLimit === null ? "" : " / " + budget.tokenLimit.toLocaleString()) + " weighted tokens",
    dollars.format(budget.microUsd / 1_000_000) + (budget.costLimitCents === null ? "" : " / " + dollars.format(budget.costLimitCents / 100)) + " reported"];
  if (budget.unpriced) parts.push(budget.unpriced.toLocaleString() + " unpriced");
  if (budget.costLimitCents === null && budget.tokenLimit === null) parts.unshift("Budget off");
  return parts.join(" · ");
}

export function ProjectHealth(props: OverviewProps) {
  const { projection, suspended, connection, onClose } = props;
  const project = projection.loadedProjectId;
  const navigation = useContext(DecisionNavigation);
  const [inbox, setInbox] = useState<ProjectDecisionInbox | null>();
  const [budget, setBudget] = useState<ProjectBudgetView | null>();
  const [refresh, setRefresh] = useState(0);
  const [storage, setStorage] = useState(false);
  const archive = useMemo(() => new ProjectArchiveClient(connection), [connection]);
  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    let pending = false;
    const read = async () => {
      if (signal.aborted || document.hidden || pending) return;
      pending = true;
      await Promise.allSettled([
        readDecisionInboxes(connection, [project], signal, (_, result) => setInbox(result ?? null)),
        new TaskUsageClient(connection).loadProjectBudget(project, AbortSignal.any([signal, AbortSignal.timeout(8000)]))
          .then(value => { if (!signal.aborted) setBudget(value); }, () => { if (!signal.aborted) setBudget(null); }),
      ]);
      pending = false;
    };
    void read();
    const timer = setInterval(read, 30_000);
    document.addEventListener("visibilitychange", read);
    return () => { abort.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [project, connection, refresh]);
  const { tasks, attention, failures, queued, running } = projectHealth(projection);
  const team = projection.workspaceTeam;
  const activity = projection.agentActivity?.agents ?? [];
  const agents = team ? [...(team.manager ? [team.manager] : []), ...team.consultants] : activity.map(a => a.agent);
  const leave = (action: () => void) => { onClose(); action(); };
  const waiting = inbox?.items;
  const stats = [
    ["Running", projection.agentActivity && projection.workHierarchy ? running : "—"],
    ["Queued", projection.agentActivity && projection.workHierarchy ? queued : "—"],
    ["Need attention", projection.workHierarchy ? attention.length : "—"],
    ["Decisions", waiting?.length ?? "—"],
  ];
  const byTask = new Map(projection.workHierarchy?.items.map(item => [item.id, item]));
  const row = ({ item, task, state }: typeof tasks[number]) =>
    <button className="overview-row" key={item.id} onClick={() => leave(() => props.onTask(item))}>
      <span><strong>{item.title}</strong><small>{item.key} · {task ? taskStatus(task) : EXECUTION_LABELS[state]}
        {task && !task.signInRequired && !task.usageLimit && (task.timing || providerReset(task)) && <> · <TaskTime className="overview-age" task={task} /></>}</small>
        {(task ? taskLine(task) : item.waitReason) && <small>{task ? taskLine(task) : item.waitReason}</small>}</span>
      <span>View</span></button>;
  return <div className="overview-stack">
    <div className="overview-actions"><h3>Project health</h3>
      <button onClick={() => setRefresh(x => x + 1)}>Refresh</button>
      <button onClick={() => leave(props.onWork)}>Open Work</button></div>
    {suspended && <p role="status">Project paused. Reviewing this overview won’t resume work.</p>}
    <dl className="overview-stats">{stats.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {!suspended && !props.stale && projection.agentActivity && running === 0 && queued === 0 &&
      tasks.some(t => t.item.state === "IN_PROGRESS" && ["assigned", "inProgress"].includes(t.state)) &&
      <p role="status">A Task is marked in progress, but no worker is running or queued. Open Work to check its last update.</p>}
    {projection.workHierarchy?.truncated && <p>Only the loaded Tasks are counted.</p>}
    {!projection.workHierarchy && <p>Task details are unavailable.</p>}
    <section><h4>Needs you</h4>
      {!waiting ? <p>{inbox === null ? "Decisions unavailable. Refresh to try again." : "Checking decisions…"}</p> :
        waiting.length === 0 ? <p>No open decisions.</p> : waiting.map(item =>
          <button key={item.kind + item.id} className="overview-row" disabled={!navigation}
            onClick={() => leave(() => navigation?.open({ projectId: project, kind: item.kind, id: item.id }))}>
            <span><strong>{item.title}</strong>{item.owner && <small>{item.owner}</small>}</span><span>Review</span></button>)}
    </section>
    {(tasks.length > 0 || failures.length > 0) && <section><h4>Work to check</h4>
      {attention.map(row)}
      {failures.map(change => <button className="overview-row" key={change.candidateId}
        onClick={() => leave(() => props.onChange(change))}><span>
          <strong>{byTask.get(change.workItemId)?.title ?? change.commitSha.slice(0, 10)}</strong>
          <small>{change.checks?.status === "failed" ? "Failed checks" : "Merge blocked"} · {change.commitSha.slice(0, 10)}</small>
        </span><span>Review changes</span></button>)}
      {!failures.length && !attention.length && <p>No flagged Tasks or failed checks in the current view.</p>}
      {projection.gitChangesTruncated && <p>Only recent submissions are shown.</p>}
      {tasks.length > attention.length && <details><summary>Other open Tasks ({tasks.length - attention.length})</summary>
        {tasks.filter(entry => !entry.needsHelp).map(row)}</details>}
    </section>}
    <section><div className="overview-actions"><h4>Agents</h4><button onClick={() => leave(props.onTeam)}>Team setup</button></div>
      <ul className="overview-team">{agents.map(agent => {
        const status = teamAgentStatus(agent, activity.find(a => a.agent.id === agent.id), suspended, agentRuntimeReadiness(agent, props.readiness));
        return <li key={agent.id}><b>{agent.name}</b><span>{status.label}</span></li>;
      })}</ul>
      {!agents.length && <p>No agent profiles in this view.</p>}
    </section>
    <section><div className="overview-actions"><h4>Project budget</h4>
      <button onClick={() => leave(props.onUsage)}>Usage</button>
      <button onClick={() => leave(() => props.onSettings("token-budget"))}>Manage budget</button></div>
      {budget?.reached && <strong>Limit reached</strong>}
      <p>{budget ? budgetLabel(budget) : budget === null ? "Usage unavailable." : "Reading usage…"}</p>
    </section>
    <section><div className="overview-actions"><h4>Storage & backups</h4>
      <button aria-expanded={storage} onClick={() => setStorage(!storage)}>{storage ? "Hide storage" : "View storage"}</button>
      <button onClick={() => leave(() => props.onSettings("data-support"))}>Backup & restore</button></div>
      {storage && <SettingsProjectStorage client={archive} scope={projection.scope} />}
    </section>
  </div>;
}
