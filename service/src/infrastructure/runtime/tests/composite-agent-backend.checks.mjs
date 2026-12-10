/** Checks exact capability routing across multiple backends without provider substitution. */

import assert from "node:assert/strict";
import {
  FakeAgentBackend,
  agentTaskManifest,
} from "../../../../../testkit/src/index.mjs";
import { CompositeAgentBackend } from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies a unique matching route is selected and missing or ambiguous capabilities fail before dispatch. */
export async function verifyContract() {
  const observedAt = "2026-08-20T08:00:00.000Z";

  /** Creates a ready backend advertising only the supplied capability. */
  function route(agentCapability) {
    return new FakeAgentBackend({
      backendId: "acp-runtime",
      health: { backendId: "acp-runtime", status: "ready", checkedAt: observedAt },
      capabilities: [agentCapability],
    });
  }

  /** Builds a read-only capability for a named external harness. */
  function capability(agent) {
    return {
      capabilityId: `acp:${agent}`,
      backendId: "acp-runtime",
      runtime: { family: "externalHarness", runtimeId: agent, version: "1.0.0" },
      modelId: null,
      observedAt,
      contextWindowTokens: null,
      tools: [],
      permissions: ["workspaceRead"],
      approvalModes: ["never"],
      workspace: { access: "readOnly", isolatedWorktree: true },
      supports: {
        send: true,
        cancel: true,
        resume: false,
        toolEvents: true,
        approvals: false,
        usage: true,
        artifacts: false,
      },
      readiness: "ready",
      quality: "experimental",
    };
  }

  /** Binds a start request to the exact capability and manifest attempt. */
  function request(capabilityId) {
    const manifest = agentTaskManifest();
    return {
      requestId: "request-1",
      idempotencyKey: `start:${capabilityId}`,
      capabilityId,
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
      instructionDigest: `sha256:${"a".repeat(64)}`,
    };
  }

  await assertContractCase("P8-33/FR-RUNTIME-001/009: composite routes one exact ACP capability", async () => {
    const codex = route(capability("codex"));
    const claude = route(capability("claude"));
    const backend = new CompositeAgentBackend({
      backendId: "acp-runtime",
      routes: [codex, claude],
      clock: { now: () => observedAt },
    });
    assert.deepEqual(
      (await backend.capabilities()).map(({ runtime }) => runtime.runtimeId),
      ["claude", "codex"],
    );

    const session = await backend.start(request("acp:codex"));
    assert.equal(backend.inputDeliveryMode(session.sessionId), "activity", "legacy routes retain their activity acknowledgement");
    assert.equal(codex.startCalls.length, 1);
    assert.equal(claude.startCalls.length, 0);
    await backend.close(session.sessionId);
  });

  await assertContractCase("P8-33/FR-RUNTIME-006/009: unknown or ambiguous capabilities never fall back", async () => {
    const codex = route(capability("codex"));
    const backend = new CompositeAgentBackend({
      backendId: "acp-runtime",
      routes: [codex],
    });
    await assert.rejects(
      backend.start(request("acp:missing")),
      (error) => error.code === "CAPABILITY_UNSUPPORTED" && error.retryable === false,
    );

    const ambiguous = new CompositeAgentBackend({
      backendId: "acp-runtime",
      routes: [codex, route(capability("codex"))],
    });
    await assert.rejects(
      ambiguous.start(request("acp:codex")),
      (error) => error.code === "PROTOCOL_FAILURE" && error.retryable === false,
    );
  });
}
