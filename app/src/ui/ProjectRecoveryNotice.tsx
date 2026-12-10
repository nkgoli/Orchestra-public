/** UI-159: show service-owned recovery progress without hiding saved project content. */
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";

/** Keep saved content accessible while displaying the service’s recovery progress or explicit retry guidance. */
export function ProjectRecoveryNotice({ recovery }: {
  readonly recovery: ProjectCockpitProjection["startupRecovery"];
}) {
  if (recovery === undefined || recovery.status === "ready") return null;
  return <div className="desktop-control-notice" role={recovery.status === "failed" ? "alert" : "status"}>
    {recovery.status === "failed" ? <span>
      Project recovery needs attention. Your saved work is available. Resume the project to retry.
      {recovery.reasonCode && <small> {recovery.reasonCode}</small>}
    </span> : <>
      <span>Restoring task updates in the background. You can keep browsing.</span>
      <progress aria-label="Project recovery" value={recovery.completedSteps} max={recovery.totalSteps} />
    </>}
  </div>;
}
