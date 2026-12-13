/** Compose project, chat and code navigation with best-effort local recency and width preferences. */

import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { ProjectSummary } from "../core/project-summary.js";
import type { ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import type { WorkspaceReadFailure } from "./workspace-read-failure.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import {
  FactoryIcon,
  type ChannelSelection,
  type WorkspaceAgent,
} from "./FactoryWorkspaceShared.js";
import { WorkspaceRailDivider } from "./WorkspaceRailDivider.js";
import {
  DEFAULT_WORKSPACE_RAIL_WIDTH,
  clampWorkspaceRailWidth,
} from "./workspace-rail-layout.js";
import "./workspace-sidebar-tabs.css";
import { DecisionNavigation } from "./decision-navigation.js";
const DecisionInbox = lazy(() => import("./DecisionInbox.js"));

const RECENT_PROJECTS_STORAGE_KEY = "orchestra.rail.recentProjectIds";
type RailTab = "chat" | "map" | "design" | "plan" | "code";
const RECENT_PROJECTS_LIMIT = 20;
const WORKSPACE_RAIL_WIDTH_STORAGE_KEY = "orchestra.rail.width";

const FactoryLiveAgents = lazy(() => import("./FactoryLiveAgents.js"));
const ProjectCodeBrowser = lazy(() => import("./ProjectCodeBrowser.js"));
const ProjectNameEditor = lazy(() => import("./ProjectNameEditor.js"));
const RecentProjects = lazy(async () => {
  const module = await import("./RecentProjects.js");
  return { default: module.RecentProjects };
});
const ChatroomLinks = lazy(async () => {
  const module = await import("./ChatroomLinks.js");
  return { default: module.ChatroomLinks };
});

/** Read string IDs from the local presentation cache, falling back to the projected order when storage is unusable. */
function readRecentProjectIds(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

/** Persist only the bounded recent-project ID list; storage failure does not block navigation. */
function writeRecentProjectIds(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(
      RECENT_PROJECTS_STORAGE_KEY,
      JSON.stringify(ids.slice(0, RECENT_PROJECTS_LIMIT)),
    );
  } catch {
    // Best-effort; the rail still renders from the projected list order.
  }
}

/** Restore and clamp a positive saved sidebar width or use the default layout width. */
function readWorkspaceRailWidth(): number {
  try {
    const value = Number(window.localStorage.getItem(WORKSPACE_RAIL_WIDTH_STORAGE_KEY));
    return value > 0
      ? clampWorkspaceRailWidth(value)
      : DEFAULT_WORKSPACE_RAIL_WIDTH;
  } catch {
    return DEFAULT_WORKSPACE_RAIL_WIDTH;
  }
}

/**
 * The rail's width, restored from and saved to local storage (UI-106). P10UXFIX-01: the workspace shares it, so the top bar keeps
 * its place when the rail docks to its strip.
 */
export function useWorkspaceRailWidth(): readonly [number, (width: number) => void] {
  const [railWidth, setRailWidth] = useState(readWorkspaceRailWidth);
  /** Clamp the new width for the current window and attempt to persist it for later sessions. */
  const updateRailWidth = useCallback((width: number): void => {
    const next = clampWorkspaceRailWidth(width);
    setRailWidth(next);
    try {
      window.localStorage.setItem(WORKSPACE_RAIL_WIDTH_STORAGE_KEY, String(next));
    } catch {
      // Best-effort; resizing still works for the current window.
    }
  }, []);
  return [railWidth, updateRailWidth];
}

/** Known-recent projects first (most recent first), then any remaining projects in their
    projected order. A project the service no longer lists is simply dropped. */

function orderByRecency(
  projects: readonly ProjectSummary[],
  recentIds: readonly string[],
): readonly ProjectSummary[] {
  const remaining = new Map(projects.map((project) => [project.id, project]));
  const ordered: ProjectSummary[] = [];
  for (const id of recentIds) {
    const project = remaining.get(id);
    if (project !== undefined) {
      ordered.push(project);
      remaining.delete(id);
    }
  }
  return [...ordered, ...remaining.values()];
}

/** Keep the landing page and the rail in the same order, ignoring projects removed from the registry. */
export function recentWorkspaceProjects(projects: readonly ProjectSummary[]): readonly ProjectSummary[] {
  return orderByRecency(projects, readRecentProjectIds());
}

export interface FactoryWorkspaceRailProps {
  /** The view on show; the rail shows Code's files while Code is on show and the conversations otherwise (ADR-409). */
  readonly sidebarTab?: RailTab;
  readonly workspaceFiles?: ProjectWorkspaceFilesPort;
  readonly projectFileFailures?: ReadonlyMap<string, WorkspaceReadFailure>;
  readonly projectFilesRefreshKey?: number;
  readonly expandedDirectories?: readonly string[];
  readonly selectedProjectFile?: string;
  readonly selectedProjectFileRevision?: string;
  readonly onExpandedDirectoriesChange?: (paths: readonly string[]) => void;
  readonly onOpenProjectFile?: (relativePath: string, workspaceRevision: string) => void;
  /** ADR-387: create or delete a current file from the tree, and whether one holds unsaved edits. */
  readonly onCreateProjectFile?: (relativePath: string, workspaceRevision: string) => Promise<void>;
  readonly onDeleteProjectFile?: (relativePath: string, workspaceRevision: string) => Promise<void>;
  readonly projectFileEdited?: (relativePath: string, workspaceRevision: string) => boolean;
  readonly onCodeSearchScopeChange?: (scope: import("../core/project-workspace-files.js").ProjectCodeSearchScope) => void;
  /** The rail docks to a slim strip, and back. */
  readonly railMinimized?: boolean;
  readonly onRailMinimizedChange?: (minimized: boolean) => void;
  /** P10UXFIX-01: the width the workspace shares with the top bar; the rail keeps its own when absent. */
  readonly railWidth?: number;
  readonly onRailWidthChange?: (width: number) => void;
  readonly projection?: ProjectCockpitProjection;
  readonly projects?: readonly ProjectSummary[];
  readonly loadedProjectId?: string;
  readonly screen: "setup" | "workspace";
  readonly workspaceLaunched: boolean;
  readonly manager: WorkspaceAgent | undefined;
  readonly activeChannel?: ChannelSelection;
  readonly workOpen?: boolean;
  readonly projectSuspended?: boolean;
  readonly projectResuming?: boolean;
  readonly onSelectProject: (projectId: string) => void;
  readonly onResumeProject?: (projectId?: string) => void;
  readonly onDeleteProject?: ((project: ProjectSummary) => Promise<boolean>) | undefined;
  /** ADR-353: export and import whole projects from Recents. */
  readonly projectArchive?: import("../core/project-archive.js").ProjectArchiveControls | undefined;
  readonly onCreateProject: () => void;
  /** ADR-328: rename the open project in place. */
  readonly onRenameProject?: (name: string) => Promise<boolean>;
  readonly onImportProject: () => void;
  readonly onSearchProject?: () => void;
  readonly onOpenAssets?: (() => void) | undefined;
  readonly reviewingAssets?: boolean;
  readonly onShowSetup: () => void;
  readonly onShowSettings: () => void;
  readonly onRecentsOpenChange?: (open: boolean) => void;
  readonly recentsOpen?: boolean;
  readonly onOpenWork?: () => void;
  readonly onOpenFile?: (path: string, agentAttemptId?: string) => void;
  readonly onOpenThreadRoute?: (route: string) => void;
  readonly onSelectChannel: (channel: ChannelSelection) => void;
}

/** Render projected navigation targets while keeping lazy code-browser state and local layout preferences. */
export function FactoryWorkspaceRail({
  sidebarTab = "chat",
  workspaceFiles,
  projectFileFailures,
  projectFilesRefreshKey,
  expandedDirectories = [],
  selectedProjectFile,
  selectedProjectFileRevision,
  onExpandedDirectoriesChange,
  onOpenProjectFile,
  onCreateProjectFile,
  onDeleteProjectFile,
  projectFileEdited,
  onCodeSearchScopeChange,
  railMinimized = false,
  onRailMinimizedChange,
  railWidth: sharedRailWidth,
  onRailWidthChange,
  projection,
  projects,
  loadedProjectId,
  screen,
  workspaceLaunched,
  manager,
  activeChannel,
  workOpen = false,
  projectSuspended = false,
  projectResuming = false,
  onSelectProject,
  onResumeProject,
  onDeleteProject,
  projectArchive,
  onCreateProject,
  onRenameProject,
  onImportProject,
  onSearchProject,
  onOpenAssets,
  reviewingAssets = false,
  onShowSetup,
  onShowSettings,
  onRecentsOpenChange,
  recentsOpen,
  onOpenWork = () => undefined,
  onOpenFile,
  onOpenThreadRoute = () => undefined,
  onSelectChannel,
}: FactoryWorkspaceRailProps) {
  const [codeVisited, setCodeVisited] = useState(sidebarTab === "code");
  const [renaming, setRenaming] = useState(false);

  useEffect(() => { if (sidebarTab === "code") setCodeVisited(true); }, [sidebarTab]);
  const [inboxOpen, setInboxOpen] = useState(false);
  const decisions = useContext(DecisionNavigation);
  const effectiveProjects = projection?.projects ?? projects ?? [];
  const effectiveLoadedProjectId =
    projection?.loadedProjectId ?? loadedProjectId;
  const [recentIds, setRecentIds] = useState<readonly string[]>(() =>
    readRecentProjectIds(),
  );
  const [ownRailWidth, updateOwnRailWidth] = useWorkspaceRailWidth();
  const railWidth = sharedRailWidth ?? ownRailWidth;
  const updateRailWidth = onRailWidthChange ?? updateOwnRailWidth;

  useEffect(() => {
    const loaded = effectiveLoadedProjectId;
    if (loaded === undefined || loaded === recentIds[0]) return;
    const next = [loaded, ...recentIds.filter((id) => id !== loaded)];
    setRecentIds(next);
    writeRecentProjectIds(next);
    // recentIds is intentionally excluded: it is derived state updated in the same branch
    // that reads it, and including it would re-run this effect on every write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLoadedProjectId]);

  const recentProjects = useMemo(
    () => orderByRecency(effectiveProjects, recentIds),
    [effectiveProjects, recentIds],
  );

  const railRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const element = railRef.current;
    if (element === null) return;
    const ownerWindow = element.ownerDocument.defaultView ?? window;
    // The whole-window resize event fires for the OS-level drag, not just the in-app
    // pane divider. backdrop-filter is one of the more expensive things to keep
    // recompositing every frame it fires, so drop it for a debounced window while
    // resizing and restore it once the window settles.
    let timer: number | undefined;

    /** Temporarily disable the rail’s expensive backdrop effect during window resizing and reset the debounce timer. */
    const onResize = (): void => {
      element.classList.add("factory-rail--resizing");
      if (timer !== undefined) ownerWindow.clearTimeout(timer);
      timer = ownerWindow.setTimeout(() => {
        element.classList.remove("factory-rail--resizing");
        timer = undefined;
      }, 150);
    };
    ownerWindow.addEventListener("resize", onResize);

    return () => {
      ownerWindow.removeEventListener("resize", onResize);
      if (timer !== undefined) ownerWindow.clearTimeout(timer);
    };
  }, []);

  return (
    <nav
      ref={railRef}
      className="factory-rail"
      aria-label="Agent team workspace"
      data-minimized={railMinimized ? "true" : undefined}
      style={
        { "--factory-rail-width": `${railWidth}px` } as CSSProperties
      }
    >
      <div className="factory-rail__project-brand">
        <svg className="factory-rail__mark" width="26" height="26" viewBox="0 0 28 28" aria-hidden="true">
          <rect width="28" height="28" rx="8" fill="currentColor" />
          <path d="M6 13v4m4-8v11m4-15v18m4-13v9m4-8v4" fill="none" stroke="var(--o-bg)" strokeWidth="2.3" strokeLinecap="round" />
        </svg>
        {((name) => <strong title={name ?? "Orchestra"}>
          {onRenameProject === undefined || name === undefined ? name ?? "Orchestra"
            : renaming ? <Suspense fallback={name}><ProjectNameEditor name={name} onRename={onRenameProject} onDone={() => setRenaming(false)} /></Suspense>
              : <button type="button" className="factory-rail__project-name" aria-label={`Rename ${name}`} title="Rename project" onClick={() => setRenaming(true)}>{name}</button>}
        </strong>)(effectiveProjects.find(({ id }) => id === effectiveLoadedProjectId)?.name)}
        <button type="button" onClick={onCreateProject} aria-label="New project" title="New project">
          <FactoryIcon name="plus" size={17} />
        </button>
        {onRailMinimizedChange !== undefined && (
          <button type="button" className="factory-rail__dock" aria-expanded={!railMinimized}
            aria-label={railMinimized ? "Show the sidebar" : "Hide the sidebar"} title={railMinimized ? "Show the sidebar" : "Hide the sidebar"}
            onClick={() => onRailMinimizedChange(!railMinimized)}>
            <FactoryIcon name="panelLeft" size={17} />
          </button>
        )}
      </div>
      {/* ADR-409: the views switch in the top bar; the rail shows the conversations, and Code's files while Code is on show.
          P10UXFIX-01: docked, it is a strip of the agents' faces and the conversations' icons in every view. */}
      <div className="workspace-sidebar-panel workspace-sidebar-panel--chat" hidden={sidebarTab === "code" && !railMinimized}>
      {effectiveLoadedProjectId !== undefined && <div className="factory-rail__channels">
        <h2>Workspace</h2>
        {workspaceLaunched && manager !== undefined && (
          <>
            {onSearchProject && <button type="button" aria-label="Search this project" aria-keyshortcuts="Control+K Meta+K"
              data-tip="Search this project (Ctrl+K)" onClick={onSearchProject}>
              <FactoryIcon name="search" />
              <span className="factory-rail__label">Search</span>
              <kbd aria-hidden="true">Ctrl K</kbd>
            </button>}
            <button
              type="button"
              aria-label="Project Chat"
              data-tip="Project Chat"
              aria-current={
                screen === "workspace" && sidebarTab === "chat" &&
                (activeChannel?.kind === "team" || activeChannel?.kind === "command")
                  ? "page"
                  : undefined
              }
              onClick={() => onSelectChannel({ kind: "team" })}
            >
              <FactoryIcon name="messages" />
              <span className="factory-rail__label">Project Chat</span>
            </button>
            <button
              type="button"
              aria-label="Work"
              data-tip="Work: the Tasks and how they stand"
              aria-expanded={screen === "workspace" && workOpen}
              onClick={onOpenWork}
            >
              <FactoryIcon name="folder" />
              <span className="factory-rail__label">Work</span>
              {screen === "workspace" && workOpen && <span className="factory-rail__panel-open" aria-hidden="true"><FactoryIcon name="panelRight" size={15} /></span>}
            </button>
            {onOpenAssets && <button type="button" aria-label="Assets" data-tip="Assets"
              aria-current={reviewingAssets ? "page" : undefined} onClick={onOpenAssets}>
              <FactoryIcon name="image" />
              <span className="factory-rail__label">Assets</span>
            </button>}
          </>
        )}
        <button
          type="button"
          data-tip="Team setup: the agents and their models"
          aria-current={screen === "setup" ? "page" : undefined}
          onClick={onShowSetup}
        >
          <FactoryIcon name="users" />
          <span className="factory-rail__label">Team setup</span>
        </button>
      </div>}
      {workspaceLaunched && (projection?.agentActivity?.agents.length ?? 0) > 0 && (
        <Suspense fallback={null}>
          <FactoryLiveAgents
            agents={projection?.agentActivity?.agents ?? []}
            compact={railMinimized}
            {...(onRailMinimizedChange === undefined ? {} : { onShowAll: () => onRailMinimizedChange(false) })}
            projectSuspended={projectSuspended}
            {...(projection?.deliverySummary === undefined
              ? {}
              : { deliverySummary: projection.deliverySummary })}
            {...(screen === "workspace" && sidebarTab === "chat" && activeChannel?.kind === "agent"
              ? { activeAgentId: activeChannel.agentId }
              : {})}
            onSelectAgent={(agentId) =>
              onSelectChannel({ kind: "agent", agentId })
            }
            onOpenFile={onOpenFile}
          />
        </Suspense>
      )}
      {workspaceLaunched && (!!projection?.chatrooms?.length || !!projection?.teamConversations?.length) && (
        <div className="factory-rail__channels factory-rail__threads">
          {workspaceLaunched && (projection?.chatrooms ?? []).length > 0 && (
            <Suspense fallback={null}><ChatroomLinks rooms={projection?.chatrooms ?? []}
              agents={[...(manager === undefined ? [] : [manager]), ...(projection?.workspaceTeam?.consultants ?? [])]}
              {...(screen === "workspace" && sidebarTab === "chat" && activeChannel?.kind === "chatroom" ? { selectedRoomId: activeChannel.roomId } : {})}
              onOpen={(roomId) => onSelectChannel({ kind: "chatroom", roomId })} /></Suspense>
          )}
          {workspaceLaunched && (projection?.teamConversations ?? []).length > 0 && (
            <div className="factory-rail__task-threads" aria-label="Task threads">
              <span>Task threads</span>
              {(projection?.teamConversations ?? []).map((conversation) => (
                <button
                  type="button"
                  key={conversation.conversationId}
                  aria-label={`Task thread: ${conversation.workItemTitle ?? conversation.workItemKey ?? conversation.workItemId}`}
                  aria-current={
                    screen === "workspace" && sidebarTab === "chat" &&
                    activeChannel?.kind === "workItemThread" &&
                    activeChannel.route === conversation.threadRoute
                      ? "page"
                      : undefined
                  }
                  onClick={() => onOpenThreadRoute(conversation.threadRoute)}
                >
                  <FactoryIcon name="hash" />
                  <span title={conversation.workItemTitle ?? conversation.workItemKey ?? conversation.workItemId}>{conversation.workItemTitle ?? conversation.workItemKey ?? conversation.workItemId}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      </div>
      <div className="workspace-sidebar-panel workspace-sidebar-panel--code" hidden={sidebarTab !== "code" || railMinimized}>
        {(codeVisited || sidebarTab === "code") && effectiveLoadedProjectId !== undefined && (
          <Suspense fallback={<p className="workspace-sidebar-panel__loading" role="status">Loading file browser…</p>}>
            <ProjectCodeBrowser key={effectiveLoadedProjectId}
              projectId={effectiveLoadedProjectId}
              projectName={effectiveProjects.find(({ id }) => id === effectiveLoadedProjectId)?.name ?? "Project"}
              active={sidebarTab === "code"}
              {...(workspaceFiles === undefined ? {} : { client: workspaceFiles })}
              {...(projectFileFailures === undefined ? {} : { fileFailures: projectFileFailures })}
              {...(projectFilesRefreshKey === undefined ? {} : { refreshKey: projectFilesRefreshKey })}
              expandedDirectories={expandedDirectories}
              {...(selectedProjectFile === undefined ? {} : { selectedPath: selectedProjectFile })}
              {...(selectedProjectFileRevision === undefined ? {} : { selectedRevision: selectedProjectFileRevision })}
              onExpandedDirectoriesChange={onExpandedDirectoriesChange ?? (() => undefined)}
              {...(onCodeSearchScopeChange === undefined ? {} : { onSearchScopeChange: onCodeSearchScopeChange })}
              {...(onCreateProjectFile === undefined ? {} : { onCreateFile: onCreateProjectFile })}
              {...(onDeleteProjectFile === undefined ? {} : { onDeleteFile: onDeleteProjectFile })}
              {...(projectFileEdited === undefined ? {} : { fileEdited: projectFileEdited })}
              onOpenFile={onOpenProjectFile ?? (() => undefined)} />
          </Suspense>
        )}
      </div>
      {inboxOpen && decisions && <Suspense fallback={<span role="status">Opening requests…</span>}>
        <DecisionInbox bootstrap={decisions.bootstrap} projects={effectiveProjects} onClose={() => setInboxOpen(false)} onOpen={decisions.open} />
      </Suspense>}
      <div className="factory-rail__utility">
        {decisions && effectiveProjects.length > 0 && <button type="button" aria-label="Needs you" aria-haspopup="dialog"
          aria-expanded={inboxOpen} data-tip="Needs you · All projects" onClick={() => setInboxOpen(true)}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 13 6 4h12l4 9v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1zM2 13h6l2 3h4l2-3h6" />
          </svg>
          <span className="factory-rail__label">Needs you</span>
        </button>}
        <button type="button" onClick={onImportProject} aria-label="Import a project" data-tip="Import a project file or definition">
          <FactoryIcon name="import" />
          <span className="factory-rail__label">Import</span>
        </button>
        <Suspense fallback={<button type="button" disabled><FactoryIcon name="clock" /><span className="factory-rail__label">Recents</span></button>}><RecentProjects
          {...(decisions ? { onNeedsYou: () => setInboxOpen(true) } : {})}
          projects={recentProjects}
          loadedProjectId={effectiveLoadedProjectId}
          projectSuspended={projectSuspended}
          projectResuming={projectResuming}
          onSelectProject={onSelectProject}
          onResumeProject={onResumeProject}
          onDeleteProject={onDeleteProject}
          {...(projectArchive === undefined ? {} : { projectArchive })}
          onOpenChange={onRecentsOpenChange}
          {...(recentsOpen === undefined ? {} : { open: recentsOpen })}
        /></Suspense>
        <button type="button" onClick={onShowSettings} data-tip="Settings">
          <FactoryIcon name="settings" />
          <span className="factory-rail__label">Settings</span>
        </button>
      </div>
      <footer>
        <span>
          <FactoryIcon name="user" />
        </span>
        <strong className="factory-rail__label">You</strong>
      </footer>
      {!railMinimized && <WorkspaceRailDivider
        railWidth={railWidth}
        onRailWidthChange={updateRailWidth}
      />}
    </nav>
  );
}
