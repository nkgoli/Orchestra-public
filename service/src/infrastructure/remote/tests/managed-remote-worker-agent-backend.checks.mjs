/** Worker backend routing contracts using fake local runtimes and counted lifecycle hooks. */

import assert from "node:assert/strict";
import {
  ManagedRemoteWorkerAgentBackend,
} from "../../../../dist/infrastructure/remote/index.js";
import {
  FakeAgentBackend,
  agentTaskManifest,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify remote identity rebinding, delegate closure and refusal of ambiguous or unqualified capabilities. */
export async function verifyContract() {
  const localBackendId = "acp-runtime";
  const remoteBackendId = "remote:node-1:codex";
  const capability = {
    capabilityId: "acp:codex",
    backendId: localBackendId,
    runtime: {
      family: "externalHarness",
      runtimeId: "codex",
      version: "1.0.0",
    },
    modelId: null,
    observedAt: "2026-08-27T22:00:00.000Z",
    contextWindowTokens: null,
    tools: ["workspace", "process"],
    permissions: ["workspaceRead", "workspaceWrite", "processExecute"],
    approvalModes: ["never"],
    workspace: { access: "readWrite", isolatedWorktree: true },
    supports: {
      send: true,
      cancel: true,
      resume: true,
      toolEvents: true,
      approvals: false,
      usage: true,
      artifacts: false,
    },
    readiness: "ready",
    quality: "certified",
  };

  /** Advertise one selected capability on a ready fake local backend. */
  function fakeBackend(selectedCapability = capability) {
    return new FakeAgentBackend({
      backendId: localBackendId,
      health: {
        backendId: localBackendId,
        status: "ready",
        checkedAt: "2026-08-27T22:00:00.000Z",
      },
      capabilities: [selectedCapability],
    });
  }

  /** Bind a start request to the fixture capability and task context receipt. */
  function taskRequest() {
    const manifest = agentTaskManifest();
    return {
      requestId: "request-remote-1",
      idempotencyKey: "request-remote-key-1",
      capabilityId: capability.capabilityId,
      binding: {
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "task-1",
        attemptId: manifest.workspace.attemptId,
        workReceiptId: "receipt-1",
      },
      receipt: {
        contextReceiptId: manifest.contextReceiptId,
        correlationId: "correlation-1",
        causationId: "cause-1",
      },
      manifest,
      instruction: "Execute the exact remote Task.",
      instructionDigest: `sha256:${"f".repeat(64)}`,
    };
  }

  await assertContractCase("FR-REMOTE-002/007: worker runtime rebinding preserves the AgentBackend contract", async () => {
    const discovery = fakeBackend();
    const delegates = [];
    let closed = 0;
    const backend = new ManagedRemoteWorkerAgentBackend({
      backendId: remoteBackendId,
      routes: [{
        discovery,

        /** Record route opening and return a fake delegate for this capability. */
        async open() {
          const delegate = fakeBackend();
          delegate.enqueueStartEvents([
            {
              type: "MessageDelta",
              inputId: "request-remote-1",
              text: "Working remotely",
              provisional: true,
            },
          ]);
          delegates.push(delegate);
          return {
            backend: delegate,

            /** Complete the fake route cleanup; the lifecycle case also counts this call. */
            async close() { closed += 1; },
          };
        },
      }],
      clock: { now: () => "2026-08-27T22:00:00.000Z" },
    });

    assert.equal((await backend.health()).backendId, remoteBackendId);
    assert.deepEqual(
      (await backend.capabilities()).map(({ backendId }) => backendId),
      [remoteBackendId],
    );
    const request = taskRequest();
    const session = await backend.start(request);
    assert.equal(session.backendId, remoteBackendId);
    assert.equal(delegates.length, 1);
    const events = [];
    for await (const event of backend.events(session.sessionId)) events.push(event);
    assert.ok(events.length >= 2);
    assert.ok(events.every(({ backendId }) => backendId === remoteBackendId));
    assert.ok(events.every(({ sessionId }) => sessionId === session.sessionId));
    await backend.close(session.sessionId);
    assert.equal(closed, 1);
    assert.equal(delegates[0].closeCalls.length, 1);
    // Stop sharing fences both an opening runtime and a provider start already in progress.
    for (const stage of ["open", "start"]) {
      let entered, release, disposed = 0;
      const waiting = new Promise(resolve => { entered = resolve; });
      const blocked = new Promise(resolve => { release = resolve; });
      const delegate = fakeBackend(), start = delegate.start.bind(delegate);
      if (stage === "start") delegate.start = async request => { entered(); await blocked; return start(request); };
      const stopping = new ManagedRemoteWorkerAgentBackend({ backendId: remoteBackendId, routes: [{
        discovery: fakeBackend(),
        async open() {
          if (stage === "open") { entered(); await blocked; }
          return { backend: delegate, async close() { disposed += 1; } };
        },
      }] });
      const pending = stopping.start(taskRequest());
      const rejected = assert.rejects(pending, { code: "SESSION_NOT_FOUND" });
      await waiting;
      await stopping.closeAll();
      release();
      await rejected;
      assert.equal(disposed, 1, stage + " disposes its lease exactly once");
      assert.equal(delegate.closeCalls.length, stage === "start" ? 1 : 0);
      await assert.rejects(stopping.start(taskRequest()), { code: "SESSION_NOT_FOUND" });
    }
  });

  await assertContractCase("FR-REMOTE-008: capability ambiguity fails closed without launching an agent", async () => {
    let opened = 0;
    const route = {
      discovery: fakeBackend(),

      /** Record route opening and return a fake delegate for this capability. */
      async open() {
        opened += 1;
        return { backend: fakeBackend(), /** Complete the fake route cleanup; the lifecycle case also counts this call. */
        async close() {} };
      },
    };
    const backend = new ManagedRemoteWorkerAgentBackend({
      backendId: remoteBackendId,
      routes: [route, route],
    });
    await assert.rejects(backend.start(taskRequest()), (error) => {
      assert.equal(error.code, "PROTOCOL_FAILURE");
      return true;
    });
    assert.equal(opened, 0);
  });

  await assertContractCase("FR-REMOTE-001/008: an enrolled backend discloses and opens only its qualified capability", async () => {
    const secondCapability = {
      ...capability,
      capabilityId: "acp:claude",
      runtime: { ...capability.runtime, runtimeId: "claude" },
    };
    let openedCodex = 0;
    let openedClaude = 0;
    const backend = new ManagedRemoteWorkerAgentBackend({
      backendId: remoteBackendId,
      allowedCapabilityIds: [capability.capabilityId],
      routes: [{
        discovery: fakeBackend(),

        /** Record route opening and return a fake delegate for this capability. */
        async open() {
          openedCodex += 1;
          return { backend: fakeBackend(), /** Complete the fake route cleanup; the lifecycle case also counts this call. */
          async close() {} };
        },
      }, {
        discovery: fakeBackend(secondCapability),

        /** Record route opening and return a fake delegate for this capability. */
        async open() {
          openedClaude += 1;
          return { backend: fakeBackend(secondCapability), /** Complete the fake route cleanup; the lifecycle case also counts this call. */
          async close() {} };
        },
      }],
    });
    assert.deepEqual(
      (await backend.capabilities()).map(({ capabilityId }) => capabilityId),
      [capability.capabilityId],
    );
    await assert.rejects(
      backend.start({ ...taskRequest(), capabilityId: secondCapability.capabilityId }),
      (error) => error.code === "CAPABILITY_UNSUPPORTED",
    );
    assert.equal(openedCodex, 0);
    assert.equal(openedClaude, 0);
  });
}
