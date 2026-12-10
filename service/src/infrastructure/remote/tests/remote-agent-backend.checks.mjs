/** Remote AgentBackend conformance using fake transport, authority and session persistence. */

import assert from "node:assert/strict";
import { RemoteAgentBackend } from "../../../../dist/infrastructure/remote/index.js";
import {
  FakeAgentBackend,
  FakeRemoteAgentBackendAuthority,
  FakeRemoteAgentBackendSessionStore,
  FakeRemoteAgentBackendTransport,
  agentTaskManifest,
  assertAgentBackendConformance,
  resultForManifest,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify the common backend contract, replay of uncommitted events and closure after route authority changes. */
export async function verifyContract() {
  const observedAt = "2026-08-27T18:00:00.000Z";
  const route = {
    organizationId: "org-1",
    projectId: "project-1",
    workerNodeId: "node-1",
    workerPeerId: "peer-1",
    runtimeId: "runtime-1",
    leaseId: "lease-1",
    leaseGeneration: 1,
    contextGrantSha256: `sha256:${"a".repeat(64)}`,
    capabilityId: "remote-native-coding-agent",
    runtimeConfigurationSha256: `sha256:${"b".repeat(64)}`,
  };

  /** Advertise the event, approval and workspace operations used by the conformance fixture. */
  function capability() {
    return {
      capabilityId: route.capabilityId,
      backendId: "remote-agent-backend",
      runtime: { family: "nativeCodingAgent", runtimeId: route.runtimeId, version: "1.0.0" },
      modelId: "remote-model",
      observedAt,
      contextWindowTokens: 128_000,
      tools: ["workspace.write"],
      permissions: ["workspaceRead", "workspaceWrite"],
      approvalModes: ["onRequest"],
      workspace: { access: "readWrite", isolatedWorktree: true },
      supports: {
        send: true,
        cancel: true,
        resume: true,
        toolEvents: true,
        approvals: true,
        usage: true,
        artifacts: true,
      },
      readiness: "ready",
      quality: "certified",
    };
  }

  /** Bind a start request to the supplied manifest and remote capability. */
  function request(manifest = agentTaskManifest()) {
    return {
      requestId: "request-1",
      idempotencyKey: "request-key-1",
      capabilityId: route.capabilityId,
      binding: {
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "task-1",
        attemptId: manifest.workspace.attemptId,
        workReceiptId: "work-receipt-1",
      },
      receipt: {
        contextReceiptId: manifest.contextReceiptId,
        correlationId: "correlation-1",
        causationId: "work-event-1",
      },
      manifest,
      instruction: "Complete the bounded task.",
      instructionDigest: `sha256:${"c".repeat(64)}`,
    };
  }

  /** Build a follow-up with stable idempotency and context receipt identity. */
  function input() {
    return {
      inputId: "input-1",
      idempotencyKey: "input-key-1",
      kind: "steer",
      receipt: {
        contextReceiptId: "context-receipt-2",
        correlationId: "correlation-1",
        causationId: "input-event-1",
      },
      content: "Continue within the accepted scope.",
      contentDigest: `sha256:${"d".repeat(64)}`,
    };
  }

  /** Return the typed tool, approval, usage, artifact and terminal events used by conformance. */
  function completionEvents(manifest) {
    return [
      { type: "MessageDelta", text: "Working", provisional: true },
      { type: "ToolStarted", toolCallId: "tool-1", toolName: "workspace.write" },
      { type: "ToolCompleted", toolCallId: "tool-1", outcome: "succeeded", artifactRefs: [] },
      {
        type: "ApprovalRequested",
        approvalId: "approval-1",
        category: "workspace",
        summary: "Approve bounded workspace write",
        actionDigest: "sha256:approval",
      },
      { type: "UsageReported", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0 },
      { type: "ArtifactProduced", artifactRef: "artifact-1", mediaType: "text/plain", digest: "sha256:artifact" },
      { type: "TaskCompleted", summaryCode: "done", result: resultForManifest(manifest) },
    ];
  }

  await assertContractCase("FR-REMOTE-002/007: remote and local adapters pass the same provider-neutral AgentBackend contract", async () => {
    await assertAgentBackendConformance(async (scenario) => {
      const worker = new FakeAgentBackend({
        backendId: "remote-agent-backend",
        health: { backendId: "remote-agent-backend", status: "ready", checkedAt: observedAt },
        capabilities: [capability()],
      });
      const manifest = agentTaskManifest();
      if (scenario === "completion") worker.enqueueSendEvents(completionEvents(manifest));
      let id = 0;
      const backend = new RemoteAgentBackend({
        backendId: "remote-agent-backend",
        discoveryRoute: route,
        authority: new FakeRemoteAgentBackendAuthority(route),
        transport: new FakeRemoteAgentBackendTransport(worker),
        sessions: new FakeRemoteAgentBackendSessionStore(),
        nextId: () => `command-${++id}`,
      });
      return {
        backend,
        request: request(manifest),
        input: input(),
        readyToSend: Promise.resolve(),
        readyToCancel: Promise.resolve(),
      };
    });
  });

  await assertContractCase("event cursors commit only after delivery and safely redeliver an interrupted event", async () => {
    const worker = new FakeAgentBackend({
      backendId: "remote-agent-backend",
      health: { backendId: "remote-agent-backend", status: "ready", checkedAt: observedAt },
      capabilities: [capability()],
    });
    const manifest = agentTaskManifest();
    worker.enqueueSendEvents(completionEvents(manifest));
    const sessions = new FakeRemoteAgentBackendSessionStore();
    const transport = new FakeRemoteAgentBackendTransport(worker);
    let id = 0;
    const backend = new RemoteAgentBackend({
      backendId: "remote-agent-backend",
      discoveryRoute: route,
      authority: new FakeRemoteAgentBackendAuthority(route),
      transport,
      sessions,
      nextId: () => `command-${++id}`,
    });
    const session = await backend.start(request(manifest));
    await backend.send(session.sessionId, input());
    const interrupted = backend.events(session.sessionId)[Symbol.asyncIterator]();
    const first = await interrupted.next();
    assert.equal(first.value.sequence, 1);
    await interrupted.return();
    assert.equal((await sessions.load(session.sessionId)).lastCommittedEventSequence, 0);
    const replayed = [];
    for await (const event of backend.events(session.sessionId)) replayed.push(event.sequence);
    assert.deepEqual(replayed, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal((await sessions.load(session.sessionId)).lastCommittedEventSequence, 8);
  });

  await assertContractCase("Lease or route drift closes the old remote session without selecting a fallback", async () => {
    const worker = new FakeAgentBackend({
      backendId: "remote-agent-backend",
      health: { backendId: "remote-agent-backend", status: "ready", checkedAt: observedAt },
      capabilities: [capability()],
    });
    const authority = new FakeRemoteAgentBackendAuthority(route);
    const backend = new RemoteAgentBackend({
      backendId: "remote-agent-backend",
      discoveryRoute: route,
      authority,
      transport: new FakeRemoteAgentBackendTransport(worker),
      sessions: new FakeRemoteAgentBackendSessionStore(),
      nextId: () => "command-1",
    });
    const session = await backend.start(request());
    authority.route = { ...route, leaseGeneration: 2 };
    await assert.rejects(backend.resume(session.sessionId), (error) => {
      assert.equal(error.code, "SESSION_CLOSED");
      assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(worker.resumeCalls.length, 0);
  });
}
