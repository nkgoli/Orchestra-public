/** Checks Jira projections of flat Tasks, execution evidence, attention, and conversation routes. */

import assert from "node:assert/strict";
import {
  cancelWorkItem,
  createWorkItem,
  projectJira,
  projectJiraWorkList,
  taskCheckpointScope,
  projectLeadCloseWorkItem,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies exact dependency and closure state, bounded evidence, frozen overlay clocks, and server-authored routes. */
export async function verifyContract() {
  const manager = { kind: "agent", id: "maya" };
  const engineer = { kind: "agent", id: "eli" };
  const NOW = "2026-08-07T00:00:00.000Z";

  /** Creates a work item with stable metadata and optional hierarchy or execution-contract fields. */
  function create(id, key, kind, hierarchy = {}) {
    return createWorkItem({
      id,
      key,
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      titleRef: `title:${key} user title`,
      descriptionRef: `description:${key} description`,
      kind,
      priority: "P1",
      readyPolicyVersionId: "ready-v1",
      donePolicyVersionId: "done-v1",
      classification: ["internal"],
      aclSnapshotId: "acl-1",
      retentionPolicyId: "retention-1",
      originRef: "manager-command",
      ...hierarchy,
    }).state;
  }

  await assertContractCase("PM-126/ADR-270: projects only flat Tasks, with owners, progress and exact prerequisites", () => {
    const iteration = create("iteration-1", "ITER-1", "epic");
    const feature = create("feature-1", "FEAT-1", "feature", { milestoneId: iteration.id, parentId: iteration.id });
    const producer = { ...create("task-producer", "TASK-1", "implementation"), lifecycle: "CLOSED" };
    const task = {
      ...create("task-2", "TASK-2", "implementation", { milestoneId: iteration.id, parentId: feature.id }),
      assignmentGeneration: 1,
      assignments: [{
        generation: 1,
        owner: engineer,
        responsibilityAssignmentId: "assignment-1",
        assignedAt: "2026-07-30T00:00:00.000Z",
        active: true,
      }],
      links: [{ kind: "depends_on", sourceId: "task-2", targetId: "task-producer", hard: true }],
    };

    const projection = projectJira(
      [{ state: iteration }, { state: feature }, { state: producer }, { state: task, assignedBy: manager }],
      { asOfPosition: "17", asOf: NOW },
    );

    assert.equal(projection.asOfPosition, "17");
    assert.deepEqual(projection.items.map(({ id }) => id), [producer.id, task.id],
      "Iteration and Feature records are not projected");
    const projected = projection.items[1];
    assert.equal(projected.level, "task");
    assert.equal(projected.parentId, null, "a Task never reports a parent");
    assert.equal(projected.iterationId, null);
    assert.equal(projected.hierarchyStatus, "linked");
    assert.equal(projected.assignedTo.id, "eli");
    assert.equal(projected.version, task.version);
    assert.equal(projected.assignedBy.id, "maya");
    assert.deepEqual(projected.progress, { completed: 0, total: 1, percent: 0 });
    assert.deepEqual(projection.items[0].progress, { completed: 1, total: 1, percent: 100 });
    assert.deepEqual(projected.dependencyWorkItemIds, [producer.id]);
  });

  await assertContractCase("PM-124/NFR-PERF-001: status and delegation read the same saved Task fields without copying reports or contracts", () => {
    const request = { requestId: "request-1", title: "Ship", stageId: "release", continuesRound: true, fixOf: "previous" };
    const state = { ...create("task-1", "TASK-1", "implementation"), lifecycle: "IN_PROGRESS", attention: "BLOCKED",
      waitKind: "QUESTION", waitReasonRef: "reason:Check the release hold", reconciliationRequired: true,
      assignments: [{ active: false, owner: manager }, { active: true, owner: engineer }] };
    const full = projectJira([{ state, request }], { asOfPosition: "17", asOf: NOW });
    const narrow = new Proxy(state, { get(target, property) {
      if (["executionContract", "checks", "evidence", "submissions", "resolutions"].includes(property)) {
        throw new Error("unexpected detail read " + property);
      }
      return target[property];
    } });
    const list = projectJiraWorkList([{ state: create("old", "FEATURE", "feature") }, { state: narrow, request }]);
    assert.equal(list.items.length, 1);
    assert.equal(list.truncated, false);
    for (const [field, value] of Object.entries(list.items[0])) assert.deepEqual(value, full.items[0][field], field);
    assert.deepEqual([list.items[0].assignedTo.id, list.items[0].request.fixOf, list.items[0].waitReason],
      ["eli", "previous", "Check the release hold"]);
  });

  await assertContractCase("P6-89/REQ-112: Jira carries the canonical execution and verification context", () => {
    const task = {
      ...create("task-1", "TASK-1", "implementation", {
        executionContract: {
          action: "work",
          acceptanceCriteria: ["The requested behavior is observable."],
          evidenceRequirements: ["Return the acceptance result."],
          stopCondition: "Submit after the bounded checks settle.",
        },
      }),
      lifecycle: "VERIFYING",
      checks: [{
        id: "check-1",
        key: "acceptance",
        version: 1,
        phase: "acceptance",
        required: true,
        state: "PASSED",
        verifierKind: "independent_agent",
        verifierRef: "agent:verifier",
        evidenceSchemaId: "schema:acceptance",
        subjectKind: "artifact",
        subjectHash: "sha256:subject",
        actionHash: "sha256:action",
        environmentFingerprint: "environment:test",
        verifierPolicyVersion: "policy:verification-v1",
        evidenceIds: ["evidence-1"],
      }],
      evidence: [{
        id: "evidence-1",
        schemaId: "schema:acceptance",
        contentHash: "sha256:evidence",
        tenantId: "tenant-1",
        projectId: "project-1",
        classification: ["internal"],
        retentionPolicyId: "retention-1",
        workItemId: "task-1",
        workItemVersion: 2,
        checkKey: "acceptance",
        checkVersion: 1,
        subjectKind: "artifact",
        subjectHash: "sha256:subject",
        actionHash: "sha256:action",
        toolId: "tool:preview",
        toolVersion: "1",
        environmentFingerprint: "environment:test",
        effectiveIsolation: "workspace",
        producer: engineer,
        agentAttemptId: "attempt-1",
        executorId: "executor-1",
        fence: 1,
        verifier: manager,
        startedAt: NOW,
        completedAt: NOW,
        outcome: "passed",
        logArtifactRefs: ["artifact:sensitive-log"],
        causalCommandId: "command-1",
        policyDecisionId: "policy-decision-1",
        quarantined: false,
      }],
      submissions: [{
        id: "submission-1",
        summaryRef: "summary:Candidate is ready.",
        artifactRefs: ["artifact:build"],
        checkRefs: ["check:acceptance"],
        evidenceRefs: ["evidence-1"],
        risks: ["risk:visual-check-pending"],
        submittedBy: engineer,
        submittedAt: "2026-07-30T00:01:00.000Z",
      }],
      resolutionProposal: {
        generation: 1,
        code: "COMPLETED",
        summaryRef: "summary:Acceptance evidence is ready.",
        evidenceIds: ["evidence-1"],
        checkVersions: { acceptance: 1 },
        proposedBy: engineer,
      },
    };

    const item = projectJira([{ state: task }], {
      asOfPosition: "12",
      asOf: NOW,
    }).items[0];

    assert.equal(item.kind, "implementation");
    assert.equal(item.workKind, "implementation");
    assert.equal(item.waitKind, "NONE");
    assert.equal(item.reconciliationRequired, false);
    assert.deepEqual(item.executionContract, task.executionContract);
    assert.deepEqual(item.checks, [{
      key: "acceptance",
      version: 1,
      phase: "acceptance",
      required: true,
      state: "PASSED",
      verifierKind: "independent_agent",
      evidenceIds: ["evidence-1"],
    }]);
    assert.deepEqual(item.evidence, [{
      id: "evidence-1",
      checkKey: "acceptance",
      checkVersion: 1,
      outcome: "passed",
      quarantined: false,
    }]);
    assert.equal("logArtifactRefs" in item.evidence[0], false);
    assert.deepEqual(item.submissions, [{
      id: "submission-1",
      summary: "Candidate is ready.",
      artifactRefs: ["artifact:build"],
      checkRefs: ["check:acceptance"],
      evidenceRefs: ["evidence-1"],
      risks: ["risk:visual-check-pending"],
      submittedAt: "2026-07-30T00:01:00.000Z",
    }]);
    assert.deepEqual(item.resolutionProposal, {
      code: "COMPLETED",
      summary: "Acceptance evidence is ready.",
      evidenceIds: ["evidence-1"],
      checkVersions: { acceptance: 1 },
    });
  });

  await assertContractCase("P6-49/PM-126: a cancelled Task is explicitly settled as CLOSED WONT_DO", () => {
    const cancelledTask = cancelWorkItem(create("task-2", "TASK-2", "test"), true);
    const settledTask = projectLeadCloseWorkItem(
      cancelledTask.state,
      manager,
      "manager:failed publication attempt was replaced",
      NOW,
      true,
    );
    const projection = projectJira([{ state: settledTask.state }], { asOfPosition: "5", asOf: NOW });
    assert.equal(projection.items[0].state, "CLOSED");
    assert.equal(settledTask.state.resolutions.at(-1).code, "WONT_DO");
    assert.match(settledTask.state.resolutions.at(-1).summaryRef, /failed publication attempt/u);
  });

  await assertContractCase("ADR-267/270: every Task is its own checkpoint scope", () => {
    const flat = create("flat-1", "TASK-FLAT", "implementation");
    const projection = projectJira([{ state: flat }], { asOfPosition: "9", asOf: NOW, truncated: false });
    assert.equal(projection.items[0].level, "task");
    assert.equal(projection.items[0].parentId, null);
    assert.equal(projection.items[0].iterationId, null);
    assert.equal(projection.items[0].hierarchyStatus, "linked");
    const scope = taskCheckpointScope(projection, "flat-1");
    assert.equal(scope.feature, scope.task, "a flat Task is its own checkpoint scope");
    assert.equal(scope.iteration, scope.task);
    assert.equal(taskCheckpointScope({ ...projection, truncated: true }, "flat-1"), undefined);
    const request = { requestId: "cmd:1", title: "Counter" };
    const grouped = projectJira([{ state: flat, request }], { asOfPosition: "9", asOf: NOW, truncated: false });
    assert.deepEqual(grouped.items[0].request, request, "ADR-268: the projection carries the filing request");
    assert.equal(projection.items[0].request, undefined);
  });

  await assertContractCase("UI-132: overlays preserve lifecycle and carry a server-frozen reason and clock", () => {
    const startedAt = "2026-08-06T22:31:00.000Z";
    const states = [
      {
        kind: "waiting",
        state: {
          ...create("task-waiting", "TASK-WAIT", "implementation"),
          lifecycle: "IN_PROGRESS",
          waitKind: "DEPENDENCY",
          waitReasonRef: "reason:Waiting for the signed package candidate.",
        },
      },
      {
        kind: "blocked",
        state: {
          ...create("task-blocked", "TASK-BLOCKED", "implementation"),
          lifecycle: "IN_PROGRESS",
          attention: "BLOCKED",
          waitReasonRef: "reason:Publication is blocked by the package gate.",
        },
      },
      {
        kind: "atRisk",
        state: {
          ...create("task-risk", "TASK-RISK", "implementation"),
          lifecycle: "VERIFYING",
          attention: "AT_RISK",
          waitReasonRef: "reason:The verification window is nearly exhausted.",
        },
      },
      {
        kind: "stale",
        state: {
          ...create("task-stale", "TASK-STALE", "implementation"),
          lifecycle: "READY",
          attention: "STALE",
        },
      },
    ];
    const projection = projectJira(
      states.map(({ state }) => ({ state, overlayStartedAt: startedAt })),
      { asOfPosition: "18", asOf: NOW },
    );

    const projectedByKind = new Map(
      projection.items.map(({ state, overlay }) => [overlay.kind, { state, overlay }]),
    );
    for (const expected of [
        {
          state: "IN_PROGRESS",
          overlay: {
            kind: "waiting",
            reason: "Waiting for the signed package candidate.",
            startedAt,
            elapsed: { minutes: 89, asOf: NOW },
          },
        },
        {
          state: "IN_PROGRESS",
          overlay: {
            kind: "blocked",
            reason: "Publication is blocked by the package gate.",
            startedAt,
            elapsed: { minutes: 89, asOf: NOW },
          },
        },
        {
          state: "VERIFYING",
          overlay: {
            kind: "atRisk",
            reason: "The verification window is nearly exhausted.",
            startedAt,
            elapsed: { minutes: 89, asOf: NOW },
          },
        },
        {
          state: "READY",
          overlay: {
            kind: "stale",
            reason: "Stale was recorded without a supplied reason.",
            startedAt,
            elapsed: { minutes: 89, asOf: NOW },
          },
        },
      ]) {
      assert.deepEqual(projectedByKind.get(expected.overlay.kind), expected);
    }
  });

  await assertContractCase("UI-132: an ordinary lifecycle has no invented overlay", () => {
    const item = projectJira(
      [{ state: create("task-normal", "TASK-NORMAL", "implementation") }],
      { asOfPosition: "19", asOf: NOW },
    ).items[0];
    assert.equal(item.overlay, undefined);
  });

  await assertContractCase("UI-134: Jira carries the exact server-authored Work Item and thread route pair", () => {
    const item = projectJira(
      [{ state: create("task-route", "TASK-ROUTE", "implementation") }],
      {
        asOfPosition: "20",
        asOf: NOW,
        correspondences: [{
          workItemId: "task-route",
          conversationId: "channel-route",
          workItemRoute: "/project/project-1/item/task-route",
          threadRoute: "/project/project-1/channel/channel-route",
        }],
      },
    ).items[0];
    assert.deepEqual(item.correspondence, {
      conversationId: "channel-route",
      workItemRoute: "/project/project-1/item/task-route",
      threadRoute: "/project/project-1/channel/channel-route",
    });
  });
}
