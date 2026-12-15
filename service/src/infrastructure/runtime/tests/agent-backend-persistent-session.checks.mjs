// Verifies persistent ACP backend sessions, pressure, recovery, and shutdown.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentBackendPersistentSessionFactory,
  attemptWorkingSetCheckpointStatusReader,
} from "../../../../dist/infrastructure/runtime/index.js";
import { AgentBackendError, validateAgentTaskResultEvidence } from "../../../../dist/domain/index.js";
import { FakeAgentPublicActivityObserver, resultForManifest } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { backendExecutionFailure, providerHistoryInvalid, runtimeExecutionFailure } from "../../../../dist/infrastructure/runtime/execution-failure.js";
import { ExecutionFailureError, executionFailureOf, executionFailureRetryable } from "../../../../dist/ports/index.js";
import { parseExecutionFailure } from "@orchestra/schemas/wire";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-008: a provider size refusal cannot authorize a replay before or after dispatch", () => {
    for (const accepted of [false, true]) {
      const failure = backendExecutionFailure({ category: "PROVIDER_REQUEST_TOO_LARGE", cause: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE",
        accepted, identity: { taskId: "task", attemptId: "attempt", sessionId: "session" } });
      assert.equal(failure.stage, "execution");
      assert.equal(failure.effect, accepted ? "uncertain" : "notStarted");
      assert.equal(failure.recovery, "none");
      assert.equal(executionFailureRetryable({ ...failure, recovery: "retryTask", effect: "notStarted" }), false);
    }
  });
  await assertContractCase("P10REFLECTIONHISTORY-01/FR-RUNTIME-008: exact typed history failure survives wrappers without authorizing automatic replay", () => {
    for (const accepted of [false, true]) {
      const failure = backendExecutionFailure({ category: "PROVIDER_HISTORY_INVALID", cause: "PERSISTENT_BACKEND_PROVIDER_HISTORY_INVALID",
        accepted, identity: { taskId: "task", attemptId: "attempt", sessionId: "session" } });
      assert.equal(providerHistoryInvalid(failure), true);
      assert.equal(failure.stage, "execution");
      assert.equal(failure.effect, accepted ? "uncertain" : "notStarted");
      assert.equal(failure.recovery, "none");
      assert.equal(executionFailureRetryable(failure), false);
      const wrapped = runtimeExecutionFailure(new Error("OUTER_FAILURE", { cause: new ExecutionFailureError(failure) }),
        { cause: "UNKNOWN", stage: "transport", effect: "uncertain", recovery: "reconcile", identity: {} });
      assert.deepEqual(executionFailureOf(wrapped), failure);
    }
    assert.equal(providerHistoryInvalid(undefined), false);
    for (const cause of ["PERSISTENT_BACKEND_CONFIGURATION_INVALID", "CUSTOM_MODEL_HTTP_400", "CUSTOM_MODEL_REASONING_HISTORY_INVALID",
      "PREFIX_PERSISTENT_BACKEND_PROVIDER_HISTORY_INVALID", "PERSISTENT_BACKEND_PROVIDER_HISTORY_INVALID_EXTRA"]) {
      assert.equal(providerHistoryInvalid({ cause }), false, "only the canonical typed failure invalidates saved history");
    }
  });
  await assertContractCase("FR-RUNTIME-003/008: typed failures preserve actual causes through wrappers without granting a new retry budget", () => {
    for (const category of ["AUTHENTICATION_REQUIRED", "INVALID_REQUEST", "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE", "CANCELLED", "USER_CANCELLED", "MODEL_UNSUPPORTED"]) {
      const failure = backendExecutionFailure({ category, cause: `PERSISTENT_BACKEND_${category}`, accepted: false,
        identity: { taskId: "task", attemptId: "attempt", sessionId: "session" } });
      const wrapped = runtimeExecutionFailure(new Error("OUTER_FAILURE", { cause: new ExecutionFailureError(failure) }),
        { cause: "SHOULD_NOT_RECLASSIFY", stage: "transport", effect: "uncertain", recovery: "reconcile", identity: {} });
      assert.deepEqual(executionFailureOf(wrapped), failure);
      assert.equal(failure.recovery, "none");
      assert.equal(executionFailureRetryable(failure), false);
    }
    for (const accepted of [false, true]) {
      const failure = backendExecutionFailure({ category: "AUTHENTICATION_REQUIRED", cause: "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED",
        accepted, identity: { taskId: "task", attemptId: "attempt" } });
      assert.equal(failure.stage, accepted ? "execution" : "admission");
      assert.equal(failure.effect, accepted ? "uncertain" : "notStarted");
      assert.equal(failure.recovery, "none");
      assert.equal(executionFailureRetryable(failure), false);
    }
    const report = { version: 1, cause: "AGENT_BRIDGE_UPDATE_MISSING", stage: "reporting", effect: "completed", recovery: "continueReporting",
      identity: { taskId: "task", attemptId: "attempt" }, budget: { owner: "reporting", attemptsUsed: 1, maximumAttempts: 2 } };
    assert.equal(executionFailureRetryable(parseExecutionFailure(report)), true);
    assert.equal(executionFailureRetryable(parseExecutionFailure({ ...report, budget: { ...report.budget, attemptsUsed: 2 } })), false);
    for (const invalid of [{ ...report, effect: "uncertain" }, { ...report, stage: "execution" }, { ...report, privateOutput: "forbidden" },
      { ...report, budget: { ...report.budget, attemptsUsed: 3 } }]) assert.throws(() => parseExecutionFailure(invalid), /EXECUTION_FAILURE_INVALID/);
    const stalled = backendExecutionFailure({ category: "SHELL_TOOL_TIMEOUT", cause: "PERSISTENT_BACKEND_SHELL_TOOL_TIMEOUT", accepted: true, identity: report.identity });
    assert.equal(stalled.stage, "execution");
    assert.equal(stalled.effect, "uncertain");
    assert.equal(stalled.recovery, "reconcile");
    assert.equal(executionFailureRetryable(stalled), false, "uncertain shell effects never authorize blind replay");
    const disconnected = backendExecutionFailure({ category: "CONNECTION_LOST", cause: "PERSISTENT_BACKEND_CONNECTION_LOST", accepted: true, identity: report.identity });
    assert.equal(disconnected.recovery, "reconcile");
    assert.equal(executionFailureRetryable(disconnected), false);
  });

  // Builds the persistent-session configuration used by this contract.
  function config(executionBackendId) {
    return {
      profile: {
        runtimeKind: "codex-cli",
        program: "codex",
        target: {
          runtimeKind: "codex-cli",
          packageOrBinaryVersion: "test",
          configurationDigest: "test",
          configuredModel: "user-configured",
        },
      },
      cwd: "C:\\workspace",
      env: {},
      role: "manager",
      sandbox: "read-only",
      executionBackendId,
      authority: {
        tenantId: "local",
        projectId: "project-1",
        taskId: "manager-1",
        attemptId: "attempt-1",
        workReceiptId: "receipt-1",
        correlationId: "correlation-1",
        logicalAgentId: "agent-m1",
      },
    };
  }

  // Builds a backend whose context pressure can be controlled by the test.
  function pressureBackend({
    tokenPressure = false,
    terminalAfterCheckpoint = false,
    terminalReceiptOnly = false,
    twoCheckpoints = false,
    checkpointFailures = 0,
  } = {}) {
    const starts = [];
    const sent = [];
    const cancels = [];
    return {
      starts,
      sent,
      cancels,

      // Returns the backend health observed by runtime admission.
      async health() {
        return {
          backendId: "acp-runtime",
          status: "ready",
          checkedAt: "2026-08-29T00:00:00.000Z",
        };
      },

      // Returns the exact backend capabilities admitted by this case.
      async capabilities() {
        return [{
          capabilityId: "ollama-model-32k",
          backendId: "acp-runtime",
          runtime: {
            family: "localModel",
            runtimeId: "ollama",
            version: "test",
          },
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
            usage: false,
            artifacts: false,
          },
          readiness: "ready",
          quality: "experimental",
        }];
      },

      // Starts the scripted backend session and records its request.
      async start(request) {
        starts.push(request);
        return {
          sessionId: "pressure-session",
          backendId: "acp-runtime",
          capabilityId: request.capabilityId,
          binding: request.binding,
          initialReceipt: request.receipt,
          lifecycle: "active",
        };
      },
      // Streams the scripted backend events for this session.
      async *events() {
        const base = {
          schemaVersion: "orchestra.agent-backend.v1",
          backendId: "acp-runtime",
          sessionId: "pressure-session",
          observedAt: "2026-08-29T00:00:00.000Z",
          binding: starts[0].binding,
          receipt: starts[0].receipt,
        };
        yield {
          ...base,
          eventId: "pressure-1",
          sequence: 1,
          type: "SessionStarted",
          capabilityId: "ollama-model-32k",
        };
        if (terminalReceiptOnly) {
          yield { ...base, eventId: "bridge-terminal", sequence: 2,
            type: "TerminalNotificationAccepted", inputId: "request:turn-pressure", kind: "submission" };
          yield { ...base, eventId: "late-provider-failure", sequence: 3,
            type: "TaskFailed", inputId: "request:turn-pressure", code: "ACP_RUNTIME_FAILURE",
            retryable: false, summaryCode: "provider-continued-after-terminal" };
          return;
        }
        if (tokenPressure) {
          yield {
            ...base,
            eventId: "pressure-usage",
            sequence: 2,
            type: "UsageReported",
            inputId: "request:turn-pressure",
            inputTokens: 29_000,
            outputTokens: 900,
            cacheReadTokens: 0,
          };
        }
        const offset = tokenPressure ? 1 : 0;
        yield {
          ...base,
          eventId: "pressure-2",
          sequence: 2 + offset,
          type: "ToolStarted",
          inputId: "request:turn-pressure",
          toolCallId: "work-1",
          toolName: "shell",
          toolCategory: "execute",
        };
        yield {
          ...base,
          eventId: "pressure-3",
          sequence: 3 + offset,
          type: "ToolCompleted",
          inputId: "request:turn-pressure",
          toolCallId: "work-1",
          outcome: "succeeded",
          artifactRefs: [],
        };
        yield {
          ...base,
          eventId: "pressure-4",
          sequence: 4 + offset,
          type: "ToolStarted",
          inputId: "working-set:turn-pressure:1",
          toolCallId: "checkpoint-1",
          toolName: "mcp__orchestra__checkpoint_working_set",
          toolCategory: "other",
        };
        yield {
          ...base,
          eventId: "pressure-5",
          sequence: 5 + offset,
          type: "ToolCompleted",
          inputId: "working-set:turn-pressure:1",
          toolCallId: "checkpoint-1",
          outcome: checkpointFailures > 0 ? "failed" : "succeeded",
          artifactRefs: [],
        };
        let nextSequence = 6 + offset;
        if (checkpointFailures > 0) {
          yield {
            ...base,
            eventId: "pressure-checkpoint-correction-started",
            sequence: nextSequence++,
            type: "ToolStarted",
            inputId: "working-set:turn-pressure:2",
            toolCallId: "checkpoint-correction",
            toolName: "mcp__orchestra__checkpoint_working_set",
            toolCategory: "other",
          };
          yield {
            ...base,
            eventId: "pressure-checkpoint-correction-completed",
            sequence: nextSequence++,
            type: "ToolCompleted",
            inputId: "working-set:turn-pressure:2",
            toolCallId: "checkpoint-correction",
            outcome: checkpointFailures > 1 ? "failed" : "succeeded",
            artifactRefs: [],
          };
        }
        if (twoCheckpoints) {
          yield {
            ...base,
            eventId: "pressure-work-2-started",
            sequence: nextSequence++,
            type: "ToolStarted",
            inputId: "working-set:turn-pressure:1",
            toolCallId: "work-2",
            toolName: "shell",
            toolCategory: "execute",
          };
          yield {
            ...base,
            eventId: "pressure-work-2-completed",
            sequence: nextSequence++,
            type: "ToolCompleted",
            inputId: "working-set:turn-pressure:1",
            toolCallId: "work-2",
            outcome: "succeeded",
            artifactRefs: [],
          };
          yield {
            ...base,
            eventId: "pressure-checkpoint-2-started",
            sequence: nextSequence++,
            type: "ToolStarted",
            inputId: "working-set:turn-pressure:2",
            toolCallId: "checkpoint-2",
            toolName: "mcp__orchestra__checkpoint_working_set",
            toolCategory: "other",
          };
          yield {
            ...base,
            eventId: "pressure-checkpoint-2-completed",
            sequence: nextSequence++,
            type: "ToolCompleted",
            inputId: "working-set:turn-pressure:2",
            toolCallId: "checkpoint-2",
            outcome: "succeeded",
            artifactRefs: [],
          };
        }
        if (terminalAfterCheckpoint) {
          yield {
            ...base,
            eventId: "pressure-terminal-started",
            sequence: nextSequence++,
            type: "ToolStarted",
            inputId: "working-set:turn-pressure:1",
            toolCallId: "terminal-1",
            toolName: "orchestra_notify_completion",
            toolCategory: "other",
          };
          yield {
            ...base,
            eventId: "pressure-terminal-completed",
            sequence: nextSequence++,
            type: "ToolCompleted",
            inputId: "working-set:turn-pressure:1",
            toolCallId: "terminal-1",
            outcome: "succeeded",
            artifactRefs: [],
          };
          yield {
            ...base,
            eventId: "pressure-should-not-be-observed",
            sequence: nextSequence++,
            type: "TaskFailed",
            inputId: "working-set:turn-pressure:1",
            code: "ACP_RUNTIME_FAILURE",
            retryable: true,
            summaryCode: "provider-continued-after-terminal",
          };
          return;
        }
        yield {
          ...base,
          eventId: "pressure-6",
          sequence: nextSequence++,
          type: "MessageDelta",
          inputId: "working-set:turn-pressure:1",
          messageId: "answer-1",
          text: "done",
          provisional: true,
        };
        yield {
          ...base,
          eventId: "pressure-7",
          sequence: nextSequence++,
          type: "TaskCompleted",
          inputId: "working-set:turn-pressure:1",
          summaryCode: "completed",
          result: {},
        };
      },

      // Records input sent to the scripted backend session.
      async send(sessionId, input) { sent.push({ sessionId, input }); },

      // Records cancellation of the scripted backend session.
      async cancel(sessionId) { cancels.push(sessionId); },

      // Records resumption of the scripted backend session.
      async resume() { throw new Error("not used"); },

      // Releases the fixture session or runtime at this lifecycle boundary.
      async close() {},
    };
  }

  // Builds a backend with externally controlled shutdown checkpoints.
  function controlledShutdownBackend({ stallTool = false, hangSend = false } = {}) {
    const starts = [];
    const sent = [];
    const closed = [];
    const toolStarted = deferred();
    const toolCompletion = deferred();
    const checkpointRequested = deferred();
    const sendStarted = deferred();
    const sendRelease = deferred();
    let isClosed = false;
    return {
      starts,
      sent,
      closed,
      toolStarted: toolStarted.promise,
      checkpointRequested: checkpointRequested.promise,
      sendStarted: sendStarted.promise,
      completeTool: () => toolCompletion.resolve(),

      // Returns the backend health observed by runtime admission.
      async health() {
        return {
          backendId: "acp-runtime",
          status: "ready",
          checkedAt: "2026-08-29T00:00:00.000Z",
        };
      },

      // Returns the exact backend capabilities admitted by this case.
      async capabilities() {
        return (await pressureBackend().capabilities());
      },

      // Starts the scripted backend session and records its request.
      async start(request) {
        starts.push(request);
        return {
          sessionId: "shutdown-session",
          backendId: "acp-runtime",
          capabilityId: request.capabilityId,
          binding: request.binding,
          initialReceipt: request.receipt,
          lifecycle: "active",
        };
      },
      // Streams the scripted backend events for this session.
      async *events() {
        const base = {
          schemaVersion: "orchestra.agent-backend.v1",
          backendId: "acp-runtime",
          sessionId: "shutdown-session",
          observedAt: "2026-08-29T00:00:00.000Z",
          binding: starts[0].binding,
          receipt: starts[0].receipt,
        };
        yield {
          ...base,
          eventId: "shutdown-1",
          sequence: 1,
          type: "SessionStarted",
          capabilityId: "ollama-model-32k",
        };
        toolStarted.resolve();
        yield {
          ...base,
          eventId: "shutdown-2",
          sequence: 2,
          type: "ToolStarted",
          inputId: "request:turn-controlled-shutdown",
          toolCallId: "work-1",
          toolName: "remote-operation",
          toolCategory: "execute",
        };
        await toolCompletion.promise;
        if (isClosed) return;
        yield {
          ...base,
          eventId: "shutdown-3",
          sequence: 3,
          type: "ToolCompleted",
          inputId: "request:turn-controlled-shutdown",
          toolCallId: "work-1",
          outcome: "succeeded",
          artifactRefs: [],
        };
        await checkpointRequested.promise;
        if (isClosed) return;
        yield {
          ...base,
          eventId: "shutdown-4",
          sequence: 4,
          type: "ToolStarted",
          inputId: "working-set:turn-controlled-shutdown:1",
          toolCallId: "checkpoint-1",
          toolName: "mcp__orchestra__checkpoint_working_set",
          toolCategory: "other",
        };
        yield {
          ...base,
          eventId: "shutdown-5",
          sequence: 5,
          type: "ToolCompleted",
          inputId: "working-set:turn-controlled-shutdown:1",
          toolCallId: "checkpoint-1",
          outcome: "succeeded",
          artifactRefs: [],
        };
      },

      // Records input sent to the scripted backend session.
      async send(sessionId, input) {
        sent.push({ sessionId, input });
        sendStarted.resolve();
        if (hangSend) await sendRelease.promise;
        checkpointRequested.resolve();
      },

      // Records cancellation of the scripted backend session.
      async cancel() {},

      // Records resumption of the scripted backend session.
      async resume() { throw new Error("not used"); },

      // Releases the fixture session or runtime at this lifecycle boundary.
      async close(sessionId) {
        isClosed = true;
        closed.push(sessionId);
        if (stallTool) toolCompletion.resolve();
        sendRelease.resolve();
        checkpointRequested.resolve();
      },
    };
  }

  // Creates an externally resolvable gate for deterministic ordering.
  function deferred() {
    let resolve;
    const promise = new Promise((accept) => { resolve = accept; });
    return { promise, resolve };
  }

  // Builds the baseline scripted backend used by session contracts.
  function fakeBackend() {
    const starts = [];
    return {
      starts,

      // Returns the backend health observed by runtime admission.
      async health() {
        return {
          backendId: "acp-runtime",
          status: "ready",
          checkedAt: "2026-08-18T00:00:00.000Z",
        };
      },

      // Returns the exact backend capabilities admitted by this case.
      async capabilities() {
        return [{
          capabilityId: "acp-codex",
          backendId: "acp-runtime",
          runtime: {
            family: "externalHarness",
            runtimeId: "codex",
            version: "test",
          },
          modelId: null,
          observedAt: "2026-08-18T00:00:00.000Z",
          contextWindowTokens: null,
          tools: [],
          permissions: ["workspaceRead"],
          approvalModes: ["never"],
          workspace: { access: "readOnly", isolatedWorktree: true },
          supports: {
            send: true,
            cancel: true,
            resume: false,
            toolEvents: false,
            approvals: false,
            usage: true,
            artifacts: false,
          },
          readiness: "ready",
          quality: "experimental",
        }];
      },

      // Starts the scripted backend session and records its request.
      async start(request) {
        starts.push(request);
        return {
          sessionId: "backend-session-1",
          backendId: "acp-runtime",
          capabilityId: request.capabilityId,
          binding: request.binding,
          initialReceipt: request.receipt,
          lifecycle: "active",
        };
      },
      // Streams the scripted backend events for this session.
      async *events() {
        const base = {
          schemaVersion: "orchestra.agent-backend.v1",
          eventId: "event-1",
          backendId: "acp-runtime",
          sessionId: "backend-session-1",
          sequence: 1,
          observedAt: "2026-08-18T00:00:00.000Z",
          binding: starts[0].binding,
          receipt: starts[0].receipt,
        };
        yield { ...base, type: "SessionStarted", capabilityId: "acp-codex" };
        yield {
          ...base,
          eventId: "event-2",
          sequence: 2,
          type: "PublicCommentaryDelta",
          inputId: "request:turn-1",
          messageId: "commentary-1",
          text: "I am checking the repository before returning the result.",
          provisional: true,
        };
        yield {
          ...base,
          eventId: "event-3",
          sequence: 3,
          type: "ToolStarted",
          inputId: "request:turn-1",
          toolCallId: "tool-1",
          toolName: "provider.raw.shell",
          toolCategory: "execute",
        };
        yield {
          ...base,
          eventId: "event-4",
          sequence: 4,
          type: "ToolCompleted",
          inputId: "request:turn-1",
          toolCallId: "tool-1",
          outcome: "succeeded",
          artifactRefs: [],
        };
        yield {
          ...base,
          eventId: "event-5",
          sequence: 5,
          type: "MessageDelta",
          inputId: "request:turn-1",
          messageId: "message-commentary",
          text: "I have completed the checks and will return the decision.",
          provisional: true,
        };
        yield {
          ...base,
          eventId: "event-6",
          sequence: 6,
          type: "MessageDelta",
          inputId: "request:turn-1",
          messageId: "message-result",
          text: '{"kind":"conversation"}',
          provisional: true,
        };
        yield {
          ...base,
          eventId: "event-7",
          sequence: 7,
          type: "UsageReported",
          inputId: "request:turn-1",
          inputTokens: 12,
          outputTokens: 4,
          cacheReadTokens: 2,
        };
        yield {
          ...base,
          eventId: "event-8",
          sequence: 8,
          type: "TaskCompleted",
          inputId: "request:turn-1",
          summaryCode: "completed",
          result: {},
        };
      },

      // Records input sent to the scripted backend session.
      async send() {},

      // Records cancellation of the scripted backend session.
      async cancel() {},

      // Records resumption of the scripted backend session.
      async resume() { throw new Error("not used"); },

      // Releases the fixture session or runtime at this lifecycle boundary.
      async close() {},
    };
  }
  await assertContractCase("P10DUALAGENT-02/ADR-393: a turn sends its full prompt only when the native conversation changed since the session's last turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-conversation-identity-"));
    const backend = fakeBackend();
    const originalEvents = backend.events.bind(backend);
    backend.events = async function* () {
      for await (const event of originalEvents()) yield { ...event, receipt: backend.starts.at(-1).receipt };
    };
    let conversation = "conversation-1";
    const opened = [];
    backend.conversationIdentity = async ({ binding, cwd, open }) => { if (open === true) opened.push({ binding, cwd }); return conversation; };
    const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open({ ...config("acp-runtime"), cwd: root });
    const turn = (ordinal, fresh) => ({ prompt: `delta prompt ${ordinal}`, ...(fresh ? { freshPrompt: `full prompt ${ordinal}` } : {}),
      clientTurnId: `turn-${ordinal}`, timeoutMs: 5_000 });
    try {
      await session.runTurn(turn(1, false));
      await session.runTurn(turn(2, true));
      conversation = "conversation-2";
      await session.runTurn(turn(3, true));
      await session.runTurn(turn(4, true));
      backend.conversationIdentity = async () => { throw new Error("HOST_UNAVAILABLE"); };
      await session.runTurn(turn(5, true));
      const sent = backend.starts.map(({ instruction }) => instruction);
      assert.match(sent[0], /delta prompt 1/u);
      assert.match(sent[1], /delta prompt 2/u, "the same conversation gets the delta");
      assert.match(sent[2], /full prompt 3/u, "a conversation the runtime replaced gets the full prompt");
      assert.doesNotMatch(sent[2], /delta prompt 3/u);
      assert.match(sent[3], /delta prompt 4/u, "the replacement is the next turn's baseline");
      assert.match(sent[4], /full prompt 5/u, "an identity the backend cannot read proves nothing, so the full prompt goes");
      assert.equal(opened.length, 3, "only turns that carry a full prompt open the conversation first");
      assert.deepEqual(opened[0], { cwd: root, binding: { tenantId: "local", projectId: "project-1", taskId: "manager-1", attemptId: "attempt-1",
        workReceiptId: "receipt-1" } });
    } finally { await session.close(); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("ADR-394: a later attempt patches the conversation an earlier attempt ran in; a replaced one gets the full prompt and every image", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-attempt-conversation-"));
    const held = "a".repeat(64);
    const image = (digit) => ({ relativePath: `inputs/${digit}.png`, mediaType: "image/png", byteLength: 10, contentDigest: `sha256:${digit.repeat(64)}` });
    const turn = (ordinal) => ({ prompt: `patch ${ordinal}`, freshPrompt: `full prompt ${ordinal}`, promptAttachments: [image("2")],
      freshPromptAttachments: [image("1"), image("2")], clientTurnId: `attempt-turn-${ordinal}`, timeoutMs: 5_000 });
    const open = (conversationIdentity) => {
      const backend = fakeBackend();
      const originalEvents = backend.events.bind(backend);
      backend.events = async function* () {
        for await (const event of originalEvents()) yield { ...event, receipt: backend.starts.at(-1).receipt };
      };
      let conversation = held;
      backend.conversationIdentity = async () => conversation;
      const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open({ ...config("acp-runtime"), cwd: root,
        providerConversation: { attemptId: "attempt-0", workReceiptId: "receipt-0", ...(conversationIdentity === undefined ? {} : { conversationIdentity }) } });
      return { backend, session, replace: () => { conversation = "b".repeat(64); } };
    };
    const seeded = open(held);
    try {
      await seeded.session.runTurn(turn(1));
      assert.match(seeded.backend.starts[0].instruction, /patch 1/u, "the conversation an earlier attempt ran in gets the patch");
      assert.deepEqual(seeded.backend.starts[0].promptAttachments.map(({ relativePath }) => relativePath), ["inputs/2.png"],
        "and only the images it does not hold yet");
      assert.equal(seeded.session.conversationIdentity, held);
      seeded.replace();
      await seeded.session.runTurn(turn(2));
      assert.match(seeded.backend.starts[1].instruction, /full prompt 2/u, "a conversation the runtime replaced gets the full prompt");
      assert.deepEqual(seeded.backend.starts[1].promptAttachments.map(({ relativePath }) => relativePath), ["inputs/1.png", "inputs/2.png"],
        "and every image");
      assert.equal(seeded.session.conversationIdentity, "b".repeat(64), "the next attempt patches the replacement");
    } finally { await seeded.session.close(); }
    const unknown = open(undefined);
    try {
      await unknown.session.runTurn(turn(3));
      assert.match(unknown.backend.starts[0].instruction, /full prompt 3/u, "an attempt that never recorded its conversation sends the full prompt");
    } finally { await unknown.session.close(); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("ADR-395/FR-REMOTE-001: a backend with a new conversation for each attempt gets the complete prompt when an attempt continues another's", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-attempt-conversation-"));
    const image = (digit) => ({ relativePath: `inputs/${digit}.png`, mediaType: "image/png", byteLength: 10, contentDigest: `sha256:${digit.repeat(64)}` });
    const turn = (ordinal) => ({ prompt: `patch ${ordinal}`, freshPrompt: `full prompt ${ordinal}`, promptAttachments: [image("2")],
      freshPromptAttachments: [image("1"), image("2")], clientTurnId: `remote-turn-${ordinal}`, timeoutMs: 5_000 });
    const open = (conversationPerAttempt, attemptId) => {
      const backend = fakeBackend();
      const originalEvents = backend.events.bind(backend);
      backend.events = async function* () {
        for await (const event of originalEvents()) yield { ...event, receipt: backend.starts.at(-1).receipt };
      };
      const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend,
        ...(conversationPerAttempt ? { conversationPerAttempt } : {}) }).open({ ...config("acp-runtime"), cwd: root,
        providerConversation: { attemptId, workReceiptId: `work-receipt:${attemptId}` } });
      return { backend, session };
    };
    const sessions = [];
    try {
      const retry = open(true, "attempt-0");
      sessions.push(retry.session);
      await retry.session.runTurn(turn(1));
      assert.equal(retry.backend.conversationIdentity, undefined, "the backend cannot name its conversation");
      assert.match(retry.backend.starts[0].instruction, /full prompt 1/u, "a retry runs in a new conversation, so it gets the complete prompt");
      assert.doesNotMatch(retry.backend.starts[0].instruction, /patch 1/u);
      assert.deepEqual(retry.backend.starts[0].promptAttachments.map(({ relativePath }) => relativePath), ["inputs/1.png", "inputs/2.png"],
        "and every image");
      const own = open(true, "attempt-1");
      sessions.push(own.session);
      await own.session.runTurn(turn(2));
      assert.match(own.backend.starts[0].instruction, /patch 2/u, "a turn in the attempt's own conversation keeps the patch");
      const named = open(false, "attempt-0");
      sessions.push(named.session);
      await named.session.runTurn(turn(3));
      assert.match(named.backend.starts[0].instruction, /patch 3/u, "other backends keep ADR-394's rule");
    } finally {
      for (const session of sessions) await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-400/FR-COST-003: after the runtime compacts the conversation, turns send the full prompt until the runtime has one, then patch it", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-compacted-conversation-"));
    const backend = fakeBackend();
    const originalEvents = backend.events.bind(backend);
    const compactedTurns = new Set();
    const undeliveredTurns = new Set();
    backend.events = async function* () {
      const receipt = backend.starts.at(-1).receipt;
      for await (const event of originalEvents()) {
        if (undeliveredTurns.has(backend.starts.length)) {
          // The runtime fails before this turn's prompt reaches it: no delivery and no turn activity.
          const { schemaVersion, backendId, sessionId, observedAt, binding } = event;
          yield { ...event, receipt };
          yield { schemaVersion, eventId: "event-undelivered", backendId, sessionId, sequence: 2, observedAt, binding, receipt,
            type: "TaskFailed", inputId: "request:turn-1", code: "ACP_RUNTIME_FAILURE", retryable: true, summaryCode: "acp-runtime-host-failed" };
          return;
        }
        if (event.type === "TaskCompleted" && compactedTurns.has(backend.starts.length)) {
          const { schemaVersion, backendId, sessionId, sequence, observedAt, binding, inputId } = event;
          yield { schemaVersion, eventId: "event-compacted", backendId, sessionId, sequence, observedAt, binding, receipt, type: "ContextCompacted", inputId };
        }
        yield { ...event, receipt };
      }
    };
    backend.conversationIdentity = async () => "conversation-1";
    const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open({ ...config("acp-runtime"), cwd: root });
    const turn = (ordinal, fresh = true) => ({ prompt: `${fresh ? "delta" : "complete"} prompt ${ordinal}`,
      ...(fresh ? { freshPrompt: `full prompt ${ordinal}` } : {}), clientTurnId: `compacted-turn-${ordinal}`, timeoutMs: 5_000 });
    try {
      await session.runTurn(turn(1, false));
      compactedTurns.add(2);
      await session.runTurn(turn(2));
      await session.runTurn(turn(3));
      await session.runTurn(turn(4));
      compactedTurns.add(5);
      await session.runTurn(turn(5));
      await session.runTurn(turn(6, false));
      await session.runTurn(turn(7));
      compactedTurns.add(8);
      await session.runTurn(turn(8));
      undeliveredTurns.add(9);
      await assert.rejects(session.runTurn(turn(9)), (error) => error.reasonCode === "PERSISTENT_BACKEND_ACP_RUNTIME_FAILURE");
      await session.runTurn(turn(10));
      await session.runTurn(turn(11));
      const sent = backend.starts.map(({ instruction }) => instruction);
      assert.match(sent[1], /delta prompt 2/u, "the compacting turn itself already started with the delta");
      assert.match(sent[2], /full prompt 3/u, "the turn after a compaction sends the full prompt");
      assert.doesNotMatch(sent[2], /delta prompt 3/u);
      assert.match(sent[3], /delta prompt 4/u, "the full prompt is the next turn's baseline again");
      assert.match(sent[5], /complete prompt 6/u, "a turn whose caller sent no delta sends its complete prompt");
      assert.match(sent[6], /delta prompt 7/u, "and that complete prompt is the baseline after the compaction");
      assert.match(sent[8], /full prompt 9/u);
      assert.match(sent[9], /full prompt 10/u, "a full prompt the runtime never received leaves the next turn full");
      assert.match(sent[10], /delta prompt 11/u, "until one arrives");
    } finally { await session.close(); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("ADR-115: checkpoint status reader accepts only exact loopback Task coordinates", async () => {
    const requestedUrls = [];

    const fetchImpl = async (url, init) => {
      requestedUrls.push({ url: String(url), init });
      return new Response(JSON.stringify({
        taskId: "task-1",
        checkpoint: {
          checkpointId: "checkpoint-1",
          sequence: 7,
        },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const ipv4Reader = attemptWorkingSetCheckpointStatusReader({
      base: "http://127.0.0.1:18080",
      token: "attempt-token",
      taskId: "task-1",
      fetchImpl,
    });
    const ipv6Reader = attemptWorkingSetCheckpointStatusReader({
      base: "http://[::1]:18080",
      token: "attempt-token",
      taskId: "task-1",
      fetchImpl,
    });

    assert.deepEqual(await ipv4Reader(), {
      checkpointId: "checkpoint-1",
      sequence: 7,
    });
    assert.deepEqual(await ipv6Reader(), {
      checkpointId: "checkpoint-1",
      sequence: 7,
    });
    assert.deepEqual(
      requestedUrls.map(({ url }) => url),
      [
        "http://127.0.0.1:18080/agent/v1/task/working-set",
        "http://[::1]:18080/agent/v1/task/working-set",
      ],
    );
    for (const { init } of requestedUrls) {
      assert.equal(init.headers.Authorization, "Bearer attempt-token");
      assert.equal(init.cache, "no-store");
      assert.ok(init.signal instanceof AbortSignal);
    }

    for (const base of [
      "https://127.0.0.1:18080",
      "http://192.0.2.1:18080",
      "http://agent@127.0.0.1:18080",
    ]) {
      assert.throws(
        () => attemptWorkingSetCheckpointStatusReader({
          base,
          token: "attempt-token",
          taskId: "task-1",
          fetchImpl,
        }),
        /TASK_WORKING_SET_STATUS_READER_INVALID/u,
      );
    }
  });

  await assertContractCase("ADR-115: checkpoint status reader fails closed on mismatched or malformed heads", async () => {

    const readerFor = (body, status = 200) =>
      attemptWorkingSetCheckpointStatusReader({
        base: "http://localhost:18080",
        token: "attempt-token",
        taskId: "task-1",
        fetchImpl: async () => new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      });

    await assert.rejects(
      readerFor({ taskId: "task-2", checkpoint: null })(),
      /TASK_WORKING_SET_STATUS_INVALID/u,
    );
    await assert.rejects(
      readerFor({
        taskId: "task-1",
        checkpoint: { checkpointId: "checkpoint-1", sequence: 0 },
      })(),
      /TASK_WORKING_SET_STATUS_INVALID/u,
    );
    await assert.rejects(
      readerFor({ code: "unavailable" }, 503)(),
      /TASK_WORKING_SET_STATUS_UNAVAILABLE/u,
    );
    assert.equal(await readerFor({ taskId: "task-1", checkpoint: null })(), null);
  });

  await assertContractCase("ADR-322/FR-RUNTIME-004/008: conversational continuation binds authority without scanning large workspace files", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manifest-preflight-"));
    const backend = fakeBackend();
    let closes = 0;
    backend.close = async () => { closes += 1; };
    const originalEvents = backend.events.bind(backend);
    backend.events = async function* () {
      for await (const event of originalEvents()) yield { ...event, receipt: backend.starts.at(-1).receipt };
    };
    const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open({ ...config("acp-runtime"), cwd: root });
    const turn = ordinal => ({ prompt: "Explain the current blocker.", clientTurnId: `turn-${ordinal}`, timeoutMs: 5_000 });
    try {
      await writeFile(join(root, "source.txt"), "Source.");
      await session.runTurn(turn(1));
      await mkdir(join(root, ".devdb"));
      const largePath = join(root, ".devdb", "database.bin");
      const large = await open(largePath, "wx");
      try { await large.truncate(64 * 1024 * 1024 + 1); } finally { await large.close(); }
      await session.runTurn(turn(2));
      assert.equal(backend.starts.length, 2, "database growth does not block continuation");
      assert.equal(backend.starts[1].manifest.workspace.initialHead, backend.starts[0].manifest.workspace.initialHead,
        "the virtual baseline identifies workspace custody, not file contents");
      assert.equal(closes, 0);
      const gitBackend = fakeBackend();
      const gitSession = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend: gitBackend }).open({
        ...config("acp-runtime"), cwd: root, role: "consultant", sandbox: "workspace-write",
        gitWorkspace: { repositoryId: "repository:retained", branch: "feature/retained", baseCommit: "a".repeat(40), fence: 1 },
      });
      try {
        await gitSession.runTurn(turn("git"));
        assert.equal(gitBackend.starts[0].manifest.workspace.baseSha, "a".repeat(40));
        assert.equal(gitBackend.starts[0].manifest.expectedEvidence.gitScope, "committedHead");
        assert.equal((await stat(largePath)).size, 64 * 1024 * 1024 + 1,
          "Git-backed startup preserves incidental database data");
      } finally { await gitSession.close(); }
      await mkdir(join(root, "node_modules"));
      const dependency = await open(join(root, "node_modules", "large.bin"), "wx");
      try { await dependency.truncate(64 * 1024 * 1024 + 1); } finally { await dependency.close(); }
      await session.runTurn(turn(3));
      assert.equal(backend.starts.length, 3, "subsequent turns remain usable with both database and dependency data present");
      assert.equal(backend.starts[1].manifest.workspace.baseSha, backend.starts[0].manifest.workspace.baseSha);
    } finally { await session.close(); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("FR-GIT-001/004/ADR-167: only local writable project Git manifests permit agent-selected branches", async () => {
    for (const mode of ["localGit", "readOnlyGit", "remoteGit", "conversation"]) {
      const backend = fakeBackend();
      const factory = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend });
      const base = config("acp-runtime");
      const session = factory.open({ ...base, role: "consultant", sandbox: mode === "readOnlyGit" ? "read-only" : "workspace-write",
        ...(mode === "conversation" ? {} : { gitWorkspace: { repositoryId: "repository:local", branch: "task/initial", baseCommit: "a".repeat(40), fence: 3, historyPolicy: "rewrite" } }),
        ...(mode === "remoteGit" ? { remoteExecution: {} } : {}) });
      try {
        await session.runTurn({ prompt: "Return one bounded decision", clientTurnId: `branch-${mode}`,
          contextReceiptId: "context-receipt-1", timeoutMs: 5_000 });
        const manifest = backend.starts[0].manifest;
        const workspace = manifest.workspace;
        assert.equal(manifest.expectedEvidence.gitScope, ["localGit", "readOnlyGit"].includes(mode) ? "committedHead" : undefined);
        assert.equal(workspace.branchSelection, mode === "localGit" ? "agent" : undefined);
        assert.equal(workspace.historyPolicy, mode === "localGit" ? "rewrite" : undefined);
        assert.equal(workspace.branch, mode === "conversation" ? "runtime/attempt-1" : "task/initial");
        // A real welcome page must fit writable Tasks; read-only Tasks retain their bound.
        const resultWithArtifact = (sizeBytes) => resultForManifest(manifest, { artifacts: [{
          artifactRef: "artifact:welcome-page", kind: "document", mediaType: "text/html",
          digest: `sha256:${"a".repeat(64)}`, sizeBytes,
        }] });
        if (mode === "readOnlyGit") {
          assert.equal(manifest.budgets.maxArtifactBytes, 1);
          assert.throws(() => validateAgentTaskResultEvidence(manifest, resultWithArtifact(2_966)), /exceed their budget/u);
        } else {
          assert.doesNotThrow(() => validateAgentTaskResultEvidence(manifest, resultWithArtifact(2_966)));
          assert.doesNotThrow(() => validateAgentTaskResultEvidence(manifest, resultWithArtifact(64 * 1024 * 1024)));
          assert.throws(() => validateAgentTaskResultEvidence(manifest, resultWithArtifact(64 * 1024 * 1024 + 1)), /exceed their budget/u);
        }
      } finally { await session.close(); }
    }
  });

  await assertContractCase("ADR-202/PM-124: native Manager instructions do not acquire the legacy first-action or JSON wrapper", async () => {
    const backend = fakeBackend();
    const factory = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend });
    const base = config("acp-runtime");
    const session = factory.open({ ...base, env: { ...base.env, ORCHESTRA_MANAGER_COMMANDS: "1" } });
    const prompt = "Use the overview; fetch missing facts as needed. Reply in prose.";
    const promptAttachments = [{ relativePath: "inputs/message/screenshot.png", mediaType: "image/png",
      byteLength: 67, contentDigest: `sha256:${"a".repeat(64)}` }];
    try {
      await session.runTurn({ prompt, promptAttachments, clientTurnId: "native-manager", contextReceiptId: "context-receipt-1", timeoutMs: 5000 });
      assert.equal(backend.starts[0].instruction, prompt);
      assert.equal(backend.starts[0].responseVisibility, "assistantVisible");
      assert.deepEqual(backend.starts[0].promptAttachments, promptAttachments);
    } finally { await session.close(); }
  });

  await assertContractCase("NFR-PERF-001: only the first live, visible text for this exact turn counts as output", async () => {
    for (const type of ["AssistantVisibleDelta", "PublicCommentaryDelta"]) {
      const backend = fakeBackend();
      const stream = backend.events;
      const observations = [];
      let phase;
      // A tool can precede any public prose. Never count structured data, replay, stale bindings or runtime errors.
      backend.events = async function* () {
        for await (const event of stream()) {
          if (event.type === "PublicCommentaryDelta") {
            for (const change of [
              { type: "ToolStarted", toolName: "shell", toolCallId: "first-tool" }, { type: "MessageDelta" }, { replayed: true }, { text: "  \n" },
              { messageId: "runtime-error:request:turn-1" }, { inputId: "request:turn-0" }, { sessionId: "another-session" },
              { binding: { ...event.binding, attemptId: "another-attempt" } },
            ]) {
              phase = change.type ?? "ignored";
              yield { ...event, ...change };
            }
            phase = type;
            yield { ...event, type };
            phase = "later";
          }
          yield event;
        }
      };
      const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open(config("acp-runtime"));
      try {
        const result = await session.runTurn({ clientTurnId: "turn-1", prompt: "Show progress.", timeoutMs: 5000,
          onFirstActivity: () => observations.push(phase),
          onFirstVisibleOutput: (...args) => { observations.push([phase, args]); throw new Error("timing unavailable"); } });
        assert.deepEqual(observations, ["ToolStarted", [type, []]]);
        assert.equal(result.finalMessage, '{"kind":"conversation"}');
      } finally { await session.close(); }
    }
  });

  await assertContractCase("FR-RUNTIME-008: a reset follows only the terminal backend error for this exact turn", async () => {
    const text = "Runtime error: Internal error: You've hit your session limit · resets 9:30pm (America/Los_Angeles)";
    for (const [name, change, terminal, expected] of [
      ["session", {}, {}, true],
      ["replayed", { replayed: true }, { replayed: true, code: "PROVIDER_RATE_LIMITED" }, true],
      ["quota", {}, { code: "PROVIDER_QUOTA_EXHAUSTED" }, true],
      ["ordinary", { messageId: "commentary" }, {}],
      ["assistant", { type: "AssistantVisibleDelta" }, {}],
      ["tool", { type: "ToolStarted", toolName: "shell", toolCallId: "tool-1" }, {}],
      ["earlier", { inputId: "request:turn-0", messageId: "runtime-error:request:turn-0" }, {}],
      ["other session", { sessionId: "other" }, {}],
      ["other attempt", {}, { binding: { attemptId: "other" } }],
      ["wrong terminal", {}, { inputId: "request:turn-2" }],
      ["cancelled", {}, { code: "CANCELLED" }],
      ["admission", {}, { code: "AUTHENTICATION_REQUIRED" }],
      ["unrelated", {}, {}],
    ]) {
      const backend = fakeBackend();
      const events = backend.events;
      backend.events = async function* () {
        for await (const event of events()) {
          if (event.type !== "PublicCommentaryDelta") { yield event; continue; }
          yield { ...event, text, messageId: "runtime-error:request:turn-1", ...change };
          if (name === "unrelated") yield event;
          yield { ...event, type: "TaskFailed", code: "ACP_RUNTIME_FAILURE", retryable: true, ...terminal };
          return;
        }
      };
      const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open(config("acp-runtime"));
      try {
        await assert.rejects(session.runTurn({ clientTurnId: "turn-1", prompt: "Check saved work.", timeoutMs: 5000 }), error => {
          const failure = parseExecutionFailure(executionFailureOf(error));
          if (expected) {
            assert.deepEqual(failure, {
              version: 1, stage: "execution", cause: "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED",
              effect: "uncertain", recovery: "reconcile", providerResetAt: "2026-08-18T04:30:00.000Z",
              identity: { taskId: "manager-1", attemptId: "attempt-1", sessionId: "backend-session-1" },
            }, name);
            assert.equal(executionFailureRetryable(failure), false);
          } else {
            assert.equal(failure.providerResetAt, undefined, name);
            assert.equal(failure.cause, `PERSISTENT_BACKEND_${terminal.code ?? "ACP_RUNTIME_FAILURE"}`, name);
          }
          return true;
        });
      } finally { await session.close(); }
    }
  });

  await assertContractCase("an explicitly selected backend completes a conversational turn through AgentBackend", async () => {
    const backend = fakeBackend();
    const publicActivity = new FakeAgentPublicActivityObserver();
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      acceptedBackendIds: ["openclaw-gateway"],
      backend,
      publicActivity,
    });
    const session = factory.open(config("acp-runtime"));
    let firstActivityCount = 0;
    let eventsObservedBeforeFirstActivity;

    const completion = await session.runTurn({
      prompt: "Return one bounded decision",
      clientTurnId: "turn-1",
      contextReceiptId: "context-receipt-1",
      outputSchemaJson: '{"type":"object","required":["kind"]}',
      timeoutMs: 5_000,
      onFirstActivity: () => {
        firstActivityCount += 1;
        eventsObservedBeforeFirstActivity = publicActivity.observations.map(
          ({ event }) => event.type,
        );
      },
    });

    assert.equal(completion.finalMessage, '{"kind":"conversation"}');
    assert.equal(completion.finalMessage.includes("checking the repository"), false);
    assert.equal(completion.usage.inputTokens, 12);
    assert.equal(completion.usage.outputTokens, 4);
    assert.equal(firstActivityCount, 1);
    assert.deepEqual(eventsObservedBeforeFirstActivity, ["SessionStarted"]);
    assert.equal(backend.starts.length, 1);
    assert.equal(backend.starts[0].binding.projectId, "project-1");
    assert.equal(backend.starts[0].receipt.contextReceiptId, "context-receipt-1");
    assert.equal(backend.starts[0].manifest.workspace.worktreePath, "C:\\workspace");
    assert.equal(backend.starts[0].manifest.budgets.maxArtifactBytes, 1);
    assert.match(backend.starts[0].instruction, /structured response contract/u);
    assert.match(backend.starts[0].instruction, /publish_progress/u);
    assert.match(
      backend.starts[0].instruction,
      /first action on this turn MUST be a publish_progress tool call/u,
    );
    assert.match(
      backend.starts[0].instruction,
      /before detailed analysis, repository inspection, search, reading files, edits, execution, or any other tool call/u,
    );
    assert.ok(
      backend.starts[0].instruction.indexOf("Orchestra first-visible-response contract") >
        backend.starts[0].instruction.indexOf("Orchestra structured response contract"),
    );
    assert.match(backend.starts[0].instruction, /"required":\["kind"\]/u);
    assert.notEqual(backend.starts[0].instruction, "Return one bounded decision");
    assert.equal(backend.starts[0].responseVisibility, "structuredProtocol");
    assert.deepEqual(
      publicActivity.observations.map(({ logicalAgentId, event }) => [
        logicalAgentId,
        event.type,
      ]),
      [
        ["agent-m1", "SessionStarted"],
        ["agent-m1", "PublicCommentaryDelta"],
        ["agent-m1", "ToolStarted"],
        ["agent-m1", "ToolCompleted"],
        ["agent-m1", "MessageDelta"],
        ["agent-m1", "MessageDelta"],
        ["agent-m1", "UsageReported"],
        ["agent-m1", "TaskCompleted"],
      ],
    );
  });

  await assertContractCase("P10COMPACTIONRECOVERY-01/FR-RUNTIME-008/UI-165: preparatory activity cannot acknowledge explicit input delivery", async () => {
    for (const outcome of ["legacy", "compaction-timeout", "delivered"]) {
      const backend = fakeBackend();
      const deliveries = [];
      if (outcome !== "legacy") backend.inputDeliveryMode = () => "explicit";
      const originalEvents = backend.events.bind(backend);
      backend.events = async function* () {
        for await (const event of originalEvents()) {
          if (outcome !== "legacy" && event.type === "ToolStarted") {
            assert.deepEqual(deliveries, [], "compaction commentary/tool activity is not authored prompt proof");
          }
          if (outcome === "delivered" && event.type === "ToolCompleted") {
            yield { ...event, type: "InputDelivered", inputId: backend.starts[0].requestId, delivery: "prompt" };
          }
          if (outcome === "compaction-timeout" && event.type === "TaskCompleted") {
            throw new AgentBackendError({ code: "TRANSPORT_FAILURE", detailCode: "COMPACTION_TIMEOUT",
              operation: "events", retryable: false, sessionId: event.sessionId });
          }
          yield event;
        }
      };
      const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open(config("acp-runtime"));
      try {
        const run = session.runTurn({ prompt: "Continue saved work", clientTurnId: "turn-1",
          contextReceiptId: "delivery-context", timeoutMs: 5000,
          onInputDelivered: (...delivery) => { deliveries.push(delivery); } });
        if (outcome === "compaction-timeout") {
          await assert.rejects(run, { reasonCode: "PERSISTENT_BACKEND_COMPACTION_TIMEOUT" });
          assert.deepEqual(deliveries, []);
        } else {
          await run;
          assert.equal(deliveries.length, 1, "genuine explicit delivery and legacy fallback each acknowledge once");
          assert.equal(deliveries[0][1], "prompt");
        }
      } finally { await session.close(); }
    }
  });

  await assertContractCase("ADR-115/NFR-REL-001: provider session close cannot hold owned runtime shutdown open", async () => {
    const backend = fakeBackend();
    let closeStarted = false;
    backend.close = async () => {
      closeStarted = true;
      await new Promise(() => undefined);
    };
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      backendSessionCloseTimeoutMs: 5,
    });
    const session = factory.open(config("acp-runtime"));
    await session.runTurn({
      prompt: "Return one bounded decision",
      clientTurnId: "turn-1",
      contextReceiptId: "context-receipt-1",
      timeoutMs: 5_000,
    });

    await session.close();

    assert.equal(closeStarted, true);
  });

  await assertContractCase("preserved OpenClaw selections migrate to the ACP implementation without launching OpenClaw", () => {
    const backend = fakeBackend();
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      acceptedBackendIds: ["openclaw-gateway"],
      backend,
    });
    assert.doesNotThrow(() => factory.open(config("openclaw-gateway")));
  });

  await assertContractCase("ADR-202/PM-126: consultants receive one task instruction and optional progress, consultations retain only their schema", async () => {
    const backend = fakeBackend();
    const factory = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend });
    const session = factory.open({ ...config("acp-runtime"), role: "consultant", sandbox: "workspace-write" });
    try {
      await session.runTurn({ prompt: "Complete the bounded Task", clientTurnId: "turn-consultant",
        contextReceiptId: "context-consultant", timeoutMs: 5000 });
      assert.equal(backend.starts[0].instruction, "Complete the bounded Task");
      assert.equal(backend.starts[0].responseVisibility, "assistantVisible");
    } finally { await session.close(); }
    const consultation = factory.open({ ...config("acp-runtime"), role: "consultant", sandbox: "read-only" });
    try {
      await consultation.runTurn({ prompt: "Answer this read-only question", clientTurnId: "consultation",
        contextReceiptId: "consultation-context", outputSchemaJson: '{"type":"object"}', timeoutMs: 5000 });
      assert.match(backend.starts.at(-1).instruction, /Return one JSON value/);
      assert.match(backend.starts.at(-1).instruction, /"type":"object"/);
      assert.doesNotMatch(backend.starts.at(-1).instruction, /notify_completion|publish_progress|first action/);
    } finally { await consultation.close(); }
  });

  await assertContractCase("typed backend failures retain their content-free reason at the persistent session boundary", async () => {
    const backend = fakeBackend();
    backend.start = async () => {
      throw new AgentBackendError({
        code: "PROTOCOL_FAILURE",
        operation: "start",
        retryable: false,
        sessionId: "backend-session-failed",
      });
    };
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
    });
    const session = factory.open(config("acp-runtime"));

    await assert.rejects(
      () => session.runTurn({
        prompt: "Return one bounded decision",
        clientTurnId: "turn-failed",
        contextReceiptId: "context-receipt-failed",
        outputSchemaJson: '{"type":"object","required":["kind"]}',
        timeoutMs: 5_000,
      }),
      (error) => {
        assert.equal(error.name, "PersistentCodingAgentSessionError");
        assert.equal(error.reasonCode, "PERSISTENT_BACKEND_PROTOCOL_FAILURE");
        assert.equal(error.diagnostic.runtimeSessionId, "backend-session-failed");
        assert.equal(error.failure.effect, "uncertain");
        assert.equal(error.failure.recovery, "reconcile");
        assert.equal(error.failure.identity.taskId, config("acp-runtime").authority.taskId);
        assert.equal(error.failure.identity.attemptId, config("acp-runtime").authority.attemptId);
        return true;
      },
    );
  });

  await assertContractCase("ADR-151: persistent turns retain byte overflow diagnostics without an automatic retry", async () => {
    const backend = fakeBackend();
    let starts = 0;
    const counters = { requestFrameBytes: 262_145, requestFrameByteLimit: 262_144 };
    backend.start = async () => { starts += 1; throw new AgentBackendError({ code: "PROTOCOL_FAILURE",
      detailCode: "REQUEST_FRAME_TOO_LARGE", operation: "start", retryable: false, counters }); };
    const factory = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend });
    const session = factory.open(config("acp-runtime"));
    await assert.rejects(session.runTurn({ prompt: "bounded", clientTurnId: "turn-size", contextReceiptId: "receipt:size", timeoutMs: 5000 }), (error) => {
      assert.equal(error.reasonCode, "PERSISTENT_BACKEND_REQUEST_FRAME_TOO_LARGE");
      assert.deepEqual(error.diagnostic.counters, counters);
      assert.equal(error.failure.stage, "admission");
      assert.equal(error.failure.recovery, "none");
      return true;
    });
    assert.equal(starts, 1);
    const failed = fakeBackend();
    const originalEvents = failed.events.bind(failed);
    const eventCounters = { eventFrameBytes: 464_768, eventFrameByteLimit: 262_144 };
    failed.events = async function* () {
      for await (const event of originalEvents()) {
        yield event;
        yield { ...event, eventId: "event-failed", sequence: 2, type: "TaskFailed",
          inputId: "request:turn-1", code: "ACP_RUNTIME_EVENT_FRAME_TOO_LARGE", retryable: false,
          summaryCode: "acp-runtime-host-failed", counters: eventCounters };
        return;
      }
    };
    const failedSession = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend: failed })
      .open(config("acp-runtime"));
    await assert.rejects(failedSession.runTurn({ prompt: "bounded", clientTurnId: "turn-1", contextReceiptId: "receipt:size", timeoutMs: 5000 }), (error) => {
      assert.equal(error.reasonCode, "PERSISTENT_BACKEND_ACP_RUNTIME_EVENT_FRAME_TOO_LARGE");
      assert.deepEqual(error.diagnostic.counters, eventCounters);
      return true;
    });
  });

  await assertContractCase("P10FAILEDHOSTSTOP-01/FR-RUNTIME-008: Stop joins the exact Manager or subagent consumer after verified native cleanup", async () => {
    for (const role of ["manager", "consultant"]) {
      for (const joinTimesOut of [false, true]) {
        const backend = fakeBackend();
        const entered = deferred(), cancelled = deferred(), nativeStopped = deferred(), consumerRelease = deferred();
        const cancels = [];
        backend.events = async function* () {
          entered.resolve();
          await consumerRelease.promise;
          yield { schemaVersion: "orchestra.agent-backend.v1", eventId: "failed-native-turn", sequence: 1,
            backendId: "acp-runtime", sessionId: "backend-session-1", observedAt: "2026-10-02T00:00:00.000Z",
            binding: backend.starts[0].binding, receipt: backend.starts[0].receipt, type: "TaskFailed",
            inputId: "request:turn-stop", code: "COMPACTION_TIMEOUT", retryable: false, summaryCode: "native-failed" };
        };
        backend.cancel = async (sessionId) => { cancels.push(sessionId); cancelled.resolve(); await nativeStopped.promise; };
        const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend,
          backendSessionCloseTimeoutMs: 17 }).open({ ...config("acp-runtime"), role });
        const run = session.runTurn({ prompt: "bounded work", clientTurnId: "turn-stop", contextReceiptId: "receipt:stop", timeoutMs: 10_000 });
        const failed = assert.rejects(run, { reasonCode: "PERSISTENT_BACKEND_COMPACTION_TIMEOUT" });
        await entered.promise;
        const nativeSetTimeout = globalThis.setTimeout;
        const joinScheduled = deferred();
        let expireJoin;
        globalThis.setTimeout = (callback, delay, ...args) => {
          if (delay !== 17) return nativeSetTimeout(callback, delay, ...args);
          expireJoin = () => callback(...args);
          joinScheduled.resolve();
          return nativeSetTimeout(callback, 2 ** 31 - 1, ...args).unref();
        };
        try {
          let stopped = false;
          const stop = session.interrupt().then(() => { stopped = true; });
          await cancelled.promise;
          assert.equal(stopped, false, "a native cancellation request is not settlement");
          nativeStopped.resolve();
          await joinScheduled.promise;
          assert.equal(stopped, false, "verified cleanup still joins the captured consumer");
          if (joinTimesOut) {
            expireJoin();
            await assert.rejects(stop, { reasonCode: "PERSISTENT_BACKEND_CANCEL_SETTLEMENT_UNCONFIRMED" });
            assert.equal(stopped, false);
          }
          consumerRelease.resolve();
          await failed;
          if (!joinTimesOut) await stop;
          // The terminal failure remains addressable for cleanup even after
          // the consumer cleared its active receipt. It cannot start another turn.
          await session.interrupt();
          assert.deepEqual(cancels, ["backend-session-1", "backend-session-1"]);
          assert.equal(backend.starts.length, 1);
        } finally {
          globalThis.setTimeout = nativeSetTimeout;
          nativeStopped.resolve(); consumerRelease.resolve();
          await failed;
          await session.close();
        }
      }
    }
  });

  await assertContractCase("FR-RUNTIME-008: turn timeout settles even when backend cancellation cannot close its event iterator", async () => {
    const backend = fakeBackend();
    const cancels = [];
    let iteratorReturnCalls = 0;
    backend.events = () => ({
      // Returns this scripted source as its async iterator.
      [Symbol.asyncIterator]() { return this; },

      // Waits indefinitely so the bounded timeout path can win.
      next() { return new Promise(() => undefined); },

      // Closes the scripted async iterator during cleanup.
      return() {
        iteratorReturnCalls += 1;
        return Promise.resolve({ done: true, value: undefined });
      },
    });
    backend.cancel = async (sessionId) => { cancels.push(sessionId); };
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
    });
    const session = factory.open(config("acp-runtime"));
    const startedAt = Date.now();

    await assert.rejects(
      session.runTurn({
        prompt: "Return one bounded decision",
        clientTurnId: "turn-hung-events",
        contextReceiptId: "context-hung-events",
        timeoutMs: 20,
      }),
      (error) => {
        assert.equal(error.name, "PersistentCodingAgentSessionError");
        assert.equal(error.reasonCode, "PERSISTENT_TURN_TIMEOUT");
        assert.equal(error.diagnostic.runtimeSessionId, "backend-session-1");
        return true;
      },
    );

    assert.ok(Date.now() - startedAt < 1_000);
    assert.deepEqual(cancels, ["backend-session-1"]);
    assert.equal(iteratorReturnCalls, 1);
    await session.close();
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: turn timeout bounds an ordinary checkpoint send that never acknowledges", async () => {
    const backend = pressureBackend({ tokenPressure: true });
    backend.send = async (sessionId, input) => {
      backend.sent.push({ sessionId, input });
      await new Promise(() => undefined);
    };
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 24,
        maximumElapsedMsWithoutCheckpoint: 60_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });
    const startedAt = Date.now();

    await assert.rejects(
      session.runTurn({
        prompt: "Complete the bounded Task",
        clientTurnId: "turn-pressure",
        contextReceiptId: "context-pressure",
        timeoutMs: 20,
      }),
      (error) => {
        assert.equal(error.name, "PersistentCodingAgentSessionError");
        assert.equal(error.reasonCode, "PERSISTENT_TURN_TIMEOUT");
        assert.equal(error.diagnostic.runtimeSessionId, "pressure-session");
        return true;
      },
    );

    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(backend.sent.length, 1);
    assert.deepEqual(backend.cancels, ["pressure-session"]);
    await session.close();
  });

  await assertContractCase("FR-RUNTIME-008: turn timeout bounds public activity projection that never settles", async () => {
    const backend = fakeBackend();
    const cancels = [];
    backend.cancel = async (sessionId) => { cancels.push(sessionId); };
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      publicActivity: {

        // Records the lifecycle observation emitted by the runtime.
        async observe() { await new Promise(() => undefined); },
      },
    });
    const session = factory.open(config("acp-runtime"));
    const startedAt = Date.now();

    await assert.rejects(
      session.runTurn({
        prompt: "Return one bounded decision",
        clientTurnId: "turn-hung-public-activity",
        contextReceiptId: "context-hung-public-activity",
        timeoutMs: 20,
      }),
      (error) => {
        assert.equal(error.name, "PersistentCodingAgentSessionError");
        assert.equal(error.reasonCode, "PERSISTENT_TURN_TIMEOUT");
        assert.equal(error.diagnostic.runtimeSessionId, "backend-session-1");
        return true;
      },
    );

    assert.ok(Date.now() - startedAt < 1_000);
    assert.deepEqual(cancels, ["backend-session-1"]);
    await session.close();
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: turn timeout bounds terminal cancellation that never settles", async () => {
    const backend = pressureBackend({ terminalAfterCheckpoint: true });
    backend.cancel = async (sessionId) => {
      backend.cancels.push(sessionId);
      await new Promise(() => undefined);
    };
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 1,
        maximumElapsedMsWithoutCheckpoint: 60_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });
    const startedAt = Date.now();

    await assert.rejects(
      session.runTurn({
        prompt: "Complete the bounded Task",
        clientTurnId: "turn-pressure",
        contextReceiptId: "context-pressure",
        timeoutMs: 50,
      }),
      (error) => {
        assert.equal(error.name, "PersistentCodingAgentSessionError");
        assert.equal(error.reasonCode, "PERSISTENT_TURN_TIMEOUT");
        assert.equal(error.diagnostic.runtimeSessionId, "pressure-session");
        return true;
      },
    );

    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(backend.sent.length, 1);
    assert.deepEqual(
      backend.cancels,
      ["pressure-session", "pressure-session"],
    );
    await session.close();
  });

  await assertContractCase("FR-RUNTIME-007: API and Ollama turns preserve the selected provider and exact model", async () => {
    for (const [runtimeKind, runtimeId, configuredModel] of [
      ["openrouter-api", "openrouter", "deepseek/deepseek-v4.1-flash"],
      ["ollama-local", "ollama", "deepseek-v4.1-flash:cloud"],
      ["nvidia-kimi-api", "nvidia", "moonshotai/kimi-k2.5"],
    ]) {
      for (const exactModelAvailable of [true, false]) {
        const backend = fakeBackend();
        const baseCapability = (await backend.capabilities())[0];
        const selectedCapability = {
          ...baseCapability,
          capabilityId: `${runtimeId}-selected`,
          runtime: { ...baseCapability.runtime, runtimeId },
          modelId: configuredModel,
        };
        backend.capabilities = async () => [
          { ...selectedCapability, capabilityId: `${runtimeId}-other`, modelId: "other-model" },
          { ...selectedCapability, capabilityId: `${runtimeId}-default`, modelId: null },
          ...(exactModelAvailable ? [selectedCapability] : []),
        ];
        const factory = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend });
        const base = config("acp-runtime");
        const session = factory.open({
          ...base,
          profile: { ...base.profile, runtimeKind, target: { ...base.profile.target, runtimeKind, configuredModel } },
        });
        const turn = { prompt: "Return one bounded decision", clientTurnId: "turn-1", contextReceiptId: "context-1", timeoutMs: 5_000 };
        if (exactModelAvailable) {
          const completion = await session.runTurn(turn);
          assert.equal(completion.finalMessage, '{"kind":"conversation"}');
          assert.equal(backend.starts[0].capabilityId, selectedCapability.capabilityId);
        } else {
          await assert.rejects(() => session.runTurn(turn), { reasonCode: "PERSISTENT_BACKEND_CAPABILITY_UNAVAILABLE" });
          assert.equal(backend.starts.length, 0);
        }
        await session.close();
      }
    }
  });

  await assertContractCase("P8-34/FR-RUNTIME-007: a selected Ollama model never falls back to another local model", async () => {
    const backend = fakeBackend();
    backend.capabilities = async () => [{
      ...(await fakeBackend().capabilities())[0],
      capabilityId: "ollama-other-model",
      runtime: {
        family: "localModel",
        runtimeId: "ollama",
        version: "0.32.15",
      },
      modelId: "qwen3.6:35b-a3b",
    }];
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "orchestra-qwen3.6:35b-a3b-16k",
        },
      },
    });

    await assert.rejects(
      () => session.runTurn({
        prompt: "Return one bounded decision",
        clientTurnId: "turn-local-model",
        contextReceiptId: "context-local-model",
        timeoutMs: 5_000,
      }),
      (error) => {
        assert.equal(
          error.reasonCode,
          "PERSISTENT_BACKEND_CAPABILITY_UNAVAILABLE",
        );
        return true;
      },
    );
    assert.equal(backend.starts.length, 0);
  });

  await assertContractCase("P8-125/FR-RUNTIME-005/007: a llama.cpp persistent session selects the exact llama.cpp capability", async () => {
    const backend = fakeBackend();

    const capability = (await fakeBackend().capabilities())[0];
    backend.capabilities = async () => [{
      ...capability,
      capabilityId: "ollama-gemma-32k",
      runtime: {
        family: "localModel",
        runtimeId: "ollama",
        version: "fixture",
      },
      modelId: "gemma4-26b-a4b-32k",
    }];
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "gemma4-26b-a4b-32k",
        },
      },
    });

    const completion = await session.runTurn({
      prompt: "Return one bounded decision",
      clientTurnId: "turn-ollama",
      contextReceiptId: "context-ollama",
      timeoutMs: 5_000,
    });

    assert.equal(completion.finalMessage, '{"kind":"conversation"}');
    assert.equal(backend.starts.length, 1);
  });

  await assertContractCase("ADR-234/FR-RUNTIME-008: read-only consultation evidence does not activate Task checkpoint steering", async () => {
    const backend = pressureBackend();
    const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend,
      workingSetPolicy: { policyVersion: "task-working-set-runtime-policy-v1", checkpointReserveTokens: 2048,
        terminalNotificationReserveTokens: 1024, maximumActivityUnitsWithoutCheckpoint: 1, maximumElapsedMsWithoutCheckpoint: 60000 },
    }).open({ ...config("acp-runtime"), role: "consultant", sandbox: "read-only", includeAttemptBridgeAuthority: true,
      profile: { ...config("acp-runtime").profile, runtimeKind: "ollama-local",
        target: { ...config("acp-runtime").profile.target, runtimeKind: "ollama-local", configuredModel: "model-32k" } },
      env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "reader-token",
        ORCHESTRA_AGENT_BRIDGE_ROLE: "reader" } });
    try {
      assert.equal((await session.runTurn({ prompt: "Read current project evidence", clientTurnId: "turn-pressure",
        contextReceiptId: "context-pressure", timeoutMs: 5000 })).finalMessage, "done");
      assert.deepEqual(backend.sent, []);
    } finally { await session.close(); }
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: an admitted local session requests a checkpoint at a safe pressure boundary", async () => {
    const backend = pressureBackend();
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 1,
        maximumElapsedMsWithoutCheckpoint: 60_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    const completion = await session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-pressure",
      contextReceiptId: "context-pressure",
      timeoutMs: 5_000,
    });

    assert.equal(completion.finalMessage, "done");
    assert.equal(backend.sent.length, 1);
    assert.equal(backend.sent[0].input.kind, "steer");
    assert.equal(backend.sent[0].input.inputId, "working-set:turn-pressure:1");
    assert.match(backend.sent[0].input.content, /checkpoint_working_set now/u);
    assert.match(backend.sent[0].input.content, /only tool call/u);
    assert.match(backend.sent[0].input.content, /wait for its acknowledgement/u);
    assert.match(backend.sent[0].input.content, /non-terminal/u);
  });

  for (const [tokenPressure, hangSend] of [[false, false], [true, false], [false, true]]) await assertContractCase(`ADR-209/FR-RUNTIME-008: failed checkpoint steering preserves routine work but fences context pressure=${tokenPressure}, timeout=${hangSend}`, async () => {
    const backend = pressureBackend({ tokenPressure });
    backend.send = async (sessionId, input) => {
      backend.sent.push({ sessionId, input });
      if (hangSend) return new Promise(() => {});
      throw new Error("steer temporarily unavailable");
    };
    const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend,
      workingSetPolicy: { policyVersion: "task-working-set-runtime-policy-v1", checkpointReserveTokens: 2048,
        terminalNotificationReserveTokens: 1024, maximumActivityUnitsWithoutCheckpoint: 1, maximumElapsedMsWithoutCheckpoint: 60000 },
    }).open({ ...config("acp-runtime"), role: "consultant", sandbox: "workspace-write",
      profile: { ...config("acp-runtime").profile, runtimeKind: "ollama-local",
        target: { ...config("acp-runtime").profile.target, runtimeKind: "ollama-local", configuredModel: "model-32k" } },
      env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token" } });
    const turn = session.runTurn({ prompt: "Complete the bounded Task", clientTurnId: "turn-pressure",
      contextReceiptId: "context-pressure", timeoutMs: 15000 });
    if (tokenPressure) await assert.rejects(turn, error => error.reasonCode === "PERSISTENT_WORKING_SET_CHECKPOINT_REQUEST_FAILED");
    else assert.equal((await turn).finalMessage, "done");
    assert.equal(backend.sent.length, 1);
    await session.close();
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: repeated safe boundaries use distinct checkpoint steer identities", async () => {
    const backend = pressureBackend({ twoCheckpoints: true });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 1,
        maximumElapsedMsWithoutCheckpoint: 60_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    await session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-pressure",
      contextReceiptId: "context-pressure",
      timeoutMs: 5_000,
    });

    assert.deepEqual(
      backend.sent.map(({ input }) => [input.inputId, input.idempotencyKey]),
      [
        ["working-set:turn-pressure:1", "working-set:turn-pressure:1"],
        ["working-set:turn-pressure:2", "working-set:turn-pressure:2"],
      ],
    );
  });

  await assertContractCase("ADR-115: installed pressure checkpoint correction uses one distinct bounded steer", async () => {
    const backend = pressureBackend({
      tokenPressure: true,
      checkpointFailures: 1,
    });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 24,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        maximumCheckpointToolAttempts: 2,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    await assert.rejects(
      session.runTurn({
        prompt: "Complete the bounded Task",
        clientTurnId: "turn-pressure-correction",
        contextReceiptId: "context-pressure-correction",
        timeoutMs: 5_000,
      }),
      (error) => {
        assert.equal(
          error.reasonCode,
          "PERSISTENT_WORKING_SET_SESSION_REPLACEMENT_REQUIRED",
        );
        return true;
      },
    );
    assert.equal(backend.sent.length, 2);
    assert.equal(
      backend.sent[0].input.inputId,
      "working-set:turn-pressure-correction:1",
    );
    assert.equal(
      backend.sent[1].input.inputId,
      "working-set:turn-pressure-correction:2",
    );
    assert.match(backend.sent[1].input.content, /protocol-correction/u);
    assert.match(backend.sent[1].input.content, /not authority to retry/u);
    await session.close();
  });

  await assertContractCase("ADR-115: a revalidated durable head overrides a failed ACP acknowledgement", async () => {
    const backend = pressureBackend({
      tokenPressure: true,
      checkpointFailures: 1,
    });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 24,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        maximumCheckpointToolAttempts: 2,
      },
    });
    let statusReads = 0;
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      workingSetCheckpointStatus: async () => {
        statusReads += 1;
        return statusReads === 1
          ? null
          : { checkpointId: "checkpoint:1", sequence: 1 };
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    await assert.rejects(
      session.runTurn({
        prompt: "Complete the bounded Task",
        clientTurnId: "turn-durable-head-recovery",
        contextReceiptId: "context-durable-head-recovery",
        timeoutMs: 5_000,
      }),
      (error) => {
        assert.equal(
          error.reasonCode,
          "PERSISTENT_WORKING_SET_SESSION_REPLACEMENT_REQUIRED",
        );
        return true;
      },
    );
    assert.equal(statusReads, 2);
    assert.equal(backend.sent.length, 1);
    await session.close();
  });

  await assertContractCase("ADR-115: an explicit checkpoint request defers to the next safe tool boundary", async () => {
    const backend = controlledShutdownBackend();
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        maximumCheckpointToolAttempts: 2,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    const running = session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-controlled-shutdown",
      contextReceiptId: "context-explicit-checkpoint",
      timeoutMs: 5_000,
    }).catch((error) => error);
    await backend.toolStarted;
    assert.equal(
      await session.requestWorkingSetCheckpoint("agentRequested"),
      "deferred",
    );
    backend.completeTool();
    await backend.checkpointRequested;
    assert.equal(backend.sent.length, 1);
    assert.match(backend.sent[0].input.content, /agentRequested/u);
    const runError = await running;
    assert.equal(runError.reasonCode, "PERSISTENT_BACKEND_RESULT_MISSING");
    await session.close();
  });

  await assertContractCase("FR-RUNTIME-008: historical checkpoint pressure is replayed without another control request", async () => {
    const backend = pressureBackend({ tokenPressure: true });
    const originalEvents = backend.events.bind(backend);
    backend.events = async function* () { for await (const event of originalEvents()) yield { ...event, replayed: true }; };
    const base = config("acp-runtime");
    const session = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend,
      workingSetPolicy: { policyVersion: "task-working-set-runtime-policy-v1", checkpointReserveTokens: 2048,
        terminalNotificationReserveTokens: 1024, maximumActivityUnitsWithoutCheckpoint: 24, maximumElapsedMsWithoutCheckpoint: 60_000 } }).open({
      ...base, role: "consultant", sandbox: "workspace-write", env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token" },
      profile: { ...base.profile, runtimeKind: "ollama-local", target: { ...base.profile.target, runtimeKind: "ollama-local", configuredModel: "model-32k" } },
    });
    const result = await session.runTurn({ prompt: "Complete the bounded Task", clientTurnId: "turn-pressure", contextReceiptId: "context-pressure", timeoutMs: 5000 });
    assert.equal(result.finalMessage, "done");
    assert.equal(backend.sent.length, 0, "replayed pressure and tool history cannot resend checkpoint steering");
    await session.close();
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: a durable pressure checkpoint returns a typed fresh-session boundary", async () => {
    const backend = pressureBackend({ tokenPressure: true });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 24,
        maximumElapsedMsWithoutCheckpoint: 60_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    await assert.rejects(
      () => session.runTurn({
        prompt: "Complete the bounded Task",
        clientTurnId: "turn-pressure",
        contextReceiptId: "context-pressure",
        timeoutMs: 5_000,
      }),
      (error) => {
        assert.equal(
          error.reasonCode,
          "PERSISTENT_WORKING_SET_SESSION_REPLACEMENT_REQUIRED",
        );
        assert.equal(error.diagnostic.runtimeSessionId, "pressure-session");
        return true;
      },
    );
    assert.equal(backend.sent.length, 1);
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: controlled shutdown checkpoints after the in-flight tool boundary", async () => {
    const backend = controlledShutdownBackend();
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        controlledShutdownCheckpointTimeoutMs: 1_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    const running = session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-controlled-shutdown",
      contextReceiptId: "context-controlled-shutdown",
      timeoutMs: 5_000,
    }).then(
      () => null,
      (error) => error,
    );
    await backend.toolStarted;
    await Promise.resolve();
    const closing = session.close();
    assert.equal(backend.sent.length, 0);
    backend.completeTool();
    await backend.checkpointRequested;
    await closing;

    const runError = await running;
    assert.equal(
      runError.reasonCode,
      "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINTED",
    );
    assert.equal(runError.diagnostic.runtimeSessionId, "shutdown-session");
    assert.equal(backend.sent.length, 1);
    assert.equal(
      backend.sent[0].input.inputId,
      "working-set:turn-controlled-shutdown:1",
    );
    assert.match(backend.sent[0].input.content, /controlledShutdown/u);
    assert.deepEqual(backend.closed, ["shutdown-session"]);
  });

  await assertContractCase("ADR-115/NFR-REL-001: controlled shutdown times out without claiming an unacknowledged checkpoint", async () => {
    const backend = controlledShutdownBackend({ stallTool: true });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        controlledShutdownCheckpointTimeoutMs: 20,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    const running = session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-controlled-shutdown",
      contextReceiptId: "context-controlled-shutdown",
      timeoutMs: 5_000,
    }).catch((error) => error);
    await backend.toolStarted;
    await Promise.resolve();
    await assert.rejects(
      () => session.close(),
      (error) => {
        assert.equal(
          error.reasonCode,
          "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT",
        );
        return true;
      },
    );
    assert.equal(backend.sent.length, 0);
    assert.deepEqual(backend.closed, ["shutdown-session"]);
    const runError = await running;
    assert.equal(
      runError.reasonCode,
      "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT",
    );
  });

  await assertContractCase("ADR-115/NFR-REL-001: controlled shutdown bounds a checkpoint send that never acknowledges", async () => {
    const backend = controlledShutdownBackend({ hangSend: true });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        controlledShutdownCheckpointTimeoutMs: 20,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    const running = session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-controlled-shutdown",
      contextReceiptId: "context-controlled-shutdown",
      timeoutMs: 5_000,
    }).catch((error) => error);
    await backend.toolStarted;
    backend.completeTool();
    const closing = session.close();
    await backend.sendStarted;
    await assert.rejects(
      () => closing,
      (error) => {
        assert.equal(
          error.reasonCode,
          "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT",
        );
        return true;
      },
    );
    assert.equal(backend.sent.length, 1);
    assert.deepEqual(backend.closed, ["shutdown-session"]);
    const runError = await running;
    assert.equal(
      runError.reasonCode,
      "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT",
    );
  });

  await assertContractCase("ADR-115/ADR-096: an accepted installed terminal notification stops the provider turn exactly once", async () => {
    const backend = pressureBackend({ terminalAfterCheckpoint: true });
    const factory = new AgentBackendPersistentSessionFactory({
      backendId: "acp-runtime",
      backend,
      workingSetPolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 1,
        maximumElapsedMsWithoutCheckpoint: 60_000,
      },
    });
    const base = config("acp-runtime");
    const session = factory.open({
      ...base,
      role: "consultant",
      sandbox: "workspace-write",
      env: {
        ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
        ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      },
      profile: {
        ...base.profile,
        runtimeKind: "ollama-local",
        target: {
          ...base.profile.target,
          runtimeKind: "ollama-local",
          configuredModel: "model-32k",
        },
      },
    });

    const completion = await session.runTurn({
      prompt: "Complete the bounded Task",
      clientTurnId: "turn-pressure",
      contextReceiptId: "context-pressure",
      timeoutMs: 5_000,
    });

    assert.equal(completion.finalMessage, null);
    assert.equal(completion.eventTypes.includes("TaskFailed"), false);
    assert.deepEqual(backend.cancels, ["pressure-session"]);
  });

  await assertContractCase("FR-RUNTIME-008/009: bridge terminal receipt stops the same turn without ACP tool events", async () => {
    const backend = pressureBackend({ terminalReceiptOnly: true });
    const factory = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend });
    const base = config("acp-runtime");
    const session = factory.open({ ...base, role: "consultant", sandbox: "workspace-write",
      profile: { ...base.profile, runtimeKind: "ollama-local",
        target: { ...base.profile.target, runtimeKind: "ollama-local", configuredModel: "model-32k" } } });
    try {
      const completion = await session.runTurn({ prompt: "Complete the bounded Task",
        clientTurnId: "turn-pressure", contextReceiptId: "context-pressure", timeoutMs: 5_000 });
      assert.equal(completion.eventTypes.includes("TerminalNotificationAccepted"), true);
      assert.equal(completion.eventTypes.includes("TaskFailed"), false);
      assert.deepEqual(backend.cancels, ["pressure-session"]);
    } finally { await session.close(); }
  });
}
