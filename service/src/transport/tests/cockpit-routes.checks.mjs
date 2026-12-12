/** Cockpit read and command-ingress route contracts with recording projection, history and command ports. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerCockpitRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify session-derived authority, bounded view selection, exact typed commands and rejection before dispatch. */
export async function verifyContract() {
  const TOKEN = "cockpit-test-token-with-thirty-two-bytes";

  /** Generate deterministic request and correlation identifiers for response assertions. */
  class SequentialIds {
    next = 1;

    /** Return the next fixture identifier. */
    nextId() {
      return `id-${this.next++}`;
    }
  }

  /** Create an authenticated cockpit server and independent captures for projection, history and command calls. */
  async function fixture(feedCursor, extra = {}) {
    const reads = [];
    const dispatches = [];
    const historyReads = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: new SequentialIds(),
      correlationIds: new SequentialIds(),

      /** Bind cockpit routes to the recording ports used by this fixture. */
      registerRoutes(instance) {
        registerCockpitRoutes(instance, {
          projections: {

            /** Record a scoped cockpit projection read and return a minimal project scope. */
            async read(request) {
              reads.push(request);
              return {
                version: 7,
                ...(feedCursor === undefined ? {} : { feedCursor }),
                projection: {
                  ...extra,
                  scope: {
                    projectId: request.projectId ?? "project-1",
                    authorizationGeneration: "auth-7",
                  },
                },
              };
            },
          },
          commands: {

            /** Capture the server-attributed typed command and return a synthetic command coordinate. */
            async dispatch(request) {
              dispatches.push(request);
              return { commandId: `command-${dispatches.length}` };
            },
          },
          history: {

            /** Record a bounded channel-history read and return one synthetic message coordinate. */
            async read(request) {
              historyReads.push(request);
              return {
                messages: [{
                  kind: "message",
                  eventId: "channel-message:message-1",
                  channelId: request.channelId,
                }],
                history: { hasEarlier: false },
              };
            },
          },
        });
      },
    });
    return { server, reads, dispatches, historyReads };
  }

  await assertContractCase("P10-06/UI-120: chat history paging is authenticated and server-scoped", async () => {
    const context = await fixture();
    try {
      const denied = await context.server.inject({
        method: "GET",
        url: "/client/cockpit/history?projectId=project-1&channelId=channel-1&before=message-2&limit=200",
      });
      assert.equal(denied.statusCode, 401);

      const response = await context.server.inject({
        method: "GET",
        url: "/client/cockpit/history?projectId=project-1&channelId=channel-1&before=message-2&limit=200",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().history.hasEarlier, false);
      assert.deepEqual(context.historyReads, [{
        tenantId: "tenant-local",
        subjectId: "user-local",
        projectId: "project-1",
        channelId: "channel-1",
        before: "message-2",
        limit: 200,
      }]);

      const oversized = await context.server.inject({
        method: "GET",
        url: "/client/cockpit/history?projectId=project-1&channelId=channel-1&before=message-2&limit=201",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(oversized.statusCode, 400);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-120/NFR-PERF-001: reuse only unchanged sections of the freshly authorized project", async () => {
    const data = { committed: [{ body: "example".repeat(500) }], workHierarchy: { content: "w".repeat(2100) } };
    const context = await fixture("snapshot", data);
    try {
      const load = async (id, tags = []) => context.server.inject({
        method: "GET", url: "/client/cockpit?projectId=" + id,
        headers: { "x-orchestra-session": TOKEN, "x-orchestra-cockpit-sections": tags.join(",") },
      });
      const original = await load("p1");
      const tags = Object.values(original.json().sectionTags);
      assert.equal(tags.length, 2);
      const same = await load("p1", tags);
      assert.ok(same.body.length < original.body.length / 5);
      assert.equal(same.json().feedCursor, "snapshot");
      assert.equal(same.json().projection.scope.projectId, "p1");
      data.workHierarchy.content += "changed";
      const updated = (await load("p1", tags)).json();
      assert.equal(updated.projection.committed, undefined);
      assert.deepEqual(updated.projection.workHierarchy, data.workHierarchy);
      assert.deepEqual((await load("p2", tags)).json().projection.committed, data.committed);
      assert.equal(context.reads.length, 4);
    } finally { await context.server.close(); }
  });

  await assertContractCase("UI-101/ADR-023: cockpit projection is authenticated and actor scope is server-derived", async () => {
    const context = await fixture();
    try {
      const denied = await context.server.inject({
        method: "GET",
        url: "/client/cockpit?projectId=project-2",
      });
      assert.equal(denied.statusCode, 401);
      assert.equal(context.reads.length, 0);

      const response = await context.server.inject({
        method: "GET",
        url: "/client/cockpit?projectId=project-2",
        headers: { "x-orchestra-session": TOKEN },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.json().version, 7);
      assert.equal(response.json().projection.scope.projectId, "project-2");
      assert.deepEqual(context.reads, [
        {
          tenantId: "tenant-local",
          subjectId: "user-local",
          projectId: "project-2",
        },
      ]);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("ADR-301/UI-121/NFR-PERF-001: authenticated cockpit reads carry a bounded optional feed cursor", async () => {
    for (const cursor of [undefined, "signed-snapshot-cursor", "", "x".repeat(8193), "invalid\nvalue", 17]) {
      const context = await fixture(cursor);
      try {
        const denied = await context.server.inject({ method: "GET", url: "/client/cockpit?projectId=project-2" });
        assert.equal(denied.statusCode, 401);
        assert.equal(context.reads.length, 0);
        const response = await context.server.inject({ method: "GET", url: "/client/cockpit?projectId=project-2&views=",
          headers: { "x-orchestra-session": TOKEN } });
        const valid = cursor === undefined || cursor === "signed-snapshot-cursor";
        assert.equal(response.statusCode, valid ? 200 : 500);
        if (valid) assert.equal(response.json().feedCursor, cursor);
      } finally { await context.server.close(); }
    }
  });

  await assertContractCase("UI-106: cockpit details are explicitly selected and invalid view names never reach the reader", async () => {
    const context = await fixture();
    try {
      for (const [query, expected] of [["", []], ["memory,output", ["memory", "output"]]]) {
        const response = await context.server.inject({ method: "GET", url: `/client/cockpit?projectId=project-2&views=${query}`,
          headers: { "x-orchestra-session": TOKEN } });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(context.reads.at(-1).views, expected);
        assert.equal(context.reads.at(-1).historyViews, undefined, "legacy clients keep their existing histories");
      }
      for (const [history, expected] of [["", []], ["workHistory", ["workHistory"]], ["workHistory,agentHistory", ["agentHistory", "workHistory"]]]) {
        const response = await context.server.inject({ method: "GET", url: `/client/cockpit?projectId=project-2&views=&history=${history}`,
          headers: { "x-orchestra-session": TOKEN } });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(context.reads.at(-1).historyViews, expected);
      }
      for (const query of ["views=private", "views=memory,memory", "views=memory&views=output", "views=workHistory",
        "history=memory", "history=agentHistory,agentHistory", "history=workHistory&history=agentHistory"]) {
        const response = await context.server.inject({ method: "GET", url: `/client/cockpit?${query}`,
          headers: { "x-orchestra-session": TOKEN } });
        assert.equal(response.statusCode, 400);
      }
      assert.equal(context.reads.length, 5);
    } finally { await context.server.close(); }
  });

  await assertContractCase("UI-124/125/141: closed command ingress dispatches exact typed intent with server authority", async () => {
    const context = await fixture();
    try {
      const commands = [
        {
          kind: "approvalDecision",
          approvalId: "approval-1",
          expectedVersion: 4,
          decision: "approve",
          actionHash: `sha256:${"a".repeat(64)}`,
          reasonRef: { type: "decision_note", id: "note-1", version: 1 },
          idempotencyKey: "idempotency-approval-1",
        },
        {
          kind: "attentionDecision",
          attentionId: "attention-1",
          expectedGeneration: 2,
          projectId: "project-2",
          authorizationGeneration: "auth-2",
          decision: "reject",
          idempotencyKey: "idempotency-attention-1",
        },
        {
          kind: "intervention",
          verb: "pause",
          targetId: "run-1",
          expectedVersion: 9,
          idempotencyKey: "idempotency-0001",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "promotion",
          sourceEventId: "event-1",
          sourceMessageId: "message-1",
          promotionKind: "evidence",
          idempotencyKey: "idempotency-promotion-1",
        },
        {
          kind: "memoryPreview",
          recordId: "memory-1",
          expectedVersion: 3,
          verb: "tombstone",
          idempotencyKey: "idempotency-preview-1",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "memoryCuration",
          recordId: "memory-1",
          expectedVersion: 3,
          verb: "tombstone",
          actionHash: "action-hash-1",
          eventPosition: "42",
          policyVersion: "policy-1",
          idempotencyKey: "idempotency-curation-1",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "canvasAction",
          actionId: "openWorkItem",
          targetId: "work-item-1",
          expectedVersion: 3,
          sourceCoordinate: "work-item:work-item-1@3",
          canvasPayloadHash: `sha256:${"a".repeat(64)}`,
          idempotencyKey: "idempotency-canvas-1",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
      ];
      for (const command of commands) {
        const response = await context.server.inject({
          method: "POST",
          url: "/client/cockpit/commands",
          headers: { "x-orchestra-session": TOKEN },
          payload: command,
        });
        assert.equal(response.statusCode, 202);
        assert.equal(response.json().accepted, true);
      }
      assert.equal(context.dispatches.length, 7);
      /** Capture the server-attributed typed command and return a synthetic command coordinate. */
      for (const dispatch of context.dispatches) {
        assert.equal(dispatch.tenantId, "tenant-local");
        assert.equal(dispatch.subjectId, "user-local");
        assert.equal("actorId" in dispatch.command, false);
        assert.equal("tenantId" in dispatch.command, false);
      }
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: unknown fields, unbounded IDs, stale-zero versions, and unknown verbs fail before dispatch", async () => {
    const context = await fixture();
    try {
      const invalid = [
        {
          kind: "approvalDecision",
          approvalId: "approval-1",
          expectedVersion: 4,
          decision: "approve",
          actionHash: `sha256:${"a".repeat(64)}`,
          idempotencyKey: "idempotency-approval-1",
          actorId: "attacker",
        },
        {
          kind: "approvalDecision",
          approvalId: "a".repeat(129),
          expectedVersion: 4,
          decision: "approve",
          actionHash: `sha256:${"a".repeat(64)}`,
          idempotencyKey: "idempotency-approval-1",
        },
        {
          kind: "approvalDecision",
          approvalId: "approval-1",
          expectedVersion: 0,
          decision: "approve",
          actionHash: `sha256:${"a".repeat(64)}`,
          idempotencyKey: "idempotency-approval-1",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "approvalDecision",
          approvalId: "approval-1",
          expectedVersion: 4,
          decision: "deny",
          actionHash: "exact-action-hash",
          reasonRef: "caller-prose-is-not-a-resource-ref",
          idempotencyKey: "idempotency-approval-invalid-ref",
        },
        {
          kind: "intervention",
          verb: "executeShell",
          targetId: "run-1",
          expectedVersion: 9,
          idempotencyKey: "idempotency-0001",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "promotion",
          sourceEventId: "event-1",
          sourceMessageId: "message-1",
          promotionKind: "executeShell",
          idempotencyKey: "idempotency-promotion-1",
        },
        {
          kind: "promotion",
          sourceEventId: "event-1",
          sourceMessageId: "message-1",
          promotionKind: "evidence",
          idempotencyKey: "idempotency-promotion-1",
          projectId: "caller-chosen-project",
          authorizationGeneration: "caller-chosen-generation",
        },
        {
          kind: "memoryCuration",
          recordId: "memory-1",
          expectedVersion: 3,
          verb: "executeShell",
          actionHash: "action-hash-1",
          eventPosition: "42",
          policyVersion: "policy-1",
          idempotencyKey: "idempotency-curation-1",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "canvasAction",
          actionId: "executeShell",
          targetId: "work-item-1",
          expectedVersion: 3,
          sourceCoordinate: "work-item:work-item-1@3",
          canvasPayloadHash: `sha256:${"a".repeat(64)}`,
          idempotencyKey: "idempotency-canvas-1",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
        {
          kind: "canvasAction",
          actionId: "openWorkItem",
          targetId: "work-item-1",
          expectedVersion: 3,
          sourceCoordinate: "work-item:work-item-1@3",
          canvasPayloadHash: "not-a-canvas-digest",
          idempotencyKey: "idempotency-canvas-2",
          projectId: "project-1",
          authorizationGeneration: "auth-1",
        },
      ];
      for (const payload of invalid) {
        const response = await context.server.inject({
          method: "POST",
          url: "/client/cockpit/commands",
          headers: { "x-orchestra-session": TOKEN },
          payload,
        });
        assert.equal(response.statusCode, 400);
      }
      assert.equal(context.dispatches.length, 0);
    } finally {
      await context.server.close();
    }
  });
}
