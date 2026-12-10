#!/usr/bin/env node

import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createManagedInstalledAcpAgentRuntime } from "../service/dist/composition/sidecar/installed-acp-agent-runtime.js";
import {
  CodingAgentRuntimeCatalog,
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
const selectedAgent = process.env.ORCHESTRA_AGENT_FUNCTIONAL_AGENT ?? "codex";
if (
  selectedAgent !== "codex" &&
  selectedAgent !== "claude" &&
  selectedAgent !== "copilot" &&
  selectedAgent !== "ollama"
) {
  throw new Error(
    "ORCHESTRA_AGENT_FUNCTIONAL_AGENT must be codex, claude, copilot, or ollama",
  );
}
const configuredModel =
  process.env.ORCHESTRA_AGENT_FUNCTIONAL_MODEL?.trim() ||
  (selectedAgent === "codex"
    ? "gpt-5.6-terra"
    : selectedAgent === "copilot"
      ? "gpt-5.4"
      : undefined);
if (selectedAgent === "ollama" && configuredModel === undefined) {
  throw new Error(
    "ORCHESTRA_AGENT_FUNCTIONAL_MODEL is required for ollama",
  );
}
if (
  configuredModel !== undefined &&
  !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u.test(configuredModel)
) {
  throw new Error("ORCHESTRA_AGENT_FUNCTIONAL_MODEL is invalid");
}
const selectedSpeed = process.env.ORCHESTRA_AGENT_FUNCTIONAL_SPEED ?? "standard";
if (selectedSpeed !== "standard" && selectedSpeed !== "fast") {
  throw new Error("ORCHESTRA_AGENT_FUNCTIONAL_SPEED must be standard or fast");
}
const turnTimeoutMs = positiveInteger(
  process.env.ORCHESTRA_AGENT_FUNCTIONAL_TURN_TIMEOUT_MS,
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
);

const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-agent-functional-"));
const workspace = join(dataRoot, "workspace");
const projectOutputRoot = join(
  dataRoot,
  "project-output",
  "staging",
  "functional-attempt",
);
const marker = `ORCHESTRA_AGENT_FUNCTIONAL_${selectedAgent.toUpperCase()}`;
let runtime;
let session;
try {
  if (selectedAgent === "ollama") {
    await copyLocalModelAdmissions(dataRoot);
  }
  const hostedRuntimes = new CodingAgentRuntimeCatalog();
  await hostedRuntimes.refresh();
  runtime = await createManagedInstalledAcpAgentRuntime({
    dataRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: process.env,
    turnTimeoutMs,
  });
  if (runtime.sessions === undefined) {
    throw new Error("ACP_FUNCTIONAL_SESSION_FACTORY_UNAVAILABLE");
  }
  const profile = functionalProfile(
    runtime,
    hostedRuntimes,
    selectedAgent,
    configuredModel,
  );
  const role = selectedAgent === "ollama" ? "consultant" : "manager";
  if (selectedAgent === "ollama") {
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(projectOutputRoot, { recursive: true }),
    ]);
    await symlink(projectOutputRoot, join(workspace, "output"), "junction");
    await writeFile(
      join(workspace, "qwen-continuation-source.txt"),
      `${marker}\n`,
      "utf8",
    );
  }
  session = runtime.sessions.open({
    profile,
    cwd: workspace,
    env: process.env,
    role,
    includeAttemptBridgeAuthority: false,
    sandbox: selectedAgent === "ollama" ? "workspace-write" : "read-only",
    ...(selectedAgent === "ollama"
      ? { additionalWritableDirectories: [projectOutputRoot] }
      : {}),
    executionBackendId: "acp-runtime",
    speed: selectedSpeed,
    authority: {
      tenantId: "functional-local",
      projectId: "functional-project",
      taskId: "functional-manager",
      attemptId: `functional-${selectedAgent}`,
      workReceiptId: "functional-work-receipt",
      correlationId: "functional-correlation",
    },
  });

  await session.prepare?.();
  const prompt = selectedAgent === "ollama"
    ? [
        "Use the available workspace read tool to read qwen-continuation-source.txt exactly once.",
        "Do not return a final answer before the tool result is available.",
        `Use the workspace write tool to create output/agent-result.txt containing exactly ${marker} and a newline.`,
        "Read output/agent-result.txt after writing it and do not finish unless it contains the exact marker.",
        `After the tool result, reply with a JSON object whose marker property is exactly ${marker}.`,
      ].join(" ")
    : `Reply with a JSON object whose marker property is exactly ${marker}. Do not call tools or modify files.`;
  const completion = await session.runTurn({
    prompt,
    clientTurnId: "functional-turn-1",
    contextReceiptId: "functional-context-receipt",
    outputSchemaJson: JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["marker"],
      properties: { marker: { const: marker } },
    }),
    timeoutMs: turnTimeoutMs,
  });
  const response = JSON.parse(completion.finalMessage ?? "null");
  if (response?.marker !== marker) {
    throw new Error("ACP_FUNCTIONAL_INSTRUCTION_COMPLIANCE_FAILED");
  }
  const toolCalls = completion.eventTypes.filter(
    (eventType) => eventType === "ToolStarted",
  ).length;
  if (
    selectedAgent === "ollama" &&
    (toolCalls === 0 || !completion.eventTypes.includes("ToolCompleted"))
  ) {
    throw new Error("OLLAMA_FUNCTIONAL_TOOL_CONTINUATION_NOT_OBSERVED");
  }
  const projectOutput = selectedAgent === "ollama"
    ? await readFile(join(projectOutputRoot, "agent-result.txt"), "utf8").catch(
        () => undefined,
      )
    : undefined;
  if (selectedAgent === "ollama" && projectOutput?.trim() !== marker) {
    throw new Error("OLLAMA_FUNCTIONAL_PROJECT_OUTPUT_WRITE_MISSING");
  }
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: "orchestra.phase8-agent-functional.v1",
      status: "passed",
      agent: selectedAgent,
      runtimeKind: profile.runtimeKind,
      configuredModel: profile.target.configuredModel,
      role,
      attemptBridgeAuthority: false,
      prepared: true,
      instructionCompliance: true,
      eventCount: completion.eventTypes.length,
      responseBytes: Buffer.byteLength(completion.finalMessage ?? "", "utf8"),
      toolCalls,
      postToolCompletion: selectedAgent === "ollama",
      projectOutputWrite:
        selectedAgent === "ollama" ? "verified" : "not-applicable",
    })}\n`,
  );
} finally {
  await session?.close().catch(() => undefined);
  await runtime?.close().catch(() => undefined);
  await rm(dataRoot, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 250,
  });
}

/** Resolves the explicitly selected provider and model through its admitted profile without substituting another runtime. */
function functionalProfile(runtime, hostedRuntimes, selected, model) {
  if (selected === "ollama") {
    const discovered = runtime.profile("ollama-local");
    const configured = model === undefined
      ? discovered
      : discovered?.withConfiguredModel(model);
    if (configured === undefined) {
      throw new Error("OLLAMA_FUNCTIONAL_MODEL_NOT_ADMITTED");
    }
    return configured;
  }
  const runtimeKind = selected === "codex"
    ? "codex-cli"
    : selected === "copilot"
      ? "github-copilot-cli"
      : "claude-code-cli";
  const discovered = hostedRuntimes.profile(runtimeKind);
  const configured = model === undefined
    ? discovered
    : discovered?.withConfiguredModel(model);
  if (configured === undefined) {
    throw new Error(`${selected.toUpperCase()}_FUNCTIONAL_RUNTIME_NOT_ADMITTED`);
  }
  return configured;
}

/** Copies only the installed local-model admission file into the isolated qualification data root. */
async function copyLocalModelAdmissions(targetDataRoot) {
  const sourceDataRoot = process.env.ORCHESTRA_DATA_ROOT?.trim() ||
    (process.platform === "win32" && process.env.USERPROFILE
      ? join(process.env.USERPROFILE, ".orchestra")
      : undefined);
  if (sourceDataRoot === undefined) {
    throw new Error("ORCHESTRA_DATA_ROOT is required for ollama");
  }
  const relativePath = join("agent-runtime", "local-model-admissions.json");
  await mkdir(join(targetDataRoot, "agent-runtime"), { recursive: true });
  await copyFile(join(sourceDataRoot, relativePath), join(targetDataRoot, relativePath));
}

/** Parses the optional turn timeout as a positive safe integer or uses the supplied default. */
function positiveInteger(value, fallback) {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("ORCHESTRA_AGENT_FUNCTIONAL_TURN_TIMEOUT_MS is invalid");
  }
  return parsed;
}
