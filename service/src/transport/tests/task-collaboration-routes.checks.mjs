/** Technical-collaboration HTTP contracts using a real service and fake Task authority/event storage. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildHttpServer } from "../../../dist/transport/index.js";
import { registerTaskCollaborationRoutes } from "../../../dist/transport/task-collaboration-routes.js";
import { AgentBridgeService } from "../../../dist/application/agent-bridge-service.js";
import { TaskCollaborationService } from "../../../dist/application/task-collaboration-service.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { FakeTaskCollaborationAuthority } from "../../../../testkit/src/fake-task-collaboration.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Exercise exact participant admission, completion fences, escalation idempotency and lifecycle races. */
export async function verifyContract() {

  /** Create two participants in one collaboration contract and a simulated submission endpoint. */
  async function fixture(bridge) {
    const authority = new FakeTaskCollaborationAuthority(); let id = 0;
    const contract = { sessionId: "s1", topic: "API contract", participantAgentIds: ["web", "api"], maxContributionsPerParticipant: 8, maxContributionBytes: 1024, technicalCollaboration: true };
    authority.add("api", contract); authority.add("web", contract);
    const service = new TaskCollaborationService({ events: new FakeEventStore(), now: () => "2026-09-04T00:00:00Z", nextId: () => `event:${++id}`, digest: (s) => createHash("sha256").update(s).digest("hex") });
    const server = await buildHttpServer({ authenticator: { authenticate: async (request) => ({ status: "authenticated", subject: {
      tenantId: "tenant:1", subjectId: request.authorizationHeader?.replace("Bearer ", "") ?? "human", method: request.authorizationHeader ? "agentAttempt" : "localSession",
    } }) }, requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" }, /** Install collaboration admission hooks before a fixture endpoint that moves an owner to VERIFYING. */
    registerRoutes(instance) {
      registerTaskCollaborationRoutes(instance, { collaboration: service, bridge: bridge ?? authority.bridge, tasks: authority.tasks, isActive: async () => authority.active });
      instance.get("/agent/v1/task/ping", async () => ({ ok: true }));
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

  await assertContractCase("A shared feature has private messages and versioned work claims scoped to current Task attempts", async t => {
    const notices = [];
    const bridge = new AgentBridgeService({ tenantId: "tenant:1",
      contextReceipts: { prepare: async () => ({ receiptId: "context", receiptHash: "a".repeat(64) }) },
      capabilities: { issue: () => ({ bearerToken: "fixture", tokenDigest: "digest" }), matches: () => false },
      updates: { append: async () => assert.fail("board commands cannot submit Jira work") } });
    const f = await fixture(bridge); t.after(() => f.server.close());
    const group = "feature-" + "a".repeat(32);
    const start = async (id, owned, root = "checkout", options = {}) => {
      const packet = f.authority.add(id);
      packet.agentId = "same-profile";
      packet.task.constraints = [];
      packet.task.workItemKey = id;
      packet.task.executionContract = { action: "work", artifactPolicy: "workspaceChanges", git: {
        operation: "work", repositoryId: "repo", repositoryGeneration: 1, sharedCheckout: group, ownedPaths: [owned], ...options } };
      return (await bridge.provision(packet, { workspaceRoot: root, notifyFeatureBoard: async value => {
        notices.push({ id, value }); throw new Error("native steering unavailable");
      } })).subjectId;
    };
    const ui = await start("ui", "src/ui/"), api = await start("server", "src/server/"), qa = await start("qa", "tests/");
    await start("isolated", "lib/", "another-checkout");
    await start("unrelated", "lib/", "checkout", { sharedCheckout: "feature-" + "b".repeat(32) });
    await start("other-generation", "lib/", "checkout", { repositoryGeneration: 2 });
    await start("publishing", "lib/", "checkout", { targetRef: "refs/heads/main" });
    const send = (agent, action, payload = {}) => f.server.inject({ method: "POST", url: "/agent/v1/task/board",
      headers: agent ? { authorization: "Bearer " + agent } : {}, payload: { action, ...payload } });
    const list = async who => (await send(who, "list")).json();
    assert.equal((await send(null, "list")).statusCode, 409);
    const first = await list(ui);
    assert.deepEqual(first.peers.map(p => p.task), ["ui", "server", "qa"]);
    const peer = first.peers[1].peer, note = { key: "one", peer, text: "Pagination API ready?" };
    assert.equal((await send(ui, "send", note)).json().status, "queued");
    assert.equal((await send(ui, "send", note)).statusCode, 200);
    assert.equal((await send(ui, "send", { ...note, text: "other" })).statusCode, 409);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].id, "server");
    assert.match(notices[0].value, /^[a-f0-9-]{36}$/u);
    assert.equal((await list(qa)).messages.length, 0);
    const ping = await f.server.inject({ method: "GET", url: "/agent/v1/task/ping", headers: { authorization: "Bearer " + api } });
    assert.equal(ping.headers["x-orchestra-board-notice"], notices[0].value, "ordinary replies carry a content-free fallback");
    assert.deepEqual((await list(api)).messages, [{ from: first.self, text: note.text }]);
    assert.equal((await send(ui, "offer", { key: "bad", path: "src/ui/../secret", text: "Invalid" })).statusCode, 409);
    const offered = await send(ui, "offer", { key: "api", path: "src/server/page.ts", text: "Wire pagination" });
    const { id, version } = offered.json().card;
    const claim = { key: "take", id, version };
    assert.equal((await send(qa, "claim", claim)).statusCode, 409);
    assert.equal((await send(api, "claim", claim)).json().card.owner, peer);
    assert.equal((await send(api, "claim", claim)).json().card.version, 2);
    const parent = (await send(ui, "offer", { key: "parent", text: "Server changes", path: "src/server/" })).json().card;
    assert.equal((await send(api, "claim", { key: "take-parent", id: parent.id, version: parent.version })).statusCode, 409);
    assert.equal((await send(ui, "complete", { key: "wrong", id, version: 2, text: "wrong" })).statusCode, 409);
    assert.equal((await send(api, "complete", { key: "done", id, version: 2, text: "Hooked up" })).json().card.result, "Hooked up");
    const check = (await send(ui, "offer", { key: "check", text: "Check empty page" })).json().card;
    const take = { key: "race", id: check.id, version: check.version };
    const raced = await Promise.all([send(api, "claim", take), send(qa, "claim", take)]);
    assert.deepEqual(raced.map(r => r.statusCode).sort(), [200, 409]);
    const owner = raced[0].statusCode === 200 ? api : qa;
    assert.equal((await send(owner, "release", { ...take, key: "drop", version: 2 })).json().card.version, 3);
    assert.equal((await send(api, "claim", { ...take, key: "again", version: 3 })).statusCode, 200);
    await bridge.revoke("attempt:server");
    assert.equal((await list(ui)).cards.find(card => card.id === check.id).owner, undefined, "a departed attempt releases unfinished claims");
    const replacement = await start("new-server", "src/server/");
    assert.equal((await list(replacement)).messages.length, 0);
    assert.equal((await send(ui, "send", { ...note, key: "stale" })).statusCode, 409);
    f.authority.active = false;
    assert.equal((await send(qa, "list")).statusCode, 409);
  });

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
