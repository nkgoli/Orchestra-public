/** Phase review defaults and timed requests use the same durable decision path as a human click. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ApprovalService, availableReviewAssets, ManagerAttentionService, oneShotIdleSource, ProjectPlanCommandService, ProjectPlanService } from "../../../../dist/application/index.js";
import { createHumanWaitDefaults } from "../../../../dist/composition/sidecar/human-wait-defaults.js";
import { createProjectPlanDecisions } from "../../../../dist/composition/sidecar/project-plan-decisions.js";
import { PROJECT_PLAN_AGGREGATE_TYPE, ProjectPlanError, projectHumanWaits } from "../../../../dist/domain/index.js";
import { FakeEventStore, FakeProjectPlanFactory } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const project = { id: "project-1", name: "Emberfall", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager" }, consultants: [] } };
const agent = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation:agent", classification: ["internal"] };
const minute = (value) => new Date(Date.parse("2026-10-02T12:00:00.000Z") + value * 60_000).toISOString();

/** The plan, approval and attention stores, the human's decision flow over them, and the sweep; the first `failPosts` messages fail. */
function sidecar({ failPosts = 0, mode = () => undefined, headCommit = async () => undefined } = {}) {
  let postFailures = failPosts;
  const events = new FakeEventStore();
  let now = minute(0);
  const clock = { now: () => now };
  let sequence = 0;
  const eventIds = { nextId: () => `event-${++sequence}` };
  const approvals = new ApprovalService({ events, clock, eventIds });
  const commands = new ProjectPlanCommandService({ plans: new ProjectPlanService({ events, clock, eventIds, digest }), approvals, clock, digest,
    permitsPhaseDefault: async (projectId, oneShot) => projectId === project.id && mode() === (oneShot ? "oneShot" : undefined),
  });
  const attention = new ManagerAttentionService({ events, clock, eventIds, digest });
  const messages = new Map();
  const replyIds = new Set();
  const wakes = [];
  const attentionAuthority = sourceId => ({ tenantId: "tenant-1", projectId: "project-1", actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: `correlation:attention:${sourceId}`, classification: ["internal"] });
  const decisions = createProjectPlanDecisions({
    commands,
    committedReplyIds: async () => replyIds,
    humanAuthority: (projectId, commandId) => ({ tenantId: "tenant-1", projectId, actor: { kind: "human", id: "human:owner" },
      correlationId: `correlation:plan:${commandId}`, classification: ["internal"] }),
    postDecision: async (_project, key, content) => {
      if (postFailures > 0) {
        postFailures -= 1;
        throw new Error("CHANNEL_APPEND_FAILED");
      }
      const existing = messages.get(key);
      if (existing !== undefined) return existing.id;
      const id = `message-${messages.size + 1}`;
      messages.set(key, { id, content });
      return id;
    },
    attention: async (_project, messageId) => (await attention.reconcilePending({ sourceId: messageId, sourceKind: "humanMessage" },
      attentionAuthority(messageId))).state.status === "pending",
    wake: (_project, messageId, content) => wakes.push({ messageId, content }),
    headCommit,
    planHistory: projectId => events.loadAggregate({ tenantId: "tenant-1", aggregateType: PROJECT_PLAN_AGGREGATE_TYPE, aggregateId: `project-plan:${projectId}` }),
  });
  const traces = [];
  const defaults = createHumanWaitDefaults({
    now: () => now, minutes: () => 10, digest,
    snapshot: async () => {
      const plan = await commands.read("tenant-1", "project-1");
      return { ...(plan === undefined ? {} : { plan }), waits: projectHumanWaits({ plan, items: [], questions: [], journeyMode: mode() }), taskVersions: new Map() };
    },
    approveStage: (_project, input) => decisions.decideStage(project, { ...input, decision: "approve" }),
    acceptProposal: (_project, input) => decisions.decideProposal(project, { ...input, decision: "accept" }),
    closeTask: (_project, input) => decisions.completeTaskByDefault(project, input),
    allowTakeover: async () => assert.fail("no takeover waits here"),
    answerQuestion: async () => assert.fail("no question waits here"),
    trace: event => traces.push(event),
  });
  return { approvals, commands, decisions, defaults, messages, replyIds, wakes, traces, attentionAuthority,
    restoreAttention: () => new ManagerAttentionService({ events, clock, eventIds, digest }), read: () => commands.read("tenant-1", "project-1"), at: (value) => { now = minute(value); } };
}

/** Run the sweep against the plan's decision path and against faked takeover and question paths. */
export async function verifyContract() {
  const plans = new FakeProjectPlanFactory();

  await assertContractCase("PM-125: idle One shot wakes once per progress point, including across restarts", async () => {
    const s = sidecar({ mode: () => "oneShot" });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const key = (plan, overrides) => oneShotIdleSource({ mode: "oneShot", plan, items: [], held: false, ...overrides }, digest);
    assert.equal(key(await s.read()), undefined, "pending Phase 0 review");
    await s.defaults.sweep(project, { immediateOnly: true });
    const plan = await s.read();
    const id = key(plan);
    assert.match(id, /^one-shot-idle:[0-9a-f]{32}$/u);
    const reconcile = () => s.restoreAttention().reconcilePending({ sourceId: id, sourceKind: "reconciliation",
      sessionKind: "project" }, s.attentionAuthority(id));
    assert.equal((await reconcile()).outcome, "recreated");
    const recovered = await reconcile();
    assert.deepEqual([recovered.outcome, recovered.state.status], ["existing", "pending"]);
    await s.restoreAttention().consume(id, s.attentionAuthority(id));
    assert.equal(key({ ...plan, version: plan.version + 1, goal: "Updated wording" }), id);
    const repeated = await reconcile();
    assert.deepEqual([repeated.outcome, repeated.state.status], ["existing", "consumed"]);
    for (const mode of [undefined, "guided"]) assert.equal(key(plan, { mode }), undefined);
    assert.equal(key(plan, { held: true }), undefined);
    assert.equal(key({ ...plan, reviews: [{ stageId: "mechanics" }] }), undefined);
    assert.equal(key({ ...plan, proposal: { id: "change" } }), undefined);
    assert.equal(key({ ...plan, stages: plan.stages.map(stage => ({ ...stage, completion: { at: minute(2) } })) }), undefined);
    const first = { level: "task", id: "task:1", key: "TASK-1", state: "CLOSED",
      request: { stageId: "mechanics", planTaskId: "prototypes", requestId: "work", filedAt: minute(1) } };
    for (const changes of [{ state: "IN_PROGRESS" }, { state: "CANCELLED" }, { latestResolution: { code: "WONT_DO" } },
      { takeover: { profileId: "lead" } }, { reconciliationRequired: true }]) {
      assert.equal(key(plan, { items: [{ ...first, ...changes }] }), undefined);
    }
    assert.equal(key(plan, { items: [first] }), undefined, "a human choice is now due");
    const answered = { ...plan, stages: plan.stages.map(stage => ({ ...stage,
      tasks: stage.tasks.map(task => task.id === "pick" ? { ...task, done: { at: minute(2) } } : task) })) };
    const next = key(answered, { items: [first] });
    assert.match(next, /^one-shot-idle:/u);
    assert.notEqual(next, id);
    assert.equal(key(answered, { items: [{ ...first, version: 8 }] }), next);
    const unplanned = { ...first, id: "task:unplanned", request: { stageId: "mechanics", requestId: "unplanned", filedAt: minute(3) } };
    const empty = { ...answered, stages: answered.stages.map(stage => ({ ...stage, tasks: [] })) };
    const delivered = key(empty, { items: [unplanned] });
    assert.match(delivered, /^one-shot-idle:/u);
    assert.notEqual(delivered, key(empty), "delivery without a planned task is progress");
    const fix = { ...unplanned, id: "task:fix", request: { ...unplanned.request, fixOf: "unplanned", requestId: "fix", continuesRound: true } };
    const repaired = key(empty, { items: [unplanned, fix] });
    assert.match(repaired, /^one-shot-idle:/u);
    assert.notEqual(repaired, delivered);
    assert.equal(key(empty, { items: [{ ...fix, version: 9 }, unplanned] }), repaired, "order and bookkeeping preserve the key");
    assert.equal(key(empty, { items: [unplanned, { ...fix, state: "CANCELLED" }] }), undefined);
    assert.equal(key(empty, { items: [unplanned, { ...fix, request: undefined }] }), delivered, "standalone work is outside phase progress");
    assert.equal((await s.read()).version, plan.version);
    assert.equal(s.wakes.length, 1, "detecting a stall does not decide or approve anything");
  });

  await assertContractCase("PM-125: a newly discovered quota takeover is due even when the snapshot takes time", async () => {
    let tick = 0;
    const calls = [];
    const defaults = createHumanWaitDefaults({
      now: () => new Date(tick).toISOString(), minutes: () => 10, digest: () => "x".repeat(64),
      snapshot: async () => ({ waits: [{ kind: "takeover", id: "task:1", since: new Date(++tick).toISOString(), immediate: true }],
        taskVersions: new Map([["task:1", 7]]) }),
      allowTakeover: async (_project, input) => calls.push(input),
    });
    assert.equal(await defaults.sweep({ id: "test" }, { immediateOnly: true }), 0);
    assert.equal(await defaults.sweep({ id: "test" }), 1);
    assert.deepEqual(calls.map(c => [c.workItemId, c.expectedVersion, c.providerQuota]), [["task:1", 7, true]]);
  });

  await assertContractCase("PM-125: ordinary takeover requests never default without a matching project opt-in", async () => {
    const item = { id: "task:1", takeover: { profileId: "lead" }, overlay: { startedAt: "2026-01-01T00:00:00.000Z" } };
    for (const journeyMode of ["oneShot", "guided", undefined]) {
      for (const automaticManagerId of [undefined, "old-lead", "lead"]) {
        const waits = projectHumanWaits({ items: [item], journeyMode, automaticManagerId, questions: [] });
        assert.equal(waits.length, 1);
        assert.equal(waits[0].manualOnly, automaticManagerId === "lead" ? undefined : true);
        const calls = [];
        const defaults = createHumanWaitDefaults({
          now: () => "2026-01-02T00:00:00.000Z", minutes: () => 10, digest: () => "x".repeat(64),
          snapshot: async () => ({ waits, taskVersions: new Map([[item.id, 3]]) }),
          allowTakeover: async (_project, input) => calls.push(input.workItemId),
        });
        await defaults.sweep({ id: "test" });
        assert.deepEqual(calls, automaticManagerId === "lead" ? [item.id] : []);
      }
    }
  });

  await assertContractCase("PM-104: One shot returns the exact approval in submit_stage without a second human message or turn", async () => {
    const s = sidecar({ mode: () => "oneShot" });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const { approvalId } = (await s.read()).review;
    const replyId = digest("original reply");
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true, submission: { approvalId, replyId } }), 1);
    const plan = await s.read();
    assert.equal(plan.stages[0].completion.byDefault, true);
    assert.equal(plan.activeStageId, "mechanics");
    assert.match(oneShotIdleSource({ mode: "oneShot", plan, items: [], held: false }, digest), /^one-shot-idle:/u);
    assert.deepEqual([s.messages.size, s.wakes.length], [0, 0]);
    // A redelivery from another turn retains the original receipt and the original decision.
    await s.decisions.decideStage(project, { expectedVersion: 2, stageId: "phase-0", approvalId, decision: "approve",
      byDefault: { minutes: 0, oneShot: true }, inlineReplyId: digest("retry"), idempotencyKey: s.traces.at(-1).operationId });
    s.replyIds.add(replyId);
    assert.equal(await s.decisions.reconcile(project), 0);
    assert.deepEqual([s.messages.size, s.wakes.length], [0, 0]);
    assert.deepEqual(await s.restoreAttention().pending({ tenantId: agent.tenantId, projectId: project.id }), []);
    assert.equal((await s.read()).version, plan.version);
  });

  await assertContractCase("PM-104: a crash before the last One shot reply restores one durable delivery", async () => {
    const s = sidecar({ mode: () => "oneShot" });
    await s.commands.edit(agent, { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Play the game" },
      { op: "addStage", id: "play", title: "Play", doneWhen: ["Playable"] }], idempotencyKey: "draft" });
    for (const stageId of ["phase-0", "play"]) {
      const plan = await s.read();
      const criteria = plan.stages.find(stage => stage.id === stageId).doneWhen.map(criterion => ({ criterion, met: true, note: "" }));
      await s.commands.submitStage(agent, { expectedVersion: plan.version, ...plans.stageSubmission({ stageId, criteria }),
        idempotencyKey: "submit-" + stageId });
      const { approvalId } = (await s.read()).review;
      const replyId = digest(stageId);
      assert.equal(await s.defaults.sweep(project, { immediateOnly: true, submission: { approvalId, replyId } }), 1);
      if (stageId === "phase-0") s.replyIds.add(replyId);
    }
    assert.ok((await s.read()).stages.every(stage => stage.completion));
    assert.deepEqual([s.messages.size, s.wakes.length], [0, 0]);
    assert.equal(await s.decisions.reconcile(project), 1);
    const pending = () => s.restoreAttention().pending({ tenantId: agent.tenantId, projectId: project.id });
    const [delivery] = await pending();
    assert.equal((await pending()).length, 1);
    assert.match([...s.messages.values()][0].content, /automatically approved Phase 1/u);
    await s.restoreAttention().consume(delivery.sourceId, s.attentionAuthority(delivery.sourceId));
    await s.decisions.reconcile(project);
    assert.deepEqual(await pending(), []);
    assert.deepEqual([s.messages.size, s.wakes.length], [1, 0], "startup restores attention without running a turn itself");
  });

  await assertContractCase("PM-104: an inline sweep cannot claim a matching decision already made by the human", async () => {
    const s = sidecar({ mode: () => "oneShot" });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const { approvalId } = (await s.read()).review;
    const approval = await s.approvals.load(agent.tenantId, approvalId);
    const click = await s.approvals.decide({ aggregateId: approvalId, expectedVersion: approval.version, decision: "approve",
      actionHash: approval.actionHash, idempotencyKey: "human-click", idempotencyFingerprint: "human-click" },
    { ...agent, actor: { kind: "human", id: "human:owner" } });
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true, submission: { approvalId, replyId: digest("inline") } }), 0);
    assert.equal(await s.decisions.applyApproval(project, click.state, true), true);
    assert.equal((await s.read()).stages[0].completion.byDefault, undefined);
    assert.deepEqual([s.messages.size, s.wakes.length], [1, 1]);
  });

  await assertContractCase("PM-104: a background One shot review immediately accepts the plan and wakes the Agent exactly once", async () => {
    const s = sidecar({ mode: () => "oneShot" });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const { approvalId } = (await s.read()).review;
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 1);
    const accepted = await s.read();
    assert.equal(accepted.activeStageId, "mechanics");
    assert.equal(accepted.stages[0].completion.byDefault, true);
    assert.equal(accepted.stages[0].completion.at, minute(0));
    assert.equal((await s.approvals.load(agent.tenantId, approvalId)).outcome, "APPROVE_ONCE");
    assert.match(s.traces.at(-1).operationId, /^one-shot-review:[0-9a-f]{32}$/u);
    assert.equal(s.traces.at(-1).counters.minutes, 0);
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 0);
    s.at(30);
    assert.equal(await s.defaults.sweep(project), 0);
    assert.equal((await s.read()).version, accepted.version);
    assert.equal(s.messages.size, 1);
    assert.equal(s.wakes.length, 1);
    assert.match(s.wakes[0].content, /One shot.*Phase 0.*feedback/u);
    assert.doesNotMatch(s.wakes[0].content, /No answer|minutes/u);
  });

  for (const mustStop of [false, true]) {
    const scenario = mustStop ? "waits for explicit approval" : "continues through a private preview";
    await assertContractCase("PM-104: One shot keeps private assets usable through Phase 8 and " + scenario, async () => {
      const s = sidecar({ mode: () => "oneShot" });
      const ops = [{ op: "setGoal", goal: "Make a playable private game",
        guardrails: [mustStop ? "Wait for my approval before finishing." : "Offer the playable aquarium for artistic review before completion."] }];
      for (let i = 1; i <= 8; i++) ops.push({ op: "addStage", id: "step-" + i, title: "Step " + i, doneWhen: ["Playable"] });
      ops.push({ op: "addStage", id: "final", title: "Realism and private Review", ...(mustStop ? { gate: "human" } : {}),
        goal: "Make the playable build available in Review.", doneWhen: ["Ready in private Review"] });
      await s.commands.edit(agent, { expectedVersion: 0, ops, idempotencyKey: "draft" });
      const library = { assets: [{ kind: "model3d", feedback: [], revisions: [{ revision: 1, verifiedOutput: true }] }] };
      for (let i = 0; i <= 9; i++) {
        const plan = await s.read();
        const stageId = i === 0 ? "phase-0" : i === 9 ? "final" : "step-" + i;
        assert.equal(plan.activeStageId, stageId);
        if (i >= 8) assert.equal(availableReviewAssets(library, "oneShot", plan).assets[0].oneShotRevision, 1);
        const criteria = plan.stages[i].doneWhen.map(criterion => ({ criterion, met: true, note: "" }));
        await s.commands.submitStage(agent, { expectedVersion: plan.version, ...plans.stageSubmission({ stageId, criteria }),
          idempotencyKey: "submit-" + i });
        assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), mustStop && i === 9 ? 0 : 1);
      }
      const result = await s.read();
      assert.equal(result.stages[8].completion.byDefault, true);
      if (mustStop) {
        assert.equal(result.review.stageId, "final");
        assert.equal(result.stages[9].completion, undefined);
        assert.equal(s.wakes.length, 9);
      } else {
        assert.equal(result.review, undefined);
        assert.equal(result.stages[9].completion.byDefault, true);
        assert.equal(s.wakes.length, 10);
        assert.equal(await s.defaults.sweep(project), 0);
      }
    });
  }

  await assertContractCase("PM-104: One shot keeps explicit planning reviews, unfinished You tasks and unmet criteria open", async () => {
    for (const { label, ops, criteria } of [
      { label: "explicit review", ops: [{ op: "setGate", stageId: "phase-0", gate: "human" }] },
      { label: "unanswered choice", ops: plans.choiceTaskOps() },
      { label: "unmet criterion", ops: [], criteria: [{ criterion: "The prototype opens", met: false, note: "Preview failed" }] },
    ]) {
      const s = sidecar({ mode: () => "oneShot" });
      await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(ops), idempotencyKey: "draft" });
      await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(criteria ? { criteria } : {}), idempotencyKey: "submit" });
      const plan = await s.read();
      const { approvalId, stageId } = plan.review;
      assert.equal(projectHumanWaits({ plan, items: [], questions: [], journeyMode: "oneShot" })[0].manualOnly, true, label);
      assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 0, label);
      s.at(30);
      assert.equal(await s.defaults.sweep(project), 0, label);
      // Even an erroneous automatic decision must be refused before the parked approval is consumed.
      await assert.rejects(s.decisions.decideStage(project, { expectedVersion: plan.version, stageId, approvalId,
        decision: "approve", idempotencyKey: "unsafe-default", byDefault: { minutes: 0, oneShot: true } }),
      error => error instanceof ProjectPlanError && error.code === "PLAN_HUMAN_DECISION_REQUIRED", label);
      assert.equal((await s.approvals.load(agent.tenantId, approvalId)).status, "PENDING", label);
      assert.deepEqual((await s.read()).review, plan.review, label);
      assert.deepEqual([s.messages.size, s.wakes.length], [0, 0], label);
    }
  });

  await assertContractCase("PM-104: switching to Guided during head lookup preserves the pending approval", async () => {
    let mode = "oneShot";
    let first = true;
    const s = sidecar({ mode: () => mode, headCommit: async () => {
      if (first) mode = "guided";
      first = false;
      return "abc1234";
    } });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const plan = await s.read();
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 0);
    assert.equal(mode, "guided");
    assert.equal(s.traces.at(-1).reasonCode, "PLAN_HUMAN_DECISION_REQUIRED");
    assert.equal((await s.approvals.load(agent.tenantId, plan.review.approvalId)).status, "PENDING");
    assert.deepEqual((await s.read()).review, plan.review);
    assert.deepEqual([s.messages.size, s.wakes.length], [0, 0]);
    mode = "oneShot";
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 1, "the earlier refusal does not delay the new choice");
    const resumed = await s.read();
    assert.equal(resumed.stages[0].completion.headCommit, "abc1234");
    assert.equal(s.wakes.length, 1);
  });

  await assertContractCase("PM-104/ADR-359: independent One shot reviews settle in one sweep, but an explicit human gate waits", async () => {
    const s = sidecar({ mode: () => "oneShot" });
    const ops = plans.parallelPlanOps().filter(op => op.owner !== "you")
      .map(op => op.id === "release" ? { ...op, gate: "human" } : op);
    await s.commands.edit(agent, { expectedVersion: 0, ops, idempotencyKey: "draft" });
    const submit = async stageId => {
      const plan = await s.read();
      const criteria = plan.stages.find(stage => stage.id === stageId).doneWhen.map(criterion => ({ criterion, met: true, note: "" }));
      await s.commands.submitStage(agent, { expectedVersion: plan.version, ...plans.stageSubmission({ stageId, criteria }),
        idempotencyKey: `submit-${stageId}` });
    };
    await submit("phase-0");
    assert.equal(await s.defaults.sweep(project), 1, "the regular recovery sweep also picks up a new routine review immediately");
    await submit("art");
    await submit("backend");
    const approvalId = (await s.read()).reviews.find(review => review.stageId === "backend").approvalId;
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true, submission: { approvalId, replyId: digest("backend") } }), 2);
    assert.equal((await s.read()).activeStageId, "release");
    assert.equal(s.wakes.length, 2);
    assert.match(s.wakes.at(-1).content, /Art/u, "the sibling review still wakes the Manager");
    await submit("release");
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 0);
    s.at(30);
    assert.equal(await s.defaults.sweep(project), 0);
    assert.equal((await s.read()).review.stageId, "release");
    assert.equal(s.wakes.length, 2);
  });

  await assertContractCase("PM-104: Guided keeps an outstanding phase review open until the human acts", async () => {
    let mode = "oneShot";
    const s = sidecar({ mode: () => mode });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const review = await s.read();
    mode = "guided";
    s.at(30);
    assert.equal(await s.defaults.sweep(project), 0);
    assert.deepEqual((await s.read()).review, review.review);
    assert.equal(s.wakes.length, 0);
    const waits = projectHumanWaits({ plan: review, items: [], questions: [], journeyMode: mode });
    assert.equal(waits[0].manualOnly, true, "recovery still sees an outstanding review");
    await s.decisions.decideStage(project, { expectedVersion: review.version, stageId: "phase-0",
      approvalId: review.review.approvalId, decision: "approve", idempotencyKey: "explicit" });
    assert.equal((await s.read()).activeStageId, "mechanics");
    assert.equal(await s.defaults.sweep(project), 0);
  });

  await assertContractCase("P10DEFAULT-01/ADR-337/PM-104: a phase review, a plan change and a You task go ahead by default after the wait, each once", async () => {
    const s = sidecar();
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    const review = await s.read();
    s.at(9);
    assert.equal(await s.defaults.sweep(project), 0, "nothing goes ahead before the wait");
    assert.equal((await s.read()).review !== undefined, true);
    s.at(10);
    assert.equal(await s.defaults.sweep(project), 1);
    const accepted = await s.read();
    assert.equal(accepted.activeStageId, "mechanics");
    assert.equal(accepted.stages[0].completion.byDefault, true);
    assert.deepEqual(s.wakes.map(({ content }) => content), ["No answer in 10 minutes, so Phase 0 was approved by default: the plan is accepted."]);
    assert.deepEqual([...s.messages.values()].map(({ content }) => content), ["No answer in 10 minutes, so Phase 0 was approved by default: the plan is accepted."]);
    assert.equal(s.traces.at(-1).code, "HUMAN_WAIT_DEFAULT_APPLIED");
    assert.match(s.traces.at(-1).operationId, /^human-wait-default:review:[0-9a-f]{32}$/u);
    // A later sweep finds nothing waiting, and a late click is refused as already decided.
    assert.equal(await s.defaults.sweep(project), 0);
    await assert.rejects(s.decisions.decideStage(project, { expectedVersion: review.version, stageId: "phase-0", approvalId: review.review.approvalId,
      decision: "approve", idempotencyKey: "late-click" }), (error) => error instanceof ProjectPlanError);
    assert.equal(s.wakes.length, 1, "a late click wakes nobody");
    // A plan change goes ahead the same way.
    await s.commands.propose(agent, { expectedVersion: accepted.version, summary: "Add a polish phase", ops: [{ op: "addStage", id: "polish", title: "Polish" }], idempotencyKey: "propose" });
    s.at(25);
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 0, "leave even an overdue proposal for the timer");
    assert.equal(await s.defaults.sweep(project), 1);
    const changed = await s.read();
    assert.equal(changed.stages.at(-1).id, "polish");
    assert.equal(changed.decisions.at(-1).byDefault, true);
    assert.equal(s.wakes.at(-1).content, "No answer in 10 minutes, so the change was accepted by default: Add a polish phase");
    // A task the Agent gives the human mid-phase waits from when it became theirs, then closes by default.
    await s.commands.edit(agent, { expectedVersion: changed.version, ops: [{ op: "addTask", stageId: "mechanics", id: "try-it", title: "Try the build", owner: "you" }], idempotencyKey: "you-task" });
    s.at(34);
    assert.equal(await s.defaults.sweep(project), 0, "added at minute 25, it is due at minute 35");
    s.at(35);
    assert.equal(await s.defaults.sweep(project, { immediateOnly: true }), 0, "leave a due You task for the timer");
    assert.equal(await s.defaults.sweep(project), 1);
    assert.deepEqual((await s.read()).stages[1].tasks.find(({ id }) => id === "try-it").done, { at: minute(35), byDefault: true });
    assert.equal(s.wakes.at(-1).content, "No answer in 10 minutes on “Try the build”, so it was closed by default. Continue on your own judgement.");
    assert.equal(await s.defaults.sweep(project), 0);
    assert.equal(s.wakes.length, 3, "one wake per default");
  });

  await assertContractCase("ADR-359/ADR-337: two phases waiting for review each go ahead by default, one per sweep, and the phase after both then starts", async () => {
    const s = sidecar();
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.parallelPlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit-0" });
    s.at(10);
    assert.equal(await s.defaults.sweep(project), 1);
    const submit = async (stageId, key) => s.commands.submitStage(agent, { expectedVersion: (await s.read()).version,
      ...plans.stageSubmission({ stageId, criteria: [] }), idempotencyKey: key });
    s.at(11);
    await submit("art", "submit-art");
    s.at(12);
    await submit("backend", "submit-backend");
    s.at(21);
    assert.equal(await s.defaults.sweep(project), 1, "only Art has waited ten minutes");
    assert.deepEqual((await s.read()).reviews.map(({ stageId }) => stageId), ["backend"]);
    s.at(22);
    assert.equal(await s.defaults.sweep(project), 1);
    const released = await s.read();
    assert.deepEqual([released.activeStageId, released.review, released.stages.slice(1, 3).map(({ completion }) => completion?.byDefault)],
      ["release", undefined, [true, true]]);
    assert.deepEqual(s.wakes.slice(1).map(({ content }) => content), ["No answer in 10 minutes, so Phase 1: Art was approved by default.",
      "No answer in 10 minutes, so Phase 2: Backend was approved by default."]);
  });

  await assertContractCase("P10DEFAULT-01/ADR-337: a question and a takeover go ahead once; a refusal is skipped and a failure retried later", async () => {
    let now = minute(0);
    const calls = [], traces = [];
    let questionOutcome = "refuse", takeoverOutcome = "fail";
    // The fake removes a request once its decision succeeds, as the committed state does.
    let waits = [{ kind: "question", id: `question:${"a".repeat(32)}`, since: minute(0) }, { kind: "takeover", id: "task:stalled", since: minute(1) }];
    const defaults = createHumanWaitDefaults({
      now: () => now, minutes: () => 10, digest,
      snapshot: async () => ({ waits, taskVersions: new Map([["task:stalled", 7]]) }),
      approveStage: async () => assert.fail("no review"), acceptProposal: async () => assert.fail("no proposal"), closeTask: async () => assert.fail("no task"),
      answerQuestion: async (_project, input) => {
        calls.push(["question", input]);
        if (questionOutcome === "refuse") throw Object.assign(new Error("AGENT_QUESTION_ALREADY_ANSWERED"), { statusCode: 409, orchestraReasonCode: "AGENT_QUESTION_ALREADY_ANSWERED" });
        waits = waits.filter(({ kind }) => kind !== "question");
      },
      allowTakeover: async (_project, input) => {
        calls.push(["takeover", input]);
        if (takeoverOutcome === "fail") throw new Error("Task runtime unavailable at /private/path");
        waits = waits.filter(({ kind }) => kind !== "takeover");
      },
      trace: event => traces.push(event),
    });
    now = minute(10);
    assert.equal(await defaults.sweep(project, { immediateOnly: true }), 0);
    assert.deepEqual(calls, [], "an immediate sweep never answers questions");
    assert.equal(await defaults.sweep(project), 0);
    assert.deepEqual(calls.map(([kind]) => kind), ["question"], "the takeover waited one minute less");
    assert.deepEqual(calls[0][1].byDefault, { minutes: 10 });
    assert.deepEqual([traces[0].code, traces[0].outcome, traces[0].reasonCode], ["HUMAN_WAIT_DEFAULT_SKIPPED", "refused", "AGENT_QUESTION_ALREADY_ANSWERED"]);
    now = minute(11);
    assert.equal(await defaults.sweep(project, { immediateOnly: true }), 0);
    assert.deepEqual(calls.map(([kind]) => kind), ["question"], "an immediate sweep never permits a takeover");
    assert.equal(await defaults.sweep(project), 0);
    assert.deepEqual(calls.map(([kind]) => kind), ["question", "takeover"], "a refused default waits before it is tried again");
    assert.deepEqual([calls[1][1].workItemId, calls[1][1].expectedVersion], ["task:stalled", 7]);
    assert.deepEqual([traces[1].code, traces[1].reasonCode], ["HUMAN_WAIT_DEFAULT_FAILED", "HUMAN_WAIT_DEFAULT_FAILED"], "the reason never carries message text");
    questionOutcome = "succeed"; takeoverOutcome = "succeed";
    now = minute(15);
    assert.equal(await defaults.sweep(project), 1, "after five minutes the question goes ahead; the takeover waits its own five");
    now = minute(16);
    assert.equal(await defaults.sweep(project), 1);
    const keys = calls.filter(([kind]) => kind === "takeover").map(([, input]) => input.idempotencyKey);
    assert.equal(new Set(keys).size, 1, "a retry reuses the request's key, so the decision happens once");
    assert.match(keys[0], /^human-wait-default:takeover:[0-9a-f]{32}$/u);
  });

  await assertContractCase("P10REVIEW-01/ADR-337/PM-104: a phase approved by default whose message failed is still announced, once", async () => {
    const s = sidecar({ failPosts: 1 });
    await s.commands.edit(agent, { expectedVersion: 0, ops: plans.gamePlanOps(), idempotencyKey: "draft" });
    await s.commands.submitStage(agent, { expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit" });
    s.at(10);
    assert.equal(await s.defaults.sweep(project), 0, "the approval commits, then its message fails");
    const approved = await s.read();
    assert.equal(approved.stages[0].completion.byDefault, true);
    assert.equal(approved.activeStageId, "mechanics", "the review no longer waits on the human");
    assert.deepEqual([s.messages.size, s.wakes.length], [0, 0]);
    assert.deepEqual([s.traces.at(-1).code, s.traces.at(-1).outcome], ["HUMAN_WAIT_DEFAULT_FAILED", "failed"]);
    s.at(14);
    assert.equal(await s.defaults.sweep(project), 0, "a failed default waits five minutes");
    s.at(15);
    assert.equal(await s.defaults.sweep(project), 1, "the replay finishes the message though the review no longer waits");
    assert.deepEqual([...s.messages.values()].map(({ content }) => content), ["No answer in 10 minutes, so Phase 0 was approved by default: the plan is accepted."]);
    assert.deepEqual(s.wakes.map(({ content }) => content), ["No answer in 10 minutes, so Phase 0 was approved by default: the plan is accepted."]);
    assert.deepEqual([s.traces.at(-1).code, s.traces.at(-1).counters.retried], ["HUMAN_WAIT_DEFAULT_APPLIED", 1]);
    assert.equal((await s.read()).version, approved.version, "the replay decides nothing again");
    s.at(30);
    assert.equal(await s.defaults.sweep(project), 0, "nothing is left to deliver");
    assert.equal(s.wakes.length, 1);
  });

  await assertContractCase("P10REVIEW-01/ADR-337: a failed default replays its exact decision after its request stops waiting, and never runs ahead of a longer wait", async () => {
    let now = minute(0), wait = 10, takeoverDelivered = false, questionFails = true;
    const calls = [];
    let waits = [{ kind: "takeover", id: "task:stalled", since: minute(0) }, { kind: "question", id: `question:${"b".repeat(32)}`, since: minute(0) }];
    const defaults = createHumanWaitDefaults({
      now: () => now, minutes: () => wait, digest,
      snapshot: async () => ({ waits, taskVersions: new Map([["task:stalled", 7]]) }),
      approveStage: async () => assert.fail("no review"), acceptProposal: async () => assert.fail("no proposal"), closeTask: async () => assert.fail("no task"),
      // The handover commits and ends the wait, then its message fails once.
      allowTakeover: async (_project, input) => {
        calls.push(["takeover", input]);
        waits = waits.filter(({ kind }) => kind !== "takeover");
        if (!takeoverDelivered) {
          takeoverDelivered = true;
          throw new Error("SQLITE_BUSY");
        }
      },
      // The answer fails before anything commits, so the question still waits.
      answerQuestion: async (_project, input) => {
        calls.push(["question", input]);
        if (questionFails) throw new Error("SQLITE_BUSY");
        waits = waits.filter(({ kind }) => kind !== "question");
      },
    });
    now = minute(10);
    assert.equal(await defaults.sweep(project), 0);
    assert.deepEqual(calls.map(([kind]) => kind), ["takeover", "question"]);
    // The human lengthens their wait meanwhile.
    wait = 30; questionFails = false;
    now = minute(15);
    assert.equal(await defaults.sweep(project), 1, "the takeover's message is finished; the question waits for the longer wait");
    assert.deepEqual(calls.map(([kind]) => kind), ["takeover", "question", "takeover"]);
    assert.deepEqual(calls[2][1], calls[0][1], "the replay is the same decision, its minutes included");
    now = minute(29);
    assert.equal(await defaults.sweep(project), 0);
    assert.equal(calls.length, 3);
    now = minute(30);
    assert.equal(await defaults.sweep(project), 1);
    assert.deepEqual(calls.at(-1)[1].byDefault, { minutes: 30 }, "a request that still waited is decided afresh");
    now = minute(45);
    assert.equal(await defaults.sweep(project), 0, "nothing is left");
    assert.equal(calls.length, 4);
  });

  await assertContractCase("P10RELIABILITY-01/ADR-337: the wait counts only while Orchestra runs and the project is active", async () => {
    let now = minute(30);
    const calls = [];
    // The question was asked at minute 0, but the project only became active again at minute 25.
    const waits = [{ kind: "question", id: `question:${"d".repeat(32)}`, since: minute(0) }];
    const defaults = createHumanWaitDefaults({
      now: () => now, minutes: () => 10, digest,
      snapshot: async () => ({ waits, taskVersions: new Map(), activeSince: minute(25) }),
      approveStage: async () => assert.fail("no review"), acceptProposal: async () => assert.fail("no proposal"), closeTask: async () => assert.fail("no task"),
      allowTakeover: async () => assert.fail("no takeover"),
      answerQuestion: async (_project, input) => { calls.push(input); },
    });
    assert.equal(await defaults.sweep(project), 0, "time with Orchestra closed or the project paused does not count");
    now = minute(34);
    assert.equal(await defaults.sweep(project), 0);
    now = minute(35);
    assert.equal(await defaults.sweep(project), 1, "the full wait from when the project became active");
    assert.equal(calls.length, 1);
  });

  await assertContractCase("P10RELIABILITY-01/ADR-337: one plan decision per sweep, so a request that decision reshaped is decided from the new plan", async () => {
    let now = minute(10), version = 4;
    const calls = [];
    let waits = [{ kind: "proposal", id: "proposal-1", since: minute(0) }, { kind: "task", id: "try-it", since: minute(0) },
      { kind: "question", id: `question:${"c".repeat(32)}`, since: minute(0) }];
    const plan = () => ({ version });
    const defaults = createHumanWaitDefaults({
      now: () => now, minutes: () => 10, digest,
      snapshot: async () => ({ plan: plan(), waits, taskVersions: new Map() }),
      approveStage: async () => assert.fail("no review"),
      // The accepted change moves the You task, so its wait starts again.
      acceptProposal: async (_project, input) => {
        calls.push(["proposal", input.expectedVersion]);
        version += 1;
        waits = waits.filter(({ kind }) => kind !== "proposal").map((wait) => wait.kind === "task" ? { ...wait, since: now } : wait);
        return plan();
      },
      closeTask: async (_project, input) => {
        calls.push(["task", input.expectedVersion]);
        waits = waits.filter(({ kind }) => kind !== "task");
        return plan();
      },
      allowTakeover: async () => assert.fail("no takeover"),
      answerQuestion: async () => {
        calls.push(["question"]);
        waits = waits.filter(({ kind }) => kind !== "question");
      },
    });
    assert.equal(await defaults.sweep(project), 2, "the change and the question go ahead; the task waits for the next sweep");
    assert.deepEqual(calls, [["proposal", 4], ["question"]]);
    now = minute(11);
    assert.equal(await defaults.sweep(project), 0, "the reshaped task waits its new time");
    now = minute(20);
    assert.equal(await defaults.sweep(project), 1);
    assert.deepEqual(calls.at(-1), ["task", 5]);
  });

  await assertContractCase("P10RELIABILITY-01/ADR-337: a refused request that stops being due drops its retry time", async () => {
    let now = minute(10), wait = 10, refuse = true;
    const calls = [];
    const defaults = createHumanWaitDefaults({
      now: () => now, minutes: () => wait, digest,
      snapshot: async () => ({ waits: [{ kind: "question", id: `question:${"e".repeat(32)}`, since: minute(0) }], taskVersions: new Map() }),
      approveStage: async () => assert.fail("no review"), acceptProposal: async () => assert.fail("no proposal"), closeTask: async () => assert.fail("no task"),
      allowTakeover: async () => assert.fail("no takeover"),
      answerQuestion: async () => {
        calls.push(now);
        if (refuse) throw Object.assign(new Error("AGENT_QUESTION_ALREADY_ANSWERED"), { statusCode: 409 });
      },
    });
    assert.equal(await defaults.sweep(project), 0);
    // The human lengthens the wait, so the request is no longer due and its retry time is dropped.
    wait = 30; now = minute(11);
    assert.equal(await defaults.sweep(project), 0);
    // Back at ten minutes it is due again and is tried at once, not five minutes after the refusal.
    wait = 10; refuse = false; now = minute(12);
    assert.equal(await defaults.sweep(project), 1);
    assert.deepEqual(calls, [minute(10), minute(12)]);
  });
}
