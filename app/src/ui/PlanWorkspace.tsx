/**
 * ADR-312 Plan mode: the plan on the canvas, with the conversation with the Agent floating over it to shape
 * the plan together; ADR-406 lets the human drag it anywhere or minimize it into a chat bubble (CanvasChat).
 * It draws the projected plan and sends typed plan decisions (UI-157); opening a Task's full detail returns
 * to the conversation with that Task in the right panel (UI-133). Its Phases tab draws the blank plan the
 * service projects before the project has a plan, which the human's first edit or template records. ADR-405:
 * the same canvas is the flow's Mind map step, which draws the project's mind maps, and its Plan step, which
 * opens on the Phases tab with Architecture, Flowchart and Sequence after it (ADR-315 draws the diagrams,
 * with or without a plan). An empty step offers its request in the message box; Orchestra never sends it.
 */

import { lazy, Suspense, useMemo, useState } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { isDiagramView, isPlanModeView, PlanTabs, type PlanPlace, type PlanView } from "./plan-tabs.js";
import { workItemTab, type WorkspaceTab } from "../core/workspace-tabs.js";
import type { ProjectDiagramCodeRef, ProjectDiagramsPort } from "../core/project-diagrams.js";
import { validateProjectWorkspaceDirectory, type ProjectWorkspaceFileLocation, type ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { flowStarter } from "./flow-steps.js";

// The board and the diagrams load with their own chunks, so the main bundle names only this one.
const WorkHierarchyView = lazy(async () => ({ default: (await import("./WorkHierarchyView.js")).WorkHierarchyView }));
const ProjectDiagrams = lazy(() => import("./ProjectDiagrams.js"));
const opening = <p className="workspace-tabs__state" role="status">Opening the plan…</p>;

export interface PlanWorkspaceProps {
  readonly cockpit: Pick<ProjectCockpitProjection, "loadedProjectId" | "workHierarchy" | "agentActivity" | "humanWaitDefaults">;
  readonly loadingClosedTasks?: boolean;
  readonly agents: readonly WorkspaceAgent[];
  readonly commands: Pick<Partial<ProjectCockpitCommands>, "decideProjectPlan" | "b">;
  /** ADR-405: the flow's Mind map step, or Plan mode, its Plan step (the default). */
  readonly step?: "map" | "plan";
  /** The project's files, read to open a diagram node's file at the current revision. */
  readonly workspaceFiles?: ProjectWorkspaceFilesPort | undefined;
  /** Opens a detail tab in the conversation layout. */
  readonly onOpenTab: (tab: WorkspaceTab) => void;
  /** Opens a project file in Code mode. */
  readonly onOpenCode?: (path: string, workspaceRevision: string, location?: ProjectWorkspaceFileLocation) => void;
  /** Leaves Plan mode, which has no workspace bar. */
  readonly onClose?: () => void;
  /** ADR-405: writes an empty step's request to the Agent into the message box. */
  readonly onAskAgent?: (request: string) => void;
  /** Where each project's Plan mode was left, kept by the workspace so coming back from Code mode finds the same tab and diagram. */
  readonly places?: Map<string, PlanPlace>;
  /** Counts the starters that sent an open Plan mode to a place; each one opens it afresh. */
  readonly visit?: number;
  /** The floating chat, minimized or not (ADR-406); a step's request opens it. */
  readonly dock: { readonly hidden: boolean; readonly onHiddenChange: (hidden: boolean) => void };
}

/** Plan mode for the loaded project; another project, or a starter's visit, starts from its own remembered tab. */
export default function PlanWorkspace(props: PlanWorkspaceProps) {
  return <ProjectPlanWorkspace key={`${props.cockpit.loadedProjectId}:${props.step ?? "plan"}:${props.visit ?? 0}`} {...props} />;
}

/** The plan or a diagram under the floating chat; the Work panel stays closed meanwhile. */
function ProjectPlanWorkspace({ cockpit, loadingClosedTasks, agents, commands, step = "plan", workspaceFiles, onOpenTab, onOpenCode, onClose, onAskAgent, places, dock }: PlanWorkspaceProps) {
  const projectId = cockpit.loadedProjectId;
  const projection = cockpit.workHierarchy;
  // ADR-405: Plan mode opens on its phases, and a project returns to the tab it was left on.
  const [chosen, setChosen] = useState<PlanPlace | undefined>(() => places?.get(projectId));
  const place: PlanPlace = chosen ?? { view: "flow" };
  // The diagram client and its shape check load with the first diagram read.
  const client = useMemo((): ProjectDiagramsPort | undefined => {
    const bootstrap = commands.b;
    if (bootstrap === undefined) return undefined;
    let loaded: Promise<ProjectDiagramsPort> | undefined;
    const load = () => loaded ??= import("../client/project-diagrams.js").then(({ ProjectDiagramClient }) => new ProjectDiagramClient(bootstrap));
    return {
      read: async (projectId, name, signal, revision) => (await load()).read(projectId, name, signal, revision),
      remove: async (projectId, name, expectedRevision, idempotencyKey) => (await load()).remove(projectId, name, expectedRevision, idempotencyKey),
    };
  }, [commands.b]);
  const go = (next: PlanPlace): void => {
    places?.set(projectId, next);
    setChosen(next);
  };
  /** Opens a tab; a plan layout is also the one the Phases tab returns to. */
  const show = (next: PlanView): void => go({ ...place, view: next, ...(isDiagramView(next) ? {} : { layout: next }) });
  // Without a plan, the board draws the blank plan until the first edit records one.
  const plan = projection?.plan ?? projection?.blankPlan;
  const hasPlan = plan !== undefined;
  // A place left on the mind map, from before the flow gave it a step of its own, opens the phases; a service that
  // projects no plan at all leaves the one Plan tab.
  const placed: PlanView = isPlanModeView(place.view) ? place.view : place.layout ?? "flow";
  const view: PlanView = !hasPlan && !isDiagramView(placed) ? "flow" : placed;
  const tabs = <PlanTabs view={view} layout={place.layout ?? "flow"} plan={hasPlan} diagrams onView={show} />;
  const closeLabel = step === "map" ? "Close the mind map" : "Close the plan";
  const close = onClose === undefined ? undefined
    : <button type="button" className="planning-board__close" aria-label={closeLabel} title={closeLabel} onClick={onClose}>×</button>;
  /** Leaves a step's request in the message box, opening the chat so it shows. */
  const ask = onAskAgent === undefined ? undefined : (words: string): void => {
    if (dock.hidden) dock.onHiddenChange(false);
    onAskAgent(words);
  };
  const flow = projection?.flow;
  // ADR-405: while no plan is recorded and a design exists, the Plan step asks for a plan that builds its screens.
  const planStarter = ask !== undefined && step === "plan" && projection?.plan === undefined && flow !== undefined
    ? flowStarter(flow, "plan") : undefined;

  /** A node's file opens in Code mode at the revision the Code view shows by default. */
  const openCode = workspaceFiles === undefined || onOpenCode === undefined ? undefined : async (ref: ProjectDiagramCodeRef): Promise<void> => {
    const request = { projectId, relativePath: "", signal: new AbortController().signal };
    const root = validateProjectWorkspaceDirectory(await (workspaceFiles.listFolderDirectory === undefined
      ? workspaceFiles.listDirectory(request) : workspaceFiles.listFolderDirectory(request)), request);
    onOpenCode(ref.path, root.workspaceRevision, ref.line === undefined ? undefined : { line: ref.line, column: 1 });
  };

  if (step === "map") {
    const starter = ask === undefined || flow === undefined ? undefined : flowStarter(flow, "mindmap");
    return (
      <section className="plan-workspace" aria-label="Mind map">
        {projection === undefined ? opening : (
          <Suspense fallback={opening}>
            <ProjectDiagrams kind="mindmap" diagrams={projection.diagrams ?? []} projectId={projectId} client={client}
              tabs={<h1 className="plan-workspace__step">Mind map</h1>}
              {...(place.diagram?.mindmap === undefined ? {} : { selected: place.diagram.mindmap })}
              onSelect={(name) => go({ ...place, diagram: { ...place.diagram, mindmap: name } })}
              {...(openCode === undefined ? {} : { onOpenCode: openCode })}
              {...(onClose === undefined ? {} : { onClose, closeLabel })}
              {...(starter === undefined || ask === undefined ? {} : { starter: { ...starter, onAsk: ask } })} />
          </Suspense>
        )}
      </section>
    );
  }

  return (
    <section className="plan-workspace" aria-label="Plan">
      <h1 className="sr-only">Plan</h1>
      {planStarter !== undefined && !isDiagramView(view) && (
        <p className="plan-workspace__next">
          <span>{planStarter.words}</span>
          <button type="button" onClick={() => ask?.(planStarter.words)}>{planStarter.label}</button>
        </p>
      )}
      {projection === undefined ? opening : isDiagramView(view) ? (
        <Suspense fallback={opening}>
          <ProjectDiagrams kind={view} diagrams={projection.diagrams ?? []} projectId={projectId} client={client} tabs={tabs}
            {...(place.diagram?.[view] === undefined ? {} : { selected: place.diagram[view] })}
            onSelect={(name) => go({ ...place, diagram: { ...place.diagram, [view]: name } })}
            {...(openCode === undefined ? {} : { onOpenCode: openCode })}
            {...(onClose === undefined ? {} : { onClose })} />
        </Suspense>
      ) : plan === undefined ? (<>
        <div className="plan-workspace__bar">{tabs}{close}</div>
        <div className="plan-workspace__start">
          <h2>This project has no plan yet</h2>
          <p className="planning-review__caption">Ask the Agent in the conversation, for example: “Plan this in phases before building anything.”</p>
        </div>
      </>) : loadingClosedTasks ? (
        <><div className="plan-workspace__bar">{tabs}{close}</div><p className="workspace-tabs__state" role="status">Loading Task history…</p></>
      ) : (
        <Suspense fallback={opening}>
          <WorkHierarchyView humanWaitDefaults={cockpit.humanWaitDefaults} agentActivity={cockpit.agentActivity} projection={projection.plan === undefined ? { ...projection, plan } : projection} agents={agents} mode="plan" planView={view}
            onPlanView={show}
            {...(onClose === undefined ? {} : { onClosePlan: onClose })}
            onOpenWorkItem={(item) => onOpenTab(workItemTab(item.id, item.key, item.title))}
            {...(commands.decideProjectPlan === undefined ? {} : { onPlanDecision: commands.decideProjectPlan })} />
        </Suspense>
      )}
    </section>
  );
}
