/** Combine the current tool prompt's owner with live Task presentation. Approval and lifecycle stay with the service. */
import { createContext, useCallback, useMemo, useState } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ProjectToolPermissionSummary } from "@orchestra/schemas/wire/tool-permissions";
import type { AgentActivityEntry, AgentActivityTask } from "../core/agent-activity.js";

type Wait = Pick<ProjectToolPermissionSummary, "agentId" | "workItemId" | "tool">;
type DisplayTask = AgentActivityTask & { readonly permissionTool?: Wait["tool"] };
type Reporter = (requests: readonly Wait[]) => void;

// The current view owns one subscription. Only owner IDs and a fixed tool category leave the prompt.
export const ReportToolWaits = createContext<Reporter | undefined>(undefined);

/** Return the waiting tool category, if any, without replacing the running turn or its controls. */
export function permissionTool(task: DisplayTask) {
  return task.permissionTool;
}

/** Match the Task and exact spawned subagent. Never borrow a sibling's or previous owner's prompt. */
export function ownsRequest(entry: AgentActivityEntry, request: Pick<Wait, "agentId" | "workItemId">) {
  return entry.tasks.some(task => task.id === request.workItemId && task.state === "IN_PROGRESS" &&
    task.execution === "running" && task.executionPhase === undefined &&
    (task.control?.agentId ?? task.executionAgentId ?? entry.agent.id) === request.agentId);
}

/** Overlay live requests on the active snapshot for Chat, Work and the selected agent, never on saved Tasks. */
export function usePermissionActivity(source: ProjectCockpitProjection, instanceId: string | undefined, enabled: boolean) {
  const scope = useMemo(() => ({}), [source.loadedProjectId, source.scope.authorizationGeneration, instanceId, enabled]);
  const [snapshot, setSnapshot] = useState<{ scope: object; waits: readonly Wait[] }>();
  const report = useCallback<Reporter>(waits => {
    setSnapshot(previous => waits.length ? { scope, waits } : previous?.scope === scope ? undefined : previous);
  }, [scope]);
  const waits = enabled && snapshot?.scope === scope ? snapshot.waits : undefined;
  const projection = useMemo(() => {
    const activity = source.agentActivity;
    if (!activity || !waits?.length) return source;
    const waiting = new Set<string>();
    const agents = activity.agents.map(entry => {
      const matching = waits.filter(wait => ownsRequest(entry, wait));
      if (!matching.length) return entry;
      waiting.add(entry.agent.id);
      const tasks = entry.tasks.map((task): DisplayTask => {
        const request = matching.find(wait => wait.workItemId === task.id);
        if (!request) return task;
        waiting.add(request.agentId);
        // The last shell step and its age don't describe a permission wait.
        const { currentActivity, timing, ...current } = task;
        return { ...current, permissionTool: request.tool };
      });
      return { ...entry, tasks };
    });
    if (!waiting.size) return source;
    const team = activity.teamActivity;
    return { ...source, agentActivity: { ...activity, agents, ...(team && {
      teamActivity: { ...team, entries: team.entries.filter(item => item.status !== "working" || !waiting.has(item.agentId)) },
    }) } };
  }, [source, waits]);
  return { projection, report };
}
