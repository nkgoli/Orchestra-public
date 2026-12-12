/** Defines client projections of registered projects and closed project-creation error copy. Runtime bindings use the shared wire contract. */
import type { ProjectWorkspaceTeam } from '@orchestra/schemas/wire';
export type { CodingAgentRuntimeKind,ProjectWorkspaceTeam,WorkspaceAgentBilling,WorkspaceAgentBinding,WorkspaceAgentReasoningEffort,WorkspaceAgentSpeed } from '@orchestra/schemas/wire';

import type { ProjectTeamPreview } from "./project-summary.js";

/** UI-106/NFR-SUP-001: closed recovery copy, never service text or host paths. */
export function projectCreationFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message === "PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS") {
    return "This folder is linked to more than one project. Open the project you want from Recents.";
  }
  return error instanceof Error && error.message === "PROJECT_GIT_SECRET_MATERIAL"
    ? "Project creation blocked: source contains credential-like text (PROJECT_GIT_SECRET_MATERIAL). Remove secrets or construct synthetic test values at runtime. For a Git folder, commit the cleaned source. Select the folder again, then try again."
    : "The project could not be created.";
}

/** ADR-328/UI-106: the closed service reason a failed folder open can show; anything else keeps the caller's generic message. */
export function projectFolderFailureReason(error: unknown): string | undefined {
  return error instanceof Error && (error.message === "PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS" || error.message === "PROJECT_GIT_SECRET_MATERIAL")
    ? projectCreationFailureMessage(error) : undefined;
}

/** Carries one registered project revision and its assigned team for client presentation. */
export interface RegisteredProject {
  readonly teamPreview?: ProjectTeamPreview;
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly environment: string;
  readonly dataClassification: string;
  readonly definitionSchemaVersion: number;
  readonly team: ProjectWorkspaceTeam;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Scopes the visible project collection to a tenant and subject with an optimistic-concurrency version. */
export interface ProjectRegistryProjection {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly version: number;
  readonly projects: readonly RegisteredProject[];
}
