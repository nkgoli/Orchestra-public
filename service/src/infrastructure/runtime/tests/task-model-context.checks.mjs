/** Checks compact Task context removes exact duplicates while retaining authored differences and retrieval coordinates. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { taskBootstrapContext, taskModelContext } from "../../../../dist/infrastructure/runtime/task-model-context.js";
import { taskInstructionFixture } from "./fixtures/task-instructions.mjs";
import { consultantTaskContextSection } from "../../../../dist/application/consultant-task-context-view.js";
import { taskPrompt } from "../../../../dist/infrastructure/runtime/coding-agent-profile.js";
import { MANAGER_TASK_STOP_CONDITION } from "../../../../dist/application/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies immutable source state, preserved provenance, and no silent reconciliation of reordered or unequal contracts. */
export async function verifyContract() {
  await assertContractCase("P10CTXRECOVERY-02/REQ-112: initial bootstrap keeps authority and recovery facts without replaying project indexes", () => {
    const { task, resolved } = taskInstructionFixture();
    const reference = (id) => ({ referenceKind: "file", referenceId: `src/${id}.ts`, revision: `sha256:${id}`,
      projectId: task.scope.projectId, taskId: task.scope.taskId });
    task.projectBaseline = {
      schemaVersion: "project-continuity-v1", compilerVersion: "project-continuity-compiler-v1",
      asOfPosition: "88", truncated: true, coveredSourceHash: "sha256:covered", canonicalPayloadHash: "sha256:canonical",
      omitted: { requirementVersionBodies: 8, requirementHistoryCoordinates: 3, planVersionBodies: 5,
        planHistoryCoordinates: 2, completedConsultations: 9, legacyProjectPlans: 1, projectMemoryRecords: 40 },
      retrieval: { sourceKind: "projectContext", canonicalObjectIdPattern: "jira:*", instructions: "Fetch exact records." },
      projectRepository: { repositoryId: "repository:one", repositoryGeneration: 3, integrationRef: "refs/heads/main",
        headCommit: "a".repeat(40), candidates: [] },
      projectMemorySelection: { policyVersion: "project-memory-on-demand-v1", recordLimit: 4, byteLimit: 4096,
        availableRecords: 50, deliveredRecords: 4, omittedRecords: 46, deliveredBytes: 4000 },
      fullArtifactRoutes: [],
      jira: { asOfPosition: "88", truncated: true, reviewFindings: [], items: Array.from({ length: 80 }, (_, index) => ({
        id: `task:${index}`, key: `TASK-${index}`, version: index + 1, level: "task", state: "CLOSED",
        title: `Historical item ${index}`, description: "x".repeat(500), checks: [], evidence: [], submissions: [],
      })) },
      projectPlans: [], requirementSets: [], planVersions: [], consultations: [],
      materialUpdates: Array.from({ length: 60 }, (_, index) => ({ summary: `Historical update ${index} ${"y".repeat(120)}` })),
      commandReceipts: [], consultantResponseFailures: [], managerTurnFailures: [], workActivationFailures: [],
      outputFiles: [], deliveryPreview: { state: "absent", sessionGeneration: 0 }, projectMemory: [], statusAnswers: [],
    };
    task.projectBaseline.jira.items[0].submissions = [{ id: "submission:large",
      summary: "retained-result-".repeat(6_000) }];
    task.workingSet = {
      schemaVersion: "orchestra.task-working-set-delivery.v1",
      binding: { taskId: task.scope.taskId, taskVersion: task.workItemVersion, checkpointId: "checkpoint:one",
        checkpointSequence: 2, checkpointManifestSha256: "b".repeat(64), coveredSourceHash: "c".repeat(64),
        workingSetCompilerVersion: "compiler:one", authorizationGeneration: 2, resourceVersions: [] },
      projection: { payload: { workUnits: Array.from({ length: 20 }, (_, index) => ({ workUnitId: `unit:${index}`,
        workKind: "implementation", label: `Completed unit ${index}`, status: "completed", subject: reference(`unit-${index}`),
        evidence: Array.from({ length: 10 }, (_unused, evidence) => reference(`unit-${index}-evidence-${evidence}`)) })),
        observations: [], verifications: [], unresolvedItems: [{ unresolvedItemId: "unresolved:one", kind: "uncertainty",
          summary: "Recheck the retained external effect.", subjects: [reference("effect")], evidence: [] }],
        changedResources: [], nextAction: "Inspect before retry.", stopConditionRef: "executionContract.stopCondition",
        compactionCoverage: { sourceKind: "checkpoint", fromSequence: 1, throughSequence: 2,
          coveredSourceHash: "d".repeat(64), sources: Array.from({ length: 30 }, (_, index) => reference(`source-${index}`)) } },
        authorityDelta: { checkpointId: "checkpoint:one", checkpointSequence: 2, hierarchyChanged: false,
          taskVersionChanged: false, attemptChanged: false, assignmentChanged: false, leaseChanged: false,
          fenceChanged: false, contextReceiptChanged: false }, memberDeltas: [], changedResourceWarnings: [] },
    };
    const before = structuredClone({ task, resolved });
    const full = taskModelContext(task, resolved);
    const bootstrap = taskBootstrapContext(task, resolved);
    assert.deepEqual({ task, resolved }, before);
    assert.deepEqual(bootstrap.task.executionContract, task.executionContract);
    // ADR-397: the brief keeps the authored inputs; provenance, the project index, its hashes and counters and the repository
    // index stay in the exact packet that get_current_task_context reads.
    const { decisionsAndSources: _sources, ...authoredContext } = full.resolvedContext;
    assert.deepEqual(bootstrap.task.resolvedContext, authoredContext);
    assert.equal(bootstrap.projectContext, undefined);
    assert.equal(bootstrap.projectMemory, undefined, "no memory record was selected");
    assert.equal(JSON.stringify(bootstrap).includes("repository:one"), false);
    assert.equal(bootstrap.continuity.projection.workUnits[0].evidence, undefined);
    assert.equal(bootstrap.continuity.projection.workUnits[0].evidenceCount, 10);
    assert.equal(bootstrap.continuity.projection.unresolvedItems[0].summary, "Recheck the retained external effect.");
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(task.projectBaseline)), "utf8") > 64 * 1_024,
      "the exact saved packet can exceed the startup context allowance");
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(bootstrap)), "utf8") <= 64 * 1_024,
      "the actual starting context remains bounded");
    assert.ok(Buffer.byteLength(JSON.stringify(bootstrap)) < Buffer.byteLength(JSON.stringify(full)) * 0.4);
  });

  await assertContractCase("ADR-397/REQ-111/112: the brief carries an Agent Task's instructions once and leaves bookkeeping in the packet", () => {
    const { task, resolved } = taskInstructionFixture();
    const instructions = "Fix the login focus.\n- Start in src/login.ts\n- Keep the styles";
    task.outcomeRef = `description:${instructions}`;
    task.requirementRefs = ["REQ-1", "REQ-2"];
    task.constraints = ["authority:manager-authored-jira-command", "work-item-scope:task", "work-item-kind:bug",
      "routing:no-service-inference", "completion:recorded-policy", "Keep the public API."];
    task.executionContractAuthor = "projectManager";
    task.executionContract = { ...task.executionContract, stopCondition: MANAGER_TASK_STOP_CONDITION };
    task.managerTask = { assignedByAgentId: "lead", kind: task.scope.workKind, summary: resolved.objective, ...task.executionContract,
      inputAttachments: [{ attachmentId: "attachment:1" }] };
    resolved.requirements = [`requirements-version:1#REQ-1: ${instructions}`, "requirements-version:1#REQ-2: Another linked requirement."];
    task.projectBaseline = { projectMemory: [{ recordId: "memory:style", version: 1, origin: "humanRecorded", factKind: "memoryRecord",
      title: "Buttons", content: "Buttons use the shared Button component.", contentHash: "sha256:style", trust: "authorized_data",
      epistemic: "verified", governance: "accepted", classification: "internal", freshness: "2026-10-12T00:00:00.000Z",
      provenance: { sourceKind: "humanEntry", sourceRef: "message:1", derivedFrom: [] } }] };
    const before = structuredClone({ task, resolved });
    const bootstrap = taskBootstrapContext(task, resolved);
    const brief = bootstrap.task;
    assert.deepEqual({ task, resolved }, before, "the exact packet is untouched");
    assert.equal(brief.instructions, instructions);
    assert.equal(JSON.stringify(bootstrap).split("Start in src/login.ts").length - 1, 1, "the instructions travel once");
    for (const key of ["outcomeRef", "scope", "acceptanceCriteriaRefs", "decisionAndSourceRefs", "expectedArtifactKinds",
      "requiredCheckKeys", "escalationRef", "executionContractAuthor"]) assert.equal(brief[key], undefined, key);
    assert.deepEqual(brief.requirementRefs, ["REQ-1", "REQ-2"]);
    assert.deepEqual(brief.resolvedContext.requirements, ["requirements-version:1#REQ-2: Another linked requirement."]);
    assert.equal(brief.resolvedContext.decisionsAndSources, undefined);
    assert.equal(brief.resolvedContext.objective, resolved.objective);
    assert.deepEqual(brief.constraints, ["Keep the public API."], "only an authored constraint reaches the brief");
    assert.equal(brief.executionContract.stopCondition, undefined, "the fixed stop condition is in the standing instructions");
    assert.deepEqual(brief.executionContract.acceptanceCriteria, task.executionContract.acceptanceCriteria);
    assert.deepEqual(brief.managerTask, { inputAttachments: [{ attachmentId: "attachment:1" }] });
    assert.deepEqual(bootstrap.projectMemory, [{ recordId: "memory:style", version: 1, origin: "humanRecorded",
      epistemic: "verified", freshness: "2026-10-12T00:00:00.000Z", title: "Buttons",
      content: "Buttons use the shared Button component.", trust: "authorized_data" }], "the selected memory travels with the Task");
    assert.equal(bootstrap.projectContext, undefined);

    const largeMemory = structuredClone(task);
    largeMemory.projectBaseline.projectMemory[0].content = "界".repeat(8_192);
    const small = taskBootstrapContext(largeMemory, resolved, 8_192);
    assert.equal(small.projectMemory.section, "project");
    assert.deepEqual(small.task, brief);

    // A requirement that only copies the instructions leaves with its reference; an authored stop condition stays.
    resolved.requirements = [`requirements-version:1#REQ-1: ${instructions}`];
    task.requirementRefs = ["REQ-1"];
    task.executionContract = { ...task.executionContract, stopCondition: "Stop after the screenshot." };
    const solo = taskBootstrapContext(task, resolved).task;
    assert.equal(solo.requirementRefs, undefined);
    assert.equal(solo.resolvedContext.requirements, undefined);
    assert.equal(solo.executionContract.stopCondition, "Stop after the screenshot.");
    const prompt = taskPrompt("Codex", task, resolved);
    assert.match(prompt, /Follow TASK_PROTOCOL_JSON \(orchestra\.task-instructions\.v2\) and TASK_BOOTSTRAP_JSON: instructions, objective, criteria, evidence, constraints and stop condition\./u);
    assert.match(prompt, /Repair failures within scope; ask only for needed decisions\. Questions pause dependent work only\./u);
  });

  await assertContractCase("MEM-101/REQ-112: a changed input makes its earlier check historical alongside a still-current pass", () => {
    const { task, resolved } = taskInstructionFixture();
    task.workingSet = { binding: { checkpointId: "saved" }, projection: { payload: {
      workUnits: [{ workUnitId: "unit", status: "completed", label: "Saved", evidence: [] }], observations: [],
      verifications: ["current", "changed", "unknown"].map(verificationId => ({ verificationId, outcome: "passed" })),
      unresolvedItems: [{ kind: "unknownSideEffect", summary: "Check the receipt before another upload." }],
      nextAction: "Upload", changedResources: [], compactionCoverage: { sources: [] } },
      planningDelta: { standing: "historical" }, changedResourceWarnings: [{ standing: "stale" }],
      memberDeltas: [{ memberKind: "workUnit", memberId: "unit", standing: "current" },
        { memberKind: "verification", memberId: "current", standing: "current" },
        { memberKind: "verification", memberId: "changed", standing: "stale", reasonRefs: ["changed"] }] } };
    const projected = taskBootstrapContext(task, resolved).continuity.projection;
    assert.deepEqual(projected.verifications.map(check => check.standing), ["current", "stale", "unconfirmed"]);
    assert.equal(projected.workUnits[0].standing, "current");
    assert.equal(projected.nextAction, undefined);
    assert.equal(projected.historicalNextAction, "Upload");
    assert.deepEqual(projected.memberDeltas[0].reasonRefs, ["changed"]);
    assert.equal(projected.changedResourceWarnings.length, 1);
    assert.deepEqual(projected.unresolvedItems, task.workingSet.projection.payload.unresolvedItems);
  });

  await assertContractCase("REQ-111/112: an oversized Task brief warns and points to its exact paged packet", () => {
    const { task, resolved } = taskInstructionFixture();
    task.executionContract.stopCondition = "x".repeat(70_000);
    resolved.requirements.push("Keep every exact requirement. ".repeat(3_000));
    const before = structuredClone({ task, resolved });
    const warnings = [];
    const bootstrap = taskBootstrapContext(task, resolved, undefined, warning => warnings.push(warning));
    assert.equal(bootstrap.contextForm, "packetReference");
    assert.equal(bootstrap.task.workItemId, task.workItemId);
    assert.equal(bootstrap.task.assignmentGeneration, task.assignmentGeneration);
    assert.deepEqual(bootstrap.task.scope, task.scope);
    assert.equal(bootstrap.retrieval.localPacket, ".orchestra/TASK.json");
    assert.match(bootstrap.retrieval.instructions, /Before doing work, read contract and objective/u);
    const prompt = taskPrompt("Codex", task, resolved);
    assert.deepEqual(JSON.parse(prompt.split("\n").find(line => line.startsWith("TASK_BOOTSTRAP_JSON=")).slice("TASK_BOOTSTRAP_JSON=".length)), bootstrap,
      "the existing provider prompt accepts the packet reference without rejecting execution");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "CONSULTANT_WORKING_CONTEXT_BUDGET_EXCEEDED");
    assert.ok(warnings[0].counters.contextBytes > warnings[0].counters.contextByteLimit);
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(bootstrap)), "utf8") < 16 * 1_024);
    const packet = { task, resolved, agentId: "C1", attemptId: "attempt:one", executorId: "executor:one" };
    const digest = value => createHash("sha256").update(value).digest("hex");
    for (const [section, expected] of [["contract", task.executionContract], ["objective", resolved]]) {
      const first = consultantTaskContextSection(packet, { section }, digest);
      const parts = Array.from({ length: first.partCount }, (_, part) => consultantTaskContextSection(packet, { section, part }, digest));
      assert.ok(parts.every(({ sectionHash }) => sectionHash === first.sectionHash));
      const exact = JSON.parse(parts.map(({ jsonFragment }) => jsonFragment).join(""));
      assert.deepEqual(section === "contract" ? exact.executionContract : exact, expected,
        "no objective, criterion or stop condition is truncated to fit the initial brief");
    }
    assert.deepEqual({ task, resolved }, before);
    assert.deepEqual(taskBootstrapContext(task, resolved, undefined, () => { throw new Error("observer unavailable"); }), bootstrap);
  });

  await assertContractCase("REQ-111/112: consultant model baseline omits only listed bodies and Manager presentation", () => {
    const { task, resolved } = taskInstructionFixture();

    /** Builds a closed Task projection with both retained decision fields and removable repeated bodies. */
    const item = (id) => ({ id, key: id, version: 7, level: "task", state: "CLOSED", title: "Exact résumé",
      parentId: "feature", iterationId: "iteration", dependencyWorkItemIds: ["dependency"],
      assignedTo: { kind: "agent", id: "C1" }, waitReason: "exact reason", reconciliationRequired: false,
      description: "Repeated Task body", executionContract: task.executionContract,
      correspondence: { threadRoute: "thread" }, progress: { percent: 100 },
      checks: [{ key: "acceptance", state: "passed" }], evidence: [{ id: "evidence:1" }],
      submissions: [{ artifactRefs: ["artifact:handoff"], summary: "Use exact handoff" }],
      latestResolution: { summary: "accepted" } });
    task.projectBaseline = { schemaVersion: "project-continuity-v1", canonicalPayloadHash: "sha256:source",
      asOfPosition: "7", truncated: true, retrieval: { instructions: "Fetch exact work-item coordinates" },
      fullArtifactRoutes: ["work-item:task", "work-item:dependency"],
      jira: { asOfPosition: "7", truncated: true, items: [item("task"), item("dependency")], reviewFindings: [{ findingId: "F1", generation: 3 }] },
      materialUpdates: [{ summary: "Exact answer" }], statusView: { claims: ["Manager status"] },
      };
    const before = structuredClone({ task, resolved });
    const view = taskModelContext(task, resolved);
    assert.deepEqual({ task, resolved }, before, "canonical state is untouched");
    assert.deepEqual(view.resolvedContext, resolved, "linked Requirement inputs stay exact");
    assert.deepEqual(view.executionContract, task.executionContract);
    const baseline = view.projectBaseline;
    assert.equal(baseline.sourceCanonicalPayloadHash, "sha256:source");
    assert.equal(baseline.statusView, undefined);
    for (let index = 0; index < 2; index++) {
      const { description, executionContract, correspondence, progress, ...kept } = task.projectBaseline.jira.items[index];
      assert.deepEqual(baseline.jira.items[index], kept);
    }
    for (const key of ["retrieval", "fullArtifactRoutes", "materialUpdates", "asOfPosition", "truncated"])
      assert.deepEqual(baseline[key], task.projectBaseline[key]);
    assert.deepEqual(baseline.jira.reviewFindings, task.projectBaseline.jira.reviewFindings);
    const { canonicalPayloadHash, ...payload } = baseline;
    assert.equal(canonicalPayloadHash, `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`);
  });

  await assertContractCase("REQ-106: absent consultant baseline does not create or infer project data", () => {
    const { task, resolved } = taskInstructionFixture();
    assert.deepEqual(taskModelContext(task, resolved), { ...task, resolvedContext: resolved });
    task.projectBaseline = { materialUpdates: [{ summary: "Exact project fact" }] };
    assert.deepEqual(taskModelContext(task, resolved).projectBaseline, task.projectBaseline, "no omission without retrieval");
  });

  await assertContractCase("REQ-106/111: one exact contract retains Manager provenance and every unique source field", () => {
    const { task, resolved } = taskInstructionFixture();
    task.managerTask = { ...structuredClone(task.executionContract), assignedByAgentId: "M1", kind: "implementation",
      summary: "Exact résumé title", inputAttachments: [{ attachmentId: "attachment:1" }] };
    resolved.acceptanceCriteria = [...task.executionContract.acceptanceCriteria];
    resolved.requirements = ["Cedar is 12 per unit; 3 days. Birch is 8; 5 days."];
    const before = structuredClone({ task, resolved });
    const view = taskModelContext(task, resolved);
    assert.deepEqual({ task, resolved }, before);
    assert.deepEqual(view.executionContract, task.executionContract);
    assert.deepEqual(view.managerTask, { assignedByAgentId: "M1", kind: "implementation", summary: "Exact résumé title",
      inputAttachments: [{ attachmentId: "attachment:1" }] });
    assert.equal(view.resolvedContext.acceptanceCriteria, undefined);
    assert.equal(view.resolvedContext.acceptanceCriteriaRef, "executionContract.acceptanceCriteria");
    assert.deepEqual(view.resolvedContext.requirements, resolved.requirements);
    for (const value of task.executionContract.acceptanceCriteria)
      assert.equal(JSON.stringify(view).split(value).length - 1, 1);
  });

  await assertContractCase("REQ-111: differing, reordered, empty, Unicode and legacy contracts are never silently reconciled", () => {
    for (const criteria of [[], ["Different criterion"], ["Résumé"], ["Resume\u0301"],
      ["Report any failed checks without concealing them.", "The requested result works and is usable."]]) {
      const { task, resolved } = taskInstructionFixture();
      task.managerTask = { ...task.executionContract, acceptanceCriteria: criteria, assignedByAgentId: "M1" };
      resolved.acceptanceCriteria = criteria;
      const view = taskModelContext(task, resolved);
      assert.deepEqual(view.managerTask.acceptanceCriteria, criteria);
      assert.deepEqual(view.resolvedContext.acceptanceCriteria, criteria);
    }
    const { task, resolved } = taskInstructionFixture();
    task.managerTask = { ...task.executionContract, assignedByAgentId: "M1" };
    delete task.executionContract;
    assert.deepEqual(taskModelContext(task, resolved), { ...task, resolvedContext: resolved });
  });

  await assertContractCase("REQ-112: optional nested review/deliberation contracts deduplicate only structural equals", () => {
    const { task, resolved } = taskInstructionFixture();
    task.executionContract.deliberation = { sessionId: "room", topic: "Exact topic", participantAgentIds: ["C1", "C2"] };
    task.managerTask = { ...task.executionContract, deliberation: { topic: "Exact topic", participantAgentIds: ["C1", "C2"], sessionId: "room" }, assignedByAgentId: "M1" };
    assert.equal(taskModelContext(task, resolved).managerTask.deliberation, undefined);
    task.managerTask.deliberation.participantAgentIds = ["C2", "C1"];
    assert.deepEqual(taskModelContext(task, resolved).managerTask.deliberation, task.managerTask.deliberation);
  });
}
