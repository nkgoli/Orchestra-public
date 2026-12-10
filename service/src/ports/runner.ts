/**
 * Supervised runner boundary (ADR-008/018/019, FR-GIT-001–004, FR-ORC-006).
 *
 * The control plane sends structured commands only. Worktree and process effects remain
 * inside runnerd, and every side-effecting command carries the scheduler fence.
 */

/** Identifies the attempt-owned checkout and the exact base and initial HEAD captured at allocation. */
export interface RunnerWorktreeRecord {
  readonly repository: string;
  readonly executionRoot: string;
  readonly path: string;
  readonly attemptId: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly initialHead: string;
}

/** Requests an attempt checkout from an exact base under the scheduler fence. */
export interface AllocateRunnerWorktreeRequest {
  readonly attemptId: string;
  readonly fence: number;
  readonly repository: string;
  readonly executionRoot: string;
  readonly baseSha: string;
}

/** Captures HEAD, working-tree status and diff bytes for result evidence and preservation decisions. */
export interface RunnerCapture {
  readonly head: string;
  readonly statusPorcelainV2: string;
  readonly diff: Uint8Array;
}

/** Reports the isolation profile actually used and its native enforcement evidence. */
export interface RunnerIsolationAttestation {
  readonly profile:
    | "readOnlyInspect"
    | "trustedLocalProcess"
    | "containerStrong"
    | "microvmHardened";
  readonly mechanism:
    | "windowsJobObject"
    | "windowsNativeRestrictedUser"
    | "windowsHyperVContainer";
  readonly evidence: readonly string[];
}

/** Preserves termination cause, exit status, output and isolation evidence as separate facts. */
export interface RunnerCommandOutcome {
  readonly isolation: RunnerIsolationAttestation;
  readonly warnings: readonly {
    readonly code: string;
    readonly trustEvidenceRef?: string;
  }[];
  readonly termination: "exited" | "timedOut" | "cancelled";
  readonly statusCode: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/** Names an explicit program invocation in a fenced checkout with declared trust and optional limits. */
export interface RunInWorktreeRequest {
  readonly attemptId: string;
  readonly fence: number;
  readonly record: RunnerWorktreeRecord;
  /** ADR-419: agents run through their ACP connectors, so runnerd runs only sandboxed commands. */
  readonly trust: "modelGenerated" | "untrusted";
  readonly program: string;
  readonly arguments?: readonly string[];
  /** Per-invocation upper bound, enforced by runnerd against the entire process tree. */
  readonly wallClockMs?: number;
  /**
   * Explicit child environment. runnerd independently constrains this map and replaces
   * security-sensitive process coordinates such as HOME, PATH, and TEMP with sandbox-owned
   * values; the parent process environment is never inherited.
   */
  readonly environment?: Readonly<Record<string, string>>;
}

/** Binds capture or cleanup to both the attempt fence and its recorded checkout. */
export interface AttemptCommandRequest {
  readonly attemptId: string;
  readonly fence: number;
  readonly record: RunnerWorktreeRecord;
}

/** Requests checkout cleanup, permitting captured work disposal only through an explicit flag. */
export interface CleanupRunnerAttemptRequest extends AttemptCommandRequest {
  /** Valid only after authoritative diff/log capture for this attempt. */
  readonly discardCaptured?: boolean;
}

/** Addresses cancellation to the exact fenced attempt with the initiating reason. */
export interface CancelRunnerAttemptRequest {
  readonly attemptId: string;
  readonly fence: number;
  readonly reason: string;
}

/** Reports whether cleanup removed the checkout or preserved dirty work for recovery. */
export type RunnerCleanup =
  | { readonly status: "removed" }
  | {
      readonly status: "retainedDirty";
      readonly statusPorcelainV2: string;
    };

/** Owns native worktree and process effects behind structured, fenced operations. */
export interface RunnerPort {

  /** Reads runner protocol and configured execution capabilities without allocating work. */
  ping(): Promise<{
    readonly protocolVersion: string;
    readonly nativeSandboxConfigured: boolean;
  }>;
  /** Creates the attempt checkout under the supplied scheduler fence. */
  allocate(
    request: AllocateRunnerWorktreeRequest,
  ): Promise<RunnerWorktreeRecord>;
  /** Runs the explicit command under runner supervision and returns its termination evidence. */
  run(request: RunInWorktreeRequest): Promise<RunnerCommandOutcome>;
  /** Reads the addressed attempt's process state under its current fence. */
  status(request: {
    readonly attemptId: string;
    readonly fence: number;
  }): Promise<"idle" | "starting" | "running">;
  /** Cancels supervised execution for the addressed attempt. */
  cancel(request: CancelRunnerAttemptRequest): Promise<void>;
  /** Captures checkout evidence before result submission or cleanup decisions. */
  capture(request: AttemptCommandRequest): Promise<RunnerCapture>;
  /** Releases attempt resources while reporting dirty work that remains retained. */
  cleanup(request: CleanupRunnerAttemptRequest): Promise<RunnerCleanup>;
}
