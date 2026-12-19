/** Checks the shared project plan: Phase 0 first, bounded validated edits, human-only phase decisions, proposals after acceptance and replay. */

import assert from "node:assert/strict";
import {
  PLANNING_STAGE_ID,
  PROJECT_PLAN_EVENT_SCHEMA,
  PROJECT_PLAYBOOKS,
  ProjectPlanError,
  assertProjectPlanStageAcceptsWork,
  decideProjectPlanProposal,
  decideProjectPlanStage,
  dueHumanWaits,
  editProjectPlan,
  humanWaitDeadlines,
  projectPlanActiveStageIds,
  projectPlanOpenYouTasks,
  projectPlanReviews,
  projectPlanRoundsSince,
  projectPlanStagePrerequisites,
  projectHumanWaits,
  parseProjectPlanEditOps,
  projectPlanPayload,
  projectPlanOutline,
  projectPlanOutlineOps,
  projectPlanPhaseLabel,
  projectPlanStageStatus,
  projectPlaybookCatalog,
  projectPlaybookOps,
  proposeProjectPlanChange,
  replayProjectPlan,
  submitProjectPlanStage,
} from "../../../dist/domain/index.js";
import { FakeProjectPlanFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const agent = { kind: "agent", id: "agent:lead" };
const human = { kind: "human", id: "human:owner" };
const coordinates = { aggregateId: "project-plan:project-1", tenantId: "tenant-1", projectId: "project-1" };
const at = (minute) => `2026-09-28T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** Asserts a typed plan rejection with its stable code. */
function rejects(run, code) {
  assert.throws(run, (error) => error instanceof ProjectPlanError && error.code === code, code);
}

/** Verifies plan transitions without persistence or authority adapters. */
export async function verifyContract() {
  const plans = new FakeProjectPlanFactory();
  const edit = (state, ops, actor = agent, minute = 1) =>
    editProjectPlan(state, { ...coordinates, ops: parseProjectPlanEditOps(ops), actor, at: at(minute) }).state;
  const draft = () => edit(undefined, [...plans.gamePlanOps(), ...plans.characterTaskOps()]);

  await assertContractCase("PM-135: a new plan starts in Phase 0 Planning, active at once and gated by the human", () => {
    const created = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps(plans.gamePlanOps()), actor: agent, at: at(1) });
    assert.equal(created.type, PROJECT_PLAN_EVENT_SCHEMA);
    assert.equal(created.action, "created");
    assert.equal(created.previousVersion, 0);
    const state = created.state;
    assert.equal(state.version, 1);
    assert.deepEqual(state.stages.map(({ id }) => id), [PLANNING_STAGE_ID, "mechanics", "features", "build"]);
    assert.equal(state.activeStageId, PLANNING_STAGE_ID);
    assert.equal(state.stages[0].gate, "human");
    assert.equal(state.stages[0].roundLimit, 3);
    assert.equal(state.acceptedAt, undefined);
    assert.equal(projectPlanPhaseLabel(state, "features"), "Phase 2: App features");
    assert.deepEqual(state.stages.map(({ id }) => projectPlanStageStatus(state, id)), ["active", "next", "later", "later"]);
    assert.deepEqual(state.stages[1].tasks.find(({ id }) => id === "pick").after, ["prototypes"]);
  });

  await assertContractCase("PM-135/UI-171: filing one task per character under Phase 0 adds sub-nodes after the design", () => {
    const state = draft();
    const phase0 = state.stages[0];
    assert.deepEqual(phase0.tasks.map(({ id }) => id), ["design", "ash-sheet", "moss-sheet", "slime-sheet", "bishop-sheet", "wyrm-sheet"]);
    assert.ok(phase0.tasks.slice(1).every(({ after, owner }) => after[0] === "design" && owner === "team"));
  });

  await assertContractCase("UI-171: edits stay short and well formed", () => {
    const state = draft();
    rejects(() => parseProjectPlanEditOps([]), "PLAN_EDIT_INVALID");
    rejects(() => parseProjectPlanEditOps([{ op: "addTask", stageId: "phase-0", id: "x", title: "A".repeat(33) }]), "PLAN_TEXT_TOO_LONG");
    rejects(() => parseProjectPlanEditOps([{ op: "addStage", id: "x", title: "X", doneWhen: ["d".repeat(81)] }]), "PLAN_TEXT_TOO_LONG");
    rejects(() => parseProjectPlanEditOps([{ op: "addTask", stageId: "phase-0", id: "x", title: "X", colour: "red" }]), "PLAN_EDIT_INVALID");
    rejects(() => parseProjectPlanEditOps([{ op: "addTask", stageId: "phase-0", id: "Bad Id", title: "X" }]), "PLAN_ID_INVALID");
    rejects(() => parseProjectPlanEditOps([{ op: "setLoop", stageId: "mechanics", roundLimit: 11 }]), "PLAN_ROUND_LIMIT_INVALID");
    rejects(() => parseProjectPlanEditOps([{ op: "recordDecision", text: "two\nlines" }]), "PLAN_EDIT_INVALID");
    assert.deepEqual(parseProjectPlanEditOps([{ op: "addTask", stageId: "phase-0", id: "x", title: "  Trimmed  " }]),
      [{ op: "addTask", stageId: "phase-0", id: "x", title: "Trimmed" }]);
    rejects(() => edit(state, [{ op: "addTask", stageId: "phase-0", id: "design", title: "Again" }]), "PLAN_ID_DUPLICATE");
    rejects(() => edit(state, [{ op: "addTask", stageId: "missing", id: "x", title: "X" }]), "PLAN_STAGE_NOT_FOUND");
    rejects(() => edit(state, [{ op: "updateTask", taskId: "design", after: ["ash-sheet"] }]), "PLAN_TASK_ORDER_INVALID");
    rejects(() => edit(state, [{ op: "addTask", stageId: "features", id: "x", title: "X", after: ["design"] }]), "PLAN_TASK_ORDER_INVALID");
    rejects(() => edit(state, [{ op: "setGate", stageId: PLANNING_STAGE_ID, gate: "agent" }]), "PLAN_GATE_FIXED");
    rejects(() => edit(state, [{ op: "addStage", id: "early", title: "Early", before: PLANNING_STAGE_ID }]), "PLAN_STAGE_POSITION_INVALID");
    rejects(() => edit(state, [{ op: "removeStage", stageId: PLANNING_STAGE_ID }]), "PLAN_STAGE_ACTIVE");
    const tasks = Array.from({ length: 11 }, (_, index) => ({ op: "addTask", stageId: "phase-0", id: `task-${index}`, title: `Task ${index}` }));
    rejects(() => edit(state, tasks), "PLAN_TOO_MANY_TASKS");
    // A rejected batch changes nothing, even after earlier operations in it succeeded.
    rejects(() => edit(state, [{ op: "addTask", stageId: "phase-0", id: "ok", title: "Fine" }, { op: "removeTask", taskId: "missing" }]), "PLAN_TASK_NOT_FOUND");
    assert.equal(state.stages[0].tasks.some(({ id }) => id === "ok"), false);
  });

  await assertContractCase("UI-171: reordering and removing tasks keeps each phase's order consistent", () => {
    let state = draft();
    state = edit(state, [{ op: "moveStage", stageId: "build", before: "features" }, { op: "removeTask", taskId: "design" }]);
    assert.deepEqual(state.stages.map(({ id }) => id), [PLANNING_STAGE_ID, "mechanics", "build", "features"]);
    assert.ok(state.stages[0].tasks.every(({ after }) => after.length === 0));
    state = edit(state, [{ op: "moveTask", taskId: "prototypes", stageId: "build" }]);
    assert.deepEqual(state.stages[1].tasks.map(({ id, after }) => [id, after]), [["pick", []]]);
    assert.deepEqual(state.stages[2].tasks.map(({ id }) => id), ["prototypes"]);
  });

  await assertContractCase("PM-104/PM-135: Phase 0 is submitted for review, and only a human approval accepts the plan", () => {
    const empty = edit(undefined, [{ op: "addTask", stageId: "phase-0", id: "design", title: "Design" }]);
    rejects(() => submitProjectPlanStage(empty, { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(2) }), "PLAN_INCOMPLETE");
    const state = draft();
    rejects(() => submitProjectPlanStage(state, { ...plans.stageSubmission({ stageId: "mechanics" }), approvalId: "approval-0", actor: agent, at: at(2) }), "PLAN_STAGE_NOT_ACTIVE");
    rejects(() => submitProjectPlanStage(state, { ...plans.stageSubmission(), actor: agent, at: at(2) }), "PLAN_APPROVAL_REQUIRED");
    const submitted = submitProjectPlanStage(state, { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(2) });
    assert.equal(submitted.action, "stageSubmitted");
    const review = submitted.state;
    assert.equal(review.review.approvalId, "approval-0");
    assert.equal(projectPlanStageStatus(review, PLANNING_STAGE_ID), "inReview");
    rejects(() => submitProjectPlanStage(review, { ...plans.stageSubmission(), approvalId: "approval-1", actor: agent, at: at(3) }), "PLAN_STAGE_IN_REVIEW");
    // The submitted phase is frozen while you review it.
    rejects(() => edit(review, [{ op: "addTask", stageId: "phase-0", id: "extra", title: "Extra" }]), "PLAN_STAGE_IN_REVIEW");
    // The Agent cannot decide its own phase, and a stale approval decides nothing.
    rejects(() => decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve", actor: agent, at: at(3) }), "PLAN_HUMAN_DECISION_REQUIRED");
    rejects(() => decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-9", decision: "approve", actor: human, at: at(3) }), "PLAN_REVIEW_NOT_PENDING");
    const approved = decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve",
      headCommit: "a".repeat(40), actor: human, at: at(4) });
    assert.equal(approved.action, "stageApproved");
    const accepted = approved.state;
    assert.equal(accepted.acceptedAt, at(4));
    assert.equal(accepted.activeStageId, "mechanics");
    assert.equal(accepted.roundsSince, at(4));
    assert.equal(accepted.review, undefined);
    assert.deepEqual(accepted.stages[0].completion, { at: at(4), by: "human", summary: plans.stageSubmission().summary,
      artifacts: ["docs/design.md", "characters/"], headCommit: "a".repeat(40) });
    assert.equal(accepted.decisions.at(-1).text, "Approved Phase 0: the plan is accepted.");
    assert.deepEqual(accepted.stages.map(({ id }) => projectPlanStageStatus(accepted, id)), ["done", "active", "next", "later"]);
  });

  /** A plan accepted at minute 4 with Play mechanics active. */
  const acceptedPlan = () => {
    const review = submitProjectPlanStage(draft(), { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(2) }).state;
    return decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve", actor: human, at: at(4) }).state;
  };

  await assertContractCase("PM-135/ADR-311: only an active phase takes work, outside its review and within its round limit, and open work holds its submission", () => {
    const state = draft();
    rejects(() => assertProjectPlanStageAcceptsWork(state, "art", 0), "PLAN_STAGE_NOT_FOUND");
    rejects(() => assertProjectPlanStageAcceptsWork(state, "mechanics", 0), "PLAN_STAGE_NOT_ACTIVE");
    assertProjectPlanStageAcceptsWork(state, PLANNING_STAGE_ID, 2);
    rejects(() => assertProjectPlanStageAcceptsWork(state, PLANNING_STAGE_ID, 3), "PLAN_STAGE_ROUNDS_EXHAUSTED");
    // The limit is the phase's own.
    assertProjectPlanStageAcceptsWork(edit(state, [{ op: "setLoop", stageId: PLANNING_STAGE_ID, roundLimit: 5 }]), PLANNING_STAGE_ID, 4);
    rejects(() => submitProjectPlanStage(state, { ...plans.stageSubmission(), approvalId: "approval-0", openWork: 2, actor: agent, at: at(2) }), "PLAN_STAGE_WORK_OPEN");
    const review = submitProjectPlanStage(state, { ...plans.stageSubmission(), approvalId: "approval-0", openWork: 0, actor: agent, at: at(2) }).state;
    rejects(() => assertProjectPlanStageAcceptsWork(review, PLANNING_STAGE_ID, 0), "PLAN_STAGE_IN_REVIEW");
    const accepted = decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve", actor: human, at: at(3) }).state;
    rejects(() => assertProjectPlanStageAcceptsWork(accepted, PLANNING_STAGE_ID, 0), "PLAN_STAGE_DONE");
    assertProjectPlanStageAcceptsWork(accepted, "mechanics", 0);
  });

  // ADR-359: phases with independent prerequisites may run in parallel.
  const statuses = (state) => state.stages.map(({ id }) => projectPlanStageStatus(state, id));
  const approve = (state, stageId, approvalId, minute) => decideProjectPlanStage(submitProjectPlanStage(state, {
    ...plans.stageSubmission({ stageId, criteria: [] }), approvalId, actor: agent, at: at(minute) }).state,
  { stageId, approvalId, decision: "approve", actor: human, at: at(minute + 1) }).state;

  await assertContractCase("PM-135: a completed plan accepts a follow-up in the same project after twelve phases", () => {
    let plan = edit(undefined, [{ op: "setGoal", goal: "Build a game" }, ...Array.from({ length: 11 }, (_, i) =>
      ({ op: "addStage", id: `level-${i}`, title: `Level ${i}` }))]);
    for (const [index, stage] of plan.stages.entries()) plan = approve(plan, stage.id, `approval-${index}`, 2 + index * 2);
    assert.deepEqual(projectPlanActiveStageIds(plan), []);
    const ops = parseProjectPlanEditOps([{ op: "addStage", id: "controls", title: "Improve controls" },
      { op: "addTask", stageId: "controls", id: "play", title: "Build and verify" }]);
    rejects(() => edit(plan, ops), "PLAN_CHANGE_NEEDS_PROPOSAL");
    const proposed = proposeProjectPlanChange(plan, { proposalId: "follow-up", summary: "Improve controls", ops, actor: agent, at: at(26) });
    assert.deepEqual(projectPlanActiveStageIds(proposed.state), []);
    const accepted = decideProjectPlanProposal(proposed.state, { proposalId: "follow-up", decision: "accept", actor: human, at: at(27) });
    const restored = replayProjectPlan([{ schema: PROJECT_PLAN_EVENT_SCHEMA, payload: projectPlanPayload(accepted) }]);
    assert.deepEqual(restored.stages.slice(0, 12), plan.stages);
    assert.deepEqual(projectPlanActiveStageIds(restored), ["controls"]);
    assert.equal(restored.stages[12].tasks[0].id, "play");
    assertProjectPlanStageAcceptsWork(restored, "controls", 0);
  });

  await assertContractCase("PM-135: the outline and multiple edit batches can grow a plan with many unfinished phases", () => {
    const outline = "Goal: Build a game\nPhase 0: Planning\n" +
      Array.from({ length: 40 }, (_, i) => `Phase ${i + 1}: Level ${i + 1}\n`).join("");
    const plan = edit(undefined, projectPlanOutlineOps(undefined, outline), human);
    assert.equal(projectPlanOutline(plan).trim(), outline.trim());
    const extended = edit(plan, Array.from({ length: 40 }, (_, i) =>
      ({ op: "addStage", id: `bonus-${i}`, title: `Bonus ${i}` })));
    assert.equal(extended.stages.length, 81);
    const after = extended.stages.slice(1).map(stage => stage.id);
    const final = edit(extended, [{ op: "addStage", id: "final", title: "Finish", after }]);
    assert.deepEqual(projectPlanStagePrerequisites(final, "final"), [PLANNING_STAGE_ID, ...after]);
    rejects(() => edit(final, [{ op: "updateStage", stageId: "final", after: [...after, after[0]] }]), "PLAN_STAGE_AFTER_INVALID");
  });

  await assertContractCase("ADR-359: phases after Phase 0 alone run side by side, each with its own rounds, You tasks and review; a phase after both starts when both are done", () => {
    const parallel = edit(undefined, plans.parallelPlanOps());
    assert.deepEqual(parallel.stages.map(({ id, after }) => [id, after]), [["phase-0", undefined], ["art", []], ["backend", []], ["release", ["art", "backend"]]]);
    assert.deepEqual(projectPlanStagePrerequisites(parallel, "art"), ["phase-0"]);
    assert.deepEqual(projectPlanStagePrerequisites(parallel, "release"), ["phase-0", "art", "backend"]);
    assert.deepEqual(projectPlanStagePrerequisites(parallel, "phase-0"), []);
    assert.deepEqual([projectPlanActiveStageIds(parallel), statuses(parallel)], [["phase-0"], ["active", "next", "next", "later"]]);
    // Approving Phase 0 starts both phases that wait for it alone, each counting rounds from then.
    const accepted = approve(parallel, "phase-0", "approval-0", 2);
    assert.deepEqual(projectPlanActiveStageIds(accepted), ["art", "backend"]);
    assert.equal(accepted.activeStageId, "art", "the first active phase, for readers of one");
    assert.deepEqual(statuses(accepted), ["done", "active", "active", "next"]);
    assert.deepEqual(["art", "backend", "release"].map(id => projectPlanRoundsSince(accepted, id)), [at(3), at(3), undefined]);
    assertProjectPlanStageAcceptsWork(accepted, "art", 0);
    assertProjectPlanStageAcceptsWork(accepted, "backend", 2);
    rejects(() => assertProjectPlanStageAcceptsWork(accepted, "release", 0), "PLAN_STAGE_NOT_ACTIVE");
    assert.deepEqual(projectPlanOpenYouTasks(accepted, []).map(({ id }) => id), ["pick-store"], "each active phase asks its own You tasks");
    // Both can wait for review at once, each with its own approval; only a phase already in review is refused.
    const submit = (state, stageId, approvalId, minute) => submitProjectPlanStage(state, {
      ...plans.stageSubmission({ stageId, criteria: [] }), approvalId, actor: agent, at: at(minute) }).state;
    const artReview = submit(accepted, "art", "approval-art", 5);
    rejects(() => submit(artReview, "art", "approval-art-again", 6), "PLAN_STAGE_IN_REVIEW");
    rejects(() => assertProjectPlanStageAcceptsWork(artReview, "art", 0), "PLAN_STAGE_IN_REVIEW");
    assertProjectPlanStageAcceptsWork(artReview, "backend", 0);
    const both = submit(artReview, "backend", "approval-backend", 6);
    assert.deepEqual(projectPlanReviews(both).map(({ stageId, approvalId }) => [stageId, approvalId]), [["art", "approval-art"], ["backend", "approval-backend"]]);
    assert.equal(both.review.stageId, "art", "review mirrors the first, for readers of one");
    assert.deepEqual(statuses(both), ["done", "inReview", "inReview", "next"]);
    assert.deepEqual(projectPlanOpenYouTasks(both, []), [], "a phase in review asks no You tasks");
    rejects(() => decideProjectPlanStage(both, { stageId: "art", approvalId: "approval-backend", decision: "approve", actor: human, at: at(7) }), "PLAN_REVIEW_NOT_PENDING");
    // Another round of one phase restarts only its own rounds.
    const returned = decideProjectPlanStage(both, { stageId: "backend", approvalId: "approval-backend", decision: "anotherRound",
      feedback: "Saves lose the score.", actor: human, at: at(7) }).state;
    assert.deepEqual(projectPlanReviews(returned).map(({ stageId }) => stageId), ["art"]);
    assert.deepEqual(["art", "backend"].map(id => projectPlanRoundsSince(returned, id)), [at(3), at(7)]);
    // ADR-337: each waiting review has its own clock, and a You task opens when its own phase started or was sent back.
    assert.deepEqual(projectHumanWaits({ plan: both, items: [], questions: [] }).map(({ kind, id, since }) => [kind, id, since]),
      [["review", "approval-art", at(5)], ["review", "approval-backend", at(6)]]);
    assert.deepEqual(projectHumanWaits({ plan: returned, items: [], questions: [] }).map(({ kind, id, since }) => [kind, id, since]),
      [["review", "approval-art", at(5)], ["task", "pick-store", at(7)]]);
    // Approving Art leaves Backend running and Release waiting for Backend.
    const artDone = decideProjectPlanStage(returned, { stageId: "art", approvalId: "approval-art", decision: "approve", actor: human, at: at(8) }).state;
    assert.deepEqual([projectPlanActiveStageIds(artDone), statuses(artDone)], [["backend"], ["done", "done", "active", "next"]]);
    assert.deepEqual([artDone.review, artDone.reviews, projectPlanRoundsSince(artDone, "backend")], [undefined, undefined, at(7)]);
    assert.equal(artDone.decisions.at(-1).text, "Approved Phase 1: Art.");
    // Release starts when its last prerequisite is done.
    const released = approve(artDone, "backend", "approval-backend-2", 9);
    assert.deepEqual([projectPlanActiveStageIds(released), projectPlanRoundsSince(released, "release")], [["release"], at(10)]);
    // An agent-gated phase completes on submission and starts what waited for it, as a human approval does.
    const gated = edit(accepted, [{ op: "setGate", stageId: "backend", gate: "agent" }], human, 4);
    const doneByAgent = submitProjectPlanStage(gated, { ...plans.stageSubmission({ stageId: "backend", criteria: [] }), actor: agent, at: at(5) });
    assert.deepEqual([doneByAgent.action, projectPlanActiveStageIds(doneByAgent.state)], ["stageCompleted", ["art"]]);
    // A plan started at a later phase runs whatever that start makes ready.
    const midway = edit(parallel, [{ op: "startAt", stageId: "backend" }], human, 2);
    assert.deepEqual([projectPlanActiveStageIds(midway), statuses(midway)], [["backend"], ["done", "done", "active", "next"]]);
  });

  await assertContractCase("ADR-359: a phase names earlier phases only, and no edit stops a phase that is running", () => {
    const parallel = edit(undefined, plans.parallelPlanOps());
    for (const after of [["release"], ["art"], ["nowhere"], ["phase-0", "phase-0"]]) {
      rejects(() => edit(parallel, [{ op: "updateStage", stageId: "art", after }]), "PLAN_STAGE_AFTER_INVALID");
    }
    rejects(() => edit(parallel, [{ op: "updateStage", stageId: "phase-0", after: [] }]), "PLAN_STAGE_AFTER_INVALID");
    rejects(() => parseProjectPlanEditOps([{ op: "addStage", id: "docs", title: "Docs", after: "art" }]), "PLAN_STAGE_AFTER_INVALID");
    rejects(() => edit(parallel, [{ op: "moveStage", stageId: "release", before: "backend" }]), "PLAN_STAGE_AFTER_INVALID",
      "a phase cannot move before a phase it comes after");
    // Removing a phase drops it from the phases that came after it.
    assert.deepEqual(edit(parallel, [{ op: "removeStage", stageId: "art" }]).stages.at(-1).after, ["backend"]);
    // The Agent is told the human's new order.
    const changed = editProjectPlan(parallel, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "updateStage", stageId: "release", after: ["art"] }]), actor: human, at: at(2) });
    assert.equal(changed.change, "Changed Phase 3: Release: now after Phase 1: Art.");
    assert.equal(editProjectPlan(parallel, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "addStage", id: "docs", title: "Docs", after: [] }]), actor: human, at: at(2) }).change,
      "Added Phase 4: Docs, after Phase 0 alone.");
    // Once the plan is accepted, a running phase keeps running: it cannot wait for an unfinished phase, move or go.
    const accepted = approve(parallel, "phase-0", "approval-0", 2);
    rejects(() => edit(accepted, [{ op: "updateStage", stageId: "backend", after: ["art"] }], human, 5), "PLAN_STAGE_ACTIVE");
    rejects(() => edit(accepted, [{ op: "removeStage", stageId: "art" }], human, 5), "PLAN_STAGE_ACTIVE");
    rejects(() => edit(accepted, [{ op: "moveStage", stageId: "backend" }], human, 5), "PLAN_STAGE_ACTIVE");
    rejects(() => edit(accepted, [{ op: "updateStage", stageId: "release", after: ["art"] }]), "PLAN_CHANGE_NEEDS_PROPOSAL",
      "after acceptance the Agent proposes a new order");
    // A phase the human adds after Phase 0 alone starts at once; the running phases keep their rounds.
    const docs = edit(accepted, [{ op: "addStage", id: "docs", title: "Docs", after: [] }], human, 6);
    assert.deepEqual(projectPlanActiveStageIds(docs), ["art", "backend", "docs"]);
    assert.deepEqual(["docs", "art"].map(id => projectPlanRoundsSince(docs, id)), [at(6), at(3)]);
    // Freeing a waiting phase starts it: Release no longer waits once nothing unfinished is named.
    const releaseNow = edit(accepted, [{ op: "updateStage", stageId: "release", after: [] }], human, 7);
    assert.deepEqual([projectPlanActiveStageIds(releaseNow), projectPlanRoundsSince(releaseNow, "release")], [["art", "backend", "release"], at(7)]);
    // In a serial plan a new phase cannot go right before the phase that is running after the one before it.
    rejects(() => edit(acceptedPlan(), [{ op: "addStage", id: "extra", title: "Extra", before: "mechanics" }], human, 5), "PLAN_STAGE_POSITION_INVALID");
  });

  await assertContractCase("ADR-359: a plan stored with one active phase and one review reads and changes as before", () => {
    // Stored before ADR-359: no phase carries its own rounds and the review is the plan's only one.
    const stored = acceptedPlan();
    const { reviews: _reviews, ...plain } = stored;
    const legacy = { ...plain, stages: plain.stages.map(({ roundsSince: _since, ...stage }) => stage),
      review: { stageId: "mechanics", summary: "Ready.", criteria: [], artifacts: [], submittedAt: at(5), submittedBy: agent.id, approvalId: "approval-old" } };
    assert.equal(projectPlanRoundsSince(legacy, "mechanics"), legacy.roundsSince);
    assert.deepEqual([projectPlanReviews(legacy).map(({ approvalId }) => approvalId), projectPlanStageStatus(legacy, "mechanics")], [["approval-old"], "inReview"]);
    rejects(() => assertProjectPlanStageAcceptsWork(legacy, "mechanics", 0), "PLAN_STAGE_IN_REVIEW");
    const returned = decideProjectPlanStage(legacy, { stageId: "mechanics", approvalId: "approval-old", decision: "anotherRound", feedback: "Again.", actor: human, at: at(9) }).state;
    assert.deepEqual([returned.review, returned.reviews, projectPlanRoundsSince(returned, "mechanics")], [undefined, undefined, at(9)]);
    // Without a pending review, the first change gives the running phase its own start, unchanged.
    const { review: _review, ...quiet } = legacy;
    const edited = edit(quiet, [{ op: "recordDecision", text: "Keep it cozy." }], human, 9);
    assert.equal(edited.stages.find(({ id }) => id === "mechanics").roundsSince, legacy.roundsSince);
  });

  await assertContractCase("PM-135/ADR-311: only the human completes a You task, picking one of its choices, and the answer stays", () => {
    let state = edit(draft(), plans.choiceTaskOps());
    const style = () => state.stages[0].tasks.find(({ id }) => id === "art-style");
    assert.deepEqual(style().choices, ["Cozy pastel", "Dark fantasy", "Retro 8-bit"]);
    // Choices belong to You tasks: two to six distinct options.
    rejects(() => edit(state, [{ op: "addTask", stageId: "phase-0", id: "x", title: "X", owner: "team", choices: ["a", "b"] }]), "PLAN_CHOICES_INVALID");
    for (const choices of [["only"], ["a", "a"], ["a", "b", "c", "d", "e", "f", "g"]]) {
      rejects(() => parseProjectPlanEditOps([{ op: "addTask", stageId: "phase-0", id: "x", title: "X", owner: "you", choices }]), "PLAN_CHOICES_INVALID");
    }
    // Only the human completes it, with one of its choices; a task without choices takes none.
    rejects(() => edit(state, [{ op: "completeTask", taskId: "art-style", choice: "Cozy pastel" }]), "PLAN_HUMAN_DECISION_REQUIRED");
    rejects(() => edit(state, [{ op: "completeTask", taskId: "art-style" }], human), "PLAN_CHOICE_INVALID");
    rejects(() => edit(state, [{ op: "completeTask", taskId: "art-style", choice: "Neon" }], human), "PLAN_CHOICE_INVALID");
    rejects(() => edit(state, [{ op: "completeTask", taskId: "design" }], human), "PLAN_TASK_NOT_YOURS");
    const review = edit(state, [{ op: "addTask", stageId: "phase-0", id: "read-it", title: "Read the design", owner: "you" }]);
    rejects(() => edit(review, [{ op: "completeTask", taskId: "read-it", choice: "Yes" }], human), "PLAN_CHOICE_INVALID");
    const read = editProjectPlan(review, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "completeTask", taskId: "read-it" }]), actor: human, at: at(4) });
    assert.equal(read.change, "Done: “Read the design”.");
    const answered = editProjectPlan(state, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "completeTask", taskId: "art-style",
      choice: "Cozy pastel", note: "Soft outlines" }]), actor: human, at: at(5) });
    state = answered.state;
    assert.deepEqual(style().done, { at: at(5), choice: "Cozy pastel", note: "Soft outlines" });
    assert.equal(answered.change, "Answered “Pick the art style”: Cozy pastel (Soft outlines).");
    // The answer stays: it is not answered again, changed or moved, by either party.
    rejects(() => edit(state, [{ op: "completeTask", taskId: "art-style", choice: "Dark fantasy" }], human), "PLAN_TASK_DONE");
    rejects(() => edit(state, [{ op: "updateTask", taskId: "art-style", title: "Other" }]), "PLAN_TASK_DONE");
    rejects(() => edit(state, [{ op: "moveTask", taskId: "art-style", stageId: "mechanics" }], human), "PLAN_TASK_DONE");
    // Handing an open You task to the team drops its choices.
    const handed = edit(edit(draft(), plans.choiceTaskOps()), [{ op: "updateTask", taskId: "art-style", owner: "team" }]);
    assert.equal(handed.stages[0].tasks.find(({ id }) => id === "art-style").choices, undefined);
  });

  await assertContractCase("UI-171/ADR-312: the human reorders and moves tasks, and every human edit carries a summary for the Agent", () => {
    const state = draft();
    const byHuman = (ops, current = state) => editProjectPlan(current, { ...coordinates, ops: parseProjectPlanEditOps(ops), actor: human, at: at(3) });
    // Within its phase a task keeps its order; listed first, it still comes after the prototypes.
    const reordered = byHuman([{ op: "moveTask", taskId: "pick", stageId: "mechanics", before: "prototypes" }]);
    assert.deepEqual(reordered.state.stages[1].tasks.map(({ id, after }) => [id, after]), [["pick", ["prototypes"]], ["prototypes", []]]);
    assert.equal(reordered.change, "Moved “Play them and pick one” before “Build three greybox prototypes”.");
    const last = byHuman([{ op: "moveTask", taskId: "prototypes", stageId: "mechanics" }], reordered.state);
    assert.deepEqual(last.state.stages[1].tasks.map(({ id }) => id), ["pick", "prototypes"]);
    assert.equal(last.change, "Moved “Build three greybox prototypes” to the end of its phase.");
    // In another phase it starts without an order, placed before a task there when named.
    const moved = byHuman([{ op: "moveTask", taskId: "prototypes", stageId: "features" }]);
    assert.deepEqual(moved.state.stages[1].tasks.map(({ id, after }) => [id, after]), [["pick", []]]);
    assert.deepEqual(moved.state.stages[2].tasks.map(({ id, after }) => [id, after]), [["prototypes", []]]);
    assert.equal(moved.change, "Moved “Build three greybox prototypes” to Phase 2: App features.");
    const before = byHuman([{ op: "moveTask", taskId: "pick", stageId: "features", before: "prototypes" }], moved.state);
    assert.deepEqual(before.state.stages[2].tasks.map(({ id }) => id), ["pick", "prototypes"]);
    rejects(() => edit(state, [{ op: "moveTask", taskId: "pick", stageId: "mechanics", before: "missing" }], human), "PLAN_TASK_POSITION_INVALID");
    rejects(() => edit(state, [{ op: "moveTask", taskId: "pick", stageId: "mechanics", before: "pick" }], human), "PLAN_TASK_POSITION_INVALID");
    // Several changes read as a list, with titles as they were; the Agent's own edits carry no summary.
    const batch = byHuman(plans.boardEditOps());
    assert.equal(batch.change, "Plan changes:\n- Changed “Build three greybox prototypes”: renamed to “Greybox prototypes”; owner: agent.\n"
      + "- Moved “Play them and pick one” before “Build three greybox prototypes”.");
    assert.equal(editProjectPlan(state, { ...coordinates, ops: parseProjectPlanEditOps(plans.boardEditOps()), actor: agent, at: at(3) }).change, undefined);
    const started = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps(plans.gamePlanOps()), actor: human, at: at(1) });
    assert.equal(started.change, "Started a plan with 4 phases and 3 tasks. Goal: A cozy pixel dungeon crawler for short evening sessions.");
    // The event keeps the summary, and replay rebuilds the state without it.
    const payload = projectPlanPayload(batch);
    assert.equal(payload.change, batch.change);
    assert.deepEqual(replayProjectPlan([{ schema: PROJECT_PLAN_EVENT_SCHEMA, payload }]), batch.state);
  });

  await assertContractCase("UI-171/ADR-312: the Outline is the plan in a few lines, and what the human types becomes the fewest edits", () => {
    const state = edit(undefined, plans.gamePlanOps());
    const outline = projectPlanOutline(state);
    assert.equal(outline, ["Goal: A cozy pixel dungeon crawler for short evening sessions.", "Phase 0: Planning", "  One-page game design",
      "Phase 1: Play mechanics", "  Build three greybox prototypes", "  Play them and pick one (you)", "Phase 2: App features",
      "Phase 3: Game implementation", ""].join("\n"));
    assert.equal(projectPlanOutline(undefined), "Goal:\nPhase 0: Planning\n");
    rejects(() => projectPlanOutlineOps(state, outline), "PLAN_OUTLINE_UNCHANGED");
    // Insert a phase with a task, drop a task and retitle one in place.
    const typed = outline.replace("Phase 2: App features\n", "Phase 2: Art direction\n  - Palette and sprites (you)\nPhase 3: App features\n")
      .replace("  Play them and pick one (you)\n", "").replace("Build three greybox prototypes", "Build two greybox prototypes");
    const ops = projectPlanOutlineOps(state, typed);
    assert.deepEqual(ops, [
      { op: "addStage", id: "art-direction", title: "Art direction" },
      { op: "updateTask", taskId: "prototypes", title: "Build two greybox prototypes" },
      { op: "addTask", stageId: "art-direction", id: "palette-and-sprites", title: "Palette and sprites", owner: "you" },
      { op: "removeTask", taskId: "pick" },
      { op: "moveStage", stageId: "art-direction", before: "features" },
    ]);
    const applied = editProjectPlan(state, { ...coordinates, ops, actor: human, at: at(3) });
    assert.equal(projectPlanOutline(applied.state), typed.replace("  - Palette", "  Palette").replace("Phase 3: App features", "Phase 3: App features")
      .replace("Phase 3: Game implementation", "Phase 4: Game implementation"));
    // Reordering phases takes one move, and a new casing is a rename.
    const swapped = outline.replace("Phase 2: App features\nPhase 3: Game implementation\n", "Phase 2: Game implementation\nPhase 3: app features\n");
    assert.deepEqual(projectPlanOutlineOps(state, swapped), [{ op: "updateStage", stageId: "features", title: "app features" },
      { op: "moveStage", stageId: "build", before: "features" }]);
    // A task moved under another phase keeps its identity; reordering within a phase moves only what is out of place.
    const moved = outline.replace("  Build three greybox prototypes\n  Play them and pick one (you)\n", "  Play them and pick one (you)\n")
      .replace("Phase 2: App features\n", "Phase 2: App features\n  Build three greybox prototypes (agent)\n");
    assert.deepEqual(projectPlanOutlineOps(state, moved), [
      { op: "updateTask", taskId: "prototypes", owner: "agent" }, { op: "moveTask", taskId: "prototypes", stageId: "features" }]);
    const reordered = outline.replace("  Build three greybox prototypes\n  Play them and pick one (you)\n",
      "  Play them and pick one (you)\n  Build three greybox prototypes\n");
    assert.deepEqual(projectPlanOutlineOps(state, reordered), [{ op: "moveTask", taskId: "pick", stageId: "mechanics", before: "prototypes" }]);
    // Tasks with the same title in two phases stay in their own phases.
    const twice = edit(state, [{ op: "addTask", stageId: "mechanics", id: "playtest-1", title: "Playtest" },
      { op: "addTask", stageId: "features", id: "playtest-2", title: "Playtest" }]);
    assert.deepEqual(projectPlanOutlineOps(twice, projectPlanOutline(twice).replace("  Play them and pick one (you)\n  Playtest\n", "  Play them and pick one (you)\n")),
      [{ op: "removeTask", taskId: "playtest-1" }]);
    // A plan can start from an outline.
    const start = projectPlanOutlineOps(undefined, "Goal: A tiny puzzle game\nPhase 0: Planning\n  Pick the cast (you)\nPhase 1: Levels\n  Ten levels\n");
    const started = editProjectPlan(undefined, { ...coordinates, ops: start, actor: human, at: at(1) });
    assert.equal(projectPlanOutline(started.state), "Goal: A tiny puzzle game\nPhase 0: Planning\n  Pick the cast (you)\nPhase 1: Levels\n  Ten levels\n");
    assert.equal(started.change, "Started a plan with 2 phases and 2 tasks. Goal: A tiny puzzle game");
    // Malformed outlines and changes the plan does not allow are refused.
    rejects(() => projectPlanOutlineOps(state, "  A task before any phase\n"), "PLAN_OUTLINE_INVALID");
    rejects(() => projectPlanOutlineOps(state, `${outline}Phase 4: ${"A".repeat(33)}\n`), "PLAN_TEXT_TOO_LONG");
    rejects(() => projectPlanOutlineOps(state, "x".repeat(16_001)), "PLAN_OUTLINE_INVALID");
    rejects(() => editProjectPlan(state, { ...coordinates, ops: projectPlanOutlineOps(state, outline.replace("Phase 0: Planning\n  One-page game design\n", "")),
      actor: human, at: at(3) }), "PLAN_STAGE_ACTIVE");
  });

  await assertContractCase("PM-135/REQ-104: after acceptance the Agent plans tasks directly, proposes structure, and done phases keep their content", () => {
    const state = acceptedPlan();
    rejects(() => edit(state, [{ op: "addStage", id: "polish", title: "Polish" }]), "PLAN_CHANGE_NEEDS_PROPOSAL");
    rejects(() => edit(state, [{ op: "setGoal", goal: "Something else" }]), "PLAN_CHANGE_NEEDS_PROPOSAL");
    rejects(() => edit(state, [{ op: "updateTask", taskId: "ash-sheet", title: "Ash" }]), "PLAN_STAGE_DONE");
    rejects(() => edit(state, [{ op: "updateStage", stageId: PLANNING_STAGE_ID, goal: "Again" }], human), "PLAN_STAGE_DONE");
    rejects(() => edit(state, [{ op: "updateStage", stageId: PLANNING_STAGE_ID, doneWhen: ["Again"] }], human), "PLAN_STAGE_DONE");
    // A phase's name is the human's to choose, even once the phase is done; its approval and artifacts stay.
    const renamed = editProjectPlan(state, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "updateStage", stageId: PLANNING_STAGE_ID, title: "Cast and style" },
      { op: "updateStage", stageId: "mechanics", title: "Find the fun" }]), actor: human, at: at(5) });
    assert.deepEqual(renamed.state.stages.slice(0, 2).map(({ title }) => title), ["Cast and style", "Find the fun"]);
    assert.deepEqual(renamed.state.stages[0].completion, state.stages[0].completion);
    assert.equal(renamed.change, "Plan changes:\n- Renamed Phase 0: Planning to “Cast and style”.\n- Renamed Phase 1: Play mechanics to “Find the fun”.");
    rejects(() => edit(state, [{ op: "moveTask", taskId: "prototypes", stageId: PLANNING_STAGE_ID }]), "PLAN_STAGE_DONE");
    const planned = edit(state, [{ op: "addTask", stageId: "mechanics", id: "tuning", title: "Tuning table", after: ["prototypes"] },
      { op: "recordDecision", text: "Greybox before art." }], agent, 5);
    assert.deepEqual(planned.stages[1].tasks.map(({ id }) => id), ["prototypes", "pick", "tuning"]);
    assert.deepEqual(planned.decisions.at(-1), { at: at(5), by: "agent", text: "Greybox before art." });
  });

  await assertContractCase("PM-135: another round returns the phase with your feedback and restarts its round count", () => {
    const state = acceptedPlan();
    const review = submitProjectPlanStage(state, { ...plans.stageSubmission({ stageId: "mechanics" }), approvalId: "approval-1", actor: agent, at: at(6) }).state;
    rejects(() => decideProjectPlanStage(review, { stageId: "mechanics", approvalId: "approval-1", decision: "anotherRound", actor: human, at: at(7) }), "PLAN_EDIT_INVALID");
    const returned = decideProjectPlanStage(review, { stageId: "mechanics", approvalId: "approval-1", decision: "anotherRound",
      feedback: "The jump feels floaty.\nTry a shorter arc.", actor: human, at: at(7) });
    assert.equal(returned.action, "stageReturned");
    assert.equal(returned.state.review, undefined);
    assert.equal(returned.state.activeStageId, "mechanics");
    assert.equal(returned.state.roundsSince, at(7));
    assert.equal(returned.state.decisions.at(-1).text, "Another round of Phase 1: Play mechanics: The jump feels floaty. Try a shorter arc.");
    const again = submitProjectPlanStage(returned.state, { ...plans.stageSubmission({ stageId: "mechanics" }), approvalId: "approval-2", actor: agent, at: at(8) }).state;
    const next = decideProjectPlanStage(again, { stageId: "mechanics", approvalId: "approval-2", decision: "approve", actor: human, at: at(9) }).state;
    assert.equal(next.activeStageId, "features");
    assert.equal(next.acceptedAt, at(4));
  });

  await assertContractCase("PM-104/PM-135: proposals change an accepted plan only when the human accepts them", () => {
    rejects(() => proposeProjectPlanChange(draft(), { proposalId: "p-1", summary: "Add polish", ops: [{ op: "addStage", id: "polish", title: "Polish" }], actor: agent, at: at(5) }), "PLAN_NOT_ACCEPTED");
    const state = acceptedPlan();
    rejects(() => proposeProjectPlanChange(state, { proposalId: "p-1", summary: "Bad", ops: [{ op: "removeStage", stageId: PLANNING_STAGE_ID }], actor: agent, at: at(5) }), "PLAN_STAGE_DONE");
    const proposed = proposeProjectPlanChange(state, { proposalId: "p-1", summary: "Add a polish phase the Agent may finish",
      ops: parseProjectPlanEditOps([{ op: "addStage", id: "polish", title: "Polish" }, { op: "setGate", stageId: "polish", gate: "agent" }]), actor: agent, at: at(5) });
    assert.equal(proposed.action, "changeProposed");
    assert.equal(proposed.state.stages.length, 4);
    assert.equal(proposed.state.proposal.basedOnVersion, state.version);
    rejects(() => proposeProjectPlanChange(proposed.state, { proposalId: "p-2", summary: "More", ops: [{ op: "recordDecision", text: "x" }], actor: agent, at: at(6) }), "PLAN_PROPOSAL_PENDING");
    rejects(() => decideProjectPlanProposal(proposed.state, { proposalId: "p-1", decision: "accept", actor: agent, at: at(6) }), "PLAN_HUMAN_DECISION_REQUIRED");
    rejects(() => decideProjectPlanProposal(proposed.state, { proposalId: "p-9", decision: "accept", actor: human, at: at(6) }), "PLAN_PROPOSAL_NOT_FOUND");
    const declined = decideProjectPlanProposal(proposed.state, { proposalId: "p-1", decision: "decline", reason: "Not yet", actor: human, at: at(6) });
    assert.equal(declined.state.proposal, undefined);
    assert.equal(declined.state.stages.length, 4);
    assert.equal(declined.state.decisions.at(-1).text, 'Declined the change "Add a polish phase the Agent may finish": Not yet');
    const accepted = decideProjectPlanProposal(proposed.state, { proposalId: "p-1", decision: "accept", actor: human, at: at(6) });
    assert.equal(accepted.action, "proposalAccepted");
    assert.equal(accepted.state.stages.at(-1).gate, "agent");
    assert.equal(accepted.state.proposal, undefined);
  });

  await assertContractCase("P10DEFAULT-01/ADR-337: after the human's wait, a phase is approved, a change accepted and a You task closed by default", () => {
    const review = submitProjectPlanStage(draft(), { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(2) }).state;
    // Only an approval goes ahead by default, for a whole number of minutes.
    rejects(() => decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "anotherRound", feedback: "x",
      byDefault: { minutes: 10 }, actor: human, at: at(12) }), "PLAN_EDIT_INVALID");
    rejects(() => decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve",
      byDefault: { minutes: 0 }, actor: human, at: at(12) }), "PLAN_EDIT_INVALID");
    const approved = decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve",
      byDefault: { minutes: 10 }, actor: human, at: at(12) }).state;
    assert.equal(approved.acceptedAt, at(12));
    assert.equal(approved.stages[0].completion.byDefault, true);
    assert.deepEqual(approved.decisions.at(-1), { at: at(12), by: "human", byDefault: true,
      text: "No answer in 10 minutes, so Phase 0 was approved by default: the plan is accepted." });
    const proposed = proposeProjectPlanChange(approved, { proposalId: "p-1", summary: "Add a polish phase",
      ops: parseProjectPlanEditOps([{ op: "addStage", id: "polish", title: "Polish" }]), actor: agent, at: at(13) }).state;
    rejects(() => decideProjectPlanProposal(proposed, { proposalId: "p-1", decision: "decline", byDefault: { minutes: 1 }, actor: human, at: at(14) }), "PLAN_EDIT_INVALID");
    const accepted = decideProjectPlanProposal(proposed, { proposalId: "p-1", decision: "accept", byDefault: { minutes: 1 }, actor: human, at: at(14) }).state;
    assert.equal(accepted.stages.at(-1).id, "polish");
    assert.deepEqual(accepted.decisions.at(-1), { at: at(14), by: "human", byDefault: true,
      text: "No answer in 1 minute, so the change was accepted by default: Add a polish phase" });
    const withTask = edit(accepted, [{ op: "addTask", stageId: "mechanics", id: "try-it", title: "Try the build", owner: "you",
      choices: ["Keep", "Redo"] }], agent, 15);
    // Input never sets `byDefault`; the service builds that edit itself, and a choice is not picked for the human.
    rejects(() => parseProjectPlanEditOps([{ op: "completeTask", taskId: "try-it", byDefault: { minutes: 10 } }]), "PLAN_EDIT_INVALID");
    const closed = editProjectPlan(withTask, { ...coordinates, ops: [{ op: "completeTask", taskId: "try-it", byDefault: { minutes: 10 } }], actor: human, at: at(25) });
    assert.deepEqual(closed.state.stages[1].tasks.find(({ id }) => id === "try-it").done, { at: at(25), byDefault: true });
    assert.equal(closed.change, "No answer in 10 minutes on “Try the build”, so it was closed by default. Continue on your own judgement.");
    rejects(() => editProjectPlan(closed.state, { ...coordinates, ops: [{ op: "completeTask", taskId: "try-it", byDefault: { minutes: 10 } }], actor: human, at: at(26) }), "PLAN_TASK_DONE");
  });

  await assertContractCase("P10DEFAULT-01/ADR-337: each request's clock starts when it reaches the human, and its default is due after the wait", () => {
    const review = submitProjectPlanStage(draft(), { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(2) }).state;
    const question = { questionId: `question:${"a".repeat(32)}`, askedAt: at(3) };
    const takeover = { id: "task:stalled", key: "T-9", state: "IN_PROGRESS", takeover: { profileId: "coder", reason: "Stalled." },
      overlay: { kind: "waiting", reason: "Stalled.", startedAt: at(5), elapsed: { minutes: 0, asOf: at(5) } } };
    // A phase in review shows no You tasks; the review, the question and the takeover wait.
    assert.deepEqual(projectHumanWaits({ plan: review, items: [takeover], questions: [question] }).map(({ kind, id, since }) => [kind, id, since]),
      [["review", "approval-0", at(2)], ["question", question.questionId, at(3)], ["takeover", "task:stalled", at(5)]]);
    const accepted = decideProjectPlanStage(review, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve", actor: human, at: at(4) }).state;
    const planned = edit(accepted, [{ op: "addTask", stageId: "mechanics", id: "build-it", title: "Build it" },
      { op: "addTask", stageId: "mechanics", id: "try-it", title: "Try it", owner: "you", after: ["build-it"] }], agent, 6);
    const filed = { id: "task:build", key: "T-1", state: "CLOSED", latestResolution: { code: "COMPLETED" },
      request: { stageId: "mechanics", planTaskId: "build-it", filedAt: at(6) } };
    // A You task opens when the tasks it comes after are done: here when its Task closed.
    const waits = projectHumanWaits({ plan: planned, items: [filed], questions: [], stateSince: new Map([["task:build", at(20)]]) });
    const tryIt = waits.find(({ id }) => id === "try-it");
    assert.equal(tryIt.since, at(20));
    // Mechanics' own You tasks that wait on nothing open when the phase started.
    assert.equal(waits.find(({ id }) => id !== "try-it" && id !== "build-it")?.since ?? at(4), at(4));
    const deadlines = humanWaitDeadlines([tryIt], 10);
    assert.equal(deadlines[0].decidesAt, at(30));
    assert.deepEqual(dueHumanWaits(deadlines, at(29)), []);
    assert.deepEqual(dueHumanWaits(deadlines, at(30)).map(({ id }) => id), ["try-it"]);
    // P10RELIABILITY-01: the wait counts from when the project became active, if that came later.
    assert.equal(humanWaitDeadlines([tryIt], 10, at(45))[0].decidesAt, at(55));
    assert.equal(humanWaitDeadlines([tryIt], 10, at(5))[0].decidesAt, at(30), "an earlier activation changes nothing");
    // A request without a valid time is left out rather than decided at once.
    assert.deepEqual(projectHumanWaits({ items: [], questions: [{ questionId: question.questionId, askedAt: "" }] }), []);
  });

  await assertContractCase("PM-135: an agent gate lets the Agent finish that phase; finishing every phase leaves none active", () => {
    let state = acceptedPlan();
    state = edit(state, [{ op: "removeStage", stageId: "build" }, { op: "setGate", stageId: "features", gate: "agent" }], human, 5);
    const review = submitProjectPlanStage(state, { ...plans.stageSubmission({ stageId: "mechanics" }), approvalId: "approval-1", actor: agent, at: at(6) }).state;
    state = decideProjectPlanStage(review, { stageId: "mechanics", approvalId: "approval-1", decision: "approve", actor: human, at: at(7) }).state;
    const completed = submitProjectPlanStage(state, { ...plans.stageSubmission({ stageId: "features" }), actor: agent, at: at(8) });
    assert.equal(completed.action, "stageCompleted");
    assert.equal(completed.state.activeStageId, undefined);
    assert.equal(completed.state.stages.at(-1).completion.by, "agent");
    const extended = edit(completed.state, [{ op: "addStage", id: "polish", title: "Polish" }], human, 9);
    assert.equal(extended.activeStageId, "polish");
    assert.equal(extended.roundsSince, at(9));
  });

  await assertContractCase("PM-135/PM-125: each built-in playbook fits the plan's limits and only plans work", () => {
    const catalog = projectPlaybookCatalog();
    assert.deepEqual(catalog.map(({ id, title }) => [id, title]), [["game", "Game"], ["app", "App"], ["research-report", "Research report"],
      ["existing-code", "Existing code"]]);
    for (const playbook of PROJECT_PLAYBOOKS) {
      // The copied edits pass the same bounds as the Agent's own: ids, titles and done-when lines.
      const ops = projectPlaybookOps(playbook);
      assert.deepEqual(parseProjectPlanEditOps(JSON.parse(JSON.stringify(ops))), ops, playbook.id);
      const created = editProjectPlan(undefined, { ...coordinates, ops: [{ op: "applyPlaybook", playbookId: playbook.id }], actor: agent, at: at(1) });
      const state = created.state;
      assert.deepEqual(state.stages.map(({ title }) => title), catalog.find(({ id }) => id === playbook.id).phases);
      assert.equal(state.stages[0].id, PLANNING_STAGE_ID);
      assert.equal(state.stages[0].title, "Planning");
      assert.equal(state.activeStageId, PLANNING_STAGE_ID);
      assert.equal(state.goal, "");
      assert.ok(state.stages.every(stage => stage.gate === "human" && stage.roundLimit === 3 && stage.tasks.length > 0 && stage.doneWhen.length > 0));
      // A playbook names who owns each task, never a profile or a model, and nothing in it is done or filed.
      const tasks = state.stages.flatMap(stage => stage.tasks);
      assert.ok(tasks.every(task => ["you", "agent", "team"].includes(task.owner) && task.done === undefined && task.choices === undefined), playbook.id);
      assert.ok(tasks.some(task => task.owner === "you"), playbook.id);
      assert.equal(created.change, undefined);
    }
  });

  await assertContractCase("ADR-355/PM-135: the Existing code playbook maps the code before anything changes, and the human's start says so", () => {
    const goal = "Map this code as it is into architecture and flow diagrams, then plan its first change.";
    const started = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "existing-code" },
      { op: "setGoal", goal }]), actor: human, at: at(1) });
    assert.equal(started.change, `Started a plan from the Existing code playbook with 3 phases and 12 tasks. Goal: ${goal}`);
    assert.deepEqual(started.state.stages.map(({ title }) => title), ["Planning", "First change", "Next steps"]);
    // Phase 0 surveys in place, the Agent draws the map, and the human chooses the first change once the map and risks exist.
    const planning = started.state.stages[0].tasks;
    assert.deepEqual(planning.map(({ id, owner }) => [id, owner]), [["code-survey", "team"], ["build-and-test-health", "team"],
      ["architecture-diagram", "agent"], ["key-flows", "agent"], ["risks-and-gaps", "team"], ["choose-first-change", "you"]]);
    assert.match(planning.find(({ id }) => id === "architecture-diagram").doneWhen, /diagram tools/u);
    assert.deepEqual(planning.find(({ id }) => id === "choose-first-change").after, ["architecture-diagram", "risks-and-gaps"]);
    // Nothing is changed in Phase 0: building waits for the human's choice in the next phase.
    assert.deepEqual(started.state.stages[1].tasks.map(({ id }) => id), ["change-plan", "build-change", "try-change"]);
  });

  await assertContractCase("P10FLOW-01/ADR-405: the Game, App and Research report playbooks plan from the mind map and the designs", () => {
    const byId = id => PROJECT_PLAYBOOKS.find(playbook => playbook.id === id);
    const taskIds = playbook => playbook.phases.flatMap(phase => phase.tasks.map(({ id }) => id));
    // App: the designs are the clickable screens, so its separate prototype phase and its brief, flows and sketches are gone.
    const app = byId("app");
    assert.deepEqual(app.phases.map(({ id }) => id), ["phase-0", "core-build", "release"]);
    assert.deepEqual(app.phases[0].tasks.map(({ id, owner, after }) => [id, owner, after]), [["screens-to-build", "agent", undefined],
      ["technical-approach", "agent", undefined], ["first-release", "you", ["screens-to-build"]]]);
    for (const retired of ["product-brief", "core-flows", "screen-sketches", "clickable-prototype", "design-basics", "try-prototype", "flows-end-to-end"]) {
      assert.equal(taskIds(app).includes(retired), false, retired);
    }
    assert.match(app.phases[0].goal, /from the mind map and the designs/u);
    assert.match(app.phases[1].doneWhen[0], /^Each designed screen works end to end in Preview\.$/u);
    const builtScreens = app.phases[1].tasks.find(({ id }) => id === "designed-screens");
    assert.match(builtScreens.doneWhen, /built from its design/u);
    assert.match(builtScreens.doneWhen, /Builder tests main flow in Preview/u);
    // Game: the style is chosen in the designs, the one-page design comes from the mind map, and menus and the HUD are screens of the design.
    const game = byId("game");
    assert.deepEqual(game.phases[0].tasks.map(({ id }) => id), ["game-design", "character-sheets", "risky-assumptions"]);
    for (const retired of ["style-samples", "pick-style", "screens-and-flows"]) assert.equal(taskIds(game).includes(retired), false, retired);
    assert.match(game.phases[0].tasks[0].doneWhen, /from the mind map$/u);
    assert.match(game.phases.find(({ id }) => id === "app-features").tasks.find(({ id }) => id === "feature-screens").doneWhen, /screens of the game's design/u);
    // Research report: no screens, so it plans from the question's mind map alone.
    const research = byId("research-report");
    assert.match(research.phases[0].goal, /^Agree the question from its mind map/u);
    assert.doesNotMatch(JSON.stringify(research), /design/iu);
    // Existing code keeps its own start, mapping the code first (ADR-355).
    assert.deepEqual(byId("existing-code").phases.map(({ id }) => id), ["phase-0", "first-change", "next-steps"]);
  });

  await assertContractCase("PM-135: a playbook starts a plan, adapted in the same batch or later, and the human's start names it", () => {
    const started = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "game" },
      { op: "setGoal", goal: "A cozy farming game" }]), actor: human, at: at(1) });
    assert.equal(started.action, "created");
    assert.equal(started.change, "Started a plan from the Game playbook with 5 phases and 20 tasks. Goal: A cozy farming game");
    assert.deepEqual(started.state.stages[1].tasks.find(({ id }) => id === "pick-prototype"),
      { id: "pick-prototype", title: "Play them and pick one", owner: "you", doneWhen: "Play each prototype in Preview and pick the direction", after: ["greybox-prototypes"],
        yoursSince: at(1) });
    const adapted = edit(undefined, [{ op: "applyPlaybook", playbookId: "game" }, { op: "removeStage", stageId: "polish" },
      { op: "updateStage", stageId: "app-features", title: "Features" }, { op: "removeTask", taskId: "character-sheets" }]);
    assert.deepEqual(adapted.stages.map(({ title }) => title), ["Planning", "Play mechanics", "Features", "Game implementation"]);
    assert.equal(adapted.stages[0].tasks.some(({ id }) => id === "character-sheets"), false);
    // A plan that holds only an untouched Phase 0 may still start from one.
    const bare = edit(undefined, [{ op: "setGoal", goal: "Should we move to a four-day week?" }], human);
    const applied = editProjectPlan(bare, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "research-report" }]),
      actor: human, at: at(2) });
    assert.equal(applied.action, "edited");
    assert.equal(applied.change, "Started the plan from the Research report playbook: Planning, Gather evidence, Findings, Write the report.");
    assert.equal(applied.state.goal, "Should we move to a four-day week?");
    rejects(() => parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "novel" }]), "PLAN_PLAYBOOK_NOT_FOUND");
    rejects(() => edit(undefined, [{ op: "applyPlaybook", playbookId: "novel" }]), "PLAN_PLAYBOOK_NOT_FOUND");
    // Never over a plan with tasks or later phases, twice, or after the plan is accepted, even as a proposal.
    rejects(() => edit(draft(), [{ op: "applyPlaybook", playbookId: "game" }], human), "PLAN_NOT_EMPTY");
    rejects(() => edit(applied.state, [{ op: "applyPlaybook", playbookId: "app" }], human), "PLAN_NOT_EMPTY");
    rejects(() => edit(undefined, [{ op: "applyPlaybook", playbookId: "app" }, { op: "applyPlaybook", playbookId: "app" }]), "PLAN_NOT_EMPTY");
    const accepted = acceptedPlan();
    rejects(() => edit(accepted, [{ op: "applyPlaybook", playbookId: "app" }]), "PLAN_NOT_EMPTY");
    rejects(() => proposeProjectPlanChange(accepted, { proposalId: "p-9", summary: "Use the App playbook", ops: [{ op: "applyPlaybook", playbookId: "app" }],
      actor: agent, at: at(9) }), "PLAN_NOT_EMPTY");
  });

  await assertContractCase("PM-135/PM-104: a project already underway starts its plan at a later phase; only the human does it, before acceptance", () => {
    // From a playbook in one batch: Phases 0 and 1 count as done, and Phase 2 is active and accepted.
    const started = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "game" },
      { op: "startAt", stageId: "app-features" }]), actor: human, at: at(1) });
    const state = started.state;
    assert.equal(state.activeStageId, "app-features");
    assert.equal(state.acceptedAt, at(1));
    assert.equal(state.roundsSince, at(1));
    assert.deepEqual(state.stages.slice(0, 2).map(({ completion, tasks }) => [completion.by, completion.summary, completion.artifacts, tasks.length]),
      [["human", "Done before the plan started.", [], 0], ["human", "Done before the plan started.", [], 0]]);
    assert.deepEqual(state.stages.map(({ id }) => projectPlanStageStatus(state, id)), ["done", "done", "active", "next", "later"]);
    assert.equal(started.change, "Started a plan from the Game playbook with 5 phases and 14 tasks. It starts at Phase 2: App features; the phases before it count as done.");
    assert.match(state.decisions.at(-1).text, /^Started the plan at Phase 2: App features; /u);
    // A drafted plan in Phase 0: the human starts it at Phase 1, and Phase 0 keeps only the task they answered.
    const drafted = edit(undefined, [...plans.gamePlanOps(), ...plans.choiceTaskOps()]);
    const answered = edit(drafted, [{ op: "completeTask", taskId: "art-style", choice: "Retro 8-bit" }], human, 2);
    const moved = editProjectPlan(answered, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "startAt", stageId: "mechanics" }]), actor: human, at: at(3) });
    assert.equal(moved.change, "Started the plan at Phase 1: Play mechanics; the phases before it count as done.");
    assert.deepEqual(moved.state.stages[0].tasks.map(({ id, after }) => [id, after]), [["art-style", []]]);
    assert.deepEqual([moved.state.activeStageId, moved.state.acceptedAt], ["mechanics", at(3)]);
    // Afterwards the Agent works under the accepted plan's rules.
    rejects(() => edit(moved.state, [{ op: "addStage", id: "polish", title: "Polish" }]), "PLAN_CHANGE_NEEDS_PROPOSAL");
    rejects(() => edit(drafted, [{ op: "startAt", stageId: "mechanics" }]), "PLAN_HUMAN_DECISION_REQUIRED");
    rejects(() => edit(drafted, [{ op: "startAt", stageId: "phase-0" }], human), "PLAN_STAGE_POSITION_INVALID");
    rejects(() => edit(drafted, [{ op: "startAt", stageId: "missing" }], human), "PLAN_STAGE_NOT_FOUND");
    rejects(() => edit(moved.state, [{ op: "startAt", stageId: "features" }], human), "PLAN_ALREADY_ACCEPTED");
    rejects(() => edit(acceptedPlan(), [{ op: "startAt", stageId: "features" }], human), "PLAN_ALREADY_ACCEPTED");
    const review = submitProjectPlanStage(drafted, { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(4) }).state;
    rejects(() => edit(review, [{ op: "startAt", stageId: "mechanics" }], human), "PLAN_STAGE_IN_REVIEW");
    rejects(() => parseProjectPlanEditOps([{ op: "startAt" }]), "PLAN_ID_INVALID");
  });

  await assertContractCase("PM-135: a draft switches to another playbook, and the plan says whether it changed since", () => {
    // Started from a playbook: it is the plan's origin, unchanged until a later edit.
    const started = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "game" }]), actor: human, at: at(1) });
    assert.deepEqual(started.state.playbook, { id: "game", version: 1 });
    const renamed = editProjectPlan(started.state, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "updateStage", stageId: "phase-0", title: "Cast" },
      { op: "addTask", stageId: "play-mechanics", id: "juice", title: "Screen shake" }]), actor: human, at: at(2) });
    assert.deepEqual([renamed.state.version, renamed.state.playbook], [2, { id: "game", version: 1 }]);
    // Switching replaces the phases and tasks with the new playbook's, from an empty Phase 0, and records it.
    const switched = editProjectPlan(renamed.state, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "switchPlaybook", playbookId: "app" }]),
      actor: human, at: at(3) });
    const app = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: "app" }]), actor: human, at: at(3) }).state;
    // ADR-359: Phase 0 keeps running through the switch, so its rounds keep their start.
    const withoutRounds = (stages) => stages.map(({ roundsSince: _since, ...stage }) => stage);
    assert.deepEqual(withoutRounds(switched.state.stages), withoutRounds(app.stages));
    assert.equal(switched.state.stages[0].roundsSince, at(1));
    assert.deepEqual([switched.state.playbook, switched.state.activeStageId, switched.state.acceptedAt], [{ id: "app", version: 3 }, "phase-0", undefined]);
    assert.equal(switched.state.decisions.at(-1).text, "Switched the plan to the App playbook.");
    assert.equal(switched.change, `Switched the plan from the Game playbook to the App playbook: ${app.stages.map(({ title }) => title).join(", ")}.`);
    // The Agent may switch a draft too, and a switch can start in the middle in the same batch.
    const agentSwitch = edit(switched.state, [{ op: "switchPlaybook", playbookId: "research-report" }]);
    assert.equal(agentSwitch.playbook.id, "research-report");
    const midway = edit(switched.state, [{ op: "switchPlaybook", playbookId: "game" }, { op: "startAt", stageId: "app-features" }], human);
    assert.deepEqual([midway.playbook.id, midway.activeStageId, midway.acceptedAt !== undefined], ["game", "app-features", true]);
    // A plan drafted without a playbook switches to one; answers in Phase 0 go with the old plan.
    const drafted = edit(undefined, [...plans.gamePlanOps(), ...plans.choiceTaskOps()]);
    const answered = edit(drafted, [{ op: "completeTask", taskId: "art-style", choice: "Retro 8-bit" }], human, 2);
    assert.equal(answered.playbook, undefined);
    const fromScratch = edit(answered, [{ op: "switchPlaybook", playbookId: "app" }], human, 3);
    assert.deepEqual(fromScratch.stages.map(({ id }) => id), app.stages.map(({ id }) => id));
    // Only a draft switches: not after acceptance, not while Phase 0 waits for review, and only to a known playbook.
    rejects(() => edit(midway, [{ op: "switchPlaybook", playbookId: "app" }], human), "PLAN_ALREADY_ACCEPTED");
    rejects(() => edit(acceptedPlan(), [{ op: "switchPlaybook", playbookId: "app" }], human), "PLAN_ALREADY_ACCEPTED");
    const review = submitProjectPlanStage(drafted, { ...plans.stageSubmission(), approvalId: "approval-0", actor: agent, at: at(4) }).state;
    rejects(() => edit(review, [{ op: "switchPlaybook", playbookId: "app" }], human), "PLAN_STAGE_IN_REVIEW");
    rejects(() => parseProjectPlanEditOps([{ op: "switchPlaybook", playbookId: "novel" }]), "PLAN_PLAYBOOK_NOT_FOUND");
  });

  await assertContractCase("PM-135/NFR-REL-001: replay rebuilds the latest snapshot and rejects version gaps", () => {
    const first = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps(plans.gamePlanOps()), actor: agent, at: at(1) });
    const second = editProjectPlan(first.state, { ...coordinates, ops: parseProjectPlanEditOps(plans.characterTaskOps()), actor: agent, at: at(2) });
    const events = [first, second].map((value) => ({ schema: PROJECT_PLAN_EVENT_SCHEMA, payload: projectPlanPayload(value) }));
    assert.deepEqual(replayProjectPlan(events), second.state);
    // A tail read may start after version 1; within a history, versions stay contiguous.
    assert.deepEqual(replayProjectPlan([events[1]]), second.state);
    rejects(() => replayProjectPlan([events[0], events[0]]), "PLAN_EVENT_VERSION_GAP");
    rejects(() => replayProjectPlan([]), "PLAN_NOT_FOUND");
    rejects(() => replayProjectPlan([{ schema: "other", payload: events[0].payload }]), "PLAN_EVENT_INVALID");
  });
}
