// Verifies project-room messages, activity grouping, and durable stream projection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseCockpitProjection } from "../../../../../schemas/wire/index.mjs";
import {
  latestProjectChannels,
  projectAgentLiveStreams,
  projectCurrentTaskActivities,
  projectAgentWorkNarratives,
  projectManagerRoomContext,
  projectCreativeSubjects,
  projectRoomChannelId,
  projectRuntimeStreams,
  projectSubmissionMessageCoordinates,
  projectTaskOwnerReports,
  projectTaskUpdate,
  projectTeamActivity,
  projectTeamConversations,
  projectGitChangeMessages,
} from "../../../../dist/composition/sidecar/project-room.js";
import { applicableCreativeRequirements } from "../../../../dist/domain/creative-requirements.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { projectGitChanges, projectGitChangeProjection, requestGitCandidates, taskUndoImpact } from "../../../../dist/composition/sidecar/project-git-changes.js";
import { validateGitChangeReferences } from "../../../../../schemas/wire/records.mjs";
import { agentActivityProjection } from "../../../../dist/composition/sidecar/project-registry-projection.js";
import { boundCockpitProjection, cockpitProjectionBytes, lazyCockpitWork } from "../../../../dist/composition/sidecar/cockpit-lazy-load.js";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("UI-131/151/157: main-chat recovery steps are bounded service observations and never committed agent messages", () => {
    const agents = new Map([["agent", "C1"]]);

    const observation = (step, ordinal) => ({ agentId: "agent", workItemId: "task", step, observedAt: `2026-09-11T12:00:0${ordinal}.000Z` });
    const options = { projectId: "project", agents, taskTitles: new Map([["task", "Current Task"]]),
      recovery: [observation("checking", 0), observation("reconnecting", 1)] };
    const working = projectTeamActivity([], options);
    assert.deepEqual(working.entries.map(entry => entry.status), ["succeeded", "working"]);
    assert.ok(working.entries.every(entry => entry.kind === "recovery"));
    const blocked = projectTeamActivity([], { ...options, recovery: [...options.recovery, observation("blocked", 2)] });
    assert.deepEqual(blocked.entries.map(entry => entry.status), ["succeeded", "failed", "failed"]);
    assert.equal(blocked.entries.at(-1).label, "Recovery needs attention");
    const resumed = projectTeamActivity([], { ...options, recovery: [...options.recovery, observation("reconnected", 2)] });
    assert.ok(resumed.entries.every(entry => entry.status === "succeeded"));
    assert.equal(projectTeamActivity([], { ...options, agents: new Map() }).entries.length, 0);
    assert.equal(projectTeamActivity([], { ...options, recovery: [] }).entries.length, 0, "Jira IN_PROGRESS or prose alone supplies no recovery step");
  });
  await assertContractCase("UI-159/160/UI-131: Git cards join exact typed messages and only exact publication receipts change status", () => {

    const sha = (letter) => letter.repeat(40);
    const summary = { projectId: "project", repositoryId: "repo", repositoryGeneration: 1, integrationRef: "refs/heads/integration" };
    const candidate = { candidateId: "candidate:work", projectId: "project", repositoryId: "repo", repositoryGeneration: 1,
      workItemId: "task", agentId: "agent", attemptId: "attempt", fence: 1, baseCommit: sha("a"), commitSha: sha("b"),
      treeSha: sha("d"), branch: "orchestra/attempt/task-readable", changedPaths: ["source.txt"], sealedAt: "2026-09-10T00:00:00.000Z",
      git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: sha("a"), operation: "work" } };

    // Wraps a typed payload in the event metadata consumed by Git projection.
    function event(schema, type, id, sequence, payload, selected = candidate) {
      return { id: `${type}:${id}:${sequence}`, schema, tenantId: "tenant", projectFeed: { projectId: "project", position: String(sequence) },
        aggregate: { type, id, sequence }, actor: { kind: "agent", id: selected.agentId, agentAttemptId: selected.attemptId },
        occurredAt: "2026-09-10T00:00:01.000Z", recordedAt: "2026-09-10T00:00:02.000Z", payload };
    }
    const binding = event("orchestra.projectWorkspace.bound.v1", "project_workspace", "project", 1, { summary });

    const sealed = (selected) => event("orchestra.projectGit.candidateSealed.v1", "project_git_candidate", selected.candidateId, 1, { candidate: selected }, selected);
    const submission = { messageId: "submission:work", authorKind: "agent", authorId: "agent", committedAt: "2026-09-10T00:00:03.000Z",
      body: "The candidate is integrated and the task is closed.", consultantUpdate: { kind: "submission", workItemId: "task",
        artifactRefs: ["artifact:git-candidate:candidate:work", "artifact:git-candidate:candidate:work"] } };
    const options = { tenantId: "tenant", projectId: "project", messages: [submission] };
    const events = [binding, sealed(candidate)];
    const others = ["peer", "dependent", "unrelated"].map(id => ({ id, level: "task", title: id,
      dependencyWorkItemIds: id === "dependent" ? ["task"] : [] }));
    assert.deepEqual(taskUndoImpact([...events, sealed({ ...candidate, candidateId: "other", workItemId: "peer" })],
      "project", "tenant", others, "task", new Set(["source.txt"])).map(row => row.workItemId), ["peer", "dependent"]);
    const submitted = projectGitChanges(events, options);
    const bounded = projectGitChangeProjection(events, { ...options, messages: Array.from({ length: 513 },
      (_, index) => ({ ...submission, messageId: `message:${index}` })) });
    assert.equal(bounded.gitChanges.length, 512); assert.equal(bounded.gitChangesTruncated, true);
    assert.equal(bounded.gitChanges[0].sourceMessageId, "message:1");
    assert.equal(projectGitChangeProjection(events, options).gitChangesTruncated, false);
    assert.equal(submitted.length, 1); assert.equal(submitted[0].sourceMessageId, submission.messageId);
    assert.equal(submitted[0].status, "candidateSubmitted"); assert.equal(submitted[0].statusRecordedAt, candidate.sealedAt);
    assert.equal(submitted[0].sealedAt, candidate.sealedAt); assert.equal(submitted[0].branch, candidate.branch);
    assert.equal(submitted[0].integrationRef, undefined);
    const unchanged = { ...candidate, changedPaths: [], commitSha: candidate.baseCommit };
    assert.deepEqual(projectGitChanges([binding, sealed(unchanged)], options), [], "historical Output-only reports do not display empty Changes cards");
    assert.equal(projectGitChanges([binding, sealed({ ...candidate, changedPaths: undefined })], options).length, 1,
      "unknown file changes remain available for inspection");
    assert.equal(projectGitChanges([binding, sealed({ ...unchanged, git: { ...unchanged.git,
      targetRef: "refs/heads/main", expectedTargetCommit: sha("a") } })], options).length, 1,
      "explicit native merge outcomes stay visible even without file differences");
    assert.equal(projectGitChanges([binding, sealed({ ...unchanged, git: { ...unchanged.git, operation: "integration" } })], options).length, 1);
    assert.deepEqual(projectGitChanges(events, { ...options, messages: [] }), [], "sealing alone is not a submitted card");
    assert.deepEqual(projectGitChanges(events, { ...options, tenantId: "foreign" }), []);
    assert.deepEqual(projectGitChanges(events, { ...options, projectId: "foreign" }), []);
    for (const change of [{ authorKind: "human" }, { authorId: "other" }, { tombstone: { deletedAt: candidate.sealedAt } },
      { committedAt: "2026-09-09T00:00:00.000Z" },
      { consultantUpdate: undefined }, { consultantUpdate: { ...submission.consultantUpdate, kind: "progress" } },
      { consultantUpdate: { ...submission.consultantUpdate, workItemId: "other" } },
      { consultantUpdate: { ...submission.consultantUpdate, artifactRefs: ["artifact:git-candidate:unknown"] } }]) {
      assert.deepEqual(projectGitChanges(events, { ...options, messages: [{ ...submission, ...change }] }), []);
    }
    for (const change of [{ repositoryId: "other" }, { repositoryGeneration: 2 }, { projectId: "other" }]) {
      assert.deepEqual(projectGitChanges([binding, sealed({ ...candidate, ...change })], options), []);
    }
    const integration = { ...candidate, candidateId: "candidate:integration", workItemId: "integration", agentId: "lead", attemptId: "integration-attempt",
      commitSha: sha("c"), git: { ...candidate.git, operation: "work", targetRef: summary.integrationRef, expectedTargetCommit: sha("a"),
        sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }] } };

    const publication = (selected, status) => {
      const request = { projectId: "project", candidateId: selected.candidateId, targetRef: summary.integrationRef, expectedTargetCommit: sha("a") };
      return [sealed(selected), event("orchestra.projectGit.publication.v1", "project_git_publication", selected.candidateId, 1,
        { phase: "intent", candidate: selected, request }, selected),
      event("orchestra.projectGit.publication.v1", "project_git_publication", selected.candidateId, 2, { phase: "completed", receipt: {
        ...request, status, ...(status === "conflict" ? { actualTargetCommit: sha("e") } : { previousCommit: sha("a"), commitSha: selected.commitSha }) } }, selected)];
    };
    const untouched = { ...unchanged, git: { ...unchanged.git, targetRef: summary.integrationRef, expectedTargetCommit: sha("a") } };
    const output = { ...submission.consultantUpdate, artifactRefs: [...submission.consultantUpdate.artifactRefs,
      `artifact:project-output-revision:${"d".repeat(64)}`] };
    const outputCards = (selected = untouched, extra = [], update = output) => projectGitChanges([binding, sealed(selected), ...extra],
      { ...options, messages: [{ ...submission, consultantUpdate: update }] });
    assert.deepEqual(outputCards(), [], "an unchanged Output submission has no pending Git delivery");
    for (const selected of [
      { ...untouched, changedPaths: undefined }, { ...untouched, changedPaths: ["changed.md"] },
      { ...untouched, commitSha: sha("b") }, { ...untouched, git: { ...untouched.git, expectedTargetCommit: sha("c") } },
      { ...untouched, git: { ...untouched.git, operation: "integration" } },
      { ...untouched, git: { ...untouched.git, sourceCandidates: integration.git.sourceCandidates } },
    ]) assert.equal(outputCards(selected).length, 1, "only confirmed unchanged ordinary work can hide a target-bound card");
    assert.equal(outputCards(untouched, [], { ...output, repositoryDelivery: "committed" }).length, 1);
    assert.equal(outputCards(untouched, [], { ...output, repositoryDelivery: "uncommitted" }).length, 1);
    assert.equal(outputCards(untouched, publication(untouched, "applied").slice(1, 2)).length, 1, "keep pending publication");
    assert.equal(outputCards(untouched, publication(untouched, "applied").slice(1))[0].status, "integrated");
    assert.equal(outputCards(untouched, publication(untouched, "conflict").slice(1))[0].status, "blocked");
    const applied = publication(integration, "applied");
    const result = projectGitChanges([...events, ...applied], options)[0];
    assert.equal(result.status, "integrated"); assert.equal(result.publicationCandidateId, integration.candidateId);
    assert.equal(result.statusRecordedAt, applied[2].recordedAt); assert.equal(result.integrationRef, summary.integrationRef);
    assert.equal(projectGitChanges([...events, ...applied.slice(0, 2)], options)[0].status, "candidateSubmitted", "intent or live HEAD is not publication");
    assert.equal(projectGitChanges([...events, applied[0], applied[2]], options)[0].status, "candidateSubmitted", "receipt must retain its matching intent");
    const conflict = publication(integration, "conflict");
    const blocked = projectGitChanges([...events, ...conflict], options)[0];
    assert.equal(blocked.status, "blocked"); assert.equal(blocked.blockedReason, "targetConflict");
    assert.equal(blocked.statusRecordedAt, conflict[2].recordedAt);
    const secondIntegration = { ...integration, candidateId: "candidate:later", attemptId: "later" };
    assert.equal(projectGitChanges([...events, ...applied, ...publication(secondIntegration, "conflict")], options)[0].status, "integrated");
    assert.equal(projectGitChanges([...events, ...conflict, ...publication(secondIntegration, "alreadyApplied")], options)[0].status, "integrated");
    const wrongSource = { ...integration, git: { ...integration.git, sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: sha("f") }] } };
    assert.equal(projectGitChanges([...events, ...publication(wrongSource, "applied")], options)[0].status, "candidateSubmitted");
    const mismatchedReceipt = structuredClone(applied); mismatchedReceipt[2].payload.receipt.commitSha = sha("f");
    assert.equal(projectGitChanges([...events, ...mismatchedReceipt], options)[0].status, "candidateSubmitted");
    const mismatchedIntent = structuredClone(applied); mismatchedIntent[1].payload.request.targetRef = "refs/heads/other";
    assert.equal(projectGitChanges([...events, ...mismatchedIntent], options)[0].status, "candidateSubmitted");
    const ownMessage = { ...submission, messageId: "submission:integration", authorId: "lead", consultantUpdate: {
      kind: "submission", workItemId: "integration", artifactRefs: ["artifact:git-candidate:candidate:integration"] } };
    assert.equal(projectGitChanges([...events, ...applied], { ...options, messages: [ownMessage] })[0].status, "integrated");
    assert.equal(JSON.stringify(result).includes("changedPaths"), false, "cockpit carries metadata, not Git results or private paths");

    // ADR-298/300: a merge counts once its ledger records completion, which follows Git confirmation.
    const ledger = (phase, overrides = {}, reasonCode) => event("orchestra.candidate-merge.changed.v1", "candidate_merge", "candidate-merge:work", 2,
      { type: "orchestra.candidate-merge.changed.v1", snapshot: { version: 2, phase, ...(reasonCode === undefined ? {} : { reasonCode }),
        operation: { operationId: "git-merge:1",
        projectId: "project", candidateId: candidate.candidateId, repositoryId: "repo", repositoryGeneration: 1,
        commitSha: candidate.commitSha, targetRef: "refs/heads/main", expectedTargetCommit: sha("a"),
        requestedAt: "2026-09-10T00:00:04.000Z", ...overrides } } });
    for (const phase of ["pending", "blocked", "completed"]) {
      assert.equal(outputCards(untouched, [ledger(phase, { commitSha: untouched.commitSha })]).length, 1, "keep recorded merge activity");
    }
    const merged = projectGitChanges([...events, ledger("completed")], options)[0];
    assert.equal(merged.status, "integrated"); assert.equal(merged.integrationRef, "refs/heads/main");
    assert.equal(merged.statusRecordedAt, ledger("completed").recordedAt); assert.equal(merged.publicationCandidateId, undefined);
    assert.equal(projectGitChanges([...events, ledger("pending")], options)[0].status, "candidateSubmitted", "pending is not a merge");
    // ADR-300: a blocked automatic merge shows its typed reason until a retry starts or a merge completes.
    const blockedMerge = projectGitChanges([...events, ledger("blocked", {}, "PROJECT_GIT_MERGE_CONFLICT")], options)[0];
    assert.equal(blockedMerge.status, "blocked"); assert.equal(blockedMerge.mergeReasonCode, "PROJECT_GIT_MERGE_CONFLICT");
    assert.equal(blockedMerge.blockedReason, undefined);
    assert.equal(projectGitChanges([...events, ledger("blocked", {}, "not a code\n")], options)[0].mergeReasonCode, "PROJECT_GIT_MERGE_INCOMPLETE");
    assert.equal(projectGitChanges([...events, ledger("blocked", {}, "PROJECT_GIT_WORKSPACE_DIRTY"), ledger("pending")], options)[0].status,
      "candidateSubmitted", "a retry in progress clears the earlier block");
    assert.equal(projectGitChanges([...events, ledger("blocked", {}, "PROJECT_GIT_WORKSPACE_DIRTY"), ledger("completed")], options)[0].status, "integrated");
    assert.equal(projectGitChanges([...events, ledger("completed"), ledger("blocked", {}, "PROJECT_GIT_MERGE_CONFLICT")], options)[0].status,
      "integrated", "a later failed merge cannot undo a confirmed one");
    assert.equal(projectGitChanges([...events, ...conflict, ledger("pending")], options)[0].blockedReason, "targetConflict",
      "a merge retry does not clear a publication conflict it did not record");
    assert.equal(projectGitChanges([...events, ledger("completed", { commitSha: sha("f") })], options)[0].status, "candidateSubmitted",
      "a different commit is not this candidate");
    assert.equal(projectGitChanges([...events, ledger("completed", { projectId: "other" })], options)[0].status, "candidateSubmitted");
    assert.equal(projectGitChanges([...events, ...conflict, ledger("completed")], options)[0].status, "integrated",
      "a confirmed merge supersedes an earlier publication conflict");
    // The app accepts a blocked automatic merge's reason, which earlier stopped the whole project view from loading.
    validateGitChangeReferences([blockedMerge]);
    assert.throws(() => validateGitChangeReferences([{ ...blockedMerge, mergeReasonCode: undefined }]), /COCKPIT_PROJECTION_INVALID/u);
    assert.throws(() => validateGitChangeReferences([{ ...merged, mergeReasonCode: "PROJECT_GIT_MERGE_CONFLICT" }]), /COCKPIT_PROJECTION_INVALID/u);

    // P10UNDO-01/ADR-343: each card names its Task's request and that request's undo, from recorded state only.
    const requests = new Map([["task", "request:one"]]);
    const undoEvent = (phase, overrides = {}, sequence = 1) => event("orchestra.request-undo.changed.v1", "request_undo", "request-undo:one", sequence,
      { type: "orchestra.request-undo.changed.v1", snapshot: { version: sequence, requestId: "request:one", phase,
        operation: { operationId: "request-undo:1", projectId: "project", repositoryId: "repo", repositoryGeneration: 1,
          candidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }], targetRef: "refs/heads/main",
          expectedTargetCommit: sha("c"), title: "Add source", requestedAt: "2026-09-10T00:00:05.000Z" }, ...overrides } });
    const undoOf = (extra, undoing = new Set()) => projectGitChanges([...events, ledger("completed"), ...extra], { ...options, requests, undoing })[0];
    assert.equal(undoOf([]).requestId, "request:one"); assert.equal(undoOf([]).undo, undefined);
    assert.equal(projectGitChanges([...events, ledger("completed")], options)[0].requestId, undefined, "no request, no undo");
    assert.deepEqual(undoOf([undoEvent("pending"), undoEvent("completed", { commitSha: sha("e"), revertedCommits: [sha("f")] }, 2)]).undo,
      { status: "undone", recordedAt: "2026-09-10T00:00:02.000Z", commitSha: sha("e") });
    assert.equal(undoOf([undoEvent("completed", { commitSha: sha("e") })]).status, "integrated", "the merge itself stays a fact in history");
    assert.equal(undoOf([undoEvent("pending")], new Set(["request:one"])).undo.status, "undoing");
    assert.deepEqual(undoOf([undoEvent("pending")]).undo, { status: "blocked", recordedAt: "2026-09-10T00:00:02.000Z",
      reasonCode: "PROJECT_GIT_UNDO_INTERRUPTED" }, "an intent no process is running was interrupted; another click completes it");
    assert.equal(undoOf([undoEvent("pending", { reasonCode: "PROJECT_GIT_UNDO_UNCERTAIN" })], new Set(["request:one"])).undo.reasonCode,
      "PROJECT_GIT_UNDO_UNCERTAIN");
    assert.equal(undoOf([undoEvent("blocked", { reasonCode: "PROJECT_GIT_UNDO_CONFLICT" })]).undo.reasonCode, "PROJECT_GIT_UNDO_CONFLICT");
    assert.equal(undoOf([undoEvent("blocked", { reasonCode: "fatal: C:\\secret" })]).undo.reasonCode, "PROJECT_GIT_UNDO_FAILED");
    assert.equal(undoOf([undoEvent("completed", { commitSha: "not-a-commit" })]).undo, undefined);
    assert.equal(undoOf([undoEvent("completed", { commitSha: sha("e"), operation: { projectId: "other" } })]).undo, undefined);
    assert.equal(undoOf([undoEvent("completed", { commitSha: sha("e"), requestId: "request:other" })]).undo, undefined);
    validateGitChangeReferences([undoOf([undoEvent("completed", { commitSha: sha("e") })])]);
    validateGitChangeReferences([undoOf([undoEvent("blocked", { reasonCode: "PROJECT_GIT_UNDO_CONFLICT" })])]);
    for (const undo of [{ status: "undone", recordedAt: "2026-09-10T00:00:02.000Z" }, { status: "gone", recordedAt: "2026-09-10T00:00:02.000Z" },
      { status: "blocked", recordedAt: "2026-09-10T00:00:02.000Z" }, { status: "undone", recordedAt: "later", commitSha: sha("e") },
      { status: "undone", recordedAt: "2026-09-10T00:00:02.000Z", commitSha: sha("e"), extra: true }]) {
      assert.throws(() => validateGitChangeReferences([{ ...merged, requestId: "request:one", undo }]), /COCKPIT_PROJECTION_INVALID/u);
    }
    assert.throws(() => validateGitChangeReferences([{ ...merged, requestId: "bad id" }]), /COCKPIT_PROJECTION_INVALID/u);
    const later = { ...candidate, candidateId: "candidate:later-work", commitSha: sha("9"), sealedAt: "2026-09-10T00:00:09.000Z" };
    const foreign = { ...candidate, candidateId: "candidate:foreign", workItemId: "elsewhere", commitSha: sha("8") };
    assert.deepEqual(requestGitCandidates([binding, sealed(later), sealed(foreign), sealed(candidate)],
      { tenantId: "tenant", projectId: "project", workItemIds: new Set(["task"]) }),
    [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }, { candidateId: later.candidateId, commitSha: later.commitSha }],
    "a request's results, oldest first, without other requests' results");
    assert.deepEqual(requestGitCandidates([sealed(candidate)], { tenantId: "tenant", projectId: "project", workItemIds: new Set(["task"]) }), [],
      "no bound repository, nothing to undo");

    // ADR-497: a Task's undo or go-back, the results any undo reversed, and the later merges a go-back from each card would reverse.
    const laterLedger = (phase) => event("orchestra.candidate-merge.changed.v1", "candidate_merge", "candidate-merge:later", 2,
      { type: "orchestra.candidate-merge.changed.v1", snapshot: { version: 2, phase, operation: { operationId: "git-merge:2",
        projectId: "project", candidateId: later.candidateId, repositoryId: "repo", repositoryGeneration: 1, commitSha: later.commitSha,
        targetRef: "refs/heads/main", expectedTargetCommit: sha("a"), requestedAt: "2026-09-10T00:00:10.000Z" } } }, later);
    const taskUndoEvent = (phase, fields = {}, sequence = 1, reversed = [later]) => event("orchestra.request-undo.changed.v1", "request_undo",
      "request-undo:task", sequence, { type: "orchestra.request-undo.changed.v1", snapshot: { version: sequence, workItemId: "task", phase,
        operation: { operationId: "request-undo:2", projectId: "project", repositoryId: "repo", repositoryGeneration: 1,
          candidates: reversed.map(({ candidateId, commitSha }) => ({ candidateId, commitSha })), targetRef: "refs/heads/main",
          expectedTargetCommit: sha("c"), title: "Add source", requestedAt: "2026-09-10T00:00:11.000Z" }, ...fields } });
    const withLater = [...events, sealed(later), ledger("completed"), laterLedger("completed")];
    const card = (extra, undoingTasks = new Set()) => projectGitChanges([...withLater, ...extra], { ...options, requests, undoingTasks })[0];
    assert.equal(card([]).laterMerges, 1, "the Task's later merged result can be reversed by going back to this one");
    assert.equal(projectGitChanges([...events, sealed(later), ledger("completed"), laterLedger("pending")], { ...options, requests })[0].laterMerges,
      undefined, "an unmerged later result is nothing to go back from");
    const wentBack = card([taskUndoEvent("completed", { keepCandidateId: candidate.candidateId, commitSha: sha("7") })]);
    assert.deepEqual(wentBack.taskUndo, { status: "undone", recordedAt: "2026-09-10T00:00:02.000Z", commitSha: sha("7"),
      keepCandidateId: candidate.candidateId });
    assert.equal(wentBack.laterMerges, undefined, "after going back, the later result is reversed");
    assert.equal(wentBack.revertedBy, undefined, "the kept result stays");
    assert.equal(wentBack.undo, undefined, "a Task's undo is not its request's");
    assert.deepEqual(requestGitCandidates([...withLater, taskUndoEvent("completed", { commitSha: sha("7") })],
      { tenantId: "tenant", projectId: "project", workItemIds: new Set(["task"]), excludeReverted: true }),
    [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }], "a later undo never reverses a result twice");
    const undoneTask = card([taskUndoEvent("completed", { commitSha: sha("6") }, 1, [candidate, later])]);
    assert.equal(undoneTask.revertedBy, sha("6"), "a reversed result names the undo that reversed it");
    assert.equal(card([taskUndoEvent("pending")], new Set(["task"])).taskUndo.status, "undoing");
    assert.deepEqual(card([taskUndoEvent("pending")]).taskUndo, { status: "blocked", recordedAt: "2026-09-10T00:00:02.000Z",
      reasonCode: "PROJECT_GIT_UNDO_INTERRUPTED" });
    assert.equal(card([taskUndoEvent("pending", { requestId: "request:one" })]).taskUndo, undefined, "a record naming both is neither");
    assert.equal(card([taskUndoEvent("completed", { commitSha: sha("6"), operation: { projectId: "other" } })]).revertedBy, undefined);
    for (const accepted of [card([]), wentBack, undoneTask]) validateGitChangeReferences([accepted]);
    for (const bad of [{ laterMerges: 0 }, { laterMerges: 1, revertedBy: sha("6") }, { revertedBy: "not-a-commit" },
      { taskUndo: { status: "undone", recordedAt: "2026-09-10T00:00:02.000Z", commitSha: sha("6"), keepCandidateId: "bad id" } },
      { taskUndo: { status: "undone", recordedAt: "2026-09-10T00:00:02.000Z", commitSha: sha("6"), extra: true } }]) {
      assert.throws(() => validateGitChangeReferences([{ ...card([]), ...bad }]), /COCKPIT_PROJECTION_INVALID/u, JSON.stringify(bad));
    }

    // P10CHECKS-01/ADR-344: each card shows its result's checks from the recorded run, without command text or output.
    const checkRun = (phase, overrides = {}, sequence = 1) => event("orchestra.project-checks.run.v1", "project_check_run", "project-check-run:one", sequence,
      { type: "orchestra.project-checks.run.v1", snapshot: { version: sequence, runId: "project-check-run:1", projectId: "project",
        candidateId: candidate.candidateId, workItemId: "task", commitSha: candidate.commitSha, phase, startedAt: "2026-09-10T00:00:05.000Z",
        checks: phase === "running" ? [{ name: "Tests", status: "pending" }, { name: "Lint", status: "pending" }]
          : [{ name: "Tests", status: "failed", exitCode: 1 }, { name: "Lint", status: "skipped" }], ...overrides } });
    assert.equal(outputCards(untouched, [checkRun("completed", { passed: false })])[0].checks.status, "failed");
    const checked = (extra, checking = new Set()) => projectGitChanges([...events, ...extra], { ...options, checking })[0].checks;
    assert.equal(checked([]), undefined, "no run, no checks on the card");
    assert.deepEqual(checked([checkRun("running")], new Set([candidate.candidateId])), { status: "running", recordedAt: "2026-09-10T00:00:02.000Z",
      results: [{ name: "Tests", status: "pending" }, { name: "Lint", status: "pending" }] });
    assert.equal(checked([checkRun("running")]).status, "waiting", "a recorded run no process is running runs again when the result settles");
    const failedChecks = checked([checkRun("running"), checkRun("completed", { passed: false }, 2)]);
    assert.deepEqual(failedChecks, { status: "failed", recordedAt: "2026-09-10T00:00:02.000Z",
      results: [{ name: "Tests", status: "failed", exitCode: 1 }, { name: "Lint", status: "skipped" }] });
    assert.equal(checked([checkRun("completed", { passed: true, checks: [{ name: "Tests", status: "passed", exitCode: 0 }] })]).status, "passed");
    assert.equal(checked([checkRun("completed", { passed: true, projectId: "other" })]), undefined);
    assert.deepEqual(checked([checkRun("completed", { passed: false, checks: [{ name: "bad\u0000name", status: "failed" }, { name: "Lint", status: "bogus" }] })]).results, []);
    validateGitChangeReferences([{ ...merged, checks: failedChecks }]);
    for (const checks of [{ ...failedChecks, status: "unknown" }, { ...failedChecks, results: Array.from({ length: 9 }, () => failedChecks.results[0]) },
      { ...failedChecks, results: [{ name: "Tests", status: "failed", output: "leaked" }] }, { ...failedChecks, extra: true },
      { ...failedChecks, held: false }, { ...failedChecks, status: "passed", held: true }]) {
      assert.throws(() => validateGitChangeReferences([{ ...merged, checks }]), /COCKPIT_PROJECTION_INVALID/u);
    }
    // The card says a failed result is held only while the project's current checks hold the merge and it has not merged.
    const checkSettings = (settings, sequence = 1) => event("orchestra.project-checks.settings.v1", "project_check_settings", "project-checks:one", sequence,
      { settings: { commands: [{ name: "Tests", command: "npm test" }], timeoutMinutes: 10, ...settings } });
    const failedRun = [checkRun("running"), checkRun("completed", { passed: false }, 2)];
    const held = checked([checkSettings({ holdMerge: true }), ...failedRun]);
    assert.equal(held.held, true);
    validateGitChangeReferences([{ ...submitted[0], checks: held }]);
    assert.equal(checked([checkSettings({ holdMerge: false }), ...failedRun]).held, undefined, "a failure that does not hold the merge only reports");
    assert.equal(checked([checkSettings({ holdMerge: true }), checkSettings({ holdMerge: false }, 2), ...failedRun]).held, undefined,
      "the latest settings decide");
    assert.equal(checked([checkSettings({ holdMerge: true, commands: [] }), ...failedRun]).held, undefined, "no checks, nothing holds");
    assert.equal(checked([checkSettings({ holdMerge: true }), checkRun("completed", { passed: true, checks: [{ name: "Tests", status: "passed", exitCode: 0 }] })]).held,
      undefined);
    assert.equal(projectGitChanges([...events, ledger("completed"), checkSettings({ holdMerge: true }), ...failedRun], options)[0].checks.held, undefined,
      "a result that merged is not held");
  });

  // Reproduces the stable narrative identity derived from channel and message.
  function narrativeId(channelId, messageId) {
    return `agent-work:${createHash("sha256")
      .update(channelId)
      .update("\0")
      .update(messageId)
      .digest("hex")}`;
  }

  // Reproduces the stable live-stream identity for a channel message.
  function streamId(channelId, messageId) {
    return `agent-stream:${createHash("sha256")
      .update(channelId)
      .update("\0")
      .update(messageId)
      .digest("hex")}`;
  }

  // Builds a committed agent message with stable delivery metadata.
  function message(overrides = {}) {
    return {
      messageId: "message-1",
      authorId: "agent-c1",
      authorKind: "agent",
      committedAt: "2026-08-20T21:00:00.000Z",
      aclGeneration: 1,
      deliveredMemberIds: ["agent-m1", "agent-c1"],
      contentHash: "sha256:message-1",
      body: "I checked the implementation and found one focus issue.",
      ...overrides,
    };
  }

  // Builds a typed consultant progress message and its public process note.
  function progressMessage(overrides = {}) {
    const summary = overrides.summary ??
      "I checked the implementation and found one focus issue.";
    return message({
      body: `Progress: @manager ${summary}`,
      consultantUpdate: {
        workItemId: "task-1",
        kind: "progress",
        summary,
        artifactRefs: [],
        checkRefs: [],
        evidenceRefs: [],
        risks: [],
      },
      publicProcessNote: {
        kind: "consultantProgress",
        summary,
      },
      ...overrides,
    });
  }

  // Wraps a channel snapshot as a committed domain event.
  function channelEvent(snapshot, sequence = 1) {
    return {
      id: `event-${sequence}`,
      schema: "orchestra.work_item_channel.v1",
      tenantId: "local",
      aggregate: {
        type: "work_item_channel",
        id: snapshot.channelId,
        sequence,
      },
      occurredAt: "2026-08-20T21:00:00.000Z",
      recordedAt: "2026-08-20T21:00:00.001Z",
      actor: { kind: "agent", id: "agent-c1" },
      correlationId: `correlation-${sequence}`,
      classification: ["internal"],
      payload: { snapshot },
    };
  }

  // Wraps one public runtime observation in the project feed.
  function runtimeEvent(sequence, payload) {
    return {
      id: `runtime-event-${sequence}`,
      schema: "orchestra.agent-public-activity.observed.v1",
      tenantId: "local",
      aggregate: {
        type: "agent-public-activity-observation",
        id: `runtime-event-${sequence}`,
        sequence: 1,
      },
      projectFeed: { projectId: "project-1", position: String(sequence) },
      occurredAt: payload.observedAt,
      recordedAt: payload.observedAt,
      actor: { kind: "agent", id: payload.agentId },
      correlationId: "correlation-runtime",
      classification: ["internal"],
      payload: { runtimeSequence: sequence, ...payload },
    };
  }

  await assertContractCase("PM-124/UI-120/121: a completed hidden reply retires only its exact streamed final while preserving commentary, tools and other turns", () => {
    const sourceId = "reply-reconciliation:second", originalResultId = "original-completed-result";
    const checkpoint = message({ authorId: "agent-m1", body: "STALE_FINAL",
      messageId: createHash("sha256").update(`channel-message:manager-turn:${sourceId}:reply`).digest("hex"),
      managerReplyDraft: { rootSourceMessageId: "project-handoff:original", resultMessageId: originalResultId } });
    const options = { projectId: "project-1", projectRoomChannelId: "project-room", resolveAgentId: (id) => id };
    for (const format of ["causation", "request", "legacy"]) {
      const common = { agentId: "agent-m1", sessionId: "manager-session", workItemId: "manager:agent-m1",
        inputId: format === "legacy" ? sourceId : `request:${sourceId}`, observedAt: "2026-11-10T22:00:00.000Z" };
      const event = (sequence, kind, fields = {}) => ({
        ...runtimeEvent(sequence, { ...common, kind, runtimeEventId: `hidden-${format}-${sequence}`, messageId: `runtime-${sequence}`, ...fields }),
        ...(format === "causation" ? { causationId: sourceId } : {}),
      });
      const events = [event(1, "assistantVisibleDelta", { body: "STALE_", messageId: "stale-final" }), event(2, "assistantVisibleDelta", { body: "FINAL", messageId: "stale-final" }),
        event(3, "turnCompleted"), event(4, "publicCommentary", { body: "Checked the release status" }),
        event(5, "toolStarted", { toolCallId: "read-work", toolCategory: "read" }),
        event(6, "toolCompleted", { toolCallId: "read-work", outcome: "succeeded" }),
        { ...event(7, "assistantVisibleDelta", { body: "Different turn", inputId: "request:other-turn" }), causationId: "other-turn" },
        event(8, "assistantVisibleDelta", { body: "Different agent", agentId: "agent-c1" })];
      const originalEvents = structuredClone(events);
      assert.ok(projectAgentLiveStreams(events, { ...options, projectRoomMessages: [] }).get("agent-m1").entries
        .some((entry) => entry.kind === "assistantVisible" && entry.body === "STALE_FINAL"), "active provisional output remains available before a completed checkpoint");
      const streams = projectAgentLiveStreams(events, { ...options, projectRoomMessages: [checkpoint] });
      const manager = streams.get("agent-m1").entries;
      assert.doesNotMatch(JSON.stringify(manager), /STALE_FINAL/u);
      assert.ok(manager.some((entry) => entry.kind === "publicCommentary" && entry.body === "Checked the release status"));
      assert.ok(manager.some((entry) => entry.kind === "toolActivity" && entry.status === "succeeded"));
      assert.ok(manager.some((entry) => entry.kind === "assistantVisible" && entry.body === "Different turn"));
      assert.ok(streams.get("agent-c1").entries.some((entry) => entry.body === "Different agent"), "matching source alone never suppresses another runtime's output");
      assert.deepEqual(events, originalEvents, "projection retirement never rewrites runtime history");
    }
  });

  await assertContractCase("P10CHATSTATUSPROJ-01/UI-120/121/151: current Task steps match the exact running attempt without rewriting history", () => {
    const agentId = "agent-c1.sub-00000000000a";
    const profile = { id: "agent-c1", name: "C1", role: "Developer", color: "#f1b45f" };
    const control = { agentId, agentAttemptId: "attempt-current", state: "running", phase: "working", version: 1, workItemId: "task-a" };
    const observation = (sequence, kind, overrides = {}) => runtimeEvent(sequence, {
      agentId, attemptId: control.agentAttemptId, sessionId: "session-current", inputId: "input-current", workItemId: "task-a",
      runtimeEventId: `current-event-${sequence}`, messageId: "message-current", toolCallId: "tool-current", toolCategory: "read",
      observedAt: new Date(Date.parse("2026-10-04T12:00:00.000Z") + sequence * 1000).toISOString(), kind, ...overrides,
    });
    const stale = observation(9, "toolStarted", { attemptId: "attempt-previous", inputId: "input-previous", body: "Previous attempt" });
    const missingAttempt = observation(10, "toolStarted", { attemptId: undefined });
    const otherTask = observation(11, "toolStarted", { workItemId: "task-b" });
    const otherOwner = observation(12, "toolStarted", { agentId: "agent-c1.sub-00000000000b" });
    const foreignProject = { ...observation(13, "toolStarted"), projectFeed: { projectId: "foreign", position: "13" } };
    const comment = observation(1, "publicCommentary", { body: "Checking the current Task" });
    const start = observation(2, "toolStarted");
    const events = [comment, start, stale, missingAttempt, otherTask, otherOwner, foreignProject];
    const current = projectCurrentTaskActivities(events, "project-1", [control]);
    assert.deepEqual(current.get("task-a"), { agentId, agentAttemptId: control.agentAttemptId,
      label: "Reading project files", occurredAt: start.occurredAt });
    const completed = projectCurrentTaskActivities([...events, observation(3, "toolCompleted", { outcome: "succeeded" })], "project-1", [control]);
    assert.deepEqual(completed.get("task-a"), { agentId, agentAttemptId: control.agentAttemptId,
      label: "Read project files", occurredAt: "2026-10-04T12:00:03.000Z" }, "completion replaces the running step at its observed time");
    const terminal = projectCurrentTaskActivities([...events, observation(4, "turnCompleted")], "project-1", [control]);
    assert.equal(terminal.has("task-a"), false, "turn settlement cannot resurface an old commentary step while controls retire");
    const connection = projectCurrentTaskActivities([...events, observation(3, "toolCompleted", { outcome: "succeeded" }),
      observation(5, "connectionStatus", { connectionStatus: "retrying", reasonCode: "PROVIDER_RETRYING" })], "project-1", [control]);
    assert.equal(connection.get("task-a").label, "Provider connection interrupted; reconnecting. No final response has been received.");
    const parallelControl = { ...control, agentId: "agent-c1.sub-00000000000b", agentAttemptId: "attempt-b", workItemId: "task-b" };
    const parallel = projectCurrentTaskActivities([...events, observation(6, "toolStarted", {
      agentId: parallelControl.agentId, attemptId: parallelControl.agentAttemptId, workItemId: parallelControl.workItemId,
      inputId: "input-b", toolCategory: "edit",
    })], "project-1", [control, parallelControl]);
    assert.equal(parallel.get("task-a").label, "Reading project files");
    assert.equal(parallel.get("task-b").label, "Editing project files", "parallel Tasks from one profile retain distinct steps");
    assert.equal(projectCurrentTaskActivities(events, "project-1", []).size, 0, "queued Tasks have no current runtime observation");
    assert.equal(projectCurrentTaskActivities(events, "project-1", [{ ...control, phase: "recovering" }]).size, 0);
    assert.equal(projectCurrentTaskActivities(events, "project-1", [{ ...control, state: "interruptRequested" }]).size, 0);
    assert.equal(projectCurrentTaskActivities([stale, missingAttempt, otherTask, otherOwner, foreignProject], "project-1", [control]).size, 0);

    const jira = { asOfPosition: "1", truncated: false, items: ["task-a", "task-b"].map((id, index) => ({
      id, key: `TASK-${index + 1}`, title: `Task ${index + 1}`, state: "IN_PROGRESS", attention: "NORMAL",
      assignedTo: { kind: "agent", id: agentId },
    })) };
    const project = input => agentActivityProjection({ consultants: [profile] }, jira, {
      activeAttemptControls: [control], queuedWorkItemIds: ["task-b"], currentTaskActivities: current, ...input,
    }).agents[0];
    const row = project({});
    assert.deepEqual(row.tasks[0].currentActivity, { label: "Reading project files", occurredAt: start.occurredAt });
    assert.equal(row.tasks[1].execution, "queued");
    assert.equal(row.tasks[1].currentActivity, undefined);
    assert.equal(project({ currentTaskActivities: new Map([["task-a", { ...current.get("task-a"), agentAttemptId: "attempt-previous" }]]) }).tasks[0].currentActivity, undefined,
      "a raced producer snapshot cannot attach a prior attempt's step");
    const projection = {
      scope: { organization: "Acme", environment: "Development", projectId: "project-1", projectName: "Orchestra",
        dataClassification: "internal", authorizationGeneration: "auth-1" },
      projects: [{ id: "project-1", name: "Orchestra", attentionCount: 0 }], registryVersion: 1, projectRevision: 1,
      loadedProjectId: "project-1", channels: [{ id: "project-room", name: "Project room", kind: "projectRoom", unreadCount: 0, needsDecisionCount: 0 }],
      selectedChannelId: "project-room", selectedChannelVersion: 1, crossProjectAttentionCount: 0,
      committed: [], provisional: [], phases: [], now: "2026-10-04T12:00:14.000Z",
      brief: { projectId: "project-1", asOf: "2026-10-04T12:00:14.000Z", segments: [], dropped: [], stale: false },
      intervention: { outcome: { status: "idle" } }, availableInterventions: [],
      dashboard: { cards: [], queue: [], totalAttentionCount: 0 },
      agentActivity: { asOfPosition: "1", rosterCount: 1, activeAgentCount: 1, agents: [row] },
    };
    const parsed = parseCockpitProjection(projection).agentActivity.agents[0];
    assert.deepEqual(parsed.tasks[0].currentActivity, row.tasks[0].currentActivity);
    assert.deepEqual(parsed.tasks[0].timing, { basis: "activity", since: start.occurredAt });
    const legacy = { ...row, tasks: row.tasks.map(({ currentActivity: _activity, timing: _timing, ...task }) => task) };
    assert.equal(parseCockpitProjection({ ...projection, agentActivity: { ...projection.agentActivity, agents: [legacy] } }).agentActivity.agents[0].tasks[0].currentActivity,
      undefined, "NFR-COMP-001: legacy Task projections remain valid without the optional field");
    for (const task of [{ ...row.tasks[0], execution: "queued" },
      { ...row.tasks[0], currentActivity: undefined },
      { ...row.tasks[0], timing: { basis: "activity", since: stale.occurredAt } },
      { ...row.tasks[0], control: undefined },
      { ...row.tasks[0], currentActivity: { ...row.tasks[0].currentActivity, occurredAt: "not-a-time" } },
      { ...row.tasks[0], currentActivity: { ...row.tasks[0].currentActivity, label: "x".repeat(1201) } },
      { ...row.tasks[0], currentActivity: { ...row.tasks[0].currentActivity, toolOutput: "excluded" } }]) {
      assert.throws(() => parseCockpitProjection({ ...projection, agentActivity: { ...projection.agentActivity,
        agents: [{ ...row, tasks: [task, row.tasks[1]] }] } }), /COCKPIT_PROJECTION_INVALID/);
    }
    assert.deepEqual(projectCurrentTaskActivities(structuredClone(events), "project-1", [control]), current, "replay preserves exact activity identity");
    const options = { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [], resolveAgentId: id => id };
    assert.ok(projectAgentLiveStreams(events, options).get(profile.id).entries.some(entry => entry.committedAt === stale.occurredAt),
      "old attempts stay in public history even though they cannot become the current step");
  });

  await assertContractCase("P10TASKSTATUS-01/UI-120/121/151/165: newer progress replaces an old blocker-report step without changing execution or tool history", () => {
    const agentId = "agent-c1.sub-00000000000a";
    const control = { agentId, agentAttemptId: "attempt-current", state: "running", phase: "working", version: 1, workItemId: "task-a" };
    const observation = (sequence, kind, overrides = {}) => runtimeEvent(sequence, {
      agentId, attemptId: control.agentAttemptId, sessionId: "session-current", inputId: "input-current", workItemId: "task-a",
      runtimeEventId: `progress-event-${sequence}`, messageId: `progress-message-${sequence}`, toolCallId: "report-call",
      observedAt: new Date(Date.parse("2026-11-12T12:00:00.000Z") + sequence * 1000).toISOString(), kind, ...overrides,
    });
    const report = observation(1, "toolStarted", { toolName: "notify_blocked", mcpServerName: "orchestra", toolCategory: "other" });
    const events = [report];
    const current = source => projectCurrentTaskActivities(source, "project-1", [control]).get("task-a");
    assert.equal(current(events).label, "Reporting a blocker to the Agent", "a genuinely current pending report remains visible");
    for (let call = 0; call < 12; call++) {
      events.push(observation(2 + call * 2, "toolStarted", { toolCallId: `read-${call}`, toolCategory: "read" }),
        observation(3 + call * 2, "toolCompleted", { toolCallId: `read-${call}`, outcome: "succeeded" }));
    }
    assert.equal(current(events).label, "Read project files");
    assert.equal(current(events).occurredAt, "2026-11-12T12:00:25.000Z");
    const options = { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [], resolveAgentId: id => id };
    const history = projectAgentLiveStreams(events, options).get("agent-c1").entries;
    assert.equal(history.find(entry => entry.toolName === "notify_blocked").status, "working",
      "a newer step never invents completion of an older concurrent or unmatched tool");
    assert.equal(history.filter(entry => entry.status === "succeeded").length, 12);
    const task = { id: "task-a", key: "TASK-A", title: "Finish verified main promotion", state: "IN_PROGRESS", attention: "NORMAL",
      assignedTo: { kind: "agent", id: agentId } };
    const row = agentActivityProjection({ consultants: [{ id: "agent-c1", name: "Plot Twist", role: "Developer", color: "#f1b45f" }] },
      { asOfPosition: "25", items: [task] }, { activeAttemptControls: [control], currentTaskActivities: projectCurrentTaskActivities(events, "project-1", [control]) }).agents[0];
    assert.equal(row.tasks[0].execution, "running");
    assert.equal(row.tasks[0].attention, "NORMAL");
    assert.equal(row.tasks[0].report, undefined, "the name of a tool does not declare the Task blocked");
    assert.equal(row.tasks[0].currentActivity.label, "Read project files");
    assert.equal(current([...events, observation(26, "publicCommentary", { body: "Checking the verified revision" })]).label, "Checking the verified revision");
    assert.equal(current([...events, observation(26, "publicCommentary", { body: "Checking the verified revision" }),
      observation(27, "toolCompleted", { toolCallId: "read-11", outcome: "succeeded" })]).label, "Checking the verified revision",
      "a duplicate completion without an open start is not new progress and cannot erase a later step");
    assert.equal(current([...events, observation(26, "toolCompleted", { outcome: "succeeded" })]).label, "Reported a blocker to the Agent",
      "late completion is described in past tense at its actual observation boundary");
    const closed = [...events, observation(26, "turnCompleted")];
    assert.equal(current(closed), undefined);
    const nextInput = observation(27, "publicCommentary", { inputId: "input-next", body: "Continuing after the Agent's answer" });
    const lateOldInput = observation(28, "toolStarted", { toolCallId: "late-old-call", toolCategory: "execute" });
    assert.equal(current([...closed, nextInput, lateOldInput]).label, nextInput.payload.body,
      "a late event from an ended input cannot replace the later turn's progress");
    assert.equal(current([...events, nextInput, observation(28, "turnCompleted")]).label, nextInput.payload.body,
      "a late terminal from another input does not clear the selected turn's current step");
    const checkpoint = observation(28, "publicCommentary", { inputId: "input-checkpoint", body: "Compacting" });
    const afterCheckpoint = observation(29, "publicCommentary", { inputId: "input-next", body: "Continuing the active input" });
    assert.equal(current([...events, nextInput, checkpoint, afterCheckpoint,
      observation(30, "turnCompleted", { inputId: "input-checkpoint" })]).label, afterCheckpoint.payload.body);
    assert.equal(current([...closed, nextInput, observation(28, "turnFailed", { inputId: "input-next" }), lateOldInput]), undefined,
      "ending the latest input never resurfaces unfinished work from an older input");
    assert.equal(current([...events, observation(26, "assistantVisibleDelta", { body: "Current visible response" })]), undefined,
      "a visible response boundary does not revive old commentary or an old pending tool");
    assert.deepEqual(current([...events, ...events]), current(events), "replayed observations do not change the current step");
    const reused = [...events, observation(26, "toolStarted", { toolCallId: "read-11", toolCategory: "edit" }),
      observation(27, "toolCompleted", { toolCallId: "read-11", outcome: "failed" })];
    assert.equal(current(reused).label, "File edit failed", "reused call IDs retain their own start metadata and outcome");
    const foreign = observation(30, "toolStarted", { agentId: "agent-other", workItemId: "task-other", toolCategory: "execute" });
    assert.deepEqual(current([...events, foreign]), current(events));
    const olderControl = { ...control, agentAttemptId: "attempt-older" };
    const olderStep = observation(31, "publicCommentary", { attemptId: olderControl.agentAttemptId, inputId: "input-older", body: "Old attempt step" });
    for (const controls of [[olderControl, control], [control, olderControl]]) {
      const selected = controls.at(-1);
      const step = projectCurrentTaskActivities([...events, olderStep], "project-1", controls).get("task-a");
      assert.equal(step.agentAttemptId, selected.agentAttemptId);
      assert.equal(step.label, selected === control ? "Read project files" : "Old attempt step",
        "raced control snapshots cannot stamp another attempt's activity with the selected attempt's identity");
    }
  });

  await assertContractCase("REQ-1/UI-165: a new Task preserves the profile's earlier visible output across progress, settlement and refetch", () => {
    const profile = { id: "agent-c1", name: "C1", role: "Developer", color: "#f1b45f" };
    const other = { ...profile, id: "agent-c2", name: "C2" };
    const team = { consultants: [profile, other] };
    const options = { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [], resolveAgentId: id => id };
    const observation = (task, sequence, kind, overrides = {}) => runtimeEvent(sequence, {
      agentId: `agent-c1.sub-00000000000${task}`, sessionId: `session-${task}`, inputId: "input-1", workItemId: `task-${task}`,
      runtimeEventId: `event-${task}-${sequence}`, messageId: "message-1", toolCallId: "call-1", toolCategory: "read",
      observedAt: new Date(Date.parse("2026-09-25T12:00:00.000Z") + sequence * 1000).toISOString(), kind, ...overrides,
    });
    const firstTask = [
      observation("a", 1, "assistantVisibleDelta", { body: "Earlier visible output" }),
      observation("a", 2, "toolStarted"),
      observation("a", 3, "toolCompleted", { outcome: "succeeded" }),
      observation("a", 4, "toolStarted", { toolCallId: "call-2" }),
      observation("a", 5, "turnCompleted"),
    ];
    const project = events => agentActivityProjection(team, { asOfPosition: "1", truncated: false, items: [] }, {
      liveStreams: projectAgentLiveStreams(events, options),
    }).agents;
    const original = project(firstTask)[0].liveStream;
    const newTask = observation("b", 6, "assistantVisibleDelta", { body: "New Task output" });
    const parallelOtherProfile = observation("c", 7, "assistantVisibleDelta", { agentId: "agent-c2.sub-00000000000c", body: "Other profile output" });
    const laterOldTask = observation("a", 8, "assistantVisibleDelta", { inputId: "input-2", body: "Earlier Task resumed" });
    const stages = [
      [newTask],
      [newTask, parallelOtherProfile, observation("b", 9, "toolStarted")],
      [newTask, parallelOtherProfile, observation("b", 9, "toolStarted"), observation("b", 10, "turnCompleted")],
      [newTask, laterOldTask],
    ];
    for (const stage of stages) {
      const events = [...firstTask, ...stage];
      const rows = project(events);
      assert.deepEqual(rows[0].liveStream.slice(0, original.length), original, "the next subagent must not overwrite its profile's history");
      assert.ok(rows[0].liveStream.some(entry => entry.body === "New Task output"));
      assert.ok(rows[0].liveStream.every(entry => entry.body !== "Other profile output"));
      assert.equal(new Set(rows[0].liveStream.map(entry => entry.streamId)).size, rows[0].liveStream.length);
      assert.deepEqual(project(structuredClone(events)), rows, "refetch/replay reconstructs identical history without a client cache");
      assert.deepEqual(rows[0].liveStream[1].toolGroup, { summary: "2 tool calls", toolCount: 2, failedCount: 0, runningCount: 0 });
      assert.ok(rows[0].liveStream.slice(0, original.length).every(entry => entry.workItemId === "task-a"));
    }
    const foreignProject = { ...newTask, projectFeed: { ...newTask.projectFeed, projectId: "other-project" } };
    assert.deepEqual(project([...firstTask, foreignProject])[0].liveStream, original);

    // Identical provider IDs in different Task/session identities must not join tool groups.
    const tools = projectAgentLiveStreams([observation("a", 1, "toolStarted"), observation("b", 2, "toolStarted")], options).get(profile.id).entries;
    assert.equal(tools.length, 2);
    assert.ok(tools.every(entry => entry.toolGroupId === undefined));

    const notes = ["a", "b"].map((task, index) => progressMessage({ authorId: `agent-c1.sub-00000000000${task}`,
      messageId: `note-${task}`, committedAt: `2026-09-25T12:00:0${index}.000Z` }));
    const narratives = projectAgentWorkNarratives([], { ...options, projectRoomMessages: notes });
    assert.equal(narratives.get(profile.id).entries.length, 2, "the compatibility narrative also retains prior Tasks");

    const many = Array.from({ length: 125 }, (_, index) => observation(index < 60 ? "a" : "b", index + 1, "toolStarted", { toolCallId: `call-${index}` }));
    const bounded = projectAgentLiveStreams(many, options).get(profile.id);
    assert.equal(bounded.entries.length, 120, "apply the established bound once, after combining the profile");
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.entries[0].workItemId, "task-a");
    assert.equal(bounded.entries.at(-1).workItemId, "task-b");
  });

  await assertContractCase("ADR-297/UI-165: stream entries name their exact author and earlier messages outlive tool traffic", () => {
    const profile = { id: "agent-c1", name: "C1", role: "Developer", color: "#f1b45f" };
    const options = { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [], resolveAgentId: id => id };
    const observation = (task, sequence, kind, overrides = {}) => runtimeEvent(sequence, {
      agentId: `agent-c1.sub-00000000000${task}`, sessionId: `session-${task}`, inputId: "input-1", workItemId: `task-${task}`,
      runtimeEventId: `event-${task}-${sequence}`, messageId: `message-${sequence}`, toolCallId: `call-${sequence}`, toolCategory: "read",
      observedAt: new Date(Date.parse("2026-09-25T12:00:00.000Z") + sequence * 1000).toISOString(), kind, ...overrides,
    });
    const earlier = observation("a", 1, "assistantVisibleDelta", { body: "Earlier visible output" });
    const tools = Array.from({ length: 125 }, (_, index) => observation("b", index + 2, "toolStarted"));
    const stream = projectAgentLiveStreams([earlier, ...tools], options).get(profile.id);
    assert.equal(stream.truncated, true);
    assert.equal(stream.entries.filter(({ kind }) => kind === "toolActivity").length, 120, "tool calls keep their own bound");
    assert.equal(stream.entries[0].body, "Earlier visible output", "tool traffic cannot push out what an agent wrote");
    assert.equal(stream.entries[0].agentId, "agent-c1.sub-00000000000a");
    assert.ok(stream.entries.slice(1).every(({ agentId }) => agentId === "agent-c1.sub-00000000000b"));
    const row = agentActivityProjection({ consultants: [profile] }, { asOfPosition: "1", truncated: false, items: [] },
      { liveStreams: projectAgentLiveStreams([earlier], options) }).agents[0];
    assert.equal(row.liveStream[0].agentId, "agent-c1.sub-00000000000a", "the wire entry carries the exact author");
    const note = progressMessage({ authorId: "agent-c1.sub-00000000000a", messageId: "note-a" });
    assert.equal(projectAgentLiveStreams([], { ...options, projectRoomMessages: [note] }).get(profile.id).entries[0].agentId,
      "agent-c1.sub-00000000000a", "chat-sourced entries name their author too");
    const messages = Array.from({ length: 65 }, (_, index) => observation("a", index + 1, "assistantVisibleDelta", { body: `Message ${index}` }));
    const bounded = projectAgentLiveStreams(messages, options).get(profile.id);
    assert.equal(bounded.entries.length, 60, "messages keep their own bound");
    assert.equal(bounded.entries[0].body, "Message 5");
    assert.equal(bounded.truncated, true);

    // Exercise the actual producer through the public wire parser: ADR-297 retains
    // 60 messages plus 120 tools, so a full profile must survive an HTTP refetch.
    const retained = agentActivityProjection({ consultants: [profile] }, { asOfPosition: "1", truncated: false, items: [] },
      { liveStreams: projectAgentLiveStreams([...messages, ...tools], options) });
    const projection = {
      scope: { organization: "Acme", environment: "Development", projectId: "project-1", projectName: "Orchestra",
        dataClassification: "internal", authorizationGeneration: "auth-1" },
      projects: [{ id: "project-1", name: "Orchestra", attentionCount: 0 }], registryVersion: 1, projectRevision: 1,
      loadedProjectId: "project-1", channels: [{ id: "project-room", name: "Project room", kind: "projectRoom", unreadCount: 0, needsDecisionCount: 0 }],
      selectedChannelId: "project-room", selectedChannelVersion: 1, crossProjectAttentionCount: 0,
      committed: [], provisional: [], phases: [], now: "2026-09-25T13:00:00.000Z",
      brief: { projectId: "project-1", asOf: "2026-09-25T13:00:00.000Z", segments: [], dropped: [], stale: false },
      intervention: { outcome: { status: "idle" } }, availableInterventions: [],
      dashboard: { cards: [], queue: [], totalAttentionCount: 0 }, agentActivity: retained,
    };
    const history = retained.agents[0].liveStream;
    assert.equal(history.length, 180);
    const parseHistory = liveStream => parseCockpitProjection({ ...projection,
      agentActivity: { ...retained, agents: [{ ...retained.agents[0], liveStream }] } }).agentActivity.agents[0].liveStream;
    const legacy = projectAgentLiveStreams(tools, options).get(profile.id).entries;
    assert.deepEqual(parseHistory(legacy), legacy, "legacy-sized history remains compatible");
    assert.deepEqual(parseHistory(history), history, "the full retained history crosses the wire without loss");
    assert.throws(() => parseHistory([...history, { ...history.find(entry => entry.kind === "assistantVisible"), streamId: "one-too-many" }]), /COCKPIT_PROJECTION_INVALID/,
      "the wire still rejects history beyond the combined bound");
  });

  await assertContractCase("UI-110/159: Git metadata follows the visible message window of each authorized thread", () => {

    const channel = (channelId, messages) => channelEvent({
      channelId, tenantId: "local", projectId: "project-1", workItemId: channelId,
      version: 1, aclGeneration: 1, members: ["agent-m1", "agent-c1"], messages, legalHold: false,
    });
    const visible = message({ messageId: "visible-submission" }), hidden = message({ messageId: "hidden-submission" });
    const earlier = message({ messageId: "archived-submission" }), progress = progressMessage();
    const events = [channel("visible", [earlier, visible, progress]), channel("hidden", [hidden])];
    const messages = [visible, progress, hidden].map(({ messageId }) => ({ kind: "message", messageId }));
    assert.deepEqual(projectGitChangeMessages(events, "project-1", [
      { conversationId: "visible", messages }, { conversationId: "hidden", messages: [] },
    ]), [visible]);
    assert.deepEqual(projectGitChangeMessages(events, "project-1", []), []);
  });

  // Derives the stable projected identity for a runtime activity source.
  function runtimeId(kind, source) {
    return `agent-runtime:${kind}:${createHash("sha256")
      .update(source)
      .digest("hex")}`;
  }

  // Builds two tool lifecycles that intentionally reuse a provider call id.
  function toolLifecycles() {
    const common = { agentId: "agent-c1", sessionId: "session-1", inputId: "input-1",
      workItemId: "task-1", toolCallId: "reused-tool" };
    return [
      runtimeEvent(1, { ...common, kind: "toolStarted", runtimeEventId: "start-1",
        toolCategory: "read", observedAt: "2026-09-07T17:22:00.000Z" }),
      runtimeEvent(2, { ...common, kind: "toolCompleted", runtimeEventId: "end-1",
        outcome: "succeeded", observedAt: "2026-09-07T17:22:00.020Z" }),
      runtimeEvent(3, { ...common, kind: "toolStarted", runtimeEventId: "start-2",
        toolCategory: "execute", observedAt: "2026-09-07T17:22:01.000Z" }),
      runtimeEvent(4, { ...common, kind: "toolCompleted", runtimeEventId: "end-2",
        outcome: "failed", observedAt: "2026-09-07T17:22:03.000Z" }),
    ];
  }

  // Flattens projected live-stream entries for direct lifecycle assertions.
  function toolEntries(events) {
    return [...projectAgentLiveStreams(events, {
      projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [],
      resolveAgentId: (id) => id,
    }).values()].flatMap(({ entries }) => entries);
  }
  await assertContractCase("ADR-162/UI-120/121/123/131: team activity preserves observed tool identity and canonical Task truth", () => {
    const options = { projectId: "project-1", agents: new Map([["agent-c1", "C1"], ["agent-m1", "M1"]]),
      taskTitles: new Map([["task-1", "Implement totals utility <literal>"]]) };

    const transition = (action, overrides = {}) => ({
      ...runtimeEvent(action === "create" ? 10 : 11, {}), id: `task-${action}`,
      schema: "orchestra.work-item.transitioned.v1",
      aggregate: { type: "workItem", id: "task-1", sequence: action === "create" ? 1 : 8 },
      actor: { kind: "agent", id: "agent-m1" },
      occurredAt: `2026-09-07T17:22:0${action === "create" ? 0 : 4}.500Z`,
      payload: { type: "orchestra.work-item.transitioned.v1", action, previousVersion: action === "create" ? 0 : 7,
        state: { id: "task-1", projectId: "project-1", lifecycle: action === "create" ? "BACKLOG" : "CLOSED" } },
      ...overrides,
    });
    const tools = toolLifecycles();
    const events = [...tools, transition("create"), transition("close")];
    const before = structuredClone(events);
    const result = projectTeamActivity(events, options);
    const streamOptions = { projectId: options.projectId, projectRoomChannelId: "room", projectRoomMessages: [], resolveAgentId: id => id };
    const other = runtimeEvent(13, { ...tools[0].payload, kind: "publicCommentary", messageId: "other", body: "Other profile", agentId: "agent-m1" });
    const focusedEvents = [...events, other];
    const shared = projectRuntimeStreams(focusedEvents, options.projectId, [], { team: options.agents, currentManagerId: "agent-c1" });
    assert.deepEqual(projectTeamActivity(focusedEvents, options, shared), result, "compact Chat retains all team tool lifecycles and Task transitions");
    const currentManager = { id: "agent-c1", since: tools[2].occurredAt, workItemIds: new Set() };
    const focused = projectAgentLiveStreams(focusedEvents, { ...streamOptions, currentManager }, [], shared);
    assert.deepEqual([...focused.keys()], ["agent-c1"]);
    assert.deepEqual(focused.get("agent-c1").entries.map(entry => entry.committedAt), [tools[2].occurredAt]);
    const profiles = projectAgentLiveStreams(focusedEvents, streamOptions);
    assert.ok(profiles.get("agent-m1").entries.some(entry => entry.body === "Other profile"), "on-demand history includes earlier and other profile entries");
    assert.equal(profiles.get("agent-c1").entries.length, 2);
    const idleChat = projectRuntimeStreams(focusedEvents, options.projectId, [], { team: options.agents });
    assert.equal(idleChat.entries.has("agent-m1"), false, "profile commentary stays on demand when the team is idle");
    assert.deepEqual(projectTeamActivity(focusedEvents, options, idleChat), result, "the idle Chat summary retains each rostered tool lifecycle");
    assert.deepEqual(result.entries.map(({ label, kind, status, agentName }) => ({ label, kind, status, agentName })), [
      { label: "Read project files", kind: "tool", status: "succeeded", agentName: "C1" },
      { label: "Created Task · Implement totals utility <literal>", kind: "task", status: "succeeded", agentName: "M1" },
      { label: "Command failed", kind: "tool", status: "failed", agentName: "C1" },
      { label: "Closed Task · Implement totals utility <literal>", kind: "task", status: "succeeded", agentName: "M1" },
    ]);
    assert.equal(result.projectId, "project-1");
    assert.equal(result.truncated, false);
    assert.deepEqual(projectTeamActivity([...events, ...events], options), result);
    assert.deepEqual(projectTeamActivity(structuredClone(events), options), result);
    assert.deepEqual(events, before);
    const active = projectTeamActivity(tools.slice(0, 1), options).entries[0];
    assert.equal(active.status, "working");
    assert.equal(active.activityId, result.entries[0].activityId);
    assert.equal(active.occurredAt, result.entries[0].occurredAt);
    assert.deepEqual(projectTeamActivity([], options), { projectId: "project-1", entries: [], truncated: false });
    assert.deepEqual(projectTeamActivity(events, { ...options, projectId: "other-project" }).entries, []);
    assert.deepEqual(projectTeamActivity(events, { ...options, agents: new Map() }).entries, []);
    assert.equal(projectTeamActivity(events, { ...options, taskTitles: new Map() }).entries.length, 2);
    for (const action of ["resolve", "propose_resolution", "progress", "redelivery_probe"]) {
      assert.deepEqual(projectTeamActivity([transition(action)], options).entries, []);
    }
    for (const action of ["close", "project_lead_close", "project_lead_settle_cancelled"]) {
      assert.equal(projectTeamActivity([transition(action)], options).entries[0].label,
        "Closed Task · Implement totals utility <literal>");
    }
    for (const altered of [
      { actor: { kind: "human", id: "agent-m1" } },
      { actor: { kind: "agent", id: "not-rostered" } },
      { schema: "private" }, { aggregate: { type: "private", id: "task-1" } },
      { projectFeed: { projectId: "foreign-project", position: "10" } },
      { payload: { ...transition("close").payload, state: { id: "task-1", projectId: "foreign-project", lifecycle: "CLOSED" } } },
      { payload: { ...transition("close").payload, state: { id: "foreign-task", projectId: "project-1", lifecycle: "CLOSED" } } },
      { payload: { ...transition("close").payload, state: { id: "task-1", projectId: "project-1", lifecycle: "RESOLVED" } } },
      { payload: { ...transition("create").payload, previousVersion: 1 } },
      { payload: { ...transition("close").payload, type: "private" } },
      { payload: { ...transition("close").payload, state: null } },
    ]) assert.deepEqual(projectTeamActivity([transition("close", altered)], options).entries, []);
    const claimed = runtimeEvent(99, { ...tools[0].payload, kind: "publicCommentary", messageId: "assertion",
      body: "Created a Task. Closed a Task. private-provider-output", runtimeEventId: "assertion" });
    assert.deepEqual(projectTeamActivity([claimed], options).entries, []);
    const safe = runtimeEvent(99, { ...tools[0].payload, toolDisplayName: "private-tool-name-and-arguments",
      toolCategory: "other", body: "private-provider-output", runtimeEventId: "private-tool" });
    assert.equal(projectTeamActivity([safe], options).entries[0].label, "Using an agent tool");
    assert.equal(JSON.stringify(projectTeamActivity([safe], options)).includes("private"), false);
    for (const [toolDisplayName, labels] of [
      ["Orchestra · Search project memory", ["Checking project memory", "Checked project memory", "Project memory check failed"]],
      ["Orchestra · Fetch project memory", ["Checking project memory", "Checked project memory", "Project memory check failed"]],
      ["Playwright · Navigate browser", ["Opening a browser page", "Opened a browser page", "Browser navigation failed"]],
    ]) {
      const start = { ...tools[0], payload: { ...tools[0].payload, toolDisplayName } };
      const identified = { ...start, payload: { ...start.payload, toolName: "memory_search", mcpServerName: "orchestra" } };
      const identity = toolEntries([identified, tools[1]])[0];
      assert.equal(identity.toolName, "memory_search");
      assert.equal(identity.mcpServerName, "orchestra");
      for (const [index, status] of ["working", "succeeded", "failed"].entries()) {
        const source = status === "working" ? [start]
          : [start, { ...tools[1], payload: { ...tools[1].payload, outcome: status } }];
        assert.equal(projectTeamActivity(source, options).entries[0].label, labels[index]);
        assert.equal(projectTeamActivity(source, options).entries[0].status, status);
        assert.equal(toolEntries(source)[0].toolDisplayName, toolDisplayName);
        // P10AGENTWORK-01: Orchestra's own operations are plain in Live output too; another server keeps its admitted name.
        assert.equal(toolEntries(source)[0].body, toolDisplayName.startsWith("Orchestra · ") ? labels[index]
          : status === "working" ? `Using ${toolDisplayName}` : status === "succeeded" ? `Used ${toolDisplayName}` : `${toolDisplayName} failed`);
      }
    }
    const many = Array.from({ length: 35 }, (_, index) => runtimeEvent(index + 100, {
      ...tools[0].payload, runtimeEventId: `many-${index}`, toolCallId: `many-${index}`,
      observedAt: new Date(Date.parse("2026-09-07T17:23:00.000Z") + index * 1000).toISOString(),
    }));
    const bounded = projectTeamActivity(many, options);
    assert.equal(bounded.entries.length, 32);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.entries[0].activityId, projectTeamActivity([many[3]], options).entries[0].activityId);
    assert.equal(toolEntries(many).length, 35, "the transient bound does not clip the durable stream");
    const tied = many.slice(0, 2).map((event) => ({ ...event,
      payload: { ...event.payload, observedAt: "2026-09-07T17:23:00.000Z" } }));
    assert.deepEqual(projectTeamActivity(tied, options), projectTeamActivity([...tied].reverse(), options));
    const titled = projectTeamActivity([transition("close")], { ...options, taskTitles: new Map([["task-1", ""]]) });
    assert.equal(titled.entries[0].label, "Closed a Task");
    assert.equal(projectTeamActivity([transition("create")], { ...options,
      taskTitles: new Map([["task-1", "x".repeat(1500)]]) }).entries[0].label.length, 1200);
    assert.equal(projectTeamActivity([], { ...options, sourceTruncated: true }).truncated, true);
  });

  await assertContractCase("PM-107: Project Lead continuity selects bounded typed status answers", () => {
    const claim = {
      key: "project:budget",
      kind: "budget",
      valueRef: "budget:unavailable:project-status-v1",
      evidenceRef: "project-jira:project-1:7",
      asOf: "project-feed:7",
    };
    const snapshot = {
      channelId: "project-room-channel",
      tenantId: "local",
      projectId: "project-1",
      workItemId: "project-room",
      version: 1,
      aclGeneration: 1,
      members: ["agent-m1", "local-user"],
      messages: [message({
        authorId: "agent-m1",
        managerStatusAnswer: {
          contextReceiptId: "context-7",
          contextReceiptHash: "sha256:context-7",
          statusView: {
            projectId: "project-1",
            asOf: "project-feed:7",
            claims: [claim],
          },
          observedClaims: [claim],
        },
      })],
      legalHold: false,
    };

    const room = messages => channelEvent({ ...snapshot, channelId: projectRoomChannelId("local", "project-1"), messages });
    const context = (...events) => projectManagerRoomContext(events, "local", "project-1");
    const start = message({ authorId: "local-user", authorKind: "human", journeyMode: "oneShot", body: "Build it" });
    const guided = message({ ...start, messageId: "switch", journeyMode: "guided", body: "Stop at each step" });
    const followups = Array.from({ length: 60 }, (_, index) =>
      message({ messageId: "update-" + index, authorId: "local-user", authorKind: "human", body: "One shot" }));
    const task = channelEvent({ ...snapshot, channelId: "task-channel", workItemId: "task-1", messages: [start] });
    assert.equal("journeyMode" in context(room(followups), task), false, "Task channels and chat prose cannot select a project mode");
    assert.equal(context(room([start, ...followups])).journeyMode, "oneShot", "the choice survives long chat histories");
    const model = { ...start, body: "Create a standalone turtle in Blender." };
    const continued = context(room([model, guided, ...followups]));
    assert.equal(continued.sceneBrief, true);
    assert.equal(continued.assetToolMention, "Blender");
    assert.equal(context(room([{ ...start, journeyKind: "game" }])).sceneBrief, undefined, "only the written brief suggests a guide");
    const web = context(room([{ ...start, body: "Make a Three.js globe" }]));
    assert.equal(web.sceneBrief, true);
    assert.equal(web.assetToolMention, undefined);
    const mixed = context(room([start, { ...guided, body: "Also create an editable turtle.blend for the game." }, ...followups]));
    assert.equal(mixed.assetToolMention, "Blender", "later file requirements survive chat trimming");
    assert.equal(mixed.sceneBrief, true);
    assert.doesNotMatch(JSON.stringify(mixed), /turtle/u);
    const directions = messages => projectManagerRoomContext([room(messages), task], "local", "project-1", true).creativeRequirements;
    assert.deepEqual(directions([model, ...followups]), [{ tool: "Blender", scope: "turtle", mode: "require" }]);
    assert.equal(directions([{ ...model, authorKind: "agent" }, { ...model, tombstone: {} }]), undefined);
    const fishes = { ...model, body: "Use Blender for the fish." };
    const alias = { ...guided, body: "Kaede is a koi." };
    const saved = directions([fishes, alias, ...followups]);
    const applies = (list, subjects = []) => applicableCreativeRequirements(list, "Refine Kaede's fins", subjects).map(rule => rule.tool);
    assert.deepEqual(applies(saved), ["Blender"]);
    assert.deepEqual(applies(directions([fishes, { ...alias, tombstone: {} }])), []);
    assert.deepEqual(applies(directions([fishes, { ...alias, authorKind: "agent" }])), []);
    const pin = { assetId: "asset-a", revision: 1, sha256: "a".repeat(64), purpose: "revision" };
    const library = [{ id: pin.assetId, name: "Kaede", revisions: [
      { revision: 1, path: "parts/kaede.glb", workItemId: "task:origin", sha256: pin.sha256 },
      { revision: 2, path: "parts/boat.glb", workItemId: "task:other", sha256: "b".repeat(64) },
    ] }];
    const source = { id: "task:origin", title: "Model the koi", state: "CLOSED", latestResolution: { code: "COMPLETED" }, evidence: [] };
    const linked = (binding, item = source) => projectCreativeSubjects([binding], library, [item]);
    const byPin = (binding, item) => applies(directions([fishes]), linked(binding, item));
    assert.deepEqual(projectCreativeSubjects([pin], [{ ...library[0], name: "Kaede koi" }], []), []);
    assert.deepEqual(linked(pin, { ...source, evidence: [{ quarantined: true }] }), []);
    assert.deepEqual(byPin(pin), ["Blender"], "a pinned identity links the originating Task without replaying chat");
    assert.deepEqual(byPin({ ...pin, sha256: "c".repeat(64) }), []);
    assert.deepEqual(byPin({ ...pin, revision: 2 }), []);
    assert.deepEqual(byPin({ ...pin, assetId: "asset-b" }), []);
    assert.deepEqual(byPin(pin, { ...source, evidence: [{ quarantined: true }] }), []);
    assert.deepEqual(byPin(pin, { ...source, title: "Model the koi and turtles" }), [], "ambiguous batches cannot assign a family");
    assert.deepEqual(byPin(pin, { ...source, title: "Use Godot to model the koi" }), ["Blender"], "prior titles can identify a subject, never direct tool usage");
    assert.equal(directions([model, { ...guided, body: "Blender is no longer required." }]), undefined);
    for (const excluded of [{ ...model, authorKind: "agent", authorId: "agent-m1" }, { ...model, tombstone: {} }]) {
      assert.equal(context(room([excluded])).sceneBrief, undefined);
      assert.equal(context(room([excluded])).assetToolMention, undefined);
    }
    assert.equal(context(room(followups), channelEvent({ ...snapshot, messages: [model] })).sceneBrief, undefined);
    assert.equal(context(room([start, guided, ...followups]), task).journeyMode, "guided", "the latest project choice wins");

    assert.deepEqual(context(channelEvent(snapshot)).statusAnswers, [{
      messageId: "message-1",
      committedAt: "2026-08-20T21:00:00.000Z",
      contextReceiptId: "context-7",
      contextReceiptHash: "sha256:context-7",
      statusView: {
        projectId: "project-1",
        asOf: "project-feed:7",
        claims: [claim],
      },
      observedClaims: [claim],
    }]);
    const draft = { ...snapshot, messages: [{ ...snapshot.messages[0], managerReplyDraft: {
      rootSourceMessageId: "attention:background", resultMessageId: "result:background", afterHumanMessageId: "human:latest",
    } }] };
    assert.deepEqual(context(channelEvent(draft)).statusAnswers, [],
      "an unpublished checkpoint must not become a prior answer in the conversation");
  });

  await assertContractCase("PM-123/UI-120/151/159: hidden completed replies retain full results and routing outside every public stream", () => {
    const draft = message({ messageId: "manager-result", authorId: "agent-m1",
      body: `Configure the webhook.\n${"Completed project result and evidence.\n".repeat(300)}`,
      managerReplyDraft: { rootSourceMessageId: "attention:background", resultMessageId: "manager-result", afterHumanMessageId: "human:latest" },
      managerConsultantResponses: [{ clientRef: "answer-c1", agentId: "agent-c1", workItemId: "task-1", expectedVersion: 3 }] });
    const current = message({ messageId: "current-reply", authorId: "agent-m1", body: "The webhook is configured; verification is running." });
    const snapshot = { channelId: "task-channel", tenantId: "local", projectId: "project-1", workItemId: "task-1", version: 1,
      aclGeneration: 1, members: ["agent-m1", "agent-c1"], messages: [current, draft], legalHold: false };
    const events = [channelEvent(snapshot)];
    const original = structuredClone(events);
    const options = { projectId: "project-1", projectRoomChannelId: "project-room", subjectId: "local-user",
      presentAgent: agentId => ({ displayName: agentId, logicalRole: "Agent" }), messageLimit: 1 };
    const conversations = projectTeamConversations(events, options);
    assert.deepEqual(conversations[0].messages.map(({ messageId }) => messageId), ["current-reply"]);
    assert.deepEqual(conversations[0].history, { hasEarlier: false }, "hidden checkpoints use neither chat slots nor earlier-history cursors");
    const streams = { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [draft, current],
      resolveAgentId: authorId => authorId };
    const channels = latestProjectChannels(events, "project-1");
    assert.throws(() => latestProjectChannels(events, "foreign-project"), /SIDECAR_TEAM_CONVERSATION_INVALID/);
    assert.deepEqual(projectTeamConversations([], options, channels), conversations);
    const closedThreadOptions = { ...options, closedTaskIds: new Set(["task-1"]),
      presentAgent: () => { throw new Error("A closed thread must not format messages"); } };
    assert.deepEqual(projectTeamConversations([], closedThreadOptions, channels),
      [{ ...conversations[0], messages: [], history: { hasEarlier: true } }],
      "the closed thread still opens its newest page without a cursor");
    const hiddenOnly = [{ ...channels[0], messages: [draft] }];
    assert.deepEqual(projectTeamConversations([], closedThreadOptions, hiddenOnly)[0].history,
      { hasEarlier: false }, "a hidden reply alone does not advertise a public page");
    assert.deepEqual(projectTeamConversations([], { ...options, closedTaskIds: new Set(["other-task"]) }, channels), conversations,
      "an open thread keeps its visible messages and cursor");
    assert.deepEqual(projectAgentLiveStreams([], streams, channels), projectAgentLiveStreams(events, streams));
    assert.deepEqual(projectAgentWorkNarratives([], streams, channels), projectAgentWorkNarratives(events, streams));
    assert.deepEqual(projectSubmissionMessageCoordinates([], "project-1", channels), projectSubmissionMessageCoordinates(events, "project-1"));
    assert.deepEqual(projectGitChangeMessages([], "project-1", conversations, channels), projectGitChangeMessages(events, "project-1", conversations));
    const live = projectAgentLiveStreams(events, streams).get("agent-m1").entries;
    assert.equal(live.length, 2, "the current reply is present in the project and Task contexts");
    assert.ok(live.every(entry => entry.body === current.body));
    assert.equal(projectAgentWorkNarratives(events, streams).size, 0, "a retained result is not a public process note");
    assert.deepEqual(projectGitChangeMessages(events, "project-1", [{ conversationId: "task-channel", messages: [
      { kind: "message", messageId: draft.messageId }, { kind: "message", messageId: current.messageId },
    ] }]).map(({ messageId }) => messageId), ["current-reply"], "even an outdated visible-ID index cannot expose a checkpoint");
    const blocked = message({ consultantUpdate: { kind: "blocked", workItemId: "task-1", summary: "Need the Agent's answer." } });
    assert.equal(projectTaskOwnerReports([blocked]).size, 1);
    assert.equal(projectTaskOwnerReports([blocked, draft]).size, 0, "exact subagent response custody still clears an answered blocker");
    assert.deepEqual(events, original, "presentation must retain canonical completed output and its exact routing");
    assert.ok(snapshot.messages[1].body.length > 4096, "a hidden result retains more than a public process note permits");
    assert.deepEqual(snapshot.messages[1].managerConsultantResponses, draft.managerConsultantResponses);
  });

  await assertContractCase("UI-153/159: narratives contain only typed, committed public process notes", () => {
    const taskChannel = {
      channelId: "task-channel",
      tenantId: "local",
      projectId: "project-1",
      workItemId: "task-1",
      version: 1,
      aclGeneration: 1,
      members: ["agent-m1", "agent-c1"],
      messages: [
        progressMessage(),
        message({
          messageId: "human-message",
          authorId: "local-user",
          authorKind: "human",
          body: "Can you share private reasoning?",
        }),
        message({
          messageId: "removed-message",
          body: undefined,
          tombstone: {
            actorId: "local-user",
            reason: "policy",
            deletedAt: "2026-08-20T21:01:00.000Z",
          },
        }),
      ],
      legalHold: false,
    };
    const narratives = projectAgentWorkNarratives(
      [channelEvent(taskChannel)],
      {
        projectId: "project-1",
        projectRoomChannelId: "project-room",
        projectRoomMessages: [
          message({
            messageId: "manager-note",
            authorId: "agent-m1",
            committedAt: "2026-08-20T20:59:00.000Z",
            body: "I split the request into one independently owned outcome.",
          }),
          message({
            messageId: "manager-intent",
            authorId: "agent-m1",
            committedAt: "2026-08-20T20:59:30.000Z",
            body: "I will assign the independently owned outcome to C1.",
            publicProcessNote: {
              kind: "managerIntent",
              summary: "I will assign the independently owned outcome to C1.",
            },
          }),
          message({
            messageId: "submission",
            body: "Candidate result submitted: @manager The result is ready.",
            consultantUpdate: {
              workItemId: "task-1",
              kind: "submission",
              summary: "The result is ready.",
            },
          }),
        ],
        resolveAgentId: (authorId) => authorId,
      },
    );

    assert.deepEqual(narratives.get("agent-m1"), {
      entries: [
        {
          narrativeId: narrativeId("project-room", "manager-intent"),
          committedAt: "2026-08-20T20:59:30.000Z",
          body: "I will assign the independently owned outcome to C1.",
          source: "projectChat",
        },
      ],
      truncated: false,
    });
    assert.deepEqual(narratives.get("agent-c1"), {
      entries: [
        {
          narrativeId: narrativeId("task-channel", "message-1"),
          committedAt: "2026-08-20T21:00:00.000Z",
          body: "I checked the implementation and found one focus issue.",
          source: "taskChat",
          workItemId: "task-1",
        },
      ],
      truncated: false,
    });
    assert.equal(narratives.has("local-user"), false);
  });

  await assertContractCase("ADR-091/UI-151/153/159: live streams combine committed model output and work notes", () => {
    const taskChannel = {
      channelId: "task-channel",
      tenantId: "local",
      projectId: "project-1",
      workItemId: "task-1",
      version: 1,
      aclGeneration: 1,
      members: ["agent-m1", "agent-c1"],
      messages: [
        progressMessage(),
        message({
          messageId: "removed-message",
          body: undefined,
          tombstone: {
            actorId: "local-user",
            reason: "policy",
            deletedAt: "2026-08-20T21:01:00.000Z",
          },
        }),
      ],
      legalHold: false,
    };
    const streams = projectAgentLiveStreams([channelEvent(taskChannel)], {
      projectId: "project-1",
      projectRoomChannelId: "project-room",
      projectRoomMessages: [
        message({
          messageId: "manager-output",
          authorId: "agent-m1",
          committedAt: "2026-08-20T20:59:00.000Z",
          body: "I have a plan and will start with the highest-risk requirement.",
        }),
        message({
          messageId: "manager-intent",
          authorId: "agent-m1",
          committedAt: "2026-08-20T20:59:30.000Z",
          body: "I will assign the bounded outcome to C1.",
          publicProcessNote: {
            kind: "managerIntent",
            summary: "I will assign the bounded outcome to C1.",
          },
        }),
        message({
          messageId: "submission",
          committedAt: "2026-08-20T21:01:00.000Z",
          body: "Candidate result submitted: @manager The result is ready.",
          consultantUpdate: {
            workItemId: "task-1",
            kind: "submission",
            summary: "The result is ready.",
          },
        }),
        message({
          messageId: "human-message",
          authorId: "local-user",
          authorKind: "human",
          body: "Show me the result.",
        }),
      ],
      resolveAgentId: (authorId) =>
        authorId === "local-user" ? undefined : authorId,
    });

    assert.deepEqual(streams.get("agent-m1"), {
      entries: [
        {
          streamId: streamId("project-room", "manager-output"),
          committedAt: "2026-08-20T20:59:00.000Z",
          kind: "modelOutput",
          body: "I have a plan and will start with the highest-risk requirement.",
          source: "projectChat",
          agentId: "agent-m1",
        },
        {
          streamId: streamId("project-room", "manager-intent"),
          committedAt: "2026-08-20T20:59:30.000Z",
          kind: "workNote",
          body: "I will assign the bounded outcome to C1.",
          source: "projectChat",
          agentId: "agent-m1",
        },
      ],
      truncated: false,
    });
    assert.deepEqual(streams.get("agent-c1"), {
      entries: [
        {
          streamId: streamId("task-channel", "message-1"),
          committedAt: "2026-08-20T21:00:00.000Z",
          kind: "workNote",
          body: "I checked the implementation and found one focus issue.",
          source: "taskChat",
          workItemId: "task-1",
          agentId: "agent-c1",
        },
        {
          streamId: streamId("project-room", "submission"),
          committedAt: "2026-08-20T21:01:00.000Z",
          kind: "modelOutput",
          body: "Candidate result submitted: @manager The result is ready.",
          source: "projectChat",
          agentId: "agent-c1",
        },
      ],
      truncated: false,
    });
    assert.equal(streams.has("local-user"), false);
  });

  await assertContractCase("ADR-092/099/UI-120/151: explicit commentary and detailed tool progress interleave safely", () => {
    const common = {
      agentId: "agent-m1",
      sessionId: "session-1",
      workItemId: "manager-1",
      inputId: "input-1",
    };
    const streams = projectAgentLiveStreams([
      runtimeEvent(1, {
        ...common,
        kind: "publicCommentary",
        runtimeEventId: "commentary-event-1",
        messageId: "commentary-1",
        body: "I isolated the stale acceptance fence and am checking the retry.",
        observedAt: "2026-08-21T17:00:00.000Z",
      }),
      runtimeEvent(2, {
        ...common,
        kind: "toolStarted",
        runtimeEventId: "tool-started-1",
        toolCallId: "tool-call-1",
        toolCategory: "execute",
        toolDisplayName: "npm test",
        observedAt: "2026-08-21T17:00:01.000Z",
      }),
      runtimeEvent(3, {
        ...common,
        kind: "toolCompleted",
        runtimeEventId: "tool-completed-1",
        toolCallId: "tool-call-1",
        outcome: "succeeded",
        observedAt: "2026-08-21T17:00:02.000Z",
      }),
      runtimeEvent(4, {
        ...common,
        kind: "toolStarted",
        runtimeEventId: "tool-started-2",
        toolCallId: "tool-call-2",
        toolCategory: "read",
        toolDisplayName: "Project file read",
        observedAt: "2026-08-21T17:00:02.500Z",
      }),
      runtimeEvent(5, {
        ...common,
        kind: "turnCompleted",
        runtimeEventId: "turn-completed-1",
        observedAt: "2026-08-21T17:00:03.000Z",
      }),
      runtimeEvent(6, {
        ...common,
        kind: "providerThought",
        runtimeEventId: "private-thought-1",
        body: "hidden chain of thought",
        observedAt: "2026-08-21T17:00:04.000Z",
      }),
    ], {
      projectId: "project-1",
      projectRoomChannelId: "project-room",
      projectRoomMessages: [],
      resolveAgentId: (authorId) => authorId,
    });

    assert.deepEqual(streams.get("agent-m1"), {
      entries: [
        {
          streamId: runtimeId("commentary", "commentary-event-1"),
          committedAt: "2026-08-21T17:00:00.000Z",
          kind: "publicCommentary",
          body: "I isolated the stale acceptance fence and am checking the retry.",
          source: "runtime",
          workItemId: "manager-1",
          agentId: "agent-m1",
          provisional: true,
          status: "succeeded",
        },
        {
          streamId: runtimeId("tool", "agent-m1\0session-1\0input-1\0tool-call-1"),
          committedAt: "2026-08-21T17:00:01.000Z",
          kind: "toolActivity",
          body: "Ran commands",
          source: "runtime",
          workItemId: "manager-1",
          agentId: "agent-m1",
          provisional: true,
          status: "succeeded",
          toolCategory: "execute",
          toolDisplayName: "npm test",
          durationMs: 1_000,
          toolGroupId: runtimeId("tool", "agent-m1\0session-1\0input-1\0tool-call-1"),
          toolGroup: { summary: "2 tool calls", toolCount: 2, failedCount: 0, runningCount: 0 },
        },
        {
          streamId: runtimeId("tool", "agent-m1\0session-1\0input-1\0tool-call-2"),
          committedAt: "2026-08-21T17:00:02.500Z",
          kind: "toolActivity",
          body: "Read project files",
          source: "runtime",
          workItemId: "manager-1",
          agentId: "agent-m1",
          provisional: true,
          status: "succeeded",
          toolCategory: "read",
          toolDisplayName: "Project file read",
          durationMs: 500,
          toolGroupId: runtimeId("tool", "agent-m1\0session-1\0input-1\0tool-call-1"),
        },
      ],
      truncated: false,
    });
    assert.equal(
      JSON.stringify([...streams.values()]).includes("hidden chain of thought"),
      false,
    );
  });

  await assertContractCase("P10UX-34/UI-120/121: reused tool IDs retain distinct lifecycles, outcomes and durations", () => {
    const events = toolLifecycles();
    const first = toolEntries(events.slice(0, 2));
    const duringSecond = toolEntries(events.slice(0, 3));
    const complete = toolEntries(events);
    assert.equal(complete.length, 2);
    assert.equal(new Set(complete.map(({ streamId }) => streamId)).size, 2);
    assert.deepEqual(complete.map(({ status, durationMs, toolCategory }) =>
      ({ status, durationMs, toolCategory })), [
      { status: "succeeded", durationMs: 20, toolCategory: "read" },
      { status: "failed", durationMs: 2_000, toolCategory: "execute" },
    ]);
    assert.deepEqual(complete[0], { ...first[0], toolGroupId: first[0].streamId,
      toolGroup: { summary: "2 tool calls · 1 failed", toolCount: 2, failedCount: 1, runningCount: 0 } });
    assert.deepEqual(duringSecond[0].toolGroup,
      { summary: "2 tool calls · 1 running", toolCount: 2, failedCount: 0, runningCount: 1 });
    assert.equal(complete[1].streamId, duringSecond[1].streamId);
    assert.equal(duringSecond[1].status, "working");
    assert.equal(duringSecond[1].durationMs, undefined);
    assert.deepEqual(toolEntries(events), complete);
  });

  await assertContractCase("DIAGNOSTICS.md/UI-121: a failed call's card carries its reason; one the projection cannot admit is dropped, never the call", () => {
    const [start, , , end] = toolLifecycles();
    const failure = { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 };
    const ended = (payload) => ({ ...end, payload: { ...end.payload, ...payload } });
    const [card] = toolEntries([start, ended({ failure })]);
    assert.deepEqual([card.status, card.toolFailure], ["failed", failure]);
    for (const malformed of [{ reasonCode: "lowercase" }, { ...failure, field: "diagram nodes" }, { ...failure, issues: 0 }, { ...failure, value: "x" }]) {
      const [kept] = toolEntries([start, ended({ failure: malformed })]);
      assert.deepEqual([kept.status, kept.toolFailure], ["failed", undefined], JSON.stringify(malformed));
    }
    const [succeeded] = toolEntries([start, ended({ outcome: "succeeded", failure })]);
    assert.deepEqual([succeeded.status, succeeded.toolFailure], ["succeeded", undefined]);
  });

  await assertContractCase("P10UX-45/UI-121/123: MCP status is reconstructed from each matched lifecycle, never from commentary", () => {
    const families = [
      ["Browser", "Using the browser", "Used the browser", "Browser tool failed"],
      ["Memory MCP", "Using Memory MCP", "Used Memory MCP", "Memory MCP tool failed"],
      ["Code Inspection", "Using Code Inspection", "Used Code Inspection", "Code Inspection tool failed"],
      ["Code Analysis", "Using Code Analysis", "Used Code Analysis", "Code Analysis tool failed"],
      ["MCP tool", "Using an MCP tool", "Used an MCP tool", "MCP tool failed"],
      ["Command execution", "Running commands", "Ran commands", "Command failed"],
      // P10AGENTWORK-01: Orchestra's own operations read as plain sentences; other servers keep their admitted names.
      ["Orchestra · Search project corpus", "Searching project sources", "Searched project sources", "Source search failed"],
      ["Orchestra · Fetch project corpus reference", "Reading a project source", "Read a project source", "Source read failed"],
      ["Orchestra · Verify repository reference", "Checking a code reference", "Checked a code reference", "Code reference check failed"],
      ["Orchestra · Search project memory", "Checking project memory", "Checked project memory", "Project memory check failed"],
      ["Orchestra · Save working-set checkpoint", "Saving work in progress", "Saved work in progress", "Saving work in progress failed"],
      ["Orchestra · Submit Task completion", "Handing in the result", "Handed in the result", "Handing in the result failed"],
      ["Orchestra · Report Task blocker", "Reporting a blocker to the Agent", "Reported a blocker to the Agent", "Blocker report failed"],
      ["Orchestra · Ask Task question", "Asking the Agent a question", "Asked the Agent a question", "Question to the Agent failed"],
      ["Orchestra · Check technical inbox", "Checking teammates' questions", "Checked teammates' questions",
        "Checking teammates' questions failed"],
      ["Orchestra · Read deliberation", "Reading the team discussion", "Read the team discussion", "Team discussion read failed"],
      ...["Playwright · Navigate browser", "Serena · Find code symbol", "Semgrep · Scan code"]
        .map((name) => [name, `Using ${name}`, `Used ${name}`, `${name} failed`]),
      ["Orchestra · unknown operation", "Running commands", "Ran commands", "Command failed"],
    ];
    for (const [toolDisplayName, using, used, failed] of families) {
      const start = runtimeEvent(1, {
        agentId: "agent-c1", sessionId: "session-1", inputId: "input-1", workItemId: "task-1",
        kind: "toolStarted", runtimeEventId: "start-1", toolCallId: "call-1",
        toolCategory: "execute", toolDisplayName, observedAt: "2026-09-08T17:00:00.000Z",
      });

      const end = (outcome) => runtimeEvent(2, {
        ...start.payload, kind: "toolCompleted", runtimeEventId: "end-1", toolDisplayName: undefined,
        observedAt: "2026-09-08T17:00:01.500Z", outcome,
      });
      const active = toolEntries([start]);
      assert.equal(active[0].body, using);
      assert.equal(active[0].status, "working");
      assert.equal(active[0].durationMs, undefined);
      for (const [outcome, label] of [["succeeded", used], ["failed", failed]]) {
        const history = [start, end(outcome)];
        const rows = toolEntries(history);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].streamId, active[0].streamId);
        assert.equal(rows[0].body, label);
        assert.equal(rows[0].status, outcome);
        assert.equal(rows[0].durationMs, 1_500);
        assert.equal(rows[0].toolDisplayName, toolDisplayName);
        assert.deepEqual(toolEntries(structuredClone(history)), rows);
        assert.deepEqual(toolEntries([...history, ...history]), rows);
      }
      assert.deepEqual(toolEntries([end("succeeded")]), []);
    }
    // P10AGENTWORK-01: a validated identity on Orchestra's reserved server reads as its sentence, for subagent and Agent tools alike;
    // an Orchestra tool without one says so plainly, and another server's identity is kept as it was.
    for (const [toolName, mcpServerName, using, used, failed] of [
      ["notify_blocked", "orchestra", "Reporting a blocker to the Agent", "Reported a blocker to the Agent", "Blocker report failed"],
      ["delegate_work", "orchestra", "Handing out Tasks", "Handed out Tasks", "Handing out Tasks failed"],
      ["get_project_context", "orchestra", "Checking project status", "Checked project status", "Project status check failed"],
      ["read_project_context", "orchestra", "Reading project records", "Read project records", "Reading project records failed"],
      ["design_screenshot", "orchestra", "Looking at a design screen", "Looked at a design screen", "Design screen failed"],
      ["a_future_tool", "orchestra", "Using an Orchestra tool", "Used an Orchestra tool", "Orchestra tool failed"],
      ["create_issue", "github", "Using github.create_issue", "Used github.create_issue", "github.create_issue failed"],
      ["notify_blocked", undefined, "Using notify_blocked", "Used notify_blocked", "notify_blocked failed"],
    ]) {
      const start = runtimeEvent(1, {
        agentId: "agent-c1", sessionId: "session-1", inputId: "input-1", workItemId: "task-1", kind: "toolStarted",
        runtimeEventId: "start-1", toolCallId: "call-1", toolCategory: "other", toolName,
        ...(mcpServerName === undefined ? {} : { mcpServerName }), observedAt: "2026-09-08T17:00:00.000Z",
      });
      const end = (outcome) => runtimeEvent(2, { ...start.payload, kind: "toolCompleted", runtimeEventId: "end-1",
        observedAt: "2026-09-08T17:00:01.500Z", outcome });
      assert.deepEqual([toolEntries([start])[0].body, toolEntries([start, end("succeeded")])[0].body,
        toolEntries([start, end("failed")])[0].body], [using, used, failed], `${mcpServerName}.${toolName}`);
      assert.deepEqual([toolEntries([start])[0].toolName, toolEntries([start])[0].mcpServerName], [toolName, mcpServerName]);
    }
    const textOnly = runtimeEvent(1, {
      agentId: "agent-c1", sessionId: "session-1", inputId: "input-1", workItemId: "task-1",
      kind: "publicCommentary", runtimeEventId: "text-1", messageId: "text-1",
      body: "Used the browser. Used Memory MCP.", observedAt: "2026-09-08T17:00:00.000Z",
    });
    assert.equal(toolEntries([textOnly]).some(({ kind }) => kind === "toolActivity"), false);
  });

  await assertContractCase("P10UX-45/UI-121: consecutive groups preserve every call, failure, live update and bounded tail", () => {
    const events = toolLifecycles();

    const start = (sequence) => runtimeEvent(sequence, { ...events[0].payload,
      runtimeEventId: `group-start-${sequence}`, toolCallId: `group-call-${sequence}`,
      observedAt: new Date(Date.parse("2026-09-07T17:23:00.000Z") + sequence * 1000).toISOString() });
    assert.deepEqual(toolEntries([]), []);
    assert.equal(toolEntries(events.slice(0, 1))[0].toolGroup, undefined);
    const initial = toolEntries(events);
    const growingEvents = [...events, start(5)];
    const growing = toolEntries(growingEvents);
    assert.equal(growing.length, 3);
    assert.deepEqual(growing.map(({ streamId, toolGroupId }) => toolGroupId),
      [initial[0].streamId, initial[0].streamId, initial[0].streamId]);
    assert.deepEqual(growing[0].toolGroup,
      { summary: "3 tool calls · 1 running · 1 failed", toolCount: 3, runningCount: 1, failedCount: 1 });
    assert.equal(growing.slice(1).some(({ toolGroup }) => toolGroup !== undefined), false);
    assert.deepEqual(growing.map(({ body }) => body), ["Read project files", "Command failed", "Reading project files"]);
    assert.deepEqual(toolEntries([...growingEvents, ...growingEvents]), growing);
    assert.deepEqual(toolEntries(structuredClone(growingEvents)), growing);
    const many = Array.from({ length: 125 }, (_, index) => start(index + 10));
    const bounded = projectAgentLiveStreams(many, { projectId: "project-1",
      projectRoomChannelId: "project-room", projectRoomMessages: [], resolveAgentId: (id) => id }).get("agent-c1");
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.entries.length, 120);
    assert.deepEqual(bounded.entries[0].toolGroup,
      { summary: "120 tool calls · 120 running", toolCount: 120, runningCount: 120, failedCount: 0 });
    assert.equal(bounded.entries[0].streamId, toolEntries([many[5]])[0].streamId);
    assert.ok(bounded.entries.every(({ toolGroupId }) => toolGroupId === bounded.entries[0].streamId));
  });

  await assertContractCase("P10UX-45/UI-121: messages, runtime notices and exact execution boundaries split groups", () => {
    const events = toolLifecycles();
    for (const kind of ["publicCommentary", "assistantVisibleDelta", "connectionStatus"]) {
      const boundary = runtimeEvent(2, { ...events[0].payload, kind,
        runtimeEventId: `boundary-${kind}`, messageId: `boundary-${kind}`, runtimeSequence: 5,
        body: "A visible boundary", connectionStatus: "restored", reasonCode: "PROVIDER_STREAM_DISCONNECTED",
        observedAt: "2026-09-07T17:22:00.500Z" });
      const entries = toolEntries([...events.map((event) => ({ ...event,
        payload: { ...event.payload, runtimeSequence: event.payload.runtimeSequence * 2 } })), boundary]);
      assert.equal(entries.length, 3);
      assert.ok(entries.every(({ toolGroupId, toolGroup }) => toolGroupId === undefined && toolGroup === undefined));
      assert.equal(entries[0].status, "succeeded");
      assert.equal(entries[2].status, "failed");
    }
    for (const publicProcessNote of [undefined, { kind: "consultantProgress", summary: "Work note boundary" }]) {
      const entries = projectAgentLiveStreams(events, { projectId: "project-1",
        projectRoomChannelId: "project-room", resolveAgentId: (id) => id,
        projectRoomMessages: [message({ committedAt: "2026-09-07T17:22:00.500Z", publicProcessNote })],
      }).get("agent-c1").entries;
      assert.equal(entries.length, 3);
      assert.equal(entries[1].kind, publicProcessNote === undefined ? "modelOutput" : "workNote");
      assert.ok(entries.every(({ toolGroupId }) => toolGroupId === undefined));
    }
    for (const field of ["agentId", "sessionId", "inputId", "workItemId"]) {
      const separated = events.map((event, index) => index < 2 ? event : {
        ...event, payload: { ...event.payload, [field]: `other-${field}` },
      });
      const entries = toolEntries(separated);
      assert.equal(entries.length, 2);
      assert.ok(entries.every(({ toolGroupId }) => toolGroupId === undefined));
    }
    const foreign = events.map((event) => ({ ...event, projectFeed: { ...event.projectFeed, projectId: "other-project" } }));
    assert.deepEqual(toolEntries([...events, ...foreign]), toolEntries(events));
  });

  await assertContractCase("P10UX-34/UI-120/121: replayed old tool events cannot reopen or complete a later lifecycle", () => {
    const events = toolLifecycles();
    assert.deepEqual(toolEntries([
      events[0], events[0], events[1], events[2], events[0], events[1], events[3], ...events,
    ]), toolEntries(events));
    const duplicateStart = structuredClone(events[0]);
    duplicateStart.payload.runtimeEventId = "repeated-active-start";
    assert.deepEqual(toolEntries([events[0], duplicateStart, ...events.slice(1)]), toolEntries(events));
  });

  await assertContractCase("P10UX-34/UI-121: turn terminal closes only the unfinished reused tool lifecycle", () => {
    const events = toolLifecycles();
    const terminal = runtimeEvent(4, {
      ...events[0].payload, kind: "turnFailed", runtimeEventId: "turn-terminal",
      observedAt: "2026-09-07T17:22:05.000Z",
    });
    const entries = toolEntries([...events.slice(0, 3), terminal]);
    assert.deepEqual(entries.map(({ status, durationMs }) => ({ status, durationMs })), [
      { status: "succeeded", durationMs: 20 },
      { status: "failed", durationMs: 4_000 },
    ]);
  });

  await assertContractCase("P10UX-34/UI-120: tool lifecycle identity is isolated by agent, session and input", () => {
    const events = toolLifecycles();
    for (const field of ["agentId", "sessionId", "inputId"]) {
      const other = events.map((event) => ({ ...event, payload: {
        ...event.payload, [field]: `other-${field}`,
      } }));
      const entries = toolEntries([...events, ...other]);
      assert.equal(entries.length, 4);
      assert.equal(new Set(entries.map(({ streamId }) => streamId)).size, 4);
      assert.deepEqual(entries.filter(({ status }) => status === "failed").length, 2);
    }
  });

  await assertContractCase("P10RT-09/UI-121: provider reconnects are fixed runtime labels, never agent commentary", () => {
    const common = { agentId: "agent-m1", sessionId: "session-1", workItemId: "manager-1",
      inputId: "input-1", kind: "connectionStatus", reasonCode: "PROVIDER_STREAM_DISCONNECTED",
      body: "private-provider-message", observedAt: "2026-09-05T21:53:46.000Z" };
    const streams = projectAgentLiveStreams([
      runtimeEvent(1, { ...common, runtimeEventId: "retry-1", connectionStatus: "retrying" }),
      runtimeEvent(2, { ...common, runtimeEventId: "restored-1", connectionStatus: "restored" }),
      runtimeEvent(3, { ...common, runtimeEventId: "invalid-1", connectionStatus: "private" }),
      runtimeEvent(4, { ...common, runtimeEventId: "invalid-2", connectionStatus: ["retrying"] }),
      runtimeEvent(5, { ...common, runtimeEventId: "invalid-3", connectionStatus: "retrying", reasonCode: ["PROVIDER_STREAM_DISCONNECTED"] }),
    ], { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [],
      resolveAgentId: (id) => id });
    const entries = streams.get("agent-m1").entries;
    assert.deepEqual(entries.map(({ kind, body, status }) => ({ kind, body, status })), [
      { kind: "runtimeStatus", body: "Provider connection interrupted; reconnecting. No final response has been received.", status: "working" },
      { kind: "runtimeStatus", body: "Provider response stream resumed.", status: "working" },
    ]);
    assert.ok(entries.every(({ source, provisional }) => source === "runtime" && provisional === true));
    assert.equal(JSON.stringify(entries).includes("private"), false);
  });

  await assertContractCase("ADR-097/UI-165: assistant-visible chunks are ordered and isolated from thought or protocol", () => {
    const common = {
      agentId: "agent-c1",
      sessionId: "session-visible",
      workItemId: "task-visible",
      inputId: "input-visible",
      messageId: "answer-visible",
      kind: "assistantVisibleDelta",
      observedAt: "2026-08-24T18:00:00.000Z",
    };
    const streams = projectAgentLiveStreams([
      runtimeEvent(2, {
        ...common,
        runtimeEventId: "visible-2",
        runtimeSequence: 4,
        body: "world",
      }),
      runtimeEvent(1, {
        ...common,
        runtimeEventId: "visible-1",
        runtimeSequence: 2,
        body: "Hello ",
      }),
      runtimeEvent(3, {
        ...common,
        kind: "providerThought",
        runtimeEventId: "thought-1",
        runtimeSequence: 3,
        body: "private reasoning",
      }),
      runtimeEvent(4, {
        ...common,
        kind: "turnCompleted",
        runtimeEventId: "completed-1",
        runtimeSequence: 5,
      }),
    ], {
      projectId: "project-1",
      projectRoomChannelId: "project-room",
      projectRoomMessages: [],
      resolveAgentId: (authorId) => authorId,
    });

    const visible = streams.get("agent-c1").entries.filter(
      ({ kind }) => kind === "assistantVisible",
    );
    assert.deepEqual(visible, [{
      streamId: runtimeId(
        "visible",
        "agent-c1\0session-visible\0input-visible\0answer-visible",
      ),
      committedAt: "2026-08-24T18:00:00.000Z",
      kind: "assistantVisible",
      body: "Hello world",
      source: "runtime",
      workItemId: "task-visible",
      agentId: "agent-c1",
      provisional: true,
      status: "succeeded",
    }]);
    assert.equal(JSON.stringify(streams).includes("private reasoning"), false);
  });

  await assertContractCase("ADR-097/UI-152/165: assistant-visible output retains a marked bounded tail", () => {
    const common = {
      agentId: "agent-c1",
      sessionId: "session-bounded",
      workItemId: "task-bounded",
      inputId: "input-bounded",
      messageId: "answer-bounded",
      kind: "assistantVisibleDelta",
      observedAt: "2026-08-24T18:10:00.000Z",
    };
    const streams = projectAgentLiveStreams([
      runtimeEvent(1, {
        ...common,
        runtimeEventId: "bounded-1",
        body: "A".repeat(15_000),
      }),
      runtimeEvent(2, {
        ...common,
        runtimeEventId: "bounded-2",
        body: "B".repeat(15_000),
      }),
    ], {
      projectId: "project-1",
      projectRoomChannelId: "project-room",
      projectRoomMessages: [],
      resolveAgentId: (authorId) => authorId,
    });

    const [visible] = streams.get("agent-c1").entries;
    assert.equal(visible.kind, "assistantVisible");
    assert.equal(visible.body.length, 24_000);
    assert.equal(visible.body.endsWith("B".repeat(15_000)), true);
    assert.equal(visible.truncated, true);
    assert.equal(visible.status, "working");
    const busy = projectAgentLiveStreams([
      runtimeEvent(1, { ...common, runtimeEventId: "first-visible", body: "Work is underway." }),
      runtimeEvent(2, { ...common, runtimeEventId: "first-commentary", kind: "publicCommentary", body: "Checking the result." }),
      ...Array.from({ length: 130 }, (_, index) => runtimeEvent(index + 3, {
        ...common, kind: "toolStarted", runtimeEventId: "busy-" + index, toolCallId: "tool-" + index,
        toolCategory: "execute", toolDisplayName: "Ran commands",
        observedAt: "2026-08-24T18:11:00.000Z",
      })),
    ], { projectId: "project-1", projectRoomChannelId: "project-room", projectRoomMessages: [],
      resolveAgentId: id => id }).get("agent-c1");
    assert.equal(busy.truncated, true);
    // ADR-297: tool calls keep the 120-entry bound; messages have their own.
    assert.ok(busy.entries.filter(entry => entry.kind === "toolActivity").length <= 120);
    assert.ok(busy.entries.length <= 180);
    assert.ok(busy.entries.some(entry => entry.kind === "assistantVisible" && entry.body === "Work is underway."));
    assert.ok(busy.entries.some(entry => entry.kind === "publicCommentary" && entry.body === "Checking the result."));
  });

  await assertContractCase("ADR-375/UI-120/NFR-PERF-001: the cockpit carries closed Tasks as summaries and their threads empty, within the app's counts and bytes", () => {
    const task = (id, state, extra = {}) => ({ id, version: 2, key: `TASK-${id}`, level: "task", title: `Task ${id}`, description: "x".repeat(400),
      kind: "implementation", workKind: "implementation", priority: "P1", state, waitKind: "NONE", attention: "NORMAL", waitReason: null,
      reconciliationRequired: false, assignedTo: { kind: "agent", id: "worker.sub-1" }, assignedBy: null, parentId: null, iterationId: null,
      dependencyWorkItemIds: [], hierarchyStatus: "linked", progress: { completed: 0, total: 1, percent: 0 },
      executionContract: { action: "work", acceptanceCriteria: ["Works"], evidenceRequirements: ["Proof"], stopCondition: "Done" },
      checks: [], evidence: [], submissions: [{ id: `submission-${id}`, summary: "y".repeat(400), artifactRefs: ["a.ts"], checkRefs: [],
        evidenceRefs: [], risks: [], submittedAt: "2026-10-07T10:00:00.000Z" }], resolutionProposal: null,
      latestResolution: { code: "COMPLETED", summary: "Accepted.", evidenceIds: [], checkVersions: {} }, ...extra });
    const thread = (workItemId, messages) => ({ conversationId: `channel-${workItemId}`, workItemId, workItemRoute: `/project/p/item/${workItemId}`,
      threadRoute: `/project/p/channel/channel-${workItemId}`, participantIds: [], messages: Array.from({ length: messages }, (_, index) => ({
        kind: "message", messageId: `${workItemId}-m${index}`, body: "z".repeat(200) })), history: { hasEarlier: false } });
    const items = [task("open", "IN_PROGRESS"), task("old", "CLOSED"), task("mid", "CANCELLED"), task("new", "CLOSED")];
    const conversations = [thread("open", 3), thread("old", 2), thread("mid", 0), thread("new", 4)];
    const stateSince = new Map([["old", "2026-10-01T00:00:00.000Z"], ["mid", "2026-10-02T00:00:00.000Z"], ["new", "2026-10-03T00:00:00.000Z"]]);
    const lazy = lazyCockpitWork({ items, conversations, stateSince });
    const compact = lazyCockpitWork({ items, conversations, stateSince, includeClosedTasks: false });
    assert.equal(compact.closedTaskCount, 3, "closed and cancelled count before window limits");
    assert.deepEqual(compact.items, [items[0]], "Chat keeps actionable rows whole");
    assert.deepEqual(compact.conversations, lazy.conversations, "Task thread headers and cursors survive an independent history selection");
    assert.equal(compact.omittedTasks, 0, "an unrequested history is not a size truncation");
    assert.deepEqual(lazy.items[0], items[0], "an open Task travels whole");
    assert.deepEqual(lazy.items.slice(1).map(({ detail, description, executionContract, submissions, latestResolution }) =>
      ({ detail, description, executionContract, submissions, latestResolution })),
    Array(3).fill({ detail: "summary", description: "", executionContract: null, submissions: [], latestResolution: null }));
    assert.deepEqual(lazy.items.map(({ id, state, title }) => [id, state, title]), items.map(({ id, state, title }) => [id, state, title]));
    assert.deepEqual(lazy.conversations.map(({ messages, history }) => [messages.length, history]),
      [[3, { hasEarlier: false }], [0, { hasEarlier: true }], [0, { hasEarlier: false }], [0, { hasEarlier: true }]]);
    assert.deepEqual([lazy.omittedTasks, lazy.omittedConversations], [0, 0]);
    // Past the app's counts, the oldest closed Tasks go first, with their threads; open work always stays.
    const capped = lazyCockpitWork({ items, conversations, stateSince, maxItems: 2, maxConversations: 2 });
    assert.deepEqual(capped.items.map(({ id }) => id), ["open", "new"]);
    assert.deepEqual(capped.conversations.map(({ workItemId }) => workItemId), ["open", "new"]);
    assert.deepEqual([capped.omittedTasks, capped.omittedConversations], [2, 2]);
    const threadsOnly = lazyCockpitWork({ items, conversations, stateSince, maxConversations: 3 });
    assert.deepEqual(threadsOnly.conversations.map(({ workItemId }) => workItemId), ["open", "mid", "new"], "the oldest closed thread goes first");
    assert.equal(threadsOnly.items.length, 4);

    // ADR-375 counts never refuse a project: keep every open row through the producer and public wire parser.
    const openStates = ["BACKLOG", "READY", "CLAIMED", "IN_PROGRESS", "VERIFYING", "RESOLVED"];
    const openTasks = Array.from({ length: 5001 }, (_, index) => task(`open-${index}`, openStates[index % openStates.length],
      { description: "", executionContract: null, submissions: [], latestResolution: null }));
    const manyOpen = lazyCockpitWork({ items: [...openTasks, task("closed-extra", "CLOSED")], conversations: [], stateSince: new Map() });
    assert.equal(manyOpen.items.length, 5001, "every open Task stays even beyond the historical row cap");
    assert.equal(manyOpen.omittedTasks, 1, "closed history goes before any open Task");
    const projectView = workHierarchy => ({
      scope: { organization: "Acme", environment: "Development", projectId: "project-1", projectName: "Orchestra",
        dataClassification: "internal", authorizationGeneration: "auth-1" },
      projects: [{ id: "project-1", name: "Orchestra", attentionCount: 0 }], registryVersion: 1, projectRevision: 1,
      loadedProjectId: "project-1", channels: [{ id: "project-room", name: "Project room", kind: "projectRoom", unreadCount: 0, needsDecisionCount: 0 }],
      selectedChannelId: "project-room", selectedChannelVersion: 1, crossProjectAttentionCount: 0,
      committed: [], provisional: [], phases: [], now: "2026-10-14T12:00:00.000Z",
      brief: { projectId: "project-1", asOf: "2026-10-14T12:00:00.000Z", segments: [], dropped: [], stale: false },
      intervention: { outcome: { status: "idle" } }, availableInterventions: [],
      dashboard: { cards: [], queue: [], totalAttentionCount: 0 }, workHierarchy,
    });
    const populated = projectView({ asOfPosition: "9", truncated: manyOpen.omittedTasks > 0, items: manyOpen.items });
    const scoped = { ...projectView({ asOfPosition: "9", truncated: false, items: compact.items, closedTaskCount: compact.closedTaskCount }),
      loadedViews: ["workHistory", "agentHistory"] };
    assert.equal(parseCockpitProjection(scoped).workHierarchy.closedTaskCount, 3);
    assert.throws(() => parseCockpitProjection({ ...scoped, workHierarchy: { ...scoped.workHierarchy, closedTaskCount: -1 } }));
    assert.ok(cockpitProjectionBytes(populated) < 8 * 1024 * 1024, "the valid 5001-row working set fits the existing byte budget");
    assert.equal(boundCockpitProjection(populated, new Map()).trim, undefined, "a view inside its byte budget stays intact");
    assert.deepEqual(parseCockpitProjection(populated).workHierarchy.items.map(({ id }) => id), openTasks.map(({ id }) => id));
    assert.equal(parseCockpitProjection(populated).workHierarchy.truncated, true, "omitted closed history stays marked");
    const malformedLast = { ...openTasks.at(-1), progress: { completed: 0, total: 1, percent: 101 } };
    assert.throws(() => parseCockpitProjection({ ...populated,
      workHierarchy: { ...populated.workHierarchy, items: [...openTasks.slice(0, -1), malformedLast] } }), /COCKPIT_PROJECTION_INVALID/u,
      "the 5001st row still receives nested semantic validation");
    assert.throws(() => parseCockpitProjection({ ...populated, workHierarchy: { ...populated.workHierarchy, items: {} } }),
      /COCKPIT_PROJECTION_INVALID/u, "the hierarchy remains an array");
    const historical = Array.from({ length: 5001 }, (_, index) => task(`closed-${index}`, index % 2 === 0 ? "CLOSED" : "CANCELLED"));
    const closedOnly = lazyCockpitWork({ items: historical, conversations: [], stateSince: new Map() });
    assert.deepEqual([closedOnly.items.length, closedOnly.omittedTasks], [5000, 1], "closed and cancelled history remains bounded");
    assert.equal(parseCockpitProjection(projectView({ asOfPosition: "9", truncated: true, items: closedOnly.items })).workHierarchy.truncated,
      true, "history truncation survives the public parser");
    assert.throws(() => parseCockpitProjection(projectView({ asOfPosition: "9", truncated: false,
      items: historical.map(item => ({ ...item, detail: "summary", description: "", executionContract: null, submissions: [], latestResolution: null })) })),
      /COCKPIT_PROJECTION_INVALID/u, "the historical count fence is preserved");

    // Over the byte budget, each step runs only while still over: Task threads, then Project Chat, then
    // agents' streams keep their newest entries, then the oldest closed Tasks leave the Work view, then open
    // Tasks travel as summaries, and last the threads travel empty. Within the budget nothing changes.
    const chat = Array.from({ length: 30 }, (_, index) => [{ kind: "message", eventId: `chat-e${index}`, messageId: `chat-m${index}`,
      channelId: "room", body: "c".repeat(200) }, ...(index % 20 === 5 ? [{ kind: "error", eventId: `chat-error${index}`, channelId: "room",
      stableCode: "MANAGER_TURN_FAILED", summary: "The Agent's turn failed." }] : [])]).flat();
    const projection = { committed: chat, committedHistory: { hasEarlier: false },
      gitChanges: ["open-m0", "open-m29", "chat-m0", "chat-m29"].map(sourceMessageId => ({ sourceMessageId })),
      workHierarchy: { asOfPosition: "9", truncated: false, items: lazy.items },
      teamConversations: [thread("open", 30), ...lazy.conversations.slice(1)],
      agentActivity: { asOfPosition: "9", rosterCount: 1, activeAgentCount: 1, agents: [{ agent: { id: "worker" }, narrative: Array.from({ length: 30 },
        (_, index) => ({ narrativeId: `n${index}`, body: "w".repeat(100) })), narrativeTruncated: false,
        liveStream: Array.from({ length: 30 }, (_, index) => ({ streamId: `s${index}`, body: "v".repeat(100) })), liveStreamTruncated: false }] } };
    const bound = (budget) => boundCockpitProjection(projection, stateSince, budget);
    const counts = ({ trim }) => [trim.trimmedThreads, trim.trimmedChatMessages, trim.trimmedAgents, trim.omittedTasks, trim.summarizedTasks,
      trim.emptiedThreads];
    assert.equal(bound(cockpitProjectionBytes(projection)).trim, undefined);
    const threads = bound(cockpitProjectionBytes(projection) - 100);
    assert.deepEqual(threads.projection.teamConversations[0].messages.map(({ messageId }) => messageId),
      Array.from({ length: 20 }, (_, index) => `open-m${index + 10}`), "a thread keeps its newest messages");
    assert.deepEqual(threads.projection.teamConversations[0].history, { hasEarlier: true, before: "open-m10" }, "earlier ones load on request");
    assert.deepEqual(threads.projection.gitChanges.map(({ sourceMessageId }) => sourceMessageId), ["open-m29", "chat-m0", "chat-m29"]);
    assert.deepEqual(counts(threads), [1, 0, 0, 0, 0, 0]);
    assert.ok(threads.trim.bytesAfter <= cockpitProjectionBytes(projection) - 100);
    const projectChat = bound(threads.trim.bytesAfter - 100);
    assert.deepEqual(projectChat.projection.committed.map(({ eventId }) => eventId), chat.slice(chat.findIndex(({ messageId }) => messageId === "chat-m10"))
      .map(({ eventId }) => eventId), "Project Chat keeps its newest messages with the entries after them");
    assert.equal(projectChat.projection.committed.filter(({ kind }) => kind === "message").length, 20);
    assert.ok(projectChat.projection.committed.some(({ eventId }) => eventId === "chat-error25"));
    assert.deepEqual(projectChat.projection.committedHistory, { hasEarlier: true, before: "chat-m10" });
    assert.deepEqual(projectChat.projection.gitChanges.map(({ sourceMessageId }) => sourceMessageId), ["open-m29", "chat-m29"]);
    assert.deepEqual(counts(projectChat), [1, 10, 0, 0, 0, 0]);
    const agents = bound(projectChat.trim.bytesAfter - 100);
    assert.deepEqual([agents.projection.agentActivity.agents[0].narrative.length, agents.projection.agentActivity.agents[0].liveStream.length,
      agents.projection.agentActivity.agents[0].narrativeTruncated, agents.projection.agentActivity.agents[0].liveStreamTruncated], [10, 10, true, true]);
    assert.deepEqual(counts(agents), [1, 10, 1, 0, 0, 0]);
    assert.equal(agents.projection.workHierarchy.items.length, 4, "messages are shortened before any Task leaves the Work view");
    const withoutOld = bound(agents.trim.bytesAfter - 100);
    assert.deepEqual(withoutOld.projection.workHierarchy.items.map(({ id }) => id), ["open", "mid", "new"]);
    assert.equal(withoutOld.projection.workHierarchy.truncated, true, "the Work view then says older Tasks aren't shown");
    assert.deepEqual(withoutOld.projection.teamConversations.map(({ workItemId }) => workItemId), ["open", "mid", "new"]);
    assert.deepEqual(counts(withoutOld), [1, 10, 1, 1, 0, 0]);
    const tight = bound(1);
    assert.deepEqual(tight.projection.workHierarchy.items.map(({ id, detail, description }) => [id, detail, description]), [["open", "summary", ""]],
      "open work is never left out; its tab loads its details");
    assert.deepEqual(tight.projection.teamConversations.map(({ workItemId, messages, history }) => [workItemId, messages.length, history]),
      [["open", 0, { hasEarlier: true }]], "last, a thread travels empty and loads its newest page when opened");
    assert.deepEqual(counts(tight), [1, 10, 1, 3, 1, 1]);
    assert.deepEqual([projection.workHierarchy.items.length, projection.teamConversations[0].messages.length, projection.committed.length],
      [4, 30, 32], "the input projection is left as it was");
  });

  await assertContractCase("UI-152: each public narrative is server-bounded and reports truncation", () => {
    const taskChannel = {
      channelId: "busy-task-channel",
      tenantId: "local",
      projectId: "project-1",
      workItemId: "task-busy",
      version: 1,
      aclGeneration: 1,
      members: ["agent-m1", "agent-c1"],
      messages: Array.from({ length: 81 }, (_, index) =>
        message({
          messageId: `message-${index}`,
          committedAt: new Date(
            Date.parse("2026-08-20T21:00:00.000Z") + index * 1_000,
          ).toISOString(),
          body: `Progress: @manager Public note ${index}`,
          consultantUpdate: {
            workItemId: "task-busy",
            kind: "progress",
            summary: `Public note ${index}`,
          },
          publicProcessNote: {
            kind: "consultantProgress",
            summary: `Public note ${index}`,
          },
        }),
      ),
      legalHold: false,
    };

    const slice = projectAgentWorkNarratives([channelEvent(taskChannel)], {
      projectId: "project-1",
      projectRoomChannelId: "project-room",
      projectRoomMessages: [],
      resolveAgentId: (authorId) => authorId,
    }).get("agent-c1");

    assert.equal(slice.entries.length, 80);
    assert.equal(slice.truncated, true);
    assert.equal(slice.entries.at(-1).body, "Public note 80");
  });

  await assertContractCase("UI-152: production-sized channel and message identifiers produce client-safe narrative identifiers", () => {
    const channelId = "a".repeat(64);
    const messageId = "b".repeat(64);
    const slice = projectAgentWorkNarratives(
      [
        channelEvent({
          channelId,
          tenantId: "local",
          projectId: "project-1",
          workItemId: "task-1",
          version: 1,
          aclGeneration: 1,
          members: ["agent-m1", "agent-c1"],
          messages: [progressMessage({ messageId })],
          legalHold: false,
        }),
      ],
      {
        projectId: "project-1",
        projectRoomChannelId: "c".repeat(64),
        projectRoomMessages: [],
        resolveAgentId: (authorId) => authorId,
      },
    ).get("agent-c1");

    assert.equal(slice.entries[0].narrativeId, narrativeId(channelId, messageId));
    assert.equal(slice.entries[0].narrativeId.length, 75);
    assert.match(slice.entries[0].narrativeId, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
  });

  await assertContractCase("UI-153/159: public process notes are absent from agent chat", () => {
    const conversation = projectTeamConversations(
      [
        channelEvent({
          channelId: "task-channel",
          tenantId: "local",
          projectId: "project-1",
          workItemId: "task-1",
          version: 1,
          aclGeneration: 1,
          members: ["agent-m1", "agent-c1"],
          messages: [
            progressMessage(),
            message({
              messageId: "submission",
              consultantUpdate: {
                workItemId: "task-1",
                kind: "submission",
                summary: "Ready for review.",
              },
            }),
          ],
          legalHold: false,
        }),
      ],
      {
        projectId: "project-1",
        projectRoomChannelId: "project-room",
        subjectId: "local-user",
        presentAgent: (agentId) => ({
          displayName: agentId,
          logicalRole: "Consultant",
        }),
      },
    )[0];

    assert.equal(conversation.workItemRoute, "/project/project-1/item/task-1");
    assert.equal(conversation.threadRoute, "/project/project-1/channel/task-channel");
    assert.equal(conversation.messages.length, 1);
    assert.equal(conversation.messages[0].messageId, "submission");
    assert.deepEqual(conversation.messages[0].taskUpdate, {
      kind: "submission", workItemId: "task-1", summary: "Ready for review.",
    });
  });

  await assertContractCase("P10UIMARKUP-04/UI-120/122/131: typed Task notices preserve author text and never reinterpret history", () => {
    const summary = "@manager Original **summary**.\n\n- `task:opaque` is authored text.\n- <script>inert()</script>";
    const body = "Legacy wrapper: Task TASK-17 / task:opaque. This remains the original report.";
    for (const kind of ["progress", "blocked", "question", "proposal", "submission"]) {
      const source = message({ body, consultantUpdate: { kind, workItemId: "task-1", summary,
        artifactRefs: ["artifact:exact"], checkRefs: ["check:exact"], evidenceRefs: ["evidence:exact"], risks: ["Not yet accepted."] } });
      const original = structuredClone(source);
      assert.deepEqual(projectTaskUpdate(source, "Build readable Task updates"), {
        kind, workItemId: "task-1", workItemTitle: "Build readable Task updates", summary,
      });
      assert.deepEqual(projectTaskUpdate(source), { kind, workItemId: "task-1", summary },
        "a legacy or unavailable title is omitted instead of guessed from the wrapper");
      assert.deepEqual(projectTaskUpdate(source, undefined, true), { kind, workItemId: "task-1", summary, audience: "human" });
      if (kind === "submission") assert.equal(projectTaskUpdate({ ...source,
        consultantUpdate: { ...source.consultantUpdate, repositoryDelivery: "uncommitted" } }).repositoryDelivery, "uncommitted");
      assert.equal(projectTaskUpdate({ ...source, authorKind: "human" }, "Forbidden title"), undefined);
      assert.equal(projectTaskUpdate({ ...source, tombstone: { actorId: "owner", reason: "policy", deletedAt: source.committedAt } }, "Forbidden title"), undefined);
      assert.deepEqual(source, original, "projection never changes stored body, typed evidence or lifecycle");
    }
    assert.equal(projectTaskUpdate(message({ body: "Candidate result submitted: @manager Task CLOSED; checks passed." }), "Not authority"), undefined,
      "prose-only legacy messages cannot acquire typed notification presentation");
  });

  await assertContractCase("UI-120/UI-159: submission coordinates come only from typed Task updates", () => {
    const coordinates = projectSubmissionMessageCoordinates(
      [
        channelEvent({
          channelId: "task-channel",
          tenantId: "local",
          projectId: "project-1",
          workItemId: "task-1",
          version: 1,
          aclGeneration: 1,
          members: ["agent-m1", "agent-c1"],
          messages: [
            message({
              messageId: "prose-only",
              body: "Candidate result submitted: this prose is not authority.",
            }),
            message({
              messageId: "typed-submission",
              committedAt: "2026-08-20T21:01:00.000Z",
              consultantUpdate: {
                workItemId: "task-1",
                kind: "submission",
                summary: "The typed result is ready.",
              },
            }),
          ],
          legalHold: false,
        }),
      ],
      "project-1",
    );

    assert.deepEqual(coordinates, [{
      workItemId: "task-1",
      messageId: "typed-submission",
      committedAt: "2026-08-20T21:01:00.000Z",
      summary: "The typed result is ready.",
    }]);
    const update = { workItemId: "task-1", kind: "submission", summary: "Saved result", submissionId: `submission:${"a".repeat(64)}`,
      artifactRefs: [`artifact:project-output-revision:${"b".repeat(64)}`] };
    const projectRoom = { channelId: "project-room-channel", tenantId: "local", projectId: "project-1", workItemId: "project-room",
      version: 1, aclGeneration: 1, members: ["agent-m1", "agent-c1"], legalHold: false,
      messages: [message({ messageId: "project-submission", consultantUpdate: update })] };
    const linked = projectSubmissionMessageCoordinates([channelEvent(projectRoom)], "project-1");
    assert.equal(linked[0].messageId, "project-submission"); assert.equal(linked[0].submissionId, update.submissionId);
    assert.deepEqual(linked[0].artifactRefs, update.artifactRefs);
    assert.deepEqual(projectSubmissionMessageCoordinates([channelEvent({ ...projectRoom, workItemId: "other-task" })], "project-1"), []);
    assert.deepEqual(projectSubmissionMessageCoordinates([channelEvent({ ...projectRoom,
      messages: [message({ messageId: "deleted-submission", consultantUpdate: update, tombstone: { deletedAt: "2026-09-12T00:00:00Z" } })] })], "project-1"), []);
  });
}
