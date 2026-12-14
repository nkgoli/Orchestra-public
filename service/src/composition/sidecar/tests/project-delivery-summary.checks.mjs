// Verifies the project delivery summary projected by the composed sidecar.
import assert from "node:assert/strict";
import { REQUEST_UNDO_AGGREGATE_TYPE, REQUEST_UNDO_EVENT_SCHEMA } from "../../../../dist/application/index.js";
import { blankProjectPlan, createWorkItem, PROJECT_PLAN_AGGREGATE_TYPE, PROJECT_PLAN_EVENT_SCHEMA } from "../../../../dist/domain/index.js";
import { phaseReviewSource } from "../../../../dist/composition/sidecar/phase-review-source.js";
import { projectDeliverySummary, projectOutputTaskIds, projectSubmittedOutputSummaries } from "../../../../dist/composition/sidecar/project-delivery-summary.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {

  // Wraps delivery tasks in a stable Jira snapshot.
  function jira(items) {
    return { asOfPosition: "42", truncated: false, items };
  }

  // Builds a completed task with its recorded submissions.
  function task(id, submissions) {
    return {
      id,
      key: id.replace("task-", "TASK-"),
      level: "task",
      title: `Build ${id}`,
      assignedTo: { kind: "agent", id: `agent-${id}` },
      submissions,
    };
  }

  // Builds a delivery submission with duplicate references for normalization tests.
  function submission(id, submittedAt) {
    return {
      id,
      summary: `Delivered ${id}`,
      artifactRefs: ["artifact-1", "artifact-1"],
      checkRefs: ["check-1", "check-2"],
      evidenceRefs: ["evidence-1"],
      risks: ["risk-1"],
      submittedAt,
    };
  }
  await assertContractCase("UI-131/FR-GIT-001: play only the exact submitted build of a live phase review", () => {
    const tenantId = "local", projectId = "pond", approvalId = "review", workItemId = "task-play";
    const sealedAt = "2026-12-14T07:54:38.000Z", submittedAt = "2026-12-14T07:54:39.000Z", now = "2026-12-14T07:56:14.000Z";
    const actor = { kind: "agent", id: "builder", agentAttemptId: "attempt-1" };
    const event = (type, id, schema, payload) => ({ projectFeed: { projectId, position: "1" }, tenantId,
      actor, recordedAt: sealedAt, aggregate: { type, id, sequence: 1 }, schema, payload });
    const summary = { projectId, repositoryId: "local-root", repositoryGeneration: 1 };
    const binding = event("project_workspace", projectId, "orchestra.projectWorkspace.bound.v1", { summary });
    const candidateId = "git-candidate:1", commitSha = "a".repeat(40);
    const candidate = { ...summary, candidateId, workItemId, commitSha, sealedAt, agentId: actor.id, attemptId: actor.agentAttemptId };
    const seal = event("project_git_candidate", candidateId, "orchestra.projectGit.candidateSealed.v1", { candidate });
    const delivered = { ...submission("submitted", submittedAt), summaryRef: "summary:Built", submittedBy: actor, artifactRefs: ["artifact:git-candidate:" + candidateId] };
    const state = { ...createWorkItem({ id: workItemId, key: "TASK-1", tenantId, projectId, workspaceId: "workspace",
      titleRef: "title:Play", descriptionRef: "description:Build a game", kind: "implementation", priority: "P1",
      readyPolicyVersionId: "ready", donePolicyVersionId: "done", classification: ["internal"],
      aclSnapshotId: "acl", retentionPolicyId: "retention", originRef: "fixture" }).state, lifecycle: "CLOSED", submissions: [delivered] };
    const request = { requestId: "request", title: "Build", stageId: "phase-0", filedAt: sealedAt };
    const plan = { ...blankProjectPlan(projectId), tenantId, version: 1 };
    const select = (artifacts, overrides = {}, more = [], sealed = seal) => {
      const review = { approvalId, stageId: request.stageId, submittedAt: now, criteria: [], artifacts };
      const current = event(PROJECT_PLAN_AGGREGATE_TYPE, "plan", PROJECT_PLAN_EVENT_SCHEMA, { state: { ...plan, reviews: [review] } });
      return phaseReviewSource([binding, sealed, current, ...more], { tenantId, projectId, approvalId, now, sources: [{ state, request }], ...overrides });
    };
    for (const path of ["index.html", "./index.html", "dist/index.html", "build/index.html", "public/index.html"]) {
      assert.deepEqual(select(["README.md", path, "Designs/pond"]), { workItemId, candidateId, commitSha, entryPoint: path.replace(/^\.\//u, "") });
    }
    for (const paths of [["Index.html"], ["a/index.html"], ["../index.html"], ["dist/index.html", "index.html"], ["picture.png"]]) {
      assert.equal(select(paths), undefined);
    }
    for (const override of [{ approvalId: "old" }, { tenantId: "other" }, { projectId: "other" },
      { sources: [{ state, request: { ...request, stageId: "other" } }] },
      { sources: [{ request, state: { ...state, lifecycle: "IN_PROGRESS" } }] },
      { sources: [{ request, state: { ...state, submissions: [delivered, { ...delivered, artifactRefs: [] }] } }] },
      { sources: [{ request, state: { ...state, submissions: [{ ...delivered, submittedBy: { ...actor, agentAttemptId: "other" } }] } }] },
      { sources: [{ request, state }, { request, state: { ...state, id: "second", key: "TASK-2" } }] }]) {
      assert.equal(select(["index.html"], override), undefined);
    }
    const later = "2026-12-14T08:03:00.000Z";
    assert.equal(select(["index.html"], {}, [], { ...seal, payload: { candidate: { ...candidate, sealedAt: later } } }), undefined);
    const returned = event(PROJECT_PLAN_AGGREGATE_TYPE, "plan", PROJECT_PLAN_EVENT_SCHEMA, { state: { ...plan, version: 2, reviews: [] } });
    const undo = event(REQUEST_UNDO_AGGREGATE_TYPE, "undo", REQUEST_UNDO_EVENT_SCHEMA, { snapshot: {
      phase: "completed", operation: { projectId, candidates: [{ candidateId }] }, commitSha: "b".repeat(40) } });
    for (const change of [returned, undo]) assert.equal(select(["index.html"], {}, [change]), undefined);
  });
  await assertContractCase("P10OUTSEAL-01/UI-169: Task cards preserve exact submissions and refuse ambiguous legacy linkage", () => {
    const old = submission("old", "2026-09-12T01:00:00Z"), latest = submission("new", "2026-09-12T02:00:00Z");
    const base = { workItemId: "task-1", outputRevision: "a".repeat(64), agentId: "agent-1", files: ["result.csv"], fileCount: 1 };
    const outputs = { current: { version: 3, revision: "b".repeat(64) }, submissions: [
      { ...base, submissionId: old.id }, { ...base, submissionId: latest.id, outputRevision: "c".repeat(64), files: ["new.csv"] },
    ] };
    const messages = [{ workItemId: "task-1", submissionId: old.id, messageId: "old-message" },
      { workItemId: "task-1", submissionId: latest.id, messageId: "new-message" }];
    const cards = projectSubmittedOutputSummaries(jira([task("task-1", [old, latest])]), outputs, messages);
    assert.deepEqual(cards.map(({ sourceMessageId, output, files }) => ({ sourceMessageId, output, files })), [
      { sourceMessageId: "old-message", output: { workItemId: "task-1", submissionId: "old", outputRevision: "a".repeat(64) }, files: ["result.csv"] },
      { sourceMessageId: "new-message", output: { workItemId: "task-1", submissionId: "new", outputRevision: "c".repeat(64) }, files: ["new.csv"] },
    ]);
    const legacy = [{ workItemId: "task-1", messageId: "legacy", artifactRefs: [`artifact:project-output-revision:${"a".repeat(32)}`] }];
    assert.equal(projectSubmittedOutputSummaries(jira([task("task-1", [old, latest])]), outputs, legacy)[0].sourceMessageId, "legacy");
    const ambiguous = { ...outputs, submissions: [...outputs.submissions, { ...base, submissionId: latest.id }] };
    assert.equal(projectSubmittedOutputSummaries(jira([task("task-1", [old, latest])]), ambiguous, legacy)[0].sourceMessageId, undefined);
    assert.equal(projectSubmittedOutputSummaries(jira([task("task-1", [old, latest])]), outputs, [...legacy, { ...legacy[0], messageId: "duplicate" }])[0].sourceMessageId, undefined);
  });
  await assertContractCase("UI-159/169: Chat only requests custody for Tasks with submitted Output", () => {
    const saved = submission("result", "2026-09-17T01:00:00Z");
    const output = { ...saved, artifactRefs: [`artifact:project-output-revision:${"a".repeat(64)}`] };
    const short = { ...saved, artifactRefs: [`artifact:project-output-revision:${"b".repeat(32)}`] };
    const items = [task("video", [output, short]), task("code", [saved]), task("pending", []),
      { ...task("feature", [output]), level: "feature" }, task("legacy", [short])];
    assert.deepEqual(projectOutputTaskIds(jira(items)), ["video", "legacy"]);
  });
  await assertContractCase("UI-105/UI-159: delivery summary requires both a typed submission and accepted output", () => {
    const saved = { ...submission("saved", "2026-09-17T01:00:00Z"), artifactRefs: [`artifact:project-output-revision:${"a".repeat(64)}`] };
    assert.equal(projectDeliverySummary({ jira: jira([task("task-1", [saved])]) }).filesUnavailable, true,
      "ADR-224: legacy recorded submissions do not require live file enumeration");
    assert.equal(projectDeliverySummary({
      jira: jira([]),
      outputFiles: ["C:\\output\\index.html"],
    }), undefined);
    assert.equal(projectDeliverySummary({
      jira: jira([task("task-1", [])]),
      outputFiles: [],
    }), undefined);
  });

  await assertContractCase("UI-105/UI-159: latest Jira submission joins bounded durable files while Preview is absent", () => {
    const outputFiles = Array.from(
      { length: 130 },
      (_, index) => `C:\\output\\${String(index).padStart(3, "0")}.html`,
    );
    const summary = projectDeliverySummary({
      jira: jira([
        task("task-1", [submission("submission-old", "2026-08-20T20:00:00.000Z")]),
        task("task-2", [submission("submission-new", "2026-08-20T21:00:00.000Z")]),
      ]),
      outputFiles: [...outputFiles, outputFiles[0]],
      submissionMessages: [{
        workItemId: "task-2",
        messageId: "message-submission-new",
        committedAt: "2026-08-20T21:00:01.000Z",
        summary: "Legacy consultant wording for the same typed Task submission",
      }],
    });

    assert.ok(summary);
    assert.equal(summary.title, "Build task-2");
    assert.equal(summary.agentId, "agent-task-2");
    assert.equal(summary.sourceMessageId, "message-submission-new");
    assert.equal(summary.summary, "Delivered submission-new");
    assert.equal(summary.fileCount, 130);
    assert.equal(summary.files.length, 128);
    assert.equal(new Set(summary.files).size, 128);
    assert.deepEqual(summary.filePreview, {
      collapsedFiles: outputFiles.slice(0, 3),
      moreFileCount: 125,
      omittedFileCount: 2,
    });
  });

  await assertContractCase("UI-121/UI-157: small delivery cards receive authoritative counts and ordered rows", () => {
    const summary = projectDeliverySummary({
      jira: jira([task("task-1", [submission("submission-1", "2026-09-07T19:00:00.000Z")])]),
      outputFiles: ["z.md", "a.md", "z.md"],
    });
    assert.deepEqual(summary.files, ["a.md", "z.md"]);
    assert.deepEqual(summary.filePreview, { collapsedFiles: ["a.md", "z.md"], moreFileCount: 0, omittedFileCount: 0 });
    assert.equal(summary.fileCount, 2);
  });
}
