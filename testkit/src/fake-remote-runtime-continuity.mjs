/** Remote runtime continuity doubles preserve scoped checkpoints, request identity, and replayable event history. */

/** Detach checkpoint, route, session, and event records at fake boundaries. */
const clone = (value) => structuredClone(value);

/** Return an injected route as the scripted authority result. */
export class FakeRemoteAgentBackendAuthority {
  route;
  calls = [];

  /** Snapshot the route used by authorization calls. */
  constructor(route) {
    this.route = clone(route);
  }

  /** Record detached input and return the configured detached route. */
  authorize(input) {
    this.calls.push(clone(input));
    return clone(this.route);
  }
}

/** Retain session records with session-ID and request/idempotency identity checks. */
export class FakeRemoteAgentBackendSessionStore {
  #sessions = new Map();

  /** Return a detached record by session ID or null. */
  load(sessionId) {
    const value = this.#sessions.get(sessionId);
    return value === undefined ? null : clone(value);
  }

  /** Find the record matching both request ID and request idempotency key. */
  loadByRequest({ requestId, idempotencyKey }) {
    const value = [...this.#sessions.values()].find(
      (record) => record.requestId === requestId && record.requestIdempotencyKey === idempotencyKey,
    );
    return value === undefined ? null : clone(value);
  }

  /** Reject conflicting session or request identities, otherwise snapshot the new record. */
  create(record) {
    const current = this.#sessions.get(record.session.sessionId);
    if (current !== undefined) return JSON.stringify(current) === JSON.stringify(record) ? "duplicate" : "conflict";
    const requestMatch = [...this.#sessions.values()].find(
      (value) => value.requestId === record.requestId && value.requestIdempotencyKey === record.requestIdempotencyKey,
    );
    if (requestMatch !== undefined) return requestMatch.session.sessionId === record.session.sessionId ? "duplicate" : "conflict";
    this.#sessions.set(record.session.sessionId, clone(record));
    return "saved";
  }

  /** Require an existing session at the expected version before replacement. */
  save({ record, expectedVersion }) {
    const current = this.#sessions.get(record.session.sessionId);
    if (current === undefined || current.version !== expectedVersion) return "versionConflict";
    this.#sessions.set(record.session.sessionId, clone(record));
    return "saved";
  }
}

/** Provider-free transport fake; the wrapped backend represents the worker runtime. */
export class FakeRemoteAgentBackendTransport {
  backend;
  invokeCalls = [];
  eventCalls = [];
  disconnectEvents = false;
  #eventHistory = new Map();

  /** Use the supplied backend as the remote worker implementation without opening a connection. */
  constructor(backend) {
    this.backend = backend;
  }

  /** Dispatch the typed operation to the wrapped backend and convert thrown failures into bounded transport replies. */
  async invoke(input) {
    this.invokeCalls.push(clone(input));
    try {
      const command = input.command;
      if (command.kind === "health") return { kind: "health", health: await this.backend.health() };
      if (command.kind === "capabilities") {
        return { kind: "capabilities", capabilities: await this.backend.capabilities() };
      }
      if (command.kind === "start") return { kind: "session", session: await this.backend.start(command.request) };
      if (command.kind === "send") {
        await this.backend.send(command.sessionId, command.input);
        return { kind: "accepted" };
      }
      if (command.kind === "cancel") {
        await this.backend.cancel(command.sessionId);
        return { kind: "accepted" };
      }
      if (command.kind === "resume") return { kind: "session", session: await this.backend.resume(command.sessionId) };
      await this.backend.close(command.sessionId);
      return { kind: "accepted" };
    } catch (error) {
      return {
        kind: "error",
        code: error?.code ?? "PROTOCOL_FAILURE",
        retryable: error?.retryable ?? false,
        correlationId: error?.correlationId ?? "fake-remote-correlation",
      };
    }
  }

  /** Accumulate events by sequence and replay those after the cursor, or inject a configured disconnect. */
  async *events(input) {
    this.eventCalls.push(clone(input));
    if (this.disconnectEvents) throw new Error("simulated remote disconnect");
    const history = this.#eventHistory.get(input.sessionId) ?? [];
    for await (const event of this.backend.events(input.sessionId)) {
      if (!history.some((value) => value.sequence === event.sequence)) history.push(clone(event));
    }
    history.sort((left, right) => left.sequence - right.sequence);
    this.#eventHistory.set(input.sessionId, history);
    for (const event of history) if (event.sequence > input.afterSequence) yield clone(event);
  }
}
