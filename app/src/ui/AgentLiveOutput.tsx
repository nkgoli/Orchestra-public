/** The selected agent's live output, loaded on demand from the service's agent activity projection. */
import { lazy, Suspense } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ConnectionBootstrap } from "../shell/ports.js";

const AgentActivityRail = lazy(async () => {
  const module = await import("./AgentActivityRail.js");
  return { default: module.AgentActivityRail };
});

/** Show one agent's live output, or say that the server has not projected it yet. */
export function AgentLiveOutput({ projection, agentId, loadingHistory = false, projectSuspended, projectControlsUnavailable, bootstrap, onChangeAgent }: {
  readonly projection: ProjectCockpitProjection;
  readonly agentId: string;
  readonly loadingHistory?: boolean;
  readonly projectSuspended: boolean;
  readonly projectControlsUnavailable: boolean;
  readonly bootstrap: ConnectionBootstrap | undefined;
  readonly onChangeAgent: () => void;
}) {
  if (projection.agentActivity === undefined) {
    return (
      <div className="agent-live-output-state" role="alert">
        <strong>Live output unavailable</strong>
        <p>The named server projection is not available yet.</p>
      </div>
    );
  }
  return (
    <Suspense fallback={<div className="agent-live-output-state" role="status">Opening live output…</div>}>
      <AgentActivityRail
        projection={projection.agentActivity}
        loadingHistory={loadingHistory}
        projectSuspended={projectSuspended}
        projectControlsUnavailable={projectControlsUnavailable}
        selectedAgentId={agentId}
        onChangeAgent={onChangeAgent}
        projectId={projection.loadedProjectId}
        projectRevision={projection.projectRevision}
        bootstrap={bootstrap}
      />
    </Suspense>
  );
}
