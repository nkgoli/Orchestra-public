/** Checks normalized backend contracts and result authority using a scripted fake backend. */

import assert from "node:assert/strict";
import {
  FakeAgentBackend,
  agentTaskManifest,
  resultForManifest,
} from "../../../../testkit/src/index.mjs";
import {
  AGENT_CAPABILITY_ADMISSION_VERSION,
  AgentBackendError,
  AgentBackendInvariantError,
  AgentTaskEvidenceInvariantError,
  validateAgentCapability,
  validateAgentEvent,
  validateAgentEventBinding,
  validateAgentInput,
  validateAgentSession,
  validateAgentTaskRequest,
  validateAgentTaskResultEvidence,
  validateBackendHealth,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies event receipt coordinates, workspace evidence, branch-selection limits, and the evidence needed to claim certified model quality. */
export async function verifyContract() {
  const binding = {
    tenantId: "tenant-1",
    projectId: "project-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    workReceiptId: "work-receipt-1",
  };
  const receipt = {
    contextReceiptId: "context-receipt-1",
    correlationId: "correlation-1",
    causationId: "causation-1",
  };
  const request = {
    requestId: "request-1",
    idempotencyKey: "request-key-1",
    capabilityId: "fake-native-coding-agent",
    binding,
    receipt,
    manifest: agentTaskManifest(),
    instruction: "Complete the bounded Task.",
    instructionDigest: "sha256:request-1",
  };

  /** Collects the fake backend event stream in delivery order for binding and event-shape assertions. */
  async function drain(iterable) {
    const events = [];
    for await (const event of iterable) events.push(event);
    return events;
  }

  /** Builds synthetic certification, tool, context, and hardware evidence for admission validation cases. */
  function localModelAdmissionEvidence() {
    return {
      schemaVersion: AGENT_CAPABILITY_ADMISSION_VERSION,
      evidenceId: "local-model-certification-1",
      evidenceDigest: `sha256:${"a".repeat(64)}`,
      evaluatedAt: "2026-08-18T19:00:00.000Z",
      expiresAt: "2026-09-18T19:00:00.000Z",
      model: {
        artifactDigest: `sha256:${"b".repeat(64)}`,
        configurationDigest: `sha256:${"c".repeat(64)}`,
      },
      quality: {
        suiteId: "orchestra.local-coding.v1",
        rating: "certified",
        score: 0.92,
        minimumScore: 0.85,
      },
      toolUse: {
        requiredTools: ["read_file", "write_file", "shell"],
        verifiedTools: ["read_file", "write_file", "shell"],
      },
      context: { requiredTokens: 16_384, verifiedTokens: 32_768 },
      hardware: {
        profileId: "worker-hardware-1",
        evidenceDigest: `sha256:${"d".repeat(64)}`,
        requirements: {
          memoryBytes: 16 * 1024 ** 3,
          acceleratorMemoryBytes: 8 * 1024 ** 3,
        },
        observed: {
          platform: "windows",
          architecture: "x64",
          logicalProcessors: 24,
          memoryBytes: 32 * 1024 ** 3,
          acceleratorModel: "test-accelerator",
          acceleratorMemoryBytes: 12 * 1024 ** 3,
        },
      },
    };
  }

  await assertContractCase("FR-RUNTIME-001: health, capability, request, input, and session values validate", async () => {
    const backend = new FakeAgentBackend();
    const health = await backend.health();
    const [capability] = await backend.capabilities();
    const session = await backend.start(request);
    const input = {
      inputId: "input-1",
      idempotencyKey: "input-key-1",
      kind: "steer",
      receipt,
      content: "Continue.",
      contentDigest: "sha256:input-1",
    };

    assert.doesNotThrow(() => validateBackendHealth(health));
    assert.doesNotThrow(() => validateAgentCapability(capability));
    assert.doesNotThrow(() => validateAgentCapability({ ...capability, quality: "unverified", admission: undefined, contextWindowTokens: null }));
    assert.doesNotThrow(() => validateAgentTaskRequest(request));
    assert.doesNotThrow(() => validateAgentInput(input));
    assert.doesNotThrow(() => validateAgentSession(session));
    assert.throws(
      () =>
        validateAgentCapability({
          ...capability,
          contextWindowTokens: -1,
        }),
      AgentBackendInvariantError,
    );
  });

  await assertContractCase("FR-RUNTIME-003: normalized events retain Task, Attempt, and receipt coordinates", async () => {
    const backend = new FakeAgentBackend();
    backend.enqueueSendEvents([
      { type: "MessageDelta", text: "Working", provisional: true },
      {
        type: "AssistantVisibleDelta",
        messageId: "visible-1",
        text: "Working",
        provisional: true,
      },
      {
        type: "PublicCommentaryDelta",
        messageId: "commentary-1",
        text: "I am checking the bounded implementation now.",
        provisional: true,
      },
      {
        type: "ToolStarted",
        toolCallId: "tool-call-1",
        toolName: "workspace.read",
        toolCategory: "read",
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
        summary: "Approve bounded action",
        actionDigest: "sha256:approval-action-1",
      },
      {
        type: "UsageReported",
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: null,
        contextUsedTokens: 20,
      },
      {
        type: "ArtifactProduced",
        artifactRef: "artifact-1",
        mediaType: "text/plain",
        digest: "sha256:artifact-1",
      },
      {
        type: "TaskCompleted",
        summaryCode: "completed",
        result: resultForManifest(request.manifest),
      },
    ]);
    const session = await backend.start(request);
    const input = {
      inputId: "input-1",
      idempotencyKey: "input-key-1",
      kind: "steer",
      receipt: {
        ...receipt,
        contextReceiptId: "context-receipt-2",
        causationId: "causation-2",
      },
      content: "Continue.",
      contentDigest: "sha256:input-1",
    };
    const started = await drain(backend.events(session.sessionId));
    await backend.send(session.sessionId, input);
    const events = await drain(backend.events(session.sessionId));

    assert.deepEqual(
      [...started, ...events].map(({ type }) => type),
      [
        "SessionStarted",
        "MessageDelta",
        "AssistantVisibleDelta",
        "PublicCommentaryDelta",
        "ToolStarted",
        "ToolCompleted",
        "ApprovalRequested",
        "UsageReported",
        "ArtifactProduced",
        "TaskCompleted",
      ],
    );
    for (const event of started) {
      assert.doesNotThrow(() =>
        validateAgentEventBinding(event, {
          backendId: session.backendId,
          sessionId: session.sessionId,
          binding,
          receipt,
        }),
      );
    }
    for (const event of events) {
      assert.doesNotThrow(() => validateAgentEvent(event));
      assert.doesNotThrow(() =>
        validateAgentEventBinding(event, {
          backendId: session.backendId,
          sessionId: session.sessionId,
          binding,
          receipt: input.receipt,
        }),
      );
    }
    assert.throws(
      () =>
        validateAgentEventBinding(events[0], {
          backendId: session.backendId,
          sessionId: session.sessionId,
          binding,
          receipt,
        }),
      /crossed its session or receipt boundary/,
    );
    assert.throws(
      () => validateAgentEvent({ ...events[0], type: "ProviderSecretEvent" }),
      /invalid agent event type/,
    );
    assert.throws(
      () => validateAgentEvent({ ...events[1], provisional: false }),
      /invalid assistant visible delta/u,
    );
    assert.throws(
      () => validateAgentEvent({ ...events[2], provisional: false }),
      /invalid public commentary delta/u,
    );
    assert.throws(
      () => validateAgentEvent({ ...events[3], toolCategory: "terminal-output" }),
      /invalid tool category/u,
    );
  });

  await assertContractCase("typed backend errors expose retry policy without provider content", () => {
    const error = new AgentBackendError({
      code: "TRANSPORT_FAILURE",
      operation: "send",
      retryable: true,
      sessionId: "session-1",
      correlationId: "correlation-1",
    });
    assert.equal(error.code, "TRANSPORT_FAILURE");
    assert.equal(error.operation, "send");
    assert.equal(error.retryable, true);
    assert.equal(error.message, "Agent backend send failed: TRANSPORT_FAILURE");
  });

  await assertContractCase("P8-19/FR-RUNTIME-004: manifests bind workspace authority and exact result evidence", () => {
    const manifest = agentTaskManifest();
    const result = resultForManifest(manifest);
    assert.doesNotThrow(() => validateAgentTaskResultEvidence(manifest, result));
    const headManifest = { ...manifest, expectedEvidence: { ...manifest.expectedEvidence, workspaceChange: false, gitScope: "committedHead" } };
    const headResult = resultForManifest(headManifest);
    assert.doesNotThrow(() => validateAgentTaskResultEvidence(headManifest, headResult));
    for (const invalid of [
      { ...headResult, workspace: { ...headResult.workspace, observation: undefined } },
      { ...headResult, workspace: { ...headResult.workspace, observation: "unknown" } },
      { ...headResult, workspace: { ...headResult.workspace, statusPorcelainV2Digest: "sha256:clean-status" } },
      { ...headResult, commitSha: null },
      { ...headResult, commitSha: "another-head" },
      { ...headResult, patch: { digest: "sha256:patch", sizeBytes: 1 } },
    ]) assert.throws(() => validateAgentTaskResultEvidence(headManifest, invalid), AgentTaskEvidenceInvariantError);
    assert.throws(() => validateAgentTaskResultEvidence(manifest, headResult), AgentTaskEvidenceInvariantError);
    assert.throws(() => validateAgentTaskResultEvidence(headManifest, result), AgentTaskEvidenceInvariantError);
    assert.throws(() => validateAgentTaskResultEvidence(manifest, {
      ...result, workspace: { ...result.workspace, statusPorcelainV2Digest: "not-observed" },
    }), AgentTaskEvidenceInvariantError);
    for (const expectedEvidence of [
      { ...headManifest.expectedEvidence, gitScope: "unknown" },
      { ...headManifest.expectedEvidence, workspaceChange: true },
    ]) assert.throws(() => validateAgentTaskResultEvidence({ ...headManifest, expectedEvidence }, headResult), AgentTaskEvidenceInvariantError);
    assert.throws(
      () =>
        validateAgentTaskRequest({
          ...request,
          manifest: {
            ...manifest,
            contextReceiptId: "context-receipt:other",
          },
        }),
      AgentBackendInvariantError,
    );
    assert.throws(
      () => validateAgentTaskRequest({ ...request, responseVisibility: "private" }),
      AgentBackendInvariantError,
    );
    const promptAttachment = { relativePath: "inputs/message/screen.png", mediaType: "image/png",
      byteLength: 67, contentDigest: `sha256:${"a".repeat(64)}` };
    assert.doesNotThrow(() => validateAgentTaskRequest({ ...request, promptAttachments: [promptAttachment] }));
    for (const invalid of [
      { ...promptAttachment, relativePath: "../screen.png" },
      { ...promptAttachment, mediaType: "application/pdf" },
      { ...promptAttachment, contentDigest: "sha256:bad" },
    ]) assert.throws(() => validateAgentTaskRequest({ ...request, promptAttachments: [invalid] }), AgentBackendInvariantError);
    assert.throws(
      () =>
        validateAgentTaskResultEvidence(manifest, {
          ...result,
          workspace: { ...result.workspace, branch: "agent/other" },
        }),
      AgentTaskEvidenceInvariantError,
    );
    assert.throws(
      () => validateAgentTaskResultEvidence(manifest, { ...result, checks: [] }),
      /exact required check set/u,
    );
  });

  await assertContractCase("FR-GIT-001/004: local branch selection changes only the branch label, not manifest or workspace authority", () => {
    const original = agentTaskManifest();
    const manifest = { ...original, workspace: { ...original.workspace, branchSelection: "agent" } };
    const result = resultForManifest(manifest);
    for (const branch of ["feature/café", "work/topic+v2", "refs/heads/topic/new"]) {
      assert.doesNotThrow(() => validateAgentTaskResultEvidence(manifest, {
        ...result, workspace: { ...result.workspace, branch },
      }));
    }
    for (const branch of ["HEAD", "-option", "../escape", "topic.lock", "topic@{1}", "topic space", "topic\\path", "x".repeat(257)]) {
      assert.throws(() => validateAgentTaskResultEvidence(manifest, {
        ...result, workspace: { ...result.workspace, branch },
      }), AgentTaskEvidenceInvariantError);
    }
    for (const key of ["worktreePath", "baseSha", "initialHead"]) {
      assert.throws(() => validateAgentTaskResultEvidence(manifest, {
        ...result, workspace: { ...result.workspace, branch: "feature/new", [key]: "other" },
      }), AgentTaskEvidenceInvariantError);
    }
    for (const key of ["manifestId", "manifestDigest"]) {
      assert.throws(() => validateAgentTaskResultEvidence(manifest, { ...result, [key]: "other" }), AgentTaskEvidenceInvariantError);
    }
    assert.throws(() => validateAgentTaskResultEvidence({ ...manifest,
      workspace: { ...manifest.workspace, branchSelection: "any" } }, result), /invalid workspace.branchSelection/u);
    for (const historyPolicy of ["preserve", "rewrite"]) assert.doesNotThrow(() => validateAgentTaskResultEvidence({ ...manifest,
      workspace: { ...manifest.workspace, writePaths: [manifest.workspace.worktreePath], historyPolicy } }, result));
    for (const change of [{ historyPolicy: "any" }, { historyPolicy: "rewrite", branchSelection: undefined },
      { historyPolicy: "rewrite", writePaths: [] }, { historyPolicy: "rewrite", writePaths: ["/other-workspace"] }]) {
      assert.throws(() => validateAgentTaskResultEvidence({ ...manifest, workspace: { ...manifest.workspace,
        writePaths: [manifest.workspace.worktreePath], ...change } }, result), /invalid workspace.historyPolicy/u);
    }
  });

  await assertContractCase("P8-21/FR-RUNTIME-007: unbenchmarked models may run without making a certified quality claim", () => {
    const capability = {
      capabilityId: "local-model-1",
      backendId: "openclaw-gateway",
      runtime: {
        family: "localModel",
        runtimeId: "auto",
        version: "2026.8.1",
      },
      modelId: "ollama/qwen2.5-coder:7b",
      observedAt: "2026-08-18T20:00:00.000Z",
      contextWindowTokens: 32_768,
      tools: ["read_file", "write_file", "shell"],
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
        artifacts: true,
      },
      readiness: "ready",
      quality: "certified",
      admission: localModelAdmissionEvidence(),
    };
    assert.doesNotThrow(() => validateAgentCapability(capability));
    assert.doesNotThrow(() => validateAgentCapability({ ...capability, quality: "unverified", admission: undefined, contextWindowTokens: null }));
    assert.throws(
      () => validateAgentCapability({ ...capability, admission: undefined }),
      /without admission evidence/u,
    );
    assert.throws(
      () =>
        validateAgentCapability({
          ...capability,
          admission: {
            ...capability.admission,
            expiresAt: capability.observedAt,
          },
        }),
      /does not satisfy its admission evidence/u,
    );
    assert.throws(
      () =>
        validateAgentCapability({
          ...capability,
          admission: {
            ...capability.admission,
            toolUse: {
              requiredTools: ["read_file", "write_file", "shell"],
              verifiedTools: ["read_file", "write_file", "shell", "network"],
            },
          },
        }),
      /does not satisfy its admission evidence/u,
    );
  });
}
