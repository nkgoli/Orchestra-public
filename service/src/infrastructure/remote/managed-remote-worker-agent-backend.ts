/** Expose an enrolled worker’s allowed capabilities and route each selected Task to one separately opened runtime. Rebind local backend identity at the worker boundary while retaining the delegate session. */
import {
  AgentBackendError,
  AgentBackendInvariantError,
  validateAgentCapability,
  validateAgentEvent,
  validateAgentSession,
  validateBackendHealth,
  type AgentCapability,
  type AgentEvent,
  type AgentInput,
  type AgentSession,
  type AgentTaskRequest,
  type BackendHealth,
} from "../../domain/index.js";
import type { AgentBackend, ClockPort } from "../../ports/index.js";

const systemClock: ClockPort = { now: () => new Date().toISOString() };

export interface ManagedRemoteWorkerRouteLease {
  readonly backend: AgentBackend;
  close(): Promise<void>;
}

export interface ManagedRemoteWorkerRoute {
  /** Prompt-free discovery route. It never receives Task content. */
  readonly discovery: AgentBackend;
  /** Opens one separately fenced read-write runtime for the exact Task request. */
  open(request: AgentTaskRequest): Promise<ManagedRemoteWorkerRouteLease>;
}

export interface ManagedRemoteWorkerAgentBackendOptions {
  readonly backendId: string;
  readonly routes: readonly ManagedRemoteWorkerRoute[];
  /** Exact capabilities this enrolled/qualification backend may disclose or open. */
  readonly allowedCapabilityIds?: readonly string[];
  readonly clock?: ClockPort;
}

interface ActiveRoute {
  readonly delegateSessionId: string;
  readonly lease: ManagedRemoteWorkerRouteLease;
}

/**
 * Worker-side AgentBackend which advertises prompt-free installed-runtime truth,
 * then opens exactly one attempt-fenced runtime for the Manager-selected
 * capability. Backend IDs are rebound at this boundary so the origin observes
 * the enrolled worker route instead of the worker's local implementation ID.
 */
export class ManagedRemoteWorkerAgentBackend implements AgentBackend {
  readonly #backendId: string;
  readonly #routes: readonly ManagedRemoteWorkerRoute[];
  readonly #allowedCapabilityIds: ReadonlySet<string> | undefined;
  readonly #clock: ClockPort;
  readonly #sessions = new Map<string, ActiveRoute>();
  readonly #openingLeases = new Set<ManagedRemoteWorkerRouteLease>();
  #closed = false;

  /** Validate the worker backend identity, nonempty routes and optional unique capability allowlist. */
  constructor(options: ManagedRemoteWorkerAgentBackendOptions) {
    if (!options.backendId.trim() || options.routes.length === 0) {
      throw new AgentBackendInvariantError(
        "Managed remote worker requires an id and at least one route",
      );
    }
    this.#backendId = options.backendId;
    this.#routes = [...options.routes];
    this.#allowedCapabilityIds = options.allowedCapabilityIds === undefined
      ? undefined
      : new Set(options.allowedCapabilityIds);
    if (
      this.#allowedCapabilityIds !== undefined &&
      (this.#allowedCapabilityIds.size === 0 ||
        this.#allowedCapabilityIds.size !== options.allowedCapabilityIds!.length ||
        [...this.#allowedCapabilityIds].some((capabilityId) => !capabilityId.trim()))
    ) {
      throw new AgentBackendInvariantError(
        "Managed remote worker capability scope is invalid",
      );
    }
    this.#clock = options.clock ?? systemClock;
  }

  /** Aggregate discovery health only for routes with allowed capabilities, reporting unavailable when none qualify. */
  async health(): Promise<BackendHealth> {
    const candidates = await Promise.all(
      this.#routes.map(async ({ discovery }) => ({
        health: await discovery.health(),
        capabilities: await discovery.capabilities(),
      })),
    );
    const observations = candidates
      .filter(({ capabilities }) => capabilities.some(
        ({ capabilityId }) => this.#allowed(capabilityId),
      ))
      .map(({ health }) => health);
    if (observations.length === 0) {
      const health: BackendHealth = {
        backendId: this.#backendId,
        status: "unavailable",
        checkedAt: this.#clock.now(),
        reasonCode: "qualifiedRuntimeRouteUnavailable",
      };
      validateBackendHealth(health);
      return health;
    }
    for (const observation of observations) validateBackendHealth(observation);
    const available = observations.filter(
      ({ status }) => status !== "unavailable",
    ).length;
    const health: BackendHealth = {
      backendId: this.#backendId,
      status:
        available === 0
          ? "unavailable"
          : observations.every(({ status }) => status === "ready")
            ? "ready"
            : "degraded",
      checkedAt: this.#clock.now(),
      ...(available === 0
        ? { reasonCode: "allRuntimeRoutesUnavailable" }
        : available === observations.length
          ? {}
          : { reasonCode: "partialRuntimeAvailability" }),
    };
    validateBackendHealth(health);
    return health;
  }

  /** Validate allowed discovered capabilities, reject duplicate capability IDs and publish them under the enrolled worker backend identity. */
  async capabilities(): Promise<readonly AgentCapability[]> {

    const capabilities = (
      await Promise.all(
        this.#routes.map(({ discovery }) => discovery.capabilities()),
      )
    ).flat().filter(({ capabilityId }) => this.#allowed(capabilityId));
    const ids = new Set<string>();
    const rebound = capabilities.map((capability) => {
      validateAgentCapability(capability);
      if (ids.has(capability.capabilityId)) {
        throw this.#error("capabilities", "PROTOCOL_FAILURE", false);
      }
      ids.add(capability.capabilityId);
      const result = { ...capability, backendId: this.#backendId };
      validateAgentCapability(result);
      return result;
    });
    return structuredClone(
      rebound.sort((left, right) =>
        left.capabilityId.localeCompare(right.capabilityId),
      ),
    );
  }

  /** Require exactly one route for the selected allowed capability, open its runtime lease and close that lease if session start or validation fails. */
  async start(request: AgentTaskRequest): Promise<AgentSession> {
    if (this.#closed) throw this.#error("start", "SESSION_NOT_FOUND", false);
    if (!this.#allowed(request.capabilityId)) {
      throw this.#error(
        "start",
        "CAPABILITY_UNSUPPORTED",
        false,
        undefined,
        request.receipt.correlationId,
      );
    }
    const matches: ManagedRemoteWorkerRoute[] = [];
    for (const route of this.#routes) {
      const capabilities = await route.discovery.capabilities();
      if (
        capabilities.some(
          ({ capabilityId }) => capabilityId === request.capabilityId,
        )
      ) {
        matches.push(route);
      }
    }
    if (matches.length !== 1) {
      throw this.#error(
        "start",
        matches.length === 0 ? "CAPABILITY_UNSUPPORTED" : "PROTOCOL_FAILURE",
        false,
        undefined,
        request.receipt.correlationId,
      );
    }
    const opened = await matches[0]!.open(request);
    let closing: Promise<void> | undefined;
    const lease = { backend: opened.backend, close: () => closing ??= opened.close() };
    this.#openingLeases.add(lease);
    try {
      if (this.#closed) throw this.#error("start", "SESSION_NOT_FOUND", false);
      const session = await lease.backend.start(request);
      validateAgentSession(session);
      if (this.#closed) {
        await lease.backend.close(session.sessionId).catch(() => undefined);
        throw this.#error("start", "SESSION_NOT_FOUND", false);
      }
      const rebound = { ...session, backendId: this.#backendId };
      validateAgentSession(rebound);
      if (this.#sessions.has(rebound.sessionId)) {
        throw this.#error(
          "start",
          "PROTOCOL_FAILURE",
          false,
          rebound.sessionId,
          request.receipt.correlationId,
        );
      }
      this.#sessions.set(rebound.sessionId, {
        delegateSessionId: session.sessionId,
        lease,
      });
      return structuredClone(rebound);
    } catch (error) {
      await lease.close().catch(() => undefined);
      throw error;
    } finally { this.#openingLeases.delete(lease); }
  }

  /** Forward input to the retained delegate session without opening a replacement runtime. */
  send(sessionId: string, input: AgentInput): Promise<void> {
    const active = this.#active(sessionId, "send");
    return active.lease.backend.send(active.delegateSessionId, input);
  }

  /** Validate delegate events and rebind their public backend/session coordinates before yielding detached copies. */
  async *events(sessionId: string): AsyncIterable<AgentEvent> {
    const active = this.#active(sessionId, "events");
    for await (const event of active.lease.backend.events(
      active.delegateSessionId,
    )) {
      validateAgentEvent(event);
      const rebound = {
        ...event,
        backendId: this.#backendId,
        sessionId,
      } as AgentEvent;
      validateAgentEvent(rebound);
      yield structuredClone(rebound);
    }
  }

  /** Forward cancellation to the existing delegate session; lease disposal remains an explicit close operation. */
  cancel(sessionId: string): Promise<void> {
    const active = this.#active(sessionId, "cancel");
    return active.lease.backend.cancel(active.delegateSessionId);
  }

  /** Resume the retained delegate session and preserve the origin-visible worker identity. */
  async resume(sessionId: string): Promise<AgentSession> {
    const active = this.#active(sessionId, "resume");
    const session = await active.lease.backend.resume(active.delegateSessionId);
    validateAgentSession(session);
    const rebound = { ...session, backendId: this.#backendId, sessionId };
    validateAgentSession(rebound);
    return structuredClone(rebound);
  }

  /** Close the delegate session, then remove its route and release the runtime lease even if session closure fails. */
  async close(sessionId: string): Promise<void> {
    const active = this.#active(sessionId, "close");
    try {
      await active.lease.backend.close(active.delegateSessionId);
    } finally {
      this.#sessions.delete(sessionId);
      await active.lease.close();
    }
  }

  /** Attempt closure of every currently registered session without one failure preventing the remaining cleanup. */
  async closeAll(): Promise<void> {
    this.#closed = true;
    const sessions = [...this.#sessions.keys()];
    await Promise.allSettled([
      ...sessions.map((sessionId) => this.close(sessionId)),
      ...[...this.#openingLeases].map((lease) => lease.close()),
    ]);
  }

  /** Apply the enrolled capability allowlist, or allow discovery when no narrower scope was configured. */
  #allowed(capabilityId: string): boolean {
    return this.#allowedCapabilityIds?.has(capabilityId) ?? true;
  }

  /** Resolve the current process’s retained route or report a nonretryable missing-session error. */
  #active(
    sessionId: string,
    operation: "send" | "events" | "cancel" | "resume" | "close",
  ): ActiveRoute {
    const active = this.#sessions.get(sessionId);
    if (active === undefined) {
      throw this.#error(operation, "SESSION_NOT_FOUND", false, sessionId);
    }
    return active;
  }

  /** Create a typed backend failure with operation and optional session/correlation coordinates. */
  #error(
    operation:
      | "capabilities"
      | "start"
      | "send"
      | "events"
      | "cancel"
      | "resume"
      | "close",
    code: "CAPABILITY_UNSUPPORTED" | "SESSION_NOT_FOUND" | "PROTOCOL_FAILURE",
    retryable: boolean,
    sessionId?: string,
    correlationId?: string,
  ): AgentBackendError {
    return new AgentBackendError({
      code,
      operation,
      retryable,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(correlationId === undefined ? {} : { correlationId }),
    });
  }
}
