/** REQ-1/FR-COST-003: usage dashboard route contracts for human-only, project-scoped reads. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerUsageDashboardRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify project visibility, range validation, authorization and forwarding of the scoped dashboard read. */
export async function verifyContract() {
  await assertContractCase("REQ-1: usage dashboard is human-authorized, project-scoped and range-validated", async () => {
    const reads = [];
    const server = await buildHttpServer({
      authenticator: {

        /** Distinguish the fixture human session from an authenticated agent attempt. */
        async authenticate(request) {
          if (request.localSessionHeader === "human-session") {
            return {
              status: "authenticated",
              subject: { tenantId: "tenant:local", subjectId: "human:owner", method: "localSession" },
            };
          }
          return { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:usage" },
      correlationIds: { nextId: () => "correlation:usage" },

      /** Bind the usage route to a human/project authorizer and a synthetic dashboard reader. */
      registerRoutes(instance) {
        registerUsageDashboardRoutes(instance, {
          authorizer: {
            /** Grant usage access only to the fixture human on the selected project. */
            async authorize({ subjectId, projectId }) {
              return subjectId === "human:owner" && projectId === "project:one";
            },
          },
          dashboard: {

            /** Record scoped reads and return a minimal empty dashboard. */
            async read(input) {
              reads.push(structuredClone(input));
              return {
                version: 1,
                range: input.range,
                generatedAt: "2026-09-20T12:00:00.000Z",
                summary: {
                  requestCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
                  costUsd: null, costProvenance: "unknown",
                  unknownCostRequestCount: 0, estimatedCostRequestCount: 0,
                  providerReportedCostRequestCount: 0, localZeroCostRequestCount: 0,
                },
                trends: [],
                providers: [],
                models: [],
              };
            },
          },
        });
      },
    });
    try {
      const authorized = await server.inject({
        method: "GET",
        url: "/projects/project:one/usage-dashboard?range=7d",
        headers: { "x-orchestra-session": "human-session" },
      });
      assert.equal(authorized.statusCode, 200);
      assert.equal(reads.length, 1);
      assert.deepEqual(reads[0], { tenantId: "tenant:local", projectId: "project:one", range: "7d" });

      const defaultRange = await server.inject({
        method: "GET",
        url: "/projects/project:one/usage-dashboard",
        headers: { "x-orchestra-session": "human-session" },
      });
      assert.equal(defaultRange.statusCode, 200);
      assert.equal(reads[1].range, "24h");

      const invalidRange = await server.inject({
        method: "GET",
        url: "/projects/project:one/usage-dashboard?range=1y",
        headers: { "x-orchestra-session": "human-session" },
      });
      assert.equal(invalidRange.statusCode, 400);

      const otherProject = await server.inject({
        method: "GET",
        url: "/projects/project:two/usage-dashboard",
        headers: { "x-orchestra-session": "human-session" },
      });
      assert.equal(otherProject.statusCode, 404);

      const unauthenticated = await server.inject({
        method: "GET",
        url: "/projects/project:one/usage-dashboard",
      });
      assert.equal(unauthenticated.statusCode, 401);
    } finally {
      await server.close();
    }
  });
}
