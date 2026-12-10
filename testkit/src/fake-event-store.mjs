/**
 * Deterministic in-memory conformance fake for the ADR-008 EventStorePort.
 * It models optimistic concurrency and payload-sensitive idempotency receipts.
 */
export class FakeEventStore {
  #events = [];
  #receipts = new Map();
  #projectPositions = new Map();
  #runPositions = new Map();

  /** Append through the in-memory version and idempotency checks. */
  async append(request) {
    return this.#append(request);
  }

  /** Check aggregate heads and current authority synchronously around append, rolling back all fake writes if the guard throws. */
  async appendWithPreconditions(request, preconditions, assertCurrent) {
    const expectedHeads = validateAppendPreconditions(preconditions);
    assertCurrent();
    for (const precondition of expectedHeads) {
      const latest = this.#events.findLast((event) =>
        event.tenantId === request.event.tenantId &&
        event.aggregate.type === precondition.aggregateType &&
        event.aggregate.id === precondition.aggregateId);
      if ((latest?.aggregate.sequence ?? 0) !== precondition.expectedVersion) {
        return { status: "preconditionConflict" };
      }
    }
    // No await may split the guarded append. Keep the original state so a final-boundary
    // guard failure rolls back every fake write, including positions and receipt replay.
    const originalEvents = this.#events;
    const originalReceipts = this.#receipts;
    const originalProjectPositions = this.#projectPositions;
    const originalRunPositions = this.#runPositions;
    this.#events = [...originalEvents];
    this.#receipts = new Map(originalReceipts);
    this.#projectPositions = new Map(originalProjectPositions);
    this.#runPositions = new Map(originalRunPositions);
    try {
      const result = this.#append(request);
      const scopedResult = result.status === "deduplicated" && (
        result.event.tenantId !== request.event.tenantId ||
        result.event.aggregate.type !== request.event.aggregateType ||
        result.event.aggregate.id !== request.event.aggregateId
      )
        ? { status: "idempotencyConflict", idempotencyKey: request.idempotencyKey }
        : result;
      assertCurrent();
      return scopedResult;
    } catch (error) {
      this.#events = originalEvents;
      this.#receipts = originalReceipts;
      this.#projectPositions = originalProjectPositions;
      this.#runPositions = originalRunPositions;
      throw error;
    }
  }

  /** Replay fingerprinted tenant receipts before checking aggregate version and assigning feed positions. */
  #append(request) {
    const receiptKey = `${request.event.tenantId}\0${request.idempotencyKey}`;
    const receipt = this.#receipts.get(receiptKey);
    if (receipt !== undefined) {
      if (receipt.fingerprint !== request.idempotencyFingerprint) {
        return {
          status: "idempotencyConflict",
          idempotencyKey: request.idempotencyKey,
        };
      }
      return { status: "deduplicated", event: structuredClone(receipt.event) };
    }

    const aggregateEvents = this.#events.filter(
      (event) =>
        event.tenantId === request.event.tenantId &&
        event.aggregate.type === request.event.aggregateType &&
        event.aggregate.id === request.event.aggregateId,
    );
    if (aggregateEvents.length !== request.expectedVersion) {
      return {
        status: "versionConflict",
        expectedVersion: request.expectedVersion,
        actualVersion: aggregateEvents.length,
      };
    }

    const projectFeed = request.event.projectId === undefined
      ? undefined
      : this.#nextFeed(
          this.#projectPositions,
          request.event.tenantId,
          request.event.projectId,
          "projectId",
        );
    const runFeed = request.event.runId === undefined
      ? undefined
      : this.#nextFeed(
          this.#runPositions,
          request.event.tenantId,
          request.event.runId,
          "runId",
        );
    const committed = {
      id: request.event.id,
      schema: request.event.schema,
      tenantId: request.event.tenantId,
      aggregate: {
        type: request.event.aggregateType,
        id: request.event.aggregateId,
        sequence: aggregateEvents.length + 1,
      },
      ...(projectFeed === undefined ? {} : { projectFeed }),
      ...(runFeed === undefined ? {} : { runFeed }),
      occurredAt: request.event.occurredAt,
      recordedAt: request.event.occurredAt,
      actor: structuredClone(request.event.actor),
      correlationId: request.event.correlationId,
      ...(request.event.causationId === undefined
        ? {}
        : { causationId: request.event.causationId }),
      ...(request.event.traceId === undefined
        ? {}
        : { traceId: request.event.traceId }),
      classification: [...request.event.classification],
      payload: structuredClone(request.event.payload),
    };
    this.#events.push(committed);
    this.#receipts.set(receiptKey, {
      fingerprint: request.idempotencyFingerprint,
      event: committed,
    });
    return { status: "appended", event: structuredClone(committed) };
  }

  /** Replay only a matching fingerprint and aggregate identity under the tenant/key pair. */
  async readIdempotencyReceipt(request) {
    const receiptKey = `${request.tenantId}\0${request.idempotencyKey}`;
    const receipt = this.#receipts.get(receiptKey);
    if (receipt === undefined) return { status: "absent" };
    if (
      receipt.fingerprint !== request.idempotencyFingerprint ||
      receipt.event.aggregate.type !== request.aggregateType ||
      receipt.event.aggregate.id !== request.aggregateId
    ) {
      return {
        status: "idempotencyConflict",
        idempotencyKey: request.idempotencyKey,
      };
    }
    return {
      status: "deduplicated",
      event: structuredClone(receipt.event),
    };
  }

  /** Filter by aggregate and sequence cursor, returning the newest matching events when a limit is supplied. */
  async loadAggregate(request) {
    validateAggregateLoadRequest(request);
    const matching = this.#events.filter(
      (event) =>
        event.tenantId === request.tenantId &&
        event.aggregate.type === request.aggregateType &&
        event.aggregate.id === request.aggregateId &&
        event.aggregate.sequence > (request.afterSequence ?? 0),
    );
    const tail =
      request.limit === undefined
        ? matching
        : matching.slice(Math.max(0, matching.length - request.limit));
    return structuredClone(tail);
  }

  /** Read the next bounded project page after its cursor. */
  async readProjectFeed(request) {
    validateProjectFeedFilters(request);
    if (request.aggregateType !== undefined || request.excludeAggregateType !== undefined) {
      validateFeedReadRequest(request);
      const after = Number(request.after ?? "0");
      const head = this.#events.findLast(event => event.tenantId === request.tenantId && event.projectFeed?.projectId === request.projectId);
      if (head === undefined) return { events: [] };
      const through = Number(head.projectFeed.position);
      let matching = this.#events.filter(event => event.tenantId === request.tenantId && event.projectFeed?.projectId === request.projectId &&
        Number(event.projectFeed.position) > after && Number(event.projectFeed.position) <= through && matchesProjectFeedFilter(event, request));
      if (request.latestPerAggregate === true) {
        const latest = new Map();
        for (const event of matching) latest.set(aggregateKey(event), event);
        matching = [...latest.values()].sort((left, right) => Number(left.projectFeed.position) - Number(right.projectFeed.position));
      }
      const events = matching.slice(0, request.limit);
      return structuredClone({ events, nextAfter: events.length < request.limit ? String(Math.max(after, through)) : events.at(-1).projectFeed.position });
    }
    return this.#readFeed("projectFeed", "projectId", request);
  }

  /** Return the newest bounded project events strictly before the supplied position. */
  async readProjectFeedTail(request) {
    validateFeedTailReadRequest(request);
    if (request.latestPerAggregate !== undefined) throw new TypeError("invalid project feed filter");
    validateProjectFeedFilters(request);
    const before = request.before === undefined
      ? Number.MAX_SAFE_INTEGER
      : Number(request.before);
    const events = this.#events
      .filter(
        (event) =>
          event.tenantId === request.tenantId &&
          event.projectFeed?.projectId === request.projectId &&
          Number(event.projectFeed.position) < before && matchesProjectFeedFilter(event, request),
      )
      .slice(-request.limit);
    return structuredClone({
      events,
      ...(events.length === 0
        ? {}
        : { nextAfter: events.at(-1).projectFeed.position }),
    });
  }

  /** Read the next bounded run page after its cursor. */
  async readRunFeed(request) {
    return this.#readFeed("runFeed", "runId", request);
  }

  /** ADR-353: page one project's history with receipts; the first page fixes the snapshot and checks ownership. */
  async readProjectHistory(request) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 10_000 ||
      (request.asOf !== undefined && !DECIMAL.test(request.asOf)) || (request.after !== undefined && !DECIMAL.test(request.after))) {
      throw new TypeError("invalid project history request");
    }
    const asOf = request.asOf === undefined ? this.#events.length : Number(request.asOf);
    const visible = this.#events.slice(0, asOf);
    const owned = new Set(visible.filter((event) => event.tenantId === request.tenantId && event.projectFeed?.projectId === request.projectId)
      .map((event) => aggregateKey(event)));
    if (request.asOf === undefined) {
      if (visible.some((event) => owned.has(aggregateKey(event)) &&
        (event.tenantId !== request.tenantId || (event.projectFeed !== undefined && event.projectFeed.projectId !== request.projectId)))) {
        return { status: "shared", reason: "aggregate" };
      }
      const runs = new Set(visible.filter((event) => event.tenantId === request.tenantId && event.projectFeed?.projectId === request.projectId &&
        event.runFeed !== undefined).map((event) => event.runFeed.runId));
      if (visible.some((event) => event.runFeed !== undefined && runs.has(event.runFeed.runId) &&
        (event.tenantId !== request.tenantId || event.projectFeed?.projectId !== request.projectId))) {
        return { status: "shared", reason: "run" };
      }
    }
    const after = Number(request.after ?? "0");
    const page = [];
    let last;
    for (let index = after; index < asOf && page.length < request.limit; index += 1) {
      const event = this.#events[index];
      if (event.tenantId !== request.tenantId) continue;
      if (event.projectFeed?.projectId !== request.projectId && !(event.projectFeed === undefined && owned.has(aggregateKey(event)))) continue;
      page.push(this.#archived(event));
      last = index + 1;
    }
    return { status: "page", asOf: String(asOf), events: page, ...(last === undefined ? {} : { nextAfter: String(last) }) };
  }

  /** ADR-353: read named or prefix-matched aggregates as of the snapshot, refusing ones holding another project's events. */
  async readAggregateHistory(request) {
    const prefixes = request.prefixes ?? [];
    if (!DECIMAL.test(request.asOf) || request.aggregates.length > 1_000 || prefixes.length > 16 ||
      prefixes.some(({ prefix }) => prefix.trim().length === 0)) throw new TypeError("invalid aggregate history request");
    const visible = this.#events.slice(0, Number(request.asOf));
    const wanted = new Set(request.aggregates.map(({ aggregateType, aggregateId }) => JSON.stringify([aggregateType, aggregateId])));
    for (const event of visible) {
      if (prefixes.some(({ aggregateType, prefix }) => event.aggregate.type === aggregateType && event.aggregate.id.startsWith(prefix))) {
        wanted.add(aggregateKey(event));
      }
    }
    const events = visible.filter((event) => wanted.has(aggregateKey(event)));
    if (events.some((event) => event.tenantId !== request.tenantId ||
      (event.projectFeed !== undefined && event.projectFeed.projectId !== request.projectId))) return { status: "shared", reason: "aggregate" };
    return { status: "events", events: events.map((event) => this.#archived(event)) };
  }

  /** ADR-353: restore a project's history exactly and apply `then`, committing nothing unless everything applies. */
  async importProjectHistory(request) {
    const invalid = invalidHistory(request);
    if (invalid !== undefined) return invalid;
    const present = (reason) => ({ status: "present", reason });
    if ([...this.#projectPositions.keys()].some((key) => key.endsWith(`\0${request.projectId}`)) ||
      this.#events.some((event) => event.projectFeed?.projectId === request.projectId)) return present("project");
    const ids = new Set(this.#events.map(({ id }) => id));
    const aggregates = new Set(this.#events.map((event) => aggregateKey(event)));
    const runs = new Set(this.#events.filter((event) => event.runFeed !== undefined).map((event) => event.runFeed.runId));
    const receiptKeys = new Set([...this.#receipts.keys()].map((key) => key.slice(key.indexOf("\0") + 1)));
    for (const { event, receipts } of request.events) {
      if (ids.has(event.id)) return present("event");
      if (event.aggregate.sequence === 1 && aggregates.has(aggregateKey(event))) return present("aggregate");
      if (event.runFeed !== undefined && event.runFeed.position === "1" && runs.has(event.runFeed.runId)) return present("run");
      if (receipts.some(({ idempotencyKey }) => receiptKeys.has(idempotencyKey))) return present("receipt");
    }
    const original = { events: this.#events, receipts: this.#receipts, projects: this.#projectPositions, runs: this.#runPositions };
    this.#events = [...original.events];
    this.#receipts = new Map(original.receipts);
    this.#projectPositions = new Map(original.projects);
    this.#runPositions = new Map(original.runs);
    const rollback = () => {
      this.#events = original.events;
      this.#receipts = original.receipts;
      this.#projectPositions = original.projects;
      this.#runPositions = original.runs;
    };
    try {
      for (const { event, receipts } of request.events) {
        const restored = structuredClone(event);
        this.#events.push(restored);
        for (const receipt of receipts) {
          this.#receipts.set(`${event.tenantId}\0${receipt.idempotencyKey}`, { fingerprint: receipt.idempotencyFingerprint, event: restored });
        }
        if (event.projectFeed !== undefined) {
          this.#projectPositions.set(`${event.tenantId}\0${event.projectFeed.projectId}`, Number(event.projectFeed.position));
        }
        if (event.runFeed !== undefined) this.#runPositions.set(`${event.tenantId}\0${event.runFeed.runId}`, Number(event.runFeed.position));
      }
      const appended = [];
      for (const [index, then] of request.then.entries()) {
        const result = this.#append(then);
        if (result.status !== "appended") {
          rollback();
          return { status: "appendConflict", index, result: result.status === "deduplicated"
            ? { status: "idempotencyConflict", idempotencyKey: then.idempotencyKey } : result };
        }
        appended.push(result.event);
      }
      return { status: "imported", events: request.events.length, appended };
    } catch (error) {
      rollback();
      throw error;
    }
  }

  /** An event with the receipts that point at it. */
  #archived(event) {
    const receipts = [...this.#receipts.entries()]
      .filter(([, receipt]) => receipt.event.id === event.id)
      .map(([key, receipt]) => ({ idempotencyKey: key.slice(key.indexOf("\0") + 1), idempotencyFingerprint: receipt.fingerprint }))
      .sort((left, right) => left.idempotencyKey.localeCompare(right.idempotencyKey, "en"));
    return { event: structuredClone(event), receipts };
  }

  /** Expose a detached complete event history for assertions. */
  get events() {
    return structuredClone(this.#events);
  }

  /** Advance the independent tenant-scoped feed counter and encode its position as text. */
  #nextFeed(positions, tenantId, id, field) {
    const key = `${tenantId}\0${id}`;

    const next = (positions.get(key) ?? 0) + 1;
    positions.set(key, next);
    return { [field]: id, position: String(next) };
  }

  /** Filter by tenant and feed identity, page forward, and return the last delivered cursor. */
  #readFeed(feedName, idField, request) {
    validateFeedReadRequest(request);
    const after = Number(request.after ?? "0");
    const events = this.#events
      .filter(
        (event) =>
          event.tenantId === request.tenantId &&
          event[feedName]?.[idField] === request[idField] &&
          Number(event[feedName].position) > after,
      )
      .slice(0, request.limit);
    return structuredClone({
      events,
      ...(events.length === 0
        ? {}
        : { nextAfter: events.at(-1)[feedName].position }),
    });
  }
}

const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;

/** Match exact authored aggregate names without changing feed positions. */
function matchesProjectFeedFilter(event, request) {
  return (request.aggregateType === undefined || event.aggregate.type === request.aggregateType) &&
    (request.excludeAggregateType === undefined || event.aggregate.type !== request.excludeAggregateType);
}

/** Mirror native validation for the optional project-only filters. */
function validateProjectFeedFilters(request) {
  if (request.latestPerAggregate !== undefined && (request.latestPerAggregate !== true || request.aggregateType === undefined)) throw new TypeError("invalid project feed filter");
  if (request.aggregateType !== undefined && request.excludeAggregateType !== undefined) throw new TypeError("invalid project feed filter");
  for (const type of [request.aggregateType, request.excludeAggregateType]) {
    if (type !== undefined && (typeof type !== "string" || type.trim().length === 0 || type.length > 256 || /[\u0000-\u001f]/u.test(type))) {
      throw new TypeError("invalid project feed filter");
    }
  }
}

/** The aggregate an event belongs to, as one comparable key. */
function aggregateKey(event) {
  return JSON.stringify([event.aggregate.type, event.aggregate.id]);
}

/** ADR-353: the history invariants a restore requires: one tenant and project, contiguous sequences and positions, unique receipts. */
function invalidHistory(request) {
  const sequences = new Map();
  const runs = new Map();
  const ids = new Set();
  const keys = new Set();
  let position = 0;
  for (const { event, receipts } of request.events) {
    if (event.tenantId !== request.tenantId) return { status: "invalid", reason: "tenant" };
    if (ids.has(event.id) || event.id.length === 0) return { status: "invalid", reason: "sequence" };
    ids.add(event.id);
    const expected = (sequences.get(aggregateKey(event)) ?? 0) + 1;
    if (event.aggregate.sequence !== expected) return { status: "invalid", reason: "sequence" };
    sequences.set(aggregateKey(event), expected);
    if (event.projectFeed !== undefined) {
      if (event.projectFeed.projectId !== request.projectId) return { status: "invalid", reason: "project" };
      position += 1;
      if (event.projectFeed.position !== String(position)) return { status: "invalid", reason: "position" };
    }
    if (event.runFeed !== undefined) {
      const next = (runs.get(event.runFeed.runId) ?? 0) + 1;
      if (event.runFeed.position !== String(next)) return { status: "invalid", reason: "run" };
      runs.set(event.runFeed.runId, next);
    }
    for (const receipt of receipts) {
      if (typeof receipt.idempotencyKey !== "string" || receipt.idempotencyKey.length === 0 || receipt.idempotencyKey.length > 1_024 ||
        typeof receipt.idempotencyFingerprint !== "string" || keys.has(receipt.idempotencyKey)) return { status: "invalid", reason: "receipt" };
      keys.add(receipt.idempotencyKey);
    }
  }
  return undefined;
}

/** Require one to eight unique aggregate-head expectations with bounded identities and nonnegative versions. */
function validateAppendPreconditions(preconditions) {
  if (!Array.isArray(preconditions) || preconditions.length < 1 || preconditions.length > 8) {
    throw new TypeError("invalid aggregate version preconditions");
  }
  const seen = new Set();
  const expectedHeads = [];
  for (const precondition of preconditions) {
    if (
      precondition === null || typeof precondition !== "object" ||
      typeof precondition.aggregateType !== "string" ||
      precondition.aggregateType.trim().length === 0 || precondition.aggregateType.length > 256 ||
      typeof precondition.aggregateId !== "string" ||
      precondition.aggregateId.trim().length === 0 || precondition.aggregateId.length > 256 ||
      !Number.isSafeInteger(precondition.expectedVersion) || precondition.expectedVersion < 0
    ) throw new TypeError("invalid aggregate version preconditions");
    const key = JSON.stringify([precondition.aggregateType, precondition.aggregateId]);
    if (seen.has(key)) throw new TypeError("invalid aggregate version preconditions");
    seen.add(key);
    expectedHeads.push({
      aggregateType: precondition.aggregateType,
      aggregateId: precondition.aggregateId,
      expectedVersion: precondition.expectedVersion,
    });
  }
  return expectedHeads;
}

/** Validate an optional nonnegative sequence cursor and bounded positive tail limit. */
function validateAggregateLoadRequest(request) {
  if (
    (request.afterSequence !== undefined &&
      (!Number.isSafeInteger(request.afterSequence) ||
        request.afterSequence < 0)) ||
    (request.limit !== undefined &&
      (!Number.isSafeInteger(request.limit) ||
        request.limit < 1 ||
        request.limit > 10_000))
  ) {
    throw new TypeError("invalid aggregate load request");
  }
}

/** Validate bounded forward paging and an optional safe integer text cursor. */
function validateFeedReadRequest(request) {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 10_000 ||
    (request.after !== undefined &&
      (!/^(?:0|[1-9][0-9]*)$/u.test(request.after) ||
        !Number.isSafeInteger(Number(request.after))))
  ) {
    throw new TypeError("invalid feed read request");
  }
}

/** Validate bounded backward paging and an optional safe integer text cursor. */
function validateFeedTailReadRequest(request) {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 10_000 ||
    (request.before !== undefined &&
      (!/^(?:0|[1-9][0-9]*)$/u.test(request.before) ||
        !Number.isSafeInteger(Number(request.before))))
  ) {
    throw new TypeError("invalid feed tail read request");
  }
}
