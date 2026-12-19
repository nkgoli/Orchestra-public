/** Checks that the project plan schema and the production plan parser and transitions agree. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import Ajv from "ajv";
import { projectWorkPlan } from "../../service/dist/application/work-plan-projection.js";
import { projectWorkFlow } from "../../service/dist/application/work-flow-projection.js";
import {
  PLANNING_STAGE_ID,
  decideProjectPlanStage,
  editProjectPlan,
  parseProjectPlanEditOps,
  projectPlanPayload,
  proposeProjectPlanChange,
  submitProjectPlanStage,
} from "../../service/dist/domain/project-plan.js";
import { PROJECT_PLAYBOOKS, projectPlaybookCatalog } from "../../service/dist/domain/project-playbooks.js";
import { FakeProjectPlanFactory } from "../../testkit/src/index.mjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates committed plan payloads and edit operations at both boundaries. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(new URL("../project-plan/project-plan.v1.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
  const validatePayload = ajv.compile(schema);
  const validateOp = ajv.getSchema(`${schema.$id}#/$defs/EditOp`);
  const plans = new FakeProjectPlanFactory();
  const coordinates = { aggregateId: "project-plan:project-1", tenantId: "tenant-1", projectId: "project-1" };
  const agent = { kind: "agent", id: "agent:lead" };
  const human = { kind: "human", id: "human:owner" };

  await assertContractCase("PM-135/NFR-COMP-001: every committed plan payload matches the project-plan v1 schema", () => {
    const created = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([...plans.gamePlanOps(), ...plans.characterTaskOps()]),
      actor: agent, at: "2026-09-28T10:01:00.000Z" });
    // ADR-311 step 3: a You task with choices, the human's answer and their edit summary.
    const asked = editProjectPlan(created.state, { ...coordinates, ops: parseProjectPlanEditOps(plans.choiceTaskOps()), actor: agent,
      at: "2026-09-28T10:01:10.000Z" });
    const answered = editProjectPlan(asked.state, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "completeTask", taskId: "art-style",
      choice: "Cozy pastel", note: "Soft outlines" }, ...plans.boardEditOps()]), actor: human, at: "2026-09-28T10:01:20.000Z" });
    const submitted = submitProjectPlanStage(answered.state, { ...plans.stageSubmission(), approvalId: "approval:plan-stage:1", actor: agent,
      at: "2026-09-28T10:02:00.000Z" });
    const approved = decideProjectPlanStage(submitted.state, { stageId: PLANNING_STAGE_ID, approvalId: "approval:plan-stage:1", decision: "approve",
      headCommit: "b".repeat(40), actor: human, at: "2026-09-28T10:03:00.000Z" });
    const proposed = proposeProjectPlanChange(approved.state, { proposalId: "proposal-1", summary: "Add a polish phase",
      ops: parseProjectPlanEditOps([{ op: "addStage", id: "polish", title: "Polish", gate: "agent", roundLimit: 2 }]), actor: agent,
      at: "2026-09-28T10:04:00.000Z" });
    assert.match(answered.change, /^Plan changes:\n- Answered “Pick the art style”: Cozy pastel \(Soft outlines\)\./u);
    for (const transition of [created, asked, answered, submitted, approved, proposed]) {
      assert.equal(validatePayload(projectPlanPayload(transition)), true, JSON.stringify(validatePayload.errors));
    }
    // A plan can have many phases in review and a final phase that depends on all of them.
    const branches = Array.from({ length: 20 }, (_, i) => ({ op: "addStage", id: `part-${i}`, title: `Part ${i}`, after: [] }));
    const join = { op: "addStage", id: "join", title: "Combine", after: branches.map(part => part.id) };
    assert.equal(validateOp(join), true, JSON.stringify(validateOp.errors));
    const wide = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([
      { op: "setGoal", goal: "Build in parallel" }, ...branches, join]), actor: agent, at: created.state.createdAt });
    const review = submitProjectPlanStage(wide.state, { ...plans.stageSubmission({ criteria: [] }),
      approvalId: "approval-0", actor: agent, at: submitted.state.updatedAt });
    let parallel = decideProjectPlanStage(review.state, { stageId: PLANNING_STAGE_ID, approvalId: "approval-0",
      decision: "approve", actor: human, at: approved.state.updatedAt });
    for (const { id } of branches) {
      parallel = submitProjectPlanStage(parallel.state, { ...plans.stageSubmission({ stageId: id, criteria: [] }),
        approvalId: `approval-${id}`, actor: agent, at: proposed.state.updatedAt });
    }
    assert.equal(parallel.state.reviews.length, branches.length);
    assert.equal(validatePayload(projectPlanPayload(parallel)), true, JSON.stringify(validatePayload.errors));
    const extra = projectPlanPayload(created);
    assert.equal(validatePayload({ ...extra, state: { ...extra.state, status: "active" } }), false);
    // ADR-311 step 4: a plan started from each built-in playbook, by the human or the Agent.
    for (const playbook of PROJECT_PLAYBOOKS) {
      const started = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: playbook.id }]),
        actor: human, at: "2026-09-28T10:05:00.000Z" });
      assert.equal(validatePayload(projectPlanPayload(started)), true, `${playbook.id} ${JSON.stringify(validatePayload.errors)}`);
      // A project already underway starts at its last phase; the earlier ones are recorded as done.
      const midway = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "applyPlaybook", playbookId: playbook.id },
        { op: "startAt", stageId: playbook.phases.at(-1).id }]), actor: human, at: "2026-09-28T10:06:00.000Z" });
      assert.equal(validatePayload(projectPlanPayload(midway)), true, `${playbook.id} ${JSON.stringify(validatePayload.errors)}`);
    }
  });

  await assertContractCase("UI-171/NFR-COMP-001: the planning board's plan projection matches the cockpit wire contract", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validateWire = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkPlanProjection" });
    const created = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([...plans.gamePlanOps(), ...plans.characterTaskOps()]),
      actor: agent, at: "2026-09-28T10:01:00.000Z" });
    const submitted = submitProjectPlanStage(created.state, { ...plans.stageSubmission(), approvalId: "approval:plan-stage:1", actor: agent,
      at: "2026-09-28T10:02:00.000Z" });
    const item = (id, state, request, extra = {}) => ({ id, key: id.toUpperCase(), title: id, state, submissions: [], dependencyWorkItemIds: [],
      assignedTo: { kind: "agent", id: "artist.sub-1" }, request: { requestId: "request-1", title: "Character sheets", stageId: "phase-0",
        filedAt: "2026-09-28T10:01:30.000Z", ...request }, ...extra });
    const jira = { asOfPosition: "9", truncated: false, items: [
      item("task:ash", "CLOSED", { planTaskId: "ash-sheet" }, { submissions: [{}] }),
      item("task:slime", "IN_PROGRESS", { planTaskId: "slime-sheet" }, { submissions: [{}] }),
      item("task:palette", "READY", {}, { dependencyWorkItemIds: ["task:ash"] }),
      { ...item("task:other", "IN_PROGRESS", {}), request: { requestId: "request-2", title: "Other" } },
    ] };
    // When each Task entered its current state, as the cockpit's snapshot records it.
    const stateSince = new Map([["task:slime", "2026-09-28T10:01:40.000Z"], ["task:palette", "2026-09-28T10:01:45.000Z"]]);
    const projected = projectWorkPlan(submitted.state, jira, "lead", { stateSince });
    assert.equal(validateWire(JSON.parse(JSON.stringify(projected))), true, JSON.stringify(validateWire.errors));
    const nodes = projected.phases[0].nodes;
    assert.deepEqual(nodes.map(({ key }) => key), ["plan:design", "plan:ash-sheet", "plan:moss-sheet", "plan:slime-sheet", "plan:bishop-sheet",
      "plan:wyrm-sheet", "task:task:palette"]);
    assert.deepEqual(nodes[1], { key: "plan:ash-sheet", title: "Ash, the ember knight", owner: "team", doneWhen: "", after: ["plan:design"],
      planTaskId: "ash-sheet", workItemId: "task:ash", round: 1, execution: { state: "done" } });
    // Every task states its execution, with since for a Task under way.
    assert.deepEqual(nodes.map(({ execution }) => execution), [{ state: "notStarted" }, { state: "done" }, { state: "notStarted" },
      { state: "running", since: "2026-09-28T10:01:40.000Z" }, { state: "notStarted" }, { state: "notStarted" },
      { state: "queued", since: "2026-09-28T10:01:45.000Z" }]);
    assert.deepEqual(projected.phases[0].execution, { counts: { notStarted: 4, done: 1, running: 1, queued: 1 } });
    // ADR-359: a phase waits for Phase 0 and the phase before it, and names both while both are unfinished; phase is the last of them.
    assert.deepEqual(projected.phases.slice(1).map(({ execution }) => execution.startsAfter),
      [{ phase: 0, approval: true }, { phase: 1, approval: true, phases: [0, 1] }, { phase: 2, approval: true, phases: [0, 2] }]);
    // Sent back after one submission, the slime sheet is on its second round.
    assert.equal(nodes[3].round, 2);
    assert.deepEqual(nodes.at(-1).after, ["plan:ash-sheet"]);
    assert.deepEqual(projected.phases[0].progress, { done: 1, total: 7 });
    assert.deepEqual(projected.progress, { done: 1, total: 9 });
    assert.equal(projected.phases[0].status, "inReview");
    assert.equal(projected.phases[0].rounds, 1);
    assert.equal(projected.review.approvalId, "approval:plan-stage:1");
    assert.deepEqual(projected.waitingOnYou, ["Approve Phase 0: Planning, or ask for another round"]);
    assert.match(projected.outline, /^Goal: A cozy pixel dungeon crawler.*\nPhase 0: Planning\n  One-page game design\n/u);
    assert.equal(projectWorkPlan(undefined, jira), undefined);
    // ADR-311 step 4: a review names what to play in Preview, and a project without a plan is offered the playbooks.
    const playable = submitProjectPlanStage(created.state, { ...plans.stageSubmission({ artifacts: ["docs/design.md", "Preview: greybox prototypes A to C", "preview", "preview/index.html", "Previews.md"] }),
      approvalId: "approval:plan-stage:2", actor: agent, at: "2026-09-28T10:02:00.000Z" });
    const reviewed = projectWorkPlan(playable.state, jira, "lead");
    assert.equal(validateWire(JSON.parse(JSON.stringify(reviewed))), true, JSON.stringify(validateWire.errors));
    assert.deepEqual(reviewed.review.previews, ["greybox prototypes A to C", "The latest build"]);
    assert.deepEqual(reviewed.review.artifacts, ["docs/design.md", "Preview: greybox prototypes A to C", "preview", "preview/index.html", "Previews.md"]);
    assert.equal(projected.review.previews, undefined);
    const validateHierarchy = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkHierarchyProjection" });
    assert.equal(validateHierarchy({ asOfPosition: "9", truncated: false, items: [], playbooks: projectPlaybookCatalog() }), true,
      JSON.stringify(validateHierarchy.errors));
    assert.deepEqual(projectPlaybookCatalog()[0].phaseIds, ["phase-0", "play-mechanics", "app-features", "game-build", "polish"]);
    // ADR-311 step 3: an open You task is listed for the conversation until the human answers it.
    const asked = editProjectPlan(created.state, { ...coordinates, ops: parseProjectPlanEditOps(plans.choiceTaskOps()), actor: agent,
      at: "2026-09-28T10:01:10.000Z" });
    const open = projectWorkPlan(asked.state, jira, "lead");
    assert.equal(validateWire(JSON.parse(JSON.stringify(open))), true, JSON.stringify(validateWire.errors));
    assert.deepEqual(open.yourTasks, [{ taskId: "art-style", stageId: "phase-0", title: "Pick the art style", doneWhen: "One style for every sprite",
      choices: ["Cozy pastel", "Dark fantasy", "Retro 8-bit"] }]);
    assert.deepEqual(open.waitingOnYou, ["Choose: Pick the art style"]);
    // An unanswered task of yours waits on you while its phase runs; each other Task states where its execution stands.
    const underWay = { asOfPosition: "10", truncated: false, items: [
      item("task:ash", "VERIFYING", { planTaskId: "ash-sheet" }),
      item("task:moss", "CANCELLED", { planTaskId: "moss-sheet" }),
      item("task:slime", "IN_PROGRESS", { planTaskId: "slime-sheet" }, { attention: "BLOCKED", waitKind: "EXTERNAL_SYSTEM",
        overlay: { kind: "blocked", reason: "Blocked", startedAt: "2026-09-28T10:03:00.000Z", elapsed: { minutes: 1, asOf: "2026-09-28T10:04:00.000Z" } } }),
      item("task:bishop", "CLAIMED", { planTaskId: "bishop-sheet" }, { waitKind: "USER_INPUT",
        overlay: { kind: "waiting", reason: "Waiting", startedAt: "2026-09-28T10:03:30.000Z", elapsed: { minutes: 0, asOf: "2026-09-28T10:04:00.000Z" } } }),
    ] };
    const running = projectWorkPlan(asked.state, underWay, "lead", { stateSince: new Map([["task:ash", "2026-09-28T10:02:30.000Z"]]) });
    assert.equal(validateWire(JSON.parse(JSON.stringify(running))), true, JSON.stringify(validateWire.errors));
    const executionOf = (planTaskId) => running.phases[0].nodes.find((node) => node.planTaskId === planTaskId).execution;
    assert.deepEqual(["ash-sheet", "moss-sheet", "slime-sheet", "bishop-sheet", "wyrm-sheet", "art-style"].map(executionOf), [
      { state: "inReview", since: "2026-09-28T10:02:30.000Z" }, { state: "stopped" },
      { state: "failed", since: "2026-09-28T10:03:00.000Z" }, { state: "waitingOnYou", since: "2026-09-28T10:03:30.000Z" },
      { state: "notStarted" }, { state: "waitingOnYou" }]);
    // The running phase says what it is doing, not what it starts after.
    assert.equal(running.phases[0].execution.startsAfter, undefined);
    assert.equal(running.phases[0].execution.counts.waitingOnYou, 2);
    const answered = editProjectPlan(asked.state, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "completeTask", taskId: "art-style",
      choice: "Retro 8-bit" }]), actor: human, at: "2026-09-28T10:01:20.000Z" });
    const done = projectWorkPlan(answered.state, jira, "lead");
    assert.equal(validateWire(JSON.parse(JSON.stringify(done))), true, JSON.stringify(validateWire.errors));
    assert.equal(done.yourTasks, undefined);
    assert.deepEqual(done.phases[0].nodes.find(({ planTaskId }) => planTaskId === "art-style").done, { at: "2026-09-28T10:01:20.000Z", choice: "Retro 8-bit" });
    assert.deepEqual(done.phases[0].progress, { done: 2, total: 8 });
  });

  await assertContractCase("UI-170/UI-171: a task of yours is asked only once the tasks it comes after are done", () => {
    // Review becomes available after the associated tasks have completed.
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validateWire = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkPlanProjection" });
    const created = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps(plans.gamePlanOps([
      { op: "addTask", stageId: "mechanics", id: "confirm", title: "Confirm the pick with the team", owner: "you", after: ["pick"] },
      { op: "addTask", stageId: "mechanics", id: "mood", title: "Share a mood board", owner: "you" }])), actor: agent, at: "2026-09-30T10:00:00.000Z" });
    const submitted = submitProjectPlanStage(created.state, { ...plans.stageSubmission(), approvalId: "approval:plan-stage:1", actor: agent,
      at: "2026-09-30T10:01:00.000Z" });
    const mechanics = decideProjectPlanStage(submitted.state, { stageId: PLANNING_STAGE_ID, approvalId: "approval:plan-stage:1", decision: "approve",
      headCommit: "b".repeat(40), actor: human, at: "2026-09-30T10:02:00.000Z" }).state;
    assert.equal(mechanics.activeStageId, "mechanics");
    const prototypes = (id, state, filedAt) => ({ id, key: id.toUpperCase(), title: "Greybox prototypes", state, submissions: [], dependencyWorkItemIds: [],
      assignedTo: { kind: "agent", id: "dev.sub-1" }, request: { requestId: `request:${id}`, title: "Prototypes", stageId: "mechanics", planTaskId: "prototypes", filedAt } });
    const project = (state, items) => {
      const plan = projectWorkPlan(state, { asOfPosition: "1", truncated: false, items }, "lead");
      assert.equal(validateWire(JSON.parse(JSON.stringify(plan))), true, JSON.stringify(validateWire.errors));
      const node = (planTaskId) => plan.phases[1].nodes.find((candidate) => candidate.planTaskId === planTaskId).execution.state;
      return { asked: (plan.yourTasks ?? []).map(({ taskId }) => taskId), waiting: plan.waitingOnYou, states: ["prototypes", "pick", "confirm", "mood"].map(node) };
    };
    // A task of yours with nothing before it is asked as its phase starts; one after the prototypes waits for them.
    assert.deepEqual(project(mechanics, []), { asked: ["mood"], waiting: ["Your task: Share a mood board"],
      states: ["notStarted", "notStarted", "notStarted", "waitingOnYou"] });
    // Filed and still being built, the prototypes are not done yet.
    assert.deepEqual(project(mechanics, [prototypes("task:one", "IN_PROGRESS", "2026-09-30T10:03:00.000Z")]).asked, ["mood"]);
    assert.deepEqual(project(mechanics, [prototypes("task:one", "VERIFYING", "2026-09-30T10:03:00.000Z")]).asked, ["mood"]);
    // Once their Task closes, you are asked to play them.
    const built = [prototypes("task:one", "CLOSED", "2026-09-30T10:03:00.000Z")];
    assert.deepEqual(project(mechanics, built), { asked: ["pick", "mood"], waiting: ["Your task: Play them and pick one", "Your task: Share a mood board"],
      states: ["done", "waitingOnYou", "notStarted", "waitingOnYou"] });
    // Closed without building them, stopped (settled as WONT_DO) or failed, the prototypes are not done: you are not asked, and the board says why.
    const closed = (code) => [{ ...prototypes("task:one", "CLOSED", "2026-09-30T10:03:00.000Z"),
      latestResolution: { code, summary: "resolution:one", evidenceIds: [], checkVersions: {} } }];
    assert.deepEqual(project(mechanics, closed("WONT_DO")), { asked: ["mood"], waiting: ["Your task: Share a mood board"],
      states: ["stopped", "notStarted", "notStarted", "waitingOnYou"] });
    assert.deepEqual(project(mechanics, closed("FAILED")).states[0], "failed");
    assert.deepEqual(project(mechanics, closed("COMPLETED")).asked, ["pick", "mood"]);
    // Another round re-files the prototypes: you are asked again when that round closes, not before.
    assert.deepEqual(project(mechanics, [...built, prototypes("task:two", "IN_PROGRESS", "2026-09-30T10:05:00.000Z")]).asked, ["mood"]);
    // A task of yours after another of yours is asked once you have done the first.
    const picked = editProjectPlan(mechanics, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "completeTask", taskId: "pick", note: "B feels best" }]),
      actor: human, at: "2026-09-30T10:06:00.000Z" }).state;
    assert.deepEqual(project(picked, built), { asked: ["confirm", "mood"], waiting: ["Your task: Confirm the pick with the team", "Your task: Share a mood board"],
      states: ["done", "done", "waitingOnYou", "waitingOnYou"] });
  });

  await assertContractCase("UI-171/NFR-COMP-001: edit operations the parser accepts match the schema, and both reject the same malformed ones", () => {
    for (const op of parseProjectPlanEditOps([...plans.gamePlanOps(), ...plans.characterTaskOps(),
      { op: "setLoop", stageId: "mechanics", roundLimit: 2 }, { op: "moveTask", taskId: "pick", stageId: "features" },
      { op: "recordDecision", text: "Greybox first." }, ...plans.choiceTaskOps(), ...plans.boardEditOps(),
      { op: "updateTask", taskId: "art-style", choices: [] }, { op: "completeTask", taskId: "art-style", choice: "Cozy pastel", note: "Soft outlines" },
      { op: "completeTask", taskId: "read-it" }, { op: "applyPlaybook", playbookId: "game" }, { op: "startAt", stageId: "features" }])) {
      assert.equal(validateOp(op), true, `${JSON.stringify(op)} ${JSON.stringify(validateOp.errors)}`);
    }
    for (const op of [
      { op: "addTask", stageId: "phase-0", id: "x", title: "A".repeat(33) },
      { op: "addTask", stageId: "phase-0", id: "Bad Id", title: "X" },
      { op: "addTask", stageId: "phase-0", id: "x", title: "X", colour: "red" },
      { op: "addStage", id: "x", title: "X", doneWhen: ["d".repeat(81)] },
      { op: "setLoop", stageId: "mechanics", roundLimit: 0 },
      { op: "setGate", stageId: "mechanics", gate: "robot" },
      { op: "recordDecision", text: "two\nlines" },
      { op: "renameEverything" },
      { op: "addTask", stageId: "phase-0", id: "x", title: "X", owner: "you", choices: ["only"] },
      { op: "addTask", stageId: "phase-0", id: "x", title: "X", owner: "you", choices: ["a", "a"] },
      { op: "completeTask" },
      { op: "completeTask", taskId: "art-style", choice: "two\nlines" },
      { op: "moveTask", taskId: "pick", stageId: "features", before: "Not An Id" },
      { op: "applyPlaybook" },
      { op: "applyPlaybook", playbookId: "Game!" },
      { op: "applyPlaybook", playbookId: "game", phases: 2 },
      { op: "startAt" },
      { op: "startAt", stageId: "features", skip: true },
    ]) {
      assert.equal(validateOp(op), false, JSON.stringify(op));
      assert.throws(() => parseProjectPlanEditOps([op]), JSON.stringify(op));
    }
  });

  await assertContractCase("P10FLOW-01/ADR-405/NFR-COMP-001: the project's flow the service projects matches the cockpit's work view contract", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validateHierarchy = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkHierarchyProjection" });
    const hierarchy = (flow) => ({ asOfPosition: "9", truncated: false, items: [], flow });
    const mindMap = { name: "recipe-app", kind: "mindmap", title: "Recipe app" };
    const design = { name: "recipe-screens", title: "Recipe screens", screens: 3 };
    const drafted = editProjectPlan(undefined, { ...coordinates, ops: parseProjectPlanEditOps([{ op: "setGoal", goal: "Ship the recipe app" },
      { op: "addStage", id: "core-build", title: "Core build" }]), actor: agent, at: "2026-10-14T10:00:00.000Z" }).state;
    const reviewing = submitProjectPlanStage(drafted, { stageId: PLANNING_STAGE_ID, summary: "Ready.", criteria: [], artifacts: ["Diagrams/recipe-app"],
      approvalId: "approval:plan-stage:0", actor: agent, at: "2026-10-14T10:01:00.000Z" }).state;
    const building = decideProjectPlanStage(reviewing, { stageId: PLANNING_STAGE_ID, approvalId: "approval:plan-stage:0", decision: "approve",
      actor: human, at: "2026-10-14T10:02:00.000Z" }).state;
    const flows = [projectWorkFlow({ plan: undefined, diagrams: [], designs: [] }), projectWorkFlow({ plan: undefined, diagrams: [mindMap], designs: [design] }),
      projectWorkFlow({ plan: drafted, diagrams: [mindMap], designs: [design] }), projectWorkFlow({ plan: reviewing, diagrams: [], designs: [] }),
      projectWorkFlow({ plan: building, diagrams: [mindMap], designs: [design] })];
    assert.deepEqual(flows.map(({ current, plan, code }) => [current, plan.state, code.state]), [["mindmap", "notStarted", "notStarted"],
      ["design", "notStarted", "notStarted"], ["plan", "draft", "notStarted"], ["plan", "inReview", "notStarted"], ["code", "accepted", "building"]]);
    for (const flow of flows) assert.equal(validateHierarchy(hierarchy(flow)), true, JSON.stringify(validateHierarchy.errors));
    // Additive and optional: a work view without a flow still matches.
    assert.equal(validateHierarchy({ asOfPosition: "9", truncated: false, items: [] }), true);
    // The contract is closed: unknown steps, states and fields, and a phase before the first, are refused.
    const [first, , , , last] = flows;
    assert.equal(validateHierarchy(hierarchy({ ...first, current: "review" })), false);
    assert.equal(validateHierarchy(hierarchy({ ...first, plan: { ...first.plan, state: "approved" } })), false);
    assert.equal(validateHierarchy(hierarchy({ ...first, mindmap: { ...first.mindmap, branches: 3 } })), false);
    assert.equal(validateHierarchy(hierarchy({ ...last, code: { ...last.code, phase: { ...last.code.phase, position: 0 } } })), false);
    assert.equal(validateHierarchy(hierarchy({ ...first, design: { designs: 1, screens: 3, latest: { name: "recipe-screens" } } })), false);
  });
}
