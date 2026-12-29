/** PM-125. Rank already authorized starts and account for shared local compute.
 * These hints never create work, relax dependencies or choose an owner. */
import type { WorkItemExecutionContract, WorkItemState } from "../domain/index.js";

/** Count distinct direct consumers, as in the execution plan. A diamond counts
 * its two independent branches once each, without inflating their common join. */
export function dependentCounts(dependencies: Iterable<readonly string[]>): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const ids of dependencies) for (const id of new Set(ids)) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

/** The authored priority wins. Equal ranks keep submission order. */
export type StartRank = { readonly priority?: WorkItemState["priority"]; readonly dependents?: number };

/** Compare only competing starts. A resumed or human-directed turn keeps its own lane. */
export function compareStarts(a: StartRank, b: StartRank): number {
  return (a.priority ?? "P1").localeCompare(b.priority ?? "P1") || (b.dependents ?? 0) - (a.dependents ?? 0);
}

/** Preserve the runtime endpoint fence. Reserve only resources named by the
 * assignment or implied by specific expensive operations, never by project type.
 * A remote job does not consume local compute. No assignment text leaves this call. */
export function taskResources(endpoint: string | undefined, title?: string, contract?: WorkItemExecutionContract): string[] {
  const keys = endpoint ? [endpoint] : [];
  if (contract?.remoteExecution) return keys;
  const work = [title, ...(contract?.acceptanceCriteria ?? []), ...(contract?.evidenceRequirements ?? [])].join("\n");
  if (/\b(?:cpu[- ](?:heavy|intensive|bound|render(?:ing)?)|(?:full|clean|release|production) build|(?:encode|transcode|render) (?:the )?(?:video|animation)|ffmpeg (?:encod|transcod)\w*)\b/iu.test(work))
    keys.push("host-work:cpu");
  if (/\b(?:gpu[- ](?:heavy|intensive|bound|render(?:ing)?)|cuda|image[- ]to[- ]3d|(?:blender|cycles|eevee) (?:render\w*|bak\w+)|(?:render\w*|bak\w+) [^.\n]{0,80}\b(?:blender|cycles|eevee))\b/iu.test(work))
    keys.push("host-work:gpu");
  if (/\b(?:(?:ram|memory)[- ](?:heavy|intensive|bound)|image[- ]to[- ]3d|(?:large|high[- ]resolution) (?:mesh|texture) (?:bake|export))\b/iu.test(work))
    keys.push("host-work:memory");
  return keys;
}
