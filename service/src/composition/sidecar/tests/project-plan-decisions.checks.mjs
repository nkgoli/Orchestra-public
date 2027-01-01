/** ADR-311 lifecycle: each human plan decision or edit becomes the human's message and exactly one Agent wake-up, including across a restart. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ApprovalService, ManagerAttentionService, ProjectPlanCommandService, ProjectPlanService } from "../../../../dist/application/index.js";
import { createProjectPlanDecisions } from "../../../../dist/composition/sidecar/project-plan-decisions.js";
import { PROJECT_PLAN_AGGREGATE_TYPE, projectPlanOutline } from "../../../../dist/domain/index.js";
import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { FakeEventStore, FakeProjectPlanFactory } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const project = { id: "project-1", name: "Emberfall", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager" }, consultants: [] } };
const agent = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation:agent", classification: ["internal"] };

/** Durable stores shared across "restarts", with the conversation and the turn owner modeled by fakes. */
function stores() {
  const events = new FakeEventStore();
  let tick = 0;
  const clock = { now: () => new Date(Date.parse("2026-09-28T12:00:00.000Z") + (tick++) * 1000).toISOString() };
  let sequence = 0;
  const eventIds = { nextId: () => `event-${++sequence}` };
  const approvals = new ApprovalService({ events, clock, eventIds });
  const commands = new ProjectPlanCommandService({ plans: new ProjectPlanService({ events, clock, eventIds, digest }), approvals, clock, digest });
  const attention = new ManagerAttentionService({ events, clock, eventIds, digest });
  // The project room: one message per idempotency key, and a reused key never changes content.
  const messages = new Map();
  return { events, approvals, commands, attention, messages };
}

/** One sidecar lifetime: the decision flow plus a turn owner that records wake-ups; a test may trace it or fail its message post. */
function sidecar(durable, options = {}) {
  const wakes = [];
  const attentionAuthority = sourceId => ({ tenantId: "tenant-1", projectId: "project-1", actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: `correlation:attention:${sourceId}`, classification: ["internal"] });
  const decisions = createProjectPlanDecisions({
    commands: options.commands ?? durable.commands,
    committedReplyIds: async () => assert.fail("manual decisions never need a Manager reply lookup"),
    humanAuthority: (projectId, commandId) => ({ tenantId: "tenant-1", projectId, actor: { kind: "human", id: "human:owner" },
      correlationId: `correlation:plan:${commandId}`, classification: ["internal"] }),
    postDecision: async (_project, key, content) => {
      const failure = options.postFailure?.();
      if (failure !== undefined) throw failure;
      const existing = durable.messages.get(key);
      if (existing !== undefined) { assert.equal(existing.content, content, "a replayed decision posts identical content"); return existing.id; }
      const id = `message-${durable.messages.size + 1}`;
      durable.messages.set(key, { id, content });
      return id;
    },
    attention: async (_project, messageId) => (await durable.attention.reconcilePending({ sourceId: messageId, sourceKind: "humanMessage" },
      attentionAuthority(messageId))).state.status === "pending",
    wake: (_project, messageId, content) => wakes.push({ messageId, content }),
    headCommit: async () => "e".repeat(40),
    planHistory: projectId => durable.events.loadAggregate({ tenantId: "tenant-1", aggregateType: PROJECT_PLAN_AGGREGATE_TYPE, aggregateId: `project-plan:${projectId}` }),
    ...(options.trace === undefined ? {} : { trace: options.trace }),
  });
  /** The Agent's turn runs and consumes its attention. */
  const runTurns = async () => {
    for (const wake of wakes.splice(0)) await durable.attention.consume(wake.messageId, attentionAuthority(wake.messageId));
  };
  /** Startup requeue: every pending attention wakes the Agent once. */
  const requeuePending = async () => {
    for (const pending of await durable.attention.pending({ tenantId: "tenant-1", projectId: "project-1" })) wakes.push({ messageId: pending.sourceId, content: "" });
  };
  return { decisions, wakes, runTurns, requeuePending };
}

/** Run the qualifying lifecycle and its restart and crash cases. */
export async function verifyContract() {
  const plans = new FakeProjectPlanFactory();

  await assertContractCase("PM-135/ADR-311: plan, Phase 0, two rounds, another round, approval: one Agent wake per human action across a restart", async () => {
    const durable = stores();
    const first = sidecar(durable);
    const read = () => durable.commands.read("tenant-1", "project-1");
    const submit = async (stageId) => durable.commands.submitStage(agent, { expectedVersion: (await read()).version,
      ...plans.stageSubmission({ stageId }), idempotencyKey: `submit-${stageId}-${(await read()).version}` });
    await durable.commands.edit(agent, { expectedVersion: 0, ops: [...plans.gamePlanOps(), ...plans.characterTaskOps()], idempotencyKey: "draft" });
    await submit("phase-0");
    const phase0 = await read();
    const approve0 = { expectedVersion: phase0.version, stageId: "phase-0", approvalId: phase0.review.approvalId, decision: "approve", idempotencyKey: "approve-0" };
    const accepted = await first.decisions.decideStage(project, approve0);
    assert.equal(accepted.activeStageId, "mechanics");
    assert.equal(accepted.stages[0].completion.headCommit, "e".repeat(40));
    assert.deepEqual(first.wakes.map(({ content }) => content), ["Approved Phase 0: the plan is accepted."]);
    await first.runTurns();
    // A retried click replays the same decision: the same message, and no second turn.
    await first.decisions.decideStage(project, approve0);
    assert.equal(first.wakes.length, 0);
    // Phase 1 runs two rounds, then the human asks for another round with feedback.
    await submit("mechanics");
    const review1 = await read();
    const returned = await first.decisions.decideStage(project, { expectedVersion: review1.version, stageId: "mechanics",
      approvalId: review1.review.approvalId, decision: "anotherRound", feedback: "The jump feels floaty.", idempotencyKey: "round-3" });
    assert.equal(returned.activeStageId, "mechanics");
    assert.deepEqual(first.wakes.map(({ content }) => content), ["Another round of Phase 1: Play mechanics: The jump feels floaty."]);
    await first.runTurns();
    await submit("mechanics");
    const review2 = await read();
    const next = await first.decisions.decideStage(project, { expectedVersion: review2.version, stageId: "mechanics",
      approvalId: review2.review.approvalId, decision: "approve", idempotencyKey: "approve-1" });
    assert.equal(next.activeStageId, "features");
    assert.equal(first.wakes.length, 1);
    await first.runTurns();
    // Restart: recovery restores nothing already delivered and wakes nobody.
    const second = sidecar(durable);
    assert.equal(await second.decisions.reconcile(project), 3);
    await second.requeuePending();
    assert.equal(second.wakes.length, 0);
    assert.equal(durable.messages.size, 3);
  });

  await assertContractCase("PM-135/NFR-REL-001: a decision committed before its message is delivered once after a restart", async () => {
    const durable = stores();
    await durable.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await durable.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const review = await durable.commands.read("tenant-1", "project-1");
    // The sidecar stops after the plan decision commits and before the conversation hears of it.
    await durable.commands.decideStage({ ...agent, actor: { kind: "human", id: "human:owner" } }, { expectedVersion: 2, stageId: "phase-0",
      approvalId: review.review.approvalId, decision: "approve", idempotencyKey: "approve-0" });
    assert.equal(durable.messages.size, 0);
    const restarted = sidecar(durable);
    assert.equal(await restarted.decisions.reconcile(project), 1);
    assert.equal(restarted.wakes.length, 0, "startup recovery never wakes the Agent itself");
    await restarted.requeuePending();
    assert.deepEqual(restarted.wakes.map(({ messageId }) => messageId), ["message-1"]);
    await restarted.runTurns();
    await restarted.decisions.reconcile(project);
    await restarted.requeuePending();
    assert.equal(restarted.wakes.length, 0);
  });

  await assertContractCase("PM-104/PM-135: a phase approval decided from the attention queue applies to its phase once", async () => {
    const durable = stores();
    const run = sidecar(durable);
    await durable.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await durable.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const review = await durable.commands.read("tenant-1", "project-1");
    const pending = await durable.approvals.load("tenant-1", review.review.approvalId);
    const decided = await durable.approvals.decide({ aggregateId: pending.aggregateId, expectedVersion: pending.version, decision: "request_changes",
      actionHash: pending.actionHash, idempotencyKey: "queue-decision", idempotencyFingerprint: "queue-decision" },
    { ...agent, actor: { kind: "human", id: "human:owner" } });
    assert.equal(await run.decisions.applyApproval(project, decided.state, true), true);
    const returned = await durable.commands.read("tenant-1", "project-1");
    assert.equal(returned.review, undefined);
    assert.equal(returned.decisions.at(-1).text, "Another round of Phase 0: Planning: Changes requested.");
    assert.equal(run.wakes.length, 1);
    assert.equal(await run.decisions.applyApproval(project, decided.state, true), false);
    assert.equal(run.wakes.length, 1);
  });

  await assertContractCase("PM-135/ADR-311: the human's answer and board edits each reach the Agent once, as the human's message, across a restart", async () => {
    const durable = stores();
    const first = sidecar(durable);
    await durable.commands.edit(agent, { expectedVersion: 0, ops: [...plans.gamePlanOps(), ...plans.choiceTaskOps()], idempotencyKey: "draft" });
    const answer = { expectedVersion: 1, ops: [{ op: "completeTask", taskId: "art-style", choice: "Retro 8-bit" }], idempotencyKey: "answer-1" };
    const answered = await first.decisions.edit(project, answer);
    assert.equal(answered.stages[0].tasks.find(({ id }) => id === "art-style").done.choice, "Retro 8-bit");
    assert.deepEqual(first.wakes.map(({ content }) => content), ["Answered “Pick the art style”: Retro 8-bit."]);
    await first.runTurns();
    // A retried click replays the edit: the same message, and no second turn.
    await first.decisions.edit(project, answer);
    assert.equal(first.wakes.length, 0);
    await first.decisions.edit(project, { expectedVersion: 2, ops: plans.boardEditOps(), idempotencyKey: "board-1" });
    assert.equal(first.wakes.length, 1);
    assert.match(first.wakes[0].content, /^Plan changes:\n- Changed “Build three greybox prototypes”: renamed to “Greybox prototypes”; owner: agent\./u);
    await first.runTurns();
    // The Agent's own edits post nothing, and a restart restores nothing twice.
    await durable.commands.edit(agent, { expectedVersion: 3, ops: [{ op: "recordDecision", text: "Retro it is." }], idempotencyKey: "agent-note" });
    const second = sidecar(durable);
    assert.equal(await second.decisions.reconcile(project), 2);
    await second.requeuePending();
    assert.equal(second.wakes.length, 0);
    assert.equal(durable.messages.size, 2);
  });

  await assertContractCase("PM-135/ADR-311 step 4: starting the plan from a playbook is one human message that wakes the Agent once", async () => {
    const durable = stores();
    const run = sidecar(durable);
    const start = { expectedVersion: 0, ops: plans.playbookOps("game"), idempotencyKey: "playbook-1" };
    const started = await run.decisions.edit(project, start);
    assert.deepEqual(started.stages.map(({ id }) => id), ["phase-0", "play-mechanics", "app-features", "game-build", "polish"]);
    assert.deepEqual(run.wakes.map(({ content }) => content), ["Started a plan from the Game playbook with 5 phases and 20 tasks."]);
    await run.runTurns();
    // A retried click replays the start; another playbook cannot be started over it.
    await run.decisions.edit(project, start);
    await assert.rejects(run.decisions.edit(project, { expectedVersion: 1, ops: plans.playbookOps("app"), idempotencyKey: "playbook-2" }), { code: "PLAN_NOT_EMPTY" });
    assert.equal(run.wakes.length, 0);
    assert.equal(durable.messages.size, 1);
    // A project already underway starts in the middle, and the Agent hears where.
    const midway = stores();
    const later = sidecar(midway);
    const underway = await later.decisions.edit(project, { expectedVersion: 0, ops: [...plans.playbookOps("game"), { op: "startAt", stageId: "app-features" }],
      idempotencyKey: "playbook-midway" });
    assert.equal(underway.activeStageId, "app-features");
    assert.deepEqual(later.wakes.map(({ content }) => content),
      ["Started a plan from the Game playbook with 5 phases and 14 tasks. It starts at Phase 2: App features; the phases before it count as done."]);
  });

  await assertContractCase("UI-171/ADR-312: a typed outline is one edit the Agent hears once; an unchanged outline records nothing", async () => {
    const durable = stores();
    const run = sidecar(durable);
    await durable.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    const outline = projectPlanOutline(await durable.commands.read("tenant-1", "project-1"));
    const typed = { expectedVersion: 1, text: outline.replace("Phase 3: Game implementation\n", "Phase 3: Game implementation\n  Vertical slice\n"),
      idempotencyKey: "outline-1" };
    assert.deepEqual(await run.decisions.editOutline(project, typed), { version: 2 });
    assert.deepEqual(run.wakes.map(({ content }) => content), ["Added “Vertical slice” to Phase 3: Game implementation (owner: team)."]);
    await run.runTurns();
    // A retried save replays its edit; saving the current outline again records nothing.
    assert.deepEqual(await run.decisions.editOutline(project, typed), { version: 2 });
    const current = projectPlanOutline(await durable.commands.read("tenant-1", "project-1"));
    assert.deepEqual(await run.decisions.editOutline(project, { expectedVersion: 2, text: current, idempotencyKey: "outline-2" }), { version: 2 });
    assert.equal(run.wakes.length, 0);
    assert.equal(durable.messages.size, 1);
  });

  await assertContractCase("PM-135/NFR-REL-001: a human edit committed before its message is delivered once after a restart", async () => {
    const durable = stores();
    await durable.commands.edit(agent, { expectedVersion: 0, ops: [...plans.gamePlanOps(), ...plans.choiceTaskOps()], idempotencyKey: "draft" });
    await durable.commands.edit({ ...agent, actor: { kind: "human", id: "human:owner" } }, { expectedVersion: 1,
      ops: [{ op: "completeTask", taskId: "art-style", choice: "Cozy pastel" }], idempotencyKey: "answer" });
    const restarted = sidecar(durable);
    assert.equal(await restarted.decisions.reconcile(project), 1);
    assert.deepEqual([...durable.messages.values()].map(({ content }) => content), ["Answered “Pick the art style”: Cozy pastel."]);
    await restarted.requeuePending();
    assert.deepEqual(restarted.wakes.map(({ messageId }) => messageId), ["message-1"]);
    await restarted.runTurns();
    await restarted.decisions.reconcile(project);
    await restarted.requeuePending();
    assert.equal(restarted.wakes.length, 0);
  });

  await assertContractCase("DIAGNOSTICS/ADR-311: each plan decision step leaves one content-free trace the sink admits, keyed by its idempotency key", async () => {
    const durable = stores();
    const traces = [];
    let postFailure;
    const run = sidecar(durable, { trace: event => traces.push(event), postFailure: () => postFailure });
    const codes = () => traces.map(({ code, stage, operationId, reasonCode }) => [code, stage, operationId, reasonCode]);
    // Starting in the middle commits, then posts the human's message and wakes the Agent.
    const start = { expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "game" }, { op: "startAt", stageId: "app-features" }], idempotencyKey: "start-1" };
    await run.decisions.edit(project, start);
    assert.deepEqual(codes(), [["PROJECT_PLAN_DECISION_COMMITTED", "projectPlan:edit:created", "start-1", undefined],
      ["PROJECT_PLAN_MESSAGE_DELIVERED", "projectPlan:deliver", "start-1", undefined]]);
    assert.deepEqual(traces[0].counters, { expectedVersion: 0, ops: 2, applyPlaybook: 1, startAt: 1, planVersion: 1, replayed: 0 });
    assert.deepEqual(traces[1].counters, { planVersion: 1, attentionPending: 1, agentWoken: 1 });
    // A retried click replays the committed start, and its message is not delivered twice.
    await run.decisions.edit(project, start);
    assert.deepEqual(traces.slice(2).map(({ counters }) => counters),
      [{ expectedVersion: 0, ops: 2, applyPlaybook: 1, startAt: 1, planVersion: 1, replayed: 1 }, { planVersion: 1, attentionPending: 1, agentWoken: 1 }]);
    // A start over the existing plan is refused with the plan's own code, before anything is posted.
    traces.length = 0;
    const refusal = await run.decisions.edit(project, { expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "app" }], idempotencyKey: "start-2" })
      .catch(error => error);
    assert.deepEqual(codes(), [["PROJECT_PLAN_DECISION_REFUSED", "projectPlan:edit", "start-2", refusal.code]]);
    assert.equal(traces[0].severity, "warning");
    // A rename that commits but cannot be posted says so; the retry delivers it once.
    traces.length = 0;
    postFailure = Object.assign(new Error("PROJECT_ROOM_MISSING"), { statusCode: 409 });
    const rename = { expectedVersion: 1, ops: [{ op: "updateStage", stageId: "app-features", title: "Screens" }], idempotencyKey: "rename-1" };
    await assert.rejects(run.decisions.edit(project, rename), /PROJECT_ROOM_MISSING/u);
    postFailure = undefined;
    assert.equal((await run.decisions.edit(project, rename)).version, 2);
    assert.deepEqual(codes(), [["PROJECT_PLAN_DECISION_COMMITTED", "projectPlan:edit:edited", "rename-1", undefined],
      ["PROJECT_PLAN_MESSAGE_DELIVERY_FAILED", "projectPlan:deliver", "rename-1", "PROJECT_ROOM_MISSING"],
      ["PROJECT_PLAN_DECISION_COMMITTED", "projectPlan:edit:edited", "rename-1", undefined],
      ["PROJECT_PLAN_MESSAGE_DELIVERED", "projectPlan:deliver", "rename-1", undefined]]);
    assert.deepEqual(traces.map(({ counters }) => counters.replayed), [0, undefined, 1, undefined]);
    // An unexpected failure is named by its class, never by its message.
    traces.length = 0;
    const broken = sidecar(durable, { trace: event => traces.push(event), commands: { edit: async () => { throw new TypeError("plan text leaked?"); } } });
    await assert.rejects(broken.decisions.edit(project, { expectedVersion: 2, ops: rename.ops, idempotencyKey: "rename-2" }), TypeError);
    assert.deepEqual(codes(), [["PROJECT_PLAN_DECISION_FAILED", "projectPlan:edit", "rename-2", "PLAN_STEP_TYPEERROR"]]);
    // Startup reconciliation reports how many messages it restored.
    traces.length = 0;
    assert.equal(await sidecar(durable, { trace: event => traces.push(event) }).decisions.reconcile(project), 2);
    assert.deepEqual(traces.map(({ code, counters }) => [code, counters.delivered ?? counters.agentWoken]),
      [["PROJECT_PLAN_MESSAGE_DELIVERED", 0], ["PROJECT_PLAN_MESSAGE_DELIVERED", 0], ["PROJECT_PLAN_DECISIONS_RECONCILED", 2]]);
    // A failing trace never changes a decision.
    const unobserved = sidecar(durable, { trace: () => { throw new Error("DIAGNOSTICS_DOWN"); } });
    assert.equal((await unobserved.decisions.edit(project, { expectedVersion: 2, ops: [{ op: "updateStage", stageId: "polish", title: "Shine" }],
      idempotencyKey: "rename-3" })).version, 3);
  });

  await assertContractCase("DIAGNOSTICS: plan traces carry codes, versions and counts only, and every one is admitted by the diagnostic sink", async () => {
    const durable = stores();
    const traces = [];
    const run = sidecar(durable, { trace: event => traces.push(event) });
    // The widest edit: every operation name the trace counts, in one batch.
    await run.decisions.edit(project, { expectedVersion: 0, ops: plans.playbookOps("game"), idempotencyKey: "wide-1" });
    const wide = await run.decisions.edit(project, { expectedVersion: 1, ops: [{ op: "setGoal", goal: "A cozy slime game" },
      { op: "updateStage", stageId: "polish", title: "Shine" }, { op: "moveStage", stageId: "polish", before: "game-build" },
      { op: "addTask", stageId: "polish", id: "trailer", title: "Cut a trailer", owner: "team" }, { op: "moveTask", taskId: "trailer", stageId: "game-build" },
      { op: "removeTask", taskId: "trailer" }, { op: "setLoop", stageId: "polish", roundLimit: 4 }, { op: "setGate", stageId: "polish", gate: "agent" },
      { op: "addStage", id: "launch", title: "Launch", goal: "Ship it", doneWhen: ["Released"], gate: "human" },
      { op: "removeStage", stageId: "launch" }, { op: "recordDecision", text: "Keep it small" }], idempotencyKey: "wide-2" });
    assert.equal(wide.version, 2);
    const widest = traces.find(({ operationId, code }) => operationId === "wide-2" && code === "PROJECT_PLAN_DECISION_COMMITTED");
    assert.deepEqual(widest.counters, { ops: 11, setGoal: 1, updateStage: 1, moveStage: 1, addTask: 1, moveTask: 1, removeTask: 1, setLoop: 1, setGate: 1,
      expectedVersion: 1, planVersion: 2, replayed: 0 });
    await run.decisions.editOutline(project, { expectedVersion: (await durable.commands.read("tenant-1", "project-1")).version,
      text: projectPlanOutline(await durable.commands.read("tenant-1", "project-1")), idempotencyKey: "outline-same" });
    // Saving an unchanged outline records nothing and is logged as expected, not as a problem.
    assert.deepEqual(traces.filter(({ operationId }) => operationId === "outline-same").map(({ code, reasonCode, severity }) => [code, reasonCode, severity]),
      [["PROJECT_PLAN_DECISION_REFUSED", "PLAN_OUTLINE_UNCHANGED", "info"]]);
    await run.decisions.reconcile(project);
    assert.ok(traces.length >= 4);
    const text = JSON.stringify(traces);
    for (const content of ["cozy", "Shine", "trailer", "Keep it small", "Game playbook", "Emberfall", "Planning"]) assert.equal(text.includes(content), false, content);
    for (const trace of traces) {
      assert.ok(Object.keys(trace.counters ?? {}).length <= 12, trace.code);
      const built = buildDiagnosticRecord({ ...trace, subsystem: "collaboration", component: "sidecar", observedAt: "2026-09-29T00:00:00.000Z",
        diagnosticId: "diagnostic:fixture" });
      assert.equal(built.ok, true, JSON.stringify({ code: trace.code, built }));
    }
  });
}
