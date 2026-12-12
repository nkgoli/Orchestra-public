/** Wire projected work, memory, canvas and browser views into the optional contextual pane. */
import { lazy, Suspense } from "react";
import type { WorkspaceTab } from "../core/workspace-tabs.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { useContextualWorkspace } from "./use-contextual-workspace.js";
import type { WorkspaceTabPaneProps } from "./WorkspaceTabPane.js";

const WorkspaceTabPane = lazy(async () => {
  const module = await import("./WorkspaceTabPane.js");
  return { default: module.WorkspaceTabPane };
});
// UI-159/161: browser entry loads panel-only controls when the panel is opened.
const WorkspacePaneDivider = lazy(async () => {
  const module = await import("./WorkspacePaneDivider.js");
  return { default: module.WorkspacePaneDivider };
});

/** Receive local pane state and existing project capabilities rather than creating new data-access or execution paths. */
interface ContextualWorkspacePaneProps {
  readonly projectId: string;
  readonly visible: boolean;
  readonly tabs: readonly WorkspaceTab[];
  readonly activeTabId?: string;
  readonly dialogOpen: boolean;
  readonly contextual: ReturnType<typeof useContextualWorkspace>;
  readonly commands: Pick<ProjectCockpitCommands, "invokeCanvasAction" | "openEvidence"> &
    Partial<Pick<ProjectCockpitCommands, "loadTaskWorkingSetAudit" | "gitChanges" | "decideProjectPlan">>;
  readonly onActivate: (tabId: string) => void;
  readonly onClose: (tabId: string) => void;
  readonly onNewBrowserTab: () => void;
  readonly onOpenBrowser: (tabId: string, tab: WorkspaceTab) => void;
  readonly outputFiles?: WorkspaceTabPaneProps["outputFiles"];
  readonly workspaceFiles?: WorkspaceTabPaneProps["workspaceFiles"];
  readonly documentLinks?: WorkspaceTabPaneProps["documentLinks"];
  readonly browser?: WorkspaceTabPaneProps["browser"];
  readonly deliveryPreview?: WorkspaceTabPaneProps["deliveryPreview"];
  readonly workHierarchy?: WorkspaceTabPaneProps["workHierarchy"];
  readonly agentActivity?: WorkspaceTabPaneProps["agentActivity"];
  readonly results?: WorkspaceTabPaneProps["results"];
  readonly recovery?: WorkspaceTabPaneProps["recovery"];
  readonly loadingClosedTasks: boolean;
  readonly memoryInspector?: WorkspaceTabPaneProps["memoryInspector"];
  readonly usageBootstrap?: WorkspaceTabPaneProps["usageBootstrap"];
  readonly taskUsageClient?: WorkspaceTabPaneProps["taskUsageClient"];
  readonly memoryCommands?: WorkspaceTabPaneProps["memoryCommands"];
  readonly agents?: WorkspaceTabPaneProps["agents"];
  readonly activeWorkItemRoute?: WorkspaceTabPaneProps["activeWorkItemRoute"];
  readonly onOpenThreadRoute?: WorkspaceTabPaneProps["onOpenThreadRoute"];
  readonly onOpenWorkItem?: WorkspaceTabPaneProps["onOpenWorkItem"];
  readonly onOpenMemoryRecord?: WorkspaceTabPaneProps["onOpenMemoryRecord"];
}

/** UI-159: the controller supplies state; this component owns contextual-pane wiring only. */
export function ContextualWorkspacePane({
  projectId,
  visible,
  tabs,
  activeTabId,
  dialogOpen,
  contextual,
  commands,
  onActivate,
  onClose,
  onNewBrowserTab,
  onOpenBrowser,
  outputFiles,
  workspaceFiles,
  documentLinks,
  browser,
  deliveryPreview,
  workHierarchy,
  agentActivity,
  results,
  recovery,
  loadingClosedTasks,
  memoryInspector,
  usageBootstrap,
  taskUsageClient,
  memoryCommands,
  agents,
  activeWorkItemRoute,
  onOpenThreadRoute,
  onOpenWorkItem,
  onOpenMemoryRecord,
}: ContextualWorkspacePaneProps) {
  if (!visible || tabs.length === 0 || activeTabId === undefined) return null;
  if (contextual.collapsed) return null;
  return (
    <>
      <Suspense fallback={null}>
        <WorkspacePaneDivider
          canvasWidth={contextual.width}
          onCanvasWidthChange={contextual.setWidth}
        />
      </Suspense>
      <Suspense fallback={null}>
        <WorkspaceTabPane
          projectId={projectId}
          tabs={tabs}
          activeTabId={activeTabId}
          dialogOpen={dialogOpen}
          loadingClosedTasks={loadingClosedTasks}
          canvases={contextual.projections}
          canvasPinned={contextual.pinned}
          canvasOccupancy={contextual.width > 560 ? "expanded" : "compact"}
          onCanvasPinnedChange={contextual.setPinned}
          onCanvasOccupancyChange={contextual.setOccupancy}
          onCanvasAction={commands.invokeCanvasAction}
          onOpenCanvasCoordinate={contextual.openCoordinate}
          onActivate={onActivate}
          onClose={onClose}
          onNewBrowserTab={onNewBrowserTab}
          onOpenBrowser={onOpenBrowser}
          onOpenEvidence={commands.openEvidence}
          gitChanges={commands.gitChanges}
          {...(commands.loadTaskWorkingSetAudit === undefined
            ? {}
            : { onLoadTaskWorkingSetAudit: commands.loadTaskWorkingSetAudit })}
          {...(commands.decideProjectPlan === undefined ? {} : { onPlanDecision: commands.decideProjectPlan })}
          {...(outputFiles === undefined ? {} : { outputFiles })}
          {...(workspaceFiles === undefined ? {} : { workspaceFiles })}
          {...(documentLinks === undefined ? {} : { documentLinks })}
          {...(browser === undefined ? {} : { browser })}
          {...(deliveryPreview === undefined ? {} : { deliveryPreview })}
          {...(workHierarchy === undefined ? {} : { workHierarchy })}
          agentActivity={agentActivity}
          results={results}
          recovery={recovery}
          {...(memoryInspector === undefined ? {} : { memoryInspector })}
          {...(usageBootstrap === undefined ? {} : { usageBootstrap })}
          {...(taskUsageClient === undefined ? {} : { taskUsageClient })}
          {...(memoryCommands === undefined ? {} : { memoryCommands })}
          {...(agents === undefined ? {} : { agents })}
          {...(activeWorkItemRoute === undefined ? {} : { activeWorkItemRoute })}
          {...(onOpenThreadRoute === undefined ? {} : { onOpenThreadRoute })}
          {...(onOpenWorkItem === undefined ? {} : { onOpenWorkItem })}
          {...(onOpenMemoryRecord === undefined ? {} : { onOpenMemoryRecord })}
        />
      </Suspense>
    </>
  );
}
