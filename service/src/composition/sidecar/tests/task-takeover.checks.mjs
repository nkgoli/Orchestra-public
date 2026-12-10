// ADR-319/358: in the composed service, a stalled Task passes at once to a fresh subagent of another model, and to a fresh subagent of the Agent only when the human allows it; each new subagent is told it took the Task over, and the human's answer wakes the Agent.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { subagentProfileId } from "../../../../dist/domain/index.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Wait for a condition the composed service reaches asynchronously, failing after a bounded number of checks. */
async function until(read, label, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Drive the Agent's takeover, its rescue request, the human's answer and each fresh subagent's turn through the real routes. */
export async function verifyContract() {
  for (const inactive of [false, true]) await assertContractCase(`ADR-319/358/PM-124/UI-157: ${inactive ? "inactive, restarted" : "active, preparing"} takeover records one answer and starts the same Task once`, { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-takeover-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    let activationCount = 0;
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "takeover") { activationCount++; activationReady.resolve(); }
      return receipt;
    };
    const executions = [], preparations = [], wakes = [];
    const rescueGate = Promise.withResolvers();
    let holdRescue = false, rescuePreparing = false;
    let context, runtime;
    t.after(async () => { rescueGate.resolve(); await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    const workExecutorFactory = async input => {
      context = input;
      return {
        managerTurns: {
          prepare: async () => {},
          decide: async turn => { wakes.push(turn.sourceMessageId); return { kind: "conversation", reply: "Noted." }; },
        },
        assign: async command => {
          if (holdRescue && executions.length === 2) { rescuePreparing = true; await rescueGate.promise; }
          return { agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
            attemptId: `attempt:${command.targetAgentId}`, executorId: "fixture", fence: 1 };
        },
        taskActivationState: async ({ workItemId, assignmentGeneration }) => executions.some(e => e.workItemId === workItemId && e.assignmentGeneration === assignmentGeneration) ? "started" : "notStarted",
        prepareRetry: async ({ workItem }) => { preparations.push(workItem.assignments.findLast(assignment => assignment.active).owner.id); },
        execute: async ({ taskContext: task, assignment }) => {
          executions.push({ workItemId: task.workItemId, assignmentGeneration: task.assignmentGeneration, agentId: assignment.agentId, takenOver: task.takenOver });
          // The first subagent's turn and the fresh Builder B's end without a result; the Agent's rescuer submits its findings.
          if (executions.length > 2) {
            const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
              executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
                acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
            const submitted = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
              headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
              body: JSON.stringify({ kind: "submission", summary: "Each core flow works end to end.", idempotencyKey: `submit:${task.workItemId}`,
                artifactRefs: [], checkRefs: ["check:flows"], evidenceRefs: ["evidence:flows"],
                selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:flows", evidenceRefs: ["evidence:flows"] }],
                  evidence: [{ requirementIndex: 0, refs: ["evidence:flows"] }] } }) });
            assert.equal(submitted.status, 202, await submitted.clone().text());
            await input.agentBridge.revoke(assignment.attemptId);
          }
          return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
            actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
            contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
        },
      };
    };
    const start = () => startSidecar({ dataRoot: root, diagnostics, workExecutorFactory });
    runtime = await start();
    let base = `http://127.0.0.1:${runtime.port}`;
    let headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = (id, extra = {}) => ({ id, name: id === "lead" ? "Lead" : id === "worker-a" ? "Builder A" : "Builder B",
      role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli", ...extra });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-takeover",
      project: { id: "takeover", name: "Takeover", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        // ADR-356: a takeover changes model, so the builders and the Agent each run a different one (each runtime's default here).
        team: { manager: agent("lead"), consultants: [agent("worker-a", { runtimeKind: "github-copilot-cli" }), agent("worker-b", { runtimeKind: "claude-code-cli" })] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/takeover/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("takeover");
    let session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:takeover", attemptId: "manager:takeover",
      contextReceiptId: "receipt:takeover", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const call = async (name, requestId, args) => (await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) })).json();

    const filed = await call("delegate_work", "delegate", { title: "Core flows", objective: "Each core flow works end to end.", assignments: [{ ref: "flows",
      profileId: "worker-a", title: "Core flows end to end", kind: "investigation", artifactPolicy: "evidenceOnly", instructions: "Check each core flow end to end.",
      acceptanceCriteria: ["Each core flow works with real data"], evidenceRequirements: ["A short report"] }] });
    assert.equal(filed.status, "committed", JSON.stringify(filed));
    const taskId = filed.taskIds[0];
    await until(() => executions.length === 1, "the first subagent's turn");
    const stalled = executions[0].agentId;
    assert.equal(subagentProfileId(stalled), "worker-a");
    assert.equal(executions[0].takenOver, undefined, "an ordinary first turn is not a takeover");

    // ADR-358: the Agent hands the stalled Task to a fresh subagent of another model, at once and without a card.
    const settledInProgress = (label) => until(async () => { const work = await call("get_work", `read-${label}-${executions.length}`, { workItemId: taskId });
      return work.work?.state === "IN_PROGRESS" && work.work.waitKind === "NONE" ? work : undefined; }, `the stalled Task to settle in progress (${label})`);
    const current = await settledInProgress("first");
    const took = await call("retry_work", "takeover", { workItemId: taskId, expectedVersion: current.work.version,
      reason: "Builder A stopped without a result, so a fresh Builder B should finish it.", profileId: "worker-b" });
    assert.equal(took.status, "recorded", JSON.stringify(took));
    assert.equal(subagentProfileId(took.owner), "worker-b");
    assert.deepEqual(preparations, [stalled], "the takeover checks that the stalled turn has ended");
    await until(() => executions.length === 2, "the fresh Builder B's turn");
    const [, builder] = executions;
    assert.deepEqual([builder.workItemId, builder.agentId, builder.takenOver], [taskId, took.owner, true],
      "the same Task, run by the fresh subagent, which is told it took the Task over");
    const cockpit = async () => (await (await fetch(`${base}/client/cockpit?projectId=takeover`, { headers })).json()).projection;
    assert.equal((await cockpit()).workHierarchy.items.find(({ id }) => id === taskId).takeover, undefined, "nothing waits on the human");

    // Every subagent model has now failed the Task, so the Agent asks the human for its own rescue; nothing changes hands yet.
    const stuck = await settledInProgress("second");
    const asked = await call("retry_work", "rescue", { workItemId: taskId, expectedVersion: stuck.work.version,
      reason: "Both builders stopped without a result, so I should finish it myself.", profileId: "lead" });
    assert.equal(asked.status, "awaitingHuman", JSON.stringify(asked));
    assert.deepEqual(preparations, [stalled, took.owner], "the request checks that the stalled turn has ended");
    const item = (await cockpit()).workHierarchy.items.find(({ id }) => id === taskId);
    assert.deepEqual(item.takeover, { profileId: "lead", reason: "Both builders stopped without a result, so I should finish it myself." });
    assert.deepEqual([item.waitKind, item.attention, item.waitReason, item.assignedTo.id],
      ["APPROVAL", "NEEDS_INPUT", "Both builders stopped without a result, so I should finish it myself.", took.owner]);
    assert.equal(executions.length, 2, "no turn runs while the Task waits on the human");
    assert.equal(item.agentTakeover, true, "ADR-356: the human could also hand the Task to the Agent directly");

    // Only the local human answers, for the version they saw.
    const answer = (body, extra = {}) => fetch(`${base}/projects/takeover/tasks/${encodeURIComponent(taskId)}/takeover/decision`, { method: "POST",
      headers: { ...headers, "idempotency-key": body.idempotencyKey, ...extra }, body: JSON.stringify(body) });
    const anonymous = await fetch(`${base}/projects/takeover/tasks/${encodeURIComponent(taskId)}/takeover/decision`, { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "anonymous" },
      body: JSON.stringify({ expectedVersion: item.version, decision: "allow", idempotencyKey: "anonymous" }) });
    assert.ok([401, 403, 404].includes(anonymous.status), `a request without the human's session is refused: ${anonymous.status}`);
    const stale = await answer({ expectedVersion: item.version - 1, decision: "allow", idempotencyKey: "stale" });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "TASK_TAKEOVER_NOT_PENDING");
    const malformed = await answer({ expectedVersion: item.version, decision: "maybe", idempotencyKey: "malformed" });
    assert.equal(malformed.status, 400);
    assert.equal(executions.length, 2, "refused answers change nothing");

    // Inactive answers survive restart; active answers must not quiesce a concurrently preparing successor.
    if (inactive) {
      await runtime.close();
      runtime = await start();
      base = `http://127.0.0.1:${runtime.port}`;
      headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    } else holdRescue = true;
    const allowed = await answer({ expectedVersion: item.version, decision: "allow", idempotencyKey: "allow-takeover" });
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.deepEqual(await allowed.json(), { accepted: true, version: item.version + 1 });
    if (inactive) {
      assert.equal(executions.length, 2, "recording an answer does not resume an inactive project");
      const answerWakes = wakes.length;
      // A second restart after the committed answer must preserve it and reconstruct only its unstarted assignment.
      await runtime.close();
      runtime = await start();
      base = `http://127.0.0.1:${runtime.port}`;
      headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
      assert.equal(executions.length, 2);
      assert.equal(wakes.length, answerWakes, "nothing wakes while the project remains inactive");
      const resume = await fetch(`${base}/projects/takeover/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(resume.status, 200, `${await resume.clone().text()} ${JSON.stringify(diagnostics.events?.slice(-12) ?? diagnostics.records?.slice(-12))}`);
      await until(() => activationCount === 2, "the explicit resume to release saved attention");
      const resumedProject = await context.loadProject("takeover");
      session = context.managerContextBridge.provision({ projectId: resumedProject.id, projectRevision: resumedProject.revision,
        agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
      await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:takeover", attemptId: "manager:takeover-resumed",
        contextReceiptId: "receipt:takeover-resumed", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    } else {
      await until(() => rescuePreparing, "the successor preparing its assignment");
      assert.equal(executions.length, 2);
      assert.equal(preparations.length, 3, "the recorded answer must not quiesce an already preparing activation");
      rescueGate.resolve();
    }
    await until(() => executions.length === 3, "the Agent's rescuer's turn");
    const [, , fresh] = executions;
    assert.equal(fresh.workItemId, taskId, "the same Task");
    assert.equal(subagentProfileId(fresh.agentId), "lead", "a fresh subagent of the Agent's own profile");
    assert.equal(fresh.takenOver, true, "the rescuer is told it took the Task over");
    assert.deepEqual(preparations.slice(0, 3), [stalled, took.owner, took.owner], "the Allow checks the stalled attempt again before the handover");
    // A retried click settles on the committed answer without a second handover.
    const replayed = await answer({ expectedVersion: item.version, decision: "allow", idempotencyKey: "allow-takeover" });
    assert.equal(replayed.status, 200, await replayed.clone().text());

    // The answer is the human's message in the conversation, and it wakes the Agent.
    const message = await until(async () => (await cockpit()).committed?.find(entry => entry.kind === "message" && entry.author.kind === "human" &&
      entry.body === "Allowed the Agent to take over “Core flows end to end” with its work so far."), "the human's answer in the conversation");
    await until(() => wakes.includes(message.messageId), "the Agent's wake-up for the answer");
    assert.equal(wakes.filter(id => id === message.messageId).length, 1, "the Agent is woken once");
    const settled = await until(async () => { const work = await call("get_work", `settled-${Date.now()}`, { workItemId: taskId });
      return work.work?.state === "CLOSED" ? work : undefined; }, "the fresh subagent's result to close the Task");
    assert.equal(settled.work.owner, fresh.agentId);
    assert.equal(settled.work.takeoverRequestedFor, undefined);
  });
  await verifyBreakGlass();
  await verifyRetryAdmissionCustody();
}

/**
 * ADR-373: the Agent's restart_work and the human's Reset and retry restart a stuck Task as a fresh copy for
 * a new subagent; the Task waiting on it follows the copy, and the reset wakes the Agent with what it
 * restarted.
 */
async function verifyBreakGlass() {
  await assertContractCase("ADR-373/PM-124/PM-125/UI-157: restart_work and Reset and retry restart a stuck Task as a fresh copy for a new subagent", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-break-glass-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "glass") activationReady.resolve();
      return receipt;
    };
    const executions = [], wakes = [], agentInterrupts = [];
    // While set, the Agent appears to be in the middle of a turn that only an interrupt ends.
    let agentBusy = false;
    let context, runtime;
    t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: {
          prepare: async () => {},
          decide: async turn => { wakes.push({ sourceMessageId: turn.sourceMessageId, trigger: turn.trigger }); return { kind: "conversation", reply: "Noted." }; },
        },
        agentAttemptControls: {
          observeActiveAttempts: () => agentBusy ? [{ agentId: "lead", agentAttemptId: "lead-turn", version: 1, state: "running", phase: "working" }] : [],
          interrupt: async control => { agentInterrupts.push(control.agentAttemptId); agentBusy = false;
            return { agentId: control.agentId, agentAttemptId: control.agentAttemptId, version: 1, state: "interruptRequested" }; },
        },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
          attemptId: `attempt:${command.targetAgentId}`, executorId: "fixture", fence: 1 }),
        prepareRetry: async () => {},
        // Every subagent's turn ends without a result, so its Task stays stuck in progress.
        execute: async ({ taskContext: task, assignment }) => {
          executions.push({ workItemId: task.workItemId, agentId: assignment.agentId });
          return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
            actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
            contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
        },
      };
    } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = (id, runtimeKind) => ({ id, name: id === "lead" ? "Lead" : "Builder", role: id === "lead" ? "Project Manager" : "Engineer",
      color: "#888888", runtimeKind });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-glass",
      project: { id: "glass", name: "Glass", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead", "codex-cli"), consultants: [agent("worker-a", "github-copilot-cli")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/glass/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("glass");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:glass", attemptId: "manager:glass",
      contextReceiptId: "receipt:glass", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const call = async (name, requestId, args) => (await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) })).json();
    const assignment = (ref, extra = {}) => ({ ref, profileId: "worker-a", title: `Check ${ref}`, kind: "investigation", artifactPolicy: "evidenceOnly",
      instructions: `Check ${ref} end to end.`, acceptanceCriteria: [`${ref} works`], evidenceRequirements: ["A short report"], ...extra });
    const filed = await call("delegate_work", "delegate", { title: "Flows", objective: "The flows work.", assignments: [assignment("flows"),
      assignment("report", { dependsOn: ["flows"] })] });
    assert.equal(filed.status, "committed", JSON.stringify(filed));
    const [flows, report] = filed.taskIds;
    await until(() => executions.length === 1, "the first subagent's turn");
    const inProgress = (id, label) => until(async () => { const work = await call("get_work", `read-${label}-${executions.length}`, { workItemId: id });
      return work.work?.state === "IN_PROGRESS" && work.work.waitKind === "NONE" ? work : undefined; }, `${label} to settle in progress`);

    // The Agent breaks the glass: the stuck Task closes, a fresh copy starts for a new subagent, and the waiting Task follows it.
    const stuck = await inProgress(flows, "flows");
    const restarted = await call("restart_work", "restart", { workItemId: flows, expectedVersion: stuck.work.version, reason: "Its turns never finish." });
    assert.equal(restarted.status, "restarted", JSON.stringify(restarted));
    assert.deepEqual(restarted.retargetedDependentIds, [report]);
    await until(() => executions.length === 2, "the copy's turn");
    assert.equal(executions[1].workItemId, restarted.replacementId);
    assert.notEqual(executions[1].agentId, executions[0].agentId, "a new subagent");
    assert.equal(subagentProfileId(executions[1].agentId), "worker-a");
    assert.equal((await call("get_work", "old-flows", { workItemId: flows })).work.state, "CLOSED");
    assert.deepEqual((await call("get_work", "waiting-report", { workItemId: report })).work.dependencies, [restarted.replacementId]);

    // ADR-374: every step starts over on the copy, and the Agent's restarts of one line are bounded, so a
    // Task that keeps failing comes to the human with the last step named; the human's Reset is not bounded.
    const copy = await inProgress(restarted.replacementId, "copy");
    assert.deepEqual([copy.retries.usedWithoutSubmission, copy.takeovers.usedWithoutSubmission, copy.restarts, copy.recovery.next],
      [0, 0, { usedByYou: 1, limit: 1 }, "retry"]);
    const bounded = await call("restart_work", "restart-again", { workItemId: restarted.replacementId, expectedVersion: copy.work.version,
      reason: "Still stuck." });
    assert.equal(bounded.code, "MANAGER_TOOL_TASK_RESTART_LIMIT_REACHED", JSON.stringify(bounded));
    assert.equal(executions.length, 2, "a refused restart starts nothing");
    const tombstoned = await call("retry_work", "retry-tombstone", { workItemId: flows,
      expectedVersion: (await call("get_work", "tombstone-version", { workItemId: flows })).work.version, reason: "Retry the old one." });
    assert.equal(tombstoned.code, "MANAGER_TOOL_TASK_REPLACED", "recovery aimed at the tombstone goes to its copy");

    // The human's Reset and retry restarts what is stuck again, posts what it did and wakes the Agent.
    const reset = (body, extra = {}) => fetch(`${base}/projects/glass/reset`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const anonymous = await fetch(`${base}/projects/glass/reset`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ idempotencyKey: "anonymous" }) });
    assert.ok([401, 403].includes(anonymous.status), `a request without the human's session is refused: ${anonymous.status}`);
    assert.equal((await reset({ idempotencyKey: "bad", workItemIds: [] })).status, 400);
    assert.equal((await reset({ idempotencyKey: "bad", extra: true })).status, 400);
    const unknown = await reset({ idempotencyKey: "unknown", workItemIds: [restarted.replacementId, "missing-task"] });
    assert.equal(unknown.status, 404, "a Task that is not the project's stops nothing and restarts nothing");
    assert.equal(executions.length, 2);
    agentBusy = true;
    const first = await reset({ idempotencyKey: "reset-1" });
    assert.equal(first.status, 200, await first.clone().text());
    const result = await first.json();
    assert.equal(result.status, "reset");
    assert.deepEqual(result.restarted.map(({ workItemId }) => workItemId), [restarted.replacementId], "only the stuck Task; the waiting one is not stuck");
    assert.deepEqual(result.failed, []);
    assert.equal(result.interruptedAgentTurns, 1, "the reset stops the Agent's turn first");
    assert.deepEqual(agentInterrupts, ["lead-turn"]);
    assert.equal(result.agentRecovery, true, "and restarts the Agent's side as Retry does");
    await until(() => diagnostics.records.some(event => event.code === "PROJECT_RESET_AGENT_RECOVERED" && event.outcome === "succeeded"),
      "the Agent's recovery to finish");
    await until(() => executions.length === 3, "the second copy's turn");
    assert.equal(executions[2].workItemId, result.restarted[0].replacementId);
    assert.deepEqual((await inProgress(result.restarted[0].replacementId, "human copy")).restarts, { usedByYou: 0, limit: 1 },
      "the human's Reset starts the Agent's restart count over");
    assert.deepEqual((await call("get_work", "waiting-report-2", { workItemId: report })).work.dependencies, [result.restarted[0].replacementId]);
    await until(() => wakes.some(({ sourceMessageId, trigger }) => sourceMessageId === result.messageId && trigger === "humanMessage"),
      "the Agent's wake-up for the reset");
    const cockpit = async () => (await (await fetch(`${base}/client/cockpit?projectId=glass`, { headers })).json()).projection;
    const note = (await cockpit()).committed.find(entry => entry.kind === "message" && entry.messageId === result.messageId);
    assert.equal(note.author.kind, "human");
    assert.match(note.body, /^Reset and retry: I restarted this stuck Task with fresh subagents: “Check flows”\./u);
    // A repeated click is the same reset: it restarts nothing more and leaves the turn its note started running. One Task can
    // be restarted on its own, without stopping the Agent.
    await inProgress(result.restarted[0].replacementId, "second copy");
    agentBusy = true;
    assert.deepEqual(await (await reset({ idempotencyKey: "reset-1" })).json(), { ...result, interruptedAgentTurns: 0, agentRecovery: false });
    assert.equal(executions.length, 3);
    const single = await reset({ idempotencyKey: "reset-2", workItemIds: [result.restarted[0].replacementId] });
    assert.equal(single.status, 200, await single.clone().text());
    const singleResult = await single.json();
    assert.deepEqual(singleResult.restarted.map(({ workItemId }) => workItemId), [result.restarted[0].replacementId]);
    assert.equal(singleResult.interruptedAgentTurns, 0);
    assert.equal(singleResult.agentRecovery, false);
    assert.deepEqual(agentInterrupts, ["lead-turn"], "neither the repeat nor a single Task's restart stops the Agent");
    agentBusy = false;
    await until(() => executions.length === 4, "the third copy's turn");
    const diagnostic = diagnostics.records.filter(event => event.code === "PROJECT_RESET_FINISHED");
    assert.deepEqual(diagnostic.map(event => event.counters.restarted), [1, 1, 1], "each reset is logged, the repeated click with what it first did");
    assert.deepEqual(diagnostic.map(event => event.counters.interruptedAgentTurns), [1, 0, 0]);
    assert.deepEqual(diagnostic.map(event => event.counters.agentRecovery), [1, 0, 0]);
    assert.equal(JSON.stringify(diagnostic).includes("Check flows"), false, "the log carries counts, never Task text");
  });
}

/** Reproduce an in-progress assignment retained across a lost admission journal without inventing provider execution. */
async function verifyRetryAdmissionCustody() {
  for (const action of ["retry", "continue"]) for (const custody of ["notStarted", "started", "unknown", "unavailable", "journalStarted"]) {
    await assertContractCase(`P10TASKRECOVERYCUSTODY-01/FR-RUNTIME-008/009: ${action} distinguishes missing admission from ${custody} custody`, { timeout: 15000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), "orchestra-retry-admission-"));
      let runtime, context, initial = true;
      const executions = [], preparations = [];
      t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
      const options = { dataRoot: root, workExecutorFactory: async input => {
        context = input;
        return {
          managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Noted." }) },
          assign: async command => {
            if (initial && custody !== "journalStarted") throw new Error("FIXTURE_ADMISSION_NOT_STARTED");
            return { agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
              attemptId: `attempt:${executions.length + 1}`, executorId: "fixture", fence: executions.length + 1 };
          },
          execute: async ({ taskContext, assignment }) => {
            if (initial) throw new Error("FIXTURE_EXECUTION_ENTRY_UNCERTAIN");
            executions.push({ taskContext, assignment });
            return { ...assignment, disposition: "question", summary: "The explicitly selected Task started." };
          },
          ...(custody === "unavailable" ? {} : { taskActivationState: async () => custody === "journalStarted" ? "notStarted" : custody }),
          // Startup has no executing packet to reconnect. Only the explicit command may create a new generation.
          taskRecoveryObservation: async () => ({ status: "absent" }),
          prepareRetry: async input => {
            preparations.push(input);
            if (input.executionStarted) throw new Error("TASK_RECOVERY_WORKSPACE_UNAVAILABLE");
          },
        };
      } };
      const request = (path, method = "GET", body, key) => fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(key === undefined ? {} : { "idempotency-key": key }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const managerCall = async (name, requestId, args) => {
        const project = await context.loadProject("retry-custody");
        const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision,
          agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
        await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:retry-custody", attemptId: "manager:retry-custody",
          contextReceiptId: "receipt:retry-custody", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
        return fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
          headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ requestId, arguments: args }) });
      };
      const readTask = async taskId => { const result = await (await managerCall("get_work", "read-task", { workItemId: taskId })).json();
        return { ...result.work, execution: result.execution }; };
      runtime = await startSidecar(options);
      const profile = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
      assert.equal((await request("/projects", "POST", { expectedVersion: 1, idempotencyKey: "project",
        project: { id: "retry-custody", name: "Retry custody", organization: "Local", environment: "Development", dataClassification: "local",
          definitionSchemaVersion: 1, team: { manager: profile("lead"), consultants: [profile("worker")] } } })).status, 201);
      assert.equal((await request("/projects/retry-custody/activate", "POST")).status, 200);
      const filed = await (await managerCall("delegate_work", "delegate", { title: "Bounded repair", objective: "Repair the same outcome.",
        assignments: [{ ref: "repair", profileId: "worker", title: "Repair the same outcome", kind: "investigation", artifactPolicy: "evidenceOnly",
          instructions: "Inspect the existing result.", acceptanceCriteria: ["The outcome is correct"], evidenceRequirements: ["A short report"] }] })).json();
      assert.equal(filed.status, "committed", JSON.stringify(filed));
      const taskId = filed.taskIds[0];
      const before = await until(async () => { const task = await readTask(taskId);
        return task?.execution?.status === "failed" ? task : undefined; }, "the not-started admission failure");
      await runtime.close(); runtime = undefined;
      let originalState;
      {
        // Fixture-only migration loss: keep Task/owner/contract events and remove only this assignment's admission journal.
        const database = new DatabaseSync(join(root, "orchestra.db"));
        try {
          originalState = JSON.parse(database.prepare("SELECT payload FROM domain_events WHERE tenant_id = 'local' AND aggregate_type = 'workItem' AND aggregate_id = ? ORDER BY aggregate_sequence DESC LIMIT 1").get(taskId).payload).state;
          if (custody !== "journalStarted") {
            const rows = database.prepare("SELECT id FROM domain_events WHERE tenant_id = 'local' AND project_id = ? AND aggregate_type = 'manager_hierarchy_command' AND json_extract(payload, '$.snapshot.command.workItemId') = ? AND json_extract(payload, '$.snapshot.command.commandKind') = 'managedActivation'").all("retry-custody", taskId);
            assert.ok(rows.length > 0, "the fixture found the exact admission journal");
            for (const { id } of rows) {
              database.prepare("DELETE FROM outbox WHERE event_id = ?").run(id);
              database.prepare("DELETE FROM idempotency WHERE event_id = ?").run(id);
              database.prepare("DELETE FROM domain_events WHERE id = ?").run(id);
            }
          }
        } finally { database.close(); }
      }
      initial = false;
      runtime = await startSidecar(options);
      assert.equal((await request("/projects/retry-custody/activate", "POST")).status, 200);
      const retained = await readTask(taskId);
      assert.equal(retained.state, "IN_PROGRESS");
      assert.equal(executions.length, 0, "project resume never invents execution from absent packets");
      let response;
      if (action === "retry") response = await managerCall("retry_work", "selected-retry", { workItemId: taskId,
        expectedVersion: retained.version, reason: "Continue the same selected outcome." });
      else response = await request(`/projects/retry-custody/tasks/${encodeURIComponent(taskId)}/token-budget/continue`, "POST",
        { idempotencyKey: "selected-continue", tokens: 1000000 }, "selected-continue");
      const result = await response.json();
      assert.equal(preparations.length, 1);
      if (custody === "notStarted") {
        assert.equal(action === "retry" ? result.status : result.resume, action === "retry" ? "recorded" : "resumed", JSON.stringify(result));
        await until(() => executions.length === 1, "the explicit replacement execution");
        assert.equal(executions[0].taskContext.workItemId, taskId);
        assert.equal(executions[0].assignment.agentId, before.owner, "the exact selected owner remains");
        assert.deepEqual(executions[0].taskContext.executionContract, originalState.executionContract);
        assert.equal(executions[0].taskContext.assignmentGeneration, 2, "one new authority generation");
      } else {
        assert.equal(response.status, 409, JSON.stringify(result));
        assert.equal(result.code, "TASK_RECOVERY_WORKSPACE_UNAVAILABLE");
        assert.equal(executions.length, 0, "positive or uncertain entry cannot replay missing work");
        assert.equal((await readTask(taskId)).version, retained.version, "refusal preserves Task authority");
      }
    });
  }
}
