/** ADR-315/UI-172: project diagrams the Agent draws, as the app lists, reads and removes them. The wire contracts are the only DTOs. */
export type { ProjectDiagramSummary } from "@orchestra/schemas/wire";
export type { ProjectDiagramCodeRef, ProjectDiagramRevision, ProjectDiagramView, ProjectDiagramViewEdge, ProjectDiagramViewNode } from "@orchestra/schemas/wire/diagram";
import type { ProjectDiagramView } from "@orchestra/schemas/wire/diagram";

/** Flowchart, mind map, architecture and sequence, each drawn on its own tab in Plan mode. */
export type ProjectDiagramKind = ProjectDiagramView["kind"];

/** Authenticated diagram reads and the human's one change: removing a diagram at the revision they saw (UI-157). */
export interface ProjectDiagramsPort {
  /** One diagram at its latest revision, or at an earlier one the human opened; either names its saved revisions. */
  read(projectId: string, name: string, signal: AbortSignal, revision?: number): Promise<ProjectDiagramView>;
  /** Removes it at the revision shown; resolves with the removal's revision. */
  remove(projectId: string, name: string, expectedRevision: number, idempotencyKey: string): Promise<number>;
}
