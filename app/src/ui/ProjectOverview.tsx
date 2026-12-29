import { lazy, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import type { GitChangeReference, ProjectCockpitProjection, WorkHierarchyItem } from "@orchestra/schemas/wire";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { HumanChatDraftSource } from "./human-chat-draft.js";
import { SelectionSheet } from "./SelectionSheet.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { ProjectHealth } from "./ProjectHealth.js";
import "./project-overview.css";

const Knowledge = lazy(async () => ({ default: (await import("./ProjectIntelligence.js")).ProjectIntelligence }));
const Reliability = lazy(() => import("./ReliabilityDashboard.js"));
const Workflows = lazy(() => import("./WorkflowLibrary.js"));
const Releases = lazy(() => import("./ReleaseTracker.js"));
const pages = [
  ["health", "Health", "activity"], ["reliability", "Reliability", "check"], ["knowledge", "Knowledge & planning", "brain"],
  ["workflows", "Workflows", "mindmap"], ["releases", "Releases", "export"],
] as const;
export type OverviewPage = typeof pages[number][0];
export interface OverviewProps {
  page: OverviewPage;
  projectName: string;
  projection: ProjectCockpitProjection;
  stale: boolean;
  suspended: boolean;
  readiness: readonly AutonomousCodingAgentReadiness[];
  connection: ConnectionBootstrap;
  draftSource: HumanChatDraftSource;
  onClose(): void;
  onPage(page: OverviewPage): void;
  onTask(item: Pick<WorkHierarchyItem, "id" | "key" | "title">): void;
  onChange(change: GitChangeReference): void;
  onCompose(): void;
  onSettings(page: "data-support" | "token-budget"): void;
  onWork(): void;
  onUsage(): void;
  onTeam(): void;
}

export default function ProjectOverview(props: OverviewProps) {
  const { connection, projection, page, onClose, onPage } = props;
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<OverviewPage | "close">();
  const navigate = (target: OverviewPage | "close") => {
    setEditing(false);
    setPending(undefined);
    if (target === "close") onClose(); else onPage(target);
  };
  const request = (target: OverviewPage | "close") => {
    if (target === page) { setPending(undefined); return; }
    if (editing) setPending(target);
    else navigate(target);
  };
  const library = { connection, projectId: projection.loadedProjectId, onEditing(value: boolean) {
    setEditing(value);
    if (!value) setPending(undefined);
  } };
  return createPortal(<SelectionSheet className="project-overview" title="Project overview" description={props.projectName}
    onClose={() => pending ? setPending(undefined) : request("close")}>
    <nav aria-label="Project overview sections">
      {pages.map(([id, name, icon]) => <button key={id} type="button" aria-pressed={page === id}
        onClick={() => request(id)}><FactoryIcon name={icon} size={16} />{name}</button>)}
    </nav>
    {pending && <div role="alert" className="overview-actions"><strong>Discard unsaved edits?</strong>
      <button type="button" onClick={() => setPending(undefined)}>Keep editing</button>
      <button type="button" onClick={() => navigate(pending)}>Discard edits</button></div>}
    <div className="overview-content" key={page}>
      {props.stale && <p role="status">Reconnecting. The last project update may be out of date.</p>}
      <Suspense fallback={<p role="status">Loading…</p>}>
        {page === "reliability" && <Reliability key={projection.loadedProjectId} {...props} />}
        {page === "health" && <ProjectHealth {...props} />}
        {page === "knowledge" && <Knowledge connection={connection} projectId={projection.loadedProjectId} onTask={task => { onClose(); props.onTask(task); }} />}
        {page === "workflows" && <Workflows {...library} source={props.draftSource} onCompose={() => { onClose(); props.onCompose(); }} />}
        {page === "releases" && <Releases {...library} projection={projection} onChange={change => { onClose(); props.onChange(change); }} />}
      </Suspense>
    </div>
  </SelectionSheet>, document.body);
}
