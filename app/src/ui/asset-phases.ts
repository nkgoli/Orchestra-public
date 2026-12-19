/** Resolve the phase of each delivery from its Task, without reading files or loading Task threads. */
import type { ReviewLibrary } from "@orchestra/schemas/wire/artifact-review";
import type { WorkHierarchyProjection, WorkPlanPhase } from "../core/work-hierarchy.js";

export type AssetWork = Pick<WorkHierarchyProjection, "plan" | "items">;

/** Plan nodes include closed Tasks. Earlier attempts can share a plan Task that has since moved phases. */
export function assetPhases(work?: AssetWork, links?: ReviewLibrary["phaseLinks"]) {
  const phases = work?.plan?.phases ?? [];
  const byStage = new Map(phases.map(phase => [phase.id, phase]));
  const planned = new Map<string, WorkPlanPhase>();
  const byTask = new Map<string, WorkPlanPhase>();
  if (phases.length) {
    for (const phase of phases) {
      for (const node of phase.nodes) {
        if (node.workItemId) byTask.set(node.workItemId, phase);
        if (node.planTaskId) planned.set(node.planTaskId, phase);
      }
    }
    const link = (id: string, stageId?: string, planTaskId?: string) => {
      if (byTask.has(id)) return;
      const phase = planned.get(planTaskId ?? "") ?? byStage.get(stageId ?? "");
      if (phase) byTask.set(id, phase);
    };
    for (const file of links ?? []) link(file.workItemId, file.stageId, file.planTaskId);
    // Work is also available when connected to a service predating phase links.
    if (!links) for (const { id, request } of work?.items ?? []) link(id, request?.stageId, request?.planTaskId);
  }
  return { phases, byTask };
}
