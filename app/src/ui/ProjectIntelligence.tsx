import { useEffect, useState } from "react";
import type { KnowledgeFact, PlanningItem, ProjectIntelligenceView } from "@orchestra/schemas/wire/project-intelligence";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { readIntelligence } from "../client/project-intelligence.js";
import "./project-intelligence.css";

const topics: Record<KnowledgeFact["topic"], string> = {
  issue: "Known issues", decision: "Decisions", architecture: "Architecture", convention: "Conventions",
};
const groups: Record<PlanningItem["group"], string> = {
  active: "Active now", together: "Can run together", after: "Waiting", inspect: "Needs a check",
};

function Knowledge({ view }: { view: ProjectIntelligenceView }) {
  if (!view.facts.length) return <p>Architecture diagrams, accepted requirements, checks and saved topic notes will appear here.</p>;
  return <>
    <p>These observations come from saved project records. Check the source before relying on an unverified note.</p>
    {(Object.keys(topics) as KnowledgeFact["topic"][]).map(topic => {
      const facts = view.facts.filter(fact => fact.topic === topic);
      if (!facts.length) return null;
      return <section key={topic}>
        <h4>{topics[topic]} <span>{facts.length}</span></h4>
        <ul>{facts.map((fact, index) => <li key={index}>
          <span>{fact.detail}</span>
          <small>{fact.source} · {fact.standing}</small>
        </li>)}</ul>
      </section>;
    })}
    {view.omittedFacts > 0 && <p>{view.omittedFacts} more observations in the project records.</p>}
  </>;
}

function Execution({ plan, onTask }: { plan: ProjectIntelligenceView["plan"]; onTask: Props["onTask"] }) {
  return <>
    {!plan.active && <p role="status">Project paused or starting. Opening a Task won’t start work.</p>}
    <p>{plan.running} of {plan.limit} slots in use · {plan.queued} queued</p>
    {!plan.items.length ? <p>No open Tasks to compare.</p> : <>
      <p>Suggestions use prerequisites, declared file paths and current capacity. The Agent decides what to start.</p>
      {plan.incomplete && <p role="status">Some Task or runtime details are missing. Refresh before planning parallel work.</p>}
      {(Object.keys(groups) as PlanningItem["group"][]).map(group => {
        const rows = plan.items.filter(item => item.group === group);
        if (!rows.length) return null;
        return <section key={group}>
          <h4>{groups[group]} <span>{rows.length}</span></h4>
          <ul>{rows.map(row => <li key={row.id}>
            <button className="project-intelligence__task" type="button"
              onClick={() => onTask({ id: row.id, key: row.key, title: row.title })}>
              <span>{row.title}<small>{row.key} · {row.reason}</small></span><span>View</span>
            </button>
          </li>)}</ul>
        </section>;
      })}
      {plan.omitted > 0 && <p>{plan.omitted} more Tasks in Work.</p>}
    </>}
  </>;
}

type Props = {
  connection: ConnectionBootstrap;
  projectId: string;
  onTask: (task: Pick<PlanningItem, "id" | "key" | "title">) => void;
};
export function ProjectIntelligence(props: Props) {
  return <IntelligenceView key={props.projectId} {...props} />;
}

/** Load only the visible project. Abort old reads, keep an explicit stale indicator on a failed refresh. */
function IntelligenceView({ connection, projectId, onTask }: Props) {
  const [view, setView] = useState<ProjectIntelligenceView>();
  const [planning, setPlanning] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<"loading" | "failed" | "ready">("loading");
  const { serviceBaseUrl, sessionAuthorization } = connection;
  useEffect(() => { setView(undefined); }, [serviceBaseUrl, sessionAuthorization]);
  useEffect(() => {
    const abort = new AbortController();
    setState("loading");
    void readIntelligence({ serviceBaseUrl, sessionAuthorization }, projectId, abort.signal).then(result => {
      if (!abort.signal.aborted) { setView(result); setState("ready"); }
    }, () => { if (!abort.signal.aborted) setState("failed"); });
    return () => abort.abort();
  }, [projectId, serviceBaseUrl, sessionAuthorization, refresh]);
  return <div className="project-intelligence">
    <div className="project-intelligence__controls">
      <div role="group" aria-label="Project information">
        <button type="button" aria-pressed={!planning} onClick={() => setPlanning(false)}>Knowledge</button>
        <button type="button" aria-pressed={planning} onClick={() => setPlanning(true)}>Execution plan</button>
      </div>
      <button type="button" disabled={state === "loading"} onClick={() => setRefresh(value => value + 1)}>Refresh</button>
    </div>
    <small role="status">{state === "loading" ? "Reading project records…" : state === "failed" ?
      view ? "Couldn’t refresh. Showing the last saved view." : "Couldn’t load project records. Try Refresh." :
      view ? "Updated " + new Date(view.observedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null}</small>
    {view && (planning ? <Execution plan={view.plan} onTask={onTask} /> : <Knowledge view={view} />)}
  </div>;
}
