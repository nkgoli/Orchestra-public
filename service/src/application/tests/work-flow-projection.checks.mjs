/**
 * ADR-405: where a project stands on its one flow, Mind map › Design › Plan › Code, derived from its diagrams, designs and plan;
 * and the default answer the Agent's flow guidance waits for is the one Orchestra posts after the human's wait.
 */
import assert from "node:assert/strict";
import { MANAGER_FLOW_GUIDANCE, projectDesignSummaries, projectDesignSummary, projectDesignView, projectWorkFlow } from "../../../dist/application/index.js";
import { createAgentQuestionAnswers } from "../../../dist/composition/sidecar/agent-question-answers.js";
import { decideProjectPlanStage, editProjectPlan, submitProjectPlanStage } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const agent = { kind: "agent", id: "agent:lead" };
const human = { kind: "human", id: "human:owner" };
const coordinates = { aggregateId: "project-plan:project-1", tenantId: "tenant-1", projectId: "project-1" };
const at = minute => `2026-10-14T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** A draft plan with a goal and two build phases after Phase 0; the second can run beside the first when `alongside`. */
function draftPlan({ alongside = false } = {}) {
  return editProjectPlan(undefined, { ...coordinates, actor: agent, at: at(0), ops: [
    { op: "setGoal", goal: "Ship the recipe app's first release" },
    { op: "addStage", id: "core-build", title: "Core build" },
    { op: "addStage", id: "release", title: "Release", ...(alongside ? { after: [] } : {}) },
  ] }).state;
}

const submit = (plan, stageId, minute) => submitProjectPlanStage(plan, { stageId, summary: `Done: ${stageId}.`, criteria: [],
  artifacts: stageId === "phase-0" ? ["Diagrams/recipe-app", "Designs/recipe-app"] : [], approvalId: `approval:${stageId}`, actor: agent, at: at(minute) }).state;
const approve = (plan, stageId, minute) => decideProjectPlanStage(plan, { stageId, approvalId: `approval:${stageId}`, decision: "approve",
  actor: human, at: at(minute) }).state;

const mindMap = { name: "recipe-app", kind: "mindmap", title: "Recipe app" };

export async function verifyContract() {
  await assertContractCase("P10FLOW-01/ADR-405: a new project stands on the Mind map step with nothing in any step", () => {
    assert.deepEqual(projectWorkFlow({ plan: undefined, diagrams: [], designs: [] }), {
      current: "mindmap", mindmap: { mindMaps: 0 }, design: { designs: 0, screens: 0 },
      plan: { state: "notStarted", phases: 0 }, code: { state: "notStarted" } });
  });

  await assertContractCase("P10FLOW-01/ADR-405: mind maps count apart from the optional diagrams, and the newest is cited", () => {
    const flow = projectWorkFlow({ plan: undefined, designs: [], diagrams: [
      { name: "recipe-app-v2", kind: "mindmap", title: "Recipe app, v2" }, { name: "platform", kind: "architecture", title: "Platform" }, mindMap] });
    assert.equal(flow.current, "mindmap");
    assert.deepEqual(flow.mindmap, { mindMaps: 2, latest: { name: "recipe-app-v2", title: "Recipe app, v2" } });
    // An architecture, flowchart or sequence alone is no mind map.
    assert.deepEqual(projectWorkFlow({ plan: undefined, designs: [], diagrams: [{ name: "platform", kind: "architecture", title: "Platform" }] }).mindmap,
      { mindMaps: 0 });
  });

  await assertContractCase("P10FLOW-01/ADR-405: designs move the flow to the Design step, with their screens and the newest design", () => {
    const flow = projectWorkFlow({ plan: undefined, diagrams: [mindMap], designs: [
      { name: "recipe-app", title: "Recipe app", screens: 3 }, { name: "onboarding", title: "Onboarding", screens: 2 }] });
    assert.equal(flow.current, "design");
    assert.deepEqual(flow.design, { designs: 2, screens: 5, readyScreens: 5, latest: { name: "recipe-app", title: "Recipe app" } });
    assert.deepEqual(flow.mindmap, { mindMaps: 1, latest: { name: "recipe-app", title: "Recipe app" } });
  });

  await assertContractCase("P10FLOW-01/UI-175: a theme and named empty screens do not finish Design while the plan advances", async () => {
    const shell = id => ({ id, title: id, content: [], html: `<main aria-label="${id}"> </main>` });
    const state = { name: "walk", version: 2, savedAt: at(1), savedBy: agent, document: {
      title: "Walk", format: "html", css: ".scene { background: linear-gradient(red, blue); }",
      tokens: { colors: { background: "#0a0a0a" } }, screens: ["walk", "fetch", "belly", "pause", "home"].map(shell),
    } };
    const check = pending => {
      const summary = projectDesignSummary(state);
      const flow = projectWorkFlow({ plan: draftPlan(), diagrams: [], designs: [summary] });
      assert.equal(flow.current, "plan");
      assert.equal(flow.design.readyScreens, 5 - pending.length);
      assert.deepEqual(projectDesignView(state).pendingScreens, pending.length ? pending : undefined);
    };
    check(["walk", "fetch", "belly", "pause", "home"]);
    const screens = state.document.screens;
    screens[0].html = '<main><div class="scene"></div></main>';
    screens[1].html = "<main><div>&nbsp;</div></main>";
    check(["fetch", "belly", "pause", "home"]);
    screens[1].html = '<svg><path d="M1 1L5 5"></path></svg>';
    screens[2].html = "<main>Belly rub</main>";
    screens[3].html = '<button aria-label="Pause"></button>';
    check(["home"]);
    screens[4].html = "<h1>Home at last</h1>";
    check([]);
    const block = (type, props = {}) => ({ type, props });
    const blocks = { ...state, document: { title: "Blocks", screens: [
      { id: "blank", content: [block("Stack", { content: [block("Spacer")] })] },
      { id: "bar", content: [], top: [block("Heading", { text: "Walk" })] },
      { id: "hero", content: [block("Card", { image: "input:scene" })] },
      { id: "shared", content: [block("Component", { use: "intro" })] },
    ], components: [{ id: "intro", content: [block("Text", { text: "Hello" })] }] } };
    assert.deepEqual(projectDesignView(blocks).pendingScreens, ["blank"]);
    assert.deepEqual(projectDesignSummary(blocks).pendingScreens, ["blank"]);

    // A layout with controls still has to wait for the referenced Task's artwork.
    screens[4].html = '<main><img src="deliverable:task:art/output/dog.png" alt="Dog"><button>Play</button></main>';
    const sealed = "artifact:project-output-revision:" + "a".repeat(64);
    const list = (ref, readFiles) => projectDesignSummaries([state], [{ state: { id: "task:art", submissions: [{ artifactRefs: [ref] }] } }], readFiles);
    const waiting = await list("receipt:only", async () => assert.fail("no submission yet"));
    assert.deepEqual(waiting[0].pendingScreens, ["home"]);
    assert.equal(projectWorkFlow({ plan: draftPlan(), diagrams: [], designs: waiting }).design.readyScreens, 4);
    assert.deepEqual((await list(sealed, async () => ["another.png"]))[0].pendingScreens, ["home"]);
    assert.deepEqual((await list(sealed, async () => { throw new Error("unreadable"); }))[0].pendingScreens, ["home"]);
    const delivered = await list(sealed, async () => ["dog.png"]);
    assert.equal(delivered[0].pendingScreens, undefined);
    assert.equal(projectWorkFlow({ plan: draftPlan(), diagrams: [], designs: delivered }).design.readyScreens, 5);
  });

  await assertContractCase("P10FLOW-01/ADR-405: a recorded plan is a draft, then in review while Phase 0 waits for the human, then accepted", () => {
    const draft = draftPlan();
    const drafting = projectWorkFlow({ plan: draft, diagrams: [mindMap], designs: [] });
    assert.deepEqual([drafting.current, drafting.plan, drafting.code], ["plan", { state: "draft", phases: 2 }, { state: "notStarted" }]);
    const reviewing = projectWorkFlow({ plan: submit(draft, "phase-0", 1), diagrams: [], designs: [] });
    assert.deepEqual([reviewing.current, reviewing.plan, reviewing.code], ["plan", { state: "inReview", phases: 2 }, { state: "notStarted" }]);
    // A plan skips no step for the flow: with no mind map or design the plan is still where the work is.
    assert.deepEqual([reviewing.mindmap, reviewing.design], [{ mindMaps: 0 }, { designs: 0, screens: 0 }]);
  });

  await assertContractCase("P10FLOW-01/ADR-405: once the plan is accepted the Code step builds each phase in turn until every one is done", () => {
    const accepted = approve(submit(draftPlan(), "phase-0", 1), "phase-0", 2);
    const building = projectWorkFlow({ plan: accepted, diagrams: [], designs: [] });
    assert.deepEqual([building.current, building.plan, building.code],
      ["code", { state: "accepted", phases: 2 }, { state: "building", phase: { position: 1, of: 2, title: "Core build" } }]);
    const firstReview = submit(accepted, "core-build", 3);
    assert.deepEqual(projectWorkFlow({ plan: firstReview, diagrams: [], designs: [] }).code,
      { state: "inReview", phase: { position: 1, of: 2, title: "Core build" } });
    const second = approve(firstReview, "core-build", 4);
    assert.deepEqual(projectWorkFlow({ plan: second, diagrams: [], designs: [] }).code,
      { state: "building", phase: { position: 2, of: 2, title: "Release" } });
    const done = approve(submit(second, "release", 5), "release", 6);
    const finished = projectWorkFlow({ plan: done, diagrams: [], designs: [] });
    assert.deepEqual([finished.current, finished.plan, finished.code], ["code", { state: "accepted", phases: 2 }, { state: "done" }]);
  });

  await assertContractCase("P10FLOW-01/ADR-405: with phases side by side, a phase waiting for the human comes before one still building", () => {
    const accepted = approve(submit(draftPlan({ alongside: true }), "phase-0", 1), "phase-0", 2);
    assert.deepEqual(projectWorkFlow({ plan: accepted, diagrams: [], designs: [] }).code,
      { state: "building", phase: { position: 1, of: 2, title: "Core build" } });
    assert.deepEqual(projectWorkFlow({ plan: submit(accepted, "release", 3), diagrams: [], designs: [] }).code,
      { state: "inReview", phase: { position: 2, of: 2, title: "Release" } });
  });

  await assertContractCase("P10FLOW-01/ADR-405: the guidance's default answer is the one Orchestra posts when the human's wait passes", async () => {
    const posted = [];
    const answers = createAgentQuestionAnswers({
      messages: async () => [{ messageId: "message:question", authorKind: "agent", authorId: "lead",
        managerQuestion: { questionId: "question:go-on", question: "Go on to the designs?", choices: ["Go on", "Change the mind map"] } }],
      post: async (_project, _key, content, replyTo) => { posted.push([content, replyTo]); return "message:answer"; },
      attention: async () => true,
      wake: () => {},
    });
    await answers.answer({ id: "project-1", team: { manager: { id: "lead" } } },
      { questionId: "question:go-on", answer: { kind: "default", minutes: 10 }, idempotencyKey: "default:question:go-on" });
    assert.deepEqual(posted, [["No answer in 10 minutes. Continue on your own judgement.", "message:question"]]);
    assert.ok(MANAGER_FLOW_GUIDANCE.includes("\"No answer in … Continue on your own judgement.\""));
    assert.match(posted[0][0], /^No answer in .+\. Continue on your own judgement\.$/u);
  });
}
