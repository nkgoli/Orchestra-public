#!/usr/bin/env node
/** Compare a direct CLI repair to one delegated, submitted and settled by a disposable Orchestra service.
 * Fixture setup is outside the stopwatch. No saved project, provider account or network destination is used. */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";

const exec = promisify(execFile);
// Linked checkouts can live under protected roots. A developer may supply an external
// scratch folder for synthetic projects without changing application access rules.
const directory = process.env.ORCHESTRA_BENCHMARK_DIRECTORY || resolve(import.meta.dirname, "../service/.live-evidence");
const projectId = "benchmark-local";
const manifest = "answer.json";
const initial = '{"total":3}\n';
const expected = '{"total":4}\n';
const instructions = 'Correct answer.json to contain {"total":4} followed by a newline. Change no other files.';
const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;
const now = () => new Date().toISOString();
const date = "2026-01-01T00:00:00Z";
const failure = code => Object.assign(new Error(code), { benchmarkCode: code });

/** Emit only controlled reason codes, never child output, filesystem paths, or bridge payloads. */
async function request(url, auth, body, expectedStatus = 200) {
  const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(30_000), headers: {
    ...auth, ...(body === undefined ? {} : { "content-type": "application/json" }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (response.status !== expectedStatus) {
    throw failure(/^[A-Z][A-Z0-9_]{1,80}$/u.test(result?.code) ? result.code : "HTTP_" + response.status);
  }
  return result;
}

async function bounded(promise, timeout) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(failure("SETTLEMENT_TIMEOUT")), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function setup(project, root, modules, files) {
  const { hardenedGitArguments, hardenedGitEnvironment } = modules;
  const env = { ...hardenedGitEnvironment(process.env), GIT_AUTHOR_NAME: "Benchmark", GIT_AUTHOR_EMAIL: "test@orchestra.invalid",
    GIT_COMMITTER_NAME: "Benchmark", GIT_COMMITTER_EMAIL: "test@orchestra.invalid", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const git = async (cwd, ...args) => (await exec("git", hardenedGitArguments(["-C", cwd, ...args]), {
    cwd: root, env, windowsHide: true, timeout: 30_000,
  })).stdout.trim();
  await mkdir(project);
  await git(project, "init", "--quiet", "--initial-branch=main");
  await writeFile(join(project, ".gitattributes"), "* text eol=lf\n");
  await writeFile(join(project, manifest), initial);
  for (let i = 0; i < files; i++) {
    const dir = join(project, "bank", "practice", "math", String(i));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "item.txt"), "fixture " + i + "\n");
  }
  await git(project, "add", "--", ".");
  await git(project, "commit", "-qm", "Synthetic baseline");
  return { git, base: await git(project, "rev-parse", "HEAD") };
}

/** The same independent check, exact commit and initial fault apply to both arms. */
async function repair(cwd, mode, run, git, worker, clock) {
  if (await git(cwd, "rev-parse", "HEAD") !== run.base) throw failure("BASE_MISMATCH");
  const start = performance.now();
  await worker(cwd, mode, run, clock);
  run.workerMs = elapsed(start);
  if (await readFile(join(cwd, manifest), "utf8") !== expected) throw failure("WRONG_RESULT");
  run.verifiedEditMs = elapsed(clock);
  run.firstResultMs ??= run.verifiedEditMs;
  await git(cwd, "add", "--", manifest);
  await git(cwd, "commit", "-qm", "Repair the calculation");
  return git(cwd, "rev-parse", "HEAD");
}

async function verify(project, run, git) {
  if (await git(project, "diff", "--name-only", run.base, "HEAD") !== manifest) throw failure("CHANGED_PATH_MISMATCH");
  if (await git(project, "show", "HEAD:" + manifest) !== expected.trim()) throw failure("COMMIT_MISMATCH");
  if (await readFile(join(project, manifest), "utf8") !== expected) throw failure("CHECKOUT_MISMATCH");
  // The service keeps local workspace metadata in .orchestra. Committed
  // changes there still fail the exact changed-path check above.
  if (await git(project, "status", "--porcelain", "--", ".", ":(exclude).orchestra") !== "") throw failure("UNCLEAN_CHECKOUT");
  run.tree = await git(project, "rev-parse", "HEAD^{tree}");
}

function checkoutTimings(run) {
  return (stage, outcome, durationMs, counts) => {
    if (outcome !== "succeeded") return;
    if (stage === "gitPrepareDirectories") run.directoryMs = durationMs;
    if (stage === "gitMaterializeFiles") {
      run.materializeMs = durationMs;
      run.extractMs = counts?.checkoutIndexMs;
      run.copyMs = counts?.copyFilesMs;
    }
  };
}

/** Synthetic Manager selects one exact owner. Real loopback commands, SQLite ledger, Git custody, submission and settlement. */
async function orchestrate({ project, root, modules, run, git, worker }) {
  const dataRoot = join(root, "data");
  const ready = Promise.withResolvers(), submitted = Promise.withResolvers();
  submitted.promise.catch(() => {}); // A fast failure can arrive before delegate_work returns.
  let context, attempt, clock, serial = 0;
  const custody = new modules.LocalProjectGitWorkspace({
    stateRoot: join(dataRoot, "project-git"), workspaceRoot: join(dataRoot, "workspaces"), now, createId: () => "run-" + ++serial,
  });
  const runtime = await modules.startSidecar({ dataRoot, projectGit: custody, diagnostics: {
    async record(event) {
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") ready.resolve();
    },
  }, workExecutorFactory: async input => {
    context = input;
    return {
      managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Recorded." }) },
      async assign(command) {
        try {
          run.dispatchMs = elapsed(clock);
          const owner = { agentId: command.targetAgentId, lineageId: "lineage:bench", attemptId: "attempt:bench", executorId: "benchmark", fence: 1 };
          const start = performance.now();
          attempt = await custody.allocate({ projectId, workItemId: command.workItemId, agentId: owner.agentId,
            attemptId: owner.attemptId, fence: owner.fence, git: command.managerTask.git }, checkoutTimings(run));
          await custody.activateAttempt(attempt, async () => {});
          run.checkoutMs = elapsed(start);
          return owner;
        } catch (error) { submitted.reject(error); throw error; }
      },
      async execute({ taskContext: task, assignment }) {
        try {
          const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
            executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
              acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } },
          { workspaceRoot: attempt.workspace, continuity: { attemptVersion: 1, assignmentGeneration: task.assignmentGeneration ?? 1,
            leaseId: "lease:benchmark", leaseGeneration: 1, fence: assignment.fence } });
          try {
            const commitSha = await repair(attempt.workspace, run.mode, run, git, worker, clock);
            run.committedMs = elapsed(clock);
            const receipt = await request(new URL("/agent/v1/updates", input.agentBridgeEndpoint()),
              { authorization: "Bearer " + session.bearerToken }, {
                kind: "submission", summary: "Corrected and verified the total.", idempotencyKey: "submit:fixture",
                artifactRefs: [], checkRefs: ["check:total"], evidenceRefs: ["evidence:total"],
                repositoryChanges: { mode: "commit", commitSha }, files: [],
                checks: [{ name: "Exact total", outcome: "passed", required: true, details: "Total equals four", files: [] }],
                selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:total", evidenceRefs: ["evidence:total"] }],
                  evidence: [{ requirementIndex: 0, refs: ["evidence:total"] }] },
              }, 202);
            if (receipt.outcome === "needsWork") throw failure("SUBMISSION_REJECTED");
            run.receiptMs = elapsed(clock);
            submitted.resolve();
          } finally { await input.agentBridge.revoke(assignment.attemptId); }
          return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Verified." };
        } catch (error) { submitted.reject(error); throw error; }
      },
    };
  } });
  try {
    const base = "http://127.0.0.1:" + runtime.port;
    const headers = { "x-orchestra-session": runtime.sessionToken };
    const { selectionId } = await request(base + "/native/project-workspace-selections", headers,
      { mode: "useFolder", selectedPath: project }, 201);
    const agent = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
    await request(base + "/projects", headers, { expectedVersion: 1, idempotencyKey: "bench", workspace: { selectionId },
      project: { id: projectId, name: "Benchmark", organization: "Local", environment: "Development", dataClassification: "local",
        definitionSchemaVersion: 1, team: { manager: agent("lead"), consultants: [agent("worker")] } } }, 201);
    await request(base + "/projects/" + projectId + "/activate", headers);
    await bounded(ready.promise, 30_000);
    const bridge = context.managerContextBridge;
    const session = bridge.provision({ projectId, projectRevision: (await context.loadProject(projectId)).revision,
      agentId: "lead", workspaceRoot: project, runtimeKind: "codex-cli" });
    await bridge.activate(session.subjectId, { sourceMessageId: "message:bench", attemptId: "manager:bench",
      contextReceiptId: "receipt:bench", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const call = (name, args) => request(new URL("/agent/v1/manager/" + name, context.agentBridgeEndpoint()),
      { authorization: "Bearer " + session.bearerToken }, { requestId: "request:bench:" + ++serial, arguments: args });
    clock = performance.now();
    run.setupMs = elapsed(run.started);
    const { taskIds } = await call("delegate_work", { title: "Repair total", objective: instructions,
      assignments: [{ ref: "repair", profileId: "worker", title: "Correct the calculation", instructions, kind: "implementation",
        artifactPolicy: "workspaceChanges", paths: [manifest], acceptanceCriteria: ["Total equals four"], evidenceRequirements: ["Verify result"] }] });
    await bounded(submitted.promise, 120_000);
    const cutoff = performance.now() + 30_000;
    while ((await call("get_work", { workItemId: taskIds[0] })).work.state !== "CLOSED") {
      if (performance.now() >= cutoff) throw failure("TASK_NOT_CLOSED");
      await sleep(60);
    }
    run.closedMs = elapsed(clock);
    await verify(project, run, git);
    run.elapsedMs = elapsed(clock);
  } finally { await runtime.close(); }
}

/** Exercise a real child CLI in both arms without a model download or credentials. */
async function localWorker(cwd) {
  await exec(process.execPath, ["-e",
    "const fs=require('node:fs'); if(fs.readFileSync('answer.json','utf8')!==process.argv[1])process.exit(1);" +
    "fs.writeFileSync('answer.json',process.argv[2])", initial, expected], { cwd, windowsHide: true, timeout: 15_000 });
}

export function summarize(runs) {
  return Object.fromEntries(["direct", "orchestra"].map(mode => {
    const samples = runs.filter(run => run.mode === mode);
    const successful = samples.filter(run => run.accepted).map(run => run.elapsedMs).sort((a, b) => a - b);
    const middle = Math.floor(successful.length / 2);
    const median = successful.length === 0 ? null : (successful[middle] + successful[Math.ceil(successful.length / 2) - 1]) / 2;
    return [mode, { attempted: samples.length, accepted: successful.length, medianAcceptedMs: median }];
  }));
}

/** Separately measure fresh allocation, joining one request and a retained retry.
 * No synthetic activity or extra receipt is added to the timed sidecar run. */
async function probeCheckouts({ root, project, modules, run }) {
  let next = 0;
  const custody = new modules.LocalProjectGitWorkspace({
    stateRoot: join(root, "private"), workspaceRoot: join(root, "workspaces"), now, createId: () => "probe-" + ++next,
  });
  const binding = await custody.prepareProject({ projectId, repositoryId: "repo", repositoryGeneration: 1,
    sourceKind: "git", sourceRoot: project });
  const owner = { projectId, workItemId: "task:first", agentId: "worker-a", attemptId: "first", fence: 1,
    git: { repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration, baseCommit: binding.currentCommit,
      operation: "work", sharedCheckout: "request:probe" } };
  const start = performance.now();
  const first = await custody.allocate(owner, checkoutTimings(run));
  run.freshMs = elapsed(start);
  await writeFile(join(first.workspace, manifest), expected);
  const joining = performance.now();
  const sibling = await custody.allocate({ ...owner, workItemId: "task:second", agentId: "worker-b", attemptId: "second" });
  run.joinMs = elapsed(joining);
  const retry = performance.now();
  const retained = await custody.recoverAttempt({ ...owner, attemptId: "retry", fence: 2, predecessor: first, excludeOutput: true });
  run.resumeMs = elapsed(retry);
  if (sibling.workspace !== first.workspace || retained.workspace !== first.workspace ||
      await readFile(join(retained.workspace, manifest), "utf8") !== expected ||
      await readFile(join(project, manifest), "utf8") !== initial) throw failure("CUSTODY_MISMATCH");
}

export async function benchmark({ rounds = 1, files = 0, build = "service/dist", worker = localWorker, checkouts = false } = {}) {
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100 ||
      !Number.isSafeInteger(files) || files < 0 || files > 10000) throw failure("INVALID_BENCHMARK_OPTIONS");
  const load = path => import(pathToFileURL(resolve(import.meta.dirname, "..", build, path)).href);
  const modules = { ...await load("composition/sidecar/runtime.js"), ...await load("infrastructure/runtime/local-project-git-workspace.js"),
    ...await load("infrastructure/runtime/hardened-git.js") };
  await mkdir(directory, { recursive: true });
  const parent = await realpath(directory);
  const runs = [];
  for (let round = 0; round < rounds; round++) {
    for (const mode of checkouts ? ["checkout"] : round % 2 ? ["orchestra", "direct"] : ["direct", "orchestra"]) {
      const root = await mkdtemp(join(parent, "outcome-"));
      const project = join(root, "repo");
      const run = { round: round + 1, mode, accepted: false };
      runs.push(run);
      run.started = performance.now();
      try {
        const { git, base } = await setup(project, root, modules, files);
        run.base = base;
        if (checkouts) await probeCheckouts({ project, root, modules, run });
        else if (mode === "direct") {
          const clock = performance.now();
          run.setupMs = elapsed(run.started);
          await repair(project, mode, run, git, worker, clock);
          run.committedMs = elapsed(clock);
          await verify(project, run, git);
          run.elapsedMs = elapsed(clock);
        } else await orchestrate({ project, root, modules, run, git, worker });
        run.accepted = true;
      } catch (error) {
        run.reason = error.benchmarkCode ?? "BENCHMARK_EXECUTION_FAILED";
      } finally {
        run.includingSetupAndCloseMs = elapsed(run.started);
        delete run.started;
        const actual = await realpath(root), name = relative(parent, actual);
        if (isAbsolute(name) || actual !== root || !/^outcome-[a-zA-Z0-9]+$/u.test(name)) throw failure("FIXTURE_PATH_CHANGED");
        await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
    if (checkouts) continue;
    const pair = runs.slice(-2);
    if (pair.every(run => run.accepted) && (pair[0].base !== pair[1].base || pair[0].tree !== pair[1].tree)) {
      for (const run of pair) { run.accepted = false; run.reason = "PAIRED_TREE_MISMATCH"; }
    }
  }
  if (checkouts) return { schema: "orchestra.checkout-probe.v1", files, rounds, runs };
  return { schema: "orchestra.outcomes.v1", worker: worker === localWorker ? "node-fixture" : "custom", files, rounds,
    summary: summarize(runs), runs };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { rounds: { type: "string" }, files: { type: "string" }, build: { type: "string" },
    checkouts: { type: "boolean" }, opencode: { type: "string" } } });
  if (values.checkouts && values.opencode !== undefined) throw failure("INVALID_BENCHMARK_OPTIONS");
  const worker = values.opencode === undefined ? undefined
    : (await import("./outcome-opencode.mjs")).createOpenCodeWorker(resolve(values.opencode));
  const result = await benchmark({ rounds: Number(values.rounds ?? 1), files: Number(values.files ?? 0), build: values.build,
    checkouts: values.checkouts, worker });
  if (worker) result.worker = "opencode-loopback";
  console.log(JSON.stringify(result, null, 2));
  if (result.runs.some(run => !run.accepted)) process.exitCode = 1;
}
