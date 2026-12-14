import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectDecision, ProjectDecisionInbox } from "@orchestra/schemas/wire/tool-permissions";
import { readDecisionInboxes } from "../client/decision-inbox.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { DecisionTarget } from "./decision-navigation.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./decision-inbox.css";

const kinds = {
  review: ["Phase review", "Approves"], proposal: ["Plan change", "Accepts"], question: ["Question", "Continues without an answer"],
  takeover: ["Takeover", "Allows takeover"], recovery: ["Recovery", ""], task: ["Your task", "Continues without it"],
  permission: ["Tool permission", "Approves"], assets: ["Asset review", ""],
} as const;
function timing(item: ProjectDecision, paused: boolean, now: number) {
  if (!item.deadline) return paused ? "Project paused" : "Waiting for you";
  const deadline = new Date(item.deadline);
  const remaining = deadline.getTime() - now;
  if (remaining <= 0) return "Time reached · Check current status";
  const minutes = Math.ceil(remaining / 60_000);
  const time = deadline.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (item.expires ? "Expires" : kinds[item.kind][1]) + (minutes <= 60
    ? (minutes === 1 ? " in under a minute" : " in " + minutes + " min")
    : " on " + deadline.toLocaleDateString()) + " · " + time;
}

export default function DecisionInbox({ projects, bootstrap, onClose, onOpen }: {
  projects: readonly { id: string; name: string }[];
  bootstrap: ConnectionBootstrap;
  onClose: () => void;
  onOpen: (target: DecisionTarget) => void;
}) {
  const [results, setResults] = useState(new Map<string, ProjectDecisionInbox | undefined>());
  const [now, setNow] = useState(Date.now);
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");
  // Registry projections change with activity. Only a new project list should restart an open read.
  const projectIds = JSON.stringify(projects.map(p => p.id).sort());
  useEffect(() => {
    const abort = new AbortController();
    setResults(new Map());
    setNow(Date.now());
    // Never overlap scans. Keep complete rows and keyboard focus while refreshing in place.
    const ids = JSON.parse(projectIds) as string[];
    let reading = false;
    const check = () => {
      if (reading || document.hidden || abort.signal.aborted) return;
      reading = true;
      void readDecisionInboxes(bootstrap, ids, abort.signal, (id, inbox) => {
        setResults(current => new Map(current).set(id, inbox));
        setNow(Date.now());
      }).finally(() => { reading = false; });
    };
    check();
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    const poll = setInterval(check, 30_000);
    window.addEventListener("online", check);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      abort.abort();
      clearInterval(timer);
      clearInterval(poll);
      window.removeEventListener("online", check);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [bootstrap, projectIds, refresh]);
  const failures = projects.filter(p => results.has(p.id) && !results.get(p.id));
  const pending = projects.filter(p => !results.has(p.id)).length;
  const rows = projects.flatMap(project => {
    const inbox = results.get(project.id);
    if (!inbox) return [];
    return inbox.items.map(item => ({ project, item, paused: inbox.paused,
      deadline: item.deadline ? Date.parse(item.deadline) : Number.MAX_SAFE_INTEGER }));
  }).sort((a, b) => a.deadline - b.deadline || a.project.name.localeCompare(b.project.name));
  const visible = rows.filter(({ project, item }) => [project.name, item.title, item.owner, kinds[item.kind][0]]
    .join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  return createPortal(<SelectionSheet title="Needs you" onClose={onClose} className="decision-inbox"
    description="Open a request to review it in its project. Paused projects stay paused.">
    <div className="decision-inbox__tools">
      <input type="search" aria-label="Filter decisions" placeholder="Filter by project, agent or request" value={filter}
        onChange={event => setFilter(event.currentTarget.value)} />
      <button type="button" onClick={() => setRefresh(r => r + 1)}>Refresh</button>
    </div>
    <p role="status">{pending ? "Checking " + pending + (pending === 1 ? " project…" : " projects…")
      : !rows.length ? failures.length ? "No requests in the projects checked" : "You’re all caught up"
      : !visible.length ? "No matching requests" : visible.length + (visible.length === 1 ? " request" : " requests") + " · Earliest deadline first"}</p>
    {failures.length > 0 && <p className="decision-inbox__failures">Couldn’t check {failures.map(p => p.name).join(", ")}. Refresh to try again.</p>}
    <ul>{visible.map(({ project, item, paused, deadline }) =>
      <li key={JSON.stringify([project.id, item.kind, item.id])}>
        <button type="button" onClick={() => { onClose(); onOpen({ projectId: project.id, kind: item.kind, id: item.id }); }}>
          <span><b>{project.name}</b> · {kinds[item.kind][0]}{item.owner && " · " + item.owner}</span>
          <strong>{item.title}</strong>
          <span data-urgent={deadline - now <= 5 * 60_000}>{timing(item, paused, now)}</span>
        </button>
      </li>)}</ul>
  </SelectionSheet>, document.body);
}
