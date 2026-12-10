// Verifies encrypted committed-feed cursors, resumable SSE, and continuous authorization.
import assert from "node:assert/strict";
import { CommittedSseParser } from "./committed-sse-parser.mjs";
import {
  CommittedFeed,
  CommittedFeedSession,
  SnapshotService,
  createProjectionInvalidationHub,
  encodeCommittedFrame,
} from "../../../../dist/application/index.js";
import { createEncryptedFeedCursorCodec } from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run feed replay, streaming, invalidation, and snapshot contracts. */
export async function verifyContract() {
  const NOW = "2026-07-24T12:00:00.000Z";
  const binding = {
    tenantId: "tenant-1",
    subjectId: "user-1",
    authorizationGeneration: "membership-7",
    scope: { kind: "project", resourceId: "project-1" },
    filterHash: "unfiltered-v1",
    snapshotGeneration: "projection-4",
  };

  /** Create the encrypted cursor codec bound to the fixed test key. */
  function cursorCodec() {
    return createEncryptedFeedCursorCodec({
      activeKeyVersion: "key-1",
      keys: { "key-1": Buffer.alloc(32, 9) },
    });
  }

  /** Build the incremental parser with production-like byte limits. */
  function sseParser(overrides = {}) {
    return new CommittedSseParser({
      maxBufferBytes: 1024 * 1024,
      maxFrameBytes: 256 * 1024,
      maxLineBytes: 128 * 1024,
      ...overrides,
    });
  }

  /** Provide revocable feed authorization for continuous-check cases. */
  function mutableAccess() {
    let allowed = true;
    return {

      /** Revoke subsequent reads and emissions. */
      revoke() {
        allowed = false;
      },

      /** Return the current authorization and snapshot generations. */
      async authorize() {
        return allowed
          ? {
              status: "allowed",
              authorizationGeneration: binding.authorizationGeneration,
              snapshotGeneration: binding.snapshotGeneration,
            }
          : { status: "denied" };
      },
    };
  }

  /** Build a snapshot service over the fixed empty projection. */
  function snapshotService(access, cursors) {
    return new SnapshotService({
      access,
      cursors,
      now: () => NOW,
      cursorTtlMs: 300_000,
      snapshots: {

        /** Read the storage boundary used to mint the snapshot cursor. */
        async readAuthorized() {
          return {
            boundaryPosition: "0",
            snapshotGeneration: binding.snapshotGeneration,
            version: 1,
            projection: {},
          };
        },
      },
    });
  }

  /** Expose array-backed project and run feeds without aggregate writes. */
  function memoryStore(events) {
    return {

      /** Guard against unexpected mutation by a read-only feed test. */
      async append() {
        throw new Error("not used");
      },

      /** Guard against unexpected aggregate reads by the feed. */
      async loadAggregate() {
        throw new Error("not used");
      },

      /** Page the project feed after the requested position. */
      async readProjectFeed(request) {
        return page(events, request.after, request.limit, "projectFeed");
      },

      /** Page the run feed after the requested position. */
      async readRunFeed(request) {
        return page(events, request.after, request.limit, "runFeed");
      },
    };
  }

  /** Select an ordered page and return the last emitted position. */
  function page(events, after, limit, positionField) {
    const afterNumber = Number(after ?? "0");
    const selected = events
      .filter((candidate) => Number(candidate[positionField]?.position) > afterNumber)
      .slice(0, limit);
    return {
      events: selected,
      ...(selected.length === 0
        ? {}
        : { nextAfter: selected.at(-1)[positionField].position }),
    };
  }

  /** Build one event addressable in both project and run feeds. */
  function event(position, aggregateId) {
    return {
      id: `event-${position}`,
      schema: "orchestra.test.v1",
      tenantId: "tenant-1",
      aggregate: { type: "workItem", id: aggregateId, sequence: position },
      projectFeed: { projectId: "project-1", position: String(position) },
      runFeed: { runId: "run-1", position: String(position) },
      occurredAt: NOW,
      recordedAt: NOW,
      actor: { kind: "system", id: "orchestra" },
      correlationId: `correlation-${position}`,
      classification: ["internal"],
      payload: { position },
    };
  }

  await assertContractCase("cursor is encrypted and every authorization binding fails closed", () => {
    const codec = cursorCodec();
    const state = {
      ...binding,
      position: "17",
      issuedAt: NOW,
      expiresAt: "2026-07-24T12:05:00.000Z",
    };
    const cursor = codec.seal(state);

    assert.equal(cursor.includes("tenant-1"), false);
    assert.equal(cursor.includes("project-1"), false);
    assert.deepEqual(codec.open(cursor, binding, NOW), {
      status: "valid",
      state,
    });

    const alteredBindings = [
      { ...binding, tenantId: "tenant-2" },
      { ...binding, subjectId: "user-2" },
      { ...binding, authorizationGeneration: "membership-8" },
      { ...binding, scope: { kind: "project", resourceId: "project-2" } },
      { ...binding, scope: { kind: "run", resourceId: "project-1" } },
      { ...binding, filterHash: "filtered-v2" },
      { ...binding, snapshotGeneration: "projection-5" },
    ];
    for (const altered of alteredBindings) {
      assert.deepEqual(codec.open(cursor, altered, NOW), { status: "invalid" });
    }

    const cursorParts = cursor.split(".");
    cursorParts[3] = `${cursorParts[3][0] === "A" ? "B" : "A"}${cursorParts[3].slice(1)}`;
    const tampered = cursorParts.join(".");
    assert.deepEqual(codec.open(tampered, binding, NOW), { status: "invalid" });
    assert.deepEqual(
      codec.open(cursor, binding, "2026-07-24T12:05:00.000Z"),
      { status: "invalid" },
    );
  });

  await assertContractCase("disconnect after every committed frame resumes without missing or double apply", async () => {
    const events = Array.from({ length: 12 }, (_, index) =>
      event(index + 1, `aggregate-${index % 3}`),
    );

    for (let disconnectAfter = 1; disconnectAfter <= events.length; disconnectAfter += 1) {
      const feed = new CommittedFeed({
        store: memoryStore(events),
        cursors: cursorCodec(),
        now: () => NOW,
        cursorTtlMs: 300_000,
      });
      const applied = new Map();
      let cursor;
      let delivered = 0;

      while (applied.size < events.length) {
        const result = await feed.read({
          ...binding,
          ...(cursor === undefined ? {} : { cursor }),
          limit: 4,
        });
        assert.equal(result.status, "ok");
        assert.notEqual(result.frames.length, 0);
        for (const frame of result.frames) {
          const prior = applied.get(frame.data.id);
          if (prior !== undefined) {
            assert.deepEqual(frame.data, prior);
          } else {
            applied.set(frame.data.id, frame.data);
          }
          cursor = frame.id;
          delivered += 1;
          if (delivered === disconnectAfter) {
            break;
          }
        }
      }

      assert.deepEqual([...applied.keys()], events.map(({ id }) => id));
      assert.equal(applied.size, events.length);
    }
  });

  await assertContractCase("an event appended between replay reads is returned from the saved cursor", async () => {
    const events = [event(1, "aggregate-a")];
    const store = memoryStore(events);
    const feed = new CommittedFeed({
      store,
      cursors: cursorCodec(),
      now: () => NOW,
      cursorTtlMs: 300_000,
    });

    const first = await feed.read({ ...binding, limit: 10 });
    assert.equal(first.status, "ok");
    assert.deepEqual(first.frames.map((frame) => frame.data.id), ["event-1"]);

    events.push(event(2, "aggregate-b"));
    const second = await feed.read({
      ...binding,
      cursor: first.frames.at(-1).id,
      limit: 10,
    });
    assert.equal(second.status, "ok");
    assert.deepEqual(second.frames.map((frame) => frame.data.id), ["event-2"]);
  });

  await assertContractCase("disconnect at every byte boundary republishes only fully applied cursors", async () => {
    const events = Array.from({ length: 4 }, (_, index) =>
      event(index + 1, `aggregate-${index % 2}`),
    );
    const options = {
      store: memoryStore(events),
      cursors: cursorCodec(),
      now: () => NOW,
      cursorTtlMs: 300_000,
    };
    const initial = await new CommittedFeed(options).read({
      ...binding,
      limit: 10,
    });
    assert.equal(initial.status, "ok");
    const completeWire = Buffer.concat(initial.frames.map(encodeCommittedFrame));

    for (let cut = 0; cut <= completeWire.byteLength; cut += 1) {
      const parser = sseParser();
      const beforeDisconnect = parser.push(completeWire.subarray(0, cut));
      const applied = new Map(
        beforeDisconnect.map((frame) => [frame.data.id, frame.data]),
      );
      const savedCursor = beforeDisconnect.at(-1)?.id;

      const replay = await new CommittedFeed(options).read({
        ...binding,
        ...(savedCursor === undefined ? {} : { cursor: savedCursor }),
        limit: 10,
      });
      assert.equal(replay.status, "ok");
      const reconnectParser = sseParser();
      const replayed = reconnectParser.push(
        Buffer.concat(replay.frames.map(encodeCommittedFrame)),
      );
      for (const frame of replayed) {
        const prior = applied.get(frame.data.id);
        if (prior !== undefined) {
          assert.deepEqual(prior, frame.data);
        } else {
          applied.set(frame.data.id, frame.data);
        }
      }
      assert.deepEqual([...applied.keys()], events.map(({ id }) => id));
    }
  });

  await assertContractCase("incremental parser bounds malformed and oversized input", () => {
    assert.throws(
      () =>
        sseParser({
          maxBufferBytes: 32,
          maxFrameBytes: 32,
          maxLineBytes: 32,
        }).push(Buffer.alloc(33, 65)),
      /SSE_BUFFER_LIMIT/,
    );
    assert.throws(
      () => sseParser({ maxLineBytes: 8 }).push(Buffer.from("data: 12345")),
      /SSE_LINE_LIMIT/,
    );
    assert.throws(
      () =>
        sseParser().push(
          Buffer.from("event: committed\nid: cursor\ndata: nope\n\n"),
        ),
      /Unexpected token|JSON/,
    );
  });

  await assertContractCase("replay-to-follow handoff cannot skip a concurrent commit", async () => {
    const events = [event(1, "aggregate-a")];
    const abort = new AbortController();
    let waited = false;
    const access = mutableAccess();
    const cursors = cursorCodec();
    const session = new CommittedFeedSession({
      feed: new CommittedFeed({
        store: memoryStore(events),
        cursors,
        now: () => NOW,
        cursorTtlMs: 300_000,
      }),
      access,
      snapshots: snapshotService(access, cursors),
      waiter: {

        /** Append during the replay-to-follow handoff to test the race boundary. */
        async wait() {
          waited = true;
          events.push(event(2, "aggregate-b"));
        },
      },
    });
    const stream = session.stream({
      tenantId: binding.tenantId,
      subjectId: binding.subjectId,
      scope: binding.scope,
      filterHash: binding.filterHash,
      snapshotUrl: "/projects/project-1/snapshot",
      pageSize: 10,
      signal: abort.signal,
    });

    assert.equal((await stream.next()).value.data.id, "event-1");
    assert.equal((await stream.next()).value.event, "heartbeat");
    assert.equal((await stream.next()).value.data.id, "event-2");
    assert.equal(waited, true);
    abort.abort();
    await stream.return();
  });

  await assertContractCase("ephemeral projection changes wake a project feed without polling or moving its cursor", async () => {
    const abort = new AbortController();
    const access = mutableAccess();
    const cursors = cursorCodec();
    const invalidations = createProjectionInvalidationHub();
    const session = new CommittedFeedSession({
      feed: new CommittedFeed({
        store: memoryStore([]),
        cursors,
        now: () => NOW,
        cursorTtlMs: 300_000,
      }),
      access,
      snapshots: snapshotService(access, cursors),
      waiter: {

        /** Hold the session until a projection invalidation aborts the waiter. */
        async wait(signal) {
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        },
      },
      projectionInvalidations: invalidations,
    });
    const stream = session.stream({
      tenantId: binding.tenantId,
      subjectId: binding.subjectId,
      scope: binding.scope,
      filterHash: binding.filterHash,
      snapshotUrl: "/projects/project-1/snapshot",
      pageSize: 10,
      signal: abort.signal,
    });

    assert.deepEqual((await stream.next()).value, { event: "heartbeat" });
    const woke = stream.next();
    invalidations.publish({ tenantId: binding.tenantId, scope: binding.scope });
    assert.deepEqual((await woke).value, { event: "projection_invalidated" });
    abort.abort();
    await stream.return();
  });

  await assertContractCase("a projection change between snapshot read and feed subscription reconciles once", async () => {
    const abort = new AbortController();
    const access = mutableAccess();
    const cursors = cursorCodec();
    const invalidations = createProjectionInvalidationHub();
    invalidations.publish({ tenantId: binding.tenantId, scope: binding.scope });
    const session = new CommittedFeedSession({
      feed: new CommittedFeed({
        store: memoryStore([]),
        cursors,
        now: () => NOW,
        cursorTtlMs: 300_000,
      }),
      access,
      snapshots: snapshotService(access, cursors),
      waiter: {
        /** No storage event is needed because an invalidation is already pending. */
        async wait() {},
      },
      projectionInvalidations: invalidations,
    });
    const stream = session.stream({
      tenantId: binding.tenantId,
      subjectId: binding.subjectId,
      scope: binding.scope,
      filterHash: binding.filterHash,
      snapshotUrl: "/projects/project-1/snapshot",
      pageSize: 10,
      signal: abort.signal,
    });

    assert.deepEqual((await stream.next()).value, { event: "projection_invalidated" });
    abort.abort();
    await stream.return();
  });

  await assertContractCase("continuous authorization revocation closes before another event emits", async () => {
    const access = mutableAccess();
    const cursors = cursorCodec();
    const abort = new AbortController();
    const session = new CommittedFeedSession({
      feed: new CommittedFeed({
        store: memoryStore([event(1, "aggregate-a"), event(2, "aggregate-b")]),
        cursors,
        now: () => NOW,
        cursorTtlMs: 300_000,
      }),
      access,
      snapshots: snapshotService(access, cursors),
      waiter: {
        /** Return immediately so the session rechecks authorization. */
        async wait() {},
      },
    });
    const stream = session.stream({
      tenantId: binding.tenantId,
      subjectId: binding.subjectId,
      scope: binding.scope,
      filterHash: binding.filterHash,
      snapshotUrl: "/projects/project-1/snapshot",
      pageSize: 1,
      signal: abort.signal,
    });

    assert.equal((await stream.next()).value.data.id, "event-1");
    access.revoke();
    assert.deepEqual((await stream.next()).value, {
      event: "stream_closed",
      data: { reason: "authorization_revoked" },
    });
  });

  await assertContractCase("snapshot mints its cursor from the exact storage boundary", async () => {
    const codec = cursorCodec();
    const access = mutableAccess();
    const service = new SnapshotService({
      access,
      cursors: codec,
      now: () => NOW,
      cursorTtlMs: 300_000,
      snapshots: {

        /** Return the exact persisted boundary used by cursor minting. */
        async readAuthorized() {
          return {
            boundaryPosition: "23",
            snapshotGeneration: binding.snapshotGeneration,
            version: 23,
            projection: { openWorkItems: 3 },
          };
        },
      },
    });
    const snapshot = await service.read({
      tenantId: binding.tenantId,
      subjectId: binding.subjectId,
      scope: binding.scope,
      filterHash: binding.filterHash,
    });

    assert.deepEqual(snapshot.projection, { openWorkItems: 3 });
    assert.equal(snapshot.version, 23);
    const opened = codec.open(snapshot.cursor, binding, NOW);
    assert.equal(opened.status, "valid");
    assert.equal(opened.state.position, "23");
  });
}
