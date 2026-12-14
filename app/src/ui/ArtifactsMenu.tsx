/**
 * ADR-407: the menu bar's Artifacts menu. The flow's artifacts come first, grouped by the step that makes
 * them, each once at its latest version as the work view projects it: the mind maps, the designs, then the
 * plan with its Architecture, Flowchart and Sequence diagrams, each opening where its step draws it
 * (ADR-405). The catalog's other types that hold something follow with their counts, read when the menu
 * opens, and each opens its list in a dialog. The menu orders and counts nothing itself (UI-157).
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ProjectArtifactCounts } from "@orchestra/schemas/wire/artifacts";
import type { ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import type { LinkedDocumentTarget, ProjectArtifactCitation } from "../core/workspace-tabs.js";
import type { ApplicationMenuExtra } from "./ApplicationMenuBar.js";
import { flowStepView } from "./flow-steps.js";
import type { DiagramView, PlanLayout, PlanView } from "./plan-tabs.js";
import type { ArtifactFolder } from "./ProjectArtifactList.js";

// A type's list loads only when one is chosen.
const ProjectArtifactList = lazy(() => import("./ProjectArtifactList.js"));

type Work = NonNullable<ProjectCockpitProjection["workHierarchy"]>;

/** The catalog's types the flow's groups leave out, in the order people browse them, with what each holds (ADR-316). */
const FOLDERS: readonly ArtifactFolder[] = [
  { type: "input", label: "Inputs", holds: "Files you sent in the conversation" },
  { type: "research", label: "Research", holds: "Research and discussion reports" },
  { type: "asset", label: "Assets", holds: "Media the product uses" },
  { type: "deliverable", label: "Deliverables", holds: "Finished work the Tasks delivered" },
  { type: "evidence", label: "Evidence", holds: "Proof that something works" },
];

const KINDS: Readonly<Record<DiagramView, string>> = { mindmap: "Mind map", architecture: "Architecture", flowchart: "Flowchart", sequence: "Sequence" };

/** Where the flow's artifacts open: a diagram in its step, a design in Design mode, the plan's phases in Plan mode. */
export interface ArtifactOpeners {
  readonly planContinuing?: boolean;
  readonly startPlan: (view?: PlanView, diagram?: { readonly kind: DiagramView; readonly name: string }) => void;
  readonly openDesign: (name: string) => void;
  readonly review?: () => void;
  /** The layout the plan's phases were left in. */
  readonly phases: () => PlanLayout;
}

/** The catalog's counts as last read for a project, and whether a read is under way or failed. */
interface Catalog {
  readonly projectId: string;
  readonly status: "reading" | "read" | "failed";
  readonly counts?: ProjectArtifactCounts;
}

/**
 * The Artifacts menu of one project: its items, and the list of the type chosen from it. Without openers, as while the
 * project has no Agent, the flow's items are unavailable, as the rail's steps are.
 */
export function useArtifactsMenu(projectId: string, work: Work | undefined, client: ProjectWorkspaceFilesPort | undefined,
  open: ArtifactOpeners | undefined, onOpenLink?: (href: string) => void,
  onOpenDocument?: (target: LinkedDocumentTarget) => void): ApplicationMenuExtra & {
    readonly openArtifact?: (artifact: ProjectArtifactCitation) => void;
    readonly openSavedFile?: (reference: string) => void;
  } {
  const [catalog, setCatalog] = useState<Catalog>();
  const [list, setList] = useState<{ readonly projectId: string; readonly folder: ArtifactFolder }>();
  const reading = useRef<AbortController>(undefined);
  useEffect(() => () => reading.current?.abort(), [projectId, client]);
  /** Reads the counts again; the last ones stay shown meanwhile, and a failure says so. */
  const read = useCallback(() => {
    if (client?.listArtifacts === undefined) return;
    reading.current?.abort();
    const abort = new AbortController();
    reading.current = abort;
    const kept = (current: Catalog | undefined) => current?.projectId === projectId && current.counts !== undefined ? { counts: current.counts } : {};
    setCatalog((current) => ({ projectId, status: "reading", ...kept(current) }));
    void client.listArtifacts({ projectId, signal: abort.signal }).then((page) => {
      if (!abort.signal.aborted) setCatalog({ projectId, status: "read", counts: page.counts });
    }, () => {
      if (!abort.signal.aborted) setCatalog((current) => ({ projectId, status: "failed", ...kept(current) }));
    });
  }, [client, projectId]);
  const chosen = list?.projectId === projectId && client !== undefined ? list.folder : undefined;
  const openArtifact = useCallback((artifact: ProjectArtifactCitation) => {
    setList(undefined); onOpenDocument?.({ kind: "artifact", ...artifact });
  }, [onOpenDocument]);
  const openSavedFile = useCallback((reference: string) => {
    setList(undefined); onOpenDocument?.({ kind: "savedFile", reference });
  }, [onOpenDocument]);
  const openWeb = useCallback((href: string) => {
    setList(undefined); onOpenLink?.(href);
  }, [onOpenLink]);
  const links = {
    ...(onOpenDocument === undefined || client?.readArtifact === undefined ? {} : { onOpenArtifact: openArtifact }),
    ...(onOpenDocument === undefined || client?.readLinkedFile === undefined ? {} : { onOpenSavedFile: openSavedFile }),
    ...(onOpenLink === undefined ? {} : { onOpenLink: openWeb }),
  };
  return {
    label: "Artifacts",
    className: "artifacts-menu",
    items: (close) => <ArtifactsMenuItems work={work} open={open} close={close} onRead={read}
      catalog={client?.listArtifacts === undefined ? undefined : catalog?.projectId === projectId ? catalog : { projectId, status: "reading" }}
      onChoose={(folder) => { close(); setList({ projectId, folder }); }} />,
    ...(links.onOpenArtifact === undefined ? {} : { openArtifact: links.onOpenArtifact }),
    ...(links.onOpenSavedFile === undefined ? {} : { openSavedFile: links.onOpenSavedFile }),
    ...(chosen === undefined ? {} : { opened: (
      <Suspense fallback={null}>
        <ProjectArtifactList key={`${projectId}:${chosen.type}`} projectId={projectId} client={client!} folder={chosen} onClose={() => setList(undefined)} {...links} />
      </Suspense>
    ) }),
  };
}

/** The menu's items: the flow's artifacts by step, then the other types that hold something. */
function ArtifactsMenuItems({ work, open, close, catalog, onRead, onChoose }: {
  readonly work: Work | undefined;
  readonly open: ArtifactOpeners | undefined;
  readonly close: () => void;
  /** The catalog's counts; absent where this app cannot read the catalog. */
  readonly catalog: Catalog | undefined;
  readonly onRead: () => void;
  readonly onChoose: (folder: ArtifactFolder) => void;
}) {
  // The counts are read each time the menu opens.
  useEffect(() => { onRead(); }, [onRead]);
  /** One menu item: its title, a detail beside it, and where choosing it goes; with nowhere to go it is unavailable. */
  const item = (key: string, title: string, detail: string | undefined, go: (() => void) | undefined): ReactNode => (
    <button key={key} type="button" role="menuitem" tabIndex={-1} className="artifacts-menu__item" disabled={go === undefined}
      aria-label={detail === undefined ? title : `${title}, ${detail}`} onClick={() => { close(); go?.(); }}>
      <span title={title}>{title}</span>{detail !== undefined && <small>{detail}</small>}
    </button>
  );
  /** A step's artifacts under its name; a step with none is left out. */
  const group = (label: string, items: readonly ReactNode[]): ReactNode => items.length === 0 ? null : (
    <div key={label} role="group" aria-label={label} className="artifacts-menu__group">
      <span className="artifacts-menu__heading" aria-hidden="true">{label}</span>
      {items}
    </div>
  );
  const diagrams = work?.diagrams ?? [];
  const steps = [
    group("Mind map", diagrams.filter(({ kind }) => kind === "mindmap").map(({ name, title }) =>
      item(`diagram:${name}`, title, undefined, open && (() => open.startPlan("mindmap", { kind: "mindmap", name }))))),
    group("Design", [
      ...(open?.review ? [item("assets", "Assets", undefined, open.review)] : []),
      ...(work?.designs ?? []).map(({ name, title, screens }) =>
      item(`design:${name}`, title, `${screens} ${screens === 1 ? "screen" : "screens"}`, open && (() => open.openDesign(name))))]),
    group("Plan", [
      ...(work?.plan === undefined ? [] : [item("plan", "Plan", work.flow === undefined ? undefined : flowStepView(work.flow, "plan", open?.planContinuing).text,
        open && (() => open.startPlan(open.phases())))]),
      ...diagrams.filter(({ kind }) => kind !== "mindmap").map(({ name, kind, title }) =>
        item(`diagram:${name}`, title, KINDS[kind], open && (() => open.startPlan(kind, { kind, name })))),
    ]),
  ].filter((node) => node !== null);
  const counts = catalog?.counts;
  const types = counts === undefined ? [] : FOLDERS.filter(({ type }) => counts[type] > 0);
  /** A line that says how the other artifacts stand. */
  const note = (text: string): ReactNode => <button type="button" role="menuitem" tabIndex={-1} className="artifacts-menu__item" disabled>{text}</button>;
  return (
    <>
      {steps}
      {catalog !== undefined && counts === undefined && (catalog.status === "failed" ? <>
        {note("Couldn’t load the other artifacts")}
        <button type="button" role="menuitem" tabIndex={-1} className="artifacts-menu__item" onClick={onRead}>Try again</button>
      </> : note("Loading…"))}
      {types.length > 0 && <>
        {steps.length > 0 && <div role="separator" className="artifacts-menu__separator" />}
        <div role="group" aria-label="Other artifacts" className="artifacts-menu__group">
          {types.map((folder) => {
            const count = counts![folder.type];
            return (
              <button key={folder.type} type="button" role="menuitem" tabIndex={-1} className="artifacts-menu__item" title={folder.holds}
                aria-label={`${folder.label}, ${count} ${count === 1 ? "artifact" : "artifacts"}`} onClick={() => onChoose(folder)}>
                <span>{folder.label}</span><small>{count}</small>
              </button>
            );
          })}
        </div>
      </>}
      {steps.length === 0 && types.length === 0 && (catalog === undefined || counts !== undefined) && note("No artifacts yet")}
    </>
  );
}
