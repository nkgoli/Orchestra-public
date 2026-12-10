/** Defines exclusive desktop-control leases and their public projection. Lease epochs coordinate runtime access independently of Task status or Manager decisions. */
/** Reports whether the interactive desktop currently has a controlling lease. */
export type DesktopControlState = "free" | "controlled";

/** Exposes the current controller and waiter count without disclosing native execution details. */
export interface DesktopControlProjection {
  readonly desktopId: string;
  readonly state: DesktopControlState;
  readonly controller?: {
    readonly agentId: string;
    readonly attemptId: string;
    readonly taskTitle?: string;
  };
  readonly waiters: number;
  readonly observedAt: string;
}

/** Reports lease admission and its epoch separately from queue depth. */
export interface DesktopControlLeaseResult {
  readonly granted: boolean;
  readonly leaseEpoch?: number;
  readonly waiters: number;
}

/**
 * One controlling agent per interactive Windows desktop. Additional agents
 * queue first-in-first-out; control passes to the oldest waiter when it frees,
 * and a crashed controller is recovered by lease expiry. This is runtime coordination, never Manager bookkeeping.
 */
export interface DesktopControlSupervisorPort {
  /** Requests desktop control for one attempt using a stable acquisition identity. */
  acquire(input: {
    readonly attemptId: string;
    readonly agentId: string;
    readonly taskTitle?: string;
    readonly idempotencyKey: string;
  }): Promise<DesktopControlLeaseResult>;
  /**
   * Waits in first-in-first-out order for control; rejects with a typed reason on timeout, cancellation, stop or a full
   * queue. ADR-410: with `keepPlace`, a wait that times out keeps its place for the heartbeat window, so waiting again
   * resumes it.
   */
  waitForLease?(input: {
    readonly attemptId: string;
    readonly agentId: string;
    readonly taskTitle?: string;
    readonly idempotencyKey: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly keepPlace?: boolean;
  }): Promise<DesktopControlLeaseResult>;
  /** Renews the addressed attempt lease, optionally fencing against its observed epoch. */
  renew(input: { readonly attemptId: string; readonly leaseEpoch?: number }): Promise<DesktopControlLeaseResult>;
  /** Releases only the addressed attempt's lease and reports whether it was released. */
  release(input: { readonly attemptId: string; readonly leaseEpoch?: number }): Promise<{ readonly released: boolean }>;
  /** Registers a runtime stop listener and returns its unsubscribe function. */
  onStop?(listener: () => void): () => void;
  /** Stops coordinated desktop control and returns the resulting observation. */
  stop(): Promise<DesktopControlProjection>;
  /** Reads current control ownership and queue state without acquiring a lease. */
  observe(): DesktopControlProjection;
}
