/** Bootstrap authenticated sidecar access and recover known lifecycle failures without dispatching project work or waiting for every agent capability. */
import type { ConnectionBootstrap } from "../shell/ports.js";

const DEFAULT_BOOTSTRAP_RETRY_DELAY_MS = 200;
const DEFAULT_AUTHENTICATED_STARTUP_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BOOTSTRAP_ATTEMPTS = Math.floor(
  DEFAULT_AUTHENTICATED_STARTUP_TIMEOUT_MS / DEFAULT_BOOTSTRAP_RETRY_DELAY_MS,
);

export type AutomaticStartupOperation = "install" | "start" | "repair";

export interface AutomaticStartupObservation {
  readonly state: string;
  readonly generation: number;
  readonly operationId?: string;
  readonly reason?: string;
}

export interface AutomaticStartupDependencies {
  bootstrap(signal: AbortSignal): Promise<ConnectionBootstrap>;
  /** Recovery must verify that the addressed service accepts authenticated reads. */
  verifyConnection?(connection: ConnectionBootstrap, signal: AbortSignal): Promise<void>;
  observe(): Promise<AutomaticStartupObservation>;
  request(
    operation: AutomaticStartupOperation,
    confirmationId: string,
  ): Promise<{ readonly operationId: string }>;
}

export interface AutomaticStartupOptions {
  /** First open retries transient reads, but retains actionable installation/refusal failures. */
  readonly initialStartup?: boolean;
  readonly readTimeoutMs?: number;
  readonly onReadTimeout?: (stage: "bootstrap" | "observe") => void;
  readonly maxBootstrapAttempts?: number;
  readonly observationInterval?: number;
  readonly retryDelayMs?: number;
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly confirmationId?: () => string;
}

/** Carry a bounded failure code and optional lifecycle operation ID into startup UI and diagnostics. */
export class AutomaticStartupError extends Error {
  readonly reasonCode: string;
  readonly operationId?: string;

  /** Retain the lifecycle coordinate without including transport bodies or native error prose. */
  constructor(reasonCode: string, operationId?: string) {
    super(reasonCode);
    this.name = "AutomaticStartupError";
    this.reasonCode = reasonCode;
    this.operationId = operationId;
  }
}

/**
 * Makes the packaged sidecar ready without turning service setup into a user task.
 *
 * Requests remain intent-only. Readiness is accepted only after authenticated bootstrap
 * succeeds, and lifecycle observations merely refine progress or terminate a permanent
 * failure. The bounded retry is a failure budget, never a fixed startup delay.
 */
export async function ensureLocalServiceReady(
  dependencies: AutomaticStartupDependencies,
  signal: AbortSignal,
  onProgress: (message: string) => void,
  options: AutomaticStartupOptions = {},
): Promise<{
  readonly connection: ConnectionBootstrap;
  readonly recovered: boolean;
}> {
  try {
    return {
      connection: await bootstrapRead(dependencies, signal, options),
      recovered: false,
    };
  } catch (error) {
    if (signal.aborted) throw aborted();
    // A hung native read is not proof that the service needs repair. Do not
    // restart a healthy service or duplicate an accepted lifecycle operation.
    if (error instanceof AutomaticStartupError) throw error;
  }

  onProgress("Checking the installed local service");
  const observation = await observeOrThrow(dependencies, signal, options);
  const operation = recoveryOperation(observation.state);
  let operationId: string | undefined;

  if (operation !== undefined) {
    onProgress(requestMessage(operation));
    try {
      const accepted = await dependencies.request(
        operation,
        (options.confirmationId ?? defaultConfirmationId)(),
      );
      operationId = accepted.operationId;
    } catch (error) {
      throw startupError(error, "SERVICE_LIFECYCLE_REQUEST_FAILED");
    }
  } else {
    onProgress(observedMessage(observation.state));
  }

  const connection = await waitForAuthenticatedBootstrap(
    dependencies,
    signal,
    onProgress,
    operationId,
    options,
  );
  return { connection, recovered: true };
}

/** An established workspace outlives transient service failures; never overlap retries. */
export async function reconnectLocalService(
  dependencies: AutomaticStartupDependencies,
  signal: AbortSignal,
  onProgress: (message: string) => void,
  options: AutomaticStartupOptions = {},
): Promise<{ readonly connection: ConnectionBootstrap; readonly recovered: boolean }> {
  let delayMs = 1_000;
  for (;;) {
    if (signal.aborted) throw aborted();
    try {
      const result = await ensureLocalServiceReady(dependencies, signal, onProgress, options);
      if (signal.aborted) throw aborted();
      await dependencies.verifyConnection?.(result.connection, signal);
      if (signal.aborted) throw aborted();
      return result;
    } catch (error) {
      if (options.initialStartup && error instanceof AutomaticStartupError &&
          !["SERVICE_BOOTSTRAP_UNAVAILABLE", "SERVICE_LIFECYCLE_OBSERVE_FAILED"].includes(error.reasonCode)) throw error;
      if (signal.aborted || !(error instanceof AutomaticStartupError) || ![
        "SERVICE_STARTUP_TIMEOUT", "SERVICE_BOOTSTRAP_UNAVAILABLE", "SERVICE_READINESS_UNAVAILABLE", "SERVICE_LIFECYCLE_OBSERVE_FAILED",
        "SERVICE_LIFECYCLE_REQUEST_FAILED", "SERVICE_LIFECYCLE_UNAVAILABLE",
        "SERVICE_HELPER_LAUNCH_FAILED",
      ].includes(error.reasonCode)) throw error;
      onProgress("Reconnecting to the local service");
      await (options.sleep ?? abortableSleep)(delayMs, signal);
      delayMs = Math.min(delayMs * 2, 10_000);
    }
  }
}

/** Extract only typed startup coordinates for content-free diagnostics. */
export function startupDiagnosticContext(error: unknown): {
  readonly reasonCode?: string;
  readonly operationId?: string;
} {
  if (!(error instanceof AutomaticStartupError)) return {};
  return {
    reasonCode: error.reasonCode,
    ...(error.operationId === undefined
      ? {}
      : { operationId: error.operationId }),
  };
}

/** Map known lifecycle failures to actionable UI text; unknown errors do not expose their raw message. */
export function startupFailureMessage(error: unknown): string {
  if (!(error instanceof AutomaticStartupError)) {
    return "Orchestra could not start its local service automatically. No project action was run.";
  }
  switch (error.reasonCode) {
    case "SERVICE_CONTRACT_INCOMPATIBLE":
      return "The installed app and local service are not compatible. Update or repair Orchestra, then try again. No project action was run.";
    case "SERVICE_RECOVERY_REQUIRED":
      return "The local service needs recovery before Orchestra can open the project. No project action was run.";
    case "SERVICE_STARTUP_TIMEOUT":
      return "The local service did not report authenticated readiness in time. No project action was run.";
    default:
      return "Orchestra could not start its local service automatically. No project action was run.";
  }
}

/** Retry authenticated rendezvous within one attempt budget, observing lifecycle state periodically and honoring cancellation. */
async function waitForAuthenticatedBootstrap(
  dependencies: AutomaticStartupDependencies,
  signal: AbortSignal,
  onProgress: (message: string) => void,
  operationId: string | undefined,
  options: AutomaticStartupOptions,
): Promise<ConnectionBootstrap> {
  // The packaged service publishes its authenticated core rendezvous first. Agent
  // capabilities settle in the background and publish readiness invalidations later.
  const maxAttempts =
    options.maxBootstrapAttempts ?? DEFAULT_MAX_BOOTSTRAP_ATTEMPTS;
  const observationInterval = options.observationInterval ?? 5;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_BOOTSTRAP_RETRY_DELAY_MS;
  const sleep = options.sleep ?? abortableSleep;
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    !Number.isSafeInteger(observationInterval) ||
    observationInterval < 1 ||
    !Number.isSafeInteger(retryDelayMs) ||
    retryDelayMs < 0
  ) {
    throw new AutomaticStartupError("SERVICE_STARTUP_CONFIGURATION_INVALID");
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal.aborted) throw aborted();
    try {
      return await bootstrapRead(dependencies, signal, options);
    } catch (error) {
      if (signal.aborted) throw aborted();
      if (error instanceof AutomaticStartupError) throw error;
    }

    if (attempt % observationInterval === 0 || attempt === maxAttempts) {
      const observation = await observeOrThrow(dependencies, signal, options, operationId);
      onProgress(observedMessage(observation.state));
    }
    if (attempt < maxAttempts) {
      await sleep(retryDelayMs, signal);
    }
  }
  throw new AutomaticStartupError("SERVICE_STARTUP_TIMEOUT", operationId);
}

/** Read lifecycle state and stop immediately on incompatibility or required recovery. */
async function observeOrThrow(
  dependencies: AutomaticStartupDependencies,
  signal: AbortSignal,
  options: AutomaticStartupOptions,
  operationId?: string,
): Promise<AutomaticStartupObservation> {
  let observation: AutomaticStartupObservation;
  try {
    observation = await startupRead(() => dependencies.observe(), signal, "observe", options);
  } catch (error) {
    throw startupError(error, "SERVICE_LIFECYCLE_OBSERVE_FAILED", operationId);
  }
  switch (observation.state) {
    case "incompatible":
      throw new AutomaticStartupError(
        "SERVICE_CONTRACT_INCOMPATIBLE",
        observation.operationId ?? operationId,
      );
    case "recovery_required":
      throw new AutomaticStartupError(
        "SERVICE_RECOVERY_REQUIRED",
        observation.operationId ?? operationId,
      );
    default:
      return observation;
  }
}

/** Release a retired/expired IPC read even when the native promise ignores cancellation. */
async function startupRead<T>(read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal,
  stage: "bootstrap" | "observe", options: AutomaticStartupOptions): Promise<T> {
  const controller = new AbortController();
  let rejectRead!: (error: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => { rejectRead = reject; });
  const cancel = (): void => { rejectRead(aborted()); controller.abort(); };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    try { options.onReadTimeout?.(stage); } catch { /* Diagnostics never own readiness. */ }
    rejectRead(new AutomaticStartupError(stage === "bootstrap" ? "SERVICE_BOOTSTRAP_UNAVAILABLE" : "SERVICE_LIFECYCLE_OBSERVE_FAILED"));
    controller.abort();
  }, options.readTimeoutMs ?? 30_000);
  try {
    if (signal.aborted) cancel();
    return await Promise.race([interrupted, signal.aborted ? interrupted : read(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

/** Native single-flight refusal is a transient read state, never lifecycle repair authority. */
async function bootstrapRead(dependencies: AutomaticStartupDependencies, signal: AbortSignal,
  options: AutomaticStartupOptions): Promise<ConnectionBootstrap> {
  try { return await startupRead(child => dependencies.bootstrap(child), signal, "bootstrap", options); }
  catch (error) {
    if (error === "CONNECTION_BOOTSTRAP_BUSY" || error === "CONNECTION_BOOTSTRAP_UNAVAILABLE") {
      throw new AutomaticStartupError("SERVICE_BOOTSTRAP_UNAVAILABLE");
    }
    throw error;
  }
}

/** Select install, start or repair from lifecycle state; an operation already in progress must not be duplicated. */
function recoveryOperation(
  state: string,
): AutomaticStartupOperation | undefined {
  switch (state) {
    case "absent":
      return "install";
    case "stopped":
      return "start";
    case "unknown":
    case "ready":
    case "unhealthy":
      return "repair";
    case "installing":
    case "starting":
    case "quiescing":
    case "backing_up":
    case "upgrading":
    case "migrating":
      return undefined;
    case "incompatible":
      throw new AutomaticStartupError("SERVICE_CONTRACT_INCOMPATIBLE");
    case "recovery_required":
      throw new AutomaticStartupError("SERVICE_RECOVERY_REQUIRED");
    default:
      throw new AutomaticStartupError("SERVICE_LIFECYCLE_STATE_UNSUPPORTED");
  }
}

/** Describe the requested native lifecycle operation while readiness remains unconfirmed. */
function requestMessage(operation: AutomaticStartupOperation): string {
  switch (operation) {
    case "install":
      return "Preparing the packaged local service";
    case "start":
      return "Starting the local service";
    case "repair":
      return "Recovering the local service";
  }
}

/** Describe observed maintenance progress without treating a ready marker as authenticated connectivity. */
function observedMessage(state: string): string {
  switch (state) {
    case "installing":
      return "Installing the local service";
    case "starting":
      return "Waiting for authenticated service readiness";
    case "quiescing":
    case "backing_up":
    case "upgrading":
    case "migrating":
      return "Finishing local service maintenance";
    case "ready":
      return "Verifying the local service";
    default:
      return "Waiting for the local service";
  }
}

/** Preserve typed startup errors and admit only bounded uppercase reason codes from unknown failures. */
function startupError(
  error: unknown,
  fallback: string,
  operationId?: string,
): AutomaticStartupError {
  if (error instanceof AutomaticStartupError) return error;
  const reasonCode =
    typeof error === "string" && safeCode(error)
      ? error
      : error instanceof Error && safeCode(error.message)
        ? error.message
        : fallback;
  return new AutomaticStartupError(reasonCode, operationId);
}

/** Restrict diagnostic reasons to short symbolic codes so arbitrary error text cannot enter logs. */
function safeCode(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{2,63}$/u.test(value);
}

/** Give each automatic lifecycle request a fresh idempotency identity. */
function defaultConfirmationId(): string {
  return `automatic-start-${crypto.randomUUID()}`;
}

/** Wait between bootstrap attempts while releasing the timer or abort listener on settlement. */
export function abortableSleep(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);

    /** Cancel the scheduled wake-up and reject with the standard browser abort type. */
    const onAbort = (): void => {
      window.clearTimeout(timeout);
      reject(aborted());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Create the AbortError shape expected by startup cancellation handlers. */
function aborted(): DOMException {
  return new DOMException("Aborted", "AbortError");
}
