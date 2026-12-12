/** ADR-379 route contracts: only the local human session reads the quick status, with at most one bounded question. */

import assert from "node:assert/strict";
import { buildHttpServer, registerStatusAnswerRoutes } from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify the human-only read and its refusals. */
export async function verifyContract() {
  await assertContractCase("P10AGENTFIRST-02/ADR-379/NFR-SEC-001: only the local human reads the quick status; malformed reads are refused", async () => {
    const calls = [];
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return ["session", "agent", "read"].includes(request.localSessionHeader) ? { status: "authenticated", subject: {
          tenantId: "local", subjectId: "local-user", method: request.localSessionHeader === "agent" ? "agentAttempt"
            : request.localSessionHeader === "read" ? "agentRead" : "localSession" } } : { status: "denied" };
      } },
      requestIds: { nextId: () => "request:status" }, correlationIds: { nextId: () => "correlation:status" },
      registerRoutes(instance) {
        registerStatusAnswerRoutes(instance, {
          authorize: (subject, projectId) => subject.tenantId === "local" && subject.subjectId === "local-user" && projectId !== "project:other",
          async intelligence(projectId) {
            calls.push(projectId);
            return { projectId, facts: [], omittedFacts: 0, observedAt: "2026-10-08T12:00:00Z",
              plan: { active: true, limit: 2, running: 0, queued: 0, items: [], omitted: 0, incomplete: false } };
          },
          async statusAnswer(input) {
            calls.push(input);
            return input.projectId === "project:gone" ? undefined
              : { projectId: input.projectId, asOf: "2026-10-08T12:00:00.000Z", headline: "The Agent is idle. No open Tasks.", sections: [] };
          },
        });
      },
    });
    const read = (url, header) => server.inject({ method: "GET", url, headers: header === undefined ? {} : { "x-orchestra-session": header } });
    try {
      assert.equal((await read("/projects/project:one/status-answer")).statusCode, 401);
      for (const header of ["agent", "read"]) {
        assert.equal((await read("/projects/project:one/status-answer", header)).statusCode, 404, "agents never read the human's quick status");
      }
      assert.equal((await read("/projects/project:other/status-answer", "session")).statusCode, 404);
      for (const url of ["/projects/project:one/status-answer?q=a&q=b", "/projects/project:one/status-answer?other=1",
        `/projects/project:one/status-answer?q=${"x".repeat(501)}`, "/projects/bad%20id/status-answer"]) {
        const response = await read(url, "session");
        assert.equal(response.statusCode, 400, url);
        assert.match(response.body, /STATUS_ANSWER_REQUEST_INVALID/u);
      }
      assert.equal((await read("/projects/project:one/intelligence", "agent")).statusCode, 404);
      assert.equal((await read("/projects/project:one/intelligence", "read")).statusCode, 404);
      assert.equal((await read("/projects/project:other/intelligence", "session")).statusCode, 404);
      assert.equal((await read("/projects/project:one/intelligence?scope=all", "session")).statusCode, 400);
      assert.equal(calls.length, 0, "refused reads never reach the project view");

      const view = await read("/projects/project:one/intelligence", "session");
      assert.equal(view.statusCode, 200);
      assert.equal(JSON.parse(view.body).projectId, "project:one");
      assert.deepEqual(calls, ["project:one"]);
      const answered = await read("/projects/project:one/status-answer?q=%20how%20is%20EMB-2%3F%20", "session");
      assert.equal(answered.statusCode, 200, answered.body);
      assert.equal(JSON.parse(answered.body).headline, "The Agent is idle. No open Tasks.");
      assert.deepEqual(calls.at(-1), { tenantId: "local", projectId: "project:one", question: "how is EMB-2?" });
      assert.equal((await read("/projects/project:one/status-answer?q=%20%20", "session")).statusCode, 200);
      assert.deepEqual(calls.at(-1), { tenantId: "local", projectId: "project:one" }, "a blank question is no question");
      assert.equal((await read("/projects/project:gone/status-answer", "session")).statusCode, 404);
    } finally {
      await server.close();
    }
  });
}
