/** Compose runtime routes under one backend identity without provider substitution. A capability selects exactly one route, and every later operation stays pinned to the session’s original route. */
import {
  AgentBackendError,
  AgentBackendInvariantError,
  validateAgentCapability,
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

export interface CompositeAgentBackendOptions {
  readonly backendId: string;
  readonly routes: readonly AgentBackend[];
  readonly clock?: ClockPort;
}

/** Combines independently fenced runtime routes without inferred fallback. */
export class CompositeAgentBackend implements AgentBackend {
  readonly #backendId: string;
  readonly #routes: readonly AgentBackend[];
  readonly #clock: ClockPort;
  readonly #sessions = new Map<string, AgentBackend>();

  /** Require a named composite with at least one route and retain a stable route list. */
  constructor(options: CompositeAgentBackendOptions) {
    if (!options.backendId.trim() || options.routes.length === 0) {
      throw new AgentBackendInvariantError(
        "Composite backend requires an id and at least one route",
      );
    }
    this.#backendId = options.backendId;
    this.#routes = [...options.routes];
    this.#clock = options.clock ?? systemClock;
  }

  /** Validate every route’s backend identity and report full, partial or absent availability. */
  async health(): Promise<BackendHealth> {
    const observations = await Promise.all(
      this.#routes.map(async (route) => route.health()),
    );
    for (const observation of observations) {
      validateBackendHealth(observation);
      if (observation.backendId !== this.#backendId) {
        throw new AgentBackendInvariantError(
          "Composite route reported a different backend id",
        );
      }
    }
    const available = observations.filter(
      ({ status }) => status !== "unavailable",
    ).length;
    const allReady = observations.every(({ status }) => status === "ready");
    const health: BackendHealth = {
      backendId: this.#backendId,
      status: available === 0 ? "unavailable" : allReady ? "ready" : "degraded",
      checkedAt: this.#clock.now(),
      ...(available === 0
        ? { reasonCode: "allRuntimeRoutesUnavailable" }
        : allReady
          ? {}
          : { reasonCode: "partialRuntimeAvailability" }),
    };
    validateBackendHealth(health);
    return health;
  }

  /** Collect validated capabilities, rejecting duplicate IDs or foreign backend identities before deterministic sorting. */
  async capabilities(): Promise<readonly AgentCapability[]> {

    const capabilities = (
      await Promise.all(this.#routes.map(async (route) => route.capabilities()))
    ).flat();
    const ids = new Set<string>();
    for (const capability of capabilities) {
      validateAgentCapability(capability);
      if (capability.backendId !== this.#backendId || ids.has(capability.capabilityId)) {
        throw this.#error("capabilities", "PROTOCOL_FAILURE", false);
      }
      ids.add(capability.capabilityId);
    }
    return structuredClone(
      capabilities.sort((left, right) =>
        left.capabilityId.localeCompare(right.capabilityId),
      ),
    );
  }

  /** Require one route to advertise the exact requested capability and bind its validated session without fallback. */
  async start(request: AgentTaskRequest): Promise<AgentSession> {
    const matches: AgentBackend[] = [];
    for (const route of this.#routes) {
      const capabilities = await route.capabilities();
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
    const route = matches[0]!;
    const session = await route.start(request);
    validateAgentSession(session);
    if (session.backendId !== this.#backendId) {
      throw this.#error(
        "start",
        "PROTOCOL_FAILURE",
        false,
        session.sessionId,
        request.receipt.correlationId,
      );
    }
    const prior = this.#sessions.get(session.sessionId);
    if (prior !== undefined && prior !== route) {
      throw this.#error("start", "PROTOCOL_FAILURE", false, session.sessionId);
    }
    this.#sessions.set(session.sessionId, route);
    return structuredClone(session);
  }

  /** Forward input to the route that created this session. */
  send(sessionId: string, input: AgentInput): Promise<void> {
    return this.#route(sessionId, "send").send(sessionId, input);
  }

  /** Read events from the original session route, preserving its stream semantics. */
  /** Native steering remains on the existing route; absent support never selects another provider. */
  async trySteer(sessionId: string, input: AgentInput): Promise<boolean> {
    return await this.#route(sessionId, "send").trySteer?.(sessionId, input) ?? false;
  }

  /** Read events from the original session route, preserving its stream semantics. */
  events(sessionId: string): AsyncIterable<AgentEvent> {
    return this.#route(sessionId, "events").events(sessionId);
  }

  /** Preserve the selected route's delivery contract, including legacy activity fallback. */
  inputDeliveryMode(sessionId: string): "explicit" | "activity" {
    return this.#route(sessionId, "events").inputDeliveryMode?.(sessionId) ?? "activity";
  }

  /** Cancel only through the session’s bound route. */
  cancel(sessionId: string): Promise<void> {
    return this.#route(sessionId, "cancel").cancel(sessionId);
  }

  /** Ask the original route to resume; do not replace the runtime if it cannot. */
  resume(sessionId: string): Promise<AgentSession> {
    return this.#route(sessionId, "resume").resume(sessionId);
  }

  /** Forget the session route only after the underlying close succeeds. */
  async close(sessionId: string): Promise<void> {
    await this.#route(sessionId, "close").close(sessionId);
    this.#sessions.delete(sessionId);
  }

  /** Reject unknown session IDs rather than guessing a compatible runtime. */
  #route(
    sessionId: string,
    operation: "send" | "events" | "cancel" | "resume" | "close",
  ): AgentBackend {
    const route = this.#sessions.get(sessionId);
    if (route === undefined) {
      throw this.#error(operation, "SESSION_NOT_FOUND", false, sessionId);
    }
    return route;
  }

  /** Construct typed routing failures with available session/correlation coordinates. */
  #error(
    operation:
      | "capabilities"
      | "start"
      | "send"
      | "events"
      | "cancel"
      | "resume"
      | "close",
    code:
      | "CAPABILITY_UNSUPPORTED"
      | "SESSION_NOT_FOUND"
      | "PROTOCOL_FAILURE",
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
