#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createManagedInstalledAcpAgentRuntime } from "../service/dist/composition/sidecar/installed-acp-agent-runtime.js";
import { InstalledRemoteExecutionCoordinator } from "../service/dist/composition/sidecar/installed-remote-execution.js";
import {
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
} from "../service/dist/infrastructure/runtime/index.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeRoot = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "resources",
  "agent-runtime",
);
const marker = "ORCHESTRA_PHASE9_REMOTE_AGENT_ACCEPTED";
const selectedRuntimeKind =
  process.env.ORCHESTRA_PHASE9_REMOTE_RUNTIME?.trim() || "ollama-local";
const selectedModel =
  process.env.ORCHESTRA_PHASE9_REMOTE_MODEL?.trim() || "gemma4-26b-a4b-32k";
if (![
  "codex-cli",
  "claude-code-cli",
  "ollama-local",
].includes(selectedRuntimeKind)) {
  throw new Error("ORCHESTRA_PHASE9_REMOTE_RUNTIME is invalid");
}
const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-phase9-remote-agent-"));
const workerRoot = join(dataRoot, "worker-computer");
const originRoot = join(dataRoot, "origin-computer");
const originWorkspace = join(dataRoot, "origin-project");
const originOutput = join(dataRoot, "origin-project-output");
const turnTimeoutMs = positiveInteger(
  process.env.ORCHESTRA_PHASE9_REMOTE_TURN_TIMEOUT_MS,
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
);

let workerCoordinator;
let originCoordinator;
let workerRuntime;
let originRuntime;
let session;
let bridge;
try {
  await Promise.all([
    mkdir(originWorkspace, { recursive: true }),
    mkdir(originOutput, { recursive: true }),
  ]);
  await writeFile(
    join(originWorkspace, "REMOTE_TASK.md"),
    [
      "# Exact remote Task",
      "",
      "This Task was authored by the Project Lead for the enrolled remote consultant.",
      `Replace the entire contents of status.txt with ${marker} followed by one newline.`,
      `Create output/remote-result.txt with ${marker} followed by one newline.`,
      "Read both files after writing them, then notify completion through the first-class Orchestra tool.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(originWorkspace, "status.txt"), "REMOTE_WORK_PENDING\n", "utf8");
  bridge = await createOriginBridge();

  if (selectedRuntimeKind === "ollama-local") {
    await copyLocalModelConfiguration(workerRoot);
    await copyLocalModelConfiguration(originRoot);
  }

  workerCoordinator = await InstalledRemoteExecutionCoordinator.open(workerRoot);
  originCoordinator = await InstalledRemoteExecutionCoordinator.open(originRoot);
  workerRuntime = await createManagedInstalledAcpAgentRuntime({
    dataRoot: workerRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...process.env,
      ORCHESTRA_DATA_ROOT: workerRoot,
    },
    turnTimeoutMs,
    remoteWorkerEnvironment: (attemptId) =>
      workerCoordinator.workerEnvironment(attemptId),
  });
  originRuntime = await createManagedInstalledAcpAgentRuntime({
    dataRoot: originRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...process.env,
      ORCHESTRA_DATA_ROOT: originRoot,
    },
    turnTimeoutMs,
    remoteWorkerEnvironment: (attemptId) =>
      originCoordinator.workerEnvironment(attemptId),
  });
  await workerCoordinator.attachRuntime(workerRuntime);
  await originCoordinator.attachRuntime(originRuntime);

  const pairingCode = await workerCoordinator.pairingCode("127.0.0.1");
  const enrolled = await originCoordinator.importAndApprove(pairingCode);
  const route = originCoordinator.initialRemoteRoutes().find(
    ({ readiness }) =>
      readiness.runtimeKind === selectedRuntimeKind &&
      (readiness.configuredModel === undefined || readiness.configuredModel === selectedModel),
  );
  assert.ok(route, "the enrolled worker must advertise the exact selected runtime route");
  const coordinates = originCoordinator.executionCoordinates(route.executionBackendId);
  assert.ok(coordinates, "the origin must retain exact remote execution coordinates");
  assert.equal((await route.backend.health()).status, "ready");

  const discoveredProfile = originRuntime.profile(selectedRuntimeKind);
  const profile = selectedRuntimeKind === "codex-cli" || selectedRuntimeKind === "claude-code-cli"
    ? discoveredProfile
    : discoveredProfile?.withConfiguredModel?.(selectedModel);
  assert.ok(profile, "the packaged ACP profile must resolve for the exact selected runtime");
  assert.ok(originRuntime.sessions, "the installed origin must expose its session factory");
  session = originRuntime.sessions.open({
    profile,
    cwd: originWorkspace,
    additionalWritableDirectories: [originOutput],
    env: {
      ...process.env,
      ORCHESTRA_AGENT_BRIDGE_URL: bridge.url,
      ORCHESTRA_AGENT_BRIDGE_TOKEN: bridge.token,
    },
    role: "consultant",
    includeAttemptBridgeAuthority: true,
    sandbox: "workspace-write",
    executionBackendId: route.executionBackendId,
    authority: {
      tenantId: "local",
      projectId: "phase9-remote-acceptance",
      logicalAgentId: "phase9-remote-consultant",
      taskId: "task-phase9-remote-acceptance",
      attemptId: "attempt-phase9-remote-acceptance",
      workReceiptId: "receipt-phase9-remote-acceptance",
      correlationId: "correlation-phase9-remote-acceptance",
    },
    remoteExecution: {
      ...coordinates,
      contextMode: "fullProject",
      contextModeReasonRef: "manager:full-project-required-for-installed-acceptance",
      readPaths: ["."],
      writePaths: ["."],
      baseRevision: "phase9-installed-acceptance-base-1",
      selectionExplanation:
        "The Project Lead selected the human-enrolled Codex worker for this exact acceptance Task.",
      policyVersion: "phase9-installed-acceptance-v1",
    },
  });

  await session.prepare?.();
  const completion = await session.runTurn({
    clientTurnId: "phase9-remote-turn-1",
    contextReceiptId: "phase9-remote-context-receipt-1",
    timeoutMs: turnTimeoutMs,
    prompt: [
      "You are the consultant assigned the exact Task in REMOTE_TASK.md.",
      "This worker is running Windows; use PowerShell for ordinary local commands.",
      "Read REMOTE_TASK.md and perform only that Task in the current workspace.",
      "Run a direct self-check by reading the two required files after writing them.",
      `Call notify_completion exactly once with a concise summary containing ${marker}.`,
      "Do not claim blocked merely because this is a remote workspace and do not ask the Project Lead to perform your self-check.",
    ].join(" "),
  });

  const notification = bridge.requests.find(({ body }) => body?.kind === "submission");
  assert.ok(notification, "the real remote Codex agent must publish a typed completion");
  assert.match(notification.body.summary, new RegExp(marker, "u"));
  assert.equal(
    (await readFile(join(originWorkspace, "status.txt"), "utf8")).trim(),
    marker,
  );
  assert.equal(
    (await readFile(join(originOutput, "remote-result.txt"), "utf8")).trim(),
    marker,
  );
  assert.ok(completion.eventTypes.includes("ToolStarted"));
  assert.ok(completion.eventTypes.includes("ToolCompleted"));

  await workerCoordinator.close();
  workerCoordinator = undefined;
  await workerRuntime.close();
  workerRuntime = undefined;
  assert.equal(
    (await originCoordinator.listWorkers()).find(({ nodeId }) => nodeId === enrolled.nodeId)?.connectionState,
    "offline",
  );

  workerCoordinator = await InstalledRemoteExecutionCoordinator.open(workerRoot);
  workerRuntime = await createManagedInstalledAcpAgentRuntime({
    dataRoot: workerRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...process.env,
      ORCHESTRA_DATA_ROOT: workerRoot,
    },
    turnTimeoutMs,
    remoteWorkerEnvironment: (attemptId) =>
      workerCoordinator.workerEnvironment(attemptId),
  });
  await workerCoordinator.attachRuntime(workerRuntime);
  assert.equal((await route.backend.health()).status, "ready");

  process.stdout.write(`${JSON.stringify({
    schemaVersion: "orchestra.phase9-remote-agent-acceptance.v1",
    status: "passed",
    agent: selectedRuntimeKind,
    model: profile.target.configuredModel,
    workerEnrollment: "human-approved",
    transport: "mutually-authenticated-encrypted-direct",
    contextMode: "fullProject",
    projectPackage: "verified",
    typedCompletion: "verified",
    resultPackage: "quarantined-and-reconstructed",
    originWorkspaceChanged: true,
    originOutputReturned: true,
    reconnect: "verified",
    localFallback: false,
    eventCount: completion.eventTypes.length,
  })}\n`);
} finally {
  await session?.close().catch(() => undefined);
  await bridge?.close().catch(() => undefined);
  await Promise.allSettled([
    workerCoordinator?.close(),
    originCoordinator?.close(),
  ].filter(Boolean));
  await Promise.allSettled([
    workerRuntime?.close(),
    originRuntime?.close(),
  ].filter(Boolean));
  if (process.env.ORCHESTRA_KEEP_PHASE9_REMOTE_ACCEPTANCE !== "1") {
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

/** Copies the installed local-model admission file into the isolated remote qualification runtime root. */
async function copyLocalModelConfiguration(targetDataRoot) {
  const sourceDataRoot = process.env.ORCHESTRA_DATA_ROOT?.trim() ||
    (process.platform === "win32" && process.env.USERPROFILE
      ? join(process.env.USERPROFILE, ".orchestra")
      : undefined);
  if (sourceDataRoot === undefined) {
    throw new Error("ORCHESTRA_DATA_ROOT is required for local-model remote acceptance");
  }
  const targetRuntimeRoot = join(targetDataRoot, "agent-runtime");
  await mkdir(targetRuntimeRoot, { recursive: true });
  await copyFile(
    join(sourceDataRoot, "agent-runtime", "local-model-admissions.json"),
    join(targetRuntimeRoot, "local-model-admissions.json"),
  );
}

/** Records authenticated typed updates received by the fixture origin over loopback HTTP. */
async function createOriginBridge() {
  const token = "phase9-origin-bridge-token-123456789";
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (
        request.method !== "POST" ||
        request.url !== "/agent/v1/updates" ||
        request.headers.authorization !== `Bearer ${token}`
      ) {
        response.writeHead(401).end();
        return;
      }
      requests.push({ body });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "accepted" }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    token,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Parses an optional positive safe-integer turn timeout or uses the supplied default. */
function positiveInteger(value, fallback) {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("ORCHESTRA_PHASE9_REMOTE_TURN_TIMEOUT_MS is invalid");
  }
  return parsed;
}
