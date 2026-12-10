/** Requirement Set review route contracts for authenticated human decisions and exact hashes. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerRequirementReviewRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify decision attribution and version/hash forwarding, with no accepted command after rejected input. */
export async function verifyContract() {
  const TOKEN = "requirement-review-route-token-with-thirty-two-bytes";
  const HASH = "a".repeat(64);
  const headers = { "x-orchestra-session": TOKEN };

  /** Create a session-authenticated server with isolated review command captures. */
  async function fixture() {
    const accepted = [];
    const changes = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-1",
        subjectId: "user:owner",
      }),
      requestIds: { nextId: () => "request-review-1" },
      correlationIds: { nextId: () => "correlation-review-1" },

      /** Bind Requirement Set review to recording decision ports. */
      registerRoutes(instance) {
        registerRequirementReviewRoutes(instance, {

          /** Capture the validated Requirement Set acceptance and its decision hashes. */
          async accept(command) { accepted.push(command); },

          /** Capture the validated change request and authored reason. */
          async requestChanges(command) { changes.push(command); },
        });
      },
    });
    return { server, accepted, changes };
  }

  const url = "/projects/project-1/requirement-sets/requirements-1/versions/version-2";

  await assertContractCase("REQ-103/104: authenticated human review routes preserve exact decision fences", async () => {
    const context = await fixture();
    try {
      /** Capture the validated Requirement Set acceptance and its decision hashes. */
      const accept = await context.server.inject({
        method: "POST",
        url: `${url}/accept`,
        headers,
        payload: {
          expectedVersion: 3,
          semanticDiffHash: HASH,
          impactHash: `sha256:${HASH}`,
          actionHash: HASH,
          idempotencyKey: "decision-1",
        },
      });
      assert.equal(accept.statusCode, 202, accept.body);
      assert.deepEqual(context.accepted, [{
        tenantId: "tenant-1",
        subjectId: "user:owner",
        projectId: "project-1",
        requirementSetId: "requirements-1",
        versionId: "version-2",
        expectedVersion: 3,
        semanticDiffHash: HASH,
        impactHash: `sha256:${HASH}`,
        actionHash: HASH,
        idempotencyKey: "decision-1",
      }]);

      /** Capture the validated change request and authored reason. */
      const requestChanges = await context.server.inject({
        method: "POST",
        url: `${url}/request-changes`,
        headers,
        payload: {
          expectedVersion: 3,
          reason: "Clarify the offline behavior.",
          idempotencyKey: "decision-2",
        },
      });
      assert.equal(requestChanges.statusCode, 202, requestChanges.body);
      assert.equal(context.changes[0]?.reason, "Clarify the offline behavior.");
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("REQ-103/104/NFR-SEC-001: review routes reject unauthenticated or widened commands", async () => {
    const context = await fixture();
    try {
      assert.equal((await context.server.inject({
        method: "POST",
        url: `${url}/accept`,
        payload: {
          expectedVersion: 3,
          semanticDiffHash: HASH,
          impactHash: HASH,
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
          semanticDiffHash: "not-a-hash",
          impactHash: HASH,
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
