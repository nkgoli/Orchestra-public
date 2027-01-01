// Verifies Manager MCP commands and automatic Task lifecycle settlement end to end.
import { AGENT_REVIEW_FINDING_PREFIX, DEFAULT_ADJUSTABLE_LIMITS, adjustableLimits, dependencySatisfied, limitAmount, projectJira, waitsForReview, spawnSubagentId, subagentProfileId, taskTakeoverReasonRef, taskTakeoverRequest, validateWorkItemExecutionContract } from "../../../dist/domain/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { v5 as uuid } from "uuid";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { ManagerHierarchyCommandJournalService, ManagerJiraCommandService, WorkItemService,
  EventStoreWorkItemRelationshipAuthorizer, consultantRelatedWork, flatTaskRequests, flatTaskRequestFor, managerMergeRepairGuidance, managerToolFailure } from "../../../dist/application/index.js";
import { buildHttpServer, registerManagerMcpRoutes } from "../../../dist/transport/index.js";
import { buildDiagnosticRecord } from "../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { availableReviewAssets, pinReviewedAssets, reviewedAssetDetails } from "../../../dist/application/manager-reviewed-assets.js";
import { reviewedAssetInput } from "../../../dist/application/reviewed-asset-input.js";
import { ManagerMcpService } from "../../../dist/application/manager-mcp-service.js";
import { ManagerContextBridgeService } from "../../../dist/application/manager-context-bridge-service.js";
import { ManagerMcpController, keptCheckAcceptances, managerTaskRetriesWithoutSubmission, managerTaskTakeoversWithoutSubmission, taskRecoveryHistory, queuedAgentDecisions } from "../../../dist/application/manager-mcp-controller.js";
import { ManagedTaskLifecycleService, TaskResultMergeBlockedError } from "../../../dist/application/managed-task-lifecycle-service.js";
import { SubagentTurnSlots } from "../../../dist/application/subagent-turn-slots.js";
import { TaskRestartService, moveWaitingTasks, projectResetNote } from "../../../dist/application/task-restart-service.js";
import { dependencyStartGit } from "../../../dist/application/task-dependency-base.js";
import { MANAGER_DETAIL_BYTES, MANAGER_FINISHED_TASK_GUIDANCE, MANAGER_RECOVERY_STEP_GUIDANCE, MANAGER_REVIEW_GUIDANCE, MANAGER_SETTLED_REQUEST_GUIDANCE, managerContextOverview, managerOverviewStateBytes, managerWorkPage, managerReviewWorkItemIds } from "../../../dist/application/manager-context-view.js";

/** ADR-327: the default retry, takeover and overview limits, which apply when no limits are given. */
const TASK_RETRIES = DEFAULT_ADJUSTABLE_LIMITS.value("taskRetries");
const TASK_TAKEOVERS = DEFAULT_ADJUSTABLE_LIMITS.value("taskTakeovers");
const OVERVIEW_BYTES = limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "agentOverviewKib");

/** Hash hierarchy commands and durable MCP receipts. */
const digest = value => createHash("sha256").update(value).digest("hex");
const workAuthority = { tenantId: "tenant-1", projectId: "project-1", workspaceId: "workspace-1", aclSnapshotId: "acl-1",
  retentionPolicyId: "retention-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation-1", classification: ["internal"],
  permissions: ["workItem:write", "workItem:assign", "workItem:projectLeadClose"] };
const authority = { tenantId: "tenant-1", projectId: "project-1", subjectId: "manager-context:1", actorId: "lead",
  attemptId: "attempt-1", correlationId: "correlation-1", classification: ["internal"], validate: async () => {} };
const turn = { sourceMessageId: "message-1", attemptId: "attempt-1", contextReceiptId: "receipt-1", contextReceiptHash: "a".repeat(64), inputAttachments: [] };
/** Build one bounded Manager-authored assignment. */
const assignment = (ref, agentId, extra = {}) => ({ ref, profileId: agentId, title: ref, instructions: `Implement ${ref}.`,
  kind: "implementation", artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Works as requested"],
  evidenceRequirements: ["Run the relevant checks"], ...extra });

/** Build the Manager MCP, Jira, Work Item, and lifecycle services over shared events. */
function fixture(contextOverride = {}, retryFailure, { execution, checkout, providerResetAt, usageLimit, unchargedGenerations, repeatedRequestTooLarge, projectWork, now } = {}, solo = false, agentProfile = {}, subagentProfiles = {}, mergeResult, limits, repairWork, repairReceipt, queueBehindTurn) {
  const events = new FakeEventStore();
  let sequence = 0;
  const clock = { now: now ?? (() => "2026-09-15T12:00:00.000Z") };
  const eventIds = { nextId: () => `native-event-${++sequence}` };
  const workItems = new WorkItemService({ events, clock, eventIds, relationshipAuthorizer: new EventStoreWorkItemRelationshipAuthorizer(events) });
  const journal = new ManagerHierarchyCommandJournalService({ events, clock, eventIds, digest });
  const activations = [], failures = [], retryPreparations = [], retryStates = [], retryTargets = [], actionCalls = [], readWarnings = [], keptAcceptances = [], interrupts = [],
    recoveryWarnings = [], retiredNotices = [];
  const jira = new ManagerJiraCommandService({ workItems, hierarchyJournal: journal, projectWork,
    executor: { assign: async () => { throw new Error("Tests record dispatch without launching a provider"); } }, now: clock.now, digest, uuid: value => uuid(value, uuid.URL) });
  const project = { id: "project-1", name: "Sample", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager", ...agentProfile },
    consultants: solo ? [] : [{ id: "worker-a", name: "A", role: "Builder", ...subagentProfiles["worker-a"] },
      { id: "worker-b", name: "B", role: "Builder", ...subagentProfiles["worker-b"] }] } };
  const runningTurns = new Set();
  const restarts = new TaskRestartService({ workItems, jira, projectWork: async () => allWork(),
    interrupt: async (_projectId, workItemId, key) => { interrupts.push({ workItemId, key }); return 1; },
    running: (_projectId, workItemId) => runningTurns.has(workItemId), pause: async () => {},
    activate: (_project, sourceId, activation) => activations.push({ sourceId, activation }),
    // ADR-374: the tombstone's notices are retired once it is closed; the lifecycle seen here proves the order.
    retireNotices: async (_projectId, workItemId) => { retiredNotices.push([workItemId, (await workItems.read(workItemId, workAuthority)).lifecycle]); return 1; } });
  const context = async () => {
    // ADR-268/385: each Task carries its request, as the composed runtime attaches it.
    const requests = flatTaskRequests((await events.readProjectFeed({ tenantId: authority.tenantId, projectId: authority.projectId, limit: 10_000 })).events);
    return { jira: projectJira((await allWork()).map(state => requests.has(state.id)
      ? { state, request: flatTaskRequestFor(requests.get(state.id), state.planTask?.taskKey) } : { state }),
    { asOfPosition: "0", asOf: clock.now(), truncated: false }), materialUpdates: [], outputFiles: [], ...contextOverride };
  };
  const controller = new ManagerMcpController({ digest, project: async () => project, workItems, jira, execution, checkout, providerResetAt, usageLimit, unchargedGenerations, repeatedRequestTooLarge, ...(mergeResult === undefined ? {} : { mergeResult }),
    ...(limits === undefined ? {} : { limits }),
    reviewedAssets: contextOverride.reviewedAssets,
    ...(repairWork === undefined ? {} : { repairWork }),
    ...(repairReceipt === undefined ? {} : { repairReceipt }),
    ...(queueBehindTurn === undefined ? {} : { queueBehindTurn }),
    acceptAfterChecks: (_project, sourceId, input) => keptAcceptances.push({ sourceId, ...input }),
    interruptTask: async (_project, workItemId, key) => { interrupts.push({ workItemId, key }); return 1; },
    // ADR-373: the break glass over the same Work Items and Jira commands.
    restartTask: (restartProject, state, input) => restarts.restart({ project: restartProject, state, managerId: "lead", authority: workAuthority, ...input }),
    moveWaits: (_project, fromId, toId, key) => moveWaitingTasks({ workItems, projectWork: async () => allWork() },
      { projectId: project.id, fromId, toId, key, authority: workAuthority }),
    authority: () => workAuthority, overviewContext: context, taskList: async () => (await context()).jira,
    contextSection: async (_project, section) => {
      const view = await context();
      if (section === "requirements") return view.requirementSets;
      if (section === "updates") return view.materialUpdates;
      assert.fail("Unexpected section: " + section);
    }, delegationContext: context, receipts: async () => [],
    readWarning: event => readWarnings.push(event),
    recoveryWarning: event => recoveryWarnings.push(event),
    activate: (_project, sourceId, activation) => activations.push({ sourceId, activation }),
    prepareRetry: async (_project, state, targetAgentId) => { retryPreparations.push(state.id); retryStates.push(structuredClone(state)); retryTargets.push(targetAgentId);
      if (typeof retryFailure === "function") await retryFailure(state); else if (retryFailure) throw new Error(retryFailure); },
    respond: async () => "reply", actions: async (_project, sourceId, actions) => {
      const receipts = [];
      for (const action of actions) {
        actionCalls.push(action);
        const base = { workItemId: action.workItemId, expectedVersion: action.expectedVersion,
          idempotencyKey: `${sourceId}:${action.clientRef}`, idempotencyFingerprint: JSON.stringify(action) };
        const result = action.action === "requestTakeover" ? await workItems.setOverlay({ ...base, waitKind: "APPROVAL", attention: "NEEDS_INPUT",
            reasonRef: taskTakeoverReasonRef(action.profileId, action.reason) }, workAuthority)
          : action.action === "clearBlock" ? await workItems.setOverlay({ ...base, waitKind: "NONE", attention: "NORMAL" }, workAuthority)
          : action.action === "cancel" ? await workItems.cancel({ ...base, effectsReconciled: action.effectsReconciled }, workAuthority)
          : action.action === "requestChanges" ? await workItems.requestChanges({ ...base, affectedCheckKeys: action.affectedCheckKeys }, workAuthority)
          : action.action === "close" ? await workItems.projectLeadClose({ ...base, downstreamAcknowledged: true, reasonRef: action.reason }, workAuthority)
          : await workItems.handover({ ...base, targetOwner: { kind: "agent", id: action.agentId }, responsibilityAssignmentId: "retry-owner",
            executionContract: { ...(await workItems.read(action.workItemId, workAuthority)).executionContract,
              ...(action.git === undefined ? {} : { git: structuredClone(action.git) }),
              ...(action.acceptanceCriteria === undefined ? {} : { acceptanceCriteria: action.acceptanceCriteria }) } }, workAuthority);
        receipts.push({ status: ["appended", "deduplicated"].includes(result.append.status) ? "committed" : "rejected", currentVersion: result.requestedState.version });
      }
      return receipts;
    } });
  /** Recreate the MCP service over the durable command journal. */
  const service = () => new ManagerMcpService({ journal, digest, execute: (...args) => controller.execute(...args) });
  /** Read every automated Work Item currently known to Jira. */
  const allWork = async () => {
    const groups = await jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId });
    return Promise.all(groups.flatMap(group => group.workItemIds).map(id => workItems.read(id, workAuthority)));
  };
  /** Build the managed settlement loop with optional fault adapters. */
  const lifecycle = (overrides = {}) => new ManagedTaskLifecycleService({ workItems, jira, authority: () => workAuthority,
    validate: authority.validate, activate: (sourceId, activation) => activations.push({ sourceId, activation }),
    activationState: async () => "other", ready: () => true, projectWork: allWork, failed: async (state, error) => failures.push({ state, error }), ...overrides });
  /** Submit one typed delegation command through the Manager MCP. */
  const delegate = (assignments, requestId = "delegation-1", api = service(), scope = {}) => api.command(authority, turn, "delegate_work",
    { requestId, arguments: { title: "Counter", objective: "Build and publish the Counter app", assignments, ...scope } });
  /** Commit a candidate submission as the Task's active owner. */
  const submit = async (id, overrides = {}) => {
    const state = await workItems.read(id, workAuthority);
    const key = `submission:${id}:${state.version}`;
    return workItems.submitCandidate({ workItemId: id, expectedVersion: state.version, idempotencyKey: key, idempotencyFingerprint: key,
      submission: { id: key, summaryRef: "summary:done", artifactRefs: ["artifact:result"], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"], risks: [], ...overrides } },
      { ...workAuthority, actor: state.assignments.findLast(item => item.active).owner });
  };
  /** ADR-271: the owner's routine submission closes its own Task, as the agent bridge does before settlement runs. */
  const ownerClose = async id => {
    await submit(id);
    const state = await workItems.read(id, workAuthority);
    const key = `owner-task-close:${id}:${state.version}`;
    return workItems.completeOwnerSubmission({ workItemId: id, expectedVersion: state.version, idempotencyKey: key, idempotencyFingerprint: key },
      { ...workAuthority, actor: state.assignments.findLast(item => item.active).owner });
  };
  /** Run one project-scoped managed lifecycle reconciliation, optionally after an owner's submission. */
  const reconcile = (lifecycle, submitted) => lifecycle.reconcile(authority.tenantId, authority.projectId, authority.actorId, submitted);
  return { delegate, submit, ownerClose, reconcile, lifecycle, service, controller, journal, jira, workItems, events, project, activations, failures, allWork, retryPreparations, retryStates, retryTargets, actionCalls, readWarnings, keptAcceptances, interrupts, restarts, runningTurns, recoveryWarnings, retiredNotices };
}

/** Run delegation, recovery, settlement, pagination, and context-view contracts. */
export async function verifyContract() {
  await assertContractCase("NFR-PERF-001: closed requests share one project read without skipping a new submission or fabricating a wake", async () => {
    const f = fixture(), closed = [], joins = [];
    for (const key of ["first", "second", "third"]) {
      const [id] = (await f.delegate([assignment(key, "worker-a")], key)).taskIds;
      await f.ownerClose(id);
      closed.push(id);
    }
    let projectReads = 0;
    const individual = [];
    const lifecycle = f.lifecycle({
      projectWork: async () => { projectReads++; return f.allWork(); },
      workItems: { read: async (...args) => { individual.push(args[0]); return f.workItems.read(...args); } },
      requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id)); },
    });
    assert.deepEqual(await f.reconcile(lifecycle), new Set(closed));
    assert.equal(projectReads, 1);
    assert.deepEqual(individual, []);
    assert.deepEqual(joins, []);
    assert.deepEqual(await f.reconcile(lifecycle, closed[2]), new Set(closed));
    assert.deepEqual(joins, [[closed[2]]]);
    assert.ok(individual.includes(closed[2]));
    assert.ok(!individual.includes(closed[0]));
  });
  await assertContractCase("PM-125: get_work distinguishes the deliverable ID from a receipt and unrelated evidence", async () => {
    const output = `artifact:project-output-revision:${digest("model")}`;
    const git = "artifact:git-candidate:git-candidate:abc";
    for (const artifactRefs of [[output], [git], [git, output], ["artifact:result"]]) {
      const f = fixture();
      const { taskIds: [workItemId] } = await f.delegate([assignment("asset", "worker-a", {
        kind: "design", artifactPolicy: artifactRefs.includes(git) ? "workspaceChanges" : "projectOutput",
      })]);
      await f.submit(workItemId, { artifactRefs });
      const service = f.service();
      const { submission } = await service.command(authority, turn, "get_work",
        { requestId: "read-submission", arguments: { workItemId } });
      const detail = await service.command(authority, turn, "get_work",
        { requestId: "read-submission-detail", arguments: { workItemId, section: "submission" } });
      assert.deepEqual(detail.data.artifactRefs, artifactRefs);
      for (const result of [submission, detail.data]) {
        assert.match(result.id, /^submission:/u);
        assert.equal(result.artifactId, artifactRefs.includes(output) ? `deliverable:${workItemId}` : undefined);
        if (artifactRefs.includes(git)) {
          assert.equal(result.repositoryRead.tool, "read_project_context");
          assert.equal(result.repositoryRead.section, "repository");
          assert.match(result.repositoryRead.guidance, /Never pass them to artifact_read/u);
        } else assert.equal(result.repositoryRead, undefined);
      }
    }
  });

  await assertContractCase("Reviewed game assets bind approval and feedback on new work only, even through restart", async () => {
    const id = "aca0664e-7d1c-47d7-9ea2-54e43340be78";
    const selection = { assetId: id, revision: 1 };
    const source = { revision: 1, sha256: digest("scout"), path: "model.glb", recipe: "scene.json",
      workItemId: "task:draft", submissionId: "submission:draft", outputRevision: "r1" };
    const next = { ...source, revision: 2, outputRevision: "r2", sha256: digest("scout2") };
    const note = { revision: 1, text: "Raise the hand", point: { position: [0.5, 0, 0], camera: [1, 1, 2], target: [0, 0, 0], objectId: "Arm" } };
    const asset = { id, name: "Scout", category: "character", kind: "model3d", revisions: [source, next],
      feedback: [note, { revision: 2, text: "A different draft" }] };
    let version = 4, reads = 0;
    const f = fixture({ reviewedAssets: async projectId => {
      reads++;
      assert.equal(projectId, authority.projectId);
      return { version, assets: [structuredClone(asset)] };
    } });
    const review = args => f.service().command(authority, turn, "review_assets", { requestId: "asset-read", arguments: args });
    const requested = assignment("use-scout", "worker-a", { reviewedAssets: [selection] });
    const rejected = await f.delegate([requested], "blocked");
    assert.equal(rejected.code, "MANAGER_TOOL_ASSET_APPROVAL_REQUIRED", JSON.stringify(rejected));
    assert.equal(f.activations.length, 0);
    assert.deepEqual(await f.allWork(), []);
    const before = reads;
    const independent = await f.delegate([assignment("independent", "worker-b")], "other");
    assert.equal(independent.status, "committed");
    assert.equal(reads, before, "unrelated work never loads an asset snapshot");
    assert.equal((await review({})).data.assets[0].approvedRevision, null);
    const notes = (await review(selection)).data;
    assert.deepEqual(notes.feedback, [note]);
    assert.equal(notes.editableRecipe, true);
    const draft = { ...selection, purpose: "revision" };
    for (const [i, bad] of [[draft], [selection, selection], [{ ...selection, approved: true }]].entries()) {
      const result = await f.delegate([assignment("bad", "worker-a", { reviewedAssets: bad })], "invalid-" + i);
      assert.notEqual(result.status, "committed");
    }
    const edits = await f.delegate([assignment("revise", "worker-b", { kind: "design", artifactPolicy: "projectOutput",
      reviewedAssets: [draft] })], "edit");
    assert.equal(edits.status, "committed", JSON.stringify(edits));
    assert.equal(f.activations.at(-1).activation.taskContext.executionContract.reviewedAssets[0].purpose, "revision");
    asset.approvedRevision = 1;
    version++;
    const approved = await f.delegate([requested], "game");
    assert.equal(approved.status, "committed", JSON.stringify(approved));
    const [taskId] = approved.taskIds;
    const state = await f.workItems.read(taskId, workAuthority);
    const pinned = [{ ...selection, sha256: source.sha256, purpose: "implementation", reviewVersion: version }];
    assert.deepEqual(state.executionContract.reviewedAssets, pinned);
    const first = f.activations.at(-1).activation;
    assert.deepEqual(first.taskContext.executionContract.reviewedAssets, pinned);
    assert.deepEqual(first.dispatch.managerTask.reviewedAssets, pinned);
    asset.approvedRevision = 2;
    version++;
    assert.deepEqual((await f.delegate([requested], "game")).taskIds, [taskId]);
    const copy = await f.service().command(authority, turn, "restart_work", { requestId: "restart-game", arguments: {
      workItemId: taskId, expectedVersion: state.version, profileId: "worker-a", reason: "Continue the same build." } });
    assert.equal(copy.status, "restarted", JSON.stringify(copy));
    assert.deepEqual((await f.workItems.read(copy.replacementId, workAuthority)).executionContract.reviewedAssets, pinned);
    assert.deepEqual(f.activations.at(-1).activation.taskContext.executionContract.reviewedAssets, pinned);
    assert.equal((await f.delegate([requested], "stale")).code, "MANAGER_TOOL_ASSET_APPROVAL_REQUIRED");
  });

  await assertContractCase("Prepared game inputs require approved history and the exact sealed model, editing also requires a complete recipe", async () => {
    const assetId = "aca0664e-7d1c-47d7-9ea2-54e43340be78";
    const source = { revision: 1, sha256: digest("scout"), path: "model.glb", recipe: "scene.json",
      workItemId: "task:draft", submissionId: "submission:draft", outputRevision: "r1" };
    const asset = { id: assetId, revisions: [source], approvedRevision: 1, feedback: [
      { revision: 1, text: "Use a blue coat" }, { revision: 2, text: "Other draft" }] };
    const snapshot = { version: 3, assets: [asset] };
    const binding = { assetId, revision: 1, sha256: source.sha256, purpose: "implementation", reviewVersion: 3 };
    const model = async revision => {
      assert.deepEqual(revision, source);
      return { sha256: revision.sha256, content: Buffer.from("scout"), recipe: revision.recipe };
    };
    const data = await reviewedAssetInput(snapshot, binding, model, () => assert.fail("an implementation needs no draft recipe"));
    assert.deepEqual(JSON.parse(data.feedback).feedback, [asset.feedback[0]]);
    assert.equal(data.model.toString(), "scout");
    for (const invalid of [{ ...snapshot, version: 4 }, { ...snapshot, assets: [{ ...asset, approvedRevision: 2 }] }]) {
      await assert.rejects(reviewedAssetInput(invalid, binding, model), /REVIEWED_ASSET_BINDING_INVALID/u);
    }
    await assert.rejects(reviewedAssetInput(snapshot, binding, async () => ({ sha256: digest("newer") })), /REVIEWED_ASSET_CHANGED/u);
    const edit = { ...binding, purpose: "revision" };
    await assert.rejects(reviewedAssetInput(snapshot, edit, async () => ({ sha256: source.sha256, recipe: "other.json" })),
      /REVIEWED_ASSET_CHANGED/u);
    const recipe = { content: "{}", byteLength: 2, truncated: false };
    for (const partial of [{ ...recipe, truncated: true }, { ...recipe, byteLength: 5 }]) {
      await assert.rejects(reviewedAssetInput(snapshot, edit, model, async () => partial), /REVIEWED_ASSET_RECIPE_INCOMPLETE/u);
    }
    assert.equal((await reviewedAssetInput(snapshot, edit, model, async (revision, path) => {
      assert.equal(path, source.recipe);
      assert.equal(revision.outputRevision, source.outputRevision);
      return recipe;
    })).recipe, "{}");
  });

  await assertContractCase("Private One shot use requires an eligible delivery, a current local grant and no human review hold", async () => {
    const assetId = "aca0664e-7d1c-47d7-9ea2-54e43340be78";
    const source = { revision: 1, sha256: digest("rain"), path: "audio/rain.wav", verifiedOutput: true, workItemId: "task:rain" };
    const asset = { id: assetId, kind: "audio", revisions: [source], feedback: [] };
    const raw = { version: 3, assets: [asset] };
    const local = { action: "work", kind: "implementation", artifactPolicy: "workspaceChanges", git: { operation: "work" } };
    const args = { reviewedAssets: [{ assetId, revision: 1 }] };
    const one = availableReviewAssets(raw, "oneShot");
    const [pin] = pinReviewedAssets(one, local, args);
    assert.equal(pin.oneShot, true);
    assert.equal(pin.projectPath, "assets/audio/" + source.sha256 + ".wav");
    assert.equal(reviewedAssetDetails(one, {}).assets[0].oneShotRevision, 1);
    assert.equal(reviewedAssetDetails(one, { assetId }).approved, false);
    assert.equal(raw.assets[0].oneShotRevision, undefined);
    const next = { ...source, revision: 2, sha256: digest("new rain") };
    const revised = { version: 4, assets: [{ ...asset, revisions: [source, next] }] };
    const fresh = availableReviewAssets(revised, "oneShot");
    assert.throws(() => pinReviewedAssets(fresh, local, args), {
      orchestraReasonCode: "MANAGER_TOOL_ASSET_SELECTION_INVALID", orchestraInstruction: /review_assets.*oneShotRevision/,
    });
    assert.throws(() => pinReviewedAssets(availableReviewAssets(revised, "guided"), local, args),
      /MANAGER_TOOL_ASSET_APPROVAL_REQUIRED/);
    const latest = pinReviewedAssets(fresh, local, { reviewedAssets: [{ assetId, revision: 2 }] })[0];
    assert.equal(latest.oneShot, true);
    assert.equal(latest.sha256, next.sha256);
    const read = async () => ({ sha256: source.sha256, content: Buffer.from("rain") });
    await assert.rejects(reviewedAssetInput(fresh, pin, read), /BINDING_INVALID/);
    assert.equal((await reviewedAssetInput(raw, pin, read)).model.toString(), "rain");
    const plan = { guardrails: [], decisions: [], stages: [] };
    for (const held of [
      availableReviewAssets(one, "guided"), availableReviewAssets(raw, undefined),
      availableReviewAssets(raw, "oneShot", { ...plan, guardrails: ["Use human-approved asset revisions only. Allow unrelated work to continue."] }),
      availableReviewAssets(raw, "oneShot", { ...plan, stages: [{ tasks: [], explicitReview: true }] }),
      availableReviewAssets(raw, "oneShot", { ...plan, stages: [{ title: "Model review", goal: "Review the models", doneWhen: [], tasks: [], explicitReview: true }] }),
      availableReviewAssets(raw, "oneShot", { ...plan, stages: [{ tasks: [{ title: "Review audio", owner: "you" }] }] }),
    ]) assert.throws(() => pinReviewedAssets(held, local, args));
    for (const change of [{ rejectedRevisions: [1] }, { feedback: [{ revision: 1, text: "Fix" }] },
      { revisions: [{ ...source, verifiedOutput: undefined }] }]) {
      const forged = { ...one, assets: [{ ...one.assets[0], ...change }] };
      assert.throws(() => pinReviewedAssets(forged, local, args));
      await assert.rejects(reviewedAssetInput(forged, pin, read), /BINDING_INVALID/);
    }
    for (const change of [{ git: undefined }, { git: { ...local.git, targetRef: "refs/heads/main" } },
      { remoteExecution: {} }, { artifactPolicy: "projectOutput" }, { git: { ...local.git, historyPolicy: "rewrite" } }]) {
      assert.throws(() => pinReviewedAssets(one, { ...local, ...change }, args));
    }
    const chosen = availableReviewAssets({ ...raw, assets: [{ ...asset, approvedRevision: 1,
      revisions: [source, { ...source, revision: 2 }] }] }, "oneShot");
    assert.equal(chosen.assets[0].oneShotRevision, undefined);
    assert.equal(pinReviewedAssets(chosen, local, args)[0].oneShot, undefined);
  });

  await assertContractCase("One shot can use an exact private selection from a large feedback library without approving it", async () => {
    const projectRepository = { repositoryId: "game", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const plan = { guardrails: ["Use private Review for feedback on assets and the final playable aquarium.",
      "Use original materials. Keep the preview private. Ask before a tool substitution or an action that needs new permission."], decisions: [],
      stages: [
        { id: "build", title: "The living aquarium", tasks: [] },
        { id: "polish", title: "Realism and private Review", after: ["build"], gate: "human", explicitReview: true,
          goal: "Leave the interactive private build in Orchestra Review for approval.",
          doneWhen: ["The tested build is ready in private Review."], tasks: [] },
      ] };
    const groups = [["model3d", "glb", 27, 26], ["audio", "wav", 12, 12], ["image", "png", 44, 10], ["video", "mp4", 8, 0]];
    const wanted = new Set();
    const assets = groups.flatMap(([kind, ext, count, required]) => Array.from({ length: count }, (_, index) => {
      const name = kind + "-" + index;
      const id = uuid(name, uuid.URL);
      if (index < required) wanted.add(id);
      return { id, name, kind, feedback: [], revisions: [{ revision: 1, verifiedOutput: true, workItemId: "task:" + kind,
        sha256: digest(name), path: name + "." + ext }] };
    }));
    const f = fixture({ projectRepository, reviewedAssets: async () => availableReviewAssets({ version: 91, assets }, "oneShot", plan) });
    let cursor, text = "";
    do {
      const page = await f.service().command(authority, turn, "review_assets",
        { requestId: "media-" + text.length, arguments: cursor ? { cursor } : {} });
      text += page.text ?? JSON.stringify(page.data);
      cursor = page.nextCursor;
    } while (cursor);
    const library = JSON.parse(text);
    assert.equal(library.assets.length, 91);
    assert.match(library.guidance, /oneShotRevision without waiting for approval/u);
    assert.ok(library.assets.every(item => item.oneShotRevision === 1 && item.approvedRevision === null));
    const reviewedAssets = library.assets.filter(item => wanted.has(item.assetId))
      .map(item => ({ assetId: item.assetId, revision: item.oneShotRevision }));
    const use = assignment("integrate", "worker-b", { paths: ["src"], reviewedAssets });
    const result = await f.delegate([use], "private-integration");
    assert.equal(result.status, "committed", JSON.stringify(result));
    const contract = (await f.workItems.read(result.taskIds[0], workAuthority)).executionContract;
    assert.equal(contract.reviewedAssets.length, 48);
    assert.deepEqual(new Set(contract.reviewedAssets.map(pin => pin.assetId)), wanted);
    assert.ok(contract.reviewedAssets.every(pin => pin.oneShot && contract.git.ownedPaths.includes(pin.projectPath)));
    assert.ok(assets.every(item => item.approvedRevision === undefined && item.oneShotRevision === undefined));
    plan.guardrails.push("Wait for my approval before integrating the models.");
    const refused = await f.delegate([use], "review-required");
    assert.equal(refused.code, "MANAGER_TOOL_ASSET_APPROVAL_REQUIRED");
  });

  await assertContractCase("One shot routes private implementation media to the checkout before applying Output limits", async () => {
    const projectRepository = { repositoryId: "game", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const assets = Array.from({ length: 43 }, (_, i) => {
      const [kind, ext] = [["model3d", "glb"], ["image", "png"], ["audio", "wav"]][i % 3];
      return { id: uuid("walk-" + i, uuid.URL), kind, feedback: [], revisions: [
        { revision: 1, verifiedOutput: true, workItemId: "task:art", sha256: digest("walk-" + i), path: i + "." + ext },
      ] };
    });
    let mode = "oneShot";
    // A project safety rule can share a plan entry with an attribution requirement.
    const plan = { guardrails: ["Keep it private. No public deployment, charges, permission changes or destructive actions. Credit all licensed assets."] };
    const reviewedAssets = async () => ({ ...availableReviewAssets({ version: 43, assets }, mode, plan), mode });
    const f = fixture({ projectRepository, reviewedAssets });
    const selection = assets.slice(0, 42).map(asset => ({ assetId: asset.id, revision: 1 }));
    const use = assignment("walk", "worker-a", { artifactPolicy: "projectOutput", paths: ["src"], reviewedAssets: selection });
    const result = await f.delegate([use], "private-walk");
    assert.equal(result.status, "committed", JSON.stringify(result));
    const contract = (await f.workItems.read(result.taskIds[0], workAuthority)).executionContract;
    assert.equal(contract.artifactPolicy, "workspaceChanges");
    assert.equal(contract.git.targetRef, undefined);
    assert.deepEqual(contract.reviewedAssets.map(pin => pin.assetId), selection.map(entry => entry.assetId));
    assert.ok(contract.reviewedAssets.every(pin => pin.oneShot && contract.git.ownedPaths.includes(pin.projectPath)));
    assert.equal(f.activations[0].activation.dispatch.managerTask.artifactPolicy, "workspaceChanges");
    assert.equal(use.artifactPolicy, "projectOutput");
    assert.ok(assets.every(asset => asset.approvedRevision === undefined));
    const small = { ...use, reviewedAssets: selection.slice(0, 1) };
    const overlap = await f.delegate([small, assignment("second", "worker-b", { paths: ["client"], reviewedAssets: small.reviewedAssets })], "both");
    assert.equal(overlap.code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    for (const [i, change] of [{ publishToProject: true }, { kind: "design" }, { historyPolicy: "rewrite" },
      { action: "publishPreview" }, { artifactPolicy: "evidenceOnly" }, { remoteExecution: {} }].entries()) {
      assert.notEqual((await f.delegate([{ ...small, ...change }], "restricted-" + i)).status, "committed");
    }
    const noRepo = await fixture({ reviewedAssets }).delegate([small], "no-repo");
    assert.equal(noRepo.code, "MANAGER_TOOL_ASSET_SELECTION_INVALID");
    assert.match(noRepo.instruction, /workspaceChanges/u);
    plan.guardrails.push("Wait for my approval before integrating the models.");
    assert.equal((await f.delegate([use], "hold")).code, "MANAGER_TOOL_ASSET_APPROVAL_REQUIRED");
    plan.guardrails.pop();
    mode = "guided";
    assert.equal((await f.delegate([use], "guided")).code, "MANAGER_TOOL_ASSET_APPROVAL_REQUIRED");
    assert.deepEqual((await f.delegate([use], "private-walk")).taskIds, result.taskIds);
    assert.equal(f.activations.length, 1);
    mode = "oneShot";
    assets[0].approvedRevision = 1;
    const mixed = { ...use, reviewedAssets: selection.slice(0, 2) };
    assets[1].feedback.push({ revision: 1, text: "Change the texture." });
    assert.equal((await f.delegate([mixed], "feedback")).code, "MANAGER_TOOL_ASSET_APPROVAL_REQUIRED");
    assets[1].feedback.pop();
    const combined = await f.delegate([mixed], "mixed");
    assert.equal(combined.status, "committed", JSON.stringify(combined));
    const pins = (await f.workItems.read(combined.taskIds[0], workAuthority)).executionContract.reviewedAssets;
    assert.deepEqual(pins.map(pin => pin.oneShot), [undefined, true]);
    assert.ok(pins.every(pin => pin.projectPath));
    for (const asset of assets) asset.approvedRevision = 1;
    const output = await f.delegate([{ ...use, reviewedAssets: selection.slice(0, 16) }], "standalone");
    assert.equal(output.status, "committed", JSON.stringify(output));
    const standalone = (await f.workItems.read(output.taskIds[0], workAuthority)).executionContract;
    assert.equal(standalone.artifactPolicy, "projectOutput");
    assert.ok(standalone.reviewedAssets.every(pin => !pin.projectPath && !pin.oneShot));
    mode = "guided";
    assert.equal((await f.delegate([use], "guided-large")).code, "MANAGER_TOOL_ASSET_SELECTION_INVALID");
    mode = "oneShot";
    const approved = await f.delegate([use], "approved-walk");
    assert.equal(approved.status, "committed", JSON.stringify(approved));
    const saved = (await f.workItems.read(approved.taskIds[0], workAuthority)).executionContract;
    assert.equal(saved.artifactPolicy, "workspaceChanges");
    assert.equal(saved.reviewedAssets.length, 42);
    assert.ok(saved.reviewedAssets.every(pin => pin.projectPath && !pin.oneShot));
  });

  await assertContractCase("A local implementation inherits only its named producer's 27 verified assets and owns the installed paths", async () => {
    const projectRepository = { repositoryId: "game", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    let snapshot = { version: 0, assets: [] };
    const f = fixture({ projectRepository, reviewedAssets: async () => snapshot });
    const [producer] = (await f.delegate([assignment("media", "worker-a", { kind: "design", artifactPolicy: "projectOutput" })], "make-art")).taskIds;
    await f.ownerClose(producer);
    const assets = Array.from({ length: 28 }, (_, i) => ({
      id: "aca0664e-7d1c-47d7-9ea2-" + String(i).padStart(12, "0"), kind: i < 11 ? "model3d" : i < 18 ? "image" : "audio",
      revisions: [{ revision: 1, sha256: digest("asset" + i), verifiedOutput: true, workItemId: i < 27 ? producer : "task:elsewhere",
        path: i < 11 ? "model.glb" : i < 18 ? "art.png" : "audio.wav" }], feedback: [],
    }));
    snapshot = availableReviewAssets({ version: 28, assets }, "oneShot");
    const use = assignment("game", "worker-b", { paths: ["src"], taskDependencyWorkItemIds: [producer] });
    const result = await f.delegate([use], "game");
    assert.equal(result.status, "committed", JSON.stringify(result));
    const contract = (await f.workItems.read(result.taskIds[0], workAuthority)).executionContract;
    assert.equal(contract.reviewedAssets.length, 27);
    assert.deepEqual(contract.git.ownedPaths, ["src", ...contract.reviewedAssets.map(asset => asset.projectPath)]);
    assert.ok(contract.reviewedAssets.every(asset => asset.oneShot));
    const selected = [{ assetId: assets[0].id, revision: 1 }];
    const narrow = await f.delegate([{ ...use, reviewedAssets: selected }], "narrow");
    assert.equal(narrow.status, "committed", JSON.stringify(narrow));
    assert.equal((await f.workItems.read(narrow.taskIds[0], workAuthority)).executionContract.reviewedAssets.length, 1);
    const overlap = await f.delegate([use, assignment("duplicate", "worker-a", { paths: ["client"], reviewedAssets: selected })], "overlap");
    assert.equal(overlap.code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    snapshot = availableReviewAssets(snapshot, "guided");
    assert.deepEqual((await f.delegate([use], "game")).taskIds, result.taskIds, "a replay preserves the original pins");
  });

  await assertContractCase("A media handoff pins the sealed format, style, approval and feedback at assignment", async () => {
    const assetId = "aca0664e-7d1c-47d7-9ea2-54e43340be78";
    const style = { visual: "evening", audio: "bells" };
    const source = { revision: 1, sha256: digest("chime"), path: "audio/chime/audio.wav", recipe: "audio/chime/audio.json" };
    const note = { revision: 1, text: "Make this quieter", anchor: { kind: "time", seconds: 1 } };
    const asset = { id: assetId, kind: "audio", revisions: [source], approvedRevision: 1, feedback: [note] };
    const snapshot = { version: 3, style, assets: [asset] };
    const assignment = { action: "work", kind: "design", artifactPolicy: "projectOutput" };
    const args = { reviewedAssets: [{ assetId, revision: 1 }] };
    const [pin] = pinReviewedAssets(snapshot, assignment, args);
    assert.equal(pin.format, "wav");
    assert.deepEqual(reviewedAssetDetails(snapshot, {}).style, style);
    assert.deepEqual(reviewedAssetDetails(snapshot, { assetId }).feedback, [note]);
    const read = async () => ({ sha256: source.sha256, content: Buffer.from("chime") });
    const delivered = await reviewedAssetInput(snapshot, pin, read);
    assert.deepEqual(JSON.parse(delivered.feedback).style, style);
    await assert.rejects(reviewedAssetInput(snapshot, { ...pin, format: "png" }, read), /BINDING_INVALID/u);
    assert.throws(() => pinReviewedAssets(snapshot, assignment, { reviewedAssets: [{ ...args.reviewedAssets[0], format: "png" }] }));
    assert.throws(() => pinReviewedAssets({ ...snapshot, assets: [{ ...asset, approvedRevision: undefined }] }, assignment, args));
  });

  await assertContractCase("Explicit helper grants follow only the intended Task through dispatch and restart", async () => {
    const f = fixture();
    const result = await f.delegate([assignment("improve-search", "worker-a", { helperProfileIds: ["worker-b"] })]);
    assert.equal(result.status, "committed", JSON.stringify(result));
    const [taskId] = result.taskIds;
    const state = await f.workItems.read(taskId, workAuthority);
    assert.deepEqual(state.executionContract.helperProfileIds, ["worker-b"]);
    assert.equal(f.activations.length, 1, "naming a helper does not create or launch another Task");
    const first = f.activations[0].activation;
    assert.deepEqual(first.taskContext.executionContract.helperProfileIds, ["worker-b"]);
    assert.deepEqual(first.dispatch.managerTask.helperProfileIds, ["worker-b"]);
    const copy = await f.service().command(authority, turn, "restart_work", { requestId: "restart-helpers", arguments: {
      workItemId: taskId, expectedVersion: state.version, profileId: "worker-a", reason: "Continue the same work." } });
    assert.equal(copy.status, "restarted", JSON.stringify(copy));
    assert.deepEqual((await f.workItems.read(copy.replacementId, workAuthority)).executionContract.helperProfileIds, ["worker-b"]);
    assert.deepEqual(f.activations.at(-1).activation.taskContext.executionContract.helperProfileIds, ["worker-b"]);
    const ordinary = await f.delegate([assignment("another", "worker-b")], "no-helper-choice");
    assert.equal((await f.workItems.read(ordinary.taskIds[0], workAuthority)).executionContract.helperProfileIds, undefined);
  });
  await assertContractCase("Only distinct, configured helper profiles can be granted at Task issuance", async () => {
    const f = fixture();
    const malformed = [null, "worker-b", [], [1], [" "], ["worker-b", "worker-b"], [spawnSubagentId("worker-b", "test")],
      ["a", "b", "c", "d"], ["worker-b\0"], ["worker-b "], ["x".repeat(513)]];
    const base = { action: "work", acceptanceCriteria: ["Works"], evidenceRequirements: ["Pass"], stopCondition: "Done" };
    assert.doesNotThrow(() => validateWorkItemExecutionContract({ ...base, helperProfileIds: ["a", "b", "c"] }));
    for (const helperProfileIds of malformed) {
      assert.throws(() => validateWorkItemExecutionContract({ ...base, helperProfileIds }), /helper profiles are invalid/u);
    }
    for (const [i, helperProfileIds] of [...malformed, ["lead"], ["missing"], ["worker-b", "missing"]].entries()) {
      const result = await f.delegate([assignment("invalid", "worker-a", { helperProfileIds })], `bad-helper-${i}`);
      assert.equal(result.code, "MANAGER_TOOL_HELPER_PROFILES_INVALID", JSON.stringify(result));
    }
    assert.deepEqual(await f.allWork(), [], "invalid helper choices never file work");
  });
  await assertContractCase("ADR-474: the selected UI method follows a delegated Task through restart", async () => {
    const f = fixture();
    const [taskId] = (await f.delegate([assignment("improve-search", "worker-a", { designSkill: "impeccable" })])).taskIds;
    const state = await f.workItems.read(taskId, workAuthority);
    assert.equal(state.executionContract.designSkill, "impeccable");
    const first = f.activations.at(-1).activation;
    assert.equal(first.taskContext.executionContract.designSkill, "impeccable");
    assert.equal(first.dispatch.managerTask.designSkill, "impeccable");

    const copy = await f.service().command(authority, turn, "restart_work", { requestId: "restart-ui", arguments: {
      workItemId: taskId, expectedVersion: state.version, profileId: "worker-b", reason: "Continue with the saved direction." } });
    assert.equal(copy.status, "restarted", JSON.stringify(copy));
    assert.equal((await f.workItems.read(copy.replacementId, workAuthority)).executionContract.designSkill, "impeccable");
    assert.equal(f.activations.at(-1).activation.taskContext.executionContract.designSkill, "impeccable");

    const invalid = await f.delegate([assignment("invalid", "worker-b", { designSkill: "../anything" })], "invalid-skill");
    assert.equal(invalid.code, "MANAGER_TOOL_DESIGN_SKILL_INVALID");
  });
  await assertContractCase("PM-125: comparable completions reprice real Manager requests and dependent starts", async () => {
    let minutes = 0;
    const f = fixture({}, undefined, {
      projectWork: () => f.allWork(),
      now: () => new Date(Date.UTC(2026, 8, 15, 12, minutes)).toISOString(),
    });
    const check = (ref, dependsOn = []) => assignment(ref, "worker-a", { artifactPolicy: "evidenceOnly", dependsOn });
    const render = (ref, dependsOn = []) => assignment(ref, "worker-b", { artifactPolicy: "evidenceOnly", kind: "design", dependsOn });
    const old = await f.delegate([check("sample-check"), render("sample-render")], "history");
    minutes = 1;
    await f.ownerClose(old.taskIds[0]);
    minutes = 10;
    await f.ownerClose(old.taskIds[1]);
    const next = await f.delegate([check("scan"), check("inspect", ["scan"]), render("model"),
      check("report", ["model"]), render("texture", ["model"]), check("follow-up", ["inspect"])], "priority-with-history");
    assert.equal(next.status, "committed");
    const [scan, inspect, model, report, texture] = next.taskIds;
    const ids = () => f.activations.slice(2).map(({ activation }) => activation.taskContext.workItemId);
    assert.deepEqual(ids(), [model, scan]);
    assert.equal(f.activations[2].activation.rank.chain.ms, 20 * 60_000);
    assert.equal((await f.workItems.read(texture, workAuthority)).lifecycle, "CLAIMED");
    minutes = 22;
    await f.ownerClose(model);
    const refreshes = [];
    await f.reconcile(f.lifecycle({ refreshRanks: ranks => refreshes.push(ranks) }), model);
    assert.deepEqual(ids(), [model, scan, texture, report]);
    assert.equal(refreshes.at(-1).has(model), false);
    assert.equal(refreshes.at(-1).get(texture).chain.ms, 11 * 60_000, "new duration contributes to the median");
    assert.equal((await f.workItems.read(inspect, workAuthority)).lifecycle, "CLAIMED");
    assert.deepEqual(f.failures, []);
  });
  await assertContractCase("PM-125: unavailable scheduling snapshot cannot fail an accepted delegation", async () => {
    const f = fixture({}, undefined, { projectWork: async () => { throw new Error("unavailable"); } });
    const next = await f.delegate([assignment("unrelated", "worker-a"), assignment("prereq", "worker-b"),
      assignment("later", "worker-b", { dependsOn: ["prereq"], artifactPolicy: "evidenceOnly" })], "priority-without-history");
    assert.equal(next.status, "committed");
    const [unrelated, prereq] = next.taskIds;
    assert.deepEqual(f.activations.map(item => item.activation.taskContext.workItemId), [prereq, unrelated]);
  });
  await assertContractCase("PM-125: dispatch shared prerequisites first and start an independent check without waiting for unrelated work", async () => {
    const f = fixture();
    const check = (name, dependsOn) => assignment(name, "worker-b", { artifactPolicy: "evidenceOnly", dependsOn });
    const result = await f.delegate([
      assignment("other", "worker-a", { paths: ["other/"] }),
      assignment("common", "worker-b", { paths: ["common/"] }),
      check("verify", ["common"]), check("inspect", ["common"]), check("followup", ["inspect"]),
    ], "prioritize");
    assert.equal(result.status, "committed");
    const [other, common, verify, inspect, followup] = result.taskIds;
    const starts = () => f.activations.map(item => item.activation.taskContext.workItemId);
    assert.deepEqual(starts(), [common, other], "order starts only, never reorder the receipt");
    assert.deepEqual(f.activations[0].activation.rank, { dependents: 2, depth: 2 });
    await f.ownerClose(common);
    await f.reconcile(f.lifecycle(), common);
    assert.deepEqual(starts(), [common, other, inspect, verify]);
    assert.equal(f.activations[2].activation.rank.depth, 1);
    assert.equal((await f.workItems.read(other, workAuthority)).lifecycle, "IN_PROGRESS");
    assert.equal((await f.workItems.read(followup, workAuthority)).lifecycle, "CLAIMED");
    assert.deepEqual(f.failures, []);
  });
  await assertContractCase("PM-125/ADR-373: a later replacement releases all ready branches in the same settlement pass", async () => {
    let minute = 0;
    const f = fixture({}, undefined, { now: () => new Date(Date.UTC(2026, 8, 15, 12, minute)).toISOString() }, true);
    const check = (ref, dependsOn) => assignment(ref, "lead", { artifactPolicy: "evidenceOnly", dependsOn });
    const [stuck, first, second, join] = (await f.delegate([
      assignment("source", "lead"), check("first", ["source"]), check("second", ["source"]), check("join", ["first", "second"]),
    ], "fan-out")).taskIds;
    const old = await f.workItems.read(stuck, workAuthority);
    minute++;
    const replacement = await f.service().command(authority, turn, "restart_work", { requestId: "replace-source",
      arguments: { workItemId: stuck, expectedVersion: old.version, reason: "The source turn stopped." } });
    assert.equal(replacement.status, "restarted");
    assert.deepEqual(new Set(replacement.retargetedDependentIds), new Set([first, second]));
    await f.submit(replacement.replacementId);
    const starts = () => f.activations.map(({ activation }) => activation.taskContext.workItemId);
    const slots = new SubagentTurnSlots({ limit: 2 });
    const pending = [];
    const gate = Promise.withResolvers();
    let checking = true;
    const lifecycle = f.lifecycle({
      mergeResult: async () => checking ? { status: "waiting", candidateId: "replacement" } : undefined,
      activate: (sourceId, activation) => {
        f.activations.push({ sourceId, activation });
        pending.push(slots.run(f.project.id, activation.taskContext.workItemId, "start", () => gate.promise));
      },
    });
    await f.reconcile(lifecycle, replacement.replacementId);
    assert.deepEqual(starts(), [stuck, replacement.replacementId], "unfinished checks still block both branches");
    checking = false;
    try {
      await f.reconcile(lifecycle, replacement.replacementId);
      assert.deepEqual(starts(), [stuck, replacement.replacementId, first, second]);
      assert.deepEqual(slots.observe(f.project.id), { running: 2, limit: 2, queued: [] });
    } finally {
      gate.resolve();
      await Promise.all(pending);
    }
    for (const { activation } of f.activations.slice(2)) {
      assert.deepEqual(activation.taskContext.dependencyWorkItemIds, [replacement.replacementId]);
    }
    assert.equal((await f.workItems.read(join, workAuthority)).lifecycle, "CLAIMED");
    await f.reconcile(lifecycle);
    assert.deepEqual(starts(), [stuck, replacement.replacementId, first, second], "a second pass cannot repeat a start");
    assert.deepEqual(f.failures, []);
  });
  await assertContractCase("PM-124/125: native delegation carries exact prerequisites across requests", async () => {
    const f = fixture();
    const [earlier] = (await f.delegate([assignment("inventory", "worker-a")], "previous-request")).taskIds;
    await f.ownerClose(earlier);
    const work = [assignment("use-inventory", "worker-b", { taskDependencyWorkItemIds: [earlier] })];
    const result = await f.delegate(work, "later-request");
    assert.equal(result.status, "committed");
    const task = await f.workItems.read(result.taskIds[0], workAuthority);
    assert.deepEqual(task.links.filter(link => link.kind === "depends_on").map(link => link.targetId), [earlier]);
    assert.equal(task.lifecycle, "IN_PROGRESS");
    assert.deepEqual(f.activations.at(-1).activation.taskContext.dependencyWorkItemIds, [earlier]);
    assert.deepEqual((await f.delegate(work, "later-request")).taskIds, result.taskIds);
    const missing = await f.delegate([assignment("unknown", "worker-a", { taskDependencyWorkItemIds: ["task:missing"] })], "bad-prerequisite");
    assert.equal(missing.status, "rejected");
  });
  await assertContractCase("Independent opening writes overlap within one Manager turn and guard the next mutation", async () => {
    const fixture = () => {
      const events = new FakeEventStore(), started = [], held = new Map();
      let sequence = 0;
      const journal = new ManagerHierarchyCommandJournalService({ events, digest,
        clock: { now: () => "2026-11-14T00:00:00.000Z" }, eventIds: { nextId: () => "opening:" + ++sequence } });
      const api = new ManagerMcpService({ journal, digest, execute: async (_authority, _turn, command, args) => {
        started.push(command);
        if (args.hold) await new Promise(resolve => held.set(command, resolve));
        if (args.fail) throw new Error("opening unavailable");
        return { status: "recorded", command };
      } });
      const call = (name, args, requestId = name, turnId = "activation-1") => api.command({ ...authority, turnId },
        turn, name, { requestId, arguments: args });
      return { call, started, held };
    };
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const { call, started, held } = fixture();
    const plan = call("plan_edit", { expectedVersion: 0, hold: true });
    const diagram = call("diagram_write", { expectedRevision: 0, hold: true, fail: true });
    const design = call("design_write", { expectedRevision: 0 });
    const submit = call("submit_stage", { stageId: "phase-0" });
    await tick();
    assert.deepEqual(started.slice().sort(), ["design_write", "diagram_write", "plan_edit"]);
    await design;
    const failed = assert.rejects(diagram, /opening unavailable/u);
    held.get("diagram_write")();
    await failed;
    await tick();
    assert.equal(started.length, 3);
    held.get("plan_edit")();
    await Promise.all([plan, submit]);
    assert.equal(started.at(-1), "submit_stage");
    assert.deepEqual(await call("design_write", { expectedRevision: 0 }), await design);
    assert.equal(started.length, 4, "replay did not repeat the save");

    for (const [command, args, turnId] of [
      ["design_write", { expectedRevision: 1 }], ["plan_edit", { expectedVersion: 0 }],
      ["diagram_write", { expectedRevision: 0 }, "other-activation"], ["delegate_work", {}],
    ]) {
      const f = fixture();
      const first = f.call("plan_edit", { expectedVersion: 0, hold: true });
      const second = f.call(command, args, "next", turnId);
      await tick();
      assert.deepEqual(f.started, ["plan_edit"]);
      f.held.get("plan_edit")();
      await Promise.all([first, second]);
      assert.deepEqual(f.started, ["plan_edit", command]);
    }
    const f = fixture();
    const first = f.call("plan_edit", { expectedVersion: 0, hold: true }, "collision");
    const second = f.call("design_write", { expectedRevision: 0 }, "collision");
    await tick();
    assert.deepEqual(f.started, ["plan_edit"]);
    f.held.get("plan_edit")();
    await first;
    await assert.rejects(second);
    assert.deepEqual(f.started, ["plan_edit"], "a conflicting request id cannot acquire a different slot");
  });

  await assertContractCase("P10MCPSTOPCAUSE-01/NFR-SUP-001/PM-125: scoped tool-call traces distinguish a disconnected queued command from rejection, failure and later completion", async () => {
    const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
    const firstStarted = deferred(), queued = deferred(), disconnected = deferred(), lateResult = deferred(), release = deferred();
    const events = new FakeEventStore(), observations = [], executed = [];
    let sequence = 0, tick = 100, diagnosticsMode = "ready", clockFailed = false, advancingClock = false;
    const clock = { now: () => "2026-11-14T00:00:00.000Z" };
    const journal = new ManagerHierarchyCommandJournalService({ events, clock, digest,
      eventIds: { nextId: () => `trace-event:${++sequence}` } });
    const api = new ManagerMcpService({ journal, digest, execute: async (_authority, _turn, _command, args, sourceId) => {
      executed.push({ sourceId, args });
      if (args.hold) { firstStarted.resolve(); await release.promise; }
      if (args.failure === "typed") throw managerToolFailure("TASK_NOT_RETRYABLE", 409);
      if (args.failure === "untyped") throw new Error("USER_CANCELLED");
      return { status: "committed", receipt: sourceId, output: "private-tool-output-never-log" };
    } });
    const bridge = new ManagerContextBridgeService({ tenantId: "tenant:trace", nextId: () => `trace-${++sequence}`, digest,
      isCurrent: async () => true, command: (...args) => api.command(...args),
      capabilities: { issue: () => ({ bearerToken: "private-trace-token", tokenDigest: "private-trace-token" }), matches: (a, b) => a === b } });
    const session = bridge.provision({ projectId: "project:trace", projectRevision: 1, agentId: "manager:trace" });
    await bridge.activate(session.subjectId, { ...turn, attemptId: "attempt:trace" });
    const call1 = "11111111-1111-4111-8111-111111111111", call2 = "22222222-2222-4222-8222-222222222222";
    const now = () => { if (clockFailed) throw new Error("private-clock-error"); if (advancingClock) tick += 100_000_000; return tick; };
    const diagnostics = { record: event => {
      observations.push(event);
      if (event.requestId === call2 && event.code === "MANAGER_MCP_CALL_QUEUED") queued.resolve();
      if (event.requestId === call2 && event.code === "MANAGER_MCP_CONNECTION_CLOSED") disconnected.resolve();
      if (event.requestId === call2 && event.code === "MANAGER_MCP_RESULT_AFTER_DISCONNECT") lateResult.resolve();
      if (diagnosticsMode === "throw") throw new Error("private-diagnostic-error");
      if (diagnosticsMode === "reject") return Promise.reject(new Error("private-diagnostic-error"));
      if (diagnosticsMode === "pending") return new Promise(() => {});
      return Promise.resolve({ diagnosticId: "diagnostic:trace" });
    } };
    const server = await buildHttpServer({ requestIds: { nextId: () => `http-request:${++sequence}` },
      correlationIds: { nextId: () => `http-correlation:${++sequence}` },
      authenticator: { authenticate: async input => {
        if (input.authorizationHeader === "local-human") return { status: "authenticated", subject: { tenantId: "tenant:trace", subjectId: "human:trace", method: "localSession" } };
        const admitted = input.authorizationHeader === "Bearer private-trace-token" ? bridge.authenticate("private-trace-token") : null;
        return admitted ? { status: "authenticated", subject: { ...admitted, method: "agentAttempt" } } : { status: "denied" };
      } },
      registerRoutes: app => registerManagerMcpRoutes(app, bridge, { diagnostics, now }) });
    const headers = { authorization: "Bearer private-trace-token", "content-type": "application/json" };
    const envelope = (requestId, args = {}) => ({ requestId, arguments: args });
    const post = (body, extraHeaders = {}) => server.inject({ method: "POST", url: "/agent/v1/manager/delegate_work", payload: body,
      headers: { ...headers, ...extraHeaders } });
    const first = envelope("private-agent-request-first", { hold: true, source: "private-prompt-body", path: "C:/private/source", url: "https://private.invalid" });
    const second = envelope("private-agent-request-second", { secret: "private-argument-secret" });
    let client;
    try {
      // light-my-request's thenable begins dispatch when consumed; hold its real in-flight promise explicitly.
      const firstResponse = post(first, { "x-orchestra-tool-call-id": call1 }).then(response => response);
      await firstStarted.promise;
      await server.listen({ host: "127.0.0.1", port: 0 });
      const clientErrors = [];
      client = httpRequest({ host: "127.0.0.1", port: server.server.address().port, path: "/agent/v1/manager/delegate_work", method: "POST",
        headers: { ...headers, "x-orchestra-tool-call-id": call2 } });
      client.on("error", error => clientErrors.push(error.code));
      client.end(JSON.stringify(second));
      await queued.promise;
      assert.equal(executed.length, 1, "the admitted second request is queued, not executed or durably journaled yet");
      assert.equal(observations.some(event => event.requestId === call2 && event.code === "MANAGER_MCP_COMMAND_JOURNALED"), false);
      tick = 300;
      client.destroy();
      await disconnected.promise;
      const lost = observations.find(event => event.requestId === call2 && event.code === "MANAGER_MCP_CONNECTION_CLOSED");
      assert.equal(lost.reasonCode, "MANAGER_MCP_RESULT_UNKNOWN");
      assert.equal(lost.outcome, "degraded");
      assert.equal(lost.counters.resultKnown, 0);
      assert.equal(lost.durationMs, 200);
      assert.equal(executed.length, 1, "socket loss neither cancels the lane nor invents a result");
      tick = 500;
      release.resolve();
      assert.equal((await firstResponse).statusCode, 200);
      await lateResult.promise;
      assert.equal(executed.length, 2, "the already-admitted request drains after its client has disconnected");
      const completed = observations.find(event => event.requestId === call2 && event.code === "MANAGER_MCP_CALL_COMPLETED");
      assert.equal(completed.operationId, `mcp-call:${call2}`);
      assert.equal(completed.projectId, "project:trace");
      assert.equal(completed.attemptId, "attempt:trace");
      assert.equal(completed.correlationId, "manager-context:attempt:trace");
      assert.match(completed.spanId, /^http-request:/u);
      assert.match(completed.causationId, /^manager-mcp:[a-f0-9]{64}$/u);
      assert.equal(completed.durationMs, 400);
      assert.equal(observations.find(event => event.requestId === call2 && event.code === "MANAGER_MCP_RESULT_AFTER_DISCONNECT").outcome, "succeeded");
      assert.equal((await journal.load("tenant:trace", executed[1].sourceId)).status, "completed");
      const replay = await post(second, { "x-orchestra-tool-call-id": "33333333-3333-4333-8333-333333333333" });
      assert.equal(replay.json().receipt, executed[1].sourceId);
      assert.equal(executed.length, 2, "reconnecting uses the existing durable result without replaying its effect");
      assert.equal(observations.findLast(event => event.code === "MANAGER_MCP_CALL_COMPLETED").counters.replayed, 1);
      assert.ok(clientErrors.every(code => code === "ECONNRESET"));

      for (const invalid of ["https://private-header.invalid", `${call1},${call2}`, "00000000-0000-0000-0000-000000000000"]) {
        const response = await post(envelope("private-rejected-header"), { "x-orchestra-tool-call-id": invalid });
        assert.equal(response.statusCode, 400);
        assert.equal(response.json().code, "MANAGER_TOOL_CALL_ID_INVALID");
      }
      assert.equal(executed.length, 2, "trace headers confer no authority and malformed values never dispatch");
      assert.equal((await post(envelope("private-human-attempt"), { authorization: "local-human", "x-orchestra-tool-call-id": call1 })).statusCode, 403);
      assert.equal((await post(envelope("private-missing-auth"), { authorization: "missing", "x-orchestra-tool-call-id": call1 })).statusCode, 401);

      const typed = await post(envelope("private-typed-failure", { failure: "typed" }));
      assert.equal(typed.statusCode, 409);
      assert.equal(typed.json().status, "rejected");
      assert.equal(observations.findLast(event => event.code === "MANAGER_MCP_CALL_REJECTED").reasonCode, "TASK_NOT_RETRYABLE");
      const failure = await post(envelope("private-untyped-failure", { failure: "untyped" }));
      assert.equal(failure.statusCode, 500);
      assert.equal(failure.json().status, "unknown");
      assert.equal(observations.findLast(event => event.code === "MANAGER_MCP_HTTP_FAILED").reasonCode, "MANAGER_TOOL_COMMAND_FAILED");
      assert.equal(observations.some(event => event.outcome === "cancelled"), false, "transport loss and provider text do not prove human cancellation");

      advancingClock = true;
      assert.equal((await post(envelope("private-bounded-duration"))).statusCode, 200);
      assert.equal(observations.findLast(event => event.code === "MANAGER_MCP_CALL_COMPLETED").durationMs, 86_400_000);
      assert.ok(observations.every(event => event.durationMs === undefined || event.durationMs >= 0 && event.durationMs <= 86_400_000));
      advancingClock = false;

      for (const mode of ["throw", "reject", "pending"]) {
        diagnosticsMode = mode;
        clockFailed = true;
        assert.equal((await post(envelope(`private-diagnostic-${mode}`))).statusCode, 200, "neither a failed clock nor stalled diagnostics hold command work");
      }
      const serialized = JSON.stringify(observations);
      for (const privateValue of ["private-agent-request", "private-prompt-body", "C:/private/source", "https://private.invalid", "private-argument-secret",
        "private-trace-token", "private-tool-output", "https://private-header.invalid", "USER_CANCELLED", "private-clock-error", "private-diagnostic-error"]) {
        assert.equal(serialized.includes(privateValue), false, `operational traces omit ${privateValue}`);
      }
      for (const event of observations) {
        const admitted = buildDiagnosticRecord({ ...event, component: "sidecar", observedAt: clock.now(), diagnosticId: "diagnostic:trace" });
        assert.equal(admitted.ok, true, `each observation fits the production content-free diagnostic boundary: ${JSON.stringify(admitted)}`);
      }
    } finally {
      release.resolve();
      client?.destroy();
      await server.close();
    }
  });
  await assertContractCase("P10DUALAGENTBR-01/PM-124/125: pending handoff replay keeps the original turn that admitted its steered input", async () => {
    const events = new FakeEventStore(); let sequence = 0;
    const journal = new ManagerHierarchyCommandJournalService({ events, digest, clock: { now: () => "2026-10-11T12:00:00.000Z" },
      eventIds: { nextId: () => `handoff-turn:${++sequence}` } });
    const human = { ...authority, sessionKind: "human" };
    const original = { ...turn, attemptId: "original-human-turn" };
    const envelope = { requestId: "steered-handoff", arguments: { messageId: "steered-input" } };
    const first = new ManagerMcpService({ journal, digest, execute: async () => { throw new Error("lost handoff result"); } });
    await assert.rejects(first.command(human, original, "forward_to_project", envelope), /lost handoff result/);
    const later = { ...turn, sourceMessageId: "failure-notice", attemptId: "new-recovery-turn" };
    const observed = [];
    const restarted = new ManagerMcpService({ journal, digest, execute: async (grant, received) => {
      observed.push({ grant, received }); return { status: "queued" };
    } });
    assert.equal((await restarted.command(human, later, "forward_to_project", envelope)).status, "queued");
    assert.equal(observed[0].received.sourceMessageId, original.sourceMessageId);
    assert.equal(observed[0].received.attemptId, original.attemptId);
    assert.equal(observed[0].grant, human, "execution authority is the current grant, separate from original input attribution");
    const legacyId = `manager-mcp:${digest(JSON.stringify([authority.tenantId, authority.projectId, authority.actorId, "human", "legacy"]))}`;
    const journalAuthority = { tenantId: authority.tenantId, projectId: authority.projectId, actor: { kind: "agent", id: authority.actorId },
      correlationId: authority.correlationId, classification: authority.classification };
    await journal.accept({ commandId: legacyId, sourceMessageId: legacyId,
      commandFingerprint: digest(JSON.stringify(["forward_to_project", {}])),
      command: { commandKind: "managerMcp", command: "forward_to_project", arguments: {}, requestId: "legacy",
        managerId: authority.actorId, sourceMessageId: original.sourceMessageId, inputAttachments: [], sessionKind: "human" } }, journalAuthority);
    await restarted.command(human, later, "forward_to_project", { requestId: "legacy", arguments: {} });
    assert.equal(observed[1].received.attemptId, later.attemptId, "legacy records do not invent a prior admission attempt");
    assert.equal((await journal.load(authority.tenantId, legacyId)).command.originalTurnAttemptId, undefined, "legacy journal identity is preserved");
  });
  await assertContractCase("P10DUALAGENTBR-01/PM-124/125: human reads and durable forwarding finish while a project mutation is held", { timeout: 3000 }, async () => {
    const events = new FakeEventStore(); let sequence = 0, releaseProject, projectStarted;
    const started = new Promise(resolve => { projectStarted = resolve; });
    const held = new Promise(resolve => { releaseProject = resolve; });
    const journal = new ManagerHierarchyCommandJournalService({ events, digest, clock: { now: () => "2026-10-11T12:00:00.000Z" },
      eventIds: { nextId: () => `dual-proof:${++sequence}` } });
    let handoffs = 0;
    const execute = async (_authority, _turn, command) => {
      if (command === "delegate_work") { projectStarted(); await held; return { status: "delegated" }; }
      if (command === "forward_to_project") { handoffs++; return { status: "queued", sourceMessageId: _turn.sourceMessageId }; }
      return { status: "read" };
    };
    const service = new ManagerMcpService({ journal, digest, execute });
    const project = service.command(authority, turn, "delegate_work", { requestId: "shared-id", arguments: {} });
    try {
      await started;
      const human = { ...authority, sessionKind: "human" };
      assert.equal((await service.command(human, turn, "get_project_context", { requestId: "read", arguments: {} })).status, "read");
      const native = { tenantId: authority.tenantId, projectId: authority.projectId, taskId: "manager:lead:human",
        attemptId: "manager:1:lead:mcp-v1:human", workReceiptId: "manager-receipt:1:human" };
      const envelope = { requestId: "shared-id", arguments: { summary: "Apply this change" } };
      const proof = { kind: "managerCommand", binding: native, requestDigest: digest(JSON.stringify(envelope)),
        requestIdentityHash: digest(JSON.stringify([native, "POST", "/agent/v1/manager/forward_to_project", "shared-id"])) };
      const result = await service.command(human, turn, "forward_to_project", envelope, proof);
      assert.equal(result.status, "queued");
      const restarted = new ManagerMcpService({ journal, digest, execute });
      assert.deepEqual(await restarted.command(human, turn, "forward_to_project", envelope, { ...proof, requestDigest: "f".repeat(64) }), result,
        "repeating the call for the same human message replays its result");
      assert.equal(handoffs, 1, "one human message has one durable effect");
      assert.deepEqual(await restarted.runtimeRequests(native), [proof], "original human native proof survives a lost response");
      assert.deepEqual(await restarted.runtimeRequests({ ...native, taskId: "manager:lead" }), []);
      // ADR-393: a requestId reused in a later turn forwards that turn's message; it never replays an earlier handoff.
      assert.deepEqual(await restarted.command(human, { ...turn, sourceMessageId: "later-message" }, "forward_to_project", envelope),
        { status: "queued", sourceMessageId: "later-message" });
      assert.equal(handoffs, 2);
      await assert.rejects(service.command(human, turn, "delegate_work", envelope), /PROJECT_SESSION_REQUIRED/);
      await assert.rejects(service.command(human, turn, "forward_to_project", { ...envelope, arguments: { scope: "invented" } }), /ARGUMENTS_INVALID/);
    } finally { releaseProject(); await project; }
  });
  await assertContractCase("P10TASKREPLACEMENT-01/PM-124/125 FR-RUNTIME-008: the Manager retires a blocked Task and files one replay-safe successor without accepting or deleting its work", async () => {
    const f = fixture();
    const filed = await f.delegate([assignment("original", "worker-a")], "original-to-replace");
    const id = filed.taskIds[0];
    await f.submit(id);
    let old = await f.workItems.read(id, workAuthority);
    const submission = structuredClone(old.submissions);
    const jobs = [assignment("correction", "worker-a", { instructions: "Continue from the saved file paths and fix the reviewed defect. Do not replay publication.",
      completion: "managerReview" })];
    const envelope = version => ({ requestId: "replace-once", arguments: { title: "Correction", objective: "Repair the remaining defect", assignments: jobs,
      replaces: { workItemId: id, expectedVersion: version } } });
    assert.equal((await f.service().command(authority, turn, "delegate_work", { ...envelope(old.version), requestId: "too-early" })).code,
      "MANAGER_TOOL_REPLACEMENT_NOT_RETIRED");
    assert.equal((await f.allWork()).length, 1, "submitted work must first be deliberately retired; no competing successor starts");
    await f.service().command(authority, turn, "stop_work", { requestId: "retire-original", arguments: {
      workItemId: id, expectedVersion: old.version, effectsReconciled: true, reason: "Replace an Orchestra-bound Task; preserve the saved checkout." } });
    old = await f.workItems.read(id, workAuthority);
    assert.equal(old.lifecycle, "CLOSED");
    assert.equal(old.resolutions.at(-1).code, "WONT_DO");
    assert.deepEqual(old.submissions, submission, "the tombstone keeps the sealed submission and its evidence");
    assert.equal((await f.service().command(authority, turn, "delegate_work", { ...envelope(old.version - 1), requestId: "stale-original" })).code,
      "MANAGER_TOOL_REPLACEMENT_NOT_RETIRED");
    assert.equal((await f.service().command(authority, turn, "delegate_work", { ...envelope(old.version), requestId: "multiple-successors",
      arguments: { ...envelope(old.version).arguments, assignments: [...jobs, assignment("other", "worker-b")] } })).code, "MANAGER_TOOL_REPLACEMENT_INVALID");

    const append = f.events.append.bind(f.events);
    let fail = true;
    f.events.append = async request => {
      if (fail && request.event?.payload?.action === "start") { fail = false; throw new Error("fixture:replacement-start-interrupted"); }
      return append(request);
    };
    await assert.rejects(f.service().command(authority, turn, "delegate_work", envelope(old.version)), /replacement-start-interrupted/);
    const saved = await f.jira.replacementFor({ tenantId: authority.tenantId, projectId: authority.projectId, workItemId: id });
    assert.equal(saved.status, "accepted", "a partial materialization reserves the successor across restart");
    assert.equal((await f.service().command(authority, turn, "delegate_work", { ...envelope(old.version), requestId: "duplicate-after-crash" })).code,
      "MANAGER_TOOL_REPLACEMENT_EXISTS");
    const feed = await f.events.readProjectFeed({ tenantId: authority.tenantId, projectId: authority.projectId, limit: 1000 });
    const successorEvent = feed.events.find(event => event.payload?.state?.id !== id &&
      event.payload?.state?.links?.some(link => link.kind === "supersedes" && link.targetId === id));
    assert.ok(successorEvent, "replacement identity and historical link survive before activation");
    assert.equal(successorEvent.payload.state.lifecycle, "BACKLOG", "the link commits before the successor is ready or assigned");
    const result = await f.service().command(authority, turn, "delegate_work", envelope(old.version));
    const successor = await f.workItems.read(result.taskIds[0], workAuthority);
    assert.equal(successor.lifecycle, "IN_PROGRESS");
    assert.deepEqual(successor.links.filter(link => link.kind === "supersedes"), [{ kind: "supersedes", sourceId: successor.id, targetId: id, hard: false }]);
    assert.equal((await f.service().command(authority, turn, "get_work", { requestId: "replacement-history", arguments: { workItemId: id } })).replacement.workItemIds[0], successor.id);
    assert.deepEqual((await f.workItems.read(id, workAuthority)), old, "replacement never rewrites the retired Task");
    const activations = f.activations.length;
    assert.deepEqual(await f.service().command(authority, turn, "delegate_work", envelope(old.version)), result);
    assert.equal(f.activations.length, activations, "lost reply replay cannot start another execution");
    assert.equal((await f.allWork()).length, 2);
    assert.equal((await f.service().command(authority, turn, "delegate_work", { ...envelope(old.version), requestId: "duplicate-completed" })).code,
      "MANAGER_TOOL_REPLACEMENT_EXISTS");
    await f.submit(successor.id);
    await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(successor.id, workAuthority)).lifecycle, "VERIFYING", "a replacement that asks for review still waits for the Agent's review");
    const g = fixture({}, undefined, undefined, true);
    const done = await g.delegate([assignment("accepted", "lead")], "accepted-source");
    await g.ownerClose(done.taskIds[0]);
    const accepted = await g.workItems.read(done.taskIds[0], workAuthority);
    assert.equal((await g.delegate([assignment("do-not-retire-success", "lead")], "accepted-replacement", g.service(), {
      replaces: { workItemId: accepted.id, expectedVersion: accepted.version } })).code, "MANAGER_TOOL_REPLACEMENT_NOT_RETIRED");
  });
  await assertContractCase("P10MANAGERMCPJOURNAL-01/PM-124/125: completed exact request proof survives replay and restart, pending/legacy/mismatched journals do not settle", async () => {
    const events = new FakeEventStore(); let sequence = 0, effects = 0, unavailable = false;
    const journal = new ManagerHierarchyCommandJournalService({ events, digest, clock: { now: () => "2026-10-06T12:00:00.000Z" },
      eventIds: { nextId: () => `manager-proof:${++sequence}` } });
    const service = () => new ManagerMcpService({ journal, digest, execute: async () => {
      effects++; if (unavailable) throw new Error("fixture:unknown"); return { status: "delegated", taskIds: ["task:exact"] };
    } });
    const binding = { tenantId: authority.tenantId, projectId: authority.projectId, taskId: "manager:lead",
      attemptId: "manager:1:lead:mcp-v1", workReceiptId: "manager-receipt:1" };
    const envelope = { requestId: " proof:exact ", arguments: { title: "Exact request ✓" } };
    const proofFor = value => ({ kind: "managerCommand", binding,
      requestDigest: digest(JSON.stringify(value)), requestIdentityHash: digest(JSON.stringify([binding, "POST", "/agent/v1/manager/delegate_work", value.requestId])) });
    const proof = proofFor(envelope), expected = await service().command(authority, turn, "delegate_work", envelope, proof);
    assert.deepEqual(await ManagerMcpService.completedRuntimeRequests({ digest, journal: { completed: async () => { throw new Error("ordinary Task lookup must not scan Manager journals"); } } },
      { ...binding, taskId: "task:owner-submission" }), []);
    assert.deepEqual(await service().runtimeRequests(binding), [proof]);
    assert.deepEqual(await service().command(authority, { ...turn, sourceMessageId: "later-turn" }, "delegate_work", envelope,
      { ...proof, requestDigest: "d".repeat(64) }), expected);
    assert.equal(effects, 1);
    assert.deepEqual(await service().runtimeRequests(binding), [proof], "exact replay preserves the original transport proof");
    await assert.rejects(service().command(authority, turn, "delegate_work", { ...envelope, arguments: { title: "changed" } }, proof), /IDEMPOTENCY_CONFLICT/);
    await assert.rejects(service().command({ ...authority, validate: async () => { throw new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED"); } },
      turn, "delegate_work", envelope, proof), /AUTHORITY_CHANGED/);
    for (const key of Object.keys(binding)) assert.deepEqual(await service().runtimeRequests({ ...binding, [key]: "other" }), []);
    await service().command(authority, turn, "delegate_work", { requestId: "legacy", arguments: {} });
    await service().command(authority, turn, "delegate_work", { requestId: "legacy", arguments: {} }, proofFor({ requestId: "legacy", arguments: {} }));
    assert.deepEqual(await service().runtimeRequests(binding), [proof], "a completed legacy command acquires no invented proof on replay");
    unavailable = true;
    const pending = { requestId: "pending", arguments: {} };
    await assert.rejects(service().command(authority, turn, "delegate_work", pending, proofFor(pending)), /fixture:unknown/);
    assert.deepEqual(await service().runtimeRequests(binding), [proof]);
    const completed = (await journal.completed({ tenantId: binding.tenantId, projectId: binding.projectId })).find(record => record.command.runtimeRequest);
    for (const changed of [
      { ...completed, status: "accepted" }, { ...completed, result: undefined }, { ...completed, result: null },
      { ...completed, projectId: "other" }, { ...completed, commandId: "other" },
      { ...completed, commandFingerprint: "bad" },
      { ...completed, command: { ...completed.command, commandKind: "other" } },
      { ...completed, command: { ...completed.command, command: "list_work" } },
      { ...completed, command: { ...completed.command, runtimeRequestId: "different" } },
      { ...completed, command: { ...completed.command, runtimeRequest: { ...proof, requestIdentityHash: "e".repeat(64) } } },
      { ...completed, command: { ...completed.command, runtimeRequest: { ...proof, requestDigest: "not-a-digest" } } },
    ]) {
      const lookup = new ManagerMcpService({ digest, journal: { completed: async () => [changed] }, execute: async () => { throw new Error("no replay"); } });
      assert.deepEqual(await lookup.runtimeRequests(binding), []);
    }
  });
  await assertContractCase("ADR-369/FR-RUNTIME-009: exact repair proof survives lost reply and a changed Task version", async () => {
    const receipts = new Map();
    let applied = 0;
    const f = fixture({}, undefined, { providerResetAt: () => applied ? "2026-09-15T15:00:00.000Z" : undefined }, false, {}, {}, undefined, undefined,
      async (_project, state, _action, operationId, validate) => {
        await validate(); applied++;
        const result = { status: "repaired", workItemId: state.id, attemptId: "retained:old" };
        receipts.set(operationId, result);
        return result;
      }, async (_project, operationId) => receipts.get(operationId));
    const id = (await f.delegate([assignment("lost-repair-reply", "worker-a")])).taskIds[0];
    let state = await f.workItems.read(id, workAuthority);
    const envelope = { requestId: "exact-repair", arguments: { workItemId: id, expectedVersion: state.version, action: "runtime", reason: "Release idle attempt." } };
    const complete = f.journal.complete.bind(f.journal);
    let loseReply = true;
    f.journal.complete = async (...args) => { if (loseReply) { loseReply = false; throw new Error("JOURNAL_REPLY_LOST"); } return complete(...args); };
    await assert.rejects(f.service().command(authority, turn, "repair_work", envelope), /JOURNAL_REPLY_LOST/u);
    assert.equal(applied, 1);
    await f.workItems.handover({ workItemId: id, expectedVersion: state.version, idempotencyKey: "later-generation", idempotencyFingerprint: "later-generation",
      targetOwner: state.assignments.findLast(a => a.active).owner, responsibilityAssignmentId: "later-generation", executionContract: state.executionContract }, workAuthority);
    state = await f.workItems.read(id, workAuthority);
    const before = structuredClone(state);
    const recovered = await f.service().command(authority, turn, "repair_work", envelope);
    assert.equal(recovered.status, "repaired");
    assert.equal(recovered.reconciled, true);
    assert.equal(recovered.attemptId, "retained:old");
    assert.equal(applied, 1, "a changed Task cannot cause replay against its successor runtime");
    assert.deepEqual(await f.workItems.read(id, workAuthority), before);
  });
  await assertContractCase("ADR-369/FR-RUNTIME-009: a proven repair returns completion despite a typed post-effect version conflict", async () => {
    const receipts = new Map();
    let applied = 0, f;
    f = fixture({}, undefined, undefined, false, {}, {}, undefined, undefined,
      async (_project, state, _action, operationId, validate) => {
        await validate(); applied++;
        receipts.set(operationId, { status: "repaired", workItemId: state.id, attemptId: "retained:stopped" });
        await f.workItems.handover({ workItemId: state.id, expectedVersion: state.version, idempotencyKey: "concurrent-successor", idempotencyFingerprint: "concurrent-successor",
          targetOwner: state.assignments.findLast(a => a.active).owner, responsibilityAssignmentId: "concurrent-successor", executionContract: state.executionContract }, workAuthority);
        await validate(); // Real composition yields typed MANAGER_TOOL_WORK_VERSION_CONFLICT here.
        throw new Error("Expected post-effect conflict");
      }, async (_project, operationId) => receipts.get(operationId));
    const id = (await f.delegate([assignment("repair-with-successor", "worker-a")])).taskIds[0];
    const before = await f.workItems.read(id, workAuthority), activations = f.activations.length;
    const envelope = { requestId: "repair-post-effect-conflict", arguments: { workItemId: id, expectedVersion: before.version, action: "runtime", reason: "Release exact idle runtime." } };
    const result = await f.service().command(authority, turn, "repair_work", envelope);
    assert.equal(result.status, "repaired");
    assert.equal(result.reconciled, true);
    assert.equal(result.attemptId, "retained:stopped");
    const current = await f.workItems.read(id, workAuthority);
    assert.equal(current.assignmentGeneration, before.assignmentGeneration + 1);
    assert.deepEqual(await f.service().command(authority, turn, "repair_work", envelope), result, "journal stores the proven repair, not a false rejection");
    assert.equal(applied, 1);
    assert.equal(f.activations.length, activations, "reconciliation starts no successor turn");
    assert.deepEqual(await f.workItems.read(id, workAuthority), current);
  });
  for (const action of ["runtime", "dependencies"]) await assertContractCase(`ADR-369/PM-124/125: ${action} repair preserves Task and replays its exact durable receipt`, async () => {
    const calls = [];
    const repository = { repositoryId: "repair-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository }, undefined, undefined, false, {}, {}, undefined, undefined,
      async (project, state, requested, operationId, validate) => {
        await validate();
        calls.push({ projectId: project.id, workItemId: state.id, action: requested, operationId });
        return { status: "repaired", attemptId: "attempt:retained", previousCommit: "b".repeat(40), commitSha: "c".repeat(40) };
      });
    const id = (await f.delegate([assignment("repair", "worker-a", { paths: ["src/owned.ts"] })])).taskIds[0];
    let state = await f.workItems.read(id, workAuthority);
    if (action === "dependencies") {
      await f.workItems.handover({ workItemId: id, expectedVersion: state.version, idempotencyKey: "admit-sources", idempotencyFingerprint: "admit-sources",
        targetOwner: state.assignments.findLast(a => a.active).owner, responsibilityAssignmentId: "exact-sources",
        executionContract: { ...state.executionContract, git: { ...state.executionContract.git,
          sourceCandidates: [{ candidateId: "git-candidate:source", commitSha: "d".repeat(40), workItemVersion: 3 }] } } }, workAuthority);
      state = await f.workItems.read(id, workAuthority);
    }
    const before = structuredClone(state), activations = f.activations.length;
    const envelope = { requestId: `repair-${action}`, arguments: { workItemId: id, expectedVersion: state.version, action, reason: "Repair retained custody." } };
    const result = await f.service().command(authority, turn, "repair_work", envelope);
    assert.equal(result.status, "repaired");
    assert.equal(result.action, action);
    assert.match(result.attention, /explicitly retry_work/u);
    assert.deepEqual(await f.service().command(authority, turn, "repair_work", envelope), result);
    assert.equal(calls.length, 1, "a recreated MCP service replays the journal without applying repair again");
    assert.equal(calls[0].operationId.startsWith("manager-mcp:"), true);
    assert.deepEqual(await f.workItems.read(id, workAuthority), before, "repair cannot change version, owner, review, contract, assignments or allowances");
    assert.equal(f.activations.length, activations, "repair schedules no execution");
    assert.equal(f.retryPreparations.length, 0);
    assert.equal(f.actionCalls.length, 0);
    const stale = await f.service().command(authority, turn, "repair_work", { ...envelope, requestId: `stale-${action}`,
      arguments: { ...envelope.arguments, expectedVersion: state.version + 1 } });
    assert.equal(stale.code, "MANAGER_TOOL_WORK_VERSION_CONFLICT");
    assert.equal(calls.length, 1);
  });
  await assertContractCase("ADR-369/PM-124/125: repair refuses changed authority, human-directed work and inadmissible source scope", async () => {
    let calls = 0, f;
    f = fixture({}, undefined, undefined, false, {}, {}, undefined, undefined, async (_project, state, _action, _operationId, validate) => {
      await f.workItems.setOverlay({ workItemId: state.id, expectedVersion: state.version, idempotencyKey: "change-during-repair",
        idempotencyFingerprint: "change-during-repair", waitKind: "QUESTION", attention: "NEEDS_INPUT", reasonRef: "new-question" }, workAuthority);
      await validate();
      calls++;
      return { status: "repaired", attemptId: "attempt:retained" };
    });
    const id = (await f.delegate([assignment("fenced-repair", "worker-a")])).taskIds[0];
    let state = await f.workItems.read(id, workAuthority);
    const command = (requestId, action, expectedVersion = state.version) => f.service().command(authority, turn, "repair_work",
      { requestId, arguments: { workItemId: id, expectedVersion, action, reason: "Repair exact retained attempt." } });
    assert.equal((await command("missing-sources", "dependencies")).code, "MANAGER_TOOL_DEPENDENCY_REPAIR_NOT_ADMITTED");
    assert.equal((await command("invalid-repair", "anything")).code, "MANAGER_TOOL_REPAIR_ACTION_INVALID");
    assert.equal((await command("changed-repair", "runtime")).code, "MANAGER_TOOL_WORK_VERSION_CONFLICT");
    assert.equal(calls, 0, "fresh authority is required before a repair effect");
    state = await f.workItems.read(id, workAuthority);
    await f.workItems.handover({ workItemId: id, expectedVersion: state.version, idempotencyKey: "human-direction", idempotencyFingerprint: "human-direction",
      targetOwner: state.assignments.findLast(a => a.active).owner, responsibilityAssignmentId: "human-direction",
      executionContract: { ...state.executionContract, humanDirection: { actorId: "human-1", sourceMessageId: "human-request", commandKind: "task", completion: "onValidatedSubmission" } } }, workAuthority);
    state = await f.workItems.read(id, workAuthority);
    assert.equal((await command("human-repair", "runtime")).code, "MANAGER_TOOL_HUMAN_DIRECTION_REQUIRED");
    assert.equal(calls, 0);
  });
  await assertContractCase("PM-124/FR-RUNTIME-009: sign-in and usage holds skip the recovery sequence, even at reset", async () => {
    for (const limit of [{ signInRequired: true }, { usageLimit: "task" }, { usageLimit: "provider" },
      { usageLimit: "provider", providerResetAt: "2026-09-15T10:00:00.000Z" }]) {
      let held;
      const f = fixture({}, undefined, {
        usageLimit: (_project, state) => state.id === held ? limit : undefined,
        providerResetAt: (_project, state) => state.id === held ? "2026-09-15T15:00:00.000Z" : undefined,
      }, false, {}, {}, undefined, undefined, async () => assert.fail("no repair"));
      const [id, other] = (await f.delegate([assignment("exhausted", "worker-a"), assignment("independent", "worker-b")])).taskIds;
      held = id;
      const before = await f.workItems.read(id, workAuthority);
      const issue = (tool, requestId, args = {}) => f.service().command(authority, turn, tool,
        { requestId, arguments: { workItemId: id, expectedVersion: before.version, reason: "Continue saved work.", ...args } });
      const detail = await f.service().command(authority, turn, "get_work", { requestId: "limit-detail", arguments: { workItemId: id } });
      assert.equal(detail.execution.status, "awaitingHuman");
      assert.equal(detail.execution.usageLimit, limit.usageLimit);
      assert.equal(detail.execution.signInRequired, limit.signInRequired);
      assert.equal(detail.execution.providerResetAt, limit.providerResetAt);
      assert.equal(detail.recovery.next, "human");
      assert.equal(detail.recovery.providerResetAt, limit.providerResetAt);
      if (limit.signInRequired) {
        assert.match(detail.recovery.ifStalled, /sign in to the affected provider.*Settings → Agents.*Resume after sign-in.*same Task in Work/u);
        assert.match(detail.recovery.ifStalled, /Never ask for passwords, codes, keys or tokens.*Do not retry, reset, reassign, take over or replace/u);
      } else assert.match(detail.recovery.ifStalled, /If the decision is still pending.*ask them to choose.*Do not retry/u);
      assert.doesNotMatch(detail.recovery.ifStalled, /automatically resume/u);
      for (const [tool, requestId, args] of [["retry_work", "held-retry"], ["retry_work", "held-transfer", { profileId: "worker-b" }],
        ["retry_work", "held-rescue", { profileId: "lead" }], ["restart_work", "held-restart"], ["repair_work", "held-repair", { action: "runtime" }],
        ["respond_to_agent", "held-wake", { message: "Please continue." }]]) {
        const result = await issue(tool, requestId, args);
        assert.equal(result.status, "awaitingHuman");
        assert.equal(result.reasonCode, limit.signInRequired ? "PROJECT_RUNTIME_NOT_AUTHENTICATED"
          : limit.usageLimit === "task" ? "TASK_TOKEN_BUDGET_REACHED" : "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED");
        assert.equal(result.attention, detail.recovery.ifStalled);
      }
      assert.deepEqual(await f.workItems.read(id, workAuthority), before);
      assert.deepEqual([f.retryPreparations, f.actionCalls, f.interrupts], [[], [], []]);
      assert.equal((await issue("retry_work", "unaffected", { workItemId: other,
        expectedVersion: (await f.workItems.read(other, workAuthority)).version })).status, "recorded");
      held = undefined;
      assert.equal((await issue("retry_work", "held-retry")).status, "awaitingHuman", "an old receipt cannot trigger a retry");
      assert.equal((await issue("retry_work", "new-attempt")).status, "recorded");
    }
  });
  await assertContractCase("PM-124: a queued retry or correction cannot bypass a token limit or lost sign-in", async () => {
    for (const hold of [{ usageLimit: "task" }, { signInRequired: true }]) for (const review of [false, true]) {
      const queued = [];
      let limit, running = true;
      const f = fixture({}, async () => {
        if (running) throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING");
        limit = hold;
      }, { usageLimit: () => limit }, false, {}, {}, undefined, undefined, undefined, undefined, (_project, decision) => queued.push(decision));
      const id = (await f.delegate([assignment("hits-limit", "worker-a")])).taskIds[0];
      if (review) await f.submit(id);
      const before = await f.workItems.read(id, workAuthority);
      const issue = requestId => f.service().command(authority, turn, review ? "request_changes" : "retry_work",
        { requestId, arguments: { workItemId: id, expectedVersion: before.version, reason: "Resume work.",
          ...(review ? { findings: ["One fix"] } : {}) } });
      assert.equal((await issue("queued-limit")).status, "queued");
      running = false;
      assert.equal((await issue("preflight-limit")).status, "awaitingHuman");
      await assert.rejects(f.controller.applyQueuedDecision(authority, turn, queued[0]),
        error => hold.signInRequired
          ? error.orchestraReasonCode === "PROJECT_RUNTIME_NOT_AUTHENTICATED" && error.orchestraInstruction.includes("Resume after sign-in")
          : error.orchestraReasonCode === "TASK_TOKEN_BUDGET_REACHED" && error.orchestraInstruction.includes("Token usage"));
      assert.deepEqual(f.actionCalls, []);
      assert.deepEqual(await f.workItems.read(id, workAuthority), before);
    }
  });
  await assertContractCase("PM-124/FR-RUNTIME-009: recovery preserves an automatic provider wait and the exact saved assignment", async () => {
    const deadline = "2026-09-15T15:00:00.000Z";
    let held;
    const f = fixture({}, undefined, { providerResetAt: (_project, state) => state.id === held ? deadline : undefined,
      execution: async () => ({ status: "failed" }) }, false, {}, {}, undefined, undefined, async () => assert.fail("no repair"));
    const [id, other] = (await f.delegate([assignment("held", "worker-a"), assignment("independent", "worker-b")])).taskIds;
    held = id;
    const before = await f.workItems.read(id, workAuthority);
    const inspect = () => f.service().command(authority, turn, "get_work", { requestId: "inspect-wait", arguments: { workItemId: id } });
    const detail = await inspect();
    assert.equal(detail.execution.status, "waiting");
    assert.equal(detail.execution.providerResetAt, deadline);
    assert.equal(detail.recovery.next, "wait");
    assert.match(detail.recovery.ifStalled, /automatically resume.*saved work.*Do not retry.*Other providers/u);
    const issue = (tool, requestId, args = {}) => f.service().command(authority, turn, tool,
      { requestId, arguments: { workItemId: id, expectedVersion: before.version, reason: "Resume work.", ...args } });
    for (const [tool, requestId, args] of [["retry_work", "held-retry"], ["retry_work", "held-transfer", { profileId: "worker-b" }],
      ["retry_work", "held-rescue", { profileId: "lead" }], ["restart_work", "held-restart"], ["repair_work", "held-repair", { action: "runtime" }]]) {
      const result = await issue(tool, requestId, args);
      assert.equal(result.status, "waiting");
      assert.equal(result.reasonCode, "TASK_PROVIDER_LIMIT_WAIT");
      assert.equal(result.providerResetAt, deadline);
      assert.equal(result.attention, detail.recovery.ifStalled);
    }
    assert.deepEqual(await f.workItems.read(id, workAuthority), before);
    assert.deepEqual([f.retryPreparations, f.actionCalls, f.interrupts], [[], [], []]);
    assert.equal((await issue("retry_work", "unaffected", { workItemId: other,
      expectedVersion: (await f.workItems.read(other, workAuthority)).version })).status, "recorded");
    held = undefined;
    assert.equal((await issue("retry_work", "held-retry")).status, "waiting", "an old receipt cannot become a new retry");
    assert.equal((await issue("retry_work", "after-reset")).status, "recorded");
    assert.deepEqual(f.retryPreparations, [other, id]);
  });
  await assertContractCase("PM-124/FR-RUNTIME-009: a limit reported during retry preparation or before inbox delivery wins", async () => {
    const queued = [];
    let reset, running = true;
    const f = fixture({}, async () => {
      if (running) throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING");
      reset = "2026-09-15T15:00:00.000Z";
    }, { providerResetAt: () => reset }, false, {}, {}, undefined, undefined, undefined, undefined, (_project, decision) => queued.push(decision));
    const id = (await f.delegate([assignment("wait-starts", "worker-a")])).taskIds[0];
    const before = await f.workItems.read(id, workAuthority);
    const issue = requestId => f.service().command(authority, turn, "retry_work",
      { requestId, arguments: { workItemId: id, expectedVersion: before.version, reason: "Resume work." } });
    assert.equal((await issue("queued-wait")).status, "queued");
    running = false;
    assert.equal((await issue("preflight-wait")).status, "waiting");
    await assert.rejects(f.controller.applyQueuedDecision(authority, turn, queued[0]),
      error => error.orchestraReasonCode === "TASK_PROVIDER_LIMIT_WAIT" && error.orchestraInstruction.includes(reset));
    assert.deepEqual(f.actionCalls, []);
    assert.deepEqual(await f.workItems.read(id, workAuthority), before);
  });
  await assertContractCase("PM-124: a sign-in refusal before retry directs the user to reconnect and preserves the saved Task", async () => {
    for (const code of ["PROJECT_RUNTIME_NOT_AUTHENTICATED", "AUTHENTICATION_REQUIRED", "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED"]) {
      let signedIn = false;
      const f = fixture({}, async () => { if (!signedIn) throw new Error(code); });
      const id = (await f.delegate([assignment("retry-sign-in", "worker-a")])).taskIds[0];
      const before = await f.workItems.read(id, workAuthority);
      const request = { requestId: "before-sign-in", arguments: { workItemId: id, expectedVersion: before.version, reason: "Resume the Task." } };
      const retry = request => f.service().command(authority, turn, "retry_work", request);
      const refusal = await retry(request);
      assert.equal(refusal.statusCode, 409);
      assert.equal(refusal.code, code);
      assert.match(refusal.instruction, /sign in.*Settings → Agents.*Resume after sign-in.*same Task.*Never ask for passwords/u);
      assert.doesNotMatch(refusal.instruction, /retry this same Task|new request ID/u);
      assert.deepEqual(await f.workItems.read(id, workAuthority), before);
      signedIn = true;
      assert.deepEqual(await retry(request), refusal);
      assert.equal(f.retryPreparations.length, 1);
      assert.equal((await retry({ ...request, requestId: "after-sign-in" })).status, "recorded");
      assert.deepEqual(f.retryStates, [before, before]);
    }
  });
  await assertContractCase("ADR-369/PM-124/125: a selected takeover preflights its target while retaining old Task custody", async () => {
    const f = fixture({}, undefined, undefined, false, {}, { "worker-a": { runtimeKind: "codex-cli" }, "worker-b": { runtimeKind: "claude-code-cli" } });
    const id = (await f.delegate([assignment("handoff-preflight", "worker-a")])).taskIds[0];
    const before = await f.workItems.read(id, workAuthority);
    const result = await f.service().command(authority, turn, "retry_work", { requestId: "healthy-target",
      arguments: { workItemId: id, expectedVersion: before.version, profileId: "worker-b", reason: "Selected another model." } });
    assert.equal(result.status, "recorded");
    assert.deepEqual(f.retryTargets, ["worker-b"]);
    assert.deepEqual(f.retryStates, [before], "readiness for the selected target does not replace old-owner custody proof");
  });
  await assertContractCase("P10REVIEWPREFLIGHT-01/PM-124/125/FR-RUNTIME-008/009: review repair reconciles the submitted generation before renewing authority", async () => {
    let f, submitted;
    const repository = { repositoryId: "review-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    f = fixture({ projectRepository: repository }, async state => {
      assert.deepEqual(state, submitted, "preflight receives the exact old submitted contract, generation and evidence");
      assert.deepEqual(await f.workItems.read(state.id, workAuthority), submitted, "the submitted Task is unchanged during preflight");
      assert.equal(f.actionCalls.length, 0);
    });
    const id = (await f.delegate([assignment("review-repair", "worker-a", { completion: "managerReview", paths: ["app/src/review.ts"] })])).taskIds[0];
    await f.submit(id);
    submitted = await f.workItems.read(id, workAuthority);
    const repairPaths = ["app/src/review.ts", "package.json", "package-lock.json"];
    const envelope = { requestId: "review-preflight", arguments: { workItemId: id, expectedVersion: submitted.version,
      findings: ["Fix the reported edge case."], paths: [...repairPaths, repairPaths[0]] } };
    const result = await f.service().command(authority, turn, "request_changes", envelope);
    assert.equal(result.status, "recorded");
    const repaired = await f.workItems.read(id, workAuthority);
    assert.equal(repaired.lifecycle, "IN_PROGRESS");
    assert.equal(repaired.version, submitted.version + 2);
    assert.equal(repaired.assignmentGeneration, submitted.assignmentGeneration + 1);
    assert.deepEqual(repaired.assignments.at(-1).owner, submitted.assignments.at(-1).owner);
    assert.deepEqual(repaired.submissions, submitted.submissions);
    assert.deepEqual(repaired.executionContract, { ...submitted.executionContract,
      git: { ...submitted.executionContract.git, ownedPaths: repairPaths },
      acceptanceCriteria: [`${AGENT_REVIEW_FINDING_PREFIX}Fix the reported edge case.`, ...submitted.executionContract.acceptanceCriteria] });
    assert.deepEqual(f.retryStates[0].executionContract, submitted.executionContract,
      "expanding conflict scope does not change the submitted custody checked before the same owner resumes");
    assert.deepEqual(f.actionCalls[1].git.ownedPaths, repairPaths, "the complete scope reaches the findings handover, not a later retry");
    assert.deepEqual(await f.service().command(authority, turn, "request_changes", envelope), result);
    assert.equal(f.retryPreparations.length, 1, "a committed public replay does not reconcile custody again");
    assert.equal(f.actionCalls.length, 2);
    assert.deepEqual(await f.workItems.read(id, workAuthority), repaired);

    for (const failure of ["TASK_RETRY_ATTEMPT_STILL_RUNNING", "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", "ACP_PROCESS_STOP_UNCONFIRMED"]) {
      const blocked = fixture({}, failure);
      const taskId = (await blocked.delegate([assignment("review-refusal", "worker-a", { completion: "managerReview" })])).taskIds[0];
      await blocked.submit(taskId);
      const before = await blocked.workItems.read(taskId, workAuthority);
      const request = { requestId: "refused-review", arguments: { workItemId: taskId, expectedVersion: before.version, findings: ["Repair this result."] } };
      const refused = await blocked.service().command(authority, turn, "request_changes", request);
      assert.equal(refused.code, failure);
      assert.equal(refused.statusCode, 409);
      assert.equal(blocked.actionCalls.length, 0, "no review or handover may schedule repair after custody refusal");
      assert.deepEqual(await blocked.workItems.read(taskId, workAuthority), before, "version, generation, contract, owner and submission remain VERIFYING");
      assert.deepEqual(await blocked.service().command(authority, turn, "request_changes", request), refused);
      assert.equal(blocked.retryPreparations.length, 1, "a definite refusal reuses its receipt");
    }

    const stale = fixture();
    const staleId = (await stale.delegate([assignment("stale-review", "worker-a", { completion: "managerReview" })])).taskIds[0];
    await stale.submit(staleId);
    const current = await stale.workItems.read(staleId, workAuthority);
    const rejected = await stale.service().command(authority, turn, "request_changes", { requestId: "stale-review", arguments: {
      workItemId: staleId, expectedVersion: current.version - 1, findings: ["Repair this result."], paths: repairPaths } });
    assert.equal(rejected.code, "MANAGER_TOOL_REVIEW_NOT_PENDING");
    const invalid = await stale.service().command(authority, turn, "request_changes", { requestId: "invalid-review", arguments: {
      workItemId: staleId, expectedVersion: current.version, findings: [] } });
    assert.equal(invalid.code, "MANAGER_TOOL_FINDINGS_INVALID");
    assert.equal(stale.retryPreparations.length, 0);
    assert.equal(stale.actionCalls.length, 0);
    assert.deepEqual(await stale.workItems.read(staleId, workAuthority), current);
    for (const [index, paths] of [[], ["../escape"], ["/absolute"], ["C:/absolute"], ["src\\file"], Array(65).fill("src/file"), null, "src/file"].entries()) {
      const malformed = await stale.service().command(authority, turn, "request_changes", { requestId: `review-invalid-paths-${index}`,
        arguments: { workItemId: staleId, expectedVersion: current.version, findings: ["Repair this result."], paths } });
      assert.equal(malformed.code, "MANAGER_TOOL_OWNED_PATHS_INVALID");
    }
    const noGit = await stale.service().command(authority, turn, "request_changes", { requestId: "review-paths-without-git",
      arguments: { workItemId: staleId, expectedVersion: current.version, findings: ["Repair this result."], paths: repairPaths } });
    assert.equal(noGit.code, "MANAGER_TOOL_RETRY_PATHS_REQUIRE_GIT");
    assert.equal(stale.retryPreparations.length, 0);
    assert.equal(stale.actionCalls.length, 0);
    assert.deepEqual(await stale.workItems.read(staleId, workAuthority), current, "invalid scope never reopens the submission");

    const parallel = fixture({ projectRepository: repository });
    const [source, sibling] = (await parallel.delegate([
      assignment("scope-repair", "worker-a", { paths: ["app/src/review.ts"], completion: "managerReview" }),
      assignment("active-package-writer", "worker-b", { paths: ["package-lock.json"] }),
    ])).taskIds;
    await parallel.submit(source);
    const beforeOverlap = await parallel.workItems.read(source, workAuthority);
    const overlap = await parallel.service().command(authority, turn, "request_changes", { requestId: "review-overlap",
      arguments: { workItemId: source, expectedVersion: beforeOverlap.version, findings: ["Resolve the package conflict."], paths: repairPaths } });
    assert.equal(overlap.code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    assert.equal(parallel.retryPreparations.length, 0, "another active writer is checked before custody I/O");
    assert.equal(parallel.actionCalls.length, 0);
    assert.deepEqual(await parallel.workItems.read(source, workAuthority), beforeOverlap);
    assert.equal((await parallel.workItems.read(sibling, workAuthority)).lifecycle, "IN_PROGRESS");

    let raced, peerId;
    raced = fixture({ projectRepository: repository }, async () => {
      const peer = await raced.workItems.read(peerId, workAuthority);
      await raced.workItems.update({ workItemId: peerId, expectedVersion: peer.version, input: { executionContract: {
        ...peer.executionContract, git: { ...peer.executionContract.git, ownedPaths: ["package-lock.json"] } } },
        idempotencyKey: "review-peer-scope-race", idempotencyFingerprint: "review-peer-scope-race" }, workAuthority);
    });
    const [racedSource, racedPeer] = (await raced.delegate([
      assignment("raced-scope-repair", "worker-a", { paths: ["app/src/review.ts"], completion: "managerReview" }),
      assignment("raced-package-writer", "worker-b", { paths: ["src/peer.ts"] }),
    ])).taskIds;
    peerId = racedPeer;
    await raced.submit(racedSource);
    const beforeRace = await raced.workItems.read(racedSource, workAuthority);
    const lateOverlap = await raced.service().command(authority, turn, "request_changes", { requestId: "review-late-overlap",
      arguments: { workItemId: racedSource, expectedVersion: beforeRace.version, findings: ["Resolve the package conflict."], paths: repairPaths } });
    assert.equal(lateOverlap.code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    assert.equal(raced.retryPreparations.length, 1);
    assert.equal(raced.actionCalls.length, 0);
    assert.deepEqual(await raced.workItems.read(racedSource, workAuthority), beforeRace,
      "a writer admitted during preflight prevents the scope change before findings or handover commit");

    let revoked = false;
    const changed = fixture({ projectRepository: repository }, async () => { revoked = true; });
    const changedId = (await changed.delegate([assignment("authority-review", "worker-a", { completion: "managerReview", paths: ["app/src/review.ts"] })])).taskIds[0];
    await changed.submit(changedId);
    const original = await changed.workItems.read(changedId, workAuthority);
    const currentAuthority = { ...authority, validate: async () => {
      if (revoked) throw Object.assign(new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED"),
        { statusCode: 409, orchestraReasonCode: "MANAGER_CONTEXT_AUTHORITY_CHANGED" });
    } };
    const expired = await changed.service().command(currentAuthority, turn, "request_changes", { requestId: "expired-review", arguments: {
      workItemId: changedId, expectedVersion: original.version, findings: ["Repair this result."], paths: repairPaths } });
    assert.equal(expired.code, "MANAGER_CONTEXT_AUTHORITY_CHANGED");
    assert.equal(changed.retryPreparations.length, 1);
    assert.equal(changed.actionCalls.length, 0);
    assert.deepEqual(await changed.workItems.read(changedId, workAuthority), original, "authority lost during custody I/O cannot reopen the submission");
  });
  for (const bindingChanged of [false, true]) {
    await assertContractCase(`PM-125/134: an accepted correction outlasts its turn, project binding changed: ${bindingChanged}`, { timeout: 3000 }, async () => {
      const preflight = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const f = fixture({}, async () => { preflight.resolve(); await finish.promise; });
      const [id] = (await f.delegate([assignment("slow-repair", "worker-a", { completion: "managerReview" })])).taskIds;
      await f.submit(id);
      const submitted = await f.workItems.read(id, workAuthority);
      let current = true;
      const service = f.service();
      const bridge = new ManagerContextBridgeService({ tenantId: authority.tenantId, nextId: () => "repair", digest,
        command: (...args) => service.command(...args),
        isCurrent: async () => current, capabilities: { issue: () => ({ bearerToken: "token", tokenDigest: "token" }),
          matches: (candidate, expected) => candidate === expected } });
      const session = bridge.provision({ projectId: authority.projectId, projectRevision: 1, agentId: authority.actorId,
        runtimeKind: "codex-cli", workspaceRoot: "C:/workspace" });
      await bridge.activate(session.subjectId, turn);
      const request = { requestId: "slow-repair", arguments: { workItemId: id, expectedVersion: submitted.version,
        findings: ["Resolve the conflict and rerun checks."] } };
      const correction = bridge.command(session.subjectId, "request_changes", request);
      try {
        await Promise.race([preflight.promise, correction.then(() => assert.fail("Correction finished before preflight."))]);
        assert.equal((await f.journal.pending({ tenantId: authority.tenantId, projectId: authority.projectId })).length, 1);
        bridge.deactivate(session.subjectId, turn.attemptId);
        current = !bindingChanged;
        await assert.rejects(bridge.commandAuthority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
      } finally {
        finish.resolve();
      }
      const result = await correction;
      const state = await f.workItems.read(id, workAuthority);
      if (bindingChanged) {
        assert.equal(result.code, "MANAGER_CONTEXT_AUTHORITY_CHANGED");
        assert.deepEqual(state, submitted);
      } else {
        assert.equal(result.status, "recorded");
        assert.equal(state.lifecycle, "IN_PROGRESS");
        assert.deepEqual(state.assignments.at(-1).owner, submitted.assignments.at(-1).owner);
        assert.equal(state.assignmentGeneration, submitted.assignmentGeneration + 1);
      }
    });
  }
  await assertContractCase("P10ACPDEEPPATHS-01/PM-124/125/FR-RUNTIME-008/009: scoped retry validates the old contract and preserves the same Task and receipt", async () => {
    const repository = { repositoryId: "retry-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const oldPaths = ["app/src/unit-caps.ts", "app/src/migrations/0052_verified_unit_caps.sql"];
    const newPaths = [oldPaths[0], "app/src/migrations/0060_verified_unit_caps.sql"];
    const f = fixture({ projectRepository: repository });
    const id = (await f.delegate([assignment("unit-caps", "worker-a", { paths: oldPaths, completion: "managerReview" })])).taskIds[0];
    const before = await f.workItems.read(id, workAuthority), oldPacket = structuredClone(f.activations[0].activation.taskContext);
    const envelope = { requestId: "rename-migration", arguments: { workItemId: id, expectedVersion: before.version,
      reason: "Correct the migration filename", paths: [...newPaths, newPaths[0]] } };
    const result = await f.service().command(authority, turn, "retry_work", envelope);
    assert.equal(result.status, "recorded");
    const after = await f.workItems.read(id, workAuthority);
    assert.equal(after.assignmentGeneration, before.assignmentGeneration + 1);
    assert.equal(after.assignments.at(-1).owner.id, before.assignments.at(-1).owner.id);
    assert.deepEqual(f.retryStates[0].executionContract, before.executionContract,
      "runtime custody is checked against the original 0052 contract, never the amended scope");
    assert.deepEqual(after.executionContract, { ...before.executionContract, git: { ...before.executionContract.git, ownedPaths: newPaths } });
    assert.deepEqual(f.activations[0].activation.taskContext, oldPacket, "issued packets remain immutable");
    assert.deepEqual(await f.service().command(authority, turn, "retry_work", envelope), result);
    assert.equal(f.retryPreparations.length, 1, "a lost reply reuses its durable receipt without another preflight or handover");
    await assert.rejects(f.service().command(authority, turn, "retry_work", { ...envelope,
      arguments: { ...envelope.arguments, paths: ["other.ts"] } }), /CONFLICT|DIFFERENT|MISMATCH/i);
    const stale = await f.service().command(authority, turn, "retry_work", { ...envelope, requestId: "stale-rename" });
    assert.equal(stale.receipts[0].status, "rejected");
    assert.equal(f.retryPreparations.length, 1);
    assert.deepEqual((await f.workItems.read(id, workAuthority)).executionContract, after.executionContract);
    const groups = await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId });
    assert.ok(groups[0].manualWorkItemIds.includes(id), "the recorded review policy is not rewritten by a path correction");

    for (const [index, paths] of [[], ["../escape"], ["/absolute"], ["C:/absolute"], ["src\\file"], Array(65).fill("src/file"), null, "src/file"].entries()) {
      const rejected = await f.service().command(authority, turn, "retry_work", { requestId: `invalid-paths-${index}`,
        arguments: { workItemId: id, expectedVersion: after.version, reason: "Correct scope", paths } });
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.code, "MANAGER_TOOL_OWNED_PATHS_INVALID");
    }
    const profile = await f.service().command(authority, turn, "retry_work", { requestId: "scope-and-takeover",
      arguments: { workItemId: id, expectedVersion: after.version, reason: "Correct scope", paths: newPaths, profileId: "worker-b" } });
    assert.equal(profile.code, "MANAGER_TOOL_RETRY_PATHS_REQUIRE_SAME_OWNER");
    assert.equal(f.retryPreparations.length, 1, "argument refusal grants no native execution or takeover");
    const plain = fixture();
    const noGit = (await plain.delegate([assignment("findings", "worker-a", { artifactPolicy: "evidenceOnly" })])).taskIds[0];
    const noGitState = await plain.workItems.read(noGit, workAuthority);
    assert.equal((await plain.service().command(authority, turn, "retry_work", { requestId: "scope-without-git", arguments: {
      workItemId: noGit, expectedVersion: noGitState.version, reason: "Correct scope", paths: newPaths } })).code, "MANAGER_TOOL_RETRY_PATHS_REQUIRE_GIT");
    const directed = fixture({ projectRepository: repository });
    const humanId = (await directed.delegate([assignment("human-scoped", "worker-a", { paths: oldPaths })])).taskIds[0];
    const directedTask = await directed.workItems.read(humanId, workAuthority);
    await directed.workItems.update({ workItemId: humanId, expectedVersion: directedTask.version, input: { executionContract: {
      ...directedTask.executionContract, humanDirection: { actorId: "human", sourceMessageId: "human:scope", commandKind: "task", completion: "onValidatedSubmission" } } },
      idempotencyKey: "human-policy-fixture", idempotencyFingerprint: "human-policy-fixture" }, workAuthority);
    const humanTask = await directed.workItems.read(humanId, workAuthority);
    const humanRefused = await directed.service().command(authority, turn, "retry_work", { requestId: "agent-cannot-amend-human", arguments: {
      workItemId: humanId, expectedVersion: humanTask.version, reason: "Correct filename", paths: newPaths } });
    assert.equal(humanRefused.code, "MANAGER_TOOL_HUMAN_DIRECTION_REQUIRED");
    assert.equal(humanRefused.statusCode, 403);
    assert.equal(directed.retryPreparations.length, 0);
    assert.deepEqual(await directed.workItems.read(humanId, workAuthority), humanTask, "human authorship and checked-submission policy remain fenced");
    for (const failure of ["TASK_RETRY_ATTEMPT_STILL_RUNNING", "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN"]) {
      const blocked = fixture({ projectRepository: repository }, failure);
      const taskId = (await blocked.delegate([assignment("blocked", "worker-a", { paths: oldPaths })])).taskIds[0];
      const original = await blocked.workItems.read(taskId, workAuthority);
      const refused = await blocked.service().command(authority, turn, "retry_work", { requestId: "blocked-scope", arguments: {
        workItemId: taskId, expectedVersion: original.version, reason: "Correct filename", paths: newPaths } });
      assert.equal(refused.code, failure);
      assert.equal(blocked.actionCalls.length, 0);
      assert.deepEqual(await blocked.workItems.read(taskId, workAuthority), original, "running and unknown effects retain the entire original state");
    }
  });
  await assertContractCase("P10ACPDEEPPATHS-01/ADR-284/356: current shared writers and transitive dependency ordering fence amended paths", async () => {
    const repository = { repositoryId: "retry-repository", repositoryGeneration: 1, headCommit: "a".repeat(40) };
    const change = async (f, id, paths, requestId = "amend-paths") => {
      const state = await f.workItems.read(id, workAuthority);
      return f.service().command(authority, turn, "retry_work", { requestId, arguments: {
        workItemId: id, expectedVersion: state.version, reason: "Correct the allowed file scope", paths } });
    };
    const parallel = fixture({ projectRepository: repository });
    const [first, second] = (await parallel.delegate([assignment("api", "worker-a", { paths: ["src/api/"] }),
      assignment("ui", "worker-b", { paths: ["src/ui/"] })])).taskIds;
    assert.equal((await change(parallel, first, ["src/ui/file.ts"])).code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    assert.equal(parallel.retryPreparations.length, 0, "scope refusal precedes target custody changes");
    const sibling = await parallel.workItems.read(second, workAuthority);
    await parallel.workItems.update({ workItemId: second, expectedVersion: sibling.version, input: { executionContract: {
      ...sibling.executionContract, git: { ...sibling.executionContract.git, ownedPaths: ["src/current/"] } } },
      idempotencyKey: "current-sibling-scope", idempotencyFingerprint: "current-sibling-scope" }, workAuthority);
    assert.equal((await change(parallel, first, ["src/current/file.ts"], "current-scope")).code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP",
      "the canonical current contract, not the original delegation, defines a sibling's owned paths");

    const ordered = fixture({ projectRepository: repository });
    const [upstream, middle, downstream] = (await ordered.delegate([
      assignment("upstream", "worker-a", { paths: ["app/old.sql"], completion: "managerReview" }),
      assignment("middle", "worker-b", { artifactPolicy: "evidenceOnly", dependsOn: ["upstream"] }),
      assignment("downstream", "worker-b", { paths: ["app/"], dependsOn: ["middle"] }),
    ])).taskIds;
    assert.equal((await ordered.workItems.read(downstream, workAuthority)).lifecycle, "CLAIMED");
    assert.equal((await change(ordered, upstream, ["app/new.sql"])).status, "recorded",
      "a transitive not-yet-started downstream scope may overlap its prerequisite's correction");
    await ordered.submit(upstream);
    await ordered.reconcile(ordered.lifecycle({ dependencyReady: (state, dependent) => dependencySatisfied(ordered.project.team, state, dependent) }));
    assert.equal((await ordered.workItems.read(middle, workAuthority)).lifecycle, "IN_PROGRESS");
    await ordered.ownerClose(middle);
    await ordered.reconcile(ordered.lifecycle({ dependencyReady: (state, dependent) => dependencySatisfied(ordered.project.team, state, dependent) }));
    assert.equal((await ordered.workItems.read(downstream, workAuthority)).lifecycle, "IN_PROGRESS",
      "the real ADR-356 submission/dependency lifecycle admits the downstream writer before prerequisite review");
    const reviewed = await ordered.workItems.read(upstream, workAuthority);
    await ordered.service().command(authority, turn, "request_changes", { requestId: "repair-submitted-source", arguments: {
      workItemId: upstream, expectedVersion: reviewed.version, findings: ["Correct the submitted migration scope"] } });
    assert.equal((await ordered.workItems.read(upstream, workAuthority)).lifecycle, "IN_PROGRESS");
    const count = ordered.retryPreparations.length;
    assert.equal((await change(ordered, upstream, ["app/again.sql"], "running-downstream")).code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP",
      "ADR-356 can admit a downstream writer before the prerequisite returns for repair; ordering cannot revoke its grant");
    assert.equal(ordered.retryPreparations.length, count, "the target retry never quiesces an admitted sibling");
    assert.equal((await ordered.workItems.read(middle, workAuthority)).lifecycle, "CLOSED", "completed read-only intermediate relations remain in the traversal");

    const submitted = fixture({ projectRepository: repository });
    const [source, target] = (await submitted.delegate([assignment("source", "worker-a", { paths: ["app/"], completion: "managerReview" }),
      assignment("target", "worker-b", { paths: ["app/new.sql"], dependsOn: ["source"] })])).taskIds;
    await submitted.submit(source);
    await submitted.reconcile(submitted.lifecycle({ dependencyReady: (state, dependent) => dependencySatisfied(submitted.project.team, state, dependent) }));
    assert.equal((await submitted.workItems.read(source, workAuthority)).lifecycle, "VERIFYING");
    assert.equal((await change(submitted, target, ["app/final.sql"])).status, "recorded",
      "an ordered submitted shared result retains ADR-356 admission without a new review gate");

    let changing, peerId;
    changing = fixture({ projectRepository: repository }, async () => {
      const peer = await changing.workItems.read(peerId, workAuthority);
      await changing.workItems.update({ workItemId: peerId, expectedVersion: peer.version, input: { executionContract: {
        ...peer.executionContract, git: { ...peer.executionContract.git, ownedPaths: ["src/new/"] } } },
        idempotencyKey: "scope-during-preflight", idempotencyFingerprint: "scope-during-preflight" }, workAuthority);
    });
    const changingIds = (await changing.delegate([assignment("first", "worker-a", { paths: ["src/old/"] }),
      assignment("second", "worker-b", { paths: ["src/peer/"] })])).taskIds;
    peerId = changingIds[1];
    const previous = await changing.workItems.read(changingIds[0], workAuthority);
    assert.equal((await change(changing, changingIds[0], ["src/new/file.ts"])).code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    assert.deepEqual(await changing.workItems.read(changingIds[0], workAuthority), previous,
      "a sibling change during old-runtime preflight is rechecked before the versioned handover");
  });
  await assertContractCase("PM-124/FR-RUNTIME-009: a second oversized request needs user action without scoring an agent failure", async () => {
    const stops = new Set([1]);
    const f = fixture({}, undefined, { unchargedGenerations: () => stops,
      repeatedRequestTooLarge: state => stops.has(state.assignmentGeneration) && stops.has(state.assignmentGeneration - 1) });
    const [id] = (await f.delegate([assignment("too-large", "worker-a")])).taskIds;
    const issue = async (tool, requestId) => f.service().command(authority, turn, tool, { requestId,
      arguments: { workItemId: id, expectedVersion: (await f.workItems.read(id, workAuthority)).version, reason: "Continue saved work" } });
    assert.equal((await issue("retry_work", "fresh-context")).status, "recorded");
    stops.add(2);
    const detail = await f.service().command(authority, turn, "get_work", { requestId: "check-context", arguments: { workItemId: id } });
    assert.equal(detail.retries.usedWithoutSubmission, 0);
    assert.equal(detail.recovery.next, "human");
    for (const tool of ["retry_work", "restart_work"]) {
      const result = await issue(tool, "repeated-" + tool);
      assert.equal(result.status, "awaitingHuman");
      assert.equal(result.reasonCode, "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE");
    }
    assert.equal((await f.workItems.read(id, workAuthority)).assignmentGeneration, 2);
  });
  await assertContractCase("PM-124/FR-RUNTIME-009: login interruptions preserve the same owner's real retry count and limit", async () => {
    const stops = new Set();
    const f = fixture({}, undefined, { unchargedGenerations: () => stops });
    const [id] = (await f.delegate([assignment("needs-login", "worker-a")])).taskIds;
    const detail = requestId => f.service().command(authority, turn, "get_work", { requestId, arguments: { workItemId: id } });
    const retry = async requestId => f.service().command(authority, turn, "retry_work", { requestId,
      arguments: { workItemId: id, expectedVersion: (await f.workItems.read(id, workAuthority)).version, reason: "Continue saved work" } });
    for (let index = 1; index <= TASK_RETRIES; index++) {
      assert.equal((await retry(`allowed-${index}`)).status, "recorded");
    }
    const interrupted = await f.workItems.read(id, workAuthority);
    stops.add(interrupted.assignmentGeneration);
    assert.equal((await detail("interrupted")).retries.usedWithoutSubmission, TASK_RETRIES - 1);
    assert.equal((await retry("after-login")).status, "recorded");
    assert.equal((await detail("resumed")).retries.usedWithoutSubmission, TASK_RETRIES);
    assert.equal((await retry("no-extra-retry")).code, "MANAGER_TOOL_TASK_RETRY_LIMIT_REACHED");
    assert.equal((await f.workItems.read(id, workAuthority)).assignmentGeneration, interrupted.assignmentGeneration + 1);
  });
  await assertContractCase("PM-124: a sign-in-only owner does not spend a takeover or mark a model tried", () => {
    const state = (owners, afterLogin = []) => ({ submissions: [], assignments: owners.map((id, i) => ({
      generation: i + 1, owner: { kind: "agent", id }, assignedAt: String(i), active: i === owners.length - 1,
      responsibilityAssignmentId: afterLogin.includes(i + 1) ? `responsibility:sign-in:human-provider-retry:${i}` : "ordinary",
    })) });
    const original = state(["a", "b", "b", "c"]);
    const history = taskRecoveryHistory(original, new Set([2, 3]));
    assert.equal(history.takeovers, 1);
    assert.deepEqual(history.task.assignments.map(a => a.owner.id), ["a", "c"]);
    assert.equal(original.assignments.length, 4);
    assert.equal(taskRecoveryHistory(state(["a", "a", "a"], [2, 3])).retries, 0);
    assert.equal(taskRecoveryHistory(state(["a", "a", "a", "a"], [3, 4]), new Set([2, 3])).retries, 1);
    assert.equal(taskRecoveryHistory(state(["a", "b", "b"], [3])).takeovers, 1);
    const granted = state(["a", "a", "a", "a"], [4]);
    granted.assignments[2].responsibilityAssignmentId = "responsibility:task:owner:token-budget-continue:1";
    assert.equal(taskRecoveryHistory(granted).retries, 0);
  });
  await assertContractCase("P10RETRYLOOP-01/ADR-253: same-Task retries stop at the fence until the owner submits", async () => {
    const f = fixture();
    const plan = await f.delegate([assignment("flaky", "worker-a")]);
    const id = plan.taskIds[0];
    const retry = async requestId => {
      const current = await f.workItems.read(id, workAuthority);
      return f.service().command(authority, turn, "retry_work", { requestId,
        arguments: { workItemId: id, expectedVersion: current.version, reason: "Runtime failed again" } });
    };
    for (let attempt = 1; attempt <= TASK_RETRIES; attempt++) {
      assert.equal((await retry(`retry-${attempt}`)).status, "recorded");
    }
    const detail = await f.service().command(authority, turn, "get_work", { requestId: "inspect-retries", arguments: { workItemId: id } });
    assert.deepEqual(detail.retries, { usedWithoutSubmission: TASK_RETRIES, limit: TASK_RETRIES });
    const before = await f.workItems.read(id, workAuthority);
    const refused = await retry("retry-over-limit");
    assert.equal(refused.status, "rejected");
    assert.equal(refused.code, "MANAGER_TOOL_TASK_RETRY_LIMIT_REACHED");
    assert.equal(f.retryPreparations.length, TASK_RETRIES, "a refused retry touches no runtime custody");
    assert.equal((await f.workItems.read(id, workAuthority)).assignmentGeneration, before.assignmentGeneration);
    // An owner submission is progress: only assignments after it count again.
    const assigned = (time, id = "worker-a") => ({ generation: 1, owner: { kind: "agent", id }, responsibilityAssignmentId: "r",
      assignedAt: `2026-09-15T${time}:00.000Z`, active: true });
    const count = (assignments, submissions = []) => managerTaskRetriesWithoutSubmission({ assignments, submissions });
    assert.equal(count([assigned("12:00")]), 0);
    assert.equal(count(["12:00", "12:01", "12:02"].map(time => assigned(time))), 2);
    assert.equal(count(["12:00", "12:01", "12:06"].map(time => assigned(time)), [{ submittedAt: "2026-09-15T12:05:00.000Z" }]), 1);
    // A deliberate reassignment starts the new owner's budget; returning to a prior owner resumes its count.
    assert.equal(count([assigned("12:00"), assigned("12:01"), assigned("12:02", "worker-b")]), 0);
    assert.equal(count([assigned("12:00"), assigned("12:01", "worker-b"), assigned("12:02")]), 1);
  });
  await assertContractCase("ADR-319/356/358/374: a stalled Task goes to the same subagent, then at once to a fresh subagent (other models first), then the Agent's own rescue, which asks the human; bookkeeping never refuses a step, and every refusal names the next one", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    // Worker A runs Qwen 3.8, worker B Sol 6.1 and the Agent gpt-6-astra.
    const astra = { configuredModel: "gpt-6-astra" };
    const models = { "worker-a": { configuredModel: "qwen-3.8" }, "worker-b": { configuredModel: "sol-6.1" } };
    const f = fixture({ projectRepository: repository }, undefined, undefined, false, astra, models);
    const plan = await f.delegate([assignment("flaky", "worker-a")], "takeover-plan");
    const id = plan.taskIds[0];
    const filed = await f.workItems.read(id, workAuthority);
    const stalled = filed.assignments.at(-1).owner.id;
    const retry = async (requestId, extra = {}, on = f, workItemId = id) => {
      const current = await on.workItems.read(workItemId, workAuthority);
      return on.service().command(authority, turn, "retry_work", { requestId,
        arguments: { workItemId, expectedVersion: current.version, reason: "The subagent stopped making progress on the build.", ...extra } });
    };
    for (let attempt = 1; attempt <= TASK_RETRIES; attempt++) assert.equal((await retry(`stall-${attempt}`)).status, "recorded");
    const spent = await retry("stall-over-limit");
    assert.equal(spent.code, "MANAGER_TOOL_TASK_RETRY_LIMIT_REACHED");
    // ADR-374: the refusal names the concrete next step, the profile of the model that has not failed it first.
    assert.match(spent.instruction, /^This subagent has used its retries without a result\. Next: retry_work with profileId hands the Task and its saved work to a fresh subagent at once\. Name the first that fits: worker-b, worker-a\./u,
      "the refusal points at a takeover instead of stopping");
    assert.doesNotMatch(spent.instruction, /ask the human/u);

    // Subagents do the work: while a subagent model is untried the Agent cannot take the Task, and the refusal names who can.
    const preparations = f.retryPreparations.length;
    const self = await retry("takeover-self", { profileId: "lead" });
    assert.equal(self.code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS");
    assert.match(self.instruction, /^Subagents do the work while you plan and review, and a subagent of a model that has not failed this Task is still free\. Next: retry_work with profileId hands the Task and its saved work to a fresh subagent at once\. Name the first that fits: worker-b, worker-a\./u,
      "the profiles of models that have not failed it come first");
    assert.match(self.instruction, /Your own rescue comes once every subagent model has failed it or takeovers have run out, and the human allows it\. The human can also hand you a Task\.$/u);
    // ADR-374: get_work names the step to take if the Task stalls, and the Agent's restarts of its line.
    const ladder = await f.service().command(authority, turn, "get_work", { requestId: "inspect-ladder", arguments: { workItemId: id } });
    assert.deepEqual([ladder.recovery.next, ladder.recovery.profiles, ladder.recovery.takeoversLeft], ["handover", ["worker-b", "worker-a"], TASK_TAKEOVERS]);
    assert.match(ladder.recovery.ifStalled, /^Next: retry_work with profileId hands the Task/u);
    assert.deepEqual(ladder.restarts, { usedByYou: 0, limit: 1 });
    for (const profileId of ["nobody", stalled]) {
      assert.equal((await retry(`takeover-${profileId}`, { profileId })).code, "MANAGER_JIRA_ACTION_AGENT_NOT_ROSTERED",
        "a takeover names a team profile, never a subagent");
    }
    assert.equal(f.retryPreparations.length, preparations, "a refused takeover touches no runtime custody");

    // ADR-358: after the same preflight, a fresh subagent of another model takes the Task over at once.
    const envelope = { requestId: "takeover-other-model", arguments: { workItemId: id, expectedVersion: (await f.workItems.read(id, workAuthority)).version,
      reason: "The subagent stopped making progress on the build.", profileId: "worker-b" } };
    const took = await f.service().command(authority, turn, "retry_work", envelope);
    assert.equal(took.status, "recorded", JSON.stringify(took));
    const fresh = took.owner;
    assert.equal(subagentProfileId(fresh), "worker-b");
    assert.notEqual(fresh, stalled);
    assert.match(took.attention, /now owns this Task and continues from its saved work/u);
    assert.equal(took.warning, undefined, "a model that has not failed the Task takes it over without a warning");
    assert.equal(f.retryPreparations.length, preparations + 1, "the takeover checks that the stalled turn has ended");
    assert.deepEqual([f.actionCalls.at(-1).action, f.actionCalls.at(-1).agentId], ["handover", fresh]);
    const after = await f.workItems.read(id, workAuthority);
    assert.equal(after.assignments.at(-1).owner.id, fresh, "the fresh subagent owns the same Task without waiting for the human");
    assert.deepEqual([after.waitKind, after.attention, taskTakeoverRequest(after)], ["NONE", "NORMAL", undefined], "no card, nothing waits");
    assert.deepEqual(after.executionContract.git, filed.executionContract.git, "the same checkout and branch");
    assert.deepEqual(after.executionContract.acceptanceCriteria, filed.executionContract.acceptanceCriteria);
    // A lost reply replays the same answer and hands nothing over again.
    assert.deepEqual(await f.service().command(authority, turn, "retry_work", envelope), took);
    assert.equal(f.retryPreparations.length, preparations + 1);
    assert.equal((await f.workItems.read(id, workAuthority)).version, after.version);
    const inspected = await f.service().command(authority, turn, "get_work", { requestId: "inspect-takeover", arguments: { workItemId: id } });
    assert.deepEqual(inspected.retries, { usedWithoutSubmission: 0, limit: TASK_RETRIES }, "the fresh subagent has its own retries");
    assert.deepEqual(inspected.takeovers, { usedWithoutSubmission: 1, limit: TASK_TAKEOVERS });
    assert.equal((await retry("fresh-retry")).status, "recorded");
    assert.equal((await f.workItems.read(id, workAuthority)).assignments.at(-1).owner.id, fresh, "a plain retry keeps the fresh subagent");

    // ADR-374: both subagent models have failed it now, and a profile of a model that failed it still takes
    // it over at once, with a warning.
    const repeated = await retry("takeover-tried-model", { profileId: "worker-a" });
    assert.equal(repeated.status, "recorded", JSON.stringify(repeated));
    assert.equal(subagentProfileId(repeated.owner), "worker-a");
    assert.match(repeated.warning, /^A subagent of this model already failed this Task since its last submission, and subagents of one model tend to fail it the same way\. No profile of another model is on the team\.$/u);
    assert.deepEqual(f.recoveryWarnings.map(({ code, step, workItemId, projectId }) => [code, step, workItemId, projectId]),
      [["TASK_RECOVERY_REPEATS_MODEL", "handover", id, "project-1"]], "the warning is logged with stable codes and IDs only");
    const second = repeated.owner;

    // ADR-356/358: the rescue is by a fresh subagent of the Agent's own profile, and it alone waits for the human's answer.
    const rescue = await retry("rescue", { profileId: "lead" });
    assert.equal(rescue.status, "awaitingHuman");
    assert.equal(rescue.warning, undefined, "the Agent's own model has not failed it");
    assert.match(rescue.attention, /project setting can approve your takeover automatically\. Otherwise the user decides in Chat/u);
    const waiting = await f.workItems.read(id, workAuthority);
    assert.equal(waiting.assignments.at(-1).owner.id, second, "nothing is handed over before the human answers");
    assert.deepEqual([waiting.waitKind, waiting.attention], ["APPROVAL", "NEEDS_INPUT"]);
    assert.deepEqual(taskTakeoverRequest(waiting), { profileId: "lead", reason: "The subagent stopped making progress on the build." });
    for (const extra of [{ profileId: "worker-a" }, {}]) {
      const again = await retry(`while-waiting-${Object.keys(extra).length}`, extra);
      assert.equal(again.code, "MANAGER_TOOL_TAKEOVER_AWAITING_HUMAN");
      assert.match(again.instruction, /takeover decision is pending/u);
    }
    const detail = await f.service().command(authority, turn, "get_work", { requestId: "inspect-request", arguments: { workItemId: id } });
    assert.equal(detail.work.takeoverRequestedFor, "lead");
    assert.equal(detail.work.waitReason, "The subagent stopped making progress on the build.");
    // The human's Allow is one change: a fresh subagent of the Agent owns the same Task and contract, and the wait ends.
    const human = { ...workAuthority, actor: { kind: "user", id: "human" } };
    const allow = async (state, sourceId, on = f) => {
      const request = taskTakeoverRequest(state);
      const agentId = spawnSubagentId(request.profileId, "takeover", state.id, sourceId);
      await on.workItems.handover({ workItemId: state.id, expectedVersion: state.version, idempotencyKey: sourceId, idempotencyFingerprint: sourceId,
        targetOwner: { kind: "agent", id: agentId }, responsibilityAssignmentId: `responsibility:${state.id}:${agentId}`,
        executionContract: state.executionContract, clearsTakeoverWait: true }, human);
      return agentId;
    };
    const rescuer = await allow(waiting, "task-takeover:allow-rescue");
    const rescued = await f.workItems.read(id, workAuthority);
    assert.deepEqual([rescued.waitKind, rescued.attention, rescued.waitReasonRef], ["NONE", "NORMAL", undefined], "the human's Allow ends the wait");
    assert.deepEqual(rescued.executionContract.git, filed.executionContract.git, "the rescuer keeps the same checkout");
    await assert.rejects(f.workItems.handover({ workItemId: id, expectedVersion: rescued.version, idempotencyKey: "late", idempotencyFingerprint: "late",
      targetOwner: { kind: "agent", id: rescuer }, responsibilityAssignmentId: "late", clearsTakeoverWait: true }, human),
      /WORK_ITEM_TAKEOVER_NOT_PENDING|no takeover/u, "an Allow without a waiting request changes nothing");
    assert.equal(subagentProfileId(rescuer), "lead");
    assert.equal((await f.workItems.read(id, workAuthority)).assignments.at(-1).owner.id, rescuer);
    const again = await retry("rescue-again", { profileId: "lead" });
    assert.equal(again.code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS", "the rescue happens once per Task without a submission");
    assert.match(again.instruction, new RegExp(`^You already took this Task over with a fresh subagent of yours since its last submission\\. Next: retry_work without profileId retries the same subagent with its saved work \\(${TASK_RETRIES} retries left\\)\\.$`, "u"),
      "the rescuer has retries of its own");
    for (let attempt = 1; attempt <= TASK_RETRIES; attempt++) {
      assert.equal((await retry(`rescuer-retry-${attempt}`)).status, "recorded", "a plain retry keeps the Agent's subagent");
    }
    // Retries, takeovers and the rescue used: the next step is the restart, whose copy starts every step over.
    const rescuerSpent = await retry("rescuer-spent");
    assert.equal(rescuerSpent.code, "MANAGER_TOOL_TASK_RETRY_LIMIT_REACHED");
    assert.match(rescuerSpent.instruction, /Next: restart_work tombstones this Task and files a fresh copy with the same saved work, on which every step starts over\. Name the first profile that fits: worker-a, worker-b \(1 restart left\)\.$/u);
    const restartedCopy = await f.service().command(authority, turn, "restart_work", { requestId: "restart-spent",
      arguments: { workItemId: id, expectedVersion: (await f.workItems.read(id, workAuthority)).version, reason: "Every step failed.", profileId: "worker-b" } });
    assert.equal(restartedCopy.status, "restarted", JSON.stringify(restartedCopy));
    const copyId = restartedCopy.replacementId;
    // On the copy every step starts over, and the Agent's restart is counted on its line.
    const copyDetail = await f.service().command(authority, turn, "get_work", { requestId: "inspect-copy", arguments: { workItemId: copyId } });
    assert.deepEqual([copyDetail.retries.usedWithoutSubmission, copyDetail.takeovers.usedWithoutSubmission, copyDetail.recovery.next], [0, 0, "retry"]);
    assert.deepEqual(copyDetail.restarts, { usedByYou: 1, limit: 1 });
    // Recovery aimed at the tombstone goes to the copy.
    const tombstone = await retry("retry-tombstone");
    assert.equal(tombstone.code, "MANAGER_TOOL_TASK_REPLACED");
    assert.match(tombstone.instruction, new RegExp(`^This Task is a tombstone: ${copyId} replaces it with the same saved work and fresh limits\\. Recover ${copyId} instead`, "u"));
    // The Agent's restarts of one line are bounded: past them the human decides; the Agent is told so instead of being left without a step.
    const bounded = await f.service().command(authority, turn, "restart_work", { requestId: "restart-copy",
      arguments: { workItemId: copyId, expectedVersion: (await f.workItems.read(copyId, workAuthority)).version, reason: "Again.", profileId: "worker-a" } });
    assert.equal(bounded.code, "MANAGER_TOOL_TASK_RESTART_LIMIT_REACHED");
    assert.match(bounded.instruction, /^You have restarted this Task 1 time, and its copies failed too\. Every recovery step is used up\. Do not retry it yourself: tell the human in one sentence what keeps failing\. The panel on their message box asks them to restart it with a new subagent or let you take it over\.$/u);
    assert.equal((await f.workItems.read(copyId, workAuthority)).lifecycle, "IN_PROGRESS", "a refused restart changes nothing");
    const assigned = (time, id) => ({ generation: 1, owner: { kind: "agent", id }, responsibilityAssignmentId: "r", assignedAt: `2026-09-15T${time}:00.000Z`, active: true });
    const count = (assignments, submissions = []) => managerTaskTakeoversWithoutSubmission({ assignments, submissions });
    assert.equal(count([assigned("12:00", "a"), assigned("12:01", "a")]), 0, "retries are not takeovers");
    assert.equal(count([assigned("12:00", "a"), assigned("12:01", "b"), assigned("12:02", "c")]), 2);
    assert.equal(count([assigned("12:00", "a"), assigned("12:01", "b"), assigned("12:06", "c")], [{ submittedAt: "2026-09-15T12:05:00.000Z" }]), 1,
      "a submission restores the takeovers");

    // The takeover limit still bounds fresh subagents, and the Agent's rescue is the one past it.
    const tight = fixture({ projectRepository: repository }, undefined, undefined, false, astra,
      models, undefined, adjustableLimits(() => ({ taskTakeovers: 1 })));
    const tightTask = (await tight.delegate([assignment("flaky", "worker-a")], "tight-plan")).taskIds[0];
    assert.equal((await retry("tight-takeover", { profileId: "worker-b" }, tight, tightTask)).status, "recorded");
    const limited = await retry("tight-over-limit", { profileId: "worker-a" }, tight, tightTask);
    assert.equal(limited.code, "MANAGER_TOOL_TASK_TAKEOVER_LIMIT_REACHED");
    assert.equal(limited.statusCode, 409);
    assert.match(limited.instruction, new RegExp(`^Fresh subagents have already taken this Task over 1 time without a result\\. Next: retry_work without profileId retries the same subagent with its saved work \\(${TASK_RETRIES} retries left\\)\\.$`, "u"),
      "the fresh subagent's own retries come first");
    for (let attempt = 1; attempt <= TASK_RETRIES; attempt++) assert.equal((await retry(`tight-retry-${attempt}`, {}, tight, tightTask)).status, "recorded");
    assert.match((await retry("tight-spent", { profileId: "worker-a" }, tight, tightTask)).instruction,
      /^Fresh subagents have already taken this Task over 1 time without a result\. Next: retry_work with your own ID requests one rescue with the user’s project opt-in or explicit approval\.$/u,
      "then the Agent's rescue, the one past the takeover limit");

    // Profiles that share a model count as one model: once a Qwen subagent fails, the other Qwen profile still takes it over, with a warning.
    const qwen = fixture({ projectRepository: repository }, undefined, undefined, false, astra,
      { "worker-a": { configuredModel: "qwen-3.8" }, "worker-b": { configuredModel: "QWEN-3.8" } });
    const qwenTask = (await qwen.delegate([assignment("flaky", "worker-a")], "qwen-plan")).taskIds[0];
    const sibling = await retry("qwen-sibling", { profileId: "worker-b" }, qwen, qwenTask);
    assert.equal(sibling.status, "recorded", JSON.stringify(sibling));
    assert.match(sibling.warning, /^A subagent of this model already failed this Task since its last submission/u);
    assert.equal((await retry("qwen-rescue", { profileId: "lead" }, qwen, qwenTask)).status, "awaitingHuman", "every subagent model has failed it, so the rescue is open");
    // The live bind: a subagent of the Agent's own model failed the Task while a profile of another model is still free. The refusal
    // names that profile; it used to say only "tell the human".
    const mixed = fixture({ projectRepository: repository }, undefined, undefined, false, astra, { "worker-a": { configuredModel: "GPT-6-astra" } });
    const mixedTask = (await mixed.delegate([assignment("flaky", "worker-a")], "mixed-plan")).taskIds[0];
    for (let attempt = 1; attempt <= TASK_RETRIES; attempt++) assert.equal((await retry(`mixed-retry-${attempt}`, {}, mixed, mixedTask)).status, "recorded");
    const notYet = await retry("mixed-rescue", { profileId: "lead" }, mixed, mixedTask);
    assert.equal(notYet.code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS");
    assert.match(notYet.instruction, /a subagent of a model that has not failed this Task is still free\. Next: retry_work with profileId hands the Task and its saved work to a fresh subagent at once\. Name the first that fits: worker-b, worker-a\./u);
    assert.doesNotMatch(notYet.instruction, /tell the human/u);
    // Once no other model is left, a rescue that repeats the Agent's own model goes to the human with a warning; Orchestra no longer refuses it.
    const same = fixture({ projectRepository: repository }, undefined, undefined, false, astra,
      { "worker-a": { configuredModel: "GPT-6-astra" }, "worker-b": { configuredModel: "gpt-6-ASTRA" } });
    const sameTask = (await same.delegate([assignment("flaky", "worker-a")], "same-plan")).taskIds[0];
    const repeat = await retry("same-rescue", { profileId: "lead" }, same, sameTask);
    assert.equal(repeat.status, "awaitingHuman", JSON.stringify(repeat));
    assert.match(repeat.warning, /^A subagent of your own model already failed this Task since its last submission/u);
    assert.deepEqual(same.recoveryWarnings.map(({ step }) => step), ["agentRescue"]);

    // A team with only the Agent runs Tasks through its own profile: a fresh subagent repeats the model, with a warning.
    const open = fixture({ projectRepository: repository }, undefined, undefined, true);
    const openTask = (await open.delegate([assignment("flaky", "lead")], "open-plan")).taskIds[0];
    const own = await retry("open-takeover", { profileId: "lead" }, open, openTask);
    assert.equal(own.status, "recorded", JSON.stringify(own));
    assert.equal(subagentProfileId(own.owner), "lead");
    assert.match(own.warning, /No profile of another model is on the team\.$/u);
    assert.equal((await retry("open-retry", {}, open, openTask)).status, "recorded", "the fresh subagent may retry");
  });
  await assertContractCase("ADR-230/PM-124/125: solo Manager self-delegates local Git work without a GitHub connector", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository }, undefined, undefined, true);
    const delegated = await f.delegate([assignment("solo-local-fix", "lead")]);
    const item = await f.workItems.read(delegated.taskIds[0], workAuthority);
    assert.equal(subagentProfileId(item.assignments.findLast((entry) => entry.active).owner.id), "lead");
    assert.equal(item.lifecycle, "IN_PROGRESS");
    assert.equal(item.executionContract.git.repositoryId, repository.repositoryId);
    assert.equal(item.executionContract.git.baseCommit, repository.headCommit);
    assert.equal(f.activations.length, 1);
    await f.submit(item.id); await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(item.id, workAuthority)).lifecycle, "CLOSED");
  });
  await assertContractCase("ADR-283: findings-only Tasks read the project in place; changes still get a checkout", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository });
    const plan = await f.delegate([assignment("scan", "worker-a", { artifactPolicy: "evidenceOnly" }), assignment("build", "worker-b")], "read-in-place");
    const [scan, build] = await Promise.all(plan.taskIds.map(id => f.workItems.read(id, workAuthority)));
    assert.equal(scan.executionContract.git, undefined, "no Git contract means no separate checkout");
    assert.equal(build.executionContract.git.baseCommit, repository.headCommit);
  });
  await assertContractCase("ADR-284: parallel writers must own separate paths; ordered and read-only Tasks may overlap", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository });
    const missing = await f.delegate([assignment("api", "worker-a", { paths: ["src/api/"] }), assignment("ui", "worker-b")], "paths-missing");
    assert.equal(missing.code, "MANAGER_TOOL_OWNED_PATHS_REQUIRED");
    const overlap = await f.delegate([assignment("api", "worker-a", { paths: ["src/"] }), assignment("ui", "worker-b", { paths: ["src/ui/app.ts"] })], "paths-overlap");
    assert.equal(overlap.code, "MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    const invalid = await f.delegate([assignment("api", "worker-a", { paths: ["../outside"] })], "paths-invalid");
    assert.equal(invalid.code, "MANAGER_TOOL_OWNED_PATHS_INVALID");
    assert.equal((await f.allWork()).length, 0, "a refused delegation files nothing");
    const split = await f.delegate([assignment("api", "worker-a", { paths: ["src/api/"] }), assignment("ui", "worker-b", { paths: ["src/ui/"] }),
      assignment("wire", "worker-a", { paths: ["src/"], dependsOn: ["api", "ui"] }), assignment("scan", "worker-b", { artifactPolicy: "evidenceOnly" })], "paths-split");
    const [api, , wire] = await Promise.all(split.taskIds.map(id => f.workItems.read(id, workAuthority)));
    assert.deepEqual(api.executionContract.git.ownedPaths, ["src/api/"]);
    // P10REPAIR-01/ADR-336: a path named twice is kept once rather than refused.
    const repeated = await f.delegate([assignment("docs", "worker-a", { paths: ["docs/", "docs/"] })], "paths-repeated");
    assert.deepEqual((await f.workItems.read(repeated.taskIds[0], workAuthority)).executionContract.git.ownedPaths, ["docs/"]);
    assert.deepEqual(wire.executionContract.git.ownedPaths, ["src/"], "a later dependent step may cover both parts");
  });
  await assertContractCase("ADR-290/356: every request shares one checkout; subagents do the work, and a team with only the Agent runs its own", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const parts = [assignment("api", "worker-a", { paths: ["src/api/"] }), assignment("ui", "worker-b", { paths: ["src/ui/"] })];
    const open = fixture({ projectRepository: repository });
    const byWorker = await open.delegate([...parts, assignment("cli", "worker-a", { dependsOn: ["api", "ui"] })], "merge-by-worker");
    assert.equal(byWorker.taskIds.length, 3, "a worker may build on several parallel results");
    assert.equal((await open.delegate([assignment("solo", "lead")], "self-work")).code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS",
      "with subagent profiles the Agent never names its own profile, with no setting needed");
    const later = await open.delegate([assignment("later", "worker-b")], "later-work");
    const keys = await Promise.all([...byWorker.taskIds, ...later.taskIds].map(async id => (await open.workItems.read(id, workAuthority)).executionContract.git.sharedCheckout));
    assert.equal(new Set(keys.slice(0, 3)).size, 1, "the subagents of one request share one checkout");
    assert.notEqual(keys[3], keys[0], "another request gets its own checkout");
    const alone = fixture({ projectRepository: repository }, undefined, undefined, true);
    assert.equal((await alone.delegate([assignment("solo", "lead")], "alone-work")).taskIds.length, 1, "a team with only the Agent runs Tasks through its own profile");
    const conserve = fixture({ projectRepository: repository }, undefined, undefined, false, { conserveTokens: true });
    const refused = await conserve.delegate([...parts, assignment("cli", "lead", { dependsOn: ["api", "ui"] })], "conserve-self");
    assert.equal(refused.code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS");
    assert.equal((await conserve.allWork()).length, 0, "a refused delegation files nothing");
    const shared = await conserve.delegate([...parts, assignment("cli", "worker-a", { dependsOn: ["api", "ui"] }),
      assignment("scan", "worker-b", { artifactPolicy: "evidenceOnly" })], "conserve-shared");
    const [api, ui, cli, scan] = await Promise.all(shared.taskIds.map(id => conserve.workItems.read(id, workAuthority)));
    assert.match(api.executionContract.git.sharedCheckout, /^request-[0-9a-f]{32}$/u);
    assert.equal(ui.executionContract.git.sharedCheckout, api.executionContract.git.sharedCheckout, "one checkout per request");
    assert.equal(cli.executionContract.git.sharedCheckout, api.executionContract.git.sharedCheckout);
    assert.equal(scan.executionContract.git, undefined, "findings-only work still reads in place");
    const next = await conserve.delegate([assignment("later", "worker-a")], "conserve-next");
    assert.notEqual((await conserve.workItems.read(next.taskIds[0], workAuthority)).executionContract.git.sharedCheckout,
      api.executionContract.git.sharedCheckout, "another request gets its own checkout");
    const legacy = fixture({ projectRepository: repository }, undefined, undefined, false, { delegateOnly: true, conserveTokens: false });
    assert.equal((await legacy.delegate([assignment("mine", "lead")], "legacy-self")).code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS",
      "saved delegate-only and Conserve tokens settings change nothing");
  });
  await assertContractCase("ADR-291/356/385: results that ask for review wait for one Agent review, dependents start on submission, and fixes go back to the same subagent", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository }, undefined, undefined, false, { conserveTokens: true });
    const reviewed = { completion: "managerReview" };
    const plan = await f.delegate([assignment("api", "worker-a", { paths: ["src/api/"], ...reviewed }), assignment("ui", "worker-b", { paths: ["src/ui/"], ...reviewed }),
      assignment("cli", "worker-a", { dependsOn: ["api", "ui"], ...reviewed }), assignment("scan", "worker-b", { artifactPolicy: "evidenceOnly" })], "conserve-review");
    const [api, ui, cli, scan] = plan.taskIds;
    const group = (await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId }))
      .find(entry => entry.workItemIds.includes(api));
    assert.deepEqual([...group.manualWorkItemIds].sort(), [api, ui, cli].sort(), "every Task that asks for review waits for it");
    const joins = [];
    const project = { team: { manager: { id: "lead", conserveTokens: true }, consultants: [{ id: "worker-a" }, { id: "worker-b" }] } };
    const lifecycle = f.lifecycle({ dependencyReady: (dependency, dependent) => dependencySatisfied(project.team, dependency, dependent), batchReview: () => true,
      requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id)); } });
    await f.submit(api); await f.submit(ui); await f.reconcile(lifecycle);
    assert.equal((await f.workItems.read(api, workAuthority)).lifecycle, "VERIFYING", "a reviewed result does not close itself");
    assert.equal((await f.workItems.read(cli, workAuthority)).lifecycle, "IN_PROGRESS", "its dependent starts from the shared checkout");
    assert.equal(joins.length, 0, "other work is still running");
    await f.submit(cli); await f.submit(scan); await f.reconcile(lifecycle);
    assert.equal((await f.workItems.read(scan, workAuthority)).lifecycle, "CLOSED", "findings-only work still settles on its own");
    assert.equal(joins.length, 1, "the Agent wakes once when everything is submitted");
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "review-view", arguments: {} });
    assert.equal("conserveTokens" in overview.team, false, "ADR-356: one way of working, no mode to report");
    const submitted = await f.workItems.read(ui, workAuthority);
    const changes = await f.service().command(authority, turn, "request_changes", { requestId: "review-ui",
      arguments: { workItemId: ui, expectedVersion: submitted.version, findings: ["Empty state is missing in src/ui/list.ts."] } });
    assert.equal(changes.status, "recorded");
    const reopened = await f.workItems.read(ui, workAuthority);
    assert.equal(reopened.lifecycle, "IN_PROGRESS");
    assert.equal(reopened.assignments.findLast(entry => entry.active).owner.id, submitted.assignments.findLast(entry => entry.active).owner.id, "same subagent");
    assert.equal(reopened.executionContract.acceptanceCriteria[0], `${AGENT_REVIEW_FINDING_PREFIX}Empty state is missing in src/ui/list.ts.`);
    assert.ok(reopened.executionContract.acceptanceCriteria.includes("Works as requested"), "the original criteria remain");
    const stale = await f.service().command(authority, turn, "request_changes", { requestId: "review-again",
      arguments: { workItemId: ui, expectedVersion: reopened.version, findings: ["Again"] } });
    assert.equal(stale.code, "MANAGER_TOOL_REVIEW_NOT_PENDING", "only a submitted result can be sent back");
    const accepted = await f.service().command(authority, turn, "accept_work", { requestId: "accept-api",
      arguments: { workItemId: api, expectedVersion: (await f.workItems.read(api, workAuthority)).version, reason: "Meets the contract" } });
    assert.equal(accepted.status, "recorded");
    assert.equal((await f.workItems.read(api, workAuthority)).lifecycle, "CLOSED");
    const open = fixture({ projectRepository: repository }, undefined, undefined, true);
    const ordinary = await open.delegate([assignment("solo", "lead")], "ordinary");
    const ordinaryGroup = (await open.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId }))
      .find(entry => entry.workItemIds.includes(ordinary.taskIds[0]));
    assert.deepEqual(ordinaryGroup.manualWorkItemIds, [], "a team with only the Agent still settles owner submissions");
    assert.equal(dependencySatisfied({ manager: { id: "lead" }, consultants: [{ id: "worker-a" }] }, submitted, submitted), true,
      "while subagents do the work a submitted shared-checkout result lets dependents start");
    assert.equal(dependencySatisfied({ manager: { id: "lead" }, consultants: [] }, submitted, submitted), false,
      "a team with only the Agent waits for the dependency to close");
  });
  await assertContractCase("ADR-385: subagents' results merge and settle on submission, and the request's end is its one review", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const context = { projectRepository: repository }, f = fixture(context);
    const plan = await f.delegate([assignment("api", "worker-a", { paths: ["src/api/"] }), assignment("ui", "worker-b", { paths: ["src/ui/"] })], "one-review");
    const [api, ui] = plan.taskIds;
    const group = (await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId }))
      .find(entry => entry.workItemIds.includes(api));
    assert.deepEqual(group.manualWorkItemIds, [], "no result waits for the Agent's review by default");
    const merged = [], joins = [], wakes = [];
    const lifecycle = f.lifecycle({ batchReview: () => true,
      mergeResult: async state => { merged.push(state.id); return { status: "merged", candidateId: `candidate-${state.id}`, targetRef: "refs/heads/main", targetCommit: "b".repeat(40) }; },
      requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id)); },
      taskSettled: async (_group, finished) => { wakes.push(finished.map(({ id }) => id)); } });
    await f.submit(api); await f.reconcile(lifecycle, api);
    assert.equal((await f.workItems.read(api, workAuthority)).lifecycle, "CLOSED", "the result settles on submission");
    assert.deepEqual(merged, [api], "its changes merge before its Task closes");
    assert.deepEqual(wakes, [[api]], "the check-in keeps free subagents busy (ADR-326)");
    assert.equal(joins.length, 0, "nothing to review while the request still works");
    await f.submit(ui); await f.reconcile(lifecycle, ui);
    assert.equal((await f.workItems.read(ui, workAuthority)).lifecycle, "CLOSED");
    assert.deepEqual(joins, [[api, ui]], "the request's end wakes the Agent once, for its one review");
    context.settledRequests = [{ sourceMessageId: "one-review", requestId: plan.requestId, title: "Counter",
      completedWorkItemIds: [api, ui], cancelledWorkItemIds: [], otherWorkItemIds: [] }];
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "one-review-view", arguments: {} });
    assert.equal(overview.awaitingReview, undefined, "no result waits for a review of its own");
    assert.deepEqual(overview.settledRequests, [{ requestId: plan.requestId, title: "Counter", completed: [api, ui], cancelled: [], other: [] }]);
    // ADR-397: the join's rule is a standing Agent instruction; the overview carries the state it acts on.
    assert.equal(overview.settledRequestGuidance, undefined);
    assert.match(MANAGER_SETTLED_REQUEST_GUIDANCE, /^settledRequests: their completed results are merged\. Review each request once, as a whole/u);
    assert.match(MANAGER_SETTLED_REQUEST_GUIDANCE, /one fix Task with every finding for one subagent \(delegate_work fixes=requestId\)/u);
    assert.match(MANAGER_SETTLED_REQUEST_GUIDANCE, /Never review or fix a fixOf request\./u);
    // A restart copy keeps its Task's recorded policy: none here, so the copy settles on submission too.
    const [cli] = (await f.delegate([assignment("cli", "worker-a")], "restart-source")).taskIds;
    const copy = await f.service().command(authority, turn, "restart_work", { requestId: "restart-routine", arguments: {
      workItemId: cli, expectedVersion: (await f.workItems.read(cli, workAuthority)).version, profileId: "worker-b", reason: "Start again." } });
    assert.equal(copy.status, "restarted", JSON.stringify(copy));
    const copyGroup = (await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId }))
      .find(entry => entry.workItemIds.includes(copy.replacementId));
    assert.deepEqual(copyGroup.manualWorkItemIds, [], "a copy never gains a review its Task did not ask for");
  });
  await assertContractCase("ADR-385: delegate_work(fixes) files the one fix of a request for one subagent; a request has one fix and a fix has none", async () => {
    const f = fixture();
    const reviewed = await f.delegate([assignment("api", "worker-a", { paths: ["src/api/"] }), assignment("ui", "worker-b", { paths: ["src/ui/"] })], "reviewed");
    for (const id of reviewed.taskIds) { await f.submit(id); await f.reconcile(f.lifecycle(), id); }
    const fix = (requestId, scope, assignments = [assignment("fix", "worker-b", { instructions: "Add the empty state in src/ui/list.ts and the 404 in src/api/get.ts." })]) =>
      f.delegate(assignments, requestId, f.service(), scope);
    const several = await fix("fix-several", { fixes: reviewed.requestId }, [assignment("fix-ui", "worker-b"), assignment("fix-api", "worker-a")]);
    assert.equal(several.code, "MANAGER_TOOL_FIX_INVALID", "a fix is one Task for one subagent");
    assert.match(several.instruction, /exactly one assignment/u);
    assert.equal((await fix("fix-replaces", { fixes: reviewed.requestId, replaces: { workItemId: reviewed.taskIds[0], expectedVersion: 1 } })).code, "MANAGER_TOOL_FIX_INVALID");
    assert.equal((await fix("fix-stage", { fixes: reviewed.requestId, stageId: "phase-1" })).code, "MANAGER_TOOL_FIX_INVALID", "a fix joins the reviewed request's phase");
    assert.equal((await fix("fix-unknown", { fixes: "manager-hierarchy-command:unknown" })).code, "MANAGER_TOOL_FIX_REQUEST_NOT_FOUND");
    const tasks = (await f.allWork()).length;
    const filed = await fix("fix-1", { fixes: reviewed.requestId });
    assert.equal(filed.status, "committed", JSON.stringify(filed));
    assert.equal(filed.fixes, reviewed.requestId, "the reply names the request it fixes");
    assert.equal(filed.taskIds.length, 1);
    assert.match(filed.attention, /one fix of request .*: when it ends, tell the human the outcome without reviewing it again/u);
    assert.equal((await f.allWork()).length, tasks + 1, "refusals filed nothing");
    const requests = flatTaskRequests((await f.events.readProjectFeed({ tenantId: authority.tenantId, projectId: authority.projectId, limit: 10_000 })).events);
    assert.equal(requests.get(filed.taskIds[0]).fixOf, reviewed.requestId, "the fix's request names the request it fixes");
    assert.equal(requests.get(reviewed.taskIds[0]).fixOf, undefined);
    const jira = projectJira((await f.allWork()).map(state => ({ state, request: requests.get(state.id) })),
      { asOfPosition: "1", asOf: "2026-11-28T00:00:00Z", truncated: false });
    const packet = { task: f.activations.at(-1).activation.taskContext };
    assert.equal(packet.task.workItemId, filed.taskIds[0]);
    for (const id of reviewed.taskIds) {
      const source = consultantRelatedWork(jira, packet, { workItemId: id });
      assert.equal(source.id, id);
      assert.equal(source.latestSubmission.id, source.submissions.at(-1).id);
    }
    assert.deepEqual(await fix("fix-1", { fixes: reviewed.requestId }), filed, "a replayed fix returns its committed result");
    const again = await fix("fix-2", { fixes: reviewed.requestId });
    assert.equal(again.code, "MANAGER_TOOL_FIX_EXISTS", "one review, one fix");
    assert.ok(again.instruction.includes(`already has its one fix, request ${filed.requestId}`), again.instruction);
    const ofFix = await fix("fix-of-fix", { fixes: filed.requestId });
    assert.equal(ofFix.code, "MANAGER_TOOL_FIX_EXISTS", "a fix gets no fix of its own");
    assert.ok(ofFix.instruction.includes(`is the fix of request ${reviewed.requestId}`), ofFix.instruction);
    const group = (await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId }))
      .find(entry => entry.workItemIds.includes(filed.taskIds[0]));
    assert.deepEqual(group.manualWorkItemIds, [], "the fix settles on submission like any routine result");
    // A fix's restart copy is still that request's fix.
    const restarted = await f.service().command(authority, turn, "restart_work", { requestId: "restart-fix", arguments: {
      workItemId: filed.taskIds[0], expectedVersion: (await f.workItems.read(filed.taskIds[0], workAuthority)).version, profileId: "worker-a", reason: "The fix stalled." } });
    assert.equal(restarted.status, "restarted", JSON.stringify(restarted));
    const after = flatTaskRequests((await f.events.readProjectFeed({ tenantId: authority.tenantId, projectId: authority.projectId, limit: 10_000 })).events);
    assert.equal(after.get(restarted.replacementId).fixOf, reviewed.requestId);
    assert.equal((await fix("fix-3", { fixes: reviewed.requestId })).code, "MANAGER_TOOL_FIX_EXISTS");
    // The join of a fix tells the Agent not to review it.
    const context = { settledRequests: [{ sourceMessageId: "fix-1", requestId: filed.requestId, title: "Counter", completedWorkItemIds: filed.taskIds,
      cancelledWorkItemIds: [], otherWorkItemIds: [], fixOf: reviewed.requestId }] };
    const view = await fixture(context).service().command(authority, turn, "get_project_context", { requestId: "fix-view", arguments: {} });
    assert.equal(view.settledRequests[0].fixOf, reviewed.requestId);
  });
  await assertContractCase("ADR-300: accepting or settling a result merges its changes first; a blocked merge closes nothing", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const mergeConflict = { targetRef: "refs/heads/main", targetCommit: "a".repeat(40), candidateCommit: "b".repeat(40),
      conflictingPaths: ["package.json", "package-lock.json"] };
    let outcome = { status: "blocked", candidateId: "candidate-1", targetRef: "refs/heads/main", targetCommit: "a".repeat(40),
      targetRepositoryPath: "C:/assigned/project", reasonCode: "PROJECT_GIT_MERGE_CONFLICT", mergeConflict };
    const mergedTasks = [];
    const f = fixture({ projectRepository: repository }, undefined, undefined, false, { conserveTokens: true }, {},
      async (_project, state) => { mergedTasks.push(state.id); return outcome; });
    const [api] = (await f.delegate([assignment("api", "worker-a")], "merge-first")).taskIds;
    await f.submit(api, { artifactRefs: ["artifact:git-candidate:candidate-1"] });
    const accept = async (requestId, versionOffset = 0) => f.service().command(authority, turn, "accept_work", { requestId,
      arguments: { workItemId: api, expectedVersion: (await f.workItems.read(api, workAuthority)).version + versionOffset, reason: "Reviewed" } });
    const refused = await accept("accept-blocked");
    assert.equal(refused.status, "rejected");
    assert.equal(refused.reasonCode, "MANAGER_TOOL_MERGE_BLOCKED");
    assert.equal(refused.merge.reasonCode, "PROJECT_GIT_MERGE_CONFLICT");
    assert.deepEqual(refused.merge, outcome, "explicit acceptance retains the exact structured repair context");
    assert.equal(refused.attention, managerMergeRepairGuidance(outcome, api));
    for (const fact of [mergeConflict.targetCommit, mergeConflict.candidateCommit, ...mergeConflict.conflictingPaths]) {
      assert.ok(refused.attention.includes(fact), `repair attention includes ${fact}`);
    }
    assert.match(refused.attention, /no new Task, reassignment or repeated human approval/u);
    assert.deepEqual(await accept("accept-blocked"), refused, "the same command replays its original conflict receipt");
    assert.match(refused.attention, /request_changes/u);
    assert.equal((await f.workItems.read(api, workAuthority)).lifecycle, "VERIFYING", "nothing closes while the changes are not merged");
    assert.equal(f.actionCalls.filter(action => action.action === "close").length, 0);
    outcome = { status: "merged", candidateId: "candidate-1", targetRef: "refs/heads/main", targetCommit: "c".repeat(40) };
    await accept("accept-stale", -1);
    assert.deepEqual(mergedTasks, [api], "a stale accept merges nothing");
    const accepted = await accept("accept-merged");
    assert.equal(accepted.status, "recorded");
    assert.deepEqual(accepted.merge, outcome, "the Agent learns where the changes landed");
    assert.equal((await f.workItems.read(api, workAuthority)).lifecycle, "CLOSED");
    assert.deepEqual(mergedTasks, [api, api]);

    // A team with only the Agent settles an owner submission only once its changes merged (ADR-356).
    const open = fixture({ projectRepository: repository }, undefined, undefined, true);
    const [solo] = (await open.delegate([assignment("solo", "lead")], "ordinary-merge")).taskIds;
    await open.submit(solo, { artifactRefs: ["artifact:git-candidate:candidate-2"] });
    let settled = { status: "blocked", candidateId: "candidate-2", targetRef: "refs/heads/main", targetCommit: "a".repeat(40),
      targetRepositoryPath: "C:/assigned/project", reasonCode: "PROJECT_GIT_MERGE_CONFLICT", mergeConflict };
    const seen = [];
    const lifecycle = open.lifecycle({ mergeResult: async state => { seen.push(state.id); return settled; } });
    await open.reconcile(lifecycle);
    assert.equal((await open.workItems.read(solo, workAuthority)).lifecycle, "VERIFYING");
    assert.equal(open.failures.length, 1, "the blocked merge reaches the Agent once");
    assert.ok(open.failures[0].error instanceof TaskResultMergeBlockedError);
    assert.equal(open.failures[0].error.mergeReasonCode, "PROJECT_GIT_MERGE_CONFLICT");
    assert.deepEqual(open.failures[0].error.outcome, settled, "automatic settlement preserves the same context for the Manager's notice");
    const automaticNotice = managerMergeRepairGuidance(open.failures[0].error.outcome, solo);
    for (const fact of [mergeConflict.targetCommit, mergeConflict.candidateCommit, ...mergeConflict.conflictingPaths]) {
      assert.ok(automaticNotice.includes(fact), "automatic repair notice retains the exact conflict facts");
    }
    settled = { status: "merged", candidateId: "candidate-2", targetRef: "refs/heads/main", targetCommit: "d".repeat(40) };
    await open.reconcile(lifecycle);
    assert.equal((await open.workItems.read(solo, workAuthority)).lifecycle, "CLOSED");
    assert.deepEqual(seen, [solo, solo]);
  });
  await assertContractCase("P10CHECKS-01/ADR-344: while held checks run, accept_work keeps the acceptance and settlement waits; their end settles the result", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    let outcome = { status: "waiting", candidateId: "candidate-1" };
    const f = fixture({ projectRepository: repository }, undefined, undefined, false, { conserveTokens: true }, {}, async () => outcome);
    const [api] = (await f.delegate([assignment("api", "worker-a")], "checks-running")).taskIds;
    await f.submit(api, { artifactRefs: ["artifact:git-candidate:candidate-1"] });
    const version = (await f.workItems.read(api, workAuthority)).version;
    const waiting = await f.service().command(authority, turn, "accept_work", { requestId: "accept-while-checking",
      arguments: { workItemId: api, expectedVersion: version, reason: "Reviewed" } });
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.reasonCode, "MANAGER_TOOL_CHECKS_RUNNING");
    assert.match(waiting.attention, /Your acceptance is kept/u);
    assert.equal(f.keptAcceptances.length, 1);
    assert.deepEqual({ ...f.keptAcceptances[0], sourceId: undefined }, { sourceId: undefined, workItemId: api, expectedVersion: version,
      candidateId: "candidate-1", reason: "Reviewed" }, "the acceptance is kept with the version it named");
    assert.equal((await f.workItems.read(api, workAuthority)).lifecycle, "VERIFYING", "nothing closes while the checks run");
    assert.equal(f.actionCalls.filter(action => action.action === "close").length, 0);
    // ADR-373: the durable command journal gives the kept acceptance back after a restart, exactly as it was kept.
    const history = await f.journal.completed({ tenantId: authority.tenantId, projectId: authority.projectId });
    assert.deepEqual(keptCheckAcceptances(history), f.keptAcceptances);
    const [pending] = f.keptAcceptances;
    const answered = new Set([`project-checks:${pending.sourceId}:${api}`]);
    assert.deepEqual(keptCheckAcceptances(history, answered), [], "restart cannot retry a post-check refusal on the same Task version");
    assert.deepEqual(keptCheckAcceptances(history, new Set([pending.sourceId])), [], "a close receipt also settles the pending command");
    const retry = { ...history.find(record => record.commandId === pending.sourceId),
      commandId: "manager-mcp:explicit-retry", completedAt: "2099-01-01T00:00:00.000Z" };
    assert.deepEqual(keptCheckAcceptances([...history, retry], answered), [{ ...pending, sourceId: retry.commandId }],
      "an earlier refusal leaves a fresh explicit retry pending");
    assert.deepEqual(keptCheckAcceptances([...history, retry], new Set([`project-checks:${retry.commandId}:${api}`])), [],
      "a settled retry cannot resurrect a previous waiting acceptance");
    outcome = { status: "blocked", candidateId: "candidate-1", reasonCode: "PROJECT_CHECKS_FAILED", detail: 'Check "Tests" (npm test) failed with exit code 1.' };
    const failed = await f.service().command(authority, turn, "accept_work", { requestId: "accept-after-failure",
      arguments: { workItemId: api, expectedVersion: version, reason: "Reviewed" } });
    assert.equal(failed.reasonCode, "MANAGER_TOOL_MERGE_BLOCKED");
    assert.match(failed.attention, /checks failed/u);
    assert.match(failed.attention, /request_changes/u);
    assert.equal(failed.merge.detail, outcome.detail, "the Agent sees which check failed");
    assert.deepEqual(keptCheckAcceptances(await f.journal.completed({ tenantId: authority.tenantId, projectId: authority.projectId })), [],
      "a subsequent explicit refusal also supersedes the original waiting command");

    // A team with only the Agent: settlement leaves a result whose checks still run, then settles it once they pass (ADR-356).
    const open = fixture({ projectRepository: repository }, undefined, undefined, true);
    const [solo] = (await open.delegate([assignment("solo", "lead")], "ordinary-checks")).taskIds;
    await open.submit(solo, { artifactRefs: ["artifact:git-candidate:candidate-2"] });
    let settled = { status: "waiting", candidateId: "candidate-2" };
    const lifecycle = open.lifecycle({ mergeResult: async () => settled });
    await open.reconcile(lifecycle);
    assert.equal((await open.workItems.read(solo, workAuthority)).lifecycle, "VERIFYING");
    assert.equal(open.failures.length, 0, "running checks are not a failure");
    settled = { status: "blocked", candidateId: "candidate-2", reasonCode: "PROJECT_CHECKS_FAILED", detail: 'Check "Lint" (npm run lint) failed with exit code 2.' };
    await open.reconcile(lifecycle);
    assert.equal(open.failures.length, 1, "failed checks reach the Agent once");
    assert.equal(open.failures[0].error.mergeReasonCode, "PROJECT_CHECKS_FAILED");
    assert.equal(open.failures[0].error.detail, settled.detail);
    settled = { status: "merged", candidateId: "candidate-2", targetRef: "refs/heads/main", targetCommit: "d".repeat(40) };
    await open.reconcile(lifecycle);
    assert.equal((await open.workItems.read(solo, workAuthority)).lifecycle, "CLOSED");
  });
  await assertContractCase("ADR-290: in-session Agent merges are retired", async () => {
    const f = fixture({}, undefined, undefined, false, { agentMerges: true });
    const plan = await f.delegate([assignment("one", "worker-a")], "merge-retired");
    const refused = await f.service().command(authority, turn, "finish_merge", { requestId: "finish", arguments: { workItemId: plan.taskIds[0], summary: "Merged" } });
    assert.equal(refused.status, "rejected");
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "merge-view", arguments: {} });
    assert.equal(overview.agentMerges, undefined);
  });
  await assertContractCase("ADR-283: a dependent Task starts from the result it depends on", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository }, undefined, undefined, true);
    const plan = await f.delegate([assignment("first", "lead"), assignment("second", "lead", { dependsOn: ["first"] })], "stacked");
    const rebased = { ...repository, operation: "work", baseCommit: "b".repeat(40), baseCandidate: { candidateId: "candidate-1", workItemVersion: 9 } };
    delete rebased.headCommit; delete rebased.integrationRef;
    const seen = [];
    const lifecycle = f.lifecycle({ dependencyGit: async (state, dependencies) => { seen.push([state.id, dependencies.map(({ id }) => id)]); return rebased; } });
    await f.submit(plan.taskIds[0]); await f.reconcile(lifecycle);
    assert.deepEqual(seen, [[plan.taskIds[1], [plan.taskIds[0]]]]);
    const second = await f.workItems.read(plan.taskIds[1], workAuthority);
    assert.equal(second.lifecycle, "IN_PROGRESS");
    assert.deepEqual(second.executionContract.git, rebased);
  });
  await assertContractCase("PM-124/125: a different request waits for review and binds its prerequisite commit before dispatch", async () => {
    const repository = { repositoryId: "repo", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository });
    const [producer] = (await f.delegate([assignment("producer", "worker-a", { completion: "managerReview" })], "prior")).taskIds;
    await f.submit(producer, { artifactRefs: ["artifact:git-candidate:producer-result"] });
    const followOn = async ref => (await f.delegate([assignment(ref, "worker-b", { taskDependencyWorkItemIds: [producer] })], ref)).taskIds[0];
    const first = await followOn("await-review");
    const baseCommit = "b".repeat(40);
    const lifecycle = f.lifecycle({
      dependencyReady: (dependency, dependent) => dependencySatisfied(f.project.team, dependency, dependent),
      dependencyGit: async (dependent, [source]) => {
        assert.equal(source.id, producer);
        assert.notEqual(source.executionContract.git.sharedCheckout, dependent.executionContract.git.sharedCheckout);
        return { ...dependent.executionContract.git, baseCommit, baseCandidate: { candidateId: "producer-result", workItemVersion: source.version } };
      },
    });
    await f.reconcile(lifecycle);
    assert.equal((await f.workItems.read(first, workAuthority)).lifecycle, "CLAIMED");
    const existing = await f.workItems.read(producer, workAuthority);
    await f.service().command(authority, turn, "accept_work", { requestId: "accept-producer", arguments:
      { workItemId: producer, expectedVersion: existing.version, reason: "Reviewed this candidate." } });
    const second = await followOn("already-reviewed");
    assert.equal((await f.workItems.read(second, workAuthority)).lifecycle, "CLAIMED", "even an already settled source must be bound before a Git start");
    await f.reconcile(lifecycle);
    for (const id of [first, second]) {
      const starts = f.activations.filter(({ activation }) => activation.taskContext.workItemId === id);
      assert.equal(starts.length, 1);
      assert.deepEqual(starts[0].activation.taskContext.dependencyWorkItemIds, [producer]);
      assert.equal(starts[0].activation.taskContext.executionContract.git.baseCommit, baseCommit);
    }
    assert.deepEqual(f.failures, []);
  });
  await assertContractCase("ADR-283: the dependent start point follows committed dependency results", () => {
    const repository = { repositoryId: "repo", repositoryGeneration: 2, headCommit: "c".repeat(40) };
    const git = { repositoryId: "repo", repositoryGeneration: 2, operation: "work", baseCommit: "a".repeat(40) };
    const dependency = (id, candidateId) => ({ id, version: 7, submissions: [{ artifactRefs: candidateId ? [`artifact:git-candidate:${candidateId}`] : [],
      submittedBy: { id: `${id}-owner`, agentAttemptId: `${id}-attempt` } }] });
    const candidate = (id, candidateId, sha) => ({ repositoryId: "repo", repositoryGeneration: 2, candidateId, workItemId: id, agentId: `${id}-owner`, attemptId: `${id}-attempt`, commitSha: sha });
    const candidates = [candidate("t1", "c1", "1".repeat(40)), candidate("t2", "c2", "2".repeat(40))];
    const both = [dependency("t1", "c1"), dependency("t2", "c2")];
    assert.throws(() => dependencyStartGit({ git, repository, candidates: [candidates[0]], dependencies: both }),
      { reasonCode: "PROJECT_GIT_CANDIDATE_UNAVAILABLE" });
    assert.equal(dependencyStartGit({ git, repository, candidates: [candidates[0], { ...candidates[1], commitSha: candidates[0].commitSha }], dependencies: both }).baseCommit,
      candidates[0].commitSha, "multiple Tasks with the same commit supply one exact base");
    const many = Array.from({ length: 17 }, (_, index) => candidate(`t${index}`, `c${index}`, index.toString(16).padStart(40, "0")));
    assert.throws(() => dependencyStartGit({ git, repository, candidates: many, dependencies: many.map(row => dependency(row.workItemId, row.candidateId)) }),
      { reasonCode: "PROJECT_GIT_DEPENDENCY_SOURCE_LIMIT" });
    assert.deepEqual(dependencyStartGit({ git, repository, candidates, dependencies: [dependency("t1", "c1")] }),
      { ...git, baseCommit: "1".repeat(40), baseCandidate: { candidateId: "c1", workItemVersion: 7 } });
    assert.deepEqual(dependencyStartGit({ git, repository, candidates, dependencies: [dependency("t1", "c1"), dependency("t2", "c2")] }),
      { ...git, baseCommit: repository.headCommit, sourceCandidates: [{ candidateId: "c1", commitSha: "1".repeat(40), workItemVersion: 7 },
        { candidateId: "c2", commitSha: "2".repeat(40), workItemVersion: 7 }] }, "ADR-285: several results are merged by the dependent Task");
    assert.deepEqual(dependencyStartGit({ git, repository, candidates, dependencies: [dependency("t1")] }),
      { ...git, baseCommit: repository.headCommit }, "findings-only dependencies leave the latest head");
    const publishing = { ...git, targetRef: "refs/heads/main", expectedTargetCommit: git.baseCommit };
    assert.deepEqual(dependencyStartGit({ git: publishing, repository, candidates, dependencies: [dependency("t1", "c1"), dependency("t2", "c2")] }),
      { ...git, baseCommit: repository.headCommit, targetRef: "refs/heads/main", expectedTargetCommit: repository.headCommit,
        sourceCandidates: [{ candidateId: "c1", commitSha: "1".repeat(40), workItemVersion: 7 }, { candidateId: "c2", commitSha: "2".repeat(40), workItemVersion: 7 }] });
    assert.deepEqual(dependencyStartGit({ git: { ...git, ownedPaths: ["src/api/"] }, repository, candidates, dependencies: [] }).ownedPaths, ["src/api/"],
      "owned paths survive the start");
    assert.equal(dependencyStartGit({ git: { ...git, sharedCheckout: "request-1" }, repository, candidates, dependencies: [dependency("t1", "c1")] }).sharedCheckout,
      "request-1", "ADR-290: the shared request checkout survives the start");
    assert.equal(dependencyStartGit({ git: { ...git, repositoryGeneration: 1 }, repository, candidates, dependencies: [] }), undefined);
    assert.equal(dependencyStartGit({ git: { ...git, baseCandidate: { candidateId: "c9", workItemVersion: 1 } }, repository, candidates, dependencies: [] }), undefined);
    assert.equal(dependencyStartGit({ git: { ...git, baseCandidate: undefined, sourceCandidates: [] }, repository, candidates, dependencies: [] }), undefined);
  });
  await assertContractCase("ADR-290: profile roles are retired; instructions still reach the Agent", async () => {
    const roles = fixture({}, undefined, undefined, false, {}, { "worker-a": { subagentRole: "explorer", roleInstructions: "Cite paths." } });
    const { artifactPolicy: _omitted, ...bare } = assignment("scan", "worker-a");
    assert.equal((await roles.delegate([bare], "no-policy")).code, "MANAGER_TOOL_ARTIFACT_POLICY_INVALID", "every Task names its result");
    const edited = await roles.delegate([assignment("edit", "worker-a")], "stored-explorer-writes");
    assert.equal(edited.taskIds.length, 1, "a stored explorer role no longer limits the Agent");
    const overview = await roles.service().command(authority, turn, "get_project_context", { requestId: "roles-view", arguments: {} });
    const profiles = Object.fromEntries(overview.team.subagentProfiles.map(profile => [profile.id, profile]));
    assert.equal(profiles["worker-a"].role, undefined);
    assert.equal(profiles["worker-a"].instructions, "Cite paths.");
  });
  await assertContractCase("PM-132: settling an already-submitted discussion peer never schedules an extra Manager join", async () => {
    const f = fixture();
    const { taskIds: [first, peer] } = await f.delegate([assignment("first", "worker-a"), assignment("peer", "worker-b")]);
    await f.ownerClose(first);
    await f.submit(peer);
    const wakes = [];
    const lifecycle = f.lifecycle({
      workItems: {
        async read(...args) {
          const state = await f.workItems.read(...args);
          if (!state?.executionContract) return state;
          return { ...state, executionContract: { ...state.executionContract, deliberation: { sessionId: "discussion" } } };
        },
        completeManagedSubmission: (...args) => f.workItems.completeManagedSubmission(...args),
      },
      requestSettled: async () => { wakes.push("request"); },
      taskSettled: async () => { wakes.push("task"); },
    });
    assert.deepEqual(await f.reconcile(lifecycle, first), new Set([first, peer]));
    assert.equal((await f.workItems.read(peer, workAuthority)).lifecycle, "CLOSED");
    assert.deepEqual(wakes, []);
  });
  await assertContractCase("ADR-279/292: the pass that ends a request's last Task reports one join, including a one-Task request", async () => {
    const f = fixture({}, undefined, undefined, true);
    const joins = [];
    const lifecycle = f.lifecycle({ requestSettled: async (group, tasks) => { joins.push({ group, ids: tasks.map(({ id }) => id) }); } });
    const plan = await f.delegate([assignment("left", "lead"), assignment("right", "lead")], "pair");
    await f.submit(plan.taskIds[0]); await f.reconcile(lifecycle);
    assert.equal(joins.length, 0, "an open sibling keeps the request running");
    await f.submit(plan.taskIds[1]); await f.reconcile(lifecycle);
    assert.equal(joins.length, 1);
    assert.deepEqual([...joins[0].ids].sort(), [...plan.taskIds].sort());
    await f.reconcile(lifecycle);
    assert.equal(joins.length, 1, "a later pass that ends nothing reports nothing");
    const lone = await f.delegate([assignment("lone", "lead")], "lone");
    await f.submit(lone.taskIds[0]); await f.reconcile(lifecycle);
    assert.equal(joins.length, 2, "ADR-292: a one-Task request also wakes the Agent once to report its outcome");
    assert.deepEqual(joins[1].ids, lone.taskIds);
    await f.reconcile(lifecycle);
    assert.equal(joins.length, 2, "and only once");
  });
  await assertContractCase("ADR-279: the overview lists settled requests with join guidance", async () => {
    const f = fixture({ settledRequests: [{ sourceMessageId: "m", requestId: "request-1", title: "Counter",
      completedWorkItemIds: ["t1", "t2"], cancelledWorkItemIds: [], otherWorkItemIds: ["t3"] }] });
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "join", arguments: {} });
    assert.deepEqual(overview.settledRequests, [{ requestId: "request-1", title: "Counter", completed: ["t1", "t2"], cancelled: [], other: ["t3"] }]);
    // ADR-397: the join's rule is a standing Agent instruction; the overview carries the requests it acts on.
    assert.equal(overview.settledRequestGuidance, undefined);
    assert.match(MANAGER_SETTLED_REQUEST_GUIDANCE, /tell the human the outcome plainly or start the next round/u);
    const quiet = await fixture().service().command(authority, turn, "get_project_context", { requestId: "quiet", arguments: {} });
    assert.equal(quiet.settledRequests, undefined);
  });
  await assertContractCase("ADR-326: a Task that finishes while its request still works wakes the Agent once; the last wakes it through the join", async () => {
    const f = fixture({}, undefined, undefined, true);
    const joins = [], wakes = [];
    const lifecycle = f.lifecycle({ requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id)); },
      taskSettled: async (group, finished, working) => { wakes.push({ source: group.sourceMessageId,
        finished: finished.map(({ id, lifecycle }) => [id, lifecycle]), working: working.map(({ id }) => id) }); } });
    const plan = await f.delegate([assignment("left", "lead"), assignment("middle", "lead"), assignment("right", "lead"),
      assignment("after", "lead", { dependsOn: ["left"] }), assignment("dropped", "lead")], "spread");
    const [left, middle, right, after, dropped] = plan.taskIds;
    await f.reconcile(lifecycle);
    assert.equal(wakes.length, 0, "a pass that finishes nothing wakes nobody");
    await f.submit(left); await f.reconcile(lifecycle);
    assert.equal(wakes.length, 1, "one finished Task wakes the Agent while the rest still works");
    assert.deepEqual(wakes[0].finished, [[left, "CLOSED"]]);
    assert.equal(wakes[0].source, (await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId }))
      .find(group => group.workItemIds.includes(left)).sourceMessageId);
    assert.equal((await f.workItems.read(after, workAuthority)).lifecycle, "IN_PROGRESS", "its dependent starts before the Agent wakes");
    assert.deepEqual([...wakes[0].working].sort(), [middle, right, after, dropped].sort());
    await f.reconcile(lifecycle);
    assert.equal(wakes.length, 1, "a later pass that finishes nothing does not wake it again");
    // Cancelling is the Agent's own decision, so it wakes nobody.
    const stopping = await f.workItems.read(dropped, workAuthority);
    await f.workItems.cancel({ workItemId: dropped, expectedVersion: stopping.version, idempotencyKey: "drop", idempotencyFingerprint: "drop",
      effectsReconciled: true }, workAuthority);
    await f.reconcile(lifecycle);
    assert.equal(wakes.length, 1, "a cancelled Task wakes nobody");
    // Results settled in one pass make one wake.
    await f.submit(middle); await f.submit(right); await f.reconcile(lifecycle);
    assert.equal(wakes.length, 2);
    assert.deepEqual(wakes[1].finished.map(([id]) => id).sort(), [middle, right].sort());
    assert.deepEqual(wakes[1].working, [after]);
    assert.equal(joins.length, 0);
    await f.submit(after); await f.reconcile(lifecycle);
    assert.equal(joins.length, 1);
    assert.equal(wakes.length, 2, "the request's last Task wakes the Agent through its join only");
  });
  await assertContractCase("ADR-373: a Task that can never start reaches the Agent and lets its request end; retry_work starts a Task that never started", async () => {
    const f = fixture({}, undefined, undefined, true);
    const joins = [];
    const lifecycle = f.lifecycle({ requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id).sort()); } });
    const [first, then, last] = (await f.delegate([assignment("first", "lead"), assignment("then", "lead", { dependsOn: ["first"] }),
      assignment("last", "lead", { dependsOn: ["then"] })], "stranded")).taskIds;
    await f.reconcile(lifecycle);
    const retry = async (api, id, requestId) => api.service().command(authority, turn, "retry_work", { requestId,
      arguments: { workItemId: id, expectedVersion: (await api.workItems.read(id, workAuthority)).version, reason: "Start it now." } });
    const early = await retry(f, then, "too-early");
    assert.equal(early.code, "MANAGER_TOOL_TASK_WAITING_ON_DEPENDENCIES");
    assert.match(early.instruction, new RegExp(first, "u"));
    assert.equal((await f.workItems.read(then, workAuthority)).lifecycle, "CLAIMED", "a refused retry changes nothing");
    const stopping = await f.workItems.read(first, workAuthority);
    await f.workItems.cancel({ workItemId: first, expectedVersion: stopping.version, idempotencyKey: "cancel-first", idempotencyFingerprint: "cancel-first",
      effectsReconciled: true }, workAuthority);
    await f.reconcile(lifecycle);
    const notices = f.failures.filter(({ state }) => state.id === then);
    assert.equal(notices.length, 1, "the Task that cannot start reaches the Agent");
    assert.equal(notices[0].error.message, "TASK_DEPENDENCY_ENDED");
    assert.deepEqual(notices[0].error.dependencyIds, [first]);
    assert.equal(f.failures.filter(({ state }) => state.id === last).length, 0, "the Task after it waits for the Agent's decision about it");
    assert.deepEqual(joins, [[first, then, last].sort()], "nothing in the request can work any more, so the request ends");
    const ended = await retry(f, then, "after-end");
    assert.equal(ended.code, "MANAGER_TOOL_TASK_DEPENDENCY_ENDED");
    assert.match(ended.instruction, /restart_work/u);
    // The Agent learns from stop_work which Tasks waited for the one it stopped.
    const g = fixture({}, undefined, undefined, true);
    const [base, next] = (await g.delegate([assignment("base", "lead"), assignment("next", "lead", { dependsOn: ["base"] })], "unstarted")).taskIds;
    const [other, after] = (await g.delegate([assignment("other", "lead"), assignment("after", "lead", { dependsOn: ["other"] })], "stopped")).taskIds;
    const stopped = await g.service().command(authority, turn, "stop_work", { requestId: "stop-other", arguments: { workItemId: other,
      expectedVersion: (await g.workItems.read(other, workAuthority)).version, effectsReconciled: true, reason: "Not needed." } });
    assert.deepEqual(stopped.strandedDependents, [after]);
    assert.match(stopped.attention, /restart_work/u);
    // A Task whose dependency completed but which never started is retried, and the next settlement starts it.
    await g.ownerClose(base);
    assert.equal((await g.workItems.read(next, workAuthority)).lifecycle, "CLAIMED");
    const started = await retry(g, next, "start-now");
    assert.equal(started.status, "recorded");
    assert.match(started.attention, /never started/u);
    assert.deepEqual(g.retryPreparations, [], "a Task that never ran has no turn to check");
    await g.reconcile(g.lifecycle());
    assert.equal((await g.workItems.read(next, workAuthority)).lifecycle, "IN_PROGRESS");
  });
  await assertContractCase("ADR-373: restart_work closes a stuck Task, files a fresh copy for a new subagent and moves its waiting Tasks to the copy", async () => {
    // The human's reset note names what restarted and what could not, each in Task order.
    const entry = (workItemId, title) => ({ workItemId, title });
    assert.equal(projectResetNote([], []), "Reset and retry: no Task was stuck. Check where the work stands and carry on.");
    assert.equal(projectResetNote([entry("b", "Build"), entry("a", "Audit")], [entry("r", "Research")]),
      "Reset and retry: I restarted these 2 stuck Tasks with fresh subagents: “Audit”, “Build”. Each copy keeps the same work and starts "
      + "when the Tasks it depends on allow. This one could not restart and stays as it is: “Research”. Check where the work stands and carry on.");
    assert.equal(projectResetNote([], [entry("r", "Research"), entry("q", "Review")]),
      "Reset and retry: no Task restarted. These could not restart and stay as they are: “Review”, “Research”. Check where the work stands and carry on.");
    const f = fixture({}, undefined, undefined, true);
    const [stuck, after] = (await f.delegate([assignment("stuck", "lead", { instructions: "Implement the stuck part." }),
      assignment("after", "lead", { dependsOn: ["stuck"] })], "restart-me")).taskIds;
    await f.reconcile(f.lifecycle());
    const old = await f.workItems.read(stuck, workAuthority);
    assert.equal(old.lifecycle, "IN_PROGRESS");
    const envelope = { requestId: "break-glass", arguments: { workItemId: stuck, expectedVersion: old.version, reason: "Its turn never ends." } };
    const restarted = await f.service().command(authority, turn, "restart_work", envelope);
    assert.equal(restarted.status, "restarted");
    assert.equal(restarted.workItemId, stuck);
    assert.deepEqual(restarted.retargetedDependentIds, [after]);
    assert.deepEqual(restarted.droppedDependencyIds, []);
    assert.match(restarted.attention, /fresh subagent/u);
    assert.deepEqual(f.interrupts.map(({ workItemId }) => workItemId), [stuck], "the stuck turn is stopped first");
    const closed = await f.workItems.read(stuck, workAuthority);
    assert.deepEqual([closed.lifecycle, closed.resolutions.at(-1).code], ["CLOSED", "WONT_DO"], "the old Task is never reported completed");
    // ADR-374: once it is a tombstone, its pending notices are retired, so no wake-up points the Agent at it.
    assert.deepEqual(f.retiredNotices, [[stuck, "CLOSED"]]);
    const copy = await f.workItems.read(restarted.replacementId, workAuthority);
    assert.equal(copy.titleRef, old.titleRef);
    assert.equal(copy.descriptionRef, old.descriptionRef);
    assert.deepEqual(copy.executionContract.acceptanceCriteria, old.executionContract.acceptanceCriteria);
    assert.notEqual(restarted.ownerId, old.assignments.findLast(item => item.active).owner.id, "a new subagent owns the copy");
    assert.equal(subagentProfileId(restarted.ownerId), "lead");
    assert.ok(f.activations.some(({ activation }) => JSON.stringify(activation).includes(restarted.replacementId)), "the copy starts");
    const waiting = await f.workItems.read(after, workAuthority);
    assert.deepEqual(waiting.links.filter(link => link.kind === "depends_on").map(link => [link.targetId, link.hard]), [[restarted.replacementId, true]]);
    assert.deepEqual(await f.service().command(authority, turn, "restart_work", envelope), restarted, "a replay repeats nothing");
    // ADR-372's lineage: the copy supersedes the old Task, the old Task names its one replacement, and neither path files another.
    const copyWork = await f.service().command(authority, turn, "get_work", { requestId: "read-copy", arguments: { workItemId: restarted.replacementId } });
    assert.deepEqual(copyWork.supersedes, [stuck]);
    const oldWork = await f.service().command(authority, turn, "get_work", { requestId: "read-old", arguments: { workItemId: stuck } });
    assert.deepEqual(oldWork.replacement.workItemIds, [restarted.replacementId]);
    assert.equal((await f.service().command(authority, turn, "restart_work", { requestId: "restart-again",
      arguments: { workItemId: stuck, expectedVersion: closed.version, reason: "Again." } })).code, "MANAGER_TOOL_REPLACEMENT_EXISTS");
    assert.equal((await f.service().command(authority, turn, "delegate_work", { requestId: "replace-restarted", arguments: { title: "Again",
      objective: "Redo it", assignments: [assignment("again", "lead")], replaces: { workItemId: stuck, expectedVersion: closed.version } } })).code,
      "MANAGER_TOOL_REPLACEMENT_EXISTS");
    // The copy's result starts the Task that waited on the old one.
    await f.submit(restarted.replacementId);
    await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(after, workAuthority)).lifecycle, "IN_PROGRESS");
    assert.equal(f.failures.length, 0, "no Task was ever left unable to start");
    // Completed work stays finished; a stale version changes nothing.
    const done = await f.service().command(authority, turn, "restart_work", { requestId: "restart-done",
      arguments: { workItemId: restarted.replacementId, expectedVersion: (await f.workItems.read(restarted.replacementId, workAuthority)).version, reason: "Again." } });
    assert.equal(done.code, "TASK_RESTART_ALREADY_COMPLETED");
    const stale = await f.service().command(authority, turn, "restart_work", { requestId: "restart-stale",
      arguments: { workItemId: after, expectedVersion: 1, reason: "Stale." } });
    assert.equal(stale.code, "MANAGER_TOOL_WORK_VERSION_CONFLICT");

    // A Task that can never start is restarted without the dependency that ended, and starts.
    const g = fixture({}, undefined, undefined, true);
    const [gone, waiter] = (await g.delegate([assignment("gone", "lead"), assignment("waiter", "lead", { dependsOn: ["gone"] })], "stranded-restart")).taskIds;
    const dropping = await g.workItems.read(gone, workAuthority);
    await g.workItems.cancel({ workItemId: gone, expectedVersion: dropping.version, idempotencyKey: "drop-gone", idempotencyFingerprint: "drop-gone",
      effectsReconciled: true }, workAuthority);
    await g.reconcile(g.lifecycle());
    const rescued = await g.service().command(authority, turn, "restart_work", { requestId: "rescue-waiter",
      arguments: { workItemId: waiter, expectedVersion: (await g.workItems.read(waiter, workAuthority)).version, reason: "It can never start." } });
    assert.equal(rescued.status, "restarted");
    assert.deepEqual(rescued.droppedDependencyIds, [gone]);
    assert.deepEqual(rescued.interruptedTurns, 1);
    await g.reconcile(g.lifecycle());
    const copy2 = await g.workItems.read(rescued.replacementId, workAuthority);
    assert.equal(copy2.lifecycle, "IN_PROGRESS", "with nothing left to wait on, the copy starts");
    assert.deepEqual(copy2.links.filter(link => link.kind === "depends_on"), []);
    assert.equal((await g.workItems.read(waiter, workAuthority)).lifecycle, "CLOSED");
    // A Task the Agent already replaced with delegate_work(replaces) is not restarted again; its successor is the one to work on.
    let retired = await g.workItems.read(gone, workAuthority);
    if (retired.lifecycle === "CANCELLED") {
      retired = (await g.workItems.projectLeadClose({ workItemId: gone, expectedVersion: retired.version, idempotencyKey: "close-gone",
        idempotencyFingerprint: "close-gone", downstreamAcknowledged: true, reasonRef: "retired" }, workAuthority)).requestedState;
    }
    assert.deepEqual([retired.lifecycle, retired.resolutions.at(-1).code], ["CLOSED", "WONT_DO"]);
    const replaced = await g.service().command(authority, turn, "delegate_work", { requestId: "replace-gone", arguments: { title: "Gone again",
      objective: "Redo the retired part", assignments: [assignment("gone-again", "lead")],
      replaces: { workItemId: gone, expectedVersion: retired.version } } });
    assert.equal(replaced.status, "committed", JSON.stringify(replaced));
    assert.equal((await g.service().command(authority, turn, "restart_work", { requestId: "restart-replaced",
      arguments: { workItemId: gone, expectedVersion: retired.version, reason: "Again." } })).code, "MANAGER_TOOL_REPLACEMENT_EXISTS");
  });
  await assertContractCase("ADR-373: a restart is clean under failure: nothing changes before its checks, it never files two successors, and a cut-short restart resumes", async () => {
    const restartWork = (f, requestId, workItemId, version, extra = {}) => f.service().command(authority, turn, "restart_work",
      { requestId, arguments: { workItemId, expectedVersion: version, reason: "Its turn never ends.", ...extra } });
    const successorsOf = async (f, workItemId) => (await f.allWork())
      .filter(state => state.links.some(link => link.kind === "supersedes" && link.targetId === workItemId)).map(({ id }) => id);
    const waitsOn = (state, workItemId) => state.links.some(link => link.kind === "depends_on" && link.targetId === workItemId);
    const cancelAndClose = async (f, workItemId, key) => {
      const current = await f.workItems.read(workItemId, workAuthority);
      if (current.lifecycle !== "CANCELLED" && current.lifecycle !== "CLOSED") await f.workItems.cancel({ workItemId, expectedVersion: current.version,
        idempotencyKey: `${key}:cancel`, idempotencyFingerprint: `${key}:cancel`, effectsReconciled: true }, workAuthority);
      const cancelled = await f.workItems.read(workItemId, workAuthority);
      if (cancelled.lifecycle === "CANCELLED") await f.workItems.projectLeadClose({ workItemId, expectedVersion: cancelled.version,
        idempotencyKey: `${key}:close`, idempotencyFingerprint: `${key}:close`, downstreamAcknowledged: true, reasonRef: "retired" }, workAuthority);
      return f.workItems.read(workItemId, workAuthority);
    };
    const direct = (f, workItems, sourceId, state) => new TaskRestartService({ workItems, jira: f.jira, projectWork: async () => f.allWork(),
      interrupt: async () => 0, running: () => false, activate: () => {} })
      .restart({ project: f.project, state, sourceId, profileId: "lead", managerId: "lead", reason: "Stuck.", authority: workAuthority, manualReview: false });

    // A turn that will not stop refuses the restart before anything is filed; once it ended, the restart goes ahead.
    const a = fixture({}, undefined, undefined, true);
    const [turning] = (await a.delegate([assignment("turning", "lead")], "turning")).taskIds;
    await a.reconcile(a.lifecycle());
    const before = (await a.allWork()).length;
    a.runningTurns.add(turning);
    const refused = await restartWork(a, "turning-1", turning, (await a.workItems.read(turning, workAuthority)).version);
    assert.equal(refused.code, "TASK_RESTART_TURN_STOPPING");
    assert.match(refused.instruction, /new requestId/u);
    assert.equal((await a.allWork()).length, before, "no copy was filed");
    assert.equal((await a.workItems.read(turning, workAuthority)).lifecycle, "IN_PROGRESS", "the Task is left as it was");
    assert.equal(await a.jira.replacementFor({ tenantId: workAuthority.tenantId, projectId: a.project.id, workItemId: turning }), undefined);
    assert.ok(a.interrupts.some(({ workItemId }) => workItemId === turning), "its turn was asked to stop");
    a.runningTurns.delete(turning);
    assert.equal((await restartWork(a, "turning-2", turning, (await a.workItems.read(turning, workAuthority)).version)).status, "restarted");

    // The Agent and the human restarting one Task at once file one successor; the second caller is pointed to it.
    const b = fixture({}, undefined, undefined, true);
    const [raced] = (await b.delegate([assignment("raced", "lead")], "raced")).taskIds;
    await b.reconcile(b.lifecycle());
    const racedState = await b.workItems.read(raced, workAuthority);
    const race = input => b.restarts.restart({ project: b.project, state: racedState, profileId: "lead", managerId: "lead", reason: "Stuck.",
      authority: workAuthority, manualReview: false, ...input });
    const [agentRun, humanRun] = await Promise.allSettled([race({ sourceId: "agent-restart" }), race({ sourceId: "human-restart" })]);
    assert.equal(agentRun.status, "fulfilled");
    assert.equal(humanRun.status, "rejected");
    assert.equal(humanRun.reason.code, "TASK_RESTART_ALREADY_REPLACED");
    assert.deepEqual(await successorsOf(b, raced), [agentRun.value.replacementId]);

    // A restart cut short after filing its copy is resumed by the next caller, under another request: one successor, and the
    // Task that waited moves, the old Task is tombstoned and the copy starts.
    const c = fixture({}, undefined, undefined, true);
    const [cut, waiting] = (await c.delegate([assignment("cut", "lead"), assignment("waiting", "lead", { dependsOn: ["cut"] })], "cut")).taskIds;
    await c.reconcile(c.lifecycle());
    let crashed = false;
    const crashing = { read: (...args) => c.workItems.read(...args), cancel: (...args) => c.workItems.cancel(...args),
      projectLeadClose: (...args) => c.workItems.projectLeadClose(...args),
      retargetDependency: async (...args) => { if (!crashed) { crashed = true; throw new Error("SIMULATED_CRASH"); } return c.workItems.retargetDependency(...args); } };
    await assert.rejects(direct(c, crashing, "cut-short", await c.workItems.read(cut, workAuthority)), /SIMULATED_CRASH/u);
    const reserved = await c.jira.replacementFor({ tenantId: workAuthority.tenantId, projectId: c.project.id, workItemId: cut });
    assert.equal(reserved.restart, true);
    assert.equal(reserved.workItemIds.length, 1, "the copy is reserved as the one successor");
    assert.notEqual((await c.workItems.read(cut, workAuthority)).lifecycle, "CLOSED");
    const resumed = await restartWork(c, "resume-cut", cut, (await c.workItems.read(cut, workAuthority)).version);
    assert.equal(resumed.status, "restarted", JSON.stringify(resumed));
    assert.equal(resumed.replacementId, reserved.workItemIds[0], "the resumed restart keeps its copy");
    assert.deepEqual(resumed.retargetedDependentIds, [waiting]);
    assert.deepEqual(await successorsOf(c, cut), [resumed.replacementId]);
    const tombstone = await c.workItems.read(cut, workAuthority);
    assert.deepEqual([tombstone.lifecycle, tombstone.resolutions.at(-1).code], ["CLOSED", "WONT_DO"]);
    assert.ok(c.activations.some(({ activation }) => JSON.stringify(activation).includes(resumed.replacementId)), "the copy starts");

    // A concurrent change to a waiting Task is read again and retried; it is not a failed restart.
    const d = fixture({}, undefined, undefined, true);
    const [busy, follower] = (await d.delegate([assignment("busy", "lead"), assignment("follower", "lead", { dependsOn: ["busy"] })], "busy")).taskIds;
    await d.reconcile(d.lifecycle());
    let conflicted = false;
    const changing = { read: (...args) => d.workItems.read(...args), cancel: (...args) => d.workItems.cancel(...args),
      projectLeadClose: (...args) => d.workItems.projectLeadClose(...args),
      retargetDependency: async (...args) => { if (!conflicted) { conflicted = true; return { append: { status: "versionConflict" } }; }
        return d.workItems.retargetDependency(...args); } };
    const retried = await direct(d, changing, "conflicted", await d.workItems.read(busy, workAuthority));
    assert.equal(conflicted, true);
    assert.deepEqual(retried.retargetedDependentIds, [follower]);
    assert.ok(waitsOn(await d.workItems.read(follower, workAuthority), retried.replacementId));

    // A restart works from the Task as it is now: given a snapshot taken before an earlier restart moved its dependency, its
    // copy still waits on the earlier copy, never on the tombstone and never on nothing.
    const e = fixture({}, undefined, undefined, true);
    const [first, second] = (await e.delegate([assignment("first", "lead"), assignment("second", "lead", { dependsOn: ["first"] })], "stale")).taskIds;
    await e.reconcile(e.lifecycle());
    const staleSecond = await e.workItems.read(second, workAuthority);
    const firstCopy = await direct(e, e.workItems, "stale-first", await e.workItems.read(first, workAuthority));
    const secondCopy = await direct(e, e.workItems, "stale-second", staleSecond);
    assert.deepEqual(secondCopy.dependencyIds, [firstCopy.replacementId]);

    // Redoing a cancelled Task whose dependency was replaced meanwhile waits on that replacement.
    const g = fixture();
    const [base, later] = (await g.delegate([assignment("base", "worker-a"), assignment("later", "worker-a", { dependsOn: ["base"] })], "redo")).taskIds;
    const laterState = await g.workItems.read(later, workAuthority);
    await g.workItems.cancel({ workItemId: later, expectedVersion: laterState.version, idempotencyKey: "cancel-later", idempotencyFingerprint: "cancel-later",
      effectsReconciled: true }, workAuthority);
    const retiredBase = await cancelAndClose(g, base, "retire-base");
    const replacement = await g.service().command(authority, turn, "delegate_work", { requestId: "replace-base", arguments: { title: "Base again",
      objective: "Redo the base", assignments: [assignment("base-again", "worker-a")], replaces: { workItemId: base, expectedVersion: retiredBase.version } } });
    assert.equal(replacement.status, "committed", JSON.stringify(replacement));
    const redo = await restartWork(g, "redo-later", later, (await g.workItems.read(later, workAuthority)).version, { profileId: "worker-a" });
    assert.equal(redo.status, "restarted", JSON.stringify(redo));
    assert.deepEqual(redo.dependencyIds, replacement.taskIds, "it follows the replacement");
    assert.deepEqual(redo.droppedDependencyIds, []);

    // An authored replacement takes over the retired Task's waiting Tasks too, so none is stranded on the tombstone.
    const h = fixture();
    const [retiring, dependent] = (await h.delegate([assignment("retiring", "worker-a"), assignment("dependent", "worker-b", { dependsOn: ["retiring"] })],
      "authored")).taskIds;
    const retired = await cancelAndClose(h, retiring, "retire");
    const authored = await h.service().command(authority, turn, "delegate_work", { requestId: "authored-replacement", arguments: { title: "Retiring again",
      objective: "Finish it", assignments: [assignment("retiring-again", "worker-a")], replaces: { workItemId: retiring, expectedVersion: retired.version } } });
    assert.deepEqual(authored.retargetedDependentIds, [dependent]);
    assert.ok(waitsOn(await h.workItems.read(dependent, workAuthority), authored.taskIds[0]));
    assert.ok(!waitsOn(await h.workItems.read(dependent, workAuthority), retiring));

    // The human's restart and the Agent's authored replacement of one retired Task at once file one successor between them.
    const j = fixture();
    const [contested] = (await j.delegate([assignment("contested", "worker-a")], "contested")).taskIds;
    const retiredContested = await cancelAndClose(j, contested, "retire-contested");
    const [humanRestart, agentReplacement] = await Promise.allSettled([
      direct(j, j.workItems, "human-contested", retiredContested),
      j.service().command(authority, turn, "delegate_work", { requestId: "contested-replacement", arguments: { title: "Contested again",
        objective: "Finish it", assignments: [assignment("contested-again", "worker-a")],
        replaces: { workItemId: contested, expectedVersion: retiredContested.version } } }),
    ]);
    assert.equal(humanRestart.status, "fulfilled", String(humanRestart.reason?.stack));
    assert.equal(agentReplacement.value.code, "MANAGER_TOOL_REPLACEMENT_EXISTS", "the second caller finds the first's reservation");
    assert.match(agentReplacement.value.instruction, /get_work for its replacement/u);
    assert.deepEqual(await successorsOf(j, contested), [humanRestart.value.replacementId]);
    // Two callers reaching the reservation in step, each on its own path, still file one successor: the second files nothing.
    const [paired] = (await j.delegate([assignment("paired", "worker-a")], "paired")).taskIds;
    const retiredPaired = await cancelAndClose(j, paired, "retire-paired");
    const runs = await Promise.allSettled([direct(j, j.workItems, "first-paired", retiredPaired), direct(j, j.workItems, "second-paired", retiredPaired)]);
    assert.deepEqual(runs.map(({ status }) => status), ["fulfilled", "rejected"], String(runs[0].reason?.stack));
    assert.equal(runs[1].reason.code, "TASK_RESTART_ALREADY_REPLACED");
    assert.deepEqual(await successorsOf(j, paired), [runs[0].value.replacementId]);

    // A result waiting for review is not restarted; the Agent decides it instead.
    const i = fixture();
    const [reviewed] = (await i.delegate([assignment("reviewed", "worker-a")], "reviewed")).taskIds;
    await i.reconcile(i.lifecycle());
    await i.submit(reviewed);
    const submitted = await i.workItems.read(reviewed, workAuthority);
    assert.equal(submitted.lifecycle, "VERIFYING");
    const underReview = await restartWork(i, "restart-reviewed", reviewed, submitted.version, { profileId: "worker-a" });
    assert.equal(underReview.code, "TASK_RESTART_UNDER_REVIEW");
    assert.match(underReview.instruction, /accept_work or request_changes/u);
    assert.equal((await i.workItems.read(reviewed, workAuthority)).version, submitted.version, "nothing changed");
  });
  await assertContractCase("ADR-326/279: a routine result its owner closed on submission wakes the Agent too, and the last one records the join", async () => {
    const f = fixture();
    const joins = [], wakes = [];
    const lifecycle = f.lifecycle({ requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id)); },
      taskSettled: async (_group, finished, working) => { wakes.push({ finished: finished.map(({ id, lifecycle }) => [id, lifecycle]),
        working: working.map(({ id }) => id) }); } });
    const plan = await f.delegate([assignment("first", "worker-a"), assignment("second", "worker-b")], "owner-closed");
    const [first, second] = plan.taskIds;
    await f.ownerClose(first);
    await f.reconcile(lifecycle);
    assert.equal(wakes.length, 0, "a pass not started by the submission cannot tell it from an old closure");
    await f.reconcile(lifecycle, first);
    assert.deepEqual(wakes, [{ finished: [[first, "CLOSED"]], working: [second] }]);
    await f.reconcile(lifecycle, first);
    assert.equal(wakes.length, 2, "a replayed submission reports the same finished Task again; its wake is keyed by that Task and version");
    assert.deepEqual(wakes[1], wakes[0]);
    await f.ownerClose(second);
    await f.reconcile(lifecycle, second);
    assert.deepEqual(joins, [[first, second]], "the owner-closed last Task records the request's join");
    assert.equal(wakes.length, 2, "and no per-Task wake");
  });
  await assertContractCase("ADR-326: with batched review, a result just submitted for review wakes the Agent while its request still works", async () => {
    const repository = { repositoryId: "local-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository }, undefined, undefined, false, { conserveTokens: true });
    const plan = await f.delegate([assignment("api", "worker-a", { paths: ["src/api/"], completion: "managerReview" }),
      assignment("ui", "worker-b", { paths: ["src/ui/"], completion: "managerReview" })], "conserve-wake");
    const [api, ui] = plan.taskIds;
    const joins = [], wakes = [];
    const lifecycle = f.lifecycle({ batchReview: () => true, requestSettled: async (_group, tasks) => { joins.push(tasks.map(({ id }) => id)); },
      taskSettled: async (_group, finished, working) => { wakes.push({ finished: finished.map(({ id, lifecycle }) => [id, lifecycle]),
        working: working.map(({ id }) => id) }); } });
    const reconcileAfter = id => f.reconcile(lifecycle, id);
    await f.submit(api);
    await f.reconcile(lifecycle);
    assert.equal(wakes.length, 0, "a pass that was not told of the submission cannot tell it from an old one");
    await reconcileAfter(api);
    assert.deepEqual(wakes, [{ finished: [[api, "VERIFYING"]], working: [ui] }], "the result waits for review; its subagent slot is free");
    await f.submit(ui);
    await reconcileAfter(ui);
    assert.equal(wakes.length, 1, "the last result wakes the Agent for the batched review instead (ADR-291)");
    assert.equal(joins.length, 0);
  });
  await assertContractCase("ADR-356: a Task that cannot start until a result under review is accepted is waiting, so that result's review needs no check-in", async () => {
    // No project repository, so results have no shared checkout and a dependent starts only once its dependency is accepted.
    const f = fixture();
    const team = { manager: { id: "lead" }, consultants: [{ id: "worker-a" }, { id: "worker-b" }] };
    const reviewed = { completion: "managerReview" };
    const plan = await f.delegate([assignment("build", "worker-a", reviewed), assignment("publish", "worker-b", { dependsOn: ["build"], ...reviewed }),
      assignment("docs", "worker-b", reviewed)], "waiting-dependent");
    const [build, publish, docs] = plan.taskIds;
    const wakes = [];
    const lifecycle = f.lifecycle({ batchReview: () => true, dependencyReady: (dependency, dependent) => dependencySatisfied(team, dependency, dependent),
      waitsForReview: (state, read) => waitsForReview(team, state, read),
      taskSettled: async (_group, finished, working) => { wakes.push({ finished: finished.map(({ id }) => id), working: working.map(({ id }) => id).sort() }); } });
    // docs finishes while build still runs, so publish still counts as working: it starts once build is done.
    await f.submit(docs);
    await f.reconcile(lifecycle, docs);
    assert.deepEqual(wakes, [{ finished: [docs], working: [build, publish].sort() }]);
    // build's result holds up publish, so its review wakes the Agent at once (the runtime's rule) and it needs no check-in.
    await f.submit(build);
    await f.reconcile(lifecycle, build);
    assert.equal(wakes.length, 1, "nothing is working: publish waits for the Agent to accept build");
    assert.equal((await f.workItems.read(publish, workAuthority)).lifecycle, "CLAIMED");
    // Accepting build starts publish.
    const accepted = await f.service().command(authority, turn, "accept_work", { requestId: "accept-build",
      arguments: { workItemId: build, expectedVersion: (await f.workItems.read(build, workAuthority)).version, reason: "The build meets its criteria." } });
    assert.equal(accepted.status, "recorded");
    await f.reconcile(lifecycle);
    assert.equal((await f.workItems.read(publish, workAuthority)).lifecycle, "IN_PROGRESS");
  });
  await assertContractCase("ADR-326/396: the overview lists finished Tasks; the standing rule says to start independent work now", async () => {
    const task = (id, state, requestId) => ({ id, key: id, version: 2, title: id, level: "task", workKind: "implementation", state,
      assignedTo: null, waitKind: "NONE", attention: "NORMAL", reconciliationRequired: false, request: { requestId, title: requestId } });
    const f = fixture({ jira: { items: [task("t1", "CLOSED", "request-1"), task("t2", "IN_PROGRESS", "request-1"), task("t3", "CLAIMED", "request-1"),
      task("t4", "IN_PROGRESS", "request-2")], asOfPosition: "7", truncated: false },
      finishedTasks: [{ sourceMessageId: "m", requestId: "request-1", title: "Counter", finishedWorkItemIds: ["t1"] }] });
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "finished", arguments: {} });
    assert.deepEqual(overview.finishedTasks, [{ requestId: "request-1", title: "Counter", finished: ["t1"], stillWorking: ["t2", "t3"] }],
      "what still works is read from current state");
    assert.equal(overview.omittedFinishedTasks, 0);
    assert.equal(overview.finishedTaskGuidance, undefined);
    assert.equal(overview.replacementGuidance, undefined, "delegate_work(replaces) and restart_work explain replacement themselves");
    assert.match(MANAGER_FINISHED_TASK_GUIDANCE, /finishedTasks: file ready outcomes that can start without an unfinished result/u);
    assert.match(MANAGER_FINISHED_TASK_GUIDANCE, /on the fitting profiles with the fewest activeTasks, and leave running Tasks alone/u);
    assert.match(MANAGER_FINISHED_TASK_GUIDANCE, /If nothing can start yet, reply in one line \(an Activity note\)/u);
    const quiet = await fixture().service().command(authority, turn, "get_project_context", { requestId: "quiet", arguments: {} });
    assert.equal(quiet.finishedTasks, undefined);
    // Batched review waits for the request, but free subagents keep working meanwhile (ADR-291/356).
    const item = { id: "t9", key: "TASK-9", version: 4, title: "Build the API", level: "task", workKind: "implementation", state: "VERIFYING",
      assignedTo: null, waitKind: "NONE", attention: "NORMAL", reconciliationRequired: false, dependencyWorkItemIds: [], executionContract: null };
    const waiter = { ...item, id: "t10", key: "TASK-10", title: "Wire the API", state: "CLAIMED", dependencyWorkItemIds: ["t9"] };
    const shared = { ...item, id: "t11", key: "TASK-11", title: "Build the UI", executionContract: { git: { sharedCheckout: "request-1" } } };
    const sharedWaiter = { ...waiter, id: "t12", key: "TASK-12", executionContract: shared.executionContract, dependencyWorkItemIds: ["t11"] };
    // A human-directed result waits for the human's decision, not the Agent's (ADR-171).
    const humanResult = { ...item, id: "t13", key: "TASK-13", title: "The human's check", executionContract: { humanDirection: { actorId: "human" } } };
    const reviewing = fixture({ jira: { items: [item, waiter, shared, sharedWaiter, humanResult], asOfPosition: "4", truncated: false },
      managerReviewWorkItemIds: ["t9", "t10", "t11", "t12", "t13"] });
    const review = await reviewing.service().command(authority, turn, "get_project_context", { requestId: "review", arguments: {} });
    assert.equal(review.reviewGuidance, undefined);
    assert.match(MANAGER_REVIEW_GUIDANCE, /keeping free subagents busy/u);
    // ADR-356: a result outside a shared checkout holds up the Tasks that cannot start until it is accepted.
    assert.match(MANAGER_REVIEW_GUIDANCE, /Review one with holdsUp now: its dependents cannot be admitted until it settles/u);
    assert.deepEqual(review.awaitingReview.map(({ id, holdsUp }) => [id, holdsUp]), [["t9", ["t10"]], ["t11", undefined]],
      "a shared-checkout result lets its dependents start, so it holds nothing up, and the human's result is theirs to decide");
  });
  await assertContractCase("P10ACPDEEPREVIEWVIEW-01/ADR-185/356: recorded legacy reviews remain visible with truthful retry admission", async () => {
    const context = {}, f = fixture(context, undefined, undefined, false, { conserveTokens: true });
    const [reviewedId, dependentId] = (await f.delegate([assignment("reviewed", "worker-a", { completion: "managerReview" }),
      assignment("dependent", "worker-b", { dependsOn: ["reviewed"], completion: "managerReview" })], "retained-review")).taskIds;
    // Seed a retained durable start. No native executor/packet is invoked by this fixture.
    const retained = await f.workItems.read(dependentId, workAuthority);
    await f.workItems.start({ workItemId: dependentId, expectedVersion: retained.version, assignmentGeneration: retained.assignmentGeneration,
      idempotencyKey: "retained-start", idempotencyFingerprint: "retained-start" }, workAuthority);
    await f.submit(reviewedId);
    const before = await f.workItems.read(reviewedId, workAuthority);
    delete f.project.team.manager.conserveTokens; f.project.revision += 1;
    const groups = await f.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: authority.projectId });
    assert.ok(groups[0].manualWorkItemIds.includes(reviewedId), "retired settings never erase authored policy");
    assert.equal(dependencySatisfied(f.project.team, before, {}), false, "a result without a shared checkout requires settlement");
    const shared = { ...before, executionContract: { ...before.executionContract, git: { sharedCheckout: "retained-shared" } } };
    for (const setting of [true, false, undefined]) {
      const team = { ...f.project.team, manager: { ...f.project.team.manager, conserveTokens: setting } };
      assert.equal(dependencySatisfied(team, shared, shared), true, "ADR-356 shared-result admission never depends on a retired setting");
    }
    const priorDependent = await f.workItems.read(dependentId, workAuthority), activationCount = f.activations.length;
    const retry = await f.service().command(authority, turn, "retry_work", { requestId: "retry-retained", arguments: {
      workItemId: dependentId, expectedVersion: priorDependent.version, reason: "Retry the retained dependent." } });
    assert.equal(retry.status, "recorded");
    const retriedDependent = await f.workItems.read(dependentId, workAuthority);
    assert.equal(retriedDependent.assignmentGeneration, priorDependent.assignmentGeneration + 1);
    assert.equal(retriedDependent.lifecycle, "IN_PROGRESS");
    assert.equal(f.activations.length, activationCount, "the scripted handover records no new native activation");
    assert.ok(f.retryPreparations.includes(dependentId));
    context.subagentTurns = { limit: 6, running: 0, queued: [] };
    context.jira = projectJira((await f.allWork()).map(state => ({ state })), { asOfPosition: "20", asOf: "2026-09-15T12:00:00.000Z", truncated: false });
    context.managerReviewWorkItemIds = managerReviewWorkItemIds(groups, context.jira.items);
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "retained-view", arguments: {} });
    assert.equal("conserveTokens" in overview.team, false);
    assert.deepEqual(overview.awaitingReview.map(({ id }) => id), [reviewedId]);
    assert.deepEqual(overview.awaitingReview[0].holdsUp, [dependentId]);
    assert.equal(overview.awaitingReview[0].omittedHoldsUp, 0);
    assert.deepEqual(overview.work.subagents, { limit: 6, running: 0, queued: 0 });
    assert.equal(overview.reviewGuidance, undefined, "ADR-397: the review rule is a standing Agent instruction");
    assert.match(MANAGER_REVIEW_GUIDANCE, /Review one with holdsUp now/u);
    assert.match(MANAGER_REVIEW_GUIDANCE, /cannot be admitted until it settles/u);
    assert.match(MANAGER_REVIEW_GUIDANCE, /a running turn has not stopped/u);
    assert.equal((await f.workItems.read(reviewedId, workAuthority)).version, before.version, "read projection changes nothing");
    const base = context.jira.items.find(({ id }) => id === reviewedId);
    const exclusions = [
      { ...base, id: "human", executionContract: { ...base.executionContract, humanDirection: { actorId: "human" } } },
      { ...base, id: "independent", executionContract: { ...base.executionContract, reviewTask: { kind: "consolidatedReview", subjectWorkItemId: "subject" } } },
      { ...base, id: "subject" }, { ...base, id: "approval", kind: "approval" }, { ...base, id: "ordinary" }, { ...base, id: "closed", state: "CLOSED" },
    ];
    const exact = [{ managerId: "predecessor", manualWorkItemIds: [reviewedId, "human", "independent", "subject", "approval", "closed"] }];
    assert.deepEqual(managerReviewWorkItemIds(exact, [base, ...exclusions]), [reviewedId]);
    assert.deepEqual(managerReviewWorkItemIds([], [base]), [], "VERIFYING alone cannot invent recorded review authority");
    f.project.team.manager.id = "successor";
    const successorAuthority = { ...authority, actorId: "successor" }, successorTurn = { ...turn, sourceMessageId: "successor-input" };
    const successor = await f.service().command(successorAuthority, successorTurn, "get_project_context", { requestId: "successor-review", arguments: {} });
    assert.equal(successor.team.agentId, "successor");
    assert.deepEqual(successor.awaitingReview.map(({ id }) => id), [reviewedId]);
    await assert.rejects(f.service().command(authority, turn, "get_project_context", { requestId: "stale-lead", arguments: {} }), /AUTHORITY_STALE/);
    f.project.team.consultants = [];
    const alone = await f.service().command(successorAuthority, successorTurn, "get_project_context", { requestId: "retained-alone", arguments: {} });
    assert.deepEqual(alone.awaitingReview.map(({ id }) => id), [reviewedId], "an Agent-only team still sees explicit retained reviews");
    context.managerReviewWorkItemIds = [];
    assert.equal((await f.service().command(successorAuthority, successorTurn, "get_project_context", { requestId: "unrecorded", arguments: {} })).awaitingReview, undefined);
    const reviews = Array.from({ length: 40 }, (_, index) => ({ ...base, id: `review-${index}`, title: "Review \"quoted\" \\ 😀界\n".repeat(100) }));
    const dependents = Array.from({ length: 40 }, (_, index) => ({ ...base, id: `dependent-${index}`, state: "IN_PROGRESS", dependencyWorkItemIds: reviews.map(({ id }) => id) }));
    context.jira.items = [...reviews, ...dependents]; context.managerReviewWorkItemIds = reviews.map(({ id }) => id);
    const bounded = await f.service().command(successorAuthority, successorTurn, "get_project_context", { requestId: "bounded-reviews", arguments: {} });
    assert.ok(bounded.awaitingReview.length <= 16);
    assert.equal(bounded.awaitingReview.length + bounded.omittedAwaitingReview, 40);
    assert.ok(bounded.awaitingReview.every(item => item.holdsUp.length <= 6 && item.omittedHoldsUp === 34));
    // ADR-397: the budget bounds project state; guidance text is outside it.
    assert.ok(managerOverviewStateBytes(bounded) <= OVERVIEW_BYTES);
  });
  await assertContractCase("ADR-290/356: the Agent names another profile, and its overview offers only subagent profiles", async () => {
    const f = fixture();
    const refused = await f.delegate([assignment("self", "worker-a"), assignment("mine", "lead")], "self-refused");
    assert.equal(refused.status, "rejected");
    assert.equal(refused.code, "MANAGER_TOOL_AGENT_CONSERVES_TOKENS");
    // ADR-319: the refusal says who can do the work, so the Agent hands it on instead of stopping.
    assert.match(refused.instruction, /^Subagents do the work while you plan and review\. Name one of these profiles instead: worker-a, worker-b\./u);
    assert.equal((await f.allWork()).length, 0, "a refused delegation files nothing");
    const delegated = await f.delegate([assignment("other", "worker-a")], "delegated");
    assert.equal(delegated.taskIds.length, 1);
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "overview", arguments: {} });
    assert.equal("conserveTokens" in overview.team, false, "there is no mode to report");
    assert.deepEqual(overview.team.subagentProfiles.map(({ id }) => id), ["worker-a", "worker-b"]);
    const alone = await fixture({}, undefined, undefined, true).service().command(authority, turn, "get_project_context", { requestId: "overview", arguments: {} });
    assert.deepEqual(alone.team.subagentProfiles.map(({ id }) => id), ["lead"], "a team with only the Agent offers its own profile");
  });
  await assertContractCase("ADR-276: the overview reports subagent slots and marks queued Tasks", async () => {
    const item = (id) => ({ id, key: id, version: 3, title: id, level: "task", workKind: "implementation", state: "IN_PROGRESS",
      assignedTo: { kind: "agent", id: spawnSubagentId("worker-a", id) }, waitKind: "NONE", attention: "NORMAL", reconciliationRequired: false });
    const f = fixture({ jira: { items: [item("task-1"), item("task-2")], asOfPosition: "9", truncated: false },
      subagentTurns: { limit: 6, running: 6, queued: ["task-2"] } });
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "overview", arguments: {} });
    assert.deepEqual(overview.work.subagents, { limit: 6, running: 6, queued: 1 });
    assert.equal(overview.work.items.find(({ id }) => id === "task-2").queued, true);
    assert.equal("queued" in overview.work.items.find(({ id }) => id === "task-1"), false);
    // ADR-357: the subagents of worker-a hold both Tasks; worker-b holds none.
    assert.deepEqual(overview.team.subagentProfiles.map(({ id, activeTasks }) => [id, activeTasks]), [["worker-a", 2], ["worker-b", 0]]);
    const delegated = await f.delegate([assignment("fan-out-a", "worker-a"), assignment("fan-out-b", "worker-a")], "fan-out");
    assert.equal(delegated.taskIds.length, 2, "one profile can serve several parallel Tasks");
    assert.match(delegated.attention, /Up to 6 subagents run at once; later Tasks start in order/u);
    assert.deepEqual(delegated.spread, { idleProfiles: ["worker-b"] }, "the reply names the idle profile it passed over");
  });
  await assertContractCase("ADR-499: the overview names each profile's role, and an idle Designer or Code reviewer is offered only its own role's work", async () => {
    const f = fixture({}, undefined, {}, false, {}, { "worker-b": { teamRole: "designer" } });
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "roles", arguments: {} });
    assert.deepEqual(overview.team.subagentProfiles.map(({ id, role }) => [id, role]), [["worker-a", undefined], ["worker-b", "designer"]]);
    const general = await f.delegate([assignment("one", "worker-a"), assignment("two", "worker-a")], "general-piled");
    assert.equal(general.taskIds.length, 2, "the Tasks are filed as asked");
    assert.equal("spread" in general, false, "an idle Designer is not offered other work");
    const g = fixture({}, undefined, {}, false, {}, { "worker-a": { teamRole: "designer" }, "worker-b": { teamRole: "designer" } });
    const screens = await g.delegate([assignment("screen-a", "worker-a"), assignment("screen-b", "worker-a")], "design-piled");
    assert.deepEqual(screens.spread, { idleProfiles: ["worker-b"] }, "another idle Designer is offered design work");
    const h = fixture({}, undefined, {}, false, {}, { "worker-a": { teamRole: "reviewer" } });
    const reviews = await h.delegate([assignment("review-a", "worker-a"), assignment("review-b", "worker-a")], "review-piled");
    assert.equal("spread" in reviews, false, "a profile without a role is not offered a Code reviewer's work");
  });

  await assertContractCase("ADR-357: the Agent sees each profile's active Tasks, and the reply names idle profiles passed over while one got several", async () => {
    const f = fixture();
    const spread = await f.delegate([assignment("left", "worker-a"), assignment("right", "worker-b")], "spread");
    assert.equal(spread.taskIds.length, 2);
    assert.equal("spread" in spread, false, "Tasks spread across the profiles need no note");
    assert.doesNotMatch(spread.attention, /idleProfiles/u);
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "load", arguments: {} });
    assert.deepEqual(overview.team.subagentProfiles.map(({ id, activeTasks }) => [id, activeTasks]), [["worker-a", 1], ["worker-b", 1]]);
    const busy = await f.delegate([assignment("more-a", "worker-a"), assignment("more-b", "worker-a")], "busy");
    assert.equal("spread" in busy, false, "a profile that already holds work is not idle");
    const g = fixture();
    const piled = await g.delegate([assignment("one", "worker-a"), assignment("two", "worker-a")], "piled");
    assert.equal(piled.taskIds.length, 2, "the Tasks are filed as asked");
    assert.deepEqual(piled.spread, { idleProfiles: ["worker-b"] });
    assert.match(piled.attention, /Keep each outcome together\. Distribute future independent Tasks across fitting profiles before giving one several, honoring the human's model choice and the work's profile needs\./u);
    assert.deepEqual((await g.allWork()).map(state => subagentProfileId(state.assignments.findLast(({ active }) => active).owner.id)),
      ["worker-a", "worker-a"], "Orchestra never reassigns an owner");
    const replayed = await g.delegate([assignment("one", "worker-a"), assignment("two", "worker-a")], "piled");
    assert.deepEqual(replayed, piled, "a replayed delegation returns its original reply");
    // The Task hierarchy can commit before the outer MCP receipt is saved. Reconciliation then uses the exact source.
    const activationCount = g.activations.length;
    g.jira.automatedWorkGroups = async () => { throw new Error("UNRELATED_DELEGATION_HISTORY_UNAVAILABLE"); };
    const reconciled = await g.controller.execute(authority, turn, "delegate_work", {
      title: "Counter", objective: "Build and publish the Counter app", assignments: [assignment("one", "worker-a"), assignment("two", "worker-a")],
    }, piled.sourceId);
    assert.equal(reconciled.status, "committed");
    assert.deepEqual(reconciled.work.map(({ id }) => id).sort(), [...piled.taskIds].sort());
    assert.equal(g.activations.length, activationCount, "reconciling the hierarchy starts no duplicate work");
    const chain = await fixture().delegate([assignment("first", "worker-a"), assignment("then", "worker-a", { dependsOn: ["first"] })], "chain");
    assert.equal("spread" in chain, false, "Tasks that start one after another pass over no profile");
    const solo = await fixture({}, undefined, undefined, true).delegate([assignment("x", "lead"), assignment("y", "lead")], "solo");
    assert.equal("spread" in solo, false, "a team with only the Agent has no other profile");
  });
  await assertContractCase("PM-124/125: status and recorded details skip Git; checkout details are authorized, live and pageable", async () => {
    const inspected = [];
    let path = "/private/project/.orchestra/retained/repository";
    let offline = false;
    const f = fixture({}, undefined, {
      execution: async () => ({ runtime: { phase: "terminal" } }),
      checkout: async state => {
        inspected.push(state.id);
        if (offline) throw new Error("Workspace offline");
        return { checkout: { path, role: "taskExecution", writableThrough: "assignedTask" },
          workspace: { git: "dirty", branch: "feature/unpublished", headCommit: "a".repeat(40) }, uncommittedChanges: true };
      },
    }, true);
    const delegated = await f.delegate([assignment("retained", "lead")]);
    const id = delegated.taskIds[0];
    await f.submit(id); await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(id, workAuthority)).lifecycle, "CLOSED");
    const read = (command, args = {}, caller = authority) => f.service().command(caller, turn, command, { requestId: "inspect", arguments: args });
    const overview = await read("get_project_context");
    assert.match(overview.retrieval.retainedWork, /scope=all/);
    assert.doesNotMatch(JSON.stringify(overview), /private\/project|feature\/unpublished/);
    for (const caller of [authority, { ...authority, sessionKind: "human" }]) {
      const status = await read("get_work", { workItemId: id }, caller);
      assert.equal(status.execution.runtime.phase, "terminal");
      assert.ok(status.details.sections.includes("checkout"));
      assert.doesNotMatch(JSON.stringify(status), /private\/project|uncommittedChanges/);
      for (const section of ["contract", "submission", "resolution", "history"]) await read("get_work", { workItemId: id, section }, caller);
      await assert.rejects(read("get_work", { workItemId: "other-project-task", section: "checkout" }, caller), /MANAGER_TOOL_WORK_ITEM_NOT_FOUND/);
    }
    assert.deepEqual(inspected, []);
    const detail = await read("get_work", { workItemId: id, section: "checkout" });
    assert.equal(detail.data.checkout.path, path);
    assert.equal(detail.data.uncommittedChanges, true);
    assert.deepEqual(inspected, [id]);
    path += "/long-folder".repeat(1200);
    let page = await read("get_work", { workItemId: id, section: "checkout" });
    assert.ok(page.nextCursor);
    let text = page.text;
    while (page.nextCursor) {
      page = await read("get_work", { workItemId: id, section: "checkout", cursor: page.nextCursor });
      text += page.text;
    }
    assert.equal(JSON.parse(text).checkout.path, path);
    offline = true;
    assert.equal((await read("get_work", { workItemId: id, section: "checkout" })).data.status, "unavailable");
    assert.equal((await read("get_work", { workItemId: id })).execution.runtime.phase, "terminal");
  });

  await assertContractCase("P10LIFECYCLEFIX-01/PM-124/125: review policy, cancellation and same-Task retry follow recorded intent", async () => {
    const blockedRetry = fixture({}, "TASK_RETRY_ATTEMPT_STILL_RUNNING", undefined, true);
    const pending = await blockedRetry.delegate([assignment("blocked", "lead")]);
    const item = await blockedRetry.workItems.read(pending.taskIds[0], workAuthority);
    const rejectedEnvelope = { requestId: "blocked-retry", arguments: { workItemId: item.id, expectedVersion: item.version, reason: "Retry this Task" } };
    const rejected = await blockedRetry.service().command(authority, turn, "retry_work", rejectedEnvelope);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.code, "TASK_RETRY_ATTEMPT_STILL_RUNNING");
    assert.match(rejected.instruction, /still running, so nothing changed\. Its outcome reaches you when the turn ends; retry or take over then\./u);
    assert.equal(blockedRetry.actionCalls.length, 0, "preflight rejection cannot change the generation");
    assert.deepEqual(await blockedRetry.service().command(authority, turn, "retry_work", rejectedEnvelope), rejected);
    assert.equal(blockedRetry.retryPreparations.length, 1, "the rejection is durable and replayable");
    const invalidSeal = fixture({}, "PROJECT_OUTPUT_SEAL_INVALID", undefined, true);
    const invalidPlan = await invalidSeal.delegate([assignment("invalid-seal", "lead")]);
    const invalidTask = await invalidSeal.workItems.read(invalidPlan.taskIds[0], workAuthority);
    const invalidResult = await invalidSeal.service().command(authority, turn, "retry_work", { requestId: "invalid-seal-retry",
      arguments: { workItemId: invalidTask.id, expectedVersion: invalidTask.version, reason: "Continue retained work" } });
    assert.equal(invalidResult.status, "rejected");
    assert.equal(invalidResult.code, "PROJECT_OUTPUT_SEAL_INVALID");
    assert.equal(invalidSeal.actionCalls.length, 0);
    for (const code of ["PROJECT_OUTPUT_DEPENDENCY_CONFLICT", "PROJECT_OUTPUT_DEPENDENCY_CHANGED"]) {
      const handoff = fixture({}, code, undefined, true);
      const plan = await handoff.delegate([assignment("handoff", "lead")]);
      const task = await handoff.workItems.read(plan.taskIds[0], workAuthority);
      const result = await handoff.service().command(authority, turn, "retry_work", { requestId: "handoff-retry",
        arguments: { workItemId: task.id, expectedVersion: task.version, reason: "Resume the private build" } });
      assert.equal(result.status, "rejected");
      assert.equal(result.code, code);
      assert.match(result.instruction, code.endsWith("CONFLICT") ? /compare the submitted paths/iu : /asset reviews/iu);
      assert.equal(handoff.actionCalls.length, 0);
    }
    // P10RESTARTRECOVERY-01: quiescing the previous writer can refuse on its retained MCP
    // receipts. That is a definite, replayable rejection, never an unknown accepted command.
    for (const refusal of ["ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", "ACP_PROCESS_STOP_UNCONFIRMED"]) {
      const quiesce = fixture({}, refusal, undefined, true);
      const quiescePlan = await quiesce.delegate([assignment("quiesce-refused", "lead")]);
      const quiesceTask = await quiesce.workItems.read(quiescePlan.taskIds[0], workAuthority);
      const quiesceEnvelope = { requestId: "quiesce-refused-retry",
        arguments: { workItemId: quiesceTask.id, expectedVersion: quiesceTask.version, reason: "Continue after restart" } };
      const refused = await quiesce.service().command(authority, turn, "retry_work", quiesceEnvelope);
      assert.equal(refused.status, "rejected");
      assert.equal(refused.code, refusal);
      assert.equal(refused.statusCode, 409);
      assert.equal(quiesce.actionCalls.length, 0, "a refused preflight cannot change the generation");
      assert.deepEqual(await quiesce.service().command(authority, turn, "retry_work", quiesceEnvelope), refused);
      assert.equal(quiesce.retryPreparations.length, 1, "the refusal is journaled, not left accepted");
    }
    const unavailable = fixture({}, undefined, { execution: async () => { throw new Error("Observation offline"); } }, true);
    const created = await unavailable.delegate([assignment("work", "lead")]);
    const current = await unavailable.workItems.read(created.taskIds[0], workAuthority);
    const observationFailure = await unavailable.service().command(authority, turn, "retry_work", {
      requestId: "observation-failure", arguments: { workItemId: current.id, expectedVersion: current.version, reason: "Retry same work" },
    });
    assert.equal(observationFailure.status, "recorded", "optional display facts cannot fail committed recovery");
    assert.equal(observationFailure.execution.reasonCode, "TASK_EXECUTION_OBSERVATION_UNAVAILABLE");
    const f = fixture({}, undefined, undefined, true);
    const plan = await f.delegate([assignment("review", "lead", { kind: "review", completion: "ownerSubmission" }),
      assignment("next", "lead", { dependsOn: ["review"] })]);
    await f.submit(plan.taskIds[0]); await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(plan.taskIds[0], workAuthority)).lifecycle, "CLOSED");
    assert.equal((await f.workItems.read(plan.taskIds[1], workAuthority)).lifecycle, "IN_PROGRESS");

    let task = await f.workItems.read(plan.taskIds[1], workAuthority);
    const envelope = { requestId: "retry-task", arguments: { workItemId: task.id, expectedVersion: task.version, reason: "Runtime is available again" } };
    const result = await f.service().command(authority, turn, "retry_work", envelope);
    assert.equal(result.status, "recorded");
    const retried = await f.workItems.read(task.id, workAuthority);
    assert.equal(retried.assignmentGeneration, task.assignmentGeneration + 1);
    assert.equal(retried.assignments.at(-1).owner.id, task.assignments.at(-1).owner.id);
    assert.equal(f.actionCalls.at(-1).artifactPolicy, task.executionContract.artifactPolicy);
    assert.deepEqual(f.actionCalls.at(-1).acceptanceCriteria, task.executionContract.acceptanceCriteria);
    assert.deepEqual(await f.service().command(authority, turn, "retry_work", envelope), result);
    assert.equal(f.retryPreparations.length, 1, "lost MCP reply cannot authorize another attempt");
    assert.equal((await f.workItems.read(task.id, workAuthority)).version, retried.version);
    const stale = await f.service().command(authority, turn, "retry_work", { ...envelope, requestId: "stale-retry" });
    assert.equal(stale.receipts[0].status, "rejected");
    assert.equal(f.retryPreparations.length, 1, "stale requests do not touch runtime custody");

    task = await f.workItems.read(task.id, workAuthority);
    const stopped = await f.service().command(authority, turn, "stop_work", { requestId: "stop-task", arguments: {
      workItemId: task.id, expectedVersion: task.version, effectsReconciled: true, reason: "User cancelled this scope" } });
    assert.equal((await f.workItems.read(task.id, workAuthority)).resolutions.at(-1).code, "WONT_DO");
    // ADR-373: stopping the Task also stops its running subagent turn, after the cancellation is recorded.
    assert.deepEqual(f.interrupts.map(({ workItemId }) => workItemId), [task.id]);
    assert.equal(stopped.interruptedTurns, 1);
    await f.reconcile(f.lifecycle());
    // ADR-267: flat Tasks have no parent to settle; the cancelled Task itself carries WONT_DO.
    assert.equal(plan.iterationId, undefined);
    assert.equal((await f.workItems.read(task.id, workAuthority)).resolutions.at(-1).code, "WONT_DO", "cancelled scope is never reported completed");

    const g = fixture({}, undefined, undefined, true);
    const blocked = await g.delegate([assignment("cancel", "lead"), assignment("dependent", "lead", { dependsOn: ["cancel"] })]);
    const cancelled = await g.workItems.read(blocked.taskIds[0], workAuthority);
    await g.workItems.cancel({ workItemId: cancelled.id, expectedVersion: cancelled.version, idempotencyKey: "cancel-direct",
      idempotencyFingerprint: "cancel-direct", effectsReconciled: true }, workAuthority);
    await g.reconcile(g.lifecycle());
    assert.equal((await g.workItems.read(cancelled.id, workAuthority)).resolutions.at(-1).code, "WONT_DO");
    assert.equal((await g.workItems.read(blocked.taskIds[1], workAuthority)).lifecycle, "CLAIMED", "cancellation never satisfies a hard dependency");
    // ADR-373: the dependent that can never start reaches the Agent, which decides what next.
    assert.deepEqual(g.failures.map(({ state, error }) => [state.id, error.message]), [[blocked.taskIds[1], "TASK_DEPENDENCY_ENDED"]]);
  });

  await assertContractCase("P10LIFECYCLEFIX-01/PM-125: bounded internal lifecycle retry handles races without Manager attention", async () => {
    for (const failure of ["race", "busy", "sqlite-busy", "sqlite-locked", "permanent", "persistent", "idempotency"]) {
      const f = fixture({}, undefined, undefined, true); const plan = await f.delegate([assignment("work", "lead")]);
      await f.submit(plan.taskIds[0]);
      const original = f.workItems.completeManagedSubmission.bind(f.workItems);
      let attempts = 0;
      f.workItems.completeManagedSubmission = async (...args) => {
        attempts++;
        if (failure === "permanent") throw new Error("MANAGED_SCOPE_CHANGED");
        if (failure.startsWith("sqlite-") && attempts === 1) throw Object.assign(new Error("database is locked"), {
          code: "ERR_SQLITE_ERROR", errcode: failure === "sqlite-busy" ? 5 : 262 });
        if (failure === "persistent" || failure === "busy" && attempts === 1) throw Object.assign(new Error("storage temporarily busy"), { code: "SQLITE_BUSY" });
        if (failure === "idempotency") return { append: { status: "idempotencyConflict" } };
        if (failure === "race" && attempts === 1) return { append: { status: "versionConflict" } };
        return original(...args);
      };
      await f.reconcile(f.lifecycle());
      if (["race", "busy", "sqlite-busy", "sqlite-locked"].includes(failure)) {
        assert.equal(attempts, 2); assert.equal(f.failures.length, 0);
        assert.equal((await f.workItems.read(plan.taskIds[0], workAuthority)).lifecycle, "CLOSED");
      } else { assert.equal(attempts, failure === "persistent" ? 3 : 1); assert.equal(f.failures.length, 1); }
    }
  });
  await assertContractCase("ADR-267/PM-124: delegation files flat Tasks, one request per call", async () => {
    const f = fixture({}, undefined, undefined, true);
    const first = await f.delegate([assignment("build", "lead"), assignment("publish", "lead", { dependsOn: ["build"], action: "publishPreview", artifactPolicy: "evidenceOnly" })]);
    assert.equal(first.status, "committed", JSON.stringify(first));
    assert.equal(first.iterationId, undefined);
    assert.equal(first.featureIds, undefined);
    for (const id of first.taskIds) {
      const task = await f.workItems.read(id, workAuthority);
      assert.equal(task.parentId, undefined);
      assert.equal(task.milestoneId, undefined);
    }
    assert.deepEqual((await f.workItems.read(first.taskIds[1], workAuthority)).links.filter(link => link.kind === "depends_on")
      .map(link => link.targetId), [first.taskIds[0]], "declared dependencies remain the only link");
    const next = await f.delegate([assignment("follow-up", "lead")], "open-followup");
    assert.equal(next.status, "committed", JSON.stringify(next));
    assert.notEqual(next.requestId, first.requestId, "each delegate_work call is its own request");
    assert.equal(next.iterationId, undefined);
    assert.equal((await f.workItems.read(next.taskIds[0], workAuthority)).parentId, undefined);
    const structural = f.events.events.filter(e => e.schema === "orchestra.work-item.transitioned.v1" &&
      ["epic", "feature"].includes(e.payload.state.kind));
    assert.deepEqual(structural, [], "no Iteration or Feature is filed");
    await f.submit(first.taskIds[0]); await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(first.taskIds[1], workAuthority)).lifecycle, "IN_PROGRESS", "the dependency starts the next Task");
  });

  await assertContractCase("ADR-207/PM-124: Task dependency order survives returning to an earlier owner", async () => {
    const f = fixture();
    const result = await f.delegate([assignment("a", "worker-a"), assignment("b", "worker-b", { dependsOn: ["a"] }),
      assignment("c", "worker-a", { dependsOn: ["b"] })]);
    assert.equal(result.status, "committed", JSON.stringify(result));
    assert.deepEqual((await f.workItems.read(result.taskIds[2], workAuthority)).links.filter(link => link.kind === "depends_on").map(link => link.targetId), [result.taskIds[1]]);
    // ADR-385: each result settles on submission, without the Agent's review; the next Task starts once it has.
    for (const id of result.taskIds) {
      assert.equal((await f.workItems.read(id, workAuthority)).lifecycle, "IN_PROGRESS", "each Task starts only after the one before it");
      await f.submit(id); await f.reconcile(f.lifecycle());
      assert.equal((await f.workItems.read(id, workAuthority)).lifecycle, "CLOSED");
    }
  });

  await assertContractCase("PM-124/125: invalid later assignments reject before hierarchy writes and corrected requests proceed", async () => {
    for (const extra of [
      { attachmentIds: ["missing-input"] },
    ]) {
      const f = fixture();
      const result = await f.delegate([assignment("first", "worker-a"), assignment("invalid", "worker-b", extra)]);
      assert.equal(result.status, "rejected");
      assert.equal(result.taskRef, "invalid");
      assert.equal(result.statusCode, 400);
      assert.equal(f.events.events.filter(e => e.schema === "orchestra.work-item.transitioned.v1").length, 0);
      assert.equal((await f.journal.pending(workAuthority)).length, 0);
      assert.equal(f.activations.length, 0);
      assert.deepEqual(await f.delegate([assignment("first", "worker-a"), assignment("invalid", "worker-b", extra)]), result);
      const corrected = await f.delegate([assignment("fixed", "worker-a")], "corrected");
      assert.equal(corrected.status, "committed");
      assert.equal(f.activations.length, 1);
    }
    const f = fixture();
    const cycle = await f.delegate([assignment("a", "worker-a", { dependsOn: ["b"] }), assignment("b", "worker-b", { dependsOn: ["a"] })]);
    assert.equal(cycle.code, "MANAGER_JIRA_DEPENDENCY_CYCLE");
    assert.equal(f.events.events.filter(e => e.schema === "orchestra.work-item.transitioned.v1").length, 0);
  });

  await assertContractCase("PM-125/NFR-REL-001: Preview verification produces evidence and a partial publication plan resumes the same Tasks", async () => {
    const f = fixture();
    const assignments = [assignment("publish", "worker-a", { action: "publishPreview", artifactPolicy: "projectOutput", kind: "release" }),
      assignment("verify", "worker-a", { action: "verifyPreview", artifactPolicy: "evidenceOnly", kind: "test", dependsOn: ["publish"] })];
    const original = f.journal.recordStep.bind(f.journal);
    let interrupted = false;
    f.journal.recordStep = async (id, step, ...args) => {
      const result = await original(id, step, ...args);
      if (!interrupted && step.startsWith("work-item:task:")) { interrupted = true; throw new Error("simulated interruption after publication Task"); }
      return result;
    };
    await assert.rejects(f.delegate(assignments), /simulated interruption/);
    const storedTask = f.events.events.filter(e => e.schema === "orchestra.work-item.transitioned.v1" && e.payload.state.id.startsWith("task:")).at(-1).payload.state;
    assert.equal(storedTask.lifecycle, "IN_PROGRESS");
    assert.equal(f.activations.length, 0);
    f.journal.recordStep = original;
    const recovered = await f.jira.reconcilePendingPlans({ ...workAuthority, authority: workAuthority });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].taskIds[0], storedTask.id);
    assert.equal(recovered[0].activations.length, 1);
    const verify = await f.workItems.read(recovered[0].taskIds[1], workAuthority);
    assert.equal(verify.lifecycle, "CLAIMED");
    assert.equal(verify.executionContract.artifactPolicy, "evidenceOnly");
    assert.equal(verify.executionContract.action, "verifyPreview");
    assert.deepEqual(await f.jira.reconcilePendingPlans({ ...workAuthority, authority: workAuthority }), []);
    const replay = await f.delegate(assignments, "delegation-1", f.service());
    assert.equal(replay.status, "committed");
    assert.equal(f.activations.length, 0, "completed hierarchy replay does not duplicate recovered delivery");
  });

  await assertContractCase("PM-125/NFR-REL-001: one broken journal entry cannot block unrelated recovery", async () => {
    const source = fixture();
    await source.delegate([assignment("work", "worker-a")]);
    const template = (await source.journal.projectCommands(workAuthority)).find(item => item.command.decision).command;
    const f = fixture();
    const invalid = structuredClone(template);
    invalid.sourceMessageId = "manager-mcp:invalid";
    invalid.decision.features[0].artifactPolicy = "invalid-policy";
    invalid.decision.features[0].action = "verifyPreview";
    const valid = { ...structuredClone(template), sourceMessageId: "manager-mcp:valid" };
    for (const [id, command] of [["broken", invalid], ["valid", valid]]) {
      await f.journal.accept({ commandId: id, sourceMessageId: command.sourceMessageId,
        commandFingerprint: digest(JSON.stringify(command)), command }, workAuthority);
    }
    const failures = [];
    const recovered = await f.jira.reconcilePendingPlans({ ...workAuthority, authority: workAuthority,
      onFailure: async failure => failures.push(failure) });
    assert.equal(failures.length, 1);
    assert.equal(failures[0].commandId, "broken");
    assert.equal(failures[0].error.orchestraReasonCode, "MANAGER_JIRA_PREVIEW_ARTIFACT_POLICY_INVALID");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].sourceMessageId, "manager-mcp:valid");
    assert.equal(recovered[0].activations.length, 1);
    assert.deepEqual((await f.journal.pending(workAuthority)).map(item => item.commandId), ["broken"]);
    assert.equal((await f.journal.load(workAuthority.tenantId, "broken")).version, 1, "failure never rewrites or discards recorded intent");
    await assert.rejects(f.jira.reconcilePendingPlans({ ...workAuthority, authority: workAuthority }), /PREVIEW_ARTIFACT_POLICY_INVALID/);

    // The review lookup is an I/O boundary: storage errors are not invalid contracts.
    const check = fixture();
    const command = structuredClone(template);
    command.decision.features.push({ ...command.decision.features[0], clientRef: "review", kind: "review", reviewTask: {
      kind: "consolidatedReview", subjectWorkItemId: "subject", subjectVersion: 1,
      authorizationRef: "human-message:review", fullArtifactRoute: "artifact:review" } });
    const input = { ...command, authority: workAuthority, attachments: new Map() };
    const read = check.workItems.read.bind(check.workItems);
    const storageFailure = new Error("SQLITE_BUSY");
    check.workItems.read = async () => { throw storageFailure; };
    await assert.rejects(check.jira.persistPlan(input), error => error === storageFailure);
    assert.equal(check.events.events.length, 0);
    check.workItems.read = read;
    await assert.rejects(check.jira.persistPlan(input), error => error.orchestraReasonCode === "MANAGER_JIRA_REVIEW_SUBJECT_INVALID" && error.taskRef === "review");
    assert.equal(check.events.events.length, 0, "invalid later reviews do not leave earlier Tasks behind");
  });

  await assertContractCase("P10PROVIDERSWITCHSTOPFIX-01/PM-124: runtime selection refusals explain an explicit fresh retry without authority repair", async () => {
    const reasons = ["TASK_RECOVERY_RUNTIME_SELECTION_CHANGED", "TASK_RECOVERY_RUNTIME_SELECTION_UNPROVEN", "TASK_RECOVERY_AUTHORITY_CHANGED"];
    const f = fixture({ workActivationFailures: reasons.map((reasonCode, index) => ({ attentionSourceId: `selection:${index}`,
      workItemId: `work:${index}`, workItemVersion: 4, agentId: "worker-a", reasonCode, failedAt: "2026-10-06T21:00:00Z" })),
      consultantResponseFailures: reasons.map((reasonCode, index) => ({ stage: "execution", workItemId: `work:${index}`, agentId: "worker-a",
        sourceMessageId: `response:${index}`, clientRef: `response:${index}`, expectedVersion: 4, reasonCode })) });
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "selection-guidance", arguments: {} });
    for (const failures of [overview.executionFailures, overview.responseFailures]) {
      for (const failure of failures.slice(0, 2)) {
        assert.match(failure.guidance, /explicit same-owner retry_work/);
        assert.match(failure.guidance, /current human-selected runtime/);
        assert.match(failure.guidance, /Human-directed work still requires later human direction/);
      }
      assert.equal(failures[2].guidance, undefined, "actual authority failures do not receive selection-only recovery advice");
    }
    assert.equal(overview.recoveryStepGuidance, undefined, "ADR-397: the recovery-step rule is a standing Agent instruction");
  });

  await assertContractCase("ADR-374/396: each failed Task in the overview carries its next recovery step; the standing rule says how to take it", async () => {
    const step = { next: "handover", profiles: ["worker-b", "worker-a"], takeoversLeft: 2 };
    const f = fixture({ workActivationFailures: [
      { attentionSourceId: "stalled:1", workItemId: "work:1", workItemVersion: 3, agentId: "worker-a.sub-000000000001", reasonCode: "TASK_EXECUTION_FAILED",
        failedAt: "2026-10-07T12:00:00Z", recovery: step },
      { attentionSourceId: "stalled:2", workItemId: "work:2", workItemVersion: 1, agentId: "worker-b.sub-000000000002", reasonCode: "TASK_EXECUTION_FAILED",
        failedAt: "2026-10-07T12:01:00Z" }] });
    const overview = await f.service().command(authority, turn, "get_project_context", { requestId: "recovery-steps", arguments: {} });
    assert.deepEqual(overview.executionFailures.map(({ workItemId, recovery }) => [workItemId, recovery]), [["work:1", step], ["work:2", undefined]]);
    assert.equal(overview.recoveryStepGuidance, undefined);
    assert.match(MANAGER_RECOVERY_STEP_GUIDANCE, /recovery\.next=human, explain the failure briefly/u);
    assert.match(MANAGER_RECOVERY_STEP_GUIDANCE, /Provider quota or Task token budget exhausted.*Ask the user to decide in Work/u);
  });

  await assertContractCase("PM-124/125: both sessions see recent successful reports and observed slots from saved state", () => {
    const team = { projectId: "project-1", ...fixture().project.team };
    const task = (id, day, extra = {}) => ({ id, key: "TASK-" + id, title: "Task " + id, level: "task", version: 3,
      state: "CLOSED", waitKind: "NONE", attention: "NORMAL", reconciliationRequired: false,
      submissions: [{ summary: "superseded" }, { id: "submission-" + id, summary: "Report " + id + "界".repeat(400),
        submittedAt: "2026-11-" + day + "T10:00:00.000Z", evidenceRefs: ["private-evidence"] }],
      latestResolution: { code: "COMPLETED", summary: "Accepted." }, ...extra });
    const items = [task("second", 18), task("active", 20, { state: "IN_PROGRESS" }), task("older", 17),
      task("cancel", 21, { state: "CANCELLED" }), task("failed", 22, { latestResolution: { code: "FAILED" } }),
      task("unsure", 23, { reconciliationRequired: true }), task("first", 19),
      task("waiting", 24, { state: "CLAIMED" }), task("retired", 25, { latestResolution: { code: "WONT_DO" } })];
    const progress = { active: { kind: "admitted", since: "2026-11-25T12:01:00Z" },
      waiting: { kind: "localModel", since: "2026-11-25T12:02:00Z" } };
    const context = { jira: { items, asOfPosition: "25", truncated: false },
      subagentTurns: { limit: 4, running: 1, queued: ["waiting"], progress } };
    for (const sessionKind of ["human", "project"]) {
      const overview = managerContextOverview({ ...context, sessionKind }, team, "What has finished?");
      assert.deepEqual(overview.recentResults.map(result => result.id), ["first", "second"]);
      assert.equal(overview.recentResults[0].reportTruncated, true);
      assert.deepEqual(overview.work.items.map(item => [item.key, item.slot]), [["TASK-active", progress.active], ["TASK-waiting", progress.waiting]]);
      assert.doesNotMatch(JSON.stringify(overview), /superseded|private-evidence|Report (?:cancel|failed|unsure|active|waiting|retired)/u);
      const tight = managerContextOverview({ ...context, sessionKind }, team, "", adjustableLimits(() => ({
        agentOverviewKib: 4, agentOverviewTitleCharacters: 1_000, replyExcerptCharacters: 2_000,
      })));
      assert.equal(tight.work.items.length, 2, "active work outranks old results");
      assert.ok(managerOverviewStateBytes(tight) <= 4096);
      assert.ok((tight.recentResults?.length ?? 0) < 2);
    }
  });

  await assertContractCase("PM-124/125: named Tasks carry only current ledger facts and bounded result excerpts", () => {
    const key = "TASK-0123ABCD", id = "task:0123abcd-1234-5234-abcd-000000000001";
    const item = { key, id, version: 9, title: "Check the guide", level: "task", workKind: "implementation", state: "CLOSED",
      assignedTo: { id: "worker-a" }, waitKind: "NONE", attention: "NORMAL", reconciliationRequired: false,
      submissions: [{ id: "old", summary: "superseded-result" }, { id: "latest", summary: "Verified the guide.",
        submittedAt: "2026-11-20T10:00:00Z", evidenceRefs: ["private-evidence"] }],
      latestResolution: { code: "COMPLETED", summary: "Accepted the correction." } };
    const waiting = { ...item, key: "TASK-FEDCBA98", id: "task:fedcba98-1234-5234-abcd-000000000002",
      state: "VERIFYING", latestResolution: null };
    const team = { projectId: "project-1", ...fixture().project.team };
    const context = { jira: { items: [item, waiting], asOfPosition: "12", truncated: false } };
    for (const sessionKind of ["project", "human"]) {
      const overview = managerContextOverview({ ...context, sessionKind }, team, `Compare (${waiting.id}) with ${key.toLowerCase()}, also ${id}.`);
      const [pending, closed] = overview.work.mentionedTasks.items;
      assert.deepEqual(overview.work.mentionedTasks.items.map(row => row.id), [waiting.id, id], "message order, deduplicated across ID and key");
      assert.equal(overview.work.active, 1);
      assert.equal(overview.work.closed, 1);
      assert.equal(pending.state, "VERIFYING");
      assert.equal(pending.latestResolution, undefined, "a submitted result has not necessarily settled");
      assert.deepEqual([closed.key, closed.state, closed.owner, closed.version], [key, "CLOSED", "worker-a", 9]);
      assert.deepEqual(closed.latestSubmission, { id: "latest", submittedAt: "2026-11-20T10:00:00Z", summary: "Verified the guide.", summaryTruncated: false });
      assert.deepEqual(closed.latestResolution, { code: "COMPLETED", summary: "Accepted the correction.", summaryTruncated: false });
      assert.doesNotMatch(JSON.stringify(overview), /superseded-result|private-evidence/u);
    }
    for (const query of ["Check the guide", `prefix-${key}`, `${key}9`, id.slice(0, -1)]) {
      assert.equal(managerContextOverview(context, team, query).work.mentionedTasks, undefined);
    }
    assert.equal(managerContextOverview(context, team, id, DEFAULT_ADJUSTABLE_LIMITS, "").work.mentionedTasks, undefined,
      "the memory query for an older conversation is independent of explicit references in this turn");
    const ambiguous = { jira: { ...context.jira, items: [item, { ...waiting, key }] } };
    assert.equal(managerContextOverview(ambiguous, team, key).work.mentionedTasks, undefined);
    assert.deepEqual(managerContextOverview(ambiguous, team, id).work.mentionedTasks.items.map(row => row.id), [id]);
    const compact = { jira: { ...context.jira, items: [{ ...item, key: id, submissions: undefined, latestResolution: undefined },
      { ...waiting, key: undefined }] } };
    const single = managerContextOverview(compact, team, id).work.mentionedTasks.items;
    assert.equal(single.length, 1, "a Task whose key is also its ID remains unambiguous");
    assert.equal(single[0].latestSubmission, undefined);
    assert.equal(single[0].latestResolution, undefined);
    const limits = adjustableLimits(() => ({ agentOverviewKib: 4, agentOverviewOpenTasks: 4, replyExcerptCharacters: 240 }));
    const crowded = Array.from({ length: 8 }, (_, index) => ({ ...item, id: `task:long-${index}`, key: `TASK-${index}`,
      latestResolution: { code: "COMPLETED", summary: "界".repeat(400) } }));
    const small = managerContextOverview({ jira: { ...context.jira, items: crowded } }, team, crowded.map(row => row.id).join(" "), limits);
    assert.ok(managerOverviewStateBytes(small) <= 4096);
    const shown = small.work.mentionedTasks;
    assert.ok(shown.items.length > 0 && shown.items.length < 4, "the UTF-8 budget can trim beyond the item limit");
    assert.equal(shown.items.length + shown.omitted, crowded.length);
    assert.equal(shown.items[0].latestResolution.summary.length, 240);
    assert.equal(shown.items[0].latestResolution.summaryTruncated, true);
  });
  await assertContractCase("PM-124/MEM-101: growing history stays out of Manager overview and remains reachable on demand", async () => {
    const items = Array.from({ length: 2500 }, (_, i) => ({ id: `work:${String(i).padStart(4, "0")}`, key: `TASK-${i}`,
      version: 1, title: `Export ${i}`, description: `private-history-${i} ${"old evidence ".repeat(400)}`,
      state: i < 12 ? "IN_PROGRESS" : "CLOSED", level: "task", workKind: "implementation", parentId: null,
      waitKind: i === 0 ? "QUESTION" : "NONE", attention: "NORMAL", reconciliationRequired: false,
      assignedTo: { kind: "agent", id: "worker-a" }, submissions: [{ summary: "large historical report".repeat(500) }] }));
    const requirement = { id: "requirements:1", versions: [{ content: "日本語😀\\\"\n".repeat(9000) }] };
    const requirements = [requirement, ...Array.from({ length: 24 }, (_, i) => ({ id: `older:${i}`, versions: [{ content: `Older requirement ${i}` }] }))];
    const f = fixture({ jira: { asOfPosition: "100", truncated: false, items }, requirementSets: requirements,
      recoveryFailures: Array.from({ length: 100 }, (_, i) => ({ commandId: `command:${i}`, reasonCode: "MANAGER_JIRA_ATTACHMENT_MISSING" })),
      workActivationFailures: Array.from({ length: 20 }, (_, i) => ({ attentionSourceId: `failure:${i}`, workItemId: `work:${i}`,
        workItemVersion: 1, agentId: "worker-a", reasonCode: "PERSISTENT_WORKING_SET_CHECKPOINT_FAILED", failedAt: "2026-09-16T16:10:00Z" })),
      materialUpdates: [{ body: "unrequested-update".repeat(10000) }] });
    const api = f.service();
    const read = (command, args = {}) => api.command(authority, turn, command, { requestId: "read-only", arguments: args });
    const overview = await read("get_project_context");
    assert.ok(Buffer.byteLength(JSON.stringify(overview)) <= OVERVIEW_BYTES);
    assert.equal(overview.recoveryFailures.length, 6);
    assert.equal(overview.omittedRecoveryFailures, 94);
    assert.equal(overview.executionFailures.length, 6);
    assert.equal(overview.omittedExecutionFailures, 14);
    assert.equal(overview.executionFailures.at(-1).reasonCode, "PERSISTENT_WORKING_SET_CHECKPOINT_FAILED");
    assert.equal(overview.work.total, 2500);
    assert.equal(overview.work.closed, 2488);
    assert.equal(overview.work.omittedActive, 6);
    assert.equal(overview.work.needsAttention, 1);
    assert.doesNotMatch(JSON.stringify(overview), /private-history|large historical|unrequested-update|日本語/);
    const initial = await read("list_work", { limit: 5 });
    const next = await read("list_work", { limit: 5, cursor: initial.nextCursor });
    assert.equal(new Set([...initial.items, ...next.items].map(item => item.id)).size, 10);
    assert.ok(Buffer.byteLength(JSON.stringify(next)) <= MANAGER_DETAIL_BYTES);
    const history = await read("list_work", { scope: "closed", query: "Export 2499" });
    assert.equal(history.items[0].id, "work:2499");
    await assert.rejects(read("list_work", { scope: "closed", cursor: initial.nextCursor }), /MANAGER_CONTEXT_CHANGED_RESTART_READ/);
    items[0].version++;
    await assert.rejects(read("list_work", { cursor: initial.nextCursor }), /MANAGER_CONTEXT_CHANGED_RESTART_READ/);
    assert.equal((await read("list_work", { scope: "attention" })).items.length, 1);
    const index = await read("read_project_context", { section: "requirements" });
    assert.equal(index.format, "index");
    assert.equal(index.items[0].recordId, requirement.id);
    assert.doesNotMatch(JSON.stringify(index), /日本語/);
    const secondIndex = await read("read_project_context", { section: "requirements", cursor: index.nextCursor });
    assert.equal(new Set([...index.items, ...secondIndex.items].map(item => item.recordId)).size, 20);
    const thirdIndex = await read("read_project_context", { section: "requirements", cursor: secondIndex.nextCursor });
    assert.equal(thirdIndex.items.length, 5);
    assert.equal(thirdIndex.nextCursor, null);
    const older = await read("read_project_context", { section: "requirements", recordId: thirdIndex.items.at(-1).recordId });
    assert.deepEqual(older.data, requirements.at(-1));
    const updateIndex = await read("read_project_context", { section: "updates" });
    const update = await read("read_project_context", { section: "updates", recordId: updateIndex.items[0].recordId });
    assert.equal(update.format, "json-fragment", "An unnumbered update remains retrievable by content address");
    let cursor, content = "", pages = 0;
    do {
      const page = await read("read_project_context", { section: "requirements", recordId: requirement.id, ...(cursor ? { cursor } : {}) });
      assert.equal(page.format, "json-fragment");
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= MANAGER_DETAIL_BYTES);
      content += page.text; cursor = page.nextCursor; pages++;
    } while (cursor);
    assert.ok(pages > 1);
    assert.deepEqual(JSON.parse(content), requirement);
    assert.equal((await read("read_project_context", { section: "team" })).data.manager.id, "lead");
    await assert.rejects(read("read_project_context", { section: "__proto__" }), /MANAGER_CONTEXT_SECTION_INVALID/);
    await assert.rejects(read("read_project_context", { section: "requirements", recordId: "other-project-record" }), /MANAGER_CONTEXT_RECORD_NOT_FOUND/);
    const capped = await read("list_work", { scope: "all", limit: 1000 });
    assert.equal(capped.items.length, 20);
    assert.equal(capped.total, 2500);
    assert.deepEqual(capped.warnings, [{ code: "MANAGER_READ_LIMIT_CLAMPED", counters: { requestedLimit: 1000, effectiveLimit: 20 } }]);
    const following = await read("list_work", { scope: "all", limit: 1000, cursor: capped.nextCursor });
    assert.equal(following.offset, 20);
    assert.equal(new Set([...capped.items, ...following.items].map(item => item.id)).size, 40,
      "a capped positive read retains every item through the existing snapshot-bound cursor");
    assert.ok(Buffer.byteLength(JSON.stringify(following)) <= MANAGER_DETAIL_BYTES);
    assert.deepEqual(f.readWarnings, Array.from({ length: 2 }, () => ({
      code: "MANAGER_READ_LIMIT_CLAMPED", counters: { requestedLimit: 1000, effectiveLimit: 20 },
      severity: "warning", outcome: "succeeded", stage: "orchestra.list_work:limit", projectId: authority.projectId,
      correlationId: authority.correlationId, attemptId: authority.attemptId,
    })), "operational warnings contain counts and authenticated identifiers, never work content");
    for (const limit of [0, -1, "20", Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(read("list_work", { limit }), /MANAGER_CONTEXT_LIMIT_INVALID/);
    }
    for (const limit of [1.5, NaN, Infinity]) {
      assert.throws(() => managerWorkPage({ jira: { items } }, authority.projectId, { limit }, digest), /MANAGER_CONTEXT_LIMIT_INVALID/);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(managerWorkPage({ jira: { asOfPosition: "100", truncated: false, items } }, authority.projectId,
      { scope: "all", limit: 1000 }, digest, undefined, () => { throw new Error("diagnostic sink offline"); }))), capped,
      "an unavailable diagnostic sink cannot fail a valid bounded read");
    await assert.rejects(read("list_work", { cursor: "bad" }), /MANAGER_CONTEXT_CURSOR_INVALID/);
    assert.deepEqual(await f.journal.projectCommands({ tenantId: authority.tenantId, projectId: authority.projectId }), [], "Reads do not create commands or run lifecycle actions");
    assert.equal(f.activations.length, 0);
    const delegated = await f.delegate([assignment("new", "worker-a")]);
    const summary = await read("get_work", { workItemId: delegated.taskIds[0] });
    assert.equal(summary.contract, undefined);
    const details = await read("get_work", { workItemId: delegated.taskIds[0], section: "contract" });
    assert.equal(details.data.action, "work");
    await assert.rejects(read("get_work", { workItemId: "other-project-task" }), /MANAGER_TOOL_WORK_ITEM_NOT_FOUND/);
  });
  await assertContractCase("ADR-202/FR-GIT-001: native source work retains the exact repository fence and publication requires explicit intent", async () => {
    const repository = { repositoryId: "repo:native", repositoryGeneration: 3, headCommit: "a".repeat(40), integrationRef: "refs/heads/main", candidates: [] };
    const f = fixture({ projectRepository: repository });
    const result = await f.delegate([assignment("edit", "worker-a"), assignment("publish", "worker-b", { publishToProject: true, dependsOn: ["edit"] })]);
    const edit = (await f.workItems.read(result.taskIds[0], workAuthority)).executionContract.git;
    const publish = (await f.workItems.read(result.taskIds[1], workAuthority)).executionContract.git;
    const { sharedCheckout: editCheckout, ...editFence } = edit;
    assert.deepEqual(editFence, { repositoryId: repository.repositoryId, repositoryGeneration: 3, baseCommit: repository.headCommit, operation: "work" });
    assert.equal(publish.sharedCheckout, editCheckout, "ADR-290: the request's Tasks share one checkout");
    assert.equal(publish.targetRef, repository.integrationRef);
    assert.equal(publish.expectedTargetCommit, repository.headCommit);
    const outputs = await f.delegate([
      assignment("deliver", "worker-a", { artifactPolicy: "projectOutput" }),
      assignment("preview", "worker-a", { action: "publishPreview", artifactPolicy: "projectOutput", kind: "release" }),
      assignment("inspect", "worker-b", { action: "verifyPreview", artifactPolicy: "evidenceOnly" }),
      assignment("discuss", "worker-b", { artifactPolicy: "evidenceOnly" }),
    ], "output-handoff");
    for (const id of outputs.taskIds.slice(0, 2)) {
      const { sharedCheckout, ...fence } = (await f.workItems.read(id, workAuthority)).executionContract.git;
      assert.deepEqual(fence, editFence, "delivery and publication retain repository custody without granting merge or push");
      assert.notEqual(sharedCheckout, editCheckout, "another request has its own checkout");
    }
    assert.equal((await f.workItems.read(outputs.taskIds[2], workAuthority)).executionContract.git, undefined);
    const evidenceTask = (await f.workItems.read(outputs.taskIds[3], workAuthority)).executionContract;
    // ADR-283: findings-only work reads the bound repository in place instead of a separate checkout.
    assert.equal(evidenceTask.git, undefined, "evidenceOnly work needs no Git contract or checkout");
    assert.equal(evidenceTask.artifactPolicy, "evidenceOnly", "repository context does not rewrite the result policy");
    const invalid = await f.delegate([assignment("missing", "not-rostered")], "bad-input");
    assert.equal(invalid.code, "MANAGER_JIRA_ACTION_AGENT_NOT_ROSTERED");
    assert.equal(invalid.status, "rejected");
  });
  await assertContractCase("ADR-202/PM-125: native delegation, owner completion, dependency dispatch and parent closure require no Manager turn", async () => {
    const f = fixture({}, undefined, undefined, true);
    const result = await f.delegate([assignment("build", "lead"), assignment("publish", "lead", { dependsOn: ["build"] })]);
    assert.equal(result.taskIds.length, 2);
    const [build, publish] = result.taskIds;
    assert.equal(f.activations.length, 1);
    assert.equal((await f.workItems.read(publish, workAuthority)).lifecycle, "CLAIMED");
    await f.submit(build);
    const settled = await f.reconcile(f.lifecycle());
    assert.ok(settled.has(build));
    assert.equal((await f.workItems.read(build, workAuthority)).resolutions.at(-1).policyDecisionId, "orchestra-owner-submission-v1");
    assert.equal((await f.workItems.read(publish, workAuthority)).lifecycle, "IN_PROGRESS");
    assert.equal(f.activations.length, 2);
    assert.equal(subagentProfileId(f.activations[1].activation.dispatch.targetAgentId), "lead");
    await f.submit(publish);
    await f.reconcile(f.lifecycle());
    assert.ok((await f.allWork()).every(item => item.lifecycle === "CLOSED"));
    const count = f.events.events.length;
    await f.reconcile(f.lifecycle());
    assert.equal(f.events.events.length, count);
    assert.deepEqual(f.failures, []);
  });

  await assertContractCase("ADR-202/PM-125: owner report citations settle native work without duplicate evidence lists", async () => {
    const f = fixture({}, undefined, undefined, true);
    const result = await f.delegate([assignment("build", "lead"), assignment("next", "lead", { dependsOn: ["build"] })]);
    const report = {
      criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:browser", evidenceRefs: ["evidence:step-5"] }],
      evidence: [{ requirementIndex: 0, refs: ["evidence:responsive", "check:browser"] }],
    };
    await f.submit(result.taskIds[0], { selfCheckReport: report });
    await f.reconcile(f.lifecycle());
    const completed = await f.workItems.read(result.taskIds[0], workAuthority);
    assert.equal(completed.lifecycle, "CLOSED");
    assert.equal(completed.resolutions.at(-1).policyDecisionId, "orchestra-owner-submission-v1");
    assert.deepEqual(completed.resolutions.at(-1).evidenceIds,
      ["evidence:build", "evidence:step-5", "evidence:responsive", "check:browser"]);
    assert.deepEqual(completed.submissions.at(-1).evidenceRefs, ["evidence:build"]);
    assert.deepEqual(completed.submissions.at(-1).selfCheckReport, report);
    assert.equal((await f.workItems.read(result.taskIds[1], workAuthority)).lifecycle, "IN_PROGRESS");
    await f.submit(result.taskIds[1]);
    await f.reconcile(f.lifecycle());
    assert.ok((await f.allWork()).every(item => item.lifecycle === "CLOSED"));
    assert.deepEqual(f.failures, []);
  });

  await assertContractCase("ADR-202: retry after service restart returns the committed command receipt, without recreating or dispatching work", async () => {
    const f = fixture();
    const assignments = [assignment("build", "worker-a")];
    const first = await f.delegate(assignments);
    await f.submit(first.taskIds[0]);
    await f.reconcile(f.lifecycle());
    const count = f.events.events.length;
    assert.deepEqual(await f.delegate(assignments, "delegation-1", f.service()), first);
    assert.deepEqual(await f.service().command({ ...authority, attemptId: "attempt-2" }, { ...turn, sourceMessageId: "message-2", inputAttachments: [] },
      "delegate_work", { requestId: "delegation-1", arguments: { assignments, objective: "Build and publish the Counter app", title: "Counter" } }), first);
    assert.equal(f.events.events.length, count);
    assert.equal(f.activations.length, 1);
    await assert.rejects(f.delegate([assignment("different", "worker-a")], "delegation-1", f.service()), /CONFLICT|DIFFERENT|MISMATCH/i);
    await assert.rejects(f.service().command({ ...authority, validate: async () => { throw new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED"); } }, turn,
      "delegate_work", { requestId: "delegation-1", arguments: { title: "Counter", objective: "Build and publish the Counter app", assignments } }), /AUTHORITY_CHANGED/);
  });

  await assertContractCase("ADR-202: a lost completion reply preserves the hierarchy and permits reconciliation", async () => {
    const f = fixture();
    const original = f.journal.complete.bind(f.journal);
    let interrupted = false;
    f.journal.complete = async (id, ...args) => {
      if (id.startsWith("manager-mcp:") && !interrupted) { interrupted = true; throw new Error("connection lost after work committed"); }
      return original(id, ...args);
    };
    const assignments = [assignment("build", "worker-a")];
    await assert.rejects(f.delegate(assignments), /connection lost/);
    const result = await f.delegate(assignments, "delegation-1", f.service());
    assert.equal(result.status, "committed");
    assert.equal(f.activations.length, 1);
    assert.equal((await f.allWork()).filter(item => item.kind === "implementation").length, 1);
  });

  await assertContractCase("ADR-202: review policy and an explicitly failed owner check keep only affected work awaiting a decision", async () => {
    const f = fixture({}, undefined, undefined, true);
    const result = await f.delegate([assignment("reviewed", "lead", { completion: "managerReview" }), assignment("ordinary", "lead")]);
    await f.submit(result.taskIds[0]);
    await f.submit(result.taskIds[1], { selfCheckReport: {
      criteria: [{ criterionIndex: 0, passed: false, checkRef: "check:build", evidenceRefs: ["evidence:build"] }],
      evidence: [{ requirementIndex: 0, refs: ["evidence:build"] }],
    } });
    await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(result.taskIds[0], workAuthority)).lifecycle, "VERIFYING");
    assert.equal((await f.workItems.read(result.taskIds[1], workAuthority)).lifecycle, "IN_PROGRESS");
    assert.equal(f.failures.length, 0, "an incomplete observation is not a Manager recovery failure");
    await f.submit(result.taskIds[1]);
    await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(result.taskIds[1], workAuthority)).lifecycle, "CLOSED");
    assert.equal((await f.workItems.read(result.taskIds[0], workAuthority)).lifecycle, "VERIFYING", "reviewed work still awaits its decision");
    const g = fixture({}, undefined, undefined, true);
    const subject = await g.delegate([assignment("subject", "lead")]);
    await g.submit(subject.taskIds[0]);
    const activeReview = { id: "separately-authored-review", projectId: authority.projectId, kind: "review", lifecycle: "IN_PROGRESS",
      executionContract: { reviewTask: { kind: "consolidatedReview", subjectWorkItemId: subject.taskIds[0] } } };
    await g.reconcile(g.lifecycle({ projectWork: async () => [...await g.allWork(), activeReview] }));
    assert.equal((await g.workItems.read(subject.taskIds[0], workAuthority)).lifecycle, "VERIFYING",
      "routine settlement cannot change the version bound by an active independently authored review");
    assert.equal(g.failures.length, 0);
  });

  await assertContractCase("ADR-202: stopped projects do not settle work; restart repairs only dispatch proven never started", async () => {
    const f = fixture({}, undefined, undefined, true);
    const result = await f.delegate([assignment("build", "lead")]);
    await f.reconcile(f.lifecycle({ activationState: async () => "notStarted" }));
    assert.equal(f.activations.length, 2);
    assert.equal(f.activations[0].activation.dispatch.workItemId, f.activations[1].activation.dispatch.workItemId);
    await f.submit(result.taskIds[0]);
    await f.reconcile(f.lifecycle({ validate: async () => { throw new Error("PROJECT_INACTIVE"); } }));
    assert.equal((await f.workItems.read(result.taskIds[0], workAuthority)).lifecycle, "VERIFYING");
    await f.reconcile(f.lifecycle());
    assert.equal((await f.workItems.read(result.taskIds[0], workAuthority)).lifecycle, "CLOSED");
  });

  await assertContractCase("P10QUEUES-01/ADR-382/PM-124: review findings sent while the subagent's turn runs wait in its inbox and apply when it ends", async () => {
    const queued = [];
    let turnRunning = true;
    const repository = { repositoryId: "queued-review-repository", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" };
    const f = fixture({ projectRepository: repository }, async () => { if (turnRunning) throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING"); }, undefined, false, {}, {},
      undefined, undefined, undefined, undefined, (_project, decision) => queued.push(decision));
    const id = (await f.delegate([assignment("queued-review", "worker-a", { completion: "managerReview", paths: ["app/src/list.ts"] })])).taskIds[0];
    await f.submit(id);
    const submitted = await f.workItems.read(id, workAuthority);
    const repairPaths = ["app/src/list.ts", "package.json", "package-lock.json"];
    const request = { requestId: "queued-review", arguments: { workItemId: id, expectedVersion: submitted.version,
      findings: ["Handle the empty list."], paths: repairPaths } };
    const result = await f.service().command(authority, turn, "request_changes", request);
    assert.equal(result.status, "queued", "the Agent's call returns at once instead of a refusal it must repeat");
    assert.equal(f.actionCalls.length, 0, "nothing applies while the subagent's turn runs");
    assert.deepEqual(await f.workItems.read(id, workAuthority), submitted);
    assert.equal(queued.length, 1);
    assert.deepEqual([queued[0].command, queued[0].workItemId, queued[0].agentId, queued[0].generation, queued[0].submissionId],
      ["request_changes", id, submitted.assignments.at(-1).owner.id, submitted.assignmentGeneration, submitted.submissions.at(-1).id]);
    assert.deepEqual(queued[0].arguments.paths, repairPaths, "the complete proposed repair scope is kept with the queued findings");
    assert.deepEqual(await f.service().command(authority, turn, "request_changes", request), result, "a replay returns the same receipt");
    assert.equal(queued.length, 1, "and queues nothing more");
    assert.deepEqual(queuedAgentDecisions(authority.projectId, await f.journal.completed({ tenantId: authority.tenantId, projectId: authority.projectId })),
      queued, "the command journal keeps the decision for a restart");
    assert.equal(await f.controller.applyQueuedDecision(authority, turn, queued[0]), "busy", "another turn of the subagent makes it wait again");
    assert.equal(f.actionCalls.length, 0);
    // ADR-380: bookkeeping since the decision does not stop it; it applies at the Task's current version.
    await f.workItems.update({ workItemId: id, expectedVersion: submitted.version, idempotencyKey: "queued:priority",
      idempotencyFingerprint: "queued:priority:v1", input: { priority: "P0" } }, workAuthority);
    turnRunning = false;
    assert.equal(await f.controller.applyQueuedDecision(authority, turn, queued[0]), "applied");
    const repaired = await f.workItems.read(id, workAuthority);
    assert.equal(repaired.lifecycle, "IN_PROGRESS");
    assert.equal(repaired.assignmentGeneration, submitted.assignmentGeneration + 1);
    assert.deepEqual(repaired.assignments.at(-1).owner, submitted.assignments.at(-1).owner, "the same subagent continues with the findings");
    assert.equal(repaired.executionContract.acceptanceCriteria[0], `${AGENT_REVIEW_FINDING_PREFIX}Handle the empty list.`);
    assert.deepEqual(repaired.executionContract.git, { ...submitted.executionContract.git, ownedPaths: repairPaths },
      "queued application grants the corrected scope in the same assignment as its findings");
    await assert.rejects(f.controller.applyQueuedDecision(authority, turn, queued[0]),
      error => error.orchestraReasonCode === "MANAGER_TOOL_QUEUED_DECISION_SUPERSEDED", "an applied decision never applies twice");
  });

  await assertContractCase("P10QUEUES-01/ADR-382/PM-124: a retry waits for the running turn; a submission that ends the turn first supersedes it", async () => {
    const queued = [];
    let turnRunning = true;
    const f = fixture({}, async () => { if (turnRunning) throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING"); }, undefined, false, {}, {},
      undefined, undefined, undefined, undefined, (_project, decision) => queued.push(decision));
    const [failedId, submittedId] = (await f.delegate([assignment("retry-after-failure", "worker-a"), assignment("retry-overtaken", "worker-b")])).taskIds;
    for (const [id, requestId] of [[failedId, "queued-retry"], [submittedId, "overtaken-retry"]]) {
      const before = await f.workItems.read(id, workAuthority);
      const retried = await f.service().command(authority, turn, "retry_work", { requestId, arguments: { workItemId: id, expectedVersion: before.version, reason: "Try again" } });
      assert.equal(retried.status, "queued");
    }
    assert.equal(f.actionCalls.length, 0);
    const failedBefore = await f.workItems.read(failedId, workAuthority);
    await f.submit(submittedId);
    turnRunning = false;
    // The turn ended without a result: the retry applies, and the same subagent starts again.
    assert.equal(await f.controller.applyQueuedDecision(authority, turn, queued[0]), "applied");
    const retried = await f.workItems.read(failedId, workAuthority);
    assert.equal(retried.assignmentGeneration, failedBefore.assignmentGeneration + 1);
    assert.deepEqual(retried.assignments.at(-1).owner, failedBefore.assignments.at(-1).owner);
    // The other subagent submitted a result before its turn ended: the retry is not applied and the Agent hears why.
    await assert.rejects(f.controller.applyQueuedDecision(authority, turn, queued[1]),
      error => error.orchestraReasonCode === "MANAGER_TOOL_QUEUED_DECISION_SUPERSEDED" && /moved on/u.test(error.orchestraInstruction));
    assert.equal((await f.workItems.read(submittedId, workAuthority)).lifecycle, "VERIFYING", "its result waits for review untouched");
    // Without an inbox the refusal stays as before.
    const plain = fixture({}, "TASK_RETRY_ATTEMPT_STILL_RUNNING");
    const plainId = (await plain.delegate([assignment("no-inbox", "worker-a")])).taskIds[0];
    const plainState = await plain.workItems.read(plainId, workAuthority);
    const refused = await plain.service().command(authority, turn, "retry_work", { requestId: "no-inbox", arguments: {
      workItemId: plainId, expectedVersion: plainState.version, reason: "Try again" } });
    assert.equal(refused.code, "TASK_RETRY_ATTEMPT_STILL_RUNNING");
  });
}
