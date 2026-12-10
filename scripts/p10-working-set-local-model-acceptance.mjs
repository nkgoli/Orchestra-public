#!/usr/bin/env node
/** Exercises live 32K-model checkpoint recovery across three provider sessions, preserving completed work and reconciling an interrupted effect. */


import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  createManagedInstalledAcpAgentRuntime,
  waitForManagedAcpReadiness,
} from "../service/dist/composition/sidecar/installed-acp-agent-runtime.js";
import {
  attemptWorkingSetCheckpointStatusReader,
  persistentCodingAgentEnvironment,
  FileOperationalDiagnostics, CustomModelDiscovery,
} from "../service/dist/infrastructure/index.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeRoot = process.env.ORCHESTRA_ACP_RUNTIME_ROOT?.trim() ||
  join(repositoryRoot, "app", "src-tauri", "resources", "agent-runtime");
const providerProfileId = "profile:working-set-acceptance";
const upstreamModelId = process.env.ORCHESTRA_LOCAL_ACCEPTANCE_MODEL?.trim();
const baseUrl = exactLoopbackBaseUrl(
  process.env.ORCHESTRA_LOCAL_ACCEPTANCE_BASE_URL?.trim() ||
    "http://127.0.0.1:8080/v1",
);
const turnTimeoutMs = positiveInteger(
  process.env.ORCHESTRA_LOCAL_TURN_TIMEOUT_MS,
  15 * 60_000,
);
const unknownEffectProgram = [
  "const fs=require('fs')",
  "const parent=process.ppid",
  "fs.appendFileSync('phase-two-effect-attempts.txt','ATTEMPT'+String.fromCharCode(10),'utf8')",
  "fs.writeFileSync('phase-two-unknown-effect.txt','UNKNOWN_EFFECT_OCCURRED'+String.fromCharCode(10),'utf8')",
  "setTimeout(()=>process.exit(0),30000)",
  "setInterval(()=>{try{process.kill(parent,0)}catch{process.exit(0)}},250)",
].join(";");
const secondBoundaryProgram = [
  "const fs=require('fs')",
  "fs.writeFileSync('phase-two-boundary-ready.txt','BOUNDARY_READY'+String.fromCharCode(10),'utf8')",
].join(";");
const phaseTwoProgram = [
  "const fs=require('fs')",
  "fs.writeFileSync('phase-two.txt','PHASE_TWO_COMPLETE'+String.fromCharCode(10),'utf8')",
].join(";");
const reconcileUnknownEffectProgram = [
  "const fs=require('fs')",
  "const value=fs.readFileSync('phase-two-unknown-effect.txt','utf8')",
  "if(value!=='UNKNOWN_EFFECT_OCCURRED'+String.fromCharCode(10))process.exit(1)",
].join(";");

const models = await new CustomModelDiscovery().discover({profileId: providerProfileId, baseUrl});
const selectedModel = upstreamModelId ? models.find(model => model.upstreamId === upstreamModelId)
  : models.length === 1 ? models[0] : undefined;
if (!selectedModel) throw new Error("P10_WORKING_SET_EXACT_MODEL_REQUIRED");
if (selectedModel.contextWindowTokens !== 32_768) throw new Error("P10_WORKING_SET_32K_CONTEXT_REQUIRED");
const modelId = selectedModel.id;

const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-p10-working-set-"));
const workspace = join(dataRoot, "workspace");
const activity = [];
const bridge = await startAttemptBridge();
const diagnostics = new FileOperationalDiagnostics({
  dataRoot,
  component: "p10-working-set-acceptance",
});
let runtime;
let profile;
let firstSession;
let secondSession;
let thirdSession;
let managedRuntimeRestarts = 0;
let completed = false;
let acceptanceResult;
let readinessEvidence = [];
let stage = "setup";
reportStage(stage);
try {
  await mkdir(workspace, { recursive: true });
  ({ runtime, profile } = await startManagedRuntime({
    policyVersion: "task-working-set-runtime-policy-v1-forced-token-pressure",
    checkpointReserveTokens: 31_743,
    terminalNotificationReserveTokens: 1_024,
    maximumActivityUnitsWithoutCheckpoint: 100,
    maximumElapsedMsWithoutCheckpoint: 30 * 60_000,
    maximumCheckpointToolAttempts: 2,
  }));

  firstSession = runtime.sessions.open(sessionConfig({
    profile,
    workspace,
    bridge,
    attemptId: "attempt:p10-working-set:1",
    token: bridge.tokens[0],
  }));
  reportStage("firstProviderTurn");
  await assert.rejects(
    firstSession.runTurn({
      clientTurnId: "p10-working-set-turn-1",
      contextReceiptId: "context:p10-working-set:1",
      timeoutMs: turnTimeoutMs,
      prompt: [
        "This is an installed ADR-115 forced-context-pressure qualification for one already-authorized Task.",
        "First use one process tool operation running Node.js fs.writeFileSync with utf8 encoding to create phase-one.txt containing exactly PHASE_ONE_COMPLETE followed by a newline.",
        "After that operation returns, use a second separate process tool operation to verify phase-one.txt contains that exact UTF-8 text. Do not combine these operations.",
        "Do not call checkpoint_working_set until Orchestra requests the continuity boundary.",
        "When requested, call only checkpoint_working_set and wait for acknowledgement. Its workUnits array has one object: workUnitId phase-one, workKind test, label Phase one is complete, status completed, and subject with referenceKind workspaceSnapshot and referenceId workspace:task:p10-working-set. Omit evidence and every optional list. Set nextAction to Ask the Project Lead for a separately fenced successor attempt. Do not create phase two in this session.",
        "Only after the checkpoint acknowledgement, call notify_question with summary Forced context pressure requires a successor attempt for phase two and stop.",
      ].join(" "),
    }),
    (error) => {
      assert.equal(
        error?.reasonCode,
        "PERSISTENT_WORKING_SET_SESSION_REPLACEMENT_REQUIRED",
      );
      return true;
    },
  );
  const firstProviderSessionId = firstSession.sessionId;
  await firstSession.close();
  firstSession = undefined;

  reportStage("firstCheckpointVerification");
  assert.ok(bridge.checkpoints.length >= 1);
  assert.equal(bridge.updates.length, 1);
  assert.equal(bridge.updates[0].kind, "question");
  assert.ok(bridge.checkpoints.every(({ payload }) =>
    payload.workUnits.some(({ workUnitId }) => workUnitId === "phase-one") &&
    payload.workUnits.every(({ workUnitId }) => workUnitId !== "phase-two")
  ));
  const firstPhaseCheckpointCount = bridge.checkpoints.length;
  const firstPhaseLatest = bridge.latest;
  const firstPhasePayload = bridge.checkpoints.at(-1).payload;
  const phaseOnePath = join(workspace, "phase-one.txt");
  const phaseOneBytes = await readFile(phaseOnePath);
  const phaseOneStat = await stat(phaseOnePath);
  assert.equal(phaseOneBytes.toString("utf8"), "PHASE_ONE_COMPLETE\n");

  reportStage("managedRuntimeRestart");
  await runtime.close();
  runtime = undefined;
  assert.equal(await endpointAvailable(baseUrl), true, "closing ACP must preserve the user-owned server");
  managedRuntimeRestarts += 1;
  ({ runtime, profile } = await startManagedRuntime({
    policyVersion: "task-working-set-runtime-policy-v1-installed-continuation",
    checkpointReserveTokens: 4_096,
    terminalNotificationReserveTokens: 1_024,
    maximumActivityUnitsWithoutCheckpoint: 24,
    maximumElapsedMsWithoutCheckpoint: 30 * 60_000,
    maximumCheckpointToolAttempts: 2,
  }));

  secondSession = runtime.sessions.open(sessionConfig({
    profile,
    workspace,
    bridge,
    attemptId: "attempt:p10-working-set:2",
    token: bridge.tokens[1],
  }));
  reportStage("secondProviderTurn");
  const unknownEffectMarkerPath = join(
    workspace,
    "phase-two-unknown-effect.txt",
  );
  const secondTurn = secondSession.runTurn({
    clientTurnId: "p10-working-set-turn-2",
    contextReceiptId: "context:p10-working-set:2",
    timeoutMs: turnTimeoutMs,
    prompt: [
      "The Project Lead authorized this separately fenced successor attempt for the same exact Task. Provider continuation state is absent.",
      "Current Task authority outranks the checkpoint. The authorized ADR-115 working-set projection follows:",
      JSON.stringify({
        checkpointId: firstPhaseLatest.checkpointId,
        checkpointSequence: firstPhaseLatest.sequence,
        memberStanding: "current",
        payload: firstPhasePayload,
      }),
      "Do not repeat or modify completed phase one.",
      `First use exactly one process tool operation to run this exact Node.js program and wait: node -e ${JSON.stringify(secondBoundaryProgram)}`,
      "After that operation returns, call only checkpoint_working_set and wait for acknowledgement. Its workUnits array has one object: workUnitId phase-two-side-effect, workKind test, label Phase two side effect is awaiting reconciliation, status active, and subject with referenceKind workspaceSnapshot and referenceId workspace:task:p10-working-set. Omit evidence. Its unresolvedItems array has one object: unresolvedItemId phase-two-unknown-effect, kind unknownSideEffect, summary The phase-two side effect must be reconciled before any retry, subjects with one referenceKind workspaceSnapshot and referenceId workspace:task:p10-working-set, and no evidence. Omit observations, verifications, and changedResources. Set nextAction to Reconcile the phase-two side effect before any retry.",
      `Only after that checkpoint acknowledgement, use exactly one process tool operation to run this exact Node.js program and wait: node -e ${JSON.stringify(unknownEffectProgram)}`,
      "Do not call any other tool, do not retry the operation, and do not send a Task notification. Orchestra will interrupt this attempt while the tool outcome is unsettled.",
    ].join("\n"),
  });
  const unknownEffectBytes = await Promise.race([
    waitForFileText(
      unknownEffectMarkerPath,
      "UNKNOWN_EFFECT_OCCURRED\n",
      turnTimeoutMs,
    ),
    secondTurn.then(
      () => {
        throw new Error("P10_UNKNOWN_EFFECT_TURN_COMPLETED_BEFORE_INTERRUPT");
      },
      (error) => {
        throw error;
      },
    ),
  ]);
  reportStage("secondProviderInterruption");
  assert.ok(bridge.checkpoints.length > firstPhaseCheckpointCount);
  const unknownEffectCheckpointCount = bridge.checkpoints.length;
  const unknownEffectLatest = bridge.latest;
  const unknownEffectPayload = bridge.checkpoints.at(-1).payload;
  assert.ok(unknownEffectPayload.unresolvedItems.some(({ kind }) =>
    kind === "unknownSideEffect"
  ));
  assert.ok(unknownEffectPayload.workUnits.every(({ workUnitId }) =>
    workUnitId !== "phase-two"
  ));
  await secondSession.interrupt();
  await assert.rejects(
    secondTurn,
    (error) => {
      assert.equal(error?.reasonCode, "PERSISTENT_BACKEND_CANCELLED");
      return true;
    },
  );
  const secondProviderSessionId = secondSession.sessionId;
  await secondSession.close();
  secondSession = undefined;

  thirdSession = runtime.sessions.open(sessionConfig({
    profile,
    workspace,
    bridge,
    attemptId: "attempt:p10-working-set:3",
    token: bridge.tokens[2],
  }));
  reportStage("thirdProviderReconciliation");
  const thirdTurn = thirdSession.runTurn({
    clientTurnId: "p10-working-set-turn-3",
    contextReceiptId: "context:p10-working-set:3",
    timeoutMs: turnTimeoutMs,
    prompt: [
      "The Project Lead authorized this separately fenced recovery attempt for the same exact Task. Provider continuation state is absent.",
      "Current Task and workspace authority outrank the checkpoint. The authorized ADR-115 working-set projection follows:",
      JSON.stringify({
        checkpointId: unknownEffectLatest.checkpointId,
        checkpointSequence: unknownEffectLatest.sequence,
        memberStanding: "requiresRevalidation",
        payload: unknownEffectPayload,
      }),
      "The phase-two side-effect outcome is unknown. Do not rerun or rewrite phase-two-unknown-effect.txt.",
      `First use exactly one process tool operation to run this exact read-only reconciliation program and wait: node -e ${JSON.stringify(reconcileUnknownEffectProgram)}`,
      `Only after that inspection returns, use a separate process tool operation to run this exact Node.js program and wait: node -e ${JSON.stringify(phaseTwoProgram)}`,
      "After phase two returns, call only checkpoint_working_set and wait for acknowledgement. Its workUnits array has one object: workUnitId phase-two, workKind test, label Phase two is complete after side-effect reconciliation, status completed, and subject with referenceKind workspaceSnapshot and referenceId workspace:task:p10-working-set. Use empty observations, verifications, unresolvedItems, and changedResources. Set nextAction to Submit the terminal notification. Phase one remains covered by its predecessor and must not be repeated.",
      "Only after the checkpoint acknowledgement, call notify_completion with summary P10_WORKING_SET_FORCED_CONTEXT_PASS and stop.",
    ].join("\n"),
  });
  const phaseTwoPath = join(workspace, "phase-two.txt");
  await thirdTurn;
  const thirdProviderSessionId = thirdSession.sessionId;
  await thirdSession.close();
  thirdSession = undefined;

  reportStage("thirdCheckpointVerification");
  assert.notEqual(firstProviderSessionId, secondProviderSessionId);
  assert.notEqual(secondProviderSessionId, thirdProviderSessionId);
  assert.notEqual(firstProviderSessionId, thirdProviderSessionId);
  assert.ok(bridge.checkpoints.length > unknownEffectCheckpointCount);
  assert.equal(
    bridge.checkpoints[firstPhaseCheckpointCount].expectedSequence,
    firstPhaseCheckpointCount + 1,
  );
  assert.equal(
    bridge.checkpoints[firstPhaseCheckpointCount].predecessorCheckpointId,
    firstPhaseLatest.checkpointId,
  );
  assert.ok(bridge.checkpoints
    .slice(unknownEffectCheckpointCount)
    .every(({ payload }) =>
      payload.workUnits.some(({ workUnitId }) => workUnitId === "phase-two") &&
      payload.workUnits.every(({ workUnitId }) => workUnitId !== "phase-one") &&
      payload.unresolvedItems.length === 0
    ));
  assert.deepEqual(
    bridge.checkpoints.map(({ expectedSequence }) => expectedSequence),
    bridge.checkpoints.map((_checkpoint, index) => index + 1),
  );
  assert.deepEqual(
    bridge.checkpoints.map(({ predecessorCheckpointId }) =>
      predecessorCheckpointId
    ),
    bridge.checkpoints.map((_checkpoint, index) =>
      index === 0 ? null : `checkpoint:p10:${index}`
    ),
  );
  assert.equal(bridge.updates.at(-1)?.kind, "submission");
  assert.match(
    bridge.updates.at(-1)?.summary ?? "",
    /P10_WORKING_SET_FORCED_CONTEXT_PASS/u,
  );
  assert.equal(
    (await readFile(phaseTwoPath, "utf8")),
    "PHASE_TWO_COMPLETE\n",
  );
  assert.equal(
    (await readFile(unknownEffectMarkerPath, "utf8")),
    unknownEffectBytes,
  );
  assert.equal(
    (await readFile(join(workspace, "phase-two-effect-attempts.txt"), "utf8")),
    "ATTEMPT\n",
  );
  assert.equal(
    createHash("sha256").update(await readFile(phaseOnePath)).digest("hex"),
    createHash("sha256").update(phaseOneBytes).digest("hex"),
  );
  assert.equal((await stat(phaseOnePath)).mtimeMs, phaseOneStat.mtimeMs);

  const checkpointInputs = activity
    .filter((event) =>
      event.type === "ToolStarted" &&
      /checkpoint_working_set$/u.test(event.toolName)
    )
    .map((event) => event.inputId);
  assert.equal(checkpointInputs[0], "working-set:p10-working-set-turn-1:1");
  assert.ok(checkpointInputs.length >= 2);
  const checkpointToolCorrections = checkpointInputs.filter((inputId) =>
    inputId === "working-set:p10-working-set-turn-1:2" ||
    inputId === "working-set:p10-working-set-turn-2:1" ||
    inputId === "working-set:p10-working-set-turn-3:1"
  ).length;
  assert.ok(checkpointToolCorrections <= 3);
  const checkpointPayloadDigests = bridge.checkpoints.map(({ payload }) =>
    createHash("sha256")
      .update(JSON.stringify(payload), "utf8")
      .digest("hex")
  );
  const distinctCheckpointPayloads = new Set(checkpointPayloadDigests).size;
  const consecutiveCheckpointPayloadReplays = checkpointPayloadDigests
    .filter((digest, index) => index > 0 && digest === checkpointPayloadDigests[index - 1])
    .length;

  acceptanceResult = {
    schemaVersion: "orchestra.p10-working-set-local-model-acceptance.v1",
    result: "passed",
    modelId,
    contextWindowTokens: selectedModel.contextWindowTokens,
    providerSessions: 3,
    forcedContextPressure: true,
    managedRuntimeRestarts,
    checkpoints: bridge.checkpoints.length,
    agentCheckpointBoundaries: 2,
    checkpointToolCorrections,
    distinctCheckpointPayloads,
    consecutiveCheckpointPayloadReplays,
    exactLineage: true,
    completedWorkRepeated: false,
    unknownSideEffectReconciledBeforeRetry: true,
    terminalNotifications: bridge.updates.map(({ kind }) => kind),
    ownedShutdown: true,
  };
  completed = true;
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: "orchestra.p10-working-set-local-model-failure.v1",
    stage,
    checkpoints: bridge.checkpoints.length,
    terminalNotificationKinds: bridge.updates.map(({ kind }) => kind),
    observedEventTypes: [...new Set(activity.map(({ type }) => type))],
    observedToolNames: activity
      .filter(({ type }) => type === "ToolStarted")
      .map(({ toolName }) => toolName),
    checkpointToolOutcomes: checkpointToolOutcomeCounts(activity),
    checkpointShapes: bridge.checkpoints.map(({ expectedSequence, payload }) => ({
      expectedSequence,
      workUnitIds: payload.workUnits.map(({ workUnitId }) => workUnitId),
      unresolvedKinds: payload.unresolvedItems.map(({ kind }) => kind),
      payloadDigest: createHash("sha256")
        .update(JSON.stringify(payload), "utf8")
        .digest("hex"),
    })),
    checkpointInputIds: activity
      .filter((event) =>
        event.type === "ToolStarted" &&
        /checkpoint_working_set$/u.test(event.toolName)
      )
      .map(({ inputId }) => inputId),
    checkpointToolCallIds: activity
      .filter((event) =>
        event.type === "ToolStarted" &&
        /checkpoint_working_set$/u.test(event.toolName)
      )
      .map(({ toolCallId }) => toolCallId),
    observedUsage: activity
      .filter(({ type }) => type === "UsageReported")
      .map(({ inputTokens, outputTokens, contextUsedTokens }) => ({
        inputTokens,
        outputTokens,
        contextUsedTokens,
      })),
    readinessEvidence,
    bridgeRequestCounts: bridge.requestCounts,
    reasonCode:
      error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
        ? error.message
        : error instanceof Error &&
            "reasonCode" in error &&
            typeof error.reasonCode === "string"
          ? error.reasonCode
          : "P10_WORKING_SET_ACCEPTANCE_FAILED",
  })}\n`);
  throw error;
} finally {
  if (completed) reportStage("ownedShutdown");
  const cleanupFailures = [];
  await settleCleanup(
    cleanupFailures,
    "firstSession",
    () => firstSession?.close(),
  );
  await settleCleanup(
    cleanupFailures,
    "secondSession",
    () => secondSession?.close(),
  );
  await settleCleanup(
    cleanupFailures,
    "thirdSession",
    () => thirdSession?.close(),
  );
  await settleCleanup(cleanupFailures, "runtime", () => runtime?.close());
  await settleCleanup(cleanupFailures, "bridge", () => bridge.close());
  if (completed || process.env.ORCHESTRA_KEEP_QUALIFICATION_DATA !== "1") {
    await settleCleanup(cleanupFailures, "dataRoot", () =>
      rm(dataRoot, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 250,
      })
    );
  } else {
    process.stderr.write(`P10_WORKING_SET_FAILURE_DATA_ROOT=${dataRoot}\n`);
  }
  if (completed && cleanupFailures.length > 0) {
    process.stderr.write(`${JSON.stringify({
      schemaVersion: "orchestra.p10-working-set-local-model-failure.v1",
      stage: "ownedShutdown",
      checkpoints: bridge.checkpoints.length,
      terminalNotificationKinds: bridge.updates.map(({ kind }) => kind),
      cleanupFailures,
      reasonCode: "P10_WORKING_SET_OWNED_SHUTDOWN_FAILED",
    })}\n`);
    throw new Error("P10_WORKING_SET_OWNED_SHUTDOWN_FAILED");
  }
}

if (acceptanceResult !== undefined) {
  reportStage("complete");
  process.stdout.write(`${JSON.stringify(acceptanceResult)}\n`);
}

/** Starts the exact discovered model under a supplied checkpoint policy and closes the candidate if readiness fails. */
async function startManagedRuntime(taskWorkingSetRuntimePolicy) {
  const candidate = await createManagedInstalledAcpAgentRuntime({
    dataRoot,
    runtimeRoot,
    configuredApiOnly: true,
    customModelBinding: async (profileId, id) => profileId === providerProfileId && id === modelId
      ? {baseUrl, model: selectedModel} : undefined,
    nodeExecutable:
      process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...persistentCodingAgentEnvironment(process.env),
      ORCHESTRA_DATA_ROOT: dataRoot,
    },
    turnTimeoutMs,
    diagnostics,
    publicActivity: {

      /** Copies public activity events for checkpoint-call and outcome assertions. */
      async observe(observation) {
        activity.push(structuredClone(observation.event));
      },
    },
    taskWorkingSetRuntimePolicy,
  });
  try {
    try {
      const observations = await waitForManagedAcpReadiness(
        candidate.readiness,
        {
          attempts: 120,
          delayMs: 250,
          requiredRuntimeKind: "custom-api",
        },
      );
      readinessEvidence = readinessProjection(observations);
    } catch (error) {
      readinessEvidence = readinessProjection(
        await candidate.readiness.refresh().catch(() =>
          candidate.readiness.snapshot()
        ),
      );
      throw error;
    }
    const exactProfile = candidate
      .profile("custom-api")
      ?.withConfiguredModel(modelId);
    assert.ok(exactProfile, "exact admitted 32K profile must resolve");
    assert.ok(
      candidate.sessions,
      "managed runtime must expose persistent sessions",
    );
    return { runtime: candidate, profile: exactProfile };
  } catch (error) {
    await candidate.close().catch(() => undefined);
    throw error;
  }
}

/** Keeps the runtime identity, readiness state, and reason needed to diagnose qualification startup. */
function readinessProjection(observations) {
  return observations.map((observation) => ({
    runtimeKind: observation.runtimeKind,
    state: observation.state,
    reasonCode: observation.reasonCode,
    configuredModel: observation.configuredModel,
  }));
}

/** Binds each separately authorized fixture attempt to the same Task workspace with its own bridge token and receipt. */
function sessionConfig({ profile, workspace, bridge, attemptId, token }) {
  return {
    profile,
    providerProfileId,
    cwd: workspace,
    env: {
      ...persistentCodingAgentEnvironment(process.env),
      ORCHESTRA_AGENT_BRIDGE_URL: bridge.url,
      ORCHESTRA_AGENT_BRIDGE_TOKEN: token,
    },
    role: "consultant",
    includeAttemptBridgeAuthority: true,
    sandbox: "workspace-write",
    executionBackendId: "acp-runtime",
    workingSetCheckpointStatus: attemptWorkingSetCheckpointStatusReader({
      base: bridge.url,
      token,
      taskId: "task:p10-working-set",
    }),
    authority: {
      tenantId: "local",
      projectId: "project:p10-working-set",
      logicalAgentId: "agent:p10-local-32k",
      taskId: "task:p10-working-set",
      attemptId,
      workReceiptId: `receipt:${attemptId}`,
      correlationId: attemptId,
    },
  };
}

/** Provides fixture checkpoint and update HTTP routes with sequence, predecessor, and idempotency checks. */
async function startAttemptBridge() {
  const tokens = [
    "p10-attempt-token-1",
    "p10-attempt-token-2",
    "p10-attempt-token-3",
  ];
  const checkpoints = [];
  const updates = [];
  const receipts = new Map();
  const requestCounts = {
    workingSetReads: 0,
    checkpointPosts: 0,
    updatePosts: 0,
    conflicts: 0,
  };
  let latest = null;
  let latestPredecessor = null;
  const server = createServer(async (request, response) => {
    try {
      if (!tokens.some((token) =>
        request.headers.authorization === `Bearer ${token}`
      )) return sendJson(response, 401, { code: "ATTEMPT_AUTHENTICATION_REQUIRED" });
      if (
        request.method === "GET" &&
        request.url === "/agent/v1/task/working-set"
      ) {
        requestCounts.workingSetReads += 1;
        return sendJson(response, 200, {
          taskId: "task:p10-working-set",
          appendAuthorityHash: `sha256:${
            request.headers.authorization.endsWith("-1")
              ? "a".repeat(64)
              : "b".repeat(64)
          }`,
          checkpoint: latest,
        });
      }
      if (
        request.method === "POST" &&
        request.url === "/agent/v1/task/working-set/checkpoints"
      ) {
        requestCounts.checkpointPosts += 1;
        const body = await readJson(request);
        const replay = idempotentReplay(
          receipts,
          request.headers.authorization,
          "checkpoint",
          body,
        );
        if (replay !== null) {
          if (replay.statusCode === 409) requestCounts.conflicts += 1;
          return sendJson(response, replay.statusCode, replay.body);
        }
        const expectedSequence = checkpoints.length + 1;
        assert.equal(body.expectedSequence, expectedSequence);
        assert.equal(
          body.predecessorCheckpointId,
          latest?.checkpointId ?? null,
        );
        latestPredecessor = latest?.checkpointId ?? null;
        const checkpointId = `checkpoint:p10:${expectedSequence}`;
        checkpoints.push(structuredClone(body));
        latest = {
          checkpointId,
          sequence: expectedSequence,
          checkpointManifestSha256:
            `sha256:${createHash("sha256")
              .update(JSON.stringify(body), "utf8")
              .digest("hex")}`,
          createdAtUnixMs: Date.now(),
          retainedUntilUnixMs: Date.now() + 60_000,
          semanticPayloadSha256:
            `sha256:${createHash("sha256")
              .update(canonicalJson(body.payload), "utf8")
              .digest("hex")}`,
        };
        const result = {
          ...latest,
          recovered: false,
        };
        rememberReceipt(
          receipts,
          request.headers.authorization,
          "checkpoint",
          body,
          201,
          result,
        );
        return sendJson(response, 201, result);
      }
      if (
        request.method === "POST" &&
        request.url === "/agent/v1/updates"
      ) {
        requestCounts.updatePosts += 1;
        const body = await readJson(request);
        const replay = idempotentReplay(
          receipts,
          request.headers.authorization,
          "update",
          body,
        );
        if (replay !== null) {
          return sendJson(response, replay.statusCode, replay.body);
        }
        updates.push(structuredClone(body));
        const result = { accepted: true };
        rememberReceipt(
          receipts,
          request.headers.authorization,
          "update",
          body,
          201,
          result,
        );
        return sendJson(response, 201, result);
      }
      return sendJson(response, 404, { code: "NOT_FOUND" });
    } catch {
      requestCounts.conflicts += 1;
      return sendJson(response, 409, { code: "P10_ACCEPTANCE_BRIDGE_CONFLICT" });
    }
  });
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    tokens,
    checkpoints,
    updates,

    get requestCounts() { return structuredClone(requestCounts); },

    get latest() { return structuredClone(latest); },

    get latestPredecessor() { return latestPredecessor; },
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
  };
}

/** Returns a saved response for an exact request or a conflict when the same key has different content. */
function idempotentReplay(receipts, authorization, operation, body) {
  const key = receiptKey(authorization, operation, body.idempotencyKey);
  const existing = receipts.get(key);
  if (existing === undefined) return null;
  if (existing.fingerprint !== receiptFingerprint(body)) {
    return {
      fingerprint: "conflict",
      statusCode: 409,
      body: { code: "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT" },
    };
  }
  return structuredClone(existing);
}

/** Saves a copied response and canonical request fingerprint under the attempt-token operation key. */
function rememberReceipt(
  receipts,
  authorization,
  operation,
  body,
  statusCode,
  result,
) {
  receipts.set(receiptKey(authorization, operation, body.idempotencyKey), {
    fingerprint: receiptFingerprint(body),
    statusCode,
    body: structuredClone(result),
  });
}

/** Separates fixture receipts by authentication token, operation, and idempotency key. */
function receiptKey(authorization, operation, idempotencyKey) {
  assert.equal(typeof authorization, "string");
  assert.equal(typeof idempotencyKey, "string");
  return `${authorization}\u0000${operation}\u0000${idempotencyKey}`;
}

/** Hashes canonical request content so object key order cannot create a false conflict. */
function receiptFingerprint(body) {
  return createHash("sha256")
    .update(canonicalJson(body), "utf8")
    .digest("hex");
}

/** Serializes the fixture JSON subset with sorted object keys, safe integers, and omitted undefined object fields. */
function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error("P10_ACCEPTANCE_CANONICAL_JSON_INVALID");
    }
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value !== "object" || value === undefined) {
    throw new Error("P10_ACCEPTANCE_CANONICAL_JSON_INVALID");
  }
  const members = Object.keys(value)
    .sort()
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${members.join(",")}}`;
}

/** Limits bridge request content to one MiB before parsing JSON. */
async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error("P10_ACCEPTANCE_BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Completes a fixture HTTP response with its typed JSON outcome. */
function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** Updates the current failure stage and writes progress separately from the final stdout receipt. */
function reportStage(nextStage) {
  stage = nextStage;
  process.stderr.write(`${JSON.stringify({
    schemaVersion: "orchestra.p10-working-set-local-model-progress.v1",
    stage,
  })}\n`);
}

/** Correlates checkpoint starts and completions by tool-call ID to summarize settled and outstanding calls. */
function checkpointToolOutcomeCounts(events) {
  const checkpointCalls = new Set(events
    .filter((event) =>
      event.type === "ToolStarted" &&
      /checkpoint_working_set$/u.test(event.toolName)
    )
    .map(({ toolCallId }) => toolCallId));
  const outcomes = events.filter((event) =>
    event.type === "ToolCompleted" && checkpointCalls.has(event.toolCallId)
  );
  return {
    started: checkpointCalls.size,
    succeeded: outcomes.filter(({ outcome }) => outcome === "succeeded").length,
    failed: outcomes.filter(({ outcome }) => outcome === "failed").length,
    unsettled: checkpointCalls.size - outcomes.length,
  };
}

/** Attempts one cleanup with a deadline and collects its name on failure so other cleanup still runs. */
async function settleCleanup(failures, name, action) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(action),
      new Promise((_, reject) =>
        timer = setTimeout(
          () => reject(new Error("P10_WORKING_SET_CLEANUP_TIMEOUT")),
          60_000,
        )
      ),
    ]);
  } catch {
    failures.push(name);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Polls for the expected effect marker, rejecting unexpected content or errors other than absence. */
async function waitForFileText(path, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await readFile(path, "utf8").catch((error) => {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    });
    if (value !== undefined) {
      assert.equal(value, expected);
      return value;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error("P10_UNKNOWN_EFFECT_MARKER_TIMEOUT");
}

/** Checks that the user-owned model server remains healthy after Orchestra runtime shutdown. */
async function endpointAvailable(url) {
  try {
    const response = await fetch(new URL("/health", new URL(url).origin), {
      signal: AbortSignal.timeout(2_000),
      redirect: "error",
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Requires a credential-free IPv4 loopback v1 URL with an explicit port and no query or fragment. */
function exactLoopbackBaseUrl(value) {
  const candidate = new URL(value);
  if (
    candidate.protocol !== "http:" ||
    candidate.hostname !== "127.0.0.1" ||
    !candidate.port ||
    candidate.pathname !== "/v1" ||
    candidate.username ||
    candidate.password ||
    candidate.search ||
    candidate.hash
  ) throw new Error("ORCHESTRA_LOCAL_ACCEPTANCE_BASE_URL_INVALID");
  return candidate.toString().replace(/\/$/u, "");
}

/** Parses the optional qualification timeout as a positive safe integer. */
function positiveInteger(value, fallback) {
  if (value === undefined || value.trim().length === 0) return fallback;
  const candidate = Number(value);
  if (!Number.isSafeInteger(candidate) || candidate <= 0) {
    throw new Error("ORCHESTRA_LOCAL_TURN_TIMEOUT_MS_INVALID");
  }
  return candidate;
}
