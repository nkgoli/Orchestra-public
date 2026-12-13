/** Route typed workspace tabs to file, Git, governance, canvas and browser views. Service ports own data access and commands; native browser visibility follows tab and dialog state. */
import "./workspace-browser-start.css";
import { StudioDownload } from "./StudioDownload.js";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactNode } from "react";
import { projectRelativePath, validateProjectWorkspaceDirectory, type ProjectWorkspaceFileLocation, type ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import { workspaceReadFailure, type WorkspaceReadFailure } from "./workspace-read-failure.js";
import { WorkspaceReadFailureIndicator } from "./WorkspaceReadFailureIndicator.js";
import type { ProjectGitChangesPort } from "../core/project-git-changes.js";
import type {
  CanvasAction,
  CanvasOccupancy,
  CanvasProjection,
} from "../core/canvas.js";
import type {
  DeliveryPreviewClientPort,
} from "../core/delivery-preview.js";
import type {
  OutputFileClientPort,
  OutputFileContent,
  OutputMediaContent,
  WorkspaceTab,
} from "../core/workspace-tabs.js";
import type { WorkHierarchyProjection } from "../core/work-hierarchy.js";
import type { AgentActivityProjection } from "../core/agent-activity.js";
import type { MemoryInspectorView as MemoryInspectorProjection } from "../core/memory-inspector.js";
import type { TaskWorkingSetAuditView } from "../core/task-working-set-audit.js";
import type {
  BrowserTabWebviewPort,
  DeliveryPreviewWebviewPort,
  DiagnosticsPort,
} from "../shell/ports.js";
import { DeliveryPreviewPane } from "./DeliveryPreviewPane.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { CommitDiff } from "./ProjectCommitHistory.js";
import { ProjectCodeFileView } from "./ProjectCodeFileView.js";
import type { CodeDefinitionOutcome, CodeDefinitionRequest, CodeEditorSessions } from "./code-editor-sessions.js";
import { WorkspaceBrowserStart } from "./WorkspaceBrowserStart.js";
import { WorkspaceBrowserView } from "./WorkspaceBrowserView.js";
import type { WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import type { ReportLinkOpeners } from "./LinkedProjectReport.js";
import type {
  HighlightedSource,
  HighlightedSourceToken,
} from "./source-highlighter.js";

const MAX_HIGHLIGHT_CHARACTERS = 200_000;

const ContextualCanvas = lazy(async () => {
  const module = await import("./ContextualCanvas.js");
  return { default: module.ContextualCanvas };
});
const GovernanceWorkspaceView = lazy(() => import("./GovernanceWorkspaceView.js"));
const UsageDashboardView = lazy(async () => { const module = await import("./UsageDashboardView.js"); return { default: module.UsageDashboardView }; });
const WorkspaceMediaView = lazy(() => import("./WorkspaceMediaView.js"));
const LinkedProjectReport = lazy(() => import("./LinkedProjectReport.js"));
const GitDiffView = lazy(async () => { const module = await import("./GitDiffView.js"); return { default: module.GitDiffView }; });

/** Without Code mode's editors there is nothing to watch for unsaved edits. */
const NO_SESSIONS = { subscribe: () => () => undefined, version: () => 0 } as const;

/** Supply projected view data, admitted read/command ports and explicit navigation callbacks for the selected project. */
export interface WorkspaceTabPaneProps {
  readonly gitChanges?: ProjectGitChangesPort;
  readonly presentation?: "contextual" | "code";
  readonly projectId: string;
  readonly projectName?: string;
  readonly searchContent?: ReactNode;
  readonly tabs: readonly WorkspaceTab[];
  readonly activeTabId: string;
  /** True while a DOM dialog (Settings, agent editor, project editor, connection dialog)
      is open. Native child WebViews render above the DOM regardless of z-index, so they
      must be told to hide explicitly rather than covered by the dialog's backdrop. */
  readonly dialogOpen?: boolean;
  readonly outputFiles?: OutputFileClientPort;
  readonly workspaceFiles?: ProjectWorkspaceFilesPort;
  readonly documentLinks?: ReportLinkOpeners;
  /** ADR-387: Code mode's open editors; with them, project files open in the editor rather than the read-only viewer. */
  readonly editorSessions?: CodeEditorSessions;
  /** ADR-387: go to a definition or list references of an identifier from the editor. */
  readonly onCodeDefinition?: (request: CodeDefinitionRequest) => Promise<CodeDefinitionOutcome>;
  readonly onCodeReferences?: (identifier: string) => void;
  readonly onWorkspaceFileFailure?: (path: string, revision: string, failure: WorkspaceReadFailure | undefined) => void;
  readonly onWorkspaceFileRevisionChange?: (path: string, previous: string, next: string) => void;
  readonly browser?: BrowserTabWebviewPort;
  readonly deliveryPreview?: {
    readonly client: DeliveryPreviewClientPort;
    readonly webview: DeliveryPreviewWebviewPort;
    readonly diagnostics?: DiagnosticsPort;
  };
  readonly workHierarchy?: WorkHierarchyProjection;
  readonly agentActivity?: AgentActivityProjection | undefined;
  readonly results?: import("./WorkResult.js").WorkResultContext | undefined;
  readonly recovery?: import("./WorkRecovery.js").WorkRecoveryContext | undefined;
  readonly loadingClosedTasks?: boolean;
  readonly usageBootstrap?: import("../shell/ports.js").ConnectionBootstrap;
  readonly taskUsageClient?: TaskUsageClientPort;
  readonly memoryInspector?: MemoryInspectorProjection;
  readonly memoryCommands?: {
    readonly preview: (
      recordId: string,
      verb: import("../core/memory-inspector.js").MemoryCurationVerb,
    ) => void;
    readonly commit: (
      preview: import("../core/memory-inspector.js").MemoryCurationPreview,
    ) => void;
  };
  readonly agents?: readonly WorkspaceAgent[];
  readonly onLoadTaskWorkingSetAudit?: (
    projectId: string,
    taskId: string,
  ) => Promise<TaskWorkingSetAuditView | null>;
  readonly activeWorkItemRoute?: string;
  readonly onOpenThreadRoute?: (threadRoute: string) => void;
  readonly onOpenWorkItem?: (workItemId: string, key: string, title?: string) => void;
  /** ADR-311/312: the human's typed plan decisions from the planning board. */
  readonly onPlanDecision?: (decision: import("../core/project-plan.js").ProjectPlanDecision) => Promise<boolean>;
  readonly onOpenMemoryRecord?: (recordId: string, title: string) => void;
  readonly onOpenEvidence: (coordinate: string) => void;
  readonly canvases?: readonly CanvasProjection[];
  readonly canvasPinned?: boolean;
  readonly canvasOccupancy?: Exclude<CanvasOccupancy, "hidden">;
  readonly onCanvasPinnedChange?: (pinned: boolean) => void;
  readonly onCanvasOccupancyChange?: (occupancy: CanvasOccupancy) => void;
  readonly onCanvasAction?: (action: CanvasAction) => void;
  readonly onOpenCanvasCoordinate?: (coordinate: string) => void;
  readonly onActivate: (tabId: string) => void;
  readonly onClose: (tabId: string) => void;
  readonly onNewBrowserTab?: () => void;
  readonly onOpenBrowser?: (tabId: string, tab: WorkspaceTab) => void;
}

/** Render tab chrome and the selected view while keeping browser instances mounted across tab selection. */
export function WorkspaceTabPane({
  presentation = "contextual",
  projectId,
  projectName = "Project",
  searchContent,
  tabs,
  activeTabId,
  dialogOpen = false,
  outputFiles,
  workspaceFiles,
  documentLinks,
  editorSessions,
  onCodeDefinition,
  onCodeReferences,
  onWorkspaceFileFailure,
  onWorkspaceFileRevisionChange,
  gitChanges,
  browser,
  deliveryPreview,
  workHierarchy,
  agentActivity,
  results,
  recovery,
  loadingClosedTasks,
  usageBootstrap,
  taskUsageClient,
  memoryInspector,
  memoryCommands,
  agents = [],
  onLoadTaskWorkingSetAudit,
  activeWorkItemRoute,
  onOpenThreadRoute,
  onOpenWorkItem,
  onPlanDecision,
  onOpenMemoryRecord,
  onOpenEvidence,
  canvases = [],
  canvasPinned = false,
  canvasOccupancy = "compact",
  onCanvasPinnedChange = () => undefined,
  onCanvasOccupancyChange = () => undefined,
  onCanvasAction = () => undefined,
  onOpenCanvasCoordinate = () => undefined,
  onActivate,
  onClose,
  onNewBrowserTab,
  onOpenBrowser,
}: WorkspaceTabPaneProps) {
  const tabStrip = useRef<HTMLDivElement>(null);
  const active = tabs.find(({ id }) => id === activeTabId) ?? tabs.at(-1);
  // ADR-387: the tab strip marks files with unsaved edits as soon as they gain or lose them.
  useSyncExternalStore(editorSessions?.subscribe ?? NO_SESSIONS.subscribe, editorSessions?.version ?? NO_SESSIONS.version);
  const [, redrawFailures] = useReducer((value: number) => value + 1, 0);
  const failures = useMemo(() => new Map<string, WorkspaceReadFailure>(), [projectId, outputFiles, workspaceFiles]);
  /** Attach failure feedback to the selected file tab and forward revision-bound workspace failures to the sidebar. */
  const onFileFailure = useCallback((failure: WorkspaceReadFailure | undefined) => {
    if (active?.kind !== "file") return;
    if (failure === undefined) failures.delete(active.id);
    else failures.set(active.id, failure);
    redrawFailures();
    if (active.source === "projectWorkspace") onWorkspaceFileFailure?.(active.relativePath, active.workspaceRevision, failure);
  }, [active, failures, onWorkspaceFileFailure]);

  useEffect(() => {
    const open = new Set(tabs.map(({ id }) => id));
    for (const id of failures.keys()) if (!open.has(id)) failures.delete(id);
  }, [failures, tabs]);

  useLayoutEffect(() => {
    const strip = tabStrip.current;
    const selected = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (strip === null || selected === undefined || selected === null) return;
    const bounds = strip.getBoundingClientRect(), tab = selected.getBoundingClientRect();
    // Scroll only tab chrome; opening a browser must not move the conversation.
    if (tab.left < bounds.left) strip.scrollLeft += tab.left - bounds.left;
    else if (tab.right > bounds.right) strip.scrollLeft += tab.right - bounds.right;
  }, [active?.id]);
  if (active === undefined) return null;
  const governanceScroll =
    active.kind === "work" ||
    active.kind === "workItem" ||
    active.kind === "memory" ||
    active.kind === "memoryRecord";
  const documentScroll = active.kind === "document";
  const Pane = presentation === "code" ? "section" : "aside";

  return (
    <Pane className="workspace-tabs" aria-label={presentation === "code" ? "Code files" : "Contextual workspace"}>
      <div className="workspace-tabs__bar">
        {/* A tab list holds only its tabs: a tab closes with Delete, and its × is for the pointer (WAI-ARIA tabs pattern). */}
        <div className="workspace-tabs__strip" ref={tabStrip} role="tablist" aria-label={presentation === "code" ? "Open files" : "Open views"}>
          {tabs.map((tab) => (
            <div className="workspace-tabs__tab-wrap" key={tab.id}>
              <button
                type="button"
                role="tab"
                aria-selected={tab.id === active.id}
                tabIndex={tab.id === active.id ? 0 : -1}
                className="workspace-tabs__tab"
                title={[tab.kind === "file" ? tab.relativePath : tab.title,
                  tab.kind === "file" && tab.source === "projectWorkspace" ? `Revision: ${tab.workspaceRevision}` : undefined,
                  failures.get(tab.id)?.detail].filter(Boolean).join("\n")}
                aria-description={[tab.kind === "file" && tab.source === "projectWorkspace" ? `Revision: ${tab.workspaceRevision}` : undefined,
                  failures.get(tab.id)?.message].filter(Boolean).join(". ") || undefined}
                aria-keyshortcuts={tab.kind === "search" ? undefined : "Delete"}
                onClick={() => onActivate(tab.id)}
                onKeyDown={(event) => {
                  if (event.key === "Delete" && tab.kind !== "search") {
                    event.preventDefault();
                    onClose(tab.id);
                    // The tab that takes its place keeps the keyboard in the list.
                    requestAnimationFrame(() => tabStrip.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus());
                    return;
                  }
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const index = tabs.findIndex(({ id }) => id === tab.id);
                  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                    : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                  onActivate(tabs[next]!.id);
                  tabStrip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                }}
              >
                <FactoryIcon name={tabIcon(tab)} />
                <span>{tab.title}</span>
                {editorSessions?.isDirty(tab.id) === true && <span className="workspace-tabs__edited" aria-label="Unsaved changes" title="Unsaved changes">●</span>}
                {failures.has(tab.id) && <WorkspaceReadFailureIndicator failure={failures.get(tab.id)!} />}
              </button>
              {tab.kind !== "search" && <button
                  type="button"
                  className="workspace-tabs__close"
                  tabIndex={-1}
                  aria-hidden="true"
                  aria-label={`Close ${tab.title}`}
                  onClick={() => onClose(tab.id)}
                >
                  &times;
                </button>}
            </div>
          ))}
        </div>
        {onNewBrowserTab !== undefined && <button type="button" className="workspace-new-browser"
          aria-label="New browser tab" title="New browser tab" onClick={onNewBrowserTab}><FactoryIcon name="plus" size={17} /></button>}
        {presentation === "code" && !(editorSessions !== undefined && active.kind === "search") &&
          <span className="project-code-workspace__mode"
            title={active.kind === "file" && active.source === "projectWorkspace"
              ? active.workspaceRevision.startsWith("folder:") ? "The project folder's current files" : `Commit: ${active.workspaceRevision}` : undefined}>
            {active.kind === "file" && active.source === "projectWorkspace"
              ? active.workspaceRevision.startsWith("folder:") ? editorSessions !== undefined ? "Current files" : "Read-only · Working tree"
                : `Read-only · ${active.workspaceRevision.slice(0, 8)}` : "Read-only"}
          </span>}
      </div>

      <div
        className={`workspace-tabs__body${governanceScroll ? " workspace-tabs__body--governance" : documentScroll ? " workspace-tabs__body--document" : ""}`}
        role="tabpanel"
        tabIndex={governanceScroll || documentScroll ? 0 : undefined}
        aria-label={governanceScroll || documentScroll ? `${active.title} content` : undefined}
      >
        {active.kind === "search" ? searchContent : active.kind === "usage" ? (
          <Suspense fallback={<div className="workspace-tabs__state" role="status">Opening usage dashboard…</div>}>
            <UsageDashboardView projectId={projectId} {...(usageBootstrap === undefined ? {} : { bootstrap: usageBootstrap })} />
          </Suspense>
        ) : active.kind === "memory" ? (
          <Suspense
            fallback={
              <div className="workspace-tabs__state" role="status">
                Opening memory inspector…
              </div>
            }
          >
            <GovernanceWorkspaceView
              kind="memory"
              {...(memoryInspector === undefined ? {} : { projection: memoryInspector })}
              {...(memoryCommands === undefined ? {} : { commands: memoryCommands })}
              openRecordIds={tabs.flatMap((tab) =>
                tab.kind === "memoryRecord" ? [tab.recordId] : [],
              )}
              {...(onOpenMemoryRecord === undefined
                ? {}
                : { onOpenRecord: onOpenMemoryRecord })}
            />
          </Suspense>
        ) : active.kind === "work" && loadingClosedTasks ? (
          <div className="workspace-tabs__state" role="status">Loading Task history…</div>
        ) : active.kind === "work" ? (
          <Suspense
            fallback={
              <div className="workspace-tabs__state" role="status">
                Opening work hierarchy...
              </div>
            }
          >
            <GovernanceWorkspaceView
              kind="work"
              projectId={projectId}
              agents={agents}
              {...(activeWorkItemRoute === undefined ? {} : { activeWorkItemRoute })}
              {...(onOpenThreadRoute === undefined ? {} : { onOpenThreadRoute })}
              {...(workHierarchy === undefined ? {} : { projection: workHierarchy })}
              agentActivity={agentActivity}
              results={results}
              recovery={recovery}
              openWorkItemIds={tabs.flatMap((tab) =>
                tab.kind === "workItem" ? [tab.workItemId] : [],
              )}
              {...(onOpenWorkItem === undefined
                ? {}
                : { onOpenWorkItem: (item: { id: string; key: string; title?: string }) => onOpenWorkItem(item.id, item.key, item.title) })}
              {...(onLoadTaskWorkingSetAudit === undefined
                ? {}
                : { loadTaskWorkingSetAudit: onLoadTaskWorkingSetAudit })}
              {...(onPlanDecision === undefined ? {} : { onPlanDecision })}
            />
          </Suspense>
        ) : active.kind === "memoryRecord" ? (
          <Suspense
            fallback={
              <div className="workspace-tabs__state" role="status">
                Opening {active.title}…
              </div>
            }
          >
            <GovernanceWorkspaceView
              kind="memory"
              recordId={active.recordId}
              {...(memoryInspector === undefined ? {} : { projection: memoryInspector })}
              {...(memoryCommands === undefined ? {} : { commands: memoryCommands })}
            />
          </Suspense>
        ) : active.kind === "workItem" && loadingClosedTasks && taskUsageClient === undefined &&
          !workHierarchy?.items.some(item => item.id === active.workItemId) ? (
          <div className="workspace-tabs__state" role="status">Loading this Task…</div>
        ) : active.kind === "workItem" ? (
          <Suspense
            fallback={
              <div className="workspace-tabs__state" role="status">
                Opening {active.title}...
              </div>
            }
          >
            <GovernanceWorkspaceView
              kind="work"
              projectId={projectId}
              agents={agents}
              workItemId={active.workItemId}
              {...(taskUsageClient === undefined ? {} : { taskUsageClient })}
              {...(onOpenThreadRoute === undefined ? {} : { onOpenThreadRoute })}
              {...(workHierarchy === undefined ? {} : { projection: workHierarchy })}
              agentActivity={agentActivity}
              results={results}
              recovery={recovery}
              {...(onOpenWorkItem === undefined
                ? {}
                : { onOpenWorkItem: (item: { id: string; key: string; title?: string }) => onOpenWorkItem(item.id, item.key, item.title) })}
              {...(onLoadTaskWorkingSetAudit === undefined
                ? {}
                : { loadTaskWorkingSetAudit: onLoadTaskWorkingSetAudit })}
            />
          </Suspense>
        ) : active.kind === "canvas" ? (
          <Suspense fallback={<div className="workspace-tabs__state" role="status">Opening project view…</div>}>
            {(() => {
              const projection = canvases.find(({ envelope }) => envelope.viewKind === active.viewKind);
              return projection === undefined ? (
                <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
                  <strong>Project view unavailable</strong>
                  <p>The named server projection is no longer current.</p>
                </div>
              ) : (
                <ContextualCanvas
                  projection={projection}
                  occupancy={canvasOccupancy}
                  pinned={canvasPinned}
                  onPinnedChange={onCanvasPinnedChange}
                  onOccupancyChange={onCanvasOccupancyChange}
                  onAction={onCanvasAction}
                  onOpenCoordinate={onOpenCanvasCoordinate}
                />
              );
            })()}
          </Suspense>
        ) : active.kind === "historyDiff" ? (
          <CommitDiff key={`${projectId}:${active.revision}:${active.entry.commitSha}:${active.path ?? ""}`}
            projectId={projectId} revision={active.revision} entry={active.entry} client={gitChanges} path={active.path} />
        ) : active.kind === "diff" && active.source === "projectGit" ? (
          <Suspense fallback={<div className="workspace-tabs__state" role="status">Opening Git review…</div>}>
            <GitDiffView key={`${projectId}:${active.id}`} projectId={projectId}
              candidateId={active.candidateId} baseCommit={active.baseCommit} commitSha={active.commitSha}
              {...(active.path === undefined ? {} : { path: active.path })}
              {...(gitChanges === undefined ? {} : { client: gitChanges })} />
          </Suspense>
        ) : active.kind === "document" && workspaceFiles !== undefined ? (
          <Suspense fallback={<div className="workspace-tabs__state" role="status">Opening file…</div>}>
            <LinkedProjectReport key={`${projectId}:${active.id}`} projectId={projectId} client={workspaceFiles}
              target={active.target} {...documentLinks} />
          </Suspense>
        ) : active.kind === "file" && active.source === "projectWorkspace" && presentation === "code" && editorSessions !== undefined && workspaceFiles !== undefined ? (
          <ProjectCodeFileView
            key={`${projectId}:${active.id}`}
            projectId={projectId}
            projectName={projectName}
            tabId={active.id}
            relativePath={active.relativePath}
            workspaceRevision={active.workspaceRevision}
            {...(active.location === undefined ? {} : { location: active.location })}
            workspaceFiles={workspaceFiles}
            sessions={editorSessions}
            onFailure={onFileFailure}
            {...(onWorkspaceFileRevisionChange === undefined ? {} : { onRevisionChange: onWorkspaceFileRevisionChange })}
            {...(onCodeDefinition === undefined ? {} : { onDefinition: onCodeDefinition })}
            {...(onCodeReferences === undefined ? {} : { onReferences: onCodeReferences })}
          />
        ) : active.kind === "file" ? (
          <WorkspaceFileView
            key={`${projectId}:${active.id}`}
            showFileHeader={presentation !== "code"}
            {...(presentation === "code" ? { breadcrumbProjectName: projectName } : {})}
            projectId={projectId}
            relativePath={active.relativePath}
            {...(active.agentAttemptId === undefined
              ? {}
              : { agentAttemptId: active.agentAttemptId })}
            client={outputFiles}
            {...(active.source !== "projectWorkspace" && active.output !== undefined ? { output: active.output } : {})}
            {...(active.source === "projectWorkspace" ? { workspaceRevision: active.workspaceRevision } : {})}
            {...(active.source === "projectWorkspace" && active.location !== undefined ? { location: active.location } : {})}
            {...(workspaceFiles === undefined ? {} : { workspaceFiles })}
            onFailure={onFileFailure}
            {...(onWorkspaceFileRevisionChange === undefined ? {} : { onRevisionChange: onWorkspaceFileRevisionChange })}
          />
        ) : active.kind === "browser" ? null : active.kind === "preview" && deliveryPreview !== undefined ? (
          <DeliveryPreviewPane
            projectId={projectId}
            client={deliveryPreview.client}
            webview={deliveryPreview.webview}
            obscured={dialogOpen}
            {...(deliveryPreview.diagnostics === undefined
              ? {}
              : { diagnostics: deliveryPreview.diagnostics })}
            onOpenEvidence={onOpenEvidence}
          />
        ) : (
          <section className="workspace-tabs__placeholder">
            <FactoryIcon name={tabIcon(active)} size={24} />
            <h2>{active.title}</h2>
            <p>
              This authorized {active.kind} view will load from its typed project
              coordinate.
            </p>
          </section>
        )}
        {tabs.flatMap((tab) =>
          tab.kind === "browser"
            ? tab.url === undefined ? [<WorkspaceBrowserStart key={`${projectId}:${tab.id}`}
                active={tab.id === active.id} available={browser !== undefined && onOpenBrowser !== undefined}
                onOpen={(destination) => onOpenBrowser?.(tab.id, destination)} />] : [
                <WorkspaceBrowserView
                  key={`${projectId}:${tab.id}`}
                  tabId={JSON.stringify([projectId, tab.id])}
                  url={tab.url}
                  active={tab.id === active.id && !dialogOpen}
                  browser={browser}
                />,
              ]
            : [],
        )}
      </div>
    </Pane>
  );
}

/** Read the selected Output or workspace revision through its supplied port; stale revisions advance only after the explicit refresh action. */
function WorkspaceFileView({
  showFileHeader = true,
  breadcrumbProjectName,
  projectId,
  relativePath,
  agentAttemptId,
  output,
  client,
  workspaceRevision,
  location,
  workspaceFiles,
  onFailure,
  onRevisionChange,
}: {
  readonly showFileHeader?: boolean;
  readonly breadcrumbProjectName?: string;
  readonly projectId: string;
  readonly relativePath: string;
  readonly agentAttemptId?: string;
  readonly output?: import("../core/project-output.js").SubmittedOutputReference;
  readonly client?: OutputFileClientPort;
  readonly workspaceRevision?: string;
  readonly location?: ProjectWorkspaceFileLocation;
  readonly workspaceFiles?: ProjectWorkspaceFilesPort;
  readonly onFailure: (failure: WorkspaceReadFailure | undefined) => void;
  readonly onRevisionChange?: (path: string, previous: string, next: string) => void;
}) {
  const [state, setState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly file: OutputFileContent | OutputMediaContent }
    | { readonly status: "failed"; readonly failure: WorkspaceReadFailure }
  >({ status: "loading" });
  const [reload, setReload] = useState(0);
  const [openLatest, setOpenLatest] = useState(false);
  const callbacks = useRef({ onFailure, onRevisionChange });
  callbacks.current = { onFailure, onRevisionChange };

  useEffect(() => {
    const abort = new AbortController();
    setState({ status: "loading" });

    /** Translate failures for the current read and ignore completions from an aborted or replaced view. */
    const failed = (error: unknown): void => {
      if (abort.signal.aborted) return;
      const failure = workspaceReadFailure(error, "file");
      setState({ status: "failed", failure });
      callbacks.current.onFailure(failure);
    };
    if (workspaceRevision === undefined ? client === undefined : workspaceFiles === undefined) {
      failed(new Error("PROJECT_WORKSPACE_UNAVAILABLE"));

      return () => abort.abort();
    }
    if (openLatest && workspaceRevision !== undefined) {
      const request = { projectId, relativePath: "", signal: abort.signal };
      void Promise.resolve().then(() => workspaceRevision.startsWith("folder:") && workspaceFiles!.listFolderDirectory !== undefined
        ? workspaceFiles!.listFolderDirectory(request) : workspaceFiles!.listDirectory(request)).then((value) => {
        const current = validateProjectWorkspaceDirectory(value, request);
        if (abort.signal.aborted) return;
        if (current.workspaceRevision === workspaceRevision) {
          failed(new Error("PROJECT_WORKSPACE_REVISION_UNAVAILABLE"));
          return;
        }
        // Only an explicit user action changes an open file's immutable coordinate.
        callbacks.current.onRevisionChange?.(relativePath, workspaceRevision, current.workspaceRevision);
      }).catch(failed);

      return () => abort.abort();
    }
    const reading = Promise.resolve().then(() => workspaceRevision === undefined
      ? client!.read(projectId, relativePath, abort.signal, agentAttemptId, output)
      : workspaceFiles!.readFile({ projectId, relativePath, workspaceRevision, signal: abort.signal }));
    void reading.then(
      (file) => {
        if (abort.signal.aborted) return;
        if (workspaceRevision !== undefined && (file === null || typeof file !== "object" || !("content" in file) || file.relativePath !== relativePath ||
            typeof file.content !== "string" || file.content.length > 1_048_576 ||
            typeof file.language !== "string" || file.language.length > 128 ||
            typeof file.mediaType !== "string" || file.mediaType.length > 128 ||
            !Number.isSafeInteger(file.byteLength) || file.byteLength < 0 || typeof file.truncated !== "boolean")) {
          failed(new Error("PROJECT_WORKSPACE_RESPONSE_INVALID"));
          return;
        }
        setState({ status: "ready", file });
        callbacks.current.onFailure(undefined);
      },
      failed,
    );

    return () => abort.abort();
  }, [agentAttemptId, output, client, projectId, relativePath, workspaceFiles, workspaceRevision, reload, openLatest]);

  if (state.status === "loading") {
    return <div className="workspace-tabs__state" role="status">Opening {relativePath}...</div>;
  }
  if (state.status === "failed") {
    return (
      <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
        <WorkspaceReadFailureIndicator failure={state.failure} />
        <strong>File unavailable</strong>
        <p>{state.failure.message}</p>
        {state.failure.stale && onRevisionChange !== undefined && <p>Open latest revision uses the current integrated revision, not a live branch checkout.</p>}
        <button type="button" onClick={() => {
          setOpenLatest(openLatest || (state.failure.stale && onRevisionChange !== undefined));

          setReload((value) => value + 1);
        }}>{state.failure.stale && onRevisionChange !== undefined ? "Open latest revision" : "Try again"}</button>
      </div>
    );
  }
  return (
    <section className="workspace-file">
      {showFileHeader && <header>
        <span>{state.file.relativePath}</span>
        <small>{state.file.byteLength.toLocaleString()} bytes</small>
      </header>}
      {output && state.file.relativePath === relativePath && <StudioDownload file={state.file} />}
      {breadcrumbProjectName !== undefined && !("kind" in state.file) && <WorkspaceFileBreadcrumb
        projectName={breadcrumbProjectName} relativePath={state.file.relativePath} />}
      {"kind" in state.file ? (
        <Suspense fallback={<div className="workspace-tabs__state" role="status">Preparing preview...</div>}>
          <WorkspaceMediaView file={state.file} />
        </Suspense>
      ) : <WorkspaceSourceCode file={state.file} location={location} />}
      {state.file.truncated && (
        <p className="workspace-file__notice">Large file preview shortened.</p>
      )}
    </section>
  );
}

/** UI-159/160: display-only location from an admitted relative path, never a host path or navigation grant. */
function WorkspaceFileBreadcrumb({ projectName, relativePath }: {
  readonly projectName: string;
  readonly relativePath: string;
}) {
  const viewport = useRef<HTMLElement>(null);
  const segments = useMemo(() => {
    try { return [projectName, ...projectRelativePath(relativePath).split("/")]; }
    catch { return undefined; }
  }, [projectName, relativePath]);

  useEffect(() => {
    // Keep the selected filename visible on a new path without moving keyboard focus.
    if (viewport.current !== null) viewport.current.scrollLeft = viewport.current.scrollWidth;
  }, [segments]);
  if (segments === undefined) return null;
  return <nav ref={viewport} className="project-code-workspace__breadcrumb" aria-label="File path"
    tabIndex={0} dir="ltr" title={segments.join(" › ")}>
    <ol>
      {segments.map((segment, index) => <li key={index}>
        {index > 0 && <span className="project-code-workspace__path-separator" aria-hidden="true">›</span>}
        <span aria-current={index === segments.length - 1 ? "page" : undefined}><bdi>{segment}</bdi></span>
      </li>)}
    </ol>
  </nav>;
}

/** Lazily color bounded source text, retaining plain-text fallback and optional search-line navigation. */
function WorkspaceSourceCode({ file, location }: { readonly file: OutputFileContent; readonly location?: ProjectWorkspaceFileLocation }) {
  const [highlight, setHighlight] = useState<
    | { readonly status: "plain" | "loading" | "fallback" }
    | { readonly status: "ready"; readonly lines: HighlightedSource }
  >({ status: "plain" });
  const exceedsHighlightLimit = file.content.length > MAX_HIGHLIGHT_CHARACTERS;
  const canHighlight =
    !exceedsHighlightLimit && !["text", "plaintext", "txt"].includes(file.language);
  const lineNumbers = useMemo(
    () => sourceLineNumbers(file.content),
    [file.content],
  );
  const source = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    if (!canHighlight) {
      setHighlight({ status: "plain" });

      return () => {
        live = false;
      };
    }

    setHighlight({ status: "loading" });
    void import("./source-highlighter.js")
      .then(({ highlightSource }) => highlightSource(file.content, file.language))
      .then(
        (lines) => {
          if (live) setHighlight({ status: "ready", lines });
        },
        () => {
          if (live) setHighlight({ status: "fallback" });
        },
      );

    return () => {
      live = false;
    };
  }, [canHighlight, file.content, file.language]);

  useEffect(() => {
    if (location === undefined) return;
    source.current?.querySelector<HTMLElement>(`[data-source-line="${location.line}"]`)?.scrollIntoView?.({ block: "center" });
  }, [file.content, highlight.status, location]);

  return (
    <>
      <div ref={source} className="workspace-file__source">
        <div
          aria-hidden="true"
          className="workspace-file__line-numbers"
        >
          {lineNumbers}
        </div>
        <pre
          data-language={file.language}
          data-syntax-highlight={highlight.status}
          aria-busy={highlight.status === "loading" ? true : undefined}
        >
          <code>
            {highlight.status === "ready"
              ? highlight.lines.map((line, lineIndex) => (
                  <span className={`workspace-file__source-line${location?.line === lineIndex + 1 ? " is-search-target" : ""}`}
                    data-source-line={lineIndex + 1} aria-current={location?.line === lineIndex + 1 ? "location" : undefined} key={lineIndex}>
                    {line.map((token, tokenIndex) => (
                      <span
                        key={`${lineIndex}:${tokenIndex}`}
                        style={highlightedTokenStyle(token)}
                      >
                        {token.content}
                      </span>
                    ))}
                    {lineIndex < highlight.lines.length - 1 ? "\n" : null}
                  </span>
                ))
              : location === undefined ? file.content : plainSourceLines(file.content).map((line, lineIndex) => <span
                  className={`workspace-file__source-line${location?.line === lineIndex + 1 ? " is-search-target" : ""}`}
                  data-source-line={lineIndex + 1} aria-current={location?.line === lineIndex + 1 ? "location" : undefined} key={lineIndex}>{line}</span>)}
          </code>
        </pre>
      </div>
      {exceedsHighlightLimit && (
        <p className="workspace-file__notice">
          Syntax coloring is paused for this large file.
        </p>
      )}
    </>
  );
}

/** Split display lines without dropping their newline characters, preserving the copied source text. */
function plainSourceLines(content: string): readonly string[] {
  return content.match(/[^\n]*\n|[^\n]+$/gu) ?? [""];
}

/** Count newline separators for the display gutter, including an empty trailing line. */
function sourceLineNumbers(content: string): string {
  let lineCount = 1;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) lineCount += 1;
  }
  return Array.from(
    { length: lineCount },
    (_, index) => String(index + 1),
  ).join("\n");
}

/** Translate the highlighter font bitmask into React style properties without injecting token markup. */
function highlightedTokenStyle(token: HighlightedSourceToken): CSSProperties {
  const fontStyle = token.fontStyle ?? 0;
  const decorations = [
    (fontStyle & 4) !== 0 ? "underline" : undefined,
    (fontStyle & 8) !== 0 ? "line-through" : undefined,
  ].filter((value): value is string => value !== undefined);
  return {
    color: token.color,
    backgroundColor: token.backgroundColor,
    fontStyle: (fontStyle & 1) !== 0 ? "italic" : undefined,
    fontWeight: (fontStyle & 2) !== 0 ? 700 : undefined,
    textDecoration: decorations.length === 0 ? undefined : decorations.join(" "),
  };
}

/** Choose tab chrome by typed view kind, independently of data readiness or task status. */
function tabIcon(tab: WorkspaceTab): Parameters<typeof FactoryIcon>[0]["name"] {
  switch (tab.kind) {
    case "search": return "search";
    case "memory": return "hash";
    case "work": return "folder";
    case "usage": return "activity";
    case "workItem": return "check";
    case "memoryRecord": return "hash";
    case "canvas": return "activity";
    case "browser": return "globe";
    case "preview": return "activity";
    case "diff": return "code";
    case "historyDiff": return "code";
    case "evidence": return "check";
    case "document":
    case "file": return "file";
  }
}
