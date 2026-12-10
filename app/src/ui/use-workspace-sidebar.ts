/** Own Code sidebar presentation and revision-bound file tabs separately from chat. Read failures and search scope are tied to the current project/client pair. */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from "react";
import { sanitizeExpandedProjectDirectories, type ProjectCodeSearchScope, type ProjectWorkspaceFileLocation, type ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import { MEMORY_INSPECTOR_TAB, USAGE_DASHBOARD_TAB, WORK_HIERARCHY_TAB, projectWorkspaceFileTab, type WorkspaceTab } from "../core/workspace-tabs.js";
import { useWorkspaceTabs } from "./use-workspace-tabs.js";
import { useCodeEditorSessions } from "./code-editor-sessions.js";
import type { WorkspacePresentationSnapshot } from "./workspace-presentation.js";
import { useWorkspaceRailWidth, type FactoryWorkspaceRailProps } from "./FactoryWorkspaceRail.js";
import { isDiagramView, type DiagramView, type PlanLayout, type PlanPlace, type PlanView } from "./plan-tabs.js";
import { chatPlace, DEFAULT_CHAT_PLACE, type CanvasChatDock, type ChatPlace } from "./CanvasChat.js";
import type { WorkspaceReadFailure } from "./workspace-read-failure.js";

/**
 * UI-159/160: Code owns its history panel; contextual tabs keep their existing toggle. Plan and
 * Design modes show no right panel (ADR-312, ADR-360); showing the panel from there returns to
 * the conversation beside it.
 */
export function useWorkspacePanelToggle(
  sidebar: ReturnType<typeof useWorkspaceSidebar>,
  contextual: { readonly collapsed: boolean; readonly setCollapsed: (value: boolean) => void },
  workspaceTabs: { readonly tabs: readonly unknown[]; readonly activeTabId?: string | undefined },
  openWork: () => void,
) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const open = sidebar.codeActive ? historyOpen : !sidebar.panelHidden && !contextual.collapsed && workspaceTabs.tabs.length > 0;
  /** Whether the right panel shows one of its own tabs. */
  const showing = (tabId: string): boolean => !sidebar.panelHidden && open && workspaceTabs.activeTabId === tabId;
  return {
    historyOpen,
    open,
    workOpen: showing(WORK_HIERARCHY_TAB.id),
    memoryOpen: showing(MEMORY_INSPECTOR_TAB.id),
    usageOpen: showing(USAGE_DASHBOARD_TAB.id),
    toggle: () => {
      if (sidebar.codeActive) { setHistoryOpen(value => !value); return; }
      if (workspaceTabs.tabs.length === 0) { openWork(); return; }
      const show = sidebar.canvasMode || contextual.collapsed;
      sidebar.showChat();
      contextual.setCollapsed(!show);
    },
  };
}

const RAIL_MINIMIZED_STORAGE_KEY = "orchestra.rail.minimized";
/** ADR-406: where the floating chat was left over the canvas. */
const CHAT_PLACE_STORAGE_KEY = "orchestra.chat.place";

/** ADR-387: each project's tabs with unsaved edits while another project is open, reopened on return (window lifetime). */
const editedTabs = new Map<string, readonly WorkspaceTab[]>();

/** The human's own choice to keep the rail docked away, a best-effort local preference like its width. */
function readRailMinimized(): boolean {
  try {
    return window.localStorage.getItem(RAIL_MINIMIZED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/** ADR-406: the floating chat's place, a best-effort local preference like the rail's; anything unreadable is the lower right. */
function readChatPlace(): ChatPlace {
  try {
    return chatPlace(JSON.parse(window.localStorage.getItem(CHAT_PLACE_STORAGE_KEY) ?? "null")) ?? DEFAULT_CHAT_PLACE;
  } catch {
    return DEFAULT_CHAT_PLACE;
  }
}

/** UI-105/159: sidebar state remains independent of the chat and contextual tabs. */
export function useWorkspaceSidebar(
  projectId: string,
  initial: WorkspacePresentationSnapshot | undefined,
  workspaceFiles: ProjectWorkspaceFilesPort | undefined,
) {
  // ADR-387: open editors live beside the tabs; the tab limit never closes a file with unsaved edits.
  const editorSessions = useCodeEditorSessions(projectId);
  const files = useWorkspaceTabs(projectId, (tab) => editorSessions.isDirty(tab.id));
  const latestTabs = useRef(files.tabs);
  latestTabs.current = files.tabs;
  useEffect(() => {
    // Tabs close when the project changes; files with unsaved edits come back with it.
    const returning = editedTabs.get(projectId) ?? [];
    editedTabs.delete(projectId);
    for (const tab of returning) if (editorSessions.isDirty(tab.id)) files.open(tab);
    return () => {
      const edited = latestTabs.current.filter((tab) => editorSessions.isDirty(tab.id));
      if (edited.length > 0) editedTabs.set(projectId, edited);
    };
    // Runs once per project; the sessions store and tab actions belong to that project.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
  const [searchSelection, setSearchSelection] = useState<{ projectId: string; client: ProjectWorkspaceFilesPort | undefined; scope: ProjectCodeSearchScope }>();
  /** Remember search scope with its project and client so another connection cannot inherit it. */
  const onCodeSearchScopeChange = useCallback((scope: ProjectCodeSearchScope) => {
    setSearchSelection({ projectId, client: workspaceFiles, scope });
  }, [projectId, workspaceFiles]);
  const searchScope = searchSelection?.projectId === projectId && searchSelection.client === workspaceFiles
    ? searchSelection.scope : { label: "Working tree", ready: false };
  const [, redrawFailures] = useReducer((value: number) => value + 1, 0);
  const [refreshKey, setRefreshKey] = useState(0);
  const fileFailures = useMemo(() => new Map<string, WorkspaceReadFailure>(), [projectId, workspaceFiles]);
  const currentFailures = useRef(fileFailures);
  currentFailures.current = fileFailures;
  /** Record failure by path and revision, ignoring callbacks from an obsolete failure map. */
  const onFileFailure = useCallback((path: string, revision: string, failure: WorkspaceReadFailure | undefined) => {
    if (currentFailures.current !== fileFailures) return;
    const key = projectWorkspaceFileTab(path, revision).id;
    if (failure === undefined) fileFailures.delete(key);
    else fileFailures.set(key, failure);
    redrawFailures();
  }, [fileFailures]);

  useEffect(() => {
    const open = new Set(files.tabs.map(({ id }) => id));
    let removed = false;
    for (const key of fileFailures.keys()) if (!open.has(key)) { fileFailures.delete(key); removed = true; }
    if (removed) redrawFailures();
  }, [fileFailures, files.tabs]);
  // ADR-312: Plan mode puts the planning board on the full canvas; the rail keeps its chat panel. ADR-360: so does Design mode,
  // and ADR-405: so does the flow's Mind map step.
  const [sidebarTab, setSidebarTab] = useState<"chat" | "code" | "map" | "plan" | "design">(initial?.sidebarTab === "code" ? "code" : "chat");
  const railTab: "chat" | "code" = sidebarTab === "code" ? "code" : "chat";
  // The rail docks away and back. Plan mode opens with it docked away, for the full canvas; showing it there
  // lasts for that visit, and leaving Plan mode returns to the human's own choice.
  const [railMinimized, setRailMinimized] = useState(readRailMinimized);
  const [planRailShown, setPlanRailShown] = useState(false);
  // P10UXFIX-01: the rail's width is the workspace's, so the top bar keeps its place when the rail docks to its strip.
  const [railWidth, onRailWidthChange] = useWorkspaceRailWidth();
  // ADR-406: the chat floating over the three steps stays minimized as the human moves between them, until a conversation is
  // chosen or a step's request fills the message box; coming back to them from the conversation opens it. Its place is kept.
  const [dockHidden, setDockHidden] = useState(false);
  const [chatPlaceShown, setChatPlace] = useState(readChatPlace);
  const placeChat = (next: ChatPlace): void => {
    setChatPlace(next);
    try {
      window.localStorage.setItem(CHAT_PLACE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Best-effort; the chat still moves for this window.
    }
  };
  // Where each project's Plan mode was left, so coming back from Code mode finds the same tab and diagram, and a count of
  // the starters that sent an open Plan mode to the mind map.
  const [planPlaces] = useState(() => new Map<string, PlanPlace>());
  const [planVisit, setPlanVisit] = useState(0);
  const plan = sidebarTab === "plan";
  const map = sidebarTab === "map";
  // The Mind map step and Plan and Design modes take the full canvas, with the rail docked away and the conversation floating over it.
  const canvas = plan || map || sidebarTab === "design";
  const onRailMinimizedChange = (minimized: boolean): void => {
    if (canvas) { setPlanRailShown(!minimized); return; }
    setRailMinimized(minimized);
    try {
      window.localStorage.setItem(RAIL_MINIMIZED_STORAGE_KEY, String(minimized));
    } catch {
      // Best-effort; docking still works for this window.
    }
  };
  const changeSidebarTab = (tab: "chat" | "code" | "map" | "plan" | "design"): void => {
    if (tab === "map" || tab === "plan" || tab === "design") {
      setPlanRailShown(false);
      if (!canvas) setDockHidden(false);
    }
    setSidebarTab(tab);
  };
  const [expandedProjectDirectories, setExpandedDirectories] = useState<readonly string[]>(
    () => sanitizeExpandedProjectDirectories(initial?.expandedProjectDirectories),
  );
  const [restoredSelection, setRestoredSelection] = useState(initial?.selectedProjectFile);
  const activeFile = files.tabs.find(({ id }) => id === files.activeTabId);
  const selectedProjectFile = activeFile?.kind === "file" ? activeFile.relativePath : restoredSelection;
  const snapshot = useMemo(() => ({
    sidebarTab: railTab,
    expandedProjectDirectories,
    ...(selectedProjectFile === undefined ? {} : { selectedProjectFile }),
  }), [railTab, expandedProjectDirectories, selectedProjectFile]);
  /** Open the explicit revision and optional search location, replacing the restored filename-only selection. */
  const openProjectFile = (path: string, workspaceRevision: string, location?: ProjectWorkspaceFileLocation): void => {
    files.open(projectWorkspaceFileTab(path, workspaceRevision, location));
    setRestoredSelection(undefined);
  };
  /** ADR-387: create an empty current file, refresh the tree and open it in the editor. */
  const createProjectFile = async (path: string, workspaceRevision: string): Promise<void> => {
    if (workspaceFiles?.writeFile === undefined) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    await workspaceFiles.writeFile({ projectId, relativePath: path, content: "", expectedSha256: null });
    setRefreshKey((value) => value + 1);
    openProjectFile(path, workspaceRevision);
  };
  /** ADR-387: delete a current file under its fence, then close its tab and drop its editor. */
  const deleteProjectFile = async (path: string, workspaceRevision: string): Promise<void> => {
    if (workspaceFiles?.deleteFile === undefined || workspaceFiles.readCurrentFile === undefined) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    const key = projectWorkspaceFileTab(path, workspaceRevision).id;
    const fence = editorSessions.get(key)?.baseSha256
      ?? (await workspaceFiles.readCurrentFile({ projectId, relativePath: path, signal: new AbortController().signal })).sha256;
    if (fence === undefined) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    await workspaceFiles.deleteFile({ projectId, relativePath: path, expectedSha256: fence });
    if (files.tabs.some(({ id }) => id === key)) files.close(key);
    editorSessions.close(key);
    setRefreshKey((value) => value + 1);
  };
  const railProps = {
    // The rail shows the conversations, or Code's files while Code is on show; the saved presentation keeps Chat or Code.
    sidebarTab,
    railMinimized: canvas ? !planRailShown : railMinimized,
    onRailMinimizedChange,
    railWidth,
    onRailWidthChange,
    onCodeSearchScopeChange,
    ...(workspaceFiles === undefined ? {} : { workspaceFiles }),
    projectFileFailures: fileFailures,
    projectFilesRefreshKey: refreshKey,
    expandedDirectories: expandedProjectDirectories,
    ...(selectedProjectFile === undefined ? {} : { selectedProjectFile }),
    onExpandedDirectoriesChange: setExpandedDirectories,
    ...(activeFile?.kind === "file" && activeFile.source === "projectWorkspace" ? { selectedProjectFileRevision: activeFile.workspaceRevision } : {}),
    onOpenProjectFile: (path: string, workspaceRevision: string): void => {
      openProjectFile(path, workspaceRevision);
    },
    ...(workspaceFiles?.writeFile === undefined ? {} : { onCreateProjectFile: createProjectFile }),
    ...(workspaceFiles?.deleteFile === undefined ? {} : { onDeleteProjectFile: deleteProjectFile }),
    projectFileEdited: (path: string, workspaceRevision: string): boolean => editorSessions.isDirty(projectWorkspaceFileTab(path, workspaceRevision).id),
  } satisfies Partial<FactoryWorkspaceRailProps>;
  return { snapshot, railProps, searchScope, codeActive: sidebarTab === "code", planActive: plan, designActive: sidebarTab === "design",
    /** ADR-409: the view on show, and Chat and Code opening from the top bar's pills. */
    views: { view: sidebarTab, onViewChange: changeSidebarTab },
    /** P10UXFIX-01: the rail's width for the workspace, whose top bar starts after the docked rail's top row. */
    railWidthStyle: { "--factory-rail-width": `${railWidth}px` } as CSSProperties,
    /** ADR-405: the flow's Mind map step. */
    mapActive: map,
    /** The Mind map step, Plan mode or Design mode fills the canvas, with the conversation floating over it (ADR-312, ADR-360, ADR-405, ADR-406). */
    canvasMode: canvas,
    /** Plan mode's places and its visits (ADR-312), and the chat floating over the three steps, minimized or not and its place (ADR-406). */
    plan: { places: planPlaces, visit: planVisit,
      dock: { hidden: dockHidden, onHiddenChange: setDockHidden, place: chatPlaceShown, onPlaceChange: placeChat } satisfies CanvasChatDock },
    /**
     * ADR-405: a new project's starter opens the flow's Mind map step, or sends it there, and so does a mind map opened from the
     * Artifacts menu, with it chosen; Map this code opens Plan mode on the phases (ADR-355), and another diagram on its own kind's
     * tab (ADR-407).
     */
    startPlan: (view: PlanView = "mindmap", diagram?: { readonly kind: DiagramView; readonly name: string }): void => {
      const place = planPlaces.get(projectId);
      const toMap = (diagram?.kind ?? view) === "mindmap";
      const kept = place?.view ?? "flow";
      planPlaces.set(projectId, diagram === undefined ? { ...place, view: toMap ? kept : view }
        : { ...place, view: toMap ? kept : diagram.kind, diagram: { ...place?.diagram, [diagram.kind]: diagram.name } });
      setPlanVisit((visit) => visit + 1);
      const target = toMap ? "map" : "plan";
      if (sidebarTab !== target) changeSidebarTab(target);
    },
    /** ADR-407: the layout the plan's phases were left in, so the Artifacts menu's plan opens them as they were. */
    phasesLayout: (): PlanLayout => {
      const place = planPlaces.get(projectId);
      return place === undefined || isDiagramView(place.view) ? place?.layout ?? "flow" : place.view;
    },
    /** Shows a chosen conversation: in the three steps, in the floating chat, which opens and keeps the step (ADR-406); elsewhere, in the chat. */
    showConversation: (): void => {
      if (canvas) setDockHidden(false);
      else changeSidebarTab("chat");
    },
    /** Returns to the chat from Code or Plan mode. */
    showChat: (): void => changeSidebarTab("chat"),
    /** ADR-312: Plan mode takes the full canvas; asked for again, as its own Close does, it returns to the chat. */
    togglePlan: (): void => changeSidebarTab(plan ? "chat" : "plan"),
    /** ADR-405: the flow's Mind map step takes the full canvas the same way. */
    toggleMap: (): void => changeSidebarTab(map ? "chat" : "map"),
    /** ADR-360: Design mode takes the full canvas the same way. */
    toggleDesign: (): void => changeSidebarTab(sidebarTab === "design" ? "chat" : "design"),
    /** Opens a project file in Code mode, such as a diagram node's file from Plan mode. */
    openCode: (path: string, workspaceRevision: string, location?: ProjectWorkspaceFileLocation): void => {
      openProjectFile(path, workspaceRevision, location);
      changeSidebarTab("code");
    },
    /** Code mode takes the whole canvas in place of the conversation; the three steps keep it floating over theirs (ADR-406). */
    chatHidden: sidebarTab === "code",
    /** Code, the Mind map step, Plan and Design modes show no right panel. */
    panelHidden: sidebarTab !== "chat",
    files: {
    ...files,
    editorSessions,
    openProjectFile,
    onFileFailure,
    /** Replace the old file coordinate and request a directory refresh after an explicit revision change. */
    onFileRevisionChange: (path: string, previous: string, next: string) => {
      files.replace(projectWorkspaceFileTab(path, previous).id, projectWorkspaceFileTab(path, next));

      setRefreshKey((value) => value + 1);
    },
    /** Close a tab and forget its editor; asking about unsaved edits first is the Code workspace's part. */
    close: (tabId: string) => { setRestoredSelection(undefined); files.close(tabId); editorSessions.close(tabId); },
  } };
}
