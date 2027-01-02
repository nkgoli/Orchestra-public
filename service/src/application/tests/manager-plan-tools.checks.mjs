// Verifies the Agent's plan tools (ADR-311/312): drafting in Phase 0, filing one task per character under it, the phase rules, phase review and the human-only decisions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { v5 as uuid } from "uuid";
import { registerManagerCommandTools } from "../../../../integrations/acp/managed-runtime/manager-commands.mjs";
import { FakeEventStore, FakeProjectDesignFactory, FakeProjectPlanFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { ApprovalService, ManagerHierarchyCommandJournalService, ManagerJiraCommandService, ProjectPlanCommandService, ProjectPlanService,
  WorkItemService, EventStoreWorkItemRelationshipAuthorizer, flatTaskRequests, flatTaskRequestFor, managerPlanOverview,
  MANAGER_PLAN_GUIDANCE, MANAGER_HUMAN_PLAN_GUIDANCE, MANAGER_TASK_OUTCOME_GUIDANCE,
  projectPlanBrowserChecks, projectPlanReviewDesignDocuments, projectPlanReviewDesignNames, projectPlanReviewDesigns, projectWorkPlan } from "../../../dist/application/index.js";
import { phaseProof } from "../../../dist/application/project-plan-evidence.js";
import { ManagerMcpService } from "../../../dist/application/manager-mcp-service.js";
import { featureAssignments } from "../../../dist/application/feature-checkout.js";
import { ManagerMcpController } from "../../../dist/application/manager-mcp-controller.js";
import { managerContextOverview } from "../../../dist/application/manager-context-view.js";
import { DEFAULT_ADJUSTABLE_LIMITS, ProjectPlanError, SelfApprovalError, limitAmount, parseProjectDesignDocument } from "../../../dist/domain/index.js";
import { buildDiagnosticRecord } from "../../../dist/infrastructure/diagnostics/diagnostic-record.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const workAuthority = { tenantId: "tenant-1", projectId: "project-1", workspaceId: "workspace-1", aclSnapshotId: "acl-1",
  retentionPolicyId: "retention-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation-1", classification: ["internal"],
  permissions: ["workItem:write", "workItem:assign", "workItem:projectLeadClose"] };
const authority = { tenantId: "tenant-1", projectId: "project-1", subjectId: "manager-context:1", actorId: "lead",
  sourceMessageId: "message-1", attemptId: "attempt-1", correlationId: "correlation-1", classification: ["internal"], validate: async () => {} };
const turn = { sourceMessageId: "message-1", attemptId: "attempt-1", contextReceiptId: "receipt-1", contextReceiptHash: "a".repeat(64), inputAttachments: [] };
const human = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "human", id: "human:owner" }, correlationId: "correlation:human", classification: ["internal"] };

/** The Agent's tools over one event store shared by Tasks, the plan and approvals; a test may record their plan traces or break a plan command. */
function fixture({ projectRepository, planTrace, planOverrides, reports, closed = [], afterStageSubmission, readPhaseMode = async () => undefined } = {}) {
  const events = new FakeEventStore();
  let sequence = 0;
  let tick = 0;
  const clock = { now: () => new Date(Date.parse("2026-09-28T12:00:00.000Z") + (tick++) * 1000).toISOString() };
  const eventIds = { nextId: () => `plan-event-${++sequence}` };
  const workItems = new WorkItemService({ events, clock, eventIds, relationshipAuthorizer: new EventStoreWorkItemRelationshipAuthorizer(events) });
  const journal = new ManagerHierarchyCommandJournalService({ events, clock, eventIds, digest });
  const jira = new ManagerJiraCommandService({ workItems, hierarchyJournal: journal,
    executor: { assign: async () => { throw new Error("Tests record dispatch without launching a provider"); } }, now: clock.now, digest, uuid: value => uuid(value, uuid.URL) });
  const approvals = new ApprovalService({ events, clock, eventIds });
  const plans = new ProjectPlanCommandService({ plans: new ProjectPlanService({ events, clock, eventIds, digest }), approvals, clock, digest,
    permitsPhaseDefault: async () => afterStageSubmission !== undefined });
  const project = { id: "project-1", name: "Emberfall", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager" },
    consultants: [{ id: "artist", name: "Artist", role: "Artist" }, { id: "writer", name: "Writer", role: "Writer" }] } };
  /** The Work projection the Agent reads: each Task with its request, phase and planned task. */
  const projectJira = async () => {
    const feed = await events.readProjectFeed({ tenantId: "tenant-1", projectId: "project-1", limit: 10_000 });
    const items = [];
    for (const [id, request] of flatTaskRequests(feed.events)) {
      const state = await workItems.read(id, workAuthority);
      items.push({ id, version: state.version, key: state.key, level: "task", title: state.titleRef.replace(/^title:/u, ""), description: "",
        state: state.lifecycle, waitKind: state.waitKind, attention: state.attention, reconciliationRequired: false, assignedTo: null,
        parentId: null, request: flatTaskRequestFor(request, state.planTask?.taskKey),
        // ADR-350: a test may give a Task the work report its owner submitted.
        submissions: reports?.has(state.titleRef.replace(/^title:/u, ""))
          ? [{ id: `submission:${id}`, summary: "Done.", artifactRefs: [], checkRefs: [], evidenceRefs: [], risks: [], submittedAt: "2026-09-28T12:30:00.000Z",
            workReport: reports.get(state.titleRef.replace(/^title:/u, "")) }]
          : structuredClone(state.submissions ?? []),
        latestResolution: state.resolutions.at(-1) === undefined ? null : { code: state.resolutions.at(-1).code } });
    }
    return { asOfPosition: "0", truncated: false, items: [...items, ...closed] };
  };
  const context = async () => ({ jira: await projectJira(), materialUpdates: [], outputFiles: [], projectPlan: await plans.read("tenant-1", "project-1") });
  /** stop_work's Task actions: cancel, then settle the cancelled Task. */
  const actions = async (_project, sourceId, list) => {
    const receipts = [];
    for (const action of list) {
      const base = { workItemId: action.workItemId, expectedVersion: action.expectedVersion,
        idempotencyKey: `${sourceId}:${action.clientRef}`, idempotencyFingerprint: JSON.stringify(action) };
      const result = action.action === "cancel" ? await workItems.cancel({ ...base, effectsReconciled: action.effectsReconciled }, workAuthority)
        : await workItems.projectLeadClose({ ...base, downstreamAcknowledged: true, reasonRef: action.reason }, workAuthority);
      receipts.push({ status: ["appended", "deduplicated"].includes(result.append.status) ? "committed" : "rejected", currentVersion: result.requestedState.version });
    }
    return receipts;
  };
  const controllerPlans = planOverrides === undefined ? plans : { read: plans.read.bind(plans), edit: plans.edit.bind(plans),
    propose: plans.propose.bind(plans), submitStage: plans.submitStage.bind(plans), ...planOverrides };
  const controller = new ManagerMcpController({ digest, project: async () => project, workItems, jira, plans: controllerPlans, overviewContext: context, taskList: async () => (await context()).jira, delegationContext: async () => {
      const current = await context();
      if (!projectRepository) return current;
      return { ...current, projectRepository, checkoutSources: await Promise.all(current.jira.items.map(async item => ({
        state: await workItems.read(item.id, workAuthority), request: item.request,
      }))) };
    },
    authority: () => workAuthority, receipts: async () => [], activate: () => {}, prepareRetry: async () => {}, respond: async () => "reply", actions,
    readPhaseMode, afterStageSubmission, ...(planTrace === undefined ? {} : { planTrace }) });
  const service = new ManagerMcpService({ journal, digest, execute: (...args) => controller.execute(...args) });
  let request = 0;
  /** One Agent tool call with a fresh request identity unless one is given. */
  const call = (command, args, requestId = `request-${++request}`) => service.command(authority, turn, command, { requestId, arguments: args });
  /** ADR-393: the same call from the Agent's human session, which reads the plan while project coordination changes it. */
  const humanCall = (command, args, requestId = `request-${++request}`) => service.command({ ...authority, sessionKind: "human" }, turn, command,
    { requestId, arguments: args });
  /** The Agent drops every open Task with stop_work, so nothing filed is left running. */
  const stopOpenWork = async () => {
    for (const item of (await projectJira()).items.filter(({ state }) => state !== "CLOSED" && state !== "CANCELLED")) {
      const stopped = await call("stop_work", { workItemId: item.id, expectedVersion: item.version, reason: "Dropped for this round.", effectsReconciled: true });
      assert.equal(stopped.status, "recorded");
    }
  };
  return { events, workItems, approvals, plans, project, projectJira, context, call, humanCall, stopOpenWork };
}

/** One small request under a phase: a single Task that owns its own folder. */
function roundOf(fixtures, stageId, ref, extra = {}) {
  const { planTaskId: _sheet, ...assignment } = fixtures.characterDelegation().assignments[0];
  return fixtures.characterDelegation(stageId, "writer", { title: `Round ${ref}`, assignments: [{ ...assignment, ref, paths: [`proto/${ref}/`], ...extra }] });
}

/** Run plan tool, phase review and decision contracts. */
export async function verifyContract() {
  const fixtures = new FakeProjectPlanFactory();
  await assertContractCase("Only compatible feature writers inherit a checkout across requests", async () => {
    const old = "feature-" + "1".repeat(32), fresh = "request-" + "2".repeat(32);
    const git = { repositoryId: "game", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work", ownedPaths: ["src/ui"] };
    const incoming = { kind: "implementation", action: "work", artifactPolicy: "workspaceChanges", git: { ...git, sharedCheckout: fresh } };
    const state = { id: "old", lifecycle: "CLAIMED", attention: "NORMAL", waitKind: "NONE", submissions: [],
      executionContract: { ...incoming, git: { ...git, ownedPaths: ["src/api"], sharedCheckout: old } } };
    const choose = (changes = {}, stage = "phase-1", assignment = incoming) =>
      featureAssignments("phase-1", [assignment], [{ request: { stageId: stage }, state: { ...state, ...changes } }], fresh)[0].git.sharedCheckout;
    assert.equal(choose(), old);
    assert.notEqual(choose({}, "phase-2"), old);
    for (const changes of [{ lifecycle: "CANCELLED" }, { lifecycle: "VERIFYING" }, { waitKind: "REVIEW" },
      { attention: "BLOCKED" }, { reconciliationRequired: true }, { submissions: [{ id: "rejected" }] }]) {
      assert.notEqual(choose(changes), old);
    }
    const completed = { lifecycle: "CLOSED", submissions: [{ id: "sealed" }], resolutions: [{ code: "COMPLETED" }] };
    assert.equal(choose(completed), old);
    assert.notEqual(choose({ ...completed, resolutions: [{ code: "FAILED" }] }), old);
    for (const overrides of [{ repositoryGeneration: 2 }, { repositoryId: "different" }, { baseCommit: "b".repeat(40) },
      { ownedPaths: undefined }, { ownedPaths: ["src/"] }, { historyPolicy: "rewrite" }, { targetRef: "refs/heads/main" }]) {
      assert.notEqual(choose({}, "phase-1", { ...incoming, git: { ...incoming.git, ...overrides } }), old);
    }
    const output = { ...incoming, artifactPolicy: "projectOutput", taskDependencyWorkItemIds: ["old"] };
    assert.equal(choose({}, "phase-1", output), fresh, "a solo Output writer has no peer tools");
    assert.ok(featureAssignments("phase-1", [output, { ...output, clientRef: "sound" }], [], fresh)
      .every(task => task.git.sharedCheckout === "feature-" + "2".repeat(32)));
    assert.notEqual(choose({ ...completed, executionContract: { ...state.executionContract, artifactPolicy: "projectOutput" } },
      "phase-1", output), old, "sealed Output dependencies never authorize reusing a raw Output directory");
  });
  await assertContractCase("A feature spans requests, isolates conflicting claims and preserves replay", async () => {
    const projectRepository = { repositoryId: "game", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository, readPhaseMode: async () => "oneShot" });
    await f.call("plan_edit", { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Build a garden" }] });
    const delegate = async (ref, path, extra = {}) => {
      const args = roundOf(fixtures, "phase-0", ref, { kind: "design", artifactPolicy: "workspaceChanges", paths: [path], ...extra });
      const reply = await f.call("delegate_work", args, "assign-" + ref);
      const state = await f.workItems.read(reply.taskIds[0], workAuthority);
      return state.executionContract.git.sharedCheckout;
    };
    const first = await delegate("tree", "src/tree/");
    assert.match(first, /^feature-[0-9a-f]{32}$/u);
    assert.equal(await delegate("pond", "src/pond/"), first, "disjoint owners share one feature");
    assert.notEqual(await delegate("shade", "SRC/Tree/leaf.ts"), first, "a case alias cannot bypass ownership");
    assert.match(await delegate("gate", "src/gate", { completion: "managerReview" }), /^request-/u);
    assert.equal(await delegate("tree", "src/tree/"), first);
    assert.equal((await f.projectJira()).items.length, 4);
  });

  await assertContractCase("PM-135: phase proof uses latest delivery checks, preserves review and replays after evidence changes", async () => {
    const criterion = "The player opens the gate";
    const scene = "scene-mcp:v1:" + "f".repeat(64);
    const check = { name: "creative-3d", required: true, files: ["gate.glb"], outcome: "passed", referenceId: scene };
    const report = { taskId: "gate", attemptId: "attempt-gate", inputDigest: "input", workspaceDigest: "result",
      files: [{ path: "gate.glb", referenceId: "file:gate", digest: "digest" }], checks: [check] };
    const submission = { id: "delivery", submittedAt: "2026-09-28T12:00:00Z", checkRefs: [scene], evidenceRefs: ["file:gate"], workReport: report };
    const item = { id: "gate", key: "TASK-GATE", level: "task", state: "CLOSED", latestResolution: { code: "COMPLETED" },
      request: { requestId: "request-gate", stageId: "gate" }, executionContract: { artifactPolicy: "projectOutput",
        acceptanceCriteria: [criterion] }, checks: [], submissions: [submission, { ...submission, id: "latest", workReport: undefined }] };
    const phase = { id: "gate", gate: "agent", doneWhen: [] };
    const legacy = { ...item, submissions: [{ ...submission, workReport: undefined, checkRefs: ["old"] }] };
    assert.equal(phaseProof(phase, [], [legacy], digest), undefined);
    assert.equal(phaseProof(phase, [], [{ ...item, submissions: [submission] }], digest).checks, 1);
    assert.throws(() => phaseProof(phase, [], [item], digest), /lacks a current passing/u);
    const repair = { ...item, id: "repair", key: "TASK-REPAIR", request: { stageId: "gate", requestId: "fix", fixOf: "request-gate" },
      executionContract: { artifactPolicy: "evidenceOnly", acceptanceCriteria: [] },
      submissions: [{ ...submission, submittedAt: "2026-09-28T12:01:00Z", workReport: { ...report, taskId: "repair" } }] };
    assert.equal(phaseProof(phase, [], [item, repair], digest).checks, 1);
    const stale = { ...repair, submissions: [{ ...repair.submissions[0], submittedAt: "2026-09-28T11:59:00Z" }] };
    const sibling = { ...item, id: "sibling", key: "TASK-SIBLING" };
    const checked = { ...item, submissions: [submission] };
    const refused = (items, criteria = []) => assert.throws(() => phaseProof(phase, criteria, items, digest),
      error => error.code === "PLAN_STAGE_EVIDENCE_REQUIRED");
    refused([item, stale]);
    refused([{ ...item, reconciliationRequired: true }, repair]);
    refused([{ ...item, checks: [{ required: true, state: "FAILED" }] }, repair]);
    refused([item, sibling, repair]); // A batch fix cannot silently attest to every delivery.
    const targeted = { ...repair, submissions: [{ ...repair.submissions[0], workReport: {
      ...repair.submissions[0].workReport, checks: [{ ...check, name: "Verified TASK-GATE and TASK-SIBLING together" }] } }] };
    assert.equal(phaseProof(phase, [], [item, sibling, targeted], digest).checks, 1);
    assert.equal(phaseProof(phase, [], [{ ...legacy, checks: [{ required: true, state: "PASSED" }] }], digest), undefined);

    const nativeRef = "design:v1:checkout:3:" + "d".repeat(64);
    const nativeCheck = { ...check, name: "Saved screens", referenceId: nativeRef, files: [] };
    const nativeReport = { ...report, taskId: "screens", files: [], checks: [nativeCheck] };
    const nativeSubmission = { ...submission, submittedAt: "2026-09-28T12:01:00Z",
      workReport: nativeReport, checkRefs: [nativeRef], evidenceRefs: [] };
    const design = { ...repair, id: "screens", workKind: "design", submissions: [nativeSubmission],
      executionContract: { artifactPolicy: "workspaceChanges", acceptanceCriteria: [] } };
    assert.equal(phaseProof(phase, [], [design], digest).checks, 1);
    const output = { ...design, executionContract: { ...design.executionContract, artifactPolicy: "projectOutput" } };
    refused([output]); // A real Output submission needs its files.
    const reportOnly = { ...output, submissions: [{ ...nativeSubmission, workReport: { ...nativeReport, reportOnly: true } }] };
    assert.equal(phaseProof(phase, [], [reportOnly], digest).checks, 1);
    refused([item, reportOnly]);
    refused([item, design]); // A native design cannot act as the linked repair for a game build.
    refused([{ ...design, workKind: "implementation" }]);
    refused([{ ...design, submissions: [{ ...nativeSubmission, workReport: undefined }] }]);
    refused([{ ...design, submissions: [{ ...nativeSubmission, checkRefs: [] }] }]);
    for (const edit of [{ kind: "browser" }, { name: "visual-layout" }, { name: "creative-3d" }, { outcome: "failed" }]) {
      refused([{ ...design, submissions: [{ ...nativeSubmission,
        workReport: { ...nativeReport, checks: [{ ...nativeCheck, ...edit }] } }] }]);
    }

    const unbound = { ...checked, submissions: [{ ...submission, workReport: { ...report,
      checks: [{ ...check, files: [] }] } }] };
    refused([unbound]);
    const commit = { ...unbound, executionContract: { ...unbound.executionContract, artifactPolicy: "workspaceChanges" },
      submissions: [{ ...submission, workReport: { ...unbound.submissions[0].workReport,
        repositoryChanges: { mode: "commit", commitSha: "a".repeat(40) } } }] };
    assert.equal(phaseProof(phase, [], [commit], digest).checks, 1);
    const other = { criterion: "A different phase outcome", met: true };
    refused([checked], [other]);
    refused([checked], [{ ...other, note: "See TASK-GATE and TASK-MISSING." }]);
    refused([checked], [{ ...other, note: "See TASK-GATE-BACKUP." }]);
    const linked = [{ ...other, note: "See TASK-GATE for the checked model." }];
    assert.equal(phaseProof(phase, linked, [checked], digest).criteria.length, 1);
    assert.equal(phaseProof(phase, linked, [item, repair], digest).criteria.length, 1);
    assert.equal(phaseProof(phase, [{ criterion, met: true }], [item, repair], digest).criteria.length, 1);
    assert.equal(phaseProof({ ...phase, gate: "human" }, [{ criterion, met: false }], [item], digest), undefined);
    // A later check may supplement a complete delivery without becoming its selected proof.
    // Cite its observations in the summary, even if every check in that Task is file-backed.
    const supplemental = { ...repair, request: { stageId: "gate", requestId: "test" }, dependencyWorkItemIds: ["gate"] };
    const mixed = { ...other, note: "TASK-GATE and TASK-REPAIR and TASK-MISSING. Private details." };
    const citationFailure = (items, claims) => {
      let message;
      assert.throws(() => phaseProof(phase, claims, items, digest), error => {
        message = error.message;
        return error.code === "PLAN_STAGE_EVIDENCE_REQUIRED";
      });
      return message;
    };
    const correction = citationFailure([checked, supplemental], [linked[0], mixed, other]);
    assert.match(correction, /criteria\[1\]\.note cites ineligible TASK-REPAIR, TASK-MISSING\./u);
    assert.match(correction, /criteria\[2\]\.note needs a Task key/u);
    assert.match(correction, /Eligible Task keys for this phase are TASK-GATE\./u);
    assert.doesNotMatch(correction, /criteria\[0\]|Private details|gate\.glb|A different phase outcome|verify the tested files/u);
    const substituted = citationFailure([item, repair], [mixed]);
    assert.match(substituted, /criteria\[0\]\.note cites ineligible TASK-MISSING\./u);
    assert.match(substituted, /Eligible Task keys for this phase are TASK-GATE, TASK-REPAIR\./u);
    assert.equal(phaseProof(phase, [{ ...other, note: "TASK-REPAIR" }], [item, repair], digest).checks, 1);
    assert.deepEqual(phaseProof(phase, linked, [checked, supplemental], digest), phaseProof(phase, linked, [checked], digest));

    const extra = supplemental.submissions[0];
    const acceptance = { ...check, name: "acceptance", referenceId: "owner-check:" + "b".repeat(64), files: [] };
    const test = { ...supplemental, submissions: [{ ...extra, checkRefs: [...extra.checkRefs, acceptance.referenceId],
      workReport: { ...extra.workReport, checks: [acceptance, check] } }] };
    const f = fixture({ closed: [item, test] });
    const get = () => f.plans.read("tenant-1", "project-1");
    await f.call("plan_edit", { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Build a gate" },
      { op: "addStage", id: "gate", title: "Gate", doneWhen: [criterion] }] });
    await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    await f.plans.decideStage(human, { expectedVersion: 2, stageId: "phase-0", approvalId: (await get()).review.approvalId,
      decision: "approve", idempotencyKey: "accept-gate-plan" });
    const claim = { expectedVersion: 3, stageId: "gate", summary: "Ready", criteria: [{ criterion, met: true, note: "Opened" }] };
    const reject = async (args = claim) => {
      const refused = await f.call("submit_stage", args);
      assert.equal(refused.code, "PLAN_STAGE_EVIDENCE_REQUIRED");
      assert.match(refused.instruction, /latest Task reports/u);
      assert.equal((await get()).review, undefined);
    };
    await reject(); // A positive-looking reference outside the latest report is not proof.
    item.submissions.pop();
    check.outcome = "failed";
    await reject();
    check.outcome = "passed";
    submission.evidenceRefs = [];
    await reject();
    submission.evidenceRefs = ["file:gate"];
    await reject({ ...claim, criteria: [] });
    await reject({ ...claim, criteria: [...claim.criteria, ...claim.criteria] });
    const citation = await f.call("submit_stage", { ...claim, criteria: [{ ...claim.criteria[0], note: mixed.note }] });
    assert.equal(citation.code, "PLAN_STAGE_EVIDENCE_REQUIRED");
    assert.match(citation.instruction, /criteria\[0\]\.note cites ineligible TASK-REPAIR, TASK-MISSING\./u);
    assert.match(citation.instruction, /Eligible Task keys for this phase are TASK-GATE\./u);
    assert.match(citation.instruction, /summary.*submit_stage.*new requestId.*No new Task or recheck/u);
    assert.doesNotMatch(citation.instruction, /Private details|missing evidence|linked fix/u);
    assert.equal((await get()).review, undefined);
    const corrected = { ...claim, summary: "TASK-REPAIR also checked the gate.",
      criteria: [{ ...claim.criteria[0], note: "Opened in TASK-GATE" }] };
    const receipt = await f.call("submit_stage", corrected, "verified-gate");
    assert.equal(receipt.action, "stageSubmitted");
    const { review } = await get();
    assert.equal(review.proof.sceneReceipts, 1);
    assert.equal(review.proof.criteria[0].criterion, criterion);
    assert.match(review.proof.criteria[0].digest, /^[a-f0-9]{64}$/u);
    assert.equal(JSON.stringify(review.proof).includes("gate.glb"), false);
    await f.plans.decideStage(human, { expectedVersion: 4, stageId: "gate", approvalId: review.approvalId,
      decision: "approve", idempotencyKey: "accept-gate" });
    item.submissions = [];
    assert.deepEqual(await f.call("submit_stage", corrected, "verified-gate"), receipt);
    assert.deepEqual((await get()).stages.at(-1).completion.proof, review.proof);
  });

  await assertContractCase("PM-135: preserve decision provenance and surface omitted constraints on large plans", async () => {
    const project = fixture();
    await project.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const plan = await project.plans.read("tenant-1", "project-1");
    const decisions = [
      { at: "2026-10-01T01:00:00Z", by: "human", text: "Use blue" },
      { at: "2026-10-01T02:00:00Z", by: "agent", text: "Reusable styles" },
      { at: "2026-10-01T03:00:00Z", by: "human", byDefault: true, text: "Phase 0 approved by default" },
      { at: "2026-10-01T04:00:00Z", by: "human", text: "Use red instead" },
    ];
    const jira = await project.projectJira();
    const summary = managerPlanOverview({ ...plan, decisions, guardrails: ["Do not publish"] }, jira);
    assert.deepEqual(summary.decisions, decisions.slice(-3));
    assert.equal(summary.omittedDecisions, 1);
    assert.deepEqual(summary.guardrails, ["Do not publish"]);
    assert.equal(summary.omittedGuardrails, undefined);
    assert.equal(summary.omittedPhases, undefined);
    const packed = managerPlanOverview({ ...plan, decisions, guardrails: Array(8).fill("界".repeat(160)) }, jira);
    assert.deepEqual(packed.decisions.at(-1), decisions.at(-1));
    assert.ok(packed.omittedGuardrails > 0);
    assert.equal(packed.omittedGuardrails + packed.guardrails.length, 8);
    assert.ok(Buffer.byteLength(JSON.stringify(packed)) <= 2048);
  });

  await assertContractCase("PM-135: dense phases retain guardrails and count every omitted planned and filed Task", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const plan = await f.plans.read("tenant-1", "project-1");
    const jira = await f.projectJira();
    const stages = [{ ...plan.stages[0], doneWhen: ["Build", "Verify", "Submit"],
      tasks: Array.from({ length: 16 }, (_, index) => ({ id: `implementation-${index}`, owner: "team",
        title: `Implement and verify role ${index}`, doneWhen: "Tests pass",
        after: index === 0 ? [] : [`implementation-${index - 1}`] })) }];
    const dense = { ...plan, stages, guardrails: ["Keep publication on hold", "Do not change the model"],
      decisions: [{ at: "2026-10-01T04:00:00Z", by: "human", text: "Local checks only" }] };
    const summary = managerPlanOverview(dense, jira);
    assert.deepEqual(summary.guardrails, dense.guardrails);
    assert.deepEqual(summary.decisions, dense.decisions);
    const phase = summary.active[0];
    assert.ok(phase.omittedTasks > 0);
    assert.equal(phase.tasks.length + phase.omittedTasks, 16);
    assert.equal(phase.omittedFiledTasks, undefined);
    assert.equal(summary.omittedDecisions, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 2048);
    assert.match(MANAGER_PLAN_GUIDANCE, /Before delegating, use plan_read if omitted guardrails, phases or Tasks/u);
    const items = Array.from({ length: 11 }, (_, index) => ({ id: `task:${index}`, version: 2, title: "Build",
      state: "IN_PROGRESS", request: { stageId: stages[0].id, requestId: "request" } }));
    const withFiled = managerPlanOverview(dense, { ...jira, items }).active[0];
    assert.equal(withFiled.filedTasks.length + withFiled.omittedFiledTasks, items.length);
    const parallel = managerPlanOverview({ ...dense, stages: [
      { ...stages[0], completion: { at: "2026-10-01T04:00:00Z", by: "human", summary: "Done", artifacts: [] } },
      ...Array.from({ length: 11 }, (_, index) => ({ ...stages[0], id: `phase-${index + 1}`, after: [],
        tasks: [], doneWhen: ["界".repeat(80)] })),
    ] }, jira);
    assert.equal(parallel.omittedPhases + parallel.phases.length, 12);
    assert.equal(parallel.omittedActivePhases + parallel.active.length, 11);
    assert.ok(Buffer.byteLength(JSON.stringify(parallel)) <= 2048);
  });

  await assertContractCase("PM-135/UI-171/FR-TOOL-001: in Phase 0 the Agent drafts the plan and files one task per character under it", async () => {
    const f = fixture();
    const empty = await f.call("plan_read", {});
    assert.equal(empty.plan, null);
    assert.match(empty.guidance, /plan_edit\(expectedVersion 0\)/u);
    // ADR-472: first drafts, existing plans and playbook adaptations share the outcome rule.
    assert.ok(empty.guidance.includes(MANAGER_TASK_OUTCOME_GUIDANCE));
    const drafted = await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    assert.equal(drafted.status, "recorded");
    assert.equal(drafted.action, "created");
    assert.deepEqual(drafted.plan.phases.map(({ phase, id, status }) => [phase, id, status]),
      [[0, "phase-0", "active"], [1, "mechanics", "next"], [2, "features", "later"], [3, "build", "later"]]);
    const planned = await f.call("plan_edit", { expectedVersion: 1, ops: fixtures.characterTaskOps() });
    assert.equal(planned.plan.version, 2);
    // One call, one assignment per character.
    const filed = await f.call("delegate_work", fixtures.characterDelegation("phase-0", "artist"));
    assert.equal(filed.status, "committed");
    assert.equal(filed.taskIds.length, 5);
    const jira = await f.projectJira();
    assert.deepEqual(jira.items.map(({ request }) => [request.stageId, request.planTaskId]).sort(),
      ["ash", "bishop", "moss", "slime", "wyrm"].map(ref => ["phase-0", `${ref}-sheet`]));
    const read = await f.call("plan_read", {});
    const phase0 = read.phases[0];
    assert.equal(phase0.rounds, 1);
    assert.equal(phase0.filedTasks.length, 5);
    assert.deepEqual(phase0.tasks.map(({ id }) => id), ["design", "ash-sheet", "moss-sheet", "slime-sheet", "bishop-sheet", "wyrm-sheet"]);
    assert.equal(read.guidance, MANAGER_PLAN_GUIDANCE);
    // ADR-326: the Agent keeps a phase's subagents busy without spending rounds.
    assert.match(MANAGER_PLAN_GUIDANCE, /work you file while its Tasks still run joins the current round/u);
    assert.ok(read.guidance.includes(MANAGER_TASK_OUTCOME_GUIDANCE));
    // The overview carries a bounded plan block with the active phase in full.
    const overview = managerContextOverview(await f.context(), { projectId: "project-1", manager: f.project.team.manager, consultants: f.project.team.consultants });
    assert.equal(overview.plan.active[0].id, "phase-0");
    assert.deepEqual(overview.plan.active[0].rounds, { used: 1, limit: 3 });
    assert.equal(overview.plan.active[0].filedTasks.length, 5);
    assert.ok(new TextEncoder().encode(JSON.stringify(overview.plan)).length <= 2048);
    assert.ok(new TextEncoder().encode(JSON.stringify(overview)).length <= limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "agentOverviewKib"));
    assert.equal(overview.planGuidance, MANAGER_PLAN_GUIDANCE);
  });

  await assertContractCase("PM-135/FR-TOOL-001: plan tools return typed rejections and never file work for a missing phase or a You task", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps([{ op: "addTask", stageId: "phase-0", id: "cast", title: "Choose the cast", owner: "you" }]) });
    const stale = await f.call("plan_edit", { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Other" }] });
    assert.deepEqual([stale.status, stale.code, stale.statusCode], ["rejected", "PLAN_VERSION_CONFLICT", 409]);
    const long = await f.call("plan_edit", { expectedVersion: 1, ops: [{ op: "addTask", stageId: "phase-0", id: "x", title: "A".repeat(33) }] });
    assert.deepEqual([long.code, long.statusCode], ["PLAN_TEXT_TOO_LONG", 400]);
    const invalid = await f.call("plan_edit", { expectedVersion: 1, ops: [
      { op: "addTask", stageId: "phase-0", id: "b", title: "Do it", doneWhen: ["private text"] },
      { op: "addStage", id: "c", title: "Next", doneWhen: "private text" },
      { op: "recordDecision", text: "done", privateField: "secret" },
    ] });
    assert.equal(invalid.code, "PLAN_EDIT_INVALID");
    assert.match(invalid.instruction, /ops\[0\].*one string.*ops\[1\].*8 strings.*ops\[2\].*allowed fields/u);
    assert.doesNotMatch(invalid.instruction, /private|secret/u);
    const missing = await f.call("delegate_work", fixtures.characterDelegation("art", "artist"));
    assert.deepEqual([missing.status, missing.code], ["rejected", "MANAGER_TOOL_STAGE_NOT_FOUND"]);
    const yours = fixtures.characterDelegation("phase-0", "artist", { assignments: [{ ...fixtures.characterDelegation().assignments[0], planTaskId: "cast" }] });
    assert.equal((await f.call("delegate_work", yours)).code, "MANAGER_TOOL_PLAN_TASK_INVALID");
    const unphased = fixtures.characterDelegation();
    delete unphased.stageId;
    assert.equal((await f.call("delegate_work", unphased)).code, "MANAGER_TOOL_PLAN_TASK_INVALID");
    assert.equal((await f.projectJira()).items.length, 0);
    const notActive = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission({ stageId: "mechanics" }) });
    assert.equal(notActive.code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
  });

  await assertContractCase("One shot separates routine plan readiness from the human approval decision", async () => {
    let mode = "oneShot";
    const f = fixture({ readPhaseMode: async () => mode });
    const draft = await f.call("plan_edit", { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Build a game" },
      { op: "addStage", id: "play", title: "Play" }] });
    const criteria = async () => (await f.call("plan_read", {})).phases[0].doneWhen;
    const original = ["You approve the plan: the goal, the phases and their tasks."];
    const ready = ["The plan covers the goal, the phases and their tasks."];
    assert.deepEqual(draft.planning, { stageId: "phase-0", gate: "human", explicitReview: false, doneWhen: ready });
    assert.deepEqual(await criteria(), ready);
    const saved = await f.plans.read("tenant-1", "project-1");
    assert.deepEqual(saved.stages[0].doneWhen, original);
    assert.deepEqual(managerPlanOverview(saved, await f.projectJira(), undefined, mode).active[0].doneWhen, ready);
    assert.match((await f.call("get_playbook", { playbookId: "game" })).playbook.phases[0].doneWhen[0], /^The plan covers/u);
    mode = "guided";
    assert.deepEqual(await criteria(), original);
    mode = "oneShot";
    const custom = ["You approve the plan: wait until I review the budget."];
    await f.call("plan_edit", { expectedVersion: 1, ops: [{ op: "updateStage", stageId: "phase-0", doneWhen: custom }] });
    assert.deepEqual(await criteria(), custom);
  });

  await assertContractCase("Only the first edit includes confirmed opening criteria and preserves explicit stops", async () => {
    for (const mode of ["guided", "oneShot", "unavailable"]) {
      let reads = 0;
      const f = fixture({ readPhaseMode: async () => {
        reads++;
        if (mode === "unavailable") throw Error("mode unavailable");
        return mode;
      } });
      const args = { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Build a game" },
        { op: "setGate", stageId: "phase-0", gate: "human", approvalBasis: "userRequestedStop" }] };
      const draft = await f.call("plan_edit", args, "initial-plan");
      assert.equal(draft.action, "created");
      assert.deepEqual(await f.call("plan_edit", args, "initial-plan"), draft);
      if (mode === "unavailable") assert.equal(draft.planning, undefined);
      else {
        assert.equal(draft.planning.explicitReview, true);
        assert.deepEqual(draft.planning.doneWhen, ["You approve the plan: the goal, the phases and their tasks."]);
      }
      const edit = await f.call("plan_edit", { expectedVersion: 1, ops: [{ op: "setGoal", goal: "Build a new game" }] });
      assert.equal(edit.planning, undefined);
      assert.equal(reads, 1);
    }
  });

  await assertContractCase("A lost early design reply can be reconciled without duplicating the goal or asset Task", async () => {
    const f = fixture({ readPhaseMode: async () => "oneShot" });
    const tools = new Map();
    let loseReply = true;
    registerManagerCommandTools({ registerTool: (name, definition, call) => tools.set(name, { ...definition, call }) }, {
      sessionKind: "project", base: "http://127.0.0.1:43210", token: "fixture",
      fetchImpl: async (url, { body }) => {
        const { requestId, arguments: args } = JSON.parse(body);
        const command = url.pathname.split("/").at(-1);
        const result = await f.call(command, args, requestId);
        if (command === "delegate_work" && loseReply) {
          loseReply = false;
          throw new Error("Lost response after dispatch");
        }
        return Response.json(result);
      },
    });
    const tool = tools.get("delegate_work");
    const input = { ...roundOf(fixtures, "phase-0", "tree", { kind: "design", artifactPolicy: "projectOutput",
      title: "Model the garden tree", instructions: "Create a tree in Blender and save output/tree.blend.",
      acceptanceCriteria: ["A tree model"], evidenceRequirements: ["Verify the saved .blend file"] }),
      requestId: "make-tree", startPlanning: { goal: "Create a private garden" } };
    const args = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, tool.inputSchema[key].parse(value)]));
    const send = async () => JSON.parse((await tool.call(args)).content[0].text);
    const interrupted = await send();
    assert.equal(interrupted.planningReceipt.version, 1);
    assert.equal(interrupted.next, undefined);
    assert.match(interrupted.delegationInstruction, /Check the assignment receipt/u);
    assert.equal((await f.projectJira()).items.length, 1);
    const retry = await send();
    assert.equal(retry.status, "committed", JSON.stringify(retry));
    assert.equal(retry.planningReceipt.requestId, interrupted.planningReceipt.requestId);
    assert.equal((await f.projectJira()).items.length, 1);
    assert.equal((await f.plans.read("tenant-1", "project-1")).version, 1);
  });

  await assertContractCase("A new One shot can start a real design while drafting, never implementation or a stale request", async () => {
    let mode = "guided";
    const f = fixture({ readPhaseMode: async () => mode });
    const draft = { expectedVersion: 0, openDesign: true, ops: [{ op: "setGoal", goal: "Create a private garden" }] };
    assert.equal((await f.call("plan_edit", draft)).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.equal(await f.plans.read("tenant-1", "project-1"), undefined);
    mode = "oneShot";
    const receipt = await f.call("plan_edit", draft, "draft");
    assert.equal(receipt.designOpening, true);
    assert.equal(receipt.plan.accepted, false);
    const request = kind => ({ ...roundOf(fixtures, "phase-0", "tree", { kind, artifactPolicy: "projectOutput" }),
      designPlanVersion: receipt.plan.version });
    assert.equal((await f.call("delegate_work", request("implementation"))).code, "MANAGER_TOOL_HANDOFF_INVALID");
    mode = "guided";
    assert.equal((await f.call("delegate_work", request("design"))).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.equal((await f.projectJira()).items.length, 0);
    mode = "oneShot";
    const created = await f.call("delegate_work", request("design"), "tree");
    assert.equal(created.status, "committed", JSON.stringify(created));
    const edited = await f.call("plan_edit", { expectedVersion: 1,
      ops: [{ op: "addStage", id: "grow", title: "Garden", doneWhen: ["The tree grows"] }] });
    assert.equal(edited.plan.version, 2);
    assert.deepEqual(await f.call("delegate_work", request("design"), "tree"), created);
    assert.equal((await f.call("delegate_work", request("design"))).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.equal((await f.projectJira()).items.length, 1);
    assert.equal((await f.plans.read("tenant-1", "project-1")).acceptedAt, undefined);
  });

  await assertContractCase("A planning handoff honors Guided, explicit stops and changes between receipts", async () => {
    let mode = "guided";
    const f = fixture({ readPhaseMode: async () => mode, afterStageSubmission: async (_project, plan, stageId) =>
      (await f.plans.decideStage(human, { expectedVersion: plan.version, stageId, approvalId: plan.review.approvalId,
        decision: "approve", byDefault: { minutes: 0, oneShot: true }, idempotencyKey: "opening" })).state });
    const ops = [{ op: "setGoal", goal: "Make a private game" },
      { op: "addStage", id: "build", title: "Private game", doneWhen: ["The game opens"] }];
    await f.call("plan_edit", { expectedVersion: 0, ops });
    const opening = { expectedVersion: 1, ...fixtures.stageSubmission(), handoffStageId: "build" };
    assert.equal((await f.call("submit_stage", opening)).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.equal((await f.plans.read("tenant-1", "project-1")).version, 1);
    mode = "oneShot";
    const receipt = await f.call("submit_stage", opening, "open");
    assert.equal(receipt.oneShotHandoff, true);
    assert.deepEqual(receipt.handoffCriteria, ["The game opens"]);
    mode = "guided";
    assert.deepEqual(await f.call("submit_stage", opening, "open"), receipt, "the earlier receipt survives a mode change");
    const work = { ...roundOf(fixtures, "build", "private", { kind: "implementation", artifactPolicy: "projectOutput" }),
      openingPlanVersion: receipt.plan.version };
    assert.equal((await f.call("delegate_work", work)).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.equal((await f.projectJira()).items.length, 0);
    mode = "oneShot";
    const held = fixture({ readPhaseMode: async () => mode });
    await held.call("plan_edit", { expectedVersion: 0, ops: [...ops,
      { op: "setGate", stageId: "phase-0", gate: "human", approvalBasis: "userRequestedStop" }] });
    const review = await held.call("submit_stage", opening);
    assert.equal(review.action, "stageSubmitted");
    assert.equal(review.oneShotHandoff, undefined);
    assert.equal(review.handoffCriteria, undefined);
    assert.equal((await held.projectJira()).items.length, 0);
  });

  await assertContractCase("An opening batch honors dependencies saved in the plan even without explicit request edges", async () => {
    const f = fixture({ readPhaseMode: async () => "oneShot", afterStageSubmission: async (_project, plan, stageId) =>
      (await f.plans.decideStage(human, { expectedVersion: plan.version, stageId, approvalId: plan.review.approvalId,
        decision: "approve", byDefault: { minutes: 0, oneShot: true }, idempotencyKey: "open" })).state });
    const ops = [{ op: "setGoal", goal: "Build an offline exhibit" },
      { op: "addStage", id: "build", title: "Exhibit", doneWhen: ["All parts open"] },
      { op: "addTask", stageId: "build", id: "intro", title: "Introduction" },
      { op: "addTask", stageId: "build", id: "guide", title: "Visitor guide", after: ["intro"] },
      { op: "addTask", stageId: "build", id: "credits", title: "Credits" }];
    await f.call("plan_edit", { expectedVersion: 0, ops });
    const receipt = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission(), handoffStageId: "build" });
    assert.equal(receipt.oneShotHandoff, true);
    assert.equal(receipt.handoffCriteria, undefined);
    const request = (...ids) => ({ ...roundOf(fixtures, "build", "exhibit"), openingPlanVersion: receipt.plan.version,
      assignments: ids.map(id => roundOf(fixtures, "build", id ?? "unnamed", { planTaskId: id, kind: "implementation",
        artifactPolicy: "projectOutput" }).assignments[0]) });
    for (const batch of [request("intro", "guide"), request("guide"), request("intro", undefined)]) {
      assert.equal((await f.call("delegate_work", batch)).code, "MANAGER_TOOL_PLAN_TASK_INVALID");
      assert.equal((await f.projectJira()).items.length, 0);
    }
    const result = await f.call("delegate_work", request("intro", "credits"));
    assert.equal(result.status, "committed", JSON.stringify(result));
    assert.equal(result.taskIds.length, 2);
  });

  await assertContractCase("PM-104: One shot keeps an interactive private preview available without a phase stop", async () => {
    let modeReads = 0;
    const f = fixture({
      readPhaseMode: async id => {
        assert.equal(id, "project-1");
        modeReads++;
        return "oneShot";
      },
      afterStageSubmission: async (_project, plan, stageId, sourceMessageId) => {
        assert.equal(sourceMessageId, turn.sourceMessageId, "inline delivery belongs to the live turn");
        return (await f.plans.decideStage(human, {
          expectedVersion: plan.version, stageId, approvalId: plan.review.approvalId,
          decision: "approve", byDefault: { minutes: 0, oneShot: true }, idempotencyKey: "continue-" + stageId,
        })).state;
      },
    });
    const preview = { op: "addStage", id: "preview", title: "Realism and private Review",
      goal: "Let me interact with the game and give feedback before approving the project.",
      doneWhen: ["The private build opens in Review"] };
    const goal = { op: "setGoal", goal: "Make a playable aquarium" };
    const unqualified = { expectedVersion: 0, ops: [goal, { ...preview, gate: "human" }] };
    const rejected = await f.call("plan_edit", unqualified, "ambiguous-stop");
    assert.equal(rejected.code, "PLAN_APPROVAL_BASIS_REQUIRED");
    assert.match(rejected.instruction, /private preview or feedback.*omit gate.*new requestId/u);
    assert.deepEqual(await f.call("plan_edit", unqualified, "ambiguous-stop"), rejected);
    assert.equal(await f.plans.read("tenant-1", "project-1"), undefined, "the rejected batch does not write the goal or stage");
    const draft = await f.call("plan_edit", { expectedVersion: 0, ops: [goal, preview] });
    assert.equal(draft.action, "created");
    assert.equal(modeReads, 2, "one mode lookup per new request, none for command replay");
    const plan = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission(), handoffStageId: preview.id });
    assert.equal(plan.plan.activeStageId, preview.id);
    assert.equal(plan.oneShotHandoff, true);
    assert.equal(plan.plan.version, 3);
    const stale = await f.call("delegate_work", { ...roundOf(fixtures, preview.id, "stale"), openingPlanVersion: 2 });
    assert.equal(stale.code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    const result = await f.call("submit_stage", { expectedVersion: plan.plan.version, ...fixtures.stageSubmission({
      stageId: preview.id, summary: "The game is playable in Review.", artifacts: ["index.html"],
      criteria: [{ criterion: preview.doneWhen[0], met: true, note: "Opened the private preview" }],
    }) });
    assert.equal(result.action, "stageApproved");
    assert.equal(result.oneShotHandoff, undefined);
    const saved = await f.plans.read("tenant-1", "project-1");
    assert.equal(saved.review, undefined);
    assert.equal(saved.stages.at(-1).completion.byDefault, true);
    assert.deepEqual(saved.stages.at(-1).completion.artifacts, ["index.html"]);

    // A follow-up can use the existing game without reopening its phase or changing the plan.
    const investigation = { title: "Investigate restart", objective: "Explain why keyboard restart fails.",
      assignments: [{ ref: "check", profileId: "writer", kind: "test", artifactPolicy: "evidenceOnly",
        title: "Check keyboard restart", instructions: "Reproduce keyboard restart without editing the game.",
        acceptanceCriteria: ["Report the observed behavior"], evidenceRequirements: ["Reproduction steps"] }] };
    const closed = await f.call("delegate_work", { ...investigation, stageId: preview.id });
    assert.equal(closed.code, "MANAGER_TOOL_STAGE_DONE");
    const filed = await f.call("delegate_work", investigation);
    assert.equal(filed.status, "committed");
    assert.equal(filed.taskIds.length, 1);
    const { items } = await f.projectJira();
    assert.deepEqual(items.map(({ request }) => [request.stageId, request.planTaskId]), [[undefined, undefined]]);
    assert.deepEqual(await f.plans.read("tenant-1", "project-1"), saved);

    // A new playable area still follows the normal change and acceptance path.
    await f.stopOpenWork();
    const extension = await f.call("plan_propose", { expectedVersion: saved.version, summary: "Add a coral reef",
      ops: [{ op: "addStage", id: "reef", title: "Coral reef", goal: "Explore the reef", doneWhen: ["Players can visit the reef"] }] });
    assert.equal(extension.action, "changeProposed");
    const proposed = await f.plans.read("tenant-1", "project-1");
    const accepted = await f.plans.decideProposal(human, { expectedVersion: proposed.version, proposalId: proposed.proposal.id,
      decision: "accept", idempotencyKey: "accept-reef" });
    assert.equal(accepted.state.activeStageId, "reef");
    assert.deepEqual(accepted.state.stages.slice(0, -1), saved.stages);
  });

  await assertContractCase("PM-104: an automatic review remains visible without prompting the Manager to ask the human", async () => {
    let mode = "oneShot";
    const f = fixture({ readPhaseMode: async () => mode, afterStageSubmission: async () => "continuing" });
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const receipt = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.match(receipt.attention, /processing the review/u);
    assert.deepEqual(receipt.plan.waitingOnYou, []);
    const plan = await f.plans.read("tenant-1", "project-1");
    const overview = async () => managerPlanOverview(plan, await f.projectJira(), undefined, mode);
    const read = await f.call("plan_read", {});
    assert.equal(read.reviews[0].stageId, "phase-0");
    assert.deepEqual(read.waitingOnYou, []);
    assert.deepEqual((await overview()).waitingOnYou, []);
    mode = "guided";
    assert.equal((await f.call("plan_read", {})).waitingOnYou.length, 1);
    assert.equal((await overview()).waitingOnYou.length, 1);
  });

  await assertContractCase("PM-104: a pending status read cannot suppress a decision or prompt the Manager to resubmit", async () => {
    const f = fixture({ readPhaseMode: async () => "oneShot", afterStageSubmission: async () => "pending" });
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps([
      { op: "setGate", stageId: "phase-0", gate: "human", approvalBasis: "userRequestedStop" },
    ]) });
    const receipt = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.match(receipt.attention, /do not ask for routine approval or resubmit/iu);
    assert.equal(receipt.plan.waitingOnYou.length, 1);
    assert.equal((await f.call("plan_read", {})).waitingOnYou.length, 1);
  });

  await assertContractCase("PM-104: a One shot approval basis applies to one manual gate and never grants approval", async () => {
    const f = fixture({ readPhaseMode: async () => "oneShot" });
    const stop = { op: "setGate", stageId: "phase-0", gate: "human" };
    const manual = { op: "addStage", id: "release", title: "Authorize release", gate: "human", approvalBasis: "requiredAuthorization" };
    const draft = change => f.call("plan_edit", { expectedVersion: 0, ops: [
      { op: "setGoal", goal: "Prepare a private build" }, manual, change,
    ] });
    assert.equal((await draft(stop)).code, "PLAN_APPROVAL_BASIS_REQUIRED");
    assert.equal((await draft({ ...stop, approvalBasis: "feedback" })).code, "PLAN_APPROVAL_BASIS_INVALID");
    assert.equal((await draft({ ...stop, gate: "agent", approvalBasis: "userRequestedStop" })).code, "PLAN_APPROVAL_BASIS_INVALID");
    assert.equal((await draft({ ...stop, approvalBasis: "userRequestedStop" })).action, "created");
    const saved = await f.plans.read("tenant-1", "project-1");
    assert.ok(saved.stages.every(s => s.explicitReview && !Object.hasOwn(s, "approvalBasis")));
    const pending = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.equal(pending.action, "stageSubmitted");
    assert.match(pending.attention, /waits for the human/u);
    const review = (await f.plans.read("tenant-1", "project-1")).review;
    await f.plans.decideStage(human, { expectedVersion: 2, stageId: "phase-0", approvalId: review.approvalId,
      decision: "approve", idempotencyKey: "approve-plan" });
    const propose = op => f.call("plan_propose", { expectedVersion: 3, summary: "Add license review", ops: [op] });
    const license = { op: "addStage", id: "license", title: "License review", gate: "human" };
    assert.equal((await propose(license)).code, "PLAN_APPROVAL_BASIS_REQUIRED");
    assert.equal((await propose({ ...license, approvalBasis: "userRequestedStop" })).action, "changeProposed");
    const proposal = (await f.plans.read("tenant-1", "project-1")).proposal;
    assert.deepEqual(proposal.ops, [license]);
    const accepted = await f.plans.decideProposal(human, { expectedVersion: 4, proposalId: proposal.id, decision: "accept", idempotencyKey: "approve-change" });
    assert.equal(accepted.state.stages.at(-1).explicitReview, true);
  });

  await assertContractCase("PM-104: Guided and legacy drafts still accept existing human gates", async () => {
    for (const mode of ["guided", undefined]) {
      const f = fixture({ readPhaseMode: async () => mode });
      const draft = await f.call("plan_edit", { expectedVersion: 0, ops: [
        { op: "addStage", id: "demo", title: "Demo", gate: "human" },
      ] });
      assert.equal(draft.action, "created");
      assert.equal((await f.plans.read("tenant-1", "project-1")).stages.at(-1).explicitReview, true);
    }
  });

  await assertContractCase("PM-104: One shot returns the advanced plan to the Manager and never asks for a second decision", async () => {
    let decisions = 0;
    const f = fixture({ afterStageSubmission: async (project, plan, stageId) => {
      assert.equal(project.id, f.project.id);
      decisions++;
      return (await f.plans.decideStage(human, { expectedVersion: plan.version, stageId, approvalId: plan.review.approvalId,
        decision: "approve", byDefault: { minutes: 0, oneShot: true }, idempotencyKey: "one-shot-test" })).state;
    } });
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const submit = () => f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() }, "routine-checkpoint");
    const receipt = await submit();
    assert.equal(receipt.action, "stageApproved");
    assert.equal(receipt.plan.version, 3);
    assert.equal(receipt.plan.accepted, true);
    assert.equal(receipt.plan.activeStageId, "mechanics");
    assert.doesNotMatch(receipt.attention, /waits for|tell them what to review/i);
    assert.equal((await submit()).plan.version, 3);
    assert.equal(decisions, 1);
  });

  await assertContractCase("PM-104/PM-135: submitting Phase 0 parks the human's approval, which the Agent can never decide", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: [...fixtures.gamePlanOps(), ...fixtures.characterTaskOps()] });
    const submitted = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.equal(submitted.action, "stageSubmitted");
    assert.match(submitted.attention, /waits for the human's approval/u);
    assert.deepEqual(submitted.plan.waitingOnYou, ["Approve Phase 0: Planning, or ask for another round"]);
    const again = await f.call("submit_stage", { expectedVersion: 2, ...fixtures.stageSubmission() });
    assert.equal(again.code, "MANAGER_TOOL_STAGE_IN_REVIEW");
    const plan = await f.plans.read("tenant-1", "project-1");
    const approval = await f.approvals.load("tenant-1", plan.review.approvalId);
    assert.equal(approval.status, "PENDING");
    assert.equal(approval.requesterId, "lead");
    assert.equal(approval.parkedAction.kind, "completeProjectStage");
    assert.equal(approval.parkedAction.requestedAction, "Approve Phase 0: Planning and accept the plan");
    assert.equal(approval.parkedAction.subject, "Phase 0: Planning is ready for review");
    // Neither the Agent's identity on the approval nor on the plan can decide its own phase.
    await assert.rejects(f.approvals.decide({ aggregateId: approval.aggregateId, expectedVersion: approval.version, decision: "approve",
      actionHash: approval.actionHash, idempotencyKey: "self", idempotencyFingerprint: "self" },
    { ...human, actor: { kind: "agent", id: "lead" } }), SelfApprovalError);
    await assert.rejects(f.plans.decideStage({ ...human, actor: { kind: "agent", id: "lead" } }, { expectedVersion: 2, stageId: "phase-0",
      approvalId: approval.aggregateId, decision: "approve", idempotencyKey: "agent-approve" }),
    (error) => error instanceof ProjectPlanError && error.code === "PLAN_HUMAN_DECISION_REQUIRED");
    assert.equal((await f.approvals.load("tenant-1", approval.aggregateId)).status, "PENDING");
    // The human approves: the plan is accepted and Phase 1 starts. A retried click replays it.
    const decision = { expectedVersion: 2, stageId: "phase-0", approvalId: approval.aggregateId, decision: "approve",
      headCommit: "c".repeat(40), idempotencyKey: "human-approve-1" };
    const approved = await f.plans.decideStage(human, decision);
    assert.equal(approved.state.activeStageId, "mechanics");
    assert.equal(approved.state.stages[0].completion.headCommit, "c".repeat(40));
    const replay = await f.plans.decideStage(human, { ...decision, headCommit: "d".repeat(40) });
    assert.equal(replay.status, "deduplicated");
    assert.deepEqual(replay.state, approved.state);
    assert.equal((await f.approvals.load("tenant-1", approval.aggregateId)).outcome, "APPROVE_ONCE");
  });

  await assertContractCase("PM-135/REQ-104: after acceptance the Agent plans tasks directly and proposes structure; rounds restart on another round", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    const review = (await f.plans.read("tenant-1", "project-1")).review;
    await f.plans.decideStage(human, { expectedVersion: 2, stageId: "phase-0", approvalId: review.approvalId, decision: "approve", idempotencyKey: "approve-0" });
    const structural = await f.call("plan_edit", { expectedVersion: 3, ops: [{ op: "addStage", id: "polish", title: "Polish" }] });
    assert.equal(structural.code, "PLAN_CHANGE_NEEDS_PROPOSAL");
    const tasks = await f.call("plan_edit", { expectedVersion: 3, ops: [{ op: "addTask", stageId: "mechanics", id: "tuning", title: "Tuning table" }] });
    assert.equal(tasks.status, "recorded");
    const proposed = await f.call("plan_propose", { expectedVersion: 4, summary: "Add a polish phase", ops: [{ op: "addStage", id: "polish", title: "Polish" }] });
    assert.equal(proposed.action, "changeProposed");
    // Play mechanics is active, but its You task comes after the prototypes: the human is not asked before
    // they are built.
    assert.deepEqual(proposed.plan.waitingOnYou, ["Accept or decline the change: Add a polish phase"]);
    const proposalId = (await f.plans.read("tenant-1", "project-1")).proposal.id;
    const accepted = await f.plans.decideProposal(human, { expectedVersion: 5, proposalId, decision: "accept", idempotencyKey: "accept-1" });
    assert.equal(accepted.state.stages.at(-1).id, "polish");
    // ADR-326: work filed for Play mechanics while its first round still works joins that round; another round with feedback
    // then restarts the count.
    const round = (ref) => roundOf(fixtures, "mechanics", ref, ref === "one" ? { planTaskId: "prototypes" } : {});
    await f.call("delegate_work", round("one"));
    await f.call("delegate_work", round("two"));
    const rounds = async () => managerPlanOverview(await f.plans.read("tenant-1", "project-1"), await f.projectJira()).active[0].rounds.used;
    assert.equal(await rounds(), 1);
    assert.deepEqual((await f.projectJira()).items.map(({ request }) => [request.title, request.continuesRound]).sort(),
      [["Round one", undefined], ["Round two", true]]);
    // Filed, the prototypes are not built yet; the Agent's views ask the human to play them once their Task delivers them.
    assert.deepEqual((await f.call("plan_read", {})).waitingOnYou, []);
    const mechanics = await f.plans.read("tenant-1", "project-1");
    const asked = (state, code) => managerPlanOverview(mechanics, { asOfPosition: "1", truncated: false, items: [{ id: "task:built", key: "TASK-90",
      version: 3, title: "Build three greybox prototypes", state, latestResolution: code === undefined ? null : { code },
      request: { requestId: "request:built", stageId: "mechanics", planTaskId: "prototypes", filedAt: "2026-09-28T13:00:00.000Z" } }] }).waitingOnYou;
    assert.deepEqual(asked("VERIFYING"), []);
    assert.deepEqual(asked("CLOSED", "COMPLETED"), ["Your task: Play them and pick one"]);
    for (const code of ["WONT_DO", "FAILED", "SUPERSEDED"]) assert.deepEqual(asked("CLOSED", code), [], code);
    await f.stopOpenWork();
    // Stopped, the prototypes were not built, so the human is still not asked.
    assert.deepEqual((await f.call("plan_read", {})).waitingOnYou, []);
    const version = (await f.plans.read("tenant-1", "project-1")).version;
    assert.equal((await f.call("submit_stage", { expectedVersion: version, ...fixtures.stageSubmission({ stageId: "mechanics" }) })).action, "stageSubmitted");
    const submitted = await f.plans.read("tenant-1", "project-1");
    const returned = await f.plans.decideStage(human, { expectedVersion: submitted.version, stageId: "mechanics", approvalId: submitted.review.approvalId,
      decision: "anotherRound", feedback: "Make the jump snappier.", idempotencyKey: "round-3" });
    assert.equal(returned.state.decisions.at(-1).text, "Another round of Phase 1: Play mechanics: Make the jump snappier.");
    assert.equal(await rounds(), 0);
    assert.equal((await f.approvals.load("tenant-1", submitted.review.approvalId)).outcome, "REQUEST_CHANGES");
    await f.call("delegate_work", round("three"));
    assert.equal(await rounds(), 1);
  });

  await assertContractCase("P10PHASES-01/PM-135/ADR-359: the Agent works two unrelated phases side by side, and each waits for its own review", async () => {
    const f = fixture();
    const drafted = await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.parallelPlanOps() });
    assert.deepEqual(drafted.plan.phases.map(({ id, status }) => [id, status]),
      [["phase-0", "active"], ["art", "next"], ["backend", "next"], ["release", "later"]]);
    assert.deepEqual((await f.call("plan_read", {})).phases.map(({ id, after }) => [id, after]),
      [["phase-0", undefined], ["art", []], ["backend", []], ["release", ["art", "backend"]]]);
    // Nothing but Phase 0 takes work before the human accepts the plan.
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "art", "early"))).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    const planReview = (await f.plans.read("tenant-1", "project-1")).review;
    const accepted = await f.plans.decideStage(human, { expectedVersion: 2, stageId: "phase-0", approvalId: planReview.approvalId, decision: "approve", idempotencyKey: "approve-0" });
    assert.equal(accepted.state.activeStageId, "art");
    // Approving the plan starts Art and Backend together; Release waits for both.
    const filedArt = await f.call("delegate_work", roundOf(fixtures, "art", "sprites", { planTaskId: "sprites" }));
    const filedBackend = await f.call("delegate_work", roundOf(fixtures, "backend", "saves", { planTaskId: "saves" }));
    assert.deepEqual([filedArt.status, filedBackend.status], ["committed", "committed"]);
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "release", "installer"))).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    const overview = managerPlanOverview(await f.plans.read("tenant-1", "project-1"), await f.projectJira());
    assert.deepEqual(overview.active.map(({ id, rounds, filedTasks }) => [id, rounds.used, filedTasks.length]), [["art", 1, 1], ["backend", 1, 1]]);
    assert.deepEqual(overview.phases.map(({ id, status, after }) => [id, status, after]),
      [["phase-0", "done", undefined], ["art", "active", []], ["backend", "active", []], ["release", "next", ["art", "backend"]]]);
    // Backend's You task is asked while it runs, whatever Art is doing.
    assert.deepEqual(overview.waitingOnYou, ["Choose: Pick the save store"]);
    await f.stopOpenWork();
    // Art waits for the human while Backend keeps taking work; then Backend waits too.
    const version = async () => (await f.plans.read("tenant-1", "project-1")).version;
    const art = await f.call("submit_stage", { expectedVersion: await version(), ...fixtures.stageSubmission({ stageId: "art" }) });
    assert.equal(art.action, "stageSubmitted");
    assert.match(art.attention, /Phase 1: Art waits for the human's approval\..* Do not file more work for it meanwhile; Phase 2: Backend keeps taking work\./u);
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "art", "more"))).code, "MANAGER_TOOL_STAGE_IN_REVIEW");
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "backend", "scores"))).status, "committed");
    await f.stopOpenWork();
    const backend = await f.call("submit_stage", { expectedVersion: await version(), ...fixtures.stageSubmission({ stageId: "backend" }) });
    assert.equal(backend.action, "stageSubmitted");
    assert.doesNotMatch(backend.attention, /keeps taking work/u);
    const reviewing = await f.call("plan_read", {});
    assert.deepEqual(reviewing.reviews.map(({ stageId }) => stageId), ["art", "backend"]);
    // A phase in review asks nothing more of the human, as before.
    assert.deepEqual(reviewing.waitingOnYou, ["Approve Phase 1: Art, or ask for another round", "Approve Phase 2: Backend, or ask for another round"]);
    // The human approves each phase on its own; Release starts once both are done.
    const waiting = await f.plans.read("tenant-1", "project-1");
    assert.notEqual(waiting.reviews[0].approvalId, waiting.reviews[1].approvalId);
    const approveArt = await f.plans.decideStage(human, { expectedVersion: waiting.version, stageId: "art", approvalId: waiting.reviews[0].approvalId,
      decision: "approve", idempotencyKey: "approve-art" });
    assert.deepEqual(approveArt.state.reviews.map(({ stageId }) => stageId), ["backend"]);
    assert.equal((await f.call("plan_read", {})).phases[3].status, "next");
    const approveBackend = await f.plans.decideStage(human, { expectedVersion: approveArt.state.version, stageId: "backend",
      approvalId: waiting.reviews[1].approvalId, decision: "approve", idempotencyKey: "approve-backend" });
    assert.equal(approveBackend.state.reviews, undefined);
    const released = await f.call("plan_read", {});
    assert.deepEqual([released.activeStageIds, released.phases.map(({ status }) => status)], [["release"], ["done", "done", "done", "active"]]);
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "release", "installer"))).status, "committed");
  });

  await assertContractCase("PM-135/ADR-311: the Agent asks through a You task with choices; only the human answers, and the Agent sees the answer", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: [...fixtures.gamePlanOps(), ...fixtures.choiceTaskOps()] });
    const overview = async () => managerContextOverview(await f.context(), { projectId: "project-1", manager: f.project.team.manager,
      consultants: f.project.team.consultants }).plan;
    const style = async () => (await overview()).active[0].tasks.find(({ id }) => id === "art-style");
    assert.deepEqual((await f.call("plan_read", {})).waitingOnYou, ["Choose: Pick the art style"]);
    assert.deepEqual((await style()).choices, ["Cozy pastel", "Dark fantasy", "Retro 8-bit"]);
    // The Agent cannot answer for the human.
    const self = await f.call("plan_edit", { expectedVersion: 1, ops: [{ op: "completeTask", taskId: "art-style", choice: "Cozy pastel" }] });
    assert.deepEqual([self.status, self.code, self.statusCode], ["rejected", "PLAN_HUMAN_DECISION_REQUIRED", 403]);
    // The human answers; the Agent reads the answer, and nothing waits on the human any more.
    const answer = { expectedVersion: 1, ops: [{ op: "completeTask", taskId: "art-style", choice: "Retro 8-bit", note: "Chunky pixels" }], idempotencyKey: "answer-1" };
    const answered = await f.plans.edit(human, answer);
    assert.equal(answered.change, "Answered “Pick the art style”: Retro 8-bit (Chunky pixels).");
    assert.deepEqual((await style()).done, { choice: "Retro 8-bit", note: "Chunky pixels" });
    assert.deepEqual((await overview()).waitingOnYou, []);
    const replay = await f.plans.edit(human, answer);
    assert.deepEqual([replay.status, replay.change], ["deduplicated", answered.change]);
    // The Agent keeps the human's answer as given.
    const changed = await f.call("plan_edit", { expectedVersion: 2, ops: [{ op: "updateTask", taskId: "art-style", title: "Other" }] });
    assert.deepEqual([changed.code, changed.statusCode], ["PLAN_TASK_DONE", 409]);
  });

  await assertContractCase("PM-135/PM-125/FR-TOOL-001: the Agent reads a playbook and starts the plan from it, adapted to the goal, without filing work", async () => {
    const f = fixture();
    assert.match((await f.call("plan_read", {})).guidance, /adapting a playbook \(get_playbook\)/u);
    const listed = await f.call("get_playbook", {});
    assert.deepEqual(listed.playbooks.map(({ id }) => id), ["game", "app", "research-report", "existing-code"]);
    assert.deepEqual(listed.playbooks[0].phases, ["Planning", "Play mechanics", "App features", "Game implementation", "Polish"]);
    const game = await f.call("get_playbook", { playbookId: "game" });
    assert.equal(game.playbook.phases[1].tasks.find(({ owner }) => owner === "you").id, "pick-prototype");
    assert.ok(game.playbook.phases.flatMap(({ tasks }) => tasks).every(task => Object.keys(task).every(key => ["id", "title", "owner", "doneWhen", "after"].includes(key))));
    assert.match(game.guidance, /"op":"applyPlaybook","playbookId":"game"/u);
    assert.ok(game.guidance.includes(MANAGER_TASK_OUTCOME_GUIDANCE));
    assert.match(game.guidance, /One shot.*Keep You tasks only for decisions the human reserved or must make/u);
    assert.match((await f.call("plan_read", {})).guidance, /Never copy a default human gate/u);
    await assert.rejects(f.call("get_playbook", { playbookId: "novel" }), { orchestraReasonCode: "MANAGER_TOOL_PLAYBOOK_NOT_FOUND", statusCode: 404 });
    const started = await f.call("plan_edit", { expectedVersion: 0, ops: [...fixtures.playbookOps("game"), { op: "setGoal", goal: "A cozy farming game" },
      { op: "removeStage", stageId: "polish" }] });
    assert.equal(started.action, "created");
    assert.deepEqual(started.plan.phases.map(({ id }) => id), ["phase-0", "play-mechanics", "app-features", "game-build"]);
    assert.equal((await f.projectJira()).items.length, 0);
    const again = await f.call("plan_edit", { expectedVersion: 1, ops: fixtures.playbookOps("app") });
    assert.deepEqual([again.code, again.statusCode], ["PLAN_NOT_EMPTY", 409]);
    const unknown = await f.call("plan_edit", { expectedVersion: 1, ops: fixtures.playbookOps("novel") });
    assert.deepEqual([unknown.code, unknown.statusCode], ["PLAN_PLAYBOOK_NOT_FOUND", 404]);
    // Only the human starts a project already underway at a later phase.
    const midway = await f.call("plan_edit", { expectedVersion: 1, ops: [{ op: "startAt", stageId: "app-features" }] });
    assert.deepEqual([midway.code, midway.statusCode], ["PLAN_HUMAN_DECISION_REQUIRED", 403]);
    // The copied Phase 0 fits the overview's plan block in full. ADR-405: its style is chosen in the designs, before the plan.
    const overview = managerContextOverview(await f.context(), { projectId: "project-1", manager: f.project.team.manager, consultants: f.project.team.consultants });
    assert.equal(overview.plan.active[0].tasks.length, 3);
    assert.ok(new TextEncoder().encode(JSON.stringify(overview.plan)).length <= 2048);
  });

  await assertContractCase("P10DUALAGENT-03/ADR-393: the human session reads the plan and playbooks with its own guidance while project coordination changes the plan", async () => {
    const f = fixture();
    assert.deepEqual(await f.humanCall("plan_read", {}), { plan: null, guidance: `This project has no plan yet. ${MANAGER_HUMAN_PLAN_GUIDANCE}` });
    const listed = await f.humanCall("get_playbook", {});
    assert.deepEqual(listed.playbooks.map(({ id }) => id), ["game", "app", "research-report", "existing-code"]);
    assert.equal(listed.guidance, `Read one with get_playbook(playbookId). ${MANAGER_HUMAN_PLAN_GUIDANCE}`);
    const game = await f.humanCall("get_playbook", { playbookId: "game" });
    assert.deepEqual([game.playbook.id, game.guidance], ["game", MANAGER_HUMAN_PLAN_GUIDANCE]);
    assert.match(MANAGER_HUMAN_PLAN_GUIDANCE, /when they ask for a change, forward it with forward_to_project/u);
    await assert.rejects(f.humanCall("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() }),
      { orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED", statusCode: 403 });
    // Once project coordination drafts the plan, both sessions read the same facts.
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const coordinatorRead = await f.call("plan_read", {});
    const humanRead = await f.humanCall("plan_read", {});
    assert.deepEqual({ ...humanRead, guidance: null }, { ...coordinatorRead, guidance: null });
    assert.deepEqual([coordinatorRead.guidance, humanRead.guidance], [MANAGER_PLAN_GUIDANCE, MANAGER_HUMAN_PLAN_GUIDANCE]);
    // The human session's overview carries the plan without the coordinator's instructions for working it.
    const identity = { projectId: "project-1", manager: f.project.team.manager, consultants: f.project.team.consultants };
    const coordinatorView = managerContextOverview(await f.context(), identity);
    const humanView = managerContextOverview({ ...await f.context(), sessionKind: "human" }, identity);
    assert.deepEqual(humanView.plan, coordinatorView.plan);
    assert.deepEqual([coordinatorView.planGuidance, humanView.planGuidance], [MANAGER_PLAN_GUIDANCE, undefined]);
    assert.match(humanView.coordination, /changes the plan, diagrams and designs/u);
    assert.equal("journeyMode" in coordinatorView, false);
    assert.equal("journeyMode" in humanView, false);
    assert.match(coordinatorView.planGuidance, /Guided: work only the requested stage.*wait for the human before submitting an agent-gated stage/u);
    assert.match(coordinatorView.planGuidance, /One shot: omit gate on routine stages.*explicitly requires approval.*setGate/u);
    assert.match(coordinatorView.planGuidance, /advances routine phases immediately, including Phase 0.*unmet criteria or unresolved You tasks require review/u);
    for (const journeyMode of ["oneShot", "guided"]) {
      const context = { ...await f.context(), journeyMode };
      assert.equal(managerContextOverview(context, identity).journeyMode, journeyMode);
      assert.equal(managerContextOverview({ ...context, sessionKind: "human" }, identity).journeyMode, journeyMode);
    }
  });

  await assertContractCase("PM-135/ADR-311: stage work goes to an active phase within its round limit, and a phase is submitted only once its work has ended", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const filed = async () => (await f.projectJira()).items.length;
    // A later phase is locked while Phase 0 is active.
    const later = await f.call("delegate_work", roundOf(fixtures, "mechanics", "early"));
    assert.deepEqual([later.status, later.code, later.statusCode], ["rejected", "MANAGER_TOOL_STAGE_NOT_ACTIVE", 409]);
    // Three rounds fit Phase 0's limit. ADR-326: a round starts when the last one's work has ended.
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "one"))).status, "committed");
    await f.stopOpenWork();
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "two"))).status, "committed");
    await f.stopOpenWork();
    const third = await f.call("delegate_work", roundOf(fixtures, "phase-0", "three"), "round-three");
    // While the third round still works, more work joins it even at the limit, and a retried third replays its result.
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "joined"))).status, "committed");
    assert.deepEqual((await f.call("delegate_work", roundOf(fixtures, "phase-0", "three"), "round-three")).taskIds, third.taskIds);
    assert.equal(await filed(), 4);
    assert.equal((await f.call("plan_read", {})).phases[0].rounds, 3);
    // Its Tasks are still open: the phase is not submitted and no approval is parked.
    const open = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.deepEqual([open.code, open.statusCode], ["MANAGER_TOOL_STAGE_WORK_OPEN", 409]);
    const unchanged = await f.plans.read("tenant-1", "project-1");
    assert.deepEqual([unchanged.version, unchanged.review], [1, undefined]);
    await assert.rejects(f.approvals.load("tenant-1", `approval:plan:${digest(JSON.stringify(["project-1", "phase-0", 1]))}`), { name: "ApprovalNotFoundError" });
    // Once its work has ended a fourth round is refused, the phase is submitted, and no work is filed for it during the review.
    await f.stopOpenWork();
    const fourth = await f.call("delegate_work", roundOf(fixtures, "phase-0", "four"));
    assert.deepEqual([fourth.code, fourth.statusCode], ["MANAGER_TOOL_STAGE_ROUNDS_EXHAUSTED", 409]);
    assert.equal((await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() })).action, "stageSubmitted");
    const during = await f.call("delegate_work", roundOf(fixtures, "phase-0", "late"));
    assert.deepEqual([during.code, during.statusCode], ["MANAGER_TOOL_STAGE_IN_REVIEW", 409]);
    // After the human approves, the finished phase takes no work and the next one starts its own count.
    const review = (await f.plans.read("tenant-1", "project-1")).review;
    await f.plans.decideStage(human, { expectedVersion: 2, stageId: "phase-0", approvalId: review.approvalId, decision: "approve", idempotencyKey: "approve-0" });
    const done = await f.call("delegate_work", roundOf(fixtures, "phase-0", "after"));
    assert.deepEqual([done.code, done.statusCode], ["MANAGER_TOOL_STAGE_DONE", 409]);
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "mechanics", "one"))).status, "committed");
    assert.equal(await filed(), 5);
  });
  await assertContractCase("ADR-385: a request's one fix joins its phase and continues its round, so it fits when the rounds are used up but never during the review", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const rounds = [];
    for (const ref of ["one", "two", "three"]) {
      rounds.push(await f.call("delegate_work", roundOf(fixtures, "phase-0", ref)));
      await f.stopOpenWork();
    }
    const [one, two, three] = rounds;
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "four"))).code, "MANAGER_TOOL_STAGE_ROUNDS_EXHAUSTED");
    // The third round's fix leaves stageId out: it joins Phase 0 and continues the round, so the count stays at three.
    const { stageId: _phase, ...unstaged } = roundOf(fixtures, "phase-0", "fix-three");
    const fix = await f.call("delegate_work", { ...unstaged, fixes: three.requestId });
    assert.equal(fix.status, "committed", JSON.stringify(fix));
    const filed = (await f.projectJira()).items.find(({ id }) => id === fix.taskIds[0]);
    assert.deepEqual([filed.request.stageId, filed.request.continuesRound, filed.request.fixOf], ["phase-0", true, three.requestId]);
    assert.equal((await f.call("plan_read", {})).phases[0].rounds, 3, "a fix is not another round");
    // Naming the reviewed request's own phase is fine; naming another phase is refused.
    assert.equal((await f.call("delegate_work", { ...roundOf(fixtures, "phase-0", "fix-two"), fixes: two.requestId })).status, "committed");
    assert.equal((await f.call("delegate_work", { ...roundOf(fixtures, "mechanics", "fix-one"), fixes: one.requestId })).code, "MANAGER_TOOL_FIX_INVALID");
    // A fix never bypasses the human's phase review.
    await f.stopOpenWork();
    assert.equal((await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() })).action, "stageSubmitted");
    const during = await f.call("delegate_work", { ...unstaged, fixes: one.requestId });
    assert.deepEqual([during.code, during.statusCode], ["MANAGER_TOOL_STAGE_IN_REVIEW", 409]);
  });

  await assertContractCase("ADR-350/UI-131: the phase review shows the browser checks its Tasks reported, and the Agent is told which did not pass", async () => {
    const sha = (letter) => `sha256:${letter.repeat(64)}`;
    const report = { source: "taskOwner", taskId: "task", attemptId: "attempt", inputDigest: sha("a"), workspaceDigest: sha("b"),
      files: [{ path: ".playwright-mcp/start.png", digest: sha("c"), referenceId: "file:start" },
        { path: ".playwright-mcp/trace.zip", digest: sha("d"), referenceId: "file:trace" }],
      checks: [
        { name: "Start a run", outcome: "passed", details: "Clicked Start; the first level loaded.", files: [".playwright-mcp/start.png", ".playwright-mcp/trace.zip"],
          required: false, kind: "browser", referenceId: "owner-check:1" },
        { name: "unit tests", outcome: "passed", details: "All pass.", files: [], required: false, referenceId: "owner-check:2" },
        { name: "Pause menu", outcome: "failed", details: "Escape did nothing.", files: [], required: false, kind: "browser", referenceId: "owner-check:3" },
      ] };
    const f = fixture({ reports: new Map([["Build the start screen", report]]) });
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "start", { title: "Build the start screen" }))).status, "committed");
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "notes", { title: "Write the notes" }))).status, "committed");
    await f.stopOpenWork();
    const submitted = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.equal(submitted.action, "stageSubmitted");
    assert.match(submitted.attention, /The review shows the human 2 browser checks from this phase's Tasks, with their screenshots: 1 did not pass: Pause menu \(failed\)\.$/u);

    const jira = await f.projectJira();
    const task = jira.items.find(({ title }) => title === "Build the start screen");
    const projected = projectWorkPlan(await f.plans.read("tenant-1", "project-1"), jira, "lead");
    assert.deepEqual(projected.review.browserChecks, [
      { workItemId: task.id, task: "Build the start screen", name: "Start a run", outcome: "passed", details: "Clicked Start; the first level loaded.",
        screenshots: [{ sha256: "c".repeat(64), name: "start.png" }] },
      { workItemId: task.id, task: "Build the start screen", name: "Pause menu", outcome: "failed", details: "Escape did nothing.", screenshots: [] },
    ], "only browser checks, in report order, with the images they cite");
    assert.deepEqual(projectPlanBrowserChecks(jira.items, "mechanics"), [], "another phase's review shows none");
  });

  await assertContractCase("ADR-350: a phase whose Tasks ran no browser tests is submitted without that line", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    const submitted = await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() });
    assert.doesNotMatch(submitted.attention, /browser/u);
    assert.equal(projectWorkPlan(await f.plans.read("tenant-1", "project-1"), await f.projectJira(), "lead").review.browserChecks, undefined);
  });

  /** One recorded state of a design: its document at a revision, or its removal. */
  const designState = (name, version, savedAt, document) => ({ aggregateId: `design:${name}`, tenantId: "tenant-1", projectId: "project-1", name, version,
    ...(document === undefined ? {} : { document: parseProjectDesignDocument(document) }), savedAt, savedBy: { kind: "agent", id: "lead" },
    createdAt: "2026-09-28T10:00:00.000Z" });
  const screens = new FakeProjectDesignFactory();

  await assertContractCase("ADR-360 step 4: the phase review shows the design screens its Tasks cite, at the revision current when the phase was submitted", async () => {
    const f = fixture();
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "start", { title: "Build the title screen of Designs/emberfall" }))).status, "committed");
    await f.stopOpenWork();
    assert.equal((await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() })).action, "stageSubmitted");
    const plan = await f.plans.read("tenant-1", "project-1");
    const jira = await f.projectJira();
    const { submittedAt } = projectWorkPlan(plan, jira, "lead").review;
    const after = new Date(Date.parse(submittedAt) + 60_000).toISOString();
    const designs = [designState("emberfall", 1, "2026-09-28T11:00:00.000Z", screens.gameScreens({ title: "Emberfall sketch" })),
      designState("emberfall", 2, "2026-09-28T11:30:00.000Z", screens.gameScreens()),
      designState("emberfall", 3, after, screens.gameScreens({ title: "Emberfall, remade" })),
      designState("sign-in", 1, "2026-09-28T11:00:00.000Z", screens.signIn())];
    // The service reads the recorded states of only the designs a waiting review cites.
    assert.deepEqual(projectPlanReviewDesignNames(plan, jira.items), ["emberfall"]);
    assert.deepEqual(projectPlanReviewDesignNames(undefined, jira.items), []);
    // The Task names the title screen, so only that screen shows; the design as it stood at submission, with the newer revision noted.
    assert.deepEqual(projectWorkPlan(plan, jira, "lead", { designs }).review.designs,
      [{ name: "emberfall", title: "Emberfall screens", revision: 2, screens: [{ id: "title", title: "Title screen" }], latestRevision: 3 }]);
    // Without design history, or for a design removed after submission, the review says only what it can.
    assert.equal(projectWorkPlan(plan, jira, "lead").review.designs, undefined);
    assert.deepEqual(projectWorkPlan(plan, jira, "lead", { designs: [...designs.slice(0, 2), designState("emberfall", 3, after)] }).review.designs,
      [{ name: "emberfall", title: "Emberfall screens", revision: 2, screens: [{ id: "title", title: "Title screen" }], removed: true }]);
  });

  await assertContractCase("ADR-360 step 4: a review's designs come from its own phase's Tasks and plan text, existing designs only, at most four", () => {
    const plan = { stages: [
      { id: "phase-1", title: "Accounts", goal: "People sign in", doneWhen: ["The pages match Designs/sign-in"], tasks: [{ title: "Sign-in page", doneWhen: "Works" }] },
      { id: "phase-2", title: "Game", goal: "Play", doneWhen: [], tasks: [] },
    ] };
    const task = (id, stageId, title, criteria = []) => ({ id, key: id, title, description: "", request: { stageId, filedAt: `2026-09-28T12:0${id.at(-1)}:00.000Z` },
      executionContract: { acceptanceCriteria: criteria, evidenceRequirements: [], stopCondition: "" }, submissions: [] });
    const items = [task("task-1", "phase-1", "Build the account pages", ["Each page follows Designs/settings and Designs/later"]),
      task("task-2", "phase-2", "Build the HUD of Designs/emberfall")];
    const designs = [designState("sign-in", 1, "2026-09-28T11:00:00.000Z", screens.signIn()),
      designState("settings", 4, "2026-09-28T11:00:00.000Z", screens.gameScreens({ title: "Settings screens" })),
      designState("later", 1, "2026-09-28T13:00:00.000Z", screens.signIn()),
      designState("emberfall", 2, "2026-09-28T11:00:00.000Z", screens.gameScreens())];
    // Tasks' words come first, then the phase's plan text; naming no screen shows every screen; a design made after submission is left out.
    assert.deepEqual(projectPlanReviewDesigns(plan, items, "phase-1", "2026-09-28T12:30:00.000Z", designs).map(({ name, revision, screens: shown }) =>
      [name, revision, shown.map(({ id }) => id)]), [["settings", 4, ["title", "hud"]], ["sign-in", 1, ["sign-in"]]]);
    assert.deepEqual(projectPlanReviewDesigns(plan, items, "phase-2", "2026-09-28T12:30:00.000Z", designs).map(({ name, screens: shown }) =>
      [name, shown.map(({ id }) => id)]), [["emberfall", ["hud"]]]);
    assert.deepEqual(projectPlanReviewDesigns(plan, items, "phase-3", "2026-09-28T12:30:00.000Z", designs), []);
    const many = Array.from({ length: 6 }, (_, index) => `d-${index}`);
    assert.deepEqual(projectPlanReviewDesigns(plan, [task("task-3", "phase-2", many.map((name) => `Designs/${name}`).join(" "))], "phase-2",
      "2026-09-28T12:30:00.000Z", many.map((name) => designState(name, 1, "2026-09-28T11:00:00.000Z", screens.signIn()))).map(({ name }) => name),
      ["d-0", "d-1", "d-2", "d-3"]);
  });

  await assertContractCase("ADR-360 step 5: a browser check that cites a design screen shows it beside its screenshots, at the revision the review shows", async () => {
    const plan = { stages: [{ id: "phase-1", title: "Game", goal: "Play", doneWhen: [], tasks: [] }] };
    const sha = (letter) => `sha256:${letter.repeat(64)}`;
    const check = (name, details, index) => ({ name, outcome: "passed", details, files: [], required: false, kind: "browser", referenceId: `owner-check:${index}` });
    const report = { source: "taskOwner", taskId: "task-1", attemptId: "attempt", inputDigest: sha("a"), workspaceDigest: sha("b"), files: [], checks: [
      check("Title screen of Designs/emberfall", "Clicked Play; the first level loaded.", 1),
      check("HUD", "Matches Designs/emberfall: the score and hearts show.", 2),
      check("Sign in", "Compared with Designs/sign-in.", 3),
      check("Settings", "Every toggle saves.", 4),
      // Only browser checks name the screen they compared with.
      { name: "unit tests", outcome: "passed", details: "Designs/later passes.", files: [], required: false, referenceId: "owner-check:5" },
    ] };
    const items = [{ id: "task-1", key: "task-1", title: "Build the game screens", description: "", request: { stageId: "phase-1", filedAt: "2026-09-28T12:01:00.000Z" },
      executionContract: { acceptanceCriteria: [], evidenceRequirements: [], stopCondition: "" }, submissions: [{ workReport: report }] }];
    const designs = [designState("emberfall", 2, "2026-09-28T11:00:00.000Z", screens.gameScreens()),
      designState("sign-in", 1, "2026-09-28T11:00:00.000Z", screens.signIn()), designState("sign-in", 2, "2026-09-28T12:40:00.000Z"),
      designState("later", 1, "2026-09-28T11:00:00.000Z", screens.signIn())];
    const shown = projectPlanReviewDesignDocuments(plan, items, "phase-1", "2026-09-28T12:30:00.000Z", designs);
    // The checks alone cite these designs, so the review shows them, the one removed since as removed; a check's screens join the phase's.
    assert.deepEqual(shown.map(({ design }) => [design.name, design.screens.map(({ id }) => id), design.removed === true]),
      [["emberfall", ["title", "hud"], false], ["sign-in", ["sign-in"], true]]);
    // Each check names the screen its words name, by title or id, at the revision shown; a removed design and no citation name none.
    assert.deepEqual(projectPlanBrowserChecks(items, "phase-1", shown).map(({ name, design }) => [name, design]), [
      ["Title screen of Designs/emberfall", { name: "emberfall", title: "Emberfall screens", revision: 2, screen: { id: "title", title: "Title screen" } }],
      ["HUD", { name: "emberfall", title: "Emberfall screens", revision: 2, screen: { id: "hud", title: "In-game HUD" } }],
      ["Sign in", undefined], ["Settings", undefined]]);
    // A check that cites a design but names none of its screens compares with the design as a whole.
    const whole = { ...report, checks: [check("Looks right", "Follows Designs/emberfall.", 6)] };
    const plain = [{ ...items[0], submissions: [{ workReport: whole }] }];
    assert.deepEqual(projectPlanBrowserChecks(plain, "phase-1", projectPlanReviewDesignDocuments(plan, plain, "phase-1", "2026-09-28T12:30:00.000Z", designs))[0].design,
      { name: "emberfall", title: "Emberfall screens", revision: 2 });
    // Without the review's designs, no check names one.
    assert.ok(projectPlanBrowserChecks(items, "phase-1").every(({ design }) => design === undefined));

    // Through a submitted phase and the plan's projection: the service reads the design the checks alone cite, and pairs each check with it.
    const f = fixture({ reports: new Map([["Build the game screens", report]]) });
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() });
    assert.equal((await f.call("delegate_work", roundOf(fixtures, "phase-0", "screens", { title: "Build the game screens" }))).status, "committed");
    await f.stopOpenWork();
    assert.equal((await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission() })).action, "stageSubmitted");
    const submitted = await f.plans.read("tenant-1", "project-1");
    const jira = await f.projectJira();
    assert.deepEqual(projectPlanReviewDesignNames(submitted, jira.items), ["emberfall", "sign-in"]);
    const projected = projectWorkPlan(submitted, jira, "lead", { designs: designs.slice(0, 1) }).review;
    assert.deepEqual(projected.designs, [{ name: "emberfall", title: "Emberfall screens", revision: 2,
      screens: [{ id: "title", title: "Title screen" }, { id: "hud", title: "In-game HUD" }] }]);
    assert.deepEqual(projected.browserChecks.map(({ name, design }) => [name, design?.screen?.id]),
      [["Title screen of Designs/emberfall", "title"], ["HUD", "hud"], ["Sign in", undefined], ["Settings", undefined]]);
  });

  await assertContractCase("DIAGNOSTICS/ADR-311: the Agent's plan commands and refused phase work leave content-free traces keyed by its turn", async () => {
    const traces = [];
    const f = fixture({ planTrace: event => traces.push(event) });
    assert.equal((await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() }, "draft")).status, "recorded");
    // A replayed request returns its journaled result and records nothing new.
    await f.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() }, "draft");
    assert.equal((await f.call("plan_edit", { expectedVersion: 0, ops: [{ op: "setGoal", goal: "Secret goal text" }] })).code, "PLAN_VERSION_CONFLICT");
    assert.equal((await f.call("plan_edit", { expectedVersion: 1, ops: [{ op: "startAt", stageId: "mechanics" }] })).code, "PLAN_HUMAN_DECISION_REQUIRED");
    assert.equal((await f.call("delegate_work", fixtures.characterDelegation("mechanics", "artist"))).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.equal((await f.call("delegate_work", fixtures.characterDelegation("art", "artist"))).code, "MANAGER_TOOL_STAGE_NOT_FOUND");
    assert.equal((await f.call("submit_stage", { expectedVersion: 1, ...fixtures.stageSubmission({ stageId: "mechanics" }) })).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
    assert.deepEqual(traces.map(({ code, stage, reasonCode, severity, outcome }) => [code, stage, reasonCode, severity, outcome]), [
      ["PROJECT_PLAN_AGENT_COMMAND_COMMITTED", "projectPlan:plan_edit:created", undefined, "info", "succeeded"],
      ["PROJECT_PLAN_AGENT_COMMAND_REFUSED", "projectPlan:plan_edit", "PLAN_VERSION_CONFLICT", "warning", "refused"],
      ["PROJECT_PLAN_AGENT_COMMAND_REFUSED", "projectPlan:plan_edit", "PLAN_HUMAN_DECISION_REQUIRED", "warning", "refused"],
      ["PROJECT_PLAN_STAGE_WORK_REFUSED", "projectPlan:delegate_work", "MANAGER_TOOL_STAGE_NOT_ACTIVE", "warning", "refused"],
      ["PROJECT_PLAN_STAGE_WORK_REFUSED", "projectPlan:delegate_work", "MANAGER_TOOL_STAGE_NOT_FOUND", "warning", "refused"],
      ["PROJECT_PLAN_AGENT_COMMAND_REFUSED", "projectPlan:submit_stage", "MANAGER_TOOL_STAGE_NOT_ACTIVE", "warning", "refused"],
    ]);
    assert.deepEqual(traces.map(({ counters }) => counters), [
      { ops: fixtures.gamePlanOps().length, expectedVersion: 0, planVersion: 1 }, { ops: 1, expectedVersion: 0 }, { ops: 1, expectedVersion: 1 },
      { tasks: 5, planVersion: 1, rounds: 0 }, { tasks: 5, planVersion: 1 }, { ops: 0, expectedVersion: 1 },
    ]);
    for (const trace of traces) {
      assert.deepEqual([trace.projectId, trace.correlationId, trace.attemptId], ["project-1", "correlation-1", "attempt-1"]);
      const built = buildDiagnosticRecord({ ...trace, subsystem: "collaboration", component: "sidecar", observedAt: "2026-09-29T00:00:00.000Z",
        diagnosticId: "diagnostic:fixture" });
      assert.equal(built.ok, true, JSON.stringify({ code: trace.code, built }));
    }
    assert.equal(JSON.stringify(traces).includes("Secret goal text"), false);
    // An unexpected failure is traced by its class, and stays unresolved for recovery rather than becoming a rejection.
    const failures = [];
    const broken = fixture({ planTrace: event => failures.push(event), planOverrides: { edit: async () => { throw new RangeError("store down: Secret goal text"); } } });
    await assert.rejects(broken.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() }), RangeError);
    assert.deepEqual(failures.map(({ code, stage, reasonCode, severity, outcome }) => [code, stage, reasonCode, severity, outcome]),
      [["PROJECT_PLAN_AGENT_COMMAND_FAILED", "projectPlan:plan_edit", "PLAN_STEP_RANGEERROR", "error", "failed"]]);
    assert.equal(buildDiagnosticRecord({ ...failures[0], subsystem: "collaboration", component: "sidecar", observedAt: "2026-09-29T00:00:00.000Z",
      diagnosticId: "diagnostic:fixture" }).ok, true);
    // A failing trace never changes the Agent's command.
    const unobserved = fixture({ planTrace: () => { throw new Error("DIAGNOSTICS_DOWN"); } });
    assert.equal((await unobserved.call("plan_edit", { expectedVersion: 0, ops: fixtures.gamePlanOps() })).status, "recorded");
    assert.equal((await unobserved.call("delegate_work", fixtures.characterDelegation("mechanics", "artist"))).code, "MANAGER_TOOL_STAGE_NOT_ACTIVE");
  });
}
