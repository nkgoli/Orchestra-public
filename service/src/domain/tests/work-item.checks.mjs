/** Checks work-item lifecycle, exact execution contracts, ownership generations, and evidence-bound resolution. */

import assert from "node:assert/strict";
import {
  WORK_ITEM_STATES,
  parseTaskGitContract,
  taskGitHasTarget,
  ownedPathsOverlap, ownsRepositoryPath,
  parseProjectGitUpstreamRefreshCommand,
  parseTaskGitUpstreamRefresh,
  parseProjectGitUpstreamReceipt,
  parseProjectGitUpstreamSummary,
  TaskGitContractError,
  WorkItemConflictError,
  WorkItemGateError,
  assignWorkItem,
  cancelWorkItem,
  claimWorkItem,
  closeWorkItem,
  createWorkItem,
  currentChecks,
  defineCheck,
  invalidateCheck,
  handoverWorkItem,
  isAllowedWorkItemTransition,
  linkWorkItem,
  markReady,
  proposeResolution,
  projectLeadCloseWorkItem,
  reopenWorkItem,
  replayWorkItem,
  requestWorkItemChanges,
  requestWorkItemReview,
  setWorkItemOverlay,
  startWorkItem,
  submitCheckEvidence,
  updateWorkItem,
  verifyResolution,
  waiveCheck,
} from "../../../dist/domain/index.js";
import { FakeCheckEvidenceFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies Git grants, immutable replay identity, dependency gates, check invalidation, and history-preserving handover and reopening. */
export async function verifyContract() {
  const NOW = "2026-01-01T00:00:00.000Z";
  const owner = { kind: "agent", id: "agent-owner" };
  const verifier = { kind: "agent", id: "agent-verifier" };
  const factory = new FakeCheckEvidenceFactory();

  /** Creates the first implementation Task event with frozen Plan and requirement-version coordinates. */
  function created() {
    return createWorkItem({
      id: "work-item-1",
      key: "TASK-1:implementation",
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      titleRef: "title-1",
      descriptionRef: "description-1",
      kind: "implementation",
      priority: "P1",
      readyPolicyVersionId: "ready-policy-v1",
      donePolicyVersionId: "done-policy-v1",
      classification: ["internal"],
      aclSnapshotId: "acl-1",
      retentionPolicyId: "retention-1",
      originRef: "plan-task-1",
      planTask: {
        planVersionId: "plan-v1",
        planVersionOrdinal: 1,
        planVersionHash: "sha256:plan-v1",
        taskKey: "TASK-1",
        taskId: "task-1",
        taskHash: "sha256:task-1",
        templateVersion: "manager-authored-hierarchy-v2",
        requirementSetId: "requirements-1",
        requirementSetVersionId: "requirements-v1",
        requirementSetOrdinal: 1,
        requirementSetContentHash: "sha256:requirements-v1",
        requirementKeys: ["REQ-101"],
        acceptanceCriterionKeys: ["criterion-1"],
      },
    });
  }

  /** Defines a required phase check bound to an independent verifier and fixed subject, action, and environment. */
  function checkInput(key, phase) {
    return {
      id: `check-${key}`,
      key,
      phase,
      required: true,
      verifierKind: "independent_agent",
      verifierRef: verifier.id,
      evidenceSchemaId: "urn:test:evidence:v1",
      subjectKind: "commit",
      subjectHash: `sha256:${"a".repeat(64)}`,
      actionHash: `sha256:${"b".repeat(64)}`,
      environmentFingerprint: `sha256:${"c".repeat(64)}`,
      verifierPolicyVersion: "verifier-policy-v1",
    };
  }

  /** Builds the event history containing readiness, done, review, and acceptance checks. */
  function withChecks() {
    const events = [created()];
    for (const [key, phase] of [
      ["ready", "ready"],
      ["tests", "done"],
      ["review", "review"],
      ["acceptance", "acceptance"],
    ]) {
      events.push(defineCheck(events.at(-1).state, checkInput(key, phase)));
    }
    return events;
  }

  /** Creates evidence against the current check and work-item versions, with overrides for rejection cases. */
  function evidenceFor(state, key, outcome = "passed", overrides = {}) {
    const check = currentChecks(state).find((candidate) => candidate.key === key);
    return factory.create({
      id: `evidence-${key}-${state.version}`,
      workItemVersion: state.version,
      checkKey: key,
      checkVersion: check.version,
      schemaId: check.evidenceSchemaId,
      subjectKind: check.subjectKind,
      subjectHash: check.subjectHash,
      environmentFingerprint: check.environmentFingerprint,
      verifier,
      outcome,
      ...overrides,
    });
  }

  /** Appends the evidence-submission transition to the fixture event history. */
  function submit(events, key, outcome = "passed", overrides = {}) {
    const state = events.at(-1).state;
    const check = currentChecks(state).find((candidate) => candidate.key === key);
    events.push(
      submitCheckEvidence(
        state,
        check.version,
        evidenceFor(state, key, outcome, overrides),
      ),
    );
  }

  /** Advances an owned Task through readiness and successful checks into review, retaining every event for replay. */
  function verifyingItem() {
    const events = withChecks();
    submit(events, "ready");
    events.push(markReady(events.at(-1).state, NOW));
    events.push(
      claimWorkItem(
        events.at(-1).state,
        owner,
        "responsibility-1",
        NOW,
      ),
    );
    events.push(
      startWorkItem(
        events.at(-1).state,
        events.at(-1).state.assignmentGeneration,
      ),
    );
    for (const key of ["tests", "review", "acceptance"]) {
      submit(events, key);
    }
    events.push(requestWorkItemReview(events.at(-1).state));
    return events;
  }

  await assertContractCase("ADR-284: Git contracts carry validated owned paths", () => {
    const git = { repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work", ownedPaths: ["src/api/", "README.md"] };
    assert.deepEqual(parseTaskGitContract(git), git);
    for (const ownedPaths of [[], ["/abs"], ["../up"], ["a/./b"], ["a//b"], ["C:/x"], ["a\\b"], ["same", "same"]]) {
      assert.throws(() => parseTaskGitContract({ ...git, ownedPaths }), /TASK_GIT_CONTRACT_INVALID|Git/u, JSON.stringify(ownedPaths));
    }
    const merging = { ...git, sourceCandidates: [{ candidateId: "c1", commitSha: "1".repeat(40), workItemVersion: 2 }, { candidateId: "c2", commitSha: "2".repeat(40) }] };
    assert.deepEqual(parseTaskGitContract(merging), merging, "ADR-285: a non-publishing merging Task names its sources");
    assert.equal(taskGitHasTarget(parseTaskGitContract(merging)), false);
    assert.throws(() => parseTaskGitContract({ ...merging, sourceCandidates: [] }));
    assert.throws(() => parseTaskGitContract({ ...merging, baseCandidate: { candidateId: "c1", workItemVersion: 2 } }));
    assert.equal(ownedPathsOverlap("src/", "src/ui/app.ts"), true);
    assert.equal(ownedPathsOverlap("src/api", "src/api/"), true);
    assert.equal(ownedPathsOverlap("src/api/", "src/apiclient/"), false);
    assert.equal(ownedPathsOverlap("src/api/", "Src/API. /page.ts"), true);
    assert.equal(ownedPathsOverlap("docs/Caf\u00e9", "docs/Cafe\u0301/a"), true);
    assert.equal(ownsRepositoryPath(["src/api/"], "src/api/file.ts"), true);
    for (const path of ["src/API/file.ts", "src/api/../other", "src/apiclient", "src"]) {
      assert.equal(ownsRepositoryPath(["src/api/"], path), false, path);
    }
  });
  await assertContractCase("PM-126: Work Items retain frozen hierarchy coordinates", () => {
    const transition = createWorkItem({
      id: "feature-1",
      key: "FEAT-1",
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      milestoneId: "iteration-1",
      parentId: "iteration-1",
      titleRef: "title:User-facing feature",
      descriptionRef: "description:Deliver the feature outcome.",
      kind: "feature",
      priority: "P1",
      readyPolicyVersionId: "ready-policy-v1",
      donePolicyVersionId: "done-policy-v1",
      classification: ["internal"],
      aclSnapshotId: "acl-1",
      retentionPolicyId: "retention-1",
      originRef: "manager-command-1",
    });
    assert.equal(transition.state.milestoneId, "iteration-1");
    assert.equal(transition.state.parentId, "iteration-1");
    assert.equal(replayWorkItem([transition]).parentId, "iteration-1");
  });

  await assertContractCase("PM-124/125: Manager updates amend mutable Work Item metadata and its complete execution contract", () => {
    const transition = updateWorkItem(created().state, {
      titleRef: "title-2",
      descriptionRef: "description-2",
      priority: "P0",
      executionContract: {
        action: "verifyPreview",
        acceptanceCriteria: ["The managed Preview passes."],
        evidenceRequirements: ["Record the Preview verification receipt."],
        stopCondition: "Submit after the verification result is recorded.",
      },
    });

    assert.equal(transition.action, "update");
    assert.equal(transition.state.version, 2);
    assert.equal(transition.state.titleRef, "title-2");
    assert.equal(transition.state.descriptionRef, "description-2");
    assert.equal(transition.state.priority, "P0");
    assert.deepEqual(transition.state.executionContract, {
      action: "verifyPreview",
      acceptanceCriteria: ["The managed Preview passes."],
      evidenceRequirements: ["Record the Preview verification receipt."],
      stopCondition: "Submit after the verification result is recorded.",
    });
    assert.throws(
      () => updateWorkItem(transition.state, {}),
      /requires a field/u,
    );
  });

  await assertContractCase("FR-GIT-001/004, PM-125/134: exact Git intent permits checked same-Task publication and retains historical contracts", () => {
    const work = { repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work" };
    const publication = { ...work, targetRef: "refs/heads/main", expectedTargetCommit: work.baseCommit };
    const publicationWithCandidate = { ...publication,
      sourceCandidates: [{ candidateId: "candidate:1", commitSha: "b".repeat(40) }] };
    const integration = { ...work, operation: "integration",
      sourceCandidates: [{ candidateId: "candidate:1", commitSha: "b".repeat(40) }],
      targetRef: "refs/heads/main", expectedTargetCommit: work.baseCommit };
    const upstreamSource = { receiptId: "upstream:one", commitSha: "c".repeat(40) };
    const { sourceCandidates: _sourceCandidates, ...target } = integration;
    for (const git of [work, publication, publicationWithCandidate, integration,
      { ...work, historyPolicy: "preserve" }, { ...work, historyPolicy: "rewrite" }, { ...work, baseCommit: "c".repeat(64) },
      { ...publication, upstreamSource }, { ...integration, upstreamSource }, { ...target, upstreamSource },
      { ...integration, sourceCandidates: [], upstreamSource }]) {
      assert.deepEqual(parseTaskGitContract(git), git);
      assert.equal(taskGitHasTarget(git), git.targetRef !== undefined);
      const contract = { action: "work", artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Implement exact work."],
        evidenceRequirements: ["Return checks and commit coordinates."], stopCondition: "Submit once.", git };
      const event = created();
      const updated = updateWorkItem(event.state, { executionContract: contract });
      assert.deepEqual(updated.state.executionContract.git, git);
      assert.deepEqual(replayWorkItem([event, updated]).executionContract.git, git);
    }
    assert.equal(created().state.executionContract?.git, undefined, "legacy omission is unchanged");
    for (const git of [
      null, [], {}, { ...work, operation: ["work"] }, { ...integration, operation: ["integration"] },
      ...[null, undefined, true, "any", []].map(historyPolicy => ({ ...work, historyPolicy })),
      ...["rewrite", "preserve"].map(historyPolicy => ({ ...integration, historyPolicy })),
      ...["rewrite", "preserve"].map(historyPolicy => ({ ...publication, historyPolicy })),
      { ...work, operation: {} }, { ...work, operation: null },
      { ...work, repositoryGeneration: 0 }, { ...work, repositoryGeneration: 1.5 },
      { ...work, repositoryId: "../private-canary" }, { ...work, repositoryGeneration: Number.MAX_SAFE_INTEGER + 1 },
      { ...work, baseCommit: "HEAD" }, { ...work, baseCommit: "A".repeat(40) }, { ...work, baseCommit: "a".repeat(41) },
      { ...work, branch: "refs/heads/not-manager-selected" }, { ...work, sourceCandidates: [] },
      { ...publication, baseCandidate: { candidateId: "candidate:1", workItemVersion: 1 } },
      { ...work, upstreamSource }, { ...work, upstreamSource: undefined },
      { ...integration, upstreamSource: undefined }, { ...integration, upstreamSource: null },
      { ...integration, upstreamSource: [] }, { ...integration, upstreamSource: { ...upstreamSource, sourceRef: "refs/heads/main" } },
      { ...integration, upstreamSource: { receiptId: "x".repeat(129), commitSha: upstreamSource.commitSha } },
      { ...integration, upstreamSource: { receiptId: "../private-canary", commitSha: upstreamSource.commitSha } },
      { ...integration, upstreamSource: { receiptId: upstreamSource.receiptId, commitSha: "main" } },
      { ...integration, upstreamSource: { receiptId: upstreamSource.receiptId } },
      target, { ...target, upstreamSource, sourceCandidates: null }, { ...target, upstreamSource, sourceCandidates: undefined },
      { ...work, targetRef: undefined }, { ...work, expectedTargetCommit: work.baseCommit },
      { ...integration, sourceCandidates: [] }, { ...publication, sourceCandidates: [] },
      { ...integration, sourceCandidates: Array(17).fill(integration.sourceCandidates[0]) },
      { ...integration, sourceCandidates: [...integration.sourceCandidates, ...integration.sourceCandidates] },
      { ...integration, sourceCandidates: [...integration.sourceCandidates, { candidateId: "candidate:2", commitSha: "b".repeat(40) }] },
      { ...integration, sourceCandidates: [{ ...integration.sourceCandidates[0], extra: "private-canary" }] },
      { ...integration, expectedTargetCommit: "c".repeat(40) }, { ...integration, targetRef: undefined },
      ...["main", "refs/tags/v1", "refs/heads/", "refs/heads/a//b", "refs/heads/.hidden",
        "refs/heads/x.lock", "refs/heads/x..y", "refs/heads/x@{y", "refs/heads/a b", "refs/heads/a\\\\b",
        "refs/heads/a~b", "refs/heads/a^b", "refs/heads/a:b", "refs/heads/a?b", "refs/heads/a*b",
        "refs/heads/a[b", "refs/heads/a.", "refs/heads/a\u0000b"].map((targetRef) => ({ ...integration, targetRef })),
    ]) {
      assert.throws(() => parseTaskGitContract(git), (error) =>
        error instanceof TaskGitContractError && error.message === "TASK_GIT_CONTRACT_INVALID");
    }
    assert.throws(() => updateWorkItem(created().state, { executionContract: {
      action: "work", acceptanceCriteria: ["Check."], evidenceRequirements: ["Result."], stopCondition: "Stop.",
      git: { ...work, branch: "private-canary" },
    } }), /execution contract Git intent is invalid/u);
    for (const placement of [{ artifactPolicy: "evidenceOnly" }, { artifactPolicy: undefined },
      { action: "publishPreview" }, { remoteExecution: {} }]) {
      assert.throws(() => updateWorkItem(created().state, { executionContract: {
        action: "work", artifactPolicy: "workspaceChanges", acceptanceCriteria: ["Rebase exact work."],
        evidenceRequirements: ["Original and resulting commits."], stopCondition: "Submit once.",
        git: { ...work, historyPolicy: "rewrite" }, ...placement,
      } }), /execution contract Git intent is invalid/u);
    }
  });

  await assertContractCase("FR-GIT-001/004/006: local-source commands and receipts reject non-public or unbounded coordinates", () => {
    const command = { repositoryId: "repository:one", repositoryGeneration: 1, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "a".repeat(40), expectedSourceVersion: 0, refreshKey: "source-refresh:one" };
    const receipt = { receiptId: "upstream:one", projectId: "project:one", repositoryId: command.repositoryId,
      repositoryGeneration: 1, sourceRef: command.sourceRef, commitSha: command.expectedSourceCommit,
      importedAt: "2026-09-10T00:00:00.000Z", sourceVersion: 1 };
    assert.deepEqual(parseProjectGitUpstreamRefreshCommand(command), command);
    assert.deepEqual(parseProjectGitUpstreamReceipt(receipt), receipt);
    assert.deepEqual(parseProjectGitUpstreamRefreshCommand({ ...command, sourceRef: "refs/heads/main", expectedSourceCommit: "f".repeat(64) }),
      { ...command, sourceRef: "refs/heads/main", expectedSourceCommit: "f".repeat(64) });
    for (const sourceRef of ["main", "origin/main", "refs/tags/v1", "refs/heads/", "refs/heads/a/", "refs/heads/a//b",
      "refs/heads/../private", "refs/heads/.hidden", "refs/heads/a./b", "refs/heads/a.lock/b", "refs/heads/a.lock",
      "refs/heads/a..b", "refs/heads/a b", "refs/heads/a\\b", "refs/heads/a@{1}", "refs/heads/" + "a".repeat(246)]) {
      assert.throws(() => parseProjectGitUpstreamRefreshCommand({ ...command, sourceRef }), /COMMAND_INVALID/);
      assert.throws(() => parseProjectGitUpstreamReceipt({ ...receipt, sourceRef }), /RECEIPT_INVALID/);
    }
    for (const invalid of [null, [], { ...command, repositoryPath: "private-canary" }, { ...command, expectedSourceVersion: -1 },
      { ...command, expectedSourceVersion: 0.5 }, { ...command, expectedSourceVersion: Number.MAX_SAFE_INTEGER + 1 },
      { ...command, repositoryGeneration: 0 }, { ...command, refreshKey: "" }, { ...command, refreshKey: "x".repeat(129) },
      { ...command, expectedSourceCommit: "HEAD" }, { ...command, expectedSourceCommit: "A".repeat(40) }]) {
      assert.throws(() => parseProjectGitUpstreamRefreshCommand(invalid), /COMMAND_INVALID/);
    }
    for (const invalid of [null, [], { ...receipt, sourceRoot: "private-canary" }, { ...receipt, receiptId: "x".repeat(129) },
      { ...receipt, sourceVersion: 0 }, { ...receipt, sourceVersion: 1.5 }, { ...receipt, repositoryGeneration: 0 },
      { ...receipt, importedAt: "2026-02-30T00:00:00.000Z" }, { ...receipt, importedAt: "not-a-date" },
      { ...receipt, commitSha: "origin/main" }]) assert.throws(() => parseProjectGitUpstreamReceipt(invalid), /RECEIPT_INVALID/);
    const refs = Array.from({ length: 100 }, (_, index) => ({ sourceRef: `refs/heads/branch-${index}`, commitSha: "a".repeat(40) }));
    const summary = { status: "connected", refs, version: 1, latestReceipt: receipt };
    assert.deepEqual(parseProjectGitUpstreamSummary(summary), summary);
    assert.deepEqual(parseProjectGitUpstreamSummary({ ...summary, refsOmitted: 975 }), { ...summary, refsOmitted: 975 });
    for (const refsOmitted of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, undefined])
      assert.throws(() => parseProjectGitUpstreamSummary({ ...summary, refsOmitted }), /SUMMARY_INVALID/);
    assert.throws(() => parseProjectGitUpstreamSummary({ ...summary, status: "unavailable", refsOmitted: 1 }), /SUMMARY_INVALID/);
    for (const status of ["connected", "unavailable", "missing", "notApplicable"]) {
      assert.deepEqual(parseProjectGitUpstreamSummary({ status, refs: [], version: 0 }), { status, refs: [], version: 0 });
    }
    for (const invalid of [{ ...summary, refs: [...refs, refs[0]] }, { ...summary, refs: [refs[0], { ...refs[0], commitSha: "b".repeat(40) }] },
      { ...summary, status: ["connected"] }, { ...summary, version: 0 }, { ...summary, reasonCode: "private path" },
      { ...summary, token: "private-canary" }, { ...summary, latestReceipt: undefined }]) {
      assert.throws(() => parseProjectGitUpstreamSummary(invalid), /SUMMARY_INVALID/);
    }
  });

  await assertContractCase("P10INTREFRESH-03/PM-125/REQ-112: exact optional source capture is a work Task grant, not Git execution authority", () => {
    const grant = { repositoryId: "repository:one", repositoryGeneration: 2, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:task-one" };
    const contract = { action: "work", artifactPolicy: "evidenceOnly", gitUpstreamRefresh: grant,
      acceptanceCriteria: ["Capture the selected source."], evidenceRequirements: ["Return the immutable receipt."],
      stopCondition: "Ask @manager to choose the next exact contract after capture." };
    const remoteExecution = { executionBackendId: "remote:one", workerNodeId: "worker:one", workerPeerId: "peer:one",
      runtimeId: "runtime:one", capabilityId: "capability:one", contextMode: "fullProject", contextModeReasonRef: "reason:exact",
      readPaths: ["."], writePaths: ["."], baseRevision: "a".repeat(40), selectionExplanation: "Exact owner placement.", policyVersion: "policy:one" };
    const initial = created();
    const updated = updateWorkItem(initial.state, { executionContract: contract });
    assert.deepEqual(updated.state.executionContract, contract);
    assert.notEqual(updated.state.executionContract.gitUpstreamRefresh, grant);
    assert.deepEqual(replayWorkItem([initial, updated]).executionContract.gitUpstreamRefresh, grant);
    assert.equal(updated.state.executionContract.git, undefined, "capture grants no shell or integration contract");
    assert.equal(updated.state.lifecycle, initial.state.lifecycle, "capture permission does not advance work");
    assert.equal(parseTaskGitUpstreamRefresh(undefined, "verifyPreview"), undefined, "legacy omission is unchanged");
    const { gitUpstreamRefresh: _grant, ...ungranted } = contract;
    assert.doesNotThrow(() => updateWorkItem(initial.state, { executionContract: { ...ungranted, remoteExecution } }), "remote Tasks without the new grant remain valid");
    assert.throws(() => parseTaskGitUpstreamRefresh(grant, "work", undefined, remoteExecution), /TASK_GIT_UPSTREAM_REMOTE_UNAVAILABLE/u);
    assert.throws(() => updateWorkItem(initial.state, { executionContract: { ...contract, remoteExecution } }), /upstream grant is invalid/u);
    assert.deepEqual(parseTaskGitUpstreamRefresh(grant, "work"), grant);
    assert.notEqual(parseTaskGitUpstreamRefresh(grant, "work"), grant);
    const git = { repositoryId: grant.repositoryId, repositoryGeneration: grant.repositoryGeneration,
      baseCommit: "a".repeat(40), operation: "work" };
    assert.doesNotThrow(() => updateWorkItem(initial.state, { executionContract: { ...contract, git } }));
    for (const action of [undefined, null, "publishPreview", "verifyPreview"]) {
      assert.throws(() => updateWorkItem(initial.state, { executionContract: { ...contract, action } }), /upstream grant is invalid/u);
    }
    for (const wrongGit of [{ ...git, repositoryId: "other" }, { ...git, repositoryGeneration: 3 }]) {
      assert.throws(() => updateWorkItem(initial.state, { executionContract: { ...contract, git: wrongGit } }), /upstream grant is invalid/u);
    }
    const invalid = [null, false, [], "refresh", { ...grant, sourceRoot: "private-canary" },
      { ...grant, repositoryId: "x".repeat(513) }, { ...grant, repositoryGeneration: 0 },
      { ...grant, repositoryGeneration: Number.MAX_SAFE_INTEGER + 1 }, { ...grant, expectedSourceVersion: -1 },
      { ...grant, expectedSourceVersion: 0.5 }, { ...grant, expectedSourceVersion: Number.MAX_SAFE_INTEGER + 1 },
      { ...grant, expectedSourceCommit: "HEAD" }, { ...grant, refreshKey: "x".repeat(129) },
      { ...grant, sourceRef: "refs/heads/../private" }];
    for (const key of Object.keys(grant)) { const missing = { ...grant }; delete missing[key]; invalid.push(missing); }
    for (const gitUpstreamRefresh of invalid) {
      assert.throws(() => updateWorkItem(initial.state, { executionContract: { ...contract, gitUpstreamRefresh } }), /upstream grant is invalid/u);
    }
  });

  await assertContractCase("ADR-134: execution contracts retain bounded shared-deliberation authority", () => {
    const deliberation = {
      sessionId: "architecture-review",
      topic: "Challenge the proposed recovery boundary.",
      participantAgentIds: ["agent-owner", "agent-verifier"],
      maxContributionsPerParticipant: 3,
      maxContributionBytes: 2048,
    };
    const transition = updateWorkItem(created().state, {
      executionContract: {
        action: "work",
        acceptanceCriteria: ["The alternatives are compared."],
        evidenceRequirements: ["Cite the shared discussion."],
        stopCondition: "Submit after material objections settle.",
        deliberation,
      },
    });
    assert.deepEqual(transition.state.executionContract.deliberation, deliberation);
    const research = { ...deliberation, participantAgentIds: ["agent-owner"],
      chatroom: { roomId: "research-room", round: 1, deadline: "2026-09-10T00:10:00.000Z", mode: "research",
        summarizerAgentId: "agent-owner", participantBriefs: [{ agentId: "agent-owner", brief: "Inspect the source." }] } };
    const researchContract = { ...transition.state.executionContract, artifactPolicy: "evidenceOnly", deliberation: research };
    assert.deepEqual(updateWorkItem(created().state, { executionContract: researchContract }).state.executionContract.deliberation, research);
    for (const patch of [{ mode: "debate" }, { summarizerAgentId: "agent-verifier" },
      { participantBriefs: [{ agentId: "agent-verifier", brief: "Unassigned." }] }]) {
      assert.throws(() => updateWorkItem(created().state, { executionContract: { ...researchContract,
        deliberation: { ...research, chatroom: { ...research.chatroom, ...patch } } } }));
    }

    for (const invalid of [
      { ...deliberation, participantAgentIds: ["agent-owner"] },
      { ...deliberation, participantAgentIds: ["agent-owner", "agent-owner"] },
      { ...deliberation, maxContributionsPerParticipant: 9 },
      { ...deliberation, maxContributionBytes: 128 },
    ]) {
      assert.throws(
        () => updateWorkItem(created().state, {
          executionContract: {
            action: "work",
            acceptanceCriteria: ["The alternatives are compared."],
            evidenceRequirements: ["Cite the shared discussion."],
            stopCondition: "Submit after material objections settle.",
            deliberation: invalid,
          },
        }),
        /deliberation is invalid/u,
      );
    }
  });

  await assertContractCase("ADR-207/PM-125: Preview input is independent of produced result policy", () => {
    for (const action of ["publishPreview", "verifyPreview"]) for (const artifactPolicy of ["evidenceOnly", "workspaceChanges", "projectOutput"]) {
      const contract = { action, artifactPolicy, acceptanceCriteria: ["Observe the current Preview"],
        evidenceRequirements: ["Report results"], stopCondition: "Report the result" };
      assert.equal(updateWorkItem(created().state, { executionContract: contract }).state.executionContract.artifactPolicy, artifactPolicy);
      assert.throws(() => updateWorkItem(created().state, { executionContract: { ...contract, artifactPolicy: "invalid" } }), /artifact policy/u);
    }
  });

  await assertContractCase("FR-WORK-001: replay reconstructs lifecycle, overlays, assignments, checks, evidence, and resolutions", () => {
    const events = verifyingItem();
    events.push(
      linkWorkItem(events.at(-1).state, {
        link: {
          kind: "validates",
          sourceId: "work-item-1",
          targetId: "artifact-1",
          hard: false,
        },
        targetTenantId: "tenant-1",
        targetProjectId: "project-1",
        sourceVisible: true,
        targetVisible: true,
        relationshipAuthorized: true,
        activeHardEdges: [],
      }),
    );
    events.push(
      proposeResolution(events.at(-1).state, {
        code: "COMPLETED",
        summaryRef: "summary-1",
        evidenceIds: events.at(-1).state.evidence.map(({ id }) => id),
        proposedBy: owner,
      }),
    );
    events.push(
      verifyResolution(
        events.at(-1).state,
        verifier,
        "policy-1",
        NOW,
        {
          dependenciesSatisfied: true,
          requiredChildrenSatisfied: true,
          unresolvedSideEffects: false,
          policyHold: false,
        },
      ),
    );
    assert.deepEqual(replayWorkItem(events), events.at(-1).state);
  });

  await assertContractCase("PM-123: manager assignment and handover retain explicit target ownership", () => {
    const ready = markReady(created().state, NOW);
    const assigned = assignWorkItem(
      ready.state,
      { kind: "agent", id: "agent-eli" },
      "staffing-eli-1",
      NOW,
    );
    assert.equal(assigned.action, "assign");
    assert.equal(assigned.state.lifecycle, "CLAIMED");
    assert.equal(assigned.state.assignments.at(-1).owner.id, "agent-eli");

    const initialContract = {
      action: "work",
      acceptanceCriteria: ["The result is observable."],
      evidenceRequirements: ["Return the acceptance result."],
      stopCondition: "Submit after the acceptance result is recorded.",
    };
    const successorContract = {
      action: "verifyPreview",
      acceptanceCriteria: ["The current Preview passes verification."],
      evidenceRequirements: ["Return the Preview assertion results."],
      stopCondition: "Submit after every bounded assertion has settled.",
    };
    const started = startWorkItem(assigned.state, 1, initialContract);
    assert.deepEqual(started.state.executionContract, initialContract);
    const handedOver = handoverWorkItem(
      started.state,
      { kind: "agent", id: "agent-sam" },
      "staffing-sam-1",
      NOW,
      successorContract,
    );
    assert.equal(handedOver.action, "handover");
    assert.equal(handedOver.state.lifecycle, "IN_PROGRESS");
    assert.equal(handedOver.state.assignmentGeneration, 2);
    assert.equal(handedOver.state.assignments.at(-1).owner.id, "agent-sam");
    assert.equal(handedOver.state.assignments.at(-2).active, false);
    assert.deepEqual(handedOver.state.executionContract, successorContract);
    const restarted = handoverWorkItem(
      handedOver.state,
      { kind: "agent", id: "agent-sam" },
      "staffing-sam-2",
      NOW,
    );
    assert.equal(restarted.action, "handover");
    assert.equal(restarted.state.assignmentGeneration, 3);
    assert.equal(restarted.state.assignments.at(-1).owner.id, "agent-sam");
    assert.equal(restarted.state.assignments.at(-2).active, false);
  });

  await assertContractCase("FR-WORK-004: wait, attention, and lifecycle remain independent", () => {
    const base = created().state;
    const waiting = setWorkItemOverlay(
      base,
      "DEPENDENCY",
      "BLOCKED",
      "reason:provider-unavailable",
    );
    assert.equal(waiting.state.lifecycle, "BACKLOG");
    assert.equal(waiting.state.waitKind, "DEPENDENCY");
    assert.equal(waiting.state.waitReasonRef, "reason:provider-unavailable");
    assert.equal(waiting.state.version, base.version + 1);
  });

  await assertContractCase("FR-WORK-004: lifecycle table is closed over the frozen states", () => {
    const expected = new Set([
      "BACKLOG>READY",
      "BACKLOG>CANCELLED",
      "READY>CLAIMED",
      "READY>CANCELLED",
      "CLAIMED>IN_PROGRESS",
      "CLAIMED>READY",
      "CLAIMED>CANCELLED",
      "IN_PROGRESS>VERIFYING",
      "IN_PROGRESS>READY",
      "IN_PROGRESS>CANCELLED",
      "VERIFYING>IN_PROGRESS",
      "VERIFYING>RESOLVED",
      "VERIFYING>CANCELLED",
      "RESOLVED>CLOSED",
      "RESOLVED>READY",
      "RESOLVED>IN_PROGRESS",
      "CLOSED>READY",
      "CLOSED>IN_PROGRESS",
    ]);
    for (const from of WORK_ITEM_STATES) {
      for (const to of WORK_ITEM_STATES) {
        assert.equal(
          isAllowedWorkItemTransition(from, to),
          expected.has(`${from}>${to}`),
          `${from} -> ${to}`,
        );
      }
    }
  });

  await assertContractCase("P6-49/FR-WORK-004: Project Lead settles a cancelled Task as CLOSED with a non-completion comment", () => {
    const cancelled = cancelWorkItem(created().state, true);
    const settled = projectLeadCloseWorkItem(
      cancelled.state,
      verifier,
      "manager:cancelled attempt was replaced and reconciled",
      NOW,
      true,
    );

    assert.equal(cancelled.state.lifecycle, "CANCELLED");
    assert.equal(settled.action, "project_lead_settle_cancelled");
    assert.equal(settled.state.lifecycle, "CLOSED");
    assert.deepEqual(settled.state.resolutions.at(-1), {
      generation: 1,
      code: "WONT_DO",
      summaryRef: "manager:cancelled attempt was replaced and reconciled",
      evidenceIds: [],
      checkVersions: {},
      proposedBy: verifier,
      verifiedBy: verifier,
      policyDecisionId: "project-lead-cancellation-settlement-v1",
      resolvedAt: NOW,
    });
    assert.equal(
      replayWorkItem([created(), cancelled, settled]).lifecycle,
      "CLOSED",
      "replay preserves the cancellation event before its explicit settlement",
    );

    const cancelledFeature = cancelWorkItem({
      ...created().state,
      id: "feature-1",
      key: "FEATURE-1",
      kind: "feature",
    }, true);
    assert.throws(
      () => projectLeadCloseWorkItem(
        cancelledFeature.state,
        verifier,
        "manager:feature cancellation remains terminal",
        NOW,
        true,
      ),
      /settle only a cancelled Task/u,
    );
  });

  await assertContractCase("PM-126/ADR-078: Project Lead closes a CLAIMED parent after the hierarchy gate succeeds", () => {
    const feature = {
      ...created().state,
      id: "feature-claimed",
      key: "FEATURE-CLAIMED",
      kind: "feature",
    };
    const ready = markReady(feature, NOW);
    const claimed = claimWorkItem(
      ready.state,
      owner,
      "responsibility-feature-claimed",
      NOW,
    );

    const closed = projectLeadCloseWorkItem(
      claimed.state,
      verifier,
      "manager:all child Tasks are closed",
      NOW,
      true,
    );

    assert.equal(claimed.state.lifecycle, "CLAIMED");
    assert.equal(closed.state.lifecycle, "CLOSED");
    assert.equal(
      closed.state.resolutions.at(-1).policyDecisionId,
      "project-lead-explicit-acceptance-v1",
    );

    assert.throws(
      () => projectLeadCloseWorkItem(
        { ...claimed.state, kind: "implementation" },
        verifier,
        "manager:claimed Task has not started",
        NOW,
        true,
      ),
      /eligible parent/u,
      "CLAIMED remains invalid for leaf Tasks",
    );
  });

  await assertContractCase("AC-WORK-003: only the current assignment generation can start", () => {
    const events = withChecks();
    submit(events, "ready");
    const ready = markReady(events.at(-1).state, NOW);
    const claimed = claimWorkItem(
      ready.state,
      owner,
      "responsibility-1",
      NOW,
    );
    assert.throws(
      () => startWorkItem(claimed.state, 0),
      WorkItemGateError,
    );
    assert.equal(
      startWorkItem(claimed.state, 1).state.lifecycle,
      "IN_PROGRESS",
    );
  });

  await assertContractCase("AC-WORK-004: hard cycles and cross-project relationship probes fail without path disclosure", () => {
    const base = created().state;
    assert.throws(
      () =>
        linkWorkItem(base, {
          link: {
            kind: "depends_on",
            sourceId: base.id,
            targetId: "work-item-2",
            hard: true,
          },
          targetTenantId: base.tenantId,
          targetProjectId: base.projectId,
          sourceVisible: true,
          targetVisible: true,
          relationshipAuthorized: true,
          activeHardEdges: [
            { sourceId: "work-item-2", targetId: base.id },
          ],
        }),
      (error) =>
        error instanceof WorkItemGateError &&
        error.message === "RELATIONSHIP_NOT_ALLOWED",
    );
    assert.throws(
      () =>
        linkWorkItem(base, {
          link: {
            kind: "depends_on",
            sourceId: base.id,
            targetId: "protected",
            hard: true,
          },
          targetTenantId: base.tenantId,
          targetProjectId: "other-project",
          sourceVisible: true,
          targetVisible: false,
          relationshipAuthorized: false,
          activeHardEdges: [],
        }),
      (error) =>
        error instanceof WorkItemGateError &&
        error.message === "RELATIONSHIP_NOT_ALLOWED",
    );
  });

  await assertContractCase("AC-WORK-007: wrong, stale, quarantined, unknown, and self-verified evidence never pass", () => {
    const events = withChecks();
    const state = events.at(-1).state;
    const check = currentChecks(state).find(({ key }) => key === "ready");
    for (const overrides of [
      { subjectHash: `sha256:${"e".repeat(64)}` },
      { environmentFingerprint: `sha256:${"e".repeat(64)}` },
      { verifier: owner },
      { quarantined: true },
      { workItemVersion: state.version - 1 },
      { classification: ["restricted"] },
      { retentionPolicyId: "other-retention" },
    ]) {
      assert.throws(
        () =>
          submitCheckEvidence(
            state,
            check.version,
            evidenceFor(state, "ready", "passed", overrides),
          ),
        WorkItemGateError,
      );
    }
    assert.throws(
      () =>
        submitCheckEvidence(
          state,
          check.version - 1,
          evidenceFor(state, "ready"),
        ),
      WorkItemConflictError,
    );
    const unknown = submitCheckEvidence(
      state,
      check.version,
      evidenceFor(state, "ready", "unknown"),
    );
    assert.equal(
      currentChecks(unknown.state).find(({ key }) => key === "ready").state,
      "FAILED",
    );
    assert.throws(
      () => markReady(unknown.state, NOW),
      WorkItemGateError,
    );
  });

  await assertContractCase("AC-WORK-007: expired waiver cannot satisfy a gate", () => {
    const state = withChecks().at(-1).state;
    const waived = waiveCheck(
      state,
      "ready",
      1,
      {
        approvalId: "approval-1",
        actionHash: "sha256:waive-ready",
        actor: { kind: "user", id: "admin-1" },
        reasonRef: "reason-1",
        expiresAt: "2026-01-02T00:00:00.000Z",
      },
      "sha256:waive-ready",
      NOW,
    );
    assert.equal(
      markReady(waived.state, "2026-01-01T12:00:00.000Z").state.lifecycle,
      "READY",
    );
    assert.throws(
      () => markReady(waived.state, "2026-01-03T00:00:00.000Z"),
      WorkItemGateError,
    );
  });

  await assertContractCase("STAFF-111: accountable owner cannot waive its own check", () => {
    const events = withChecks();
    submit(events, "ready");
    const ready = markReady(events.at(-1).state, NOW);
    const claimed = claimWorkItem(
      ready.state,
      owner,
      "responsibility-owner-1",
      NOW,
    );

    assert.throws(
      () => waiveCheck(
        claimed.state,
        "tests",
        1,
        {
          approvalId: "approval-owner-1",
          actionHash: "sha256:waive-tests",
          actor: owner,
          reasonRef: "reason-owner-1",
          expiresAt: "2026-01-02T00:00:00.000Z",
        },
        "sha256:waive-tests",
        NOW,
      ),
      (error) =>
        error instanceof WorkItemGateError &&
        error.message === "accountable owner cannot waive its own check",
    );
  });

  await assertContractCase("AC-WORK-007/008: evidence invalidation races resolution and reopen preserves history", () => {
    const events = verifyingItem();
    const proposed = proposeResolution(events.at(-1).state, {
      code: "COMPLETED",
      summaryRef: "summary-1",
      evidenceIds: events.at(-1).state.evidence.map(({ id }) => id),
      proposedBy: owner,
    });
    const invalidated = invalidateCheck(
      proposed.state,
      "tests",
      "SUBJECT_CHANGED",
    );
    assert.throws(
      () =>
        verifyResolution(
          invalidated.state,
          verifier,
          "policy-1",
          NOW,
          {
            dependenciesSatisfied: true,
            requiredChildrenSatisfied: true,
            unresolvedSideEffects: false,
            policyHold: false,
          },
        ),
      WorkItemGateError,
    );

    const resolved = verifyResolution(
      proposed.state,
      verifier,
      "policy-1",
      NOW,
      {
        dependenciesSatisfied: true,
        requiredChildrenSatisfied: true,
        unresolvedSideEffects: false,
        policyHold: false,
      },
    );
    const closed = closeWorkItem(resolved.state, true);
    const prior = structuredClone(closed.state);
    const reopened = reopenWorkItem(
      closed.state,
      "IN_PROGRESS",
      "reason-regression",
    );
    assert.equal(reopened.state.lifecycle, "IN_PROGRESS");
    assert.equal(reopened.state.resolutions.length, prior.resolutions.length);
    assert.equal(reopened.state.reopens.length, 1);
    assert.ok(
      currentChecks(reopened.state).every(({ state }) => state === "OPEN"),
    );
  });

  await assertContractCase("AC-WORK-007: every dependency, policy, and SoD resolution gate fails closed", () => {
    const events = verifyingItem();
    const proposed = proposeResolution(events.at(-1).state, {
      code: "COMPLETED",
      summaryRef: "summary-1",
      evidenceIds: events.at(-1).state.evidence.map(({ id }) => id),
      proposedBy: owner,
    });
    const baseGate = {
      dependenciesSatisfied: true,
      requiredChildrenSatisfied: true,
      unresolvedSideEffects: false,
      policyHold: false,
    };
    for (const gate of [
      { ...baseGate, dependenciesSatisfied: false },
      { ...baseGate, requiredChildrenSatisfied: false },
      { ...baseGate, unresolvedSideEffects: true },
      { ...baseGate, policyHold: true },
    ]) {
      assert.throws(
        () =>
          verifyResolution(
            proposed.state,
            verifier,
            "policy-1",
            NOW,
            gate,
          ),
        WorkItemGateError,
      );
    }
    assert.throws(
      () =>
        verifyResolution(
          proposed.state,
          owner,
          "policy-1",
          NOW,
          baseGate,
        ),
      WorkItemGateError,
    );
  });

  await assertContractCase("ADR-291: a Task without defined checks can be sent back without naming one", () => {
    const events = verifyingItem();
    const unchecked = { ...events.at(-1).state, checks: [] };
    assert.equal(requestWorkItemChanges(unchecked, []).state.lifecycle, "IN_PROGRESS");
  });

  await assertContractCase("FR-WORK-007: request changes reopens only typed affected checks", () => {
    const events = verifyingItem();
    assert.throws(
      () => requestWorkItemChanges(events.at(-1).state, []),
      (error) =>
        error instanceof WorkItemGateError &&
        error.reasonCode === "WORK_ITEM_REQUEST_CHANGES_CHECK_REQUIRED",
    );
    assert.throws(
      () => requestWorkItemChanges(events.at(-1).state, ["invented-check"]),
      (error) =>
        error instanceof WorkItemConflictError &&
        error.reasonCode === "WORK_ITEM_CHECK_NOT_FOUND",
    );
    const changed = requestWorkItemChanges(events.at(-1).state, ["tests"]);
    assert.equal(changed.state.lifecycle, "IN_PROGRESS");
    assert.equal(
      currentChecks(changed.state).find(({ key }) => key === "tests").state,
      "OPEN",
    );
    assert.equal(
      currentChecks(changed.state).find(({ key }) => key === "review").state,
      "PASSED",
    );
    assert.throws(
      () => requestWorkItemChanges(changed.state, ["tests"]),
      (error) =>
        error instanceof WorkItemConflictError &&
        error.reasonCode === "WORK_ITEM_REQUEST_CHANGES_LIFECYCLE_INVALID",
    );
    assert.throws(
      () => reopenWorkItem(events.at(-1).state, "IN_PROGRESS", "retry"),
      (error) =>
        error instanceof WorkItemConflictError &&
        error.reasonCode === "WORK_ITEM_REOPEN_LIFECYCLE_INVALID",
    );
  });

  await assertContractCase("FR-WORK-001: replay rejects version gaps and identity mutation", () => {
    const event = created();
    assert.throws(
      () =>
        replayWorkItem([
          { ...event, state: { ...event.state, version: 2 } },
        ]),
      /invalid Work Item event sequence/,
    );
    const readyState = {
      ...event.state,
      version: 2,
      lifecycle: "READY",
    };
    assert.throws(
      () =>
        replayWorkItem([
          event,
          {
            type: event.type,
            action: "ready",
            previousVersion: 1,
            state: { ...readyState, projectId: "other-project" },
          },
        ]),
      /immutable Work Item identity/,
    );
  });

  await assertContractCase("FR-WORK-001: replay normalizes additive submission history on older snapshots", () => {
    const event = created();
    const { submissions: _submissions, ...legacyState } = event.state;
    assert.deepEqual(
      replayWorkItem([{ ...event, state: legacyState }]).submissions,
      [],
    );
  });
}
