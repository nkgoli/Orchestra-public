// Verifies Manager-authored flat Tasks, assignments, recovery, and activation packets.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import {
  EventStoreWorkItemRelationshipAuthorizer,
  ManagerHierarchyCommandJournalService,
  ManagerJiraCommandService,
  CodingAgentTaskContextService,
  ConsultantTaskService,
  RequirementSetNotFoundError,
  WorkItemService,
} from "../../../dist/application/index.js";
import { isSubagentId, subagentProfileId } from "../../../dist/domain/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run hierarchy materialization, replay, dependency, review, and owner-fence contracts. */
export async function verifyContract() {
  /** Supplies stable event IDs across the command and Work Item services. */
  class SequentialIds {
    #next = 1;

    /** Return the next Manager-command event identifier. */
    nextId() {
      return `event-manager-command-${this.#next++}`;
    }
  }

  const authority = {
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    aclSnapshotId: "acl-1",
    retentionPolicyId: "retention-1",
    actor: { kind: "agent", id: "agent-maya" },
    correlationId: "correlation-manager-command",
    classification: ["internal"],
    permissions: ["workItem:write", "workItem:assign"],
  };

  await assertContractCase("FR-RUNTIME-008/NFR-PERF-001/NFR-SEC-001: hierarchy journal reads only scoped command events while folding their latest durable outcomes", async () => {
    const accepted = { commandId: "command-closed", projectId: authority.projectId, sourceMessageId: "source-closed", commandFingerprint: "closed-fingerprint",
      command: {}, status: "accepted", completedStepIds: [], version: 1, acceptedAt: "2026-08-05T00:00:01.000Z" };
    const completed = { ...accepted, status: "completed", version: 2, completedAt: "2026-08-05T00:00:03.000Z" };
    const pending = { ...accepted, commandId: "command-pending", sourceMessageId: "source-pending", acceptedAt: "2026-08-05T00:00:02.000Z" };
    const eventFor = (state, position, tenantId = authority.tenantId) => ({ tenantId,
      projectFeed: { projectId: state.projectId, position: String(position) }, aggregate: { type: "manager_hierarchy_command", id: state.commandId },
      payload: { type: "orchestra.manager-hierarchy-command.changed.v1", snapshot: state } });
    const records = [eventFor(accepted, 1), eventFor(pending, 102), eventFor(completed, 205),
      eventFor({ ...pending, commandId: "foreign-project", projectId: "project-other" }, 1),
      eventFor({ ...pending, commandId: "foreign-tenant" }, 1, "tenant-other"),
      ...Array.from({ length: 128 }, (_, index) => ({ tenantId: authority.tenantId,
        projectFeed: { projectId: authority.projectId, position: String(index + 2) }, aggregate: { type: "agent-public-activity-observation", id: `activity-${index}` },
        get payload() { assert.fail("activity payloads must not be read as hierarchy evidence"); } }))];
    const reads = [], delivered = [];
    const journal = new ManagerHierarchyCommandJournalService({ events: {
      async readProjectFeed(request) {
        assert.equal(request.aggregateType, "manager_hierarchy_command");
        assert.equal(request.latestPerAggregate, true, "journal reads need only current full snapshots"); reads.push(request);
        const events = records.filter(event => event.tenantId === request.tenantId && event.projectFeed.projectId === request.projectId && event.aggregate.type === request.aggregateType);
        delivered.push(...events);
        return { events, ...(events.length ? { nextAfter: events.at(-1).projectFeed.position } : {}) };
      },
    }, clock: { now: () => "2026-08-05T00:00:00.000Z" }, eventIds: new SequentialIds(), digest: value => value });
    const scope = { tenantId: authority.tenantId, projectId: authority.projectId };
    assert.deepEqual(await journal.projectCommands(scope), [completed, pending]);
    assert.deepEqual(await journal.completed(scope), [completed]);
    assert.deepEqual(await journal.pending(scope), [pending]);
    assert.deepEqual((await journal.projectCommands({ ...scope, projectId: "project-other" })).map(value => value.commandId), ["foreign-project"]);
    assert.deepEqual((await journal.projectCommands({ ...scope, tenantId: "tenant-other" })).map(value => value.commandId), ["foreign-tenant"]);
    assert.equal(reads.length, 5); assert.equal(delivered.every(event => event.aggregate.type === "manager_hierarchy_command"), true);
  });

  await assertContractCase("P10CRASHMEMORY-02/FR-RUNTIME-008: an invalid latest command never falls back to an obsolete valid command", async () => {
    for (const payload of [{ type: "orchestra.manager-hierarchy-command.future.v9", snapshot: {} },
      { type: "orchestra.manager-hierarchy-command.changed.v1", snapshot: [] }]) {
      const events = new FakeEventStore();
      const journal = new ManagerHierarchyCommandJournalService({ events,
        clock: { now: () => "2026-10-27T00:00:00.000Z" }, eventIds: new SequentialIds(), digest: value => value });
      const accepted = await journal.accept({ commandId: "invalid-latest", sourceMessageId: "source", commandFingerprint: "fingerprint", command: {} }, authority);
      await events.append({ expectedVersion: accepted.version, idempotencyKey: "invalid-latest-event", idempotencyFingerprint: "invalid-latest-event",
        event: { id: "invalid-latest-event", schema: "orchestra.test.future.v9", tenantId: authority.tenantId, projectId: authority.projectId,
          aggregateType: "manager_hierarchy_command", aggregateId: accepted.commandId, occurredAt: "2026-10-27T00:00:01.000Z",
          actor: authority.actor, correlationId: authority.correlationId, classification: authority.classification, payload } });
      await assert.rejects(journal.projectCommands(authority), /MANAGER_HIERARCHY_COMMAND_EVENT_INVALID/u);
      await assert.rejects(journal.pending(authority), /MANAGER_HIERARCHY_COMMAND_EVENT_INVALID/u);
    }
  });

  /** Build hierarchy, Work Item, and execution services over one event store. */
  function fixture(executorOverride, diagnostics) {
    const events = new FakeEventStore();

    const digest = (value) =>
      createHash("sha256").update(value, "utf8").digest("hex");
    const ids = new SequentialIds();
    const workItems = new WorkItemService({
      events,
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      eventIds: ids,
      relationshipAuthorizer:
        new EventStoreWorkItemRelationshipAuthorizer(events),
    });
    const assignments = [];
    const executions = [];
    const executor = executorOverride ?? {

      /** Record the exact Manager-selected owner and return its attempt binding. */
      async assign(input) {
        assignments.push(structuredClone(input));
        return {
          lineageId: `lineage:${input.targetAgentId}`,
          agentId: input.targetAgentId,
          attemptId: `attempt:${input.workItemId}`,
          executorId: "executor:test",
          fence: 1,
          managerTask: structuredClone(input.managerTask),
        };
      },

      /** Record execution and return bounded fake evidence. */
      async execute(input) {
        executions.push(structuredClone(input));
        return {
          ...input.assignment,
          effectiveIsolation: "fake_by_design",
          subjectHash: `sha256:${"1".repeat(64)}`,
          actionHash: `sha256:${"2".repeat(64)}`,
          environmentFingerprint: `sha256:${"3".repeat(64)}`,
          contentHash: `sha256:${"4".repeat(64)}`,
          artifactRefs: [],
          logArtifactRefs: [],
        };
      },
    };
    const hierarchyJournal = new ManagerHierarchyCommandJournalService({
      events,
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      eventIds: ids,
      digest,
    });
    return {
      assignments,
      events,
      executions,
      workItems,
      commands: new ManagerJiraCommandService({
        workItems,
        executor,
        diagnostics,
        hierarchyJournal,
        now: () => "2026-08-05T00:00:00.000Z",
        digest,
        uuid: (scope) => uuidv5(scope, uuidv5.URL),
      }),
      hierarchyJournal,
    };
  }

  const decision = {
    kind: "projectWork",
    intent: "I will assign two independent Features.",
    reply: "I assigned two independent Features.",
    requirements: {
      desiredOutcome: "Build the requested Eight Queens game.",
      requirements: [{
        clientRef: "req-eight-queens",
        text: "The requested Eight Queens game is playable and responsive.",
        priority: "P1",
        priorityRationale: "This is the user-requested outcome.",
      }],
      assumptions: [],
      openQuestions: [],
    },
    iteration: {
      title: "Eight Queens",
      description: "Build the requested game.",
    },
    features: [
      {
        clientRef: "game",
        action: "work",
        kind: "implementation",
        title: "Build the game",
        description: "Implement the playable board.",
        agentId: "agent-eli",
        acceptanceCriteria: ["The board is playable."],
        requirementRefs: ["req-eight-queens"],
        evidenceRequirements: ["Demonstrate a playable board."],
        stopCondition: "Submit after the playable board is demonstrated.",
      },
      {
        clientRef: "experience",
        action: "work",
        kind: "design",
        title: "Polish the experience",
        description: "Implement the responsive presentation.",
        agentId: "agent-ava",
        acceptanceCriteria: ["The layout is responsive."],
        requirementRefs: ["req-eight-queens"],
        evidenceRequirements: ["Demonstrate the responsive layout."],
        stopCondition: "Submit after responsive behavior is demonstrated.",
      },
    ],
  };

  const acceptedPlanVersion = {
    id: "plan-version-accepted-1",
    ordinal: 1,
    contentHash: `sha256:${"a".repeat(64)}`,
    requirementSetBinding: {
      tenantId: "tenant-1",
      projectId: "project-1",
      requirementSetId: "requirements-accepted-1",
      requirementSetVersionId: "requirements-version-accepted-1",
      requirementSetOrdinal: 1,
      requirementSetContentHash: `sha256:${"b".repeat(64)}`,
    },
    content: {
      objectiveRef: "message:user-accepted-plan",
      templateKind: "managerAuthored",
      templateVersion: "managerAuthored-v1",
      milestones: [{
        milestoneId: "iteration:accepted-delivery",
        titleRef: "title:accepted-delivery",
        descriptionRef: "description:accepted-delivery",
        featureIds: ["feature:build", "feature:verify"],
      }],
      features: [{
        featureId: "feature:build",
        milestoneId: "iteration:accepted-delivery",
        titleRef: "title:build",
        descriptionRef: "description:build",
        assignedAgentId: "agent-eli",
        dependsOnFeatureIds: [],
        action: "work",
        acceptanceCriteria: ["The requested outcome is implemented."],
        evidenceRequirements: ["Focused implementation evidence."],
        stopCondition: "Submit, block, or stop at the accepted boundary.",
        taskIds: ["plan-task:build"],
      }, {
        featureId: "feature:verify",
        milestoneId: "iteration:accepted-delivery",
        titleRef: "title:verify",
        descriptionRef: "description:verify",
        assignedAgentId: "agent-ava",
        dependsOnFeatureIds: ["feature:build"],
        action: "verifyPreview",
        acceptanceCriteria: ["The delivered outcome is independently verified."],
        evidenceRequirements: ["Focused verification evidence."],
        stopCondition: "Submit, block, or stop after bounded verification.",
        taskIds: ["plan-task:verify"],
      }],
      tasks: [{
        taskId: "plan-task:build",
        taskKey: "PLAN-BUILD",
        taskHash: `sha256:${"c".repeat(64)}`,
        milestoneId: "iteration:accepted-delivery",
        featureId: "feature:build",
        kind: "implementation",
        titleRef: "title:build",
        descriptionRef: "description:build",
        requirementKeys: ["FR-1"],
        acceptanceCriterionKeys: ["AC-1"],
        action: "work",
        assignedAgentId: "agent-eli",
        dependsOnTaskIds: [],
        acceptanceCriteria: ["The requested outcome is implemented."],
        evidenceRequirements: ["Focused implementation evidence."],
        stopCondition: "Submit, block, or stop at the accepted boundary.",
      }, {
        taskId: "plan-task:verify",
        taskKey: "PLAN-VERIFY",
        taskHash: `sha256:${"d".repeat(64)}`,
        milestoneId: "iteration:accepted-delivery",
        featureId: "feature:verify",
        kind: "test",
        titleRef: "title:verify",
        descriptionRef: "description:verify",
        requirementKeys: ["FR-1"],
        acceptanceCriterionKeys: ["AC-1"],
        action: "verifyPreview",
        assignedAgentId: "agent-ava",
        dependsOnTaskIds: ["plan-task:build"],
        acceptanceCriteria: ["The delivered outcome is independently verified."],
        evidenceRequirements: ["Focused verification evidence."],
        stopCondition: "Submit, block, or stop after bounded verification.",
      }],
      assumptions: [],
      openQuestions: [],
      risks: [],
    },
    authoredBy: { kind: "agent", id: "agent-maya" },
    contextReceiptId: "receipt:accepted-plan",
    policyVersion: "manager-plan-command-v1",
    proposedAt: "2026-08-05T00:00:00.000Z",
  };

  /**
   * ADR-270: file one Task through the delegation path (persistPlan), from the
   * Jira-action shape these cases author, and return its state and activation.
   */
  let fileTaskSequence = 0;
  async function fileTask(commands, workItems, input) {
    const { action } = input;
    const feature = {
      clientRef: action.clientRef, action: action.taskAction ?? "work", kind: action.kind, title: action.title,
      description: action.description, agentId: action.agentId, acceptanceCriteria: action.acceptanceCriteria,
      requirementRefs: ["req-eight-queens"], evidenceRequirements: action.evidenceRequirements,
      stopCondition: action.stopCondition,
      ...(action.artifactPolicy === undefined ? {} : { artifactPolicy: action.artifactPolicy }),
      ...(action.reviewTask === undefined ? {} : { reviewTask: structuredClone(action.reviewTask) }),
      ...(action.dependencyWorkItemIds === undefined ? {} : { taskDependencyWorkItemIds: [...action.dependencyWorkItemIds] }),
    };
    const result = await commands.persistPlan({ tenantId: input.tenantId, projectId: input.projectId,
      sourceMessageId: `${input.sourceMessageId}:${++fileTaskSequence}`, managerId: input.managerId,
      decision: { ...decision, intent: "I will file the exact Task.", reply: "Filed.", features: [feature] },
      authority: input.authority, attachments: input.attachments ?? new Map() });
    return { state: await workItems.read(result.taskIds[0], input.authority), activation: result.activations[0] };
  }

  /** Build an open subject and its exact independent-review Task command. */
  async function reviewSequencingFixture(diagnostics) {
    const fixtureState = fixture(undefined, diagnostics);
    const { commands, workItems } = fixtureState;
    const plan = await commands.persistPlan({ tenantId: authority.tenantId, projectId: authority.projectId,
      sourceMessageId: "message:review-sequencing", managerId: "agent-maya", decision, authority, attachments: new Map() });
    const subject = await workItems.read(plan.taskIds[0], authority);
    const action = { clientRef: "review-current-subject", action: "createTask", agentId: "agent-noah", taskAction: "work", artifactPolicy: "evidenceOnly",
      title: "Independently review the submitted outcome", description: "Inspect the exact submitted artifact and return its review.",
      kind: "review", priority: "P1", acceptanceCriteria: ["Validate the exact submitted outcome."],
      evidenceRequirements: ["Return the immutable full report and typed review disposition."], stopCondition: "Submit the review once.",
      reviewTask: { kind: "consolidatedReview", subjectWorkItemId: subject.id, subjectVersion: subject.version,
        authorizationRef: "human-message:explicit-review", fullArtifactRoute: "artifact:review:sequence-report" },
      reason: "The current human objective explicitly requests independent review." };
    const input = { tenantId: authority.tenantId, projectId: authority.projectId, sourceMessageId: "message:review-create",
      managerId: "agent-maya", action, authority, attachments: new Map() };

    const close = async (item) => (await workItems.projectLeadClose({ workItemId: item.id, expectedVersion: item.version,
      idempotencyKey: `close:${item.id}`, idempotencyFingerprint: `close:${item.id}`, downstreamAcknowledged: true,
      reasonRef: "manager:administrative-acceptance" }, {
      ...authority, permissions: [...authority.permissions, "workItem:projectLeadClose"],
    })).requestedState;
    return { ...fixtureState, plan, subject, action, input, close };
  }

  await assertContractCase("ADR-207/PM-125: historical commands retain manual settlement on replay", async () => {
    const { commands, hierarchyJournal, events } = fixture();
    const accept = hierarchyJournal.accept.bind(hierarchyJournal);
    hierarchyJournal.accept = async (input, actor) => {
      const command = structuredClone(input.command);
      delete command.executionPolicy;
      delete command.manualReviewTaskRefs;
      return accept({ ...input, command, commandFingerprint: createHash("sha256").update(JSON.stringify(["manager-hierarchy-command-v1", command])).digest("hex") }, actor);
    };
    const input = { tenantId: authority.tenantId, projectId: authority.projectId, sourceMessageId: "historical-plan",
      managerId: "agent-maya", decision, authority, attachments: new Map() };
    const first = await commands.persistPlan(input);
    hierarchyJournal.accept = accept;
    const count = events.events.length;
    const replay = await commands.persistPlan(input);
    assert.deepEqual(replay.taskIds, first.taskIds);
    assert.equal(events.events.length, count);
    assert.deepEqual(await commands.automatedWorkGroups(input), [], "no silent policy upgrade for historical work");
    const current = await commands.persistPlan({ ...input, sourceMessageId: "current-plan" });
    const groups = await commands.automatedWorkGroups(input);
    assert.equal(groups.length, 1);
    assert.ok(current.taskIds.every(id => groups[0].workItemIds.includes(id)));
  });

  await assertContractCase("PM-125/NFR-PERF-001: each Manager context reads plans and review groups from one fresh journal snapshot", async () => {
    const { commands, hierarchyJournal } = fixture();
    const scope = { tenantId: authority.tenantId, projectId: authority.projectId };
    const reads = [];
    const completed = hierarchyJournal.completed.bind(hierarchyJournal);
    hierarchyJournal.completed = input => { reads.push(input); return completed(input); };

    assert.deepEqual(await commands.completedHierarchyContext(scope), { projectPlans: [], reviewGroups: [] });
    const sourceMessageId = "new-plan";
    const plan = await commands.persistPlan({ ...scope, sourceMessageId, managerId: "agent-maya",
      decision, authority, attachments: new Map() });
    const fresh = await commands.completedHierarchyContext(scope);
    assert.deepEqual(reads, [scope, scope]);
    assert.deepEqual(fresh.projectPlans.map(item => item.sourceMessageId), [sourceMessageId]);
    assert.deepEqual(fresh.reviewGroups.map(group => group.workItemIds), [plan.taskIds]);
    assert.deepEqual(fresh, { projectPlans: await commands.projectPlans(scope), reviewGroups: await commands.automatedWorkGroups(scope) });
    const reviewed = await commands.persistPlan({ ...scope, sourceMessageId: "manual-review", managerId: "agent-maya",
      decision, manualReviewTaskRefs: [decision.features[0].clientRef], authority, attachments: new Map() });
    const saved = await completed(scope);
    const groups = commands.reviewGroupsInSnapshot(saved, new Set([reviewed.taskIds[0]]));
    assert.deepEqual(groups[0].manualWorkItemIds, [reviewed.taskIds[0]]);
    assert.deepEqual(commands.reviewGroupsInSnapshot(saved, new Set(plan.taskIds)), []);
  });

  await assertContractCase("REQ-106/110/111: the durable Manager Requirement reaches only its linked Task without filling criteria", async () => {
    const { commands, hierarchyJournal } = fixture();
    const proposal = structuredClone(decision);
    proposal.requirements.requirements[0].text = "Cedar costs 12 units and takes 3 days; Birch costs 8 units and takes 5 days.";
    proposal.requirements.requirements.push({ clientRef: "unlinked", text: "UNLINKED_CANARY",
      priority: "P2", priorityRationale: "Separate outcome." });
    const result = await commands.persistPlan({ tenantId: authority.tenantId, projectId: authority.projectId,
      sourceMessageId: "message:omitted-price", managerId: "agent-maya", decision: proposal, authority, attachments: new Map() });
    const activation = result.activations[0];
    const dependencies = { hierarchyJournal,
      requirementSets: {
        /** Signal that this direct Manager input has no Requirement Set aggregate. */
        async load() { throw new RequirementSetNotFoundError("Direct requirements have no aggregate."); },
      },
      digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
      uuid: (scope) => uuidv5(scope, uuidv5.URL),
    };
    const service = new CodingAgentTaskContextService(dependencies);
    const base = { objective: "Compare proposals", requirements: [],
      acceptanceCriteria: activation.taskContext.managerTask.acceptanceCriteria, decisionsAndSources: [] };
    const resolved = await service.resolve(activation.taskContext, activation.dispatch.planVersion, base);
    assert.equal(resolved.requirements.length, 1);
    assert.match(resolved.requirements[0], /#req-eight-queens: Cedar costs 12 units/u);
    assert.doesNotMatch(JSON.stringify(resolved), /UNLINKED_CANARY/u);
    assert.doesNotMatch(JSON.stringify(resolved.acceptanceCriteria), /12/u);
    assert.deepEqual(resolved.acceptanceCriteria, base.acceptanceCriteria);
    // A new resolver after restart reads the durable journal, not provider history.
    assert.deepEqual(await new CodingAgentTaskContextService(dependencies).resolve(
      activation.taskContext, activation.dispatch.planVersion, base), resolved);
  });

  await assertContractCase("PM-132: chatroom rounds materialize evidence-only Tasks, replay exactly, and require fresh follow-up authority", async () => {
    const { commands, workItems, assignments } = fixture();
    const roomDecision = structuredClone(decision);
    const contract = { sessionId: "room-round-1", topic: "Discuss retry safety",
      participantAgentIds: roomDecision.features.map((feature) => feature.agentId),
      maxContributionsPerParticipant: 3, maxContributionBytes: 1024,
      chatroom: { roomId: "room", round: 1, deadline: "2026-08-05T00:10:00.000Z" } };
    roomDecision.features.forEach((feature) => { feature.artifactPolicy = "evidenceOnly"; feature.deliberation = contract; });
    const input = { tenantId: "tenant-1", projectId: "project-1", sourceMessageId: "room-request",
      managerId: "agent-maya", decision: roomDecision, authority, attachments: new Map() };
    const first = await commands.persistPlan(input);
    assert.equal(first.taskIds.length, 2);
    assert.equal(assignments.length, 0, "materialization never independently activates peers");
    for (const taskId of first.taskIds) {
      const task = await workItems.read(taskId, authority);
      assert.deepEqual(task.executionContract.deliberation, contract);
      assert.equal(task.executionContract.artifactPolicy, "evidenceOnly");
    }
    assert.deepEqual((await commands.persistPlan(input)).taskIds, first.taskIds);
    await assert.rejects(commands.persistPlan({ ...input, sourceMessageId: "duplicate-room" }), /CHATROOM_ROUND_AUTHORITY_INVALID/);
    const nextDecision = structuredClone(roomDecision);
    nextDecision.features.forEach((feature) => {
      feature.deliberation.sessionId = "room-round-2";
      feature.deliberation.chatroom.round = 2;
    });
    const next = await commands.persistPlan({ ...input, sourceMessageId: "follow-up", decision: nextDecision });
    assert.equal(next.taskIds.length, 2);
    assert.ok(next.taskIds.every((id) => !first.taskIds.includes(id)));
    for (const taskId of first.taskIds) {
      assert.equal((await workItems.read(taskId, authority)).executionContract.deliberation.chatroom.round, 1);
    }
  });

  await assertContractCase("FR-GIT-001/004, PM-125: exact Git survives initial and accepted materialization, replay, revision and handover", async () => {
    const workGit = { repositoryId: "repository:1", repositoryGeneration: 2, baseCommit: "a".repeat(40), operation: "work" };
    const grant = { repositoryId: workGit.repositoryId, repositoryGeneration: workGit.repositoryGeneration,
      sourceRef: "refs/remotes/origin/main", expectedSourceCommit: "d".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:materialized" };
    for (const git of [workGit, { ...workGit, historyPolicy: "rewrite" }, { ...workGit, operation: "integration", targetRef: "refs/heads/main",
      expectedTargetCommit: workGit.baseCommit, upstreamSource: { receiptId: "upstream:one", commitSha: "c".repeat(40) } }]) {
    for (const direct of [false, true]) {
      const { commands, workItems } = fixture();
      const base = { tenantId: authority.tenantId, projectId: authority.projectId,
        sourceMessageId: "message:git", managerId: authority.actor.id, authority, attachments: new Map() };
      const authored = structuredClone(decision);
      authored.features[0].git = git;
      authored.features[0].artifactPolicy = "workspaceChanges";
      authored.features[0].gitUpstreamRefresh = grant;
      const accepted = structuredClone(acceptedPlanVersion);
      accepted.content.tasks[0].git = git;
      accepted.content.tasks[0].artifactPolicy = "workspaceChanges";
      accepted.content.tasks[0].gitUpstreamRefresh = grant;
      const result = direct ? await commands.persistPlan({ ...base, decision: authored })
        : await commands.persistAcceptedPlan({ ...base, reply: "Materialize exact Git Task.",
          planId: "plan-accepted-1", planVersion: accepted });
      const task = await workItems.read(result.taskIds[0], authority);
      const activation = result.activations[0];
      assert.deepEqual(task.executionContract.git, git);
      assert.deepEqual(activation.dispatch.managerTask.git, git);
      assert.deepEqual(activation.taskContext.executionContract.git, git);
      assert.deepEqual(activation.dispatch.planVersion.content.tasks[0].git, git);
      for (const contract of [task.executionContract, activation.dispatch.managerTask,
        activation.taskContext.executionContract, activation.dispatch.planVersion.content.tasks[0]]) {
        assert.deepEqual(contract.gitUpstreamRefresh, grant);
        assert.notEqual(contract.gitUpstreamRefresh, grant);
      }
      const replay = direct ? await commands.persistPlan({ ...base, decision: structuredClone(authored) })
        : await commands.persistAcceptedPlan({ ...base, reply: "Replay exact Git Task.",
          planId: "plan-accepted-1", planVersion: structuredClone(accepted) });
      if (!direct) assert.deepEqual(replay.activations, []);
      else assert.deepEqual(replay.activations[0].dispatch.managerTask.git, git);
      if (direct) {
        assert.deepEqual(replay.activations[0].dispatch.managerTask.gitUpstreamRefresh, grant);
        const changed = structuredClone(authored); changed.features[0].gitUpstreamRefresh.expectedSourceCommit = "f".repeat(40);
        await assert.rejects(commands.persistPlan({ ...base, decision: changed }), "a changed grant cannot replay the same authored command");
      }
      const { historyPolicy, ...preservedGit } = git;
      const revisedGit = git.operation === "work" && historyPolicy === undefined ? { ...git, historyPolicy: "rewrite" }
        : { ...preservedGit, operation: "integration", targetRef: "refs/heads/main",
          expectedTargetCommit: git.baseCommit, sourceCandidates: [{ candidateId: "candidate:1", commitSha: "b".repeat(40) }] };
      const updated = await workItems.update({ workItemId: task.id, expectedVersion: task.version,
        input: { executionContract: { ...task.executionContract, git: revisedGit } },
        idempotencyKey: "git-revision", idempotencyFingerprint: "git-revision" }, authority);
      const handedOver = await commands.activationForHandover({ ...base, state: updated.requestedState,
        // ADR-273: accepted-Plan materialization spawned the owner from the agent-eli profile.
        targetAgentId: updated.requestedState.assignments.findLast(({ active }) => active).owner.id, taskAction: task.executionContract.action, kind: task.kind,
        acceptanceCriteria: task.executionContract.acceptanceCriteria,
        evidenceRequirements: task.executionContract.evidenceRequirements, stopCondition: task.executionContract.stopCondition });
      assert.deepEqual(handedOver.dispatch.managerTask.git, revisedGit);
      assert.deepEqual(handedOver.taskContext.executionContract.git, revisedGit);
      assert.deepEqual(handedOver.dispatch.planVersion.content.tasks[0].git, revisedGit);
      assert.deepEqual(activation.dispatch.managerTask.git, git, "a Lead contract edit never rewrites a previously issued packet");
      for (const contract of [handedOver.dispatch.managerTask, handedOver.taskContext.executionContract,
        handedOver.dispatch.planVersion.content.tasks[0]]) assert.deepEqual(contract.gitUpstreamRefresh, grant);
    }
    }
  });

  await assertContractCase("P10MGRRECOVER-02/PM-124/125: same-owner recovery preserves semantically exact serialized contracts", async () => {
    const workGit = { repositoryId: "repository:recovery", repositoryGeneration: 1,
      baseCommit: "e".repeat(40), operation: "work" };
    const variants = [
      { label: "legacy" },
      { label: "plain", artifactPolicy: "evidenceOnly" },
      { label: "git", artifactPolicy: "workspaceChanges", git: workGit },
      { label: "rebase", artifactPolicy: "workspaceChanges", git: { ...workGit, historyPolicy: "rewrite" } },
      { label: "upstream", artifactPolicy: "workspaceChanges", git: { ...workGit,
        operation: "integration", targetRef: "refs/heads/main", expectedTargetCommit: workGit.baseCommit,
        upstreamSource: { receiptId: "upstream:recovery", commitSha: "f".repeat(40) } } },
      { label: "github", artifactPolicy: "workspaceChanges", githubOperations: ["issuesWrite", "pullRequestsWrite"] },
      { label: "refresh", artifactPolicy: "evidenceOnly", gitUpstreamRefresh: {
        repositoryId: "repository:recovery", repositoryGeneration: 1, sourceRef: "refs/remotes/origin/main",
        expectedSourceCommit: "f".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:recovery" } },
    ];
    for (const { label, ...optional } of variants) {
      const { commands, events, workItems, assignments, executions } = fixture();
      const base = { tenantId: authority.tenantId, projectId: authority.projectId,
        sourceMessageId: `message:recover:${label}`,
        managerId: authority.actor.id, authority, attachments: new Map() };
      const authored = structuredClone(decision);
      Object.assign(authored.features[0], optional, {
        acceptanceCriteria: ["The exact first outcome holds.", "The exact second outcome holds."],
        evidenceRequirements: ["Record the first exact check.", "Record the second exact check."],
      });
      const result = await commands.persistPlan({ ...base, decision: authored });
      const task = await workItems.read(result.taskIds[0], authority);
      const original = task.executionContract;
      // Match the actual composition handover writer, then JSON replay its persisted bytes.
      const recoveredContract = JSON.parse(JSON.stringify({ action: original.action,
        artifactPolicy: original.artifactPolicy, acceptanceCriteria: original.acceptanceCriteria,
        ...(original.git === undefined ? {} : { git: original.git }),
        ...(original.githubOperations === undefined ? {} : { githubOperations: original.githubOperations }),
        ...(original.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: Object.fromEntries(Object.entries(original.gitUpstreamRefresh).reverse()) }),
        evidenceRequirements: original.evidenceRequirements, stopCondition: original.stopCondition }));
      assert.deepEqual(recoveredContract, original, "the exact contract values did not change");
      const owner = task.assignments.findLast(({ active }) => active).owner;
      const handedOver = await workItems.handover({ workItemId: task.id, expectedVersion: task.version,
        targetOwner: owner, responsibilityAssignmentId: "responsibility:same-owner-recovery",
        executionContract: recoveredContract, idempotencyKey: "same-owner-recovery",
        idempotencyFingerprint: "same-owner-recovery" }, authority);
      assert.equal(handedOver.requestedState.assignmentGeneration, task.assignmentGeneration + 1);
      assert.equal(handedOver.requestedState.lifecycle, "IN_PROGRESS");
      const replayed = await workItems.read(task.id, authority);
      assert.deepEqual(replayed.executionContract, recoveredContract);
      const beforeActivation = events.events.length;
      const request = { ...base, state: replayed, targetAgentId: owner.id, taskAction: original.action,
        kind: task.kind, acceptanceCriteria: original.acceptanceCriteria,
        evidenceRequirements: original.evidenceRequirements, stopCondition: original.stopCondition };
      const activation = await commands.activationForHandover(request);
      assert.deepEqual(activation.taskContext.executionContract, original);
      assert.deepEqual(activation.dispatch.managerTask.git, original.git);
      assert.deepEqual(activation.dispatch.managerTask.githubOperations, original.githubOperations);
      assert.deepEqual(activation.dispatch.managerTask.gitUpstreamRefresh, original.gitUpstreamRefresh);
      assert.equal(activation.taskContext.assignmentGeneration, replayed.assignmentGeneration);
      assert.deepEqual(await workItems.read(task.id, authority), replayed, "the stored field order and state remain untouched");
      for (const changed of [
        { taskAction: "publishPreview" },
        { acceptanceCriteria: ["Changed first outcome.", original.acceptanceCriteria[1]] },
        { acceptanceCriteria: [...original.acceptanceCriteria].reverse() },
        { evidenceRequirements: ["Changed first check.", original.evidenceRequirements[1]] },
        { evidenceRequirements: [...original.evidenceRequirements].reverse() },
        { stopCondition: "Stop under different authority." },
      ]) await assert.rejects(commands.activationForHandover({ ...request, ...changed }), /MANAGER_JIRA_EXECUTION_CONTRACT_MISMATCH/u);
      for (const missing of ["action", "acceptanceCriteria", "evidenceRequirements", "stopCondition"]) {
        const incomplete = { ...recoveredContract };
        delete incomplete[missing];
        await assert.rejects(commands.activationForHandover({ ...request,
          state: { ...replayed, executionContract: incomplete } }), /MANAGER_JIRA_EXECUTION_CONTRACT_MISMATCH/u);
      }
      for (const contract of [undefined, { ...recoveredContract, unexpectedAuthority: true }]) {
        await assert.rejects(commands.activationForHandover({ ...request,
          state: { ...replayed, executionContract: contract } }), /MANAGER_JIRA_EXECUTION_CONTRACT_MISMATCH/u);
      }
      assert.equal(events.events.length, beforeActivation, "building the activation does not repair persisted state");
      assert.deepEqual(assignments, [], "contract checks must not assign a runtime");
      assert.deepEqual(executions, [], "contract checks must not execute a provider");
    }
  });

  await assertContractCase("PM-105/125/126: exact accepted Plan materializes once and honors dependencies", async () => {
    const { commands, events, workItems } = fixture();
    const first = await commands.persistAcceptedPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-materialize-1",
      managerId: "agent-maya",
      reply: "The accepted Plan is now recorded in Jira.",
      planId: "plan-accepted-1",
      planVersion: acceptedPlanVersion,
      authority,
    });

    const groups = await commands.automatedWorkGroups(authority);
    assert.equal(groups.length, 1, "new accepted-plan materialization records routine lifecycle policy");
    assert.ok(first.taskIds.every(id => groups[0].workItemIds.includes(id)));
    assert.match(first.requestId, /^manager-hierarchy-command:/u);
    assert.equal(first.taskIds.length, 2);
    // ADR-273: each materialized Task runs as a subagent spawned from the Plan's profile.
    assert.deepEqual(first.activations.map(({ dispatch }) => subagentProfileId(dispatch.targetAgentId)), [
      "agent-eli",
    ]);
    assert.ok(first.activations.every(({ dispatch }) => isSubagentId(dispatch.targetAgentId)));
    assert.equal(await workItems.read("iteration:accepted-delivery", authority), undefined, "ADR-270: no Iteration record");
    assert.equal(await workItems.read("feature:build", authority), undefined, "ADR-270: no Feature record");
    const buildTask = await workItems.read(first.taskIds[0], authority);
    const verifyTask = await workItems.read(first.taskIds[1], authority);
    assert.equal(buildTask.parentId, undefined);
    assert.equal(buildTask.milestoneId, undefined);
    assert.equal(buildTask.lifecycle, "IN_PROGRESS");
    assert.equal(verifyTask.lifecycle, "CLAIMED");
    assert.equal(buildTask.planTask.planVersionId, acceptedPlanVersion.id);
    assert.deepEqual(buildTask.executionContract, {
      action: "work",
      acceptanceCriteria: ["The requested outcome is implemented."],
      evidenceRequirements: ["Focused implementation evidence."],
      stopCondition: "Submit, block, or stop at the accepted boundary.",
    });
    assert.deepEqual(verifyTask.links.filter(({ kind }) => kind === "depends_on"), [{
      kind: "depends_on",
      sourceId: verifyTask.id,
      targetId: buildTask.id,
      hard: true,
    }], "a Feature dependency becomes one deduplicated dependency on the prerequisite Feature's Tasks");
    assert.equal(
      new Set(events.events.filter(({ aggregate }) => aggregate.type === "workItem")
        .map(({ aggregate }) => aggregate.id)).size,
      2,
      "materialization creates only the exact Manager-authored Tasks",
    );

    const eventCount = events.events.length;
    const retry = await commands.persistAcceptedPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-materialize-retry",
      managerId: "agent-maya",
      reply: "A retry must not redispatch the accepted Plan.",
      planId: "plan-accepted-1",
      planVersion: structuredClone(acceptedPlanVersion),
      authority,
    });
    assert.deepEqual(retry.taskIds, first.taskIds);
    assert.equal(retry.requestId, first.requestId);
    assert.deepEqual(retry.activations, []);
    assert.equal(events.events.length, eventCount);
  });

  await assertContractCase("PM-125/126: multiple Manager-authored Tasks retain distinct Plan bindings under one Feature", async () => {
    const { commands, workItems } = fixture();
    const planVersion = structuredClone(acceptedPlanVersion);
    const buildFeature = planVersion.content.features[0];
    buildFeature.taskIds = ["plan-task:build", "plan-task:build-check"];
    planVersion.content.tasks.splice(1, 0, {
      taskId: "plan-task:build-check",
      taskKey: "PLAN-BUILD-CHECK",
      taskHash: `sha256:${"e".repeat(64)}`,
      milestoneId: "iteration:accepted-delivery",
      featureId: "feature:build",
      kind: "test",
      titleRef: "title:build-check",
      descriptionRef: "description:build-check",
      requirementKeys: ["FR-1"],
      acceptanceCriterionKeys: ["AC-2"],
      action: "work",
      assignedAgentId: "agent-eli",
      dependsOnTaskIds: ["plan-task:build"],
      acceptanceCriteria: ["The implementation passes the Manager-authored check."],
      evidenceRequirements: ["Focused check evidence."],
      stopCondition: "Submit, block, or ask after the authored check.",
    });

    const result = await commands.persistAcceptedPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-materialize-multiple-tasks",
      managerId: "agent-maya",
      reply: "The accepted Plan Tasks are recorded in Jira.",
      planId: "plan-accepted-multiple-tasks",
      planVersion,
      authority,
    });

    assert.equal(result.taskIds.length, 3);
    assert.equal(result.activations.length, 1);
    const tasks = await Promise.all(
      result.taskIds.map((taskId) => workItems.read(taskId, authority)),
    );
    assert.deepEqual(tasks.map((task) => task.planTask.taskId), [
      "plan-task:build",
      "plan-task:build-check",
      "plan-task:verify",
    ]);
    assert.equal(tasks[0].lifecycle, "IN_PROGRESS");
    assert.equal(tasks[1].lifecycle, "CLAIMED");
    assert.deepEqual(tasks[1].links, [{
      kind: "depends_on",
      sourceId: tasks[1].id,
      targetId: tasks[0].id,
      hard: true,
    }]);
  });

  await assertContractCase("PM-105: accepted Plan materialization rejects changed identity or scope", async () => {
    const { commands } = fixture();
    await assert.rejects(commands.persistAcceptedPlan({
      tenantId: "tenant-1",
      projectId: "project-other",
      sourceMessageId: "message-invalid-materialize",
      managerId: "agent-maya",
      reply: "invalid",
      planId: "plan-accepted-1",
      planVersion: acceptedPlanVersion,
      authority,
    }), /MANAGER_ACCEPTED_PLAN_INVALID/u);
  });

  await assertContractCase("PM-125/NFR-REL-001: accepted Plan validates every Task before any hierarchy write", async () => {
    for (const change of [
      plan => Object.assign(plan.content.tasks.at(-1), { action: "verifyPreview", artifactPolicy: "invalid-policy" }),
      plan => { plan.content.tasks[0].dependsOnTaskIds = [plan.content.tasks.at(-1).taskId];
        plan.content.tasks.at(-1).dependsOnTaskIds = [plan.content.tasks[0].taskId]; },
      plan => Object.assign(plan.content.tasks.at(-1), { kind: "review", reviewTask: { kind: "consolidatedReview",
        subjectWorkItemId: "missing-subject", subjectVersion: 1, authorizationRef: "human-message:review", fullArtifactRoute: "artifact:review" } }),
    ]) {
      const { commands, events } = fixture();
      const planVersion = structuredClone(acceptedPlanVersion);
      change(planVersion);
      await assert.rejects(commands.persistAcceptedPlan({ tenantId: authority.tenantId, projectId: authority.projectId,
        sourceMessageId: "invalid-plan", managerId: authority.actor.id, reply: "Record plan", planId: "plan-accepted-1", planVersion, authority }),
        /MANAGER_JIRA_PREVIEW_ARTIFACT_POLICY_INVALID|MANAGER_ACCEPTED_PLAN_TASK_DEPENDENCY_CYCLE|MANAGER_JIRA_REVIEW_SUBJECT_INVALID/);
      assert.equal(events.events.length, 0);
    }
  });

  await assertContractCase("ADR-267/270/PM-125/126: a manager plan files only its exact flat Tasks", async () => {
    const { commands, events, workItems } = fixture();
    const input = { tenantId: "tenant-1", projectId: "project-1", sourceMessageId: "message-flat", managerId: "agent-maya",
      decision, authority, attachments: new Map() };
    const result = await commands.persistPlan(input);
    const aggregateIds = new Set(events.events.filter(({ aggregate }) => aggregate.type === "workItem").map(({ aggregate }) => aggregate.id));
    assert.deepEqual([...aggregateIds].sort(), [...result.taskIds].sort(), "only the executable Tasks are filed");
    assert.match(result.requestId, /^manager-hierarchy-command:/u, "the command is the request that groups these Tasks");
    assert.equal(result.activations.length, 2);
    for (const id of result.taskIds) {
      const task = await workItems.read(id, authority);
      assert.equal(task.parentId, undefined);
      assert.equal(task.milestoneId, undefined);
      assert.match(task.planTask.planVersionId, /^plan:/u, "the Task still carries its exact Plan binding");
    }
    const replay = await commands.persistPlan(structuredClone(input));
    assert.deepEqual(replay.taskIds, result.taskIds, "replay resolves the same Task identities");
    assert.equal(replay.requestId, result.requestId);
  });

  await assertContractCase("ADR-134: a Manager-authored shared contract reaches every initial Task and activation", async () => {
    const { commands, workItems } = fixture();
    const deliberation = {
      sessionId: "design-review",
      topic: "Challenge the recovery boundary.",
      participantAgentIds: ["agent-eli", "agent-ava"],
      maxContributionsPerParticipant: 3,
      maxContributionBytes: 2048,
    };
    const result = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-shared-review",
      managerId: "agent-maya",
      decision: {
        ...decision,
        features: decision.features.map((feature) => ({ ...feature, deliberation })),
      },
      authority,
      attachments: new Map(),
    });
    assert.equal(result.activations.length, 2);
    for (const taskId of result.taskIds) {
      const task = await workItems.read(taskId, authority);
      assert.deepEqual(task.executionContract.deliberation, deliberation);
    }
    assert.deepEqual(
      result.activations.map(({ dispatch }) => dispatch.managerTask.deliberation),
      [deliberation, deliberation],
    );
  });

  await assertContractCase("PM-125/126, FR-GIT-004: new cycles retain exact existing Task prerequisites across replay and recovery", async () => {
    for (const pendingProducer of [false, true]) {
      const state = fixture();
      const base = { tenantId: authority.tenantId, projectId: authority.projectId,
        sourceMessageId: "integration-cycle", managerId: authority.actor.id, authority, attachments: new Map() };

      const close = async (id) => {
        const item = await state.workItems.read(id, authority);
        await state.workItems.projectLeadClose({ workItemId: id, expectedVersion: item.version,
          idempotencyKey: `close:${id}`, idempotencyFingerprint: `close:${id}`,
          downstreamAcknowledged: true, reasonRef: "manager:accepted-producer" }, {
          ...authority, permissions: [...authority.permissions, "workItem:projectLeadClose"],
        });
      };
      const producerIds = [];
      for (let index = 0; index < 3; index++) {
        const producer = await state.commands.persistPlan({ ...base, sourceMessageId: `producer:${index}`,
          decision: { ...decision, features: [decision.features[0]] } });
        producerIds.push(producer.taskIds[0]);
        if (!(pendingProducer && index === 0)) {
          for (const id of producer.taskIds) await close(id);
        }
      }
      const git = { repositoryId: "repository:integration", repositoryGeneration: 3,
        baseCommit: "a".repeat(40), operation: "integration", targetRef: "refs/heads/main",
        expectedTargetCommit: "a".repeat(40), sourceCandidates: producerIds.map((_, index) => ({
          candidateId: `candidate:${index}`, commitSha: String(index + 1).repeat(40),
        })) };
      const feature = { ...decision.features[0], clientRef: "integration", artifactPolicy: "workspaceChanges",
        git, taskDependencyWorkItemIds: producerIds };
      const input = { ...base, decision: { ...decision, features: [feature] } };
      const before = state.events.events.length;
      // Lose execution after the first hierarchy write, then replay the durable command.
      const recordStep = state.hierarchyJournal.recordStep.bind(state.hierarchyJournal);
      state.hierarchyJournal.recordStep = async () => { throw new Error("simulated-materialization-interruption"); };
      await assert.rejects(state.commands.persistPlan(input), /simulated-materialization-interruption/u);
      state.hierarchyJournal.recordStep = recordStep;
      const [result] = await state.commands.reconcilePendingPlans(base);
      const creates = state.events.events.slice(before).filter(({ payload }) => payload.action === "create"
        && payload.state?.projectId === authority.projectId).map(({ payload }) => payload.state);
      assert.deepEqual(creates.map(({ kind }) => kind), ["implementation"], "ADR-270: only the Task is filed");
      const task = await state.workItems.read(result.taskIds[0], authority);
      assert.deepEqual(task.links.map(({ targetId }) => targetId), producerIds);
      assert.deepEqual(task.executionContract.git, git);
      assert.equal(task.lifecycle, pendingProducer ? "CLAIMED" : "IN_PROGRESS");
      const boundary = state.events.events.length;
      assert.deepEqual((await state.commands.persistPlan(structuredClone(input))).taskIds, result.taskIds);
      assert.equal(state.events.events.length, boundary, "replay appends no duplicate work or dependencies");
      await assert.rejects(state.commands.persistPlan({ ...input, decision: { ...input.decision,
        features: [{ ...feature, taskDependencyWorkItemIds: producerIds.slice(1) }] } }),
      /MANAGER_HIERARCHY_COMMAND_IDEMPOTENCY_CONFLICT/u);
      assert.equal(state.events.events.length, boundary);
      let activation = result.activations[0];
      if (pendingProducer) {
        assert.equal(activation, undefined);
        await close(producerIds[0]);
        assert.equal((await state.workItems.read(task.id, authority)).lifecycle, "CLAIMED");
        const start = { ...base, state: task, action: { clientRef: "start", action: "start",
          workItemId: task.id, expectedVersion: task.version, agentId: feature.agentId, taskAction: feature.action,
          artifactPolicy: feature.artifactPolicy, git, kind: feature.kind, acceptanceCriteria: feature.acceptanceCriteria,
          evidenceRequirements: feature.evidenceRequirements, stopCondition: feature.stopCondition,
          dependencyWorkItemIds: producerIds, reason: "All exact prerequisites have closed." } };
        await assert.rejects(state.commands.startAssignedFeature({ ...start, action: {
          ...start.action, dependencyWorkItemIds: producerIds.slice(1),
        } }), /MANAGER_JIRA_START_NOT_DISPATCHABLE/u);
        activation = (await state.commands.startAssignedFeature(start)).activation;
      }
      assert.deepEqual(activation.taskContext.dependencyWorkItemIds, producerIds);
      assert.deepEqual(activation.dispatch.managerTask.git, git);
      await state.commands.activate(activation);
      assert.equal(state.assignments.length, 1);
      assert.deepEqual(state.executions[0].taskContext.dependencyWorkItemIds, producerIds);
      assert.deepEqual(state.executions[0].managerTask.git, git);

      const foreignAuthority = { ...authority, projectId: "project:foreign" };
      const foreign = await state.commands.persistPlan({ ...base, projectId: foreignAuthority.projectId,
        authority: foreignAuthority, decision: { ...decision, features: [decision.features[0]] } });
      const invalidBase = { ...base, sourceMessageId: "invalid-cycle" };
      const futureFeatureId = `feature:${uuidv5(JSON.stringify(["orchestra", "feature", base.tenantId,
        base.projectId, invalidBase.sourceMessageId, feature.clientRef]), uuidv5.URL)}`;
      const futurePlanTaskId = `plan-task:${uuidv5(JSON.stringify(["orchestra", "plan-task", base.tenantId,
        base.projectId, invalidBase.sourceMessageId, feature.clientRef]), uuidv5.URL)}`;
      const futureTaskId = `task:${uuidv5(JSON.stringify(["orchestra", "manager-corrective-task", base.tenantId,
        base.projectId, futureFeatureId, invalidBase.sourceMessageId, futurePlanTaskId]), uuidv5.URL)}`;
      for (const ids of [["task:missing"], [foreign.taskIds[0]], ["feature:retired"],
        [futureTaskId], [producerIds[0], producerIds[0]], "task:bad", [null], [""], ["task:bad id"],
        ["x".repeat(513)], Array.from({ length: 33 }, (_, index) => `task:${index}`)]) {
        const invalidBoundary = state.events.events.length;
        await assert.rejects(state.commands.persistPlan({ ...invalidBase, decision: { ...decision,
          features: [{ ...feature, taskDependencyWorkItemIds: ids }] } }),
        ids?.[0] === foreign.taskIds[0] ? /Work Item not found/u : /MANAGER_JIRA_DEPENDENCY_INVALID/u);
        assert.equal(state.events.events.length, invalidBoundary, "invalid references write neither journal nor Tasks");
      }
      const invalidBoundary = state.events.events.length;
      await assert.rejects(state.commands.persistPlan({ ...invalidBase, decision: { ...decision,
        features: [{ ...feature, dependsOn: ["local"], taskDependencyWorkItemIds:
          Array.from({ length: 32 }, (_, index) => `task:${index}`) }] } }), /MANAGER_JIRA_DEPENDENCY_INVALID/u);
      assert.equal(state.events.events.length, invalidBoundary);
    }
  });

  await assertContractCase("PM-124/NFR-REL-001: manager hierarchy UUIDs are stable and project scoped", async () => {
    const { commands } = fixture();
    const first = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "shared-source-message",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    const replay = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "shared-source-message",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    const secondProjectAuthority = { ...authority, projectId: "project-2" };
    const otherProject = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-2",
      sourceMessageId: "shared-source-message",
      managerId: "agent-maya",
      decision,
      authority: secondProjectAuthority,
      attachments: new Map(),
    });

    assert.equal(replay.requestId, first.requestId);
    assert.deepEqual(replay.taskIds, first.taskIds);
    assert.notEqual(otherProject.journeyId, first.journeyId);
    assert.notEqual(otherProject.requestId, first.requestId);
    assert.equal(
      new Set([...first.taskIds, ...otherProject.taskIds]).size,
      first.taskIds.length + otherProject.taskIds.length,
    );
  });

  await assertContractCase("PM-124/125/126: dependent Tasks wait for the Project Lead's explicit start command", async () => {
    const { assignments, commands, executions, workItems } = fixture();
    const dependentDecision = {
      ...decision,
      features: [
        decision.features[0],
        {
          clientRef: "publish",
          action: "publishPreview",
          kind: "release",
          title: "Publish Preview",
          description: "Publish the accepted game output.",
          agentId: "agent-eli",
          acceptanceCriteria: ["Preview is READY."],
          requirementRefs: ["experience"],
          evidenceRequirements: ["Record the READY Preview receipt."],
          stopCondition: "Submit only after Preview reports READY.",
          dependsOn: ["game"],
        },
      ],
    };
    const result = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-dependent-plan",
      managerId: "agent-maya",
      decision: dependentDecision,
      authority,
      attachments: new Map(),
    });

    assert.equal(result.activations.length, 1);
    const producerTask = await workItems.read(result.taskIds[0], authority);
    const publicationTask = await workItems.read(result.taskIds[1], authority);
    assert.equal(producerTask.lifecycle, "IN_PROGRESS");
    assert.equal(publicationTask.lifecycle, "CLAIMED");
    assert.deepEqual(publicationTask.links, [{
      kind: "depends_on",
      sourceId: publicationTask.id,
      targetId: producerTask.id,
      hard: true,
    }]);

    const startAction = {
      clientRef: "start-publication",
      action: "start",
      workItemId: publicationTask.id,
      expectedVersion: publicationTask.version,
      agentId: "agent-eli",
      taskAction: "publishPreview",
      kind: "release",
      acceptanceCriteria: ["Preview is READY."],
      evidenceRequirements: ["Record the READY Preview receipt."],
      stopCondition: "Submit only after Preview reports READY.",
      dependencyWorkItemIds: [producerTask.id],
      reason: "The accepted producer Task is closed.",
    };
    await assert.rejects(
      commands.startAssignedFeature({
        tenantId: "tenant-1",
        projectId: "project-1",
        sourceMessageId: "message-start-too-soon",
        managerId: "agent-maya",
        state: publicationTask,
        action: startAction,
        authority,
      }),
      /MANAGER_JIRA_START_DEPENDENCY_OPEN/u,
    );

    await workItems.projectLeadClose(
      {
        workItemId: producerTask.id,
        expectedVersion: producerTask.version,
        idempotencyKey: "close-producer",
        idempotencyFingerprint: "close-producer",
        downstreamAcknowledged: true,
        reasonRef: "manager:accepted-producer",
      },
      {
        ...authority,
        permissions: [...authority.permissions, "workItem:projectLeadClose"],
      },
    );
    const started = await commands.startAssignedFeature({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-start-publication",
      managerId: "agent-maya",
      state: publicationTask,
      action: startAction,
      authority,
    });
    assert.equal(started.state.lifecycle, "IN_PROGRESS");
    assert.deepEqual(started.state.executionContract, {
      action: "publishPreview",
      acceptanceCriteria: startAction.acceptanceCriteria,
      evidenceRequirements: startAction.evidenceRequirements,
      stopCondition: startAction.stopCondition,
    });
    await commands.activate(started.activation);
    assert.deepEqual(
      assignments.map(({ targetAgentId }) => targetAgentId),
      ["agent-eli"],
    );
    assert.equal(executions.length, 1);
  });

  await assertContractCase("NFR-REL-003: exact hierarchy command is journaled before Jira and completes after every item", async () => {
    const { commands, events, hierarchyJournal } = fixture();
    const result = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-journal",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    const journalEvents = events.events.filter(
      ({ aggregate }) => aggregate.type === "manager_hierarchy_command",
    );
    assert.equal(journalEvents[0].aggregate.sequence, 1);
    assert.ok(
      events.events.indexOf(journalEvents[0]) <
        events.events.findIndex(({ aggregate }) => aggregate.type === "workItem"),
    );
    const state = await hierarchyJournal.load(
      "tenant-1",
      journalEvents[0].aggregate.id,
    );
    assert.equal(state.status, "completed");
    assert.equal(state.commandId, result.requestId);
    assert.deepEqual(
      new Set(state.completedStepIds),
      new Set(result.taskIds.map((id) => `work-item:${id}`)),
    );
  });

  await assertContractCase("P8-101/PM-124: handover launches only an in-progress executable Task", async () => {
    const { commands, workItems } = fixture();
    const result = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-handover-state",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    const taskId = result.taskIds[0];
    const state = await workItems.read(taskId, authority);
    assert.ok(state);
    const request = {
      authority,
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-handover-state",
      managerId: "agent-maya",
      targetAgentId: "agent-eli",
      taskAction: "work",
      kind: "implementation",
      acceptanceCriteria: ["The board is playable."],
      evidenceRequirements: ["Demonstrate a playable board."],
      stopCondition: "Submit after the playable board is demonstrated.",
    };
    assert.equal(
      await commands.activationForHandover({
        ...request,
        state: { ...state, lifecycle: "CLAIMED" },
      }),
      undefined,
    );
    assert.equal(
      await commands.activationForHandover({
        ...request,
        state: { ...state, lifecycle: "VERIFYING" },
      }),
      undefined,
    );
    assert.equal(
      (await commands.activationForHandover({ ...request, state }))
        ?.dispatch.targetAgentId,
      "agent-eli",
    );
  });

  await assertContractCase("PM-124/NFR-REL-001: hierarchy recovery traverses an exact full project-feed page", async () => {
    const accepted = {
      commandId: "command-across-page",
      projectId: "project-1",
      sourceMessageId: "message-across-page",
      commandFingerprint: "fingerprint-across-page",
      command: {},
      status: "accepted",
      completedStepIds: [],
      version: 1,
      acceptedAt: "2026-08-05T00:00:00.000Z",
    };
    const completed = {
      ...accepted,
      status: "completed",
      version: 2,
      completedAt: "2026-08-05T00:00:01.000Z",
    };
    const pending = {
      ...accepted,
      commandId: "command-second-page",
      sourceMessageId: "message-second-page",
      commandFingerprint: "fingerprint-second-page",
      acceptedAt: "2026-08-05T00:00:02.000Z",
    };

    const eventFor = (state) => ({
      aggregate: {
        type: "manager_hierarchy_command",
        id: state.commandId,
      },
      payload: {
        type: "orchestra.manager-hierarchy-command.changed.v1",
        snapshot: state,
      },
    });
    const firstPage = [
      eventFor(accepted),
      ...Array.from({ length: 9_999 }, (_, index) => ({
        aggregate: { type: "unrelated", id: `unrelated-${index}` },
        payload: {},
      })),
    ];
    const reads = [];
    const journal = new ManagerHierarchyCommandJournalService({
      events: {

        /** Page through unrelated events before returning hierarchy commands. */
        async readProjectFeed(request) {
          reads.push(request.after);
          if (request.after === undefined) {
            return { events: firstPage, nextAfter: "10000" };
          }
          assert.equal(request.after, "10000");
          return {
            events: [eventFor(completed), eventFor(pending)],
            nextAfter: "10002",
          };
        },
      },
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      eventIds: new SequentialIds(),
      digest: (value) => value,
    });

    const states = await journal.projectCommands({
      tenantId: "tenant-1",
      projectId: "project-1",
    });

    assert.deepEqual(reads, [undefined, "10000"]);
    assert.deepEqual(
      states.map(({ commandId, status }) => ({ commandId, status })),
      [
        { commandId: "command-across-page", status: "completed" },
        { commandId: "command-second-page", status: "accepted" },
      ],
    );
  });

  await assertContractCase("PM-124/NFR-REL-001: hierarchy recovery rejects a non-progressing full-page cursor", async () => {
    const fullPage = Array.from({ length: 10_000 }, (_, index) => ({
      aggregate: { type: "unrelated", id: `unrelated-${index}` },
      payload: {},
    }));
    let reads = 0;
    const journal = new ManagerHierarchyCommandJournalService({
      events: {

        /** Return a full non-progressing page to test cursor rejection. */
        async readProjectFeed() {
          reads += 1;
          return {
            events: fullPage,
            nextAfter: "10000",
          };
        },
      },
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      eventIds: new SequentialIds(),
      digest: (value) => value,
    });

    await assert.rejects(
      journal.projectCommands({
        tenantId: "tenant-1",
        projectId: "project-1",
      }),
      /MANAGER_HIERARCHY_COMMAND_PROJECT_FEED_CURSOR_INVALID/u,
    );
    assert.equal(reads, 2);
  });

  await assertContractCase("NFR-REL-003: recovery replays the stored command without another manager decision", async () => {
    const { commands, hierarchyJournal } = fixture();
    const commandId = `manager-hierarchy-command:${createHash("sha256")
      .update(JSON.stringify(["project-1", "message-recover"]), "utf8")
      .digest("hex")
      .slice(0, 24)}`;
    await hierarchyJournal.accept(
      {
        commandId,
        sourceMessageId: "message-recover",
        commandFingerprint: createHash("sha256")
          .update(
            JSON.stringify([
              "manager-hierarchy-command-v1",
              {
                tenantId: "tenant-1",
                projectId: "project-1",
                sourceMessageId: "message-recover",
                managerId: "agent-maya",
                decision,
                attachments: [],
              },
            ]),
            "utf8",
          )
          .digest("hex"),
        command: {
          tenantId: "tenant-1",
          projectId: "project-1",
          sourceMessageId: "message-recover",
          managerId: "agent-maya",
          decision,
          attachments: [],
        },
      },
      {
        tenantId: "tenant-1",
        projectId: "project-1",
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
      },
    );
    const operatorId = "human-command:operator-retry-pending";
    const operatorCommand = { commandKind: "humanOperatorRetry", workItemId: "retained-task", expectedVersion: 7 };
    await hierarchyJournal.accept({ commandId: operatorId, sourceMessageId: operatorId,
      commandFingerprint: createHash("sha256").update(JSON.stringify(operatorCommand)).digest("hex"), command: operatorCommand },
    { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "user", id: "human-1" },
      correlationId: authority.correlationId, classification: authority.classification });
    const operatorBefore = await hierarchyJournal.load("tenant-1", operatorId);
    const recovered = await commands.reconcilePendingPlans({
      tenantId: "tenant-1",
      projectId: "project-1",
      authority,
    });
    assert.equal(recovered.length, 1);
    assert.deepEqual(await hierarchyJournal.load("tenant-1", operatorId), operatorBefore,
      "P10OPERATOREXECRECOVERY-01: generic plan startup leaves the exact human operator command pending without failure or effects");
    const scope = { tenantId: "tenant-1", projectId: "project-1" };
    const plans = await commands.projectPlans(scope), groups = await commands.automatedWorkGroups(scope);
    await hierarchyJournal.complete(operatorId, authority, { status: "operatorRejected" });
    assert.deepEqual(await commands.projectPlans(scope), plans);
    assert.deepEqual(await commands.automatedWorkGroups(scope), groups,
      "completed operator journals must not become authored plans or block ordinary gen3 activation");
    assert.equal(recovered[0].sourceMessageId, "message-recover");
    assert.equal(recovered[0].reply, decision.reply);
    assert.equal(
      (await hierarchyJournal.pending({
        tenantId: "tenant-1",
        projectId: "project-1",
      })).length,
      0,
    );
  });

  await assertContractCase("PM-105/NFR-REL-003: recovery resumes an accepted Plan materialization journal", async () => {
    const { commands, hierarchyJournal, workItems } = fixture();
    const commandId = "manager-hierarchy-command:accepted-plan-recovery";
    const command = {
      commandKind: "acceptedPlanMaterialization",
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-accepted-plan-recovery",
      managerId: "agent-maya",
      reply: "The accepted Plan is now recorded in Jira.",
      planId: "plan-accepted-1",
      planVersion: acceptedPlanVersion,
    };
    await hierarchyJournal.accept({
      commandId,
      sourceMessageId: command.sourceMessageId,
      commandFingerprint: createHash("sha256")
        .update(JSON.stringify(command), "utf8")
        .digest("hex"),
      command,
    }, {
      tenantId: "tenant-1",
      projectId: "project-1",
      actor: authority.actor,
      correlationId: authority.correlationId,
      classification: authority.classification,
    });

    const recovered = await commands.reconcilePendingPlans({
      tenantId: "tenant-1",
      projectId: "project-1",
      authority,
    });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].requestId, commandId);
    assert.equal(recovered[0].taskIds.length, 2);
    assert.equal((await workItems.read(recovered[0].taskIds[0], authority)).lifecycle, "IN_PROGRESS");
    assert.equal(await workItems.read("feature:build", authority), undefined, "ADR-270: no Feature record");
    assert.equal((await hierarchyJournal.pending({
      tenantId: "tenant-1",
      projectId: "project-1",
    })).length, 0);
  });

  await assertContractCase("P10-04/PM-120/122: the manager creates only an authorized separate live review Task", async () => {
    const { commands, workItems } = fixture();
    const plan = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-review-plan",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    const subject = await workItems.read(plan.taskIds[0], authority);
    const subjectOwnerId = subject.assignments.findLast(({ active }) => active).owner.id;
    const action = {
      clientRef: "authorized-review",
      action: "createTask",
      agentId: "agent-noah",
      taskAction: "work",
      artifactPolicy: "evidenceOnly",
      title: "Consolidate the authorized review",
      description: "Review the exact current implementation submission.",
      kind: "review",
      priority: "P1",
      acceptanceCriteria: ["Every material finding is submitted once."],
      evidenceRequirements: ["Submit the typed findings and full artifact route."],
      stopCondition: "Submit one consolidated review report.",
      reviewTask: {
        kind: "consolidatedReview",
        subjectWorkItemId: subject.id,
        subjectVersion: subject.version,
        authorizationRef: "requirement-set:accepted-v1",
        fullArtifactRoute: "artifact:review:full",
      },
      reason: "The accepted Requirement Set requires independent review.",
    };

    const created = await fileTask(commands, workItems, {
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-authorized-review",
      managerId: "agent-maya",
      action,
      authority,
      attachments: new Map(),
    });

    assert.equal(created.state.lifecycle, "IN_PROGRESS");
    assert.deepEqual(created.state.executionContract?.reviewTask, action.reviewTask);
    assert.deepEqual(
      created.activation.taskContext.managerTask.reviewTask,
      action.reviewTask,
      "the exact Manager-authored role reaches the consultant Task packet",
    );
    await assert.rejects(
      fileTask(commands, workItems, {
        tenantId: "tenant-1",
        projectId: "project-1",
        sourceMessageId: "message-self-review",
        managerId: "agent-maya",
        action: {
          ...action,
          clientRef: "self-review",
          agentId: subjectOwnerId,
        },
        authority,
        attachments: new Map(),
      }),
      /MANAGER_JIRA_REVIEW_SUBJECT_INVALID/u,
      "the implementation owner cannot be selected as its independent reviewer",
    );
  });

  await assertContractCase("P10CTX-10/REQ-111/PM-125: review dispatch copies only the exact subject submission and rechecks its current version", async () => {
    const observations = [];
    const { commands, workItems, events, assignments, subject, action, input, close } = await reviewSequencingFixture({
      async record(event) { observations.push(event); },
    });
    const artifactRefs = [`artifact:project-output-revision:${"a".repeat(32)}`, "artifact:subject-self-check"];

    const submitted = (await workItems.submitCandidate({ workItemId: subject.id, expectedVersion: subject.version,
      idempotencyKey: "subject:submission", idempotencyFingerprint: "subject:submission",
      submission: { id: "submission:subject", summaryRef: "summary:subject", artifactRefs, checkRefs: ["check:subject"], evidenceRefs: [], risks: [] },
    }, { ...authority, actor: subject.assignments.findLast(({ active }) => active).owner })).requestedState;
    const current = await close(submitted);
    const created = await fileTask(commands, workItems, { ...input,
      action: { ...action, reviewTask: { ...action.reviewTask, subjectVersion: current.version } } });
    const before = events.events.length;
    await commands.activate(created.activation);
    assert.deepEqual(assignments[0].reviewSubject, { workItemId: subject.id, version: current.version, artifactRefs });
    assert.equal(assignments[0].assignmentGeneration, created.activation.taskContext.assignmentGeneration);
    assert.equal(events.events.length, before, "canonical artifact resolution is read-only");
    await assert.rejects(commands.activate({ ...created.activation,
      dispatch: { ...created.activation.dispatch, managerTask: { ...created.activation.dispatch.managerTask,
        reviewTask: { ...action.reviewTask, subjectVersion: current.version - 1 } } } }), /MANAGER_JIRA_REVIEW_SUBJECT_INVALID/u);
    await assert.rejects(commands.activate({ ...created.activation,
      dispatch: { ...created.activation.dispatch, targetAgentId: subject.assignments.findLast(({ active }) => active).owner.id } }),
    /MANAGER_JIRA_REVIEW_SUBJECT_INVALID/u);
    await assert.rejects(commands.activate({ ...created.activation, authority: { ...authority, tenantId: "other-tenant" } }),
      /MANAGER_JIRA_REVIEW_SUBJECT_INVALID/u);
    await assert.rejects(commands.activate({ ...created.activation, authority: { ...authority, projectId: "other-project" } }),
      /Work Item not found/u);
    assert.equal(assignments.length, 1, "stale or non-independent review never reaches workspace allocation");
    const review = observations.filter(event => event.stage === "workspacePreparation:reviewSubject");
    assert.equal(review.filter(event => event.outcome === "succeeded").length, 1);
    assert.ok(review.some(event => event.outcome === "failed"));
    assert.ok(review.every(event => event.workItemId === created.activation.dispatch.workItemId && !event.attemptId));
    assert.equal(events.events.length, before);
  });

  for (const referenceField of ["artifactRefs", "checkRefs", "evidenceRefs"]) {
    await assertContractCase(`P10CTX-10/REQ-112: review supportingCoordinates require exact top-level membership in ${referenceField}`, async () => {
      const { commands, workItems, events, input, action } = await reviewSequencingFixture();
      const created = await fileTask(commands, workItems, input);
      const findings = [];
      const service = new ConsultantTaskService({ workItems, projectJira: async () => ({ items: [], reviewFindings: findings, truncated: false, asOfPosition: "1" }),
        digest: (value) => createHash("sha256").update(value).digest("hex"), uuid: (value) => uuidv5(value, uuidv5.URL) });
      const packet = { task: created.activation.taskContext, resolved: {}, agentId: action.agentId, attemptId: "attempt:review", executorId: "executor:review" };
      const update = { kind: "submission", idempotencyKey: "review:submission", summary: "@manager Exact independent report.",
        artifactRefs: [action.reviewTask.fullArtifactRoute], checkRefs: [], evidenceRefs: [],
        reviewReport: { kind: "consolidatedReview", findings: [{ findingId: "finding:provenance", severity: "P1",
          affectedObjectRefs: [action.reviewTask.subjectWorkItemId], affectedInvariantRefs: ["REQ-111"],
          requestedDisposition: "Resolve the evidenced provenance issue.", supportingCoordinates: ["corpus-search:exact-evidence"] }] } };
      const before = events.events.length;
      await assert.rejects(service.submit(packet, update), /CONSULTANT_TASK_REVIEW_SUPPORTING_REFERENCE_MISSING/u);
      assert.equal(events.events.length, before, "rejected report changes no ledger, evidence, findings or lifecycle");
      assert.deepEqual((await workItems.read(created.state.id, authority)).submissions, []);
      const repaired = { ...update, [referenceField]: [...update[referenceField], "corpus-search:exact-evidence"] };
      findings.push({ findingId: "finding:provenance" });
      await assert.rejects(service.submit(packet, repaired), /CONSULTANT_TASK_REVIEW_FINDING_INVALID/u);
      assert.equal(events.events.length, before, "duplicate finding IDs remain a distinct rejection");
      findings.pop();
      const accepted = await service.submit(packet, repaired);
      assert.equal(accepted.lifecycle, "VERIFYING");
      assert.deepEqual(accepted.submissions[0].reviewReport, repaired.reviewReport);
      const after = events.events.length;
      await service.submit(packet, repaired);
      assert.equal(events.events.length, after, "valid retries remain idempotent, not duplicate findings");
    });
  }

  await assertContractCase("P10CTX-08/PM-124/125/REQ-111: review waits for the committed closure version of its hard prerequisite", async () => {
    const { commands, workItems, events, executions, assignments, subject, action, input, close } = await reviewSequencingFixture();
    const pendingAction = { ...action, dependencyWorkItemIds: [subject.id] };
    const before = events.events.length;
    await assert.rejects(fileTask(commands, workItems, { ...input, action: pendingAction }),
      /MANAGER_JIRA_REVIEW_DEPENDENCY_OPEN/u);
    assert.equal(events.events.length, before, "reject before creating, assigning or linking an impossible review");
    assert.deepEqual(assignments, []);
    assert.deepEqual(executions, []);

    const closed = await close(subject);
    assert.equal(closed.lifecycle, "CLOSED");
    assert.ok(closed.version > subject.version);
    const afterClose = events.events.length;
    await assert.rejects(fileTask(commands, workItems, { ...input, action: pendingAction }),
      /MANAGER_JIRA_REVIEW_SUBJECT_INVALID/u, "the old version is never silently repaired");
    assert.equal(events.events.length, afterClose);
    const currentAction = { ...pendingAction, reviewTask: { ...action.reviewTask, subjectVersion: closed.version } };
    const created = await fileTask(commands, workItems, { ...input, action: currentAction });
    assert.equal(created.state.lifecycle, "IN_PROGRESS");
    assert.deepEqual(created.state.executionContract.reviewTask, currentAction.reviewTask);
    assert.deepEqual(created.activation.taskContext.managerTask.reviewTask, currentAction.reviewTask);
    await commands.activate(created.activation);
    assert.deepEqual(assignments.map(({ targetAgentId }) => targetAgentId), [action.agentId]);
    assert.equal(executions.length, 1, "the Lead-authored, current-version review executes through the normal path");
  });

  await assertContractCase("P10CTX-08/REQ-111/PM-125: explicit start rejects a review binding invalidated while another prerequisite was open", async () => {
    const { commands, workItems, events, assignments, executions, plan, subject, action, input, close } = await reviewSequencingFixture();
    const other = await workItems.read(plan.taskIds[1], authority);
    const waiting = await fileTask(commands, workItems, { ...input, action: { ...action, dependencyWorkItemIds: [other.id] } });
    assert.equal(waiting.state.lifecycle, "CLAIMED");
    assert.equal(waiting.activation, undefined);
    await close(subject);
    await close(other);
    const before = events.events.length;
    await assert.rejects(commands.startAssignedFeature({ tenantId: authority.tenantId, projectId: authority.projectId,
      sourceMessageId: "message:start-stale-review", managerId: "agent-maya", state: waiting.state, authority,
      action: { clientRef: "start-stale-review", action: "start", workItemId: waiting.state.id, expectedVersion: waiting.state.version,
        agentId: action.agentId, taskAction: action.taskAction, artifactPolicy: action.artifactPolicy, kind: action.kind,
        acceptanceCriteria: action.acceptanceCriteria, evidenceRequirements: action.evidenceRequirements,
        stopCondition: action.stopCondition, dependencyWorkItemIds: [other.id], reason: "The prerequisite is closed." },
    }), /MANAGER_JIRA_REVIEW_SUBJECT_INVALID/u);
    assert.equal(events.events.length, before, "stale review validation happens before activation mutates the Task");
    assert.deepEqual((await workItems.read(waiting.state.id, authority)).executionContract.reviewTask, action.reviewTask);
    assert.equal((await workItems.read(waiting.state.id, authority)).lifecycle, "CLAIMED");
    assert.deepEqual(assignments, []);
    assert.deepEqual(executions, []);
  });

  await assertContractCase("PM-123/124: manager self-execution uses an ordinary explicit Task assignment", async () => {
    const { assignments, commands, executions, workItems } = fixture();
    const plan = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-self-plan",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    const created = await fileTask(commands, workItems, {
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-self-assignment",
      managerId: "agent-maya",
      action: {
        clientRef: "manager-owned-task",
        action: "createTask",
        agentId: "agent-maya",
        taskAction: "work",
        title: "Finish the blocked integration",
        description: "Complete the bounded remaining integration under Manager ownership.",
        kind: "implementation",
        priority: "P1",
        artifactPolicy: "workspaceChanges",
        acceptanceCriteria: ["The blocked integration is complete."],
        evidenceRequirements: ["Record evidence that the integration is complete."],
        stopCondition: "Submit after the integration is complete.",
        reason: "The Manager selected continuity of ownership for this bounded outcome.",
      },
      authority,
      attachments: new Map(),
    });
    assert.equal(
      created.state.assignments.findLast(({ active }) => active).owner.id,
      "agent-maya",
    );
    assert.match(created.state.id, /^task:/u);
    assert.equal(created.state.parentId, undefined);
    assert.equal(assignments.length, 0);
    assert.equal(executions.length, 0);

    await commands.activate(created.activation);
    assert.deepEqual(assignments.map(({ targetAgentId }) => targetAgentId), [
      "agent-maya",
    ]);
    assert.equal(executions[0].assignment.agentId, "agent-maya");
    assert.equal(executions[0].assignment.fence, 1);
    assert.equal(
      executions[0].assignment.attemptId,
      `attempt:${created.state.id}`,
    );
    assert.notEqual(
      executions[0].assignment.attemptId,
      "attempt:manager-turn:message-self-assignment",
    );
    assert.equal(
      executions[0].taskContext.constraints.includes(
        "authority:manager-authored-jira-command",
      ),
      true,
    );
  });

  await assertContractCase("PM-125: an executor cannot replace the manager-selected owner", async () => {
    const { commands } = fixture({

      /** Return a forged owner to verify the service rejects executor substitution. */
      async assign(input) {
        return {
          lineageId: "lineage:wrong",
          agentId: "agent-wrong",
          attemptId: "attempt:wrong",
          executorId: "executor:test",
          fence: 1,
          managerTask: input.managerTask,
        };
      },

      /** Guard against execution after the forged assignment is rejected. */
      async execute() {
        throw new Error("EXECUTE_MUST_NOT_RUN");
      },
    });
    const result = await commands.persistPlan({
      tenantId: "tenant-1",
      projectId: "project-1",
      sourceMessageId: "message-owner",
      managerId: "agent-maya",
      decision,
      authority,
      attachments: new Map(),
    });
    await assert.rejects(
      commands.activate(result.activations[0]),
      /MANAGER_JIRA_ASSIGNMENT_CHANGED/u,
    );
  });
}
