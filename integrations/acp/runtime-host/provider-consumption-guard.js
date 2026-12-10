/**
 * Bound model inference within one admitted execution, including working-set continuation turns.
 * ADR-340: requests beyond the per-minute pace wait for room instead of ending the execution, and the
 * total request ceiling counts only while the provider reports no token use when a token budget governs.
 */

export const MAX_EXECUTION_PROVIDER_REQUESTS = 500;
export const MAX_PROVIDER_REQUESTS_PER_MINUTE = 60;
const REQUEST_WINDOW_MS = 60_000;
const UNBOUND_EXECUTION = "unbound-provider-requests";

/** Validate the controller's saved request ceiling; only explicit null disables it. */
export function parseProviderRequestLimit(value = MAX_EXECUTION_PROVIDER_REQUESTS) {
  if (value === null || Number.isSafeInteger(value) && value >= 1 && value <= 10_000) return value;
  throw Object.assign(new Error("ACP_RUNTIME_PROVIDER_REQUEST_LIMIT_INVALID"), { code: "ACP_RUNTIME_PROVIDER_REQUEST_LIMIT_INVALID" });
}

/** Validate the human's rolling-minute pace; disabling the total cap does not disable it. */
export function parseProviderRequestsPerMinute(value = MAX_PROVIDER_REQUESTS_PER_MINUTE) {
  if (Number.isSafeInteger(value) && value >= 1 && value <= 10_000) return value;
  throw Object.assign(new Error("ACP_RUNTIME_PROVIDER_REQUEST_RATE_LIMIT_INVALID"), { code: "ACP_RUNTIME_PROVIDER_REQUEST_RATE_LIMIT_INVALID" });
}

/**
 * ADR-340: which requests the total ceiling counts. "all" counts every request (the token budget is off);
 * "unreportedUsage" counts only while the provider has reported no token use, since the token budget governs the rest.
 */
export function parseProviderRequestLimitScope(value = "all") {
  if (value === "all" || value === "unreportedUsage") return value;
  throw Object.assign(new Error("ACP_RUNTIME_PROVIDER_REQUEST_LIMIT_SCOPE_INVALID"), { code: "ACP_RUNTIME_PROVIDER_REQUEST_LIMIT_SCOPE_INVALID" });
}

/** Wait until the pace has room, or reject when the request is cancelled; the timer functions are injectable for tests. */
export function waitForRequestRoom(waitMs, signal, { schedule = setTimeout, unschedule = clearTimeout } = {}) {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      unschedule(timer);
      reject(Object.assign(new Error("ACP_RUNTIME_PROVIDER_REQUEST_ABORTED"), { code: "ACP_RUNTIME_PROVIDER_REQUEST_ABORTED" }));
    };
    const timer = schedule(() => { signal?.removeEventListener("abort", aborted); resolve(); }, waitMs);
    if (signal?.aborted) aborted();
    else signal?.addEventListener("abort", aborted, { once: true });
  });
}

/** Keep only numeric usage and request counts; no provider request or response content enters this state. */
export class ProviderConsumptionGuard {
  #executions = new Map();
  #now;

  /** Use a monotonic clock so wall-clock adjustments cannot reopen a request window. */
  constructor({ now = () => performance.now() } = {}) { this.#now = now; }

  /** Capture settings once per execution. Continuation and controller reconnection cannot reset its counter or fence. */
  configure(executionKey, requestLimit, requestsPerMinute, requestLimitScope) {
    const maximumRequests = parseProviderRequestLimit(requestLimit);
    const maximumRequestsPerMinute = parseProviderRequestsPerMinute(requestsPerMinute);
    const scope = parseProviderRequestLimitScope(requestLimitScope);
    const key = executionKey ?? UNBOUND_EXECUTION;
    if (!this.#executions.has(key)) this.#executions.set(key, {
      requests: 0, inputTokens: 0, reportedResponses: 0, exhausted: undefined, maximumRequests, maximumRequestsPerMinute,
      requestLimitScope: scope, requestTimes: [],
    });
  }

  /** Expose the effective ceiling for content-free exhaustion diagnostics. */
  requestLimit(executionKey) {
    const execution = this.#executions.get(executionKey ?? UNBOUND_EXECUTION);
    return execution === undefined ? MAX_EXECUTION_PROVIDER_REQUESTS : execution.maximumRequests;
  }

  /** Expose the captured pace, never the setting selected after execution admission. */
  requestsPerMinute(executionKey) {
    return this.#executions.get(executionKey ?? UNBOUND_EXECUTION)?.maximumRequestsPerMinute ?? MAX_PROVIDER_REQUESTS_PER_MINUTE;
  }

  /** Keep a recorded budget refusal authoritative after its turn has been stopped. */
  isExhausted(executionKey) {
    return this.#executions.get(executionKey ?? UNBOUND_EXECUTION)?.exhausted !== undefined;
  }

  /**
   * Admit one model request before contacting the provider; a changed execution starts a new budget. A request beyond
   * the pace is not admitted yet: the caller waits `waitMs`, until the oldest request leaves the rolling minute, and asks again.
   */
  admit(executionKey) {
    const key = executionKey ?? UNBOUND_EXECUTION;
    this.configure(key);
    const execution = this.#executions.get(key);
    if (execution.exhausted !== undefined) {
      return { admitted: false, newlyExhausted: false, reason: "budgetExceeded",
        ...execution.exhausted, inputTokens: execution.inputTokens };
    }
    // ADR-340: under a token budget the ceiling counts the requests whose responses reported no token use, in flight included.
    const counted = execution.requestLimitScope === "all" ? execution.requests
      : Math.max(0, execution.requests - execution.reportedResponses);
    if (execution.maximumRequests !== null && counted >= execution.maximumRequests) {
      execution.exhausted = { requests: counted };
      return { admitted: false, newlyExhausted: true, reason: "budgetExceeded",
        requests: counted, inputTokens: execution.inputTokens };
    }
    const now = this.#now();
    while (execution.requestTimes.length > 0 && execution.requestTimes[0] <= now - REQUEST_WINDOW_MS) execution.requestTimes.shift();
    if (execution.requestTimes.length >= execution.maximumRequestsPerMinute) {
      return { admitted: false, reason: "paced", waitMs: Math.max(1, execution.requestTimes[0] + REQUEST_WINDOW_MS - now),
        maximumRequestsPerMinute: execution.maximumRequestsPerMinute, windowSeconds: 60 };
    }
    execution.requests += 1;
    execution.requestTimes.push(now);
    return { admitted: true };
  }

  /**
   * Keep raw prompt counts for diagnostics. ADR-304 leaves token enforcement to the
   * saved weighted Task budget; these observations do not impose a second ceiling.
   * Provider proxy and adapter aliases represent the same count, never two increments.
   */
  observe(executionKey, usage) {
    const execution = this.#executions.get(executionKey ?? UNBOUND_EXECUTION);
    if (execution === undefined) return;
    for (const count of [usage?.inputTokens, usage?.cacheReadTokens ?? usage?.cachedReadTokens,
      usage?.cacheWriteTokens ?? usage?.cachedWriteTokens]) {
      if (Number.isSafeInteger(count) && count >= 0) execution.inputTokens += count;
    }
    // ADR-340: a response with any positive count reported its token use, which the token budget then measures.
    if ([usage?.inputTokens, usage?.outputTokens, usage?.cacheReadTokens ?? usage?.cachedReadTokens,
      usage?.cacheWriteTokens ?? usage?.cachedWriteTokens].some((count) => Number.isSafeInteger(count) && count > 0)) {
      execution.reportedResponses += 1;
    }
  }
}
