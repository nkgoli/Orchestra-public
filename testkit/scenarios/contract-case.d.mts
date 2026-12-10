/** Typed assertion-step context for bounded case execution, ordered cleanup, and failure-only diagnostics. */

export interface ContractCaseContext {
  readonly signal: AbortSignal;

  /** Register cleanup in execution order, including after an assertion failure. */
  after(cleanup: () => unknown | Promise<unknown>): void;
  /** Attach context to a failed case without emitting successful-case noise. */
  diagnostic(message: string): void;
}

/** Run the named assertion and registered cleanups, collecting failures under the case label. */
export function assertContractCase(
  name: string,
  options: { timeout?: number },
  body: (context: ContractCaseContext) => unknown | Promise<unknown>,
): Promise<void>;
