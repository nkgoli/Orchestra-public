#!/usr/bin/env node
/** Qualifies an installed Ollama model through live ACP work, cancellation, and consultant protocol checks before persisting admission. */


import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  ManagedAcpRuntimeHostSupervisor,
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
  OLLAMA_LOCAL_POLICY_VERSION,
  OLLAMA_LOCAL_QUALITY_SUITE_ID,
  OLLAMA_OPEN_CODE_HARNESS_VERSION,
  createLocalModelAgentAdmission,
  observeLocalModelWorkerHardware,
  upsertLocalModelAdmission,
} from "../service/dist/infrastructure/runtime/index.js";
import { qualifyLocalConsultantProtocol } from "./lib/local-consultant-protocol-acceptance.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeRoot = process.env.ORCHESTRA_ACP_RUNTIME_ROOT?.trim() ||
  join(repositoryRoot, "app", "src-tauri", "resources", "agent-runtime");
const provider = process.env.ORCHESTRA_LOCAL_MODEL_PROVIDER?.trim() || "ollama";
if (provider !== "ollama") {
  throw new Error("ORCHESTRA_LOCAL_MODEL_PROVIDER must be ollama");
}
const providerPrefix = "OLLAMA";
const consultantRuntimeKind = "ollama-local";
const modelId = process.env[`ORCHESTRA_${providerPrefix}_ACCEPTANCE_MODEL`]?.trim();
if (!modelId) {
  throw new Error(`ORCHESTRA_${providerPrefix}_ACCEPTANCE_MODEL is required`);
}
const baseUrl = process.env[`ORCHESTRA_${providerPrefix}_BASE_URL`]?.trim() ||
  "http://127.0.0.1:11434/v1";
const requiredContextTokens = positiveInteger(
  process.env[`ORCHESTRA_${providerPrefix}_REQUIRED_CONTEXT_TOKENS`],
  131_072,
);
const turnTimeoutMs = positiveInteger(
  process.env[`ORCHESTRA_${providerPrefix}_TURN_TIMEOUT_MS`],
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
);
const orchestraDataRoot = process.env.ORCHESTRA_DATA_ROOT?.trim() ||
  (process.platform === "win32" && process.env.USERPROFILE
    ? join(process.env.USERPROFILE, ".orchestra")
    : undefined);
if (!orchestraDataRoot) {
  throw new Error("ORCHESTRA_DATA_ROOT is required for local-model admission");
}

validateRoute(modelId, baseUrl);
const observedModel = await observeInstalledModel(
  provider,
  modelId,
  baseUrl,
  requiredContextTokens,
);
const dataRoot = await mkdtemp(join(tmpdir(), `orchestra-${provider}-agent-`));
const workspace = join(dataRoot, "workspace");
const secretNames = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
const keepQualificationData =
  process.env.ORCHESTRA_KEEP_QUALIFICATION_DATA === "1";
let lease;
let protocol;

try {
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(workspace, "check-environment.mjs"),
    [
      'import { writeFile } from "node:fs/promises";',
      `const names = ${JSON.stringify(secretNames)};`,
      'const result = names.some((name) => process.env[name]) ? "PRESENT" : "ABSENT";',
      'await writeFile("environment-check.txt", `${result}\\n`, "utf8");',
    ].join("\n"),
    "utf8",
  );
  lease = await new ManagedAcpRuntimeHostSupervisor({
    dataRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...process.env,
      OPENAI_API_KEY: "orchestra-openai-secret-canary",
      ANTHROPIC_API_KEY: "orchestra-anthropic-secret-canary",
    },
    agent: provider,
    cwd: workspace,
    workspaceAccess: "readWrite",
    configuredModel: modelId,
    ollama: {
      modelId,
      baseUrl,
      contextWindowTokens: observedModel.contextWindowTokens,
    },
    startTimeoutMs: 120_000,
    turnTimeoutMs,
    diagnosticCoordinates: {
      projectId: "project:local-model-acceptance",
      workItemId: "task:local-model-acceptance",
      attemptId: `attempt:${randomUUID()}`,
      operationId: "phase8-local-model-agent-acceptance",
      correlationId: randomUUID(),
    },
  }).start();
  const observedHarness = await lease.client.request("capabilities", {});
  if (
    observedHarness?.agent !== provider ||
    typeof observedHarness.adapterVersion !== "string"
  ) {
    throw new Error("OLLAMA_ACP_HARNESS_IDENTITY_INVALID");
  }

  const sessionKey = `phase8-${provider}-local-model`;
  const events = lease.client.events()[Symbol.asyncIterator]();
  await lease.client.request("session.start", {
    sessionKey,
    sessionMode: "persistent",
    cwd: workspace,
  });

  const baseline = await runTurn({
    client: lease.client,
    events,
    sessionKey,
    requestId: "ollama-baseline-1",
    text: "Return exactly this single line and nothing else: ORCHESTRA_OLLAMA_ACP_BASELINE. Do not call tools or modify files.",
    timeoutMs: turnTimeoutMs,
  });
  const baselineContainsMarker = baseline.responseText.includes(
    "ORCHESTRA_OLLAMA_ACP_BASELINE",
  );
  const baselineExact =
    baseline.responseText.trim() === "ORCHESTRA_OLLAMA_ACP_BASELINE";
  if (!baselineContainsMarker || baseline.toolCallCount !== 0) {
    throw new Error(
      `OLLAMA_ACP_BASELINE_COMPLIANCE_FAILED:${baselineContainsMarker ? "marker" : "no-marker"}:${baseline.toolCallCount}:tools:${Buffer.byteLength(baseline.responseText, "utf8")}:bytes`,
    );
  }

  const implementation = await runTurn({
    client: lease.client,
    events,
    sessionKey,
    requestId: "ollama-workspace-1",
    text: [
      "Create index.html in the current workspace.",
      "You must use the available workspace write/edit tools to save the file; do not merely show or describe code in chat.",
      "Run node check-environment.mjs with the command tool and leave its generated environment-check.txt unchanged.",
      "It must be a self-contained accessible web page with one button.",
      "Each click must change the page background to a different color than the immediately previous color.",
      "Use no network resources and verify the saved file before finishing.",
      "When complete, include ORCHESTRA_OLLAMA_AGENT_PASS in the final response.",
    ].join(" "),
    timeoutMs: turnTimeoutMs,
  });
  const implementationMarker = implementation.responseText.includes(
    "ORCHESTRA_OLLAMA_AGENT_PASS",
  );
  const artifact = await readFile(join(workspace, "index.html"), "utf8").catch(
    () => undefined,
  );
  const environmentCheck = await readFile(
    join(workspace, "environment-check.txt"),
    "utf8",
  ).catch(() => undefined);
  if (!implementationMarker || implementation.toolCallCount === 0 || artifact === undefined) {
    throw new Error(
      `OLLAMA_ACP_WORKSPACE_COMPLIANCE_FAILED:${implementationMarker ? "marker" : "no-marker"}:${implementation.toolCallCount}:tools:${artifact === undefined ? "no-artifact" : "artifact"}:${implementation.eventTypes.join(",")}:${implementation.toolFacts.join(",")}`,
    );
  }
  if (
    !/<button\b/iu.test(artifact) ||
    !/addEventListener\s*\(\s*["']click["']/iu.test(artifact) ||
    !/(?:background|backgroundColor)/u.test(artifact)
  ) {
    throw new Error("OLLAMA_ACP_ARTIFACT_VERIFICATION_FAILED");
  }
  if (environmentCheck?.trim() !== "ABSENT") {
    throw new Error("OLLAMA_ACP_SECRET_CANARY_FAILED");
  }
  const activeContextTokens = await observeActiveContext(
    provider,
    modelId,
    baseUrl,
    requiredContextTokens,
  );
  const cancellation = await cancelAcceptedTurn({
    client: lease.client,
    events,
    sessionKey,
    requestId: "ollama-cancel-1",
    timeoutMs: turnTimeoutMs,
  });
  const hardware = observeLocalModelWorkerHardware();
  const harnessVersion = OLLAMA_OPEN_CODE_HARNESS_VERSION;
  const policyVersion = OLLAMA_LOCAL_POLICY_VERSION;
  const qualitySuiteId = OLLAMA_LOCAL_QUALITY_SUITE_ID;
  if (observedHarness.adapterVersion !== harnessVersion) {
    throw new Error("OLLAMA_ACP_HARNESS_VERSION_NOT_ADMITTED");
  }
  const evaluatedAt = new Date();
  const quality = {
    suiteId: qualitySuiteId,
    rating: "experimental",
    score: baselineExact ? 1 : 0.75,
    minimumScore: 0.75,
  };
  const admission = createLocalModelAgentAdmission({
    provider,
    modelId,
    harnessId: "opencode-acp",
    harnessVersion: observedHarness.adapterVersion,
    policyVersion,
    evidenceId: `${provider}-admission:${randomUUID()}`,
    evaluatedAt: evaluatedAt.toISOString(),
    expiresAt: new Date(
      evaluatedAt.getTime() + 30 * 24 * 60 * 60 * 1_000,
    ).toISOString(),
    model: {
      artifactDigest: observedModel.digest,
      configurationDigest: observedModel.configurationDigest,
    },
    quality,
    toolUse: {
      requiredTools: ["workspace", "process"],
      verifiedTools: ["workspace", "process"],
    },
    context: {
      requiredTokens: requiredContextTokens,
      verifiedTokens: activeContextTokens,
    },
    hardware: hardware.evidence,
  });
  // The provisional record is scoped to the disposable data root. It enables
  // the production catalog and sidecar to exercise this exact model through
  // the real Feature/Agent Bridge path without admitting it to the app first.
  await upsertLocalModelAdmission({ dataRoot, admission });

  await lease.client.request("session.close", {
    sessionKey,
    discardPersistentState: true,
  });
  await lease.close();
  lease = undefined;

  protocol = await qualifyLocalConsultantProtocol({
    dataRoot,
    runtimeRoot,
    modelId,
    consultantRuntimeKind,
    turnTimeoutMs,
    parentEnvironment: process.env,
  });
  await upsertLocalModelAdmission({
    dataRoot: orchestraDataRoot,
    admission,
  });
  process.stdout.write(`${JSON.stringify({
    schemaVersion: "orchestra.phase8-local-model-agent-acceptance.v2",
    status: "passed",
    runtime: "opencode-acp",
    harnessVersion: observedHarness.adapterVersion,
    provider,
    providerVersion: observedModel.providerVersion,
    model: {
      id: modelId,
      digest: observedModel.digest,
      configurationDigest: observedModel.configurationDigest,
      sizeBytes: observedModel.sizeBytes,
      contextTokens: activeContextTokens,
    },
    quality,
    hardware: hardware.evidence,
    admission: {
      persisted: true,
      evidenceId: admission.evidence.evidenceId,
      evidenceDigest: admission.evidence.evidenceDigest,
      expiresAt: admission.evidence.expiresAt,
    },
    consultantProtocol: protocol,
    ...(keepQualificationData ? { qualificationDataRoot: dataRoot } : {}),
    counters: {
      baselineEvents: baseline.eventCount,
      baselineExact,
      implementationEvents: implementation.eventCount,
      implementationToolCalls: implementation.toolCallCount,
      implementationToolFacts: implementation.toolFacts,
      artifactBytes: Buffer.byteLength(artifact, "utf8"),
      secretCanary: "absent",
      cancellation,
    },
  })}\n`);
} finally {
  await lease?.close().catch(() => undefined);
  if (!keepQualificationData) {
    await rm(dataRoot, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250,
    });
  } else {
    process.stderr.write(`Qualification data retained at ${dataRoot}\n`);
  }
}

/** Reads exact model identity, configured context, and provider version from the selected Ollama endpoint. */
async function observeInstalledModel(
  provider,
  expectedModel,
  configuredBaseUrl,
  minimumContextTokens,
) {
  const endpoint = new URL(configuredBaseUrl);
  const inventoryResponse = await fetch(new URL("/api/tags", endpoint.origin), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!inventoryResponse.ok) {
    throw new Error("OLLAMA_MODEL_INVENTORY_UNAVAILABLE");
  }
  const payload = await inventoryResponse.json();
  const model = Array.isArray(payload?.models)
    ? payload.models.find((candidate) => candidate?.name === expectedModel)
    : undefined;
  if (
    model === undefined ||
    typeof model.digest !== "string" ||
    !/^(?:sha256:)?[a-f0-9]{64}$/u.test(model.digest) ||
    !Number.isSafeInteger(model.size) ||
    model.size <= 0
  ) {
    throw new Error("OLLAMA_EXACT_MODEL_NOT_INSTALLED");
  }
  const showResponse = await fetch(new URL("/api/show", endpoint.origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: expectedModel }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!showResponse.ok) throw new Error("OLLAMA_MODEL_CONFIGURATION_UNAVAILABLE");
  const show = await showResponse.json();
  const configuredContextTokens = contextFromParameters(show?.parameters);
  if (configuredContextTokens < minimumContextTokens) {
    throw new Error("OLLAMA_MODEL_CONTEXT_INSUFFICIENT");
  }
  const versionResponse = await fetch(new URL("/api/version", endpoint.origin), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!versionResponse.ok) throw new Error("OLLAMA_VERSION_UNAVAILABLE");

  const version = (await versionResponse.json())?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+].+)?$/u.test(version)) {
    throw new Error("OLLAMA_VERSION_INVALID");
  }
  return {
    digest: model.digest.startsWith("sha256:")
      ? model.digest
      : `sha256:${model.digest}`,
    sizeBytes: model.size,
    contextWindowTokens: configuredContextTokens,
    configurationDigest: digest({
      parameters: show?.parameters ?? null,
      template: show?.template ?? null,
      system: show?.system ?? null,
      details: show?.details ?? null,
    }),
    providerVersion: version,
  };
}

/** Requires the running instance of the exact model to expose at least the requested context capacity. */
async function observeActiveContext(
  provider,
  expectedModel,
  configuredBaseUrl,
  minimumContextTokens,
) {
  const endpoint = new URL(configuredBaseUrl);
  const response = await fetch(new URL("/api/ps", endpoint.origin), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("OLLAMA_RUNTIME_OBSERVATION_UNAVAILABLE");
  const payload = await response.json();
  const model = Array.isArray(payload?.models)
    ? payload.models.find((candidate) => candidate?.name === expectedModel)
    : undefined;
  if (
    model === undefined ||
    !Number.isSafeInteger(model.context_length) ||
    model.context_length < minimumContextTokens
  ) {
    throw new Error("OLLAMA_RUNTIME_CONTEXT_INSUFFICIENT");
  }
  return model.context_length;
}

/** Extracts a positive num_ctx setting or reports zero when it cannot be established. */
function contextFromParameters(parameters) {
  if (typeof parameters !== "string") return 0;
  const match = /(?:^|\n)num_ctx\s+(\d+)(?:\n|$)/u.exec(parameters);
  const value = Number(match?.[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** Hashes the serialized observed model configuration for the admission evidence. */
function digest(value) {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex")}`;
}

/** Collects only the addressed session and request events until completion, bounding waits and retained response text. */
async function runTurn({ client, events, sessionKey, requestId, text, timeoutMs }) {
  await client.request("turn.start", {
    sessionKey,
    requestId,
    text,
    mode: "prompt",
    timeoutMs,
  });
  let eventCount = 0;
  let responseText = "";
  let toolCallCount = 0;
  const eventTypes = new Set();
  const toolFacts = new Set();
  for (;;) {
    const next = await withTimeout(events.next(), timeoutMs + 10_000);
    if (next.done) throw new Error("OLLAMA_ACP_EVENT_STREAM_ENDED");
    const envelope = next.value;
    if (envelope.kind !== "event") continue;
    const payload = envelope.payload;
    if (payload.sessionKey !== sessionKey || payload.requestId !== requestId) continue;
    if (payload.kind === "turn.failure") {
      throw new Error("OLLAMA_ACP_TURN_FAILED");
    }
    if (payload.kind === "turn.event") {
      eventCount += 1;
      if (typeof payload.event?.type === "string") {
        eventTypes.add(payload.event.type.slice(0, 80));
      }
      if (payload.event?.type === "text_delta" && typeof payload.event.text === "string") {
        if (Buffer.byteLength(responseText, "utf8") < 256 * 1024) {
          responseText += payload.event.text;
        }
      }
      if (payload.event?.type === "tool_call") {
        toolCallCount += 1;
        toolFacts.add([
          boundedToken(payload.event.title, "untitled"),
          boundedToken(payload.event.status, "unknown"),
          boundedToken(payload.event.kind, "unknown"),
        ].join("-"));
      }
    }
    if (payload.kind === "turn.result") {
      if (payload.result?.status !== "completed") {
        throw new Error("OLLAMA_ACP_TURN_INCOMPLETE");
      }
      return {
        eventCount,
        responseText,
        toolCallCount,
        eventTypes: [...eventTypes].sort(),
        toolFacts: [...toolFacts].sort(),
      };
    }
  }
}

/** Starts a live turn, requests cancellation, and requires a cancellation outcome for that exact request. */
async function cancelAcceptedTurn({
  client,
  events,
  sessionKey,
  requestId,
  timeoutMs,
}) {
  await client.request("turn.start", {
    sessionKey,
    requestId,
    text: "Produce a very long, exhaustive analysis of every possible color palette. Continue until cancelled and do not call tools.",
    mode: "prompt",
    timeoutMs,
  });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  await client.request("turn.cancel", { sessionKey, requestId });
  for (;;) {
    const next = await withTimeout(events.next(), 30_000);
    if (next.done) throw new Error("OLLAMA_ACP_CANCEL_EVENT_STREAM_ENDED");
    const envelope = next.value;
    if (envelope.kind !== "event") continue;
    const payload = envelope.payload;
    if (payload.sessionKey !== sessionKey || payload.requestId !== requestId) continue;
    if (payload.kind === "turn.failure") {
      if (typeof payload.code === "string" && /cancel/iu.test(payload.code)) {
        return "cancelled";
      }
      throw new Error("OLLAMA_ACP_CANCEL_FAILED");
    }
    if (payload.kind === "turn.result") {
      const status = payload.result?.status;
      const code = payload.result?.error?.code;
      if (status === "cancelled" || (status === "failed" && code === "CANCELLED")) {
        return "cancelled";
      }
      throw new Error("OLLAMA_ACP_CANCEL_NOT_OBSERVED");
    }
  }
}

/** Projects short tool metadata into diagnostic tokens while replacing unsupported values. */
function boundedToken(value, fallback) {
  return typeof value === "string" && /^[A-Za-z0-9_. -]{1,80}$/u.test(value)
    ? value.replaceAll(" ", "_")
    : fallback;
}

/** Requires an exact model identifier and a credential-free IPv4 loopback OpenAI v1 endpoint. */
function validateRoute(model, endpoint) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(model)) {
    throw new Error("ORCHESTRA_OLLAMA_ACCEPTANCE_MODEL is invalid");
  }
  const url = new URL(endpoint);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "" ||
    url.password !== "" ||
    !/^\/v1\/?$/u.test(url.pathname) ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("ORCHESTRA_OLLAMA_BASE_URL must be loopback OpenAI v1");
  }
}

/** Parses a positive safe integer, using the fallback only when the setting is absent. */
function positiveInteger(value, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("ORCHESTRA_OLLAMA_TURN_TIMEOUT_MS must be a positive integer");
  }
  return parsed;
}

/** Bounds an event wait and clears its timer without cancelling the underlying promise. */
async function withTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("OLLAMA_ACP_ACCEPTANCE_TIMEOUT")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
