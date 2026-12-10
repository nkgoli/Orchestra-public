// Opt-in configuration-only probe. Creates fresh ACP sessions, never a model turn.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from
  "../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js";
import { codexAdapterConfiguration, applyOrReplaceSessionPreferences } from
  "../integrations/acp/runtime-host/session-preferences.js";

if (process.env.LIVE_PROVIDER_TESTS !== "1") throw new Error("LIVE_PROVIDER_TESTS_REQUIRED");
const root = resolve(import.meta.dirname, "..");
// ADR-416: the probe drives the person's installed Codex, as Orchestra does; nothing bundled stands in.
const cli = process.env.ORCHESTRA_CODEX_BIN;
if (cli === undefined || !isAbsolute(cli)) throw new Error("ORCHESTRA_CODEX_BIN_REQUIRED");
process.env.CODEX_PATH = cli;
const workspace = await mkdtemp(join(tmpdir(), "orchestra-context-preferences-"));
const previousConfig = process.env.CODEX_CONFIG;
try {
  for (const enabled of [false, true]) {
    const preferences = {
      model: "gpt-6-astra", speed: "standard", experimentalContextManagement: enabled,
    };
    // ADR-417: Codex's own server reports the switch, as codex-acp's sessions see it.
    const feature = await contextManagementFeature(cli, enabled, workspace);
    assert.equal(feature?.stage, "underDevelopment");
    assert.equal(feature?.enabled, enabled);
    process.env.CODEX_CONFIG = codexAdapterConfiguration(preferences);
    const runtime = createAcpRuntime({
      cwd: workspace,
      sessionStore: createRuntimeStore({ stateDir: join(workspace, String(enabled)) }),
      agentRegistry: createAgentRegistry({ overrides: { codex: [process.execPath,
        join(root, "integrations/acp/managed-runtime/node_modules/@agentclientprotocol/codex-acp/dist/index.js")],
      } }),
      permissionMode: "approve-reads", nonInteractivePermissions: "fail",
      timeoutMs: 45_000, probeAgent: "codex",
    });
    const options = { sessionKey: `context-${enabled}`, agent: "codex", mode: "persistent",
      cwd: workspace, sessionOptions: { model: preferences.model } };
    let handle;
    try {
      handle = await runtime.ensureSession(options);
      handle = await applyOrReplaceSessionPreferences(runtime, handle, options, preferences);
      assert.equal((await runtime.getStatus({ handle })).models?.currentModelId, preferences.model);
      console.log(JSON.stringify({ experimentalOptIn: enabled, featureSwitchRecognized: true,
        acpSessionPrepared: true, modelTurnsStarted: 0 }));
    } finally {
      if (handle) await runtime.close({ handle, reason: "context-probe-complete" });
    }
  }
} finally {
  if (previousConfig === undefined) delete process.env.CODEX_CONFIG;
  else process.env.CODEX_CONFIG = previousConfig;
  await rm(workspace, { recursive: true, force: true });
}

/** Start the installed Codex's server with the override, initialize, and read its context-management switch. */
async function contextManagementFeature(codex, enabled, cwd) {
  const child = spawn(codex, ["app-server", "-c", `features.context_management.experimental_mode=${enabled}`],
    { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const answers = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (typeof message.id === "string" && message.method === undefined) answers.get(message.id)?.(message);
  });
  const call = (id, method, params) => new Promise((resolveAnswer, reject) => {
    const timer = setTimeout(() => reject(new Error(`CODEX_SERVER_SILENT:${method}`)), 15_000);
    answers.set(id, (message) => { clearTimeout(timer); resolveAnswer(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  try {
    await call("probe:initialize", "initialize", { clientInfo: { name: "orchestra-acceptance", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
    const list = await call("probe:features", "experimentalFeature/list", { limit: 200 });
    return list.result?.data?.find((entry) => entry.name === "context_management");
  } finally {
    child.kill();
  }
}
