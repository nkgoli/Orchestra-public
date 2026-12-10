/**
 * ADR-373: the human's Reset and retry. Without Task IDs the service restarts every stuck Task; with them,
 * only those. The service decides what is stuck and reports what it did.
 */
export interface ProjectResetRequest {
  readonly taskIds?: readonly string[];
}

/** What a reset did, as counts the app can say back to the human. */
export interface ProjectResetOutcome {
  readonly restarted: number;
  readonly failed: number;
}
