// ADR-326: in the composed service, a Task that finishes while its request still works wakes the Agent for a check-in whose
// reply is a work note in Activity. Tasks that finish meanwhile share one check-in, a check-in is skipped once its request
// has ended, and the request's end wakes the Agent once to report in the conversation (ADR-279/292). ADR-385: results settle
// on their own and the request's join is its one review; results whose Task asks for review wait for the Agent's batched
// review (ADR-356), which the request's last result wakes once.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { ManagerAttentionService } from "../../../../dist/application/index.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Wait for a condition the composed service reaches asynchronously, failing after a bounded number of checks. */
async function until(read, label, attempts = 400) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Drive two requests through real subagent submissions and the Agent's turn queue. */
export async function verifyContract() {
  await assertContractCase("ADR-326/356/385/PM-125: a finished Task wakes the Agent to keep subagents busy; check-ins share a turn, stop once the request ends, and stay in Activity; results settle on their own, and those that ask for review get one batched review per request", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-check-in-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "check-in") activationReady.resolve();
      if (event.code === "MANAGER_TASK_SETTLED_JOINED" && new Set(diagnostics.records.filter(entry => entry.code === event.code).map(entry => entry.operationId)).size === 2) {
        signal("second-check-in-joined").resolve();
      }
      return receipt;
    };
    const signals = new Map();
    let releasing = false;
    /** A named signal the test and the fakes share, made by whichever side asks first. */
    const signal = name => {
      if (!signals.has(name)) {
        signals.set(name, Promise.withResolvers());
        if (releasing) signals.get(name).resolve();
      }
      return signals.get(name);
    };
    // ADR-382/447: hold one sibling's notification after its result is durable. Its review must account for
    // the exact shown submission before this original delivery returns, without depending on timer ordering.
    const recordPending = ManagerAttentionService.prototype.recordPending;
    let delayedSubmissionTask, delayedSubmissionEntered = false;
    ManagerAttentionService.prototype.recordPending = async function (input, authority) {
      if (delayedSubmissionTask !== undefined && !delayedSubmissionEntered && authority.projectId === "check-in" && input.consultantUpdate?.workItemId === delayedSubmissionTask) {
        delayedSubmissionEntered = true;
        signal("delayed-submission-notice").resolve();
        await signal("release-submission-notice").promise;
      }
      return recordPending.call(this, input, authority);
    };
    // The first check-in of each of the last two requests holds the Agent's turn queue while more Tasks finish.
    const held = new Set([1, 4, 6, 7, 8]);
    const turns = [];
    let context, runtime, joins = 0;
    t.after(async () => {
      releasing = true;
      for (const entry of signals.values()) entry.resolve();
      ManagerAttentionService.prototype.recordPending = recordPending;
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    });
    runtime = await startSidecar({ dataRoot: root, diagnostics,
      managerTurnContinuationTiming: { now: () => "2026-10-20T12:00:00.000Z", waitUntil: async () => true },
      workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async turn => {
          const number = turns.push({ trigger: turn.trigger, overview: JSON.parse(turn.preparedMcpOverview) });
          signal(`observed-turn-${number}`).resolve();
          if (held.has(number)) await signal(`release-turn-${number}`).promise;
          if (number === 7) throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED",
            stage: "execution", effect: "uncertain", recovery: "none", identity: {} });
          return { kind: "conversation", reply: turn.trigger === "taskSettled" ? `Check-in ${number}: nothing else can start yet.`
            : `Request ${++joins} is done.` };
        } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
          attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
        // Each subagent submits its result once the test lets its Task finish.
        execute: async command => {
          const { taskContext: task, assignment } = command;
          await signal(`finish-${command.workItemId}`).promise;
          const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
            executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
              acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
          const submitted = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
            headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
            body: JSON.stringify({ kind: "submission", summary: "The part is built.", idempotencyKey: `submit:${task.workItemId}`,
              artifactRefs: [], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"],
              selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:build", evidenceRefs: ["evidence:build"] }],
                evidence: [{ requirementIndex: 0, refs: ["evidence:build"] }] } }) });
          assert.equal(submitted.status, 202, await submitted.clone().text());
          signal(`submitted-${command.workItemId}`).resolve();
          await input.agentBridge.revoke(assignment.attemptId);
          return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
            actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
            contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
        },
      };
    } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id === "lead" ? "Lead" : "Builder", role: id === "lead" ? "Project Manager" : "Engineer",
      color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1,
      idempotencyKey: "project-check-in", project: { id: "check-in", name: "Check-in", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1, team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/check-in/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("check-in");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead",
      workspaceRoot: root, runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:check-in", attemptId: "manager:check-in",
      contextReceiptId: "receipt:check-in", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const call = async (name, requestId, args) => (await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), {
      method: "POST", headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId, arguments: args }) })).json();
    const delegate = async (requestId, refs, artifactPolicy = "workspaceChanges", dependsOn = {}, completion = undefined) => {
      const receipt = await call("delegate_work", requestId, { title: `Parts ${refs.join(", ")}`, objective: "Build independent parts",
        assignments: refs.map(ref => ({ ref, profileId: "worker", title: `Part ${ref}`, instructions: `Build part ${ref}.`,
          kind: "implementation", artifactPolicy, acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"],
          ...(dependsOn[ref] === undefined ? {} : { dependsOn: dependsOn[ref] }), ...(completion === undefined ? {} : { completion }) })) });
      assert.equal(receipt.status, "committed", JSON.stringify(receipt));
      return receipt.taskIds;
    };
    // Reconciliation can observe the same durable fact twice; count its immutable source, not replayed diagnostics.
    const recorded = code => new Set(diagnostics.records.filter(entry => entry.code === code).map(entry => entry.operationId)).size;
    const cockpit = async () => (await (await fetch(`${base}/client/cockpit?projectId=check-in`, { headers })).json()).projection;

    // First request, whose Tasks ask for review: a finishes while b, c and d still work, and the Agent's check-in holds its
    // turn queue. Its result waits for the Agent's review, so it is no longer working (ADR-356).
    const [a, b, c, d] = await delegate("request-1", ["a", "b", "c", "d"], "workspaceChanges", {}, "managerReview");
    signal(`finish-${a}`).resolve();
    await until(() => turns.length === 1, "the first check-in");
    assert.equal(turns[0].trigger, "taskSettled");
    assert.deepEqual(turns[0].overview.finishedTasks.map(({ finished, stillWorking }) => [finished, [...stillWorking].sort()]),
      [[[a], [b, c, d].sort()]]);
    assert.deepEqual(turns[0].overview.awaitingReview.map(({ id }) => id), [a]);
    // ADR-397: the rule for finishedTasks is a standing Agent instruction, so the overview carries only the state.
    assert.equal(turns[0].overview.finishedTaskGuidance, undefined);
    // b and c finish while the Agent is busy; one check-in then covers both.
    signal(`finish-${b}`).resolve();
    await until(() => recorded("MANAGER_TASK_SETTLED_RECORDED") === 2, "b's check-in fact");
    signal(`finish-${c}`).resolve();
    await until(() => recorded("MANAGER_TASK_SETTLED_RECORDED") === 3, "c's check-in fact");
    signal("release-turn-1").resolve();
    await until(() => turns.length === 2, "the shared check-in");
    assert.equal(turns[1].trigger, "taskSettled");
    assert.deepEqual(turns[1].overview.finishedTasks.flatMap(({ finished }) => finished).sort(), [b, c].sort());
    // d ends the request's work: its result wakes the Agent once to review all four, and no check-in runs for it.
    signal(`finish-${d}`).resolve();
    await until(() => turns.length === 3, "the first request's review");
    assert.equal(turns[2].trigger, "consultantUpdate");
    assert.equal(turns[2].overview.finishedTasks, undefined, "the review covers the whole request");
    assert.deepEqual(turns[2].overview.awaitingReview.map(({ id }) => id).sort(), [a, b, c, d].sort());

    // Second request: f's check-in and f's and g's results queue behind e's check-in. One review answers all three
    // results, and f's check-in is skipped because nothing in the request still works.
    const [e, f, g] = await delegate("request-2", ["e", "f", "g"], "workspaceChanges", {}, "managerReview");
    delayedSubmissionTask = g;
    signal(`finish-${e}`).resolve();
    await until(() => turns.length === 4, "the second request's check-in");
    assert.equal(turns[3].trigger, "taskSettled");
    signal(`finish-${f}`).resolve();
    await until(() => recorded("MANAGER_TASK_SETTLED_RECORDED") === 5, "f's check-in fact");
    signal(`finish-${g}`).resolve();
    await signal(`submitted-${g}`).promise;
    await signal("delayed-submission-notice").promise;
    signal("release-turn-4").resolve();
    await signal("observed-turn-5").promise;
    signal("release-submission-notice").resolve();
    assert.equal(turns[4].trigger, "consultantUpdate");
    // The fake Agent accepted nothing, so the first request's results still wait too.
    assert.deepEqual(turns[4].overview.awaitingReview.map(({ id }) => id).sort(), [a, b, c, d, e, f, g].sort());
    await until(() => recorded("MANAGER_TASK_SETTLED_JOINED") === 1, "the skipped check-in");
    assert.equal(recorded("MANAGER_REQUEST_JOIN_RECORDED"), 0, "results waiting for review end no request");

    // Third request: results that change files settle on their own unless their Task asks for review (ADR-385), so the
    // join is the request's one review and covers i's check-in, still queued when j ends the request.
    const [h, i, j] = await delegate("request-3", ["h", "i", "j"]);
    signal(`finish-${h}`).resolve();
    await until(() => turns.length === 6, "the third request's check-in");
    assert.equal(turns[5].trigger, "taskSettled");
    signal(`finish-${i}`).resolve();
    await until(() => recorded("MANAGER_TASK_SETTLED_RECORDED") === 7, "i's check-in fact");
    signal(`finish-${j}`).resolve();
    await until(() => recorded("MANAGER_REQUEST_JOIN_RECORDED") === 1, "the third request's join");
    signal("release-turn-6").resolve();
    await until(() => turns.length === 7, "the third request's report");
    assert.equal(turns[6].trigger, "requestSettled");
    assert.equal(turns[6].overview.finishedTasks, undefined, "the join reviews the whole request");
    assert.deepEqual([...turns[6].overview.settledRequests[0].completed].sort(), [h, i, j].sort());

    // P10MANAGERSTATUS-01: a failed review's exact continuation keeps its completed-request purpose.
    assert.equal((await cockpit()).managerCommunication.activity, "reviewingCompletedWork");
    signal("release-turn-7").resolve();
    await until(() => turns.length === 8, "the failed review's continuation");
    assert.equal(turns[7].trigger, "managerTurnFailure");
    const continuedReview = await cockpit();
    assert.equal(continuedReview.managerCommunication.state, "responding");
    assert.equal(continuedReview.managerCommunication.activity, "reviewingCompletedWork");
    signal("release-turn-8").resolve();
    await until(async () => (await cockpit()).committed.some(({ body }) => body === "Request 3 is done."), "the continued review's report");
    // The join may enter the queue before the check-in's diagnostic observer releases its enqueue continuation.
    // Observe the actual skipped check-in after releasing the held report instead of treating a diagnostic as a queue barrier.
    await signal("second-check-in-joined").promise;
    assert.equal(recorded("MANAGER_TASK_SETTLED_JOINED"), 2, "a check-in queued behind its request's end is skipped");

    // Fourth request: with no shared checkout (no project repository), q cannot start until p is accepted. So p's result
    // wakes the review at once with no check-in, and accepting it starts q (ADR-356).
    const [p, q] = await delegate("request-4", ["p", "q"], "workspaceChanges", { q: ["p"] }, "managerReview");
    signal(`finish-${p}`).resolve();
    await until(() => turns.length === 9, "p's review");
    assert.equal(turns[8].trigger, "consultantUpdate");
    assert.deepEqual(turns[8].overview.awaitingReview.find(({ id }) => id === p)?.holdsUp, [q]);
    assert.equal(recorded("MANAGER_TASK_SETTLED_RECORDED"), 7, "p's result needs no check-in");
    const { work } = await call("get_work", "read-p", { workItemId: p });
    const accepted = await call("accept_work", "accept-p", { workItemId: p, expectedVersion: work.version, reason: "Part p works." });
    assert.equal(accepted.status, "recorded", JSON.stringify(accepted));
    signal(`finish-${q}`).resolve();
    await until(() => turns.length === 10, "q's review");
    assert.equal(turns[9].trigger, "consultantUpdate");
    assert.ok(turns[9].overview.awaitingReview.some(({ id }) => id === q));

    // The Agent's reports are in the conversation; its check-ins are work notes in Activity.
    const projection = await until(async () => {
      const current = await cockpit();
      return current.committed.some(({ body }) => body === "Request 3 is done.") ? current : undefined;
    }, "the third report in the conversation");
    const conversation = projection.committed.map(({ body }) => body);
    assert.ok(conversation.includes("Request 1 is done.") && conversation.includes("Request 2 is done."));
    assert.equal(conversation.some(body => body?.startsWith("Check-in")), false, "check-ins stay out of the conversation");
    const notes = projection.agentActivity.agents.find(({ responsibility }) => responsibility === "manager").narrative
      .map(({ body }) => body).filter(body => body.startsWith("Check-in"));
    assert.deepEqual(notes.sort(), [1, 2, 4, 6].map(number => `Check-in ${number}: nothing else can start yet.`));
    assert.equal(turns.length, 10);
  });

  // ADR-398: a check-in gives free subagents work, so while queued Tasks take every slot a finished Task
  // frees there is nothing to give it and no check-in runs. The request's join still reports its end.
  await assertContractCase("ADR-398/ADR-326/FR-COST-003: no check-in runs while queued Tasks take every freed slot; the request's join still comes", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-full-slots-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const reviewDecision = Promise.withResolvers(), reviewCommitted = Promise.withResolvers(), finalizeReview = Promise.withResolvers();
    const feedAbort = new AbortController();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "full-slots") activationReady.resolve();
      // Hold after the reply's normal invalidation so the final activity clear must wake the subscribed client itself.
      if (event.code === "MANAGER_CONVERSATION_COMMITTED") { reviewCommitted.resolve(); await finalizeReview.promise; }
      return receipt;
    };
    const signals = new Map();
    /** A named signal the test and the fakes share, made by whichever side asks first. */
    const signal = name => {
      if (!signals.has(name)) signals.set(name, Promise.withResolvers());
      return signals.get(name);
    };
    const turns = [], started = [];
    let context, runtime;
    t.after(async () => {
      feedAbort.abort(); reviewDecision.resolve(); finalizeReview.resolve();
      for (const entry of signals.values()) entry.resolve();
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {},
          observeReadiness: () => ({ state: "ready", observedAt: "2026-10-20T12:00:00.000Z" }),
          decide: async turn => {
          turns.push({ trigger: turn.trigger, overview: JSON.parse(turn.preparedMcpOverview) });
          await reviewDecision.promise;
          return { kind: "conversation", reply: "The parts are built." };
        } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
          attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
        // Each subagent submits its result once the test lets its Task finish.
        execute: async command => {
          const { taskContext: task, assignment } = command;
          started.push(command.workItemId);
          await signal(`finish-${command.workItemId}`).promise;
          const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
            executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
              acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
          const submitted = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
            headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
            body: JSON.stringify({ kind: "submission", summary: "The part is built.", idempotencyKey: `submit:${task.workItemId}`,
              artifactRefs: [], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"],
              selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:build", evidenceRefs: ["evidence:build"] }],
                evidence: [{ requirementIndex: 0, refs: ["evidence:build"] }] } }) });
          assert.equal(submitted.status, 202, await submitted.clone().text());
          await input.agentBridge.revoke(assignment.attemptId);
          return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
            actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
            contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
        },
      };
    } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id === "lead" ? "Lead" : "Builder", role: id === "lead" ? "Project Manager" : "Engineer",
      color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1,
      idempotencyKey: "project-full-slots", project: { id: "full-slots", name: "Full slots", organization: "Local",
        environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    // One subagent turn at a time, so a request's later Tasks wait for a slot.
    const limited = await fetch(`${base}/settings/limits`, { method: "PUT", headers: { ...headers, "idempotency-key": "limits-one-slot" },
      body: JSON.stringify({ expectedVersion: 0, idempotencyKey: "limits-one-slot", values: { parallelSubagents: 1 } }) });
    assert.equal(limited.status, 200, await limited.clone().text());
    const activated = await fetch(`${base}/projects/full-slots/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("full-slots");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead",
      workspaceRoot: root, runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:full-slots", attemptId: "manager:full-slots",
      contextReceiptId: "receipt:full-slots", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const receipt = await (await fetch(new URL("/agent/v1/manager/delegate_work", context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "request-full-slots", arguments: { title: "Parts a, b, c", objective: "Build independent parts",
        assignments: ["a", "b", "c"].map(ref => ({ ref, profileId: "worker", title: `Part ${ref}`, instructions: `Build part ${ref}.`,
          kind: "implementation", artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"] })) } }) })).json();
    assert.equal(receipt.status, "committed", JSON.stringify(receipt));
    const [a, b, c] = receipt.taskIds;
    const recorded = code => diagnostics.records.filter(entry => entry.code === code).length;

    // a runs while b and c wait for its slot. b takes it when a finishes, so no subagent is free and no check-in runs.
    await until(() => started.length === 1, "a's turn");
    assert.deepEqual(started, [a]);
    signal(`finish-${a}`).resolve();
    await until(() => recorded("MANAGER_TASK_SETTLED_SKIPPED") === 1, "a's skipped check-in");
    await until(() => started.length === 2, "b's turn");
    signal(`finish-${b}`).resolve();
    await until(() => recorded("MANAGER_TASK_SETTLED_SKIPPED") === 2, "b's skipped check-in");
    // c ends the request, which wakes the Agent once through its join.
    await until(() => started.length === 3, "c's turn");
    assert.deepEqual(started, [a, b, c]);
    signal(`finish-${c}`).resolve();
    await until(() => turns.length === 1, "the request's join");
    assert.equal(turns[0].trigger, "requestSettled");
    assert.deepEqual([...turns[0].overview.settledRequests[0].completed].sort(), [a, b, c].sort());
    assert.equal(recorded("MANAGER_TASK_SETTLED_RECORDED"), 0, "no check-in fact was recorded");
    const skipped = diagnostics.records.filter(entry => entry.code === "MANAGER_TASK_SETTLED_SKIPPED");
    assert.deepEqual(skipped.map(({ counters }) => counters.finished), [1, 1]);
    assert.ok(skipped.every(({ counters }) => counters.working >= 1));
    assert.equal(turns.length, 1, "one Agent turn for the whole request");

    // P10MANAGERSTATUS-01: all Tasks ended, but the request's held join is a real review outside the Task list.
    const cockpit = async () => {
      const response = await fetch(`${base}/client/cockpit?projectId=full-slots`, { headers });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).projection;
    };
    const active = await cockpit();
    assert.equal(active.managerCommunication.state, "responding");
    assert.equal(active.managerCommunication.activity, "reviewingCompletedWork");
    assert.ok(active.agentActivity.agents.filter(row => row.responsibility === "consultant")
      .every(row => !["working", "assigned", "checking"].includes(row.status)), "review does not invent a running Task");
    reviewDecision.resolve(); await reviewCommitted.promise;
    const snapshot = await fetch(`${base}/projects/full-slots/snapshot`, { headers });
    assert.equal(snapshot.status, 200);
    const cursor = (await snapshot.json()).cursor;
    const feed = await fetch(`${base}/projects/full-slots/events?after=${encodeURIComponent(cursor)}`, { headers, signal: feedAbort.signal });
    assert.equal(feed.status, 200);
    const reader = feed.body.getReader(), decoder = new TextDecoder();
    let pending = "";
    const nextInvalidation = async () => {
      for (;;) {
        const boundary = pending.indexOf("\n\n");
        if (boundary >= 0) {
          const block = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
          if (block.split("\n").includes("event: projection_invalidated")) return;
          continue;
        }
        const { value, done } = await reader.read();
        assert.equal(done, false, "the project feed remains open through the terminal activity change");
        pending += decoder.decode(value, { stream: true });
      }
    };
    // Reconcile subscription admission before releasing the terminal boundary.
    await nextInvalidation();
    assert.equal((await cockpit()).managerCommunication.activity, "reviewingCompletedWork");
    finalizeReview.resolve();
    await nextInvalidation();
    const ended = await cockpit();
    assert.equal(ended.managerCommunication.state, "ready", "final activity clear wakes the cockpit even after its reply was already saved");
    assert.equal(ended.managerCommunication.activity, undefined);
    assert.deepEqual(ended.provisional, [], "the terminal review leaves no preparing-response stream");
    assert.notEqual(ended.agentActivity.agents.find(row => row.responsibility === "manager").status, "responding");
    feedAbort.abort(); await reader.cancel().catch(() => undefined);
  });

  // ADR-379: a plain message the human sends while the Agent's check-in runs joins that turn, whichever
  // client sent it. The turn then answers the human in the conversation, and if it stops, its continuation
  // keeps the human's place, does the check-in's own work and still answers them.
  await assertContractCase("P10AGENTFIRST-02/ADR-379/PM-124/FR-RUNTIME-008: a message sent during a check-in steers into it; its stopped turn's continuation answers in chat", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-steer-check-in-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers(), steerArrived = Promise.withResolvers(), finish = Promise.withResolvers();
    const partA = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "steer-check-in") activationReady.resolve();
      return receipt;
    };
    const turns = [], steered = [], identity = { agentId: "lead", agentAttemptId: "attempt:lead-turn" };
    let context, runtime, agentTurnRunning = false;
    t.after(async () => {
      steerArrived.resolve(); finish.resolve(); partA.resolve();
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    });
    runtime = await startSidecar({ dataRoot: root, diagnostics,
      // Each continuation wait passes at once, so the test needs no real timer.
      managerTurnContinuationTiming: { now: () => "2026-10-08T12:00:00.000Z", waitUntil: async () => true },
      workExecutorFactory: async input => {
        context = input;
        return {
          managerTurns: { prepare: async () => {}, decide: async (turn, observation) => {
            const number = turns.push({ trigger: turn.trigger, answersHuman: turn.answersHuman, humanSteered: turn.humanSteered });
            if (number > 1) return { kind: "conversation", reply: "Check-in continued. Part b is still building, and yes: the title screen is next." };
            // The check-in waits for the human's message to arrive mid-turn, then the provider stops it.
            agentTurnRunning = true;
            const { inputId } = await steerArrived.promise;
            await observation?.onInputDelivered?.(inputId, "steered", identity);
            agentTurnRunning = false;
            throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED", stage: "execution",
              effect: "uncertain", recovery: "none", identity: {} });
          } },
          agentAttemptControls: {
            observeActiveAttempts: () => agentTurnRunning ? [{ ...identity, version: 1, state: "running", phase: "working" }] : [],
            interrupt: async () => assert.fail("a steered message never interrupts the Agent's turn"),
            steer: async command => { steered.push(command); steerArrived.resolve(command); return true; },
          },
          assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
            attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
          // Part a submits at once; part b keeps building, so a's result wakes a check-in.
          execute: async command => {
            const { taskContext: task, assignment } = command;
            if (command.workItemId !== await partA.promise) await finish.promise;
            const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
              executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
                acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
            const submitted = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
              headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
              body: JSON.stringify({ kind: "submission", summary: "The part is built.", idempotencyKey: `submit:${task.workItemId}`,
                artifactRefs: [], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"],
                selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:build", evidenceRefs: ["evidence:build"] }],
                  evidence: [{ requirementIndex: 0, refs: ["evidence:build"] }] } }) });
            assert.equal(submitted.status, 202, await submitted.clone().text());
            await input.agentBridge.revoke(assignment.attemptId);
            return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
              actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
              contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
          },
        };
      } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id === "lead" ? "Lead" : "Builder", role: id === "lead" ? "Project Manager" : "Engineer",
      color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1,
      idempotencyKey: "project-steer-check-in", project: { id: "steer-check-in", name: "Steer", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1, team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/steer-check-in/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("steer-check-in");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead",
      workspaceRoot: root, runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:steer", attemptId: "manager:steer",
      contextReceiptId: "receipt:steer", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const receipt = await (await fetch(new URL("/agent/v1/manager/delegate_work", context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "request-steer", arguments: { title: "Parts a, b", objective: "Build independent parts",
        assignments: ["a", "b"].map(ref => ({ ref, profileId: "worker", title: `Part ${ref}`, instructions: `Build part ${ref}.`,
          kind: "implementation", artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"] })) } }) })).json();
    assert.equal(receipt.status, "committed", JSON.stringify(receipt));
    partA.resolve(receipt.taskIds[0]);
    const cockpit = async () => (await (await fetch(`${base}/client/cockpit?projectId=steer-check-in`, { headers })).json()).projection;

    // While the check-in runs, the human sends a plain message from a client that did not ask to steer (as the terminal does).
    await until(() => agentTurnRunning, "the check-in turn");
    const room = await cockpit();
    const posted = await fetch(`${base}/phase3/channels/${room.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId: "steer-check-in", expectedVersion: room.selectedChannelVersion,
        content: "Is the title screen next?", idempotencyKey: "steer-message" }) });
    assert.equal(posted.status, 202, await posted.clone().text());
    const messageId = (await posted.json()).channel.messages.at(-1).messageId;
    const reply = "Check-in continued. Part b is still building, and yes: the title screen is next.";
    const projection = await until(async () => {
      const current = await cockpit();
      return current.committed.some(({ body }) => body === reply) ? current : undefined;
    }, "the continuation's reply in the conversation");

    assert.deepEqual(steered, [{ projectId: "steer-check-in", ...identity, inputId: messageId, content: "Is the title screen next?" }],
      "the message joined the running turn");
    assert.deepEqual(turns, [{ trigger: "taskSettled", answersHuman: undefined, humanSteered: undefined },
      { trigger: "managerTurnFailure", answersHuman: true, humanSteered: true }],
    "no turn of its own; the stopped check-in's continuation keeps the human's place and its own work");
    const message = projection.committed.find(entry => entry.messageId === messageId);
    assert.deepEqual([message.agentInput?.state, message.agentInput?.delivery], ["delivered", "steered"]);
    const notes = projection.agentActivity.agents.find(({ responsibility }) => responsibility === "manager").narrative.map(({ body }) => body);
    assert.equal(notes.includes(reply), false, "a check-in that took the human's message answers in the conversation, not in Activity");
  });

  // ADR-395: subagents' questions and blockers that wait behind a running Agent turn share the next turn,
  // which carries each one in its conversation; their own queued turns end before any model call.
  await assertContractCase("ADR-395/PM-124/FR-COST-003: questions and blockers waiting behind a turn share the next one; their own turns end before any model call", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-grouped-questions-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    const activationReady = Promise.withResolvers();
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "grouped-questions") activationReady.resolve();
      return receipt;
    };
    const signals = new Map();
    /** A named signal the test and the fakes share, made by whichever side asks first. */
    const signal = name => {
      if (!signals.has(name)) signals.set(name, Promise.withResolvers());
      return signals.get(name);
    };
    const turns = [];
    let context, runtime;
    t.after(async () => {
      for (const entry of signals.values()) entry.resolve();
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async turn => {
          const number = turns.push({ trigger: turn.trigger, overview: JSON.parse(turn.preparedMcpOverview),
            asked: turn.conversation.filter(({ authorKind }) => authorKind === "agent").map(({ messageId, authorId, content }) => ({ messageId, authorId, content })) });
          // The first question's turn holds the Agent's turn queue while the other subagents ask.
          if (number === 1) await signal("release-turn-1").promise;
          return { kind: "conversation", reply: `Turn ${number} answered.` };
        } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
          attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
        // Each subagent asks a question or reports a blocker once the test lets it, then waits for the Agent.
        execute: async command => {
          const { taskContext: task, assignment } = command;
          const kind = await signal(`ask-${command.workItemId}`).promise;
          const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
            executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
              acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
          const summary = `${kind === "question" ? "Which colour" : "The build server is down"} for ${task.workItemId}?`;
          const sent = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
            headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
            body: JSON.stringify({ kind, summary, idempotencyKey: `${kind}:${task.workItemId}`, artifactRefs: [], checkRefs: [] }) });
          assert.equal(sent.status, 202, await sent.clone().text());
          signal(`asked-${command.workItemId}`).resolve();
          await input.agentBridge.revoke(assignment.attemptId);
          return { ...assignment, disposition: kind, summary, taskContext: task };
        },
      };
    } });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id === "lead" ? "Lead" : "Builder", role: id === "lead" ? "Project Manager" : "Engineer",
      color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1,
      idempotencyKey: "project-grouped-questions", project: { id: "grouped-questions", name: "Questions", organization: "Local",
        environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/grouped-questions/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject("grouped-questions");
    const session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead",
      workspaceRoot: root, runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:questions", attemptId: "manager:questions",
      contextReceiptId: "receipt:questions", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const receipt = await (await fetch(new URL("/agent/v1/manager/delegate_work", context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "request-questions", arguments: { title: "Parts a, b, c", objective: "Build independent parts",
        assignments: ["a", "b", "c"].map(ref => ({ ref, profileId: "worker", title: `Part ${ref}`, instructions: `Build part ${ref}.`,
          kind: "implementation", artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"] })) } }) })).json();
    assert.equal(receipt.status, "committed", JSON.stringify(receipt));
    const [a, b, c] = receipt.taskIds;
    const recorded = code => diagnostics.records.filter(entry => entry.code === code).length;

    // a asks first and its turn holds the queue; b asks and c reports a blocker while that turn runs.
    signal(`ask-${a}`).resolve("question");
    await until(() => turns.length === 1, "a's turn");
    assert.equal(turns[0].trigger, "consultantUpdate");
    assert.equal(turns[0].asked.length, 1);
    assert.equal(turns[0].overview.subagentUpdates, undefined, "one question needs no list");
    signal(`ask-${b}`).resolve("question");
    signal(`ask-${c}`).resolve("blocked");
    await signal(`asked-${b}`).promise;
    await signal(`asked-${c}`).promise;
    signal("release-turn-1").resolve();

    // b's turn takes c's blocker too; c's own turn then ends before any model call.
    await until(() => recorded("MANAGER_ANSWERED_UPDATE_SUPPRESSED") === 1, "c's own turn ending");
    assert.equal(turns.length, 2, "two turns for three subagent updates");
    assert.equal(turns[1].trigger, "consultantUpdate");
    const groupedQuestions = turns[1].asked.filter(({ authorId }) => authorId !== "lead");
    assert.deepEqual(groupedQuestions.map(({ content }) => content.includes(b) ? "b" : content.includes(c) ? "c" : "other").sort(), ["b", "c"]);
    assert.deepEqual(turns[1].asked.filter(({ authorId }) => authorId === "lead").map(({ content }) => content), ["Turn 1 answered."],
      "ADR-458: the prior visible Manager reply remains dialogue context, separate from the exact grouped subagent updates");
    assert.deepEqual(turns[1].overview.subagentUpdates?.messageIds, groupedQuestions.map(({ messageId }) => messageId));
    assert.equal(turns[1].overview.subagentUpdates?.instruction, undefined, "ADR-397: the rule is a standing Agent instruction");
  });
}
