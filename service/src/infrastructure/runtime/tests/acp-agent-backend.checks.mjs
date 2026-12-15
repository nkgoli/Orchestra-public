/** Checks neutral backend lifecycle mapping, exact ACP session bindings, and public event filtering. */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  FakeAcpRuntimeHostClient,
  FakeAgentTaskEvidenceCollector,
  agentTaskManifest,
  assertAgentBackendConformance,
} from "../../../../../testkit/src/index.mjs";
import {
  AcpAgentBackend,
} from "../../../../dist/infrastructure/runtime/index.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { AcpRuntimeHostClientError } from "../../../../dist/infrastructure/runtime/acp-runtime-host-client.js";
import { projectRuntimeActivityEvent } from "../../../../../integrations/acp/runtime-host/activity-event.js";
import { normalizeTurnResult, openRouterFailureMessage } from "../../../../../integrations/acp/runtime-host/turn-result.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercises same-Task retries, accepted-turn reattachment, model preferences, tool lifecycles, and typed terminal failures. */
export async function verifyContract() {
  await assertContractCase("P10RESUMELIVENESS-01/NFR-PERF-001: completed turns do not retain delivered prompt and steering text", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", "--max-old-space-size=256",
      fileURLToPath(new URL("./acp-retained-context-worker.mjs", import.meta.url))], { timeout: 30_000, maxBuffer: 64 * 1024 });
    const result = JSON.parse(stdout);
    assert.equal(result.turns, 64);
    assert.equal(result.deliveredTextBytes, 32 * 1024 * 1024);
    assert.ok(result.retainedHeapGrowthBytes < 12 * 1024 * 1024);
  });
  const observedAt = "2026-08-20T08:00:00.000Z";
  const capability = {
    capabilityId: "acp:claude",
    backendId: "acp-runtime",
    runtime: {
      family: "externalHarness",
      runtimeId: "claude",
      version: "0.70.0",
    },
    modelId: null,
    observedAt,
    contextWindowTokens: null,
    tools: ["workspace"],
    permissions: ["workspaceRead", "workspaceWrite", "processExecute"],
    approvalModes: ["never"],
    workspace: { access: "readWrite", isolatedWorktree: true },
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

  /** Builds a scripted ACP host, evidence collector, and bound request; options control recovery and visibility cases. */
  function createFixture(scenario, options = { publicCommentary: true }) {
    const selectedCapability = options.capability ?? capability;
    let sessionKey;
    let originalFinished = false;
    let ready;
    const readyToSend = new Promise((resolve) => {
      ready = resolve;
    });
    const client = new FakeAcpRuntimeHostClient(async ({ method, params }) => {
      if (options.runtime) {
        if (method === "execution.bind") { options.runtime.request = params.request; return { bound: true }; }
        if (method === "execution.restore" && options.restoreError) throw options.restoreError;
        if (method === "execution.restore") return { request: options.runtime.request,
          ...(options.runtime.input === undefined ? {} : { input: options.runtime.input }),
          ...(options.runtime.pendingInputs === undefined ? {} : { pendingInputs: options.runtime.pendingInputs }) };
        if (method === "execution.input") {
          await options.beforeInput?.();
          (options.runtime.pendingInputs ??= []).push(params.input);
          return { accepted: true };
        }
        if (method === "turn.attach") { sessionKey = params.sessionKey; return { requestId: params.requestId, status: "accepted" }; }
      }
      if (method === "session.start") {
        sessionKey = params.sessionKey;
        return {
          sessionKey,
          backend: "acpx",
          ...(options.preparationTiming === undefined ? {} : { preparationTiming: options.preparationTiming }),
          runtimeSessionName: options.runtimeSessionName?.() ?? "opaque-runtime-session",
        };
      }
      if (method === "turn.start") {
        if (options.turnError) throw options.turnError;
        if (params.requestId === "request-1") ready();
        if (params.requestId !== "request-1" && !options.manualQueue && !originalFinished) {
          originalFinished = true;
          client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey,
            requestId: "request-1", result: { status: "completed" } } });
        }
        return { requestId: params.requestId, status: "accepted", queued: params.requestId !== "request-1" };
      }
      if (method === "turn.cancel") {
        await options.beforeCancel?.();
        if (options.cancelError) throw options.cancelError;
        if (options.cancelResult !== undefined) return options.cancelResult;
        return { sessionKey: params.sessionKey, cancelled: true };
      }
      if (method === "session.close") {
        return { sessionKey: params.sessionKey, closed: true };
      }
      throw new Error(`unexpected method ${method}`);
    });
    if (options.runtime) client.reconnectable = true;
    let nextId = 1;
    const evidenceCollector = new FakeAgentTaskEvidenceCollector();
    const backend = new AcpAgentBackend({
      client,
      discovery: {

        /** Reports fixed ready status for the fake discovery port. */
        async health() {
          return {
            backendId: "acp-runtime",
            status: "ready",
            checkedAt: observedAt,
          };
        },

        /** Returns a fresh copy of the capability selected for this fixture. */
        async capabilities() {
          return [structuredClone(selectedCapability)];
        },
      },
      agent: options.agent ?? "claude",
      ...(options.conversationBinding === undefined ? {} : { conversationBinding: options.conversationBinding }),
      experimentalContextManagement: options.experimentalContextManagement,
      ...(options.sessionModelPreference === undefined
        ? {}
        : { sessionModelPreference: options.sessionModelPreference }),
      evidenceCollector,
      clock: { now: () => observedAt },
      ids: { nextId: () => `acp-event-${nextId++}` },
      ...(options.onUsage === undefined ? {} : { onUsage: options.onUsage }),
      ...(options.onPlanUsage === undefined ? {} : { onPlanUsage: options.onPlanUsage }),
      ...(options.assertProjectBudget === undefined ? {} : { assertProjectBudget: options.assertProjectBudget }),
      ...(options.providerRequestLimit === undefined ? {} : { providerRequestLimit: options.providerRequestLimit }),
      ...(options.providerRequestLimitScope === undefined ? {} : { providerRequestLimitScope: options.providerRequestLimitScope }),
      ...(options.isMediaProject === undefined ? {} : { isMediaProject: options.isMediaProject }),
      ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
      ...(options.providerRequestsPerMinute === undefined ? {} : { providerRequestsPerMinute: options.providerRequestsPerMinute }),
    });
    const request = {
      requestId: "request-1",
      idempotencyKey: "start-key-1",
      capabilityId: selectedCapability.capabilityId,
      binding: {
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "task-1",
        attemptId: "attempt-1",
        workReceiptId: "work-receipt-1",
      },
      receipt: {
        contextReceiptId: "context-receipt-1",
        correlationId: "correlation-1",
        causationId: "work-event-1",
      },
      manifest: agentTaskManifest(),
      instruction: "Complete the bounded Task.",
      instructionDigest: "sha256:instruction-1",
      ...(options.responseVisibility === undefined
        ? {}
        : { responseVisibility: options.responseVisibility }),
    };
    const input = {
      inputId: "input-1",
      idempotencyKey: "input-key-1",
      kind: "steer",
      receipt: {
        contextReceiptId: "context-receipt-2",
        correlationId: "correlation-1",
        causationId: "input-event-1",
      },
      content: "Use the newer receipt.",
      contentDigest: "sha256:input-1",
    };
    return {
      backend,
      request,
      input,
      client,
      evidenceCollector,
      readyToSend,
      readyToCancel: readyToSend,

      /** Emits the scripted successful event sequence only for the completion conformance case. */
      async releaseCompletion() {
        if (scenario !== "completion") return;
        for (const payload of successfulPayloads(
          sessionKey,
          options.publicCommentary,
          options.usageEvents,
        )) {
          client.emit({ kind: "event", payload });
        }
      },
    };
  }

  /** Builds output, optional public commentary, tool, usage, and completion events alongside private-stream canaries. */
  function successfulPayloads(sessionKey, publicCommentary, usageEvents) {

    /** Adds host protocol and current-input coordinates to a scripted payload. */
    const envelope = (kind, value) => ({
      kind,
      protocolVersion: "orchestra.acp-runtime-host.v1",
      sessionKey,
      requestId: "input-1",
      ...value,
    });
    return [
      envelope("turn.event", {
        event: {
          type: "text_delta",
          text: "Private reasoning that is not answer content.",
          stream: "thought",
        },
      }),
      ...(publicCommentary
        ? [envelope("turn.event", {
            event: {
              type: "public_commentary",
              messageId: "commentary-1",
              text: "I am checking the bounded result.",
            },
          })]
        : []),
      envelope("turn.event", {
        event: {
          type: "text_delta",
          text: "Completed.",
          stream: "output",
          messageId: "answer-1",
        },
      }),
      envelope("turn.event", {
        event: projectRuntimeActivityEvent({
          type: "tool_call",
          toolCallId: "tool-1",
          title: "workspace",
          kind: "execute",
          status: "in_progress",
          content: [{ type: "diff", oldText: "a".repeat(223_000), newText: "b".repeat(223_045) }],
        }),
      }),
      envelope("turn.event", {
        event: projectRuntimeActivityEvent({
          type: "tool_call",
          toolCallId: "tool-1",
          title: "workspace",
          status: "completed",
          rawOutput: "private-canary".repeat(30_000),
        }),
      }),
      ...(usageEvents ?? [{
        type: "status",
        tag: "usage_update",
        used: 38,
        size: 32_768,
        breakdown: {
          inputTokens: 31,
          outputTokens: 7,
          cachedReadTokens: 11,
        },
      }]).map((event) => envelope("turn.event", { event })),
      envelope("turn.result", { result: { status: "completed" } }),
    ];
  }

  /** Collects backend events until the session stream ends. */
  async function drain(iterable) {
    const events = [];
    for await (const event of iterable) events.push(event);
    return events;
  }

  await assertContractCase("FR-COST-003: a competing turn can spend the remaining project budget during startup", async () => {
    let reached = false;
    const fixture = createFixture("manual", { manualQueue: true, providerRequestLimit: async () => {
      reached = true;
      return null;
    }, assertProjectBudget: async binding => {
      assert.equal(binding.projectId, "project-1");
      if (reached) throw new ExecutionFailureError({ version: 1, cause: "PROJECT_BUDGET_REACHED",
        stage: "admission", effect: "notStarted", recovery: "none", identity: { taskId: binding.taskId } });
    } });
    await assert.rejects(fixture.backend.start(fixture.request), /PROJECT_BUDGET_REACHED/);
    assert.equal(fixture.client.requests.some(call => call.method === "turn.start"), false);
  });

  await assertContractCase("P10RESUMELIVENESS-01/FR-RUNTIME-008: context release preserves exact start and input replay fences", async () => {
    const fixture = createFixture("manual", { manualQueue: true });
    fixture.request.promptAttachments = [{ relativePath: "Input/picture.png", mediaType: "image/png", byteLength: 123,
      contentDigest: `sha256:${"a".repeat(64)}` }];
    const original = structuredClone(fixture.request);
    const session = await fixture.backend.start(fixture.request);
    const sessionKey = fixture.client.requests.find(({ method }) => method === "session.start").params.sessionKey;
    assert.deepEqual(fixture.client.requests.find(({ method }) => method === "turn.start").params.attachments,
      original.promptAttachments, "initial images reach the host before their local retention is released");
    assert.equal((await fixture.backend.start(original)).sessionId, session.sessionId);
    await assert.rejects(fixture.backend.start({ ...original, instruction: `${original.instruction} changed` }),
      error => error.code === "INVALID_REQUEST");
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.backend.send(session.sessionId, structuredClone(fixture.input));
    await assert.rejects(fixture.backend.send(session.sessionId, { ...fixture.input, content: "different context" }),
      error => error.code === "INVALID_REQUEST");
    const starts = fixture.client.requests.filter(({ method }) => method === "turn.start");
    assert.equal(starts.length, 2, "exact retries do not dispatch either prompt twice");
    assert.equal(starts[1].params.attachments, undefined, "follow-ups do not resend original images");
    for (const requestId of [original.requestId, fixture.input.inputId]) fixture.client.emit({ kind: "event",
      payload: { kind: "turn.result", sessionKey, requestId, result: { status: "completed" } } });
    assert.equal((await drain(fixture.backend.events(session.sessionId))).at(-1).type, "TaskCompleted");
    assert.equal((await fixture.backend.start(original)).sessionId, session.sessionId,
      "completed request receipts remain replayable without retaining context bytes");
    assert.deepEqual(fixture.request, original, "releasing local data never edits the caller's packet");
    assert.equal(fixture.client.requests.filter(({ method }) => method === "turn.start").length, 2);
    await fixture.backend.close(session.sessionId);
    await fixture.client.close();
  });

  await assertContractCase("P10RESUMELIVENESS-01/FR-RUNTIME-008: closing active work retires its bindings and emits exactly one terminal receipt", async () => {
    const fixture = createFixture("manual", { manualQueue: true });
    const session = await fixture.backend.start(fixture.request);
    const sessionKey = fixture.client.requests.find(({ method }) => method === "session.start").params.sessionKey;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.backend.close(session.sessionId);
    await fixture.backend.close(session.sessionId);
    // Late host events from the closed turn cannot resume evidence collection,
    // settle another receipt, or populate a completed turn's public queue.
    for (const requestId of [fixture.request.requestId, fixture.input.inputId]) fixture.client.emit({ kind: "event",
      payload: { kind: "turn.result", sessionKey, requestId, result: { status: "completed" } } });
    const emitted = await drain(fixture.backend.events(session.sessionId));
    assert.equal(emitted.filter(({ type }) => type === "TaskFailed").length, 1);
    assert.equal(emitted.at(-1).code, "SESSION_CLOSED");
    assert.equal(emitted.some(({ type }) => type === "TaskCompleted"), false);
    assert.equal(fixture.evidenceCollector.calls.length, 0);
    assert.equal(fixture.client.requests.filter(({ method }) => method === "session.close").length, 1);
    await assert.rejects(fixture.backend.send(session.sessionId, { ...fixture.input, inputId: "later", idempotencyKey: "later" }),
      error => error.code === "SESSION_CLOSED");
    await fixture.client.close();
  });

  await assertContractCase("FR-RUNTIME-008: explicit retry resumes the same Task conversation with current authority", async () => {
    const original = createFixture("completion");
    const originalSession = await original.backend.start(original.request);
    const priorKey = original.client.requests.find(call => call.method === "session.start").params.sessionKey;
    await original.backend.close(originalSession.sessionId);
    const retry = createFixture("completion", { conversationBinding: original.request.binding });
    const current = { ...retry.request,
      manifest: { ...retry.request.manifest, workspace: { ...retry.request.manifest.workspace, attemptId: "attempt-2", fence: 2 } },
      binding: { ...retry.request.binding, attemptId: "attempt-2", workReceiptId: "receipt-2" } };
    const resumed = await retry.backend.start(current);
    assert.equal(retry.client.requests.find(call => call.method === "session.start").params.sessionKey, priorKey);
    assert.equal(retry.client.requests.find(call => call.method === "session.start").params.requireExisting, true);
    assert.equal(resumed.binding.attemptId, "attempt-2", "history does not restore revoked tool authority");
    const different = createFixture("completion", { conversationBinding: { ...original.request.binding, taskId: "another-task" } });
    await assert.rejects(different.backend.start(different.request), /same Task/);
    await retry.backend.close(resumed.sessionId);
  });

  await assertContractCase("FR-RUNTIME-008: accepted turn reattachment preserves event identity and never sends another prompt", async () => {
    const runtime = {};
    const first = createFixture("completion", { runtime });
    const originalSession = await first.backend.start(first.request);
    const hostSession = first.client.requests.find(call => call.method === "session.start").params.sessionKey;
    const payloads = [
      { kind: "turn.event", event: { type: "text_delta", stream: "output", text: "Recovered result.", messageId: "result" } },
      { kind: "turn.result", result: { status: "completed" } },
    ].map((payload, index) => ({ ...payload, sessionKey: hostSession, requestId: first.request.requestId,
      runtimeSequence: index + 1, observedAt }));
    for (const payload of payloads) first.client.emit({ kind: "event", payload });
    const before = await drain(first.backend.events(originalSession.sessionId));
    const next = createFixture("completion", { runtime });
    const restored = await next.backend.recover(first.request.binding);
    assert.deepEqual(restored.request, first.request);
    assert.equal(restored.session.sessionId, originalSession.sessionId);
    for (const payload of payloads) next.client.emit({ kind: "event", payload: { ...payload, replayed: true } });
    const replayed = await drain(next.backend.events(restored.session.sessionId));
    assert.deepEqual(replayed.map(event => event.eventId), before.map(event => event.eventId));
    assert.deepEqual(replayed.filter(event => event.type !== "SessionStarted").map(event => event.observedAt), [observedAt, observedAt]);
    assert.equal(replayed.find(event => event.type === "MessageDelta").replayed, true);
    assert.equal(next.client.requests.some(call => call.method === "turn.start"), false);
    assert.equal(next.client.requests.filter(call => call.method === "session.start").length, 1, "refresh exact retained-session capabilities without sending a prompt");
    assert.equal(next.client.requests.find(call => call.method === "session.start").params.sessionKey, hostSession);
    const wrong = createFixture("completion", { runtime });
    await assert.rejects(wrong.backend.recover({ ...first.request.binding, attemptId: "other" }), /INVALID_REQUEST|invalid request/i);
    assert.equal(wrong.client.requests.some(call => call.method === "turn.attach"), false);
    await Promise.all([first.client.close(), next.client.close(), wrong.client.close()]);

    const queuedRuntime = {};
    const running = createFixture("completion", { runtime: queuedRuntime, manualQueue: true });
    const runningSession = await running.backend.start(running.request);
    await running.backend.send(runningSession.sessionId, running.input);
    const reconnected = createFixture("completion", { runtime: queuedRuntime, manualQueue: true });
    const retained = await reconnected.backend.recover(running.request.binding);
    assert.deepEqual(reconnected.client.requests.filter(({ method }) => method === "turn.attach")
      .map(({ params }) => params.requestId), ["request-1", "input-1"]);
    assert.equal(reconnected.client.requests.some(({ method }) => method === "turn.start"), false);
    await reconnected.backend.send(retained.session.sessionId, running.input);
    assert.equal(reconnected.client.requests.some(({ method }) => method === "execution.input"), false,
      "restored queued input keeps its delivery identity");
    const retainedKey = running.client.requests.find(({ method }) => method === "session.start").params.sessionKey;
    for (const payload of [
      { requestId: "request-1", kind: "turn.event", event: { type: "text_delta", stream: "output", messageId: "original", text: "Retained active output." } },
      { requestId: "request-1", kind: "turn.result", result: { status: "completed" } },
      { requestId: "input-1", kind: "turn.event", event: { type: "status", tag: "turn_started" } },
      { requestId: "input-1", kind: "turn.event", event: { type: "text_delta", stream: "output", messageId: "followup", text: "Retained queued output." } },
      { requestId: "input-1", kind: "turn.result", result: { status: "completed" } },
    ]) reconnected.client.emit({ kind: "event", payload: { ...payload, sessionKey: retainedKey } });
    const resumedEvents = await drain(reconnected.backend.events(retained.session.sessionId));
    assert.deepEqual(resumedEvents.filter(({ type }) => type === "MessageDelta").map(({ inputId }) => inputId),
      ["request-1", "input-1"]);
    assert.equal(resumedEvents.filter(({ type }) => type === "TaskCompleted").length, 1);
    assert.deepEqual(reconnected.evidenceCollector.calls.map(({ inputId }) => inputId), ["input-1"]);
    await Promise.all([running.client.close(), reconnected.client.close()]);
  });

  await assertContractCase("P8-33/FR-RUNTIME-001/003/008: ACP host passes the neutral lifecycle", async () => {
    const fixtures = [];
    await assertAgentBackendConformance(async (scenario) => {
      const fixture = createFixture(scenario, { publicCommentary: false });
      fixtures.push(fixture);
      return fixture;
    });

    const [completion, cancellation] = fixtures;
    assert.deepEqual(
      completion.client.requests.map(({ method }) => method),
      ["session.start", "turn.start", "turn.start", "session.close"],
    );
    assert.deepEqual(
      cancellation.client.requests.map(({ method }) => method),
      ["session.start", "turn.start", "turn.cancel", "session.close"],
    );

    const queued = createFixture("completion", { manualQueue: true });
    const session = await queued.backend.start(queued.request);
    const sessionKey = queued.client.requests[0].params.sessionKey;
    await queued.backend.send(session.sessionId, queued.input);
    await queued.backend.send(session.sessionId, queued.input);
    assert.equal(queued.client.requests.filter(({ method }) => method === "turn.start").length, 2,
      "queued acceptance returns promptly and exact redelivery adds no prompt");
    const emit = (requestId, kind, value) => queued.client.emit({ kind: "event", payload: {
      sessionKey, requestId, kind, ...value } });
    emit("input-1", "turn.event", { event: { type: "status", tag: "turn_queued" } });
    emit("request-1", "turn.event", { event: { type: "text_delta", stream: "output", text: "Original work.", messageId: "original" } });
    emit("request-1", "turn.event", { event: { type: "tool_call", toolCallId: "original-tool", title: "read", status: "in_progress" } });
    emit("request-1", "turn.event", { event: { type: "tool_call", toolCallId: "original-tool", title: "read", status: "completed" } });
    emit("request-1", "turn.result", { result: { status: "completed" } });
    emit("input-1", "turn.event", { event: { type: "status", tag: "turn_started" } });
    emit("input-1", "turn.event", { event: { type: "text_delta", stream: "output", text: "Follow-up work.", messageId: "followup" } });
    emit("input-1", "turn.result", { result: { status: "completed" } });
    const observations = await drain(queued.backend.events(session.sessionId));
    assert.deepEqual(observations.filter(({ type }) => type === "MessageDelta").map(({ inputId, text, receipt }) =>
      [inputId, text, receipt.causationId]), [["request-1", "Original work.", "work-event-1"],
      ["input-1", "Follow-up work.", "input-event-1"]]);
    assert.deepEqual(observations.filter(({ type }) => ["ToolStarted", "ToolCompleted"].includes(type)).map(({ inputId, receipt }) =>
      [inputId, receipt.causationId]), [["request-1", "work-event-1"], ["request-1", "work-event-1"]]);
    assert.equal(observations.filter(({ type }) => type === "TaskCompleted").length, 1);
    assert.equal(observations.at(-1).inputId, "input-1");
    assert.deepEqual(queued.evidenceCollector.calls.map(({ inputId }) => inputId), ["input-1"]);
    await queued.backend.close(session.sessionId);

    const evidenceRace = createFixture("completion", { manualQueue: true });
    const raceSession = await evidenceRace.backend.start(evidenceRace.request);
    const raceKey = evidenceRace.client.requests[0].params.sessionKey;
    const collect = evidenceRace.evidenceCollector.collect.bind(evidenceRace.evidenceCollector);
    let captureStarted;
    let releaseCapture;
    let captureSettled;
    const started = new Promise((resolve) => { captureStarted = resolve; });
    const captureGate = new Promise((resolve) => { releaseCapture = resolve; });
    const settled = new Promise((resolve) => { captureSettled = resolve; });
    evidenceRace.evidenceCollector.collect = async (input) => {
      if (input.inputId === "request-1") {
        captureStarted();
        await captureGate;
        const result = await collect(input);
        captureSettled();
        return result;
      }
      return collect(input);
    };
    const raceEvents = drain(evidenceRace.backend.events(raceSession.sessionId));
    evidenceRace.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey: raceKey,
      requestId: "request-1", result: { status: "completed" } } });
    await started;
    await evidenceRace.backend.send(raceSession.sessionId, evidenceRace.input);
    evidenceRace.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey: raceKey,
      requestId: "input-1", result: { status: "completed" } } });
    const raceOutcomes = await raceEvents;
    releaseCapture();
    await settled;
    assert.equal(raceOutcomes.filter(({ type }) => type === "TaskCompleted").length, 1);
    assert.equal(raceOutcomes.at(-1).inputId, "input-1", "late evidence from an earlier run cannot complete the follow-up");
    await evidenceRace.backend.close(raceSession.sessionId);

    const failed = createFixture("completion", { manualQueue: true });
    const failedSession = await failed.backend.start(failed.request);
    await failed.backend.send(failedSession.sessionId, failed.input);
    const failedKey = failed.client.requests[0].params.sessionKey;
    failed.client.emit({ kind: "event", payload: { kind: "turn.failure", sessionKey: failedKey,
      requestId: "request-1", code: "PROVIDER_FAILURE", retryable: false } });
    failed.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey: failedKey,
      requestId: "input-1", result: { status: "cancelled" } } });
    const failures = await drain(failed.backend.events(failedSession.sessionId));
    assert.equal(failures.filter(({ type }) => type === "TaskFailed").length, 1);
    assert.equal(failures.at(-1).inputId, "request-1", "a queued input does not replace the failed active receipt");
    assert.equal(failed.evidenceCollector.calls.length, 0);
    await failed.backend.close(failedSession.sessionId);

    for (const options of [{ cancelResult: { cancelled: false } },
      { cancelError: new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true) }]) {
      const uncertain = createFixture("completion", { manualQueue: true, ...options });
      const uncertainSession = await uncertain.backend.start(uncertain.request);
      await uncertain.backend.send(uncertainSession.sessionId, uncertain.input);
      await assert.rejects(uncertain.backend.cancel(uncertainSession.sessionId));
      const key = uncertain.client.requests[0].params.sessionKey;
      uncertain.client.emit({ kind: "event", payload: { kind: "turn.failure", sessionKey: key,
        requestId: "request-1", code: "PROVIDER_FAILURE", retryable: false } });
      const outcomes = await drain(uncertain.backend.events(uncertainSession.sessionId));
      assert.equal(outcomes.filter(({ type }) => type === "TaskFailed").length, 1);
      assert.notEqual(outcomes.at(-1).code, "CANCELLED", "a cancellation request alone does not prove stopped work");
      assert.equal(outcomes.at(-1).inputId, "request-1");
      await uncertain.backend.close(uncertainSession.sessionId);
    }

    for (const hasQueuedInput of [false, true]) {
      for (const acknowledged of [false, true]) {
        let enterCancel;
        let releaseCancel;
        const entered = new Promise((resolve) => { enterCancel = resolve; });
        const cancelGate = new Promise((resolve) => { releaseCancel = resolve; });
        const concurrent = createFixture("completion", { manualQueue: true,
          beforeCancel: () => { enterCancel(); return cancelGate; },
          ...(acknowledged ? {} : { cancelResult: { cancelled: false } }) });
        const concurrentSession = await concurrent.backend.start(concurrent.request);
        const key = concurrent.client.requests[0].params.sessionKey;
        const stream = concurrent.backend.events(concurrentSession.sessionId)[Symbol.asyncIterator]();
        assert.equal((await stream.next()).value.type, "SessionStarted");
        if (hasQueuedInput) await concurrent.backend.send(concurrentSession.sessionId, concurrent.input);
        const cancellation = concurrent.backend.cancel(concurrentSession.sessionId);
        await entered;
        concurrent.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey: key,
          requestId: "request-1", result: { status: "completed" } } });
        if (hasQueuedInput) concurrent.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey: key,
          requestId: "input-1", result: { status: "cancelled" } } });
        // An ordinary observation proves the preceding terminal frames have
        // been consumed while the host's cancellation join remains pending.
        concurrent.client.emit({ kind: "event", payload: { kind: "turn.event", sessionKey: key, requestId: "request-1",
          event: { type: "public_commentary", messageId: "cancel-pending", text: "Awaiting stop confirmation." } } });
        assert.equal((await stream.next()).value.type, "PublicCommentaryDelta");
        assert.equal(concurrent.evidenceCollector.calls.length, 0, "natural completion cannot overtake pending cancellation");
        releaseCancel();
        if (acknowledged) await cancellation;
        else await assert.rejects(cancellation);
        const terminal = (await stream.next()).value;
        assert.equal(terminal.inputId, "request-1");
        assert.deepEqual(terminal.receipt, concurrent.request.receipt);
        assert.equal(terminal.type, acknowledged ? "TaskFailed" : "TaskCompleted");
        if (acknowledged) assert.equal(terminal.code, "CANCELLED");
        assert.equal((await stream.next()).done, true);
        assert.deepEqual(concurrent.evidenceCollector.calls.map(({ inputId }) => inputId), acknowledged ? [] : ["request-1"]);
        await concurrent.backend.close(concurrentSession.sessionId);
      }
    }

    for (const verifiedCleanup of [false, true]) {
      let enterRefusal;
      let refuseCancel;
      const refusalEntered = new Promise((resolve) => { enterRefusal = resolve; });
      const refusalGate = new Promise((resolve) => { refuseCancel = resolve; });
      const actualFailure = createFixture("completion", { manualQueue: true,
        beforeCancel: () => { enterRefusal(); return refusalGate; },
        cancelError: new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true) });
      actualFailure.client.stopFailedRuntime = async () => verifiedCleanup;
      const actualSession = await actualFailure.backend.start(actualFailure.request);
      const actualKey = actualFailure.client.requests[0].params.sessionKey;
      await actualFailure.backend.send(actualSession.sessionId, actualFailure.input);
      const actualStream = actualFailure.backend.events(actualSession.sessionId)[Symbol.asyncIterator]();
      await actualStream.next();
      const refused = actualFailure.backend.cancel(actualSession.sessionId);
      await refusalEntered;
      actualFailure.client.emit({ kind: "event", payload: { kind: "turn.failure", sessionKey: actualKey,
        requestId: "request-1", code: "PROVIDER_FAILURE", retryable: false } });
      actualFailure.client.emit({ kind: "event", payload: { kind: "turn.event", sessionKey: actualKey, requestId: "request-1",
        event: { type: "public_commentary", messageId: "refusal-pending", text: "Awaiting stop confirmation." } } });
      assert.equal((await actualStream.next()).value.type, "PublicCommentaryDelta");
      refuseCancel();
      if (verifiedCleanup) await refused;
      else await assert.rejects(refused);
      const preserved = (await actualStream.next()).value;
      assert.equal(preserved.type, "TaskFailed");
      assert.equal(preserved.inputId, "request-1");
      assert.notEqual(preserved.code, "CANCELLED", "Stop cleanup preserves the observed native failure");
      assert.equal((await actualStream.next()).done, true);
      await actualFailure.backend.close(actualSession.sessionId);
    }
  });

  await assertContractCase("P10FAILEDHOSTSTOP-01/FR-RUNTIME-008: failed native sessions can stop only with verified shutdown and retain their exact failure", async () => {
    for (const verified of [true, false]) {
      const fixture = createFixture("completion", { manualQueue: true,
        capability: { ...capability, supports: { ...capability.supports, resume: true } },
        cancelError: new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "COMPACTION_TIMEOUT") });
      let stops = 0;
      fixture.client.stopFailedRuntime = async () => {
        stops += 1;
        if (!verified) throw new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "ACP_PROCESS_STOP_UNCONFIRMED");
        return true;
      };
      const session = await fixture.backend.start(fixture.request);
      const stream = fixture.backend.events(session.sessionId)[Symbol.asyncIterator]();
      await stream.next();
      fixture.client.emit({ kind: "failure", code: "TRANSPORT_FAILURE", reasonCode: "COMPACTION_TIMEOUT", retryable: false });
      const nativeFailure = (await stream.next()).value;
      assert.equal(nativeFailure.type, "TaskFailed");
      assert.equal(nativeFailure.code, "COMPACTION_TIMEOUT");
      assert.equal(nativeFailure.inputId, fixture.request.requestId);
      assert.deepEqual(nativeFailure.receipt, fixture.request.receipt);
      assert.equal((await stream.next()).done, true);
      const stop = fixture.backend.cancel(session.sessionId);
      if (verified) await stop;
      else await assert.rejects(stop, { operation: "cancel", code: "TRANSPORT_FAILURE", retryable: false });
      assert.equal(stops, 1);
      assert.equal((await fixture.backend.resume(session.sessionId)).lifecycle, "failed", "cleanup cannot rewrite actual failure as cancellation or revive execution");
      assert.equal(fixture.evidenceCollector.calls.length, 0);
      assert.equal(fixture.client.requests.filter(({ method }) => method === "turn.start").length, 1, "Stop never replays work");
      await fixture.backend.close(session.sessionId);
    }
    const raced = createFixture("completion", { manualQueue: true,
      cancelError: new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "COMPACTION_TIMEOUT") });
    raced.client.stopFailedRuntime = async () => true;
    raced.client.terminalFailure = { kind: "failure", code: "TRANSPORT_FAILURE", reasonCode: "COMPACTION_TIMEOUT", retryable: false };
    const session = await raced.backend.start(raced.request);
    const stream = raced.backend.events(session.sessionId)[Symbol.asyncIterator]();
    await stream.next();
    await raced.backend.cancel(session.sessionId);
    const failureBeforeStream = (await stream.next()).value;
    assert.equal(failureBeforeStream.code, "COMPACTION_TIMEOUT", "failed host truth survives closing before its SSE failure arrives");
    assert.deepEqual(failureBeforeStream.receipt, raced.request.receipt);
    assert.equal((await stream.next()).done, true);
    await raced.backend.close(session.sessionId);
  });

  await assertContractCase("P10ACPMEDIA-01/FR-RUNTIME-003/008: ACP start carries image descriptors without binary control-frame payloads", async () => {
    const fixture = createFixture("attachment");
    fixture.request.promptAttachments = [{ relativePath: "inputs/message/screenshot.png", mediaType: "image/png",
      byteLength: 67, contentDigest: `sha256:${"a".repeat(64)}` }];
    await fixture.backend.start(fixture.request);
    const start = fixture.client.requests.find(({ method }) => method === "turn.start");
    assert.deepEqual(start.params.attachments, fixture.request.promptAttachments);
    assert.equal(JSON.stringify(start.params).includes("base64"), false);
    await fixture.client.close();
  });

  await assertContractCase("FR-RUNTIME-008: project media admission follows the current project binding", async () => {
    for (const mediaProject of [true, false]) {
      const projects = [];
      const fixture = createFixture("attachment", {
        isMediaProject: async projectId => { projects.push(projectId); return mediaProject; },
      });
      await fixture.backend.start(fixture.request);
      const start = fixture.client.requests.find(({ method }) => method === "turn.start");
      assert.deepEqual(projects, [fixture.request.binding.projectId]);
      assert.equal(start.params.mediaProject, mediaProject || undefined);
      await fixture.client.close();
    }
  });

  await assertContractCase("ADR-303/ADR-340: saved request limits, including off, and the ceiling's scope reach the admitted runtime turn", async () => {
    for (const [limit, scope] of [[75, "unreportedUsage"], [null, "all"], [75, undefined]]) {
      const fixture = createFixture("attachment", { providerRequestLimit: async () => limit, providerRequestsPerMinute: () => 60,
        ...(scope === undefined ? {} : { providerRequestLimitScope: async () => scope }) });
      await fixture.backend.start(fixture.request);
      const start = fixture.client.requests.find(({ method }) => method === "turn.start");
      assert.equal(start.params.providerRequestLimit, limit);
      assert.equal(start.params.providerRequestsPerMinute, 60);
      assert.equal(start.params.providerRequestLimitScope, scope, "without a scope the runtime counts every request");
      await fixture.client.close();
    }
  });

  await assertContractCase("FR-COST-003: a price without counts reaches the project budget while context-only updates stay out", async () => {
    const observed = [];
    const fixture = createFixture("completion", {
      onUsage: observation => observed.push(observation),
      usageEvents: [
        { type: "status", tag: "usage_update", used: 9_000, size: 200_000 },
        { type: "status", tag: "usage_update", breakdown: { costUsd: "0.124567", costProvenance: "providerReported" } },
      ],
    });
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    await drain(fixture.backend.events(session.sessionId));
    assert.equal(observed.length, 1);
    assert.equal(observed[0].raw.costUsd, "0.124567");
    assert.equal(observed[0].raw.inputTokens, null);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P10TOKENS-01/ADR-256: only real token increments are recorded, labelled with their adapter and turn", async () => {
    const observed = [];
    const fixture = createFixture("completion", {
      publicCommentary: true,
      onUsage: (observation) => observed.push(observation),
      usageEvents: [
        // A context-window reading alone is not usage.
        { type: "status", tag: "usage_update", used: 9_000, size: 200_000 },
        { type: "status", tag: "usage_update", used: 9_400, size: 200_000,
          breakdown: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 8_000, cachedWriteTokens: 50, thoughtTokens: 12 } },
        // A turn-final report without a known window must not reset context pressure.
        { type: "status", tag: "usage_update", used: 0, size: 0, breakdown: { inputTokens: 5, outputTokens: 1 } },
      ],
    });
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    const reported = events.filter(({ type }) => type === "UsageReported");
    assert.deepEqual(reported.map(({ contextUsedTokens }) => contextUsedTokens), [9_000, 9_400, null]);
    assert.deepEqual(reported.map(({ inputTokens }) => inputTokens), [null, 120, 5]);
    assert.equal(reported[1].cacheWriteTokens, 50);
    assert.equal(reported[1].reasoningTokens, 12);
    assert.equal(observed.length, 2, "the context-only reading is never recorded as usage");
    assert.equal(observed.every((observation) => observation.eventId === undefined), true, "ordinary uncursored usage keeps independent capture IDs");
    assert.deepEqual(observed.map(({ provider, turnId }) => [provider, turnId]), [["claude", "input-1"], ["claude", "input-1"]]);
    assert.equal(observed[0].raw.cacheWriteTokens, 50);
    assert.equal(observed[0].raw.reasoningTokens, 12);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("ADR-496: a plan usage report goes to its observer, never into the turn, and a malformed one goes nowhere", async () => {
    const reports = [];
    const report = { windows: [{ kind: "fiveHour", usedPercent: 82, resetsAt: "2026-12-11T15:00:00.000Z", state: "warning" }],
      extraUsageInUse: false };
    const fixture = createFixture("completion", { publicCommentary: true,
      onPlanUsage: (planUsage) => { reports.push(planUsage); throw new Error("an observer failure never reaches the turn"); },
      usageEvents: [
        { type: "status", tag: "plan_usage", planUsage: report },
        { type: "status", tag: "plan_usage", planUsage: { windows: [{ kind: "fiveHour", usedPercent: 82, account: "someone@example.com" }] } },
        { type: "status", tag: "plan_usage" },
      ] });
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.deepEqual(reports, [report], "only the report that meets the contract is observed");
    assert.equal(JSON.stringify(events).includes("fiveHour"), false, "no turn event carries the plan");
    assert.equal(events.some(({ type }) => type === "TaskCompleted"), true, "the turn goes on to finish");
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("FR-RUNTIME-008: recovery is visible, request diagnostics include only counts and cannot break progress", async () => {
    const records = [];
    const fixture = createFixture("completion", {
      diagnostics: { async record(entry) { records.push(entry); throw new Error("log offline"); } },
      usageEvents: [
        { type: "status", tag: "provider_request_size", limitBytes: 16777216, observedBytes: 16777221,
          sentBytes: 0, removedImages: 0, text: "sensitive-canary" },
        { type: "status", tag: "compaction_started", reason: "requestSize" },
        { type: "status", tag: "provider_request_size", limitBytes: 16777216, observedBytes: 15400733,
          sentBytes: 7105990, removedImages: 8, text: "sensitive-canary" },
      ],
    });
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.ok(events.some(event => event.type === "PublicCommentaryDelta" && event.text.includes("Shortening the conversation")));
    assert.equal(events.at(-1).type, "TaskCompleted");
    assert.deepEqual(records.map(r => r.code), ["PROVIDER_REQUEST_TOO_LARGE", "PROVIDER_MEDIA_COMPACTED"]);
    assert.equal(records[0].workItemId, fixture.request.binding.taskId);
    assert.deepEqual(records[1].counters, { limitBytes: 16777216, observedBytes: 15400733, outboundBytes: 7105990, removedImages: 8 });
    assert.equal(JSON.stringify(records).includes("sensitive-canary"), false);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("ADR-400/FR-COST-003: a runtime's compaction reaches the session as one content-free ContextCompacted event", async () => {
    const fixture = createFixture("completion", { publicCommentary: true,
      usageEvents: [{ type: "status", tag: "compaction_completed", summary: "private-canary" }] });
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    const compacted = events.filter(({ type }) => type === "ContextCompacted");
    assert.equal(compacted.length, 1);
    assert.equal(compacted[0].inputId, "input-1");
    assert.equal(JSON.stringify(compacted[0]).includes("private-canary"), false, "the event carries no runtime text");
    assert.equal(events.some(({ type }) => type === "TaskCompleted"), true, "the turn goes on to finish");
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P8-33/FR-RUNTIME-003/004: ACP preserves exact cwd and receipt binding", async () => {
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    const start = fixture.client.requests.find(
      ({ method }) => method === "session.start",
    );
    assert.equal(start.params.cwd, fixture.request.manifest.workspace.worktreePath);
    assert.equal(start.params.sessionMode, "persistent");

    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.equal(
      events.find(({ type }) => type === "UsageReported")?.contextUsedTokens,
      38,
    );
    assert.deepEqual(
      events.slice(1).map(({ receipt }) => receipt),
      Array(events.length - 1).fill(fixture.input.receipt),
    );
    assert.equal(fixture.evidenceCollector.calls.length, 1);
    assert.equal(JSON.stringify(events).includes("agent:claude:acp:"), false);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("FR-RUNTIME-006: only bounded numeric session preparation evidence leaves the host", async () => {
    const sample = { sessionLookupMs: 1, sessionEnsureMs: 24, mcpSupportCheckMs: 2, sessionPreferencesMs: 5, steeringCheckMs: 0 };
    for (const preparationTiming of [sample, { ...sample, catalogRetryMs: 12 }, undefined,
      { ...sample, untrusted: 123 }, { ...sample, sessionEnsureMs: -1 }, { ...sample, sessionPreferencesMs: "private" },
      { ...sample, catalogRetryMs: 1.5 }, { sessionLookupMs: 2 }]) {
      const fixture = createFixture("completion", { preparationTiming });
      const measured = await fixture.backend.prepareSession({
        binding: fixture.request.binding, cwd: fixture.request.manifest.workspace.worktreePath,
      });
      assert.deepEqual(measured, preparationTiming === sample || preparationTiming?.catalogRetryMs === 12 ? preparationTiming : undefined);
      assert.deepEqual(fixture.client.requests.map(({ method }) => method), ["session.start"]);
    }
  });

  await assertContractCase("P8-35/FR-RUNTIME-002: readiness creates the exact session without a model turn", async () => {
    const fixture = createFixture("completion");

    await fixture.backend.prepareSession({
      binding: fixture.request.binding,
      cwd: fixture.request.manifest.workspace.worktreePath,
    });

    assert.deepEqual(
      fixture.client.requests.map(({ method }) => method),
      ["session.start"],
    );
    const preparedKey = fixture.client.requests[0].params.sessionKey;
    await fixture.backend.start(fixture.request);
    assert.equal(fixture.client.requests[1].params.sessionKey, preparedKey);
    assert.equal(fixture.client.requests[1].method, "session.start");
    assert.equal(fixture.client.requests[2].method, "turn.start");
  });

  await assertContractCase("P10DUALAGENT-02/ADR-393: the native conversation identity is a digest that changes only when the host replaces the conversation", async () => {
    let name = "acpx:v2:first";
    const fixture = createFixture("completion", { publicCommentary: true, runtimeSessionName: () => name });
    const input = { binding: fixture.request.binding, cwd: fixture.request.manifest.workspace.worktreePath };
    assert.equal(await fixture.backend.conversationIdentity(input), undefined, "nothing is known before the conversation opens");
    assert.deepEqual(fixture.client.requests, [], "reading the last identity calls nothing");
    const first = await fixture.backend.conversationIdentity({ ...input, open: true });
    assert.match(first, /^[a-f0-9]{64}$/u, "only a digest of the handle is kept");
    assert.equal(await fixture.backend.conversationIdentity({ ...input, open: true }), first, "a reused conversation keeps its identity");
    name = "acpx:v2:replaced";
    const replaced = await fixture.backend.conversationIdentity({ ...input, open: true });
    assert.notEqual(replaced, first, "a replaced conversation has a new identity");
    assert.equal(await fixture.backend.conversationIdentity(input), replaced);
    assert.deepEqual(fixture.client.requests.map(({ method }) => method), ["session.start", "session.start", "session.start"], "no model turn starts");
    await fixture.backend.start(fixture.request);
    assert.equal(await fixture.backend.conversationIdentity(input), replaced, "a turn's own session start records the same conversation");
  });

  await assertContractCase("P8-59/FR-RUNTIME-005/007: a host-bound local model starts without an ACP model re-apply", async () => {
    const localCapability = {
      ...capability,
      capabilityId: "acp:ollama-local",
      runtime: {
        family: "localModel",
        runtimeId: "ollama",
        version: "2.0.30",
      },
      modelId: "orchestra-qwen3.6:35b-a3b-16k",
    };
    const fixture = createFixture("completion", {
      agent: "ollama",
      capability: localCapability,
    });

    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    const params = fixture.client.requests[0].params;
    assert.equal(fixture.client.requests[0].method, "session.start");
    assert.equal("model" in params, false);
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.equal(events.at(-1).type, "TaskCompleted");
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P8-125/FR-RUNTIME-005/007: Ollama is admitted as a local-model backend family", async () => {
    const localCapability = {
      ...capability,
      capabilityId: "acp:ollama-local",
      runtime: {
        family: "localModel",
        runtimeId: "ollama",
        version: "b10639-5e6a37cb1",
      },
      modelId: "gemma4-26b-a4b-32k",
    };
    const fixture = createFixture("completion", {
      agent: "ollama",
      capability: localCapability,
    });

    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    assert.equal(fixture.client.requests[0].method, "session.start");
    assert.equal("model" in fixture.client.requests[0].params, false);
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.equal(events.at(-1).type, "TaskCompleted");
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P10RT-08/FR-RUNTIME-006: context preference reaches startup without starting a turn", async () => {
    for (const enabled of [undefined, false, true]) {
      const fixture = createFixture("completion", {
        agent: "codex", sessionModelPreference: "gpt-6-astra", experimentalContextManagement: enabled,
      });
      await fixture.backend.prepareSession({
        binding: fixture.request.binding, cwd: fixture.request.manifest.workspace.worktreePath,
      });
      assert.deepEqual(fixture.client.requests.map(({ method }) => method), ["session.start"]);
      assert.equal(fixture.client.requests[0].params.experimentalContextManagement, enabled === true);
    }
    const fixture = createFixture("completion");
    await fixture.backend.prepareSession({
      binding: fixture.request.binding, cwd: fixture.request.manifest.workspace.worktreePath,
    });
    assert.equal("experimentalContextManagement" in fixture.client.requests[0].params, false);
  });

  await assertContractCase("P8-59/FR-RUNTIME-006: an external adapter preserves its explicit ACP model preference", async () => {
    const fixture = createFixture("completion", {
      agent: "codex",
      sessionModelPreference: "gpt-5.6-terra",
    });

    await fixture.backend.prepareSession({
      binding: fixture.request.binding,
      cwd: fixture.request.manifest.workspace.worktreePath,
    });

    assert.equal(fixture.client.requests[0].params.model, "gpt-5.6-terra");
  });

  await assertContractCase("P8-51/FR-RUNTIME-003: ACP exposes explicit commentary but never thought chunks", async () => {
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();

    const events = await drain(fixture.backend.events(session.sessionId));
    const messages = events.filter(({ type }) => type === "MessageDelta");
    assert.deepEqual(
      messages.map(({ text }) => text),
      ["Completed."],
    );
    assert.deepEqual(
      messages.map(({ messageId }) => messageId),
      ["answer-1"],
    );
    assert.deepEqual(
      events.filter(({ type }) => type === "PublicCommentaryDelta").map(({ text }) => text),
      ["I am checking the bounded result."],
    );
    assert.deepEqual(
      events.filter(({ type }) => type === "AssistantVisibleDelta"),
      [],
    );
    assert.equal(
      events.find(({ type }) => type === "ToolStarted").toolCategory,
      "execute",
    );
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: ACP observes a reused tool-call ID as a new lifecycle", async () => {
    const fixture = createFixture("manual");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;

    /** Injects an activity event with this test session and the addressed input coordinates. */
    const emit = (event) => fixture.client.emit({
      kind: "event",
      payload: {
        kind: "turn.event",
        protocolVersion: "orchestra.acp-runtime-host.v1",
        sessionKey,
        requestId: "input-1",
        event,
      },
    });
    emit(projectRuntimeActivityEvent({
      type: "tool_call",
      toolCallId: "provider-call-0",
      title: "Call MCP tool",
      rawInput: { server: "orchestra", tool: "checkpoint_working_set", arguments: { body: "private-input" } },
      kind: "other",
      status: "in_progress",
    }));
    emit({
      type: "tool_call",
      toolCallId: "provider-call-0",
      title: "orchestra_checkpoint_working_set",
      kind: "other",
      status: "failed",
    });
    emit({
      type: "tool_call",
      toolCallId: "provider-call-0",
      title: "orchestra_checkpoint_working_set",
      kind: "other",
      status: "in_progress",
    });
    emit({
      type: "tool_call",
      toolCallId: "provider-call-0",
      title: "orchestra_checkpoint_working_set",
      kind: "other",
      status: "completed",
    });
    fixture.client.emit({
      kind: "event",
      payload: {
        kind: "turn.result",
        protocolVersion: "orchestra.acp-runtime-host.v1",
        sessionKey,
        requestId: "input-1",
        result: { status: "completed" },
      },
    });

    const events = await drain(fixture.backend.events(session.sessionId));
    assert.deepEqual(
      events
        .filter(({ type }) => type === "ToolStarted" || type === "ToolCompleted")
        .map(({ type, toolCallId, outcome }) => ({ type, toolCallId, outcome })),
      [
        { type: "ToolStarted", toolCallId: "provider-call-0", outcome: undefined },
        { type: "ToolCompleted", toolCallId: "provider-call-0", outcome: "failed" },
        { type: "ToolStarted", toolCallId: "provider-call-0", outcome: undefined },
        { type: "ToolCompleted", toolCallId: "provider-call-0", outcome: "succeeded" },
      ],
    );
    const namedCall = events.find(event => event.type === "ToolStarted" && event.toolCallId === "provider-call-0");
    assert.equal(namedCall.toolName, "mcp__orchestra__checkpoint_working_set");
    assert.equal(JSON.stringify(namedCall).includes("private-input"), false);
    assert.equal(projectRuntimeActivityEvent({ type: "tool_call", toolName: "exec_command", rawInput: { command: "private-command" } }).title, "tool.exec_command");
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("DIAGNOSTICS.md: a failed tool call carries the reason its runtime read, and a malformed one is dropped", async () => {
    const fixture = createFixture("manual");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;
    /** Injects an activity event with this test session and the addressed input coordinates. */
    const emit = (event) => fixture.client.emit({ kind: "event", payload: { kind: "turn.event",
      protocolVersion: "orchestra.acp-runtime-host.v1", sessionKey, requestId: "input-1", event } });
    const titles = new Map();
    emit(projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "diagram-1", title: "Call MCP tool", kind: "other", status: "in_progress",
      rawInput: { server: "orchestra", tool: "diagram_write", arguments: { name: "private-name" } } }, titles));
    emit(projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "diagram-1", title: "tool call", kind: "other", status: "failed",
      rawOutput: { isError: true, content: [{ type: "text", text: "MCP error -32602: Input validation error: Invalid arguments for tool diagram_write: "
        + "Invalid input: expected array, received undefined at diagram.edges" }] } }, titles));
    // A reason the service cannot admit is dropped; the call still completes as failed.
    emit({ type: "tool_call", toolCallId: "plan-1", title: "mcp__orchestra__plan_edit", kind: "other", status: "in_progress" });
    emit({ type: "tool_call", toolCallId: "plan-1", kind: "other", status: "failed", failure: { reasonCode: "not a code", field: "ops" } });
    // A completed call never carries one.
    emit({ type: "tool_call", toolCallId: "read-1", title: "mcp__orchestra__plan_read", kind: "other", status: "in_progress" });
    emit({ type: "tool_call", toolCallId: "read-1", kind: "other", status: "completed", failure: { reasonCode: "TOOL_OUTCOME_UNKNOWN" } });
    fixture.client.emit({ kind: "event", payload: { kind: "turn.result", protocolVersion: "orchestra.acp-runtime-host.v1",
      sessionKey, requestId: "input-1", result: { status: "completed" } } });
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.deepEqual(events.filter(({ type }) => type === "ToolCompleted").map(({ toolCallId, outcome, failure }) => [toolCallId, outcome, failure]), [
      ["diagram-1", "failed", { reasonCode: "TOOL_ARGUMENT_MISSING", field: "diagram.edges", issues: 1 }],
      ["plan-1", "failed", undefined],
      ["read-1", "succeeded", undefined],
    ]);
    assert.doesNotMatch(JSON.stringify(events), /private-name|expected array/);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P10TOOLCALLS-01/ADR-346: the runtime's mark of an agent's own MCP server reaches the Task's tool events", async () => {
    const fixture = createFixture("manual");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;
    const emit = (event) => fixture.client.emit({ kind: "event", payload: { kind: "turn.event",
      protocolVersion: "orchestra.acp-runtime-host.v1", sessionKey, requestId: "input-1", event } });
    const catalog = () => new Set(["orchestra"]);
    emit(projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "own-1", title: "mcp__github__create_issue", kind: "other",
      status: "in_progress", rawInput: { title: "private-title" } }, new Map(), false, new Map(), catalog));
    emit(projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "ours-1", title: "mcp__orchestra__notify_completion", kind: "other",
      status: "in_progress" }, new Map(), false, new Map(), catalog));
    emit({ type: "tool_call", toolCallId: "odd-1", title: "mcp__linear__list", kind: "other", status: "in_progress", toolSource: "elsewhere" });
    fixture.client.emit({ kind: "event", payload: { kind: "turn.result", protocolVersion: "orchestra.acp-runtime-host.v1",
      sessionKey, requestId: "input-1", result: { status: "completed" } } });
    const started = (await drain(fixture.backend.events(session.sessionId))).filter(({ type }) => type === "ToolStarted");
    assert.deepEqual(started.map(({ toolCallId, toolName, toolSource }) => [toolCallId, toolName, toolSource]), [
      ["own-1", "mcp__github__create_issue", "agent"],
      ["ours-1", "mcp__orchestra__notify_completion", "orchestra"],
      ["odd-1", "mcp__linear__list", undefined],
    ], "an unknown mark is dropped rather than trusted");
    assert.doesNotMatch(JSON.stringify(started), /private-title/u);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("FR-RUNTIME-008/009: accepted bridge receipt is observable without an ACP tool event", async () => {
    const fixture = createFixture("manual");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;
    const emit = event => fixture.client.emit({ kind: "event", payload: {
      kind: "turn.event", protocolVersion: "orchestra.acp-runtime-host.v1",
      sessionKey, requestId: "input-1", event,
    } });
    emit({ type: "status", tag: "terminal_notification_accepted", kind: "submission", source: "bridge_receipt" });
    emit({ type: "status", tag: "terminal_notification_accepted", kind: "submission", source: "bridge_receipt" });
    fixture.client.emit({ kind: "event", payload: { kind: "turn.result",
      protocolVersion: "orchestra.acp-runtime-host.v1", sessionKey, requestId: "input-1",
      result: { status: "completed" } } });
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.equal(events.filter(event => event.type === "TerminalNotificationAccepted").length, 1);
    assert.equal(events.some(event => event.type === "ToolCompleted"), false);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("ADR-260: provider conditions keep their code and an output-limit stop is marked", async () => {
    for (const code of ["CONFIGURATION_INVALID", "CONTEXT_WINDOW_EXCEEDED", "PROVIDER_HISTORY_INVALID", "PROVIDER_REQUEST_TOO_LARGE", "PROVIDER_RATE_LIMITED", "PROVIDER_QUOTA_EXHAUSTED", "PROVIDER_REFUSED", "SHELL_TOOL_TIMEOUT"]) {
      const fixture = createFixture("manual");
      const session = await fixture.backend.start(fixture.request);
      await fixture.readyToSend;
      await fixture.backend.send(session.sessionId, fixture.input);
      const sessionKey = fixture.client.requests[0].params.sessionKey;
      fixture.client.emit({ kind: "event", payload: { kind: "turn.result", protocolVersion: "orchestra.acp-runtime-host.v1",
        sessionKey, requestId: "input-1", result: { status: "failed", error: { code, retryable: false } } } });
      const events = await drain(fixture.backend.events(session.sessionId));
      const failed = events.find(event => event.type === "TaskFailed");
      if (code === "PROVIDER_REQUEST_TOO_LARGE") {
        assert.ok(events.some(event => event.type === "PublicCommentaryDelta" && event.text.includes("too large to send")));
      }
      assert.equal(failed?.code, code, `${code} is not collapsed into TRANSPORT_FAILURE`);
      assert.equal(failed?.retryable, false);
      await fixture.backend.close(session.sessionId);
    }
    const fixture = createFixture("manual");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;
    fixture.client.emit({ kind: "event", payload: { kind: "turn.result", protocolVersion: "orchestra.acp-runtime-host.v1",
      sessionKey, requestId: "input-1", result: { status: "completed", stopReason: "max_tokens" } } });
    const completed = (await drain(fixture.backend.events(session.sessionId))).find(event => event.type === "TaskCompleted");
    assert.equal(completed?.summaryCode, "acp-turn-output-limit");
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P8-84/UI-165: ACP emits only assistant-visible output for an admitted visible turn", async () => {
    const fixture = createFixture("completion", {
      publicCommentary: true,
      responseVisibility: "assistantVisible",
    });
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    await fixture.releaseCompletion();

    const events = await drain(fixture.backend.events(session.sessionId));
    assert.deepEqual(
      events
        .filter(({ type }) => type === "AssistantVisibleDelta")
        .map(({ messageId, text }) => ({ messageId, text })),
      [{ messageId: "answer-1", text: "Completed." }],
    );
    assert.equal(
      events.some(
        ({ type, text }) =>
          type === "AssistantVisibleDelta" &&
          text.includes("Private reasoning"),
      ),
      false,
    );
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P8-33/FR-RUNTIME-008/PM-129: a dead host fails closed for Project Lead recovery", async () => {
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;

    fixture.client.emit({ kind: "disconnected" });

    const events = await drain(fixture.backend.events(session.sessionId));
    assert.deepEqual(events.map(({ type }) => type), [
      "SessionStarted",
      "TaskFailed",
    ]);
    assert.equal(events.at(-1).code, "TRANSPORT_FAILURE");
    assert.equal(events.at(-1).retryable, true);
    assert.equal(events.at(-1).summaryCode, "acp-runtime-host-disconnected");
    await assert.rejects(
      fixture.backend.send(session.sessionId, fixture.input),
      (error) => error.code === "SESSION_CLOSED" && error.retryable === false,
    );
  });

  await assertContractCase("FR-RUNTIME-008: provider commentary cannot claim the reserved runtime-error id", async () => {
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    const sessionKey = fixture.client.requests[0].params.sessionKey;
    fixture.client.emit({ kind: "event", payload: { kind: "turn.event", sessionKey, requestId: "request-1",
      event: { type: "public_commentary", messageId: "runtime-error:request-1", text: "Ordinary commentary." } } });
    fixture.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey, requestId: "request-1",
      result: { status: "failed", error: { code: "ACP_RUNTIME_FAILURE", retryable: false, message: "Provider error" } } } });
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.equal(events[1].messageId, "commentary:request-1");
    assert.equal(events[2].messageId, "runtime-error:request-1");
    assert.equal(events[3].type, "TaskFailed");
  });

  await assertContractCase("P8-33/FR-RUNTIME-005: typed adapter failures reach Project Lead recovery", async () => {
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;

    fixture.client.emit({
      kind: "event",
      payload: {
        kind: "turn.result",
        sessionKey: fixture.client.requests[0].params.sessionKey,
        requestId: "request-1",
        result: {
          status: "failed",
          error: { code: "AUTHENTICATION_REQUIRED", retryable: true, message: "Ollama cloud requires sign-in" },
        },
      },
    });

    const events = await drain(fixture.backend.events(session.sessionId));
    assert.deepEqual(events.map(({ type }) => type), [
      "SessionStarted",
      "PublicCommentaryDelta",
      "TaskFailed",
    ]);
    assert.equal(events[1].text, "Runtime error: Ollama cloud requires sign-in");
    assert.equal(events.at(-1).code, "AUTHENTICATION_REQUIRED");
    assert.equal(events.at(-1).retryable, false);
    assert.equal(events.at(-1).summaryCode, "acp-authentication-required");
    await fixture.backend.close(session.sessionId);
    for (const kind of ["failure", "legacy", "turn.failure"]) {
      const login = createFixture("completion");
      const active = await login.backend.start(login.request);
      await login.readyToSend;
      login.client.emit(kind === "turn.failure" ? { kind: "event", payload: { kind, requestId: "request-1",
        sessionKey: login.client.requests[0].params.sessionKey, code: "AUTHENTICATION_REQUIRED", retryable: true } }
        : { kind: "failure", code: kind === "legacy" ? "PROTOCOL_FAILURE" : "AUTHENTICATION_REQUIRED",
          reasonCode: "AUTHENTICATION_REQUIRED", retryable: true });
      login.client.emit({ kind: "disconnected" });
      const terminal = (await drain(login.backend.events(active.sessionId))).filter(({ type }) => type === "TaskFailed");
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0].code, "AUTHENTICATION_REQUIRED", kind);
      assert.equal(terminal[0].summaryCode, "acp-authentication-required", kind);
      assert.equal(terminal[0].retryable, false, kind);
      await login.backend.close(active.sessionId);
    }
    // A refused follow-up or restore can have a retained earlier execution. Preserve its identity without another prompt.
    const signIn = new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true, "AUTHENTICATION_REQUIRED");
    const runtime = {};
    const followUp = createFixture("completion", { runtime, beforeInput: () => { throw signIn; } });
    const retained = await followUp.backend.start(followUp.request);
    await followUp.readyToSend;
    await assert.rejects(followUp.backend.send(retained.sessionId, followUp.input),
      { operation: "send", code: "AUTHENTICATION_REQUIRED", retryable: false });
    assert.equal(followUp.client.requests.filter(request => request.method === "turn.start").length, 1);
    const restore = createFixture("completion", { runtime, restoreError: signIn });
    await assert.rejects(restore.backend.recover(followUp.request.binding), error => {
      assert.equal(error.failure.cause, "AUTHENTICATION_REQUIRED");
      assert.equal(error.failure.effect, "uncertain");
      assert.equal(error.failure.recovery, "none");
      return true;
    });
    assert.deepEqual(restore.client.requests.map(request => request.method), ["execution.restore"]);
    await Promise.all([followUp.client.close(), restore.client.close()]);
    const unsupported = createFixture("completion");
    const unsupportedSession = await unsupported.backend.start(unsupported.request);
    await unsupported.readyToSend;
    unsupported.client.emit({ kind: "event", payload: { kind: "turn.result",
      sessionKey: unsupported.client.requests[0].params.sessionKey, requestId: "request-1",
      result: { status: "failed", error: { code: "MODEL_UNSUPPORTED", retryable: false } } } });
    const compatibility = (await drain(unsupported.backend.events(unsupportedSession.sessionId))).at(-1);
    assert.equal(compatibility.code, "MODEL_UNSUPPORTED", "the typed installed-model rejection survives the neutral backend");
    assert.equal(compatibility.retryable, false, "installation discovery cannot authorize another turn");
    await unsupported.backend.close(unsupportedSession.sessionId);
    for (const reason of ["ACP_RUNTIME_EVENT_FRAME_TOO_LARGE", "ACP_RUNTIME_PIPE_FAILED", "secret-canary"]) {
      const failed = createFixture("completion");
      const active = await failed.backend.start(failed.request);
      await failed.readyToSend;
      failed.client.emit({ kind: "failure", code: "PROTOCOL_FAILURE", retryable: false, reasonCode: reason,
        counters: { eventFrameBytes: 464_768, eventFrameByteLimit: 262_144, privateCanary: 123 } });
      failed.client.emit({ kind: "disconnected" });

      const terminal = (await drain(failed.backend.events(active.sessionId))).filter(({ type }) => type === "TaskFailed");
      assert.equal(terminal.length, 1);
      assert.equal(terminal[0].code, reason === "secret-canary" ? "PROTOCOL_FAILURE" : reason);
      assert.deepEqual(terminal[0].counters, { eventFrameBytes: 464_768, eventFrameByteLimit: 262_144 });
      assert.doesNotMatch(JSON.stringify(terminal), /privateCanary|secret-canary/);
    }
  });

  await assertContractCase("P10LIMITGUIDANCE-01/FR-RUNTIME-003/008: captured request limits explain one terminal stop and retain explicit retry ownership", async () => {
    for (const [kind, budget] of [["turn.result", undefined], ["turn.failure", "totalRequests"]]) {
      const fixture = createFixture("completion", { providerRequestLimit: async () => 999, providerRequestsPerMinute: () => 999 });
      const session = await fixture.backend.start(fixture.request);
      await fixture.readyToSend;
      const sessionKey = fixture.client.requests[0].params.sessionKey;
      const wrapped = { message: 'Internal error: Unprocessable Entity: {"error":{"code":"TURN_LIMIT_EXCEEDED","retryable":false}}' };
      // This is the host's actual public-error seam: it suppresses the wrapped
      // local limit so the terminal controller can include the captured counts.
      assert.equal(openRouterFailureMessage(wrapped), undefined);
      const emit = (payload) => fixture.client.emit({ kind: "event", payload: { sessionKey, requestId: "request-1", ...payload } });
      emit({ kind: "turn.event", event: { type: "status", tag: "provider_budget_exhausted",
        ...(budget === undefined ? {} : { budget }),
        breakdown: { providerRequests: 7, maximumProviderRequests: 7, inputTokens: 999_999, privateCanary: "private-canary" } } });
      emit({ kind: "turn.event", event: { type: "status", tag: "provider_budget_exhausted",
        breakdown: { providerRequests: 999, maximumProviderRequests: 999 } } });
      const terminal = kind === "turn.result"
        ? { kind, result: normalizeTurnResult({ status: "failed", error: wrapped }) }
        : { kind, code: "TURN_LIMIT_EXCEEDED", retryable: false };
      emit(terminal);
      emit(terminal); // a replay cannot duplicate terminal commentary
      const events = await drain(fixture.backend.events(session.sessionId));
      assert.deepEqual(events.map(({ type }) => type), ["SessionStarted", "PublicCommentaryDelta", "TaskFailed"]);
      const guidance = events[1];
      assert.match(guidance.text, /your model request limit \(7 requests; limit 7\)/u);
      assert.match(guidance.text, /It applies when the model provider doesn't report token use, or when the token budget is off/u);
      assert.match(guidance.text, /Large Tasks may legitimately need more requests/u);
      assert.match(guidance.text, /Settings → Limits → Model requests per execution/u);
      assert.match(guidance.text, /save, then explicitly retry this Task or start a new Agent turn/u);
      assert.match(guidance.text, /Saving alone does not restart work/u);
      assert.doesNotMatch(guidance.text, /OpenRouter:|Runtime error:|999|private-canary|inputTokens/u);
      assert.equal(guidance.inputId, "request-1");
      assert.deepEqual(guidance.receipt, fixture.request.receipt);
      assert.equal(events.at(-1).code, "TURN_LIMIT_EXCEEDED");
      assert.equal(events.at(-1).retryable, false);
      assert.equal(events.at(-1).summaryCode, "acp-turn-limit-exceeded");
      assert.equal(fixture.client.requests.filter(({ method }) => method === "turn.start").length, 1);
      await fixture.backend.close(session.sessionId);
    }
  });

  await assertContractCase("P10LIMITGUIDANCE-01/FR-RUNTIME-003/008: native step limits and malformed or stale count observations do not invent a configured cap", async () => {
    const invalidCounts = [undefined, {}, { providerRequests: "7", maximumProviderRequests: 7 },
      { providerRequests: 7, maximumProviderRequests: "7" }, { providerRequests: 7, maximumProviderRequests: null },
      { providerRequests: 1.5, maximumProviderRequests: 1.5 }, { providerRequests: -1, maximumProviderRequests: -1 },
      { providerRequests: 0, maximumProviderRequests: 0 }, { providerRequests: 10_001, maximumProviderRequests: 10_001 },
      { providerRequests: Number.MAX_SAFE_INTEGER + 1, maximumProviderRequests: Number.MAX_SAFE_INTEGER + 1 },
      { providerRequests: NaN, maximumProviderRequests: NaN }, { providerRequests: 8, maximumProviderRequests: 7 }];
    for (const breakdown of invalidCounts) {
      const fixture = createFixture("completion", { providerRequestLimit: async () => 7 });
      const session = await fixture.backend.start(fixture.request);
      await fixture.readyToSend;
      const sessionKey = fixture.client.requests[0].params.sessionKey;
      fixture.client.emit({ kind: "event", payload: { kind: "turn.event", sessionKey, requestId: "request-1",
        event: { type: "status", tag: "provider_budget_exhausted", breakdown } } });
      fixture.client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey, requestId: "request-1",
        result: normalizeTurnResult({ status: "completed", stopReason: "max_steps" }) } });
      const events = await drain(fixture.backend.events(session.sessionId));
      assert.equal(events.filter(({ type }) => type === "PublicCommentaryDelta").length, 1);
      assert.match(events[1].text, /reached a request or step limit/u);
      assert.match(events[1].text, /If the model request cap caused the stop/u);
      assert.doesNotMatch(events[1].text, /your model request limit|7 requests|limit 7/u);
      assert.equal(events.at(-1).retryable, false);
      await fixture.backend.close(session.sessionId);
    }
    // ADR-340: the per-minute rate paces requests and never stops a turn, so a rate observation names no cap either.
    for (const [budget, windowSeconds] of [["requestRate", 60], ["requestRate", undefined], ["requestRate", "60"],
      ["requestRate", 59], ["requestRate", null], ["unknown", 60], [undefined, 60], ["totalRequests", 60]]) {
      const fixture = createFixture("completion");
      const session = await fixture.backend.start(fixture.request);
      await fixture.readyToSend;
      const sessionKey = fixture.client.requests[0].params.sessionKey;
      fixture.client.emit({ kind: "event", payload: { kind: "turn.event", sessionKey, requestId: "request-1",
        event: { type: "status", tag: "provider_budget_exhausted", budget,
          breakdown: { providerRequests: 7, maximumProviderRequests: 7, windowSeconds } } } });
      fixture.client.emit({ kind: "event", payload: { kind: "turn.failure", sessionKey, requestId: "request-1",
        code: "TURN_LIMIT_EXCEEDED", retryable: false } });
      const events = await drain(fixture.backend.events(session.sessionId));
      assert.match(events[1].text, /reached a request or step limit/u);
      assert.doesNotMatch(events[1].text, /your model request (?:rate )?limit|7 requests|limit 7/u);
      await fixture.backend.close(session.sessionId);
    }
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;
    for (const coordinates of [{ sessionKey, requestId: "request-1" },
      { sessionKey, requestId: "unknown-turn" }, { sessionKey: "foreign-session", requestId: "input-1" }]) {
      fixture.client.emit({ kind: "event", payload: { kind: "turn.event", ...coordinates,
        event: { type: "status", tag: "provider_budget_exhausted", breakdown: { providerRequests: 3, maximumProviderRequests: 3 } } } });
    }
    fixture.client.emit({ kind: "event", payload: { kind: "turn.failure", sessionKey, requestId: "input-1",
      code: "TURN_LIMIT_EXCEEDED", retryable: false } });
    const events = await drain(fixture.backend.events(session.sessionId));
    assert.equal(events.filter(({ type }) => type === "PublicCommentaryDelta").length, 1);
    assert.match(events[1].text, /reached a request or step limit/u);
    assert.doesNotMatch(events[1].text, /3 requests|limit 3/u);
    assert.equal(events[1].inputId, fixture.input.inputId);
    assert.deepEqual(events[1].receipt, fixture.input.receipt);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("P10RT-09/FR-RUNTIME-003/008: connection observations are fenced, deduplicated, and non-terminal", async () => {
    const fixture = createFixture("completion");
    const session = await fixture.backend.start(fixture.request);
    await fixture.readyToSend;
    await fixture.backend.send(session.sessionId, fixture.input);
    const sessionKey = fixture.client.requests[0].params.sessionKey;

    /** Injects an activity event with this test session and the addressed input coordinates. */
    const emit = (event, requestId = "input-1") => fixture.client.emit({
      kind: "event", payload: { kind: "turn.event", protocolVersion: "orchestra.acp-runtime-host.v1",
        sessionKey, requestId, event },
    });
    const retry = { type: "provider_connection", status: "retrying", reasonCode: "PROVIDER_STREAM_DISCONNECTED",
      message: "private-provider-error", raw: { credential: "private-canary" } };
    emit(retry, "request-1"); // superseded by the addressed input
    emit({ ...retry, reasonCode: "private-arbitrary-code" });
    emit({ ...retry, reasonCode: ["PROVIDER_STREAM_DISCONNECTED"] });
    emit(retry);
    emit(retry);
    emit({ type: "status", tag: "usage_update", used: 1, size: 32768 });
    emit({ type: "text_delta", stream: ["thought"], text: "private-malformed-content" });
    emit(retry); // polling is not recovery
    emit({ type: "text_delta", stream: "thought", text: "private-reasoning-canary" });
    emit(retry);
    emit({ type: "public_commentary", messageId: "ack", text: "Acknowledged." });
    // Completion remains the exact caller's terminal receipt, not the warning.
    fixture.client.emit({ kind: "event", payload: {
      kind: "turn.result", protocolVersion: "orchestra.acp-runtime-host.v1", sessionKey,
      requestId: "input-1", result: { status: "completed" },
    } });
    const events = await drain(fixture.backend.events(session.sessionId));
    const status = events.filter(({ type }) => type === "ProviderConnectionStatus");
    assert.deepEqual(status.map(({ status }) => status), ["retrying", "restored", "retrying", "restored"]);
    assert.ok(status.every(({ receipt, inputId }) => inputId === fixture.input.inputId &&
      receipt.causationId === fixture.input.receipt.causationId));
    assert.equal(events.at(-1).type, "TaskCompleted");
    assert.equal(fixture.client.requests.filter(({ method }) => method === "turn.start").length, 2);
    assert.equal(JSON.stringify(events).includes("private-"), false);
    await fixture.backend.close(session.sessionId);
  });

  await assertContractCase("ADR-151/FR-RUNTIME-008: request overflow retains its typed reason and safe counters", async () => {
    const counters = { requestFrameBytes: 262_145, requestFrameByteLimit: 262_144 };
    const fixture = createFixture("manual", { turnError: new AcpRuntimeHostClientError(
      "PROTOCOL_FAILURE", false, "ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE", counters) });
    await assert.rejects(fixture.backend.start(fixture.request), (error) => {
      assert.equal(error.detailCode, "REQUEST_FRAME_TOO_LARGE");
      assert.equal(error.retryable, false);
      assert.deepEqual(error.counters, counters);
      return true;
    });
    assert.deepEqual(fixture.client.requests.map(({ method }) => method), ["session.start", "turn.start"]);
  });
}
