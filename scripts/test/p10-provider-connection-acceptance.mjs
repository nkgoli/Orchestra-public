// Deterministic packaged ACPX regression: a local fake replaces the provider.
// No account, API, model turn, or user project is accessed.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..", "..");
const fixture = join(root, "testkit/src/fake-acp-provider-process.mjs");
for (const [name, runtimeRoot, expected] of [
  ["upstream", join(root, "integrations/acp/managed-runtime"), 0],
  ["packaged", join(root, "app/src-tauri/resources/agent-runtime"), 1],
]) {
  const { createAcpRuntime, createAgentRegistry, createRuntimeStore } = await import(
    pathToFileURL(join(runtimeRoot, "node_modules/acpx/dist/runtime.js")).href
  );
  const workspace = await mkdtemp(join(tmpdir(), "orchestra-connection-fixture-"));
  const runtime = createAcpRuntime({ cwd: workspace,
    sessionStore: createRuntimeStore({ stateDir: join(workspace, "state") }),
    agentRegistry: createAgentRegistry({ overrides: { codex: [process.execPath, fixture] } }),
    permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 10_000,
  });
  let handle;
  try {
    handle = await runtime.ensureSession({ sessionKey: "connection-fixture", agent: "codex",
      mode: "persistent", cwd: workspace });
    const turn = runtime.startTurn({ handle, text: "Return the scripted fixture only.", requestId: "fixture-turn" });
    const events = [];
    for await (const event of turn.events) events.push(event);
    assert.equal((await turn.result).status, "completed");
    const connection = events.filter(({ type }) => type === "provider_connection");
    assert.equal(connection.length, expected);
    if (expected === 1) assert.deepEqual(connection[0], {
      type: "provider_connection", status: "retrying", reasonCode: "PROVIDER_STREAM_DISCONNECTED",
    });
    assert.equal(events.filter(({ type, stream }) => type === "text_delta" && stream === "output")
      .map(({ text }) => text).join(""), "fixture-complete");
    assert.equal(JSON.stringify(events).includes("private-"), false);
    console.log(JSON.stringify({ source: name, connectionObservations: connection.length,
      finalResponsePreserved: true, privatePayloadExcluded: true, modelTurns: 0 }));
  } finally {
    try {
      if (handle) await runtime.close({ handle, reason: "fixture-complete", discardPersistentState: true });
    } finally {
      const target = resolve(workspace);
      if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("orchestra-connection-fixture-")) {
        throw new Error("FIXTURE_CLEANUP_TARGET_INVALID");
      }
      await rm(target, { recursive: true, force: true });
    }
  }
}
