#!/usr/bin/env node

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { startTerminalBridge } from "./acp-terminal-acceptance-bridge.mjs";
import {
  ManagedAcpRuntimeHostSupervisor,
  discoverCodingAgentRuntimes,
} from "../service/dist/infrastructure/runtime/index.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const runtimeRoot = process.env.ORCHESTRA_ACP_RUNTIME_ROOT?.trim() ||
  join(repositoryRoot, "app", "src-tauri", "resources", "agent-runtime");
const selectedAgent = process.env.ORCHESTRA_ACP_ACCEPTANCE_AGENT;
if (
  selectedAgent !== "codex" &&
  selectedAgent !== "claude" &&
  selectedAgent !== "copilot"
) {
  throw new Error(
    "ORCHESTRA_ACP_ACCEPTANCE_AGENT must be codex, claude, or copilot",
  );
}
const selectedModel = process.env.ORCHESTRA_ACP_ACCEPTANCE_MODEL?.trim();
const selectedEffort = process.env.ORCHESTRA_ACP_ACCEPTANCE_EFFORT?.trim();
const selectedSpeed = process.env.ORCHESTRA_ACP_ACCEPTANCE_SPEED?.trim();
const terminalAcceptance =
  process.env.ORCHESTRA_ACP_ACCEPTANCE_TERMINAL === "completion";
if (
  selectedModel !== undefined &&
  !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u.test(selectedModel)
) {
  throw new Error("ORCHESTRA_ACP_ACCEPTANCE_MODEL is invalid");
}
if (
  selectedEffort !== undefined &&
  !["low", "medium", "high", "xhigh", "max"].includes(selectedEffort)
) {
  throw new Error("ORCHESTRA_ACP_ACCEPTANCE_EFFORT is invalid");
}
if (
  selectedSpeed !== undefined &&
  selectedSpeed !== "standard" &&
  selectedSpeed !== "fast"
) {
  throw new Error("ORCHESTRA_ACP_ACCEPTANCE_SPEED is invalid");
}
if (selectedAgent === "copilot" && selectedSpeed !== undefined) {
  throw new Error("GitHub Copilot does not expose Orchestra's speed preference");
}
const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-acp-acceptance-"));
const workspace = join(dataRoot, "workspace");
const selectedRuntimeKind = selectedAgent === "codex"
  ? "codex-cli"
  : selectedAgent === "claude"
    ? "claude-code-cli"
    : "github-copilot-cli";

const admittedRuntime = (await discoverCodingAgentRuntimes()).find(
  ({ runtimeKind, authenticationState }) =>
    runtimeKind === selectedRuntimeKind &&
    authenticationState === "authenticated",
);
if (admittedRuntime === undefined) {
  throw new Error("ACP_RUNTIME_ACCEPTANCE_AGENT_NOT_ADMITTED");
}
let lease;
let bridge;
try {
  bridge = terminalAcceptance ? await startTerminalBridge() : undefined;
  lease = await new ManagedAcpRuntimeHostSupervisor({
    dataRoot,
    runtimeRoot,
    nodeExecutable: process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...process.env,
      ...(bridge === undefined
        ? {}
        : {
            ORCHESTRA_AGENT_BRIDGE_URL: bridge.url,
            ORCHESTRA_AGENT_BRIDGE_TOKEN: bridge.token,
        }),
    },
    diagnosticCoordinates: {
      projectId: "project:phase8-acp-acceptance",
      workItemId: "task:phase8-acp-acceptance",
      attemptId: `attempt:phase8-acp-${selectedAgent}`,
      operationId: `operation:phase8-acp-${selectedAgent}`,
      correlationId: `correlation:phase8-acp-${selectedAgent}`,
    },
    agent: selectedAgent,
    cwd: workspace,
    workspaceAccess: "readOnly",
    includeAttemptBridgeAuthority: terminalAcceptance,
    turnTimeoutMs: 120_000,
    ...(selectedAgent === "claude"
      ? { claudeCodeExecutable: admittedRuntime.program }
      : {}),
    ...(selectedAgent === "copilot"
      ? {
          githubCopilotCli: {
            executable: admittedRuntime.program,
            version: admittedRuntime.version,
          },
        }
      : {}),
    ...(selectedEffort === undefined
      ? {}
      : { reasoningEffort: selectedEffort }),
  }).start();
  const sessionKey = `phase8-installed-${selectedAgent}`;
  const requestId = "installed-observation-1";
  const expectedResponse = `ORCHESTRA_ACP_FUNCTIONAL_${selectedAgent.toUpperCase()}`;
  const expectedTerminalSummary = "@manager ACP terminal notification functional acceptance passed.";
  const events = lease.client.events()[Symbol.asyncIterator]();
  await lease.client.request("session.start", {
    sessionKey,
    sessionMode: "oneshot",
    cwd: workspace,
    ...(selectedModel === undefined ? {} : { model: selectedModel }),
    ...(selectedEffort === undefined
      ? {}
      : { reasoningEffort: selectedEffort }),
    ...(selectedSpeed === undefined || selectedAgent === "copilot"
      ? {}
      : { speed: selectedSpeed }),
  });
  await lease.client.request("turn.start", {
    sessionKey,
    requestId,
    text: terminalAcceptance
      ? `Call the Orchestra notify_completion MCP tool exactly once with summary ${JSON.stringify(expectedTerminalSummary)}. Do not modify files. After the tool is accepted, stop this turn.`
      : `Return exactly this single line and nothing else: ${expectedResponse}. Do not call tools or modify files.`,
    mode: "prompt",
    timeoutMs: 120_000,
  });
  let textBytes = 0;
  let responseText = "";
  let eventCount = 0;
  let toolCallCount = 0;
  for (;;) {
    const next = await withTimeout(events.next(), 130_000);
    if (next.done) throw new Error("ACP_RUNTIME_EVENT_STREAM_ENDED");
    const envelope = next.value;
    if (envelope.kind !== "event") continue;
    const payload = envelope.payload;
    if (payload.sessionKey !== sessionKey || payload.requestId !== requestId) continue;
    if (payload.kind === "turn.failure") throw new Error("ACP_RUNTIME_TURN_FAILED");
    if (payload.kind === "turn.event") {
      eventCount += 1;
      if (payload.event?.type === "text_delta" && typeof payload.event.text === "string") {
        textBytes += Buffer.byteLength(payload.event.text, "utf8");
        responseText += payload.event.text;
      }
      if (payload.event?.type === "tool_call") toolCallCount += 1;
    }
    if (payload.kind === "turn.result") {
      if (payload.result?.status !== "completed") {
        const terminalStatus = boundedDiagnosticToken(payload.result?.status, "unknown");
        const terminalReason = boundedDiagnosticToken(
          payload.result?.stopReason ?? payload.result?.error?.code,
          "unspecified",
        );
        const terminalDetail = boundedDiagnosticToken(
          payload.result?.error?.detailCode,
          "unspecified",
        );
        const retryable = payload.result?.error?.retryable === true ? "retryable" : "terminal";
        const failureClass = classifyFailureMessage(payload.result?.error?.message);
        throw new Error(
          `ACP_RUNTIME_TURN_INCOMPLETE:${terminalStatus}:${terminalReason}:${terminalDetail}:${retryable}:${failureClass}`,
        );
      }
      break;
    }
  }
  if (terminalAcceptance) {
    const received = bridge.received();
    // Completion needs no inbox read (ADR-207); an explicit model read is reported, not required.
    if (
      toolCallCount < 1 ||
      received?.kind !== "submission" ||
      received?.summary !== expectedTerminalSummary
    ) {
      throw new Error("ACP_RUNTIME_TERMINAL_NOTIFICATION_FAILED");
    }
  } else if (responseText.trim() !== expectedResponse || toolCallCount !== 0) {
    throw new Error("ACP_RUNTIME_INSTRUCTION_COMPLIANCE_FAILED");
  }
  await lease.client.request("session.close", { sessionKey, discardPersistentState: true });
  process.stdout.write(`${JSON.stringify({
    schemaVersion: "orchestra.phase8-acp-adapter-acceptance.v1",
    status: "passed",
    agent: selectedAgent,
    terminalNotification: terminalAcceptance ? "completion" : "not-requested",
    counters: { eventCount, textBytes, toolCallCount, inboxCheckpoints: bridge?.checkpointCount() ?? 0 },
  })}\n`);
} finally {
  await lease?.close().catch(() => undefined);
  await bridge?.close().catch(() => undefined);
  await rm(dataRoot, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 250,
  });
}

/** Bounds an acceptance wait and clears its timer on either outcome; it does not cancel the underlying operation. */
async function withTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("ACP_RUNTIME_ACCEPTANCE_TIMEOUT")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Admits only short diagnostic tokens, replacing provider text or malformed values with the fallback. */
function boundedDiagnosticToken(value, fallback) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,80}$/u.test(value)
    ? value
    : fallback;
}

/** Maps provider error prose to a fixed category without emitting the original message. */
function classifyFailureMessage(value) {
  if (typeof value !== "string") return "unclassified";
  if (/auth|oauth|log[ -]?in|credential|token.*(?:expir|refresh)/iu.test(value)) {
    return "authentication";
  }
  if (/rate.?limit|quota|overload|capacity/iu.test(value)) return "capacity";
  if (/network|socket|connect|dns|timed?.?out|timeout/iu.test(value)) return "network";
  if (/permission|denied|not.?allowed/iu.test(value)) return "permission";
  if (/spawn|executable|not.?found|enoent/iu.test(value)) return "launch";
  return "unclassified";
}
