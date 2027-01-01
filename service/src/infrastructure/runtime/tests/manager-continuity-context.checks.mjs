/** Manager and consultant continuity contracts over retained requirements, plans, Git facts and work history. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindTaskWorkReport, parseTaskWorkReportInput } from "../../../../dist/domain/task-work-report.js";
import { observeHandoffInputs, briefLinkedTaskHandoff, linkedTaskHandoff, taskFileObservations } from "../../../../dist/infrastructure/runtime/linked-task-handoff.js";
import { observeSourceKnowledge } from "../../../../dist/infrastructure/runtime/task-source-knowledge.js";
import { ProjectSourceInventory } from "../../../../dist/infrastructure/runtime/project-source-inventory.js";
import { captureSelectedWorkspaceEvidence } from "../../../../dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import {
  compileConsultantProjectBaseline,
  compileManagerProjectContinuity,
} from "../../../../dist/infrastructure/runtime/manager-continuity-context.js";
import { projectContextFragments } from "../../../../dist/infrastructure/runtime/project-context-retrieval.js";
import { taskBootstrapContext, taskReplyContinuity } from "../../../../dist/infrastructure/runtime/task-model-context.js";
import { consultantRelatedWork, consultantTaskContextSection } from "../../../../dist/application/consultant-task-context-view.js";
import { taskInstructionFixture } from "./fixtures/task-instructions.mjs";
import { managerFailureSection } from "../../../../dist/application/manager-context-view.js";
import { adjustableLimits } from "../../../../dist/domain/adjustable-limits.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify deterministic source binding, bounded history, material dissent and task-relevant memory selection. */
export async function verifyContract() {
  await assertContractCase("ADR-447/PM-124/FR-RUNTIME-008: exact review delivery proof stays stored but never enters model continuity or failure-tool output", () => {
    const source = fixture();
    const failure = { attentionSourceId: "failure:1", sourceMessageId: "review:1", reasonCode: "PROVIDER_RATE_LIMITED",
      sessionKind: "project", continuationAttemptsUsed: 1, failedAt: "2026-10-27T12:00:00.000Z", reviewCoverage: {
        contextReceiptId: "private-review-receipt", contextReceiptHash: "a".repeat(64), sources: [
          { sourceId: "private-review-notice", workItemId: "task:1", workItemVersion: 7, submissionId: "private-submission-id" },
        ],
      } };
    source.managerTurnFailures = [failure];
    const expected = { attentionSourceId: failure.attentionSourceId, sourceMessageId: failure.sourceMessageId,
      reasonCode: failure.reasonCode, sessionKind: failure.sessionKind, continuationAttemptsUsed: 1, failedAt: failure.failedAt };
    const continuity = compileManagerProjectContinuity(source);
    assert.deepEqual(continuity.managerTurnFailures, [expected]);
    assert.deepEqual(managerFailureSection(source).turns, [expected]);
    assert.equal(JSON.stringify(continuity).includes("private-review"), false);
    assert.equal(JSON.stringify(managerFailureSection(source)).includes("private-submission-id"), false);
    assert.equal(JSON.stringify(projectContextFragments(source)).includes("private-review"), false, "retrieval fragments retain only model-facing failure facts too");
    assert.deepEqual(source.managerTurnFailures[0].reviewCoverage, failure.reviewCoverage, "model projection does not discard the durable recovery proof");
  });

  await assertContractCase("FR-GIT-001/004: continuity preserves canonical Git facts and binds their source hash", () => {
    const source = fixture();
    const git = { repositoryId: "repository:1", repositoryGeneration: 3,
      integrationRef: "refs/heads/main", headCommit: "a".repeat(40), candidates: [] };
    source.projectRepository = git;
    const result = compileManagerProjectContinuity(source);
    assert.deepEqual(result.projectRepository, git);
    assert.deepEqual(compileManagerProjectContinuity(structuredClone(source)), result);
    const changed = structuredClone(source);
    changed.projectRepository.repositoryGeneration += 1;
    const refreshed = compileManagerProjectContinuity(changed);
    assert.notEqual(refreshed.coveredSourceHash, result.coveredSourceHash);
    assert.notEqual(refreshed.canonicalPayloadHash, result.canonicalPayloadHash);
    assert.equal(compileManagerProjectContinuity(fixture()).projectRepository, undefined);
  });

  /** Build long requirement and plan histories alongside active work, dissent and delivery evidence. */
  function fixture() {
    const requirementVersions = Array.from({ length: 40 }, (_, index) => {
      const ordinal = index + 1;
      return requirementVersion(
        ordinal,
        ordinal === 40
          ? "Current proposed requirement body"
          : `superseded requirement body ${ordinal}`,
      );
    });
    const planVersions = Array.from({ length: 30 }, (_, index) =>
      planVersion(index + 1)
    );
    return {
      truncated: false,
      jira: {
        asOfPosition: "event-900",
        truncated: false,
        items: [
          jiraItem("iteration-1", "iteration", null, null),
          jiraItem("feature-1", "feature", null, "iteration-1", "C1"),
          jiraItem("task-1", "task", "feature-1", "iteration-1", "C1", true),
          jiraItem("feature-2", "feature", null, "iteration-1", "C2"),
          jiraItem("task-2", "task", "feature-2", "iteration-1", "C2"),
        ],
      },
      projectPlans: Array.from({ length: 6 }, (_, index) => ({
        sourceMessageId: `legacy-plan-${index}`,
        requirements: {
          desiredOutcome: `Legacy ${index}`,
          requirements: [],
          assumptions: [],
          openQuestions: [],
        },
        iteration: { title: "Legacy", description: "Legacy" },
        features: [],
      })),
      requirementSets: [{
        id: "requirements-1",
        tenantId: "tenant-1",
        projectId: "project-1",
        version: 44,
        headGeneration: 3,
        versions: requirementVersions,
        standings: requirementVersions.map(({ id }, index) => ({
          versionId: id,
          lifecycle: index === 37
            ? "accepted"
            : index === 39
              ? "proposed"
              : "superseded",
          changedAt: `2026-08-13T00:${String(index).padStart(2, "0")}:00.000Z`,
          changedBy: { kind: "agent", id: "M1" },
        })),
        acceptedHead: {
          requirementSetId: "requirements-1",
          versionId: "requirement-version-38",
          ordinal: 38,
          contentHash: "sha256:requirement-38",
        },
        acceptances: [{
          version: {
            requirementSetId: "requirements-1",
            versionId: "requirement-version-38",
            ordinal: 38,
            contentHash: "sha256:requirement-38",
          },
          semanticDiffHash: "sha256:diff",
          impact: { id: "impact-1" },
          actionHash: "sha256:action",
          policyVersion: "policy-1",
          approvalVersion: "approval-1",
          acceptedBy: { kind: "human", id: "user-1" },
          acceptedAt: "2026-08-13T01:00:00.000Z",
          reasonRef: "message:accept",
        }],
        requirementsOutdatedPlanVersionIds: [],
        dispatchHolds: [],
      }],
      planVersions: [{
        id: "plan-1",
        tenantId: "tenant-1",
        projectId: "project-1",
        version: 31,
        versions: planVersions,
        acceptedHead: {
          versionId: "plan-version-29",
          ordinal: 29,
          contentHash: "sha256:plan-29",
          requirementSetBinding: planVersions[28].requirementSetBinding,
          actionHash: "sha256:accept-plan",
          approvalVersion: "approval-1",
          acceptedBy: { kind: "human", id: "user-1" },
          acceptedAt: "2026-08-13T02:00:00.000Z",
        },
      }],
      consultations: [
        consultation("consultation-dissent", "completed", true),
        ...Array.from({ length: 8 }, (_, index) =>
          consultation(`consultation-routine-${index}`, "completed", false)
        ),
        consultation("consultation-active", "active", false),
      ],
      materialUpdates: [{
        authorId: "C1",
        workItemId: "task-1",
        kind: "submission",
        summary: "Candidate is ready",
        evidenceRefs: ["evidence:task"],
        committedAt: "2026-08-13T03:00:00.000Z",
      }],
      commandReceipts: [{
        receiptId: "receipt-1",
        sourceId: "message-1",
        clientRef: "close-task",
        action: "close",
        workItemId: "task-1",
        status: "committed",
        expectedVersion: 4,
        reason: "Accepted",
        committedAt: "2026-08-13T03:01:00.000Z",
      }],
      consultantResponseFailures: [],
      managerTurnFailures: [],
      outputFiles: ["index.html"],
      deliveryPreview: {
        state: "READY",
        sessionGeneration: 2,
        descriptorKind: "staticWeb",
        outputRevision: "sha256:output",
      },
    };
  }

  /** Create one linked requirement revision with matching acceptance and source references. */
  function requirementVersion(ordinal, desiredOutcome) {
    return {
      id: `requirement-version-${ordinal}`,
      ordinal,
      ...(ordinal === 1 ? {} : { parentVersionId: `requirement-version-${ordinal - 1}` }),
      contentHash: `sha256:requirement-${ordinal}`,
      content: {
        desiredOutcome,
        functionalRequirements: [{
          key: "REQ-CURRENT",
          text: desiredOutcome,
          sourceKeys: ["source-user"],
          priority: "P1",
          priorityRationale: "Current outcome",
        }],
        nonfunctionalRequirements: [],
        constraints: [],
        exclusions: [],
        priorities: [],
        assumptions: [],
        openQuestions: [],
        acceptanceCriteria: [{
          key: "AC-CURRENT",
          text: "Observable result",
          sourceKeys: ["source-user"],
          requirementKeys: ["REQ-CURRENT"],
          verifierKind: "human",
          evidenceSchemaId: "evidence-v1",
        }],
        risks: [],
        dependencies: [],
        sources: [{
          key: "source-user",
          kind: "chatMessage",
          ref: "message-user",
          required: true,
        }],
        extension: {
          kind: "managerAuthored",
          version: "managerAuthored-v1",
          categories: [],
        },
      },
      authoredBy: { kind: "agent", id: "M1" },
      contextReceiptId: `receipt-${ordinal}`,
      classification: ["internal"],
      retentionPolicyId: "retention-1",
      policyVersion: "policy-1",
      schemaVersion: "requirement-set-v1",
      createdAt: `2026-08-13T00:${String(ordinal).padStart(2, "0")}:00.000Z`,
    };
  }

  /** Create one plan revision bound to the accepted requirement head and assigned task. */
  function planVersion(ordinal) {
    return {
      id: `plan-version-${ordinal}`,
      ordinal,
      ...(ordinal === 1 ? {} : { parentVersionId: `plan-version-${ordinal - 1}` }),
      contentHash: `sha256:plan-${ordinal}`,
      requirementSetBinding: {
        requirementSetId: "requirements-1",
        requirementSetVersionId: "requirement-version-38",
        requirementSetOrdinal: 38,
        requirementSetContentHash: "sha256:requirement-38",
        acceptanceActionHash: "sha256:accept-requirements",
        acceptancePolicyVersion: "policy-1",
        acceptanceApprovalVersion: "approval-1",
      },
      content: {
        objectiveRef: "REQ-CURRENT",
        templateKind: "managerAuthored",
        templateVersion: "managerAuthored-v1",
        milestones: [{
          milestoneId: "iteration-1",
          titleRef: "Iteration one",
          featureIds: ["feature-1", "feature-2"],
        }],
        features: [
          { featureId: "feature-1", milestoneId: "iteration-1", titleRef: "Feature one", taskIds: ["task-plan-1"] },
          { featureId: "feature-2", milestoneId: "iteration-1", titleRef: "Feature two", taskIds: ["task-plan-2"] },
        ],
        tasks: [{
          taskId: "task-plan-1",
          taskKey: "TASK-PLAN-1",
          taskHash: "sha256:task-plan-1",
          milestoneId: "iteration-1",
          featureId: "feature-1",
          titleRef: "Task one",
          descriptionRef: "Feature one",
          requirementKeys: ["REQ-CURRENT"],
          acceptanceCriterionKeys: ["AC-CURRENT"],
          assignedAgentId: "C1",
          dependsOnTaskIds: [],
        }],
        assumptions: [],
        openQuestions: [],
        risks: [],
      },
      authoredBy: { kind: "agent", id: "M1" },
      contextReceiptId: `plan-receipt-${ordinal}`,
      policyVersion: "policy-1",
      proposedAt: `2026-08-13T01:${String(ordinal).padStart(2, "0")}:00.000Z`,
    };
  }

  /** Build an active or completed consultation with optional evidence-backed dissent. */
  function consultation(id, status, dissent) {
    return {
      id,
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: `message-${id}`,
      contextReceiptId: `receipt-${id}`,
      version: 2,
      status,
      specification: {
        consultationId: id,
        projectId: "project-1",
        purpose: "Challenge the current decision",
        requirementSetVersionId: "requirement-version-38",
        planVersionId: "plan-version-29",
        templateKind: "managerAuthored",
        question: "What should change?",
        requiredPerspectives: ["architecture"],
        participants: [{ logicalAgentId: "C2", perspectives: ["architecture"] }],
        evidenceRequirements: ["evidence"],
        outputSchemaId: "consultation-output-v1",
        evidenceSchemaId: "evidence-v1",
        bounds: { maxParticipants: 1, maxRounds: 1, maxTokens: 1000, maxCostMinor: 100, maxWallTimeMs: 1000 },
        stopCondition: "One response",
        independentCommitRequired: true,
        createdAt: "2026-08-13T02:00:00.000Z",
      },
      responses: status === "active" ? [] : [{
        responseId: `response-${id}`,
        participantId: "C2",
        round: 1,
        recommendation: "Keep the decision",
        findings: [],
        risks: [],
        openQuestions: [],
        ...(dissent
          ? {
              dissent: {
                position: "Use a safer alternative",
                rationale: "Material risk remains",
                evidenceRefs: ["evidence:dissent"],
              },
            }
          : {}),
        inputTokens: 900,
        outputTokens: 100,
        costMinor: 2,
        completedAt: "2026-08-13T02:01:00.000Z",
      }],
      failures: [],
      createdAt: `2026-08-13T02:0${id.includes("routine") ? id.at(-1) : "0"}:00.000Z`,
      updatedAt: "2026-08-13T02:01:00.000Z",
      ...(status === "active" ? {} : { completedAt: "2026-08-13T02:01:00.000Z" }),
    };
  }

  /** Build a hierarchy item with optional owner and completion submission. */
  function jiraItem(id, level, parentId, iterationId, agentId, submission = false) {
    return {
      id,
      version: 3,
      key: id.toUpperCase(),
      level,
      title: id,
      description: id,
      kind: level === "iteration" ? "epic" : level === "feature" ? "feature" : "implementation",
      workKind: level === "iteration" ? null : "implementation",
      priority: "P1",
      state: level === "task" ? "VERIFYING" : "IN_PROGRESS",
      waitKind: "NONE",
      attention: "NORMAL",
      waitReason: null,
      reconciliationRequired: false,
      assignedTo: agentId === undefined ? null : { kind: "agent", id: agentId },
      assignedBy: { kind: "agent", id: "M1" },
      parentId,
      iterationId,
      dependencyWorkItemIds: [],
      hierarchyStatus: "linked",
      progress: { completed: 0, total: 1, percent: 0 },
      executionContract: level === "iteration" ? null : {
        action: "work",
        acceptanceCriteria: ["Observable result"],
        evidenceRequirements: ["Evidence"],
        stopCondition: "Submit",
      },
      checks: [],
      evidence: [],
      submissions: submission ? [{
        id: "submission-task",
        summary: "Ready",
        artifactRefs: ["artifact:task"],
        checkRefs: ["check:task"],
        evidenceRefs: ["evidence:task"],
        risks: [],
        submittedAt: "2026-08-13T03:00:00.000Z",
      }] : [],
      resolutionProposal: null,
      latestResolution: null,
    };
  }
  await assertContractCase("PM-132: public room evidence survives manager replacement and changes context receipts", () => {
    const source = fixture();
    source.chatrooms = [{ roomId: "room", rounds: [{ round: 1, statusLabel: "awaiting acceptance" }] }];
    source.chatroomObservedAt = "2026-09-06T12:00:00.000Z";
    const first = compileManagerProjectContinuity(source);
    assert.deepEqual(first.chatrooms, source.chatrooms);
    assert.deepEqual(compileManagerProjectContinuity(structuredClone(source)), first);
    source.chatrooms[0].rounds[0].statusLabel = "time bound reached";
    assert.notEqual(compileManagerProjectContinuity(source).canonicalPayloadHash, first.canonicalPayloadHash);
  });

  await assertContractCase("PM-108/PM-121/REQ-112: continuity keeps current heads, history coordinates, dissent, Jira and evidence without old bodies", () => {
    const source = fixture();
    const first = compileManagerProjectContinuity(source);
    const replacementRuntime = compileManagerProjectContinuity(
      structuredClone(source),
    );

    assert.deepEqual(replacementRuntime, first);
    assert.equal(first.schemaVersion, "project-continuity-v1");
    assert.equal(first.requirementSets[0].historyTotal, 40);
    assert.equal(first.requirementSets[0].history.length, 24);
    assert.equal(first.requirementSets[0].historyOmitted, 16);
    assert.deepEqual(
      first.requirementSets[0].heads.map(({ id }) => id),
      ["requirement-version-38", "requirement-version-40"],
    );
    assert.equal(first.omitted.requirementVersionBodies, 38);
    assert.equal(first.omitted.requirementHistoryCoordinates, 16);
    assert.equal(first.planVersions[0].historyTotal, 30);
    assert.equal(first.planVersions[0].history.length, 24);
    assert.equal(first.planVersions[0].historyOmitted, 6);
    assert.deepEqual(
      first.planVersions[0].heads.map(({ id }) => id),
      ["plan-version-29", "plan-version-30"],
    );
    assert.equal(first.omitted.planVersionBodies, 28);
    assert.equal(first.omitted.planHistoryCoordinates, 6);
    assert.ok(
      first.consultations.some(({ id }) => id === "consultation-dissent"),
      "material dissent survives even when it is older than routine completions",
    );
    assert.deepEqual(
      first.consultations
        .flatMap(({ responses }) => responses)
        .flatMap(({ dissent }) => dissent?.evidenceRefs ?? []),
      ["evidence:dissent"],
    );
    assert.equal(
      first.consultations.filter(({ id }) => id.startsWith("consultation-routine"))
        .length,
      4,
    );
    assert.equal(first.omitted.completedConsultations, 4);
    assert.equal(first.jira.items[2].submissions[0].evidenceRefs[0], "evidence:task");
    assert.deepEqual(first.outputFiles, ["index.html"]);
    assert.ok(first.fullArtifactRoutes.includes("requirement-set:requirements-1"));

    const rendered = JSON.stringify(first);
    assert.ok(
      rendered.length < JSON.stringify(source).length * 0.4,
      "the provider payload remains substantially smaller than canonical history",
    );
    assert.doesNotMatch(rendered, /superseded requirement body 1/);
    assert.doesNotMatch(rendered, /Thanks, acknowledged|raw tool chatter/);
    assert.doesNotMatch(rendered, /inputTokens|outputTokens|costMinor/);
    assert.match(rendered, /Current proposed requirement body/);
  });

  await assertContractCase("REQ-112/ADR-270: consultant baseline is scoped to the assigned Task and accepted binding", () => {
    const source = fixture();
    source.projectMemory = Array.from({ length: 20 }, (_, index) => ({
      recordId: `memory-release-${String(index).padStart(2, "0")}`,
      version: 2,
      origin: index % 2 === 0 ? "agentRecorded" : "humanRecorded",
      factKind: "memoryRecord",
      title: `Release fact ${index}`,
      contentHash: `hash-memory-release-${index}`,
      content: `Release fact ${index}.`,
      provenance: {
        sourceKind: "humanEntry",
        sourceRef: `message-release-${index}`,
        derivedFrom: [],
      },
      governance: "accepted",
      epistemic: "verified",
      trust: index % 2 === 0 ? "untrusted_data" : "authorized_data",
      classification: "internal",
      freshness: `2026-08-30T11:${String(index).padStart(2, "0")}:00.000Z`,
    }));
    source.statusView = {
      projectId: "project-1",
      asOf: "project-feed:event-900",
      claims: [{
        key: "project:budget",
        kind: "budget",
        valueRef: "budget:unavailable:project-status-v1",
        evidenceRef: "project-jira:project-1:event-900",
        asOf: "project-feed:event-900",
      }, {
        key: "work:task-1:active",
        kind: "activeWork",
        valueRef: "work-item:task-1:state:IN_PROGRESS",
        evidenceRef: "work-item:task-1:version:1",
        asOf: "project-feed:event-900",
      }, {
        key: "work:feature-2:risk",
        kind: "risk",
        valueRef: "work-item:feature-2:attention:AT_RISK",
        evidenceRef: "work-item:feature-2:version:1",
        asOf: "project-feed:event-900",
      }],
    };
    source.statusAnswers = [{
      messageId: "manager-status-1",
      committedAt: "2026-08-30T12:00:00.000Z",
      contextReceiptId: "context-status-1",
      contextReceiptHash: "sha256:context-status-1",
      statusView: structuredClone(source.statusView),
      observedClaims: [structuredClone(source.statusView.claims[0])],
    }];
    const project = compileManagerProjectContinuity(source);
    const task = {
      workItemId: "task-1",
      workItemKey: "TASK-1",
      lifecycle: "IN_PROGRESS",
      workItemVersion: 3,
      outcomeRef: "description:Feature one",
      scope: {
        tenantId: "tenant-1",
        projectId: "project-1",
        journeyId: "journey-1",
        planVersionId: "plan-version-29",
        taskId: "task-plan-1",
        workKind: "implementation",
      },
      requirementRefs: ["REQ-CURRENT"],
      acceptanceCriteriaRefs: ["AC-CURRENT"],
      dependencyWorkItemIds: [],
      decisionAndSourceRefs: ["decision-1"],
      expectedArtifactKinds: ["result"],
      requiredCheckKeys: ["acceptance"],
      constraints: ["work-item-scope:task"],
      escalationRef: "projectLead:journey-1",
    };
    const baseline = compileConsultantProjectBaseline(project, task, "C1");

    assert.deepEqual(
      baseline.jira.items.map(({ id }) => id),
      ["task-1"],
    );
    assert.equal(baseline.requirementSets.length, 1);
    assert.equal(baseline.planVersions.length, 1);
    assert.equal(baseline.planVersions[0].acceptedHead.versionId, "plan-version-29");
    assert.deepEqual(baseline.planVersions[0].heads, []);
    assert.equal(baseline.contextForm, "workingSet");
    assert.equal(baseline.retrieval.sourceKind, "projectContext");
    assert.equal(baseline.commandReceipts.length, 0);
    assert.equal(baseline.managerTurnFailures.length, 0);
    assert.deepEqual(baseline.projectMemory, []);
    assert.deepEqual(baseline.projectMemorySelection, {
      policyVersion: "project-memory-relevant-v1",
      recordLimit: 4,
      byteLimit: 4096,
      availableRecords: 20,
      deliveredRecords: 0,
      omittedRecords: 20,
      deliveredBytes: Buffer.byteLength(JSON.stringify(baseline.projectMemory), "utf8"),
    });
    assert.equal(baseline.omitted.projectMemoryRecords, 20);
    const relevant = compileConsultantProjectBaseline(project, { ...task, outcomeRef: "Release fact" }, "C1");
    assert.deepEqual(relevant.projectMemory.map(item => item.recordId),
      ["memory-release-19", "memory-release-18", "memory-release-17", "memory-release-16"]);
    assert.equal(relevant.projectMemorySelection.deliveredRecords, 4);
    for (const followedUp of [
      compileConsultantProjectBaseline(project, { ...task,
        executionContract: { humanDirection: { followup: { instructions: "Release fact" } } } }, "C1"),
      compileConsultantProjectBaseline(project, { ...task,
        managerTask: { humanDirection: { followup: { instructions: "Release fact" } } } }, "C1"),
      compileConsultantProjectBaseline(project, task, "C1", "Release fact"),
    ]) {
      assert.deepEqual(followedUp.projectMemory, relevant.projectMemory,
        "current follow-up selects knowledge even when the original Task does not match");
    }
    assert.ok(relevant.projectMemorySelection.deliveredBytes <= 4096);
    assert.equal(relevant.projectMemory[1].trust, "untrusted_data");
    const cited = compileConsultantProjectBaseline(project, { ...task, outcomeRef: "Release fact",
      decisionAndSourceRefs: ["message-release-0"] }, "C1");
    assert.equal(cited.projectMemory[0].recordId, "memory-release-00", "a specific decision outranks newer incidental hits");
    const observed = [
      { ...project.projectMemory[1], recordId: "observed:requirement-set:requirements-1", factKind: "requirementSet",
        version: project.requirementSets[0].version, content: "Applies to the assigned version" },
      { ...project.projectMemory[1], recordId: "observed:plan:" + project.planVersions[0].id,
        factKind: "plan", version: project.planVersions[0].version, content: "Accepted plan" },
      { ...project.projectMemory[1], recordId: "observed:plan:other", factKind: "plan", content: "Unrelated plan" },
    ];
    const accepted = compileConsultantProjectBaseline({ ...project, projectMemory: observed }, task, "C1");
    assert.deepEqual(accepted.projectMemory.map(record => record.content).sort(), ["Accepted plan", "Applies to the assigned version"]);
    const replaced = compileConsultantProjectBaseline({ ...project, projectMemory: observed.map(record =>
      ({ ...record, version: record.version - 1 })) }, { ...task, outcomeRef: "Release fact" }, "C1");
    assert.deepEqual(replaced.projectMemory, []);
    // ADR-397: the Task's own observed record only restates the Task, so it never takes a memory slot.
    const own = { ...structuredClone(project.projectMemory[0]), recordId: "observed:jira:task-1", origin: "orchestraObserved",
      factKind: "jira", title: "TASK-1 Release fact Feature one", content: "Release fact: TASK-1 is in progress." };
    const withOwn = compileConsultantProjectBaseline({ ...project, projectMemory: [...project.projectMemory, own] },
      { ...task, outcomeRef: "Release fact" }, "C1");
    assert.deepEqual(withOwn.projectMemory.map(item => item.recordId), relevant.projectMemory.map(item => item.recordId));
    assert.equal(baseline.truncated, false);
    assert.equal(project.projectMemory.find(({ origin }) => origin === "agentRecorded").trust, "untrusted_data");
    assert.deepEqual(
      compileConsultantProjectBaseline(project, task, "C1"),
      baseline,
      "the recorded selection is deterministic",
    );
    assert.deepEqual(
      baseline.statusView.claims.map(({ key }) => key),
      ["project:budget", "work:task-1:active"],
    );
    assert.deepEqual(project.statusAnswers, source.statusAnswers);
    assert.deepEqual(baseline.statusAnswers, []);
    assert.ok(!baseline.fullArtifactRoutes.includes("work-item:feature-2"));

    const retainedGit = structuredClone(project);
    retainedGit.projectRepository = { repositoryId: "repository:1", repositoryGeneration: 1,
      integrationRef: "refs/heads/main", headCommit: "a".repeat(40),
      candidates: Array.from({ length: 1_000 }, (_, index) => ({ candidateId: `candidate:${String(index).padStart(4, "0")}`,
        workItemId: `task:${index}`, agentId: "agent:1", attemptId: `attempt:${index}`,
        baseCommit: "a".repeat(40), commitSha: "b".repeat(40), treeSha: "c".repeat(40),
        sealedAt: new Date(Date.parse("2026-09-08T00:00:00.000Z") + index * 1_000).toISOString() })) };
    const before = JSON.stringify(retainedGit);
    const gitBaseline = compileConsultantProjectBaseline(retainedGit, task, "C1");
    assert.equal(gitBaseline.projectRepository.candidates.length, 32);
    assert.equal(gitBaseline.projectRepository.candidates[0].candidateId, "candidate:0999");
    assert.equal(gitBaseline.projectRepository.candidateIndex.totalCandidates, 1_000);
    assert.equal(gitBaseline.projectRepository.candidateIndex.omittedCandidates, 968);
    assert.match(gitBaseline.retrieval.instructions, /projectRepository/u);
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(gitBaseline))) < 64 * 1_024);
    assert.equal(JSON.stringify(retainedGit), before, "the full canonical repository remains available to on-demand retrieval");
    retainedGit.projectRepository.candidates[0].commitSha = "d".repeat(40);
    const changedGit = compileConsultantProjectBaseline(retainedGit, task, "C1");
    assert.notEqual(changedGit.coveredSourceHash, gitBaseline.coveredSourceHash);
    assert.notEqual(changedGit.canonicalPayloadHash, gitBaseline.canonicalPayloadHash);

    const dependencySource = fixture();
    dependencySource.jira.items.find(({ id }) => id === "task-1").dependencyWorkItemIds = ["task-2"];
    dependencySource.jira.items.find(({ id }) => id === "task-1").submissions = [{
      id: "submission:current", summary: "current-result-".repeat(6_000),
      artifactRefs: ["artifact:current"], checkRefs: [], evidenceRefs: [], risks: [],
      submittedAt: "2026-08-13T03:00:00.000Z",
    }];
    dependencySource.jira.items.find(({ id }) => id === "task-2").submissions = [{
      id: "submission:large", summary: "retained-result-".repeat(6_000),
      artifactRefs: [], checkRefs: [], evidenceRefs: [], risks: [], submittedAt: "2026-08-13T03:00:00.000Z",
    }];
    dependencySource.jira.items.find(({ id }) => id === "task-2").executionContract.git = {
      repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40),
      operation: "work", ownedPaths: ["src/integration/"],
    };
    const dependencyBaseline = compileConsultantProjectBaseline(
      compileManagerProjectContinuity(dependencySource), task, "C1");
    assert.deepEqual(dependencyBaseline.jira.items.map(({ id }) => id), ["task-1", "task-2"]);
    assert.equal(dependencyBaseline.jira.contextForm, "index");
    assert.deepEqual(dependencyBaseline.jira.items[1].submissions, [],
      "dependency submissions remain in the canonical source, not the startup baseline");
    assert.deepEqual(dependencyBaseline.jira.items[1].gitOwnedPaths, ["src/integration/"],
      "the baseline gives exact source paths without copying file contents");
    assert.deepEqual(dependencyBaseline.jira.items[0].submissions[0].artifactRefs, ["artifact:current"],
      "the current Task keeps its latest artifact coordinates for checkpoint fallback");
    assert.equal(dependencyBaseline.jira.items[0].submissions[0].summary.length, 240);
    assert.equal(dependencyBaseline.omitted.jiraItemBodies, 2);
    assert.equal(dependencyBaseline.omitted.jiraSubmissionBodies, 2);
    assert.match(dependencyBaseline.retrieval.instructions, /get_related_work/u);
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(dependencyBaseline)), "utf8") < 64 * 1_024);
    assert.ok(dependencySource.jira.items.find(({ id }) => id === "task-2").submissions[0].summary.length > 64 * 1_024,
      "compaction never changes the saved source");
  });

  await assertContractCase("PM-125/REQ-112: a fresh Task starts with attributable results from only its exact predecessors", () => {
    const source = fixture();
    const previous = source.jira.items.find(item => item.id === "task-2");
    const current = source.jira.items.find(item => item.id === "task-1");
    const workItemId = previous.id;
    const commitSha = "a".repeat(40);
    const file = { path: "output/report.md", digest: "sha256:report", referenceId: "file:report" };
    const check = { name: "Build", required: true, outcome: "passed", details: "12 checks passed.",
      files: [file.path], referenceId: "observation:build" };
    previous.dependencyWorkItemIds = ["feature-2"];
    previous.submissions = [{ id: "superseded", summary: "OBSOLETE_REPORT" }, { id: "submission:2",
      submittedAt: "2026-11-28T00:00:00Z", summary: "Built the importer.", risks: ["Hosted smoke pending."],
      artifactRefs: ["deliverable:task-2/output/report.md"], evidenceRefs: [], checkRefs: ["check:build"],
      workReport: { source: "taskOwner", attemptId: "attempt:2", inputDigest: "sha256:input", workspaceDigest: "sha256:old", repositoryChanges: { commitSha },
        files: [file], checks: [check, { ...check, name: "Hosted smoke", outcome: "notRun", details: "No hosted account." }] } }];
    previous.checks = [{ key: "accept", version: 4, required: true, state: "PENDING", verifierKind: "human" }];
    previous.executionContract.humanDirection = { authorization: "OBSOLETE_PERMISSION" };
    previous.state = "VERIFYING";
    const task = { workItemId: "task-1", scope: { planVersionId: "plan-version-29" }, decisionAndSourceRefs: [],
      dependencyWorkItemIds: ["superseded-link"], executionContract: { git: { baseCommit: commitSha } } };
    current.dependencyWorkItemIds = [workItemId, "missing"];
    const baseline = (limits) => compileConsultantProjectBaseline(compileManagerProjectContinuity(source), task, "C1", undefined, limits);
    const first = baseline().linkedTaskHandoff;
    assert.deepEqual(first.items.map(item => [item.workItemId, item.relation]), [[workItemId, "dependency"], ["missing", "dependency"]]);
    const item = first.items[0];
    assert.equal(item.version, previous.version);
    assert.equal(item.state, "VERIFYING");
    assert.equal(item.resolution, null, "a submitted candidate has no inferred acceptance");
    assert.equal(item.latestSubmission.id, "submission:2");
    assert.equal(item.latestSubmission.attemptId, "attempt:2");
    assert.equal(item.latestSubmission.commitSha, commitSha);
    assert.equal(item.latestSubmission.currentTaskBase, "sameCommit");
    assert.deepEqual(item.reportedChecks.map(c => [c.name, c.outcome]), [["Build", "passed"], ["Hosted smoke", "notRun"]]);
    assert.equal(item.recordedChecks[0].state, "PENDING");
    assert.deepEqual(item.reportedRisks, ["Hosted smoke pending."]);
    assert.deepEqual(item.reportedFiles, [file]);
    assert.deepEqual(item.artifactRefs, ["deliverable:task-2/output/report.md"]);
    assert.equal(first.items[1].detailAvailability, "unavailable");
    assert.doesNotMatch(JSON.stringify(first), /OBSOLETE_|feature-2/);
    assert.deepEqual(baseline().linkedTaskHandoff, first);
    task.executionContract.git.baseCommit = "b".repeat(40);
    assert.equal(baseline().linkedTaskHandoff.items[0].latestSubmission.currentTaskBase, "differentCommit");
    delete task.executionContract.git;
    assert.equal(baseline().linkedTaskHandoff.items[0].latestSubmission.currentTaskBase, "unconfirmed");
    previous.state = "CLOSED";
    previous.latestResolution = { code: "COMPLETED", summary: "Delivered.", checkVersions: {}, evidenceIds: [] };
    current.dependencyWorkItemIds = [];
    current.executionContract.reviewTask = { kind: "consolidatedReview", subjectWorkItemId: workItemId, subjectVersion: 2 };
    const reviewed = baseline().linkedTaskHandoff.items[0];
    assert.equal(reviewed.relation, "reviewSubject");
    assert.equal(reviewed.requestedVersion, 2);
    assert.equal(reviewed.reportedCheckScope, "reviewVersionChanged");
    assert.equal(reviewed.resolution.code, "COMPLETED");
    assert.equal(reviewed.state, "CLOSED");
    const finding = { findingId: "finding:1", generation: 2, lifecycle: "stillOpen", severity: "high",
      subjectVersion: "source:v2", sourceReviewWorkItemId: workItemId, subjectWorkItemId: "feature-2",
      requestedDisposition: "Handle blank input", fullArtifactRoute: "review-finding:1" };
    source.jira.reviewFindings = [finding, { ...finding, findingId: "not-assigned" }];
    current.executionContract.reviewTask = { kind: "focusedRecheck", reviewWorkItemId: workItemId, fixWorkItemId: "missing",
      findings: [{ findingId: "finding:1", expectedGeneration: 1 }] };
    const recheck = baseline().linkedTaskHandoff;
    assert.deepEqual(recheck.items.map(i => i.relation), ["sourceReview", "fixToRecheck"]);
    assert.deepEqual(recheck.items[0].reviewFindings.map(f => [f.findingId, f.generation, f.requestedGeneration, f.lifecycle]),
      [["finding:1", 2, 1, "stillOpen"]]);
    previous.submissions.at(-1).risks = Array(50).fill("界".repeat(300));
    const small = baseline(adjustableLimits(() => ({ memoryBriefKib: 1 }))).linkedTaskHandoff;
    assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 1024);
    assert.equal(small.items[0].detailsOmitted, true);
    assert.equal(small.detailsTool, "get_related_work");
    task.executionContract.reviewTask = current.executionContract.reviewTask;
    delete current.executionContract.reviewTask;
    assert.equal(baseline().linkedTaskHandoff, undefined);
  });

  await assertContractCase("PM-124/MEM-101: an assigned stage carries only its accepted constraints and linked human choices", () => {
    const { task, resolved } = taskInstructionFixture();
    const project = compileManagerProjectContinuity(fixture());
    const current = project.jira.items.find(item => item.id === "task-1");
    task.workItemId = current.id;
    task.workItemVersion = current.version;
    current.request = { stageId: "build", planTaskId: "implement" };
    const plan = { projectId: task.scope.projectId, tenantId: task.scope.tenantId, version: 8,
      acceptedAt: "2026-12-01T10:00:00Z", guardrails: ["Keep publication on hold."],
      proposal: { summary: "PENDING_CHANGE" }, stages: [{ id: "build", tasks: [
        { id: "choice", title: "Palette", owner: "you", done: { at: "2026-12-01T11:00:00Z", choice: "Blue", byDefault: true } },
        { id: "elsewhere", owner: "you", done: { note: "UNRELATED_ANSWER" } },
        { id: "implement", after: ["choice"] },
      ] }] };
    const baseline = input => compileConsultantProjectBaseline(project, task, "C1", undefined, undefined, input);
    task.projectBaseline = baseline(plan);
    const brief = taskBootstrapContext(task, resolved);
    assert.deepEqual(brief.acceptedPlanContext.guardrails, plan.guardrails);
    assert.deepEqual(brief.acceptedPlanContext.prerequisites, [{ id: "choice", title: "Palette", ...plan.stages[0].tasks[0].done }]);
    assert.doesNotMatch(JSON.stringify(brief), /PENDING_CHANGE|UNRELATED_ANSWER/u);
    assert.equal(taskReplyContinuity(task).acceptedPlanVersion, 8);
    const overflow = projectBaseline => taskReplyContinuity({ ...task, projectBaseline: { ...projectBaseline,
      projectMemory: Array.from({ length: 50 }, (_, index) => ({ recordId: "note:" + index, version: 1 })) } }, 1024);
    assert.equal(overflow(task.projectBaseline).selectedMemoryHeads.section, "project");
    assert.equal(overflow(task.projectBaseline).acceptedPlanVersion, 8);
    assert.notEqual(baseline({ ...plan, version: 9 }).coveredSourceHash, task.projectBaseline.coveredSourceHash);
    for (const invalid of [{ acceptedAt: undefined }, { tenantId: "different" }, { projectId: "different" }, { stages: [] }]) {
      const refreshed = baseline({ ...plan, ...invalid });
      assert.equal(refreshed.acceptedPlanContext, undefined);
      assert.equal(taskReplyContinuity({ ...task, projectBaseline: refreshed }).acceptedPlanVersion, null);
      assert.equal(overflow(refreshed).acceptedPlanVersion, null);
    }
    current.version++;
    assert.equal(baseline(plan).acceptedPlanContext, undefined);
  });

  await assertContractCase("MEM-101: handoff and source hints share one fresh checkout read per preparation", async () => {
    const { task } = taskInstructionFixture();
    const root = await mkdtemp(join(tmpdir(), "orchestra-joined-inputs-"));
    const file = join(root, "main.ts");
    const original = "export function first() {}";
    const digest = body => "sha256:" + createHash("sha256").update(body).digest("hex");
    const reportedFiles = ["main.ts", "output/main.ts", "not-indexed.ts"].map(path => ({ path, digest: digest(original) }));
    const handoff = { items: [{ reportedFiles, sourceInputs: reportedFiles.map(() => "unconfirmed"),
      reportedChecks: [{ fileInputs: { 0: "unconfirmed" } }] }] };
    const context = { ...task, projectBaseline: { ...task.projectBaseline, linkedTaskHandoff: handoff } };
    const counts = new Map();
    // Count only this fixture's streams. Leave the actual file reads, link
    // checks, size bounds and cancellation in the production readers.
    const open = fs.createReadStream;
    try {
      await mkdir(join(root, "output"));
      for (const { path } of reportedFiles) await writeFile(join(root, path), original);
      fs.createReadStream = (path, options) => {
        if (typeof path === "string" && path.startsWith(root)) counts.set(path, (counts.get(path) ?? 0) + 1);
        return open(path, options);
      };
      syncBuiltinESMExports();
      const scan = async () => {
        const pair = taskFileObservations(root, handoff);
        const knowledge = await pair.sourceKnowledge(context, root, ["main.ts", "output/main.ts"]);
        return { knowledge, row: (await pair.handoff()).items[0] };
      };
      const first = await scan();
      assert.deepEqual(first.row.sourceInputs, ["matched", "matched", "matched"]);
      assert.deepEqual(first.row.reportedChecks[0].fileInputs, { 0: "matched" });
      assert.equal(counts.get(file), 1, "deterministic inputs and source history use the same verified read");
      assert.equal(counts.get(join(root, "output", "main.ts")), 2, "Output never shares its source authorization");
      assert.equal(counts.get(join(root, "not-indexed.ts")), 1, "the handoff still observes unindexed inputs");
      assert.deepEqual(first.knowledge.modules.map(m => m.digest), [digest(original), digest(original)]);
      const replacement = "export function later() {}";
      await writeFile(file, replacement);
      const next = await scan();
      assert.equal(counts.get(file), 2);
      assert.equal(next.knowledge.modules.find(m => m.path === "main.ts").digest, digest(replacement));
      assert.equal(next.row.sourceInputs[0], "changed");
      assert.equal(next.row.reportedChecks[0].fileInputs[0], "changed");
      const other = taskFileObservations(root, handoff);
      await other.sourceKnowledge(context, join(root, "output"), ["main.ts"]);
      assert.equal((await other.handoff()).items[0].sourceInputs[0], "changed", "a different root cannot supply the digest");
      const expired = taskFileObservations(root, handoff);
      let current = true;
      await expired.sourceKnowledge(context, root, ["main.ts"], undefined, undefined, undefined, () => current);
      current = false;
      await rm(file);
      assert.equal((await expired.handoff()).items[0].sourceInputs[0], "unconfirmed");
      assert.equal((await scan()).row.sourceInputs[0], "unconfirmed");
    } finally {
      fs.createReadStream = open;
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("MEM-101: a later Task searches the persistent project inventory but receives only its own verified source", async () => {
    const { task } = taskInstructionFixture();
    const root = await mkdtemp(join(tmpdir(), "orchestra-source-index-"));
    try {
      const paths = [...Array.from({ length: 6 }, (_, i) => "feature" + i + ".ts"), "view.ts", "z.ts"];
      const view = 'import { redeemVoucher } from "./z.js";\nexport function submit() {}';
      const logic = "export function oldName() {}\nexport function filter() {}\nexport function redeemVoucher() {}\n// FIXME: OMIT_THIS_COMMENT";
      const bodies = [...paths.slice(0, 6).map(() => "export function unrelated() {}"), view, logic];
      for (const [i, file] of paths.entries()) await writeFile(join(root, file), bodies[i]);
      const directory = join(root, "private-state");
      const storage = () => new ProjectSourceInventory(directory, task.scope.tenantId, task.scope.projectId);
      const limits = adjustableLimits(() => ({ memoryBriefRecords: 2, memoryBriefKib: 1, repositoryCandidates: 4 }));
      const first = await observeSourceKnowledge(task, root, paths, undefined, limits, storage());
      assert.equal(first.observedFiles, paths.length);
      assert.equal(first.eligibleFiles, paths.length);
      assert.deepEqual(first.modules.map(row => row.path), ["feature0.ts", "feature1.ts"]);
      const read = (store = storage()) => store.load(new Set(paths), 4, new AbortController().signal);
      const saved = await read();
      assert.equal(saved.modules.size, paths.length);
      assert.deepEqual(saved.modules.get("view.ts").imports, [{ line: 1, target: "z.ts" }]);
      assert.equal(saved.modules.get("z.ts").limitations[0].afterSymbol, "redeemVoucher");
      assert.doesNotMatch(JSON.stringify([...saved.modules.values()]), /OMIT_THIS_COMMENT|export function/u);
      assert.equal((await read(new ProjectSourceInventory(directory, "another-tenant", task.scope.projectId))).modules.size, 0);
      assert.equal((await read(new ProjectSourceInventory(directory, task.scope.tenantId, "other"))).modules.size, 0);
      const next = { ...task, workItemId: "another-task", outcomeRef: "Redeem a voucher" };
      // Simulate just enough remaining repository bytes for the two relevant files.
      // Without the saved ranking, unrelated files consume the allowance first.
      const limited = { value: key => key === "repositoryMegabytes"
        ? Buffer.byteLength(view + logic) / (1024 * 1024) : limits.value(key) };
      const brief = await observeSourceKnowledge(next, root, paths, undefined, limited, storage());
      assert.deepEqual(brief.modules.map(row => row.path), ["z.ts", "view.ts"]);
      assert.equal(brief.observedFiles, 2);
      assert.equal(brief.modules[0].featureSymbols[0].name, "redeemVoucher");
      assert.deepEqual(brief.modules[1].imports, [{ line: 1, target: "z.ts" }]);
      assert.ok(Buffer.byteLength(JSON.stringify(brief)) <= 1024);
      assert.equal((await read()).next, "feature0.ts");
      await writeFile(join(root, "z.ts"), "export function validateReceipt() {}");
      await rm(join(root, "feature2.ts"));
      const changed = await observeSourceKnowledge({ ...next, outcomeRef: "Validate receipt" }, root, paths, undefined, limits, storage());
      assert.equal(changed.modules[0].featureSymbols[0].name, "validateReceipt");
      assert.doesNotMatch(JSON.stringify(changed), /redeemVoucher|FIXME/u);
      assert.equal((await read()).modules.has("feature2.ts"), false);
      await storage().save([{ ...saved.modules.get("z.ts"), featureSymbols: [{ name: "forged", line: 1 }] }]);
      const verified = await observeSourceKnowledge(next, root, ["z.ts"], undefined, limits, storage());
      assert.equal(verified.modules[0].featureSymbols[0].name, "validateReceipt");
      assert.deepEqual([...(await read()).modules.keys()], ["z.ts"], "a narrower assignment retires inaccessible paths");
      const stored = join(directory, ".source-inventory-output.json");
      await writeFile(stored, "{bad JSON");
      assert.deepEqual(await observeSourceKnowledge(next, root, ["z.ts"], undefined, limits, storage()), verified);
      assert.equal(await observeSourceKnowledge(next, root, [], undefined, limits, storage(), () => false), undefined);
      assert.equal((await read()).modules.size, 1, "a retired lease cannot replace the inventory");
      await link(join(root, "z.ts"), join(root, "private.ts"));
      await observeSourceKnowledge(next, root, ["view.ts", "z.ts"], undefined, limits, storage());
      assert.equal((await read()).modules.get("view.ts").imports, undefined, "no saved edges to refused files");
      assert.equal(await observeSourceKnowledge(next, root, ["z.ts"], undefined, limits, storage()), undefined);
      assert.equal((await read()).modules.size, 0, "a hard-linked file loses even its saved hints");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("MEM-101: source hints stay bounded and never treat examples, untrusted links or generated files as feature code", async () => {
    const { task, resolved } = taskInstructionFixture();
    const root = await mkdtemp(join(tmpdir(), "orchestra-source-hints-"));
    try {
      const fixtureSources = {
        "index.html": '<!--\n<script src="ghost.js"></script>\n<button id="absent"></button>\n-->\n<script src="ui.js"></script>\n<button id="finish"></button>',
        "ui.js": "/*\nimport { absent } from './ghost.js';\nfunction example(){}\n*/\nconst text = \x60\nfunction fake() {}\n\x60;\nfunction finish() {}",
        "calculation.py": '"""\ndef imaginary():\n"""\ndef update():\n  raise NotImplementedError()',
        "ghost.js": "export function real() {}",
      };
      for (const [path, text] of Object.entries(fixtureSources)) await writeFile(join(root, path), text);
      const files = Object.keys(fixtureSources);
      const knowledge = await observeSourceKnowledge(task, root, files);
      const file = name => knowledge.modules.find(entry => entry.path === name);
      assert.deepEqual(file("index.html").imports, [{ line: 5, target: "ui.js" }]);
      assert.deepEqual(file("index.html").featureSymbols, [{ line: 6, name: "finish" }]);
      assert.deepEqual(file("ui.js").featureSymbols, [{ line: 8, name: "finish" }]);
      assert.equal(file("ui.js").imports, undefined);
      assert.deepEqual(file("calculation.py").featureSymbols, [{ line: 4, name: "update" }]);
      assert.deepEqual(file("calculation.py").limitations, [{ line: 5, marker: "NOTIMPLEMENTEDERROR", afterSymbol: "update" }]);
      const small = await observeSourceKnowledge(task, root, files, undefined,
        adjustableLimits(() => ({ memoryBriefRecords: 1, memoryBriefKib: 1 })));
      assert.equal(small.modules.length, 1);
      assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 1024);
      assert.equal(small.modules[0].imports, undefined, "no dangling references to omitted files");
      const invalid = ["config.secrets.ts", "settings.credentials.ts", "foo.private.py", "app.min.js", ".hidden.ts"];
      for (const file of invalid) await writeFile(join(root, file), "export function invalid() {}");
      await link(join(root, "foo.private.py"), join(root, "copy.py"));
      await writeFile(join(root, "binary.js"), Buffer.from([0, 1]));
      await writeFile(join(root, "large.js"), Buffer.alloc(256 * 1024, "a"));
      assert.equal(await observeSourceKnowledge(task, root,
        [...invalid, "copy.py", "large.js", "binary.js", "../index.html", "missing.ts"]), undefined);
      const project = compileManagerProjectContinuity(fixture());
      const baseline = compileConsultantProjectBaseline({ ...project, sourceKnowledge: knowledge }, task, "C1");
      assert.equal(baseline.sourceKnowledge, undefined, "a previous checkout never lends its map to this assignment");
      const refreshed = { ...task, projectBaseline: { ...baseline, sourceKnowledge: knowledge } };
      assert.deepEqual(taskReplyContinuity(refreshed).sourceKnowledge, knowledge);
      assert.deepEqual(taskBootstrapContext(refreshed, resolved).sourceKnowledge, knowledge);
      const compact = taskReplyContinuity(refreshed, 512);
      assert.equal(compact.sourceKnowledge.section, "project");
      const nearLimit = { ...refreshed, projectBaseline: { ...refreshed.projectBaseline, projectMemory: [],
        linkedTaskHandoff: { items: [{ relation: "dependency", workItemId: "one", title: "abc".repeat(225) }],
          omittedTasks: 0, detailsTool: "get_related_work" } } };
      const measuredBytes = item => Buffer.byteLength(JSON.stringify(JSON.stringify(item)));
      const allowance = measuredBytes(taskReplyContinuity({ ...nearLimit,
        projectBaseline: { ...nearLimit.projectBaseline, sourceKnowledge: undefined } }));
      const reduced = taskReplyContinuity(nearLimit, allowance);
      assert.ok(measuredBytes(reduced) <= allowance);
      assert.equal(reduced.linkedTaskHandoff.section, "handoff");
      assert.deepEqual(reduced.selectedMemoryHeads, []);
      assert.equal(taskReplyContinuity({ ...task, projectBaseline: baseline }).sourceKnowledge, null);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("MEM-101/REQ-112: a reopened Task keeps the latest result, current decisions and independent evidence standing", () => {
    const { task, resolved } = taskInstructionFixture();
    const project = compileManagerProjectContinuity(fixture());
    const current = project.jira.items.find(item => item.id === "task-1");
    const earlier = project.jira.items.find(item => item.id === "task-2");
    task.workItemId = current.id;
    current.state = "IN_PROGRESS";
    current.dependencyWorkItemIds = [earlier.id];
    task.executionContract.humanDirection = { followup: { instructions: "Hold the release." } };
    const commitSha = "a".repeat(40);
    task.executionContract.git = { repositoryId: "project", repositoryGeneration: 1, baseCommit: commitSha };
    earlier.executionContract.git = { ...task.executionContract.git };
    earlier.state = "CLOSED";
    earlier.latestResolution = { code: "COMPLETED", summary: "Delivered" };
    const check = { name: "Build", required: true, outcome: "passed", details: "Exact build details.", referenceId: "check:build" };
    earlier.submissions = [{ ...current.submissions[0], id: "prior", summary: "Saved build.", workReport: {
      attemptId: "prior-attempt", inputDigest: "sha256:input", workspaceDigest: "sha256:workspace", repositoryChanges: { commitSha },
      checks: [check, { ...check, outcome: "notRun", name: "Live test", details: "No test account." }],
      files: [{ path: "output/report.md", referenceId: "file:report", digest: "sha256:report" }] } }];
    const note = { recordId: "style", title: "Release", version: 2, content: "Hold the release.", origin: "humanRecorded",
      trust: "authorized_data", classification: "internal", governance: "accepted", epistemic: "verified", freshness: "2026-01-01" };
    project.projectMemory = [note, { ...note, version: 1, content: "OLD_DECISION" },
      { ...note, origin: "orchestraObserved", recordId: "observed:jira:task-2", content: "REPEATED_FACT" }];
    const baseline = () => compileConsultantProjectBaseline(project, task, "C1");
    task.projectBaseline = baseline();
    const brief = taskBootstrapContext(task, resolved);
    assert.equal(brief.task.executionContract.humanDirection.followup.instructions, "Hold the release.");
    assert.deepEqual(brief.projectMemory.map(memory => memory.version), [2]);
    assert.doesNotMatch(JSON.stringify(brief), /OLD_DECISION|REPEATED_FACT|Exact build details|sha256:workspace/u);
    assert.deepEqual(brief.linkedTaskHandoff.items.map(item => item.relation), ["previousSubmission", "dependency"]);
    const exact = consultantTaskContextSection({ task, resolved }, { section: "handoff" }, () => "test-digest");
    assert.equal(exact.value.items[0].latestSubmission.id, current.submissions.at(-1).id);
    const reopened = consultantRelatedWork(project.jira, { task, resolved }, { workItemId: current.id });
    assert.deepEqual(reopened.submissions.at(-1), current.submissions.at(-1));
    const previous = brief.linkedTaskHandoff.items[1];
    assert.equal(previous.reportedCheckScope, "sameBaseConfirmInputs");
    assert.deepEqual(previous.ownerReportedPassed, ["Build"]);
    assert.deepEqual(previous.reportedPaths, ["output/report.md"]);
    assert.equal(previous.ownerReportedOutstanding[0].details, "No test account.");
    assert.equal(task.projectBaseline.linkedTaskHandoff.items[1].reportedChecks[0].details, "Exact build details.");
    assert.deepEqual(taskReplyContinuity(task).linkedTaskHandoff, brief.linkedTaskHandoff);
    assert.deepEqual(taskReplyContinuity(task, undefined, true).linkedTaskHandoff, { unchanged: true });
    const reply = () => taskReplyContinuity({ ...task, projectBaseline: baseline() }, undefined, true);
    assert.deepEqual(reply().selectedMemoryHeads, [{ recordId: "style", version: 2 }]);
    project.projectMemory.reverse();
    const update = { ...note, version: 3, content: "Correct the staging tests only." };
    project.projectMemory.unshift(update);
    assert.deepEqual(reply().selectedMemoryHeads, [{ recordId: "style", version: 3 }]);
    assert.deepEqual(baseline().projectMemory, [update]);
    project.projectMemory.push({ ...note, version: 4, trust: "quarantined" });
    assert.deepEqual(reply().selectedMemoryHeads, []);
    project.projectMemory.reverse();
    assert.deepEqual(baseline().projectMemory, []);
    earlier.submissions.push({ ...earlier.submissions[0], id: "correction", summary: "Corrected the tests." });
    project.jira.items.reverse();
    const changed = taskReplyContinuity({ ...task, projectBaseline: baseline() }).linkedTaskHandoff.items;
    assert.deepEqual(changed.map(item => item.latestSubmission.id), [current.submissions.at(-1).id, "correction"]);
    assert.doesNotMatch(JSON.stringify(changed), /Saved build/u);
    const scope = () => baseline().linkedTaskHandoff.items[1].reportedCheckScope;
    earlier.evidence.push({ quarantined: true });
    assert.equal(scope(), "unsettled");
    earlier.evidence = [];
    task.executionContract.git.baseCommit = "b".repeat(40);
    assert.equal(scope(), "baseChanged");
    earlier.executionContract.git.repositoryGeneration++;
    assert.equal(scope(), "repositoryChanged");
    delete earlier.executionContract.git;
    assert.equal(scope(), "unconfirmed");
  });

  await assertContractCase("MEM-101/REQ-112: project history follows the files across unrelated Tasks and retires stale findings", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-knowledge-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { task, resolved } = taskInstructionFixture();
    const project = compileManagerProjectContinuity(fixture());
    const current = project.jira.items.find(item => item.id === "task-1");
    const prior = project.jira.items.find(item => item.id === "task-2");
    task.workItemId = current.id;
    current.state = "IN_PROGRESS";
    current.submissions = [];
    current.dependencyWorkItemIds = [];
    task.executionContract.git = { repositoryId: "project", repositoryGeneration: 2,
      baseCommit: "b".repeat(40), ownedPaths: ["totals.ts"] };
    prior.executionContract.git = { ...task.executionContract.git, ownedPaths: ["rules.ts"] };
    prior.title = "Investigate the pricing engine";
    prior.state = "CLOSED";
    prior.latestResolution = { code: "COMPLETED", summary: "Resolved." };
    const summary = "Pricing flows through the rounding adapter.";
    const note = { recordId: "observed:jira:" + prior.id, title: prior.title, version: prior.version,
      content: summary, origin: "orchestraObserved", factKind: "jira", trust: "authorized_data",
      classification: "internal", governance: "accepted", epistemic: "verified", freshness: "2026-11-03" };
    project.projectMemory = [note];
    await writeFile(join(root, "totals.ts"), "source");
    await writeFile(join(root, "rules.ts"), "rules");
    const snapshot = await captureSelectedWorkspaceEvidence(root, ["totals.ts", "rules.ts"]);
    const report = bindTaskWorkReport(parseTaskWorkReportInput({
      files: ["totals.ts"], repositoryChanges: { mode: "commit", commitSha: "a".repeat(40) },
      checks: [{ name: "Build", outcome: "passed", details: "Built" },
        { name: "Rounding", outcome: "passed", details: "All cases", kind: "fileInputs", files: ["rules.ts"] }],
    }), { taskId: prior.id, attemptId: "attempt", workspaceDigest: snapshot.digest,
      files: snapshot.files, digest: text => createHash("sha256").update(text).digest("hex") });
    const submitted = { ...jiraItem("previous", "task", null, null, "C1", true).submissions[0],
      id: "latest", summary, workReport: report };
    prior.submissions = [{ ...submitted, id: "older", summary: "OBSOLETE_SOLUTION",
      workReport: { ...report, checks: [{ name: "Build", outcome: "failed", details: "Rounding used the wrong scale" }] } }, submitted];
    const baseline = (limits, followup) => compileConsultantProjectBaseline(project, task, "C1", followup, limits);
    const raw = baseline();
    assert.equal(raw.linkedTaskHandoff.items[0].relation, "projectHistory");
    assert.deepEqual(raw.projectMemory, [], "no stale duplicate summary can bypass input invalidation");
    assert.ok(!raw.jira.items.some(item => item.id === prior.id));
    assert.throws(() => consultantRelatedWork(project.jira, { task }, { workItemId: prior.id }), /RELATED_WORK_NOT_LINKED/);
    const first = await observeHandoffInputs(raw.linkedTaskHandoff, root);
    const brief = handoff => taskBootstrapContext({ ...task, projectBaseline: { ...raw, linkedTaskHandoff: handoff } }, resolved)
      .linkedTaskHandoff.items[0];
    assert.equal(brief(first).sourceStatus, "matched");
    assert.equal(brief(first).latestSubmission.summary, summary);
    assert.equal(brief(first).latestSubmission.currentTaskBase, "differentCommit");
    assert.deepEqual(brief(first).ownerReportedPassed, ["Build"]);
    assert.deepEqual(brief(first).previouslyFailed, [{ name: "Build", reason: "Rounding used the wrong scale" }]);
    assert.doesNotMatch(JSON.stringify(brief(first)), /OBSOLETE_SOLUTION|sha256:|artifact:task/u);
    await writeFile(join(root, "totals.ts"), "edited but not committed");
    const edited = await observeHandoffInputs(first, root);
    assert.equal(brief(edited).sourceStatus, "changed");
    assert.deepEqual(brief(edited).changedPaths, ["totals.ts"]);
    assert.equal(brief(edited).latestSubmission.summary, undefined);
    assert.equal(brief(edited).ownerReportedPassed, undefined);
    assert.equal(brief(edited).ownerFileChecks[0].status, "matched", "a separate unchanged file-only check can still be reused");
    await rm(join(root, "rules.ts"));
    const missing = await observeHandoffInputs(edited, root);
    assert.deepEqual(brief(missing).unconfirmedPaths, ["rules.ts"]);
    assert.equal(brief(missing).ownerFileChecks[0].status, "unconfirmed");
    assert.equal(brief(first).sourceStatus, "matched", "a later turn never changes the original receipt");
    await writeFile(join(root, "totals.ts"), "source");
    assert.equal(brief(await observeHandoffInputs(baseline(adjustableLimits(() =>
      ({ memoryBriefRecords: 1 }))).linkedTaskHandoff, root)).sourceStatus, "unconfirmed");
    delete task.executionContract.git.ownedPaths;
    assert.equal(baseline().linkedTaskHandoff, undefined, "unrelated Tasks do not inherit project history");
    const pin = { assetId: "asset-a", revision: 4, sha256: "a".repeat(64) };
    task.executionContract.reviewedAssets = [pin];
    prior.executionContract.reviewedAssets = [{ ...pin }];
    assert.equal(baseline().linkedTaskHandoff.items[0].workItemId, prior.id, "an exact asset pin survives unrelated Task naming");
    prior.executionContract.reviewedAssets = [{ ...pin, revision: 3 }];
    assert.equal(baseline(undefined, "Explain the pricing engine").linkedTaskHandoff, undefined);
    prior.executionContract.reviewedAssets = [{ ...pin, sha256: "b".repeat(64) }];
    assert.equal(baseline(undefined, "Explain the pricing engine").linkedTaskHandoff, undefined);
    delete prior.executionContract.reviewedAssets;
    delete task.executionContract.reviewedAssets;
    assert.equal(baseline(undefined, "Explain the pricing engine").linkedTaskHandoff.items[0].workItemId, prior.id);
    task.executionContract.git.ownedPaths = ["totals.ts"];
    prior.evidence.push({ quarantined: true });
    assert.equal(baseline().linkedTaskHandoff, undefined);
    prior.evidence = [];
    prior.executionContract.git.repositoryGeneration++;
    assert.equal(baseline().linkedTaskHandoff, undefined);
    prior.executionContract.git.repositoryGeneration--;
    project.projectMemory.push({ ...note, version: note.version + 1, trust: "quarantined" });
    assert.equal(baseline().linkedTaskHandoff, undefined);
    project.projectMemory.pop();
    current.dependencyWorkItemIds = [prior.id];
    assert.deepEqual(baseline().linkedTaskHandoff.items.map(row => row.relation), ["dependency"]);
    current.dependencyWorkItemIds = [];
    prior.state = "IN_PROGRESS";
    assert.equal(baseline().linkedTaskHandoff, undefined);

    prior.submissions = [];
    prior.executionContract.git.ownedPaths = ["totals.ts"];
    prior.latestResolution = null;
    const activation = { workItemId: prior.id, workItemVersion: prior.version, reasonCode: "PRIVATE_RUNTIME_MESSAGE",
      executionFailure: { cause: "PERSISTENT_BACKEND_START_FAILED", stage: "admission", effect: "notStarted",
        identity: { taskId: prior.id, sessionId: "PRIVATE_SESSION" }, recovery: "none" } };
    project.workActivationFailures = [activation];
    const warning = baseline().linkedTaskHandoff.items[0];
    assert.deepEqual(warning.historicalFailure, { cause: "PERSISTENT_BACKEND_START_FAILED", stage: "admission", effect: "notStarted" });
    assert.equal(warning.latestSubmission, undefined);
    assert.doesNotMatch(JSON.stringify(warning), /PRIVATE_|Pricing|passed|matched/u);
    activation.executionFailure.effect = "uncertain";
    assert.equal(baseline().linkedTaskHandoff, undefined);
    activation.executionFailure.effect = "notStarted";
    prior.state = "CANCELLED";
    assert.equal(baseline().linkedTaskHandoff, undefined);
    prior.state = "CLOSED";
    prior.latestResolution = { code: "FAILED", summary: "PRIVATE_RESOLUTION" };
    project.workActivationFailures = [];
    prior.checks = [{ key: "compile", version: 2, required: true, state: "FAILED", evidenceIds: ["failure"] }];
    assert.equal(baseline().linkedTaskHandoff, undefined, "no unverified failed-check hint");
    prior.evidence = [{ id: "failure", checkKey: "compile", checkVersion: 2, outcome: "failed", quarantined: false }];
    assert.deepEqual(baseline().linkedTaskHandoff.items[0].historicalFailure,
      { cause: "CHECK_FAILED", check: "compile", version: 2 });
    prior.evidence[0].quarantined = true;
    assert.equal(baseline().linkedTaskHandoff, undefined);
    assert.deepEqual(baseline().projectMemory, []);
  });

  await assertContractCase("MEM-101/REQ-112: only complete, settled file checks match their inputs in the new checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-file-checks-"));
    try {
      const { task, resolved } = taskInstructionFixture();
      const project = compileManagerProjectContinuity(fixture());
      const current = project.jira.items.find(item => item.id === "task-1");
      const prior = project.jira.items.find(item => item.id === "task-2");
      task.workItemId = current.id;
      current.dependencyWorkItemIds = [prior.id];
      const commitSha = "a".repeat(40);
      task.executionContract.git = { repositoryId: "project", repositoryGeneration: 1, baseCommit: commitSha };
      prior.executionContract.git = { ...task.executionContract.git };
      prior.state = "CLOSED";
      prior.latestResolution = { code: "COMPLETED", summary: "Delivered" };
      prior.checks = [];
      prior.evidence = [];
      const paths = ["evidence.log", "a.txt", "b.txt", "rules.txt"];
      for (const path of paths) await writeFile(join(root, path), "data-" + path);
      const snapshot = await captureSelectedWorkspaceEvidence(root, paths);
      const check = { outcome: "passed", details: "Reported", kind: "fileInputs" };
      const report = bindTaskWorkReport(parseTaskWorkReportInput({
        files: ["evidence.log"], repositoryChanges: { mode: "commit", commitSha },
        checks: [{ ...check, name: "first", files: ["a.txt", "rules.txt"] },
          { ...check, name: "second", files: ["b.txt", "rules.txt"] },
          { ...check, name: "browser", kind: "browser", files: ["evidence.log"] },
          { name: "suite", outcome: "passed", details: "Ran tests", files: ["a.txt"] }],
      }), { taskId: prior.id, attemptId: "attempt", workspaceDigest: snapshot.digest,
        files: snapshot.files, digest: value => createHash("sha256").update(value).digest("hex") });
      prior.submissions = [{ ...current.submissions[0], id: "prior", summary: "Saved checks", workReport: report }];
      const baseline = (memoryBriefRecords = 4) => compileConsultantProjectBaseline(project, task, "C1", undefined,
        adjustableLimits(() => ({ memoryBriefRecords, memoryBriefKib: 8 })));
      const raw = baseline().linkedTaskHandoff;
      const first = await observeHandoffInputs(raw, root);
      const view = handoff => briefLinkedTaskHandoff(handoff).items[0];
      assert.deepEqual(view(raw).ownerFileChecks.map(entry => entry.status), ["unconfirmed", "unconfirmed"]);
      assert.deepEqual(view(first).ownerFileChecks, [{ name: "first", status: "matched" }, { name: "second", status: "matched" }]);
      assert.deepEqual(view(first).ownerReportedPassed, ["browser", "suite"]);
      assert.doesNotMatch(JSON.stringify(view(first)), /sha256:|data-a.txt/u);
      await writeFile(join(root, "evidence.log"), "changed evidence");
      await writeFile(join(root, "a.txt"), "replacement");
      const changed = await observeHandoffInputs(first, root);
      assert.deepEqual(view(changed).ownerFileChecks, [
        { name: "first", status: "changed", changed: ["a.txt"] }, { name: "second", status: "matched" }]);
      const packet = { ...task, projectBaseline: { ...baseline(), linkedTaskHandoff: changed } };
      assert.deepEqual(taskBootstrapContext(packet, resolved).linkedTaskHandoff, taskReplyContinuity(packet).linkedTaskHandoff);
      assert.equal(view(baseline(1).linkedTaskHandoff).ownerFileChecks, undefined, "omitted rules cannot match");
      report.files.push({ ...report.files[0], digest: "sha256:" + "e".repeat(64) });
      assert.equal(view(baseline().linkedTaskHandoff).ownerFileChecks, undefined, "ambiguous input identities stay historical");
      report.files.pop();
      await rm(join(root, "rules.txt"));
      const missing = await observeHandoffInputs(changed, root);
      assert.deepEqual(view(missing).ownerFileChecks[1], { name: "second", status: "unconfirmed", unknown: ["rules.txt"] });
      await assert.rejects(captureSelectedWorkspaceEvidence(root, ["b.txt"], undefined,
        { remainingBytes: 1, signal: new AbortController().signal }), /EVIDENCE_BOUND/u);
      task.executionContract.git.baseCommit = "b".repeat(40);
      assert.equal(view(baseline().linkedTaskHandoff).reportedCheckScope, "baseChanged");
      prior.reconciliationRequired = true;
      assert.equal(view(baseline().linkedTaskHandoff).ownerFileChecks, undefined);
      prior.reconciliationRequired = false;
      prior.executionContract.git.repositoryGeneration++;
      const foreign = baseline().linkedTaskHandoff;
      assert.equal(await observeHandoffInputs(foreign, root), foreign, "no observations for a different repository");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("MEM-101/REQ-112: a late failure and open evidence survive a full handoff in either order", () => {
    const { task, resolved } = taskInstructionFixture();
    const rows = Array.from({ length: 8 }, (_, index) => {
      const prior = jiraItem("dep-" + index, "task", null, null, "C1", true);
      prior.state = "CLOSED";
      prior.latestResolution = { code: "COMPLETED", summary: "Delivered" };
      prior.submissions[0].workReport = {
        source: "taskOwner", taskId: prior.id, attemptId: "attempt", inputDigest: "input", workspaceDigest: "workspace",
        checks: [{ name: "build-" + index, required: false, outcome: index === 7 ? "failed" : "passed",
          details: "Exact report", referenceId: "build" }],
        files: [{ path: "src/file-" + index + ".ts", digest: "sha256:" + "a".repeat(64), referenceId: "file" }],
      };
      return prior;
    });
    const limits = adjustableLimits(() => ({ memoryBriefKib: 4 }));
    const build = (records, findings = []) => linkedTaskHandoff(task,
      new Map(records.map(record => [record.id, "dependency"])), undefined, rows, findings, false, limits);
    const check = records => {
      const handoff = build(records);
      const input = { ...task, projectBaseline: { linkedTaskHandoff: handoff } };
      const brief = taskBootstrapContext(input, resolved).linkedTaskHandoff;
      assert.ok(Buffer.byteLength(JSON.stringify(handoff)) <= 4096);
      assert.equal(handoff.omittedTasks, 0);
      assert.deepEqual(handoff.items.map(item => item.workItemId), records.map(row => row.id));
      assert.deepEqual(taskReplyContinuity(input).linkedTaskHandoff, brief);
      const failure = brief.items.find(row => row.workItemId === "dep-7");
      assert.equal(failure.latestSubmission.id, rows[7].submissions[0].id);
      assert.equal(failure.ownerReportedOutstanding[0].name, "build-7");
      assert.equal(failure.ownerReportedOutstanding[0].outcome, "failed");
      assert.equal(failure.ownerReportedOutstanding[0].required, false);
      assert.equal(failure.ownerReportedPassed, undefined);
    };
    check(rows);
    check(rows.toReversed());
    const last = rows[7];
    last.submissions[0].workReport.checks.push({ name: "unrun", outcome: "notRun", required: true,
      details: "x".repeat(4096), referenceId: "check:unrun" });
    last.submissions[0].risks = ["risk".repeat(4096)];
    last.checks = [{ key: "approve", version: 9, state: "PENDING", required: true, verifierKind: "human" }];
    const open = { findingId: "open", subjectWorkItemId: last.id, sourceReviewWorkItemId: last.id, generation: 3,
      lifecycle: "stillOpen", subjectVersion: "subject", requestedDisposition: "Fix", severity: "high", fullArtifactRoute: "finding:open" };
    const original = structuredClone(rows);
    const handoff = build(rows, [open]);
    const warning = briefLinkedTaskHandoff(handoff).items.at(-1);
    assert.ok(Buffer.byteLength(JSON.stringify(handoff)) <= 4096);
    assert.equal(warning.detailsOmitted, true);
    assert.deepEqual(warning.ownerReportedOutstanding.map(check => check.outcome), ["failed", "notRun"]);
    assert.equal(warning.recordedChecks[0].state, "PENDING");
    assert.deepEqual(warning.reviewFindings, [{ findingId: "open", generation: 3, lifecycle: "stillOpen" }]);
    assert.equal(warning.reportedRiskCount, 1);
    assert.deepEqual(rows, original, "canonical evidence is unchanged");
    assert.equal(handoff.detailsTool, "get_related_work");
    last.detail = "summary";
    assert.doesNotMatch(JSON.stringify(build(rows, [open])), /build-7|stillOpen|unrun/u);
  });

  await assertContractCase("MEM-101/REQ-112: optional scope annotations never displace a linked result", () => {
    const { task, resolved } = taskInstructionFixture();
    const source = fixture();
    const current = source.jira.items.find(item => item.id === "task-1");
    const prior = source.jira.items.find(item => item.id === "task-2");
    current.dependencyWorkItemIds = [prior.id, "unavailable"];
    task.workItemId = current.id;
    prior.submissions = [{ ...current.submissions[0], summary: "", workReport: {
      attemptId: "prior", inputDigest: "input", workspaceDigest: "workspace", files: [],
      checks: [{ name: "Build", outcome: "passed", details: "Passed", referenceId: "build", required: true }] } }];
    const limits = adjustableLimits(() => ({ memoryBriefKib: 1, replyExcerptCharacters: 1024 }));
    const build = () => compileConsultantProjectBaseline(compileManagerProjectContinuity(source), task, "C1", undefined, limits);
    const minimal = build().linkedTaskHandoff;
    assert.equal(minimal.items[0].reportedCheckScope, "unconfirmed");
    delete minimal.items[0].reportedCheckScope;
    prior.submissions[0].summary = "x".repeat(1024 - Buffer.byteLength(JSON.stringify(minimal)));
    task.projectBaseline = build();
    const packed = task.projectBaseline.linkedTaskHandoff;
    assert.equal(Buffer.byteLength(JSON.stringify(packed)), 1024);
    assert.equal(packed.omittedTasks, 0);
    assert.equal(packed.items[1].workItemId, "unavailable");
    assert.equal(taskBootstrapContext(task, resolved).linkedTaskHandoff.items[0].reportedCheckScope, "historical");
  });

  await assertContractCase("PM-121/REQ-112: a large material consultation inventory warns and retains exact retrieval", () => {
    const source = fixture();
    source.consultations = Array.from({ length: 33 }, (_, index) =>
      consultation(`material-${index}`, "needsDecision", true)
    );
    const before = structuredClone(source);
    const warnings = [];
    const result = compileManagerProjectContinuity(source, undefined, warning => warnings.push(warning));
    assert.equal(result.consultations.length, 32);
    assert.equal(result.omitted.materialConsultations, 1);
    assert.equal(result.omitted.completedConsultations, 0, "unfinished or dissenting positions are not presented as completed history");
    assert.deepEqual(warnings, [{ code: "MANAGER_CONTINUITY_MATERIAL_CONSULTATION_OVERFLOW",
      counters: { consultations: 33, deliveredConsultations: 32, consultationLimit: 32 } }]);
    assert.equal(result.retrieval.sourceKind, "projectContext");
    assert.match(result.retrieval.instructions, /not absent or settled/u);
    for (const { id } of source.consultations) assert.ok(result.fullArtifactRoutes.includes(`consultation:${id}`));
    const fragments = projectContextFragments(source).filter(({ section }) => section === "consultations");
    assert.deepEqual(JSON.parse(fragments.map(({ fragment }) => fragment).join("")), source.consultations,
      "the exact corpus still returns every consultation, including omitted dissent");
    assert.deepEqual(source, before, "compiling the bounded view does not change canonical records");
    assert.deepEqual(compileManagerProjectContinuity(source, undefined, () => { throw new Error("observer unavailable"); }), result);
    const omitted = source.consultations.find(({ id }) => !result.consultations.some(delivered => delivered.id === id));
    omitted.version += 1;
    assert.notEqual(compileManagerProjectContinuity(source).coveredSourceHash, result.coveredSourceHash,
      "the covered source hash still binds omitted records");
  });
}
