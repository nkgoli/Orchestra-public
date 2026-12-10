/** Human diagram route contracts (ADR-315): read a diagram to draw it and remove one at the revision seen, with stable rejection codes. */

import assert from "node:assert/strict";
import { buildHttpServer, createLocalSessionAuthenticator, registerProjectDiagramRoutes } from "../../../dist/transport/index.js";
import { ProjectDiagramError } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify that the renderer reads diagrams and removes one only through exact, revision-fenced commands. */
export async function verifyContract() {
  const TOKEN = "project-diagram-route-token-with-thirty-two-bytes";
  const headers = { "x-orchestra-session": TOKEN };
  const view = { name: "bug-report", revision: 2, kind: "flowchart", title: "Bug report flow", nodes: [{ id: "a", label: "A" }], edges: [],
    savedAt: "2026-09-29T10:00:00.000Z", savedBy: "agent" };

  /** A session-authenticated server whose ports record queries and commands or fail on script. */
  async function fixture(failure) {
    const reads = [];
    const removals = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-diagram-1" },
      correlationIds: { nextId: () => "correlation-diagram-1" },
      registerRoutes(instance) {
        registerProjectDiagramRoutes(instance, {
          async read(query) { if (failure) throw new ProjectDiagramError(failure); reads.push(query); return query.name === "bug-report" ? view : undefined; },
          async remove(command) { if (failure) throw new ProjectDiagramError(failure); removals.push(command); return { revision: command.expectedRevision + 1 }; },
        });
      },
    });
    return { server, reads, removals };
  }

  await assertContractCase("UI-172/UI-157: the human reads a diagram at its latest or an earlier revision, and removes one at the revision seen", async () => {
    const context = await fixture();
    try {
      const latest = await context.server.inject({ method: "GET", url: "/projects/project-1/diagrams/bug-report", headers });
      assert.equal(latest.statusCode, 200);
      assert.deepEqual(latest.json(), { diagram: view });
      assert.equal(latest.headers["cache-control"], "no-store");
      await context.server.inject({ method: "GET", url: "/projects/project-1/diagrams/bug-report?revision=1", headers });
      assert.deepEqual(context.reads, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "bug-report" },
        { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "bug-report", revision: 1 }]);
      const missing = await context.server.inject({ method: "GET", url: "/projects/project-1/diagrams/nothing", headers });
      // A missing resource answers with the server's uniform not-found envelope.
      assert.deepEqual([missing.statusCode, missing.json().code], [404, "RESOURCE_NOT_FOUND"]);
      const removed = await context.server.inject({ method: "POST", url: "/projects/project-1/diagrams/bug-report/remove", headers,
        payload: { expectedRevision: 2, idempotencyKey: "remove-1" } });
      assert.deepEqual([removed.statusCode, removed.json()], [202, { accepted: true, revision: 3 }]);
      assert.deepEqual(context.removals, [{ tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", name: "bug-report",
        expectedRevision: 2, idempotencyKey: "remove-1" }]);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-172/NFR-SEC-001: malformed requests, unauthenticated calls and typed rejections keep their meaning", async () => {
    const context = await fixture();
    try {
      for (const url of ["/projects/project-1/diagrams/Bad-Name", "/projects/project-1/diagrams/bug-report?revision=0",
        "/projects/project-1/diagrams/bug-report?revision=one", "/projects/project-1/diagrams/bug-report?view=raw"]) {
        assert.equal((await context.server.inject({ method: "GET", url, headers })).statusCode, 400, url);
      }
      for (const payload of [{}, { expectedRevision: 0, idempotencyKey: "remove-1" }, { expectedRevision: 2 },
        { expectedRevision: 2, idempotencyKey: "remove-1", force: true }]) {
        const response = await context.server.inject({ method: "POST", url: "/projects/project-1/diagrams/bug-report/remove", headers, payload });
        assert.equal(response.statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await context.server.inject({ method: "GET", url: "/projects/project-1/diagrams/bug-report" })).statusCode, 401);
      assert.deepEqual([context.reads, context.removals], [[], []]);
    } finally {
      await context.server.close();
    }
    for (const [code, status] of [["DIAGRAM_REVISION_CONFLICT", 409], ["DIAGRAM_NOT_FOUND", 404], ["DIAGRAM_NAME_INVALID", 400]]) {
      const failing = await fixture(code);
      try {
        const response = await failing.server.inject({ method: "POST", url: "/projects/project-1/diagrams/bug-report/remove", headers,
          payload: { expectedRevision: 2, idempotencyKey: "remove-1" } });
        assert.deepEqual([response.statusCode, response.json().code], [status, status === 404 ? "RESOURCE_NOT_FOUND" : code]);
      } finally {
        await failing.server.close();
      }
    }
  });
}
