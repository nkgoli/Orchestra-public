/**
 * ADR-419: one sign-in per agent at a time through the agent's own ACP connector. A sign-in waits for the person in
 * their browser for at most fifteen minutes (ADR-119 §7's short expiry; fixed, because it bounds a sign-in session).
 * When a sign-in or sign-out ends, readiness is refreshed before the state changes, so the card never shows a stale
 * agent state next to a finished sign-in. Nothing here is stored: a restart ends the sign-in with the process.
 */
import {
  AGENT_SIGN_IN_RUNTIME_KINDS,
  agentSignInFailureCode,
  type AgentSignInFailureCode,
  type AgentSignInPort,
  type AgentSignInRuntimeKind,
} from "../ports/index.js";

/** A sign-in waits this long for the person before it ends as expired. */
export const AGENT_SIGN_IN_MS = 15 * 60_000;

/** What the agent's card shows about its sign-in: none running, one running (which), or the last one failed and why. */
export interface AgentSignInStatus {
  readonly state: "idle" | "inProgress" | "failed";
  readonly operation?: "signIn" | "signOut";
  readonly reasonCode?: AgentSignInFailureCode;
}

/** A second sign-in, or a sign-out, while one runs for the same agent. */
export class AgentSignInConflictError extends Error {
  override readonly name = "AgentSignInConflictError";
  readonly code = "AGENT_SIGN_IN_IN_PROGRESS";
}

export interface AgentSignInServiceDependencies {
  readonly port: AgentSignInPort;
  /** Runs `callback` after `delayMs`; the returned function cancels it. Injected so tests control time. */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  readonly timeoutMs?: number;
  /** ADR-294: content-free outcomes only, by agent and code. */
  readonly diagnostics?: import("../ports/index.js").OperationalDiagnosticsPort;
}

interface RunningSignIn {
  readonly controller: AbortController;
  readonly settled: Promise<void>;
}

export class AgentSignInService {
  readonly #deps: AgentSignInServiceDependencies;
  readonly #running = new Map<AgentSignInRuntimeKind, RunningSignIn>();
  readonly #signingOut = new Set<AgentSignInRuntimeKind>();
  readonly #failures = new Map<AgentSignInRuntimeKind, AgentSignInFailureCode>();
  #closed = false;

  constructor(dependencies: AgentSignInServiceDependencies) {
    this.#deps = dependencies;
  }

  /** True for the agents whose connectors sign in. */
  supports(runtimeKind: string): runtimeKind is AgentSignInRuntimeKind {
    return (AGENT_SIGN_IN_RUNTIME_KINDS as readonly string[]).includes(runtimeKind);
  }

  status(runtimeKind: AgentSignInRuntimeKind): AgentSignInStatus {
    if (this.#running.has(runtimeKind)) return { state: "inProgress", operation: "signIn" };
    if (this.#signingOut.has(runtimeKind)) return { state: "inProgress", operation: "signOut" };
    const failure = this.#failures.get(runtimeKind);
    return failure === undefined ? { state: "idle" } : { state: "failed", reasonCode: failure };
  }

  /**
   * Start a sign-in and return at once; the person finishes it in their browser. `refresh` runs when it ends, before
   * the state changes. A cancelled sign-in leaves no failure behind.
   */
  begin(runtimeKind: AgentSignInRuntimeKind, refresh: () => Promise<unknown>): AgentSignInStatus {
    if (this.#closed || this.#running.has(runtimeKind) || this.#signingOut.has(runtimeKind)) throw new AgentSignInConflictError();
    this.#failures.delete(runtimeKind);
    const controller = new AbortController();
    const cancelExpiry = (this.#deps.schedule ?? defaultSchedule)(() => controller.abort("expired"),
      this.#deps.timeoutMs ?? AGENT_SIGN_IN_MS);
    const settled = this.#deps.port.signIn(runtimeKind, controller.signal).then(
      () => "signedIn" as const,
      (error: unknown) => agentSignInFailureCode(error, "AGENT_SIGN_IN_FAILED"),
    ).then(async (outcome) => {
      cancelExpiry();
      // Shutdown stops sign-ins without refreshing readiness, which would start the agents it is closing.
      if (!this.#closed) await refresh().catch(() => undefined);
      if (outcome !== "signedIn" && outcome !== "AGENT_SIGN_IN_CANCELLED") this.#failures.set(runtimeKind, outcome);
      this.#running.delete(runtimeKind);
      await this.#record(runtimeKind, "signIn", outcome);
    });
    this.#running.set(runtimeKind, { controller, settled });
    return this.status(runtimeKind);
  }

  /** Stop a running sign-in; its state changes once its connector has stopped. */
  cancel(runtimeKind: AgentSignInRuntimeKind): AgentSignInStatus {
    this.#running.get(runtimeKind)?.controller.abort("cancelled");
    return this.status(runtimeKind);
  }

  /** Sign out through the connector and wait for it; refused while a sign-in or sign-out runs for the agent. */
  async signOut(runtimeKind: AgentSignInRuntimeKind, refresh: () => Promise<unknown>): Promise<AgentSignInStatus> {
    if (this.#closed || this.#running.has(runtimeKind) || this.#signingOut.has(runtimeKind)) throw new AgentSignInConflictError();
    this.#failures.delete(runtimeKind);
    this.#signingOut.add(runtimeKind);
    let outcome: "signedOut" | AgentSignInFailureCode = "signedOut";
    try {
      await this.#deps.port.signOut(runtimeKind);
    } catch (error) {
      outcome = agentSignInFailureCode(error, "AGENT_SIGN_OUT_FAILED");
    }
    try {
      if (!this.#closed) await refresh().catch(() => undefined);
    } finally {
      if (outcome !== "signedOut") this.#failures.set(runtimeKind, outcome);
      this.#signingOut.delete(runtimeKind);
    }
    await this.#record(runtimeKind, "signOut", outcome);
    return this.status(runtimeKind);
  }

  /** Wait until every running sign-in has ended. */
  async settled(): Promise<void> {
    await Promise.all([...this.#running.values()].map(({ settled }) => settled));
  }

  /** Stop every running sign-in, for shutdown; later sign-ins and sign-outs are refused. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const running of this.#running.values()) running.controller.abort("cancelled");
    await this.settled();
  }

  async #record(runtimeKind: AgentSignInRuntimeKind, operation: "signIn" | "signOut", outcome: string): Promise<void> {
    const failed = outcome !== "signedIn" && outcome !== "signedOut";
    const cancelled = outcome === "AGENT_SIGN_IN_CANCELLED";
    await this.#deps.diagnostics?.record({
      severity: failed && !cancelled ? "warning" : "info",
      code: operation === "signIn" ? "AGENT_SIGN_IN_FINISHED" : "AGENT_SIGN_OUT_FINISHED",
      subsystem: "runtime",
      stage: `${operation}:${runtimeKind}`,
      outcome: cancelled ? "cancelled" : outcome === "AGENT_SIGN_IN_EXPIRED" ? "timedOut" : failed ? "failed" : "succeeded",
      ...(failed ? { reasonCode: outcome } : {}),
    }).catch(() => undefined);
  }
}

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}
