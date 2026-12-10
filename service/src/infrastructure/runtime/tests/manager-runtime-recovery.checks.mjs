/** Exercise Manager recovery through the leased transport, backend and diagnostic boundary without a provider. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReconnectableAcpRuntimeHostClient } from "../../../../dist/infrastructure/runtime/reconnectable-acp-runtime-host-client.js";
import { AcpAgentBackend } from "../../../../dist/infrastructure/runtime/acp-agent-backend.js";
import { AgentBackendPersistentSessionFactory } from "../../../../dist/infrastructure/runtime/agent-backend-persistent-session.js";
import { executeCodingAgentManagerTurn } from "../../../../dist/infrastructure/runtime/coding-agent-manager-turn.js";
import { executionFailureOf } from "../../../../dist/ports/index.js";
import { ManagerTurnOwner } from "../../../../dist/application/manager-turn-owner.js";
import { FakeAgentTaskEvidenceCollector, agentTaskManifest } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const binding = { tenantId: "local", projectId: "project", taskId: "manager", attemptId: "attempt", workReceiptId: "receipt" };
const now = "2026-09-26T00:00:00.000Z";
const profile = { runtimeKind: "codex-cli", program: "fixture", target: {
  runtimeKind: "codex-cli", configuredModel: "user-configured", configurationDigest: "fixture", packageOrBinaryVersion: "fixture",
} };
const capability = {
  capabilityId: "acp:codex", backendId: "acp-runtime",
  runtime: { family: "externalHarness", runtimeId: "codex", version: "fixture" },
  modelId: null, observedAt: now, contextWindowTokens: null,
  tools: ["workspace"], permissions: ["workspaceRead", "workspaceWrite", "processExecute"], approvalModes: ["never"],
  workspace: { access: "readWrite", isolatedWorktree: true },
  supports: { send: true, cancel: true, resume: false, toolEvents: true, approvals: false, usage: false, artifacts: false },
  readiness: "ready", quality: "experimental",
};

/** Use the public connect path and fake HTTP replies; expose a manual heartbeat with no wall-clock wait. */
async function fixture(t, { heartbeat, request, eventFailure = false, hostExited = false, runtimeStartMs } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-manager-recovery-"));
  let client;
  // Close before removing the files, so a case that misses its deadline still ends observation; a second close shares the first.
  t.after(async () => { try { await client?.close(); } finally { await rm(root, { recursive: true, force: true }); } });
  const cwd = await realpath(root);
  const serviceDirectory = join(cwd, "runtime-service");
  await mkdir(serviceDirectory);
  const descriptorPath = join(serviceDirectory, "connection.json");
  const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: "fixture-instance",
    configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
    binding, baseUrl: "http://127.0.0.1:12345", token: "00000000-0000-4000-8000-000000000001",
    ...(hostExited ? { pid: 12345 } : {}) };
  await writeFile(descriptorPath, JSON.stringify(descriptor));
  const calls = [], diagnostics = [];
  let beat, beats = 0, statusReads = 0, turn, nativeStopped = false;
  const originalInterval = globalThis.setInterval;
  try {
    globalThis.setInterval = callback => {
      beat = callback;
      return originalInterval(callback, 2_147_483_647);
    };
    client = await ReconnectableAcpRuntimeHostClient.connect({ executable: process.execPath, runtimeEntry: join(cwd, "index.js"),
      agent: "codex", cwd, stateDir: cwd,
      environment: runtimeStartMs === undefined ? {} : { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ runtimeStartMs }) },
      workspaceAccess: "readOnly", binding, serviceDirectory,
      isProcessAlive: () => !hostExited,
      async fetchImpl(url, options) {
        if (nativeStopped) throw new TypeError("fixture native host already exited");
        if (url.pathname.endsWith("/attach")) return Response.json({ lease: "fixture-lease", status: { state: "ready", sequence: 0 } });
        assert.equal(options.headers["X-Orchestra-Runtime-Lease"], "fixture-lease");
        if (url.pathname.endsWith("/heartbeat")) return await heartbeat?.(++beats) ?? Response.json({ renewed: true });
        if (hostExited && (url.pathname.endsWith("/events") || url.pathname.endsWith("/status"))) {
          throw new TypeError("fixture endpoint refused", { cause: { code: "ECONNREFUSED" } });
        }
        if (url.pathname.endsWith("/events")) {
          if (eventFailure) throw new TypeError("fixture event connection lost");
          return new Response(new ReadableStream({ start(controller) {
            const payloads = [
              { kind: "turn.event", event: { type: "text_delta", stream: "output", text: "Recovered result.", messageId: "result" } },
              { kind: "turn.result", result: { status: "completed" } },
            ];
            for (const [i, payload] of payloads.entries()) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
              sequence: i + 1, observedAt: now, payload: { ...payload, sessionKey: turn.sessionKey, requestId: turn.requestId },
            })}\n\n`));
            options.signal.addEventListener("abort", () => controller.close(), { once: true });
          } }));
        }
        // ADR-364: a lost event socket keeps observing; only the host's authenticated status proves its failure.
        if (eventFailure && url.pathname.endsWith("/status")) {
          statusReads += 1;
          return Response.json({ schemaVersion: "orchestra.acp-runtime-service.v1", binding, state: "failed", sequence: 0,
            reasonCode: "ACP_RUNTIME_HOST_FAILED" });
        }
        const call = JSON.parse(options.body);
        if (call.method === "shutdown") {
          await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
          return Response.json({ result: {} });
        }
        calls.push(call);
        const override = await request?.(call, calls);
        if (override !== undefined) return override;
        if (call.method === "execution.restore") return Response.json({ result: null });
        if (call.method === "session.start") return Response.json({ result: { sessionKey: call.params.sessionKey, backend: "acpx" } });
        if (call.method === "turn.start" || call.method === "turn.attach") {
          turn = call.params;
          return Response.json({ result: { requestId: turn.requestId, status: "accepted" } });
        }
        return Response.json({ result: {} });
      },
    });
  } finally { globalThis.setInterval = originalInterval; }
  const backend = new AcpAgentBackend({ client, agent: "codex", evidenceCollector: new FakeAgentTaskEvidenceCollector(),
    discovery: { health: async () => ({ backendId: "acp-runtime", status: "ready", checkedAt: now }), capabilities: async () => [capability] },
    clock: { now: () => now }, ids: { nextId: () => "fixture-event" },
  });
  const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open({
    executionBackendId: "acp-runtime", profile, cwd, env: {}, role: "manager", sandbox: "read-only",
    authority: { ...binding, correlationId: "correlation", logicalAgentId: "agent" },
  });
  return { client, backend, calls, diagnostics, beat: () => beat(), beats: () => beats, statusReads: () => statusReads,
    async stopNative() { await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true })); nativeStopped = true; },
    async close() { await session.close(); await client.close(); },
    run: () => executeCodingAgentManagerTurn({ workspace: cwd, projectId: binding.projectId, sourceMessageId: "source",
      manager: { id: "agent", name: "Fixture", role: "Manager" }, consultants: [], trigger: "humanMessage",
      conversation: [], projectContext: {}, preparedMcpOverview: "{}", parentEnvironment: {}, profile, persistentSession: session,
      diagnostics: { record: async record => { diagnostics.push(record); return { diagnosticId: "diagnostic-fixture" }; } },
    }),
  };
}

/** Verify recovery success, bounded read retries, terminal fences and preserved uncertain outcomes. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: an exited native host ends observation with runtime loss instead of model inactivity", { timeout: 3000 }, async t => {
    const f = await fixture(t, { hostExited: true });
    try {
      await assert.rejects(f.run(), error => {
        const failure = executionFailureOf(error);
        assert.match(failure.cause, /ACP_RUNTIME_HOST_EXITED$/u);
        assert.equal(failure.recovery, "reconcile");
        return true;
      });
      assert.equal(f.calls.filter(call => call.method === "turn.start").length, 1);
      assert.ok(f.diagnostics.some(record => /ACP_RUNTIME_HOST_EXITED$/u.test(record.reasonCode ?? "")));
    } finally { await f.stopNative(); await f.close(); }
  });
  await assertContractCase("P10STOPPEDRUNTIMECLOSE-01/FR-RUNTIME-008 NFR-REL-001: a completed retained provider session releases after exact native stop without contacting its dead endpoint", async t => {
    const f = await fixture(t);
    await f.run();
    await f.stopNative();
    const calls = f.calls.length;
    await f.close();
    assert.equal(f.calls.length, calls, "neither backend session.close nor transport shutdown contacts the stopped host");
    await f.close();
    assert.equal(f.calls.length, calls, "repeated release retains the same positive stop proof");
  });
  await assertContractCase("ADR-330/FR-RUNTIME-008: retained transports carry startup limits outside the exact session identity", async t => {
    for (const runtimeStartMs of [15_000, 900_000]) {
      const f = await fixture(t, { runtimeStartMs, request: async call => {
        if (call.params?.preparationReasonCode === undefined) return;
        return Response.json({ error: { code: "CONFIGURATION_INVALID", retryable: false,
          preparationReasonCode: call.params.preparationReasonCode, message: "private-canary" } }, { status: 409 });
      } });
      try {
        const params = { sessionKey: "exact-session", model: "exact-model" };
        await f.client.request("session.start", params);
        const sent = f.calls.find(call => call.method === "session.start");
        assert.equal(sent.startupTimeoutMs, runtimeStartMs);
        assert.deepEqual(sent.params, params);
        await f.client.request("turn.cancel", { sessionKey: "exact-session" });
        assert.equal(f.calls.find(call => call.method === "turn.cancel").startupTimeoutMs, undefined);
        for (const reason of ["ACP_SESSION_PREFERENCES_EFFORT_CONTROL_UNAVAILABLE", "private-canary"]) {
          await assert.rejects(f.client.request("models.list", { preparationReasonCode: reason }), error => {
            assert.equal(error.code, "TRANSPORT_FAILURE");
            assert.equal(error.reasonCode, "CONFIGURATION_INVALID");
            assert.equal(error.preparationReasonCode, reason.startsWith("ACP_SESSION_") ? reason : undefined);
            assert.equal(JSON.stringify(error).includes("private-canary"), false);
            return true;
          });
        }
      } finally { await f.close(); }
    }
  });

  await assertContractCase("P10RETRYFIX-01/FR-RUNTIME-008: a recovered heartbeat permits one Manager execution", async t => {
    const f = await fixture(t, { heartbeat: async count => { if (count === 1) throw new TypeError("private transport canary"); } });
    try {
      await f.beat(); await f.beat();
      await f.run();
      assert.equal(f.beats(), 2);
      assert.equal(f.calls.filter(call => call.method === "turn.start").length, 1);
      assert.deepEqual(f.calls.find(call => call.method === "execution.restore").params, { binding, expectedRequestId: "request:source" });
      assert.equal(f.diagnostics.some(record => record.code === "MANAGER_TURN_PROCESS_FAILED"), false);
    } finally { await f.close(); }
  });
  await assertContractCase("FR-RUNTIME-008/009: one lost recovery reply repeats only the exact read, then attaches to accepted work", async t => {
    const retained = { requestId: "request:source", idempotencyKey: "turn:source", capabilityId: capability.capabilityId, binding,
      receipt: { contextReceiptId: "context", correlationId: "correlation", causationId: "source" },
      manifest: agentTaskManifest({ contextReceiptId: "context", workspace: { ...agentTaskManifest().workspace, attemptId: binding.attemptId } }),
      instruction: "retained instruction", instructionDigest: "sha256:fixture" };
    const f = await fixture(t, { request: async (call, calls) => {
      if (call.method !== "execution.restore") return;
      if (calls.length === 1) throw new TypeError("lost read reply");
      return Response.json({ result: { request: retained } });
    } });
    try {
      const restored = await f.backend.recover(binding, retained.requestId);
      assert.deepEqual(restored.request, retained);
      assert.deepEqual(f.calls.map(call => call.method), ["execution.restore", "execution.restore", "session.start", "turn.attach"]);
      assert.deepEqual(f.calls[0], f.calls[1]);
      assert.equal("text" in f.calls[2].params, false);
    } finally { await f.close(); }
  });
  await assertContractCase("FR-RUNTIME-009: missing retained execution after a retried lookup starts exactly once", async t => {
    const f = await fixture(t, { request: async (call, calls) => {
      if (call.method === "execution.restore" && calls.length === 1) throw new TypeError("read unavailable");
    } });
    try {
      await f.run();
      assert.deepEqual(f.calls.slice(0, 2).map(call => call.method), ["execution.restore", "execution.restore"]);
      assert.deepEqual(f.calls[0], f.calls[1]);
      assert.equal(f.calls.filter(call => call.method === "turn.start").length, 1);
    } finally { await f.close(); }
  });
  await assertContractCase("FR-RUNTIME-008/NFR-SUP-001: exhausted reads keep their cause and cannot authorize uncertain replay", async t => {
    const f = await fixture(t, { request: async () => { throw new TypeError("private transport canary"); } });
    try {
      let failure;
      await assert.rejects(f.run(), error => { failure = executionFailureOf(error); return true; });
      assert.deepEqual(failure, { version: 1, cause: "ACP_RUNTIME_RECONNECT_UNAVAILABLE", stage: "recovery",
        effect: "uncertain", recovery: "reconcile", identity: { taskId: binding.taskId, attemptId: binding.attemptId } });
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls.every(call => call.method === "execution.restore"), true);
      assert.equal(f.diagnostics.find(record => record.code === "MANAGER_TURN_PROCESS_FAILED").reasonCode, failure.cause);
      assert.equal(JSON.stringify(f.diagnostics).includes("private transport canary"), false);
      const turns = [];
      const owner = new ManagerTurnOwner({ tenantId: "local", now: () => now, execute: async turn => { turns.push(turn); },
        attention: { pending: async () => [{ sourceKind: "managerTurnFailure", managerTurnFailure: { sourceMessageId: "source", executionFailure: failure } }],
          pendingManagerTurnFailures: async () => [] } });
      assert.equal(await owner.recover(binding.projectId), 0, "readiness never turns uncertain work into a fresh turn");
      // ADR-373: your Retry continues a wake-up a lost connection stopped, as a new turn from current state
      // and receipts. Its prompt reconciles uncertain commands by their original request IDs; nothing is
      // replayed.
      assert.equal(await owner.recover(binding.projectId, true), 1);
      assert.deepEqual(turns.map(({ sourceMessageId, trigger }) => [sourceMessageId, trigger]), [["source", "reconciliation"]]);
    } finally { await f.close(); }
  });
  await assertContractCase("FR-RUNTIME-008: controller fences and invalid protocol replies never retry", async t => {
    for (const outcome of ["ACP_RUNTIME_CONTROLLER_FENCED", "ACP_RUNTIME_EXECUTION_BINDING_CHANGED", "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", "invalidJson"]) {
      const f = await fixture(t, { request: async () => outcome === "invalidJson" ? new Response("invalid json")
        : Response.json({ error: { code: outcome } }, { status: 409 }) });
      try {
        await assert.rejects(f.backend.recover(binding, "request:source"), error =>
          executionFailureOf(error)?.cause === (outcome === "invalidJson" ? "ACP_RUNTIME_RESPONSE_INVALID" : outcome));
        assert.equal(f.calls.length, 1);
      } finally { await f.close(); }
    }
  });
  await assertContractCase("FR-RUNTIME-008: healthy heartbeats cannot erase a controller fence or a failed event stream", { timeout: 30_000 }, async t => {
    const fenced = await fixture(t, { heartbeat: async () => Response.json({ error: { code: "ACP_RUNTIME_CONTROLLER_FENCED" } }, { status: 409 }) });
    try {
      await fenced.beat(); await fenced.beat();
      await assert.rejects(fenced.client.request("execution.restore", { binding }), error => error.reasonCode === "ACP_RUNTIME_CONTROLLER_FENCED");
      assert.equal(fenced.beats(), 1);
      assert.equal(fenced.calls.length, 0);
    } finally { await fenced.close(); }
    const stream = await fixture(t, { eventFailure: true });
    try {
      await assert.rejects(stream.run());
      assert.equal(stream.statusReads(), 1, "host proof, not dropped sockets, ends the event stream");
      const count = stream.calls.length;
      await stream.beat();
      await assert.rejects(stream.client.request("execution.restore", { binding }), error => error.reasonCode === "ACP_RUNTIME_HOST_FAILED");
      assert.equal(stream.beats(), 0, "a latched failure sends no heartbeat");
      assert.equal(stream.calls.length, count, "a terminated event reader requires a new connection");
    } finally { await stream.close(); }
  });
  await assertContractCase("FR-RUNTIME-008: lost effectful command replies never receive the read-only retry budget", async t => {
    const f = await fixture(t, { request: async () => { throw new TypeError("lost acknowledgement"); } });
    try {
      for (const method of ["execution.bind", "execution.input", "session.start", "turn.start", "turn.attach"]) {
        const before = f.calls.length;
        await assert.rejects(f.client.request(method, { requestId: "request:source" }), error => error.reasonCode === "ACP_RUNTIME_RECONNECT_UNAVAILABLE");
        assert.equal(f.calls.length, before + 1);
      }
    } finally { await f.close(); }
  });
}
