/** Human-authored project records. A saved recipe or milestone never grants permission to run a command. */
export interface Workflow {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
}
export interface ReleaseNote {
  readonly candidateId: string;
  readonly commitSha: string;
  readonly releaseSha: string;
  readonly pushed: string;
  readonly deployed: string;
  readonly productionVerified: string;
}
export interface LibraryCollections {
  workflows: readonly Workflow[];
  releases: readonly ReleaseNote[];
}
export type LibraryKind = keyof LibraryCollections;
export interface LibraryView<K extends LibraryKind> {
  readonly projectId: string;
  readonly collection: K;
  readonly version: number;
  readonly items: LibraryCollections[K];
}
export const LIBRARY_LIMITS: { readonly workflows: number; readonly releases: number; readonly name: number; readonly instructions: number; readonly receipt: number; readonly bytes: number };
export function parseLibraryItems<K extends LibraryKind>(kind: K, value: unknown): LibraryCollections[K];
export function parseLibraryView<K extends LibraryKind>(kind: K, projectId: string, value: unknown): LibraryView<K>;
