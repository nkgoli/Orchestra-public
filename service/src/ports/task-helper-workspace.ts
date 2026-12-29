/** A helper only receives these exact inputs. New files must be named before the worker starts. */
export interface TaskHelperJob {
  readonly id: string;
  readonly profileId: string;
  readonly mode: "implement" | "investigate";
  readonly instructions: string;
  readonly compare?: string;
  readonly paths: readonly string[];
  readonly context: readonly string[];
  readonly after: readonly string[];
}

export interface HelperPatch {
  readonly scratchFile: string;
  readonly sha256: string;
  readonly files: readonly string[];
}

/** Never expose absolute paths, in-memory source bytes or the service staging area in a tool receipt. */
export interface TaskHelperWorkspaceInput<T> {
  readonly job: TaskHelperJob;
  readonly workspace: () => Promise<{ readonly root: string; readonly scratch: string }>;
  readonly inherited: ReadonlyMap<string, Uint8Array | null>;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly execute: (cwd: string) => Promise<T>;
}
export interface TaskHelperWorkspacePort {
  run<T>(input: TaskHelperWorkspaceInput<T>): Promise<{
    /** Comparison patches stay in memory until every sibling has finished against the same inputs. */
    readonly publish?: () => Promise<() => Promise<void>>;
    readonly value: T; readonly baseline?: string; readonly patch?: HelperPatch; readonly edits: ReadonlyMap<string, Uint8Array | null> }>;
}
