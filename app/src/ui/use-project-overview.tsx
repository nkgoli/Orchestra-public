/** Compose the project overview without loading its pages until the human opens one. */
import { lazy, Suspense, useState } from "react";
import { gitChangesTab, workItemTab, type WorkspaceTab } from "../core/workspace-tabs.js";
import type { AgentTeamWorkspaceProps } from "./AgentTeamWorkspace.js";
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";
import type { OverviewPage, OverviewProps } from "./ProjectOverview.js";

const ProjectOverview = lazy(() => import("./ProjectOverview.js"));

interface OverviewActions {
  autonomousObservations: OverviewProps["readiness"];
  openAppSettings: OverviewProps["onSettings"];
  showTeamSetup: OverviewProps["onTeam"];
  openWork: OverviewProps["onWork"];
  openUsage: OverviewProps["onUsage"];
  openDetailTab(tab: WorkspaceTab): void;
  draftSource: OverviewProps["draftSource"];
  selectWorkspaceChannel(channel: ChannelSelection): void;
  sidebar: { showChat(): void };
}

/** Share the current project's identity and page selection across the menu, toolbar, chat and lazy dialog. */
export function useProjectOverview({ projection, commands, providerAccountBootstrap, projectSuspended, projectControlsUnavailable }: AgentTeamWorkspaceProps,
  channel: ChannelSelection) {
  const project = projection.loadedProjectId;
  const projectName = projection.projects.find(({ id }) => id === project)?.name ?? "Project";
  const connection = providerAccountBootstrap ?? commands.b;
  const [page, setPage] = useState<OverviewPage>();
  const open = () => setPage("health");

  return {
    project, projectName,
    open: page !== undefined,
    menu: (setupShown: boolean) => !setupShown && connection ? { overview: open } : {},
    toolbar: connection ? { onOverview: open } : {},
    chat: connection && channel.kind === "command" ? { onWorkflows: () => setPage("workflows") } : {},
    reads: (searching: boolean) => ({
      searching: searching || page === "releases" || page === "reliability",
      overview: page === "health" || page === "releases" || page === "reliability",
    }),
    dialog({ autonomousObservations, openAppSettings, showTeamSetup, openWork, openUsage, openDetailTab,
      draftSource, selectWorkspaceChannel, sidebar }: OverviewActions) {
      return page && connection && <Suspense fallback={<div role="status">Opening project overview…</div>}>
        <ProjectOverview key={JSON.stringify([project, projection.scope.authorizationGeneration])}
          page={page} onPage={setPage} projection={projection} projectName={projectName} connection={connection}
          suspended={!!projectSuspended} stale={!!projectControlsUnavailable} readiness={autonomousObservations}
          onClose={() => setPage(undefined)} onSettings={openAppSettings} onTeam={showTeamSetup}
          onWork={openWork} onUsage={openUsage} onChange={change => openDetailTab(gitChangesTab(change))}
          onTask={task => openDetailTab(workItemTab(task.id, task.key, task.title))}
          draftSource={draftSource} onCompose={() => {
            selectWorkspaceChannel({ kind: "command" });
            sidebar.showChat();
            requestAnimationFrame(() => document.getElementById("manager-message")?.focus());
          }} />
      </Suspense>;
    },
  };
}
