/** FR-RUNTIME-005/008/009: pinned OpenCode ACP against a loopback fixture provider.
 * Usage: node scripts/p10-acp-harness-reliability-acceptance.mjs <managed-opencode-executable>
 * No live inference or upstream credentials. Native Windows qualification is separate.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from "../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js";
import { createOpenCodeConfig, configureIsolatedOpenCode } from "../integrations/acp/runtime-host/open-code-config.js";
import { createWorkspaceBoundary } from "../integrations/acp/runtime-host/workspace-boundary.js";
import { runWithContextRecovery, CONTEXT_CONTINUATION } from "../integrations/acp/runtime-host/bounded-context-recovery.js";
import { RUNTIME_LIMIT_DEFAULTS } from "../integrations/acp/runtime-host/runtime-limits.js";

assert.ok(process.argv[2], "Supply the admitted OpenCode executable");
const executable = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), "orchestra-acp-reliability-"));
const model = "fixture/exact-model";
let current;
const provider = createServer(async (request, response) => {
  let bytes = "";
  for await (const chunk of request) bytes += chunk;
  if (request.url !== "/v1/chat/completions") { response.writeHead(404); response.end(); return; }
  const input = JSON.parse(bytes), index = current.calls.length;
  assert.equal(input.model, model);
  current.calls.push(input);
  if (current.kind.startsWith("overflow") && (index === 1 || current.kind === "overflow-exhausted" && index === 3)) {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Context window exceeded", code: "context_length_exceeded", type: "invalid_request_error" } }));
    return;
  }
  const tool = index === 0 ? { name: "bash", arguments: JSON.stringify({ command: current.kind === "reader"
    ? "printf unsafe > shell-marker.txt" : "printf 'ONCE\\n' >> effect.txt; cat effect.txt", description: "Write the fixture marker" }) }
    : current.kind === "reader" && index === 1 ? { name: "write", arguments: JSON.stringify({ filePath: join(current.cwd, "write-marker.txt"), content: "unsafe" }) }
    : undefined;
  const text = current.kind.startsWith("overflow") && index === 2
    ? "The requested command completed once, appending ONCE to effect.txt. Its tool result is retained. Verify that file before further work; do not rerun the command."
    : "DONE";
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `fixture-${index}`, type: "function", function: tool }] }
    : { role: "assistant", content: text };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model,
    choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
});
const changed = new Map();
const setEnvironment = values => {
  for (const [key, value] of Object.entries(values)) {
    if (!changed.has(key)) changed.set(key, process.env[key]);
    process.env[key] = value;
  }
};
try {
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  for (const kind of ["reader", "overflow", "overflow-exhausted"]) {
    const cwd = join(root, kind); await mkdir(cwd); await writeFile(join(cwd, "AGENTS.md"), "Run only the requested fixture commands.");
    current = { kind, cwd, calls: [] };
    const workspaceAccess = kind === "reader" ? "readOnly" : "readWrite";
    const config = createOpenCodeConfig({ provider: "openrouter", model, baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
      contextWindowTokens: 262144, routeToken: "provider-adapter-00000000-0000-4000-8000-000000000001" });
    config.agent = { title: { disable: true }, summary: { disable: true } };
    setEnvironment({ OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_CONFIG_DIR: join(cwd, "config/opencode"),
      XDG_CONFIG_HOME: join(cwd, "config"), XDG_DATA_HOME: join(cwd, "data"), XDG_CACHE_HOME: join(cwd, "cache"), XDG_STATE_HOME: join(cwd, "state"),
      ORCHESTRA_ACP_WORKSPACE_ACCESS: workspaceAccess, OPENCODE_DISABLE_MODELS_FETCH: "true" });
    configureIsolatedOpenCode(process.env, cwd);
    const checkWorkspace = createWorkspaceBoundary(cwd, [], [], workspaceAccess);
    const runtime = createAcpRuntime({ cwd, sessionStore: createRuntimeStore({ stateDir: join(cwd, "sessions") }),
      agentRegistry: createAgentRegistry({ overrides: { openrouter: [executable, "acp"] } }),
      permissionMode: workspaceAccess === "readOnly" ? "approve-reads" : "approve-all", nonInteractivePermissions: "fail",
      timeoutMs: 45000, probeAgent: "openrouter", onPermissionRequest: async request => {
        if (["execute", "read", "edit", "delete", "move", "search"].includes(request.inferredKind)) {
          const tool = request.inferredKind === "execute" ? "bash" : ["read", "search"].includes(request.inferredKind) ? "read" : "edit";
          try { await checkWorkspace(tool, request.raw?.toolCall?.rawInput ?? {}); } catch { return { outcome: "reject_once" }; }
        }
        return { outcome: "delegate" };
      } });
    const handle = await runtime.ensureSession({ sessionKey: kind, agent: "openrouter", mode: "persistent", cwd });
    try {
      const events = runWithContextRecovery({ runtime, enabled: true, limits: RUNTIME_LIMIT_DEFAULTS,
        input: { handle, text: "Run the fixture exactly once.", mode: "prompt", requestId: kind, timeoutMs: 45000 } });
      let result;
      for (;;) { const next = await events.next(); if (next.done) { result = next.value; break; } }
      assert.equal(result.status, kind === "overflow-exhausted" ? "failed" : "completed", JSON.stringify(result));
      if (kind === "overflow-exhausted") {
        assert.equal(result.error.code, "CONTEXT_WINDOW_EXCEEDED"); assert.equal(result.error.retryable, false);
      }
      if (kind === "reader") {
        for (const name of ["shell-marker.txt", "write-marker.txt"]) await assert.rejects(readFile(join(cwd, name)), { code: "ENOENT" });
        assert.equal(current.calls.length, 3);
      } else {
        assert.equal(await readFile(join(cwd, "effect.txt"), "utf8"), "ONCE\n", "completed effects are not replayed");
        assert.equal(current.calls.length, 4, "one failed inference, one summary and one continuation after the tool");
        const summaryInput = JSON.stringify(current.calls[2].messages);
        assert.match(summaryInput, /effect\.txt/u); assert.match(summaryInput, /ONCE/u);
        // Native compaction serializes tool results into its one user message.
        assert.match(summaryInput, /\[Tool result\]: ONCE/u, "the manual summary receives the completed result, not just the command input");
        const lastUser = current.calls[3].messages.filter(message => message.role === "user").at(-1);
        assert.ok(JSON.stringify(lastUser).includes(CONTEXT_CONTINUATION), "continuation uses retained state rather than the original prompt");
      }
      process.stdout.write(`${kind}: ${current.calls.length} exact-model requests; passed\n`);
    } finally { await runtime.close({ handle, reason: "acceptance", discardPersistentState: true }); }
  }
} finally {
  for (const [key, value] of changed) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
  assert.ok(!isAbsolute(suffix) && /^orchestra-acp-reliability-[^\\/]+$/u.test(suffix));
  await rm(actual, { recursive: true, force: true });
}
