/** Task checkpoint audit route contracts for human-only access and bounded metadata. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerTaskWorkingSetAuditRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify project visibility, missing-Task handling, limit validation and forwarding of the scoped audit request. */
export async function verifyContract() {
  await assertContractCase("ADR-115: checkpoint audit is human-authorized, scoped, and content-minimized", async () => {
    const reads = [];
    const server = await buildHttpServer({
      authenticator: {

        /** Distinguish the fixture human session from an authenticated agent attempt. */
        async authenticate(request) {
          if (request.localSessionHeader === "human-session") {
            return {
              status: "authenticated",
              subject: {
                tenantId: "tenant:local",
                subjectId: "human:owner",
                method: "localSession",
              },
            };
          }
          if (request.authorizationHeader === "Bearer attempt-token") {
            return {
              status: "authenticated",
              subject: {
                tenantId: "tenant:local",
                subjectId: "agent:attempt",
                method: "agentAttempt",
              },
            };
          }
          return { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:audit" },
      correlationIds: { nextId: () => "correlation:audit" },

      /** Bind audit routes to a human/project authorizer and synthetic checkpoint index. */
      registerRoutes(instance) {
        registerTaskWorkingSetAuditRoutes(instance, {
          authorizer: {
            /** Grant audit access only to the fixture human on the selected project. */
            async authorize({ subjectId, projectId }) {
              return subjectId === "human:owner" && projectId === "project:one";
            },
          },
          checkpoints: {

            /** Record scoped reads and return either one metadata entry or a missing-Task index. */
            async auditIndex(input) {
              reads.push(structuredClone(input));
              if (input.taskId === "task:missing") {
                return {
                  taskId: input.taskId,
                  latestSequence: 0,
                  truncatedBeforeSequence: null,
                  entries: [],
                  rehydrations: [],
                  taskTransitions: [],
                };
              }
              return {
                taskId: input.taskId,
                latestSequence: 1,
                truncatedBeforeSequence: null,
                rehydrations: [],
                taskTransitions: [],
                entries: [{
                  sequence: 1,
                  checkpointId: "checkpoint:1",
                  predecessorCheckpointId: null,
                  checkpointManifestSha256: `sha256:${"a".repeat(64)}`,
                  sourceCoverage: {
                    coveredSourceHash: `sha256:${"b".repeat(64)}`,
                  },
                }],
              };
            },
          },
        });
      },
    });
    try {
      const path =
        "/projects/project:one/tasks/task:one/working-set-audit?limit=25";
      assert.equal((await server.inject({ method: "GET", url: path })).statusCode, 401);
      assert.equal((await server.inject({
        method: "GET",
        url: path,
        headers: { authorization: "Bearer attempt-token" },
      })).statusCode, 404);
      assert.equal((await server.inject({
        method: "GET",
        url: "/projects/project:other/tasks/task:one/working-set-audit",
        headers: { "x-orchestra-session": "human-session" },
      })).statusCode, 404);
      assert.equal((await server.inject({
        method: "GET",
        url: "/projects/project:one/tasks/task:missing/working-set-audit",
        headers: { "x-orchestra-session": "human-session" },
      })).statusCode, 404);

      const accepted = await server.inject({
        method: "GET",
        url: path,
        headers: { "x-orchestra-session": "human-session" },
      });
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.equal(accepted.json().entries[0].checkpointId, "checkpoint:1");
      assert.deepEqual(accepted.json().rehydrations, []);
      assert.deepEqual(accepted.json().taskTransitions, []);
      assert.deepEqual(reads.at(-1), {
        tenantId: "tenant:local",
        projectId: "project:one",
        taskId: "task:one",
        limit: 25,
      });
      assert.equal((await server.inject({
        method: "GET",
        url: "/projects/project:one/tasks/task:one/working-set-audit?limit=1001",
        headers: { "x-orchestra-session": "human-session" },
      })).statusCode, 400);
    } finally {
      await server.close();
    }
  });
}
