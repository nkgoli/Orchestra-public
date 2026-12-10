/** ADR-343 route contracts: only the local human session undoes a request, with a matching replay key and a strict body. */

import assert from "node:assert/strict";
import { buildHttpServer, registerRequestUndoRoutes } from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify the human-only undo command and its typed refusals. */
export async function verifyContract() {
  await assertContractCase("P10UNDO-01/ADR-343/NFR-SEC-001: only the local human undoes a request; agents and malformed commands are refused", async () => {
    const calls = [];
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return ["session", "agent", "read"].includes(request.localSessionHeader) ? { status: "authenticated", subject: {
          tenantId: "local", subjectId: "local-user", method: request.localSessionHeader === "agent" ? "agentAttempt"
            : request.localSessionHeader === "read" ? "agentRead" : "localSession" } } : { status: "denied" };
      } },
      requestIds: { nextId: () => "request:undo" }, correlationIds: { nextId: () => "correlation:undo" },
      registerRoutes(instance) {
        registerRequestUndoRoutes(instance, {
          authorize: (subject, projectId) => subject.tenantId === "local" && subject.subjectId === "local-user" && projectId === "project:one",
          async undo(input) {
            calls.push(input);
            if (input.requestId === "request:busy") {
              throw Object.assign(new Error("REQUEST_UNDO_TASKS_ACTIVE"), { statusCode: 409, orchestraReasonCode: "REQUEST_UNDO_TASKS_ACTIVE" });
            }
            return input.requestId === "request:blocked" ? { status: "blocked", reasonCode: "PROJECT_GIT_UNDO_CONFLICT" }
              : { status: "undone", commitSha: "e".repeat(40) };
          },
        });
      },
    });
    const url = "/projects/project:one/requests/request:one/undo";
    const send = (headers, payload = { idempotencyKey: "undo:one" }, target = url) => server.inject({ method: "POST", url: target,
      headers: { "idempotency-key": "undo:one", ...headers }, payload });
    try {
      assert.equal((await send({})).statusCode, 401);
      for (const header of ["agent", "read"]) {
        assert.equal((await send({ "x-orchestra-session": header })).statusCode, 404, "agent credentials never undo the human's work");
      }
      assert.equal((await send({ "x-orchestra-session": "session" }, undefined, url.replace("project:one", "project:other"))).statusCode, 404);
      for (const [payload, headers] of [[{}, {}], [{ idempotencyKey: "other" }, {}], [{ idempotencyKey: "undo:one", force: true }, {}],
        [{ idempotencyKey: "bad key!" }, { "idempotency-key": "bad key!" }], [[], {}]]) {
        const response = await send({ "x-orchestra-session": "session", ...headers }, payload);
        assert.equal(response.statusCode, 400, JSON.stringify(payload));
        assert.match(response.body, /REQUEST_UNDO_REQUEST_INVALID/u);
      }
      assert.equal((await send({ "x-orchestra-session": "session" }, undefined, "/projects/project:one/requests/bad%20id/undo")).statusCode, 400);
      assert.equal(calls.length, 0, "refused commands never reach the undo");

      const undone = await send({ "x-orchestra-session": "session" });
      assert.equal(undone.statusCode, 200, undone.body);
      assert.deepEqual(JSON.parse(undone.body), { requestId: "request:one", status: "undone", commitSha: "e".repeat(40) });
      assert.deepEqual(calls[0], { projectId: "project:one", requestId: "request:one", idempotencyKey: "undo:one" });
      const blocked = await send({ "x-orchestra-session": "session" }, undefined, url.replace("request:one", "request:blocked"));
      assert.deepEqual(JSON.parse(blocked.body), { requestId: "request:blocked", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_CONFLICT" });
      const busy = await send({ "x-orchestra-session": "session" }, undefined, url.replace("request:one", "request:busy"));
      assert.equal(busy.statusCode, 409);
      assert.match(busy.body, /REQUEST_UNDO_TASKS_ACTIVE/u);
    } finally {
      await server.close();
    }
  });
}
