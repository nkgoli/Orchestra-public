#!/usr/bin/env node
/** Qualifies public progress delivery through the selected installed Codex or Claude runtime using a live model turn. */


import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createManagedInstalledAcpAgentRuntime } from "../service/dist/composition/sidecar/installed-acp-agent-runtime.js";
import { CodingAgentRuntimeCatalog } from "../service/dist/infrastructure/runtime/index.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeRoot = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "resources",
  "agent-runtime",
);
const selectedAgent = process.env.ORCHESTRA_PUBLIC_COMMENTARY_AGENT ?? "codex";
if (selectedAgent !== "codex" && selectedAgent !== "claude") {
  throw new Error("ORCHESTRA_PUBLIC_COMMENTARY_AGENT must be codex or claude");
}
const configuredModel =
  process.env.ORCHESTRA_PUBLIC_COMMENTARY_MODEL?.trim() ||
  (selectedAgent === "codex" ? "gpt-5.6-terra" : undefined);
const marker = `ORCHESTRA_PUBLIC_PROGRESS_${selectedAgent.toUpperCase()}`;
const progressBody = `I am verifying the ${marker} live progress channel.`;
const observations = [];
const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-public-commentary-"));
let runtime;
let session;
try {
  const catalog = new CodingAgentRuntimeCatalog();
  await catalog.refresh();
  const admittedClaude = catalog.profile("claude-code-cli");
  runtime = await createManagedInstalledAcpAgentRuntime({
    dataRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: process.env,
    ...(admittedClaude === undefined
      ? {}
      : { claudeCodeExecutable: admittedClaude.program }),
    publicActivity: {

      /** Copies activity at delivery time so later mutation cannot change the observations under test. */
      async observe(observation) {
        observations.push(structuredClone(observation));
      },
    },
  });
  if (runtime.sessions === undefined) {
    throw new Error("ACP_PUBLIC_COMMENTARY_SESSION_FACTORY_UNAVAILABLE");
  }
  const admittedProfile = runtime.profile(
    selectedAgent === "codex" ? "codex-cli" : "claude-code-cli",
  );
  if (admittedProfile === undefined) {
    throw new Error("ACP_PUBLIC_COMMENTARY_PROFILE_NOT_ADMITTED");
  }
  const profile = configuredModel === undefined ? admittedProfile : {
    ...admittedProfile,
    target: { ...admittedProfile.target, configuredModel },
  };
  session = runtime.sessions.open({
    profile,
    cwd: join(dataRoot, "workspace"),
    env: process.env,
    role: "manager",
    sandbox: "read-only",
    executionBackendId: "acp-runtime",
    authority: {
      tenantId: "functional-local",
      projectId: "functional-project",
      taskId: "functional-manager",
      attemptId: `functional-commentary-${selectedAgent}`,
      workReceiptId: "functional-commentary-receipt",
      correlationId: "functional-commentary-correlation",
      logicalAgentId: "agent-m1",
    },
  });
  await session.prepare?.();
  const completion = await session.runTurn({
    prompt: [
      `Call the orchestra publish_progress tool once with body exactly: ${progressBody}`,
      `After the tool succeeds, reply with one JSON object whose marker property is exactly ${marker}.`,
      "Do not call any other tool and do not modify files.",
    ].join("\n"),
    clientTurnId: "public-commentary-turn-1",
    contextReceiptId: "public-commentary-context-1",
    outputSchemaJson: JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["marker"],
      properties: { marker: { const: marker } },
    }),
    timeoutMs: 180_000,
  });
  const response = JSON.parse(completion.finalMessage ?? "null");
  const commentary = observations.filter(
    ({ event }) => event.type === "PublicCommentaryDelta",
  );
  if (response?.marker !== marker) {
    throw new Error("ACP_PUBLIC_COMMENTARY_FINAL_RESPONSE_INVALID");
  }
  if (
    commentary.length !== 1 ||
    commentary[0].logicalAgentId !== "agent-m1" ||
    commentary[0].event.text !== progressBody ||
    commentary[0].event.provisional !== true
  ) {
    throw new Error(
      `ACP_PUBLIC_COMMENTARY_OBSERVATION_MISSING:${JSON.stringify({
        observationTypes: observations.map(({ event }) => event.type),
        commentary: commentary.map(({ logicalAgentId, event }) => ({
          logicalAgentId,
          textMatches: event.text === progressBody,
          provisional: event.provisional,
        })),
      })}`,
    );
  }
  process.stdout.write(`${JSON.stringify({
    schemaVersion: "orchestra.phase8-public-commentary-functional.v1",
    status: "passed",
    agent: selectedAgent,
    prepared: true,
    commentaryEvents: commentary.length,
    finalResponseValid: true,
  })}\n`);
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
