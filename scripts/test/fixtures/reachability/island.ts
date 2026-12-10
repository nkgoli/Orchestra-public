// Remains deliberately disconnected so the reachability checker must report an unreviewed production island.
export const island = "tests do not make this production-reachable";

export interface IslandShape {
  readonly retainedAtRuntime: boolean;
}
