import { useEffect } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { useWorkspaceSidebar } from "./use-workspace-sidebar.js";
import type { useWorkspaceTabs } from "./use-workspace-tabs.js";

/** Request the optional projections displayed by the current workspace, including history on newer services. */
export function useWorkspaceReadViews({ projection, observe, sidebar, workspaceTabs, channel, workspace,
  teamSetup, detailAvailable, showProvisional, searching, overview }: {
  projection: ProjectCockpitProjection;
  observe: ProjectCockpitCommands["observeReadViews"];
  sidebar: ReturnType<typeof useWorkspaceSidebar>;
  workspaceTabs: ReturnType<typeof useWorkspaceTabs>;
  channel: ChannelSelection["kind"];
  workspace: boolean;
  searching?: boolean;
  overview?: boolean;
  teamSetup: boolean;
  detailAvailable: boolean;
  showProvisional: boolean;
}) {
  const project = projection.loadedProjectId;
  const tab = workspaceTabs.tabs.find(tab => tab.id === workspaceTabs.activeTabId)?.kind;
  const panel = workspace && !sidebar.panelHidden;
  const detail = panel && detailAvailable;
  const memory = detail && (tab === "memory" || tab === "memoryRecord");
  const cards = panel && channel !== "team" && channel !== "chatroom";
  const review = cards || overview === true;
  // Work can stay open alongside a team conversation. Its results still need the exact Output references.
  const results = detail && (tab === "work" || tab === "workItem");
  const closedCount = projection.workHierarchy?.closedTaskCount;
  // An older service returns both histories with every snapshot.
  const scoped = closedCount !== undefined;
  const workHistory = scoped && (searching === true || results || (workspace && sidebar.planActive));
  const conversation = workspace && !sidebar.chatHidden && !(sidebar.canvasMode && sidebar.plan.dock.hidden);
  const activity = channel === "agent" || channel === "pair" || (showProvisional && (channel === "team" || channel === "command"));
  const agentHistory = scoped && (teamSetup || (conversation && activity));

  useEffect(() => {
    observe?.(project, [
      ...(memory ? ["memory" as const] : []),
      ...(review ? ["review" as const] : []),
      ...(cards || results ? ["output" as const] : []),
      ...(workHistory ? ["workHistory" as const] : []),
      ...(agentHistory ? ["agentHistory" as const] : []),
    ]);
  }, [project, memory, cards, review, results, workHistory, agentHistory, observe]);

  return {
    loadingClosedTasks: (closedCount ?? 0) > 0 && !projection.loadedViews?.some(view => view === "workHistory"),
    loadingAgentHistory: scoped && !projection.loadedViews?.some(view => view === "agentHistory"),
  };
}
