/** Working-set supervision contracts over synthetic usage, tool and terminal-notification events. */

import assert from "node:assert/strict";
import {
  TaskWorkingSetRuntimeSupervisor,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify safe checkpoint boundaries, bounded correction, terminal priority and context-pressure replacement decisions. */
export async function verifyContract() {
  const policy = {
    policyVersion: "task-working-set-runtime-policy-v1",
    checkpointReserveTokens: 2_048,
    terminalNotificationReserveTokens: 1_024,
    maximumActivityUnitsWithoutCheckpoint: 2,
    maximumElapsedMsWithoutCheckpoint: 60_000,
  };

  /** Advertise a fixed context window with optional usage reporting for supervision tests. */
  function capability({ supportsUsage }) {
    return {
      capabilityId: "local-32k",
      backendId: "acp-runtime",
      runtime: { family: "localModel", runtimeId: "ollama", version: "test" },
      modelId: "model-32k",
      observedAt: "2026-08-29T00:00:00.000Z",
      contextWindowTokens: 32_768,
      tools: ["workspace", "process"],
      permissions: ["workspaceRead", "workspaceWrite", "processExecute"],
      approvalModes: ["never"],
      workspace: { access: "readWrite", isolatedWorktree: true },
      supports: {
        send: true,
        cancel: true,
        resume: false,
        toolEvents: true,
        approvals: false,
        usage: supportsUsage,
        artifacts: false,
      },
      readiness: "ready",
      quality: "experimental",
    };
  }

  /** Build an ordered backend event bound to the fixture task, attempt and context receipt. */
  function event(type, sequence, members = {}) {
    return {
      schemaVersion: "orchestra.agent-backend.v1",
      eventId: `event-${sequence}`,
      backendId: "acp-runtime",
      sessionId: "session-1",
      sequence,
      observedAt: new Date(Date.parse("2026-08-29T00:00:00.000Z") + sequence)
        .toISOString(),
      binding: {
        tenantId: "local",
        projectId: "project-1",
        taskId: "task-1",
        attemptId: "attempt-1",
        workReceiptId: "receipt-1",
      },
      receipt: {
        contextReceiptId: "context-1",
        correlationId: "correlation-1",
        causationId: "causation-1",
      },
      type,
      ...(type === "SessionStarted" ? { capabilityId: "local-32k" } : {}),
      ...members,
    };
  }

  await assertContractCase("ADR-208/FR-RUNTIME-008: reporting mistakes are nonfatal but context exhaustion still requires continuity", () => {
    for (const reason of ["agentRequested", "elapsedWork", "contextPressure"]) {
      const supervisor = new TaskWorkingSetRuntimeSupervisor({
        policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100, maximumElapsedMsWithoutCheckpoint: reason === "elapsedWork" ? 1 : 60000 },
        capability: capability({ supportsUsage: true }),
      });
      supervisor.observe(event("SessionStarted", 1));
      if (reason === "contextPressure") supervisor.observe(event("UsageReported", 2, { inputId: "input-1", contextUsedTokens: 30000, inputTokens: 30000, outputTokens: 0, cacheReadTokens: 0 }));
      supervisor.observe(event("ToolStarted", 3, { inputId: "input-1", toolCallId: "work", toolName: "shell", toolCategory: "execute" }));
      supervisor.observe(event("ToolCompleted", 4, { inputId: "input-1", toolCallId: "work", outcome: "succeeded", artifactRefs: [] }));
      supervisor.observe(event("ToolStarted", 5, { inputId: "input-1", toolCallId: "checkpoint", toolName: "checkpoint_working_set", toolCategory: "other" }));
      const decision = supervisor.observe(event("ToolCompleted", 6, { inputId: "input-1", toolCallId: "checkpoint", outcome: "failed", artifactRefs: [] }));
      assert.equal(decision.status, reason === "contextPressure" ? "continuityLimited" : "notRequired", reason);
      if (reason !== "contextPressure") {
        supervisor.observe(event("ToolStarted", 7, { inputId: "input-1", toolCallId: "done", toolName: "notify_completion", toolCategory: "other" }));
        assert.equal(supervisor.observe(event("ToolCompleted", 8, { inputId: "input-1", toolCallId: "done", outcome: "succeeded", artifactRefs: [] })).status, "terminalNotificationAccepted");
      }
    }
  });

  await assertContractCase("ADR-209/FR-RUNTIME-008: failed routine checkpoint delivery resets the interval without claiming saved continuity", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({ policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 1 },
      capability: capability({ supportsUsage: false }) });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, { inputId: "input-1", toolCallId: "work", toolName: "shell", toolCategory: "execute" }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, { inputId: "input-1", toolCallId: "work", outcome: "succeeded", artifactRefs: [] })).status, "requestCheckpoint");
    assert.equal(supervisor.checkpointRequestFailed().status, "notRequired");
    assert.equal(supervisor.observe(event("ArtifactProduced", 4, { artifactRef: "artifact:work" })).status, "notRequired");
    assert.equal(supervisor.requestCheckpoint("controlledShutdown").status, "requestCheckpoint", "failed delivery cannot count as saved work");
    assert.deepEqual(supervisor.checkpointRequestFailed(), { status: "continuityLimited", reason: "CHECKPOINT_REQUEST_FAILED" });
    assert.equal(supervisor.requestCheckpoint("agentRequested").status, "requestCheckpoint", "a failed send must not leave an outstanding request forever");
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: a newly started provider is not assumed idle before its first safe boundary", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy,
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    assert.deepEqual(supervisor.requestCheckpoint("controlledShutdown"), {
      status: "deferredUntilSafeBoundary",
      reason: "controlledShutdown",
    });
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: reliable context pressure waits for a safe tool boundary", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100 },
      capability: capability({ supportsUsage: true }),
    });
    assert.deepEqual(supervisor.observe(event("SessionStarted", 1)), {
      status: "notRequired",
    });
    assert.deepEqual(supervisor.observe(event("UsageReported", 2, {
      inputId: "input-1",
      inputTokens: 29_000,
      outputTokens: 900,
      cacheReadTokens: 0,
    })), {
      status: "deferredUntilSafeBoundary",
      reason: "contextPressure",
    });
    supervisor.observe(event("ToolStarted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 4, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "requestCheckpoint",
      reason: "contextPressure",
      usableTokenCeiling: 29_696,
    });
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: usage reported after a tool completion retains that safe boundary", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100 },
      capability: capability({ supportsUsage: true }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), { status: "notRequired" });
    supervisor.observe(event("MessageDelta", 4, {
      inputId: "input-1",
      messageId: "message-1",
      text: "The bounded tool operation is complete.",
      provisional: true,
    }));
    assert.deepEqual(supervisor.observe(event("UsageReported", 5, {
      inputId: "input-1",
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      contextUsedTokens: 29_900,
    })), {
      status: "requestCheckpoint",
      reason: "contextPressure",
      usableTokenCeiling: 29_696,
    });
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: an in-flight tool with unknown outcome is never a safe checkpoint boundary", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100 },
      capability: capability({ supportsUsage: true }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "side-effect-1",
      toolName: "remote_operation",
      toolCategory: "execute",
    }));
    assert.deepEqual(supervisor.observe(event("UsageReported", 3, {
      inputId: "input-1",
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      contextUsedTokens: 29_900,
    })), {
      status: "deferredUntilSafeBoundary",
      reason: "contextPressure",
    });
    assert.deepEqual(supervisor.observe(event("TaskFailed", 4, {
      inputId: "input-1",
      errorCode: "REMOTE_AGENT_BACKEND_DISCONNECTED",
      retryable: true,
    })), { status: "notRequired" });
  });

  await assertContractCase("ADR-115: bounded-activity checkpoints reset the next periodic interval", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 1 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "continuity-1",
      toolCallId: "tool-2",
      toolName: "mcp__orchestra__checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "continuity-1",
      toolCallId: "tool-2",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "checkpointAccepted",
      reason: "boundedActivity",
    });
    assert.deepEqual(supervisor.requestCheckpoint("controlledShutdown"), {
      status: "checkpointNotNeeded",
      reason: "NO_UNCHECKPOINTED_ACTIVITY",
    });
    assert.equal(supervisor.observe(event("ToolCompleted", 6, {
      inputId: "continuity-1",
      toolCallId: "tool-3",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: controlled shutdown waits for an in-flight tool outcome", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "remote-operation",
      toolCategory: "execute",
    }));
    assert.deepEqual(supervisor.requestCheckpoint("controlledShutdown"), {
      status: "deferredUntilSafeBoundary",
      reason: "controlledShutdown",
    });
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "requestCheckpoint",
      reason: "controlledShutdown",
      usableTokenCeiling: 29_696,
    });
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "checkpointAccepted",
      reason: "controlledShutdown",
    });
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: one completed parallel tool cannot hide another unknown outcome", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "remote-operation-one",
      toolCategory: "execute",
    }));
    supervisor.observe(event("ToolStarted", 3, {
      inputId: "input-1",
      toolCallId: "tool-2",
      toolName: "remote-operation-two",
      toolCategory: "execute",
    }));
    assert.equal(
      supervisor.requestCheckpoint("controlledShutdown").status,
      "deferredUntilSafeBoundary",
    );
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 4, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "deferredUntilSafeBoundary",
      reason: "controlledShutdown",
    });
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "input-1",
      toolCallId: "tool-2",
      outcome: "failed",
      artifactRefs: [],
    })), {
      status: "requestCheckpoint",
      reason: "controlledShutdown",
      usableTokenCeiling: 29_696,
    });
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: durable token-pressure capture requires a fresh provider session", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy,
      capability: capability({ supportsUsage: true }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("UsageReported", 2, {
      inputId: "input-1",
      inputTokens: 29_000,
      outputTokens: 900,
      cacheReadTokens: 0,
    }));
    supervisor.observe(event("ToolStarted", 3, {
      inputId: "input-1",
      toolCallId: "work-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 4, {
      inputId: "input-1",
      toolCallId: "work-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
    supervisor.observe(event("ToolStarted", 5, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 6, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "sessionReplacementRequired",
      reason: "CONTEXT_PRESSURE_CHECKPOINTED",
    });
  });

  await assertContractCase("ADR-208/FR-RUNTIME-008: routine checkpoint failure preserves execution and shutdown checkpointing", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 1 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-failed",
      toolName: "mcp.orchestra.checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-failed",
      outcome: "failed",
      artifactRefs: [],
    })), {
      status: "notRequired",
    });
    assert.deepEqual(supervisor.requestCheckpoint("controlledShutdown"), {
      status: "requestCheckpoint",
      reason: "controlledShutdown",
      usableTokenCeiling: 29_696,
    });
  });

  await assertContractCase("ADR-115: one autonomous pressure checkpoint correction remains bounded", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: {
        ...policy,
        maximumActivityUnitsWithoutCheckpoint: 1,
        maximumCheckpointToolAttempts: 2,
      },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      outcome: "failed",
      artifactRefs: [],
    })), {
      status: "requestCheckpointRetry",
      reason: "boundedActivity",
      attempt: 2,
      maximumAttempts: 2,
    });
    supervisor.observe(event("ToolStarted", 6, {
      inputId: "continuity-2",
      toolCallId: "checkpoint-2",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 7, {
      inputId: "continuity-2",
      toolCallId: "checkpoint-2",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "checkpointAccepted",
      reason: "boundedActivity",
    });
  });

  await assertContractCase("ADR-115: one agent-requested checkpoint correction remains bounded", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: {
        ...policy,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumCheckpointToolAttempts: 2,
      },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.deepEqual(supervisor.requestCheckpoint("agentRequested"), {
      status: "deferredUntilSafeBoundary",
      reason: "agentRequested",
    });
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "requestCheckpoint",
      reason: "agentRequested",
      usableTokenCeiling: 29_696,
    });
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      outcome: "failed",
      artifactRefs: [],
    })), {
      status: "requestCheckpointRetry",
      reason: "agentRequested",
      attempt: 2,
      maximumAttempts: 2,
    });
    supervisor.observe(event("ToolStarted", 6, {
      inputId: "continuity-2",
      toolCallId: "checkpoint-2",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 7, {
      inputId: "continuity-2",
      toolCallId: "checkpoint-2",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "checkpointAccepted",
      reason: "agentRequested",
    });
  });

  await assertContractCase("ADR-115: one voluntary safe-boundary checkpoint correction remains bounded", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: {
        ...policy,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumCheckpointToolAttempts: 2,
      },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "notRequired");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "input-1",
      toolCallId: "checkpoint-1",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "input-1",
      toolCallId: "checkpoint-1",
      outcome: "failed",
      artifactRefs: [],
    })), {
      status: "requestCheckpointRetry",
      reason: "agentRequested",
      attempt: 2,
      maximumAttempts: 2,
    });
    supervisor.observe(event("ToolStarted", 6, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-2",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 7, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-2",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "checkpointAccepted",
      reason: "agentRequested",
    });
  });

  await assertContractCase("ADR-208: exhausted periodic checkpoint corrections do not stop execution", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: {
        ...policy,
        maximumActivityUnitsWithoutCheckpoint: 1,
        maximumCheckpointToolAttempts: 2,
      },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    }));
    for (const [sequence, toolCallId] of [[4, "checkpoint-1"], [6, "checkpoint-2"]]) {
      supervisor.observe(event("ToolStarted", sequence, {
        inputId: `continuity-${sequence}`,
        toolCallId,
        toolName: "checkpoint_working_set",
        toolCategory: "other",
      }));
      const decision = supervisor.observe(event("ToolCompleted", sequence + 1, {
        inputId: `continuity-${sequence}`,
        toolCallId,
        outcome: "failed",
        artifactRefs: [],
      }));
      if (sequence === 4) {
        assert.equal(decision.status, "requestCheckpointRetry");
      } else {
        assert.deepEqual(decision, {
          status: "notRequired",
        });
      }
    }
  });

  await assertContractCase("ADR-115: controlled shutdown remains fail-fast with correction enabled", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: {
        ...policy,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumCheckpointToolAttempts: 2,
      },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "tool-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(
      supervisor.requestCheckpoint("controlledShutdown").status,
      "deferredUntilSafeBoundary",
    );
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "tool-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      toolName: "checkpoint_working_set",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "continuity-1",
      toolCallId: "checkpoint-1",
      outcome: "failed",
      artifactRefs: [],
    })), {
      status: "continuityLimited",
      reason: "CHECKPOINT_TOOL_FAILED",
    });
  });

  await assertContractCase("ADR-115: checkpoint correction policy cannot exceed two attempts", () => {
    assert.throws(
      () => new TaskWorkingSetRuntimeSupervisor({
        policy: { ...policy, maximumCheckpointToolAttempts: 3 },
        capability: capability({ supportsUsage: false }),
      }),
      /TASK_WORKING_SET_RUNTIME_POLICY_INVALID/u,
    );
  });

  await assertContractCase("ADR-115/ADR-096: a terminal notification boundary is never displaced", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 1 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "terminal-1",
      toolName: "mcp__orchestra__notify_completion",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "terminal-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "terminalNotificationAccepted",
      notification: "notify_completion",
    });
  });

  await assertContractCase("ADR-115/ADR-096: a failed terminal call reopens continuity until a notification is accepted", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 100 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "work-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "work-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "notRequired");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "input-1",
      toolCallId: "terminal-failed",
      toolName: "notify_completion",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "input-1",
      toolCallId: "terminal-failed",
      outcome: "failed",
      artifactRefs: [],
    })), { status: "notRequired" });
    assert.deepEqual(supervisor.requestCheckpoint("controlledShutdown"), {
      status: "requestCheckpoint",
      reason: "controlledShutdown",
      usableTokenCeiling: 29_696,
    });
  });

  await assertContractCase("ADR-115/ADR-096: a failed terminal call cannot duplicate an outstanding checkpoint request", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 1 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "work-1",
      toolName: "shell",
      toolCategory: "execute",
    }));
    assert.equal(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "work-1",
      outcome: "succeeded",
      artifactRefs: [],
    })).status, "requestCheckpoint");
    supervisor.observe(event("ToolStarted", 4, {
      inputId: "input-1",
      toolCallId: "terminal-failed",
      toolName: "notify_completion",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 5, {
      inputId: "input-1",
      toolCallId: "terminal-failed",
      outcome: "failed",
      artifactRefs: [],
    })), { status: "notRequired" });
    assert.deepEqual(supervisor.requestCheckpoint("controlledShutdown"), {
      status: "notRequired",
    });
  });

  await assertContractCase("ADR-115/ADR-096: installed ACP Orchestra tool prefixes are normalized", () => {
    const supervisor = new TaskWorkingSetRuntimeSupervisor({
      policy: { ...policy, maximumActivityUnitsWithoutCheckpoint: 1 },
      capability: capability({ supportsUsage: false }),
    });
    supervisor.observe(event("SessionStarted", 1));
    supervisor.observe(event("ToolStarted", 2, {
      inputId: "input-1",
      toolCallId: "terminal-1",
      toolName: "orchestra_notify_question",
      toolCategory: "other",
    }));
    assert.deepEqual(supervisor.observe(event("ToolCompleted", 3, {
      inputId: "input-1",
      toolCallId: "terminal-1",
      outcome: "succeeded",
      artifactRefs: [],
    })), {
      status: "terminalNotificationAccepted",
      notification: "notify_question",
    });
  });
}
