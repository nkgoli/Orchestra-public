// Verifies the agents' own tool calls per Task and the project's blocked servers: names and outcomes only, read by Task.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { AgentPublicActivityService, ProjectAgentToolService, TASK_TOOL_ACTIVITY_RUN_PREFIX } from "../../../dist/application/index.js";
import { AGENT_BACKEND_PROTOCOL_VERSION, parseProjectAgentToolSettings, validateAgentEvent } from "../../../dist/domain/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const digest = (value) => createHash("sha256").update(value, "utf8").digest("hex");

/** One protocol-valid runtime event of the fixed Task, at a given minute. */
function runtimeEvent(eventId, sequence, details, taskId = "task-1", minute = sequence) {
  return { schemaVersion: AGENT_BACKEND_PROTOCOL_VERSION, eventId, backendId: "acp-runtime", sessionId: "session-1", sequence,
    observedAt: new Date(Date.UTC(2026, 9, 3, 12, 0, 0) + minute * 60_000).toISOString(),
    binding: { tenantId: "local", projectId: "project-1", taskId, attemptId: "attempt-1", workReceiptId: "work-receipt-1" },
    receipt: { contextReceiptId: "context-receipt-1", correlationId: "correlation-1", causationId: "causation-1" }, ...details };
}

/** The activity service and tool service over one event store, wired as the sidecar wires them. */
function fixture() {
  const events = new FakeEventStore();
  let id = 0;
  const tools = new ProjectAgentToolService({ tenantId: "local", events, now: () => "2026-10-03T12:00:00.000Z",
    createId: () => `id-${++id}`, digest });
  const activity = new AgentPublicActivityService({ events, digest,
    agentToolSeen: (seen) => tools.observe(seen.projectId, seen.server, seen.observedAt) });
  let sequence = 0;
  /** Record one tool call's start, and its end when an outcome is given. */
  const call = async ({ toolName, toolSource, outcome, failure, taskId = "task-1", callId = `call-${sequence + 1}` }) => {
    await activity.observe({ logicalAgentId: "agent-1", event: runtimeEvent(`start-${callId}`, ++sequence, { type: "ToolStarted",
      inputId: "input-1", toolCallId: callId, toolName, toolCategory: "other", ...(toolSource === undefined ? {} : { toolSource }) }, taskId) });
    if (outcome !== undefined) {
      await activity.observe({ logicalAgentId: "agent-1", event: runtimeEvent(`end-${callId}`, ++sequence, { type: "ToolCompleted",
        inputId: "input-1", toolCallId: callId, outcome, artifactRefs: [], ...(failure === undefined ? {} : { failure }) }, taskId) });
    }
  };
  return { events, tools, call };
}

/** Run the domain, settings, server and per-Task contracts. */
export async function verifyContract() {
  await assertContractCase("P10TOOLCALLS-01/ADR-346: the blocked list holds valid server names, never Orchestra's own server", () => {
    assert.deepEqual(parseProjectAgentToolSettings({ blocked: ["github", "claude_ai_Gmail", "github"] }).blocked, ["github", "claude_ai_Gmail"]);
    for (const [value, code] of [[null, "AGENT_TOOLS_INVALID"], [{ blocked: "github" }, "AGENT_TOOLS_INVALID"],
      [{ blocked: [], extra: true }, "AGENT_TOOLS_INVALID"], [{ blocked: ["bad name"] }, "AGENT_TOOLS_NAME_INVALID"],
      [{ blocked: [7] }, "AGENT_TOOLS_NAME_INVALID"], [{ blocked: ["orchestra"] }, "AGENT_TOOLS_NAME_RESERVED"],
      [{ blocked: Array.from({ length: 65 }, (_, index) => `s${index}`) }, "AGENT_TOOLS_TOO_MANY"]]) {
      assert.throws(() => parseProjectAgentToolSettings(value), new RegExp(code, "u"), JSON.stringify(value)?.slice(0, 60));
    }
    assert.throws(() => validateAgentEvent(runtimeEvent("bad", 1, { type: "ToolStarted", inputId: "i", toolCallId: "c", toolName: "t",
      toolSource: "elsewhere" })), /invalid tool source/u);
  });

  await assertContractCase("P10TOOLCALLS-01/ADR-346/NFR-SEC-001: only a fenced human change saves the blocked list", async () => {
    const { tools } = fixture();
    assert.deepEqual(await tools.view("project-1"), { version: 0, blocked: [], servers: [] });
    assert.deepEqual(await tools.blocked("project-1"), []);
    const human = { actor: { kind: "human", id: "local-user" }, correlationId: "correlation-1" };
    const saved = await tools.update("project-1", { ...human, idempotencyKey: "tools:1", expectedVersion: 0, blocked: ["github"] });
    assert.deepEqual(saved, { version: 1, blocked: ["github"], servers: [{ name: "github", blocked: true }] },
      "a blocked name shows before any Task used it");
    assert.deepEqual(await tools.blocked("project-1"), ["github"]);
    await assert.rejects(tools.update("project-1", { ...human, idempotencyKey: "tools:2", expectedVersion: 0, blocked: [] }),
      (error) => error.message === "AGENT_TOOLS_CHANGED" && error.statusCode === 409);
    await assert.rejects(tools.update("project-1", { ...human, idempotencyKey: "tools:3", expectedVersion: 1, blocked: ["orchestra"] }),
      /AGENT_TOOLS_NAME_RESERVED/u);
    assert.deepEqual(await tools.blocked("project-2"), [], "each project has its own list");
  });

  await assertContractCase("P10TOOLCALLS-01/ADR-346/FR-TOOL-001: a project learns each of the agents' own servers once, from recorded calls", async () => {
    const { events, tools, call } = fixture();
    await call({ toolName: "mcp__orchestra__notify_completion", toolSource: "orchestra", outcome: "succeeded" });
    await call({ toolName: "mcp__github__create_issue", toolSource: "agent", outcome: "succeeded" });
    await call({ toolName: "mcp__github__list_issues", toolSource: "agent" });
    await call({ toolName: "mcp.notion.search", toolSource: "agent", outcome: "succeeded" });
    await call({ toolName: "Bash", outcome: "succeeded" });
    await call({ toolName: "mcp__linear__list_issues", outcome: "succeeded" });
    assert.deepEqual((await tools.servers("project-1")).map(({ name }) => name), ["github", "notion"],
      "Orchestra's servers, built-in tools and calls the runtime did not mark are not the agents' own");
    assert.equal(events.events.filter((event) => event.schema === "orchestra.agent-tools.servers.v1").length, 2, "one write per new server");
    const fresh = new ProjectAgentToolService({ tenantId: "local", events, now: () => "x", createId: () => "y", digest });
    assert.deepEqual((await fresh.servers("project-1")).map(({ name }) => name), ["github", "notion"], "the record survives a restart");
    await Promise.all(["a", "b", "c"].map((name) => fresh.observe("project-1", name, "2026-10-03T13:00:00.000Z")));
    assert.deepEqual((await fresh.servers("project-1")).map(({ name }) => name), ["github", "notion", "a", "b", "c"], "concurrent sightings all land");
    await fresh.observe("project-1", "bad name", "2026-10-03T13:00:00.000Z");
    assert.equal((await fresh.servers("project-1")).length, 5);
    const tool = events.events.find((event) => event.payload.kind === "toolStarted" && event.payload.mcpServerName === "github");
    assert.equal(tool.payload.toolSource, "agent");
    assert.equal(tool.runFeed?.runId, `${TASK_TOOL_ACTIVITY_RUN_PREFIX}task-1`, "tool activity is indexed by Task");
    assert.equal(events.events.find((event) => event.payload.kind === "toolCompleted").runFeed?.runId, `${TASK_TOOL_ACTIVITY_RUN_PREFIX}task-1`);
  });

  await assertContractCase("P10TOOLCALLS-01/ADR-346/UI-159: a Task lists its own-server calls by server and tool, newest first, with outcomes and blocks", async () => {
    const { tools, call } = fixture();
    await call({ toolName: "mcp__github__create_issue", toolSource: "agent", outcome: "succeeded" });
    await call({ toolName: "mcp__github__create_issue", toolSource: "agent", outcome: "failed", failure: { reasonCode: "TOOL_NOT_FOUND" } });
    await call({ toolName: "mcp__claude_ai_Gmail__search_threads", toolSource: "agent" });
    await call({ toolName: "mcp__orchestra__notify_completion", toolSource: "orchestra", outcome: "succeeded" });
    await call({ toolName: "mcp__github__create_issue", toolSource: "agent", outcome: "succeeded", taskId: "task-2" });
    await tools.update("project-1", { actor: { kind: "human", id: "local-user" }, correlationId: "c", idempotencyKey: "k",
      expectedVersion: 0, blocked: ["github"] });
    const view = await tools.taskCalls("project-1", "task-1");
    assert.deepEqual(view, { workItemId: "task-1", truncated: false, calls: [
      { server: "claude_ai_Gmail", tool: "search_threads", calls: 1, failed: 0, lastAt: "2026-10-03T12:05:00.000Z", lastOutcome: "running", blocked: false },
      { server: "github", tool: "create_issue", calls: 2, failed: 1, lastAt: "2026-10-03T12:03:00.000Z", lastOutcome: "failed",
        lastReasonCode: "TOOL_NOT_FOUND", blocked: true },
    ] });
    assert.equal(JSON.stringify(view).includes("orchestra"), false, "Orchestra's own calls are not listed");
    assert.equal((await tools.taskCalls("project-1", "task-2")).calls[0].calls, 1, "each Task has its own calls");
    assert.deepEqual((await tools.taskCalls("project-2", "task-1")).calls, [], "another project's Task reads nothing");
    assert.deepEqual((await tools.taskCalls("project-1", "task-none")).calls, []);
  });

  await assertContractCase("P10TOOLCALLS-01/ADR-346/NFR-PERF-001: one read covers a bounded share of a Task's activity and says when it is cut off", async () => {
    const { tools, call } = fixture();
    for (let index = 0; index < 2_100; index += 1) {
      await call({ toolName: `mcp__server-${index % 120}__tool`, toolSource: "agent", outcome: "succeeded", callId: `bulk-${index}` });
    }
    const view = await tools.taskCalls("project-1", "task-1");
    assert.equal(view.truncated, true);
    assert.equal(view.calls.length, 100, "at most 100 server and tool pairs");
  });
}
