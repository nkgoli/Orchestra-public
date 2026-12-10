/** FR-RUNTIME-008/009: the host, not startup heuristics, decides whether a retained ACP turn is idle. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";

test("a retired release refuses cleanup while a standalone Manager turn is active", async t => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-acp-retire-contract-"));
  const entry = join(root, "idle-host.mjs");
  await writeFile(entry, "setInterval(() => {}, 1000);\n");
  const binding = { tenantId: "local", projectId: "project", attemptId: "attempt" };
  const runtime = await startRuntimeService({ binding, instanceId: "retirement-contract",
    configurationDigest: "digest", token: "private-test-token", descriptorPath: join(root, "connection.json"),
    executable: process.execPath, runtimeEntry: entry, cwd: root, environment: {} });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  const post = (body, token = "private-test-token") => fetch(`${runtime.baseUrl}/runtime/v1/retire-idle`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
  });
  const request = { binding, configurationDigest: "digest" };
  assert.equal((await post(request, "wrong-token")).status, 401);
  assert.equal((await post({ ...request, configurationDigest: "changed" })).status, 409);
  const turn = { sessionKey: "manager", requestId: "turn", text: "work" };
  runtime.state.admitTurn(turn);
  runtime.state.acceptTurn(turn);
  const active = await post(request);
  assert.equal(active.status, 409);
  assert.equal((await active.json()).error.code, "ACP_RUNTIME_RETIRE_NOT_IDLE");
  runtime.state.observe({ kind: "turn.result", sessionKey: "manager", requestId: "turn",
    result: { status: "completed" } });
  const idle = await post(request);
  assert.equal(idle.status, 202);
  assert.deepEqual(await idle.json(), { retiring: true });
});
