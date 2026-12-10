/** ADR-316 step 2 (UI-173): the shared artifact catalog wire contract. */
export type { ProjectArtifactList, ProjectArtifactRead, ProjectArtifactEntry, ProjectArtifactCounts, ProjectArtifactType } from './project-artifacts.v1.js';
import type { ProjectArtifactList, ProjectArtifactRead, ProjectArtifactType } from './project-artifacts.v1.js';
/** Validate a page of artifacts: unique ids, of the type asked for, and a cursor that names the page's last artifact. */
export function parseProjectArtifactList(value: unknown, type?: ProjectArtifactType): ProjectArtifactList;
/** Validate one artifact's content: the artifact asked for, with one kind of content and only the notes that belong to it; a delivered file's path comes with its text or a note. */
export function parseProjectArtifactRead(value: unknown, id?: string): ProjectArtifactRead;
