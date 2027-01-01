/** Opt-in serial Windows evaluation. One brief per new private project, no coaching or automatic answers.
 * Run against the compiled service and the hash-verified local runtime pack. Never attach to the desktop. */
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { prepareBenchmarkApproval } from "./benchmark-approval.mjs";
import { sealedWorkspaceReader, workspaceOmitsOutput } from "./benchmark-output.mjs";
import { fixtureEnvironment, install, read, sha } from "./benchmark-runtime.mjs";
import { collectNativeDesignEvidence, evaluateHarnessRun, harnessBudget } from "../../../scripts/harness-evaluation.mjs";
import { replayAsset } from "../../../scripts/harness-features.mjs";
import { prepareReplayStatics, readReplayStaticBody } from "../../../scripts/harness-replay-static.mjs";
import { createRepairTracker, summarizeRepairBatch } from "../../../scripts/harness-repairs.mjs";
import { measureEfficiency, namedScenario, providerStop } from "../../../scripts/harness-efficiency.mjs";
import { turnTimingReport } from "../../../scripts/turn-timing.mjs";

const repo = resolve(import.meta.dirname, "../../..");
const providers = new Map([
  ["codex", "codex-cli"],
  ["claude", "claude-code-cli"],
  ["muse", "muse-code-cli"],
  ["copilot", "github-copilot-cli"],
]);
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const fail = (code) => {
  throw new Error(code);
};
const check = (test, code) => {
  if (!test) fail(code);
};
const code = (value) => (/^[A-Za-z0-9._:-]{1,128}$/.test(value ?? "") ? value : undefined);
const reason = (error) => code(error.message) ?? code(error.code) ?? "FIXTURE_ERROR";
const sceneId = "bundled:3d-creation";
const startCodes = new Set([
  "MANAGER_TURN_DISPATCHED",
  "CODING_CLI_DISPATCHED",
  "CODING_CLI_TERMINAL_REPAIR_DISPATCHED",
]);
let stage = "options",
  stopped = false,
  root,
  child,
  childDone,
  api,
  provider,
  interrupted = false,
  shutdown;
const started = Date.now();
const age = () => Math.round((Date.now() - started) / 1000);

async function launch(payload) {
  const main = join(repo, "service/dist/composition/sidecar/main.js");
  check((await lstat(main)).isFile(), "COMPILE_SERVICE_FIRST");
  const folder = join(repo, "service/.live-evidence");
  await mkdir(folder, { recursive: true });
  check((await realpath(folder)).toLowerCase() === folder.toLowerCase(), "INVALID_FIXTURE_DIRECTORY");
  root = await mkdtemp(join(folder, "benchmark-"));
  const scratch = join(root, "tmp");
  await mkdir(scratch);
  check(!interrupted, "INTERRUPTED");
  const env = fixtureEnvironment();
  Object.assign(env, payload.preview, {
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--disable-gpu --use-angle=swiftshader",
    LIBGL_ALWAYS_SOFTWARE: "1",
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
    ORCHESTRA_DATA_ROOT: root,
    ORCHESTRA_ACP_NODE_BINARY: payload.node,
    ORCHESTRA_ACP_NODE_SHA256: "sha256:" + payload.nodeDigest,
    ORCHESTRA_ACP_RUNTIME_ROOT: payload.runtimeRoot,
    ORCHESTRA_ACP_RUNTIME_SHA256: "sha256:" + payload.runtimeDigest,
    ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR: payload.supervisor,
  });
  child = spawn(payload.node, [main], { cwd: root, env, windowsHide: true, stdio: "ignore" });
  childDone = new Promise((resolve) => {
    child.once("exit", () => {
      stopped = true;
      resolve();
    });
    child.once("error", () => {
      stopped = true;
      resolve();
    });
  });
  check(child.pid, "SIDECAR_SPAWN_FAILED");
  out({ stage: "started", run: basename(root), pid: child.pid });
  const file = join(root, "rendezvous.json");
  const deadline = Date.now() + 90000;
  let record;
  while (!record) {
    check(!stopped && !interrupted, "SIDECAR_EXITED");
    check(Date.now() < deadline, "SIDECAR_START_TIMEOUT");
    try {
      record = JSON.parse(await read(file, 8192));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(200);
    }
  }
  stage = "listener";
  check(
    record.pid === child.pid &&
      Number.isInteger(record.port) &&
      record.port >= 1024 &&
      record.port <= 65535 &&
      /^[A-Za-z0-9_-]{32,512}$/.test(record.sessionToken),
    "FIXTURE_RENDEZVOUS_INVALID",
  );
  // Check listener ownership and the rendezvous ACL before transmitting any session header.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$item = Get-Item -Force -LiteralPath $env:FIXTURE_FILE",
    "if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'linked' }",
    "$owner = (Get-Acl -LiteralPath $env:FIXTURE_FILE).GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "if ($owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'owner' }",
    "$listener = @(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort " + record.port + ")",
    "if ($listener.Count -ne 1 -or $listener[0].OwningProcess -ne " + child.pid + ") { throw 'listener' }",
  ].join("\n");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...env, FIXTURE_FILE: file },
    cwd: root,
    windowsHide: true,
    timeout: 20000,
    stdio: "ignore",
  });
  async function request(route, body, opts = {}) {
    check(!stopped && /^\/[a-z]/.test(route), "FIXTURE_SESSION_CLOSED");
    const key = opts.key ?? body?.idempotencyKey;
    const response = await fetch("http://127.0.0.1:" + record.port + route, {
      method: opts.method ?? (body === undefined ? "GET" : "POST"),
      redirect: "error",
      headers: {
        "x-orchestra-session": record.sessionToken,
        ...(key && { "idempotency-key": key }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(opts.timeout ?? 15000),
    });
    if (opts.replayLimit !== undefined) return readReplayStaticBody(response, opts.replayLimit);
    check(Number(response.headers.get("content-length") ?? 0) < 32 * 1024 * 1024, "FIXTURE_RESPONSE_LIMIT");
    const bytes = Buffer.from(await response.arrayBuffer());
    check(bytes.length < 32 * 1024 * 1024, "FIXTURE_RESPONSE_LIMIT");
    if (!response.ok) {
      let value;
      try {
        value = JSON.parse(bytes);
      } catch {}
      throw Object.assign(new Error(code(value?.reasonCode ?? value?.code) ?? "HTTP_REFUSED"), {
        http: response.status,
        correlation: code(value?.correlationId ?? response.headers.get("x-correlation-id")),
      });
    }
    return opts.binary ? bytes : bytes.length ? JSON.parse(bytes) : null;
  }
  const handshake = await request("/handshake");
  check(
    ["instanceId", "serviceVersion", "contractVersion"].every((k) => handshake[k] && handshake[k] === record[k]),
    "HANDSHAKE_MISMATCH",
  );
  api = { request, instanceId: record.instanceId };
}

/** Pause only our temporary team's profiles after a failed or interrupted observation.
 * A snapshot of visible attempts misses recovering turns and queued successors. */
async function interruptFixture(run) {
  check(runs.get(run.test.id) === run && run.id.startsWith("bench-" + run.test.id + "-"), "NON_FIXTURE_PROJECT");
  const results = await Promise.allSettled(run.profiles.map(async profile => {
    const path = "/projects/" + run.id + "/agents/" + encodeURIComponent(profile) + "/execution-control";
    const current = await api.request(path, undefined, { timeout: 5000 });
    if (current.paused) return;
    const next = await api.request(path, {
      action: "pause", expectedVersion: current.version, idempotencyKey: randomUUID(),
    }, { timeout: 10000 });
    check(next.paused, "FIXTURE_PAUSE_REFUSED");
  }));
  out({ stage: "fixture-drain", profiles: results.length, refused: results.filter(x => x.status === "rejected").length });
}

async function stop() {
  if (!child || stopped) return;
  if (api) {
    const { request, instanceId } = api;
    const last = [...runs.values()].at(-1);
    const draining = last && (!last.result || last.result === "budget");
    if (draining) {
      try { await interruptFixture(last); }
      catch (error) { out({ stage: "fixture-drain", error: reason(error) }); }
    }
    for (let tries = 0; !stopped && tries < (draining ? 50 : 8); tries++) {
      try {
        const status = await request("/local/service/status", undefined, { timeout: 2500 });
        if (status.instanceId !== instanceId) break;
        if (status.busy) {
          await delay(600);
          continue;
        }
        if (!status.stopping)
          await request("/local/service/stop", { instanceId }, { key: randomUUID(), timeout: 5000 });
        await Promise.race([childDone, delay(12000, undefined, { ref: false })]);
      } catch {}
      break;
    }
  }
  // Fallback holds only our child handle. The reconnectable runtimes have independent lifetimes.
  if (!stopped) {
    child.kill();
    await Promise.race([childDone, delay(5000, undefined, { ref: false })]);
  }
  check(stopped, "FIXTURE_SHUTDOWN_UNCONFIRMED");
}
/** Verify native stop receipts after the fixture exits. A process exit alone is not proof.
 * Only read this run's descriptors. Never claim or stop a host from a different service. */
async function confirmRuntimeExit() {
  if (!root || !stopped) return;
  const attempts = join(root, "acp-runtime", "attempts");
  const entries = await readdir(attempts, { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const files = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{32,64}$/u.test(entry.name))
    .map(entry => join(attempts, entry.name, "runtime-service", "connection.json"));
  // A just-finished turn can wait 60s for reconnect. Allow that grace and native shutdown.
  const deadline = Date.now() + 105_000;
  for (;;) {
    let hosts = 0, unconfirmed = 0;
    for (const file of files) {
      try {
        check((await realpath(file)).toLowerCase() === file.toLowerCase(), "LINKED_HOST_RECEIPT");
        const descriptor = JSON.parse(await read(file, 4096));
        hosts++;
        if (descriptor.stopped !== true) unconfirmed++;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (!unconfirmed || Date.now() >= deadline) {
      out({ stage: "runtime-cleanup", hosts, unconfirmed });
      if (unconfirmed) process.exitCode = 1;
      return;
    }
    await delay(500);
  }
}
async function close() {
  shutdown ??= stop().then(confirmRuntimeExit);
  await shutdown;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"])
  process.once(signal, () => {
    interrupted = true;
    close().catch(() => {
      process.exitCode = 1;
    });
  });
process.once("exit", () => {
  if (child && !stopped) child.kill();
});

async function traces() {
  const records = [];
  if (!root) return records;
  const dir = join(root, "logs");
  for (const name of (await readdir(dir).catch(() => []))
    .filter((n) => /^sidecar\.jsonl(?:\.\d+)?$/u.test(n))
    .slice(0, 12)) {
    // Log rotation can rename a file between listing it and opening it.
    const bytes = await read(join(dir, name)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!bytes) continue;
    for (const line of bytes.toString("utf8").split("\n")) {
      let x;
      try {
        x = JSON.parse(line);
      } catch {
        continue;
      }
      if (x.diagnosticId && x.code) records.push(x);
    }
  }
  return [...new Map(records.map((x) => [x.diagnosticId, x])).values()].sort((a, b) =>
    String(a.observedAt).localeCompare(String(b.observedAt)),
  );
}
function summarize(records) {
  const calls = records.filter(
    (r) =>
      r.instanceId === sceneId &&
      r.code === "MCP_REQUEST_FINISHED" &&
      r.stage === "tools_call" &&
      /^task:/.test(r.workItemId),
  );
  const gateway = records.filter(
    (r) => r.instanceId === sceneId && /^MCP_LIVE_REQUEST_(COMPLETED|FAILED)$/.test(r.code),
  );
  const named = gateway.filter((r) => /^liveMcp\.scene_(get|create|update|preview|status|export)$/.test(r.stage));
  const ok = named.filter((r) => r.outcome === "succeeded" && r.counters?.toolErrors === 0);
  const tools = {};
  for (const entry of ok) {
    const name = entry.stage.slice(8);
    tools[name] = (tools[name] ?? 0) + 1;
  }
  return {
    turns: records.filter((r) => startCodes.has(r.code)).length,
    tools,
    completed3D: calls.filter((r) => r.outcome === "succeeded").length,
    toolErrors: calls.filter((r) => r.outcome === "failed").length,
    failed: records
      .filter((r) => r.outcome === "failed" || r.severity === "error")
      .slice(-5)
      .map((r) => ({
        code: code(r.code),
        stage: code(r.stage),
        reason: code(r.reasonCode),
        correlation: code(r.correlationId),
      })),
  };
}

/** A normal opening brief is the only user message in each private test project. */
const projects = [
  {
    id: "koi",
    name: "Koi Pond",
    kind: "game",
    brief:
      "Make a small interactive Koi Pond with a koi named Sora and a school of minnows. Use Blender for the fish and Three.js for the pond. Let me tap the water to feed them.",
    features: ["Sora and minnows visible", "Tap to feed", "Fish move toward food"],
    blender: true,
  },
  {
    id: "dog",
    name: "Dog Walk",
    kind: "game",
    brief: "Make Dog Walk, a tiny game where a puppy follows my taps, collects three treats and can play again.",
    features: ["Puppy follows taps", "Three treats finish the game", "Replay resets progress"],
  },
  {
    id: "aquarium",
    name: "Aquarium",
    kind: "game",
    brief:
      "Create a small interactive Aquarium with a swimming fish, a turtle modeled in Blender and a switch to turn the tank light on and off.",
    features: ["Fish swims", "Turtle visible", "Light toggles both ways"],
    blender: true,
  },
  {
    id: "quiz",
    name: "Quick Maths",
    kind: "app",
    brief:
      "Build Quick Maths, a math practice quiz with three questions, instant feedback, a final score and a retry button.",
    features: ["Three questions with answer feedback", "Accurate score", "Retry clears answers"],
  },
];
async function start(test, settings, autoApprove) {
  const { request } = api;
  const runtimeKind = providers.get(provider);
  const member = (id, name, role, color) => ({ id, name, role, color, runtimeKind, executionBackendId: "acp-runtime" });
  const team = {
    manager: member("lead", "Manager", "Project Manager", "#485BA3"),
    consultants: [member("builder", "Builder", "Developer", "#D77545")],
  };
  const { registry } = await request("/projects");
  check(
    registry.projects.every((p) => p.id === "welcome" || p.id.startsWith("bench-")),
    "NON_FIXTURE_PROJECT",
  );
  const id = "bench-" + test.id + "-" + randomUUID().slice(0, 8);
  await request(
    "/projects",
    {
      project: {
        id,
        name: test.name,
        organization: "Local",
        environment: "Development",
        dataClassification: "local",
        definitionSchemaVersion: 1,
        team,
      },
      expectedVersion: registry.version,
      idempotencyKey: randomUUID(),
    },
    { timeout: 60000 },
  );
  out({ stage: "activating", project: test.id });
  await request("/projects/" + id + "/activate", undefined, { method: "POST", timeout: 120000 });
  const until = Date.now() + 120000;
  let projection;
  while (Date.now() < until && !interrupted) {
    projection = await view(id);
    const roster = projection.managerCommunication;
    check(roster?.state !== "failed", code(roster?.reasonCode) ?? "ROSTER_FAILED");
    if (roster?.state === "ready") break;
    await delay(700);
  }
  check(projection?.managerCommunication?.state === "ready" && !interrupted, "ROSTER_TIMEOUT");
  check(
    projection.workspaceTeam?.manager?.runtimeKind === runtimeKind &&
      projection.workspaceTeam?.consultants?.[0]?.runtimeKind === runtimeKind,
    "TEAM_MISMATCH",
  );
  // Activation checks the selected provider. A full Settings refresh would start unrelated runtimes.
  const inventory = (await request("/runtime/coding-agents")).runtimes;
  const row = inventory.find((r) => r.runtimeKind === runtimeKind && r.executionBackendId === "acp-runtime");
  out({ stage: "probe", state: code(row?.state), reason: code(row?.reason), elapsed: age() });
  check(row?.state === "available" && row?.reason === "authenticated", "PROVIDER_NOT_AUTHENTICATED");
  check(!interrupted && !runs.has(test.id) && settings.connections.length === 0, "LIVE_DISABLED");
  const projectApproval = await prepareBenchmarkApproval(request, id, autoApprove);
  out({ stage: "tool-approval", project: test.id, enabled: projectApproval });
  check(!interrupted, "INTERRUPTED");
  const run = { test, id, projectApproval, start: Date.now(), posted: 0, profiles: [team.manager.id, ...team.consultants.map(p => p.id)] };
  run.repairs = createRepairTracker(id);
  runs.set(test.id, run);
  await request(
    "/phase3/channels/" + encodeURIComponent(projection.selectedChannelId) + "/messages",
    {
      projectId: id,
      content: test.brief,
      journeyMode: "oneShot",
      journeyKind: test.kind,
      expectedVersion: projection.selectedChannelVersion,
      idempotencyKey: randomUUID(),
    },
    { timeout: 45000 },
  );
  run.posted = 1;
  out({ stage: "brief", project: test.id, id, seconds: age() });
}

async function view(id) {
  return (await api.request("/client/cockpit?projectId=" + id, undefined, { timeout: 45000 })).projection;
}

const runs = new Map();
async function observe(run) {
  const { test, id, start } = run;
  const p = await view(id);
  const work = p.workHierarchy;
  const tasks = work?.items?.filter((i) => i.level === "task") ?? [];
  const outputs = p.taskOutputSummaries ?? [p.deliverySummary].filter(Boolean);
  const plan = work?.plan;
  const active = p.dashboard?.cards?.find((card) => card.projectId === id)?.activeRunCount;
  const busy = active > 0 || ["responding", "starting", "working"].includes(p.managerCommunication?.state);
  const log = await traces();
  run.repairs.observe(log);
  const records = log.filter(
    (r) => r.projectId === id || (r.workItemId && tasks.some((i) => i.id === r.workItemId)),
  );
  const summary = summarize(records);
  const snapshots = [];
  for (const task of tasks.filter((t) => t.state === "CLOSED")) {
    const { item } = await api.request("/projects/" + id + "/tasks/" + encodeURIComponent(task.id));
    const submission = item.submissions?.at(-1);
    const report = submission?.workReport;
    const delivery = outputs.find((o) => o.output?.workItemId === task.id && o.output?.submissionId === submission?.id);
    snapshots.push({
      id: task.id,
      workKind: item.workKind ?? item.kind,
      resolution: item.latestResolution?.code,
      checkRefs: submission?.checkRefs,
      evidenceRefs: submission?.evidenceRefs,
      policy: item.executionContract?.artifactPolicy,
      source: delivery?.output,
      files: delivery?.files,
      report: report && {
        taskId: report.taskId,
        attemptId: report.attemptId,
        files: report.files,
        reportOnly: report.reportOnly,
        repositoryChanges: report.repositoryChanges,
        checks: report.checks.map(({ name, outcome, required, files, referenceId, details, kind }) => ({
          ...(referenceId.startsWith("design:v1:") ? { detailsHash: sha(details), kind } : {}),
          name,
          outcome,
          required,
          files,
          referenceId,
        })),
      },
    });
  }
  const now = Date.now();
  const elapsedMs = now - start;
  const budget = harnessBudget(records, start, now, summary.turns);
  if (tasks.length) run.firstTaskMs ??= elapsedMs;
  if (outputs.length || snapshots.some((s) => s.report?.repositoryChanges?.commitSha)) run.firstOutputMs ??= elapsedMs;
  const state = {
    manager: code(p.managerCommunication?.state),
    active,
    mode: p.journeyMode,
    phases: plan?.phases?.map((phase) => phase.status),
    tasks: tasks.map((t) => code(t.state)),
    outputs: outputs.length,
    tools: summary.tools,
    turns: summary.turns,
    errors: summary.toolErrors,
  };
  if (JSON.stringify(state) !== run.display) {
    run.display = JSON.stringify(state);
    out({ project: test.id, seconds: Math.round(elapsedMs / 1000), ...state });
    run.changed = Date.now();
  }
  const complete =
    plan?.accepted &&
    plan.phases.length &&
    plan.phases.every((phase) => phase.status === "done") &&
    tasks.length &&
    tasks.every((t) => ["CLOSED", "CANCELLED"].includes(t.state));
  const failed =
    tasks.some((t) => t.signInRequired || t.usageLimit || t.recovery === "needsYou") || state.manager === "failed";
  if (busy) run.idle = undefined;
  else run.idle ??= Date.now();
  const idle = run.idle && Date.now() - run.idle;
  const hold = idle > 15000 && providerStop(p.managerCommunication, tasks, records, true);
  if (complete && idle > 8000) run.result = "settled";
  else if ((failed || hold) && idle > 15000) run.result = "blocked";
  else if (idle > 180000 && Date.now() - run.changed > 150000) run.result = "idle";
  else if (budget.exhausted) run.result = "budget";
  const evidence = {
    project: test.id,
    openingMessages: run.posted,
    projectApproval: run.projectApproval,
    permissionMs: budget.permissionMs,
    elapsedMs,
    firstTaskMs: run.firstTaskMs,
    firstOutputMs: run.firstOutputMs,
    result: run.result,
    ...state,
    receipts: snapshots,
    accepted: plan?.accepted,
    waiting: plan?.waitingOnYou?.length,
    failures: summary.failed,
  };
  if (!run.result) return;
  if (run.result === "idle" || run.result === "blocked") run.providerStop = hold || providerStop(p.managerCommunication, tasks, records, true);
  evidence.projectId = id;
  evidence.repairs = run.repairs.measure(evidence);
  out({ stage: "repairs", project: test.id, ...evidence.repairs });
  evidence.designs = await collectNativeDesignEvidence(snapshots, async (name, revision) => {
    const path = "/projects/" + id + "/designs/" + name + "?revision=" + revision;
    return api.request(path).then((result) => result.design).catch(() => undefined);
  });
  // Use completed ACP timings for actual provider turns. Dispatch counters
  // are only a safety budget and can include retries or omit Task owners.
  const usage = await api.request("/projects/" + id + "/usage-dashboard?range=all").catch(() => undefined);
  run.evidence = evidence;
  run.metrics = { records: records.filter(r => ["ACP_TURN_TIMING", "ACP_READ_COUNTS", "ACP_TOOL_TIMING", "ACP_TOOL_GROUP", "TASK_ACTIVATION_SLOT_ACQUIRED",
    "MANAGER_MCP_CALL_COMPLETED", "MANAGER_MCP_CALL_REJECTED", "AGENT_TOOL_CALL_FAILED", "MCP_REQUEST_FINISHED",
    "MCP_REQUEST_FAILED", "MCP_LIVE_REQUEST_COMPLETED", "MCP_LIVE_REQUEST_FAILED"].includes(r.code)),
    taskIds: new Set(tasks.map(t => t.id)), usage: usage?.summary };
  // Committed files are available only through the authenticated workspace API.
  // Cache just the files used for the offline comparison, with a per-run bound.
  run.files = new Map();
  const required = [], optional = [];
  for (const row of snapshots) {
    const commit = row.report?.repositoryChanges?.commitSha;
    if (!commit || row.policy !== "workspaceChanges") continue;
    const separateOutput = row.report.files.some(file => file.path.startsWith("output/")) &&
      await workspaceOmitsOutput(api.request, id, commit);
    for (const { path } of row.report.files) {
      const mandatory = /\.(?:html?|blend|glb)$/iu.test(path);
      if (!mandatory && !replayAsset(path)) continue;
      if (separateOutput && path.startsWith("output/")) {
        // Only a verified absence may try this attempt's separate seal after shutdown.
        run.files.set(commit + ":" + path, null);
      } else (mandatory ? required : optional).push({ commit, path });
    }
  }
  // Companion files from an early Task must never crowd out later delivery evidence.
  let remaining = 64 * 1024 * 1024;
  for (const { commit, path } of [...required, ...optional]) {
    const key = commit + ":" + path;
    if (!remaining || run.files.has(key)) continue;
    const bytes = await api
      .request("/projects/" + id + "/workspace/file?" + new URLSearchParams({ commit, path }), undefined, {
        binary: true,
      })
      .catch(() => undefined);
    if (!bytes || bytes.length > remaining) continue;
    remaining -= bytes.length;
    run.files.set(key, bytes);
  }
  if (run.result === "budget" && busy) fail("TEST_BUDGET");
  // Supplemental styles, images and fonts can only help an offline browser load the
  // selected immutable page. Keep them out of the submitted file and evidence map.
  if (run.result === "settled") {
    run.withStatic = await prepareReplayStatics(snapshots, run.files, (commit, path, limit) =>
      api.request("/projects/" + id + "/workspace/file?" + new URLSearchParams({ commit, path }),
        undefined, { replayLimit: limit }), remaining);
  }
}

// Review APIs intentionally omit editable .blend sources and truncate large
// HTML. Inspect only our own stopped fixture's sealed, receipt-bound files.
// The grader then compares the complete bytes with the submitted digests.
async function grade(run, payload) {
  const { id, test, evidence } = run;
  const { records, taskIds, usage } = run.metrics;
  // A turn interrupted by the budget emits its timing and read totals only at shutdown.
  // Keep the original deadline, delivery snapshot and repair outcome fixed.
  if (run.result === "budget") {
    const seen = new Set(records.map(r => r.diagnosticId));
    for (const row of await traces()) {
      if ((row.projectId === id || (row.workItemId && taskIds.has(row.workItemId))) &&
          ["ACP_TURN_TIMING", "ACP_READ_COUNTS", "ACP_TOOL_TIMING", "ACP_TOOL_GROUP"].includes(row.code) && !seen.has(row.diagnosticId)) records.push(row);
    }
  }
  run.efficiency = measureEfficiency(records, run.start, usage, evidence.receipts);
  out({ stage: "efficiency", project: test.id, ...run.efficiency });
  const timing = await turnTimingReport(records);
  Object.assign(evidence, { turns: timing.turns, totalAgentMs: timing.totalAgentMs,
    timing: timing.totals, bottlenecks: timing.bottlenecks });
  check(stopped && id.startsWith("bench-"), "FIXTURE_NOT_STOPPED");
  const replay = async (input, page) => {
    const { PackagedChromiumDesignRenderer } = await import("../../../service/dist/infrastructure/design-render/packaged-chromium-design-renderer.js");
    const renderer = new PackagedChromiumDesignRenderer({
      nodeExecutable: payload.node,
      workerPath: join(payload.runtimeRoot, "browser-runtime", "launchers", "design-render.mjs"),
      stateRoot: join(root, "behavior-replay"),
    });
    return renderer.playtest(run.withStatic?.(input, page) ?? input);
  };
  const score = await evaluateHarnessRun(test, evidence, async (source, path) => {
    if (source.commit) return run.files.get(source.commit + ":" + path);
    const parts = path.replace(/^output\//u, "").split("/");
    check(
      /^[a-f0-9]{64}$/u.test(source.outputRevision) &&
        parts.every((part) => part && !/[.: ]$/u.test(part) && !/[\\:\x00-\x1f]/u.test(part)),
      "INVALID_OUTPUT",
    );
    const file = join(
      root,
      "workspaces/autonomous",
      sha(id).slice(0, 24),
      "project-output/revisions",
      source.outputRevision,
      ...parts,
    );
    check((await realpath(file)).toLowerCase() === file.toLowerCase(), "LINKED_OUTPUT");
    return read(file, 128 * 1024 * 1024);
  }, sealedWorkspaceReader(root, id), replay);
  Object.assign(score, { ...(timing.requestTimings && { requestTimings: timing.requestTimings }),
    ...(timing.browserTimings && { browserTimings: timing.browserTimings }),
    ...(timing.toolActivity && { toolActivity: timing.toolActivity }),
    ...(timing.concurrency && { concurrency: timing.concurrency }), provider, runId: randomUUID(), scenarioDigest: sha(JSON.stringify(test)), repairs: evidence.repairs, efficiency: run.efficiency });
  if (run.providerStop) score.providerStop = run.providerStop;
  if (score.outcome !== "delivery-verified" || score.interactions === "failed") process.exitCode = 1;
  await writeFile(join(root, test.id + ".json"), JSON.stringify(score, null, 2), { flag: "wx" });
  out({ ...score, pendingInteractionChecks: score.featureResults.filter(result => result.status !== "passed").length });
}

async function main() {
  const { values } = parseArgs({
    options: {
      live: { type: "boolean" }, provider: { type: "string" }, cases: { type: "string" },
      "no-auto-approve": { type: "boolean" }, "quiz-name": { type: "string" }, "fish-name": { type: "string" },
    },
  });
  provider = values.provider ?? "codex";
  const live = values.live === true;
  check(live && process.env.LIVE_PROVIDER_TESTS === "1" && providers.has(provider), "LIVE_OPT_IN_REQUIRED");
  const queue = projects.map(test => namedScenario(test, values["quiz-name"], values["fish-name"]))
    .sort((a, b) => Number(!!a.blender) - Number(!!b.blender))
    .filter((test) => !values.cases || values.cases.split(",").includes(test.id));
  check(queue.length && (!values.cases || values.cases.split(",").length === queue.length), "INVALID_CASES");
  // An unattended series can be stopped between projects without killing a running fixture.
  const stopFile = join(repo, "service/.live-evidence", "stop-after-current");
  const stoppedByOperator = async () => lstat(stopFile).then(() => true, error => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  check(!(await stoppedByOperator()), "BENCHMARK_PAUSED");
  stage = "installation";
  const payload = await install();
  try {
    stage = "launch";
    await launch(payload);
    stage = "readiness";
    out({ stage });
    const settings = await api.request("/settings/mcp");
    check(
      !settings.connections.length && settings.bundledServers.some((s) => s.id === sceneId && s.enabled),
      "UNEXPECTED_PROVIDERS",
    );
    out({ stage, provider, enabled: settings.bundledServers.filter((s) => s.enabled).length });
    stage = "projects";
    // Run strictly serially. A still-busy or interrupted project cannot overlap the next project.
    for (const test of queue) {
      if (interrupted) break;
      check(!(await stoppedByOperator()), "BENCHMARK_PAUSED");
      const status = await api.request("/local/service/status");
      check(!status.busy, "TEST_BUSY");
      await start(test, settings, !values["no-auto-approve"]);
      const run = runs.get(test.id);
      while (!run.result && !interrupted) {
        await observe(run);
        if (!run.result) await delay(6000);
      }
      if (run.result !== "settled") process.exitCode = 1;
      if (run.providerStop) {
        out({ stage: "provider-stop", project: test.id, reason: run.providerStop });
        break;
      }
    }
  } finally {
    await close();
    out({ stage: "closed", stopped, seconds: age() });
    // Keep coverage even when a later start or playthrough failed. A missing run cannot
    // silently turn into a successful repair or disappear from the requested cohort.
    if (root) {
      const summary = { provider, ...summarizeRepairBatch(queue, runs) };
      await writeFile(join(root, "repair-summary.json"), JSON.stringify(summary, null, 2), { flag: "wx" });
      out({ stage: "repair-summary", ...summary });
    }
    for (const run of runs.values()) if (run.evidence && run.files) await grade(run, payload);
  }
}
main().catch((error) => {
  out({ stage, error: reason(error), http: error.http });
  process.exitCode = 1;
});
