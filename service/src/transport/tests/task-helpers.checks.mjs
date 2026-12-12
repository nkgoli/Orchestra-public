import assert from "node:assert/strict";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { TaskHelpers, SubagentTurnSlots } from "../../../dist/application/index.js";
import { buildHttpServer, registerTaskHelperRoutes } from "../../../dist/transport/index.js";
import { technicalCollaborationToolResult } from "../../../../integrations/acp/managed-runtime/technical-collaboration.mjs";

const start = { action: "start", key: "risk", questions: ["Check layout", "Check keyboard"] };
const collect = { action: "collect", key: "risk" };
async function fixture(t, analyze, limit = 3) {
  const slots = new SubagentTurnSlots({ limit });
  const helpers = new TaskHelpers(slots, analyze);
  const controller = new AbortController();
  const state = { lifecycle: "IN_PROGRESS", enabled: true };
  const packet = { attemptId: "attempt", agentId: "alice.sub-123", helperBindingDigest: "digest",
    task: { scope: { projectId: "project" }, workItemId: "task" } };
  const server = await buildHttpServer({
    authenticator: { authenticate: async request => ({ status: "authenticated", subject: {
      tenantId: "local", subjectId: "owner", method: request.authorizationHeader ? "agentAttempt" : "localSession",
    } }) },
    requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
    registerRoutes(instance) {
      registerTaskHelperRoutes(instance, {
        helpers, timeoutMs: () => 5000,
        tasks: { validate: async () => state },
        bridge: { captureExecutionSession: () => ({ packet, revoked: controller.signal,
          assertCurrent: () => controller.signal.throwIfAborted() }) },
        active: async () => state.enabled ? { projectRevision: 4 } : undefined,
      });
    },
  });
  t.after(async () => { controller.abort(); slots.close(); await server.close(); });
  const send = (payload, auth = true) => server.inject({ method: "POST", url: "/agent/v1/task/helpers",
    headers: auth ? { authorization: "Bearer owner" } : {}, payload });
  return { send, state, slots, controller };
}


export async function verifyContract() {
  await assertContractCase("owner starts once, keeps working, collects in request order and never starts readers twice", async t => {
    const calls = [];
    const f = await fixture(t, input => new Promise(resolve => calls.push({ input, resolve })));
    await f.slots.run("project", "task", "start", async () => {
      const launch = await f.send(start);
      assert.equal(launch.statusCode, 200, launch.body);
      assert.deepEqual(launch.json(), { status: "started", admitted: 2 });
      assert.equal(f.slots.observe("project").running, 3);
      assert.equal(calls[0].input.ownerId, "alice.sub-123");
      assert.equal(calls[1].input.bindingDigest, "digest");
      assert.deepEqual((await f.send(start)).json(), launch.json());
      assert.equal((await f.send({ ...start, questions: ["Changed"] })).json().status, "refused");
      calls[1].resolve({ answer: "keyboard" });
      calls[0].resolve({ answer: "layout" });
      const results = (await f.send(collect)).json();
      assert.deepEqual(results.results.map(r => r.answer), ["layout", "keyboard"]);
      assert.deepEqual((await f.send(collect)).json(), results);
      assert.equal(calls.length, 2);
      assert.equal(f.slots.observe("project").running, 1);
      f.state.lifecycle = "VERIFYING";
      assert.equal((await f.send(collect)).statusCode, 409);
    });
  });

  await assertContractCase("helper calls reject caller-chosen providers, invalid payloads, inactive project and non-Task sessions", async t => {
    let calls = 0;
    const f = await fixture(t, async () => { calls++; return { answer: "unexpected" }; });
    for (const input of [{ ...start, profile: "other" }, { ...start, questions: ["a", "a"] },
      { ...start, questions: ["a", "b", "c", "d"] }, { ...start, questions: [] }]) {
      assert.equal((await f.send(input)).statusCode, 409);
    }
    assert.equal((await f.send(start, false)).statusCode, 409);
    f.state.enabled = false;
    assert.equal((await f.send(start)).statusCode, 409);
    assert.equal(calls, 0);
  });

  await assertContractCase("helpers never queue behind their own parent or a busy model and abort on revocation", async t => {
    let aborted = 0;
    const f = await fixture(t, ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => {
      aborted++; reject(new Error("closed"));
    })), 2);
    await f.slots.run("project", "task", "start", async () => {
      assert.equal(f.slots.tryHelper("project", "task", "local", async () => {}), undefined);
      assert.equal((await f.send(start)).json().admitted, 1);
      assert.equal(f.slots.tryHelper("project", "task", undefined, async () => {}), undefined);
      assert.deepEqual(f.slots.observe("project").queued, []);
      f.controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(aborted, 1);
      assert.equal(f.slots.observe("project").running, 1);
    }, "local");
  });

  await assertContractCase("pausing a Task cancels its helpers even when the owner bridge stays open", async t => {
    const f = await fixture(t, ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }), 3);
    await f.slots.run("project", "task", "start", async () => {
      assert.equal((await f.send(start)).json().admitted, 2);
      f.slots.pause("project", new Set(["unrelated"]));
      assert.equal(f.slots.observe("project").running, 3);
      f.slots.pause("project", new Set(["task"]));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.controller.signal.aborted, false);
      assert.equal(f.slots.observe("project").running, 1, "the retained owner is unaffected");
      const result = (await f.send(collect)).json();
      assert.deepEqual(result.results.map(item => item.status), ["failed", "failed"]);
    });
    assert.equal(f.slots.observe("project").running, 0);
  });

  await assertContractCase("a refreshed session cannot collect a previous packet's findings, even when the key matches", async () => {
    let current = true;
    const helpers = new TaskHelpers(new SubagentTurnSlots(), async () => ({ answer: "first task" }));
    const controller = new AbortController();
    const request = { projectId: "project", workItemId: "task", ownerId: "owner", attemptId: "one", key: "test",
      bindingDigest: "profile", projectRevision: 1, revoked: controller.signal, collectSignal: controller.signal,
      assertCurrent() { if (!current) throw new Error("STALE"); }, timeoutMs: 5000 };
    await helpers.request({ ...request, start: { questions: ["first"], digest: "one" } });
    assert.equal((await helpers.request(request)).results[0].answer, "first task");
    current = false;
    await assert.rejects(helpers.request({ ...request, workItemId: "other", assertCurrent() {} }), /STALE/u);
    controller.abort();
  });

  await assertContractCase("MCP sends only the helper body and never requests a peer exchange", async () => {
    const result = await technicalCollaborationToolResult("helpers", start, {
      base: "http://127.0.0.1:4321", token: "fixture",
      fetchImpl: async (url, options) => {
        assert.equal(url.pathname, "/agent/v1/task/helpers");
        assert.deepEqual(JSON.parse(options.body), start);
        assert.equal(options.headers.Authorization, "Bearer fixture");
        return Response.json({ status: "started", admitted: 2 });
      },
    });
    assert.equal(JSON.parse(result.content[0].text).admitted, 2);
  });
}
