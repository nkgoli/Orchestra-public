// Verifies the bounded, secret-free activity projection shown in the product UI.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA,
  AgentPublicActivityService,
  isPublicMcpOperationDisplayName,
} from "../../../dist/application/index.js";
import { AGENT_BACKEND_PROTOCOL_VERSION } from "../../../dist/domain/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run public commentary, connection, and tool-identity projection contracts. */
export async function verifyContract() {
  /** Hash runtime event identities without retaining provider content. */
  const digest = (value) =>
    createHash("sha256").update(value, "utf8").digest("hex");

  /** Build one protocol-valid runtime event for the fixed test attempt. */
  function runtimeEvent(eventId, sequence, details) {
    return {
      schemaVersion: AGENT_BACKEND_PROTOCOL_VERSION,
      eventId,
      backendId: "acp-runtime",
      sessionId: "session-1",
      sequence,
      observedAt: "2026-08-21T17:00:00.000Z",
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
        causationId: "causation-1",
      },
      ...details,
    };
  }

  await assertContractCase("P10RT-09/UI-121: durable connection observations omit every provider payload field", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    const event = runtimeEvent("connection-1", 1, {
      type: "ProviderConnectionStatus", inputId: "input-1", status: "retrying",
      reasonCode: "PROVIDER_STREAM_DISCONNECTED", text: "private-error-canary",
      raw: { prompt: "private-prompt-canary" },
    });
    await service.observe({ logicalAgentId: "agent-m1", event });
    await service.observe({ logicalAgentId: "agent-m1", event });
    await service.observe({ logicalAgentId: "agent-m1",
      event: { ...event, sequence: 93, runtimeSequence: 1, replayed: true } });
    assert.equal(events.events.length, 1);
    assert.equal(events.events[0].payload.kind, "connectionStatus");
    assert.equal(events.events[0].payload.connectionStatus, "retrying");
    assert.equal(events.events[0].payload.reasonCode, "PROVIDER_STREAM_DISCONNECTED");
    assert.equal(JSON.stringify(events.events).includes("private-"), false);
    await assert.rejects(service.observe({ logicalAgentId: "agent-m1",
      event: { ...event, reasonCode: "private-arbitrary-code" } }), /invalid provider connection status/u);
  });

  await assertContractCase("ADR-092/FR-RUNTIME-003: explicit commentary and safe tool categories become durable observations", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    const commentary = runtimeEvent("commentary-1", 1, {
      type: "PublicCommentaryDelta",
      inputId: "input-1",
      messageId: "message-1",
      text: "I found the stale fence and am checking the retry path.",
      provisional: true,
    });
    const tool = runtimeEvent("tool-1", 2, {
      type: "ToolStarted",
      inputId: "input-1",
      toolCallId: "tool-call-1",
      toolName: "secret.provider.raw_command",
      toolCategory: "execute",
    });

    await service.observe({ logicalAgentId: "agent-m1", event: commentary });
    await service.observe({ logicalAgentId: "agent-m1", event: tool });
    await service.observe({ logicalAgentId: "agent-m1", event: commentary });

    assert.equal(events.events.length, 2);
    assert.equal(events.events[0].schema, AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA);
    assert.deepEqual(events.events[0].actor, {
      kind: "agent",
      id: "agent-m1",
      agentAttemptId: "attempt-1",
      executorId: "acp-runtime",
    });
    assert.deepEqual(events.events[0].payload, {
      agentId: "agent-m1",
      runtimeEventId: "commentary-1",
      runtimeSequence: 1,
      sessionId: "session-1",
      observedAt: "2026-08-21T17:00:00.000Z",
      attemptId: "attempt-1",
      workItemId: "task-1",
      kind: "publicCommentary",
      inputId: "input-1",
      messageId: "message-1",
      body: "I found the stale fence and am checking the retry path.",
    });
    assert.equal(events.events[1].payload.toolCategory, "execute");
    assert.equal(events.events[1].payload.toolDisplayName, "Command execution");
    assert.equal(JSON.stringify(events.events).includes("secret.provider"), false);
  });

  await assertContractCase("DIAGNOSTICS.md: a failed tool call's reason is kept with it and told once, naming the tool it started as", async () => {
    const events = new FakeEventStore();
    const told = [];
    const service = new AgentPublicActivityService({ events, digest, toolFailed: (failure) => { told.push(failure); } });
    const started = runtimeEvent("tool-start-1", 1, { type: "ToolStarted", inputId: "input-1", toolCallId: "call-1",
      toolName: "mcp__orchestra__diagram_write", toolCategory: "other" });
    const failed = runtimeEvent("tool-end-1", 2, { type: "ToolCompleted", inputId: "input-1", toolCallId: "call-1", outcome: "failed",
      artifactRefs: [], failure: { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 } });
    await service.observe({ logicalAgentId: "agent-m1", event: started });
    await service.observe({ logicalAgentId: "agent-m1", event: failed });
    // A replayed event is kept once and told once.
    await service.observe({ logicalAgentId: "agent-m1", event: failed });
    assert.deepEqual(events.events.at(-1).payload.failure, { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 });
    assert.deepEqual(told, [{ agentId: "agent-m1", binding: started.binding, correlationId: "correlation-1", toolName: "diagram_write",
      mcpServerName: "orchestra", failure: { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 } }]);
    // A failure without a reason tells nothing; a reason on a succeeded call is refused.
    await service.observe({ logicalAgentId: "agent-m1", event: runtimeEvent("tool-end-2", 3, { type: "ToolCompleted", inputId: "input-1",
      toolCallId: "call-2", outcome: "failed", artifactRefs: [] }) });
    assert.equal(told.length, 1);
    await assert.rejects(service.observe({ logicalAgentId: "agent-m1", event: runtimeEvent("tool-end-3", 4, { type: "ToolCompleted",
      inputId: "input-1", toolCallId: "call-3", outcome: "succeeded", artifactRefs: [], failure: { reasonCode: "TOOL_OUTCOME_UNKNOWN" } }) }),
      /invalid tool failure/u);
  });

  await assertContractCase("ADR-099: tool display names retain only allow-listed operation families", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    const tools = [
      ["tool-bridge", "orchestra-agent task create --title private-title", "execute"],
      ["tool-package", "npm.cmd install private-package", "execute"],
      ["tool-file", "C:\\private\\workspace\\secret.txt", "edit"],
    ];

    for (const [eventId, toolName, toolCategory] of tools) {
      await service.observe({
        logicalAgentId: "agent-m1",
        event: runtimeEvent(eventId, events.events.length + 1, {
          type: "ToolStarted",
          inputId: "input-1",
          toolCallId: `${eventId}-call`,
          toolName,
          toolCategory,
        }),
      });
    }

    assert.deepEqual(
      events.events.map((event) => event.payload.toolDisplayName),
      ["orchestra-agent task create", "npm install", "Project file edit"],
    );
    const serialized = JSON.stringify(events.events);
    assert.equal(serialized.includes("private-title"), false);
    assert.equal(serialized.includes("private-package"), false);
    assert.equal(serialized.includes("secret.txt"), false);
  });

  await assertContractCase("ADR-092: final JSON, usage, and provider output are not public activity sources", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    await service.observe({
      logicalAgentId: "agent-m1",
      event: runtimeEvent("message-1", 1, {
        type: "MessageDelta",
        inputId: "input-1",
        text: '{"kind":"conversation","private":"not a progress note"}',
        provisional: true,
      }),
    });
    await service.observe({
      logicalAgentId: "agent-m1",
      event: runtimeEvent("usage-1", 2, {
        type: "UsageReported",
        inputId: "input-1",
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: null,
      }),
    });
    assert.deepEqual(events.events, []);
  });

  await assertContractCase("P10UX-45/ADR-210/UI-121/123: MCP identifiers and fixed labels exclude arguments and output", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    const cases = [
      ...[
        ["orchestra", "publish_progress", "Orchestra · Publish progress"],
        ["orchestra", "corpus_search", "Orchestra · Search project corpus"],
        ["orchestra", "corpus_fetch", "Orchestra · Fetch project corpus reference"],
        ["orchestra", "corpus_verify_repository_reference", "Orchestra · Verify repository reference"],
        ["orchestra", "memory_search", "Orchestra · Search project memory"],
        ["orchestra", "memory_fetch", "Orchestra · Fetch project memory"],
        ["orchestra", "memory_write", "Orchestra · Write project memory"],
        ["orchestra", "checkpoint_working_set", "Orchestra · Save working-set checkpoint"],
        ["orchestra", "notify_completion", "Orchestra · Submit Task completion"],
        ["orchestra", "notify_blocked", "Orchestra · Report Task blocker"],
        ["orchestra", "notify_question", "Orchestra · Ask Task question"],
        ["orchestra", "collaboration_ask", "Orchestra · Ask technical question"],
        ["orchestra", "collaboration_answer", "Orchestra · Answer technical question"],
        ["orchestra", "collaboration_inbox", "Orchestra · Check technical inbox"],
        ["orchestra", "collaboration_acknowledge", "Orchestra · Acknowledge technical answer"],
        ["orchestra", "collaboration_escalate", "Orchestra · Escalate technical question"],
        ["orchestra", "deliberation_contribute", "Orchestra · Contribute to deliberation"],
        ["orchestra", "deliberation_read", "Orchestra · Read deliberation"],
        ["playwright", "browser_navigate", "Playwright · Navigate browser"],
        ["playwright", "browser_snapshot", "Playwright · Read browser snapshot"],
        ["playwright", "browser_click", "Playwright · Click browser element"],
        ["playwright", "browser_evaluate", "Playwright · Evaluate browser script"],
        ["playwright", "browser_take_screenshot", "Playwright · Take browser screenshot"],
        ["serena", "initial_instructions", "Serena · Read code-inspection instructions"],
        ["serena", "find_symbol", "Serena · Find code symbol"],
        ["serena", "get_symbols_overview", "Serena · Read code-symbol overview"],
        ["semgrep", "semgrep_scan", "Semgrep · Scan code"],
        ["semgrep", "semgrep_scan_with_custom_rule", "Semgrep · Scan code with custom rule"],
      ].flatMap(([server, operation, displayName]) => [
        [`mcp.${server}.${operation}`, displayName],
        [`mcp__${server}__${operation}`, displayName],
      ]),
      ["mcp.private_server.private_operation", "MCP tool"],
      ["mcp__private_server__private_operation", "MCP tool"],
      ["mcp__playwright__startup", "Command execution"],
      ["mcp.playwright.startup", "Command execution"],
      ["mcp.orchestra.memory_search_private", "MCP tool"],
      ["mcp.orchestra.corpus_search.private", "MCP tool"],
      ["mcp.orchestra.notify_completion_private", "MCP tool"],
      ["mcp.private_server.corpus_search", "MCP tool"],
      ["mcp.orchestra_private.corpus_search", "MCP tool"],
      ["mcp.orchestra.constructor", "MCP tool"],
      ["mcp.orchestra.__proto__", "MCP tool"],
      ["mcp.playwright.private_operation", "Browser"],
      ["mcp.serena.private_operation", "Code Inspection"],
      ["mcp.semgrep.private_operation", "Code Analysis"],
      ["mcp.orchestra.corpus_search private-argument", "Command execution"],
      ["mcp__orchestra__notify_completion\nprivate-output", "Command execution"],
      ["mcp.playwright.browser_navigate private-argument", "Command execution"],
      ["mcp.serena.find_symbol\nprivate-output", "Command execution"],
      ["Used the browser and Memory MCP", "Command execution"],
      ["C:\\private\\memory_search", "Command execution"],
      ["npm test --filter memory_search", "npm test"],
    ];
    for (const [index, [toolName, expected]] of cases.entries()) {
      const event = runtimeEvent(`mcp-${index}`, index + 1, {
        type: "ToolStarted", inputId: "input-1", toolCallId: `call-${index}`,
        toolCategory: "execute", toolName,
        rawInput: { query: "private-query", url: "https://private.invalid", path: "C:\\private\\file" },
      });
      await service.observe({ logicalAgentId: "agent-m1", event });
      await service.observe({ logicalAgentId: "agent-m1", event });
      assert.equal(events.events.at(-1).payload.toolDisplayName, expected, toolName);
      assert.ok(expected.length <= 96);
      assert.equal(isPublicMcpOperationDisplayName(expected), expected.includes(" · "));
    }
    assert.equal(events.events.length, cases.length);
    // Exact MCP identities are public metadata; their arguments still are not.
    assert.equal(JSON.stringify(events.events).includes("private-argument"), false);
    assert.equal(JSON.stringify(events.events).includes("private-query"), false);
    assert.equal(JSON.stringify(events.events).includes("https://private.invalid"), false);
    assert.equal(JSON.stringify(events.events).includes("rawInput"), false);
    for (const name of [undefined, "Orchestra · private-operation", "Orchestra · Search project corpus\nprivate-output", "constructor"]) {
      assert.equal(isPublicMcpOperationDisplayName(name), false);
    }
  });

  await assertContractCase("ADR-210/UI-121/123: actual tool and MCP identities survive adapter name formats", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    const names = ["mcp.orchestra.project_context", "mcp__orchestra__project_context", "orchestra_project_context",
      "mcp__custom_server__custom_tool", "tool.exec_command", "Read", "mcp.orchestra.tool private-input", "tool.secret\noutput"];
    for (const [index, toolName] of names.entries()) {
      await service.observe({ logicalAgentId: "agent-m1", event: runtimeEvent(`identity-${index}`, index + 1, {
        type: "ToolStarted", inputId: "input-1", toolCallId: `identity-${index}`, toolCategory: "other", toolName,
      }) });
    }
    assert.deepEqual(events.events.map(({ payload: { toolName, mcpServerName } }) => ({ toolName, mcpServerName })), [
      ...Array.from({ length: 3 }, () => ({ toolName: "project_context", mcpServerName: "orchestra" })),
      { toolName: "custom_tool", mcpServerName: "custom_server" },
      { toolName: "exec_command", mcpServerName: undefined }, { toolName: "Read", mcpServerName: undefined },
      { toolName: undefined, mcpServerName: undefined }, { toolName: undefined, mcpServerName: undefined },
    ]);
  });

  await assertContractCase("ADR-097/UI-165: explicitly visible response deltas become bounded provisional observations", async () => {
    const events = new FakeEventStore();
    const service = new AgentPublicActivityService({ events, digest });
    await service.observe({
      logicalAgentId: "agent-c1",
      event: runtimeEvent("visible-1", 7, {
        type: "AssistantVisibleDelta",
        inputId: "input-1",
        messageId: "answer-1",
        text: "I am preparing the final response.",
        provisional: true,
      }),
    });

    assert.deepEqual(events.events[0].payload, {
      agentId: "agent-c1",
      runtimeEventId: "visible-1",
      runtimeSequence: 7,
      sessionId: "session-1",
      observedAt: "2026-08-21T17:00:00.000Z",
      attemptId: "attempt-1",
      workItemId: "task-1",
      kind: "assistantVisibleDelta",
      inputId: "input-1",
      messageId: "answer-1",
      body: "I am preparing the final response.",
    });
  });
}
