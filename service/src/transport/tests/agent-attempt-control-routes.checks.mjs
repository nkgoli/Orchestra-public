/** Attempt interruption route contracts with injected authentication and control ports. */

import assert from "node:assert/strict";
import { AgentExecutionControlService, AgentExecutionPausedError } from "../../../dist/application/agent-execution-control.js";
import { FakeEventStore } from "../../../../testkit/src/fake-event-store.mjs";
import { parseAgentExecutionControl, parseAgentExecutionCommand } from "../../../../schemas/wire/agent-execution-control.mjs";
import {
  buildHttpServer,
  registerAgentAttemptControlRoutes,
  registerAgentExecutionControlRoutes,
  registerAgentInputControlRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact attempt identity, project visibility, strict command shape and typed stale-attempt failures. */
export async function verifyContract() {
  await assertContractCase("ADR-383/FR-RUNTIME-008: durable addressed pause, exact resume receipt, stale command and restart", async () => {
    const events = new FakeEventStore(); let sequence = 0;
    const dependencies = { tenantId: "tenant:one", events, now: () => "2026-10-08T12:00:00.000Z", createId: () => `event:${++sequence}`, digest: value => value };
    const control = new AgentExecutionControlService(dependencies);
    const command = { paused: true, expectedVersion: 0, idempotencyKey: "pause:one", actor: { kind: "human", id: "user:one" }, correlationId: "correlation:one" };
    assert.equal((await control.read("project:one", "worker")).paused, false);
    assert.equal((await control.update("project:one", "worker", command)).changed, true);
    assert.equal((await control.update("project:one", "worker", command)).changed, false, "replay does not redispatch resume or interrupt");
    await assert.rejects(control.assertRunning("project:one", "worker.sub-000000000001"), AgentExecutionPausedError);
    await control.assertRunning("project:two", "worker");
    await control.assertRunning("project", "one:worker");
    await control.assertRunning("project:one", "other");
    const restarted = new AgentExecutionControlService(dependencies);
    const snapshot = async () => (await events.readProjectFeed({ tenantId: "tenant:one", projectId: "project:one", limit: 10 })).events;
    const held = await snapshot();
    const paused = restarted.projectedPause("project:one", held);
    assert.equal(paused("worker"), true, "the first project view sees the profile hold before any control read");
    assert.equal(paused("worker.sub-000000000001"), false, "the row distinguishes a profile pause from an individual pause");
    assert.equal(restarted.projectedPause("project:two", held)("worker"), false);
    assert.equal(restarted.projectedPause("project:one", [{ ...held[0], schema: "other" }])("worker"), false);
    assert.equal(restarted.projectedPause("project:one", [{ ...held[0], payload: { agentId: "other", paused: true } }])("other"), false);
    assert.equal(restarted.cachedPaused("project:one", "worker"), false, "display does not change execution authority");
    assert.equal(await restarted.paused("project:one", "worker.sub-000000000001"), true, "restart restores profile hold before admission");
    await assert.rejects(restarted.update("project:one", "worker", { ...command, paused: false, idempotencyKey: "stale:one" }), /AGENT_EXECUTION_CONTROL_CHANGED/);
    await restarted.update("project:one", "worker", { ...command, expectedVersion: 1, paused: false, idempotencyKey: "resume:one", resumeFailures: ["failure:old"], resumeAttempts: [{ taskId: "task:one", attemptId: "attempt:old" }] });
    const again = new AgentExecutionControlService(dependencies);
    assert.equal(paused("worker"), false, "a newer cached Resume wins over the earlier snapshot");
    assert.equal(control.projectedPause("project:one", await snapshot())("worker"), false, "an old cached hold cannot mask a later Resume");
    assert.equal(await again.resumesFailure("project:one", "worker", "failure:old"), true);
    assert.equal(await again.resumesFailure("project:one", "worker", "failure:new"), false, "a newer failure needs a new Resume");
    assert.equal(await again.resumes("project:one", "worker.sub-000000000001", "task:one", "attempt:old"), true);
    assert.equal(await again.resumes("project:one", "worker.sub-000000000001", "task:one", "attempt:new"), false, "a newer attempt is not covered");
    const receipt = service => service.resumeReceipt("project:one", "worker.sub-000000000001", "task:one", "attempt:old");
    const original = await receipt(again);
    assert.ok(original);
    assert.equal(await receipt(restarted), original, "the saved Resume keeps its identity");
    await again.update("project:one", "worker.sub-000000000001", { ...command, idempotencyKey: "pause:child" });
    assert.equal(await receipt(again), undefined, "the child hold supersedes its profile's Resume");
    const cold = new AgentExecutionControlService(dependencies).projectedPause("project:one", (await snapshot()).reverse());
    assert.equal(cold("worker"), false, "the highest sequence wins, independent of arrival order");
    assert.equal(cold("worker.sub-000000000001"), true);
    assert.equal(cold("worker.sub-000000000002"), false);
    assert.equal(await again.paused("project:one", "worker.sub-000000000001"), true);
    assert.equal(await again.paused("project:one", "worker.sub-000000000002"), false, "one subagent hold does not stop its siblings");
    await again.update("project:one", "worker.sub-000000000001", { ...command, expectedVersion: 1, paused: false,
      idempotencyKey: "resume:child", resumeAttempts: [{ taskId: "task:one", attemptId: "attempt:old" }] });
    assert.ok(await receipt(again));
    assert.notEqual(await receipt(again), original, "new Resume of the same stopped attempt has its own identity");
    const delayed = Promise.withResolvers(), captured = Promise.withResolvers();
    const load = events.loadAggregate.bind(events); let delay = true;
    events.loadAggregate = async query => { const result = await load(query); if (delay) { delay = false; captured.resolve(); await delayed.promise; } return result; };
    const staleRead = again.read("project:one", "worker");
    await captured.promise;
    try {
      await again.update("project:one", "worker", { ...command, expectedVersion: 2, idempotencyKey: "pause:new" });
    } finally { delayed.resolve(); }
    assert.equal((await staleRead).paused, true, "a late old read cannot undo a hold already observed by this service");
    assert.throws(() => parseAgentExecutionCommand({ action: "pause", expectedVersion: 0, idempotencyKey: "key", extra: true }));
    assert.throws(() => parseAgentExecutionControl({ agentId: "worker", version: 0, paused: true, state: "running" }));
  });
  await assertContractCase("ADR-383/UI-120/NFR-SEC-001: execution controls require a local human and a versioned exact command", async () => {
    const effects = []; let view = { agentId: "worker", version: 0, paused: false, state: "running" };
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return ["session", "agent", "read"].includes(request.localSessionHeader) ? { status: "authenticated", subject: {
          tenantId: "local", subjectId: "local-user", method: request.localSessionHeader === "agent" ? "agentAttempt" : request.localSessionHeader === "read" ? "agentRead" : "localSession" } } : { status: "denied" };
      } }, requestIds: { nextId: () => "request:pause" }, correlationIds: { nextId: () => "correlation:pause" },
      registerRoutes(instance) { registerAgentExecutionControlRoutes(instance, {
        authorize: async input => input.projectId === "project:one" && input.agentId === "worker",
        read: async () => view,
        async change(input) { effects.push(input); view = { ...view, version: view.version + 1, paused: input.command.action === "pause", state: input.command.action === "pause" ? "pausing" : "running" }; return view; },
      }); },
    });
    const url = "/projects/project:one/agents/worker/execution-control", payload = { action: "pause", expectedVersion: 0, idempotencyKey: "pause:one" };
    try {
      assert.equal((await server.inject({ method: "POST", url, payload })).statusCode, 401);
      for (const header of ["agent", "read"]) for (const method of ["GET", "POST"]) assert.equal((await server.inject({ method, url, headers: { "x-orchestra-session": header }, ...(method === "POST" ? { payload } : {}) })).statusCode, 404);
      assert.equal((await server.inject({ method: "POST", url: url.replace("project:one", "project:other"), headers: { "x-orchestra-session": "session" }, payload })).statusCode, 404);
      assert.equal((await server.inject({ method: "POST", url, headers: { "x-orchestra-session": "session" }, payload: { ...payload, extra: true } })).statusCode, 400);
      assert.equal(effects.length, 0);
      const result = await server.inject({ method: "POST", url, headers: { "x-orchestra-session": "session" }, payload });
      assert.equal(result.statusCode, 202); assert.equal(result.json().state, "pausing");
      assert.equal((await server.inject({ method: "GET", url, headers: { "x-orchestra-session": "session" } })).json().paused, true);
    } finally { await server.close(); }
  });
  await assertContractCase("FR-RUNTIME-003/008 UI-120 NFR-SEC-001: queued-input cancellation preserves human authority and exact delivery version", async () => {
    const calls = [];
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return ["session", "agent", "read"].includes(request.localSessionHeader) ? { status: "authenticated", subject: {
          tenantId: "local", subjectId: "local-user", method: request.localSessionHeader === "agent" ? "agentAttempt" : request.localSessionHeader === "read" ? "agentRead" : "localSession" } } : { status: "denied" };
      } },
      requestIds: { nextId: () => "request:input-cancel" }, correlationIds: { nextId: () => "correlation:input-cancel" },
      registerRoutes(instance) {
        registerAgentInputControlRoutes(instance, {
          authorizer: { async authorize({ tenantId, subjectId, projectId }) { return tenantId === "local" && subjectId === "local-user" && projectId === "project:one"; } },
          async cancel(command) {
            calls.push(command);
            if (command.sourceMessageId === "message:missing") throw Object.assign(new Error("AGENT_INPUT_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "AGENT_INPUT_NOT_FOUND" });
            if (command.expectedVersion !== 3) throw Object.assign(new Error("AGENT_INPUT_VERSION_CONFLICT"), { statusCode: 409, orchestraReasonCode: "AGENT_INPUT_VERSION_CONFLICT" });
            return { agentId: "agent:one", agentAttemptId: "attempt:one", version: 4, state: "cancelled" };
          },
        });
      },
    });
    const url = "/projects/project:one/agent-inputs/message:one/commands";
    const command = { action: "cancel", expectedVersion: 3, idempotencyKey: "cancel:one" };
    try {
      assert.equal((await server.inject({ method: "POST", url, payload: command })).statusCode, 401);
      // The server's agent-route allowlist hides human commands before the handler.
      for (const header of ["agent", "read"]) assert.equal((await server.inject({ method: "POST", url, headers: { "x-orchestra-session": header }, payload: command })).statusCode, 404);
      assert.equal((await server.inject({ method: "POST", url: url.replace("project:one", "project:other"), headers: { "x-orchestra-session": "session" }, payload: command })).statusCode, 404);
      assert.equal(calls.length, 0);
      for (const payload of [null, { ...command, action: "interrupt" }, { ...command, expectedVersion: 0 }, { ...command, expectedVersion: 1.5 },
        { ...command, expectedVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...command, expectedVersion: "3" }, { ...command, extra: true },
        { ...command, idempotencyKey: "../outside" }, { action: "cancel", expectedVersion: 3 }]) {
        assert.equal((await server.inject({ method: "POST", url, headers: { "x-orchestra-session": "session" }, payload })).statusCode, 400);
      }
      assert.equal(calls.length, 0);
      const missing = await server.inject({ method: "POST", url: url.replace("message:one", "message:missing"), headers: { "x-orchestra-session": "session" }, payload: command });
      assert.equal(missing.statusCode, 404); assert.equal(missing.json().code, "RESOURCE_NOT_FOUND");
      const stale = await server.inject({ method: "POST", url, headers: { "x-orchestra-session": "session" }, payload: { ...command, expectedVersion: 2 } });
      assert.equal(stale.statusCode, 409); assert.equal(stale.json().code, "AGENT_INPUT_VERSION_CONFLICT");
      const response = await server.inject({ method: "POST", url, headers: { "x-orchestra-session": "session" }, payload: command });
      assert.equal(response.statusCode, 202, response.body); assert.equal(response.headers["cache-control"], "no-store");
      assert.deepEqual(response.json(), { accepted: true, input: { agentId: "agent:one", agentAttemptId: "attempt:one", version: 4, state: "cancelled" } });
      assert.deepEqual(calls.at(-1), { tenantId: "local", projectId: "project:one", sourceMessageId: "message:one", expectedVersion: 3,
        idempotencyKey: "cancel:one", authority: { tenantId: "local", subjectId: "local-user", method: "localSession" } });
    } finally { await server.close(); }
  });

  /** Build an interrupt request pinned to one attempt and expected control version. */
  function command(agentAttemptId) {
    return {
      action: "interrupt",
      agentAttemptId,
      expectedVersion: 1,
      idempotencyKey: "interrupt:one",
    };
  }
  await assertContractCase("P8-62/UI-120/151: attempt interruption is authenticated, strict, and exact", async () => {
    const commands = [];
    const server = await buildHttpServer({
      authenticator: {

        /** Accept only the fixture local-session header. */
        async authenticate(request) {
          return request.localSessionHeader === "session"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "local",
                  subjectId: "local-user",
                  method: "localSession",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:interrupt" },
      correlationIds: { nextId: () => "correlation:interrupt" },

      /** Bind attempt routes to project visibility and a recording interrupt port. */
      registerRoutes(instance) {
        registerAgentAttemptControlRoutes(instance, {
          authorizer: {
            /** Expose only the project owned by this route fixture. */
            async authorize({ projectId }) {
              return projectId === "project:one";
            },
          },
          controls: {

            /** Return an empty activity snapshot; interruption behavior is supplied separately. */
            observeActiveAttempts() {
              return [];
            },

            /** Capture the exact addressed command and reject attempts other than the live fixture attempt. */
            async interrupt(command) {
              commands.push(command);
              if (command.agentAttemptId !== "attempt:live") {
                throw Object.assign(new Error("AGENT_ATTEMPT_NOT_ACTIVE"), {
                  statusCode: 409,
                  orchestraReasonCode: "AGENT_ATTEMPT_NOT_ACTIVE",
                });
              }
              return {
                agentId: command.agentId,
                agentAttemptId: command.agentAttemptId,
                version: 1,
                state: "interruptRequested",
              };
            },
          },
        });
      },
    });
    try {
      const url = "/projects/project:one/agents/agent:c1/attempt-commands";
      const unauthenticated = await server.inject({
        method: "POST",
        url,
        payload: {},
      });
      assert.equal(unauthenticated.statusCode, 401);

      const hidden = await server.inject({
        method: "POST",
        url: "/projects/project:other/agents/agent:c1/attempt-commands",
        headers: { "x-orchestra-session": "session" },
        payload: command("attempt:live"),
      });
      assert.equal(hidden.statusCode, 404);

      const malformed = await server.inject({
        method: "POST",
        url,
        headers: { "x-orchestra-session": "session" },
        payload: { ...command("attempt:live"), recovery: "reassign" },
      });
      assert.equal(malformed.statusCode, 400);

      const stale = await server.inject({
        method: "POST",
        url,
        headers: { "x-orchestra-session": "session" },
        payload: command("attempt:stale"),
      });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().code, "AGENT_ATTEMPT_NOT_ACTIVE");

      const response = await server.inject({
        method: "POST",
        url,
        headers: { "x-orchestra-session": "session" },
        payload: command("attempt:live"),
      });
      assert.equal(response.statusCode, 202, response.body);
      assert.deepEqual(response.json(), {
        accepted: true,
        control: {
          agentId: "agent:c1",
          agentAttemptId: "attempt:live",
          version: 1,
          state: "interruptRequested",
        },
      });
      assert.deepEqual(commands.at(-1), {
        tenantId: "local",
        projectId: "project:one",
        agentId: "agent:c1",
        agentAttemptId: "attempt:live",
        expectedVersion: 1,
        idempotencyKey: "interrupt:one",
      });
    } finally {
      await server.close();
    }
  });
}
