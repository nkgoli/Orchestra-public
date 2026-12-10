/** FR-TOOL-001/002/004: actual packaged tool operations through the agent HTTP gateway. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";
import { HttpMcpGateway } from "../../service/dist/infrastructure/runtime/http-mcp-gateway.js";
import { ManagedMcpSupervisor } from "../../service/dist/infrastructure/runtime/managed-mcp-supervisor.js";
import { registerMcpAgentRoutes } from "../../service/dist/transport/mcp-agent-routes.js";
import { buildHttpServer } from "../../service/dist/transport/server.js";
import { bundledMcpSettings } from "@orchestra/schemas/wire/mcp";

const root = path.resolve(import.meta.dirname, "../..");
await mkdir(path.join(root, "target"), { recursive: true });
const runRoot = await mkdtemp(path.join(root, "target", "code-intelligence-live-"));
const workspaceRoot = path.join(runRoot, "workspace");
await mkdir(path.join(workspaceRoot, "src"), { recursive: true });
const example =
  "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\nexport function welcome(): string { return greet('Orchestra'); }\n";
const vulnerable = "export function parseInput(input) { return eval(input); }\n";
const safe = "export function parseInput(input) { return JSON.parse(input); }\n";
const rule =
  "rules:\n  - id: fixture-no-eval\n    languages: [javascript]\n    message: Avoid dynamic evaluation\n    severity: ERROR\n    pattern: eval($X)\n";
const scanPath = path.join(workspaceRoot, "src", "scan.js");
const rulePath = path.join(workspaceRoot, "scan-rule.yaml");
await writeFile(path.join(workspaceRoot, "src", "example.ts"), example);
await writeFile(
  path.join(workspaceRoot, "package.json"),
  '{"name":"code-intelligence-fixture","private":true}\n',
);
await writeFile(
  path.join(workspaceRoot, "tsconfig.json"),
  '{"compilerOptions":{"target":"ES2022","module":"ESNext"},"include":["src/**/*.ts"]}\n',
);
await writeFile(scanPath, vulnerable);
await writeFile(rulePath, rule);
const records = [];
const diagnostics = {
  record: async (record) => {
    records.push(record);
  },
};
const connections = new HttpMcpClient({ diagnostics });
const managed = new ManagedMcpSupervisor({
  runtimeRoot: path.join(root, "app", "src-tauri", "resources", "agent-runtime"),
  stateRoot: path.join(runRoot, "state"),
  nodeExecutable: process.execPath,
  supervisorExecutable: process.env.ORCHESTRA_TEST_NATIVE_SUPERVISOR,
  connections,
  diagnostics,
});
const configuration = {
  version: 1,
  connections: [],
  bundledServers: bundledMcpSettings().map((server) => ({
    ...server,
    enabled: ["bundled:serena", "bundled:semgrep"].includes(server.id),
  })),
};
const subjectId = "agent-attempt:functional";
const server = await buildHttpServer({
  authenticator: {
    authenticate: async (request) =>
      request.authorizationHeader === "Bearer fixture-token"
        ? {
            status: "authenticated",
            subject: { tenantId: "tenant:fixture", subjectId, method: "agentAttempt" },
          }
        : { status: "denied" },
  },
  requestIds: { nextId: () => "request:fixture" },
  correlationIds: { nextId: () => "correlation:fixture" },
  registerRoutes: (app) =>
    registerMcpAgentRoutes(app, {
      configuration: async () => ({ projectId: "project:fixture", configuration }),
      execution: async () => ({
        projectId: "project:fixture",
        workItemId: "task:fixture",
        attemptId: "functional",
        correlationId: "correlation:fixture",
        workspaceRoot,
      }),
      connections,
      managed,
      gateway: new HttpMcpGateway(diagnostics),
      desktop: {
        supervisor: {},
        executionTask: () => {
          throw new Error("No desktop authority in this fixture");
        },
      },
    }),
});
const base = await server.listen({ host: "127.0.0.1", port: 0 });
const clients = [];
const failures = [];
/** Connect through the authenticated agent gateway and read the actual packaged tool catalog. */
async function connect(name) {
  const client = new Client({ name: "orchestra-functional-test", version: "1" }, { capabilities: {} });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`/agent/v1/mcp/bundled:${name}`, base), {
      requestInit: { headers: {
        Authorization: "Bearer fixture-token",
        "X-Orchestra-MCP-Runtime-Session": "1".repeat(32),
      } },
    }),
    { timeout: 90_000 },
  );
  const catalog = await client.listTools();
  return { client, tools: catalog.tools };
}
/** Treat an MCP tool error as a failed check even when its HTTP transport succeeded. */
async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
  assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result.content)}`);
  return result;
}
/** Join text blocks for assertions against upstream human-readable results. */
function text(result) {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}
/** Accept either structured Semgrep output or its JSON text representation. */
function findings(result) {
  return result.structuredContent ?? JSON.parse(text(result));
}
/** Record each functional result and defer aggregate failure until independent checks have run. */
async function check(name, work) {
  try {
    await work();
    console.log(JSON.stringify({ check: name, outcome: "passed" }));
  } catch (error) {
    failures.push(error);
    console.log(JSON.stringify({ check: name, outcome: "failed", error: error.message }));
  }
}
try {
  const serena = await connect("serena");
  await check("serena-symbol-lookup", async () => {
    await call(serena.client, "initial_instructions", {});
    const overview = await call(serena.client, "get_symbols_overview", {
      relative_path: "src/example.ts",
      depth: 1,
    });
    assert.match(text(overview), /greet/);
    const symbol = await call(serena.client, "find_symbol", {
      name_path_pattern: "greet",
      relative_path: "src/example.ts",
      include_body: true,
    });
    assert.match(text(symbol), /Hello/);
    assert.match(text(symbol), /return/);
  });
  await check("serena-symbol-edit", async () => {
    await call(serena.client, "replace_symbol_body", {
      name_path: "greet",
      relative_path: "src/example.ts",
      body: "export function greet(name: string): string { return `Welcome, ${name}`; }",
    });
    const symbol = await call(serena.client, "find_symbol", {
      name_path_pattern: "greet",
      relative_path: "src/example.ts",
      include_body: true,
    });
    assert.match(text(symbol), /Welcome/);
    assert.match(await readFile(path.join(workspaceRoot, "src", "example.ts"), "utf8"), /Welcome/);
  });
  await check("serena-references", async () => {
    const references = await call(serena.client, "find_referencing_symbols", {
      name_path: "greet",
      relative_path: "src/example.ts",
    });
    assert.match(text(references), /welcome/);
  });
  const semgrep = await connect("semgrep");
  await check("semgrep-custom-positive-negative", async () => {
    for (const [content, expected] of [
      [vulnerable, 1],
      [safe, 0],
    ]) {
      const result = findings(
        await call(semgrep.client, "semgrep_scan_with_custom_rule", {
          code_files: [{ path: "scan.js", content }],
          rule,
        }),
      );
      assert.equal(result.errors.length, 0);
      assert.equal(result.results.length, expected);
      assert.equal(result.paths.scanned.length, 1, "a clean result must still scan the supplied file");
      if (expected) assert.match(result.results[0].check_id, /fixture-no-eval$/);
    }
  });
  await check("semgrep-local-explicit-rule", async () => {
    const schema = semgrep.tools.find((tool) => tool.name === "semgrep_scan").inputSchema;
    assert.ok(schema.properties.config, "semgrep_scan must expose an explicit config with metrics disabled");
    for (const [content, expected] of [
      [vulnerable, 1],
      [safe, 0],
    ]) {
      await writeFile(scanPath, content);
      const result = findings(
        await call(semgrep.client, "semgrep_scan", { code_files: [{ path: scanPath }], config: rulePath }),
      );
      assert.equal(result.errors.length, 0);
      assert.equal(result.results.length, expected);
      assert.equal(result.paths.scanned.length, 1, "a clean result must still scan the supplied file");
    }
  });
  await check("semgrep-errors-and-config-isolation", async () => {
    const unconfigured = await semgrep.client.callTool({
      name: "semgrep_scan",
      arguments: { code_files: [{ path: scanPath }] },
    });
    assert.equal(
      unconfigured.isError,
      true,
      "a prior request's rule selection cannot leak into this request",
    );
    assert.match(text(unconfigured), /metrics.*off|specific config/i);
    const malformed = await semgrep.client.callTool({
      name: "semgrep_scan_with_custom_rule",
      arguments: {
        code_files: [{ path: "scan.js", content: vulnerable }],
        rule: "rules: [not-a-rule]",
      },
    });
    assert.equal(malformed.isError, true, "invalid rules must never look like a clean scan");
  });
  assert.ok(records.every((record) => !("workspaceRoot" in record)));
  const encodedRecords = JSON.stringify(records);
  for (const privateValue of [workspaceRoot, vulnerable, rule, "fixture-token"])
    assert.ok(!encodedRecords.includes(privateValue));
  assert.ok(records.some((record) => record.stage === "tools_call" && record.outcome === "succeeded"));
  assert.ok(records.some((record) => record.reasonCode === "MCP_TOOL_FAILED" && record.outcome === "failed"));
  if (failures.length) throw new AggregateError(failures, "Real code-intelligence operations failed");
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  await connections.close();
  await managed.close();
  await server.close();
}
