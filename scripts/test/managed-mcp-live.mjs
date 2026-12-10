/** Explicit local acceptance; launches only release-owned servers and observes displays. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";
import { ManagedMcpSupervisor } from "../../service/dist/infrastructure/runtime/managed-mcp-supervisor.js";

const root = path.resolve(import.meta.dirname, "../..");
const workspaceRoot = path.join(root, "target", "managed-mcp-live", "workspace");
await mkdir(path.join(workspaceRoot, "src"), { recursive: true });
await writeFile(path.join(workspaceRoot, "src", "example.ts"), "export const fixture = 1;\n");
await writeFile(path.join(workspaceRoot, "package.json"), '{"name":"mcp-smoke","private":true}\n');
const records = [];
const diagnostics = {
  record: async (record) => {
    records.push(record);
  },
};
const connections = new HttpMcpClient({ diagnostics });
const managed = new ManagedMcpSupervisor({
  runtimeRoot: path.join(root, "app", "src-tauri", "resources", "agent-runtime"),
  stateRoot: path.join(root, "target", "managed-mcp-live", "state"),
  nodeExecutable: process.execPath,
  supervisorExecutable: process.env.ORCHESTRA_TEST_NATIVE_SUPERVISOR,
  connections,
  diagnostics,
});
const failures = [];
try {
  for (const name of ["windows-mcp", "serena", "semgrep", "playwright"]) {
    const context = {
      projectId: "project:smoke",
      runtimeSessionId: `session:${name}`,
      configurationVersion: 1,
      correlationId: `correlation:${name}`,
      workspaceRoot,
    };
    let connection;
    try {
      const started = Date.now();
      const [first, second] = await Promise.all([
        managed.start(`bundled:${name}`, context),
        managed.start(`bundled:${name}`, context),
      ]);
      connection = first;
      assert.equal(first.url, second.url, "concurrent discovery shares one process");
      await assert.rejects(
        managed.start(`bundled:${name}`, { ...context, projectId: "different-project" }),
        /MCP_BUNDLED_BINDING_CHANGED/,
      );
      const result = await connections.request(connection, context, "tools/list", {});
      assert.ok(result.tools.length > 0);
      if (name === "windows-mcp") {
        const display = result.tools.find((tool) => tool.name === "DisplayInventory");
        assert.ok(display, "DisplayInventory is actually exposed");
        const observation = await connections.request(connection, context, "tools/call", {
          name: display.name,
          arguments: {},
        });
        assert.notEqual(observation.isError, true, "read-only display observation succeeds");
      }
      console.log(
        JSON.stringify({
          server: name,
          tools: result.tools.length,
          discoveryAndObservation: "passed",
          durationMs: Date.now() - started,
        }),
      );
    } catch (error) {
      failures.push(error);
      console.log(JSON.stringify({ server: name, error: error.message }));
    } finally {
      await connections.closeSession(context.runtimeSessionId);
      await managed.closeSession(context.runtimeSessionId);
      if (connection)
        await assert.rejects(
          fetch(connection.url, { signal: AbortSignal.timeout(1500) }),
          "owned server stops with its session",
        );
    }
  }
  const managerContext = {
    projectId: "project:smoke",
    runtimeSessionId: "manager:smoke",
    configurationVersion: 1,
    correlationId: "manager:smoke",
  };
  try {
    const connection = await managed.start("bundled:serena", managerContext);
    const catalog = await connections.request(connection, managerContext, "tools/list", {});
    assert.ok(catalog.tools.length > 0);
    console.log(JSON.stringify({ server: "serena", privateManagerWorkspace: "passed" }));
  } finally {
    await connections.closeSession(managerContext.runtimeSessionId);
    await managed.closeSession(managerContext.runtimeSessionId);
  }
  if (failures.length) throw new AggregateError(failures, "Bundled HTTP smoke failed");
  assert.ok(records.every((record) => !("workspaceRoot" in record)));
  assert.ok(!JSON.stringify(records).includes(workspaceRoot));
} finally {
  await connections.close();
  await managed.close();
}
