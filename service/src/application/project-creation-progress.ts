/** UI-106/120: bounded, provisional setup observations; never project authority.
 * Wire shape: schemas/project-registry/project-creation-progress.v1.schema.json.
 */
import type { ProjectWorkspacePreparationProgress } from "../ports/index.js";

/** Combines workspace preparation stages with the surrounding project-creation lifecycle. */
export type ProjectCreationProgress = ProjectWorkspacePreparationProgress | {
  readonly stage: "validating" | "saving" | "opening" | "complete" | "failed";
};

/** A service restart or eviction loses observations, never the creation command. */
export class ProjectCreationProgressTracker {
  readonly #entries = new Map<string, { progress: ProjectCreationProgress }>();

  /** Reads a provisional observation only under the exact tenant, subject, project and command key. */
  read(tenantId: string, subjectId: string, projectId: string, key: string): ProjectCreationProgress | null {
    return this.#entries.get(JSON.stringify([tenantId, subjectId, projectId, key]))?.progress ?? null;
  }

  /** Starts a bounded observer entry, ignoring duplicate pending starts and fencing callbacks from replaced or evicted entries. */
  begin(tenantId: string, subjectId: string, projectId: string, key: string): (progress: ProjectCreationProgress) => void {
    const coordinate = JSON.stringify([tenantId, subjectId, projectId, key]);
    const previous = this.#entries.get(coordinate);
    // A duplicate/conflicting request must not replace the original pending observation.
    if (previous !== undefined && !["complete", "failed"].includes(previous.progress.stage)) return () => undefined;
    const entry = { progress: { stage: "validating" } as ProjectCreationProgress };
    this.#entries.delete(coordinate);
    this.#entries.set(coordinate, entry);
    if (this.#entries.size > 128) this.#entries.delete(this.#entries.keys().next().value!);
    return (progress) => {
      if (this.#entries.get(coordinate) === entry) entry.progress = progress;
    };
  }
}
