/** Technical-collaboration HTTP contracts using a real service and fake Task authority/event storage. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildHttpServer } from "../../../dist/transport/index.js";
import { registerTaskCollaborationRoutes } from "../../../dist/transport/task-collaboration-routes.js";
import { TaskCollaborationService } from "../../../dist/application/task-collaboration-service.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { FakeTaskCollaborationAuthority } from "../../../../testkit/src/fake-task-collaboration.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Exercise exact participant admission, completion fences, escalation idempotency and lifecycle races. */
export async function verifyContract() {

  /** Create two participants in one collaboration contract and a simulated submission endpoint. */
  async function fixture() {
    const authority = new FakeTaskCollaborationAuthority(); let id = 0;
    const contract = { sessionId: "s1", topic: "API contract", participantAgentIds: ["web", "api"], maxContributionsPerParticipant: 8, maxContributionBytes: 1024, technicalCollaboration: true };
    authority.add("api", contract); authority.add("web", contract);
    const service = new TaskCollaborationService({ events: new FakeEventStore(), now: () => "2026-09-04T00:00:00Z", nextId: () => `event:${++id}`, digest: (s) => createHash("sha256").update(s).digest("hex") });
    const server = await buildHttpServer({ authenticator: { authenticate: async (request) => ({ status: "authenticated", subject: {
      tenantId: "tenant:1", subjectId: request.authorizationHeader?.replace("Bearer ", "") ?? "human", method: request.authorizationHeader ? "agentAttempt" : "localSession",
    } }) }, requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" }, /** Install collaboration admission hooks before a fixture endpoint that moves an owner to VERIFYING. */
    registerRoutes(instance) {
      registerTaskCollaborationRoutes(instance, { collaboration: service, bridge: authority.bridge, tasks: authority.tasks, isActive: async () => authority.active });
      instance.post("/agent/v1/updates", async (request) => {
        authority.packets.get(request.orchestraAuth.subjectId).task.lifecycle = "VERIFYING";
        return { submitted: true };
      });
    } });

    /** Inject a collaboration request as the selected attempt or as a human caller. */
    const send = (agent, operation, payload = {}) => server.inject({ method: "POST", url: `/agent/v1/technical-collaboration/${operation}`, headers: agent ? { authorization: `Bearer ${agent}` } : {}, payload });

    /** Submit the next fixture question from the web owner to the API owner. */
    const ask = (sequence = 1) => send("web", "ask", { toAgentId: "api", sequence, question: "What is the cursor field?", idempotencyKey: `ask:${sequence}` });
    return { server, send, ask, authority };
  }

  await assertContractCase("PM-131: real HTTP admission, exact delivery, completion gate and typed escalation", async (t) => {
    const f = await fixture(); t.after(() => f.server.close());
    assert.equal((await f.send(null, "inbox")).statusCode, 403);
    const asked = await f.ask(); assert.equal(asked.statusCode, 201, asked.body);
    const id = asked.json().id;
    const blocked = await f.server.inject({ method: "POST", url: "/agent/v1/updates", headers: { authorization: "Bearer api" }, payload: { kind: "submission" } });
    assert.equal(blocked.statusCode, 409);
    assert.equal((await f.send("api", "inbox")).json().items[0].id, id);
    assert.equal((await f.send("api", "answer", { id, answer: "nextCursor", idempotencyKey: "answer" })).statusCode, 200);
    assert.equal((await f.send("web", "inbox")).json().pendingCount, 1);
    await f.send("web", "acknowledge", { id, idempotencyKey: "ack" });
    assert.equal((await f.send("web", "inbox")).json().pendingCount, 0);

    const second = (await f.ask(2)).json();
    assert.equal((await f.send("api", "escalate", { id: second.id, reason: "requirements_changed", idempotencyKey: "escalate" })).statusCode, 200);
    assert.match(f.authority.updates[0].update.summary, /^@agent /);
    assert.equal(f.authority.updates[0].update.kind, "question");
    await f.send("api", "escalate", { id: second.id, reason: "requirements_changed", idempotencyKey: "escalate" });
    assert.equal(f.authority.updates.length, 1);
    for (const agent of ["web", "api"]) {
      const premature = await f.server.inject({ method: "POST", url: "/agent/v1/updates", headers: { authorization: `Bearer ${agent}` }, payload: { kind: "submission" } });
      assert.equal(premature.statusCode, 409, "Escalation is not permission to complete before a Lead decision");
    }
  });

  await assertContractCase("PM-131: completion query strings cannot bypass the gate and admission races fail closed", async (t) => {
    const f = await fixture(); t.after(() => f.server.close());
    await f.ask();
    const denied = await f.server.inject({ method: "POST", url: "/agent/v1/updates?trace=test", headers: { authorization: "Bearer api" }, payload: { kind: "submission" } });
    assert.equal(denied.statusCode, 409);

    const id = (await f.send("api", "inbox")).json().items[0].id;
    await f.send("api", "answer", { id, answer: "nextCursor", idempotencyKey: "answer" });
    await f.send("web", "acknowledge", { id, idempotencyKey: "ack" });
    const [submitted, raced] = await Promise.all([
      f.server.inject({ method: "POST", url: "/agent/v1/updates", headers: { authorization: "Bearer api" }, payload: { kind: "submission" } }),
      f.ask(2),
    ]);
    assert.ok((submitted.statusCode === 200 && raced.statusCode === 409) ||
      (submitted.statusCode === 409 && raced.statusCode === 201));
    assert.notEqual(submitted.statusCode === 200 && raced.statusCode === 201, true);
  });

  await assertContractCase("PM-131: paused, closed, stale, unauthorized and command-injection routes fail closed", async (t) => {
    const f = await fixture(); t.after(() => f.server.close());
    f.authority.active = false; assert.equal((await f.ask()).statusCode, 409);
    f.authority.active = true;
    const api = f.authority.packets.get("api");
    api.task.lifecycle = "CLOSED"; assert.equal((await f.ask()).statusCode, 409);
    api.task.lifecycle = "IN_PROGRESS";
    api.task.scope.projectId = "other"; assert.equal((await f.ask()).statusCode, 409);
    api.task.scope.projectId = "project:1";
    api.task.executionContract.deliberation.topic = "other contract";
    assert.equal((await f.ask()).statusCode, 409);
    api.task.executionContract.deliberation.topic = "API contract";
    assert.equal((await f.send("web", "ask", { toAgentId: "api", sequence: 1, question: "Hello", idempotencyKey: "q", delegate: true })).statusCode, 409);

    const asked = (await f.ask()).json();
    f.authority.packets.get("web").attemptId = "replacement";
    assert.equal((await f.send("api", "answer", { id: asked.id, answer: "answer", idempotencyKey: "a" })).statusCode, 409);
    assert.equal(f.authority.updates.length, 0); // No hidden Manager routing or runtime fallback.
  });
}
