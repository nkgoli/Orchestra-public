// Opt-in, bounded real Codex ACP probe. No project mutations or external tools.
import { startOwnedMcpFixture } from "./mcp-http-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from
  "../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js";
import { createPublicCommentaryController } from
  "../integrations/acp/runtime-host/public-commentary.js";
import { applyOrReplaceSessionPreferences, codexAdapterConfiguration } from
  "../integrations/acp/runtime-host/session-preferences.js";

if (process.env.LIVE_PROVIDER_TESTS !== "1") throw new Error("LIVE_PROVIDER_TESTS_REQUIRED");
// ADR-416: codex-acp drives the person's installed Codex, as it does in Orchestra.
const codexBin = process.env.ORCHESTRA_CODEX_BIN;
if (codexBin === undefined || !isAbsolute(codexBin)) throw new Error("ORCHESTRA_CODEX_BIN_REQUIRED");
process.env.CODEX_PATH = codexBin;
const root = resolve(import.meta.dirname, "..");
const workspace = await mkdtemp(join(tmpdir(), "orchestra-solo-recovery-"));
const controller = createPublicCommentaryController();
const preferences = { model: "gpt-5.6-sol", speed: "standard" };
process.env.CODEX_CONFIG = codexAdapterConfiguration(preferences);
const httpMcp = await startOwnedMcpFixture(join(root, "integrations/acp/managed-runtime"));
const runtime = createAcpRuntime({
  cwd: workspace,
  sessionStore: createRuntimeStore({ stateDir: join(workspace, "state") }),
  agentRegistry: createAgentRegistry({ overrides: { codex: [process.execPath,
    join(root, "integrations/acp/managed-runtime/node_modules/@agentclientprotocol/codex-acp/dist/index.js")],
  } }),
  mcpServers: httpMcp.servers,
  permissionMode: "approve-reads", nonInteractivePermissions: "fail",
  onPermissionRequest: controller.decidePermission, timeoutMs: 60_000, probeAgent: "codex",
});
const options = { sessionKey: "solo-error-recovery", agent: "codex", mode: "persistent",
  cwd: workspace, sessionOptions: { model: "gpt-5.6-sol" } };
let handle;
try {
  handle = await runtime.ensureSession(options);
  console.log(JSON.stringify({ stage: "ensured", model: (await runtime.getStatus({ handle })).models?.currentModelId }));
  handle = await applyOrReplaceSessionPreferences(runtime, handle, options, preferences);
  console.log(JSON.stringify({ stage: "preferences", model: (await runtime.getStatus({ handle })).models?.currentModelId }));
  if (process.env.ORCHESTRA_RECOVERY_PROBE_CONFIG_ONLY !== "1") {
    const turn = runtime.startTurn({ handle, mode: "prompt", requestId: "malformed-then-corrected",
      timeoutMs: 120_000,
      text: "This is a bounded tool-error recovery test. Success REQUIRES TWO tool calls in this turn. First call orchestra publish_progress with the intentionally incorrect argument {\"message\":\"test\"}. The expected validation error is not a stop condition. You MUST then call the same tool with {\"body\":\"Recovery verified.\"}. Only after that second tool call succeeds, reply exactly RECOVERY_OK. Do not use any other tools or modify files. Do not report success without performing both calls.",
    });
    const malformed = new Set();
    const corrected = new Set();
    let visible = "";
    for await (const event of turn.events) {
      const progress = controller.observe(event, handle.backendSessionId);
      if (progress) corrected.add(progress.toolCallId);
      if (event.type === "tool_call") {
        const args = event.rawInput?.arguments ?? event.rawInput;
        if (args?.message === "test") malformed.add(event.toolCallId);
      }
      if (event.type === "text_delta" && event.stream !== "thought") visible += event.text ?? "";
    }
    const result = await turn.result;
    console.log(JSON.stringify({ stage: "turn", status: result.status, malformed: malformed.size, corrected: corrected.size,
      finalMarker: visible.includes("RECOVERY_OK"), errorCode: result.error?.code }));
    assert.equal(result.status, "completed");
    assert.ok(malformed.size > 0, "agent did not exercise the invalid argument");
    assert.equal(corrected.size, 1);
    assert.ok(visible.includes("RECOVERY_OK"));
  }
  // Codex has no persisted rollout to resume until its first turn completes.
  if (process.env.ORCHESTRA_RECOVERY_PROBE_CONFIG_ONLY !== "1") {
    await runtime.close({ handle, reason: "recovery-probe-reopen" });
    handle = await runtime.ensureSession(options);
    handle = await applyOrReplaceSessionPreferences(runtime, handle, options, preferences);
    assert.equal((await runtime.getStatus({ handle })).models?.currentModelId, preferences.model);
    const continuation = runtime.startTurn({ handle, mode: "prompt",
      requestId: "after-reopen", timeoutMs: 120_000,
      text: "Reply exactly REOPEN_OK. Do not call tools or modify files.",
    });
    let visible = "";
    for await (const event of continuation.events) {
      if (event.type === "text_delta" && event.stream !== "thought") visible += event.text ?? "";
    }
    assert.equal((await continuation.result).status, "completed");
    assert.equal((await runtime.getStatus({ handle })).models?.currentModelId, preferences.model);
    assert.equal(visible.trim(), "REOPEN_OK");
    console.log(JSON.stringify({ stage: "reopened", status: "passed", continuation: "completed" }));
  }
} finally {
  await runtime.close({ handle, reason: "recovery-probe-complete" }).catch(() => {});
  await httpMcp.close();
}
