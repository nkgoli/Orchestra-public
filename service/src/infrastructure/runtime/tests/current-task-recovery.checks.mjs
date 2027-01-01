/** Current-task recovery contracts for controller fencing, retained work, uncertain effects and bounded event replay. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { RuntimeServiceState } from "../../../../../integrations/acp/runtime-host/runtime-service-state.js";
import { TurnTiming } from "../../../../../integrations/acp/runtime-host/turn-timing.js";
import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { observeTurnTiming, turnTimingDiagnostics } from "../../../../dist/infrastructure/runtime/turn-timing.js";
import { RuntimeEventStream, runtimeMcpProxyHeaders } from "../../../../../integrations/acp/runtime-host/runtime-service.js";
import { terminalRequestIdentity, managerRequestIdentity } from "../../../../../integrations/acp/runtime-host/terminal-receipt.js";
import { MANAGER_MCP_COMMANDS, MANAGER_MCP_READ_COMMANDS } from "../../../../dist/application/manager-mcp-commands.js";
import { LocalTaskRuntimeRecoveryStore } from "../../../../dist/infrastructure/runtime/local-task-runtime-recovery-store.js";
import { LocalCodingAgentWorkspacePool } from "../../../../dist/infrastructure/runtime/local-coding-agent-work-executor.js";
import { NativeAgentProcessOwnership } from "../../../../dist/infrastructure/runtime/native-agent-process-ownership.js";
import { ReconnectableAcpRuntimeHostClient } from "../../../../dist/infrastructure/runtime/reconnectable-acp-runtime-host-client.js";
import { retireStaleAcpRuntimeHosts } from "../../../../dist/infrastructure/runtime/retire-stale-acp-runtime-hosts.js";
import { reportRuntimeOperationReceipts, unknownOutcomeNotice } from "../../../../dist/infrastructure/runtime/runtime-service-recovery-receipts.js";
import { copyRecoveryWorkspace } from "../../../../dist/infrastructure/runtime/recovery-workspace-copy.js";
import { taskRuntimeLaunchNotStarted } from "../../../../dist/infrastructure/runtime/execution-failure.js";
import { FakeAgentProcessOwnership, FakeTaskRuntimeRecoveryStore } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const NOW = "2026-09-11T12:00:00.000Z";
const binding = { tenantId: "local", projectId: "project", taskId: "task", attemptId: "attempt", workReceiptId: "receipt" };
const uuid = "00000000-0000-4000-8000-000000000001";

/** Verify reconnect and replacement boundaries preserve task state, refuse stale execution and report unknown tool outcomes (ADR-388). */
export async function verifyContract() {
  await verifyEventStreamReconnection();
  await assertContractCase("P10MCPSTOPCAUSE-01/NFR-SUP-001: retained MCP diagnostics use a separate cursor and survive terminal events without replaying work", () => fixture(async root => {
    const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
    await mkdir(serviceDirectory);
    const descriptorPath = join(serviceDirectory, "connection.json");
    const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
      configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
      binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 1 };
    await writeFile(descriptorPath, JSON.stringify(descriptor));
    const note = { callId: uuid, stage: "started", boundary: "managerRequest", outcome: "started", reasonCode: "MANAGER_TOOL_STARTED",
      delivery: "notDispatched", durationMs: 0, deadlineMs: 120_000 };
    const snapshot = (cursor, entries) => ({ cursor, entries: entries.map(([sequence, value]) => ({ sequence, note: value })) });
    const stopped = { ...note, stage: "stopped", outcome: "cancelled", reasonCode: "MANAGER_TOOL_PROTOCOL_CANCELLED", delivery: "unknown", durationMs: 20 };
    const completed = { ...note, stage: "completed", outcome: "succeeded", reasonCode: "MANAGER_TOOL_COMMAND_SUCCEEDED", delivery: "observed", durationMs: 25 };
    const notes = [], calls = []; let health = 0;
    const client = await ReconnectableAcpRuntimeHostClient.connect({ executable: process.execPath,
      runtimeEntry: join(cwd, "index.js"), agent: "codex", stateDir: cwd, cwd, environment: {},
      workspaceAccess: "readOnly", binding, serviceDirectory,
      onDiagnostic(value) { notes.push(value); if (value.stage === "started") throw new Error("logger unavailable"); },
      async fetchImpl(url, options) {
        const method = options.body === undefined ? undefined : JSON.parse(options.body).method;
        calls.push({ path: url.pathname, method, after: url.searchParams.get("after"), traceAfter: options.headers["X-Orchestra-MCP-Trace-After"] });
        if (url.pathname === "/runtime/v1/attach") return Response.json({ lease: "retained-lease", status: { state: "finished", sequence: 1 }, diagnostics: snapshot(1, [[1, note]]) });
        assert.equal(options.headers["X-Orchestra-Runtime-Lease"], "retained-lease");
        if (url.pathname === "/runtime/v1/events") return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ sequence: 1, observedAt: NOW,
            payload: { kind: "turn.result", sessionKey: "session", requestId: "turn:original", result: { stopReason: "end_turn" } } }) + '\n\n'));
          options.signal.addEventListener("abort", () => controller.close(), { once: true });
        } }));
        if (method === "turn.attach") return Response.json({ result: {} });
        if (method === "health") {
          health++;
          return Response.json({ result: { ready: true }, diagnostics: health === 1 ? snapshot(2, [[1, note], [2, stopped]])
            : { ...snapshot(999, [[999, { ...stopped, privatePayload: "private-canary" }]]), privatePayload: "private-canary" } });
        }
        assert.equal(method, "shutdown");
        await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
        return Response.json({ result: {}, diagnostics: snapshot(3, [[2, stopped], [3, completed]]) });
      } });
    const events = client.events()[Symbol.asyncIterator]();
    try {
      await client.request("turn.attach", {});
      const event = await events.next();
      assert.equal(event.value.kind, "event"); assert.equal(event.value.payload.kind, "turn.result");
      assert.equal(event.value.payload.runtimeSequence, 1, "diagnostics never advance the model event cursor");
      assert.equal(event.value.payload.replayed, true);
      assert.deepEqual(await client.request("health", {}), { ready: true });
      assert.deepEqual(await client.request("health", {}), { ready: true }, "private trace data does not fail an ordinary response");
      await client.close();
      assert.equal((await events.next()).value.kind, "disconnected");
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(notes.map(value => value.stage), ["started", "stopped", "completed"]);
      assert.deepEqual(calls.map(value => value.traceAfter), ["0", "1", "1", "1", "2", "2"]);
      assert.equal(calls.find(value => value.path === "/runtime/v1/events").after, "0");
      assert.equal(calls.filter(value => value.method === "turn.attach").length, 1, "trace delivery replays no executing command");
      assert.doesNotMatch(JSON.stringify(notes), /private-canary|privatePayload/u);
    } finally { await client.close(); await events.return(); }
  }));
  await assertContractCase("ADR-363/FR-RUNTIME-008/NFR-REL-001: an interrupted packet write cannot publish partial immutable custody", () => fixture(async root => {
    const record = packet(root), storage = join(root, "task-recovery");
    let fail = true;
    /** Interrupt the first private temporary write after some bytes reach disk. */
    const interruptedOpen = async (...args) => {
      const file = await open(...args);
      return new Proxy(file, { get(target, key) {
        if (key === "writeFile" && fail) return async bytes => {
          fail = false; await target.writeFile(bytes.subarray(0, 16));
          throw Object.assign(new Error("fixture persistence interruption"), { code: "EIO" });
        };
        const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    await assert.rejects(new LocalTaskRuntimeRecoveryStore(storage, "project", undefined, interruptedOpen).write(record), { code: "EIO" });
    const directory = join(storage, hash(record.workItemId));
    assert.equal((await readdir(directory)).filter(name => name.endsWith(".json")).length, 0);
    const restarted = new LocalTaskRuntimeRecoveryStore(storage, "project");
    assert.equal(await restarted.read(record.workItemId), undefined, "an unpublished temporary never establishes execution custody");
    await restarted.write(record);
    const checkpointPath = join(directory, `${hash(record.assignment.attemptId)}-${hash(record.prepared.clientTurnId)}.json`);
    const checkpoint = await readFile(checkpointPath);
    await restarted.write({ ...record, phase: "waiting" });
    assert.deepEqual(await readFile(checkpointPath), checkpoint, "the current pointer does not share writable bytes with the immutable packet");
    const corrupt = Buffer.from("{partial"); await writeFile(checkpointPath, corrupt);
    await assert.rejects(restarted.write({ ...record, phase: "terminal" }));
    assert.deepEqual(await readFile(checkpointPath), corrupt, "preexisting corrupt custody is never repaired or overwritten by a retry");
    assert.equal((await restarted.read(record.workItemId)).phase, "waiting");
  }));
  await assertContractCase("ADR-388/FR-RUNTIME-008/009: unknown MCP outcomes are counted with a content-free warning, never refused, rewritten or replayed", () => fixture(async root => {
    const directory = join(root, "runtime-service"); await mkdir(directory);
    const path = join(directory, `operation-${uuid}.json`);
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", startedAt: NOW }));
    await writeFile(path, bytes);
    await writeFile(join(directory, "connection.json"), JSON.stringify({ schemaVersion: "orchestra.acp-runtime-service.v1", binding }));
    const warnings = [];
    assert.equal(await reportRuntimeOperationReceipts(directory, (code, counters) => { warnings.push([code, counters]); }), 1);
    assert.deepEqual(warnings, [["ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: 1 }]]);
    assert.deepEqual(await readFile(path), bytes, "reporting neither relabels nor erases the unknown outcome");
    // Unreadable, oversized and foreign-schema records count as unknown; a failing warning sink changes nothing.
    await writeFile(join(directory, "operation-00000000-0000-4000-8000-000000000002.json"), "{partial");
    await writeFile(join(directory, "operation-00000000-0000-4000-8000-000000000003.json"), "x".repeat(4097));
    await writeFile(join(directory, "operation-00000000-0000-4000-8000-000000000004.json"), JSON.stringify({ schemaVersion: "other", state: "observed" }));
    assert.equal(await reportRuntimeOperationReceipts(directory, () => { throw new Error("diagnostics unavailable"); }), 4);
    assert.match(unknownOutcomeNotice(1), /^\[Orchestra\] 1 tool call .* It may or may not have taken effect/u);
    assert.match(unknownOutcomeNotice(4), /^\[Orchestra\] 4 tool calls .* check whether its effect already happened\.$/u);
  }));
  await assertContractCase("ADR-388/FR-RUNTIME-009: a stopped host with an unknown outcome is replaced after native stop proof and its receipt stays archived", () => fixture(async root => {
    const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service"); await mkdir(serviceDirectory);
    const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid, stopped: true,
      configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
      binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 1 };
    const descriptorPath = join(serviceDirectory, "connection.json"), name = `operation-${uuid}.json`;
    descriptor.retiredRequestDigest = "d".repeat(64);
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching" }));
    await writeFile(descriptorPath, JSON.stringify(descriptor)); await writeFile(join(serviceDirectory, name), bytes);
    let starts = 0, stops = 0, running = true;
    const warnings = [];
    const options = { executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent: "codex", stateDir: cwd, cwd,
      environment: {}, workspaceAccess: "readOnly", binding, serviceDirectory,
      onRecoveryWarning: (code, counters) => { warnings.push([code, counters]); },
      spawnProcess(_executable, args) {
        starts++;
        assert.equal(JSON.parse(readFileSync(args[1], "utf8")).retiredRequestDigest, descriptor.retiredRequestDigest);
        throw new Error("SYNTHETIC_FRESH_START_BOUNDARY");
      },
      async quiesceBeforeRestart(attemptId) { assert.equal(attemptId, binding.attemptId); stops++;
        if (running) throw new Error("ACP_PROCESS_OWNER_STILL_RUNNING"); } };
    await assert.rejects(ReconnectableAcpRuntimeHostClient.connect({ ...options, quiesceBeforeRestart: undefined }),
      { reasonCode: "ACP_PROCESS_OWNERSHIP_UNAVAILABLE" });
    await assert.rejects(ReconnectableAcpRuntimeHostClient.connect(options), /OWNER_STILL_RUNNING/, "a running predecessor still fences replacement");
    assert.deepEqual([starts, stops, warnings.length], [0, 1, 0]);
    running = false;
    await assert.rejects(ReconnectableAcpRuntimeHostClient.connect(options), /SYNTHETIC_FRESH_START_BOUNDARY/);
    assert.deepEqual([starts, stops], [1, 2], "the unknown outcome no longer holds back the fresh host start");
    assert.deepEqual(warnings, [["ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: 1 }]]);
    const archive = (await readdir(cwd)).find(name => name.startsWith("runtime-service-archive-"));
    assert.ok(archive);
    assert.deepEqual(await readFile(join(cwd, archive, name)), bytes, "the archived receipt stays unchanged for the record");
    assert.equal((await readdir(serviceDirectory)).some(name => name.startsWith("operation-")), false, "the fresh host starts without old receipts");
  }));
  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: an expired controller does not make an unfinished Manager turn safe to retire", () => {
    let time = Date.parse(NOW);
    const state = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease" });
    assert.equal(state.canRetire(), true);
    state.attach("controller:old");
    assert.equal(state.canRetire(), false);
    state.admitTurn({ sessionKey: "manager", requestId: "turn", text: "task" });
    state.acceptTurn({ sessionKey: "manager", requestId: "turn", text: "task" });
    time += 16_000;
    assert.equal(state.status().state, "waitingForController");
    assert.equal(state.canRetire(), false, "expired custody is not a terminal turn receipt");
    state.attach("controller:new");
    assert.equal(state.status().state, "working", "standalone Manager turns must not appear ready");
    state.observe({ kind: "turn.result", sessionKey: "manager", requestId: "turn", result: { status: "completed" } });
    time += 16_000;
    assert.equal(state.canRetire(), true);
  });
  await assertContractCase("FR-RUNTIME-009/NFR-PERF-001: startup retires a superseded idle host without starting a model or touching active work", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-acp-startup-retire-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const attemptsRoot = join(root, "attempts");
    const ids = ["a".repeat(32), "b".repeat(32), "c".repeat(32)];
    const paths = ids.map(id => join(attemptsRoot, id, "runtime-service"));
    for (const path of paths) await mkdir(path, { recursive: true });
    const descriptors = ids.map((id, i) => ({ schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
      configurationDigest: "a".repeat(64), runtimeReleaseDigest: "b".repeat(64),
      binding: { ...binding, attemptId: `attempt-${i}` }, baseUrl: `http://127.0.0.1:${22001 + i}`,
      token: uuid, pid: 10 + i }));
    for (let i = 0; i < paths.length; i++) await writeFile(join(paths[i], "connection.json"), JSON.stringify(descriptors[i]));
    const calls = [];
    const summary = await retireStaleAcpRuntimeHosts({ attemptsRoot, runtimeReleaseDigest: "c".repeat(64),
      isProcessAlive: () => true,
      async fetchImpl(url, options) {
        const index = Number(url.port) - 22001;
        calls.push({ index, path: url.pathname });
        if (url.pathname === "/runtime/v1/retire-idle") {
          if (index === 0) {
            await writeFile(join(paths[index], "connection.json"), JSON.stringify({ ...descriptors[index], stopped: true }));
            return Response.json({ retiring: true }, { status: 202 });
          }
          if (index === 1) return Response.json({ error: { code: "ACP_RUNTIME_RETIRE_NOT_IDLE" } }, { status: 409 });
          return Response.json({ error: { code: "ACP_RUNTIME_ROUTE_INVALID" } }, { status: 409 });
        }
        throw new Error("a legacy host must never receive an attach or shutdown from startup cleanup");
      },
    });
    assert.deepEqual(summary, { inspected: 3, retired: 1, active: 1, unavailable: 1, truncated: false });
    assert.equal(calls.every(call => call.path === "/runtime/v1/retire-idle"), true);
    // Same-version hosts are reusable at startup. Shutdown can request idle retirement
    // but a receipt for a replacement instance never proves the original has stopped.
    const current = { attemptsRoot, runtimeReleaseDigest: "b".repeat(64), isProcessAlive: () => true,
      async fetchImpl(url) {
        const index = Number(url.port) - 22001;
        await writeFile(join(paths[index], "connection.json"), JSON.stringify({ ...descriptors[index],
          pid: index === 1 ? 777 : descriptors[index].pid, stopped: true }));
        return Response.json({ retiring: true }, { status: 202 });
      },
    };
    assert.equal((await retireStaleAcpRuntimeHosts(current)).inspected, 0);
    assert.equal((await retireStaleAcpRuntimeHosts({ ...current, shutdownBudgetMs: 0 })).truncated, true);
    const began = performance.now();
    const expired = await retireStaleAcpRuntimeHosts({ ...current, shutdownBudgetMs: 150,
      async fetchImpl() { return Response.json({ retiring: true }, { status: 202 }); },
    });
    assert.equal(expired.retired, 0, "the retire response alone is not a stop receipt");
    assert.ok(performance.now() - began < 3000, "the last pending confirmation must share the shutdown budget");
    assert.deepEqual(await retireStaleAcpRuntimeHosts({ ...current, shutdownBudgetMs: 6000 }),
      { inspected: 2, retired: 1, active: 0, unavailable: 1, truncated: false });
  });
  await assertContractCase("FR-TOOL-001/FR-RUNTIME-008: the persistent host preserves MCP session identity across its credential boundary", () => {
    const headers = runtimeMcpProxyHeaders({
      authorization: "Bearer child-only",
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-03-26",
      "mcp-session-id": "protocol-session",
      "x-orchestra-mcp-runtime-session": "runtime-session",
      "x-untrusted": "must-not-cross",
    }, "current-bridge-token");
    assert.equal(headers.get("authorization"), "Bearer current-bridge-token");
    assert.equal(headers.get("accept"), "application/json, text/event-stream");
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("mcp-protocol-version"), "2025-03-26");
    assert.equal(headers.get("mcp-session-id"), "protocol-session");
    assert.equal(headers.get("x-orchestra-mcp-runtime-session"), "runtime-session");
    assert.equal(headers.has("x-untrusted"), false);
  });
  await assertContractCase("FR-RUNTIME-008/009/ADR-388: a refused dead runtime reconnect preserves work; an unknown outcome is reported and told once, not fenced", async () => {
    for (const outcome of ["dead", "live", "timeout", "uncertain", "changed", "freshFails", "missingPid"]) await fixture(async root => {
      const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
      await mkdir(serviceDirectory);
      const descriptorPath = join(serviceDirectory, "connection.json");
      const descriptor = {
        schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
        configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
        binding, baseUrl: "http://127.0.0.1:12345", token: uuid,
        ...(outcome === "missingPid" ? {} : { pid: 123 }),
      };
      await writeFile(descriptorPath, JSON.stringify(descriptor));
      await writeFile(join(cwd, "completed-work.md"), "keep this work");
      if (outcome === "uncertain") await writeFile(join(serviceDirectory, `operation-${uuid}.json`),
        JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "sent" }));
      let starts = 0, quiesced = 0;
      const warnings = [], turns = [];
      const replacement = { ...descriptor, instanceId: "00000000-0000-4000-8000-000000000002", pid: 456 };
      const operation = ReconnectableAcpRuntimeHostClient.connect({
        executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent: "codex",
        stateDir: cwd, cwd, environment: {}, workspaceAccess: "readOnly", binding, serviceDirectory,
        onRecoveryWarning: (code, counters) => { warnings.push([code, counters]); },
        isProcessAlive: pid => { assert.equal(pid, 123); return outcome === "live"; },
        /** Record stopped-writer verification and optionally replace the descriptor to simulate a competing controller. */
        async quiesceBeforeRestart(attemptId) {
          assert.equal(attemptId, binding.attemptId); quiesced += 1;
          if (outcome === "changed") await writeFile(descriptorPath, JSON.stringify(replacement));
        },
        /** Replace the saved descriptor and return a fake unreferenced child for restart assertions. */
        spawnProcess() {
          starts += 1; writeFileSync(descriptorPath, JSON.stringify(replacement));
          const child = new EventEmitter(); child.unref = () => undefined; return child;
        },
        /** Simulate runtime attachment, turn starts and shutdown, including the selected transport or fencing failure. */
        async fetchImpl(url, init) {
          if (url.pathname.endsWith("/attach")) {
            if (starts === 0 || outcome === "freshFails") throw new TypeError("fetch failed", {
              cause: { code: outcome === "timeout" ? "ETIMEDOUT" : "ECONNREFUSED" },
            });
            return Response.json({ lease: "replacement", status: { state: "ready", sequence: 0 } });
          }
          const body = JSON.parse(init.body);
          if (body.method === "turn.start") { turns.push(body.params.text); return Response.json({ result: {} }); }
          await writeFile(descriptorPath, JSON.stringify({ ...replacement, stopped: true }));
          return Response.json({ result: {} });
        },
      });
      if (["dead", "uncertain"].includes(outcome)) {
        const client = await operation, turn = { sessionKey: "session", requestId: "turn-1", text: "continue the Task" };
        await client.request("turn.start", turn);
        await client.request("turn.start", turn);
        await client.request("turn.start", { ...turn, requestId: "turn-2", text: "next" });
        const notice = outcome === "uncertain" ? `${unknownOutcomeNotice(1)}\n\n` : "";
        assert.deepEqual(turns, [`${notice}continue the Task`, `${notice}continue the Task`, "next"],
          "the first turn after the replacement is told once; its replay carries the same text");
        await client.close();
      } else await assert.rejects(operation, error => (error.reasonCode ?? error.message) ===
        (outcome === "changed" ? "ACP_RUNTIME_EXECUTION_BINDING_CHANGED" : "ACP_RUNTIME_RECONNECT_UNAVAILABLE"));
      assert.equal(starts, ["dead", "uncertain", "freshFails"].includes(outcome) ? 1 : 0);
      assert.equal(quiesced, ["dead", "uncertain", "freshFails", "changed"].includes(outcome) ? 1 : 0);
      assert.deepEqual(warnings, outcome === "uncertain" ? [["ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: 1 }]] : []);
      assert.equal(await readFile(join(cwd, "completed-work.md"), "utf8"), "keep this work");
      const archives = (await readdir(cwd)).filter(name => name.startsWith("runtime-service-archive-"));
      assert.equal(archives.length, starts);
      if (starts) assert.equal(JSON.parse(await readFile(join(cwd, archives[0], "connection.json"), "utf8")).instanceId, uuid);
      if (outcome === "uncertain") assert.ok((await readdir(join(cwd, archives[0]))).includes(`operation-${uuid}.json`), "the receipt is kept, not replayed");
    });
  });
  await assertContractCase("FR-RUNTIME-008/009: app and installed CLI upgrades replace idle retained runtimes and preserve active work", async () => {
    const upgrades = ["release", "installedPath", "installedVersion", "installedArguments", "installedFingerprint", "installedLegacy", "combined", "unchanged", "authorityChanged", "stopUnconfirmed"];
    for (const [agent, upgrade, state] of ["codex", "claude", "copilot", "muse"].flatMap(agent =>
      [...upgrades, ...(agent === "muse" ? ["installedConfigHome"] : [])].flatMap(upgrade =>
      ["ready", "finished", "failed", "working"].map(state => [agent, upgrade, state])))) await fixture(async root => {
      const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
      await mkdir(serviceDirectory);
      const descriptorPath = join(serviceDirectory, "connection.json");
      const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const executionConfigurationDigest = createHash("sha256")
        .update(JSON.stringify({ binding, agent, cwd, workspaceAccess: "readOnly" }))
        .digest("hex");
      const runtimeReleaseDigest = ["release", "combined"].includes(upgrade) ? "a".repeat(64) : undefined;
      const installed = { agent, executable: join(cwd, `${agent}.exe`), version: "2.0.0", arguments: [],
        ...(upgrade === "installedFingerprint" ? { fingerprint: `sha256:${"a".repeat(64)}` } : {}),
        ...(agent === "muse" ? { configHome: join(cwd, "user-config") } : {}) };
      const environment = upgrade === "release" ? {} : { ORCHESTRA_INSTALLED_CLI_IDENTITY: JSON.stringify(installed) };
      const installedRuntimeDigest = upgrade === "release" ? undefined
        : hash(installed);
      const priorInstalledRuntimeDigest = ["release", "installedLegacy"].includes(upgrade) ? undefined
        : upgrade === "unchanged" ? installedRuntimeDigest
          : hash({ ...installed, ...(upgrade === "installedPath" ? { executable: join(cwd, `old-${agent}.exe`) }
            : upgrade === "installedArguments" ? { arguments: ["retained-entry"] }
              : upgrade === "installedFingerprint" ? { fingerprint: `sha256:${"b".repeat(64)}` }
                : upgrade === "installedConfigHome" ? { configHome: join(cwd, "previous-user-config") } : { version: "1.0.0" }) });
      const retainedExecutionDigest = upgrade === "authorityChanged" ? "f".repeat(64) : executionConfigurationDigest;
      const retainedReleaseDigest = upgrade === "combined" ? "b".repeat(64) : undefined;
      const configuration = (executionDigest, release, installed) => release === undefined && installed === undefined ? executionDigest
        : hash({ executionConfigurationDigest: executionDigest, ...(release === undefined ? {} : { runtimeReleaseDigest: release }),
            ...(installed === undefined ? {} : { installedRuntimeDigest: installed }) });
      const configurationDigest = configuration(executionConfigurationDigest, runtimeReleaseDigest, installedRuntimeDigest);
      const retained = {
        schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
        configurationDigest: configuration(retainedExecutionDigest, retainedReleaseDigest, priorInstalledRuntimeDigest), binding,
        ...(["release", "installedLegacy"].includes(upgrade) ? {} : { executionConfigurationDigest: retainedExecutionDigest }),
        ...(retainedReleaseDigest === undefined ? {} : { runtimeReleaseDigest: retainedReleaseDigest }),
        ...(priorInstalledRuntimeDigest === undefined ? {} : { installedRuntimeDigest: priorInstalledRuntimeDigest }),
        baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 123,
      };
      const replacement = {
        ...retained,
        instanceId: "00000000-0000-4000-8000-000000000002",
        configurationDigest,
        executionConfigurationDigest,
        ...(runtimeReleaseDigest === undefined ? {} : { runtimeReleaseDigest }),
        ...(installedRuntimeDigest === undefined ? {} : { installedRuntimeDigest }),
        pid: 456,
      };
      await writeFile(descriptorPath, JSON.stringify(retained));
      await writeFile(join(cwd, "completed-work.md"), "keep this work");
      const savedConversation = join(cwd, "sessions", "conversation.json");
      await mkdir(join(cwd, "sessions"));
      await writeFile(savedConversation, "retained provider conversation");
      await writeFile(join(serviceDirectory, `operation-${uuid}.json`),
        JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "sent" }));
      let starts = 0, quiesced = 0, oldShutdowns = 0;
      const warnings = [], commands = [];
      const operation = ReconnectableAcpRuntimeHostClient.connect({
        executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent,
        stateDir: join(cwd, "sessions"), cwd, environment, workspaceAccess: "readOnly", binding, serviceDirectory,
        ...(runtimeReleaseDigest === undefined ? {} : { runtimeReleaseDigest }),
        onRecoveryWarning: (code, counters) => { warnings.push([code, counters]); },
        async quiesceBeforeRestart(attemptId) {
          assert.equal(attemptId, binding.attemptId); quiesced += 1;
          assert.equal(oldShutdowns, 1, "native stop proof follows authenticated idle shutdown");
          assert.equal(JSON.parse(await readFile(descriptorPath, "utf8")).stopped, true);
          if (upgrade === "stopUnconfirmed") throw new Error("native-stop-not-proven");
        },
        spawnProcess(_executable, args) {
          const bootstrap = JSON.parse(readFileSync(args[1], "utf8"));
          assert.equal(bootstrap.executionConfigurationDigest, executionConfigurationDigest, "an installation update never changes Task authority");
          assert.equal(bootstrap.installedRuntimeDigest, installedRuntimeDigest);
          assert.equal(bootstrap.configurationDigest, configurationDigest);
          assert.equal(bootstrap.environment.ORCHESTRA_INSTALLED_CLI_IDENTITY, environment.ORCHESTRA_INSTALLED_CLI_IDENTITY);
          assert.equal(bootstrap.environment.ORCHESTRA_ACP_STATE_DIR, join(cwd, "sessions"), "the replacement loads saved conversations outside the archived host");
          starts += 1;
          writeFileSync(descriptorPath, JSON.stringify(replacement));
          const child = new EventEmitter(); child.unref = () => undefined; return child;
        },
        async fetchImpl(url, options) {
          const body = JSON.parse(options.body);
          if (url.pathname.endsWith("/attach")) {
            assert.equal(body.configurationDigest, starts === 0 ? retained.configurationDigest : configurationDigest);
            return Response.json({ lease: starts === 0 ? "retained" : "replacement",
              status: { state: starts === 0 ? state : "ready", sequence: 0 } });
          }
          commands.push(body.method);
          if (body.method === "shutdown") {
            if (starts === 0) oldShutdowns += 1;
            await writeFile(descriptorPath, JSON.stringify({ ...(starts === 0 ? retained : replacement), stopped: true }));
          }
          return Response.json({ result: {} });
        },
      });
      const idle = ["ready", "finished", "failed"].includes(state);
      if (upgrade === "authorityChanged" || (upgrade === "stopUnconfirmed" && idle) || (upgrade === "unchanged" && state === "failed")) {
        await assert.rejects(operation, error => (error.reasonCode ?? error.message) ===
          (upgrade === "authorityChanged" ? "ACP_RUNTIME_EXECUTION_BINDING_CHANGED"
            : upgrade === "stopUnconfirmed" ? "native-stop-not-proven" : "ACP_RUNTIME_HOST_FAILED"));
        assert.equal(starts, 0, "an authority conflict or missing stop proof cannot launch another runtime");
        assert.deepEqual((await readdir(cwd)).filter(name => name.startsWith("runtime-service-archive-")), []);
        assert.equal(await readFile(savedConversation, "utf8"), "retained provider conversation");
        return;
      }
      const client = await operation;
      const replaceable = idle && upgrade !== "unchanged";
      assert.equal(starts, replaceable ? 1 : 0, `${agent}/${upgrade}/${state}: upgrade only when no turn is active`);
      assert.equal(quiesced, replaceable ? 1 : 0, `${agent}/${upgrade}/${state}: native proof required`);
      assert.equal(oldShutdowns, replaceable ? 1 : 0, `${agent}/${upgrade}/${state}: active hosts are never shut down`);
      assert.deepEqual(commands, replaceable ? ["shutdown"] : [], "updating a runtime never dispatches or replays model work");
      assert.deepEqual(warnings, replaceable ? [["ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: 1 }]] : []);
      const observed = JSON.parse(await readFile(descriptorPath, "utf8"));
      assert.equal(observed.installedRuntimeDigest, replaceable ? installedRuntimeDigest : priorInstalledRuntimeDigest,
        "an active old installation is never relabelled as the latest");
      assert.equal(await readFile(join(cwd, "completed-work.md"), "utf8"), "keep this work");
      assert.equal(await readFile(savedConversation, "utf8"), "retained provider conversation");
      await client.close();
      const archives = (await readdir(cwd)).filter(name => name.startsWith("runtime-service-archive-"));
      assert.equal(archives.length, replaceable ? 1 : 0);
      if (replaceable) {
        assert.equal(JSON.parse(await readFile(join(cwd, archives[0], "connection.json"), "utf8")).instanceId, uuid);
        assert.ok((await readdir(join(cwd, archives[0]))).includes(`operation-${uuid}.json`), "uncertain effect receipts are archived, never replayed");
      }
    });
    await fixture(async root => {
      const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
      const identity = { agent: "claude", executable: join(cwd, "claude.exe"), version: "2.1.292", arguments: [] };
      let starts = 0;
      for (const encoded of ["not-json", "null", " ".repeat(16_385), JSON.stringify({ ...identity, agent: "codex" }),
        JSON.stringify({ ...identity, executable: "relative-cli" }), JSON.stringify({ ...identity, version: "" }),
        JSON.stringify({ ...identity, arguments: ["bad\0arg"] }), JSON.stringify({ ...identity, fingerprint: "not-a-digest" }),
        JSON.stringify({ ...identity, configHome: join(cwd, "unadmitted-other-cli-home") }), JSON.stringify({ ...identity, unadmitted: true })]) {
        await assert.rejects(ReconnectableAcpRuntimeHostClient.connect({ executable: process.execPath,
          runtimeEntry: join(cwd, "index.js"), agent: "claude", stateDir: cwd, cwd, workspaceAccess: "readOnly", binding, serviceDirectory,
          environment: { ORCHESTRA_INSTALLED_CLI_IDENTITY: encoded }, spawnProcess() { starts++; throw new Error("must not start"); } }),
        { reasonCode: "ACP_INSTALLED_RUNTIME_IDENTITY_INVALID" });
      }
      assert.equal(starts, 0, "invalid installed metadata cannot dispatch a runtime");
    });
  });
  for (const race of ["closed", "socket", "reset", "partial", "noProof", "otherPid", "otherHost", "otherBinding"]) {
    await assertContractCase("FR-RUNTIME-009: attach requires the retiring host's exact stop proof - " + race, async () => fixture(async root => {
      const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
      await mkdir(serviceDirectory);
      const descriptorPath = join(serviceDirectory, "connection.json");
      const executionConfigurationDigest = createHash("sha256")
        .update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex");
      const runtimeReleaseDigest = "a".repeat(64);
      const configurationDigest = createHash("sha256")
        .update(JSON.stringify({ executionConfigurationDigest, runtimeReleaseDigest })).digest("hex");
      const retained = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
        configurationDigest: executionConfigurationDigest, binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 123 };
      const replacement = { ...retained, instanceId: "00000000-0000-4000-8000-000000000002",
        executionConfigurationDigest, configurationDigest, runtimeReleaseDigest, pid: 456 };
      await writeFile(descriptorPath, JSON.stringify(retained));
      const warnings = [];
      if (race === "socket") await writeFile(join(serviceDirectory, `operation-${uuid}.json`),
        JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "sent" }));
      const mismatch = race.startsWith("other");
      const after = mismatch || race === "reset" ? 1 : 70;
      let starts = 0, quiesced = 0, retirementPolls = 0;
      const nativeSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay !== 100) return nativeSetTimeout(callback, delay, ...args);
        return queueMicrotask(async () => {
          retirementPolls += 1;
          if (retirementPolls === after && race !== "noProof") await writeFile(descriptorPath, JSON.stringify({ ...retained,
            ...(race === "otherPid" ? { pid: replacement.pid } : {}),
            ...(race === "otherHost" ? { instanceId: replacement.instanceId } : {}),
            ...(race === "otherBinding" ? { binding: { ...binding, attemptId: "successor" } } : {}),
            stopped: true }));
          callback(...args);
        });
      };
      let client;
      try {
        const connect = ReconnectableAcpRuntimeHostClient.connect({
          executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent: "codex",
          stateDir: cwd, cwd, environment: {}, workspaceAccess: "readOnly", binding, serviceDirectory,
          runtimeReleaseDigest,
          async quiesceBeforeRestart() { quiesced += 1; },
          onRecoveryWarning: (code, counters) => warnings.push([code, counters]),
          spawnProcess(_executable, args) {
            assert.equal(JSON.parse(readFileSync(args[1], "utf8")).launcherPid, process.pid);
            starts += 1;
            writeFileSync(descriptorPath, JSON.stringify(replacement));
            const child = new EventEmitter(); child.unref = () => undefined; return child;
          },
          async fetchImpl(url, options) {
            if (url.pathname.endsWith("/status")) {
              assert.equal(options.headers.Authorization, "Bearer " + retained.token);
              if (race === "reset") throw new Error("listener already closed");
              return Response.json({ schemaVersion: retained.schemaVersion, binding, retiring: race !== "noProof" });
            }
            if (url.pathname.endsWith("/attach") && starts === 0) {
              if (race === "partial") return brokenEventResponse(["{"]);
              if (!["closed", "otherHost"].includes(race)) throw new TypeError("socket closed", {
                cause: { code: race === "reset" ? "ECONNRESET" : "UND_ERR_SOCKET" },
              });
              return Response.json({ error: { code: "ACP_RUNTIME_HOST_CLOSED" } }, { status: 409 });
            }
            if (url.pathname.endsWith("/attach")) return Response.json({ lease: "replacement", status: { state: "ready", sequence: 0 } });
            await writeFile(descriptorPath, JSON.stringify({ ...replacement, stopped: true }));
            return Response.json({ result: {} });
          },
        });
        if (mismatch || race === "noProof") {
          await assert.rejects(connect, error => error.reasonCode === (mismatch
            ? "ACP_RUNTIME_EXECUTION_BINDING_CHANGED" : "ACP_RUNTIME_RECONNECT_UNAVAILABLE"));
          assert.equal(starts, 0);
          assert.equal(quiesced, 0);
          assert.ok(retirementPolls <= 2, "a dropped connection alone must not spend the full stop allowance");
          return;
        }
        client = await connect;
        assert.deepEqual(warnings, race === "socket" ? [["ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: 1 }]] : []);
        assert.equal(starts, 1);
        assert.equal(quiesced, 1);
        assert.equal(retirementPolls, after, "startup retirement may finish after the former six-second attach wait");
      } finally { globalThis.setTimeout = nativeSetTimeout; }
      await client.close();
    }));
  }
  await assertContractCase("P10PROCESSLIFETIME-01/NFR-REL-001: failed connections still close their own runtime and cannot stop a newer controller", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-runtime-close-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const outcome of ["stopped", "delayedStop", "fenced", "unreachable", "replaced", "changedAttempt", "unconfirmed", "configuredStop", "alreadyStopped", "lostStopReply", "stoppedSuccessor", "stoppedConfiguration", "stoppedPid"]) {
      const cwd = await realpath(root);
      const serviceDirectory = join(cwd, outcome, "runtime-service");
      await mkdir(serviceDirectory, { recursive: true });
      const descriptorPath = join(serviceDirectory, "connection.json");
      const descriptor = {
        schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
        configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
        binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 1,
      };
      await writeFile(descriptorPath, JSON.stringify(descriptor));
      let shutdowns = 0;
      const client = await ReconnectableAcpRuntimeHostClient.connect({
        executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent: "codex",
        stateDir: cwd, cwd, environment: outcome === "configuredStop"
          ? { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ runtimeStopMs: 6_000 }) } : {},
        workspaceAccess: "readOnly", binding, serviceDirectory,
        /** Simulate runtime attachment and shutdown responses, including the selected transport or fencing failure. */
        async fetchImpl(url, options) {
          if (url.pathname.endsWith("/attach")) return Response.json({ lease: "current-lease", status: { state: "ready", sequence: 0 } });
          if (url.pathname.endsWith("/events")) throw new Error("fixture broken event stream");
          if (url.pathname.endsWith("/status")) return eventStatus("failed", 0, { reasonCode: "ACP_RUNTIME_HOST_FAILED" });
          const body = JSON.parse(options.body);
          if (body.method === "shutdown") {
            shutdowns += 1;
            assert.equal(options.headers["X-Orchestra-Runtime-Lease"], "current-lease");
            if (outcome === "fenced") return Response.json({ error: { code: "ACP_RUNTIME_CONTROLLER_FENCED" } }, { status: 409 });
            if (outcome === "unreachable") throw new Error("fixture unreachable runtime");
            if (!["unconfirmed", "configuredStop", "delayedStop"].includes(outcome)) await writeFile(descriptorPath, JSON.stringify({ ...descriptor,
              ...(outcome === "changedAttempt" ? { binding: { ...binding, attemptId: "other-attempt" } } : {}),
              ...(outcome === "replaced" ? { instanceId: "replacement-instance" } : {}), stopped: true }));
            if (outcome === "lostStopReply") throw new Error("fixture shutdown reply lost after durable stop");
          }
          return Response.json({ result: {} });
        },
      });
      await client.request("turn.attach", {});
      const events = client.events();
      const nativeSetTimeout = globalThis.setTimeout;
      let stopPolls = 0;
      // Advance observation/descriptor polling only, with no real sleeps or changed deadlines.
      globalThis.setTimeout = (callback, delay, ...args) => {
        if (delay === 100) return queueMicrotask(() => callback(...args));
        if (["unconfirmed", "configuredStop", "delayedStop"].includes(outcome) && delay === 50) {
          return queueMicrotask(async () => {
            stopPolls += 1;
            if (outcome === "delayedStop" && stopPolls === 110) {
              await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
            }
            callback(...args);
          });
        }
        return nativeSetTimeout(callback, delay, ...args);
      };
      try {
        assert.equal((await events.next()).value.reasonCode, "ACP_RUNTIME_HOST_FAILED", "host proof, not dropped sockets, establishes this cleanup fixture's failure");
        const prestopped = ["alreadyStopped", "stoppedSuccessor", "stoppedConfiguration", "stoppedPid"].includes(outcome);
        if (prestopped) {
          await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true,
            ...(outcome === "stoppedSuccessor" ? { instanceId: "successor" } : {}),
            ...(outcome === "stoppedConfiguration" ? { configurationDigest: "0".repeat(64) } : {}),
            ...(outcome === "stoppedPid" ? { pid: 2 } : {}) }));
          if (outcome === "alreadyStopped") {
            assert.deepEqual(await client.request("session.close", { sessionKey: "old-session" }), {}, "exact native stop settles session close despite a latched transport failure");
            await assert.rejects(client.request("turn.start", {}), { reasonCode: "ACP_RUNTIME_HOST_FAILED" }, "stop proof never admits another execution");
          } else await assert.rejects(client.request("session.close", { sessionKey: "old-session" }), { reasonCode: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED" });
        }
        const closing = client.close();
        assert.equal(client.close(), closing, "concurrent cleanup shares one shutdown");
        const expected = { unreachable: "ACP_RUNTIME_RECONNECT_UNAVAILABLE", replaced: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED",
          changedAttempt: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED", unconfirmed: "ACP_PROCESS_STOP_UNCONFIRMED", configuredStop: "ACP_PROCESS_STOP_UNCONFIRMED",
          stoppedSuccessor: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED", stoppedConfiguration: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED",
          stoppedPid: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED" }[outcome];
        if (expected) await assert.rejects(closing, { reasonCode: expected });
        else await closing;
        if (["stopped", "delayedStop", "alreadyStopped", "lostStopReply"].includes(outcome)) assert.equal(await client.stopFailedRuntime(), true);
        else await assert.rejects(client.stopFailedRuntime(), { reasonCode: expected ?? "ACP_RUNTIME_CONTROLLER_FENCED" });
        if (["unconfirmed", "configuredStop"].includes(outcome)) {
          assert.equal(stopPolls, outcome === "configuredStop" ? 120 : 600,
            "stop confirmation uses the configured wait, then retains the fence");
          await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
          assert.equal(await client.stopFailedRuntime(), true, "explicit Stop can consume late positive proof without replaying shutdown");
        }
        if (outcome === "delayedStop") assert.equal(stopPolls, 110, "late stop proof beyond the old five-second wait releases the exact runtime");
      } finally {
        globalThis.setTimeout = nativeSetTimeout;
      }
      assert.equal(shutdowns, ["alreadyStopped", "stoppedSuccessor", "stoppedConfiguration", "stoppedPid"].includes(outcome) ? 0 : 1, "only exact positive stop proof permits cleanup without shutdown");
      assert.equal(JSON.parse(await readFile(descriptorPath, "utf8")).stopped, ["fenced", "unreachable"].includes(outcome) ? undefined : true);
      await events.return();
    }
  });

  await assertContractCase("P10FAILEDHOSTSTOP-01/FR-RUNTIME-008: Stop confirms host failure before retiring an adapter whose SSE failure has not arrived", async () => fixture(async root => {
    for (const outcome of ["failed", "healthy", "changedBinding"]) {
      const cwd = await realpath(root), serviceDirectory = join(cwd, outcome, "runtime-service");
      await mkdir(serviceDirectory, { recursive: true });
      const descriptorPath = join(serviceDirectory, "connection.json");
      const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
        configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
        binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 1 };
      await writeFile(descriptorPath, JSON.stringify(descriptor));
      const calls = [];
      const client = await ReconnectableAcpRuntimeHostClient.connect({ executable: process.execPath,
        runtimeEntry: join(cwd, "index.js"), agent: "codex", stateDir: cwd, cwd, environment: {},
        workspaceAccess: "readOnly", binding, serviceDirectory,
        async fetchImpl(url, options) {
          if (url.pathname.endsWith("/attach")) return Response.json({ lease: "stop-lease", status: { state: "ready", sequence: 0 } });
          assert.equal(options.headers["X-Orchestra-Runtime-Lease"], "stop-lease");
          if (url.pathname.endsWith("/status")) {
            calls.push("status");
            return Response.json({ schemaVersion: descriptor.schemaVersion,
              binding: outcome === "changedBinding" ? { ...binding, attemptId: "other-attempt" } : binding,
              state: outcome === "healthy" ? "working" : "failed", reasonCode: "COMPACTION_TIMEOUT" });
          }
          const body = JSON.parse(options.body);
          calls.push(body.method);
          assert.equal(body.method, "shutdown");
          await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
          return Response.json({ result: { closing: true } });
        } });
      if (outcome === "changedBinding") await assert.rejects(client.stopFailedRuntime(), { reasonCode: "ACP_RUNTIME_EXECUTION_BINDING_CHANGED" });
      else assert.equal(await client.stopFailedRuntime(), outcome === "failed");
      assert.equal(client.terminalFailure?.reasonCode, outcome === "failed" ? "COMPACTION_TIMEOUT" : undefined);
      assert.deepEqual(calls, outcome === "failed" ? ["status", "shutdown"] : ["status"], "only confirmed host failure permits shutdown fallback");
      // Fixture cleanup is distinct from the Stop result under test.
      await client.close();
    }
  }));

  await assertContractCase("FR-RUNTIME-008/009: reconnecting a shell timeout releases controller custody without replaying work", async () => fixture(async root => {
    const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
    await mkdir(serviceDirectory);
    const descriptorPath = join(serviceDirectory, "connection.json");
    const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
      configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
      binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 1 };
    await writeFile(descriptorPath, JSON.stringify(descriptor));
    const receiptPath = join(serviceDirectory, `operation-${uuid}.json`);
    const receipt = JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching" });
    await writeFile(receiptPath, receipt);
    const calls = [];
    await assert.rejects(ReconnectableAcpRuntimeHostClient.connect({
      executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent: "codex",
      stateDir: cwd, cwd, environment: {}, workspaceAccess: "readOnly", binding, serviceDirectory,
      spawnProcess() { throw new Error("timeout recovery must not start another runtime"); },
      async fetchImpl(url, options) {
        if (url.pathname.endsWith("/attach")) return Response.json({ lease: "timeout-controller",
          status: { state: "failed", sequence: 2, reasonCode: "SHELL_TOOL_TIMEOUT" } });
        const body = JSON.parse(options.body);
        calls.push(body.method);
        assert.equal(body.method, "shutdown", "the failed connection only releases its owned runtime");
        assert.equal(options.headers["X-Orchestra-Runtime-Lease"], "timeout-controller");
        await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
        return Response.json({ result: { closing: true } });
      },
    }), error => error.reasonCode === "SHELL_TOOL_TIMEOUT");
    assert.deepEqual(calls, ["shutdown"]);
    assert.equal(JSON.parse(await readFile(descriptorPath, "utf8")).stopped, true);
    assert.equal(await readFile(receiptPath, "utf8"), receipt, "a lost result's receipt survives native shutdown for the record");
    assert.equal(await reportRuntimeOperationReceipts(serviceDirectory), 1);
  }));

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: runtime custody fences controllers and restores the accepted turn without dispatch", () => {
    let time = Date.parse(NOW), id = 0;
    const state = new RuntimeServiceState({ binding, now: () => time, newId: () => `lease:${++id}` });
    const request = { binding, requestId: "turn:1", instruction: "exact Task", receipt: { correlationId: "correlation" } };
    const turn = { sessionKey: "session", requestId: request.requestId, text: request.instruction };
    const old = state.attach("controller:old");
    assert.equal(state.attach("controller:old").lease, old.lease);
    state.bindExecution(request);
    assert.equal(state.admitTurn(turn), true);
    assert.throws(() => state.attachTurn(turn), /OUTCOME_UNCERTAIN/);
    state.acceptTurn(turn);
    const observed = state.observe({ kind: "turn.event", sessionKey: "session", requestId: "turn:1", event: { type: "tool_call" } });
    assert.equal(observed.sequence, 1);
    time += 16_000;
    assert.equal(state.status().state, "waitingForController");
    const current = state.attach("controller:new");
    assert.equal(current.epoch, old.epoch + 1);
    assert.throws(() => state.requireController(old.lease), /CONTROLLER_FENCED/);
    assert.equal(state.status().state, "working");
    assert.deepEqual(state.restoreExecution(binding).request, request);
    assert.deepEqual(state.attachTurn(turn), { requestId: "turn:1", status: "accepted" });
    assert.equal(state.admitTurn(turn), false, "same request has no second dispatch");
    assert.throws(() => state.admitTurn({ ...turn, text: "changed" }), /TURN_CHANGED/);
    assert.throws(() => state.bindExecution({ ...request, instruction: "changed" }), /REQUEST_CHANGED/);
    assert.throws(() => state.restoreExecution({ ...binding, attemptId: "other" }), /NOT_FOUND/);
    assert.throws(() => state.restoreExecution(binding, "different-manager-message"), /ALREADY_ACTIVE/);
    const replay = state.events(0);
    replay[0].payload.kind = "tampered";
    assert.equal(state.events(0)[0].payload.kind, "turn.event");
    assert.throws(() => state.events(2), /CURSOR_INVALID/);
    assert.equal(state.nextEvent(1), undefined);
    const next = state.nextEvent(0);
    next.payload.kind = "tampered";
    assert.equal(state.nextEvent(0).payload.kind, "turn.event");
    for (const invalid of [-1, 0.5, NaN, 2]) assert.throws(() => state.nextEvent(invalid), /CURSOR_INVALID/);
    state.observe({ kind: "turn.result", sessionKey: "session", requestId: "turn:1", result: { status: "completed" } });
    state.acceptTurn(turn); // A result may precede the request acknowledgement.
    assert.equal(state.status().state, "finished");
    assert.equal(state.restoreExecution(binding, "different-manager-message"), undefined);
    assert.equal(state.restoreExecution(binding, "turn:1").request.requestId, "turn:1");
    const limited = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease", maxEventBytes: 8 });
    assert.throws(() => limited.observe({ kind: "turn.event" }), /REPLAY_LIMIT/);
    assert.equal(limited.status().state, "failed");
    assert.equal(limited.events(0).length, 0, "overflow never silently drops an acknowledged event");
  });

  await assertContractCase("FR-RUNTIME-008/009/NFR-REL-001: queued checkpoint inputs retain the running receipt through reconnect and settle exactly once", () => {
    let time = Date.parse(NOW), id = 0;
    const state = new RuntimeServiceState({ binding, now: () => time, newId: () => `lease:${++id}` });
    const request = { binding, requestId: "original", receipt: { correlationId: "journey" } };
    const original = { sessionKey: "session", requestId: request.requestId };
    const inputs = [1, 2].map(ordinal => ({ inputId: `checkpoint-${ordinal}`,
      receipt: { correlationId: "journey", receiptId: `receipt-${ordinal}` }, text: `checkpoint ${ordinal}` }));
    const tails = inputs.map(input => ({ sessionKey: "session", requestId: input.inputId }));
    const old = state.attach("controller:old");
    state.bindExecution(request);
    state.admitTurn(original); state.acceptTurn(original);
    for (let index = 0; index < inputs.length; index += 1) {
      state.bindInput(inputs[index]); state.admitTurn(tails[index]);
      assert.throws(() => state.attachTurn(tails[index]), /OUTCOME_UNCERTAIN/);
      state.observe({ kind: "turn.event", ...tails[index], event: { type: "status", tag: "turn_queued" } });
      state.acceptTurn(tails[index], { queued: true });
    }
    assert.equal(state.activeTurnKey(), "session\0original");
    assert.equal(state.isActiveTurn(tails[0]), false, "queued status cannot arm liveness or native tool deadlines");
    assert.equal(state.restoreExecution(binding).input, undefined);
    assert.deepEqual(state.restoreExecution(binding).pendingInputs, inputs);
    state.bindInput(inputs[0]);
    assert.equal(state.restoreExecution(binding).pendingInputs.length, 2, "input replay does not queue another prompt");
    assert.throws(() => state.bindInput({ ...inputs[0], text: "changed" }), /INPUT_CHANGED/);
    assert.throws(() => state.observe({ kind: "turn.event", ...tails[0], event: { type: "status", tag: "turn_started" } }), /CONCURRENT_TURN/);
    time += 16_000;
    const current = state.attach("controller:new");
    assert.equal(current.epoch, old.epoch + 1);
    assert.throws(() => state.requireController(old.lease), /CONTROLLER_FENCED/);
    for (const tail of tails) {
      assert.deepEqual(state.attachTurn(tail), { requestId: tail.requestId, status: "accepted", queued: true });
      assert.equal(state.admitTurn(tail), false, "reconnection attaches the live queue without resubmission");
    }
    const copy = state.restoreExecution(binding); copy.pendingInputs[0].text = "tampered";
    assert.equal(state.restoreExecution(binding).pendingInputs[0].text, inputs[0].text);
    state.observe({ kind: "turn.result", ...original, result: { status: "completed" } });
    assert.equal(state.activeTurnKey(), undefined);
    assert.equal(state.restoreExecution(binding).finished, false, "a successful head cannot finish the execution before its queued tail");
    time += 16_000;
    assert.equal(state.canRetire(), false, "a queue between native prompts still owns retained work");
    for (let index = 0; index < tails.length; index += 1) {
      state.observe({ kind: "turn.event", ...tails[index], event: { type: "status", tag: "turn_started" } });
      state.acceptTurn(tails[index], { queued: true }); // A delayed accepted response cannot demote a started prompt.
      assert.equal(state.activeTurnKey(), `session\0${tails[index].requestId}`);
      assert.deepEqual(state.restoreExecution(binding).input, inputs[index]);
      assert.equal(state.providerConsumptionKey(), "original");
      state.observe({ kind: "turn.result", ...tails[index], result: { status: "completed" } });
      assert.equal(state.restoreExecution(binding).finished, index === tails.length - 1);
    }
    assert.deepEqual(state.restoreExecution(binding).pendingInputs, []);
    state.bindInput(inputs[0]);
    assert.equal(state.restoreExecution(binding).finished, true, "replaying a completed input cannot reopen it");
    assert.equal(state.canRetire(), true);

    for (const terminal of ["failure", "cancelled", "budget"]) {
      const failed = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease" });
      failed.bindExecution(request); failed.admitTurn(original); failed.acceptTurn(original);
      failed.bindInput(inputs[0]); failed.admitTurn(tails[0]); failed.acceptTurn(tails[0], { queued: true });
      if (terminal === "cancelled") {
        failed.beginCancellation("session");
        assert.equal(failed.isActiveTurn(original), true, "a cancellation request is not native settlement");
        assert.equal(failed.restoreExecution(binding).pendingInputs.length, 1);
      }
      if (terminal === "budget") failed.markProviderBudgetExhausted("session\0original");
      failed.observe(terminal === "failure" ? { kind: "turn.failure", ...original, code: "ACP_RUNTIME_FAILURE" } :
        { kind: "turn.result", ...original, result: { status: terminal === "budget" ? "completed" : "cancelled" } });
      if (terminal === "cancelled") failed.settleCancellation("session");
      assert.equal(failed.restoreExecution(binding).finished, true);
      assert.deepEqual(failed.restoreExecution(binding).pendingInputs, [], "failed or cancelled native prompts discard unstarted tails");
      assert.equal(failed.activeTurnKey(), undefined);
      failed.observe({ kind: "turn.event", ...tails[0], event: { type: "status", tag: "turn_started" } });
      assert.equal(failed.activeTurnKey(), undefined, "late queued starts cannot revive failed execution");
    }
    const other = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease" });
    other.bindExecution(request); other.admitTurn(original); other.acceptTurn(original);
    other.beginCancellation("different-session"); other.settleCancellation("different-session");
    assert.equal(other.restoreExecution(binding).finished, false, "cancelling another session cannot settle this execution");
    assert.equal(other.activeTurnKey(), "session\0original");
    const early = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease" });
    early.bindExecution(request); early.admitTurn(original);
    early.observe({ kind: "turn.result", ...original, result: { status: "completed" } });
    assert.deepEqual(early.attachTurn(original), { requestId: "original", status: "accepted" },
      "an authenticated terminal receipt proves acceptance even before the host response");
    assert.throws(() => early.rejectTurn(original, "ACP_RUNTIME_CANCELLATION_PENDING"), /OUTCOME_UNCERTAIN/,
      "a negative response cannot undo observed native acceptance");
    for (const completedBeforeRefusal of [false, true]) {
      const refused = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease" });
      refused.bindExecution(request); refused.admitTurn(original); refused.acceptTurn(original);
      refused.bindInput(inputs[0]); refused.admitTurn(tails[0]);
      if (completedBeforeRefusal) refused.observe({ kind: "turn.result", ...original, result: { status: "completed" } });
      refused.rejectTurn(tails[0], "ACP_RUNTIME_CANCELLATION_PENDING");
      assert.deepEqual(refused.restoreExecution(binding).pendingInputs, []);
      assert.throws(() => refused.attachTurn(tails[0]), /CANCELLATION_PENDING/);
      assert.equal(refused.admitTurn(tails[0]), false, "a definite refusal cannot redispatch the same request");
      if (!completedBeforeRefusal) refused.observe({ kind: "turn.result", ...original, result: { status: "completed" } });
      assert.equal(refused.restoreExecution(binding).finished, true, "a rejected tail cannot keep completed work active forever");
      refused.bindExecution({ ...request, requestId: "next-execution" });
    }
    const uncertain = new RuntimeServiceState({ binding, now: () => time, newId: () => "lease" });
    uncertain.bindExecution(request); uncertain.admitTurn(original); uncertain.acceptTurn(original);
    uncertain.bindInput(inputs[0]); uncertain.admitTurn(tails[0]);
    uncertain.observe({ kind: "turn.result", ...original, result: { status: "completed" } });
    assert.equal(uncertain.restoreExecution(binding).pendingInputs.length, 1,
      "transport uncertainty retains the reserved input instead of granting replay");
    assert.throws(() => uncertain.attachTurn(tails[0]), /OUTCOME_UNCERTAIN/);
    assert.throws(() => uncertain.bindExecution({ ...request, requestId: "next-execution" }), /ALREADY_ACTIVE/);
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: slow event readers drain ordered replay and live events without disconnecting or buffering another copy", () => {
    const state = new RuntimeServiceState({ binding, now: () => Date.parse(NOW), newId: () => "lease" });
    /** Append one message event to the retained journal used by slow-reader tests. */
    const append = text => state.observe({ kind: "turn.event", sessionKey: "session", requestId: "turn", event: { type: "agent_message_chunk", text } });
    append("r".repeat(96 * 1024));
    /** Simulate an event-stream socket whose write return value controls backpressure. */
    class Reader extends EventEmitter {
      frames = [];
      destroyed = false;
      writableEnded = false;

      /** Select whether writes signal remaining capacity. */
      constructor(acceptMore) { super(); this.acceptMore = acceptMore; }

      /** Capture the frame and return the simulated socket capacity. */
      write(frame) { this.frames.push(frame); return this.acceptMore; }
    }
    const slow = new Reader(false), fast = new Reader(true);
    const slowWriter = new RuntimeEventStream(slow, state, 0);
    const fastWriter = new RuntimeEventStream(fast, state, 0);
    slowWriter.flush(); fastWriter.flush();
    for (let index = 0; index < 8; index += 1) {
      append(`live:${index}`);
      slowWriter.flush(); slowWriter.heartbeat(); slowWriter.permissionPending(); fastWriter.flush();
    }
    assert.equal(slow.destroyed, false);
    assert.equal(slow.frames.length, 1, "only the accepted socket frame is buffered; subsequent events stay in the bounded journal");
    assert.equal(fast.frames.length, 9, "a slow reader does not stall other readers");
    for (let index = 0; index < 8; index += 1) slow.emit("drain");
    assert.deepEqual(slow.frames, fast.frames, "drain preserves every event once, including replay before live events");
    assert.deepEqual(slow.frames.map(frame => Number(frame.match(/^id: (\d+)/u)[1])), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    fastWriter.permissionPending();
    assert.equal(fast.frames.at(-1), ": permission-pending\n\n");
    assert.equal(fastWriter.cursor, 9, "the permission hint is private and never advances replay");
    slow.emit("drain");
    slowWriter.heartbeat();
    assert.equal(slow.frames.at(-1), ": heartbeat\n\n");
    append("after-heartbeat"); slowWriter.flush(); slowWriter.heartbeat();
    assert.equal(slow.frames.length, 10, "a buffered heartbeat also waits for drain");
    slow.emit("drain");
    assert.match(slow.frames.at(-1), /^id: 10\n/u);
    slow.destroyed = true; slow.emit("close");
    append("after-close"); slow.emit("drain"); slowWriter.flush(); slowWriter.heartbeat();
    assert.equal(slow.frames.length, 11, "closed readers never receive further journal events");
    assert.equal(slow.listenerCount("drain"), 0);
    assert.throws(() => new RuntimeEventStream(new Reader(true), state, 999), /CURSOR_INVALID/);
    const timeoutState = new RuntimeServiceState({ binding, now: () => Date.parse(NOW), newId: () => "lease" });
    timeoutState.observe({ kind: "turn.event", sessionKey: "s", requestId: "t", event: { type: "status", tag: "working" } });
    const blocked = new Reader(false);
    blocked.end = () => { blocked.writableEnded = true; };
    const timeoutWriter = new RuntimeEventStream(blocked, timeoutState, 0);
    timeoutWriter.flush();
    timeoutState.observe({ kind: "turn.failure", sessionKey: "s", requestId: "t", code: "SHELL_TOOL_TIMEOUT", retryable: false });
    timeoutWriter.fail("ACP_RUNTIME_HOST_EXITED", true);
    assert.equal(blocked.frames.length, 1, "adapter exit cannot bypass a backpressured terminal journal");
    assert.equal(blocked.writableEnded, false);
    blocked.emit("drain");
    assert.match(blocked.frames.at(-1), /SHELL_TOOL_TIMEOUT/);
    assert.ok(blocked.frames.every(frame => !frame.includes("event: failure") && !frame.includes("HOST_EXITED")));
    assert.equal(timeoutWriter.cursor, 2);
    blocked.emit("drain");
    assert.equal(blocked.frames.length, 2, "terminal timeout is delivered once");
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: failure identity and budget survive restart with the retained workspace", () => fixture(async root => {
    const record = packet(root);
    record.phase = "failed";
    record.failure = { version: 1, cause: "AGENT_BRIDGE_UPDATE_MISSING", stage: "reporting", effect: "completed", recovery: "none",
      identity: { taskId: record.workItemId, attemptId: record.assignment.attemptId, sessionId: "original-session" },
      budget: { owner: "reporting", attemptsUsed: 2, maximumAttempts: 2 } };
    const storage = join(root, "task-recovery");
    await new LocalTaskRuntimeRecoveryStore(storage, "project").write(record);
    const restarted = new LocalTaskRuntimeRecoveryStore(storage, "project");
    const retained = await restarted.read(record.workItemId);
    assert.deepEqual(retained.failure, record.failure);
    assert.deepEqual(retained.workspace, record.workspace);
    assert.deepEqual(retained.prepared, record.prepared);
    await assert.rejects(restarted.write({ ...record, failure: { ...record.failure, identity: { ...record.failure.identity, attemptId: "other" } } }), /FAILURE_BINDING_INVALID/);
    assert.deepEqual((await restarted.read(record.workItemId)).failure, record.failure);
  }));

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: private recovery custody survives restart and retains predecessor packets", () => fixture(async root => {
    const record = packet(root);
    record.assignment.fence = 11;
    record.providerConversation = { attemptId: "original-attempt", workReceiptId: "original-receipt", profileDigest: `sha256:${"a".repeat(64)}` };
    const fake = new FakeTaskRuntimeRecoveryStore();
    const storage = join(root, "task-recovery");
    const stores = [fake, new LocalTaskRuntimeRecoveryStore(storage, "project")];
    for (const store of stores) {
      assert.equal(await store.read("missing"), undefined);
      await store.write(record);
      const read = await store.read("task");
      assert.deepEqual(read.providerConversation, record.providerConversation);
      read.prepared.prompt = "mutated caller";
      assert.equal((await store.read("task")).prepared.prompt, "preserve exact instructions");
      await store.write({ ...record, phase: "waiting" });
      assert.equal((await store.read("task")).phase, "waiting");
    }
    fake.failNextWrite = true;
    await assert.rejects(fake.write({ ...record, phase: "terminal" }), /STORE_UNAVAILABLE/);
    assert.equal((await fake.read("task")).phase, "waiting");
    const restarted = new LocalTaskRuntimeRecoveryStore(storage, "project");
    assert.equal((await restarted.read("task")).phase, "waiting");
    assert.deepEqual((await restarted.read("task")).providerConversation, record.providerConversation);
    const directory = join(storage, hash("task"));
    const original = JSON.parse(await readFile(join(directory, `${hash("attempt")}-${hash("turn:1")}.json`), "utf8"));
    assert.equal(original.phase, "executing");
    // An explicit fresh allocation must advance even when the previous lease cannot be restored.
    const pool = new LocalCodingAgentWorkspacePool({ executionRoot: join(root, "attempts"),
      recoveryStore: restarted, now: () => NOW });
    const allocation = { projectId: "project", workItemId: "task", workKind: "implementation",
      agentId: "agent", displayName: "Consultant", assignedRole: "Software Engineer",
      responsibility: "consultant", lineageId: "lineage", executorId: "executor", action: "work" };
    const { assignment, ...workspace } = await pool.allocate(allocation);
    assert.ok(assignment.fence > record.assignment.fence, "restart must not reuse an older Task fence");
    await restarted.write({ ...record, assignment, workspace,
      input: { ...record.input, assignment },
      prepared: { ...record.prepared, clientTurnId: assignment.attemptId } });
    await assert.rejects(restarted.write({ ...record, phase: "waiting" }), /PREDECESSOR_FENCED/);
    assert.equal((await restarted.read("task")).assignment.attemptId, assignment.attemptId);
    const parallel = await Promise.all(["parallel-a", "parallel-b"].map(workItemId => pool.allocate({ ...allocation, workItemId })));
    assert.notEqual(parallel[0].assignment.fence, parallel[1].assignment.fence);
    for (const lease of parallel) assert.equal(lease.leaseId, `workspace-lease:${lease.assignment.attemptId}:${lease.assignment.fence}`);
    await assert.rejects(restarted.write({ ...record, projectId: "other" }), /PACKET_INVALID/);
    await rm(join(directory, "current.json"));
    const reconstructed = await restarted.read("task");
    assert.equal(reconstructed.assignment.attemptId, assignment.attemptId);
    assert.equal(reconstructed.phase, "executing", "missing pointer never implies the old writer did not run");
    const ambiguous = { ...reconstructed, prepared: { ...reconstructed.prepared, clientTurnId: "same-time-turn" } };
    const ambiguousPath = join(directory, `${hash(ambiguous.assignment.attemptId)}-${hash(ambiguous.prepared.clientTurnId)}.json`);
    await writeFile(ambiguousPath, JSON.stringify(ambiguous));
    await assert.rejects(restarted.read("task"), /ORDER_UNAVAILABLE/, "uncertain turn order never replays an arbitrary prompt");
    await rm(ambiguousPath);
    await writeFile(join(directory, "current.json"), "{}");
    await assert.rejects(restarted.read("task"), /PACKET_INVALID/);
    await assert.rejects(restarted.write({ ...record, prepared: { ...record.prepared, prompt: "x".repeat(2 * 1024 * 1024) } }), /TOO_LARGE/);
  }));

  await assertContractCase("P10REPORTLINKS-01/FR-RUNTIME-008/NFR-SEC-001: a cold exact-attempt lookup reads immutable history without current-pointer recovery or unrelated packet reads", () => fixture(async root => {
    const record = { ...packet(root), phase: "prepared" }, storage = join(root, "task-recovery");
    const store = new LocalTaskRuntimeRecoveryStore(storage, record.projectId);
    assert.equal(await store.readByAttempt(record.assignment.attemptId), undefined);
    await store.write(record);
    const directory = join(storage, hash(record.workItemId)), current = join(directory, "current.json");
    const newer = { ...record, updatedAt: "2026-09-11T12:00:01.000Z", prepared: { ...record.prepared, clientTurnId: "turn:2" } };
    const newerPath = join(directory, `${hash(record.assignment.attemptId)}-${hash(newer.prepared.clientTurnId)}.json`);
    await writeFile(newerPath, JSON.stringify(newer));
    const unrelated = join(directory, `${hash("unrelated-attempt")}-${hash("unrelated-turn")}.json`);
    await writeFile(unrelated, "x".repeat(2 * 1024 * 1024 + 1));
    const unrelatedDirectory = join(storage, hash("unrelated-task")); await mkdir(unrelatedDirectory);
    await writeFile(join(unrelatedDirectory, `${hash("unrelated-attempt")}-${hash("turn:1")}.json`), "{not a packet");
    const opened = [];
    const guardedOpen = async (path, ...args) => { opened.push(path); assert.notEqual(path, unrelated); return open(path, ...args); };
    const cold = new LocalTaskRuntimeRecoveryStore(storage, record.projectId, undefined, guardedOpen);
    await writeFile(current, "{corrupt current pointer must stay unread}");
    assert.deepEqual(await cold.readByAttempt(record.assignment.attemptId), newer);
    assert.equal(await readFile(current, "utf8"), "{corrupt current pointer must stay unread}");
    assert.equal(opened.length, 2, "only the exact attempt's immutable turns are opened");
    assert.equal(opened.includes(current), false);
    await rm(current);
    assert.deepEqual(await new LocalTaskRuntimeRecoveryStore(storage, record.projectId).readByAttempt(record.assignment.attemptId), newer);
    await assert.rejects(readFile(current), { code: "ENOENT" }, "history inspection never recreates current custody");
    assert.equal(await cold.readByAttempt("missing-attempt"), undefined);
    const sameTime = { ...newer, prepared: { ...newer.prepared, clientTurnId: "turn:z" } };
    const sameTimePath = join(directory, `${hash(record.assignment.attemptId)}-${hash(sameTime.prepared.clientTurnId)}.json`);
    await writeFile(sameTimePath, JSON.stringify(sameTime));
    assert.deepEqual(await cold.readByAttempt(record.assignment.attemptId), sameTime, "equal clocks use a deterministic turn selector for the same read root");
    const changedFence = { ...sameTime, updatedAt: "2026-09-11T11:00:00.000Z", assignment: { ...sameTime.assignment, fence: 2 },
      input: { ...sameTime.input, assignment: { ...sameTime.input.assignment, fence: 2 } },
      prepared: { ...sameTime.prepared, clientTurnId: "turn:zz" } };
    await writeFile(join(directory, `${hash(record.assignment.attemptId)}-${hash(changedFence.prepared.clientTurnId)}.json`), JSON.stringify(changedFence));
    assert.deepEqual(await cold.readByAttempt(record.assignment.attemptId), changedFence, "read custody ignores an older clock and a changed execution fence at the identical root");
    await assert.rejects(readFile(current), { code: "ENOENT" });
  }));

  await assertContractCase("P10REPORTLINKS-01/FR-RUNTIME-008/NFR-SEC-001: historical attempt lookup rejects misbound packets and conflicting read roots without following links", () => fixture(async root => {
    for (const kind of ["project", "task-directory", "attempt", "turn-filename", "duplicate-task", "duplicate-root", "packet-link", "task-link"]) {
      const caseRoot = join(root, kind), storage = join(caseRoot, "task-recovery"), record = packet(caseRoot);
      const directory = join(storage, hash(record.workItemId)); await mkdir(directory, { recursive: true });
      const name = `${hash(record.assignment.attemptId)}-${hash(record.prepared.clientTurnId)}.json`;
      const target = join(directory, name), original = JSON.stringify(record);
      await writeFile(target, original);
      if (kind === "project") await writeFile(target, JSON.stringify({ ...record, projectId: "foreign-project" }));
      if (kind === "task-directory") {
        const wrong = join(storage, hash("other-task")); await mkdir(wrong); await rm(target); await writeFile(join(wrong, name), original);
      }
      if (kind === "attempt") await writeFile(target, JSON.stringify({ ...record, assignment: { ...record.assignment, attemptId: "foreign-attempt" } }));
      if (kind === "turn-filename") await writeFile(target, JSON.stringify({ ...record, prepared: { ...record.prepared, clientTurnId: "foreign-turn" } }));
      if (kind === "duplicate-task") {
        const other = { ...record, workItemId: "other-task", input: { ...record.input, workItemId: "other-task" },
          prepared: { ...record.prepared, task: { ...record.prepared.task, workItemId: "other-task" } } };
        const otherDirectory = join(storage, hash(other.workItemId)); await mkdir(otherDirectory); await writeFile(join(otherDirectory, name), JSON.stringify(other));
      }
      if (kind === "duplicate-root") {
        const other = { ...record, workspace: { ...record.workspace, path: join(caseRoot, "other-workspace") },
          prepared: { ...record.prepared, clientTurnId: "other-root-turn" } };
        await writeFile(join(directory, `${hash(record.assignment.attemptId)}-${hash(other.prepared.clientTurnId)}.json`), JSON.stringify(other));
      }
      if (kind === "packet-link" || kind === "task-link") {
        const external = join(caseRoot, "external"); await mkdir(external);
        if (kind === "packet-link") { await rm(target); await symlink(external, target, "junction"); }
        else { await writeFile(join(external, name), original); await rm(directory, { recursive: true }); await symlink(external, directory, "junction"); }
      }
      const store = new LocalTaskRuntimeRecoveryStore(storage, record.projectId);
      if (kind === "task-link") assert.equal(await store.readByAttempt(record.assignment.attemptId), undefined, "linked Task directories are never descended");
      else await assert.rejects(store.readByAttempt(record.assignment.attemptId), kind.startsWith("duplicate") ? /TASK_RECOVERY_ORDER_UNAVAILABLE/ : /TASK_RECOVERY_PACKET_INVALID/);
      await assert.rejects(readFile(join(directory, "current.json")), { code: "ENOENT" });
    }
  }));

  await assertContractCase("P10UNSTARTEDRETRY-01/FR-RUNTIME-008/NFR-REL-001: only the current exact first-turn refusal proves an unstarted writer", () => fixture(async root => {
    const record = packet(root);
    record.prepared.clientTurnId = record.assignment.attemptId;
    const storage = join(root, "task-recovery"), store = new LocalTaskRuntimeRecoveryStore(storage, record.projectId);
    await store.write(record);
    const directory = join(storage, hash(record.workItemId));
    const checkpointPath = join(directory, `${hash(record.assignment.attemptId)}-${hash(record.prepared.clientTurnId)}.json`);
    const checkpoint = await readFile(checkpointPath);
    const refused = { ...record, phase: "failed", failure: { version: 1,
      cause: "PERSISTENT_BACKEND_NATIVE_CREDENTIAL_BROKER_UNAVAILABLE", stage: "admission", effect: "notStarted", recovery: "none",
      identity: { taskId: record.workItemId, attemptId: record.assignment.attemptId } } };
    await store.write(refused);
    const retained = await new LocalTaskRuntimeRecoveryStore(storage, record.projectId).read(record.workItemId);
    assert.equal(taskRuntimeLaunchNotStarted(retained, record.projectId, record.workItemId, record.assignment.attemptId), true);
    for (const coordinates of [["other-project", record.workItemId, record.assignment.attemptId],
      [record.projectId, "other-task", record.assignment.attemptId], [record.projectId, record.workItemId, "other-attempt"]]) {
      assert.equal(taskRuntimeLaunchNotStarted(retained, ...coordinates), false, "absence proof cannot cross a custody coordinate");
    }
    await assert.rejects(store.write({ ...refused, failure: { ...refused.failure,
      identity: { ...refused.failure.identity, taskId: "other-task" } } }), /FAILURE_BINDING_INVALID/);
    assert.deepEqual(await readFile(checkpointPath), checkpoint, "recording the refusal preserves immutable checkpoint bytes");
    await rm(join(directory, "current.json"));
    const reconstructed = await store.read(record.workItemId);
    assert.equal(reconstructed.phase, "executing");
    assert.equal(taskRuntimeLaunchNotStarted(reconstructed, record.projectId, record.workItemId, record.assignment.attemptId), false,
      "a prepared checkpoint may have executed after it was written");
    assert.deepEqual(await readFile(checkpointPath), checkpoint);
  }));

  await assertContractCase("FR-RUNTIME-008/NFR-SEC-001/ADR-388: stopped-tree proof is required before replacement; operation receipts only count unknown outcomes", () => fixture(async root => {
    const fake = new FakeAgentProcessOwnership();
    await assert.rejects(fake.quiesce("attempt"), /OWNERSHIP_UNAVAILABLE/);
    fake.set("attempt", "running");
    await assert.rejects(fake.quiesce("attempt"), /OWNER_STILL_RUNNING/);
    fake.set("attempt", "orphaned");
    await fake.quiesce("attempt");
    await fake.quiesce("attempt");
    assert.equal(fake.observations.get("attempt"), "stopped");
    await assert.rejects(fake.reconcileUnstarted("unstarted"), /OWNERSHIP_UNAVAILABLE/);
    fake.set("unstarted", "notStarted");
    await fake.reconcileUnstarted("unstarted");
    assert.deepEqual(fake.unstartedCalls, ["unstarted", "unstarted"]);
    assert.equal(fake.calls.filter(attemptId => attemptId === "unstarted").length, 1, "only scripted prehost absence skips stopped proof");
    const ownershipRoot = join(root, "ownership");
    const directory = join(ownershipRoot, hash("attempt"));
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${uuid}.json`), "native-owned-receipt");
    let nativeCalls = 0;
    let result = { code: 0, stdout: JSON.stringify({ schemaVersion: "orchestra.acp-process-observation.v1", state: "stopped" }) };
    const native = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot,

      /** Verify native ownership arguments and emit the selected process-observation response. */
      spawnProcess(_executable, args, options) {
        nativeCalls += 1;
        assert.equal(args[0], "--quiesce-acp-runtime");
        assert.equal(args[1], join(directory, `${uuid}.json`));
        assert.equal(options.windowsHide, true);
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;

        queueMicrotask(() => { child.stdout.end(result.stdout ?? ""); child.stderr.end(result.stderr ?? ""); child.emit("close", result.code); });
        return child;
      } });
    await native.quiesce("attempt");
    await native.reconcileUnstarted("attempt");
    assert.equal(nativeCalls, 2, "existing process receipts retain ordinary native proof even for an unstarted claim");
    result = { code: 1, stderr: "ACP_PROCESS_OWNER_STILL_RUNNING" };
    await assert.rejects(native.quiesce("attempt"), /OWNER_STILL_RUNNING/);
    await assert.rejects(native.reconcileUnstarted("attempt"), /OWNER_STILL_RUNNING/);
    result = { code: 0, stdout: '{"state":"stopped"}' };
    await assert.rejects(native.quiesce("attempt"), /STOP_UNCONFIRMED/);
    await assert.rejects(native.quiesce("missing"), /OWNERSHIP_UNAVAILABLE/);
    await native.reconcileUnstarted("missing");
    assert.equal(nativeCalls, 5, "ADR-388: proved absent custody needs no native call and no operation journals");
    const receipts = join(root, "runtime-service"); await mkdir(receipts);
    const path = join(receipts, `operation-${uuid}.json`);
    const unknown = lookup => reportRuntimeOperationReceipts(receipts, undefined, lookup);
    for (const state of ["observed", "notDispatched", "dispatching"]) {
      await writeFile(path, JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state }));
      assert.equal(await unknown(), state === "dispatching" ? 1 : 0, state);
    }
    // ADR-258/P10RESTARTRECOVERY-01: an accepted terminal report is a settled outcome.
    for (const kind of ["submission", "blocked"]) {
      await writeFile(path, JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "terminalAccepted",
        status: 202, kind, attemptId: "attempt" }));
      assert.equal(await unknown(), 0, kind);
    }
    // P10ACPDEEPREAD-01: an accepted exact replay is durable settlement proof for
    // the older lost acknowledgement. No receipt rewrite or deletion is required.
    const acceptedPath = join(receipts, "operation-00000000-0000-4000-8000-000000000002.json");
    const requestBytes = Buffer.from(JSON.stringify({ kind: "submission", summary: "private report", idempotencyKey: "same-key" }));
    const identity = terminalRequestIdentity("/agent/v1/updates", "POST", requestBytes, binding);
    const pending = { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...identity };
    const accepted = { ...pending, state: "terminalAccepted", status: 202 };
    const pendingBytes = JSON.stringify(pending), acceptedBytes = JSON.stringify(accepted);
    await writeFile(path, pendingBytes); await writeFile(acceptedPath, acceptedBytes);
    assert.equal(await unknown(), 0);
    assert.equal(await readFile(path, "utf8"), pendingBytes, "settlement never destroys original uncertainty evidence");
    assert.equal(await readFile(acceptedPath, "utf8"), acceptedBytes, "accepted proof survives a crash before any cleanup");
    // A delayed original dispatch write can land after the retry's accepted proof.
    // Settlement depends on exact proof, never filesystem enumeration/write order.
    await writeFile(path, JSON.stringify({ schemaVersion: pending.schemaVersion, state: "observed" }));
    await writeFile(acceptedPath, acceptedBytes); await writeFile(path, pendingBytes);
    assert.equal(await unknown(), 0);
    assert.equal(await readFile(path, "utf8"), pendingBytes, "late original dispatch remains intact after accepted proof");
    for (const mismatch of [{ requestDigest: "f".repeat(64) }, { requestIdentityHash: "f".repeat(64) },
      { attemptId: "foreign-attempt" }, { kind: "blocked" }, { requestDigest: "short" }, { requestIdentityHash: null },
      { state: "unknown" }]) {
      await writeFile(path, JSON.stringify({ ...pending, ...mismatch }));
      assert.equal(await unknown(), 1, "changed identity/payload/unknown state stays unknown");
    }
    for (const legacy of [{ schemaVersion: pending.schemaVersion, state: "dispatching" },
      { schemaVersion: pending.schemaVersion, state: "sent" }]) {
      await writeFile(path, JSON.stringify(legacy));
      assert.equal(await unknown(), 1, "a terminal replay cannot reclassify unrelated or legacy effects");
    }
    await writeFile(path, pendingBytes);
    // An invalid accepted record settles nothing; one that is not even an outcome counts as unknown itself.
    for (const [anchor, count] of [[{ ...accepted, status: 500 }, 2], [{ ...accepted, kind: "question" }, 2],
      [{ ...accepted, state: "observed" }, 1], [{ ...accepted, requestDigest: "bad" }, 1]]) {
      await writeFile(acceptedPath, JSON.stringify(anchor));
      assert.equal(await unknown(), count, "only a valid accepted terminal proof settles dispatch");
    }
    // Restore two settled receipts before the older malformed/size guards below.
    await writeFile(acceptedPath, acceptedBytes);
    for (const malformed of [{ status: 500, kind: "blocked", attemptId: "attempt" }, { status: 202, kind: "question", attemptId: "attempt" },
      { status: 202, kind: "submission" }]) {
      await writeFile(path, JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "terminalAccepted", ...malformed }));
      assert.equal(await unknown(), 1);
    }
    await writeFile(path, "x".repeat(4097));
    assert.equal(await unknown(), 1, "an oversized receipt is unknown, not a refusal");
  }));

  await assertContractCase("P10CORRECTIONRECOVERY-01/FR-RUNTIME-008/NFR-REL-001: exact durable submission proof settles unchanged lost acknowledgements", () => fixture(async root => {
    const directory = join(root, "runtime-service"); await mkdir(directory);
    const descriptorPath = join(directory, "connection.json");
    const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", binding };
    await writeFile(descriptorPath, JSON.stringify(descriptor));
    const requestBytes = Buffer.from(JSON.stringify({ kind: "submission", summary: "private committed report", idempotencyKey: "durable-key" }));
    const identity = terminalRequestIdentity("/agent/v1/updates", "POST", requestBytes, binding);
    const proof = { binding: structuredClone(binding), requestIdentityHash: identity.requestIdentityHash, requestDigest: identity.requestDigest };
    const pending = { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...identity };
    const pendingBytes = JSON.stringify(pending);
    const paths = [1, 2, 3].map(index => join(directory, `operation-00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`));
    for (const path of paths) await writeFile(path, pendingBytes);
    const unknown = lookup => reportRuntimeOperationReceipts(directory, undefined, lookup);
    assert.equal(await unknown(), 3);
    assert.equal(await unknown(async () => { throw new Error("lookup unavailable"); }), 3, "a failed proof lookup leaves receipts unknown, never refuses");
    let lookups = 0;
    assert.equal(await unknown(async actual => {
      lookups++; assert.deepEqual(actual, binding); return [proof];
    }), 0);
    assert.equal(lookups, 1);
    for (const path of paths) assert.equal(await readFile(path, "utf8"), pendingBytes);
    assert.equal((await readdir(directory)).filter(name => name.startsWith("operation-")).length, 3,
      "durable proof neither rewrites dispatching records nor manufactures an accepted HTTP receipt");
    for (const field of ["tenantId", "projectId", "taskId", "attemptId", "workReceiptId"]) {
      assert.equal(await unknown(async () => [{ ...proof, binding: { ...binding, [field]: "foreign" } }]), 3,
        `${field} cannot cross the descriptor's full binding`);
      await writeFile(descriptorPath, JSON.stringify({ ...descriptor, binding: { ...binding, [field]: "foreign" } }));
      assert.equal(await unknown(async () => [proof]), 3, "a changed descriptor cannot borrow the retained submission's proof");
      await writeFile(descriptorPath, JSON.stringify(descriptor));
    }
    for (const mismatch of [{ requestDigest: "f".repeat(64) }, { requestIdentityHash: "f".repeat(64) },
      { requestDigest: "short" }, { requestIdentityHash: null }]) {
      assert.equal(await unknown(async () => [{ ...proof, ...mismatch }]), 3, "only the exact durable request hashes settle a sent operation");
    }
    for (const value of [{ ...pending, requestDigest: "f".repeat(64) }, { ...pending, requestIdentityHash: "f".repeat(64) },
      { ...pending, attemptId: "foreign-attempt" }, { ...pending, kind: "blocked" }, { ...pending, kind: "question" },
      { ...pending, state: "unknown" }, { schemaVersion: pending.schemaVersion, state: "dispatching" },
      { schemaVersion: pending.schemaVersion, state: "sent" }]) {
      const bytes = JSON.stringify(value); await writeFile(paths[0], bytes);
      assert.equal(await unknown(async () => [proof]), 1, "submission evidence cannot settle unrelated, blocked, legacy or unknown operations");
      assert.equal(await readFile(paths[0], "utf8"), bytes, "reporting preserves the disputed receipt");
    }
    await writeFile(paths[0], pendingBytes);
    for (const invalid of [{ ...descriptor, schemaVersion: "unrecognized" },
      { ...descriptor, binding: { ...binding, extra: "unrecognized" } },
      { ...descriptor, binding: { ...binding, workReceiptId: "" } }]) {
      await writeFile(descriptorPath, JSON.stringify(invalid));
      assert.equal(await unknown(async () => [proof]), 3, "an unreadable descriptor supplies no proof binding");
    }
    await rm(descriptorPath);
    assert.equal(await unknown(async () => [proof]), 3);
    await writeFile(descriptorPath, JSON.stringify(descriptor));
    assert.equal(await unknown(async () => [proof]), 0);
    for (const path of paths) assert.equal(await readFile(path, "utf8"), pendingBytes);
  }));

  await assertContractCase("P10MANAGERMCPPROOF-01/FR-RUNTIME-008/NFR-SEC-001: only exact completed Manager evidence settles retained command receipts", () => fixture(async root => {
    const directory = join(root, "runtime-service"); await mkdir(directory);
    const descriptorPath = join(directory, "connection.json"), descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", binding };
    await writeFile(descriptorPath, JSON.stringify(descriptor));
    const bytes = Buffer.from('{ "requestId": " exact-command ", "private": "not recovery metadata" }');
    for (const command of MANAGER_MCP_COMMANDS) {
      assert.equal(managerRequestIdentity(`/agent/v1/manager/${command}`, "POST", bytes, binding) !== undefined,
        !MANAGER_MCP_READ_COMMANDS.includes(command), "proxy identity remains aligned with the actual durable command catalog");
    }
    const identity = managerRequestIdentity("/agent/v1/manager/delegate_work", "POST", bytes, binding);
    const proof = { kind: "managerCommand", binding: structuredClone(binding), requestIdentityHash: identity.requestIdentityHash, requestDigest: identity.requestDigest };
    const pending = { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...identity }, pendingBytes = JSON.stringify(pending);
    const paths = [1, 2, 3].map(index => join(directory, `operation-00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`));
    for (const path of paths) await writeFile(path, pendingBytes);
    const unknown = lookup => reportRuntimeOperationReceipts(directory, undefined, lookup);
    assert.equal(await unknown(), 3);
    assert.equal(await unknown(async () => []), 3, "pending journal commands supply no proof");
    let reads = 0;
    assert.equal(await unknown(async actual => { reads++; assert.deepEqual(actual, binding); return [proof]; }), 0);
    assert.equal(reads, 1, "one bounded exact lookup settles all duplicate receipts");
    for (const field of Object.keys(binding)) {
      assert.equal(await unknown(async () => [{ ...proof, binding: { ...binding, [field]: "foreign" } }]), 3, field);
      await writeFile(descriptorPath, JSON.stringify({ ...descriptor, binding: { ...binding, [field]: "foreign" } }));
      assert.equal(await unknown(async () => [proof]), 3, field);
      await writeFile(descriptorPath, JSON.stringify(descriptor));
    }
    const { kind: _kind, ...legacySubmissionProof } = proof;
    for (const other of [legacySubmissionProof, { ...proof, kind: "submission" }, { ...proof, kind: "blocked" },
      { ...proof, requestDigest: "f".repeat(64) }, { ...proof, requestIdentityHash: "f".repeat(64) },
      { ...proof, requestDigest: "short" }, { ...proof, requestIdentityHash: null }]) {
      assert.equal(await unknown(async () => [other]), 3, "different proof kind/hash cannot settle a Manager effect");
    }
    for (const other of [{ ...pending, attemptId: "other" }, { ...pending, kind: "submission" }, { ...pending, kind: "blocked" },
      { ...pending, kind: "unknown" }, { ...pending, state: "terminalAccepted", status: 202 }, { ...pending, state: "unknown" },
      { schemaVersion: pending.schemaVersion, state: "dispatching" }]) {
      const untouched = JSON.stringify(other); await writeFile(paths[0], untouched);
      assert.equal(await unknown(async () => [proof]), 1,
        "Manager proof cannot settle another attempt, submission, anonymous effect, or invented terminal acceptance");
      assert.equal(await readFile(paths[0], "utf8"), untouched);
    }
    await writeFile(paths[0], pendingBytes);
    assert.equal(await unknown(async () => [proof]), 0);
    for (const path of paths) assert.equal(await readFile(path, "utf8"), pendingBytes);
    assert.equal((await readdir(directory)).filter(name => name.startsWith("operation-")).length, 3, "no effect replay, receipt rewrite or cleanup");
  }));

  await assertContractCase("ADR-388/P10CORRECTIONRECOVERY-01/FR-RUNTIME-008/NFR-SEC-001: native stop proof alone gates quiescence; operations durable proof leaves unsettled are counted afterwards", () => fixture(async root => {
    for (const outcome of ["settled", "managerSettled", "missingProof", "lateOperation", "nativeRefusal"]) {
      const ownershipRoot = join(root, outcome, "ownership"), runtimeAttemptsRoot = join(root, outcome, "attempts");
      const ownershipDirectory = join(ownershipRoot, hash(binding.attemptId));
      const directory = join(runtimeAttemptsRoot, "a".repeat(32), "runtime-service");
      await mkdir(ownershipDirectory, { recursive: true }); await mkdir(directory, { recursive: true });
      await writeFile(join(ownershipDirectory, `${uuid}.json`), "native-owned-receipt");
      await writeFile(join(directory, "connection.json"), JSON.stringify({ schemaVersion: "orchestra.acp-runtime-service.v1", binding }));
      const identity = outcome === "managerSettled" ? managerRequestIdentity("/agent/v1/manager/delegate_work", "POST",
        Buffer.from(JSON.stringify({ requestId: "manager-command" })), binding) : terminalRequestIdentity("/agent/v1/updates", "POST",
        Buffer.from(JSON.stringify({ kind: "submission", summary: "private committed report", idempotencyKey: "durable-key" })), binding);
      const proof = { binding: structuredClone(binding), requestIdentityHash: identity.requestIdentityHash, requestDigest: identity.requestDigest,
        ...(outcome === "managerSettled" ? { kind: "managerCommand" } : {}) };
      const pending = { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...identity };
      const pendingBytes = JSON.stringify(pending);
      const paths = [1, 2, 3].map(index => join(directory, `operation-00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`));
      for (const path of paths) await writeFile(path, pendingBytes);
      let nativeCalls = 0, lookups = 0;
      const warnings = [];
      const native = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot, runtimeAttemptsRoot,
        diagnostics: { async record(observation) { warnings.push(observation); } },
        /** Return only the selected durable report. */
        terminalSubmissions: async actual => {
          assert.deepEqual(actual, binding); lookups++;
          return outcome === "missingProof" ? [] : [proof];
        },
        /** Simulate native proof and an operation arriving during quiescence without starting a process. */
        spawnProcess(_executable, args) {
          nativeCalls++;
          assert.equal(args[1], join(ownershipDirectory, `${uuid}.json`));
          const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
          queueMicrotask(() => {
            if (outcome === "lateOperation") writeFileSync(join(directory, "operation-00000000-0000-4000-8000-000000000004.json"),
              JSON.stringify({ ...pending, requestDigest: "f".repeat(64) }));
            const stopped = outcome !== "nativeRefusal";
            child.stdout.end(stopped ? JSON.stringify({ schemaVersion: "orchestra.acp-process-observation.v1", state: "stopped" }) : "");
            child.stderr.end(stopped ? "" : "ACP_PROCESS_OWNER_STILL_RUNNING"); child.emit("close", stopped ? 0 : 1);
          });
          return child;
        },
      });
      if (outcome === "nativeRefusal") await assert.rejects(native.quiesce(binding.attemptId), /OWNER_STILL_RUNNING/, outcome);
      else await native.quiesce(binding.attemptId);
      assert.deepEqual([nativeCalls, lookups], [1, 0], `${outcome}: quiescence reads no operation receipts`);
      const expected = { settled: 0, managerSettled: 0, missingProof: 3, lateOperation: 1, nativeRefusal: 0 }[outcome];
      assert.equal(await native.unknownOperationOutcomes(binding.attemptId), expected, outcome);
      assert.deepEqual(warnings.filter(warning => warning.code === "ACP_RUNTIME_MCP_OUTCOME_UNKNOWN").map(warning => warning.counters),
        expected === 0 ? [] : [{ unknownOperations: expected }], outcome);
      for (const path of paths) assert.equal(await readFile(path, "utf8"), pendingBytes, outcome);
    }
  }));

  await assertContractCase("ADR-388/P10CORRECTIONRECOVERY-01/FR-RUNTIME-008/009: a stopped-host reconnect archives receipts, tells the agent what durable proof leaves unsettled and keeps the retained conversation", async () => {
    for (const outcome of ["settled", "managerSettled", "noLookup", "mismatchedProof"]) await fixture(async root => {
      const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service"); await mkdir(serviceDirectory);
      const descriptorPath = join(serviceDirectory, "connection.json");
      const configurationDigest = createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex");
      const retained = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid, configurationDigest,
        binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 123, stopped: true };
      const retainedBytes = JSON.stringify(retained); await writeFile(descriptorPath, retainedBytes);
      const stateDir = join(cwd, "conversation"); await mkdir(stateDir);
      const conversationPath = join(stateDir, "retained-thread.json"); await writeFile(conversationPath, "retained conversation bytes");
      await writeFile(join(cwd, "completed-work.md"), "keep completed work");
      const identity = outcome === "managerSettled" ? managerRequestIdentity("/agent/v1/manager/delegate_work", "POST",
        Buffer.from(JSON.stringify({ requestId: "manager-command" })), binding) : terminalRequestIdentity("/agent/v1/updates", "POST",
        Buffer.from(JSON.stringify({ kind: "submission", summary: "private committed report", idempotencyKey: "durable-key" })), binding);
      const proof = { binding: structuredClone(binding), requestIdentityHash: identity.requestIdentityHash, requestDigest: identity.requestDigest,
        ...(outcome === "managerSettled" ? { kind: "managerCommand" } : {}) };
      const pendingBytes = JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...identity });
      const names = [1, 2, 3].map(index => `operation-00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`);
      for (const name of names) await writeFile(join(serviceDirectory, name), pendingBytes);
      const replacement = { ...retained, instanceId: "00000000-0000-4000-8000-000000000004", pid: 456, stopped: false };
      let starts = 0, quiesced = 0, proofBeforeStop = 0, proofAfterStop = 0, bootstrapPath;
      const warnings = [], turns = [];
      const operation = ReconnectableAcpRuntimeHostClient.connect({
        executable: process.execPath, runtimeEntry: join(cwd, "index.js"), agent: "codex",
        stateDir, cwd, environment: {}, workspaceAccess: "readOnly", binding, serviceDirectory,
        onRecoveryWarning: (code, counters) => { warnings.push([code, counters]); },
        ...(outcome === "noLookup" ? {} : { terminalSubmissions: async actual => {
          assert.deepEqual(actual, binding);
          if (quiesced) proofAfterStop++; else proofBeforeStop++;
          return outcome === "mismatchedProof" ? [{ ...proof, requestDigest: "f".repeat(64) }] : [proof];
        } }),
        async quiesceBeforeRestart(attemptId) { assert.equal(attemptId, binding.attemptId); quiesced++; },
        /** Publish one fake fresh host descriptor while preserving the retained state directory. */
        spawnProcess(_executable, args) {
          starts++; bootstrapPath = args[1]; writeFileSync(descriptorPath, JSON.stringify(replacement));
          const child = new EventEmitter(); child.unref = () => undefined; return child;
        },
        async fetchImpl(url, options) {
          if (url.pathname.endsWith("/attach")) return Response.json({ lease: "replacement", status: { state: "ready", sequence: 0 } });
          const body = JSON.parse(options.body);
          if (body.method === "turn.start") turns.push(body.params.text);
          if (body.method === "shutdown") await writeFile(descriptorPath, JSON.stringify({ ...replacement, stopped: true }));
          return Response.json({ result: {} });
        },
      });
      const client = await operation, unsettled = ["noLookup", "mismatchedProof"].includes(outcome) ? 3 : 0;
      try {
        assert.equal(starts, 1, outcome); assert.equal(quiesced, 1, outcome);
        assert.equal(proofBeforeStop, 0, "receipts are read only after native stop proof");
        assert.equal(proofAfterStop > 0, outcome !== "noLookup", outcome);
        assert.deepEqual(warnings, unsettled === 0 ? [] : [["ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: unsettled }]], outcome);
        await client.request("turn.start", { sessionKey: "session", requestId: "turn", text: "continue" });
        assert.deepEqual(turns, [unsettled === 0 ? "continue" : `${unknownOutcomeNotice(unsettled)}\n\ncontinue`], outcome);
        const bootstrap = JSON.parse(await readFile(bootstrapPath, "utf8"));
        assert.equal(bootstrap.environment.ORCHESTRA_ACP_STATE_DIR, stateDir);
      } finally { await client.close(); }
      assert.notEqual(await readFile(descriptorPath, "utf8"), retainedBytes, outcome);
      const archives = (await readdir(cwd)).filter(name => name.startsWith("runtime-service-archive-"));
      assert.equal(archives.length, 1, outcome);
      for (const name of names) assert.equal(await readFile(join(cwd, archives[0], name), "utf8"), pendingBytes, outcome);
      assert.equal(await readFile(conversationPath, "utf8"), "retained conversation bytes", outcome);
      assert.equal(await readFile(join(cwd, "completed-work.md"), "utf8"), "keep completed work", outcome);
    });
  });

  await assertContractCase("P10UNSTARTEDRETRY-01/FR-RUNTIME-008: receipt inventory warns and still quiesces the final recorded writer", () => fixture(async root => {
    const ownershipRoot = join(root, "ownership"), directory = join(ownershipRoot, hash("attempt"));
    await mkdir(directory, { recursive: true });
    for (let index = 0; index < 129; index += 1) {
      await writeFile(join(directory, `00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`), "native receipt");
    }
    const warnings = []; let calls = 0;
    const native = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot,
      diagnostics: { async record(observation) { warnings.push(observation); } },
      /** Return stopped proof until the last known writer refuses to stop. */
      spawnProcess() {
        calls += 1;
        const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
        const running = calls === 129;
        queueMicrotask(() => {
          child.stdout.end(running ? "" : JSON.stringify({ schemaVersion: "orchestra.acp-process-observation.v1", state: "stopped" }));
          child.stderr.end(running ? "ACP_PROCESS_OWNER_STILL_RUNNING" : ""); child.emit("close", running ? 1 : 0);
        });
        return child;
      } });
    await assert.rejects(native.quiesce("attempt"), /OWNER_STILL_RUNNING/);
    assert.equal(calls, 129, "a warning must not omit old process receipts");
    assert.equal(warnings[0].severity, "warning");
    assert.deepEqual(warnings[0].counters, { receiptCount: 129, advisoryThreshold: 128 });
  }));

  await assertContractCase("P10UNSTARTEDRETRY-01/FR-RUNTIME-008/NFR-SEC-001/ADR-388: prehost absence keeps contradictory native custody fenced and counts, not refuses, an unknown operation", () => fixture(async root => {
    const ownershipRoot = join(root, "ownership"), runtimeAttemptsRoot = join(root, "attempts");
    await mkdir(ownershipRoot); await mkdir(runtimeAttemptsRoot);
    const directory = join(runtimeAttemptsRoot, "a".repeat(32), "runtime-service");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "connection.json"), JSON.stringify({ binding: { attemptId: "unstarted" } }));
    const operationPath = join(directory, `operation-${uuid}.json`);
    const uncertain = JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching" });
    let calls = 0;
    const native = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot, runtimeAttemptsRoot,
      /** Supply a native refusal without starting any real process. */
      spawnProcess(_executable, args) {
        calls += 1;
        assert.equal(args[1], join(ownershipRoot, hash("unstarted"), `${uuid}.json`));
        const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
        queueMicrotask(() => { child.stdout.end(); child.stderr.end("ACP_PROCESS_OWNER_STILL_RUNNING"); child.emit("close", 1); });
        return child;
      } });
    await native.reconcileUnstarted("unstarted");
    assert.equal(calls, 0, "proved absent custody does not fabricate a native stop receipt");
    assert.deepEqual(await readdir(ownershipRoot), []);
    await writeFile(operationPath, uncertain);
    await native.reconcileUnstarted("unstarted");
    assert.equal(await native.unknownOperationOutcomes("unstarted"), 1, "the bound operation is counted for the next dispatch");
    await assert.rejects(native.quiesce("unstarted"), /OWNERSHIP_UNAVAILABLE/, "missing custody keeps its own reason");
    const absentOwnership = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"),
      ownershipRoot: join(root, "missing-ownership"), runtimeAttemptsRoot });
    await assert.rejects(absentOwnership.reconcileUnstarted("unstarted"), /OWNERSHIP_UNAVAILABLE/, "a missing ownership root proves nothing");
    await assert.rejects(absentOwnership.quiesce("unstarted"), /OWNERSHIP_UNAVAILABLE/);
    assert.equal(await readFile(operationPath, "utf8"), uncertain, "the unknown operation's receipt stays for the record");
    assert.equal(calls, 0);
    await writeFile(operationPath, JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "observed" }));
    await native.reconcileUnstarted("unstarted");
    const custody = join(ownershipRoot, hash("unstarted"));
    await mkdir(custody);
    await assert.rejects(native.reconcileUnstarted("unstarted"), /OWNERSHIP_INVALID/, "an empty custody directory is contradictory evidence, not absence");
    await writeFile(join(custody, `${uuid}.json`), "native-owned-receipt");
    await assert.rejects(native.reconcileUnstarted("unstarted"), /OWNER_STILL_RUNNING/);
    assert.equal(calls, 1);
    assert.equal(await readFile(join(custody, `${uuid}.json`), "utf8"), "native-owned-receipt");
    const missingRoot = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot: join(root, "missing"), runtimeAttemptsRoot });
    await assert.rejects(missingRoot.reconcileUnstarted("unstarted"), /OWNERSHIP_UNAVAILABLE/);
    const fileRoot = join(root, "file-ownership"); await writeFile(fileRoot, "not a receipt directory");
    await assert.rejects(new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot: fileRoot, runtimeAttemptsRoot })
      .reconcileUnstarted("other"), /OWNERSHIP_UNAVAILABLE/, "a regular-file root cannot prove child custody absent");
    const missingJournals = new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot, runtimeAttemptsRoot: join(root, "missing-journals") });
    await missingJournals.reconcileUnstarted("other");
    const linkedRoot = join(root, "linked-ownership");
    await symlink(ownershipRoot, linkedRoot, "junction");
    await assert.rejects(new NativeAgentProcessOwnership({ executable: join(root, "native.exe"), ownershipRoot: linkedRoot, runtimeAttemptsRoot })
      .reconcileUnstarted("other"), /OWNERSHIP_UNAVAILABLE/);
    await assert.rejects(native.reconcileUnstarted("../invalid"), /OWNERSHIP_INVALID/);
  }));

  await assertContractCase("FR-GIT-001/004/NFR-SEC-001: recovery copies are independent and reject links or nested destinations", () => fixture(async root => {
    const source = join(root, "source"), target = join(root, "copy");
    await mkdir(join(source, ".orchestra"), { recursive: true });
    await writeFile(join(source, "product.txt"), "unfinished work");
    await writeFile(join(source, ".orchestra", "authority"), "old authority");
    await copyRecoveryWorkspace(source, target);
    assert.deepEqual(await readdir(target), ["product.txt"]);
    await writeFile(join(target, "product.txt"), "independent change");
    assert.equal(await readFile(join(source, "product.txt"), "utf8"), "unfinished work");
    if (process.platform === "win32") {
      const alternate = join(root.toUpperCase(), "alias-copy");
      await copyRecoveryWorkspace(source, alternate);
      assert.equal(await readFile(join(alternate, "product.txt"), "utf8"), "unfinished work");
    }
    await assert.rejects(copyRecoveryWorkspace(source, source), /SCOPE_INVALID/);
    await assert.rejects(copyRecoveryWorkspace(source, join(source, "nested")), /SCOPE_INVALID/);
    const external = join(root, "external"); await mkdir(external);
    const linkedParent = join(root, "linked-parent");
    await symlink(external, linkedParent, "junction");
    await assert.rejects(copyRecoveryWorkspace(source, join(linkedParent, "copy")), /SCOPE_INVALID/);
    assert.deepEqual(await readdir(external), [], "a linked destination parent is rejected before any write");
    await symlink(external, join(source, "linked-output"), "junction");
    await assert.rejects(copyRecoveryWorkspace(source, join(root, "refused")), /LINK_UNSUPPORTED/);
  }));
}

/** Read-only replay may reconnect after a transport drop without repeating a command or weakening protocol fences. */
export async function verifyEventStreamReconnection() {
  const nativeSetTimeout = globalThis.setTimeout;
  // Advance only the capped read-only observation backoff, with no real sleep.
  const delays = [];
  const reconnectDelays = [100, 200, 400, 800, 1600, 3200, 5000];
  globalThis.setTimeout = (callback, delay, ...args) => reconnectDelays.includes(delay)
    ? (delays.push(delay), queueMicrotask(() => callback(...args)), undefined) : nativeSetTimeout(callback, delay, ...args);
  try {
    await assertContractCase("FR-RUNTIME-008: a private permission wake cannot alter the controller cursor", async () => {
      let wakes = 0;
      await eventClientFixture(async ({ client }) => {
        const events = client.events();
        try {
          for (const sequence of [1, 2, 3]) assert.equal((await events.next()).value.payload.runtimeSequence, sequence);
          assert.equal(wakes, 1);
        } finally { await client.close(); await events.return(); }
      }, () => new Response(eventFrame(1) + ": heartbeat\n\n: permission-pending-extra\n\n" +
        eventFrame(2) + ": permission-pending\n\n" + eventFrame(3)), undefined, undefined,
      () => { wakes++; throw new Error("listener unavailable"); });
    });
    await assertContractCase("FR-RUNTIME-008: only new, valid terminal timings reach diagnostics and observer failure never interrupts replay", async () => {
      const timing = { durationMs: 20, quietMs: 10, outputMs: 0, reasoningMs: 0, toolWaitMs: 5, permissionWaitMs: 5,
        tools: 1, permissions: 1, outputEvents: 0, reasoningEvents: 0, firstToolMs: 10 };
      const measured = [];
      const capture = sample => { measured.push(sample); };
      const result = { kind: "turn.failure", code: "MODEL_IDLE_TIMEOUT" };
      observeTurnTiming({ ...timing, providerWaitMs: 11 }, result, 1, capture);
      observeTurnTiming({ ...timing, firstActivityMs: 11 }, result, 1, capture);
      observeTurnTiming({ ...timing, firstActivityMs: 4, providerWaitMs: 1 }, result, 1, capture);
      assert.equal(measured.length, 0, "first signal and upstream waits must be disjoint and within quiet time");
      observeTurnTiming({ ...timing, providerWaitMs: 8, outputEvents: 1, firstOutputMs: 2 }, result, 2, capture);
      assert.equal(measured[0].counters.providerWaitMs, 8);
      assert.equal(Object.keys(measured[0].counters).length, 12);
      assert.equal(measured[0].reasonCode, "MODEL_IDLE_TIMEOUT");
      observeTurnTiming(timing, { ...result, code: "sensitive-text" }, 3, capture);
      assert.equal(measured[1].reasonCode, undefined);
      observeTurnTiming({ ...timing, firstActivityMs: 0, outputEvents: 1, firstOutputMs: 2 }, result, 4, capture);
      assert.equal(measured[2].counters.firstActivityMs, 0);
      assert.equal(Object.keys(measured[2].counters).length, 12);
      const frame = (sequence, turnTiming) => 'data: ' + JSON.stringify({ sequence, observedAt: NOW, turnTiming,
        payload: { kind: "turn.result", sessionKey: "session", requestId: "private-id", result: { status: "completed" } } }) + '\n\n';
      const samples = [];
      await eventClientFixture(async ({ client }) => {
        const events = client.events();
        try {
          for (let i = 1; i <= 5; i++) {
            const observation = (await events.next()).value;
            assert.equal(observation.payload.runtimeSequence, i);
            assert.equal(observation.payload.turnTiming, undefined);
          }
          const { durationMs, ...counters } = timing;
          assert.deepEqual(samples, [{ durationMs, counters: { ...counters, turnSequence: 5 }, outcome: "succeeded" }]);
        } finally { await client.close(); await events.return(); }
      }, () => new Response(frame(1, timing) + frame(2, timing) + frame(3, { ...timing, privateText: "hidden" }) +
        frame(4, { ...timing, durationMs: 30 }) + frame(5, timing)), undefined,
      sample => { samples.push(sample); throw new Error("diagnostics unavailable"); });
    });
    await assertContractCase("FR-RUNTIME-008/NFR-PERF-001: each terminal turn pairs only validated tool counters with its original diagnostic", () => {
      let now = 0;
      const clock = new TurnTiming(() => now);
      const tool = (at, toolCallId, status, extra) => {
        now = at;
        clock.observe({ type: "tool_call", toolCallId, status, ...extra }, toolCallId.startsWith("permission:"));
      };
      for (let i = 0; i < 4; i++) tool(5, "private-" + i, "pending", { title: "browser_click" });
      tool(7, "permission:private", "pending");
      tool(12, "permission:private", "completed");
      tool(12, "private-shell", "pending", { kind: "execute", rawInput: { command: "private", background: true } });
      tool(13, "private-0", "failed");
      for (let i = 1; i < 4; i++) tool(14, "private-" + i, "completed");
      tool(17, "private-read", "in_progress", { kind: "read" });
      now = 20;
      const { toolActivity, ...legacy } = clock.finish();
      const records = (detail, turn = legacy) => {
        const events = [];
        observeTurnTiming({ ...turn, observedReads: 2, repeatedReads: 1, toolActivity: detail },
          { kind: "turn.failure", code: "SHELL_TOOL_TIMEOUT", requestId: "private-request" }, 2,
          timing => { events.push(...turnTimingDiagnostics(timing)); });
        return events.map((event, i) => {
          const admitted = buildDiagnosticRecord({ ...event, component: "sidecar", runId: "run-original",
            observedAt: NOW, diagnosticId: "diagnostic:" + i });
          assert.equal(admitted.ok, true);
          assert.equal(admitted.record.runId, "run-original");
          return admitted.record;
        });
      };
      const rows = records(toolActivity);
      assert.deepEqual(rows.map(row => [row.code, row.stage, row.durationMs]), [
        ["ACP_TURN_TIMING", "turnTiming", 20], ["ACP_READ_COUNTS", "readCounts", undefined],
        ["ACP_TOOL_TIMING", "toolTiming", 20], ["ACP_TOOL_GROUP", "browser", 20],
        ["ACP_TOOL_GROUP", "shell", 20], ["ACP_TOOL_GROUP", "files", 20],
      ]);
      assert.ok(rows[0].runtimeTurnId && rows.every(row =>
        row.runtimeTurnId === rows[0].runtimeTurnId && row.outcome === "failed"));
      assert.notEqual(records(toolActivity)[0].runtimeTurnId, rows[0].runtimeTurnId);
      assert.equal(rows[0].reasonCode, "SHELL_TOOL_TIMEOUT");
      assert.deepEqual(rows[1].counters, { observedReads: 2, repeatedReads: 1 });
      const reads = { observedFileReads: 4, repeatedFileReads: 2, observedStatusPolls: 1, repeatedStatusPolls: 0,
        observedImageViews: 1, repeatedImagePaths: 0 };
      const extended = records(toolActivity, { ...legacy, ...reads });
      assert.deepEqual(extended[1].counters, { ...rows[1].counters, ...reads });
      assert.deepEqual(extended[0].counters, rows[0].counters);
      for (const malformed of [{ observedFileReads: 1 }, { observedFileReads: 2, repeatedFileReads: 3 },
        { observedStatusPolls: 3, repeatedStatusPolls: 0 }, { observedStatusPolls: 2, repeatedStatusPolls: 2 },
        { observedImageViews: "private", repeatedImagePaths: 0 }]) {
        assert.deepEqual(records(toolActivity, { ...legacy, ...malformed })[1].counters, rows[1].counters);
      }
      assert.deepEqual(rows[2].counters, { toolOpenMs: 10, foregroundMs: 4, backgroundMs: 3, unresolvedMs: 3,
        parallelMs: 7, unfinished: 2, oldestOpenMs: 8, peakTools: 5, backgroundCalls: 1, trackedCalls: 6 });
      assert.deepEqual(rows[3].counters, { calls: 4, activeMs: 35, longestMs: 9, failed: 1, unfinished: 0, backgroundCalls: 0 });
      assert.deepEqual(rows[4].counters, { calls: 1, activeMs: 8, longestMs: 8, failed: 0, unfinished: 1, backgroundCalls: 1 });
      assert.doesNotMatch(JSON.stringify(rows), /private/);
      const { groups } = toolActivity;
      const original = rows.slice(0, 2).map(({ runtimeTurnId, ...record }) => record);
      const invalidGroups = [{ name: "private" }, { name: "shell" }, { calls: 3 }, { rawInput: "private" },
        { failed: -1 }, { longestMs: 21 }, { longestMs: 8 }, { activeMs: 8 }, { activeMs: Number.MAX_SAFE_INTEGER + 1 },
        { failed: 4, unfinished: 1 }, { backgroundCalls: 5 }];
      for (const detail of [undefined, null, {}, { ...toolActivity, raw: "private" },
        ...[{ toolOpenMs: 9 }, { trackedCalls: 7 }, { foregroundMs: 0 }, { parallelMs: 11 }, { peakTools: 7 },
          { peakTools: 1 }, { backgroundCalls: 2 }, { unfinished: 0 }, { oldestOpenMs: 21 }, { oldestOpenMs: 1.5 },
          { groups: [] }, { groups: [null] }, { groups: "private" }].map(patch => ({ ...toolActivity, ...patch })),
        ...invalidGroups.map(patch => ({ ...toolActivity, groups: [{ ...groups[0], ...patch }, ...groups.slice(1)] })),
      ]) assert.deepEqual(records(detail).map(({ runtimeTurnId, ...record }) => record), original);
      assert.deepEqual(records(toolActivity, { ...legacy, durationMs: 21 }), []);
      const empty = new TurnTiming(() => 0).finish();
      assert.equal(records(empty.toolActivity, empty).length, 3);
    });
    await assertContractCase("FR-RUNTIME-008/009: transient SSE fetch and partial-body drops replay only the last validated cursor", async () => {
      for (const mode of ["fetch", "body", "progress"]) await eventClientFixture(async ({ client, calls }) => {
        const events = client.events();
        try {
          const observations = [];
          for (let i = 0; i < 3; i++) {
            const observation = (await events.next()).value;
            assert.equal(observation?.kind, "event", mode);
            observations.push(observation);
          }
          assert.deepEqual(observations.map(event => event.kind), ["event", "event", "event"]);
          assert.deepEqual(observations.map(event => event.payload.runtimeSequence), [1, 2, 3]);
          assert.deepEqual(observations.map(event => event.payload.replayed === true), [true, true, false]);
          assert.deepEqual(calls.filter(call => call.path === "/runtime/v1/events").map(call => call.after),
            mode === "fetch" ? [0, 0] : mode === "body" ? [0, 1] : [0, 1, 2]);
          assert.equal(client.terminalFailure, undefined);
          assert.equal(calls.filter(call => call.method === "turn.attach").length, 1, "reattachment never repeats the command");
          assert.equal(calls.filter(call => call.path === "/runtime/v1/attach").length, 1, "the same controller lease is retained");
        } finally { await client.close(); await events.return(); }
      }, (index, after) => {
        if (mode === "fetch" && index === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
        if (mode === "body" && index === 1) return brokenEventResponse([eventFrame(1), eventFrame(2).slice(0, 45)]);
        if (mode === "progress" && index <= 2) return brokenEventResponse([eventFrame(after + 1)]);
        return new Response(Array.from({ length: 3 - after }, (_, i) => eventFrame(after + i + 1)).join(""));
      });
    });
    await assertContractCase("FR-RUNTIME-008/009: repeated SSE transport and status drops preserve the execution until observations resume", () => eventClientFixture(async ({ client, calls }) => {
      const events = client.events();
      try {
        assert.equal((await events.next()).value.payload.runtimeSequence, 1);
        assert.equal((await events.next()).value.payload.runtimeSequence, 2);
        assert.deepEqual(calls.filter(call => call.path === "/runtime/v1/events").map(call => call.after), [0, 1, 1, 1, 1, 1, 1, 1, 1]);
        assert.equal(calls.filter(call => call.path === "/runtime/v1/status").length, 8);
        assert.equal(client.terminalFailure, undefined);
        assert.equal(calls.filter(call => call.method === "turn.attach").length, 1);
        assert.equal(calls.filter(call => call.path === "/runtime/v1/attach").length, 1);
        assert.equal(calls.some(call => call.method === "turn.start"), false, "transport cannot resubmit work");
      } finally { await client.close(); await events.return(); }
    }, index => {
      if (index === 1) return brokenEventResponse([eventFrame(1), eventFrame(2).slice(0, 45)]);
      if (index < 9) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return new Response(eventFrame(2));
    }, index => {
      if (index < 4) throw new TypeError("status unavailable");
      if (index === 4) return brokenEventResponse(['{"schemaVersion":']);
      return eventStatus("working", 2);
    }));
    await assertContractCase("FR-RUNTIME-008/009: empty EOF, comments and healthy status do not reset capped observation backoff or invent progress", () => eventClientFixture(async ({ client, calls }) => {
      const events = client.events();
      const start = delays.length;
      try {
        assert.equal((await events.next()).value.payload.runtimeSequence, 1);
        assert.deepEqual(delays.slice(start), [100, 200, 400, 800, 1600, 3200, 5000, 5000, 5000]);
        assert.deepEqual(calls.filter(call => call.path === "/runtime/v1/events").map(call => call.after), Array(10).fill(0));
        assert.equal(client.terminalFailure, undefined);
      } finally { await client.close(); await events.return(); }
    }, index => {
      if (index === 10) return new Response(eventFrame(1));
      return new Response(index % 2 ? ": heartbeat\n\n" : "");
    }, index => eventStatus(["ready", "waitingForController", "finished"][index % 3], 2)));
    await assertContractCase("FR-RUNTIME-008/009: authenticated terminal status drains pending observations once and retains the real host cause after replay loss", async () => {
      for (const mode of ["drain", "loss", "eof", "deadline", "cancel-stalled", "caught-up"]) {
        const nativeTimeout = AbortSignal.timeout;
        let reads = 0, deadline;
        try {
          await eventClientFixture(async ({ client, calls }) => {
            if (["deadline", "cancel-stalled"].includes(mode)) AbortSignal.timeout = ms => {
              assert.equal(ms, 10_000, "terminal replay uses the existing observation protocol bound");
              const controller = new AbortController();
              if (++reads === 2) deadline = controller;
              return controller.signal;
            };
            const events = client.events();
            try {
              assert.equal((await events.next()).value.payload.runtimeSequence, 1);
              if (mode === "drain") assert.equal((await events.next()).value.payload.runtimeSequence, 2);
              const failed = (await events.next()).value;
              assert.equal(failed.kind, "failure", mode);
              assert.equal(failed.reasonCode, "MODEL_IDLE_TIMEOUT", mode);
              assert.equal(client.terminalFailure.reasonCode, "MODEL_IDLE_TIMEOUT");
              assert.equal((await events.next()).value.kind, "disconnected");
              assert.equal(calls.filter(call => call.path === "/runtime/v1/events").length, mode === "caught-up" ? 1 : 2);
              assert.equal(calls.filter(call => call.path === "/runtime/v1/status").length, 1);
              assert.equal(calls.filter(call => call.method === "turn.attach").length, 1);
            } finally {
              AbortSignal.timeout = nativeTimeout;
              await client.close(); await events.return();
            }
          }, index => {
            if (index === 1) return brokenEventResponse([eventFrame(1)]);
            if (mode === "loss") throw new TypeError("socket unavailable");
            if (mode === "eof") return new Response(": heartbeat\n\n");
            if (["deadline", "cancel-stalled"].includes(mode)) return new Response(new ReadableStream({
              pull() { queueMicrotask(() => deadline.abort(new DOMException("deadline", "TimeoutError"))); },
              cancel() { if (mode === "cancel-stalled") return new Promise(() => {}); },
            }));
            return new Response(eventFrame(2));
          }, () => eventStatus("failed", mode === "caught-up" ? 1 : 2, { reasonCode: "MODEL_IDLE_TIMEOUT" }));
        } finally { AbortSignal.timeout = nativeTimeout; }
      }
    });
    await assertContractCase("FR-RUNTIME-008/009/NFR-SEC-001: authenticated status cannot weaken binding, protocol, sequence or controller fences", async () => {
      const invalid = [
        [() => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }), "ACP_RUNTIME_REDIRECT_REJECTED"],
        [() => Response.json({ error: { code: "AUTHENTICATION_REQUIRED" } }, { status: 401 }), "AUTHENTICATION_REQUIRED"],
        [() => eventStatus("working", 2, { schemaVersion: "other" }), "ACP_RUNTIME_EXECUTION_BINDING_CHANGED"],
        [() => eventStatus("working", 2, { binding: undefined }), "ACP_RUNTIME_EXECUTION_BINDING_CHANGED"],
        ...Object.keys(binding).map(key => [() => eventStatus("working", 2, { binding: { ...binding, [key]: "changed" } }), "ACP_RUNTIME_EXECUTION_BINDING_CHANGED"]),
        [() => eventStatus("invented", 2), "ACP_RUNTIME_RESPONSE_INVALID"],
        [() => eventStatus("working", 0), "ACP_RUNTIME_EVENT_SEQUENCE_INVALID"],
        [() => eventStatus("working", 1.5), "ACP_RUNTIME_EVENT_SEQUENCE_INVALID"],
        [() => eventStatus("working", undefined), "ACP_RUNTIME_EVENT_SEQUENCE_INVALID"],
        [() => new Response("{invalid"), "ACP_RUNTIME_RESPONSE_INVALID"],
        [() => new Response("x".repeat(1024 * 1024 + 1)), "ACP_RUNTIME_RESPONSE_TOO_LARGE"],
        [() => new Response(null), "ACP_RUNTIME_RESPONSE_INVALID"],
        [() => brokenEventResponse([], 401), "ACP_RUNTIME_RECONNECT_UNAVAILABLE"],
      ];
      for (const [status, reason] of invalid) await eventClientFixture(async ({ client, calls }) => {
        const events = client.events();
        try {
          assert.equal((await events.next()).value.payload.runtimeSequence, 1);
          assert.equal((await events.next()).value.reasonCode, reason);
          assert.equal(calls.filter(call => call.path === "/runtime/v1/events").length, 1);
          assert.equal((await events.next()).value.kind, "disconnected");
        } finally { await client.close(); await events.return(); }
      }, () => brokenEventResponse([eventFrame(1)]), status);
      await eventClientFixture(async ({ client, calls }) => {
        const events = client.events();
        try {
          assert.equal((await events.next()).value.reasonCode, "ACP_RUNTIME_CONTROLLER_FENCED");
          assert.equal(calls.filter(call => call.path === "/runtime/v1/status").length, 1, "status availability never establishes controller custody");
        } finally { await client.close(); await events.return(); }
      }, index => index === 1 ? brokenEventResponse([])
        : Response.json({ error: { code: "ACP_RUNTIME_CONTROLLER_FENCED" } }, { status: 409 }));
    });
    await assertContractCase("FR-RUNTIME-008/009: unavailable host observation waits without synthetic progress or terminal failure and close cancels a pending status read", async () => {
      let statusEntered;
      const entered = new Promise(resolve => { statusEntered = resolve; });
      await eventClientFixture(async ({ client, calls }) => {
        const events = client.events();
        let settled = false;
        const reading = events.next().then(value => { settled = true; return value; });
        try {
          await entered;
          assert.equal(settled, false, "neither unavailable events nor status represents progress");
          assert.equal(client.terminalFailure, undefined, "transport loss does not prove a model failure");
          assert.equal(calls.filter(call => call.path === "/runtime/v1/events").length, 8);
          await client.close();
          assert.equal((await reading).value.kind, "disconnected");
          assert.equal(client.terminalFailure, undefined);
          assert.equal(calls.filter(call => call.path === "/runtime/v1/events").length, 8);
        } finally { await client.close(); await events.return(); }
      }, () => { throw new TypeError("unavailable host"); }, (index, { signal }) => {
        if (index < 8) throw new TypeError("unavailable status");
        statusEntered();
        return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      });
    });
    await assertContractCase("FR-RUNTIME-008/009: closing during read-only reattachment cancels the wait without another event read", async () => {
      const immediateTimers = globalThis.setTimeout;
      let waited;
      const waiting = new Promise(resolve => { waited = resolve; });
      globalThis.setTimeout = (callback, delay, ...args) => delay === 100 ? (waited(), undefined)
        : nativeSetTimeout(callback, delay, ...args);
      try {
        await eventClientFixture(async ({ client, calls }) => {
          const events = client.events(), reading = events.next();
          try {
            await waiting;
            await client.close();
            assert.equal((await reading).value.kind, "disconnected");
            assert.equal(client.terminalFailure, undefined, "closing is not failed execution evidence");
            assert.equal(calls.filter(call => call.path === "/runtime/v1/events").length, 1);
          } finally { await client.close(); await events.return(); }
        }, () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }); });
      } finally { globalThis.setTimeout = immediateTimers; }
    });
    await assertContractCase("FR-RUNTIME-008/009/NFR-SEC-001: authentication, controller, terminal, frame and sequence failures never reconnect", async () => {
      const rejected = [
        ["redirect", () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }), "ACP_RUNTIME_REDIRECT_REJECTED"],
        ["authentication", () => Response.json({ error: { code: "AUTHENTICATION_REQUIRED" } }, { status: 401 }), "AUTHENTICATION_REQUIRED"],
        ["provider", () => new Response('event: failure\ndata: {"code":"AUTHENTICATION_REQUIRED"}\n\n'), "AUTHENTICATION_REQUIRED"],
        ["lease", () => Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 }), "UNAUTHORIZED"],
        ["fenced", () => Response.json({ error: { code: "ACP_RUNTIME_CONTROLLER_FENCED" } }, { status: 409 }), "ACP_RUNTIME_CONTROLLER_FENCED"],
        ["terminal", () => new Response('event: failure\ndata: {"code":"MODEL_IDLE_TIMEOUT"}\n\n'), "MODEL_IDLE_TIMEOUT"],
        ["sequence", () => new Response(eventFrame(2)), "ACP_RUNTIME_EVENT_SEQUENCE_INVALID"],
        ["payload", () => new Response('data: {"sequence":1,"payload":null}\n\n'), "ACP_RUNTIME_EVENT_SEQUENCE_INVALID"],
        ["malformed", () => new Response('data: {invalid\n\n'), "ACP_RUNTIME_RECONNECT_UNAVAILABLE"],
        ["oversized", () => new Response('data: ' + 'x'.repeat(512 * 1024) + '\n\n'), "ACP_RUNTIME_EVENT_FRAME_TOO_LARGE"],
        ["missing-body", () => new Response(null), "ACP_RUNTIME_RESPONSE_INVALID"],
        ["rejected-broken-body", () => brokenEventResponse([], 401), "ACP_RUNTIME_RECONNECT_UNAVAILABLE"],
      ];
      for (const [label, response, reason] of rejected) await eventClientFixture(async ({ client, calls }) => {
        const events = client.events();
        try {
          const failure = (await events.next()).value;
          assert.equal(failure.kind, "failure", label);
          assert.equal(failure.reasonCode, reason, label);
          assert.equal(failure.code, reason === "AUTHENTICATION_REQUIRED" ? reason : "TRANSPORT_FAILURE", label);
          assert.equal(failure.retryable, false, label);
          assert.deepEqual(client.terminalFailure, failure, label);
          assert.equal(calls.filter(call => call.path === "/runtime/v1/events").length, 1, label);
          assert.equal((await events.next()).value.kind, "disconnected", label);
        } finally { await client.close(); await events.return(); }
      }, response);
    });
  } finally { globalThis.setTimeout = nativeSetTimeout; }
}

/** Retain one authenticated fake host; every event read uses its original lease and descriptor. */
async function eventClientFixture(body, eventResponse, statusResponse = () => eventStatus("working", 2), onTurnTiming, onPermissionPending) {
  await fixture(async root => {
    const cwd = await realpath(root), serviceDirectory = join(cwd, "runtime-service");
    await mkdir(serviceDirectory);
    const descriptorPath = join(serviceDirectory, "connection.json");
    const descriptor = { schemaVersion: "orchestra.acp-runtime-service.v1", instanceId: uuid,
      configurationDigest: createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex"),
      binding, baseUrl: "http://127.0.0.1:12345", token: uuid, pid: 1 };
    await writeFile(descriptorPath, JSON.stringify(descriptor));
    const calls = []; let streams = 0, statuses = 0;
    const client = await ReconnectableAcpRuntimeHostClient.connect({ executable: process.execPath,
      runtimeEntry: join(cwd, "index.js"), agent: "codex", stateDir: cwd, cwd, environment: {},
      workspaceAccess: "readOnly", binding, serviceDirectory, onTurnTiming, onPermissionPending,
      async fetchImpl(url, options) {
        const method = options.body === undefined ? undefined : JSON.parse(options.body).method;
        calls.push({ path: url.pathname, method, after: Number(url.searchParams.get("after")) });
        if (url.pathname === "/runtime/v1/attach") return Response.json({ lease: "retained-lease", status: { state: "working", sequence: 2 } });
        assert.equal(options.headers["X-Orchestra-Runtime-Lease"], "retained-lease");
        assert.equal(options.headers.Authorization, `Bearer ${uuid}`);
        if (url.pathname === "/runtime/v1/events") return eventResponse(++streams, Number(url.searchParams.get("after")), options);
        if (url.pathname === "/runtime/v1/status") return statusResponse(++statuses, options);
        if (method === "shutdown") await writeFile(descriptorPath, JSON.stringify({ ...descriptor, stopped: true }));
        else assert.equal(method, "turn.attach", "SSE recovery sends no executing command");
        return Response.json({ result: {} });
      } });
    try { await client.request("turn.attach", {}); await body({ client, calls }); }
    finally { await client.close(); }
  });
}

/** Runtime status proves only its exact binding and journal watermark, never Task progress or lease renewal. */
function eventStatus(state, sequence, extra = {}) {
  return Response.json({ schemaVersion: "orchestra.acp-runtime-service.v1", binding, state, sequence, ...extra });
}

/** Supply an authentic byte-stream interruption after complete and optional partial frames. */
function brokenEventResponse(chunks, status = 200) {
  let index = 0;
  return new Response(new ReadableStream({ pull(controller) {
    if (index < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[index++]));
    else controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
  } }), { status });
}

/** Content-free event fixture with the production sequence, replay and retained-input envelope. */
function eventFrame(sequence) {
  return 'data: ' + JSON.stringify({ sequence, observedAt: NOW,
    payload: { kind: "turn.event", sessionKey: "session", requestId: "turn:original", event: { type: "status", tag: "fixture" } } }) + '\n\n';
}

/** Map fixture task and turn identities to their on-disk recovery coordinate. */
function hash(value) { return createHash("sha256").update(value).digest("hex"); }

/** Build a recovery packet with the original assignment, workspace and exact prepared prompt. */
function packet(root) {
  const assignment = { attemptId: "attempt", agentId: "agent", executorId: "executor", fence: 1 };
  return { schemaVersion: "orchestra.task-runtime-recovery.v1", projectId: "project", workItemId: "task", assignment,
    phase: "executing", updatedAt: NOW, input: { projectId: "project", workItemId: "task", assignment },
    workspace: { path: join(root, "workspace"), leaseId: "lease", outputBinding: "none" },
    prepared: { task: { workItemId: "task", scope: { projectId: "project" } }, resolved: {},
      prompt: "preserve exact instructions", clientTurnId: "turn:1", wallClockMs: 60_000 } };
}

/** Run a recovery case under a temporary root and verify that root before recursive cleanup. */
async function fixture(body) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-recovery-contract-"));
  try { await body(root); } finally {
    const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-recovery-contract-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  }
}
