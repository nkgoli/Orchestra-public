/** Checks the published Jira command state table against domain transitions. */

import assert from "node:assert/strict";
import {
  WORK_ITEM_STATES, createWorkItem, handoverWorkItem,
  submitWorkItemCandidate, requestWorkItemChanges, reopenWorkItem,
  projectLeadCloseWorkItem,
} from "../../../dist/domain/index.js";
import { WORK_ITEM_COMMAND_STATE } from "../../../dist/domain/work-item-command-state.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies independent lifecycle expectations, immutable prior state and additional evidence guards. */
export async function verifyContract() {
  const NOW = "2026-09-07T00:00:00.000Z";
  const owner = { kind: "agent", id: "owner" };
  const lead = { kind: "agent", id: "lead" };

  /** Builds a Task in the selected lifecycle with an active owner and a required open check. */
  function item(lifecycle, kind = "implementation") {
    const created = createWorkItem({ id: "task", key: "TASK-1", tenantId: "tenant",
      workspaceId: "workspace", projectId: "project", titleRef: "title:Outcome",
      descriptionRef: "description:Outcome", kind, priority: "P1",
      readyPolicyVersionId: "ready", donePolicyVersionId: "done", classification: ["internal"],
      aclSnapshotId: "acl", retentionPolicyId: "retention", originRef: "origin",
    }).state;
    return { ...created, lifecycle, assignmentGeneration: 1,
      assignments: [{ generation: 1, owner, responsibilityAssignmentId: "assignment",
        assignedAt: NOW, active: true }],
      checks: [{ id: "check", key: "criterion", version: 1, phase: "done",
        state: "OPEN", evidenceIds: [], required: true, verifierKind: "independent_agent",
        verifierRef: "verifier", evidenceSchemaId: "urn:test:evidence:v1", subjectKind: "commit",
        subjectHash: `sha256:${"a".repeat(64)}`, actionHash: `sha256:${"b".repeat(64)}`,
        environmentFingerprint: `sha256:${"c".repeat(64)}`, verifierPolicyVersion: "policy" }],
    };
  }
  const submission = { id: "submission", summaryRef: "summary", submittedAt: NOW,
    artifactRefs: [], checkRefs: [], evidenceRefs: [], risks: [] };
  // Independent expected sets lock in the pre-refactor behavior, not just the new table.
  const cases = [
    ["submitCandidate", ["IN_PROGRESS"], (state) => submitWorkItemCandidate(state, submission), "VERIFYING"],
    ["requestChanges", ["VERIFYING"], (state) => requestWorkItemChanges(state, ["criterion"]), "IN_PROGRESS"],
    ["handover", ["CLAIMED", "IN_PROGRESS", "VERIFYING"], (state) => handoverWorkItem(state, owner, "next-assignment", NOW), "unchanged"],
    ["reopen", ["RESOLVED", "CLOSED"], (state) => reopenWorkItem(state, "READY", "reason"), "READY"],
    ["closeTask", ["IN_PROGRESS", "VERIFYING", "RESOLVED", "CANCELLED"], (state) => projectLeadCloseWorkItem(state, lead, "reason", NOW, true), "CLOSED"],
    ["closeParent", ["CLAIMED", "IN_PROGRESS", "VERIFYING", "RESOLVED"], (state) => projectLeadCloseWorkItem({ ...state, kind: "feature" }, lead, "reason", NOW, true), "CLOSED"],
  ];
  for (const [command, allowed, run, target] of cases) {
    for (const state of WORK_ITEM_STATES) {
      await assertContractCase(`P10CTX-05/PM-125: ${command} from ${state} preserves command eligibility`, () => {
        assert.deepEqual(WORK_ITEM_COMMAND_STATE[command].from, allowed);
        const before = item(state);
        const snapshot = structuredClone(before);
        if (allowed.includes(state)) {
          const after = run(before).state;
          assert.equal(after.lifecycle, target === "unchanged" ? state : target);
          assert.equal(after.version, before.version + 1);
          if (command === "handover") {
            assert.equal(after.assignmentGeneration, before.assignmentGeneration + 1);
            assert.equal(after.assignments[0].active, false);
          }
          if (command === "reopen") {
            assert.deepEqual(after.checks[0], before.checks[0]);
            assert.equal(after.checks.at(-1).version, 2);
            assert.equal(after.reopens.at(-1).from, state);
            assert.equal(reopenWorkItem(before, "IN_PROGRESS", "reason").state.lifecycle, "IN_PROGRESS");
          }
          if (command === "closeTask" && state === "CANCELLED") {
            assert.equal(after.resolutions.at(-1).code, "WONT_DO");
            assert.deepEqual(after.resolutions.at(-1).evidenceIds, []);
            assert.deepEqual(after.resolutions.at(-1).checkVersions, {});
            assert.deepEqual(after.checks, before.checks);
          }
        } else {
          assert.throws(() => run(before), (error) => {
            assert.equal(error.name, "WorkItemConflictError");
            if (command === "requestChanges") assert.equal(error.reasonCode, "WORK_ITEM_REQUEST_CHANGES_LIFECYCLE_INVALID");
            if (command === "reopen") assert.equal(error.reasonCode, "WORK_ITEM_REOPEN_LIFECYCLE_INVALID");
            if (command === "closeParent" && state === "CANCELLED") assert.equal(error.message, "Project Lead may settle only a cancelled Task as closed");
            return true;
          });
        }
        assert.deepEqual(before, snapshot, "commands never mutate the earlier state");
      });
    }
  }

  await assertContractCase("P10CTX-05/PM-125: lifecycle membership never replaces evidence or reason guards", () => {
    assert.throws(() => requestWorkItemChanges(item("VERIFYING"), []), { reasonCode: "WORK_ITEM_REQUEST_CHANGES_CHECK_REQUIRED" });
    assert.throws(() => requestWorkItemChanges(item("VERIFYING"), ["missing"]));
    assert.throws(() => projectLeadCloseWorkItem(item("VERIFYING"), lead, "reason", NOW, false), /downstream acknowledgement/u);
    assert.throws(() => projectLeadCloseWorkItem(item("CANCELLED"), lead, "", NOW, true), /reasonRef/u);
    assert.throws(() => submitWorkItemCandidate({ ...item("IN_PROGRESS"), executionContract: {
      action: "work", acceptanceCriteria: ["Review the result"], evidenceRequirements: ["Report findings"],
      stopCondition: "Submit the report", reviewTask: { kind: "consolidatedReview",
        subjectWorkItemId: "subject", subjectVersion: 1, authorizationRef: "human-message:review-request",
        fullArtifactRoute: "/api/projects/project/artifacts/subject" },
    } }, submission), /matching typed review report/u);
  });

  await assertContractCase("P10CTX-05/PM-125: the command state table is immutable", () => {
    for (const command of Object.values(WORK_ITEM_COMMAND_STATE)) {
      assert.ok(Object.isFrozen(command));
      assert.ok(Object.isFrozen(command.from));
      assert.throws(() => command.from.push("BACKLOG"), TypeError);
    }
  });
}
