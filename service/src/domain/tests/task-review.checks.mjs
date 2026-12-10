/** Checks finding, fix, and focused recheck projections from generation-bound Task reports. */

import assert from "node:assert/strict";
import {
  TaskReviewInvariantError,
  createWorkItem,
  parseReviewTaskContract,
  parseReviewTaskReport,
  projectJira,
  projectTaskReviewFindings,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies review evidence, affected scope, and separation between fix contributors and disposition reviewers. */
export async function verifyContract() {
  const implementer = { kind: "agent", id: "agent:implementer" };
  const reviewer = { kind: "agent", id: "agent:reviewer" };
  const rechecker = { kind: "agent", id: "agent:rechecker" };

  /** Builds a Work Item with an explicit owner, execution contract, and supplied submissions. */
  function state(id, kind, executionContract, owner, submissions = []) {
    const created = createWorkItem({
      id,
      key: id.toUpperCase(),
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      milestoneId: "iteration-1",
      parentId: "feature-1",
      titleRef: `title:${id}`,
      descriptionRef: `description:${id}`,
      kind,
      priority: "P1",
      readyPolicyVersionId: "ready-v1",
      donePolicyVersionId: "done-v1",
      classification: ["internal"],
      aclSnapshotId: "acl-1",
      retentionPolicyId: "retention-1",
      originRef: `origin:${id}`,
      ...(executionContract === undefined ? {} : { executionContract }),
    }).state;
    return {
      ...created,
      assignmentGeneration: 1,
      assignments: [{
        generation: 1,
        owner,
        responsibilityAssignmentId: `responsibility:${id}`,
        assignedAt: "2026-08-30T00:00:00.000Z",
        active: true,
      }],
      submissions,
    };
  }

  /** Creates a typed review submission with the artifact, check, and evidence references used by the fixture. */
  function submission(id, submittedBy, reviewReport, at) {
    return {
      id,
      summaryRef: `summary:${id}`,
      artifactRefs: ["artifact:full-review", "artifact:fix", "diff:fix-1"],
      checkRefs: ["check:focused"],
      evidenceRefs: ["evidence:review", "evidence:fix", "evidence:recheck"],
      risks: [],
      reviewReport,
      submittedBy,
      submittedAt: at,
    };
  }

  /** Builds subject, review, fix, and recheck records with an overridable disposition actor. */
  function reviewFlow(dispositionActor = rechecker) {
    const subject = {
      ...state("task-subject", "implementation", undefined, implementer),
      invalidations: [{
        evidenceId: "evidence:old",
        checkKey: "check:affected",
        priorCheckVersion: 1,
        replacementCheckVersion: 2,
        reasonCode: "SUBJECT_CHANGED",
      }],
    };
    const review = state(
      "task-review",
      "review",
      {
        action: "work",
        artifactPolicy: "evidenceOnly",
        acceptanceCriteria: ["Return one consolidated material review."],
        evidenceRequirements: ["Return the full review artifact."],
        stopCondition: "Submit the consolidated review.",
        reviewTask: {
          kind: "consolidatedReview",
          subjectWorkItemId: subject.id,
          subjectVersion: subject.version,
          authorizationRef: "human-message:review-request",
          fullArtifactRoute: "artifact:full-review",
        },
      },
      reviewer,
      [submission("submission-review", reviewer, {
        kind: "consolidatedReview",
        findings: [{
          findingId: "finding:keyboard",
          severity: "P1",
          affectedObjectRefs: ["object:keyboard-handler"],
          affectedInvariantRefs: ["invariant:keyboard-access"],
          requestedDisposition: "Restore keyboard access.",
          supportingCoordinates: ["evidence:review"],
        }],
      }, "2026-08-30T00:01:00.000Z")],
    );
    const fix = state(
      "task-fix",
      "bug",
      {
        action: "work",
        artifactPolicy: "workspaceChanges",
        acceptanceCriteria: ["Fix the exact finding."],
        evidenceRequirements: ["Return diff and self-check evidence."],
        stopCondition: "Submit the typed fix proposal.",
        reviewTask: {
          kind: "findingFix",
          reviewWorkItemId: review.id,
          findings: [{ findingId: "finding:keyboard", expectedGeneration: 1 }],
        },
      },
      implementer,
      [submission("submission-fix", implementer, {
        kind: "findingFix",
        fixes: [{
          findingId: "finding:keyboard",
          expectedGeneration: 1,
          affectedVersions: ["tree:fixed-v2"],
          evidenceRefs: ["evidence:fix"],
          checkRefs: ["check:focused"],
          diffRefs: ["diff:fix-1"],
          artifactRefs: ["artifact:fix"],
        }],
      }, "2026-08-30T00:02:00.000Z")],
    );
    const recheck = state(
      "task-recheck",
      "review",
      {
        action: "work",
        artifactPolicy: "evidenceOnly",
        acceptanceCriteria: ["Dispose every exact material finding."],
        evidenceRequirements: ["Return focused evidence and checks."],
        stopCondition: "Submit the focused dispositions.",
        reviewTask: {
          kind: "focusedRecheck",
          reviewWorkItemId: review.id,
          fixWorkItemId: fix.id,
          findings: [{ findingId: "finding:keyboard", expectedGeneration: 2 }],
        },
      },
      dispositionActor,
      [submission("submission-recheck", dispositionActor, {
        kind: "focusedRecheck",
        dispositions: [{
          findingId: "finding:keyboard",
          expectedGeneration: 3,
          disposition: "resolved",
          evidenceRefs: ["evidence:recheck"],
          checkRefs: ["check:focused"],
          reasonRef: "evidence:recheck",
        }],
      }, "2026-08-30T00:03:00.000Z")],
    );
    return { subject, review, fix, recheck };
  }

  await assertContractCase("ADR-056/PM-120/122: live Task records project finding, fix, focused scope, and disposition", () => {
    const flow = reviewFlow();
    const findings = projectTaskReviewFindings(Object.values(flow));

    assert.equal(findings.length, 1);
    assert.equal(findings[0].generation, 4);
    assert.equal(findings[0].lifecycle, "resolved");
    assert.equal(findings[0].fix.workItemId, flow.fix.id);
    assert.deepEqual(findings[0].recheck.affectedInvariantRefs, [
      "invariant:keyboard-access",
    ]);
    assert.deepEqual(findings[0].recheck.invalidatedCheckRefs, [
      "check:affected",
    ]);
    assert.equal(findings[0].disposition.reviewer.id, rechecker.id);

    const jira = projectJira(
      Object.values(flow).map((value) => ({ state: value })),
      { asOfPosition: "44", asOf: "2026-08-30T00:04:00.000Z" },
    );
    assert.deepEqual(jira.reviewFindings, findings);
    assert.equal(jira.items.find(({ id }) => id === flow.review.id)
      .submissions[0].reviewReport.kind, "consolidatedReview");
  });

  await assertContractCase("ADR-056/ADR-096: a fix contributor cannot perform the focused disposition", () => {
    const flow = reviewFlow(implementer);
    assert.throws(
      () => projectTaskReviewFindings(Object.values(flow)),
      TaskReviewInvariantError,
    );
  });

  await assertContractCase("ADR-056: review wire values are closed and generation-bound", () => {
    assert.deepEqual(parseReviewTaskContract({
      kind: "findingFix",
      reviewWorkItemId: "task-review",
      findings: [{ findingId: "finding:one", expectedGeneration: 2 }],
    }), {
      kind: "findingFix",
      reviewWorkItemId: "task-review",
      findings: [{ findingId: "finding:one", expectedGeneration: 2 }],
    });
    assert.throws(
      () => parseReviewTaskReport({
        kind: "focusedRecheck",
        dispositions: [{
          findingId: "finding:one",
          expectedGeneration: 3,
          disposition: "resolved",
          evidenceRefs: [],
          checkRefs: [],
          reasonRef: "reason:none",
        }],
      }),
      /requires evidence and checks/u,
    );
  });
}
