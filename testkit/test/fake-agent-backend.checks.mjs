/** Provider-neutral backend conformance exercised with scripted events and a typed start failure. */

import assert from "node:assert/strict";
import {
  FakeAgentBackend,
  agentTaskManifest,
  assertAgentBackendConformance,
  resultForManifest,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Runs the shared lifecycle contract and checks that failure metadata retains correlation without instruction text. */
export async function verifyContract() {
  const binding = {
    tenantId: "tenant-1",
    projectId: "project-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    workReceiptId: "work-receipt-1",
  };
  const initialReceipt = {
    contextReceiptId: "context-receipt-1",
    correlationId: "correlation-1",
    causationId: "work-event-1",
  };
  const inputReceipt = {
    contextReceiptId: "context-receipt-2",
    correlationId: "correlation-1",
    causationId: "input-event-1",
  };

  /** Builds the fixed request envelope around the manifest selected by each conformance case. */
  function request(manifest = agentTaskManifest()) {
    return {
      requestId: "request-1",
      idempotencyKey: "request-key-1",
      capabilityId: "fake-native-coding-agent",
      binding,
      receipt: initialReceipt,
      manifest,
      instruction: "Build a greeting.",
      instructionDigest: "sha256:request-1",
    };
  }
  await assertContractCase("FR-RUNTIME-001/003: the fake passes the provider-neutral backend contract", async () => {
    await assertAgentBackendConformance(async (scenario) => {
      const backend = new FakeAgentBackend();
      const manifest = agentTaskManifest();
      if (scenario === "completion") {
        backend.enqueueSendEvents([
            { type: "MessageDelta", text: "Working", provisional: true },
            {
              type: "ToolStarted",
              toolCallId: "tool-call-1",
              toolName: "workspace.write",
            },
            {
              type: "ToolCompleted",
              toolCallId: "tool-call-1",
              outcome: "succeeded",
              artifactRefs: [],
            },
            {
              type: "ApprovalRequested",
              approvalId: "approval-1",
              category: "workspace",
              summary: "Approve bounded workspace write",
              actionDigest: "sha256:approval-action-1",
            },
            {
              type: "UsageReported",
              inputTokens: 13,
              outputTokens: 21,
              cacheReadTokens: 8,
            },
            {
              type: "ArtifactProduced",
              artifactRef: "artifact-1",
              mediaType: "text/plain",
              digest: "sha256:artifact-1",
            },
            {
              type: "TaskCompleted",
              summaryCode: "task-completed",
              result: resultForManifest(manifest),
            },
          ]);
      }
      return {
        backend,
        request: request(manifest),
        input: {
          inputId: "input-1",
          idempotencyKey: "input-key-1",
          kind: "steer",
          receipt: inputReceipt,
          content: "Continue within the accepted scope.",
          contentDigest: "sha256:input-1",
        },
        readyToSend: Promise.resolve(),
        readyToCancel: Promise.resolve(),
      };
    });
  });

  await assertContractCase("the fake scripts typed failures without recording content", async () => {
    const backend = new FakeAgentBackend();
    backend.enqueueFailure("start", {
      code: "TRANSPORT_FAILURE",
      retryable: true,
    });

    await assert.rejects(backend.start(request()), (error) => {
      assert.equal(error.name, "AgentBackendError");
      assert.equal(error.code, "TRANSPORT_FAILURE");
      assert.equal(error.operation, "start");
      assert.equal(error.retryable, true);
      assert.equal(error.correlationId, initialReceipt.correlationId);
      assert.equal(error.message.includes("Build a greeting"), false);
      return true;
    });
  });
}
