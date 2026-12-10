/**
 * A failure deliberately injected by a provider or runner script.
 */
export class ScriptedFault extends Error {
  /**
   * @param {{
   *   code: string;
   *   message: string;
   *   retryable?: boolean;
   *   outcomeKnown?: boolean;
   * }} fault
   */
  constructor({ code, message, retryable = false, outcomeKnown = true }) {
    super(message);
    this.name = "ScriptedFault";
    this.code = code;
    this.retryable = retryable;
    this.outcomeKnown = outcomeKnown;
  }
}

/**
 * Raised when a test invokes a fake without first queuing a script.
 */
export class ScriptExhaustedError extends Error {
  /** @param {string} fakeName */
  constructor(fakeName) {
    super(`${fakeName} has no queued script for this invocation`);
    this.name = "ScriptExhaustedError";
  }
}

/**
 * Deterministic cancellation error shared by fake provider and fake runner.
 */
export class FakeCancellationError extends Error {
  /** @param {unknown} [reason] */
  constructor(reason) {
    super("scripted operation cancelled");
    this.name = "FakeCancellationError";
    this.code = "CANCELLED";
    this.reason = reason;
  }
}
