/** Implement the origin-side AgentBackend over an authorized remote route. Persist session identity and consumed-event cursors so reconnecting uses the retained session instead of implicitly starting new work. */
// P9-10 — provider-neutral AgentBackend over the authenticated remote control lane.

import {
  AgentBackendError,
  AgentBackendInvariantError,
  validateAgentCapability,
  validateAgentEvent,
  validateAgentInput,
  validateAgentSession,
  validateAgentTaskRequest,
  validateBackendHealth,
  type AgentBackendErrorCode,
  type AgentBackendOperation,
  type AgentCapability,
  type AgentEvent,
  type AgentInput,
  type AgentSession,
  type AgentTaskRequest,
  type BackendHealth,
} from "../../domain/index.js";
import type {
  AgentBackend,
  RemoteAgentBackendAuthorityPort,
  RemoteAgentBackendCommand,
  RemoteAgentBackendResponse,
  RemoteAgentBackendRoute,
  RemoteAgentBackendSessionRecord,
  RemoteAgentBackendSessionStorePort,
  RemoteAgentBackendTransportPort,
} from "../../ports/index.js";

export interface RemoteAgentBackendOptions {
  readonly backendId: string;
  readonly discoveryRoute: RemoteAgentBackendRoute;
  readonly authority: RemoteAgentBackendAuthorityPort;
  readonly transport: RemoteAgentBackendTransportPort;
  readonly sessions: RemoteAgentBackendSessionStorePort;
  readonly nextId: () => string;
}

/** Validate remote protocol replies and preserve exact Task bindings across session operations and event replay. */
export class RemoteAgentBackend implements AgentBackend {
  readonly #backendId: string;
  readonly #discoveryRoute: RemoteAgentBackendRoute;
  readonly #authority: RemoteAgentBackendAuthorityPort;
  readonly #transport: RemoteAgentBackendTransportPort;
  readonly #sessions: RemoteAgentBackendSessionStorePort;
  readonly #nextId: () => string;

  /** Bind the enrolled backend identity, discovery route, current authority, transport and durable session store. */
  constructor(options: RemoteAgentBackendOptions) {
    if (options.backendId.trim().length === 0) {
      throw new AgentBackendInvariantError("Remote AgentBackend requires an id");
    }
    this.#backendId = options.backendId;
    this.#discoveryRoute = structuredClone(options.discoveryRoute);
    this.#authority = options.authority;
    this.#transport = options.transport;
    this.#sessions = options.sessions;
    this.#nextId = options.nextId;
  }

  /** Query the configured discovery route and require health metadata for this exact enrolled backend. */
  async health(): Promise<BackendHealth> {
    const response = await this.#invoke(this.#discoveryRoute, "health", "remote-health", { kind: "health" });
    if (response.kind !== "health") throw this.#protocol("health");
    validateBackendHealth(response.health);
    this.#expectBackend(response.health.backendId, "health");
    return structuredClone(response.health);
  }

  /** Validate discovered capability identities and reject duplicate IDs or another backend’s response. */
  async capabilities(): Promise<readonly AgentCapability[]> {
    const response = await this.#invoke(
      this.#discoveryRoute,
      "capabilities",
      "remote-capabilities",
      { kind: "capabilities" },
    );
    if (response.kind !== "capabilities") throw this.#protocol("capabilities");
    const seen = new Set<string>();
    for (const capability of response.capabilities) {
      validateAgentCapability(capability);
      this.#expectBackend(capability.backendId, "capabilities");
      if (seen.has(capability.capabilityId)) throw this.#protocol("capabilities");
      seen.add(capability.capabilityId);
    }
    return structuredClone(response.capabilities);
  }

  /** Reuse a stored matching request receipt; otherwise authorize the selected route, validate the remote session and persist its exact start binding. */
  async start(request: AgentTaskRequest): Promise<AgentSession> {
    validateAgentTaskRequest(request);
    const prior = await this.#sessions.loadByRequest({
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
    });
    if (prior !== null) {
      if (prior.requestIdempotencyKey !== request.idempotencyKey) throw this.#protocol("start");
      return structuredClone(prior.session);
    }
    const route = await this.#authority.authorize({
      binding: request.binding,
      capabilityId: request.capabilityId,
      action: "start",
    });
    const response = await this.#invoke(route, "start", request.idempotencyKey, { kind: "start", request });
    if (response.kind !== "session") throw this.#protocol("start", undefined, request.receipt.correlationId);
    validateAgentSession(response.session);
    this.#expectBackend(response.session.backendId, "start", response.session.sessionId);
    if (
      response.session.capabilityId !== request.capabilityId ||
      JSON.stringify(response.session.binding) !== JSON.stringify(request.binding) ||
      JSON.stringify(response.session.initialReceipt) !== JSON.stringify(request.receipt)
    ) throw this.#protocol("start", response.session.sessionId, request.receipt.correlationId);
    const record: RemoteAgentBackendSessionRecord = {
      session: structuredClone(response.session),
      route: structuredClone(route),
      requestId: request.requestId,
      requestIdempotencyKey: request.idempotencyKey,
      lastCommittedEventSequence: 0,
      version: 1,
    };
    const created = await this.#sessions.create(record);
    if (created === "conflict") throw this.#protocol("start", response.session.sessionId);
    if (created === "duplicate") {
      const recovered = await this.#sessions.loadByRequest({
        requestId: request.requestId,
        idempotencyKey: request.idempotencyKey,
      });
      if (recovered === null || recovered.session.sessionId !== response.session.sessionId) {
        throw this.#protocol("start", response.session.sessionId);
      }
      return structuredClone(recovered.session);
    }
    return structuredClone(response.session);
  }

  /** Validate input and current route authority before forwarding it with the caller’s idempotency key. */
  async send(sessionId: string, input: AgentInput): Promise<void> {
    validateAgentInput(input);
    const record = await this.#authorizedRecord(sessionId, "send");
    const response = await this.#invoke(record.route, "send", input.idempotencyKey, {
      kind: "send",
      sessionId,
      input,
    });
    this.#expectAccepted(response, "send", sessionId, input.receipt.correlationId);
  }

  /** Replay after the persisted cursor, validate each consecutive bound event, and commit its sequence only when the consumer requests further iteration. */
  async *events(sessionId: string): AsyncIterable<AgentEvent> {
    const record = await this.#authorizedRecord(sessionId, "events");
    let committed = record.lastCommittedEventSequence;
    try {
      for await (const event of this.#transport.events({
        route: record.route,
        sessionId,
        afterSequence: committed,
      })) {
        validateAgentEvent(event);
        this.#expectEvent(event, record, committed + 1);
        yield structuredClone(event);
        await this.#commitEvent(record.session.sessionId, event.sequence);
        committed = event.sequence;
      }
    } catch (error: unknown) {
      if (error instanceof AgentBackendError || error instanceof AgentBackendInvariantError) throw error;
      throw this.#error("events", "TRANSPORT_FAILURE", true, sessionId);
    }
  }

  /** Forward cancellation through the currently authorized route with a stable session-derived idempotency key. */
  async cancel(sessionId: string): Promise<void> {
    const record = await this.#authorizedRecord(sessionId, "cancel");
    const response = await this.#invoke(record.route, "cancel", `cancel:${sessionId}`, { kind: "cancel", sessionId });
    this.#expectAccepted(response, "cancel", sessionId);
  }

  /** Resume the stored authorized session and require unchanged backend, session and Task binding in the reply. */
  async resume(sessionId: string): Promise<AgentSession> {
    const record = await this.#authorizedRecord(sessionId, "resume");
    const response = await this.#invoke(record.route, "resume", `resume:${sessionId}`, { kind: "resume", sessionId });
    if (response.kind !== "session") throw this.#protocol("resume", sessionId);
    validateAgentSession(response.session);
    if (
      response.session.sessionId !== sessionId ||
      response.session.backendId !== this.#backendId ||
      JSON.stringify(response.session.binding) !== JSON.stringify(record.session.binding)
    ) throw this.#protocol("resume", sessionId);
    return structuredClone(response.session);
  }

  /** Require remote close acceptance before advancing the persisted session lifecycle to closed. */
  async close(sessionId: string): Promise<void> {
    const record = await this.#authorizedRecord(sessionId, "close");
    const response = await this.#invoke(record.route, "close", `close:${sessionId}`, { kind: "close", sessionId });
    this.#expectAccepted(response, "close", sessionId);
    await this.#saveRecord({
      ...record,
      session: { ...record.session, lifecycle: "closed" },
      version: record.version + 1,
    }, record.version);
  }

  /** Require a retained open session and reauthorize its current capability/binding; a changed route closes access to the prior session. */
  async #authorizedRecord(
    sessionId: string,
    action: "send" | "events" | "cancel" | "resume" | "close",
  ): Promise<RemoteAgentBackendSessionRecord> {
    const record = await this.#sessions.load(sessionId);
    if (record === null) throw this.#error(action, "SESSION_NOT_FOUND", false, sessionId);
    if (record.session.lifecycle === "closed") throw this.#error(action, "SESSION_CLOSED", false, sessionId);
    const current = await this.#authority.authorize({
      binding: record.session.binding,
      capabilityId: record.session.capabilityId,
      action,
      sessionId,
    });
    if (!sameRoute(record.route, current)) throw this.#error(action, "SESSION_CLOSED", false, sessionId);
    return record;
  }

  /** Forward one command and preserve recognized typed backend failures; unexpected transport exceptions become retryable transport failures without replaying the command here. */
  async #invoke(
    route: RemoteAgentBackendRoute,
    operation: AgentBackendOperation,
    idempotencyKey: string,
    command: RemoteAgentBackendCommand,
  ): Promise<RemoteAgentBackendResponse> {
    try {
      const response = await this.#transport.invoke({
        route,
        commandId: this.#nextId(),
        idempotencyKey,
        command,
      });
      if (response.kind === "error") {
        throw this.#error(
          operation,
          knownErrorCode(response.code) ? response.code : "PROTOCOL_FAILURE",
          response.retryable,
          "sessionId" in command ? command.sessionId : undefined,
          response.correlationId,
        );
      }
      return response;
    } catch (error: unknown) {
      if (error instanceof AgentBackendError) throw error;
      throw this.#error(
        operation,
        "TRANSPORT_FAILURE",
        true,
        "sessionId" in command ? command.sessionId : undefined,
      );
    }
  }

  /** Advance the durable event cursor monotonically, retrying at most four optimistic version conflicts. */
  async #commitEvent(sessionId: string, sequence: number): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await this.#sessions.load(sessionId);
      if (current === null) throw this.#error("events", "SESSION_NOT_FOUND", false, sessionId);
      if (current.lastCommittedEventSequence >= sequence) return;
      const next: RemoteAgentBackendSessionRecord = {
        ...current,
        lastCommittedEventSequence: sequence,
        version: current.version + 1,
      };
      const saved = await this.#sessions.save({ record: next, expectedVersion: current.version });
      if (saved === "saved") return;
    }
    throw this.#error("events", "TRANSPORT_FAILURE", true, sessionId);
  }

  /** Persist the close-state version transition or surface its conflict as a retryable transport failure. */
  async #saveRecord(record: RemoteAgentBackendSessionRecord, expectedVersion: number): Promise<void> {
    if ((await this.#sessions.save({ record, expectedVersion })) !== "saved") {
      throw this.#error("close", "TRANSPORT_FAILURE", true, record.session.sessionId);
    }
  }

  /** Require the exact backend/session/Task binding and next event sequence before exposing an event. */
  #expectEvent(event: AgentEvent, record: RemoteAgentBackendSessionRecord, sequence: number): void {
    if (
      event.backendId !== this.#backendId ||
      event.sessionId !== record.session.sessionId ||
      event.sequence !== sequence ||
      JSON.stringify(event.binding) !== JSON.stringify(record.session.binding)
    ) throw this.#protocol("events", record.session.sessionId);
  }

  /** Require the accepted response variant for operations that return no session payload. */
  #expectAccepted(
    response: RemoteAgentBackendResponse,
    operation: AgentBackendOperation,
    sessionId: string,
    correlationId?: string,
  ): void {
    if (response.kind !== "accepted") throw this.#protocol(operation, sessionId, correlationId);
  }

  /** Reject responses attributed to another enrolled backend. */
  #expectBackend(actual: string, operation: AgentBackendOperation, sessionId?: string): void {
    if (actual !== this.#backendId) throw this.#protocol(operation, sessionId);
  }

  /** Create a nonretryable protocol failure with the relevant session and correlation coordinates. */
  #protocol(operation: AgentBackendOperation, sessionId?: string, correlationId?: string): AgentBackendError {
    return this.#error(operation, "PROTOCOL_FAILURE", false, sessionId, correlationId);
  }

  /** Construct a typed backend error without remote exception text or content. */
  #error(
    operation: AgentBackendOperation,
    code: AgentBackendErrorCode,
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

/** Compare the complete JSON-serialized route retained by the session with current authority. */
function sameRoute(left: RemoteAgentBackendRoute, right: RemoteAgentBackendRoute): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Admit only the backend error vocabulary when translating a remote failure response. */
function knownErrorCode(code: string): code is AgentBackendErrorCode {
  return [
    "BACKEND_UNAVAILABLE",
    "AUTHENTICATION_REQUIRED",
    "CAPABILITY_UNSUPPORTED",
    "INVALID_REQUEST",
    "SESSION_NOT_FOUND",
    "SESSION_BUSY",
    "SESSION_CLOSED",
    "RESUME_UNSUPPORTED",
    "CANCEL_UNSUPPORTED",
    "TRANSPORT_FAILURE",
    "PROTOCOL_FAILURE",
  ].includes(code);
}
