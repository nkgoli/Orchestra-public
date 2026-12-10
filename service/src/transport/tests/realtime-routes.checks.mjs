/** Snapshot and SSE route contracts with encrypted cursors and controlled in-memory feed data. */

import assert from "node:assert/strict";
import {
  CommittedFeed,
  CommittedFeedSession,
  SnapshotService,
} from "../../../dist/application/index.js";
import { createEncryptedFeedCursorCodec } from "../../../dist/infrastructure/index.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerRealtimeRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify authentication, stream revocation, cockpit invalidation redaction and rejection of malformed cursors. */
export async function verifyContract() {
  const TOKEN = "realtime-test-token-with-thirty-two-bytes";
  const NOW = "2026-07-24T12:00:00.000Z";

  /** Generate predictable request and correlation IDs independently by prefix. */
  class SequentialIds {
    #prefix;
    #next = 1;
    /** Select the ID namespace for this counter. */
    constructor(prefix) {
      this.#prefix = prefix;
    }

    /** Return the next prefixed fixture identifier. */
    nextId() {
      return `${this.#prefix}-${this.#next++}`;
    }
  }

  /** Expose only project/run feed reads over the supplied events. */
  function memoryStore(events) {
    return {

      /** Reject unexpected event writes in the read-only feed fixture. */
      async append() {
        throw new Error("not used");
      },

      /** Reject aggregate access; these cases exercise feed paging only. */
      async loadAggregate() {
        throw new Error("not used");
      },

      /** Page fixture events by their project-feed positions. */
      async readProjectFeed(request) {
        return page(events, request.after, request.limit, "projectFeed");
      },

      /** Page fixture events by their run-feed positions. */
      async readRunFeed(request) {
        return page(events, request.after, request.limit, "runFeed");
      },
    };
  }

  /** Select events strictly after the supplied position up to the requested limit. */
  function page(events, after, limit, field) {
    const selected = events
      .filter((candidate) => Number(candidate[field].position) > Number(after ?? 0))
      .slice(0, limit);
    return { events: selected };
  }

  /** Create one committed event with matching project and run positions. */
  function event(position) {
    return {
      id: `event-${position}`,
      schema: "orchestra.test.v1",
      tenantId: "tenant-local",
      aggregate: { type: "run", id: "run-1", sequence: position },
      projectFeed: { projectId: "project-1", position: String(position) },
      runFeed: { runId: "run-1", position: String(position) },
      occurredAt: NOW,
      recordedAt: NOW,
      actor: { kind: "system", id: "orchestra" },
      correlationId: `correlation-${position}`,
      classification: ["internal"],
      payload: { state: "RUNNING" },
    };
  }

  await assertContractCase("UI-120: authenticated project snapshot and SSE use opaque cursors", async () => {
    const events = [event(1)];
    const cursors = createEncryptedFeedCursorCodec({
      activeKeyVersion: "key-1",
      keys: { "key-1": Buffer.alloc(32, 7) },
    });
    let authorizationChecks = 0;
    const access = {

      /** Allow the initial reads, then revoke authorization to terminate the injected SSE stream. */
      async authorize() {
        authorizationChecks += 1;
        return authorizationChecks <= 5
          ? {
              status: "allowed",
              authorizationGeneration: "membership-1",
              snapshotGeneration: "projection-1",
            }
          : { status: "denied" };
      },
    };
    const snapshots = new SnapshotService({
      access,
      cursors,
      now: () => NOW,
      cursorTtlMs: 300_000,
      snapshots: {

        /** Return the one-event snapshot boundary and generation. */
        async readAuthorized() {
          return {
            boundaryPosition: "1",
            snapshotGeneration: "projection-1",
            version: 1,
            projection: { activeRuns: 1 },
          };
        },
      },
    });
    const sessions = new CommittedFeedSession({
      access,
      snapshots,
      feed: new CommittedFeed({
        store: memoryStore(events),
        cursors,
        now: () => NOW,
        cursorTtlMs: 300_000,
      }),
      waiter: { /** Advance the controlled polling loop immediately so revocation closes the test stream. */
      async wait() {} },
    });
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: new SequentialIds("request"),
      correlationIds: new SequentialIds("correlation"),

      /** Attach snapshot and feed routes to this case's real or synthetic session ports. */
      registerRoutes(instance) {
        registerRealtimeRoutes(instance, { sessions, snapshots });
      },
    });

    try {
      const snapshot = await server.inject({
        method: "GET",
        url: "/projects/project-1/snapshot",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(snapshot.statusCode, 200);
      assert.deepEqual(snapshot.json().projection, { activeRuns: 1 });
      assert.equal(snapshot.json().cursor.includes("project-1"), false);

      const stream = await server.inject({
        method: "GET",
        url: "/projects/project-1/events",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(stream.statusCode, 200);
      assert.match(stream.headers["content-type"], /^text\/event-stream/);
      assert.equal(stream.headers["cache-control"], "no-store");
      assert.equal(stream.headers["x-accel-buffering"], "no");
      assert.match(stream.body, /event: committed/);
      assert.match(stream.body, /"id":"event-1"/);
      assert.match(stream.body, /event: stream_closed/);
      assert.match(stream.body, /authorization_revoked/);
      assert.equal(stream.body.includes(TOKEN), false);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("UI-120: cockpit invalidations retain opaque cursors without shipping event bodies", async () => {
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-local", subjectId: "user-local" }),
      requestIds: new SequentialIds("request"), correlationIds: new SequentialIds("correlation"),
      /** Attach snapshot and feed routes to this case's real or synthetic session ports. */
      registerRoutes(instance) {
        registerRealtimeRoutes(instance, { snapshots: { /** Reject unused snapshot reads in the cockpit-invalidation case. */
        async read() { throw new Error("unused"); } }, sessions: {
          /** Yield one content-bearing event so cockpit projection can prove it removes the body. */
          async *stream() {
            yield { event: "committed", id: "opaque-1", data: { ...event(1), aggregate: { type: "memory_record" }, payload: { body: "private event body" } } };
          },
        } });
      },
    });
    try {
      const response = await server.inject({ method: "GET", url: "/projects/project-1/events?view=cockpit-v1", headers: { "x-orchestra-session": TOKEN } });
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /event: cockpit_invalidated/);
      assert.match(response.body, /id: opaque-1/);
      assert.match(response.body, /"views":\["memory"\]/);
      assert.doesNotMatch(response.body, /private event body|event-1/);
    } finally { await server.close(); }
  });

  await assertContractCase("NFR-SEC-001: realtime endpoints authenticate before reading state", async () => {
    let stateReads = 0;
    const options = {
      sessions: {
        /** Count feed access that anonymous requests must never trigger. */
        async *stream() {
          stateReads += 1;
        },
      },
      snapshots: {

        /** Count snapshot access that anonymous requests must never trigger. */
        async read() {
          stateReads += 1;
        },
      },
    };
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: new SequentialIds("request"),
      correlationIds: new SequentialIds("correlation"),

      /** Attach snapshot and feed routes to this case's real or synthetic session ports. */
      registerRoutes(instance) {
        registerRealtimeRoutes(instance, options);
      },
    });
    try {
      for (const url of [
        "/projects/project-1/events",
        "/projects/project-1/snapshot",
        "/runs/run-1/events",
        "/runs/run-1/snapshot",
      ]) {
        const response = await server.inject({ method: "GET", url });
        assert.equal(response.statusCode, 401);
      }
      assert.equal(stateReads, 0);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: malformed realtime cursors are rejected before the socket is hijacked", async () => {
    let stateReads = 0;
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: new SequentialIds("request"),
      correlationIds: new SequentialIds("correlation"),

      /** Attach snapshot and feed routes to this case's real or synthetic session ports. */
      registerRoutes(instance) {
        registerRealtimeRoutes(instance, {
          sessions: {
            /** Count stream opening that invalid cursor syntax must prevent. */
            async *stream() {
              stateReads += 1;
            },
          },
          snapshots: { /** Reject unused snapshot reads in the malformed-cursor case. */
          async read() { throw new Error("not used"); } },
        });
      },
    });
    try {
      const headers = { "x-orchestra-session": TOKEN };
      for (const url of [
        "/projects/project-1/events?after=",
        "/projects/project-1/events?after=a&after=b",
      ]) {
        const response = await server.inject({ method: "GET", url, headers });
        assert.equal(response.statusCode, 400);
        assert.equal(response.json().code, "INVALID_REQUEST");
      }
      assert.equal(stateReads, 0);
    } finally {
      await server.close();
    }
  });
}
