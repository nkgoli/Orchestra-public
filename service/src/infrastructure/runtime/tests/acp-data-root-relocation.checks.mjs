/** FR-RUNTIME-005/008: recover a moved owned workspace without changing authority or losing its provider conversation. */
import assert from "node:assert/strict";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { writeFileSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ReconnectableAcpRuntimeHostClient } from "../../../../dist/infrastructure/runtime/reconnectable-acp-runtime-host-client.js";
import { relocatedAcpWorkspace } from "../../../../dist/infrastructure/runtime/managed-acp-runtime-host.js";
import { relocatedOwnedPath, previousOwnedPath, validateDataRootRelocation } from "../../../../dist/infrastructure/runtime/data-root-relocation.js";
import { retainedConversationOptions } from "../../../../../integrations/acp/runtime-host/session-preferences.js";
import { reportRuntimeOperationReceipts, reportAttemptOperationReceipts } from "../../../../dist/infrastructure/runtime/runtime-service-recovery-receipts.js";
import { LocalTaskRuntimeRecoveryStore } from "../../../../dist/infrastructure/runtime/local-task-runtime-recovery-store.js";

const binding = { tenantId: "local", projectId: "project", taskId: "manager", attemptId: "attempt", workReceiptId: "receipt" };
const uuid = "00000000-0000-4000-8000-000000000001";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Assert relocation and retained history inside the existing backend scenario. */
export async function verifyContract() {
for (const outcome of ["stopped", "dead", "live", "timeout", "pidAlive", "missingPid", "binding", "model", "effort", "speed", "role", "access", "configuration", "noCandidate", "wrongCandidate", "uncertain", "ownership", "race", "newUncertain", "retainedHint", "retainedHintWrongCandidate"]) {
  await assertContractCase(`FR-RUNTIME-008: owned cwd relocation ${outcome}`, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-root-move-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, "new", "workspaces", "manager"), previousCwd = join(root, "old", "workspaces", "manager");
    const serviceDirectory = join(root, "runtime-service"), descriptorPath = join(serviceDirectory, "connection.json");
    await mkdir(serviceDirectory);
    const environment = { ORCHESTRA_ACP_MODEL: "selected", ORCHESTRA_ACP_REASONING_EFFORT: "high", ORCHESTRA_ACP_SPEED: "standard", ORCHESTRA_AGENT_BRIDGE_ROLE: "manager" };
    const oldConfig = { binding, agent: "codex", cwd: previousCwd, workspaceAccess: "readOnly", model: "selected", effort: "high", speed: "standard", role: "manager" };
    if (outcome === "binding") oldConfig.binding = { ...binding, workReceiptId: "other" };
    if (["model", "effort", "speed", "role"].includes(outcome)) oldConfig[outcome] = "other";
    if (outcome === "access") oldConfig.workspaceAccess = "readWrite";
    const retainedHint = outcome.startsWith("retainedHint");
    if (retainedHint) oldConfig.cwd = cwd;
    const retained = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
      executionConfigurationDigest: hash(oldConfig), configurationDigest: hash(oldConfig), binding: oldConfig.binding,
      baseUrl: "http://127.0.0.1:12345", token: uuid,
      ...(outcome === "missingPid" ? {} : { pid: 123 }),
      stopped: !["dead", "live", "timeout", "pidAlive", "missingPid"].includes(outcome),
      ...(retainedHint ? { previousCwd } : {}) };
    if (outcome === "configuration") retained.configurationDigest = "a".repeat(64);
    await writeFile(descriptorPath, JSON.stringify(retained));
    const historyPath = join(root, "saved-history.json");
    await writeFile(historyPath, "saved provider history");
    const uncertain = () => writeFile(join(serviceDirectory, `operation-${uuid}.json`),
      JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "sent" }));
    if (outcome === "uncertain") await uncertain();
    let starts = 0, quiesced = 0, replacement;
    const operation = ReconnectableAcpRuntimeHostClient.connect({
      executable: process.execPath, runtimeEntry: join(root, "index.js"), stateDir: root, agent: "codex", cwd,
      environment, workspaceAccess: "readOnly", binding, serviceDirectory,
      ...(["noCandidate", "retainedHint"].includes(outcome) ? {} : { previousCwd: ["wrongCandidate", "retainedHintWrongCandidate"].includes(outcome) ? join(root, "unrelated") : previousCwd }),
      isProcessAlive: pid => { assert.equal(pid, 123); return outcome === "pidAlive"; },
      async quiesceBeforeRestart(attemptId) {
        assert.equal(attemptId, binding.attemptId); quiesced++;
        if (outcome === "ownership") throw new Error("native-stop-not-proven");
        if (outcome === "race") await writeFile(descriptorPath, JSON.stringify({ ...retained, instanceId: "competing" }));
        if (outcome === "newUncertain") await uncertain();
      },
      spawnProcess(_executable, args) {
        starts++;
        const bootstrap = JSON.parse(readFileSync(args[1], "utf8"));
        assert.equal(bootstrap.cwd, cwd);
        assert.equal(bootstrap.previousCwd, previousCwd);
        assert.equal(bootstrap.environment.ORCHESTRA_ACP_PREVIOUS_CWD, previousCwd);
        assert.deepEqual(bootstrap.binding, binding);
        replacement = { ...retained, instanceId: bootstrap.instanceId, binding, stopped: false,
          configurationDigest: bootstrap.configurationDigest, executionConfigurationDigest: bootstrap.executionConfigurationDigest,
          previousCwd: bootstrap.previousCwd, pid: 456 };
        writeFileSync(descriptorPath, JSON.stringify(replacement));
        const child = new EventEmitter(); child.unref = () => {}; return child;
      },
      async fetchImpl(url) {
        if (url.pathname.endsWith("/status")) {
          if (outcome === "live") return Response.json({ state: "ready" });
          throw new TypeError("fetch failed", { cause: { code: outcome === "timeout" ? "ETIMEDOUT" : "ECONNREFUSED" } });
        }
        assert.equal(starts, 1, "a changed-cwd host must never receive attach");
        if (url.pathname.endsWith("/attach")) return Response.json({ lease: "replacement", status: { state: "ready", sequence: 0 } });
        await writeFile(descriptorPath, JSON.stringify({ ...replacement, stopped: true }));
        return Response.json({ result: {} });
      },
    });
    // ADR-388: an operation with an unknown outcome, found before or during the native stop, no longer refuses the move.
    const successful = ["stopped", "dead", "retainedHint", "retainedHintWrongCandidate", "uncertain", "newUncertain"].includes(outcome);
    if (successful) await (await operation).close();
    else await assert.rejects(operation, error => (error.reasonCode ?? error.message) ===
      (outcome === "ownership" ? "native-stop-not-proven" : "ACP_RUNTIME_EXECUTION_BINDING_CHANGED"));
    assert.equal(starts, successful ? 1 : 0);
    assert.equal(quiesced, successful || ["ownership", "race"].includes(outcome) ? 1 : 0);
    assert.equal(await readFile(historyPath, "utf8"), "saved provider history");
    const archives = (await readdir(root)).filter(name => name.startsWith("runtime-service-archive-"));
    assert.equal(archives.length, starts);
    if (["uncertain", "newUncertain"].includes(outcome)) {
      assert.ok((await readdir(join(root, archives[0]))).includes(`operation-${uuid}.json`), "the receipt stays in the archive");
    }
  });
}

await assertContractCase("FR-RUNTIME-005: native relocation maps only workspaces inside the selected data folder", () => {
  const target = join(tmpdir(), "new-data"), source = join(tmpdir(), "old-data");
  const relocation = { from: source, to: target };
  assert.equal(relocatedAcpWorkspace(join(target, "workspaces", "manager"), relocation), join(source, "workspaces", "manager"));
  for (const cwd of [target, source, `${target}-lookalike`, join(target, "..", "outside")]) assert.equal(relocatedAcpWorkspace(cwd, relocation), undefined);
  assert.equal(relocatedAcpWorkspace(join(target, "workspaces"), { from: "relative", to: target }), undefined);
  const former = join(source, "project-git", "owned", "repository.git");
  const current = join(target, "project-git", "owned", "repository.git");
  assert.equal(relocatedOwnedPath(former, relocation), current);
  assert.equal(previousOwnedPath(current, relocation), former);
  for (const external of [source, target, `${source}-lookalike`, join(source, "..", "external")])
    assert.equal(relocatedOwnedPath(external, relocation), external);
  assert.throws(() => validateDataRootRelocation({ from: "relative", to: target }), /DATA_ROOT_RELOCATION_INVALID/u);
  assert.throws(() => validateDataRootRelocation({ from: source, to: source }), /DATA_ROOT_RELOCATION_INVALID/u);
});

await assertContractCase("FR-RUNTIME-008: overlapping clients rotate a stopped moved host only once", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-root-move-race-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "new-workspace"), previousCwd = join(root, "old-workspace");
  const serviceDirectory = join(root, "runtime-service"), descriptorPath = join(serviceDirectory, "connection.json");
  await mkdir(serviceDirectory);
  const execution = { binding, agent: "codex", cwd: previousCwd, workspaceAccess: "readOnly" };
  const retained = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
    configurationDigest: hash(execution), binding, stopped: true, token: uuid, baseUrl: "http://127.0.0.1:12345" };
  await writeFile(descriptorPath, JSON.stringify(retained));
  let releaseStop, enteredStop;
  const stopEntered = new Promise(resolve => { enteredStop = resolve; });
  const stopReleased = new Promise(resolve => { releaseStop = resolve; });
  let starts = 0, quiesced = 0, replacement;
  const options = {
    executable: process.execPath, runtimeEntry: join(root, "index.js"), agent: "codex", stateDir: root,
    cwd, previousCwd, environment: {}, workspaceAccess: "readOnly", binding, serviceDirectory,
    async quiesceBeforeRestart() { quiesced++; enteredStop(); await stopReleased; },
    spawnProcess(_executable, args) {
      starts++;
      const bootstrap = JSON.parse(readFileSync(args[1], "utf8"));
      replacement = { ...retained, instanceId: bootstrap.instanceId, stopped: false,
        configurationDigest: bootstrap.configurationDigest, executionConfigurationDigest: bootstrap.executionConfigurationDigest,
        previousCwd: bootstrap.previousCwd };
      writeFileSync(descriptorPath, JSON.stringify(replacement));
      const child = new EventEmitter(); child.unref = () => {}; return child;
    },
    async fetchImpl(url) {
      if (url.pathname.endsWith("/attach")) return Response.json({ lease: "current", status: { state: "ready", sequence: 0 } });
      await writeFile(descriptorPath, JSON.stringify({ ...replacement, stopped: true }));
      return Response.json({ result: {} });
    },
  };
  const first = ReconnectableAcpRuntimeHostClient.connect(options);
  await stopEntered;
  const second = ReconnectableAcpRuntimeHostClient.connect(options);
  releaseStop();
  const clients = await Promise.all([first, second]);
  assert.equal(starts, 1);
  assert.equal(quiesced, 1);
  assert.equal((await readdir(root)).filter(name => name.startsWith("runtime-service-archive-")).length, 1);
  for (const client of clients) await client.close();
});

for (const outcome of ["moved", "current", "unused", "requiredMissing", "wrongCwd", "missingId", "reset"]) {
  await assertContractCase(`FR-RUNTIME-008: relocated provider conversation ${outcome}`, async () => {
    const previousCwd = join(tmpdir(), "old-workspace"), currentCwd = join(tmpdir(), "new-workspace");
    const record = ["unused", "requiredMissing"].includes(outcome) ? undefined : {
      cwd: outcome === "current" ? currentCwd : outcome === "wrongCwd" ? join(tmpdir(), "other-workspace") : previousCwd,
      ...(outcome === "missingId" ? {} : { acpSessionId: "exact-retained-provider-session" }),
      acpx: { reset_on_next_ensure: outcome === "reset" },
    };
    const result = retainedConversationOptions({ load: async () => record }, "exact-session-key", outcome === "requiredMissing", { previousCwd, currentCwd });
    if (["requiredMissing", "wrongCwd", "missingId", "reset"].includes(outcome)) await assert.rejects(result, { code: "TASK_RETRY_CONTEXT_UNAVAILABLE" });
    else assert.deepEqual(await result, ["moved", "current"].includes(outcome) ? { resumeSessionId: "exact-retained-provider-session", requireExisting: true } : {});
  });
}

await assertContractCase("FR-RUNTIME-008/NFR-REL-001/ADR-388: excess operation receipts warn while every unknown effect is still counted", async t => {
  const root = await recoveryInventoryFixture(t);
  const warnings = [];
  const onWarning = (code, counters) => { warnings.push({ code, counters }); };
  const receipt = { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "observed" };
  let last;
  for (let index = 1; index <= 257; index++) {
    last = join(root, `operation-${inventoryUuid(index)}.json`);
    await writeFile(last, JSON.stringify(receipt));
  }
  assert.equal(await reportRuntimeOperationReceipts(root, onWarning), 0);
  assert.deepEqual(warnings, [{ code: "ACP_RUNTIME_MCP_RECEIPT_LIMIT", counters: { receiptCount: 257, advisoryThreshold: 256 } }]);
  assert.equal(await reportRuntimeOperationReceipts(root, async () => { throw new Error("diagnostic unavailable"); }), 0);
  await writeFile(last, JSON.stringify({ ...receipt, state: "dispatching" }));
  assert.equal(await reportRuntimeOperationReceipts(root, onWarning), 1);
  await writeFile(last, "invalid receipt");
  assert.equal(await reportRuntimeOperationReceipts(root, onWarning), 1, "an unreadable receipt counts as unknown instead of refusing");
});

await assertContractCase("FR-RUNTIME-008: parallel retry inventory retains archived and unresolved receipts across every batch", { timeout: 15_000 }, async t => {
  const root = await recoveryInventoryFixture(t);
  const pending = { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching",
    kind: "submission", attemptId: binding.attemptId, requestIdentityHash: hash("request") };
  let archived;
  for (let index = 0; index < 18; index++) {
    const directory = join(root, index.toString(16).padStart(32, "0"), "runtime-service");
    await mkdir(directory, { recursive: true });
    const current = index === 17 ? { ...binding, attemptId: "other" } : binding;
    await writeFile(join(directory, "connection.json"), JSON.stringify({ schemaVersion: "orchestra.acp-runtime-service.v1", binding: current }));
    await writeFile(join(directory, `operation-${uuid}.json`), JSON.stringify({ ...pending, requestDigest: hash(index) }));
    if (index === 16) {
      archived = directory + "-archive-" + uuid;
      await mkdir(archived);
      await writeFile(join(archived, "connection.json"), JSON.stringify({ schemaVersion: "orchestra.acp-runtime-service.v1", binding }));
      await writeFile(join(archived, `operation-${uuid}.json`), "malformed receipt");
    }
  }
  const warnings = [], lookups = [], joined = Promise.withResolvers();
  let active = 0, peak = 0;
  const count = await reportAttemptOperationReceipts(root, binding.attemptId, (code, counters) => warnings.push({ code, counters }),
    async actual => {
      lookups.push(actual);
      peak = Math.max(peak, ++active);
      if (active === 2) joined.resolve();
      await joined.promise;
      active--;
      return [{ binding, requestIdentityHash: pending.requestIdentityHash, requestDigest: hash(0) }];
    });
  assert.ok(peak > 1 && peak <= 8);
  assert.equal(active, 0);
  assert.deepEqual(lookups, Array(17).fill(binding), "no lookup for an unrelated attempt");
  assert.equal(count, 17, "one exact proof plus sixteen unproven operations and one malformed archive receipt");
  assert.deepEqual(warnings, [{ code: "ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", counters: { unknownOperations: count } }]);
  await writeFile(join(archived, "connection.json"), "x".repeat(4097));
  await assert.rejects(reportAttemptOperationReceipts(root, binding.attemptId), /ACP_RUNTIME_DESCRIPTOR_INVALID/u);
});

await assertContractCase("FR-RUNTIME-008/NFR-REL-001/ADR-388: excess runtime inventories warn without hiding an archived unknown effect", async t => {
  const root = await recoveryInventoryFixture(t);
  const attempts = join(root, "attempts");
  await mkdir(attempts);
  let instance;
  for (let index = 0; index <= 10_000; index++) {
    instance = join(attempts, index.toString(16).padStart(32, "0"));
    await mkdir(instance);
  }
  let lastService;
  for (let index = 1; index <= 513; index++) {
    lastService = join(instance, `runtime-service-archive-${inventoryUuid(index)}`);
    await mkdir(lastService);
    await writeFile(join(lastService, "connection.json"), JSON.stringify({ binding }));
  }
  const warnings = [];
  const onWarning = (code, counters) => { warnings.push({ code, counters }); };
  assert.equal(await reportAttemptOperationReceipts(attempts, binding.attemptId, onWarning), 0);
  assert.deepEqual(warnings, [
    { code: "ACP_RUNTIME_RECOVERY_SCAN_LIMIT", counters: { attemptEntryCount: 10_001, advisoryThreshold: 10_000 } },
    { code: "ACP_RUNTIME_RECOVERY_SCAN_LIMIT", counters: { serviceEntryCount: 513, advisoryThreshold: 512 } },
  ]);
  await writeFile(join(lastService, `operation-${uuid}.json`), JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching" }));
  assert.equal(await reportAttemptOperationReceipts(attempts, binding.attemptId, async () => { throw new Error("diagnostic unavailable"); }), 1);
});

await assertContractCase("FR-RUNTIME-008/NFR-REL-001: excess immutable checkpoints retain the highest fence and reject ambiguous or malformed custody", async t => {
  const root = await recoveryInventoryFixture(t);
  const storage = join(root, "task-recovery"), workItemId = "task";
  const directory = join(storage, inventoryDigest(workItemId));
  await mkdir(directory, { recursive: true });
  const checkpointPath = record => join(directory, `${inventoryDigest(record.assignment.attemptId)}-${inventoryDigest(record.prepared.clientTurnId)}.json`);
  let latest;
  for (let fence = 1; fence <= 1025; fence++) {
    latest = inventoryPacket(root, fence);
    await writeFile(checkpointPath(latest), JSON.stringify(latest));
  }
  const warnings = [];
  const store = new LocalTaskRuntimeRecoveryStore(storage, "project", (code, counters) => { warnings.push({ code, counters }); });
  assert.deepEqual(await store.read(workItemId), { ...latest, phase: "executing" });
  assert.deepEqual(warnings, [{ code: "TASK_RECOVERY_HISTORY_LIMIT", counters: { checkpointCount: 1025, advisoryThreshold: 1024 } }]);
  assert.deepEqual(await new LocalTaskRuntimeRecoveryStore(storage, "project", () => { throw new Error("diagnostic unavailable"); }).read(workItemId),
    { ...latest, phase: "executing" });
  assert.deepEqual(JSON.parse(await readFile(checkpointPath(latest), "utf8")), latest, "reconstruction preserves the immutable packet");
  const ambiguous = { ...latest, prepared: { ...latest.prepared, clientTurnId: "other-turn" } };
  await writeFile(checkpointPath(ambiguous), JSON.stringify(ambiguous));
  await assert.rejects(store.read(workItemId), /TASK_RECOVERY_ORDER_UNAVAILABLE/u);
  const first = inventoryPacket(root, 1);
  await writeFile(checkpointPath(first), JSON.stringify({ ...first, projectId: "wrong-project" }));
  await assert.rejects(store.read(workItemId), /TASK_RECOVERY_PACKET_INVALID/u);
});

await assertContractCase("ADR-394/FR-RUNTIME-008: custody keeps the conversation an attempt ran in and its repository digest, and refuses malformed ones", async t => {
  const root = await recoveryInventoryFixture(t);
  const storage = join(root, "task-recovery"), workItemId = "task";
  const directory = join(storage, inventoryDigest(workItemId));
  await mkdir(directory, { recursive: true });
  const write = record => writeFile(join(directory, `${inventoryDigest(record.assignment.attemptId)}-${inventoryDigest(record.prepared.clientTurnId)}.json`),
    JSON.stringify(record));
  const store = new LocalTaskRuntimeRecoveryStore(storage, "project");
  const packet = inventoryPacket(root, 1);
  const kept = { ...packet, phase: "executing", providerConversation: { ...packet.providerConversation, conversationIdentity: "c".repeat(64) },
    prepared: { ...packet.prepared, repositoryDigest: "d".repeat(64) } };
  await write(kept);
  assert.deepEqual(await store.read(workItemId), kept);
  for (const malformed of [
    { ...kept, providerConversation: { ...kept.providerConversation, conversationIdentity: "not-a-digest" } },
    { ...kept, prepared: { ...kept.prepared, repositoryDigest: 7 } },
  ]) {
    await write(malformed);
    await assert.rejects(store.read(workItemId), /TASK_RECOVERY_PACKET_INVALID/u);
  }
});

}

/** Generate deterministic stored identities while the temporary filesystem root remains isolated. */
function inventoryUuid(index) { return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`; }

/** Hash raw opaque recovery identities exactly as the private store does. */
function inventoryDigest(value) { return createHash("sha256").update(value).digest("hex"); }

/** Supply a valid immutable packet with distinct writer fences and retained conversation identity. */
function inventoryPacket(root, fence) {
  const assignment = { attemptId: `attempt-${fence}`, agentId: "agent", executorId: "executor", fence };
  return { schemaVersion: "orchestra.task-runtime-recovery.v1", projectId: "project", workItemId: "task", assignment,
    phase: "prepared", updatedAt: "2026-10-01T12:00:00.000Z",
    providerConversation: { attemptId: "retained-provider-attempt", workReceiptId: "retained-provider-receipt", profileDigest: `sha256:${"a".repeat(64)}` },
    input: { projectId: "project", workItemId: "task", assignment },
    workspace: { path: join(root, "retained-workspace"), leaseId: `workspace-lease:${assignment.attemptId}:${fence}`, outputBinding: "none" },
    prepared: { task: { workItemId: "task", scope: { projectId: "project" } }, resolved: {},
      prompt: "retained authored instructions", clientTurnId: "first-turn", wallClockMs: 60_000 } };
}

/** Verify the resolved temporary root before recursively cleaning up the inventory fixture. */
async function recoveryInventoryFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-recovery-inventory-")));
  t.after(async () => {
    const actual = await realpath(root);
    assert.equal(actual, root);
    assert.match(relative(await realpath(tmpdir()), actual), /^orchestra-recovery-inventory-[^\\/]+$/u);
    await rm(actual, { recursive: true, force: true });
  });
  return root;
}
