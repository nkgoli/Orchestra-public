/** Preflight the staged ACP host and owned HTTP MCP adapters using synthetic bridge responses and authentication failures. */

import { startOwnedMcpFixture } from "../../scripts/mcp-http-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  ManagedAcpRuntimeHostSupervisor,
} from "../dist/infrastructure/runtime/index.js";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");
const runtimeRoot = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "resources",
  "agent-runtime",
);
const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-acp-preflight-"));
let lease;
let catalogStatus = 200;
const catalogBridge = createServer((_request, response) => { response.writeHead(catalogStatus, { "content-type": "application/json" }); response.end(JSON.stringify({ version: 0, connections: [] })); });
await new Promise(resolve => catalogBridge.listen(0, "127.0.0.1", resolve));
try {
  await verifyPublicCommentaryServer(runtimeRoot);
  await verifyTerminalNotificationServer(runtimeRoot);
  lease = await new ManagedAcpRuntimeHostSupervisor({
    dataRoot,
    runtimeRoot,
    nodeExecutable:
      process.env.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
    parentEnvironment: {
      ...process.env,
      ORCHESTRA_AGENT_BRIDGE_URL: `http://127.0.0.1:${catalogBridge.address().port}`,
      ORCHESTRA_AGENT_BRIDGE_TOKEN: "managed-runtime-preflight-token",
    },
    agent: "ollama",
    ollama: { modelId: "managed-preflight", baseUrl: "http://127.0.0.1:1/v1", contextWindowTokens: 16_384 },
    cwd: repositoryRoot,
    workspaceAccess: "readOnly",
    includeAttemptBridgeAuthority: true,
  }).start();
  const observed = await lease.client.request("capabilities", {});
  if (observed.orchestraToolSurface !== "terminal") {
    throw new Error("ACP_TERMINAL_NOTIFICATION_HOST_WIRING_UNAVAILABLE");
  }
  await lease.close(); lease = undefined;
  catalogStatus = 401;
  const records = [];
  lease = await new ManagedAcpRuntimeHostSupervisor({
    dataRoot, runtimeRoot, nodeExecutable: process.execPath, agent: "ollama", cwd: repositoryRoot,
    ollama: { modelId: "managed-preflight", baseUrl: "http://127.0.0.1:1/v1", contextWindowTokens: 16_384 },
    workspaceAccess: "readOnly", includeAttemptBridgeAuthority: true,
    parentEnvironment: { ...process.env, ORCHESTRA_AGENT_BRIDGE_URL: `http://127.0.0.1:${catalogBridge.address().port}`,
      ORCHESTRA_AGENT_BRIDGE_TOKEN: "managed-runtime-preflight-token" },
    diagnostics: { record: async event => records.push(event) },
  }).start();
  assert.equal((await lease.client.request("health", {})).ready, true, "MCP setup cannot relabel ACP health as unavailable");
  const degraded = await lease.client.request("capabilities", {});
  assert.equal(degraded.agent, "ollama");
  assert.deepEqual(degraded.mcpConfiguration, { state: "unavailable", reasonCode: "MCP_AUTHENTICATION_FAILED" });
  // ADR-254: MCP is a tool surface, never a session gate. The request below is
  // refused only by ACP's own parameter validation.
  await assert.rejects(
    lease.client.request("session.start", {}),
    error => !/^MCP_/u.test(String(error.reasonCode ?? error.code ?? "")),
  );
  assert.ok(!records.some(event => event.code === "ACP_RUNTIME_HOST_START_FAILED"), "MCP failure cannot fail ACP host launch");
  await lease.close(); lease = undefined;
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: "orchestra.acp-runtime-preflight.v1",
      status: "ready",
      agent: observed.agent,
      adapterVersion: observed.adapterVersion,
      transport: observed.transport,
      publicCommentaryTool: "ready",
      terminalNotificationTools: "ready",
      taskWorkingSetCheckpointTool: "ready",
      projectMemoryTools: "ready",
      projectDeliberationTools: "ready",
      mcpStartupFailure: "reported-and-non-gating",
    })}\n`,
  );
} finally {
  await lease?.close().catch(() => undefined);
  await new Promise(resolve => catalogBridge.close(resolve));
  await rm(dataRoot, { recursive: true, force: true });
}

/** Assert the staged tool catalog and synthetic notification, memory, corpus, deliberation and checkpoint round trips. */
async function verifyTerminalNotificationServer(runtimeRoot) {
  const runtimeRequire = createRequire(join(runtimeRoot, "runtime-resolver.cjs"));
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import(pathToFileURL(runtimeRequire.resolve(
      "@modelcontextprotocol/sdk/client/index.js",
    )).href),
    import(pathToFileURL(runtimeRequire.resolve(
      "@modelcontextprotocol/sdk/client/streamableHttp.js",
    )).href),
  ]);
  let received;
  let checkpointReceived;
  let memoryReceived;
  let corpusSearchReceived;
  let corpusFetchReceived;
  let deliberationContributionReceived;
  let deliberationReadReceived;
  const bridge = createServer((request, response) => {
    if (
      request.method === "GET" &&
      request.url === "/agent/v1/task/working-set" &&
      request.headers.authorization === "Bearer managed-runtime-preflight-token"
    ) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        taskId: "workspace:preflight",
        appendAuthorityHash: `sha256:${"f".repeat(64)}`,
        checkpoint: null,
      }));
      return;
    }
    if (
      request.method !== "POST" ||
      ![
        "/agent/v1/updates",
        "/agent/v1/task/working-set/checkpoints",
        "/agent/v1/memory",
        "/agent/v1/corpus/search",
        "/agent/v1/corpus/fetch",
        "/agent/v1/deliberation/contributions",
        "/agent/v1/deliberation/read",
      ]
        .includes(request.url) ||
      request.headers.authorization !== "Bearer managed-runtime-preflight-token"
    ) {
      response.writeHead(401).end();
      return;
    }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (request.url === "/agent/v1/updates") received = body;
      else if (request.url === "/agent/v1/task/working-set/checkpoints") checkpointReceived = body;
      else if (request.url === "/agent/v1/memory") memoryReceived = body;
      else if (request.url === "/agent/v1/corpus/search") corpusSearchReceived = body;
      else if (request.url === "/agent/v1/corpus/fetch") corpusFetchReceived = body;
      else if (request.url === "/agent/v1/deliberation/contributions") {
        deliberationContributionReceived = body;
      } else deliberationReadReceived = body;
      const payload = request.url === "/agent/v1/updates"
        // ADR-381/382: durable delivery returns the typed 202 receipt before
        // settlement, rather than the former untyped 200 acknowledgement.
        ? { kind: body.kind, eventRef: "event:managed-runtime-preflight", attemptId: "attempt:managed-runtime-preflight" }
        : request.url === "/agent/v1/task/working-set/checkpoints"
          ? {
              checkpointId: "checkpoint:preflight",
              sequence: 1,
              checkpointManifestSha256: `sha256:${"a".repeat(64)}`,
              retainedUntilUnixMs: Date.now() + 60_000,
              recovered: false,
            }
          : request.url === "/agent/v1/memory"
            ? {
                recordId: `memory:${"b".repeat(48)}`,
                version: 1,
                governance: "accepted",
                epistemic: "unverified",
                trust: "untrusted_data",
                contentHash: "c".repeat(64),
              }
            : request.url === "/agent/v1/corpus/search"
              ? {
                  operationId: `corpus-search:${"d".repeat(48)}`,
                  results: [{ resultId: `corpus-result:${"e".repeat(48)}` }],
                }
              : request.url === "/agent/v1/corpus/fetch"
                ? { body: "Exact project memory.", receipt: { receiptId: "receipt:memory" } }
                : request.url === "/agent/v1/deliberation/contributions"
                  ? {
                      recordId: "deliberation:preflight:codex:1",
                      version: 1,
                      sessionId: body.sessionId,
                      sequence: body.sequence,
                      kind: body.kind,
                    }
                  : { sessionId: body.sessionId, contributions: [] };
      response.writeHead(
        request.url === "/agent/v1/updates" ? 202 : [
          "/agent/v1/task/working-set/checkpoints",
          "/agent/v1/memory",
          "/agent/v1/deliberation/contributions",
        ].includes(request.url)
          ? 201
          : 200,
        { "content-type": "application/json" },
      );
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const address = bridge.address();
  if (address === null || typeof address === "string") {
    throw new Error("ACP_TERMINAL_PREFLIGHT_BRIDGE_UNAVAILABLE");
  }
  let http;
  const client = new Client({
    name: "orchestra-managed-runtime-terminal-preflight",
    version: "1.0.0",
  });
  try {
    http = await startOwnedMcpFixture(runtimeRoot, { ORCHESTRA_AGENT_BRIDGE_URL: `http://127.0.0.1:${address.port}`, ORCHESTRA_AGENT_BRIDGE_TOKEN: "managed-runtime-preflight-token" });
    const endpoint = http.servers.find(server => server.name === "orchestra");
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: Object.fromEntries(endpoint.headers.map(h => [h.name, h.value])) } }));
    const listed = await client.listTools();
    const names = listed.tools.map(({ name }) => name).sort();
    if (
      JSON.stringify(names) !==
        JSON.stringify([
          "artifact_list",
          "artifact_read",
          "checkpoint_working_set",
          "collaboration_acknowledge",
          "collaboration_answer",
          "collaboration_ask",
          "collaboration_escalate",
          "collaboration_inbox",
          "corpus_fetch",
          "corpus_search",
          "corpus_verify_repository_reference",
          "deliberation_contribute",
          "deliberation_read",
          "design_list",
          "design_read",
          "design_screen_edit",
          "design_screen_write",
          "design_screenshot",
          "design_target",
          "design_write",
          "diagram_list",
          "diagram_read",
          "generate_image",
          "get_current_task_context",
          "get_related_work",
          "investigate_failure",
          "memory_fetch",
          "memory_search",
          "memory_write",
          "notify_blocked",
          "notify_completion",
          "notify_question",
          "publish_progress",
          "read_trace",
          "record_research_step",
          "release_desktop",
          "report_read",
          "take_desktop",
          "task_helpers",
        ])
    ) {
      throw new Error(
        `ACP_TERMINAL_NOTIFICATION_TOOLS_UNAVAILABLE:${JSON.stringify(names)}`,
      );
    }
    const memoryWriteTool = listed.tools.find(({ name }) => name === "memory_write");
    if (
      !memoryWriteTool?.description?.includes("Before writing, use memory_search") ||
      !memoryWriteTool.description.includes("future agent would otherwise have to rediscover") ||
      !memoryWriteTool.description.includes("not a required Task-end ritual") ||
      !memoryWriteTool.description.includes("Reuse the stable key and current expectedHeadVersion") ||
      !memoryWriteTool.description.includes("Orchestra already projects canonical project") ||
      !memoryWriteTool.description.includes("Orchestra does not choose, summarize, repair, or retry agent memory")
    ) {
      throw new Error("ACP_PROJECT_MEMORY_GUIDANCE_UNAVAILABLE");
    }
    const result = await client.callTool({
      name: "notify_question",
      arguments: { summary: "Which supported option should I use?" },
    });
    if (result.isError === true || received?.kind !== "question") {
      throw new Error("ACP_TERMINAL_NOTIFICATION_TOOL_FAILED");
    }
    const memoryResult = await client.callTool({
      name: "memory_write",
      arguments: {
        key: "runtime-preflight",
        content: "The managed runtime memory tool completed its preflight.",
      },
    });
    if (
      memoryResult.isError === true ||
      memoryReceived?.key !== "runtime-preflight" ||
      memoryReceived?.content !==
        "The managed runtime memory tool completed its preflight." ||
      !/^memory-write-[a-f0-9]{40}$/u.test(memoryReceived?.idempotencyKey ?? "")
    ) throw new Error("ACP_PROJECT_MEMORY_WRITE_TOOL_FAILED");
    const memorySearch = await client.callTool({
      name: "memory_search",
      arguments: { text: "runtime preflight", resultLimit: 5, maxTokens: 500 },
    });
    if (
      memorySearch.isError === true ||
      JSON.stringify(corpusSearchReceived?.sourceKinds) !==
        JSON.stringify(["projectMemory"])
    ) throw new Error("ACP_PROJECT_MEMORY_SEARCH_TOOL_FAILED");
    const memoryFetch = await client.callTool({
      name: "memory_fetch",
      arguments: {
        searchOperationId: `corpus-search:${"d".repeat(48)}`,
        resultId: `corpus-result:${"e".repeat(48)}`,
      },
    });
    if (
      memoryFetch.isError === true ||
      corpusFetchReceived?.searchOperationId !== `corpus-search:${"d".repeat(48)}`
    ) throw new Error("ACP_PROJECT_MEMORY_FETCH_TOOL_FAILED");
    const deliberationContribution = await client.callTool({
      name: "deliberation_contribute",
      arguments: {
        sessionId: "preflight-session",
        sequence: 1,
        kind: "fact",
        content: "The packaged deliberation tool reached the bounded bridge.",
      },
    });
    if (
      deliberationContribution.isError === true ||
      deliberationContributionReceived?.sessionId !== "preflight-session" ||
      deliberationContributionReceived?.sequence !== 1 ||
      deliberationContributionReceived?.kind !== "fact" ||
      !/^deliberation-[a-f0-9]{40}$/u.test(
        deliberationContributionReceived?.idempotencyKey ?? "",
      )
    ) throw new Error("ACP_PROJECT_DELIBERATION_CONTRIBUTE_TOOL_FAILED");
    const deliberationRead = await client.callTool({
      name: "deliberation_read",
      arguments: { sessionId: "preflight-session" },
    });
    if (
      deliberationRead.isError === true ||
      deliberationReadReceived?.sessionId !== "preflight-session"
    ) throw new Error("ACP_PROJECT_DELIBERATION_READ_TOOL_FAILED");
    const checkpointResult = await client.callTool({
      name: "checkpoint_working_set",
      arguments: {
        workUnits: [{
          workUnitId: "preflight-1",
          workKind: "runtimePreflight",
          label: "Verify the bounded working-set bridge.",
          status: "active",
          subject: {
            referenceKind: "workspaceSnapshot",
            referenceId: "workspace:preflight",
          },
          evidence: [],
        }],
        observations: [{
          observationId: "preflight-observation-1",
          standing: "observation",
          summary: "The runtime bridge is under preflight.",
          subjects: [{
            referenceKind: "workspaceSnapshot",
            referenceId: "workspace:preflight",
          }],
        }],
        verifications: [{
          verificationId: "preflight-verification-1",
          checkKind: "runtimePreflight",
          outcome: "notRun",
          receipt: null,
        }],
        unresolvedItems: [{
          unresolvedItemId: "preflight-unknown-effect-1",
          kind: "unknownSideEffect",
          summary: "Reconcile the preflight operation before retry.",
          subjects: [{
            referenceKind: "workspaceSnapshot",
            referenceId: "workspace:preflight",
          }],
        }],
        nextAction: "Continue the runtime preflight.",
      },
    });
    if (
      checkpointResult.isError === true ||
      checkpointReceived?.expectedSequence !== 1 ||
      checkpointReceived?.predecessorCheckpointId !== null ||
      checkpointReceived?.payload?.observations?.[0]?.evidence?.length !== 0 ||
      checkpointReceived?.payload?.verifications?.[0]?.limitations?.length !== 0 ||
      checkpointReceived?.payload?.unresolvedItems?.[0]?.evidence?.length !== 0
    ) {
      throw new Error("ACP_TASK_WORKING_SET_CHECKPOINT_TOOL_FAILED");
    }
  } finally {
    await client.close().catch(() => undefined);
    await http?.close();
    await new Promise((resolve) => bridge.close(resolve));
  }
}

/** Check that an unprivileged fixture exposes only public progress and accepts its bounded call. */
async function verifyPublicCommentaryServer(runtimeRoot) {
  const runtimeRequire = createRequire(join(runtimeRoot, "runtime-resolver.cjs"));
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import(pathToFileURL(runtimeRequire.resolve(
      "@modelcontextprotocol/sdk/client/index.js",
    )).href),
    import(pathToFileURL(runtimeRequire.resolve(
      "@modelcontextprotocol/sdk/client/streamableHttp.js",
    )).href),
  ]);
  let http;
  const client = new Client({
    name: "orchestra-managed-runtime-preflight",
    version: "1.0.0",
  });
  try {
    http = await startOwnedMcpFixture(runtimeRoot);
    const endpoint = http.servers.find(server => server.name === "orchestra");
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: Object.fromEntries(endpoint.headers.map(h => [h.name, h.value])) } }));
    const listed = await client.listTools();
    if (
      listed.tools.length !== 1 ||
      listed.tools[0]?.name !== "publish_progress"
    ) {
      throw new Error("ACP_PUBLIC_COMMENTARY_TOOL_UNAVAILABLE");
    }
    const result = await client.callTool({
      name: "publish_progress",
      arguments: { body: "Managed runtime preflight." },
    });
    if (result.isError === true) {
      throw new Error("ACP_PUBLIC_COMMENTARY_TOOL_FAILED");
    }
  } finally {
    await client.close().catch(() => undefined);
    await http?.close();
  }
}
