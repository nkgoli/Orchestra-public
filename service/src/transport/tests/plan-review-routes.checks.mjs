/** Human Plan-review route contracts for decision fences and command validation. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerPlanReviewRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify authenticated acceptance and change requests while rejecting anonymous or widened commands. */
export async function verifyContract() {
  const TOKEN = "plan-review-route-token-with-thirty-two-bytes";
  const HASH = "a".repeat(64);
  const headers = { "x-orchestra-session": TOKEN };

  /** Create a session-authenticated server with independent acceptance and change-request captures. */
  async function fixture() {
    const accepted = [];
    const changes = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-1",
        subjectId: "user:owner",
      }),
      requestIds: { nextId: () => "request-plan-review-1" },
      correlationIds: { nextId: () => "correlation-plan-review-1" },

      /** Bind Plan review to recording decision ports. */
      registerRoutes(instance) {
        registerPlanReviewRoutes(instance, {

          /** Capture the validated Plan acceptance command without settling a real Plan. */
          async accept(command) { accepted.push(command); },

          /** Capture the validated Plan change request and its authored reason. */
          async requestChanges(command) { changes.push(command); },
        });
      },
    });
    return { server, accepted, changes };
  }

  const url = "/projects/project-1/plans/plan-1/versions/version-2";

  await assertContractCase("REQ-105/PM-104: authenticated human Plan review preserves exact fences", async () => {
    const context = await fixture();
    try {
      /** Capture the validated Plan acceptance command without settling a real Plan. */
      const accept = await context.server.inject({
        method: "POST",
        url: `${url}/accept`,
        headers,
        payload: {
          expectedVersion: 3,
          contentHash: HASH,
          actionHash: `sha256:${HASH}`,
          idempotencyKey: "decision-1",
        },
      });
      assert.equal(accept.statusCode, 202, accept.body);
      assert.equal(context.accepted[0]?.versionId, "version-2");
      assert.equal(context.accepted[0]?.contentHash, HASH);

      const change = await context.server.inject({
        method: "POST",
        url: `${url}/request-changes`,
        headers,
        payload: {
          expectedVersion: 3,
          reason: "Make the dependency explicit.",
          idempotencyKey: "decision-2",
        },
      });
      assert.equal(change.statusCode, 202, change.body);
      assert.equal(context.changes[0]?.reason, "Make the dependency explicit.");
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("REQ-105/NFR-SEC-001: Plan review rejects unauthenticated or widened commands", async () => {
    const context = await fixture();
    try {
      assert.equal((await context.server.inject({
        method: "POST",
        url: `${url}/accept`,
        payload: {
          expectedVersion: 3,
          contentHash: HASH,
          actionHash: HASH,
          idempotencyKey: "decision-1",
        },
      })).statusCode, 401);
      assert.equal((await context.server.inject({
        method: "POST",
        url: `${url}/accept`,
        headers,
        payload: {
          expectedVersion: 3,
          contentHash: HASH,
          actionHash: HASH,
          idempotencyKey: "decision-1",
          managerMayAccept: true,
        },
      })).statusCode, 400);
      assert.equal(context.accepted.length, 0);
    } finally {
      await context.server.close();
    }
  });
}
