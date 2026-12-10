// Read-only provider configuration probe; no model turn or Orchestra project mutation.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodingAgentRuntimeCatalog } from "../../service/dist/infrastructure/runtime/index.js";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from "../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js";
import { applyAndVerifySessionPreferences } from "../../integrations/acp/runtime-host/session-preferences.js";
if (process.env.LIVE_PROVIDER_TESTS !== "1") throw new Error("LIVE_PROVIDER_TESTS_REQUIRED");
const catalog = new CodingAgentRuntimeCatalog();
await catalog.refresh();
const profile = catalog.profile("github-copilot-cli");
assert.ok(profile);
const workspace = await mkdtemp(join(tmpdir(), "orchestra-copilot-model-probe-"));
const runtime = createAcpRuntime({ cwd: workspace,
  sessionStore: createRuntimeStore({ stateDir: join(workspace, "state") }),
  agentRegistry: createAgentRegistry({ overrides: { copilot: [profile.program,
    "--acp", "--stdio", "--no-auto-update", "--no-ask-user", "--model=gpt-5.6-luna"] } }),
  permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 30_000,
});
let handle;
try {
  handle = await runtime.ensureSession({ sessionKey: "model-probe", agent: "copilot", mode: "persistent", cwd: workspace });

  const before = (await runtime.getStatus({ handle })).models?.currentModelId;
  await applyAndVerifySessionPreferences(runtime, handle, { model: "gpt-5.6-luna" });

  const after = (await runtime.getStatus({ handle })).models?.currentModelId;
  console.log(JSON.stringify({ before, after, modelTurns: 0, exactModelSelected: after === "gpt-5.6-luna" }));
  assert.equal(after, "gpt-5.6-luna");
} finally {
  if (handle) await runtime.close({ handle, reason: "configuration-probe-complete" });
}
