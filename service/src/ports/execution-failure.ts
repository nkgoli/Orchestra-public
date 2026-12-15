/** Carry typed execution outcomes through Error causes without losing continuation identity or the shared retry budget. */
import type { ExecutionFailure } from "@orchestra/schemas/wire";
export type { ExecutionFailure } from "@orchestra/schemas/wire";

/** A content-free outcome travels unchanged across local execution boundaries. */
export class ExecutionFailureError extends Error {
  readonly failure: ExecutionFailure;
  /** Freeze the outcome, identity and optional budget while retaining the original error as cause. */
  constructor(failure: ExecutionFailure, cause?: unknown) {
    super(failure.cause, cause === undefined ? undefined : { cause });
    this.name = "ExecutionFailureError";
    this.failure = Object.freeze({ ...failure, identity: Object.freeze({ ...failure.identity }),
      ...(failure.budget === undefined ? {} : { budget: Object.freeze({ ...failure.budget }) }) });
  }
}

/** Find a typed outcome through at most eight Error causes; unknown wrappers do not imply retryability. */
export function executionFailureOf(error: unknown): ExecutionFailure | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current instanceof ExecutionFailureError) return current.failure;
    current = current.cause;
  }
  return undefined;
}

/** Diagnostic code limits predate the richer envelope; never truncate identifiers arbitrarily. */
export function executionFailureReason(failure: ExecutionFailure): string {
  if (failure.cause === "LOCAL_CODING_EXECUTION_TERMINAL_NOTIFICATION_MISSING_AFTER_REPAIR") return "LOCAL_CODING_TERMINAL_NOTIFICATION_MISSING_AFTER_REPAIR";
  return failure.cause.length <= 64 ? failure.cause : "EXECUTION_FAILURE_CODE_TOO_LONG";
}

/** Deny replay for uncertain effects, reconciliation-only recovery and exhausted budgets. */
export function executionFailureRetryable(failure: ExecutionFailure): boolean {
  if (failure.effect === "uncertain" || failure.recovery === "none" || failure.recovery === "reconcile") return false;
  return failure.budget === undefined || failure.budget.attemptsUsed < failure.budget.maximumAttempts;
}

/** Only an explicit provider deadline on a retained failed turn permits a scheduled
 * continuation. Never infer a duration from a generic runtime or transport error. */
export function executionFailureProviderResetAt(failure: ExecutionFailure | undefined): string | undefined {
  const reset = failure?.providerResetAt;
  if (failure?.cause !== "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED" || failure.stage !== "execution" ||
      failure.recovery !== "reconcile" || failure.effect !== "uncertain" ||
      failure.budget !== undefined && failure.budget.attemptsUsed >= failure.budget.maximumAttempts ||
      typeof reset !== "string" || !Number.isFinite(Date.parse(reset)) || new Date(reset).toISOString() !== reset) return undefined;
  return reset;
}

/** A lost runtime can be reattached under its retained receipts. This never grants request replay. */
export function executionFailureNeedsRuntimeReconciliation(failure: ExecutionFailure | undefined): boolean {
  if (failure?.recovery !== "reconcile" ||
      failure.budget !== undefined && failure.budget.attemptsUsed >= failure.budget.maximumAttempts) return false;
  return [
    "TRANSPORT_FAILURE", "ACP_RUNTIME_RECONNECT_UNAVAILABLE", "ACP_RUNTIME_HOST_EXITED", "ACP_RUNTIME_HOST_FAILED",
    "ACP_RUNTIME_PIPE_FAILED", "ACP_RUNTIME_HOST_START_FAILED", "ACP_RUNTIME_HOST_CLOSED",
  ].includes(failure.cause.replace(/^PERSISTENT_BACKEND_/u, ""));
}
