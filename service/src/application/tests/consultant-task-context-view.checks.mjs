// ADR-266: bounded consultant Task-packet sections, linked-work reads and compact retained-conversation retries.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ConsultantContextReadError,
  consultantRelatedWork,
  consultantTaskContextSection,
  flatTaskRequests,
  MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA,
} from "../../../dist/application/index.js";
import { retainedConversationTaskPrompt, taskBriefDelta } from "../../../dist/infrastructure/runtime/local-coding-agent-work-executor.js";
import { taskManagerResponsePrompt, taskPrompt } from "../../../dist/infrastructure/runtime/coding-agent-profile.js";
import { taskBootstrapContext } from "../../../dist/infrastructure/runtime/task-model-context.js";
import { AGENT_REVIEW_FINDING_PREFIX } from "../../../dist/domain/index.js";
import { taskInstructionFixture } from "../../infrastructure/runtime/tests/fixtures/task-instructions.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const digest = (value) => createHash("sha256").update(value, "utf8").digest("hex");

/** One linked Jira item with the fields the related-work view reads. */
function item(id, overrides = {}) {
  return { id, key: id.toUpperCase(), version: 3, level: "task", title: `Title ${id}`, description: `Body ${id}`,
    kind: "implementation", workKind: "implementation", priority: "normal", state: "IN_PROGRESS", waitKind: "NONE",
    attention: "NORMAL", waitReason: null, reconciliationRequired: false, assignedTo: { kind: "agent", id: "agent:c1" },
    assignedBy: null, parentId: null, iterationId: null, dependencyWorkItemIds: [],
    hierarchyStatus: "linked", progress: { percent: 0 }, executionContract: null, checks: [], evidence: [],
    submissions: [], resolutionProposal: null, latestResolution: null, ...overrides };
}

/** A consultant packet whose baseline binds one Requirement Set and Plan. */
function packet(overrides = {}) {
  return {
    agentId: "agent:c1", attemptId: "attempt:1", executorId: "executor:1",
    resolved: { objective: "Ship the widget.", requirements: ["R1"], acceptanceCriteria: ["Works"], decisionsAndSources: [] },
    task: {
      workItemId: "task:1", workItemKey: "TASK-1", lifecycle: "IN_PROGRESS", workItemVersion: 4, outcomeRef: "outcome:1",
      scope: { tenantId: "t", projectId: "p", journeyId: "j", planVersionId: "plan-version:1", taskId: "task:1", workKind: "implementation" },
      requirementRefs: [], acceptanceCriteriaRefs: [], dependencyWorkItemIds: ["task:dep"], decisionAndSourceRefs: [],
      expectedArtifactKinds: [], requiredCheckKeys: [], constraints: [], escalationRef: "@manager",
      executionContract: { action: "work", artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Works"],
        evidenceRequirements: ["Checks"], stopCondition: "Submit." },
      projectBaseline: { requirementSets: [{ id: "requirement-set:1" }], planVersions: [{ id: "plan:1" }],
        jira: { items: [item("task:1")], reviewFindings: [] }, outputFiles: [], projectMemory: [] },
      ...overrides,
    },
  };
}

/** Run a read and return its typed refusal. */
function refusal(read) {
  try { read(); } catch (error) {
    assert.ok(error instanceof ConsultantContextReadError);
    return { code: error.code, statusCode: error.statusCode };
  }
  assert.fail("expected a typed refusal");
}

export async function verifyContract() {
  await assertContractCase("MEM-101: compact backgrounds retain exact per-record reads and never resolve outside the attempt", () => {
    const p = packet();
    const shared = "repeated background ".repeat(80);
    const notes = ["top", "more", "decision", "human", "linked", "required", "accepted"].map(key => ({
      recordId: key, version: 1, content: shared, origin: key === "human" ? "humanRecorded" : "agentRecorded",
      agentKey: key + ":notes", title: "Note " + key, provenance: { sourceRef: key },
    }));
    p.task.decisionAndSourceRefs = ["linked"];
    p.task.requirementRefs = ["req:explicit"];
    notes[5].provenance.sourceRef = "req:explicit";
    notes[6].factKind = "plan";
    const prior = { workItemId: "task:prior", relation: "projectHistory", title: "Earlier" };
    p.task.projectBaseline = { ...p.task.projectBaseline, projectMemory: notes, projectMemorySelection: { byteLimit: 4096 },
      linkedTaskHandoff: { items: [prior], omittedTasks: 0, detailsTool: "get_current_task_context" } };
    const exact = structuredClone(p);
    const brief = taskBootstrapContext(p.task, p.resolved);
    const [top, more, decision, human, linked, required, accepted] = brief.projectMemory;
    for (const note of [top, decision, human, linked, required, accepted]) assert.equal(note.content, shared);
    assert.equal(more.content, undefined);
    const read = args => consultantTaskContextSection(p, args, digest);
    assert.equal(read(more).sectionHash, more.sectionHash);
    assert.deepEqual(read(more).value, notes[1]);
    assert.ok(JSON.stringify(read(more)).length < JSON.stringify(read({ section: "project" })).length / 2);
    assert.deepEqual(read({ section: "handoff", recordId: prior.workItemId }).value, prior);
    for (const section of ["index", "handoff", "project", "full"]) {
      assert.equal(refusal(() => read({ section, recordId: "not-selected" })).code, "TASK_CONTEXT_RECORD_INVALID");
    }
    assert.deepEqual(p, exact);
    p.task.projectBaseline.projectMemory.push({ ...notes[1], version: 2 });
    assert.equal(refusal(() => read(more)).code, "TASK_CONTEXT_RECORD_INVALID");
  });
  await assertContractCase("MEM-101/REQ-111: fresh and retained Tasks receive current linked results with exact bounded retrieval", () => {
    const { task, resolved } = taskInstructionFixture();
    const handoff = { items: [{ workItemId: "task:prior", relation: "dependency", version: 8, state: "CLOSED",
      latestSubmission: { id: "submission:prior", summary: "All checks passed at the tested revision." } }],
      omittedTasks: 0, detailsTool: "get_related_work" };
    const linked = { ...task, projectBaseline: { ...task.projectBaseline, linkedTaskHandoff: handoff },
      constraints: [...task.constraints, "Keep publication on hold."] };
    const brief = taskBootstrapContext(linked, resolved);
    assert.deepEqual(brief.linkedTaskHandoff, handoff);
    assert.ok(brief.task.constraints.includes("Keep publication on hold."));
    assert.deepEqual(brief.task.decisionAndSourceRefs, task.decisionAndSourceRefs);
    assert.equal(brief.task.resolvedContext.objective, resolved.objective);
    const prompt = taskPrompt("Codex", linked, resolved);
    assert.equal(prompt.split(handoff.items[0].latestSubmission.summary).length, 2, "one copy of the prior result");
    assert.match(prompt, /revision and inputs match/u);
    assert.match(prompt, /matched ownerFileChecks across revisions/u);
    assert.match(prompt, /Recheck changed or unconfirmed inputs/u);
    assert.match(prompt, /required independent review/u);
    const legacyPrompt = taskPrompt("Codex", task, resolved);
    const removed = retainedConversationTaskPrompt(legacyPrompt, prompt, task, linked);
    assert.ok(JSON.parse(removed.match(/^TASK_BRIEF_DELTA_JSON=(.*)$/mu)[1]).remove.includes("/linkedTaskHandoff"));
    const response = { sourceMessageId: "reply", clientRef: "reply", content: "Continue the scoped change.",
      expectedWorkItemVersion: task.workItemVersion };
    const reply = (assigned, held, budget) => JSON.parse(taskManagerResponsePrompt("Codex", assigned, response, held, budget)
      .match(/^TASK_CONTINUITY_JSON=(.*)$/mu)[1]);
    assert.deepEqual(reply(linked, false).linkedTaskHandoff, handoff);
    assert.deepEqual(reply(linked, true).linkedTaskHandoff, handoff);
    assert.equal(reply(task, true).linkedTaskHandoff, null, "answer clears history removed since the last turn");
    const oversized = structuredClone(linked);
    oversized.projectBaseline.linkedTaskHandoff.items[0].latestSubmission.summary = "retained evidence ".repeat(3_000);
    const smaller = taskBootstrapContext(oversized, resolved, 8_192);
    assert.equal(smaller.task.resolvedContext.objective, resolved.objective, "optional history cannot evict an otherwise fitting assignment");
    const pointer = smaller.linkedTaskHandoff;
    assert.equal(pointer.section, "handoff");
    assert.deepEqual(reply(oversized, true, 8_192).linkedTaskHandoff, pointer);
    const exact = { task: oversized, resolved };
    const first = consultantTaskContextSection(exact, { section: pointer.section }, digest);
    assert.ok(first.partCount > 1);
    const pages = Array.from({ length: first.partCount }, (_, part) =>
      consultantTaskContextSection(exact, { section: pointer.section, part }, digest));
    assert.ok(pages.every(page => page.sectionHash === pointer.sectionHash));
    assert.deepEqual(JSON.parse(pages.map(page => page.jsonFragment).join("")), oversized.projectBaseline.linkedTaskHandoff);
    const minimal = taskBootstrapContext(oversized, resolved, 1);
    assert.equal(minimal.contextForm, "packetReference");
    assert.deepEqual(minimal.linkedTaskHandoff, pointer);
    assert.equal(consultantTaskContextSection({ task, resolved }, { section: "handoff" }, digest).value, null);
  });
  await assertContractCase("ADR-266/FR-TOOL-001: the default Task read is a small section index", () => {
    const index = consultantTaskContextSection(packet(), {}, digest);
    assert.equal(index.schemaVersion, "orchestra.task-context-index.v1");
    assert.deepEqual(index.task, { workItemId: "task:1", workItemKey: "TASK-1", workItemVersion: 4, lifecycle: "IN_PROGRESS",
      title: "Title task:1", workKind: "implementation", agentId: "agent:c1", attemptId: "attempt:1" });
    assert.deepEqual(index.sections.map(({ section }) => section),
      ["contract", "objective", "reviews", "checkpoint", "attachments", "handoff", "project", "full"]);
    assert.ok(index.sections.every(({ bytes, parts }) => bytes > 0 && parts >= 1));
    assert.deepEqual(index.sources, { requirementSetIds: ["requirement-set:1"], planIds: ["plan:1"], planVersionId: "plan-version:1" });
    assert.ok(Buffer.byteLength(JSON.stringify(index)) < 4_096);
  });

  await assertContractCase("ADR-266/REQ-111: sections return exact packet fields and never the whole packet by default", () => {
    const source = packet();
    assert.deepEqual(consultantTaskContextSection(source, { section: "objective" }, digest).value, source.resolved);
    const contract = consultantTaskContextSection(source, { section: "contract" }, digest).value;
    assert.deepEqual(contract.executionContract, source.task.executionContract);
    assert.equal(contract.projectBaseline, undefined);
    const project = consultantTaskContextSection(source, { section: "project" }, digest).value;
    assert.equal(project.jira, undefined, "linked Jira items are read through get_related_work");
    assert.deepEqual(project.requirementSets, source.task.projectBaseline.requirementSets);
    assert.equal(consultantTaskContextSection(source, { section: "checkpoint" }, digest).value, null);
    assert.deepEqual(refusal(() => consultantTaskContextSection(source, { section: "everything" }, digest)),
      { code: "TASK_CONTEXT_SECTION_INVALID", statusCode: 400 });
    assert.deepEqual(refusal(() => consultantTaskContextSection(source, { section: "objective", part: 1 }, digest)),
      { code: "TASK_CONTEXT_PART_INVALID", statusCode: 400 });
    assert.deepEqual(refusal(() => consultantTaskContextSection(source, { section: "objective", part: -1 }, digest)),
      { code: "TASK_CONTEXT_PART_INVALID", statusCode: 400 });
  });

  await assertContractCase("ADR-266/NFR-PERF: large sections page as exact UTF-8 fragments bound to one hash", () => {
    const big = packet({ inputAttachments: Array.from({ length: 400 }, (_, index) =>
      ({ attachmentId: `attachment:${index}`, note: `résumé-${"é".repeat(150)}` })) });
    const first = consultantTaskContextSection(big, { section: "attachments" }, digest);
    assert.ok(first.partCount > 1);
    let joined = "";
    for (let part = 0; part < first.partCount; part++) {
      const page = consultantTaskContextSection(big, { section: "attachments", part }, digest);
      assert.equal(page.sectionHash, first.sectionHash);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 32 * 1024);
      joined += page.jsonFragment;
    }
    assert.deepEqual(JSON.parse(joined), big.task.inputAttachments);
  });

  await assertContractCase("ADR-266/FR-TOOL-001: related work lists linked items only and reads one in detail", () => {
    const submission = (id) => ({ id, summary: `Done ${id}`, artifactRefs: ["artifact:x"], checkRefs: [], evidenceRefs: [],
      risks: [], submittedAt: "2026-09-23T00:00:00.000Z" });
    const request = { requestId: "cmd:1", title: "Request" };
    const jira = { asOfPosition: "9", truncated: false, items: [
      item("task:1", { dependencyWorkItemIds: ["task:dep"], request }),
      item("task:dep", { state: "CLOSED", request, submissions: [submission("s1"), submission("s2"), submission("s3"), submission("s4")] }),
      item("task:sibling", { request }),
      item("task:after", { dependencyWorkItemIds: ["task:1"] }),
      item("task:unrelated"),
    ] };
    const list = consultantRelatedWork(jira, packet(), {});
    const relations = Object.fromEntries(list.items.map(({ id, relation }) => [id, relation]));
    assert.deepEqual(relations, { "task:1": ["task"], "task:dep": ["dependency", "sibling"], "task:sibling": ["sibling"],
      "task:after": ["dependent"] });
    assert.equal(list.items.find(({ id }) => id === "task:dep").latestSubmission.id, "s4");
    assert.equal(list.items.some(({ id }) => id === "task:unrelated"), false);
    assert.deepEqual(list.sources.planIds, ["plan:1"]);

    const detail = consultantRelatedWork(jira, packet(), { workItemId: "task:dep" });
    assert.equal(detail.description, "Body task:dep");
    assert.deepEqual(detail.submissions.map(({ id }) => id), ["s2", "s3", "s4"]);
    assert.equal(detail.omittedSubmissions, 1);
    assert.equal(detail.truncated, false);
    assert.deepEqual(refusal(() => consultantRelatedWork(jira, packet(), { workItemId: "task:unrelated" })),
      { code: "RELATED_WORK_NOT_LINKED", statusCode: 403 });
    assert.deepEqual(refusal(() => consultantRelatedWork(jira, packet(), { workItemId: "" })),
      { code: "RELATED_WORK_ID_INVALID", statusCode: 400 });

    const huge = { ...jira, items: jira.items.map((value) => value.id !== "task:dep" ? value
      : { ...value, description: "d".repeat(40_000), submissions: [submission("big")].map((entry) => ({ ...entry, summary: "s".repeat(40_000) })) }) };
    const bounded = consultantRelatedWork(huge, packet(), { workItemId: "task:dep" });
    assert.equal(bounded.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 24 * 1024);
  });

  await assertContractCase("ADR-268: flat Tasks from one request are siblings; other requests are not linked", () => {
    const request = { requestId: "cmd:1", title: "Counter" };
    const flat = (id, overrides = {}) => item(id, { parentId: null, iterationId: null, ...overrides });
    const jira = { asOfPosition: "3", truncated: false, items: [
      flat("task:1", { request }), flat("task:peer", { request }), flat("task:other", { request: { requestId: "cmd:2", title: "Other" } }),
    ] };
    const list = consultantRelatedWork(jira, packet({ dependencyWorkItemIds: [] }), {});
    assert.deepEqual(Object.fromEntries(list.items.map(({ id, relation }) => [id, relation])), { "task:1": ["task"], "task:peer": ["sibling"] });
    assert.deepEqual(list.items[1].request, request);
    assert.deepEqual(refusal(() => consultantRelatedWork(jira, packet({ dependencyWorkItemIds: [] }), { workItemId: "task:other" })),
      { code: "RELATED_WORK_NOT_LINKED", statusCode: 403 });
  });

  await assertContractCase("ADR-268/270: requests come from the latest delegation and accepted-Plan command snapshots", () => {
    const event = (commandId, snapshot) => ({ aggregate: { type: "manager_hierarchy_command", id: commandId },
      payload: { type: MANAGER_HIERARCHY_COMMAND_EVENT_SCHEMA, snapshot: { commandId, ...snapshot } } });
    const delegation = { decision: { iteration: { title: "Build the Counter app" } } };
    const accepted = { commandKind: "acceptedPlanMaterialization",
      planVersion: { content: { milestones: [{ titleRef: "title:Accepted delivery" }] } } };
    const requests = flatTaskRequests([
      event("cmd:flat", { command: delegation, completedStepIds: ["work-item:task:a"] }),
      event("cmd:flat", { command: delegation, completedStepIds: ["work-item:task:a", "work-item:task:b", "dependency:x"] }),
      event("cmd:plan", { command: accepted, completedStepIds: ["work-item:task:c"] }),
      { aggregate: { type: "workItem", id: "task:a" }, payload: { type: "orchestra.work-item.transitioned.v1" } },
    ]);
    assert.deepEqual([...requests.keys()].sort(), ["task:a", "task:b", "task:c"]);
    assert.deepEqual(requests.get("task:b"), { requestId: "cmd:flat", title: "Build the Counter app" });
    assert.deepEqual(requests.get("task:c"), { requestId: "cmd:plan", title: "Accepted delivery" });
  });

  await assertContractCase("ADR-266/FR-COST-003: a retained-conversation retry repeats only a changed brief", () => {
    const task = packet().task;
    const instructions = "You are Codex.\nRule one.\nTASK_PROTOCOL_JSON={}";
    const prior = `${instructions}\nTASK_BOOTSTRAP_JSON={"v":1}`;
    const same = retainedConversationTaskPrompt(prior, prior, task, task);
    assert.doesNotMatch(same, /Rule one|TASK_BOOTSTRAP_JSON=/u);
    assert.match(same, /TASK_BOOTSTRAP_UNCHANGED/u);
    assert.deepEqual(JSON.parse(same.match(/TASK_COORDINATE_JSON=(.*)/u)[1]),
      { workItemId: "task:1", workItemKey: "TASK-1", workItemVersion: 4, lifecycle: "IN_PROGRESS" });
    // ADR-394: a patch as large as a small brief sends the brief itself.
    const changed = retainedConversationTaskPrompt(`${instructions}\nTASK_BOOTSTRAP_JSON={"v":2}`, prior, task, task);
    assert.doesNotMatch(changed, /Rule one|TASK_BRIEF_DELTA_JSON/u);
    assert.match(changed, /^TASK_BOOTSTRAP_JSON=\{"v":2\}$/mu);
    const reworded = `You are Codex.\nRule two.\nTASK_BOOTSTRAP_JSON={"v":1}`;
    assert.equal(retainedConversationTaskPrompt(reworded, prior, task, task), reworded,
      "any instruction change resends the complete prompt");
    assert.equal(retainedConversationTaskPrompt("no marker", prior, task, task), "no marker");
  });

  await assertContractCase("ADR-394/FR-COST-003: a retry sends the attempt notes that changed and the brief's changed paths", () => {
    const { task, resolved } = taskInstructionFixture("work", "workspaceChanges");
    const attempt = (version, criteria, research) => ({ ...task, workItemVersion: version,
      executionContract: { ...task.executionContract, ...(criteria === undefined ? {} : { acceptanceCriteria: criteria }) },
      ...(research === undefined ? {} : { research }) });
    const run = (used, cursor) => ({ method: "experiments", objective: "Find the fastest parser setting.", minutes: { used, limit: 120 },
      attempts: { used: cursor, limit: 40 }, cursor, questions: [], openAttempts: [], finishRequested: false });
    const first = attempt(4, undefined, run(30, 12));
    const finding = `${AGENT_REVIEW_FINDING_PREFIX}The empty state shows no message.`;
    const reviewed = attempt(6, [...first.executionContract.acceptanceCriteria, finding], run(41, 15));
    const firstPrompt = taskPrompt("Codex", first, resolved), reviewedPrompt = taskPrompt("Codex", reviewed, resolved);
    // The notes come last, just before the brief, so the instructions above them stay the same between attempts.
    assert.ok(reviewedPrompt.indexOf("REVIEW |") > reviewedPrompt.indexOf("TASK REPORT STYLE |"));
    assert.ok(reviewedPrompt.indexOf("RESEARCH STATUS |") < reviewedPrompt.indexOf("TASK_BOOTSTRAP_JSON="));
    assert.doesNotMatch(reviewedPrompt.slice(0, reviewedPrompt.indexOf("RESEARCH RUN |") + 400), /41 of 120 minutes/u, "the run's status left its rules");
    const sent = retainedConversationTaskPrompt(reviewedPrompt, firstPrompt, reviewed, first);
    assert.ok(sent.length * 5 < reviewedPrompt.length, `${sent.length} of ${reviewedPrompt.length}`);
    assert.doesNotMatch(sent, /RESEARCH LOOP|TASK_BOOTSTRAP_JSON=/u);
    assert.match(sent, /^REVIEW \| /mu);
    assert.match(sent, /^RESEARCH STATUS \| 41 of 120 minutes and 15 of 40 attempts used/mu);
    const delta = JSON.parse(sent.match(/^TASK_BRIEF_DELTA_JSON=(.*)$/mu)[1]);
    assert.equal(delta.replace["/task/workItemVersion"], 6);
    assert.deepEqual(delta.replace["/task/executionContract/acceptanceCriteria"].at(-1), finding);
    assert.equal(delta.replace["/task/research/cursor"], 15);
    assert.deepEqual(delta.remove, []);
    // An unchanged note is not repeated; a note that ended is named.
    const fixed = attempt(7, first.executionContract.acceptanceCriteria, run(41, 15));
    const next = retainedConversationTaskPrompt(taskPrompt("Codex", fixed, resolved), reviewedPrompt, fixed, reviewed);
    assert.doesNotMatch(next, /^REVIEW \||^RESEARCH STATUS \|/mu);
    assert.match(next, /These earlier attempt notes no longer apply: REVIEW\./u);
    // The patch addresses keys by JSON Pointer, replaces arrays whole and names removed keys.
    assert.deepEqual(taskBriefDelta('{"a":{"b/c":1,"d~e":[1,2],"gone":true},"same":1}', '{"a":{"b/c":2,"d~e":[1,3]},"same":1,"new":{"x":1}}'),
      { replace: { "/a/b~1c": 2, "/a/d~0e": [1, 3], "/new": { x: 1 } }, remove: ["/a/gone"] });
    assert.equal(taskBriefDelta("[1]", "{}"), undefined);
    assert.equal(taskBriefDelta("{", "{}"), undefined);
  });
}
