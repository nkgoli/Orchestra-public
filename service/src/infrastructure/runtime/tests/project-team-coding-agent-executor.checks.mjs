// Verifies team CLI routing, Manager turns, consultant work, and continuity.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { operatorAuthorityDigest, operatorDigest } from "../../../../dist/infrastructure/runtime/operator-continuation-record.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import process from "node:process";
import { FakeAgentProcessOwnership, FakeProjectReadContextBridge, FakeProjectGitWorkspace } from "../../../../../testkit/src/index.mjs";
import {
  executeCodingAgentManagerTurn,
  PersistentCodingAgentSessionError,
  ProjectTeamCodingAgentExecutor,
  ProjectTeamCodingAgentBindingError,
  remoteExecutionMatchesAgent,
  resolveProjectTeamCodingAgentBinding,
  requireAssignedProjectAgent,
} from "../../../../dist/infrastructure/index.js";
import { AgentExecutionPausedError } from "../../../../dist/application/index.js";
import { ExecutionFailureError, ManagerSessionPreparationError } from "../../../../dist/ports/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { WorkspaceSnapshotEvidenceBoundError } from "../../../../dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import { LocalTaskRuntimeRecoveryStore } from "../../../../dist/infrastructure/runtime/local-task-runtime-recovery-store.js";
import { providerProfileDigest } from "../../../../dist/infrastructure/runtime/local-coding-agent-work-executor.js";
import { MUSE_CODE_CLI_CONFIGURATION_DIGEST } from "../../../../dist/infrastructure/runtime/coding-agent-discovery.js";

/** Exercise retained linked-file reads without starting, preparing or restoring any runtime. */
export async function verifyLinkedTaskFileContract() {
  await assertContractCase("P10REPORTLINKS-01/UI-120/UI-173/NFR-SEC-001: a cold reader opens only the exact retained Task's text and never resumes or reconstructs it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-linked-task-report-")));
    const projectId = "project:linked-reports", workItemId = "task:retained-report";
    const hash = value => createHash("sha256").update(value).digest("hex");
    const attemptId = "local-00000000-0000-4000-8000-000000000001";
    const projectRoot = join(root, hash(projectId).slice(0, 24));
    const workspace = join(projectRoot, hash("profile.sub-1234").slice(0, 16), attemptId);
    const reportPath = join(workspace, "evidence", "topic", "REPORT.md");
    const content = "# Saved report\nA retained finding with résumé and Ω.\n";
    const assignment = { agentId: "profile.sub-1234", attemptId, lineageId: "lineage:report", executorId: "fixture", fence: 1 };
    const packet = { schemaVersion: "orchestra.task-runtime-recovery.v1", projectId, workItemId, assignment, phase: "terminal",
      updatedAt: "2026-11-15T12:00:00.000Z", input: { projectId, workItemId, assignment },
      workspace: { path: workspace, leaseId: `workspace-lease:${attemptId}:1`, outputBinding: "none" },
      prepared: { task: { workItemId, scope: { projectId, tenantId: "local" } }, resolved: {}, prompt: "private prompt must stay private",
        clientTurnId: "turn:retained", wallClockMs: 60000 } };
    const current = join(projectRoot, "task-recovery", hash(workItemId), "current.json");
    const store = new LocalTaskRuntimeRecoveryStore(join(projectRoot, "task-recovery"), projectId);
    let runtimeOperations = 0;
    const unavailable = () => { runtimeOperations++; throw new Error("A file read must not invoke runtime or clock operations"); };
    const executor = () => new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {}, now: unavailable,
      loadProject: async id => id === projectId ? { id: projectId } : undefined,
      profile: unavailable, persistentSessionFactory: { open: unavailable }, assertExecutionRunning: unavailable });
    try {
      await mkdir(join(workspace, "evidence", "topic"), { recursive: true });
      await writeFile(reportPath, content);
      await writeFile(join(workspace, "evidence", "topic", "REPORT.markdown"), content);
      await writeFile(join(workspace, "evidence", "topic", "note.txt"), "Plain note.");
      await store.write(packet); await rm(current);
      const cold = executor();
      const file = await cold.readLinkedTaskFile({ projectId, reference: reportPath });
      assert.deepEqual(file, { relativePath: "evidence/topic/REPORT.md", content, mediaType: "text/markdown", language: "markdown",
        byteLength: Buffer.byteLength(content), truncated: false });
      assert.equal((await executor().readLinkedTaskFile({ projectId, reference: reportPath })).content, content, "a new executor needs no in-memory attempt lease");
      assert.equal((await cold.readLinkedTaskFile({ projectId, reference: join(workspace, "evidence", "topic", "REPORT.markdown") })).mediaType, "text/markdown");
      assert.deepEqual(await cold.readLinkedTaskFile({ projectId, reference: join(workspace, "evidence", "topic", "note.txt") }),
        { relativePath: "evidence/topic/note.txt", content: "Plain note.", mediaType: "text/plain", language: "text", byteLength: 11, truncated: false });
      assert.equal(existsSync(current), false, "reading immutable custody never recreates the current pointer");
      const outside = join(root, "outside"); await mkdir(outside); await writeFile(join(outside, "secret.md"), "outside-private");
      await symlink(outside, join(workspace, "linked"), "junction");
      await writeFile(join(workspace, "nul.md"), Buffer.from([65, 0, 66]));
      await writeFile(join(workspace, "invalid.md"), Buffer.from([0xff]));
      await writeFile(join(workspace, "large.md"), Buffer.alloc(1024 * 1024 + 1, 65));
      const otherAttempt = "local-00000000-0000-4000-8000-000000000002";
      const reference = reportPath.split("\\").join("/");
      const invalid = [
        join(outside, "secret.md"), reference.replace(attemptId, otherAttempt), `${reference}/more.md`,
        `${reference.slice(0, reference.lastIndexOf("/"))}/../REPORT.md`, `${reference}?token=private`, `file://${reference}`,
        reference.replace("REPORT.md", "other.json"), join(workspace, "missing.md"), join(workspace, "linked", "secret.md"),
        join(workspace, "nul.md"), join(workspace, "invalid.md"), join(workspace, "large.md"), join(workspace, otherAttempt, "report.md"),
        join(root, "wrong-prefix", attemptId, "REPORT.md"),
      ];
      for (const candidate of invalid) assert.equal(await cold.readLinkedTaskFile({ projectId, reference: candidate }), undefined, candidate);
      assert.equal(await cold.readLinkedTaskFile({ projectId: "other-project", reference: reportPath }), undefined);
      assert.equal(runtimeOperations, 0, "report viewing creates no runtime, execution, timestamp or retry operation");
      assert.equal(await readFile(reportPath, "utf8"), content);
      assert.equal(existsSync(current), false, "all refusals leave missing recovery state unchanged");
      const retained = `${workspace}-retained`;
      await rename(workspace, retained); await symlink(retained, workspace, "junction");
      assert.equal(await cold.readLinkedTaskFile({ projectId, reference: reportPath }), undefined, "a replaced workspace root cannot retarget retained custody through a link");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await verifyLinkedTaskFileContract();
  const manager = {
    id: "maya",
    name: "Maya",
    role: "Project Manager",
    color: "#7568e8",
    runtimeKind: "codex-cli",
  };
  const developer = {
    id: "eli",
    name: "Eli",
    role: "Software Engineer",
    color: "#34a06f",
    runtimeKind: "claude-code-cli",
  };
  const quality = {
    id: "quinn",
    name: "Quinn",
    role: "Quality Engineer",
    color: "#d38b35",
    runtimeKind: "codex-cli",
  };
  const researcher = {
    id: "rhea",
    name: "Rhea",
    role: "Research and source verification",
    color: "#388fad",
    runtimeKind: "claude-code-cli",
  };

  const project = (team, revision = 4) => ({
    id: "project-alpha",
    name: "Project Alpha",
    organization: "Local",
    environment: "Development",
    dataClassification: "local",
    definitionSchemaVersion: 1,
    definition: {
      schemaVersion: 1,
      projectName: "Project Alpha",
      agents: [],
      workflows: [],
      policyRefs: [],
      providerRefs: [],
      channels: [],
    },
    team,
    revision,
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  });

  const profile = (runtimeKind, configuredModel = "default") => ({
    runtimeKind,
    program: `C:/fake/${runtimeKind}.exe`,
    target: {
      runtimeKind,
      packageOrBinaryVersion: "1",
      configurationDigest: `sha256:${"0".repeat(64)}`,
      configuredModel,
      declaredProtocolVersion: "orchestra.external-runtime.v1",
    },

    // Returns the profile bound to the explicitly selected model.
    withConfiguredModel(model) {
      return profile(runtimeKind, model);
    },

    // Builds the Task prompt for this contract case.
    buildTaskPrompt() {
      throw new Error("not executed");
    },
  });

  await assertContractCase("FR-RUNTIME-008/NFR-PERF-001: assignment times reached workspace steps without waiting for diagnostics", { timeout: 10000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-assign-timing-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const registered = project({ manager, consultants: [developer] });
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const stalledSink = new Promise(() => {});
    const observations = [];
    let time = 0;
    const gitFailure = new Error("private path and contents must never appear in timing");
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {},
      now: () => new Date(time).toISOString(), profile, loadProject: async () => registered,
      ensureRuntimeReady: async () => { entered.resolve(); await gate.promise; },
      projectGit: { async allocate(input, observe) {
        observe("gitReadTree", "started"); time += 50;
        observe("gitReadTree", "failed", 50);
        throw gitFailure;
      } },
      diagnostics: { record(event) {
        if (event.code === "TASK_WORKSPACE_PREPARATION_STAGE") observations.push(event);
        if (event.stage === "workspacePreparation:loadTeam") throw new Error("observer unavailable");
        return stalledSink;
      } },
      persistentSessionFactory: { open: () => assert.fail("assign must not start a model") },
    });
    const work = { tenantId: "tenant:local", projectId: registered.id, journeyId: "journey:timing",
      targetAgentId: developer.id, taskId: "task:timing", workItemId: "task:timing", assignmentGeneration: 2,
      workKind: "implementation", planVersion: consultantPlan(registered.id),
      managerTask: { ...managerTask("implementation"), action: "work", artifactPolicy: "evidenceOnly" } };
    const outcomes = stage => observations.filter(event => event.stage === "workspacePreparation:" + stage);
    const assignment = executor.assign(work);
    await entered.promise;
    assert.deepEqual(outcomes("waitForRuntime").map(event => event.outcome), ["started"]);
    time += 87000;
    gate.resolve();
    const prepared = await assignment;
    assert.equal(outcomes("waitForRuntime")[1].durationMs, 87000);
    assert.equal(outcomes("resolveExecutor")[1].outcome, "succeeded");
    assert.equal(outcomes("readRecovery")[0].attemptId, prepared.attemptId);
    assert.equal(outcomes("installInstructions")[1].outcome, "succeeded");
    assert.deepEqual(outcomes("allocateGitWorkspace"), []);
    observations.length = 0;
    await assert.rejects(executor.assign({ ...work, managerTask: { ...work.managerTask, git: {} } }), err => err === gitFailure);
    assert.deepEqual(outcomes("gitReadTree").map(event => event.outcome), ["started", "failed"]);
    assert.equal(outcomes("gitReadTree")[1].durationMs, 50);
    assert.equal(outcomes("allocateGitWorkspace")[1].outcome, "failed");
    assert.equal(outcomes("gitReadTree")[1].attemptId, outcomes("allocateGitWorkspace")[1].attemptId);
    assert.notEqual(outcomes("gitReadTree")[1].attemptId, prepared.attemptId);
    assert.deepEqual(outcomes("installInstructions"), []);
    for (const event of observations) {
      assert.equal(event.projectId, registered.id);
      assert.equal(event.workItemId, work.workItemId);
      assert.equal(event.assignmentGeneration, "2");
      assert.equal(event.correlationId, work.journeyId);
    }
    assert.ok(!JSON.stringify(observations).includes(gitFailure.message));
  });

  await assertContractCase("FR-RUNTIME-002/008/UI-165: waiting for Ollama never delays the Manager and ends on readiness or expiry", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-ollama-startup-"));
    const tiny = { ...developer, runtimeKind: "ollama-local", configuredModel: "deepseek-v4.1-flash:1017:cloud" };
    const registered = project({ manager, consultants: [tiny] });
    let waiting = false, available = false, admissions = 0, turns = 0;
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {},
      now: () => "2026-11-07T17:00:00.000Z", loadProject: async () => registered,
      profile: kind => kind === "ollama-local" && !available ? undefined : profile(kind),
      ensureRuntimeReady: async kind => { if (kind === "ollama-local") { admissions++; if (!available) { waiting = true; throw new Error("PROJECT_RUNTIME_OLLAMA_WAITING"); } } },
      runtimeWaiting: kind => kind === "ollama-local" && waiting,
      runtimeAvailable: kind => kind !== "ollama-local" || available,
      persistentSessionFactory: { open: config => ({ runtimeKind: config.profile.runtimeKind, async prepare() {},
        async runTurn() { turns++; assert.fail("startup cannot dispatch model work"); }, async close() {} }) },
    });
    t.after(async () => { await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true }); });
    await executor.prepare(registered.id, "roster");
    const observed = () => executor.observeReadiness(registered.id);
    assert.equal(observed().state, "ready", "a local provider starting late cannot hold the Manager's readiness");
    assert.deepEqual(observed().agents.find(agent => agent.agentId === tiny.id), {
      agentId: tiny.id, name: tiny.name, role: "consultant", state: "starting", observedAt: "2026-11-07T17:00:00.000Z",
      reasonCode: "PROJECT_RUNTIME_OLLAMA_WAITING" });
    await executor.prepare(registered.id, "roster"); assert.equal(admissions, 1, "unrelated readiness changes cannot hammer the waiting server");
    waiting = false;
    assert.equal(observed().agents.find(agent => agent.agentId === tiny.id).state, "failed", "an expired wait cannot leave a spinner");
    assert.equal(observed().agents.find(agent => agent.agentId === tiny.id).reasonCode, "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
    available = true;
    assert.equal(observed().agents.find(agent => agent.agentId === tiny.id).state, "starting", "successful admission cannot flash a stale failure before profile preparation");
    await executor.prepare(registered.id, "roster");
    assert.equal(observed().agents.find(agent => agent.agentId === tiny.id).state, "ready");
    assert.equal(observed().agents.find(agent => agent.agentId === tiny.id).reasonCode, undefined);
    assert.equal(turns, 0);
  });

  await assertContractCase("FR-RUNTIME-008/PM-125: an owner's read-only analysis is isolated, bound to the exact provider and admitted once", { timeout: 10000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-helper-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const owner = { ...developer, runtimeKind: "codex-cli", executionBackendId: "acp-runtime",
      providerProfileId: "provider-profile:chosen", configuredModel: "chosen-model", configuredReasoningEffort: "high",
      configuredSpeed: "fast", experimentalContextManagement: true };
    const registered = project({ manager, consultants: [owner] });
    const ownerId = owner.id + ".sub-0123456789ab";
    const bindingDigest = providerProfileDigest({ ...owner, profile: profile(owner.runtimeKind, owner.configuredModel) });
    const controller = new AbortController();
    const input = { projectId: registered.id, projectRevision: registered.revision, ownerId, bindingDigest,
      workItemId: "task:owner", attemptId: "attempt:owner", position: 1, question: "Compare the two supplied approaches.",
      timeoutMs: 38000, signal: controller.signal, assertCurrent() {} };
    const reader = new FakeProjectReadContextBridge(), opened = [], turns = [], closed = [], interrupted = [];
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    let budgetReached = false;
    const create = () => new ProjectTeamCodingAgentExecutor({
      assertHelperBudget: async () => { if (budgetReached) throw new Error("PROJECT_BUDGET_REACHED"); },
      executionRoot: root, now: () => registered.updatedAt, loadProject: async () => registered, profile,
      parentEnvironment: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "private",
        ORCHESTRA_MANAGER_COMMANDS: "private", ORCHESTRA_TASK_SCRATCH_DIRECTORY: root, OPENAI_API_KEY: "private" },
      executionBackendAvailable: () => true,
      providerBindingAvailable: async () => true,
      blockedMcpServers: async () => ["disabled-server"],
      projectReadContextBridge: reader,
      agentBridge: { async provision() { assert.fail("an analyst cannot receive the owner's Task bridge"); } },
      persistentSessionFactory: { open(config) {
        opened.push(config);
        return { runtimeKind: config.profile.runtimeKind,
          async runTurn(turn) {
            turns.push(turn);
            if (turns.length === 1) {
              entered.resolve();
              await finish.promise;
            }
            return { finalMessage: "x".repeat(9000), usage: { inputTokens: 41, outputTokens: 19, totalCostMicros: 95 } };
          },
          async interrupt() { interrupted.push(config.cwd); },
          async close() { closed.push(config.cwd); },
        };
      } },
    });
    const executor = create();
    await assert.rejects(executor.analyzeForOwner({ ...input, projectRevision: input.projectRevision + 1 }), /TASK_HELPER_BINDING_CHANGED/);
    for (const changed of [{ profile: profile(owner.runtimeKind, "wrong-model") }, { providerProfileId: "provider-profile:other" }]) {
      const stale = providerProfileDigest({ ...owner, profile: profile(owner.runtimeKind, owner.configuredModel), ...changed });
      await assert.rejects(executor.analyzeForOwner({ ...input, bindingDigest: stale }), /TASK_HELPER_BINDING_CHANGED/);
    }
    await assert.rejects(executor.analyzeForOwner({ ...input, ownerId: manager.id,
      bindingDigest: providerProfileDigest({ profile: profile(manager.runtimeKind) }) }), /TASK_HELPER_BINDING_CHANGED/);
    const remote = { ...owner, executionBackendId: "remote:host" };
    registered.team.consultants = [remote];
    await assert.rejects(executor.analyzeForOwner({ ...input, bindingDigest: providerProfileDigest({
      ...remote, profile: profile(remote.runtimeKind, remote.configuredModel) }) }), /TASK_HELPER_BINDING_CHANGED/);
    registered.team.consultants = [owner];
    await assert.rejects(executor.analyzeForOwner({ ...input, assertCurrent() { throw new Error("OWNER_CHANGED"); } }), /OWNER_CHANGED/);
    assert.equal(opened.length, 0, "stale calls cannot start a session or consume the position");
    budgetReached = true;
    await assert.rejects(executor.analyzeForOwner(input), /PROJECT_BUDGET_REACHED/);
    budgetReached = false;
    const running = executor.analyzeForOwner(input);
    try {
      await Promise.race([entered.promise, running]);
      await assert.rejects(executor.analyzeForOwner(input), /TASK_HELPER_ALREADY_ATTEMPTED/);
    } finally { finish.resolve(); }
    assert.deepEqual(await running, { answer: "x".repeat(8192), inputTokens: 41, outputTokens: 19, costMicros: 95 });
    const config = opened[0], turn = turns[0];
    assert.equal(config.profile.runtimeKind, owner.runtimeKind);
    assert.equal(config.profile.target.configuredModel, owner.configuredModel);
    assert.equal(config.providerProfileId, owner.providerProfileId);
    assert.equal(config.executionBackendId, owner.executionBackendId);
    assert.equal(config.reasoningEffort, owner.configuredReasoningEffort);
    assert.equal(config.speed, owner.configuredSpeed);
    assert.equal(config.experimentalContextManagement, true);
    assert.equal(config.authority.logicalAgentId, ownerId);
    assert.equal(config.authority.projectId, registered.id);
    assert.notEqual(config.authority.taskId, input.workItemId);
    assert.notEqual(config.authority.attemptId, input.attemptId);
    assert.equal(config.authority.correlationId, input.attemptId);
    assert.equal(config.sandbox, "read-only");
    assert.equal(config.includeAttemptBridgeAuthority, false);
    assert.deepEqual(config.blockedMcpServers, ["disabled-server"]);
    assert.deepEqual(reader.observations, []);
    assert.deepEqual(config.env, {});
    for (const key of ["additionalReadableDirectories", "additionalWritableDirectories", "providerConversation", "gitWorkspace"])
      assert.equal(config[key], undefined, key);
    assert.ok(relative(root, config.cwd) && !relative(root, config.cwd).startsWith("..") && !isAbsolute(relative(root, config.cwd)));
    assert.deepEqual(await readdir(config.cwd), [], "the exclusive admission folder contains no Task files or credentials");
    assert.equal(turn.timeoutMs, input.timeoutMs);
    assert.equal(turn.clientTurnId, config.authority.attemptId);
    assert.match(turn.prompt, /read-only/u);
    assert.ok(turn.prompt.endsWith(input.question));
    await assert.rejects(create().analyzeForOwner({ ...input, question: "Changed text" }), /TASK_HELPER_ALREADY_ATTEMPTED/);
    assert.equal(opened.length, 1, "lost answers and restarts cannot repeat the same analysis");
    await executor.analyzeForOwner({ ...input, position: 2 });
    assert.notEqual(opened[1].cwd, config.cwd);
    assert.notEqual(opened[1].authority.attemptId, config.authority.attemptId);

    // A helper must use the same billing account as its owner, even when the model is unchanged.
    const claude = { ...owner, runtimeKind: "claude-code-cli" };
    const claudeRuntime = { ...claude, profile: profile(claude.runtimeKind, claude.configuredModel) };
    const billing = { kind: "bedrock", region: "us-east-1", awsProfile: "test-account" };
    registered.team.consultants = [{ ...claude, billing }];
    const next = { ...input, attemptId: "attempt:claude", bindingDigest: providerProfileDigest(claudeRuntime) };
    assert.equal(providerProfileDigest({ ...claudeRuntime, billing: { kind: "subscription" } }), next.bindingDigest);
    await assert.rejects(executor.analyzeForOwner(next), /TASK_HELPER_BINDING_CHANGED/);
    assert.equal(opened.length, 2);
    await executor.analyzeForOwner({ ...next, bindingDigest: providerProfileDigest({ ...claudeRuntime, billing }) });
    assert.deepEqual(opened[2].billing, billing);
    controller.abort();
    assert.deepEqual(interrupted, [], "settled sessions remove their cancellation listeners");
    assert.deepEqual(closed, opened.map(value => value.cwd));
  });

  await assertContractCase("FR-RUNTIME-008: owner analysis cancels only the helper and discards stale, empty and failed answers", { timeout: 10000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-helper-cancel-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const registered = project({ manager, consultants: [developer] });
    const bindingDigest = providerProfileDigest({ profile: profile(developer.runtimeKind) });
    for (const [position, mode] of ["early", "cancel", "stale", "empty", "failure"].entries()) {
      const controller = new AbortController(), events = [], entered = Promise.withResolvers(), finish = Promise.withResolvers();
      const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, now: () => registered.updatedAt,
        profile, loadProject: async () => registered, parentEnvironment: {},
        persistentSessionFactory: { open() {
          events.push("open");
          return { runtimeKind: developer.runtimeKind,
            async runTurn() {
              events.push("run");
              entered.resolve();
              if (mode === "cancel") await finish.promise;
              if (mode === "failure") throw new Error("MODEL_FAILED");
              return { finalMessage: mode === "empty" ? "   " : "Late answer" };
            },
            // A provider can reject interruption and leave its turn pending until the session closes.
            async interrupt() { events.push("interrupt"); throw new Error("INTERRUPT_REJECTED"); },
            async close() { events.push("close"); finish.resolve(); },
          };
        } },
      });
      const request = { projectId: registered.id, projectRevision: registered.revision, ownerId: developer.id, bindingDigest,
        workItemId: "task:owner", attemptId: "attempt:owner", position, question: "Check the excerpt.", timeoutMs: 1000,
        signal: controller.signal, assertCurrent() { if (mode === "stale" && events.includes("run")) throw new Error("OWNER_CHANGED"); } };
      if (mode === "early") controller.abort();
      const running = executor.analyzeForOwner(request);
      if (mode === "cancel") {
        await Promise.race([entered.promise, running]);
        controller.abort();
      }
      await assert.rejects(running, mode === "stale" ? /OWNER_CHANGED/ : mode === "failure" ? /MODEL_FAILED/ :
        mode === "empty" ? /TASK_HELPER_EMPTY_ANSWER/ : { name: "AbortError" });
      controller.abort();
      assert.deepEqual(events, mode === "early" ? [] : mode === "cancel" ? ["open", "run", "interrupt", "close"] : ["open", "run", "close"]);
      if (mode !== "early") await assert.rejects(executor.analyzeForOwner({ ...request, signal: new AbortController().signal, assertCurrent() {} }),
        /TASK_HELPER_ALREADY_ATTEMPTED/);
    }
  });

  for (const base of [developer, manager]) await assertContractCase(
    `FR-RUNTIME-008/PM-125: two isolated helpers inherit the verified ${base.id} Task owner's profile`, { timeout: 10000 }, async t => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-owner-helpers-")));
      t.after(() => rm(root, { recursive: true, force: true }));
      const copies = [join(root, "first"), join(root, "second")];
      await Promise.all(copies.map(path => mkdir(path)));
      const owner = { ...base, executionBackendId: "acp-runtime", providerProfileId: "provider-profile:owner",
        configuredModel: "owner-model", configuredReasoningEffort: "high", configuredSpeed: "fast",
        experimentalContextManagement: true, roleInstructions: "Check edge conditions.",
        ...(base === developer ? { billing: { kind: "bedrock", region: "us-east-1", awsProfile: "test-account" } } : {}) };
      const registered = project(base === manager ? { manager: owner, consultants: [] } : { manager, consultants: [owner, quality] });
      const binding = { ...owner, profile: profile(owner.runtimeKind, owner.configuredModel) };
      const request = { projectId: registered.id, projectRevision: registered.revision, ownerId: owner.id + ".sub-0123456789ab",
        bindingDigest: providerProfileDigest(binding), profileId: owner.id, workItemId: "task:owner", attemptId: "attempt:owner",
        mode: "implement", instructions: "Fix the lookup.", timeoutMs: 30000, signal: t.signal, assertCurrent() {} };
      const opened = [], probes = [], measurements = [];
      const executor = new ProjectTeamCodingAgentExecutor({
        diagnostics: { async record(event) {
          if (event.code === "TASK_HELPER_TURN") measurements.push(event);
          return { diagnosticId: "diagnostic:test" };
        } },
        executionRoot: root, now: () => registered.updatedAt, loadProject: async () => registered, profile, parentEnvironment: {},
        executionBackendAvailable: () => true,
        providerBindingAvailable: async id => { probes.push(id); return id === owner.providerProfileId; },
        persistentSessionFactory: { open(config) {
          opened.push(config);
          return { async runTurn(turn) {
            assert.match(turn.prompt, /Check edge conditions/u);
            assert.equal(turn.clientTurnId, config.authority.attemptId);
            return { finalMessage: "Done." };
          }, async close() {} };
        } },
      });
      const jobs = copies.map((cwd, position) => ({ ...request, cwd, position, paths: [`lib/${position}.ts`] }));
      const stale = providerProfileDigest({ ...binding, providerProfileId: "provider-profile:other" });
      await assert.rejects(executor.implementForOwner({ ...jobs[0], bindingDigest: stale }), /TASK_HELPER_BINDING_CHANGED/);
      if (base === manager)
        await assert.rejects(executor.implementForOwner({ ...jobs[0], ownerId: manager.id }), /TASK_HELPER_BINDING_CHANGED/);
      assert.equal(opened.length, 0);
      probes.length = 0;
      assert.deepEqual(measurements, [], "rejected bindings never count as helper starts");
      await Promise.all(jobs.map(job => executor.implementForOwner(job)));
      assert.equal(measurements.length, 4);
      assert.equal(new Set(measurements.map(event => event.runId)).size, 2);
      for (const event of measurements) {
        assert.equal(event.operationId, owner.id);
        assert.equal(event.workItemId, request.workItemId);
        assert.equal(event.stage, "implement");
        assert.equal(event.durationMs === undefined, event.outcome === "started");
        assert.doesNotMatch(JSON.stringify(event), /Fix the lookup|Check edge conditions|Done\.|lib\//);
      }
      assert.deepEqual(probes, [owner.providerProfileId, owner.providerProfileId], "each helper resolves the owner only once");
      assert.deepEqual(new Set(opened.map(config => config.cwd)), new Set(copies));
      assert.notEqual(opened[0].authority.attemptId, opened[1].authority.attemptId);
      for (const config of opened) {
        assert.equal(providerProfileDigest(config), request.bindingDigest);
        assert.equal(config.reasoningEffort, owner.configuredReasoningEffort);
        assert.equal(config.speed, owner.configuredSpeed);
        assert.equal(config.role, "consultant");
        assert.equal(config.authority.logicalAgentId, owner.id);
        assert.equal(config.helperOwner.agentId, request.ownerId);
        assert.equal(config.includeAttemptBridgeAuthority, false);
        assert.equal(config.providerConversation, undefined);
      }
    });

  await assertContractCase("FR-RUNTIME-008/PM-125: a recruited consultant uses its own account and a private source copy", async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-recruited-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, "private");
    await mkdir(cwd);
    const helper = { ...quality, providerProfileId: "provider-profile:chosen", configuredModel: "chosen-model",
      configuredReasoningEffort: "high", configuredSpeed: "fast", roleInstructions: "Check edge conditions." };
    const registered = project({ manager, consultants: [developer, helper] });
    const input = { projectId: registered.id, projectRevision: registered.revision, ownerId: developer.id + ".sub-0123456789ab",
      bindingDigest: providerProfileDigest({ profile: profile(developer.runtimeKind) }),
      profileId: helper.id, cwd, mode: "implement", paths: ["lib/test.ts"], instructions: "Fix the lookup.",
      workItemId: "task:owner", attemptId: "attempt:owner", position: 0, timeoutMs: 30000, signal: new AbortController().signal,
      assertCurrent() {} };
    const opened = [], turns = [], closed = [];
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, now: () => registered.updatedAt,
      profile, loadProject: async () => registered, parentEnvironment: { ORCHESTRA_AGENT_BRIDGE_TOKEN: "private",
        ORCHESTRA_TASK_SCRATCH_DIRECTORY: root, ANTHROPIC_API_KEY: "private" },
      agentBridge: { provision() { assert.fail("A helper cannot submit or report to the Agent"); } },
      providerBindingAvailable: async () => true,
      persistentSessionFactory: { open(config) {
        opened.push(config);
        return { async runTurn(turn) { turns.push(turn); return { finalMessage: "Done." }; },
          async close() { closed.push(config.cwd); } };
      } },
    });
    for (const changed of [{ profileId: manager.id }, { profileId: helper.id + ".sub-aaaa" },
      { bindingDigest: "incorrect" }, { projectRevision: 0 }])
      await assert.rejects(executor.implementForOwner({ ...input, ...changed }), /TASK_HELPER_BINDING_CHANGED/);
    await assert.rejects(executor.implementForOwner({ ...input, paths: [] }), /TASK_HELPER_WORKSPACE_INVALID/);
    assert.equal(opened.length, 0);
    assert.deepEqual(await executor.implementForOwner(input), { answer: "Done." });
    const config = opened[0];
    assert.equal(config.role, "consultant");
    assert.equal(config.cwd, cwd);
    assert.equal(config.sandbox, "workspace-write");
    assert.equal(config.profile.runtimeKind, helper.runtimeKind);
    assert.equal(config.profile.target.configuredModel, helper.configuredModel);
    assert.equal(config.providerProfileId, helper.providerProfileId);
    assert.equal(config.reasoningEffort, helper.configuredReasoningEffort);
    assert.equal(config.speed, helper.configuredSpeed);
    assert.equal(config.includeAttemptBridgeAuthority, false);
    assert.equal(config.authority.logicalAgentId, helper.id);
    assert.match(config.authority.taskId, /^helper:[a-f0-9]{64}$/u);
    assert.equal(config.authority.attemptId, config.authority.taskId);
    assert.equal(config.authority.workReceiptId, config.authority.taskId);
    assert.equal(config.helperOwner.attemptId, input.attemptId);
    assert.equal(config.helperOwner.agentId, input.ownerId);
    assert.equal(config.helperOwner.taskId, input.workItemId);
    for (const key of ["additionalWritableDirectories", "additionalReadableDirectories", "providerConversation", "gitWorkspace"])
      assert.equal(config[key], undefined);
    assert.deepEqual(config.env, {});
    assert.match(turns[0].prompt, /lib\/test\.ts/u);
    assert.match(turns[0].prompt, /Check edge conditions/u);
    assert.match(turns[0].prompt, /ENGINEERING \|.*Document public APIs/u);
    assert.doesNotMatch(turns[0].prompt, /engineering_guide|Pass these rules to native helpers/u);
    assert.ok(turns[0].prompt.endsWith(input.instructions));
    await assert.rejects(executor.implementForOwner(input), /TASK_HELPER_ALREADY_ATTEMPTED/);
    await executor.implementForOwner({ ...input, mode: "investigate", position: 1 });
    assert.equal(opened[1].sandbox, "read-only");
    assert.doesNotMatch(turns[1].prompt, /ENGINEERING \|/u);
    assert.notEqual(opened[1].authority.taskId, config.authority.taskId);
    assert.deepEqual(closed, [cwd, cwd]);
    registered.revision++;
    assert.equal(await config.helperOwner.current(), false);
  });

  for (const failure of [undefined, "open", "run"]) await assertContractCase(`ADR-234/PM-125: consultation read capability is revoked after ${failure ?? "success"}`, async () => {
    const workspace = await mkdtemp(join(tmpdir(), "orchestra-consultation-reader-"));
    const bridge = new FakeProjectReadContextBridge();
    const registered = project({ manager, consultants: [developer] });
    let observed, closed = false;
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: workspace, parentEnvironment: {},
      now: () => "2026-09-18T12:00:00.000Z", loadProject: async () => registered,
      profile: runtimeKind => ({ ...profile(runtimeKind), buildConsultationPrompt: () => "Inspect the failure" }),
      projectReadContextBridge: bridge, agentBridgeEndpoint: () => "http://127.0.0.1:48100",
      // Opens the scripted session used by this contract case.
      persistentSessionFactory: { /** Opens the scripted session used by this contract case. */ open(config) {
        observed = config;
        if (failure === "open") throw new Error("open failed");
        // Runs the scripted provider turn and emits its terminal events.
        return { runtimeKind: developer.runtimeKind, sessionId: "session:read", /** Runs the scripted provider turn and emits its terminal events. */ async runTurn(input) {
          assert.match(input.prompt, /orchestra\.read_trace/u);
          assert.match(input.prompt, /conversation folder is not the repository/u);
          if (failure === "run") throw new Error("turn failed");
          return { finalMessage: JSON.stringify({ recommendation: "Confirmed from project evidence.", findings: [], risks: [], openQuestions: [] }),
            eventTypes: ["turn.completed"], sessionId: "session:read", usage: { inputTokens: 10, outputTokens: 10 } };
        // Releases the fixture session or runtime at this lifecycle boundary.
        }, /** Releases the fixture session or runtime at this lifecycle boundary. */ async close() { closed = true; } };
      } },
    });
    try {
      const pending = executor.consult({ tenantId: "local", projectId: registered.id, consultationId: "consultation:reader",
        contextReceiptId: "receipt:reader", participantId: developer.id, participantName: developer.name,
        participantRole: developer.role, round: 1, priorResponses: [],
        specification: { bounds: { maxWallTimeMs: 60000, maxTokens: 4000, maxCostMinor: 100 } } });
      if (failure) await assert.rejects(pending, /failed/u);
      else assert.equal((await pending).recommendation, "Confirmed from project evidence.");
      assert.equal(observed.sandbox, "read-only");
      assert.equal(observed.includeAttemptBridgeAuthority, true);
      assert.equal(observed.env.ORCHESTRA_AGENT_BRIDGE_ROLE, "reader");
      assert.equal(observed.env.ORCHESTRA_AGENT_BRIDGE_TOKEN, bridge.observations[0].bearerToken);
      assert.equal(observed.env.ORCHESTRA_MANAGER_COMMANDS, undefined);
      assert.equal(bridge.observations[0].binding.projectRevision, registered.revision);
      assert.equal(bridge.observations[0].binding.contextReceiptId, "receipt:reader");
      assert.equal(bridge.observations[0].binding.agentId, developer.id);
      assert.deepEqual(bridge.observations.map(({ operation }) => operation), ["provision", "revoke"]);
      assert.equal(bridge.observations[1].subjectId, bridge.observations[0].subjectId);
      assert.equal(closed, failure !== "open");
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });

  // Builds the consultant Feature Task used by team execution cases.
  function consultantFeatureTask(projectId, workItemId, workKind = "implementation") {
    return {
      workItemId,
      workItemKey: "FEATURE-VARIANT",
      lifecycle: "IN_PROGRESS",
      workItemVersion: 4,
      outcomeRef: "description:Implement the selected variant.",
      scope: {
        tenantId: "tenant:local",
        projectId,
        journeyId: "journey:manager-response",
        planVersionId: "plan:manager-response:v1",
        taskId: "task:manager-response",
        workKind,
      },
      requirementRefs: ["requirements:manager-response:v1#REQ-001"],
      acceptanceCriteriaRefs: ["requirements:manager-response:v1#AC-REQ-001"],
      dependencyWorkItemIds: [],
      decisionAndSourceRefs: ["ADR-078"],
      expectedArtifactKinds: ["result"],
      requiredCheckKeys: ["acceptance"],
      constraints: ["authority:work-item-ledger", "work-item-scope:feature"],
      escalationRef: "projectLead:journey:manager-response",
    };
  }

  // Creates an externally resolvable gate for deterministic ordering.
  function deferred() {
    let resolve;
    const promise = new Promise((complete) => {
      resolve = complete;
    });
    return { promise, resolve };
  }

  // Builds a Manager turn request with stable project context.
  function managerTurnRequest(projectId, sourceMessageId) {
    return {
      projectId,
      sessionKind: "human",
      sourceMessageId,
      contextReceiptId: `context:${sourceMessageId}`,
      contextReceiptHash: `sha256:${sourceMessageId}`,
      trigger: "humanMessage",
      conversation: [{
        messageId: sourceMessageId,
        authorId: "user:owner",
        authorKind: "human",
        content: "Continue.",
      }],
      projectContext: {
        truncated: false,
        jira: { asOfPosition: "0", truncated: false, items: [] },
        projectPlans: [],
        requirementSets: [],
        planVersions: [],
        consultations: [],
        materialUpdates: [],
        commandReceipts: [],
        consultantResponseFailures: [],
        managerTurnFailures: [],
        outputFiles: [],
        deliveryPreview: { state: "absent", sessionGeneration: 0 },
      },
    };
  }

  // Builds the admitted runtime profile used by the executor.
  function executableProfile() {
    return {
      ...profile("codex-cli"),

      // Builds the Task prompt for this contract case.
      buildTaskPrompt() {
        return "consultant race fixture";
      },
    };
  }

  // Builds the Manager Task metadata delivered to the executor.
  function managerTask(kind) {
    return {
      assignedByAgentId: "maya",
      kind,
      action: "work",
      artifactPolicy: "workspaceChanges",
      summary: "Complete the bounded test fixture work.",
      acceptanceCriteria: ["The fixture work is complete."],
      evidenceRequirements: ["Return the captured fixture result."],
      stopCondition: "Stop after submitting the bounded result.",
    };
  }

  // Builds the retained working-set payload delivered on recovery.
  function taskWorkingSetDelivery(taskId) {
    return {
      schemaVersion: "orchestra.task-working-set-delivery.v1",
      binding: {
        taskId,
        taskVersion: 4,
        checkpointId: "checkpoint-handover-1",
        checkpointSequence: 1,
        checkpointManifestSha256: `sha256:${"a".repeat(64)}`,
        coveredSourceHash: `sha256:${"b".repeat(64)}`,
        workingSetCompilerVersion: "task-working-set-compiler-v1",
        authorizationGeneration: 1,
        resourceVersions: [],
      },
      projection: {
        payload: {
          workUnits: [],
          observations: [],
          verifications: [],
          unresolvedItems: [],
          changedResources: [],
          nextAction: "Continue only the exact authorized Task.",
          stopConditionRef: "stop-condition:handover",
          compactionCoverage: {
            sourceKind: "agentEventRange",
            fromSequence: 1,
            throughSequence: 1,
            coveredSourceHash: `sha256:${"b".repeat(64)}`,
            sources: [],
          },
        },
        authorityDelta: {
          checkpointId: "checkpoint-handover-1",
          checkpointSequence: 1,
          hierarchyChanged: false,
          taskVersionChanged: false,
          attemptChanged: true,
          assignmentChanged: true,
          leaseChanged: true,
          fenceChanged: true,
          contextReceiptChanged: false,
        },
        memberDeltas: [],
        changedResourceWarnings: [],
      },
    };
  }

  // Builds a child Task with the selected consultant contract.
  function consultantChildTask(projectId, workItemId) {
    return {
      ...consultantFeatureTask(projectId, workItemId),
      workItemKey: "TASK-VARIANT",
      outcomeRef: "description:Implement the manager-selected variant.",
      scope: {
        ...consultantFeatureTask(projectId, workItemId).scope,
        taskId: workItemId,
      },
      decisionAndSourceRefs: ["consultant:manager-response-task", "ADR-078"],
      constraints: [
        "authority:consultant-authored-task",
        "work-item-scope:task",
        "parent-feature:feature:variant",
      ],
    };
  }

  // Builds the canonical work-item state used by Manager journeys.
  function managedWorkItem(taskContext, kind = taskContext.scope.workKind) {
    return {
      id: taskContext.workItemId,
      key: taskContext.workItemKey,
      lifecycle: "IN_PROGRESS",
      version: taskContext.workItemVersion,
      titleRef: "title:Complete the bounded fixture work",
      descriptionRef: taskContext.outcomeRef,
      kind,
      planTask: {
        planVersionId: taskContext.scope.planVersionId,
        taskId: taskContext.scope.taskId,
        workKind: taskContext.scope.workKind,
        requirementKeys: taskContext.requirementRefs,
        acceptanceCriterionKeys: taskContext.acceptanceCriteriaRefs,
      },
      executionContract: {
        action: "work",
        acceptanceCriteria: ["The fixture work is complete."],
        evidenceRequirements: ["Return the captured fixture result."],
        stopCondition: "Stop after submitting the bounded result.",
      },
      links: [],
    };
  }

  // Builds the accepted consultant plan bound to the Task.
  function consultantPlan(projectId) {
    return {
      id: "plan:manager-response:v1",
      ordinal: 1,
      contentHash: "sha256:manager-response-plan",
      requirementSetBinding: {
        tenantId: "tenant:local",
        projectId,
        requirementSetId: "requirements:manager-response",
        requirementSetVersionId: "requirements:manager-response:v1",
        requirementSetOrdinal: 1,
        requirementSetContentHash: "sha256:manager-response-requirements",
      },
      content: {
        objectiveRef: "message:manager-response",
        templateKind: "softwareDelivery",
        templateVersion: "software-delivery-v1",
        milestones: [],
        features: [],
        tasks: [{
          taskId: "task:manager-response",
          taskKey: "TASK-VARIANT",
          taskHash: "sha256:manager-response-task",
          milestoneId: "milestone:manager-response",
          featureId: "feature:manager-response",
          kind: "implementation",
          titleRef: "title:Variant",
          descriptionRef: "description:Implement the selected variant.",
          requirementKeys: ["REQ-001"],
          acceptanceCriterionKeys: ["AC-REQ-001"],
        }],
        assumptions: [],
        openQuestions: [],
      },
    };
  }

  await assertContractCase("P10DUALAGENTRT-01/PM-124/FR-RUNTIME-008: concurrent Agent conversations share a workspace with independent history, controls and context", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-dual-agent-"));
    const registered = project({ manager, consultants: [] });
    const opened = [], bindings = [], turns = [], activations = new Map();
    const starts = { human: deferred(), project: deferred() }, releases = { human: deferred(), project: deferred() };
    let held = false;
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: process.env,
      now: () => "2026-10-11T12:00:00.000Z", loadProject: async () => registered, profile,
      assertExecutionRunning: async () => { if (held) throw new AgentExecutionPausedError(); },
      managerContextBridge: {
        provision(binding) { bindings.push(binding); return { subjectId: `bridge:${binding.sessionKind ?? "project"}:${bindings.length}`, bearerToken: "fixture-token" }; },
        async activate(subjectId, turn) { activations.set(subjectId, turn); },
        deactivate(subjectId, attemptId) { if (activations.get(subjectId)?.attemptId === attemptId) activations.delete(subjectId); },
        revoke(subjectId) { activations.delete(subjectId); },
      }, agentBridgeEndpoint: () => "http://127.0.0.1:48001",
      persistentSessionFactory: { open(config) {
        const kind = config.authority.taskId.endsWith(":human") ? "human" : "project";
        assert.ok(existsSync(join(config.cwd, ".agents", "skills", "orchestra-git-workflow", "SKILL.md")),
          "optional Git guidance exists before either Manager session opens, without repository discovery");
        const record = { config, kind, id: undefined, calls: 0, closed: false, steered: [], failNext: false };
        opened.push(record);
        return { runtimeKind: config.profile.runtimeKind, get sessionId() { return record.id; },
          async prepare() {},
          async runTurn(turn) {
            record.id ??= `session:${kind}:${opened.indexOf(record)}`;
            turns.push({ kind, turn }); record.calls++;
            if (record.failNext) throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_CONNECTION_CLOSED");
            if (record.calls === 1) { starts[kind].resolve(); await releases[kind].promise; }
            return { eventTypes: ["turn.completed"], finalMessage: `${kind} replied`, sessionId: record.id };
          },
          async trySteer(prompt, inputId) { record.steered.push({ prompt, inputId }); return true; },
          async steer() {}, async interrupt() { releases[kind].resolve(); },
          async close() { record.closed = true; },
        };
      } },
    });
    let projectTurn, humanTurn;
    try {
      const initial = { stable: { title: "Sample" }, work: { running: 1 }, oldNotice: "old" };
      const request = kind => ({ ...managerTurnRequest(registered.id, `message:${kind}:one`), sessionKind: kind,
        preparedMcpOverview: JSON.stringify(initial) });
      assert.equal(request("project").projectContext.projectRepository, undefined, "ordinary overview defers repository inspection");
      projectTurn = executor.decide(request("project"));
      await starts.project.promise;
      humanTurn = executor.decide(request("human"));
      await starts.human.promise;
      assert.equal(executor.supportsConcurrentSessions, true);
      assert.equal(opened.length, 2);
      assert.equal(opened[0].config.cwd, opened[1].config.cwd, "both conversations see the same workspace");
      assert.equal(opened[0].config.profile.target.configuredModel, opened[1].config.profile.target.configuredModel);
      assert.equal(opened[0].config.authority.taskId, `manager:${manager.id}`, "existing project conversation keeps its native scope");
      assert.equal(opened[1].config.authority.taskId, `manager:${manager.id}:human`);
      assert.notEqual(opened[0].config.authority.attemptId, opened[1].config.authority.attemptId);
      assert.notEqual(opened[0].config.authority.workReceiptId, opened[1].config.authority.workReceiptId);
      assert.ok(opened.every(({ config }) => config.sandbox === "read-only"));
      // ADR-400: each session holds its kind's standing block, exactly as that session's first full prompt opens.
      for (const record of opened) {
        assert.match(record.config.systemInstructions, record.kind === "human" ? /^You are the human conversation session/u : /^You are the Agent; subagents do the work\./u);
        assert.ok(turns.find(({ kind }) => kind === record.kind).turn.prompt.startsWith(`${record.config.systemInstructions}\n\n`), record.kind);
      }
      assert.equal(opened[1].config.env.ORCHESTRA_MANAGER_SESSION_KIND, "human");
      assert.equal(bindings[1].sessionKind, "human");
      const active = executor.observeActiveAttempts(registered.id);
      assert.equal(active.length, 2, "pause/stop can observe and interrupt both captured attempts");
      assert.equal(new Set(active.map(turn => turn.agentAttemptId)).size, 2);
      const humanAttempt = [...activations.entries()].find(([id]) => id.startsWith("bridge:human:"))[1].attemptId;
      const projectAttempt = [...activations.entries()].find(([id]) => id.startsWith("bridge:project:"))[1].attemptId;
      assert.equal(await executor.steer({ projectId: registered.id, agentId: manager.id, agentAttemptId: humanAttempt,
        inputId: "message:steered-human", content: "What is happening?" }), true);
      assert.equal(opened[0].steered.length, 0, "steering cannot leak into the coordinator");
      assert.equal(opened[1].steered.length, 1);
      const steered = opened[1].steered[0];
      assert.match(steered.prompt, /forward_to_project with messageId "message:steered-human"/);
      assert.deepEqual(JSON.parse(steered.prompt.split("\n\nHUMAN_MESSAGE ")[1]),
        { messageId: steered.inputId, content: "What is happening?" }, "the coordinator handoff can address this exact steered message");
      for (const kind of ["project", "human"]) await assert.rejects(executor.decide(request(kind)), /MANAGER_TURN_ALREADY_ACTIVE/);
      releases.human.resolve();
      assert.equal((await humanTurn).reply, "human replied");
      assert.deepEqual(executor.observeActiveAttempts(registered.id).map(turn => turn.agentAttemptId), [projectAttempt]);
      const sharedInstructions = join(opened[0].config.cwd, "AGENTS.md");
      const gitInstructions = join(opened[0].config.cwd, ".agents", "skills", "orchestra-git-workflow", "SKILL.md");
      const gitSentinel = `${await readFile(gitInstructions, "utf8")}\nFixture: keep static Git guidance.\n`;
      assert.match(gitSentinel, /does not create work or grant publication permission/);
      await writeFile(gitInstructions, gitSentinel);
      const sentinel = `${await readFile(sharedInstructions, "utf8")}\nFixture: do not rewrite on a retained turn.\n`;
      await writeFile(sharedInstructions, sentinel);
      const next = { stable: initial.stable, work: { running: 0 } };
      const nextRequest = { ...managerTurnRequest(registered.id, "message:human:two"), sessionKind: "human",
        preparedMcpOverview: JSON.stringify(next), conversation: [...request("human").conversation,
          { messageId: "message:steered-human", authorId: "human", authorKind: "human", content: "What is happening?" },
          ...managerTurnRequest(registered.id, "message:human:two").conversation] };
      held = true;
      await assert.rejects(executor.decide(nextRequest), /AGENT_EXECUTION_PAUSED/);
      assert.equal(turns.length, 2, "an undelivered turn cannot advance cached context");
      held = false;
      await executor.decide(nextRequest);
      const second = turns.at(-1).turn.prompt;
      assert.deepEqual(JSON.parse(second.split("CURRENT_CONTEXT_DELTA: ")[1]), { replace: { work: { running: 0 } }, remove: ["oldNotice"] });
      assert.doesNotMatch(second, /human conversation session|message:human:one|message:steered-human/);
      assert.equal(await readFile(sharedInstructions, "utf8"), sentinel, "retained turns do not rewrite shared skills and guidance");
      assert.equal(await readFile(gitInstructions, "utf8"), gitSentinel, "retained turns do not reinstall static Git guidance");
      const replyReconciliation = { rootSourceMessageId: "message:project:one", resultMessageId: "project:result",
        draftReply: "Create the webhook and check Gmail access." };
      await executor.decide({ ...nextRequest, sourceMessageId: "reply-reconciliation:result", trigger: "replyReconciliation", replyReconciliation,
        conversation: [...nextRequest.conversation, { messageId: "message:confirmed", authorId: "human", authorKind: "human",
          content: "Webhook and Gmail access are done." }] });
      assert.equal(turns.at(-1).kind, "human", "reply reconciliation reuses only the read-only human conversation");
      assert.equal(turns.at(-1).turn.clientTurnId, "reply-reconciliation:result");
      assert.deepEqual(JSON.parse(turns.at(-1).turn.prompt.split("BACKGROUND_REPLY_DATA: ")[1].split("\n\n")[0]), replyReconciliation,
        "the exact stored draft and its identities survive executor construction");
      assert.match(turns.at(-1).turn.prompt, /Webhook and Gmail access are done/u);
      assert.match(turns.at(-1).turn.freshPrompt, /Webhook and Gmail access are done/u);
      assert.match(turns.at(-1).turn.freshPrompt, /BACKGROUND_REPLY_DATA:/u, "native-session replacement preserves the reconciliation input");
      opened[1].id = "session:human:replaced";
      await executor.decide({ ...nextRequest, sourceMessageId: "message:human:three" });
      assert.match(turns.at(-1).turn.prompt, /human conversation session/);
      assert.equal(turns.at(-1).turn.prompt.split("CURRENT_CONTEXT: ")[1], JSON.stringify(next), "lost native continuity forces a full baseline");
      assert.equal(opened[0].closed, false, "opening or completing human turns never prunes the project session");
      opened[1].failNext = true;
      await assert.rejects(executor.decide({ ...nextRequest, sourceMessageId: "message:human:failed" }), /CONNECTION_CLOSED/);
      assert.equal(executor.observeReadiness(registered.id, "human").state, "failed");
      assert.equal(executor.observeReadiness(registered.id, "project").state, "ready", "a failed human runtime leaves the coordinator available");
      assert.equal(executor.observeActiveAttempts(registered.id).some(turn => turn.agentAttemptId === projectAttempt), true);
      await executor.decide({ ...nextRequest, sourceMessageId: "message:human:recovery" });
      assert.match(turns.at(-1).turn.prompt, /CURRENT_CONTEXT: /, "a reopened failed lane receives a fresh baseline");
      assert.equal(executor.observeReadiness(registered.id).state, "ready");
      assert.equal(executor.observeReadiness(registered.id).reasonCode, undefined, "recovery clears the old visible failure");
      await executor.interrupt({ tenantId: "local", projectId: registered.id, agentId: manager.id,
        agentAttemptId: projectAttempt, expectedVersion: 1, idempotencyKey: "interrupt:project" });
      assert.equal((await projectTurn).reply, "project replied");
      assert.deepEqual(executor.observeActiveAttempts(registered.id), []);
      const forwarded = { ...request("project"), sourceMessageId: "project-handoff:one", sourceConversationMessageId: "message:project:one",
        trigger: "projectHandoff" };
      await executor.decide(forwarded);
      assert.equal(turns.at(-1).turn.clientTurnId, "project-handoff:one", "forwarding uses its own idempotent turn identity");
      assert.match(turns.at(-1).turn.prompt, /message:project:one/, "the original human message is included even if this session already saw it");
      opened[0].failNext = true;
      await assert.rejects(executor.decide({ ...forwarded, sourceMessageId: "project-handoff:failed" }), /CONNECTION_CLOSED/);
      assert.equal(executor.observeReadiness(registered.id, "project").state, "failed");
      assert.equal(executor.observeReadiness(registered.id).state, "ready", "coordinator failure does not disable healthy human communication");
      await executor.deleteProjectData(registered.id);
      assert.ok(opened.every(session => session.closed), "project deletion closes both retained runtimes");
    } finally {
      releases.human.resolve(); releases.project.resolve();
      await Promise.allSettled([projectTurn, humanTurn]);
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("PM-106: execution requires the exact manager-selected agent", () => {
    const registered = project({
      manager,
      consultants: [developer, quality, researcher],
    });
    assert.equal(requireAssignedProjectAgent(registered, "eli").id, "eli");
    assert.equal(requireAssignedProjectAgent(registered, "quinn").id, "quinn");
    assert.equal(requireAssignedProjectAgent(registered, "rhea").id, "rhea");
    assert.equal(requireAssignedProjectAgent(registered, "maya").id, "maya");
    assert.throws(
      () => requireAssignedProjectAgent(registered),
      /PROJECT_RUNTIME_EXACT_ASSIGNMENT_REQUIRED/u,
    );
  });

  await assertContractCase("manager and consultant keep their separately selected runtimes", () => {
    const registered = project({ manager, consultants: [developer] });
    const implementation = resolveProjectTeamCodingAgentBinding(
      registered,
      profile,
      "eli",
    );
    const review = resolveProjectTeamCodingAgentBinding(
      registered,
      profile,
      "maya",
    );
    assert.equal(implementation.agent.id, "eli");
    assert.equal(implementation.profile.runtimeKind, "claude-code-cli");
    assert.equal(implementation.responsibility, "consultant");
    assert.equal(review.agent.id, "maya");
    assert.equal(review.profile.runtimeKind, "codex-cli");
    assert.equal(review.responsibility, "projectManager");

    const reversed = project({
      manager: { ...manager, runtimeKind: "claude-code-cli" },
      consultants: [{ ...developer, runtimeKind: "codex-cli" }],
    });
    assert.equal(
      resolveProjectTeamCodingAgentBinding(reversed, profile, "eli")
        .profile.runtimeKind,
      "codex-cli",
    );
    assert.equal(
      resolveProjectTeamCodingAgentBinding(reversed, profile, "maya").profile
        .runtimeKind,
      "claude-code-cli",
    );
  });

  await assertContractCase("ADR-141/NFR-REL-001: an exact provider preparation failure invalidates the matching profile fact", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-provider-readiness-"));
    const providerFailures = [];
    const registered = project({
      manager: {
        ...manager,
        runtimeKind: "nvidia-kimi-api",
        providerProfileId: "provider-profile:nvidia-kimi",
      },
      consultants: [],
    });
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-09-04T20:00:00.000Z",
      loadProject: async () => registered,
      profile,
      providerBindingAvailable: async () => true,
      onProviderFailure: (failure) => providerFailures.push(failure),
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          return {
            runtimeKind: config.profile.runtimeKind,

            // Prepares the scripted provider session before its turn.
            async prepare() {
              throw new PersistentCodingAgentSessionError(
                "NVIDIA_AUTHENTICATION_REJECTED",
              );
            },

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() { throw new Error("unexpected turn"); },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() {},
          };
        },
      },
    });
    try {
      await assert.rejects(
        executor.prepare(registered.id),
        /NVIDIA_AUTHENTICATION_REJECTED/u,
      );
      assert.deepEqual(providerFailures, [{
        runtimeKind: "nvidia-kimi-api",
        providerProfileId: "provider-profile:nvidia-kimi",
        reasonCode: "NVIDIA_AUTHENTICATION_REJECTED",
      }]);
    } finally {
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10DUALAGENT-02/ADR-393: preparation types only the human conversation's own failure; one the shared provider now reports stays shared", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-session-preparation-"));
    let providerReady = true, sessionFailure = "PERSISTENT_SESSION_LOAD_FAILED";
    const registered = project({ manager: { ...manager, runtimeKind: "nvidia-kimi-api", providerProfileId: "provider-profile:nvidia-kimi" }, consultants: [] });
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root, parentEnvironment: process.env, now: () => "2026-10-12T09:00:00.000Z",
      loadProject: async () => registered, profile,
      providerBindingAvailable: async () => providerReady,
      // Provider accounts mark a provider-wide failure, which the next binding check then reports.
      onProviderFailure: failure => { if (failure.reasonCode === "NVIDIA_AUTHENTICATION_REJECTED") providerReady = false; },
      persistentSessionFactory: { open(config) {
        return { runtimeKind: config.profile.runtimeKind,
          async prepare() { throw new PersistentCodingAgentSessionError(sessionFailure); },
          async runTurn() { throw new Error("unexpected turn"); }, async steer() {}, async interrupt() {}, async close() {} };
      } },
    });
    try {
      const own = await executor.prepare(registered.id).then(() => undefined, error => error);
      assert.ok(own instanceof ManagerSessionPreparationError, "the human conversation's own failure is typed");
      assert.equal(own.reasonCode, "PERSISTENT_SESSION_LOAD_FAILED");
      sessionFailure = "NVIDIA_AUTHENTICATION_REJECTED";
      const shared = await executor.prepare(registered.id).then(() => undefined, error => error);
      assert.ok(shared instanceof Error);
      assert.equal(shared instanceof ManagerSessionPreparationError, false, "a failure the shared provider reports blocks both sessions");
      assert.match(shared.message, /NVIDIA_AUTHENTICATION_REJECTED/u);
    } finally {
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-119: an exact provider profile fails closed before runtime execution", async () => {
    const registered = project({
      manager: { ...manager, providerProfileId: "provider-profile:work" },
      consultants: [],
    });
    let ready = false;
    const observed = [];
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: "C:/fake/orchestra-provider-profile-test",
      parentEnvironment: {},
      now: () => "2026-08-30T00:00:00.000Z",
      loadProject: async () => registered,
      profile,
      persistentSessionFactory: {

        // Creates the fixture provider adapter for this admission case.
        async create() { throw new Error("not executed"); },
      },

      // Reports whether the fixture has the required provider binding.
      async providerBindingAvailable(providerProfileId, runtimeKind) {
        observed.push([providerProfileId, runtimeKind]);
        return ready;
      },
    });

    assert.deepEqual(await executor.availability(registered.id), {
      available: false,
      reason: "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE",
    });
    ready = true;
    assert.deepEqual(await executor.availability(registered.id), { available: true });
    assert.deepEqual(observed, [
      ["provider-profile:work", "codex-cli"],
      ["provider-profile:work", "codex-cli"],
    ]);

    ready = false;
    assert.equal((await executor.availability(registered.id)).reason, "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE");
    registered.team.manager = { ...manager, runtimeKind: "openrouter-api",
      configuredModel: "deepseek/deepseek-v4.1-flash", providerProfileId: "provider-profile:openrouter" };
    registered.revision += 1;
    ready = true;
    assert.deepEqual(await executor.availability(registered.id), { available: true });
    assert.deepEqual(observed.at(-1), ["provider-profile:openrouter", "openrouter-api"],
      "changing provider checks the new account rather than retaining the old failure");

    const unbound = project({ manager, consultants: [] });
    const unboundExecutor = new ProjectTeamCodingAgentExecutor({
      executionRoot: "C:/fake/orchestra-provider-profile-unbound-test",
      parentEnvironment: {},
      now: () => "2026-08-30T00:00:00.000Z",
      loadProject: async () => unbound,
      profile,
      persistentSessionFactory: {

        // Creates the fixture provider adapter for this admission case.
        async create() { throw new Error("not executed"); },
      },

      // Reports whether the fixture has the required provider binding.
      async providerBindingAvailable(providerProfileId, runtimeKind) {
        assert.equal(providerProfileId, undefined);
        assert.equal(runtimeKind, "codex-cli");
        return false;
      },
    });
    assert.deepEqual(await unboundExecutor.availability(unbound.id), {
      available: false,
      reason: "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE",
    });
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-009: explicit retry requests selected-provider revalidation while ordinary admission stays passive", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-retry-provider-refresh-"));
    const owner = { ...manager, runtimeKind: "claude-code-cli", providerProfileId: "provider-profile:claude" };
    const registered = project({ manager: owner, consultants: [] });
    let freshReady = true, staleFailure = true, changeTeam = false;
    const checks = [];
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {}, now: () => "2026-10-22T00:40:00.000Z",
      loadProject: async () => registered, profile, persistentSessionFactory: { async create() { throw new Error("No provider turn is replayed by admission"); } },
      async providerBindingAvailable(profileId, runtimeKind, options) {
        checks.push([profileId, runtimeKind, options]);
        if (options?.recheckFailure) {
          if (changeTeam) registered.revision += 1;
          if (freshReady) staleFailure = false;
        }
        return !staleFailure;
      } });
    const task = { ...consultantChildTask(registered.id, "task:retry-provider"), assignmentGeneration: 1, managerTask: managerTask("implementation") };
    const { assignedByAgentId: _author, kind: _kind, summary: _summary, ...contract } = task.managerTask;
    const state = { ...managedWorkItem(task), projectId: registered.id, assignmentGeneration: 1, executionContract: contract,
      assignments: [{ active: true, generation: 1, owner: { kind: "agent", id: owner.id } }] };
    const retry = { projectId: registered.id, workItem: state, executionStarted: false };
    const originalState = structuredClone(state);
    try {
      assert.equal((await executor.availability(registered.id)).reason, "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE");
      assert.deepEqual(checks.at(-1), [owner.providerProfileId, "claude-code-cli", undefined], "passive status never probes credentials");
      await executor.prepareRetry(retry);
      assert.deepEqual(checks.at(-1), [owner.providerProfileId, "claude-code-cli", { recheckFailure: true }]);
      assert.deepEqual(await executor.availability(registered.id), { available: true });
      assert.deepEqual(checks.at(-1), [owner.providerProfileId, "claude-code-cli", undefined]);
      staleFailure = true; freshReady = false;
      await assert.rejects(executor.prepareRetry(retry), /PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE/u,
        "a retry cannot waive a still-failing provider");
      freshReady = true; changeTeam = true;
      await assert.rejects(executor.prepareRetry(retry), /PROJECT_RUNTIME_TEAM_CHANGED/u,
        "a fresh probe cannot renew authority after a team change");
      assert.deepEqual(state, originalState, "provider preflight leaves the saved Task untouched");
    } finally { await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("P6-03/UI-122: each autonomous binding uses the exact agent-selected model", () => {
    const registered = project({
      manager: { ...manager, configuredModel: "gpt-5.6-terra" },
      consultants: [
        { ...developer, configuredModel: "claude-opus-5" },
      ],
    });
    const lead = resolveProjectTeamCodingAgentBinding(
      registered,
      profile,
      "maya",
    );
    const consultant = resolveProjectTeamCodingAgentBinding(
      registered,
      profile,
      "eli",
    );

    assert.equal(lead.profile.target.configuredModel, "gpt-5.6-terra");
    assert.equal(consultant.profile.target.configuredModel, "claude-opus-5");
  });

  await assertContractCase("P6-03: an explicit model fails closed when a profile cannot bind it", () => {
    assert.throws(
      () => resolveProjectTeamCodingAgentBinding(
        project({
          manager: { ...manager, configuredModel: "gpt-5.6-terra" },
          consultants: [developer],
        }),
        (runtimeKind) => ({
          ...profile(runtimeKind),
          withConfiguredModel: undefined,
        }),
        "maya",
      ),
      /PROJECT_RUNTIME_MODEL_BINDING_UNAVAILABLE/u,
    );
  });

  await assertContractCase("P7-11/PM-123/124: an explicitly named Project Lead can own executable work", () => {
    const registered = project({ manager, consultants: [developer] });
    const binding = resolveProjectTeamCodingAgentBinding(
      registered,
      profile,
      "maya",
    );
    assert.equal(binding.agent.id, "maya");
    assert.equal(binding.profile.runtimeKind, "codex-cli");
    assert.throws(
      () => requireAssignedProjectAgent(registered),
      /PROJECT_RUNTIME_EXACT_ASSIGNMENT_REQUIRED/u,
      "the service never selects the Project Lead implicitly",
    );
  });

  await assertContractCase("missing and invalid exact assignments fail closed", () => {
    assert.throws(
      () =>
        requireAssignedProjectAgent(
          project({ consultants: [developer] }),
          "maya",
        ),
      (error) =>
        error instanceof ProjectTeamCodingAgentBindingError &&
        error.message === "PROJECT_RUNTIME_ASSIGNMENT_INVALID",
    );
    const peers = project({
      manager,
      consultants: [
        developer,
        { ...developer, id: "noah", name: "Noah" },
        quality,
      ],
    });
    assert.throws(
      () => requireAssignedProjectAgent(peers),
      /PROJECT_RUNTIME_EXACT_ASSIGNMENT_REQUIRED/u,
    );
    assert.equal(
      requireAssignedProjectAgent(peers, "noah").id,
      "noah",
    );
    assert.throws(
      () => requireAssignedProjectAgent(peers, "absent-agent"),
      (error) =>
        error instanceof ProjectTeamCodingAgentBindingError &&
        error.message === "PROJECT_RUNTIME_ASSIGNMENT_INVALID",
    );
    assert.throws(
      () =>
        resolveProjectTeamCodingAgentBinding(
          project({
            manager,
            consultants: [{ ...developer, runtimeKind: undefined }],
          }),
          profile,
          "eli",
        ),
      /PROJECT_RUNTIME_BINDING_MISSING/u,
    );
    assert.throws(
      () =>
        resolveProjectTeamCodingAgentBinding(
          project({ manager, consultants: [developer] }),
          () => undefined,
          "eli",
        ),
      /PROJECT_RUNTIME_NOT_AUTHENTICATED/u,
    );
  });

  await assertContractCase("the project revision is part of the resolved dispatch binding", () => {
    const before = resolveProjectTeamCodingAgentBinding(
      project({ manager, consultants: [developer] }, 4),
      profile,
      "eli",
    );
    const after = resolveProjectTeamCodingAgentBinding(
      project({ manager, consultants: [developer] }, 5),
      profile,
      "eli",
    );
    assert.equal(before.projectRevision, 4);
    assert.equal(after.projectRevision, 5);
  });

  await assertContractCase("FR-REMOTE-002: remote Task placement must match the selected agent's exact backend", () => {
    const placement = {
      executionBackendId: "remote:worker-a:capability-a",
      workerNodeId: "worker-a",
      workerPeerId: "peer-a",
      runtimeId: "runtime-a",
      capabilityId: "capability-a",
      contextMode: "partial",
      contextModeReasonRef: "reason:bounded-source",
      packagePaths: ["src"],
      readPaths: ["src"],
      writePaths: ["src"],
      baseRevision: "revision-a",
      selectionExplanation: "The selected remote consultant owns this exact route.",
      policyVersion: "remote-project-context.v1",
    };
    const remoteDeveloper = {
      ...developer,
      executionBackendId: placement.executionBackendId,
    };

    assert.equal(remoteExecutionMatchesAgent(remoteDeveloper, placement), true);
    assert.equal(
      remoteExecutionMatchesAgent(remoteDeveloper, {
        ...placement,
        executionBackendId: "remote:worker-b:capability-b",
      }),
      false,
      "an online but differently bound worker cannot receive the Task",
    );
    assert.equal(remoteExecutionMatchesAgent(remoteDeveloper, undefined), false);
    assert.equal(remoteExecutionMatchesAgent(developer, undefined), true);
    assert.equal(remoteExecutionMatchesAgent(developer, placement), false);
  });

  await assertContractCase("ADR-115/FR-MEM-006/FR-REMOTE-007: remote disconnect handover rehydrates one lineage on a different owner and provider", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-working-set-handover-"));
    const placement = {
      executionBackendId: "remote:worker-a:capability-a",
      workerNodeId: "worker-a",
      workerPeerId: "peer-a",
      runtimeId: "runtime-a",
      capabilityId: "capability-a",
      contextMode: "partial",
      contextModeReasonRef: "reason:bounded-source",
      packagePaths: ["src"],
      readPaths: ["src"],
      writePaths: ["src"],
      baseRevision: "revision-a",
      selectionExplanation: "The selected remote consultant owns this exact route.",
      policyVersion: "remote-project-context.v1",
    };
    const remoteDeveloper = {
      ...developer,
      executionBackendId: placement.executionBackendId,
    };
    const registered = project({
      manager,
      consultants: [remoteDeveloper, quality],
    });
    const workItemId = "task:working-set-handover";
    const baseTask = consultantFeatureTask(
      registered.id,
      workItemId,
      "implementation",
    );
    const workingSet = taskWorkingSetDelivery(workItemId);
    const restores = [];
    const invocations = [];
    const sessions = [];
    const remoteManagerTask = {
      ...managerTask("implementation"),
      remoteExecution: placement,
    };
    const localManagerTask = managerTask("implementation");
    const localTask = { ...baseTask, managerTask: localManagerTask };
    let bridgeOrdinal = 0;
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-29T20:10:00.000Z",
      loadProject: async () => registered,
      executionBackendAvailable: (backendId) =>
        backendId === placement.executionBackendId,
      profile: (runtimeKind) => ({
        ...profile(runtimeKind),

        // Builds the Task prompt for this contract case.
        buildTaskPrompt(input) {
          invocations.push({
            runtimeKind,
            checkpointId: input.taskContext.workingSet?.binding.checkpointId,
            workingSet: structuredClone(input.taskContext.workingSet),
          });
          return "bounded handover fixture";
        },
      }),
      taskWorkingSetContinuity: {

        // Restores the scripted persistent session for continuity testing.
        async restore(input) {
          restores.push({
            agentId: input.assignment.agentId,
            attemptId: input.assignment.attemptId,
            leaseId: input.leaseId,
            remoteExecution: structuredClone(
              input.task.managerTask?.remoteExecution,
            ),
          });
          return { status: "restored", workingSet };
        },
      },
      agentBridge: {

        // Issues bounded bridge authority for the fixture attempt.
        async provision() {
          bridgeOrdinal += 1;
          return { bearerToken: `bridge-token-${bridgeOrdinal}` };
        },

        // Returns the latest typed update recorded for the fixture attempt.
        latestUpdate() {
          return {
            kind: "submission",
            summary: "Completed the authorized handover continuation.",
            idempotencyKey: "submission:working-set-handover",
            artifactRefs: [],
            checkRefs: [],
            task: localTask,
          };
        },

        // Revokes the fixture attempt's bridge authority.
        async revoke() {},
      },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          sessions.push({
            runtimeKind: config.profile.runtimeKind,
            logicalAgentId: config.authority.logicalAgentId,
            attemptId: config.authority.attemptId,
            executionBackendId: config.executionBackendId,
            remoteExecution: structuredClone(config.remoteExecution),
          });
          return {
            runtimeKind: config.profile.runtimeKind,
            sessionId: undefined,

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              if (config.remoteExecution !== undefined) {
                throw new PersistentCodingAgentSessionError(
                  "REMOTE_AGENT_BACKEND_DISCONNECTED",
                );
              }
              await mkdir(join(config.cwd, "output"), { recursive: true });
              await writeFile(
                join(config.cwd, "output", "index.html"),
                "handover complete",
              );
              return {
                eventTypes: ["TaskCompleted"],
                finalMessage: "Completed.",
              };
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() {},
          };
        },
      },
    });
    const planVersion = consultantPlan(registered.id);
    const commonWork = {
      tenantId: "tenant:local",
      projectId: registered.id,
      journeyId: "journey:working-set-handover",
      workKind: "implementation",
      workItemId,
      planVersion,
    };
    try {
      const remoteWork = {
        ...commonWork,
        targetAgentId: remoteDeveloper.id,
        managerTask: remoteManagerTask,
      };
      const remoteAssignment = await executor.assign(remoteWork);
      await assert.rejects(
        executor.execute({
          ...remoteWork,
          assignment: remoteAssignment,
          taskContext: { ...baseTask, managerTask: remoteManagerTask },
        }),
        /REMOTE_AGENT_BACKEND_DISCONNECTED/u,
      );

      const localWork = {
        ...commonWork,
        targetAgentId: quality.id,
        managerTask: localManagerTask,
      };
      const localAssignment = await executor.assign(localWork);
      const completed = await executor.execute({
        ...localWork,
        assignment: localAssignment,
        taskContext: localTask,
      });

      assert.equal(completed.attemptId, localAssignment.attemptId);
      assert.equal(completed.agentId, quality.id);
      assert.deepEqual(restores.map(({ agentId }) => agentId), ["eli", "quinn"]);
      assert.notEqual(restores[0].attemptId, restores[1].attemptId);
      assert.ok(restores[0].leaseId.includes(restores[0].attemptId));
      assert.ok(restores[1].leaseId.includes(restores[1].attemptId));
      assert.deepEqual(restores[0].remoteExecution, placement);
      assert.equal(restores[1].remoteExecution, undefined);
      assert.deepEqual(
        invocations.map(({ runtimeKind }) => runtimeKind),
        ["claude-code-cli", "codex-cli"],
      );
      assert.deepEqual(
        invocations.map(({ workingSet: value }) =>
          value.binding.checkpointManifestSha256),
        [
          workingSet.binding.checkpointManifestSha256,
          workingSet.binding.checkpointManifestSha256,
        ],
      );
      assert.equal(sessions.length, 2);
      assert.equal(sessions[0].executionBackendId, placement.executionBackendId);
      assert.deepEqual(sessions[0].remoteExecution, placement);
      assert.equal(sessions[1].executionBackendId, undefined);
      assert.equal(sessions[1].remoteExecution, undefined);
      assert.deepEqual(
        sessions.map(({ logicalAgentId }) => logicalAgentId),
        ["eli", "quinn"],
      );
    } finally {
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-120/FR-RUNTIME-008: opening chat never waits for idle providers and a targeted check leaves other profiles idle", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-first-"));
    const registered = project({ manager, consultants: [developer, quality] });
    const opened = [], installed = [], admitted = [];
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {},
      now: () => "2026-12-07T16:00:00.000Z", loadProject: async () => registered, profile,
      async refreshInstalledRuntime(kind) { installed.push(kind); },
      async ensureRuntimeReady(kind) { admitted.push(kind); },
      persistentSessionFactory: { open(config) {
        opened.push(config);
        return { runtimeKind: config.profile.runtimeKind,
          async prepare() {
            if (config.role === "consultant") {
              started.resolve(); await release.promise;
              throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_START_FAILED");
            }
          },
          async runTurn() { assert.fail("Readiness cannot send model work"); }, async close() {} };
      } },
    });
    let checking;
    t.after(async () => {
      release.resolve(); await checking; await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    });
    await executor.refreshInstalledRuntimes(registered.id, manager.id, { deferOtherProfiles: true });
    await executor.prepare(registered.id);
    assert.deepEqual(installed, [manager.runtimeKind]);
    assert.deepEqual(admitted, [manager.runtimeKind]);
    assert.deepEqual(opened.map(config => config.role), ["manager"]);
    assert.equal(executor.observeReadiness(registered.id, "human").state, "ready");
    assert.equal(executor.observeReadiness(registered.id).agents?.some(agent => agent.role === "consultant") ?? false, false);
    checking = executor.prepare(registered.id, [developer.id]);
    await started.promise;
    await executor.prepare(registered.id);
    assert.equal(executor.observeReadiness(registered.id, "human").state, "ready");
    release.resolve(); await checking;
    assert.deepEqual(installed, [manager.runtimeKind, developer.runtimeKind], "first use consumes the deferred installation check");
    const roster = executor.observeReadiness(registered.id);
    assert.equal(roster.state, "ready");
    assert.equal(roster.agents.find(agent => agent.agentId === developer.id)?.state, "failed");
    assert.equal(roster.agents.some(agent => agent.agentId === quality.id), false);
    await executor.prepare(registered.id, [developer.id]);
    assert.equal(installed.length, 2, "a second check does not poll the native installation again");
  });

  await assertContractCase("FR-RUNTIME-008: a changed project cannot publish Manager readiness after its former session finishes opening", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-stale-"));
    let registered = project({ manager, consultants: [developer] });
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {},
      now: () => "2026-12-07T16:00:00.000Z", loadProject: async () => registered, profile,
      persistentSessionFactory: { open(config) {
        return { runtimeKind: config.profile.runtimeKind, async prepare() { started.resolve(); await release.promise; },
          async runTurn() { assert.fail("Unexpected model turn"); }, async close() {} };
      } },
    });
    t.after(async () => { release.resolve(); await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true }); });
    const preparing = executor.prepare(registered.id);
    await started.promise;
    registered = { ...registered, revision: registered.revision + 1 };
    release.resolve();
    await assert.rejects(preparing, /PROJECT_RUNTIME_TEAM_CHANGED/);
    assert.equal(executor.observeReadiness(registered.id, "human").state, "starting");
    await executor.prepare(registered.id);
    assert.equal(executor.observeReadiness(registered.id, "human").state, "ready");
  });

  await assertContractCase("P8-101/PM-124: consultant readiness failure remains visible without blocking a healthy Manager", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-readiness-"));
    const registered = project({ manager, consultants: [developer] });
    let turns = 0;
    let closes = 0;
    const openedConfigs = [];
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-20T17:00:00.000Z",
      loadProject: async () => registered,
      profile,
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          openedConfigs.push(config);
          return {
            runtimeKind: config.profile.runtimeKind,
            sessionId: undefined,

            // Prepares the scripted provider session before its turn.
            async prepare() {
              if (config.role === "consultant") {
                throw new PersistentCodingAgentSessionError(
                  "PERSISTENT_BACKEND_START_FAILED",
                );
              }
            },

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              turns += 1;
              throw new Error("unexpected turn");
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() { closes += 1; },
          };
        },
      },
    });
    try {
      await executor.prepare(registered.id, "roster");
      assert.deepEqual(executor.observeReadiness(registered.id), {
        state: "ready",
        observedAt: "2026-08-20T17:00:00.000Z",
        agents: [
          {
            agentId: manager.id,
            name: manager.name,
            role: "manager",
            state: "ready",
            observedAt: "2026-08-20T17:00:00.000Z",
          },
          {
            agentId: developer.id,
            name: developer.name,
            role: "consultant",
            state: "failed",
            observedAt: "2026-08-20T17:00:00.000Z",
            reasonCode: "PERSISTENT_BACKEND_START_FAILED",
          },
        ],
      });
      assert.equal(turns, 0);
      assert.equal(closes, 1);
      assert.equal(openedConfigs.find(({ role }) => role === "consultant")?.readinessProbe, true,
        "FR-RUNTIME-006: prompt-free roster checks use disposable native sessions");
      assert.equal(openedConfigs.find(({ role }) => role === "manager")?.readinessProbe, undefined,
        "the Agent keeps its conversation across turns");
      assert.equal(
        openedConfigs.find(({ role }) => role === "consultant")
          ?.includeAttemptBridgeAuthority,
        false,
        "prompt-free readiness has no Task-update authority",
      );
    } finally {
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-43/FR-RUNTIME-002: concurrent roster preparation joins the exact readiness run", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-readiness-race-"));
    const registered = project({ manager, consultants: [developer] });
    const managerPrepareStarted = deferred();
    const releaseManagerPrepare = deferred();
    const runtimeStartupRequested = deferred();
    const releaseRuntimeStartup = deferred();
    let runtimeStarting = true;
    let changeTeamDuringAdmission = false;
    let opens = 0;
    let managerPrepared = false;
    let managerTurns = 0;
    const managerProfile = {
      ...profile("codex-cli"),
    };
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-23T12:00:00.000Z",
      loadProject: async () => structuredClone(registered),
      runtimeStarting: () => runtimeStarting,
      ensureRuntimeReady: async kind => {
        assert.equal(kind, "codex-cli");
        runtimeStartupRequested.resolve();
        await releaseRuntimeStartup.promise;
        if (changeTeamDuringAdmission) registered.revision += 1;
      },
      profile: (runtimeKind) =>
        runtimeStarting ? undefined : runtimeKind === "codex-cli" ? managerProfile : profile(runtimeKind),
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          assert.equal(
            existsSync(
              join(
                config.cwd,
                ".agents",
                "skills",
                "orchestra-browser",
                "SKILL.md",
              ),
            ),
            true,
            "skills exist before every prompt-free readiness session opens",
          );
          assert.equal(existsSync(join(config.cwd, ".agents", "skills", "orchestra-manager-decisions", "SKILL.md")),
            config.role === "manager", "the Manager skill exists before prepare without changing consultant discovery");
          opens += 1;
          return {
            runtimeKind: config.profile.runtimeKind,

            // Prepares the scripted provider session before its turn.
            async prepare() {
              if (config.role === "manager") {
                managerPrepareStarted.resolve();
                await releaseManagerPrepare.promise;
                managerPrepared = true;
              }
            },

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              assert.equal(
                managerPrepared,
                true,
                "a Manager turn cannot reuse a session before prepare settles",
              );
              managerTurns += 1;
              return {
                eventTypes: ["turn.completed"],
                finalMessage: "The prepared Manager session is ready.",
                sessionId: "session:prepared-manager",
              };
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() {},
          };
        },
      },
    });
    try {
      assert.deepEqual(await executor.availability(registered.id), {
        available: false, reason: "PROJECT_RUNTIME_STARTING",
      }, "undiscovered profiles are starting, not an authentication failure");
      const first = executor.prepare(registered.id, "roster");
      await runtimeStartupRequested.promise;
      assert.equal(executor.observeReadiness(registered.id)?.state, "starting");
      assert.equal(opens, 0, "no session opens before selected runtime admission");
      runtimeStarting = false;
      releaseRuntimeStartup.resolve();
      const decision = executor.decide(managerTurnRequest(
        registered.id,
        "message:manager-during-readiness",
      ));
      await managerPrepareStarted.promise;
      let secondSettled = false;
      const second = executor.prepare(registered.id, "roster");
      void second.then(
        () => {
          secondSettled = true;
        },
        () => {
          secondSettled = true;
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        secondSettled,
        false,
        "a second activation cannot report readiness before preparation settles",
      );
      releaseManagerPrepare.resolve();
      const [, , managerDecision] = await Promise.all([first, second, decision]);
      assert.equal(opens, 2, "one Manager and one consultant readiness session open");
      assert.equal(executor.observeReadiness(registered.id)?.state, "ready");
      assert.equal(managerDecision.reply, "The prepared Manager session is ready.");
      assert.equal(managerTurns, 1);
      await executor.prepare(registered.id, "roster");
      assert.equal(executor.observeReadiness(registered.id)?.state, "ready", "reusing a ready session does not reset it to starting");
      assert.equal(opens, 2);
      changeTeamDuringAdmission = true;
      await assert.rejects(executor.prepare(registered.id, "roster"), /PROJECT_RUNTIME_TEAM_CHANGED/);
      assert.equal(opens, 2, "a changed team cannot open a session with superseded settings");
    } finally {
      releaseRuntimeStartup.resolve();
      releaseManagerPrepare.resolve();
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10RT-08/FR-RUNTIME-002/003: context changes fence Manager and consultant session reuse", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-context-rebind-"));
    let enabled = false;
    const configurations = [];
    let closes = 0;
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root, parentEnvironment: process.env,
      now: () => "2026-09-05T00:00:00.000Z",
      loadProject: async () => project({
        manager: { ...manager, configuredModel: "gpt-6-astra", experimentalContextManagement: enabled },
        consultants: [{ ...quality, configuredModel: "gpt-6-astra", experimentalContextManagement: enabled }],
      }),
      profile,
      // Opens the scripted session used by this contract case.
      persistentSessionFactory: { /** Opens the scripted session used by this contract case. */ open(config) {
        configurations.push(config);
        return {
          runtimeKind: config.profile.runtimeKind, sessionId: undefined,

          // Prepares the scripted provider session before its turn.
          async prepare() {}, /** Runs the scripted provider turn and emits its terminal events. */ async runTurn() { throw new Error("unexpected model turn"); },

          // Accepts steering without adding effects beyond this fixture.
          async steer() {}, /** Accepts interruption without adding effects beyond this fixture. */ async interrupt() {}, /** Releases the fixture session or runtime at this lifecycle boundary. */ async close() { closes += 1; },
        };
      } },
    });
    try {
      await executor.prepare("project-alpha", "roster");
      await executor.prepare("project-alpha", "roster");
      assert.equal(configurations.length, 2);
      enabled = true;
      await executor.prepare("project-alpha", "roster");
      await executor.prepare("project-alpha", "roster");
      assert.deepEqual(configurations.map(({ experimentalContextManagement }) => experimentalContextManagement),
        [false, false, true, true]);
      assert.equal(closes, 3);
    } finally {
      await executor.deleteProjectData("project-alpha");
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10CODEXLIVE-01/FR-RUNTIME-008: installed CLI updates preserve live turns and refresh idle conversations and readiness", { timeout: 30_000 }, async () => {
    for (const runtimeKind of ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli"]) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-live-codex-"));
    const selectedModel = { "codex-cli": "gpt-6.1-sol", "claude-code-cli": "claude-opus-5.5",
      "github-copilot-cli": "gpt-6-sol", "muse-code-cli": "muse-wonder-1.0" }[runtimeKind];
    const registered = project({ manager: { ...manager, runtimeKind, configuredModel: selectedModel },
      consultants: [{ ...quality, runtimeKind, configuredModel: selectedModel }] });
    let installation = { program: `C:/fake/${runtimeKind}-old.exe`, version: "1.0.0", sha256: `sha256:${"a".repeat(64)}` };
    const opened = [], turns = [], started = deferred(), release = deferred();
    const installedProfile = kind => {
      const observed = { ...installation };
      const museMetadata = kind === "muse-code-cli" ? { installedMuse: { sha256: observed.sha256, configHome: "C:/fake/account-config" } } : {};
      const invocationPolicy = profile(kind).target.configurationDigest;
      const configurationDigest = kind === "muse-code-cli" ? `sha256:${createHash("sha256").update(`${MUSE_CODE_CLI_CONFIGURATION_DIGEST}:${observed.sha256}`).digest("hex")}`
        : kind === "github-copilot-cli" ? `sha256:${createHash("sha256").update(`capability:${observed.version}`).digest("hex")}` : invocationPolicy;
      const bind = model => ({ ...profile(kind, model), program: observed.program, ...museMetadata,
        ...(kind === "github-copilot-cli" ? { installedInvocationPolicyDigest: invocationPolicy } : {}),
        target: { ...profile(kind, model).target, configurationDigest, packageOrBinaryVersion: observed.version }, withConfiguredModel: bind });
      return bind("default");
    };
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {},
      now: () => "2026-11-11T16:00:00.000Z", loadProject: async () => registered, profile: installedProfile,
      persistentSessionFactory: { open(config) {
        const record = { config, closed: false, running: false };
        opened.push(record);
        return { runtimeKind: config.profile.runtimeKind, sessionId: undefined, async prepare() {},
          async runTurn(turn) {
            turns.push({ config, turn }); record.running = true;
            try {
              if (turn.clientTurnId === "message:held-old-codex") { started.resolve(); await release.promise; }
              return { eventTypes: ["turn.completed"], finalMessage: "The addressed turn completed." };
            } finally { record.running = false; }
          },
          async steer() {}, async interrupt() { assert.fail("installation discovery cannot interrupt work"); },
          async close() { assert.equal(record.running, false, "an active installed runtime keeps its current session"); record.closed = true; },
        };
      } },
    });
    let active;
    try {
      await executor.prepare(registered.id, "roster");
      const original = opened.find(record => record.config.role === "manager");
      const firstReadiness = opened.find(record => record.config.readinessProbe);
      active = executor.decide(managerTurnRequest(registered.id, "message:held-old-codex"));
      await started.promise;
      installation = { program: `C:/fake/${runtimeKind}-new.exe`, version: "2.0.0", sha256: `sha256:${"b".repeat(64)}` };
      await executor.prepare(registered.id, "roster");
      assert.equal(original.closed, false);
      assert.equal(opened.filter(record => record.config.role === "manager").length, 1,
        "background readiness never opens a second controller for a held conversation");
      const updatedReadiness = opened.filter(record => record.config.readinessProbe).at(-1);
      assert.equal(updatedReadiness.config.profile.program, installation.program);
      assert.notEqual(updatedReadiness.config.authority.attemptId, firstReadiness.config.authority.attemptId);
      await executor.decide({ ...managerTurnRequest(registered.id, "message:new-project-codex"), sessionKind: "project" });
      assert.equal(turns.at(-1).config.profile.program, installation.program,
        "an independent new conversation can use the update while the previous conversation finishes on its installation");
      assert.equal(original.closed, false);
      assert.equal(turns.length, 2, "discovery/readiness sends no model turns");
      release.resolve();
      assert.equal((await active).reply, "The addressed turn completed.");
      await executor.decide(managerTurnRequest(registered.id, "message:next-human-codex"));
      assert.equal(original.closed, true);
      const updated = opened.filter(record => record.config.role === "manager").at(-1);
      assert.equal(updated.config.profile.program, installation.program);
      assert.equal(updated.config.profile.target.packageOrBinaryVersion, installation.version);
      assert.equal(updated.config.cwd, original.config.cwd, "the saved conversation workspace is retained");
      assert.equal(updated.config.authority.attemptId, original.config.authority.attemptId, "CLI versions never redefine Task authority");
      installation = { ...installation, version: "3.0.0" };
      await executor.prepare(registered.id, "roster");
      assert.equal(updated.closed, true, "same-path executable updates also replace idle caches");
      const replaced = opened.filter(record => record.config.role === "manager").at(-1);
      assert.equal(replaced.config.profile.target.packageOrBinaryVersion, installation.version);
      assert.equal(turns.length, 3, "adopting the installed update never replays a completed turn");
      assert.ok(opened.every(record => record.config.profile.target.configuredModel === selectedModel), "the human-selected model is unchanged");
    } finally {
      release.resolve(); await Promise.allSettled(active === undefined ? [] : [active]);
      await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true });
    }
    }
  });

  await assertContractCase("FR-RUNTIME-008: a removed CLI is replaced before dispatch to a warm Manager or an already assigned subagent", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-retired-cli-"));
    const registered = project({ manager, consultants: [quality] });
    const program = version => join(root, `codex-${version}.exe`);
    let installed = 1, selected = 1;
    const turns = [];
    const task = consultantChildTask(registered.id, "task:manager-response");
    const work = { ...task.scope, workItemId: task.workItemId, targetAgentId: quality.id,
      managerTask: managerTask("implementation"), planVersion: consultantPlan(registered.id) };
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root, parentEnvironment: process.env, now: () => "2026-12-14T12:00:00.000Z",
      loadProject: async () => registered,
      profile: () => {
        // A session retains its exact program even when discovery later replaces the installed profile.
        const base = executableProfile(), version = selected;
        const bind = model => ({ ...base, program: program(version), withConfiguredModel: bind,
          target: { ...base.target, configuredModel: model, packageOrBinaryVersion: String(version) } });
        return bind(base.target.configuredModel);
      },
      async ensureInstalledCurrent(kind) {
        assert.equal(kind, "codex-cli");
        if (existsSync(program(selected))) return false;
        if (!existsSync(program(installed))) throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
        await Promise.resolve();
        selected = installed;
        return true;
      },
      agentBridge: {
        async provision() { return { bearerToken: "fixture-token" }; },
        latestUpdate() { return { kind: "question", summary: "Which variant?", idempotencyKey: "question:variant",
          artifactRefs: [], checkRefs: [], task }; },
        async revoke() {},
      },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      persistentSessionFactory: { open: config => ({
        runtimeKind: config.profile.runtimeKind, async prepare() {}, async close() {},
        async runTurn() {
          turns.push([config.role, config.profile.program, config.profile.target.packageOrBinaryVersion]);
          return { eventTypes: ["turn.completed"], finalMessage: "Ready." };
        },
      }) },
    });
    try {
      await writeFile(program(1), "fixture");
      await executor.prepare(registered.id);
      await rename(program(1), program(++installed));
      await executor.decide(managerTurnRequest(registered.id, "message:after-update"));
      assert.deepEqual(turns, [["manager", program(2), "2"]], "the warm conversation switches before its first tool turn");

      const assignment = await executor.assign(work);
      await rename(program(2), program(++installed));
      await executor.execute({ ...work, assignment, taskContext: task });
      assert.deepEqual(turns, [["manager", program(2), "2"], ["consultant", program(3), "3"]],
        "the existing assignment starts exactly once on the newly observed executable");

      await rm(program(installed));
      await assert.rejects(executor.decide(managerTurnRequest(registered.id, "message:no-install")), /PROJECT_RUNTIME_PROVIDER_UNAVAILABLE/);
      await assert.rejects(executor.assign(work), /PROJECT_RUNTIME_PROVIDER_UNAVAILABLE/);
      assert.equal(turns.length, 2, "a retired installation with no replacement never receives or replays a turn");
    } finally {
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-459/FR-RUNTIME-002/008: installed update checks are targeted, coalesced and triggered only by explicit demand or typed model rejection", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-runtime-refresh-demand-"));
    let museAvailable = false;
    const calls = [], release = deferred(), started = deferred();
    const registered = project({ manager, consultants: [developer, quality,
      { ...quality, id: "copilot", runtimeKind: "github-copilot-cli" },
      { ...quality, id: "muse", runtimeKind: "muse-code-cli" },
      { ...quality, id: "remote", runtimeKind: "codex-cli", executionBackendId: "remote:worker" },
      { ...quality, id: "api", runtimeKind: "custom-api" },
      { ...quality, id: "local-model", runtimeKind: "ollama-local" }] });
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: {},
      now: () => "2026-11-11T16:00:00.000Z", loadProject: async id => id === registered.id ? registered : undefined,
      profile: kind => kind === "muse-code-cli" && !museAvailable ? undefined : profile(kind),
      executionBackendAvailable: () => true,
      refreshInstalledRuntime: async kind => { calls.push(kind); if (calls.length === 3) started.resolve(); await release.promise; },
      persistentSessionFactory: { open: config => ({ runtimeKind: config.profile.runtimeKind, async prepare() {},
        async runTurn() { assert.fail("update checks cannot dispatch model work"); }, async close() {} }) },
    });
    let first, overlapping;
    try {
      await executor.prepare(registered.id, "roster"); await executor.prepare(registered.id, "roster");
      assert.deepEqual(calls, [], "ordinary readiness preparation never refreshes installed CLIs");
      first = executor.refreshInstalledRuntimes(registered.id);
      overlapping = executor.refreshInstalledRuntimes(registered.id);
      await started.promise;
      assert.deepEqual([...calls].sort(), ["codex-cli", "claude-code-cli", "github-copilot-cli"].sort(),
        "only selected, already-admitted local installed kinds are observed, once each");
      release.resolve(); await Promise.all([first, overlapping]);
      const before = calls.length;
      await executor.refreshInstalledRuntimes(registered.id, "remote");
      await executor.refreshInstalledRuntimes(registered.id, "missing-profile");
      await executor.refreshInstalledRuntimes("project:missing");
      assert.equal(calls.length, before, "unknown scopes and remote profiles do not observe local installations");
      museAvailable = true;
      await executor.refreshInstalledRuntimes(registered.id, "muse.sub-012345abcdef");
      assert.deepEqual(calls.slice(before), ["muse-code-cli"], "a spawned subagent refresh names only its own human-set profile");
    } finally {
      release.resolve(); await Promise.allSettled([first, overlapping].filter(Boolean));
      await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true });
    }

    for (const runtimeKind of ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "openrouter-api"]) {
      for (const remote of [false, true]) {
        if (remote && runtimeKind === "openrouter-api") continue;
        const failureRoot = await mkdtemp(join(tmpdir(), "orchestra-model-rejection-refresh-"));
        const selected = project({ manager: { ...manager, runtimeKind, ...(remote ? { executionBackendId: "remote:worker" } : {}) }, consultants: [] });
        let failure, turns = 0, preparingFailure = false;
        const observations = [];
        const failed = new ProjectTeamCodingAgentExecutor({ executionRoot: failureRoot, parentEnvironment: {},
          now: () => "2026-11-11T16:00:00.000Z", loadProject: async () => selected, profile,
          executionBackendAvailable: () => true,
          ensureInstalledCurrent: async kind => {
            assert.ok(!remote && kind !== "openrouter-api", "remote and API sessions never check a local executable");
            return false;
          },
          refreshInstalledRuntime: async kind => { observations.push(kind); },
          persistentSessionFactory: { open: config => ({ runtimeKind: config.profile.runtimeKind, async prepare() { if (preparingFailure) throw failure; },
            async runTurn() { turns++; throw failure; }, async close() {} }) },
        });
        try {
          for (const reason of ["MODEL_UNSUPPORTED", "CONFIGURATION_INVALID", "PROVIDER_QUOTA_EXHAUSTED", "MODEL_IDLE_TIMEOUT", "HTTP_500"]) {
            const code = `PERSISTENT_BACKEND_${reason}`;
            failure = new PersistentCodingAgentSessionError(code);
            const before = observations.length, beforeTurns = turns;
            await assert.rejects(failed.decide(managerTurnRequest(selected.id, `message:${runtimeKind}:${remote}:${reason}`)),
              error => error.failure?.cause === code);
            await Promise.resolve();
            const expected = reason === "MODEL_UNSUPPORTED" && !remote && runtimeKind !== "openrouter-api" ? [runtimeKind] : [];
            assert.deepEqual(observations.slice(before), expected, `${runtimeKind}/${remote}/${reason}: only typed local model incompatibility checks installation`);
            assert.equal(turns, beforeTurns + 1, "installation refresh never retries a model request");
          }
          const before = observations.length;
          failure = new Error("PERSISTENT_BACKEND_MODEL_UNSUPPORTED");
          await assert.rejects(failed.decide(managerTurnRequest(selected.id, `message:${runtimeKind}:${remote}:untyped`)), /MODEL_UNSUPPORTED/);
          await Promise.resolve();
          assert.equal(observations.length, before, "untyped error text never triggers installation refresh");
          preparingFailure = true;
          for (const typed of [true, false]) {
            failure = typed ? new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_MODEL_UNSUPPORTED")
              : new Error("PERSISTENT_BACKEND_MODEL_UNSUPPORTED");
            const beforePreparation = observations.length, beforeTurns = turns;
            await assert.rejects(failed.prepare(selected.id), /MODEL_UNSUPPORTED/);
            await Promise.resolve();
            assert.deepEqual(observations.slice(beforePreparation), typed && !remote && runtimeKind !== "openrouter-api" ? [runtimeKind] : [],
              `${runtimeKind}/${remote}/${typed}: prompt-free readiness preserves structured compatibility failure provenance`);
            assert.equal(turns, beforeTurns, "a failed prompt-free preparation never runs model work");
          }
        } finally { await failed.deleteProjectData(selected.id); await rm(failureRoot, { recursive: true, force: true }); }
      }
    }
  });

  await assertContractCase("P8-35/PM-124: Manager preparation is reused only for the exact project binding", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-rebind-"));
    let registered = project({ manager, consultants: [developer] }, 4);
    let opens = 0;
    let closes = 0;
    const readinessInvalidations = [];
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-20T17:00:00.000Z",
      loadProject: async () => registered,
      profile,
      onReadinessChanged: (projectId) => readinessInvalidations.push(projectId),
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          opens += 1;
          return {
            runtimeKind: config.profile.runtimeKind,
            sessionId: undefined,

            // Prepares the scripted provider session before its turn.
            async prepare() {},

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() { throw new Error("unexpected turn"); },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() { closes += 1; },
          };
        },
      },
    });
    try {
      await executor.prepare(registered.id, "roster");
      assert.equal(readinessInvalidations.length, 4, "Manager starting and ready arrive before consultant starting and ready");
      await executor.prepare(registered.id, "roster");
      assert.equal(opens, 2);
      assert.equal(readinessInvalidations.length, 4, "an unchanged ready roster stays quiet");
      registered = project({
        manager: { ...manager, configuredModel: "gpt-5.6-terra" },
        consultants: [developer],
      }, 5);
      await executor.prepare(registered.id, "roster");
      assert.equal(opens, 4);
      assert.equal(readinessInvalidations.length, 8);
      assert.ok(readinessInvalidations.every((projectId) => projectId === registered.id));
      assert.equal(
        closes,
        3,
        "the superseded manager runtime plus each readiness-only consultant session are closed",
      );
    } finally {
      await executor.deleteProjectData(registered.id);
      assert.equal(closes, 4);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10PROVIDERSWITCHSTOPFIX-01/FR-RUNTIME-003/008: a saved subagent choice refreshes readiness without stopping or replaying the held Agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-subagent-selection-"));
    const started = deferred(), release = deferred(), opened = [], closed = [], turnConfigs = [];
    const readinessBindings = new Map();
    let registered = project({ manager: { ...manager, configuredModel: "gpt-6-astra" },
      consultants: [{ ...developer, configuredModel: "old-model", providerProfileId: "account:old" }] });
    const selectableProfile = (kind, model = "default") => ({ ...profile(kind, model),
      withConfiguredModel: selected => selectableProfile(kind, selected),
      buildConsultationPrompt: () => "A bounded read-only consultation.",
    });
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: process.env,
      now: () => "2026-10-06T21:00:00.000Z", loadProject: async () => registered,
      profile: selectableProfile, providerBindingAvailable: async account => account !== "account:missing",
      persistentSessionFactory: { open(config) {
        opened.push(config);
        return { runtimeKind: config.profile.runtimeKind, sessionId: `session:${opened.length}`,
          async prepare() {
            if (config.role !== "consultant") return;
            const selection = JSON.stringify([config.profile.target, config.providerProfileId,
              config.reasoningEffort, config.speed, config.experimentalContextManagement]);
            const retained = readinessBindings.get(config.authority.attemptId);
            if (retained !== undefined && retained !== selection) {
              throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
            }
            readinessBindings.set(config.authority.attemptId, selection);
          },
          async runTurn() {
            turnConfigs.push(config);
            if (config.role === "manager") {
              started.resolve(); await release.promise;
              return { eventTypes: ["turn.completed"], finalMessage: "The original Agent turn completed.", sessionId: "session:manager" };
            }
            return { eventTypes: ["turn.completed"], finalMessage: JSON.stringify({ recommendation: "Current selected runtime.",
              findings: [], risks: [], openQuestions: [] }), sessionId: "session:consultant" };
          },
          async steer() {}, async interrupt() { assert.fail("Saving a subagent selection does not interrupt the Agent"); },
          async close() { closed.push(config); },
        };
      } },
    });
    let pending;
    try {
      await executor.prepare(registered.id, "roster");
      pending = executor.decide(managerTurnRequest(registered.id, "message:held-selection"));
      await started.promise;
      const original = turnConfigs[0];
      registered = { ...registered, team: { ...registered.team, consultants: [{ ...registered.team.consultants[0],
        configuredModel: "new-model", providerProfileId: "account:new" }] } };
      await executor.prepare(registered.id, "roster");
      assert.equal(opened.filter(config => config.role === "manager").length, 1);
      assert.equal(closed.filter(config => config.role === "manager").length, 0);
      assert.equal(turnConfigs.length, 1, "readiness refresh has no additional provider turn");
      assert.equal(original.profile.target.configuredModel, "gpt-6-astra");
      assert.deepEqual(opened.filter(config => config.role === "consultant").map(config =>
        [config.profile.target.configuredModel, config.providerProfileId]), [["old-model", "account:old"], ["new-model", "account:new"]]);
      assert.ok(executor.observeReadiness(registered.id).agents.every(agent => agent.state === "ready"),
        "a changed selection cannot collide with the previous readiness host at the same project revision");
      const probes = opened.filter(config => config.role === "consultant");
      assert.notEqual(probes[0].authority.attemptId, probes[1].authority.attemptId);
      assert.notEqual(probes[0].authority.workReceiptId, probes[1].authority.workReceiptId);

      registered = { ...registered, team: { ...registered.team, consultants: [{ ...registered.team.consultants[0], providerProfileId: "account:missing" }] } };
      await executor.prepare(registered.id, "roster");
      const readiness = executor.observeReadiness(registered.id);
      assert.equal(readiness.state, "ready");
      assert.deepEqual(readiness.agents.map(agent => [agent.agentId, agent.state]), [[manager.id, "ready"], [developer.id, "failed"]]);
      assert.equal(readiness.agents[1].reasonCode, "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE");
      assert.equal(closed.filter(config => config.role === "manager").length, 0, "a failed child binding cannot close the held Agent");
      assert.equal(turnConfigs.length, 1);

      registered = { ...registered, team: { ...registered.team, consultants: [{ ...registered.team.consultants[0], providerProfileId: "account:new" }] } };
      await executor.prepare(registered.id, "roster");
      assert.ok(executor.observeReadiness(registered.id).agents.every(agent => agent.state === "ready"));
      const result = await executor.consult({ tenantId: "local", projectId: registered.id, consultationId: "consultation:future-selection",
        contextReceiptId: "receipt:future-selection", participantId: developer.id, participantName: developer.name,
        participantRole: developer.role, round: 1, priorResponses: [],
        specification: { bounds: { maxWallTimeMs: 60000, maxTokens: 4000, maxCostMinor: 100 } } });
      assert.equal(result.recommendation, "Current selected runtime.");
      assert.equal(turnConfigs[1].providerProfileId, "account:new");
      assert.equal(turnConfigs[1].profile.target.configuredModel, "new-model", "a future addressed turn uses the saved choice");
      release.resolve();
      assert.equal((await pending).reply, "The original Agent turn completed.");
      assert.equal(turnConfigs.filter(config => config.role === "manager").length, 1);
      registered = { ...registered, revision: registered.revision + 1,
        team: { ...registered.team, manager: { ...registered.team.manager, configuredModel: "changed-agent-model" } } };
      await executor.prepare(registered.id, "roster");
      assert.equal(closed.filter(config => config.role === "manager").length, 1, "an actual Agent selection change still retires its old session");
      assert.equal(opened.filter(config => config.role === "manager").at(-1).profile.target.configuredModel, "changed-agent-model");
    } finally {
      release.resolve(); await Promise.allSettled(pending === undefined ? [] : [pending]);
      await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10TEAMADD-01/FR-RUNTIME-008: additions during preparation ready the latest roster without reopening unchanged sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-team-add-preparing-"));
    let registered = project({ manager, consultants: [developer] });
    const started = Promise.withResolvers(), release = Promise.withResolvers(), opened = [];
    const available = new Set(["codex-cli", "claude-code-cli"]), discovered = [];
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: process.env,
      now: () => "2026-09-27T07:00:00.000Z", loadProject: async () => registered,
      profile: kind => available.has(kind) ? profile(kind) : undefined,
      async ensureRuntimeReady(kind) { if (!available.has(kind)) { discovered.push(kind); available.add(kind); } },
      persistentSessionFactory: { open(config) {
        opened.push(config);
        return { runtimeKind: config.profile.runtimeKind,
          async prepare() { if (config.role === "manager") { started.resolve(); await release.promise; } },
          async runTurn() { assert.fail("Readiness does not start a turn"); },
          async steer() {}, async interrupt() {}, async close() {},
        };
      } },
    });
    let preparing, refreshing;
    try {
      preparing = executor.prepare(registered.id, "roster");
      await started.promise;
      registered = { ...registered, team: { ...registered.team, consultants: [developer, { ...quality, runtimeKind: "openrouter-api" }] } };
      refreshing = executor.prepare(registered.id, "roster");
      release.resolve();
      await Promise.all([preparing, refreshing]);
      assert.deepEqual(executor.observeReadiness(registered.id).agents.map(agent => [agent.agentId, agent.state]),
        [[manager.id, "ready"], [developer.id, "ready"], [quality.id, "ready"]]);
      assert.equal(opened.length, 3, "each profile is prepared once");
      assert.deepEqual(discovered, ["openrouter-api"], "the newly selected provider is discovered on demand");
      await executor.prepare(registered.id, "roster");
      assert.equal(opened.length, 3);
    } finally {
      release.resolve();
      await Promise.allSettled([preparing, refreshing]);
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-68/FR-RUNTIME-003/008: a Codex Manager receives the 24-hour cancellable default", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-codex-manager-long-turn-"));
    let observedTurn;
    const decision = "Done";
    try {
      await executeCodingAgentManagerTurn({
        profile: profile("codex-cli", "gpt-5.6-terra"),
        workspace: root,
        projectId: "project-codex-manager",
        sourceMessageId: "message:codex-manager",
        manager: { ...manager, runtimeKind: "codex-cli" },
        consultants: [],
        trigger: "humanMessage",
        conversation: [],
        projectContext: {
          truncated: false,
          jira: { asOfPosition: "0", truncated: false, items: [] },
          projectPlans: [],
          requirementSets: [],
          planVersions: [],
          consultations: [],
          materialUpdates: [],
          commandReceipts: [],
          consultantResponseFailures: [],
          managerTurnFailures: [],
          outputFiles: [],
          deliveryPreview: { state: "absent", sessionGeneration: 0 },
        },
        parentEnvironment: process.env,
        persistentSession: {
          runtimeKind: "codex-cli",
          sessionId: "session:codex-manager",

          // Runs the scripted provider turn and emits its terminal events.
          async runTurn(turn) {
            assert.ok(existsSync(join(root, ".agents", "skills", "orchestra-manager-decisions", "SKILL.md")),
              "one-shot Manager preparation materializes its skill before dispatch");
            observedTurn = turn;
            return {
              eventTypes: ["turn.completed"],
              finalMessage: decision,
              sessionId: "session:codex-manager",
            };
          },

          // Accepts steering without adding effects beyond this fixture.
          async steer() {},

          // Accepts interruption without adding effects beyond this fixture.
          async interrupt() {},

          // Releases the fixture session or runtime at this lifecycle boundary.
          async close() {},
        },
      });
      assert.equal(observedTurn.timeoutMs, 86_400_000);
      assert.match(
        await readFile(
          join(root, ".codex", "skills", "orchestra-browser", "SKILL.md"),
          "utf8",
        ),
        /This skill is usage guidance, not authority/u,
        "Manager runtimes discover the browser skill without gaining browser authority",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-62/UI-120/151: the exact active Manager turn can be interrupted idempotently", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-interrupt-"));
    let registered = project({ manager, consultants: [developer] });
    const opened = [], closed = [];
    let markStarted;
    let rejectTurn;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const turn = new Promise((_resolve, reject) => {
      rejectTurn = reject;
    });
    let managerTurnCount = 0, held = false, projectBudgetBlocked = false;
    const interruptStarted = Promise.withResolvers(), finishInterrupt = Promise.withResolvers();
    let interrupts = 0;
    const steeredPrompts = [];
    const managerProfile = {
      ...profile("codex-cli"),
    };
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-22T18:00:00.000Z",
      loadProject: async () => registered,
      assertExecutionRunning: async () => { if (held) throw new AgentExecutionPausedError(); },
      profile: () => managerProfile,
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          opened.push(config);
          return {
            runtimeKind: config.profile.runtimeKind,
            sessionId: "session:manager-interrupt",

            // Prepares the scripted provider session before its turn.
            async prepare() {},

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              if (projectBudgetBlocked) throw new ExecutionFailureError({ version: 1, cause: "PROJECT_BUDGET_REACHED",
                stage: "admission", effect: "notStarted", recovery: "none", identity: {} });
              managerTurnCount += 1;
              if (managerTurnCount > 1) {
                throw new Error("CONCURRENT_MANAGER_TURN_REACHED");
              }
              markStarted();
              return turn;
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // ADR-379: records native input steered into the running turn.
            async trySteer(prompt, inputId) { steeredPrompts.push([prompt, inputId]); return true; },

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {
              interrupts += 1;
              interruptStarted.resolve();
              await finishInterrupt.promise;
              rejectTurn(new PersistentCodingAgentSessionError(
                "PERSISTENT_BACKEND_CANCELLED",
              ));
            },

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() { closed.push(config); },
          };
        },
      },
    });
    const request = {
      projectId: registered.id,
      sessionKind: "human",
      sourceMessageId: "message:interrupt-manager",
      contextReceiptId: "context:interrupt-manager",
      contextReceiptHash: "sha256:interrupt-manager",
      trigger: "humanMessage",
      conversation: [{
        messageId: "message:interrupt-manager",
        authorId: "user:owner",
        authorKind: "human",
        content: "Continue.",
      }],
      projectContext: {
        truncated: false,
        jira: { asOfPosition: "0", truncated: false, items: [] },
        projectPlans: [],
        requirementSets: [],
        planVersions: [],
        consultations: [],
        materialUpdates: [],
        commandReceipts: [],
        consultantResponseFailures: [],
        managerTurnFailures: [],
        outputFiles: [],
        deliveryPreview: { state: "absent", sessionGeneration: 0 },
      },
    };
    try {
      const decision = executor.decide(request);
      await started;
      const [active] = executor.observeActiveAttempts(registered.id);
      void decision.catch(() => undefined);
      assert.equal(active.agentId, manager.id);
      assert.equal(active.state, "running");
      // ADR-379: the human's message reaches the running turn with a note that they wait for its final reply.
      assert.equal(await executor.steer({ projectId: registered.id, agentId: manager.id, agentAttemptId: active.agentAttemptId,
        inputId: "message:steered", content: "Also check the menu." }), true);
      assert.equal(await executor.steer({ projectId: registered.id, agentId: manager.id, agentAttemptId: "manager-turn:stale",
        inputId: "message:stale", content: "Wrong turn." }), false, "steering binds to the exact running turn");
      assert.equal(steeredPrompts.length, 1);
      assert.equal(steeredPrompts[0][1], "message:steered");
      assert.match(steeredPrompts[0][0], /forward_to_project with messageId "message:steered"/);
      assert.deepEqual(JSON.parse(steeredPrompts[0][0].split("\n\nHUMAN_MESSAGE ")[1]),
        { messageId: "message:steered", content: "Also check the menu." });
      registered = { ...registered, team: { ...registered.team, consultants: [developer, quality] } };
      await executor.prepare(registered.id, "roster");
      assert.equal(opened.filter(config => config.role === "manager").length, 1, "P10TEAMADD-01: adding a profile reuses the active Agent session");
      assert.equal(closed.filter(config => config.role === "manager").length, 0);
      assert.equal(executor.observeReadiness(registered.id).agents.find(agent => agent.agentId === quality.id).state, "ready");
      assert.deepEqual(executor.observeActiveAttempts(registered.id), [active], "the active turn and its controls survive the addition");
      await assert.rejects(
        executor.decide({
          ...request,
          sourceMessageId: "message:second-manager-turn",
          contextReceiptId: "context:second-manager-turn",
          contextReceiptHash: "sha256:second-manager-turn",
        }),
        /PROJECT_RUNTIME_MANAGER_TURN_ALREADY_ACTIVE/u,
        "a second Manager turn cannot overwrite the active control",
      );
      assert.equal(managerTurnCount, 1);
      await assert.rejects(
        executor.interrupt({
          tenantId: "local",
          projectId: registered.id,
          agentId: manager.id,
          agentAttemptId: "manager-turn:stale",
          expectedVersion: 1,
          idempotencyKey: "interrupt:stale",
        }),
        /AGENT_ATTEMPT_NOT_ACTIVE/u,
      );
      const command = {
        tenantId: "local",
        projectId: registered.id,
        agentId: manager.id,
        agentAttemptId: active.agentAttemptId,
        expectedVersion: 1,
        idempotencyKey: "interrupt:manager",
      };
      const stopping = executor.interrupt(command);
      await interruptStarted.promise;
      let secondSettled = false;
      const secondStop = executor.interrupt({ ...command, idempotencyKey: "interrupt:second-control" })
        .then(result => { secondSettled = true; return result; });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(secondSettled, false, "a distinct Stop command joins exact pending native settlement");
      finishInterrupt.resolve();
      const receipt = await stopping;
      assert.deepEqual(await secondStop, receipt);
      assert.equal(interrupts, 1, "concurrent controls never send a second native cancellation");
      assert.equal(receipt.state, "interruptRequested");
      await assert.rejects(decision, /PERSISTENT_BACKEND_CANCELLED/u);
      assert.deepEqual(executor.observeActiveAttempts(registered.id), []);
      assert.equal(
        executor.observeReadiness(registered.id)?.state,
        "ready",
        "stopping a response opens a fresh ready Manager session",
      );
      assert.deepEqual(await executor.interrupt(command), receipt);
      projectBudgetBlocked = true;
      const priorClosed = closed.length;
      await assert.rejects(executor.decide({ ...request, sourceMessageId: "message:budget-manager",
        contextReceiptId: "context:budget-manager", contextReceiptHash: "sha256:budget-manager" }), /PROJECT_BUDGET_REACHED/u);
      assert.equal(executor.observeReadiness(registered.id)?.state, "ready", "budget refusal keeps a healthy Manager ready");
      assert.equal(closed.length, priorClosed, "admission-only refusals retain the Manager session");
      projectBudgetBlocked = false;
      held = true;
      await assert.rejects(executor.decide({ ...request, sourceMessageId: "message:held-manager",
        contextReceiptId: "context:held-manager", contextReceiptHash: "sha256:held-manager" }), /AGENT_EXECUTION_PAUSED/u);
      assert.equal(managerTurnCount, 1, "a pause before provider entry starts no turn");
      assert.equal(executor.observeReadiness(registered.id)?.state, "ready", "a human hold is not a backend failure");
      assert.deepEqual(executor.observeActiveAttempts(registered.id), []);
      await assert.rejects(
        executor.interrupt({ ...command, agentAttemptId: "manager-turn:other" }),
        /AGENT_ATTEMPT_INTERRUPT_IDEMPOTENCY_CONFLICT/u,
      );
    } finally {
      finishInterrupt.resolve();
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("FR-RUNTIME-008/009/PM-125: exact idle repair closes before stopped proof without provider readiness or replay", async () => {
    for (const mode of ["repair", "failed-close", "unknown", "restarted", "retry", "target", "post-stop-change", "changed-binding"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-idle-task-release-"));
      const owner = { ...developer, runtimeKind: "codex-cli" }, target = { ...quality, runtimeKind: "claude-code-cli" };
      const registered = project({ manager, consultants: [owner, target] });
      const task = { ...consultantChildTask(registered.id, "task:idle-repair"), assignmentGeneration: 1, managerTask: managerTask("implementation") };
      const { assignedByAgentId: _author, kind: _kind, summary: _summary, ...contract } = task.managerTask;
      task.executionContract = contract;
      const state = { ...managedWorkItem(task), projectId: registered.id, assignmentGeneration: 1, executionContract: contract,
        assignments: [{ active: true, generation: 1, owner: { kind: "agent", id: owner.id } }] };
      const work = { tenantId: "tenant:local", projectId: registered.id, journeyId: "journey:idle", taskId: task.scope.taskId,
        workItemId: task.workItemId, workKind: "implementation", targetAgentId: owner.id, managerTask: task.managerTask,
        planVersion: consultantPlan(registered.id) };
      const entered = deferred(), complete = deferred(), closeFinish = deferred(), useEntered = deferred(), useFinish = deferred();
      let closeEntered = deferred();
      const events = [], tasks = new Map(), ownership = new FakeAgentProcessOwnership();
      let closeFailure = mode === "failed-close" || mode === "changed-binding", blockedOwner = false, blockedTarget = false, holdClose = false, assignment, cwd, turns = 0, currentAuthority = true;
      const originalQuiesce = ownership.quiesce.bind(ownership);
      ownership.quiesce = async attemptId => { events.push("quiesce"); await originalQuiesce(attemptId); if (mode === "post-stop-change") currentAuthority = false; };
      const options = { executionRoot: root, parentEnvironment: process.env, now: () => "2026-10-06T22:00:00.000Z",
        loadProject: async () => registered, profile: runtimeKind => ({ ...executableProfile(), runtimeKind,
          target: { ...executableProfile().target, runtimeKind } }),
        ensureRuntimeReady: async kind => { if (kind === "codex-cli" && blockedOwner || kind === "claude-code-cli" && blockedTarget) throw new Error("EXACT_PROVIDER_UNAVAILABLE"); },
        providerBindingAvailable: async () => true,
        processOwnership: ownership,
        agentBridge: { async provision(input) { tasks.set(input.attemptId, input.task); return { bearerToken: `bridge:${input.attemptId}` }; },
          latestUpdate(attemptId) { return { kind: "question", summary: "Waiting.", idempotencyKey: `question:${attemptId}`, task: tasks.get(attemptId) }; },
          async revoke() { events.push("revoke"); } }, agentBridgeEndpoint: () => "http://127.0.0.1:1",
        persistentSessionFactory: { open(config) { cwd = config.cwd; return { runtimeKind: config.profile.runtimeKind,
          async runTurn() { turns++; entered.resolve(); await complete.promise; await writeFile(join(config.cwd, "kept.txt"), "retained work"); return { eventTypes: ["turn.completed"], finalMessage: "Waiting." }; },
          async steer() {}, async interrupt() {}, async close() { events.push("close"); closeEntered.resolve(); if (holdClose) await closeFinish.promise;
            if (closeFailure) throw new Error("EXACT_CLOSE_FAILED"); if (mode !== "unknown") ownership.set(assignment.attemptId, "stopped"); } }; } } };
      const first = new ProjectTeamCodingAgentExecutor(options), next = new ProjectTeamCodingAgentExecutor(options);
      let execution;
      try {
        assignment = await first.assign(work);
        ownership.set(assignment.attemptId, "running");
        const run = { ...work, assignment, taskContext: task };
        execution = first.execute(run); void execution.catch(() => undefined); await entered.promise;
        const repair = { projectId: registered.id, workItem: state, operationId: `repair:${mode}`, validate: async () => {
          if (!currentAuthority) throw new Error("CURRENT_AUTHORITY_CHANGED"); } };
        await assert.rejects(first.repairTaskRuntime(repair), /TASK_REPAIR_ATTEMPT_STILL_RUNNING/);
        assert.deepEqual(events, [], "active exact writer receives no close or native operation");
        complete.resolve(); assert.equal((await execution).disposition, "question");
        const packetPath = join(root, createHash("sha256").update(registered.id).digest("hex").slice(0, 24), "task-recovery",
          createHash("sha256").update(state.id).digest("hex"), "current.json");
        const originalPacket = await readFile(packetPath);
        const same = mode === "restarted" ? next : first;
        blockedOwner = true;
        if (mode === "changed-binding") {
          blockedOwner = false;
          registered.team.consultants[0] = { ...owner, providerProfileId: "provider-profile:new-human-selection" };
          await assert.rejects(first.prepareRetry({ ...repair, executionStarted: true }), /EXACT_CLOSE_FAILED/);
          assert.deepEqual(events, ["close"], "readiness resolves the new binding without disposing the old identity or swallowing close failure");
          closeFailure = false; events.length = 0;
          await first.prepareRetry({ ...repair, executionStarted: true });
          assert.deepEqual(events, ["close", "revoke", "quiesce"], "the still-owned old session can be released by a later explicit retry");
        } else if (mode === "target") {
          blockedTarget = true;
          await assert.rejects(first.prepareRetry({ ...repair, executionStarted: true, targetAgentId: target.id }), /EXACT_PROVIDER_UNAVAILABLE/);
          assert.deepEqual(events, [], "an unavailable selected target cannot release prior custody");
          blockedTarget = false;
          await first.prepareRetry({ ...repair, executionStarted: true, targetAgentId: target.id });
          assert.deepEqual(events, ["close", "revoke", "quiesce"]);
        } else if (mode === "retry") {
          blockedOwner = false;
          await first.prepareRetry({ ...repair, executionStarted: true });
          assert.deepEqual(events, ["close", "revoke", "quiesce"], "ordinary retry also releases an idle exact runtime before stopped proof");
        } else if (mode === "restarted" || mode === "unknown") {
          if (mode === "unknown") ownership.set(assignment.attemptId, "unknown");
          await assert.rejects(same.repairTaskRuntime(repair), mode === "restarted" ? /OWNER_STILL_RUNNING/ : /OWNERSHIP_UNAVAILABLE/);
          assert.equal(await same.readTaskRuntimeRepair(repair), undefined, "unproved native stop never creates a repair receipt");
          assert.equal(turns, 1);
        } else if (mode === "post-stop-change") {
          await assert.rejects(first.repairTaskRuntime(repair), /CURRENT_AUTHORITY_CHANGED/);
          assert.deepEqual(await next.readTaskRuntimeRepair(repair), { workItemId: state.id, attemptId: assignment.attemptId },
            "positive stop is durably recorded before post-effect authority failure");
          const count = events.length;
          assert.deepEqual(await next.repairTaskRuntime(repair), { attemptId: assignment.attemptId });
          assert.equal(events.length, count, "historical replay never operates after the authority change");
        } else {
          await assert.rejects(first.repairTaskRuntime({ ...repair, workItem: { ...state, assignmentGeneration: 2 } }), /AUTHORITY_CHANGED/);
          await assert.rejects(first.repairTaskRuntime({ ...repair, validate: async () => { throw new Error("CURRENT_AUTHORITY_CHANGED"); } }), /CURRENT_AUTHORITY_CHANGED/);
          assert.deepEqual(events, []);
          if (mode === "failed-close") {
            await assert.rejects(first.repairTaskRuntime(repair), /EXACT_CLOSE_FAILED/);
            assert.deepEqual(events, ["close"], "failed close must not claim stopped proof or revoke the retained identity");
            assert.equal(await first.readTaskRuntimeRepair(repair), undefined);
            closeFailure = false; events.length = 0; closeEntered = deferred();
          }
          holdClose = true;
          const reservation = { projectId: registered.id, workItemId: state.id, validate: repair.validate };
          const releasing = first.withTaskRepair(reservation, async () => {
            const result = await first.repairTaskRuntime(repair);
            useEntered.resolve(); await useFinish.promise;
            return result;
          });
          void releasing.catch(() => undefined); await closeEntered.promise;
          await assert.rejects(first.execute(run), /TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS/);
          closeFinish.resolve(); await useEntered.promise;
          await assert.rejects(first.execute(run), /TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS/, "the fence remains held between native stop and the companion Git effect");
          await assert.rejects(first.repairTaskRuntime({ ...repair, operationId: "unrelated-concurrent-repair" }), /TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS/,
            "an unrelated caller cannot borrow the held callback's reservation");
          useFinish.resolve(); assert.deepEqual(await releasing, { attemptId: assignment.attemptId });
          assert.equal(await first.withTaskRepair(reservation, async () => "released"), "released", "success releases the reservation");
          await assert.rejects(first.withTaskRepair(reservation, async () => { throw new Error("COMPANION_EFFECT_FAILED"); }), /COMPANION_EFFECT_FAILED/);
          assert.equal(await first.withTaskRepair(reservation, async () => "released-again"), "released-again", "failure also releases the reservation");
          assert.deepEqual(events, ["close", "revoke", "quiesce"]);
          const saved = await first.readTaskRuntimeRepair(repair);
          assert.deepEqual(saved, { workItemId: state.id, attemptId: assignment.attemptId });
          const count = events.length;
          assert.deepEqual(await next.repairTaskRuntime({ ...repair, workItem: { ...state, assignmentGeneration: 2,
            executionContract: { ...contract, stopCondition: "new generation" } }, validate: async () => { throw new Error("MUST_NOT_OPERATE_NEW_GENERATION"); } }),
          { attemptId: assignment.attemptId }, "lost reply/restart uses the historical completed proof without touching a changed assignment");
          await assert.rejects(next.repairTaskRuntime({ ...repair, workItem: { ...state, id: "different-task" } }), /IDEMPOTENCY_CONFLICT/);
          assert.equal(events.length, count, "replay performs no close/quiesce/provider call");
        }
        assert.deepEqual(await readFile(packetPath), originalPacket, "release does not rewrite the saved Task packet");
        assert.equal(await readFile(join(cwd, "kept.txt"), "utf8"), "retained work");
        assert.equal(turns, 1, "repair never replays the provider turn");
      } finally {
        complete.resolve(); closeFinish.resolve(); useFinish.resolve(); closeFailure = false;
        await execution?.catch(() => undefined); await first.deleteProjectData(registered.id); await next.deleteProjectData(registered.id);
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  await assertContractCase("FR-RUNTIME-008/PM-125: restart reattaches the exact Task, copies only a stopped attempt, and preserves waiting replies", async () => {
    for (const mode of ["reattach", "replacement", "runtime-restart", "provider-reset", "provider-settled", "provider-repeat", "provider-reply", "provider-switch", "waiting", "unknown", "changed", "retry", "retry-repeated", "retry-unknown", "retry-self", "retry-handoff", "retry-overflow", "retry-history", "retry-config", "retry-operator"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-task-recovery-"));
      const owner = mode === "retry-self" ? manager : developer;
      const managerStarted = deferred(), releaseManager = deferred();
      let managerRun;
      const registered = project({ manager, consultants: [{ ...developer, runtimeKind: mode === "provider-switch" ? "claude-code-cli" : "codex-cli" }] });
      const started = deferred(), release = deferred();
      const task = { ...consultantChildTask(registered.id, "task:manager-response"), assignmentGeneration: 1,
        constraints: ["authority:work-item-ledger", "work-item-scope:task"], managerTask: managerTask("implementation") };
      const { assignedByAgentId: _author, kind: _kind, summary: _summary, ...contract } = task.managerTask;
      task.executionContract = contract;
      const current = { ...managedWorkItem(task), projectId: registered.id, titleRef: `title:${task.managerTask.summary}`, assignmentGeneration: 1, executionContract: contract,
        assignments: [{ active: true, generation: 1, owner: { kind: "agent", id: owner.id } }] };
      const work = { tenantId: "tenant:local", projectId: registered.id, journeyId: "journey:manager-response",
        taskId: "task:manager-response", workItemId: task.workItemId, workKind: "implementation",
        targetAgentId: owner.id, managerTask: task.managerTask, planVersion: consultantPlan(registered.id) };
      const tasks = new Map(), turns = [], configs = [], contextRefreshes = [];
      const providerLimit = mode.startsWith("provider-");
      const startsWithQuestion = mode === "waiting" || mode === "provider-reply";
      const providerResetAt = "2026-09-11T13:00:00.000Z";
      const laterResetAt = "2026-09-11T14:00:00.000Z";
      const providerStop = (attemptId, reset = providerResetAt) => new ExecutionFailureError({
        version: 1, stage: "execution", cause: "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED",
        effect: "uncertain", recovery: "reconcile", providerResetAt: reset,
        identity: { taskId: task.workItemId, attemptId },
      });
      let observedAt = "2026-09-11T12:00:00.000Z";
      let beforeReset = false;
      const ownership = new FakeAgentProcessOwnership();
      const receiptReads = [], diagnostics = [];
      ownership.unknownOperationOutcomes = async attempt => {
        receiptReads.push(attempt);
        if (mode === "replacement") throw new Error("RECEIPTS_UNAVAILABLE");
        return mode === "runtime-restart" || providerLimit ? 1 : 0;
      };
      let operatorWriter;
      const options = { executionRoot: root, parentEnvironment: process.env, now: () => observedAt,
        diagnostics: { async record(event) { diagnostics.push(event); return { diagnosticId: "diagnostic:fixture" }; } },
        ...(mode === "retry-operator" ? { projectGit: { async readProject() { return undefined; }, async readWorkspaceWriter() { return operatorWriter; } } } : {}),
        refreshTaskContext: async (currentTask, agentId, followup) => {
          assert.equal(currentTask.workItemVersion, current.version);
          assert.equal(agentId, owner.id);
          contextRefreshes.push(followup ?? "recovery");
          return { ...currentTask, decisionAndSourceRefs: [...currentTask.decisionAndSourceRefs, "context:current"] };
        },
        // Builds the Task prompt for this contract case.
        loadProject: async () => {
          assert.equal(beforeReset, false, "a held task does not select a runtime");
          return registered;
        }, profile: kind => ({ ...profile(kind),
          // ADR-266: instructions plus a brief marker, so retained retries exercise compaction.
          buildTaskPrompt(input) {
            const prompt = input.managerResponse === undefined
              ? `Fixture Task instructions.\nTASK_BOOTSTRAP_JSON=${JSON.stringify({ generation: input.taskContext.assignmentGeneration ?? null })}`
              : "Fixture manager reply.";
            return prompt;
          }, }), processOwnership: ownership,
        // Issues bounded bridge authority for the fixture attempt.
        agentBridge: { /** Issues bounded bridge authority for the fixture attempt. */ async provision(input) { tasks.set(input.attemptId, input.task); return { bearerToken: `bridge:${input.attemptId}` }; },

          // Returns the latest typed update recorded for the fixture attempt.
          latestUpdate(attemptId) { return { kind: "question", summary: "Need the bounded Manager decision.",
            // Revokes the fixture attempt's bridge authority.
            idempotencyKey: `question:${attemptId}`, artifactRefs: [], checkRefs: [], task: tasks.get(attemptId) }; }, /** Revokes the fixture attempt's bridge authority. */ async revoke() {} },
        agentBridgeEndpoint: () => "http://127.0.0.1:1" };
      // Opens the scripted session used by this contract case.
      const create = first => new ProjectTeamCodingAgentExecutor({ ...options, persistentSessionFactory: { /** Opens the scripted session used by this contract case. */ open(config) {
        if (config.role !== "manager") configs.push(config);
        // Runs the scripted provider turn and emits its terminal events.
        return { runtimeKind: config.profile.runtimeKind, /** Runs the scripted provider turn and emits its terminal events. */ async runTurn(turn) {
          if (config.role === "manager") {
            managerStarted.resolve(); await releaseManager.promise;
            return { eventTypes: ["turn.completed"], finalMessage: "Retry recorded." };
          }
          turns.push({ first, attemptId: config.authority.attemptId, reconnect: turn.reconnectExisting === true, prompt: turn.prompt });
          if (first && (mode !== "runtime-restart" || turns.length === 1)) {
            await writeFile(join(config.cwd, "unfinished.txt"), "preserved work");
            await writeFile(join(config.cwd, "output", "partial.txt"), "partial output");
            turn.onActivity?.();
            started.resolve();
            if (mode === "retry-overflow") { await release.promise; throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_CONTEXT_WINDOW_EXCEEDED"); }
            if (mode === "retry-history") { await release.promise; throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_PROVIDER_HISTORY_INVALID"); }
            if (mode === "retry-config") { await release.promise; throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_CONFIGURATION_INVALID"); }
            if (mode === "retry-repeated") { await release.promise; throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_ACP_RUNTIME_FAILURE"); }
            if (providerLimit && !startsWithQuestion) {
              await release.promise;
              throw providerStop(config.authority.attemptId);
            }
            if (mode === "runtime-restart") { await release.promise; throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_TRANSPORT_FAILURE"); }
            if (!startsWithQuestion) { await release.promise; throw new Error("SYNTHETIC_OLD_CONTROLLER_EXIT"); }
          } else {
            if (turn.reconnectExisting && ["replacement", "runtime-restart", "unknown"].includes(mode)) throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_TRANSPORT_FAILURE");
            if (mode === "provider-repeat" && turns.length === 2) throw providerStop(config.authority.attemptId, laterResetAt);
            if (mode === "provider-reply" && turns.length === 2) {
              assert.equal(turn.clientTurnId, "manager:reply:reply:1");
              throw providerStop(config.authority.attemptId);
            }
            if (mode === "provider-reply") assert.equal(turn.clientTurnId, config.authority.attemptId);
            if (mode === "retry-repeated" && turns.length === 2) throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_ACP_RUNTIME_FAILURE");
            if (!mode.startsWith("retry")) {
              const packet = JSON.parse(await readFile(join(config.cwd, ".orchestra", "TASK.json"), "utf8"));
              assert.ok(packet.task.decisionAndSourceRefs.includes("context:current"), `${mode}: recovered local packet contains refreshed context`);
              assert.ok(tasks.get(config.authority.attemptId).decisionAndSourceRefs.includes("context:current"), "MCP uses the same refreshed context");
            }
            assert.equal(await readFile(join(config.cwd, "unfinished.txt"), "utf8"), "preserved work");
            assert.equal(await readFile(join(config.cwd, "output", "partial.txt"), "utf8"), "partial output");
            if (turn.reconnectExisting) turn.onReconnected?.(); else turn.onFirstActivity?.();
          }
          return { eventTypes: ["turn.completed"], finalMessage: "Waiting for the decision." };
        // Accepts steering without adding effects beyond this fixture.
        }, /** Accepts steering without adding effects beyond this fixture. */ async steer() {}, /** Accepts interruption without adding effects beyond this fixture. */ async interrupt() {}, /** Releases the fixture session or runtime at this lifecycle boundary. */ async close() {} };
      } } });
      const first = create(true), next = create(false);
      let originalRun;
      try {
        const activation = { projectId: registered.id, workItemId: task.workItemId, assignmentGeneration: 1 };
        const recoveryCoordinate = { ...activation, targetAgentId: owner.id };
        assert.equal(await next.taskActivationState(activation), "notStarted");
        assert.deepEqual(await next.taskRecoveryObservation(recoveryCoordinate), { status: "absent" });
        const assignment = await first.assign(work);
        originalRun = first.execute({ ...work, assignment, taskContext: task });
        void originalRun.catch(() => undefined);
        await started.promise;
        // The scripted waiting turn signals activity before its terminal question is persisted.
        if (startsWithQuestion) assert.equal((await originalRun).disposition, "question");
        if (!startsWithQuestion) await assert.rejects(first.prepareRetry({
          projectId: registered.id, workItem: current, executionStarted: true,
        }), /TASK_RETRY_ATTEMPT_STILL_RUNNING/, "a real Task writer still fences retry");
        assert.equal(await next.taskActivationState(activation), "started", "a persisted generation cannot start twice after restart");
        assert.equal(await next.taskActivationState({ ...activation, assignmentGeneration: 2 }), "notStarted", "a retained predecessor does not hide the new reply generation");
        assert.equal(await next.taskActivationState({ ...activation, assignmentGeneration: 0 }), "unknown", "a future recovery packet cannot authorize stale execution");
        const retainedCoordinate = await next.taskRecoveryObservation(recoveryCoordinate);
        assert.equal(retainedCoordinate.status, "current");
        assert.equal(retainedCoordinate.phase, startsWithQuestion ? "waiting" : "executing");
        assert.equal(retainedCoordinate.attemptId, assignment.attemptId);
        assert.equal(retainedCoordinate.recordedAt, options.now());
        assert.equal((await next.taskRecoveryObservation({ ...recoveryCoordinate, assignmentGeneration: 2 })).status, "stale");
        assert.equal((await next.taskRecoveryObservation({ ...recoveryCoordinate, assignmentGeneration: 0 })).status, "unknown");
        const otherOwnerId = owner.id === manager.id ? developer.id : manager.id;
        assert.equal((await next.taskRecoveryObservation({ ...recoveryCoordinate, targetAgentId: otherOwnerId })).status, "unknown");
        ownership.set(assignment.attemptId, ["unknown", "retry-unknown"].includes(mode) ? "running" : "stopped");
        const recovery = { projectId: registered.id, targetAgentId: owner.id, workItem: current, isCurrent: async () => mode !== "changed" };
        if (mode === "runtime-restart") {
          release.resolve();
          await assert.rejects(originalRun, /PERSISTENT_BACKEND_TRANSPORT_FAILURE/);
          const interrupted = await next.taskRecoveryObservation(recoveryCoordinate);
          assert.equal(interrupted.phase, "failed");
          assert.equal(interrupted.failureRetryable, false, "a lost response never permits request replay");
          assert.equal(interrupted.failure.recovery, "reconcile", "saved receipts admit exact runtime reconciliation");
        }
        if (mode.startsWith("retry")) {
          release.resolve(); await originalRun.catch(() => undefined);
          if (mode === "retry-self") {
            managerRun = next.decide(managerTurnRequest(registered.id, "message:self-retry"));
            await managerStarted.promise;
            assert.ok(next.observeActiveAttempts(registered.id).some(control => control.agentId === owner.id));
          }
          const observed = await next.taskExecutionObservation(activation);
          assert.equal(observed.phase, "failed");
          assert.equal(observed.workspaceRetained, undefined);
          assert.equal(observed.checkout, undefined);
          const checkout = await next.taskCheckoutObservation({ projectId: registered.id, workItem: current });
          assert.equal(checkout.workspaceRetained, true);
          assert.equal(checkout.checkout.path, configs[0].cwd, "an explicit read sees the retained Task checkout");
          assert.equal(checkout.checkout.conversationWorkspace, false);
          assert.equal(checkout.checkout.writableThrough, "assignedTask");
          assert.equal(observed.ownerId, owner.id);
          assert.equal(await next.taskExecutionObservation({ ...activation, projectId: "other-project" }), undefined);
          assert.equal(observed.firstActivityAt, options.now());
          assert.equal(observed.lastActivityAt, options.now());
          const retry = { projectId: registered.id, workItem: current, executionStarted: true };
          await assert.rejects(next.prepareRetry({ ...retry, workItem: { ...current, assignmentGeneration: 2 } }), /AUTHORITY_CHANGED/);
          if (mode === "retry-repeated") {
            assert.equal(observed.repeatedRuntimeFailure, undefined);
            await next.prepareRetry(retry);
            const replacement = await next.assign(work);
            await assert.rejects(next.execute({ ...work, assignment: replacement, taskContext: { ...task, assignmentGeneration: 2 } }),
              /PERSISTENT_BACKEND_ACP_RUNTIME_FAILURE/);
            const repeated = await next.taskExecutionObservation({ ...activation, assignmentGeneration: 2 });
            assert.equal(repeated.repeatedRuntimeFailure, true);
            assert.match(repeated.recoveryHint, /reconcile pending tool results/u);
            assert.equal((await next.taskExecutionObservation(activation)).recoveryHint, undefined, "an older generation has no retry advice");
            assert.equal(diagnostics.filter(value => value.code === "TASK_RUNTIME_FAILURE_REPEATED").length, 1);
            assert.equal(turns.length, 2, "reading the hint does not start a retry");
            ownership.set(replacement.attemptId, "stopped");
            await next.prepareRetry({ ...retry, workItem: { ...current, assignmentGeneration: 2 } });
            const resumed = await next.assign(work);
            assert.equal((await next.execute({ ...work, assignment: resumed, taskContext: { ...task, assignmentGeneration: 3 } })).disposition, "question");
            assert.deepEqual(configs[2].providerConversation, configs[0].providerConversation);
            assert.match(turns[2].prompt, /Continue only the unfinished step/u);
            assert.equal((await next.taskExecutionObservation({ ...activation, assignmentGeneration: 3 })).recoveryHint, undefined);
          } else if (mode === "retry-operator") {
            const state = { ...current, version: 7, assignmentGeneration: 2, waitKind: "NONE", reconciliationRequired: false,
              assignments: [{ active: true, generation: 2, owner: { kind: "agent", id: owner.id } }] };
            const directory = join(root, createHash("sha256").update(registered.id).digest("hex").slice(0, 24),
              "task-recovery", createHash("sha256").update(state.id).digest("hex"));
            const packetPath = join(directory, "current.json"), packetBytes = await readFile(packetPath), packet = JSON.parse(packetBytes);
            const manifestPath = join(directory, "operator-continuation.json"), reservedAttempt = "reserved-gen2";
            let currentAuthority = true;
            const operatorRetry = { projectRevision: registered.revision, commandId: "human-command:fixture", clientRef: "recover",
              activationObservationDigest: "a".repeat(64), async assertCurrent() {
                if (!currentAuthority) throw new Error("TASK_OPERATOR_CONTINUATION_AUTHORITY_CHANGED"); } };
            const manifest = { schemaVersion: "orchestra.task-operator-continuation.v1", authorizationRef: "human:fixture", authorizedAt: options.now(),
              policy: "continueWithoutReplay", outcome: "unknown", projectId: registered.id, projectRevision: registered.revision,
              workItemId: state.id, workItemVersion: state.version, assignmentGeneration: 2, nextAssignmentGeneration: 3,
              ownerAgentId: owner.id, taskStateDigest: operatorAuthorityDigest(state), executionContractDigest: operatorAuthorityDigest(state.executionContract),
              activationObservationDigest: operatorRetry.activationObservationDigest, commandId: operatorRetry.commandId, clientRef: operatorRetry.clientRef,
              retained: { attemptId: assignment.attemptId, assignmentGeneration: 1, fence: assignment.fence, packetSha256: operatorDigest(packetBytes) },
              reservedAttempts: [{ attemptId: reservedAttempt, assignmentGeneration: 2, nativeCustody: "absent" }] };
            const input = { ...retry, workItem: state, operatorRetry };
            await assert.rejects(next.prepareRetry({ ...input, operatorRetry: undefined }), /AUTHORITY_CHANGED/);
            await assert.rejects(next.prepareRetry(input), /NOT_ADMITTED/);
            const save = value => writeFile(manifestPath, JSON.stringify(value));
            await save(manifest);
            ownership.set(reservedAttempt, "absent");
            for (const key of ["projectId", "projectRevision", "workItemId", "workItemVersion", "assignmentGeneration", "nextAssignmentGeneration",
              "ownerAgentId", "taskStateDigest", "executionContractDigest", "activationObservationDigest", "commandId", "clientRef"]) {
              await save({ ...manifest, [key]: typeof manifest[key] === "number" ? manifest[key] + 1 : "changed" });
              await assert.rejects(next.prepareRetry(input), /AUTHORITY_CHANGED/, key);
            }
            await save({ ...manifest, retained: { ...manifest.retained, packetSha256: "0".repeat(64) } });
            await assert.rejects(next.prepareRetry(input), /PACKET_CHANGED/);
            await save(manifest);
            operatorWriter = { projectId: registered.id, workItemId: state.id, agentId: owner.id, attemptId: "unlisted-writer", fence: 8 };
            await assert.rejects(next.prepareRetry(input), /AUTHORITY_CHANGED/);
            operatorWriter = { ...operatorWriter, attemptId: reservedAttempt };
            ownership.set(assignment.attemptId, "running");
            await assert.rejects(next.prepareRetry(input), /OWNER_STILL_RUNNING/);
            ownership.set(assignment.attemptId, "stopped"); ownership.set(reservedAttempt, "running");
            await assert.rejects(next.prepareRetry(input), /OWNER_STILL_RUNNING/);
            ownership.set(reservedAttempt, "absent");
            const quiesce = ownership.quiesce.bind(ownership);
            ownership.quiesce = async id => { await quiesce(id); currentAuthority = false; };
            await assert.rejects(next.prepareRetry(input), /AUTHORITY_CHANGED/, "current authority must be checked again after stop");
            currentAuthority = true;
            ownership.quiesce = async id => { await quiesce(id); await writeFile(packetPath, Buffer.concat([packetBytes, Buffer.from("\n")])); };
            await assert.rejects(next.prepareRetry(input), /PACKET_CHANGED/, "raw packet changes during stop invalidate the grant");
            await writeFile(packetPath, packetBytes); ownership.quiesce = quiesce;
            await next.prepareRetry(input);
            assert.ok(ownership.calls.includes(assignment.attemptId)); assert.ok(ownership.operatorCalls.includes(reservedAttempt));
            assert.deepEqual(await readFile(packetPath), packetBytes, "preflight preserves the original gen1 custody bytes");
            assert.equal(JSON.parse(await readFile(manifestPath)).outcome, "unknown");
            await assert.rejects(next.recover({ ...recovery, workItem: state }), /AUTHORITY_CHANGED/, "automatic recovery cannot consume the Task operator exception");
            const replacement = await next.assign(work);
            assert.notEqual(replacement.attemptId, assignment.attemptId);
            assert.equal((await next.execute({ ...work, assignment: replacement, taskContext: { ...task, assignmentGeneration: 3 } })).disposition, "question");
            assert.deepEqual(configs[1].providerConversation, configs[0].providerConversation, "explicit recovery retains the same owner's conversation");
            assert.equal(await readFile(join(configs[0].cwd, "unfinished.txt"), "utf8"), "preserved work");
            assert.equal(packet.phase, "failed", "the retained failure was never rewritten to notStarted");
          } else if (mode === "retry-unknown") {
            await assert.rejects(next.prepareRetry(retry), /OWNER_STILL_RUNNING/);
            assert.equal(configs.length, 1);
          } else {
            await next.prepareRetry(retry);
            await next.prepareRetry({ ...retry, workItem: { ...current,
              executionContract: Object.fromEntries(Object.entries(current.executionContract).reverse()) } });
            await assert.rejects(next.prepareRetry({ ...retry, workItem: { ...current,
              executionContract: { ...current.executionContract, stopCondition: "changed authority" } } }), /AUTHORITY_CHANGED/);
            const nextOwner = mode === "retry-handoff" ? manager.id : owner.id;
            const nextState = { ...current, assignmentGeneration: 2,
              assignments: [{ active: true, generation: 2, owner: { kind: "agent", id: nextOwner } }] };
            await assert.rejects(next.prepareRetry({ ...retry, workItem: nextState }), /AUTHORITY_CHANGED/);
            await next.prepareRetry({ ...retry, executionStarted: false, workItem: nextState });
            const replacementWork = { ...work, targetAgentId: nextOwner };
            const replacement = await next.assign(replacementWork);
            assert.notEqual(replacement.attemptId, assignment.attemptId);
            assert.equal((await next.execute({ ...replacementWork, assignment: replacement, taskContext: { ...task, assignmentGeneration: 2 } })).disposition, "question");
            assert.notEqual(configs[1].cwd, configs[0].cwd);
            if (["retry-overflow", "retry-history"].includes(mode)) {
              assert.notDeepEqual(configs[1].providerConversation, configs[0].providerConversation,
                "an unusable provider conversation is not resumed by the explicit retry");
              assert.equal(configs[1].authority.taskId, configs[0].authority.taskId, "fresh history still belongs to the same Task");
              assert.equal(configs[1].authority.logicalAgentId, configs[0].authority.logicalAgentId, "history repair never substitutes the owner");
              assert.notEqual(configs[1].authority.attemptId, configs[0].authority.attemptId, "fresh history receives fresh execution authority");
              assert.match(turns.at(-1).prompt, /Fixture Task instructions\./u, "a fresh conversation receives the full instructions");
              assert.match(turns.at(-1).prompt, /^TASK_BOOTSTRAP_JSON=\{"generation":2\}$/mu);
            } else if (mode !== "retry-handoff") {
              assert.deepEqual(configs[1].providerConversation, configs[0].providerConversation,
                "retry after process replacement preserves provider conversation identity");
              assert.notEqual(configs[1].authority.attemptId, configs[0].authority.attemptId,
                "retained history does not reuse execution authority");
              const retried = turns.at(-1).prompt;
              assert.match(turns[0].prompt, /Fixture Task instructions\./u);
              assert.doesNotMatch(retried, /Fixture Task instructions\./u, "ADR-266: a retained retry does not repeat unchanged instructions");
              assert.match(retried, /^TASK_BOOTSTRAP_JSON=\{"generation":2\}$/mu, "ADR-266: the changed brief is delivered");
            } else {
              assert.notDeepEqual(configs[1].providerConversation, configs[0].providerConversation,
                "a different owner cannot inherit the prior provider conversation");
            }
            assert.equal(await readFile(join(configs[0].cwd, "unfinished.txt"), "utf8"), "preserved work");
            assert.equal(await readFile(join(configs[1].cwd, "unfinished.txt"), "utf8"), "preserved work", "fresh history keeps the saved source");
            assert.equal(await readFile(join(configs[1].cwd, "output", "partial.txt"), "utf8"), "partial output", "fresh history keeps retained output");
            assert.ok(ownership.calls.includes(assignment.attemptId));
          }
        } else if (mode === "provider-reply") {
          const response = { tenantId: work.tenantId, projectId: registered.id, sourceMessageId: "manager:reply", clientRef: "reply:1",
            workItemId: task.workItemId, expectedVersion: 4, targetAgentId: owner.id, content: "Resume saved work.", workItem: current };
          await assert.rejects(next.continue(response), /PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED/u);
          const retained = await next.taskRecoveryObservation(recoveryCoordinate);
          assert.equal(retained.phase, "failed", "an entered reply to a cold question persists the stop");
          assert.equal(next.observeRecovery(registered.id).some(({ step }) => step === "blocked"), false,
            "an automatic provider wait does not ask the human to resolve a failed agent");
          assert.equal(retained.failure.providerResetAt, providerResetAt);
          observedAt = providerResetAt;
          assert.equal((await next.recover(recovery)).disposition, "question");
          assert.equal(turns.length, 3);
          assert.notEqual(turns[2].attemptId, assignment.attemptId);
          assert.match(turns[2].prompt, /1 tool call sent/u);
          assert.doesNotMatch(turns[2].prompt, /Fixture manager reply/u);
          assert.deepEqual(ownership.calls, [assignment.attemptId]);
        } else if (providerLimit) {
          release.resolve();
          await assert.rejects(originalRun, /PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED/u);
          const retained = await next.taskRecoveryObservation(recoveryCoordinate);
          assert.equal(retained.phase, "failed");
          assert.equal(retained.failure.providerResetAt, providerResetAt);
          assert.equal(retained.failureRetryable, false);
          beforeReset = true;
          assert.equal(await next.recover({ ...recovery, resumeAfterPause: true }), undefined, "resume cannot bypass a session reset");
          beforeReset = false;
          assert.deepEqual(ownership.calls, []);
          assert.deepEqual(contextRefreshes, []);
          assert.equal(turns.length, 1);
          if (mode === "provider-switch") {
            assert.equal(configs[0].profile.runtimeKind, "claude-code-cli");
            registered.team.consultants[0].runtimeKind = "muse-code-cli";
            assert.deepEqual(await next.taskRecoveryObservation(recoveryCoordinate), { status: "unknown" },
              "a saved Claude limit cannot hold Muse under the same subagent ID");
            registered.team.consultants[0].runtimeKind = "claude-code-cli";
            const original = registered.team.consultants[0];
            for (const change of [{ providerProfileId: "other-account" }, { billing: { kind: "anthropicApi" } },
              { executionBackendId: "remote-account" }]) {
              registered.team.consultants[0] = { ...original, ...change };
              assert.deepEqual(await next.taskRecoveryObservation(recoveryCoordinate), { status: "unknown" },
                "a team edit can change the account without changing the project revision");
            }
            registered.team.consultants[0] = { ...original, billing: { kind: "subscription" } };
            assert.equal((await next.taskRecoveryObservation(recoveryCoordinate)).failure.providerResetAt, providerResetAt);
            registered.revision++;
            assert.deepEqual(await next.taskRecoveryObservation(recoveryCoordinate), { status: "unknown" },
              "a new team binding cannot inherit an earlier account's limit");
            assert.equal(turns.length, 1);
          } else if (mode === "provider-settled") {
            assert.equal(await next.recover({ ...recovery, terminalUpdate: { kind: "submission", committedAt: observedAt } }), undefined);
            assert.equal((await next.taskRecoveryObservation(recoveryCoordinate)).phase, "terminal");
            assert.equal(turns.length, 1);
            assert.deepEqual(ownership.calls, []);
          } else if (mode === "provider-repeat") {
            observedAt = providerResetAt;
            await assert.rejects(next.recover(recovery), /PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED/u);
            const renewed = await next.taskRecoveryObservation(recoveryCoordinate);
            assert.equal(renewed.failure.providerResetAt, laterResetAt);
            assert.equal(renewed.failure.identity.attemptId, turns[1].attemptId);
            assert.equal((await next.taskExecutionObservation(activation)).repeatedRuntimeFailure, undefined);
            assert.equal(next.observeRecovery(registered.id).some(({ step }) => step === "blocked"), false);
            assert.equal(await next.recover(recovery), undefined);
            assert.equal(turns.length, 2);
          } else {
            observedAt = providerResetAt;
            await assert.rejects(next.recover({ ...recovery, workItem: { ...current, assignmentGeneration: 2 } }), /AUTHORITY_CHANGED/u);
            assert.equal((await next.recover(recovery)).disposition, "question");
            assert.equal(turns.length, 2, "one fresh continuation, no reconnect or replay");
            assert.equal(turns[1].reconnect, false);
            assert.notEqual(turns[1].attemptId, assignment.attemptId);
            assert.deepEqual(ownership.calls, [assignment.attemptId]);
            assert.deepEqual(receiptReads, [assignment.attemptId]);
            assert.match(turns[1].prompt, /1 tool call sent/u);
            assert.deepEqual(configs[1].providerConversation, configs[0].providerConversation);
            assert.equal(await next.recover(recovery), undefined, "the new waiting turn wins over a repeated wake");
            assert.equal(turns.length, 2);
          }
        } else if (mode === "changed" || mode === "unknown") {
          await assert.rejects(next.recover(recovery), mode === "changed" ? /AUTHORITY_CHANGED/ : /OWNER_STILL_RUNNING/);
          assert.equal(next.observeRecovery(registered.id).at(-1).step, "blocked");
          assert.equal(turns.filter(turn => !turn.first && !turn.reconnect).length, 0);
        } else if (mode === "waiting") {
          assert.equal(await next.recover(recovery), undefined);
          assert.deepEqual(contextRefreshes, [], "waiting Tasks do not load execution context until a reply");
          assert.equal(turns.length, 1, "a question never becomes an automatic execution");
          const response = { tenantId: work.tenantId, projectId: registered.id, sourceMessageId: "manager:reply", clientRef: "reply:1",
            workItemId: task.workItemId, expectedVersion: 4, targetAgentId: owner.id, content: "Continue the same bounded Task.", workItem: current };
          assert.equal((await next.continue(response)).disposition, "question");
          assert.deepEqual(contextRefreshes, [response.content]);
          assert.equal(turns.length, 2);
          await next.continue(response);
          assert.equal(turns.length, 2, "same committed Manager reply is idempotent");
          assert.equal(turns[1].attemptId, assignment.attemptId);
        } else {
          const recovering = mode === "runtime-restart" ? first : next;
          assert.equal((await recovering.recover(recovery)).disposition, "question");
          assert.equal(recovering.observeRecovery(registered.id).at(-1).step, "reconnected");
          if (mode === "reattach") {
            assert.equal(turns.length, 2);
            assert.equal(turns[1].attemptId, assignment.attemptId);
            assert.equal(configs[1].cwd, configs[0].cwd);
            assert.equal(ownership.calls.length, 0);
          } else {
            assert.equal(turns.length, 3);
            assert.notEqual(turns[2].attemptId, assignment.attemptId);
            assert.notEqual(configs.at(-1).cwd, configs[0].cwd);
            assert.deepEqual(ownership.calls, [assignment.attemptId]);
            assert.deepEqual(configs.at(-1).providerConversation, configs[0].providerConversation, "recovery preserves compatible native history");
            assert.deepEqual(receiptReads, [assignment.attemptId], "a stopped predecessor's receipts follow the copied checkout");
            if (mode === "runtime-restart") {
              assert.match(turns[2].prompt, /1 tool call sent/u);
              assert.doesNotMatch(turns[2].prompt, /Fixture Task instructions\./u, "the retained conversation receives only changed instructions");
            } else assert.match(turns[2].prompt, /Prior tool receipts are unavailable/u);
            assert.equal(await readFile(join(configs[0].cwd, "unfinished.txt"), "utf8"), "preserved work");
          }
        }
      } finally {
        releaseManager.resolve(); await managerRun;
        release.resolve(); await originalRun?.catch(() => undefined);
        await first.deleteProjectData(registered.id); await next.deleteProjectData(registered.id);
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  await assertContractCase("P10LIFECYCLEFIX-01/PM-125: missing provider packet requires exact retained Git custody before retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-retry-custody-"));
    const registered = project({ manager, consultants: [{ ...developer, runtimeKind: "codex-cli" }] });
    const projectGit = new FakeProjectGitWorkspace(), ownership = new FakeAgentProcessOwnership();
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: process.env,
      now: () => "2026-09-11T12:00:00.000Z", loadProject: async () => registered,
      profile: () => executableProfile(), projectGit, processOwnership: ownership });
    try {
      const binding = await projectGit.prepareProject({ projectId: registered.id, repositoryId: "retained", repositoryGeneration: 1, sourceKind: "empty" });
      const git = { operation: "work", repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration, baseCommit: binding.currentCommit };
      const workItem = { id: "retry-task", projectId: registered.id, executionContract: { ...managerTask("implementation"), git },
        assignments: [{ active: true, owner: { kind: "agent", id: developer.id } }] };
      const input = { projectId: registered.id, workItem, executionStarted: true };
      await assert.rejects(executor.prepareRetry(input), /TASK_RECOVERY_WORKSPACE_UNAVAILABLE/);
      const retained = await projectGit.allocate({ projectId: registered.id, agentId: developer.id,
        workItemId: workItem.id, attemptId: "old-retry", fence: 1, git });
      await projectGit.activateAttempt(retained, async () => {});
      const inspectOnly = { ...retained, workspace: root };
      const inspections = [];
      let writerReads = 0;
      let gitUnavailable = false;
      const fallbackExecutor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: process.env,
        now: () => "2026-09-11T12:00:00.000Z", loadProject: async () => registered,
        profile: () => executableProfile(), projectGit: {
          readWorkspaceWriter: async (projectId, workItemId) => {
            writerReads++;
            assert.equal(projectId, registered.id); assert.equal(workItemId, workItem.id); return inspectOnly;
          },
          inspectWorkspace: async (path, untracked, files) => {
            assert.equal(path, root); inspections.push([untracked, files]);
            if (gitUnavailable) throw new Error("Git offline");
            return { observedAt: "2026-09-17T00:00:00.000Z", hasFiles: true, git: files ? "dirty" : "unchecked",
              branch: "feature/windows-desktop-mcp", headCommit: "a".repeat(40) };
          },
        } });
      assert.equal(await fallbackExecutor.taskExecutionObservation({ projectId: registered.id, workItemId: workItem.id,
        assignmentGeneration: 1, workItem }), undefined);
      assert.equal(writerReads, 0, "a status read without a saved runtime never probes Git custody");
      const facts = await fallbackExecutor.taskCheckoutObservation({ projectId: registered.id, workItem });
      assert.equal(facts.recoveryRecord, "unavailable");
      assert.equal(facts.checkout.path, root);
      assert.equal(facts.workspace.branch, "feature/windows-desktop-mcp");
      assert.equal(facts.uncommittedChanges, true);
      assert.equal(facts.workspace.observedAt, undefined, "a wall-clock timestamp would invalidate a checkout detail cursor");
      const head = await fallbackExecutor.taskCheckoutObservation({ projectId: registered.id, workItem, headOnly: true });
      assert.equal(head.workspace.headCommit, "a".repeat(40));
      assert.equal(head.uncommittedChanges, "unknown");
      const reassigned = { ...workItem, assignments: [{ active: true, owner: { kind: "agent", id: manager.id } }] };
      const handoffFacts = await fallbackExecutor.taskCheckoutObservation({ projectId: registered.id, workItem: reassigned });
      assert.equal(handoffFacts.checkout.path, facts.checkout.path, "reassignment does not hide the retained checkout");
      assert.equal(handoffFacts.ownerId, developer.id, "observation reports the actual prior writer without granting it new authority");
      assert.equal(await fallbackExecutor.taskCheckoutObservation({ projectId: "other", workItem }), undefined);
      gitUnavailable = true;
      const unavailable = await fallbackExecutor.taskCheckoutObservation({ projectId: registered.id, workItem });
      assert.equal(unavailable.workspaceRetained, true);
      assert.equal(unavailable.workspaceObservation, "unavailable");
      assert.equal(unavailable.uncommittedChanges, undefined);
      assert.deepEqual(inspections, [[true, true], [false, false], [true, true], [true, true]]);
      assert.equal(writerReads, inspections.length);
      ownership.set(retained.attemptId, "running");
      await assert.rejects(executor.prepareRetry(input), /OWNER_STILL_RUNNING/);
      ownership.set(retained.attemptId, "stopped");
      await executor.prepareRetry(input);
      await assert.rejects(executor.prepareRetry({ ...input, workItem: { ...workItem, id: "different-task" } }), /TASK_RECOVERY_WORKSPACE_UNAVAILABLE/);
      assert.ok(ownership.calls.includes(retained.attemptId));
    } finally { await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("P10UNSTARTEDRETRY-01/FR-RUNTIME-008/PM-125: explicit first-turn retry reconciles absence at preflight and Git activation without losing custody", async () => {
    for (const mode of ["absent", "different-writer"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-unstarted-retry-"));
      const executionRoot = join(root, "execution"), now = "2026-10-01T21:50:48.903Z";
      const registered = project({ manager, consultants: [{ ...developer, runtimeKind: "codex-cli" }] });
      /** Materialize only fake custody folders so the executor can retain ordinary fixture files. */
      class FixtureProjectGit extends FakeProjectGitWorkspace {
        /** Return deterministic Git custody and create its temporary checkout folder. */
        async allocate(input) {
          const retainedWorkspace = input.retainedWorkspace ?? { projectId: input.projectId, workItemId: input.workItemId,
            workspace: join(root, "checkout"), gitCommonDirectory: join(root, "source", ".git"),
            gitDirectory: join(root, "source", ".git", "worktrees", "task"), branch: "codex/fixture" };
          const attempt = await super.allocate({ ...input, retainedWorkspace });
          await mkdir(attempt.workspace, { recursive: true }); await mkdir(attempt.gitDirectory, { recursive: true });
          await writeFile(join(attempt.workspace, ".git"), `gitdir: ${attempt.gitDirectory}\n`);
          await writeFile(join(attempt.gitDirectory, "commondir"), `${attempt.gitCommonDirectory}\n`);
          await writeFile(join(attempt.gitDirectory, "gitdir"), `${join(attempt.workspace, ".git")}\n`);
          return attempt;
        }
      }
      const projectGit = new FixtureProjectGit(), ownership = new FakeAgentProcessOwnership();
      const binding = await projectGit.prepareProject({ projectId: registered.id, repositoryId: "unstarted-repository",
        repositoryGeneration: 1, sourceKind: "empty", workspaceRoot: join(root, "source") });
      const git = { operation: "work", repositoryId: binding.repositoryId, repositoryGeneration: 1, baseCommit: binding.currentCommit };
      const authored = { ...managerTask("implementation"), git };
      const task = { ...consultantChildTask(registered.id, "task:manager-response"), assignmentGeneration: 1,
        constraints: ["authority:work-item-ledger", "work-item-scope:task"], managerTask: authored };
      const { assignedByAgentId: _author, kind: _kind, summary: _summary, ...contract } = authored;
      task.executionContract = contract;
      const current = { ...managedWorkItem(task), projectId: registered.id, titleRef: `title:${authored.summary}`, assignmentGeneration: 1, executionContract: contract,
        assignments: [{ active: true, generation: 1, owner: { kind: "agent", id: developer.id } }] };
      const work = { tenantId: "tenant:local", projectId: registered.id, journeyId: "journey:unstarted-retry",
        taskId: task.workItemId, workItemId: task.workItemId, workKind: "implementation", targetAgentId: developer.id,
        managerTask: authored, planVersion: consultantPlan(registered.id) };
      const tasks = new Map(), configs = [], diagnostics = [];
      let turns = 0;
      const options = { executionRoot, parentEnvironment: process.env, now: () => now,
        loadProject: async () => registered, profile: () => executableProfile(), projectGit, processOwnership: ownership,
        diagnostics: { /** Retain content-free recovery observations for the fixture. */ async record(event) { diagnostics.push(event); } },
        agentBridge: {
          /** Bind each fixture bridge to its exact authored Task. */
          async provision(input) { tasks.set(input.attemptId, input.task); return { bearerToken: "fixture-bridge" }; },
          /** Return a typed question so a completed fixture turn needs no Git publication. */
          latestUpdate(attemptId) { return { kind: "question", summary: "Need the bounded decision.",
            idempotencyKey: `question:${attemptId}`, artifactRefs: [], checkRefs: [], task: tasks.get(attemptId) }; },
          /** Release fixture authority without external actions. */
          async revoke() {},
        }, agentBridgeEndpoint: () => "http://127.0.0.1:1",
        persistentSessionFactory: {
          /** Simulate a prehost broker refusal, then one explicitly authorized replacement turn. */
          open(config) {
            configs.push(config);
            return { runtimeKind: config.profile.runtimeKind,
              /** Refuse the initial turn before activity and complete the replacement with a typed question. */
              async runTurn(turn) {
                turns += 1;
                if (turns === 1) throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_NATIVE_CREDENTIAL_BROKER_UNAVAILABLE");
                assert.equal(turn.reconnectExisting, undefined, "the selected retry opens new execution authority");
                turn.onActivity?.(); turn.onFirstActivity?.();
                return { eventTypes: ["turn.completed"], finalMessage: "Waiting for the decision." };
              },
              /** Accept fixture steering without executing tools. */ async steer() {},
              /** Accept fixture interruption without native process actions. */ async interrupt() {},
              /** Release the fixture session only. */ async close() {},
            };
          },
        },
      };
      const first = new ProjectTeamCodingAgentExecutor(options), next = new ProjectTeamCodingAgentExecutor(options);
      let withoutReconciliation;
      try {
        const assignment = await first.assign(work);
        const retained = await projectGit.readProject(registered.id);
        assert.equal(retained.workspaceRoot, join(root, "source"));
        const writer = await projectGit.allocate({ projectId: registered.id, workItemId: work.workItemId,
          agentId: developer.id, attemptId: assignment.attemptId, fence: assignment.fence, git });
        await writeFile(join(writer.workspace, "unfinished.txt"), "retained owner work");
        await assert.rejects(first.execute({ ...work, assignment, taskContext: task }), /PERSISTENT_BACKEND_NATIVE_CREDENTIAL_BROKER_UNAVAILABLE/);
        const digest = value => createHash("sha256").update(value).digest("hex");
        const storage = join(executionRoot, digest(registered.id).slice(0, 24), "task-recovery");
        const store = new LocalTaskRuntimeRecoveryStore(storage, registered.id), failed = await store.read(work.workItemId);
        assert.equal(failed.phase, "failed"); assert.equal(failed.failure.stage, "admission"); assert.equal(failed.failure.effect, "notStarted");
        assert.equal(failed.failure.identity.attemptId, assignment.attemptId);
        assert.equal(failed.prepared.clientTurnId, assignment.attemptId);
        const directory = join(storage, digest(work.workItemId)), currentPath = join(directory, "current.json");
        const checkpointPath = join(directory, `${digest(assignment.attemptId)}-${digest(assignment.attemptId)}.json`);
        const checkpoint = await readFile(checkpointPath);
        const proved = { ...failed, providerConversation: { ...failed.providerConversation,
          attemptId: "retained-history-attempt", workReceiptId: "work-receipt:retained-history-attempt" } };
        await store.write(proved);
        const currentBytes = await readFile(currentPath);
        ownership.set(assignment.attemptId, "notStarted");
        const retry = { projectId: registered.id, workItem: current, executionStarted: true };
        assert.equal(await next.taskActivationState({ projectId: registered.id, workItemId: task.workItemId, assignmentGeneration: 1 }), "started",
          "recorded admission failure does not silently authorize generation replay");
        assert.equal((await next.taskRecoveryObservation({ projectId: registered.id, workItemId: task.workItemId,
          assignmentGeneration: 1, targetAgentId: developer.id })).failureRetryable, false);
        assert.equal(await next.recover({ projectId: registered.id, targetAgentId: developer.id, workItem: current, isCurrent: async () => true }), undefined);
        assert.equal(turns, 1, "a failed admission record requires an explicit retry decision");
        if (mode === "absent") {
          ownership.set(assignment.attemptId, "running");
          await assert.rejects(next.prepareRetry(retry), /OWNER_STILL_RUNNING/, "contradictory native custody overrides an admission envelope");
          ownership.set(assignment.attemptId, "notStarted");
          withoutReconciliation = new ProjectTeamCodingAgentExecutor({ ...options, processOwnership: {
            /** Preserve the original strict port when optional absence reconciliation is unsupported. */
            quiesce: attemptId => ownership.quiesce(attemptId),
          } });
          const strictCalls = ownership.calls.length;
          await withoutReconciliation.prepareRetry(retry);
          assert.equal(ownership.calls.length, strictCalls + 1, "an unsupported absence port still attempts ordinary native quiescence");
          assert.equal(turns, 1, "an unavailable-custody warning never executes a provider turn during preflight");
          assert.ok(diagnostics.some(event => event.code === "TASK_RETRY_CUSTODY_WARNING" && event.severity === "warning" &&
            event.reasonCode === "ACP_PROCESS_OWNERSHIP_UNAVAILABLE" && event.workItemId === task.workItemId && event.attemptId === assignment.attemptId));
          const negatives = [
            ["prepared packet", value => { value.phase = "prepared"; }],
            ["executing packet", value => { value.phase = "executing"; }],
            ["waiting packet", value => { value.phase = "waiting"; }],
            ["missing envelope", value => { delete value.failure; }],
            ["another admission cause", value => { value.failure.cause = "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED"; }],
            ["execution failure", value => { value.failure.stage = "execution"; }],
            ["uncertain effects", value => { value.failure.effect = "uncertain"; }],
            ["another recovery policy", value => { value.failure.recovery = "retryTask"; }],
            ["accepted session", value => { value.failure.identity.sessionId = "accepted-session"; }],
            ["first activity", value => { value.firstActivityAt = now; }],
            ["last activity", value => { value.lastActivityAt = now; }],
            ["Manager continuation", value => { value.prepared.clientTurnId = "manager-reply:answer"; }],
            ["reporting repair", value => { value.prepared.clientTurnId += ":terminal-repair:1"; }],
            ["different failure attempt", value => { value.failure.identity.attemptId = "other-attempt"; }, /FAILURE_BINDING_INVALID/],
            ["different failure Task", value => { value.failure.identity.taskId = "other-task"; }, /FAILURE_BINDING_INVALID/],
            ["different project", value => { value.projectId = "other-project"; }, /PACKET_INVALID/],
          ];
          ownership.set(assignment.attemptId, "running");
          for (const [name, mutate, invalidPacket] of negatives) {
            const denied = structuredClone(proved); mutate(denied);
            await writeFile(currentPath, JSON.stringify(denied));
            const reconciled = ownership.unstartedCalls.length;
            await assert.rejects(next.prepareRetry(retry), invalidPacket ?? /OWNER_STILL_RUNNING/, name);
            assert.equal(ownership.unstartedCalls.length, reconciled, `${name}: no absence reconciliation is admitted`);
            if (invalidPacket) {
              await assert.rejects(next.assign(work), invalidPacket, `${name}: malformed custody cannot allocate a replacement`);
            } else {
              const replacement = await next.assign(work);
              await assert.rejects(next.execute({ ...work, assignment: replacement, taskContext: { ...task, assignmentGeneration: 2 } }),
                /OWNER_STILL_RUNNING/, `${name}: execution preparation retains the same strict fence`);
              assert.equal(ownership.unstartedCalls.length, reconciled);
            }
            assert.equal(turns, 1, `${name}: no replacement provider turn is sent`);
            assert.equal((await projectGit.readWorkspaceWriter(registered.id, task.workItemId)).attemptId, assignment.attemptId);
            assert.deepEqual(await readFile(checkpointPath), checkpoint);
            await writeFile(currentPath, currentBytes);
          }
          ownership.set(assignment.attemptId, "notStarted");
          await assert.rejects(next.prepareRetry({ ...retry, workItem: { ...current,
            executionContract: { ...contract, stopCondition: "different authority" } } }), /AUTHORITY_CHANGED/);
        }
        ownership.calls.length = 0; ownership.unstartedCalls.length = 0;
        await next.prepareRetry(retry);
        assert.deepEqual(ownership.unstartedCalls, [assignment.attemptId]);
        assert.deepEqual(ownership.calls, []);
        assert.ok(diagnostics.some(event => event.code === "TASK_RETRY_CUSTODY_WARNING" && event.severity === "warning" &&
          event.reasonCode === "PREHOST_ADMISSION_REFUSED" && event.workItemId === task.workItemId && event.attemptId === assignment.attemptId));
        assert.equal(turns, 1, "preflight itself never starts execution");
        let differentWriter;
        if (mode === "different-writer") {
          differentWriter = await projectGit.allocate({ projectId: registered.id, workItemId: task.workItemId,
            agentId: developer.id, attemptId: "different-native-writer", fence: assignment.fence + 1, git });
          await projectGit.activateAttempt(differentWriter, async () => {});
          ownership.set(differentWriter.attemptId, "running");
          const denied = await next.assign(work);
          await assert.rejects(next.execute({ ...work, assignment: denied, taskContext: { ...task, assignmentGeneration: 2 } }), /OWNER_STILL_RUNNING/);
          assert.ok(ownership.calls.includes(differentWriter.attemptId), "Git quiesces its actual writer rather than substituting retained conversation history");
          assert.equal(ownership.unstartedCalls.includes(differentWriter.attemptId), false);
          assert.equal(turns, 1);
          assert.equal((await projectGit.readWorkspaceWriter(registered.id, task.workItemId)).attemptId, differentWriter.attemptId);
          ownership.set(differentWriter.attemptId, "stopped");
        }
        const replacement = await next.assign(work);
        assert.notEqual(replacement.attemptId, assignment.attemptId); assert.ok(replacement.fence > assignment.fence);
        assert.equal((await next.execute({ ...work, assignment: replacement, taskContext: { ...task, assignmentGeneration: 2 } })).disposition, "question");
        assert.equal(turns, 2, "one selected retry sends exactly one replacement turn");
        assert.deepEqual(configs[1].providerConversation, proved.providerConversation);
        assert.notEqual(configs[1].authority.attemptId, configs[0].authority.attemptId);
        assert.equal(configs[1].cwd, configs[0].cwd, "Git retry retains the original checkout");
        assert.equal(await readFile(join(configs[1].cwd, "unfinished.txt"), "utf8"), "retained owner work");
        assert.deepEqual(await readFile(checkpointPath), checkpoint, "retry preserves the original immutable prepared packet");
        assert.equal((await projectGit.readWorkspaceWriter(registered.id, task.workItemId)).attemptId, replacement.attemptId);
        assert.equal(ownership.calls.includes(assignment.attemptId), false);
        assert.equal(ownership.unstartedCalls.includes(proved.providerConversation.attemptId), false);
        if (mode === "absent") assert.deepEqual(ownership.unstartedCalls, [assignment.attemptId, assignment.attemptId, assignment.attemptId],
          "retry preflight, retained lease preparation and Git activation each reconcile the exact unstarted writer");
      } finally {
        await first.deleteProjectData(registered.id); await next.deleteProjectData(registered.id); await withoutReconciliation?.deleteProjectData(registered.id);
        const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
        assert.ok(!isAbsolute(suffix) && /^orchestra-unstarted-retry-[^\\/]+$/u.test(suffix));
        await rm(actual, { recursive: true, force: true });
      }
    }
  });

  for (const failure of ["preflight", "runtime"]) await assertContractCase(`P10CONTINUATIONFIX-01/PM-125: ${failure} failure preserves only a resumable waiting Task`, async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-failed-continuation-"));
    const registered = project({ manager, consultants: [{ ...developer, runtimeKind: "codex-cli" }] });
    const task = { ...consultantChildTask(registered.id, "task:manager-response"), assignmentGeneration: 1,
      constraints: ["authority:work-item-ledger", "work-item-scope:task"], managerTask: managerTask("implementation") };
    const { assignedByAgentId: _author, kind: _kind, summary: _summary, ...contract } = task.managerTask;
    task.executionContract = contract;
    const current = { ...managedWorkItem(task), titleRef: `title:${task.managerTask.summary}`, assignmentGeneration: 1, executionContract: contract };
    const work = { tenantId: "tenant:local", projectId: registered.id, journeyId: "journey:failed-continuation",
      taskId: task.workItemId, workItemId: task.workItemId, workKind: "implementation", targetAgentId: developer.id,
      managerTask: task.managerTask, planVersion: consultantPlan(registered.id) };
    let turns = 0, closes = 0;
    const tasks = new Map();
    const executor = new ProjectTeamCodingAgentExecutor({ executionRoot: root, parentEnvironment: process.env,
      now: () => "2026-09-16T23:00:00.000Z", loadProject: async () => registered, profile: () => executableProfile(),
      processOwnership: new FakeAgentProcessOwnership(),
      // Issues bounded bridge authority for the fixture attempt.
      agentBridge: { /** Issues bounded bridge authority for the fixture attempt. */ async provision(input) { tasks.set(input.attemptId, input.task); return { bearerToken: "fixture-token" }; },
        // Returns the latest typed update recorded for the fixture attempt.
        latestUpdate(id) { return { kind: "question", summary: "Need a decision.", idempotencyKey: `question:${turns}`,
          // Revokes the fixture attempt's bridge authority.
          artifactRefs: [], checkRefs: [], task: tasks.get(id) }; }, /** Revokes the fixture attempt's bridge authority. */ async revoke() {} },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      // Opens the scripted session used by this contract case.
      persistentSessionFactory: { /** Opens the scripted session used by this contract case. */ open(config) { return { runtimeKind: config.profile.runtimeKind,
        // Runs the scripted provider turn and emits its terminal events.
        async runTurn(turn) {
          turns++;
          if (turns === 2) {
            if (failure === "preflight") throw new WorkspaceSnapshotEvidenceBoundError();
            throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_SESSION_BUSY");
          }
          turn.onFirstActivity?.();
          return { eventTypes: ["turn.completed"], finalMessage: "Waiting.", sessionId: "continuation-session" };
        // Accepts steering without adding effects beyond this fixture.
        }, /** Accepts steering without adding effects beyond this fixture. */ async steer() {}, /** Accepts interruption without adding effects beyond this fixture. */ async interrupt() {}, /** Releases the fixture session or runtime at this lifecycle boundary. */ async close() { closes++; } }; } },
    });
    try {
      const assignment = await executor.assign(work);
      assert.equal((await executor.execute({ ...work, assignment, taskContext: task })).disposition, "question");
      const response = { tenantId: "tenant:local", projectId: registered.id, sourceMessageId: "reply:1", clientRef: "answer:1",
        workItemId: task.workItemId, expectedVersion: current.version, targetAgentId: developer.id,
        content: "Proceed with this decision.", workItem: current };
      await assert.rejects(executor.continue(response), failure === "preflight" ? WorkspaceSnapshotEvidenceBoundError : /PERSISTENT_BACKEND_SESSION_BUSY/);
      await assert.rejects(executor.continue(response), "an exact failed command replay must not execute again");
      assert.equal(turns, 2);
      const next = executor.continue({ ...response, sourceMessageId: "reply:2", clientRef: "answer:2" });
      if (failure === "preflight") {
        assert.equal((await next).disposition, "question", "another explicit reply resumes the preserved waiting session");
        assert.equal(turns, 3);
        assert.equal(closes, 0);
      } else {
        await assert.rejects(next, /PROJECT_RUNTIME_CONSULTANT_RESPONSE_NOT_RESUMABLE/);
        assert.equal(turns, 2, "a closed session cannot be revived by a stale pending hint");
        assert.equal(closes, 1);
        assert.equal(executor.observeRecovery(registered.id).at(-1).step, "blocked");
        assert.equal(executor.observeRecovery(registered.id).at(-1).reasonCode, "PERSISTENT_BACKEND_SESSION_BUSY");
      }
    } finally { await executor.deleteProjectData(registered.id); await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("PM-123/124/125/127: a manager response resumes the exact child Task across a changed Jira kind", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-consultant-response-"));
    const registered = project({
      manager,
      consultants: [{ ...developer, runtimeKind: "codex-cli" }, quality],
    });
    const invocations = [];
    let provisionCount = 0;
    let consultantSessionOpenCount = 0;
    let consultantSessionCloseCount = 0;
    const childTask = consultantChildTask(registered.id, "task:variant");
    const consultantProfile = {
      ...profile("codex-cli"),

      // Builds the Task prompt for this contract case.
      buildTaskPrompt(input) {
        invocations.push(input);
        return "consultant fixture";
      },
    };
    const agentBridge = {

      // Issues bounded bridge authority for the fixture attempt.
      async provision() {
        provisionCount += 1;
        return { bearerToken: `bridge-token-${provisionCount}` };
      },

      // Returns the latest typed update recorded for the fixture attempt.
      latestUpdate() {
        return invocations.length === 1
          ? {
              kind: "question",
              summary: "Which acceptance variant should I implement?",
              idempotencyKey: "question:variant",
              artifactRefs: [],
              checkRefs: [],
              task: childTask,
            }
          : {
              kind: "submission",
              summary: "Implemented the manager-selected variant.",
              idempotencyKey: "submission:variant",
              artifactRefs: [],
              checkRefs: [],
              task: childTask,
            };
      },

      // Revokes the fixture attempt's bridge authority.
      async revoke() {},
    };
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-12T12:00:00.000Z",
      loadProject: async () => registered,
      profile: () => consultantProfile,
      agentBridge,
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          consultantSessionOpenCount += 1;
          let sessionId;
          return {
            runtimeKind: config.profile.runtimeKind,

            get sessionId() {
              return sessionId;
            },

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              await writeFile(join(config.cwd, "result.txt"), "accepted result");
              sessionId = "provider-session-exact-consultant";
              return {
                eventTypes: ["turn.completed"],
                finalMessage: "Completed.",
                sessionId,
              };
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() {
              consultantSessionCloseCount += 1;
            },
          };
        },
      },
    });
    const planVersion = consultantPlan(registered.id);
    const work = {
      tenantId: "tenant:local",
      projectId: registered.id,
      journeyId: "journey:manager-response",
      workKind: "test",
      workItemId: "feature:variant",
      planVersion,
      targetAgentId: developer.id,
      managerTask: managerTask("test"),
    };
    try {
      const seedAssignment = await executor.assign({
        ...work,
        workKind: "implementation",
        workItemId: "feature:seed-output",
        managerTask: managerTask("implementation"),
      });
      const projectDigest = createHash("sha256")
        .update(registered.id, "utf8")
        .digest("hex")
        .slice(0, 24);
      const seedOutput = join(
        root,
        projectDigest,
        "project-output",
        "staging",
        createHash("sha256")
          .update(seedAssignment.attemptId, "utf8")
          .digest("hex")
          .slice(0, 16),
      );
      await mkdir(seedOutput, { recursive: true });
      await writeFile(
        join(seedOutput, "index.html"),
        "<!doctype html><title>Accepted output</title>",
        "utf8",
      );
      await executor.prepareOutputSubmission({
        projectId: registered.id,
        attemptId: seedAssignment.attemptId,
        action: "work",
      });

      const assignment = await executor.assign(work);
      const first = await executor.execute({
        ...work,
        assignment,
        taskContext: consultantFeatureTask(
          registered.id,
          work.workItemId,
          "test",
        ),
      });
      assert.equal(first.disposition, "question");

      const response = {
        tenantId: "tenant:local",
        projectId: registered.id,
        sourceMessageId: "message:manager-answer",
        clientRef: "answer-variant-question",
        workItemId: childTask.workItemId,
        expectedVersion: 4,
        targetAgentId: developer.id,
        content: "@Eli Use the compact variant and submit its check evidence.",
        workItem: managedWorkItem(childTask),
      };
      const completed = await executor.continue(response);
      assert.equal(completed.disposition, undefined);
      assert.equal(invocations.length, 2);
      assert.equal(invocations[0].managerResponse, undefined);
      // ADR-417: the answer continues the Task's open ACP conversation.
      assert.equal(consultantSessionOpenCount, 1);
      assert.equal(invocations[1].managerResponse.content, response.content);
      assert.equal(invocations[1].taskContext.workItemId, childTask.workItemId);
      assert.equal(invocations[1].taskContext.workItemVersion, 4);
      assert.equal(invocations[1].taskContext.scope.workKind, "implementation");

      assert.deepEqual(await executor.continue(response), completed);
      assert.equal(
        invocations.length,
        2,
        "an exact response redelivery must not start another consultant turn",
      );
      const featureResponse = {
        ...response,
        sourceMessageId: "message:continue-feature",
        clientRef: "plan-next-child",
        workItemId: work.workItemId,
        content: "The accepted child is closed. Create the next minimum bounded child Task required by the Feature contract.",
        workItem: managedWorkItem(
          consultantFeatureTask(registered.id, work.workItemId, "test"),
          "feature",
        ),
      };
      const continuedFeature = await executor.continue(featureResponse);
      assert.equal(continuedFeature.disposition, undefined);
      assert.equal(invocations.length, 3);
      assert.equal(invocations[2].taskContext.workItemId, work.workItemId);
      assert.match(
        invocations[2].taskContext.constraints.join(" "),
        /work-item-scope:feature/u,
      );
      assert.equal(invocations[2].managerResponse.content, featureResponse.content);
      assert.equal(consultantSessionOpenCount, 1);
      assert.equal(provisionCount, 1, "the attempt bridge token is minted once");
      await assert.rejects(
        executor.continue({
          ...response,
          sourceMessageId: "message:late-answer",
          clientRef: "late-answer",
        }),
        /PROJECT_RUNTIME_CONSULTANT_RESPONSE_NOT_RESUMABLE/u,
        "a completed attempt cannot be revived by later chat prose",
      );
      await assert.rejects(
        executor.continue({
          ...response,
          sourceMessageId: "message:wrong-recipient",
          clientRef: "wrong-recipient",
          targetAgentId: quality.id,
        }),
        /PROJECT_RUNTIME_CONSULTANT_RESPONSE_NOT_RESUMABLE/u,
        "another consultant cannot receive the answer for this Work Item",
      );
    } finally {
      await executor.deleteProjectData(registered.id);
      assert.equal(consultantSessionCloseCount, 1);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("PM-123/124/125/127 FR-RUNTIME-003: an early manager answer waits for the exact consultant attention settlement", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-early-consultant-response-"));
    const registered = project({
      manager,
      consultants: [{ ...developer, runtimeKind: "codex-cli" }],
    });
    const childTask = {
      ...consultantChildTask(registered.id, "task:early-answer"),
      constraints: [
        "authority:consultant-authored-task",
        "work-item-scope:task",
        "parent-feature:feature:early-manager-response",
      ],
    };
    const firstTurnStarted = deferred();
    const releaseFirstTurn = deferred();
    let turnCount = 0;
    let closeCount = 0;
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-23T12:00:00.000Z",
      loadProject: async () => registered,
      profile: () => executableProfile(),
      agentBridge: {

        // Issues bounded bridge authority for the fixture attempt.
        async provision() {
          return { bearerToken: "bridge-token" };
        },

        // Returns the latest typed update recorded for the fixture attempt.
        latestUpdate() {
          return {
            kind: "question",
            summary: turnCount === 1
              ? "Which exact variant should I implement?"
              : "Should I retain the selected compatibility mode?",
            idempotencyKey: `question:${turnCount}`,
            artifactRefs: [],
            checkRefs: [],
            task: childTask,
          };
        },

        // Revokes the fixture attempt's bridge authority.
        async revoke() {},
      },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          let sessionId;
          return {
            runtimeKind: config.profile.runtimeKind,

            get sessionId() {
              return sessionId;
            },

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              turnCount += 1;
              if (turnCount === 1) {
                firstTurnStarted.resolve();
                await releaseFirstTurn.promise;
              }
              sessionId = "provider-session-early-answer";
              return {
                eventTypes: ["turn.completed"],
                finalMessage: "Question recorded.",
                sessionId,
              };
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() {
              closeCount += 1;
            },
          };
        },
      },
    });
    const planVersion = consultantPlan(registered.id);
    const work = {
      tenantId: "tenant:local",
      projectId: registered.id,
      journeyId: "journey:early-manager-response",
      taskId: "task:early-manager-response",
      workKind: "test",
      workItemId: "feature:early-manager-response",
      planVersion,
      targetAgentId: developer.id,
      managerTask: managerTask("test"),
    };
    try {
      const assignment = await executor.assign(work);
      const execution = executor.execute({
        ...work,
        assignment,
        taskContext: consultantFeatureTask(
          registered.id,
          work.workItemId,
          "test",
        ),
      });
      await firstTurnStarted.promise;
      const response = {
        tenantId: "tenant:local",
        projectId: registered.id,
        sourceMessageId: "message:early-manager-answer",
        clientRef: "early-answer",
        workItemId: childTask.workItemId,
        expectedVersion: 4,
        targetAgentId: developer.id,
        content: "@Eli Use the compact variant.",
        workItem: {
          ...managedWorkItem(childTask),
          parentId: work.workItemId,
        },
      };
      let responseSettled = false;
      const delivered = executor.continue(response);
      void delivered.then(
        () => {
          responseSettled = true;
        },
        () => {
          responseSettled = true;
        },
      );
      await Promise.resolve();
      assert.equal(
        responseSettled,
        false,
        "a committed answer waits while the exact provider turn is still settling",
      );

      const conflicting = executor.continue({
        ...response,
        sourceMessageId: "message:second-manager-answer",
        clientRef: "second-answer",
        content: "@Eli Use the expanded variant.",
      });
      void conflicting.catch(() => undefined);
      releaseFirstTurn.resolve();
      assert.equal((await execution).disposition, "question");
      assert.equal((await delivered).disposition, "question");
      await assert.rejects(
        conflicting,
        /PROJECT_RUNTIME_CONSULTANT_RESPONSE_NOT_RESUMABLE/u,
        "only one distinct Manager answer may claim an attention settlement",
      );
      assert.equal(turnCount, 2, "only one continuation turn is dispatched");
      assert.deepEqual(await executor.continue(response), await delivered);
      assert.equal(turnCount, 2, "an exact response replay joins the first delivery");
    } finally {
      releaseFirstTurn.resolve();
      await executor.deleteProjectData(registered.id);
      assert.equal(closeCount, 1);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("FR-RUNTIME-003/008: exact Tasks for one consultant execute FIFO without a busy activation failure", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-consultant-fifo-"));
    const registered = project({
      manager,
      consultants: [{ ...developer, runtimeKind: "codex-cli" }],
    });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const preparationStarted = deferred(), releasePreparation = deferred();
    const terminalWriteStarted = deferred(), releaseTerminalWrite = deferred();
    const taskByAttempt = new Map();
    const startedWorkItems = [], turnProfiles = [], closedSessions = [], disposedExecutors = [];
    let installation = { program: "C:/fake/codex-old.exe", version: "codex-cli 0.157.0" };
    const originalInstallation = { ...installation };
    const installedProfile = () => {
      const observed = { ...installation }, base = executableProfile();
      const bind = model => ({ ...base, program: observed.program,
        target: { ...base.target, configuredModel: model, packageOrBinaryVersion: observed.version }, withConfiguredModel: bind });
      return bind(base.target.configuredModel);
    };
    const { LocalCodingAgentWorkExecutor } = await import("../../../../dist/infrastructure/runtime/local-coding-agent-work-executor.js");
    const originalDispose = LocalCodingAgentWorkExecutor.prototype.dispose;
    const originalRecoveryWrite = LocalTaskRuntimeRecoveryStore.prototype.write;
    // Observe executor retirement and hold terminal durability after the provider turn control has cleared.
    LocalCodingAgentWorkExecutor.prototype.dispose = async function () {
      disposedExecutors.push(this);
      return await originalDispose.call(this);
    };
    LocalTaskRuntimeRecoveryStore.prototype.write = async function (record) {
      if (record.projectId === registered.id && record.workItemId === "task:fifo-one" && record.phase === "terminal") {
        terminalWriteStarted.resolve();
        await releaseTerminalWrite.promise;
      }
      return await originalRecoveryWrite.call(this, record);
    };
    let activeTurns = 0;
    let maximumActiveTurns = 0;
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-09-02T18:00:00.000Z",
      loadProject: async () => registered,
      profile: installedProfile,
      agentBridge: {

        // Issues bounded bridge authority for the fixture attempt.
        async provision(input) {
          taskByAttempt.set(input.attemptId, input.task);
          if (input.task.workItemId === "task:fifo-one") {
            preparationStarted.resolve();
            await releasePreparation.promise;
          }
          return { bearerToken: `bridge-token:${input.attemptId}` };
        },

        // Returns the latest typed update recorded for the fixture attempt.
        latestUpdate(attemptId) {
          const task = taskByAttempt.get(attemptId);
          return task === undefined
            ? null
            : {
                kind: "submission",
                summary: `Completed ${task.workItemKey}.`,
                idempotencyKey: `submission:${task.workItemId}`,
                artifactRefs: [],
                checkRefs: ["check:fifo"],
                task,
              };
        },

        // Revokes the fixture attempt's bridge authority.
        async revoke() {},
      },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          return {
            runtimeKind: config.profile.runtimeKind,
            sessionId: undefined,

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              const task = [...taskByAttempt.values()].find(
                ({ workItemId }) => config.authority.taskId === workItemId,
              );
              startedWorkItems.push(config.authority.taskId);
              turnProfiles.push(config.profile);
              activeTurns += 1;
              maximumActiveTurns = Math.max(maximumActiveTurns, activeTurns);
              try {
                if (startedWorkItems.length === 1) {
                  firstStarted.resolve();
                  await releaseFirst.promise;
                }
                await writeFile(
                  join(config.cwd, "result.txt"),
                  `completed:${task?.workItemId ?? config.authority.taskId}`,
                );
                return {
                  eventTypes: ["turn.completed"],
                  finalMessage: "Completed.",
                };
              } finally {
                activeTurns -= 1;
              }
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() { assert.fail("an installed Codex update cannot interrupt an assigned Task"); },

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() { assert.equal(activeTurns, 0, "an installed Codex update cannot close a running Task"); closedSessions.push(config); },
          };
        },
      },
    });
    const basePlanVersion = consultantPlan(registered.id);
    const planVersion = {
      ...basePlanVersion,
      content: {
        ...basePlanVersion.content,
        tasks: ["task:fifo-one", "task:fifo-two"].map((taskId) => ({
          ...basePlanVersion.content.tasks[0],
          taskId,
          taskKey: taskId === "task:fifo-one"
            ? "TASK-FIFO-ONE"
            : "TASK-FIFO-TWO",
          taskHash: `sha256:${taskId}`,
        })),
      },
    };

    const work = (workItemId) => ({
      tenantId: "tenant:local",
      projectId: registered.id,
      journeyId: "journey:consultant-fifo",
      taskId: workItemId,
      workKind: "implementation",
      workItemId,
      planVersion,
      targetAgentId: developer.id,
      managerTask: managerTask("implementation"),
    });

    const context = (workItemId, key) => ({
      ...consultantFeatureTask(registered.id, workItemId),
      workItemKey: key,
      scope: {
        ...consultantFeatureTask(registered.id, workItemId).scope,
        journeyId: "journey:consultant-fifo",
        taskId: workItemId,
      },
      constraints: ["authority:work-item-ledger", "work-item-scope:task"],
    });
    let first, second;
    try {
      const firstWork = work("task:fifo-one");
      const secondWork = work("task:fifo-two");
      const firstAssignment = await executor.assign(firstWork);
      const secondAssignment = await executor.assign(secondWork);
      first = executor.execute({
        ...firstWork,
        assignment: firstAssignment,
        taskContext: context(firstWork.workItemId, "TASK-FIFO-ONE"),
      });
      await preparationStarted.promise;
      assert.deepEqual(executor.observeActiveAttempts(registered.id), [], "preparation starts before provider turn control exists");
      installation = { program: "C:/fake/codex-new.exe", version: "codex-cli 0.167.0" };
      await executor.assign(secondWork);
      assert.equal(disposedExecutors.length, 0, "an update cannot retire an executor during Task preparation");
      assert.equal(closedSessions.length, 0);
      releasePreparation.resolve();
      await firstStarted.promise;
      second = executor.execute({
        ...secondWork,
        assignment: secondAssignment,
        taskContext: context(secondWork.workItemId, "TASK-FIFO-TWO"),
      });
      // P10QUEUES-01/ADR-382: a decision in the subagent's inbox waits for its running and queued turns; another agent is idle.
      let idle = false;
      const whenIdle = executor.whenIdle({ projectId: registered.id, agentId: firstAssignment.agentId }).then(() => { idle = true; });
      await executor.whenIdle({ projectId: registered.id, agentId: `${firstAssignment.agentId}-other` });
      await Promise.resolve();
      assert.deepEqual(
        startedWorkItems,
        ["task:fifo-one"],
        "the second exact activation remains queued while the first turn runs",
      );
      assert.equal(idle, false, "the subagent is not idle while a turn runs and another waits");
      releaseFirst.resolve();
      await terminalWriteStarted.promise;
      assert.deepEqual(executor.observeActiveAttempts(registered.id), [], "terminal durability outlives provider turn control");
      const closedBeforeUpdate = closedSessions.length;
      installation = { ...installation, version: "codex-cli 0.168.0" };
      await executor.assign(secondWork);
      assert.equal(disposedExecutors.length, 0, "same-path updates cannot retire an executor before its terminal recovery record settles");
      assert.equal(closedSessions.length, closedBeforeUpdate, "late cache refresh cannot close another session");
      assert.deepEqual(startedWorkItems, ["task:fifo-one"], "queued work waits for terminal persistence too");
      assert.equal(idle, false);
      releaseTerminalWrite.resolve();
      await Promise.all([first, second]);
      await whenIdle;
      assert.equal(idle, true, "the subagent is idle once both turns ended");
      assert.deepEqual(startedWorkItems, ["task:fifo-one", "task:fifo-two"]);
      assert.equal(maximumActiveTurns, 1);
      assert.deepEqual(turnProfiles.map(value => ({ program: value.program, version: value.target.packageOrBinaryVersion })),
        [originalInstallation, installation], "the first Task keeps its installation and queued work adopts the latest observation once settled");
      assert.equal(disposedExecutors.length, 1, "only the idle predecessor retires before queued work starts");
    } finally {
      releasePreparation.resolve(); releaseFirst.resolve(); releaseTerminalWrite.resolve();
      await Promise.allSettled([first, second].filter(Boolean));
      LocalCodingAgentWorkExecutor.prototype.dispose = originalDispose;
      LocalTaskRuntimeRecoveryStore.prototype.write = originalRecoveryWrite;
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("PM-123/124/125/127 FR-RUNTIME-008: an early manager answer fails closed when the provider turn is cancelled", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-nonattention-response-"));
    const registered = project({
      manager,
      consultants: [{ ...developer, runtimeKind: "codex-cli" }],
    });
    const turnStarted = deferred();
    const releaseTurn = deferred();
    const executor = new ProjectTeamCodingAgentExecutor({
      executionRoot: root,
      parentEnvironment: process.env,
      now: () => "2026-08-23T12:00:00.000Z",
      loadProject: async () => registered,
      profile: () => executableProfile(),
      agentBridge: {

        // Issues bounded bridge authority for the fixture attempt.
        async provision() {
          return { bearerToken: "bridge-token" };
        },

        // Returns the latest typed update recorded for the fixture attempt.
        latestUpdate() {
          return null;
        },

        // Revokes the fixture attempt's bridge authority.
        async revoke() {},
      },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      persistentSessionFactory: {

        // Opens the scripted session used by this contract case.
        open(config) {
          return {
            runtimeKind: config.profile.runtimeKind,

            // Runs the scripted provider turn and emits its terminal events.
            async runTurn() {
              turnStarted.resolve();
              await releaseTurn.promise;
              throw new PersistentCodingAgentSessionError(
                "PERSISTENT_BACKEND_CANCELLED",
              );
            },

            // Accepts steering without adding effects beyond this fixture.
            async steer() {},

            // Accepts interruption without adding effects beyond this fixture.
            async interrupt() {},

            // Releases the fixture session or runtime at this lifecycle boundary.
            async close() {},
          };
        },
      },
    });
    const planVersion = consultantPlan(registered.id);
    const work = {
      tenantId: "tenant:local",
      projectId: registered.id,
      journeyId: "journey:nonattention-response",
      taskId: "task:nonattention-response",
      workKind: "test",
      workItemId: "feature:nonattention-response",
      planVersion,
      targetAgentId: developer.id,
      managerTask: managerTask("test"),
    };
    try {
      const assignment = await executor.assign(work);
      const execution = executor.execute({
        ...work,
        assignment,
        taskContext: consultantFeatureTask(
          registered.id,
          work.workItemId,
          "test",
        ),
      });
      await turnStarted.promise;
      const earlyResponse = executor.continue({
        tenantId: "tenant:local",
        projectId: registered.id,
        sourceMessageId: "message:invalid-early-answer",
        clientRef: "invalid-early-answer",
        workItemId: work.workItemId,
        expectedVersion: 4,
        targetAgentId: developer.id,
        content: "Continue work that did not request attention.",
        workItem: managedWorkItem(
          consultantFeatureTask(registered.id, work.workItemId, "test"),
          "feature",
        ),
      });
      void earlyResponse.catch(() => undefined);
      releaseTurn.resolve();
      await assert.rejects(execution, /PERSISTENT_BACKEND_CANCELLED/u);
      await assert.rejects(
        earlyResponse,
        /PROJECT_RUNTIME_CONSULTANT_RESPONSE_NOT_RESUMABLE/u,
      );
    } finally {
      releaseTurn.resolve();
      await executor.deleteProjectData(registered.id);
      await rm(root, { recursive: true, force: true });
    }
  });
}
