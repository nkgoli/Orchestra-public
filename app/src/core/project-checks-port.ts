/** ADR-344: the human's check list for one project, supplied to Settings → Checks. */
import type { ProjectChecksView, ProjectCheckSettingsView } from "@orchestra/schemas/wire/checks";

export interface ProjectChecksClientPort {
  /** Read the project's checks with the bounds the editor shows. */
  load(projectId: string, signal?: AbortSignal): Promise<ProjectChecksView>;
  /** Replace the project's checks under the record version. */
  save(projectId: string, expectedVersion: number, settings: ProjectCheckSettingsView): Promise<ProjectChecksView>;
}
