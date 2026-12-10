/** Service-projected desktop ownership and the existing human Stop command. */
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { findTeamAgent } from "../core/subagent.js";

/** Show the current projected desktop controller and expose the existing human Stop action when available. */
export function DesktopControlNotice({ control, team, activity, onStop }: {
  readonly control: ProjectCockpitProjection["desktopControl"];
  readonly team: ProjectCockpitProjection["workspaceTeam"];
  readonly activity: ProjectCockpitProjection["agentActivity"];
  readonly onStop: ProjectCockpitCommands["stopDesktopControl"];
}) {
  if (control?.state !== "controlled" || control.controller === undefined) return null;
  const controller = control.controller;
  const agents = team === undefined ? [] : [...(team.manager === undefined ? [] : [team.manager]), ...team.consultants];
  const agent = findTeamAgent(agents, controller.agentId);
  // A profile can have several Tasks. Only the lease's exact current attempt names its work.
  const task = agent === undefined ? undefined : activity?.agents.flatMap(entry => entry.tasks).find(task =>
    task.control?.agentId === controller.agentId && task.control.agentAttemptId === controller.attemptId &&
    task.key === controller.taskTitle);
  return <div className="desktop-control-notice" role="status">
    <div>
      <strong>{agent?.name ?? "An agent"} is using the desktop</strong>
      {task !== undefined && <p>Task: {task.title}</p>}
    </div>
    {onStop !== undefined && <button type="button" onClick={() => { void onStop(); }}>
      Stop desktop control
    </button>}
  </div>;
}
