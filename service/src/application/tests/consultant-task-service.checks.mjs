// Verifies consultant-owned child Tasks, binding continuity, and durable submissions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import {
  ConsultantTaskService,
  WorkItemService,
} from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { bindTaskWorkReport, completeOwnerTaskSubmission, parseTaskWorkReportInput } from "../../../dist/domain/index.js";
import { withTaskWorkReport } from "../../../dist/application/task-reporting.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run child-Task scope, idempotency, reporting, and stale-binding contracts. */
export async function verifyContract() {
  /** Supplies deterministic event IDs to the Work Item service. */
  class SequentialIds {
    #next = 1;

    /** Return the next event identifier. */
    nextId() {
      return `event-${this.#next++}`;
    }
  }

  /** Build consultant and Work Item services while recording append preconditions. */
  function fixture(projectItems = [], reviewRequired = undefined, mergeResult = undefined, prepareResult = undefined, bindingDrift = undefined) {
    const eventStore = new FakeEventStore();
    const appendRequests = [];
    const events = new Proxy(eventStore, {

      /** Intercept append calls and bind every other event-store method normally. */
      get(target, property) {
        if (property === "append") {
          return async (request) => {
            appendRequests.push(structuredClone(request));
            return target.append(request);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const workItems = new WorkItemService({
      events,
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      eventIds: new SequentialIds(),
      relationshipAuthorizer: {

        /** Authorize project-local dependency relationships. */
        async authorize(input) {
          return {
            status: "authorized",
            targetTenantId: input.tenantId,
            targetProjectId: input.projectId,
            activeHardEdges: [],
          };
        },
      },
    });
    return {
      appendRequests,
      workItems,
      events,
      consultantTasks: new ConsultantTaskService({
        workItems,

        /** Return the caller-supplied project view used for active-child checks. */
        async projectJira() {
          return { asOfPosition: "5", truncated: false, items: projectItems };
        },

        /** Hash stable Task identity and report inputs. */
        digest(value) {
          return createHash("sha256").update(value, "utf8").digest("hex");
        },
        uuid: (scope) => uuidv5(scope, uuidv5.URL),
        ...(reviewRequired === undefined ? {} : { reviewRequired }),
        ...(mergeResult === undefined ? {} : { mergeResult }),
        ...(prepareResult === undefined ? {} : { prepareResult }),
        ...(bindingDrift === undefined ? {} : { bindingDrift }),
      }),
    };
  }

  /** Build exact Manager assignment authority for one project. */
  function managerAuthorityFor(projectId) {
    return {
      tenantId: "tenant:local",
      workspaceId: `workspace:${projectId}`,
      projectId,
      classification: ["internal"],
      aclSnapshotId: "acl:1",
      retentionPolicyId: "retention:1",
      actor: { kind: "agent", id: "agent:maya" },
      correlationId: `journey:${projectId}`,
      permissions: ["workItem:write", "workItem:assign"],
    };
  }

  const managerAuthority = managerAuthorityFor("project-1");

  /** Create, ready, assign, and start a Feature for the selected consultant. */
  async function assignedFeature(
    workItems,
    agentId = "agent:eli",
    {
      projectId = "project-1",
      featureId = "feature:1",
      iterationId = "iteration:1",
    } = {},
  ) {
    const commandAuthority = managerAuthorityFor(projectId);

    let state = (await workItems.create({
      expectedVersion: 0,
      idempotencyKey: `${featureId}:create`,
      idempotencyFingerprint: `${featureId}:create:v1`,
      input: {
        id: featureId,
        key: `FEATURE-${featureId.split(":").at(-1).toUpperCase()}`,
        milestoneId: iterationId,
        parentId: iterationId,
        titleRef: "title:Build the application",
        descriptionRef: "description:Deliver the assigned feature.",
        kind: "feature",
        priority: "P1",
        readyPolicyVersionId: "ready:feature:v1",
        donePolicyVersionId: "done:feature:v1",
        originRef: "manager:journey:1",
        executionContract: {
          action: "work",
          acceptanceCriteria: ["The assigned feature is complete."],
          evidenceRequirements: ["Return the feature acceptance result."],
          stopCondition: "Submit after the bounded acceptance checks settle.",
        },
        planTask: {
          planVersionId: "plan:1",
          planVersionOrdinal: 1,
          planVersionHash: "sha256:plan:1",
          taskKey: `FEATURE-${featureId.split(":").at(-1).toUpperCase()}`,
          taskId: featureId,
          taskHash: `sha256:${featureId}`,
          templateVersion: "manager-jira-v1",
          requirementSetId: "requirements:1",
          requirementSetVersionId: "requirements:1:v1",
          requirementSetOrdinal: 1,
          requirementSetContentHash: "sha256:requirements:1:v1",
          requirementKeys: ["REQ-1"],
          acceptanceCriterionKeys: ["AC-1"],
        },
      },
    }, commandAuthority)).requestedState;
    state = (await workItems.ready({
      workItemId: state.id,
      expectedVersion: state.version,
      idempotencyKey: `${featureId}:ready`,
      idempotencyFingerprint: `${featureId}:ready:v1`,
    }, commandAuthority)).requestedState;
    state = (await workItems.assign({
      workItemId: state.id,
      expectedVersion: state.version,
      idempotencyKey: `${featureId}:assign`,
      idempotencyFingerprint: `${featureId}:assign:v1`,
      targetOwner: { kind: "agent", id: agentId },
      responsibilityAssignmentId: `responsibility:${featureId}:${agentId}`,
    }, commandAuthority)).requestedState;
    return (await workItems.start({
      workItemId: state.id,
      expectedVersion: state.version,
      idempotencyKey: `${featureId}:start`,
      idempotencyFingerprint: `${featureId}:start:v1`,
      assignmentGeneration: state.assignmentGeneration,
    }, commandAuthority)).requestedState;
  }

  /** Build the consultant session packet bound to an assigned Feature. */
  function packet(
    agentId = "agent:eli",
    { projectId = "project-1", featureId = "feature:1" } = {},
  ) {
    return {
      task: {
        workItemId: featureId,
        workItemKey: `FEATURE-${featureId.split(":").at(-1).toUpperCase()}`,
        lifecycle: "IN_PROGRESS",
        workItemVersion: 4,
        outcomeRef: "description:Deliver the assigned feature.",
        scope: {
          tenantId: "tenant:local",
          projectId,
          journeyId: `journey:${projectId}`,
          planVersionId: "plan:1",
          taskId: featureId,
        workKind: "implementation",
        },
        requirementRefs: [],
        acceptanceCriteriaRefs: [],
        dependencyWorkItemIds: [],
        decisionAndSourceRefs: ["ADR-078"],
        expectedArtifactKinds: ["result"],
        requiredCheckKeys: [],
        constraints: ["authority:work-item-ledger"],
        escalationRef: "projectLead:journey:1",
      },
      resolved: {
        objective: "Deliver the feature.",
        requirements: [],
        acceptanceCriteria: [],
        decisionsAndSources: ["ADR-078"],
      },
      agentId,
      attemptId: `attempt:${agentId}:1`,
      executorId: "executor:codex-cli",
    };
  }

  /** Rebind a Feature packet to the exact committed child Task. */
  function packetForTask(featurePacket, task) {
    return {
      ...featurePacket,
      task: {
        ...featurePacket.task,
        workItemId: task.id,
        workItemKey: task.key,
        lifecycle: task.lifecycle,
        workItemVersion: task.version,
        outcomeRef: task.descriptionRef,
        scope: {
          ...featurePacket.task.scope,
          taskId: task.id,
        },
      },
    };
  }

  await assertContractCase("PM-125: consultant chooses and creates a self-owned Task under its assigned Feature", async () => {
    const { appendRequests, workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const input = {
      clientRef: "board-ui",
      title: "Build the board UI",
      description: "Implement the responsive board and keyboard controls.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The responsive board and keyboard controls work."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
      dependencyWorkItemIds: [],
    };
    const created = await consultantTasks.create(packet(), input);
    const replay = await consultantTasks.create(packet(), input);

    assert.equal(created.id, replay.id);
    assert.equal(created.lifecycle, "IN_PROGRESS");
    assert.equal(created.parentId, "feature:1");
    assert.deepEqual(created.executionContract, {
      action: "work",
      acceptanceCriteria: ["The responsive board and keyboard controls work."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
    });
    assert.notEqual(created.planTask.taskId, "feature:1");
    assert.equal(created.planTask.taskId, created.id);
    assert.equal(created.planTask.workKind, "implementation");
    assert.deepEqual(created.planTask.acceptanceCriterionKeys, [
      `${created.key}-AC-1`,
    ]);
    assert.equal(created.milestoneId, "iteration:1");
    assert.equal(created.assignments.at(-1).owner.id, "agent:eli");
    assert.equal(created.titleRef, "title:Build the board UI");
    const createRequest = appendRequests.find(({ idempotencyKey }) =>
      idempotencyKey.startsWith("consultant-task-create:")
    );
    assert.match(
      createRequest.idempotencyKey,
      /^consultant-task-create:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
  });

  await assertContractCase("PM-124/NFR-REL-001: Orchestra scopes stable Task-create UUIDs by project and Feature", async () => {
    const { appendRequests, workItems, consultantTasks } = fixture();
    const input = {
      clientRef: "feature-1-color-button-implementation-v1",
      title: "Build the color button",
      description: "Implement the same bounded requirement in each isolated scope.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The color button satisfies the bounded requirement."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
      dependencyWorkItemIds: [],
    };
    const scopes = [
      { projectId: "project-1", featureId: "feature:1" },
      { projectId: "project-2", featureId: "feature:2" },
      { projectId: "project-1", featureId: "feature:3" },
    ];
    for (const scope of scopes) await assignedFeature(workItems, "agent:eli", scope);

    const tasks = [];
    for (const scope of scopes) {
      tasks.push(await consultantTasks.create(packet("agent:eli", scope), input));
    }
    const operationKeys = appendRequests
      .map(({ idempotencyKey }) => idempotencyKey)
      .filter((key) => key.startsWith("consultant-task-create:"));

    assert.equal(new Set(tasks.map(({ id }) => id)).size, scopes.length);
    assert.equal(operationKeys.length, scopes.length);
    assert.equal(new Set(operationKeys).size, scopes.length);
  });

  await assertContractCase("PM-125: consultant Task capability rejects another agent and changed idempotent intent", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const input = {
      clientRef: "board-ui",
      title: "Build the board UI",
      description: "Implement the responsive board and keyboard controls.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The responsive board and keyboard controls work."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
      dependencyWorkItemIds: [],
    };
    await assert.rejects(
      consultantTasks.create(packet("agent:ava"), input),
      /CONSULTANT_FEATURE_SCOPE_FORBIDDEN/u,
    );
    await consultantTasks.create(packet(), input);
    await assert.rejects(
      consultantTasks.create(packet(), {
        ...input,
        title: "Silently changed task",
      }),
      /CONSULTANT_TASK_SCOPE_CONFLICT/u,
    );
  });

  await assertContractCase("P6-52/PM-125: consultant cannot start a competing active child Task", async () => {
    const { workItems, consultantTasks } = fixture([{
      id: "task:manager-owned",
      level: "task",
      parentId: "feature:1",
      state: "IN_PROGRESS",
      assignedTo: { kind: "agent", id: "agent:eli" },
    }]);
    await assignedFeature(workItems);

    await assert.rejects(
      consultantTasks.create(packet(), {
        clientRef: "duplicate-publication",
        title: "Publish the same Preview",
        description: "Duplicate the active publication Task.",
        kind: "implementation",
        priority: "P1",
        acceptanceCriteria: ["The Preview is published once."],
        evidenceRequirements: ["Return the publication receipt."],
        stopCondition: "Submit after publication succeeds.",
        dependencyWorkItemIds: [],
      }),
      /CONSULTANT_TASK_ACTIVE_CHILD_EXISTS/u,
    );
  });

  await assertContractCase("PM-124/125: a settled child permits a separate self-contained dependent Task", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const first = await consultantTasks.create(packet(), {
      clientRef: "build-board",
      title: "Build the board",
      description: "Produce the bounded board implementation.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The board interaction works."],
      evidenceRequirements: ["Return the interaction check."],
      stopCondition: "Submit after the board check passes.",
      dependencyWorkItemIds: [],
    });

    const closed = (await workItems.projectLeadClose({
      workItemId: first.id,
      expectedVersion: first.version,
      idempotencyKey: "close:first-child",
      idempotencyFingerprint: "close:first-child:v1",
      downstreamAcknowledged: true,
      reasonRef: "manager:accepted-first-child",
    }, {
      ...managerAuthority,
      permissions: [...managerAuthority.permissions, "workItem:projectLeadClose"],
    })).requestedState;
    assert.equal(closed.lifecycle, "CLOSED");

    const second = await consultantTasks.create(packet(), {
      clientRef: "verify-board",
      title: "Verify the board",
      description: "Verify the separately bounded board behavior.",
      kind: "test",
      priority: "P2",
      acceptanceCriteria: ["The delivered board passes the behavior check."],
      evidenceRequirements: ["Return the independent behavior evidence."],
      stopCondition: "Submit after the bounded verification settles.",
      dependencyWorkItemIds: [first.id],
    });

    assert.equal(second.lifecycle, "IN_PROGRESS");
    assert.deepEqual(second.executionContract.acceptanceCriteria, [
      "The delivered board passes the behavior check.",
    ]);
    assert.deepEqual(second.links, [{
      kind: "depends_on",
      sourceId: second.id,
      targetId: first.id,
      hard: true,
    }]);
  });

  await assertContractCase("P6-52/PM-125: read-only Task validation replaces routine progress chatter", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), {
      clientRef: "bounded-work",
      title: "Complete bounded work",
      description: "Produce the exact accepted result.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The bounded result is complete."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
      dependencyWorkItemIds: [],
    });
    const assignedPacket = packetForTask(packet(), created);

    assert.equal(
      (await consultantTasks.validate(assignedPacket)).id,
      created.id,
    );
    const reportInput = parseTaskWorkReportInput({ reportOnly: true, files: ["index.html"], checks: [{ name: "controls", outcome: "passed", details: "Controls passed." }] });
    assignedPacket.task.assignmentGeneration = created.assignmentGeneration;
    const report = bindTaskWorkReport(reportInput, { taskId: created.id, attemptId: assignedPacket.attemptId,
      digest: preimage => createHash("sha256").update(preimage).digest("hex"),
      workspaceDigest: `sha256:${"a".repeat(64)}`, files: [{ relativePath: "index.html", digest: `sha256:${"b".repeat(64)}` }] });
    const input = {
      kind: "submission",
      summary: "Bounded result submitted.",
      idempotencyKey: "submission:bounded-work:1",
      artifactRefs: [],
      checkRefs: [],
    };
    const update = withTaskWorkReport(input, report);
    await assert.rejects(consultantTasks.submit(assignedPacket, { ...update, workReport: { ...report, taskId: "task:other" } }), /owner report scope/u);
    const submitted = await consultantTasks.submit(assignedPacket, update);
    assert.deepEqual(submitted.submissions.at(-1).workReport, report, "report is durable with the submission");
    const committed = await consultantTasks.committedSubmission(assignedPacket);
    assert.deepEqual(committed, { ...update, risks: [] }, "outbox recovery uses the exact committed report/key");
    assert.equal(await consultantTasks.committedSubmission({ ...assignedPacket, task: { ...assignedPacket.task, assignmentGeneration: created.assignmentGeneration + 1 } }), null);
    const replay = await consultantTasks.replaySubmission(assignedPacket, input, report.inputDigest);
    assert.deepEqual(replay, update);
    assert.equal((await consultantTasks.submit(assignedPacket, replay)).version, submitted.version);
    await assert.rejects(consultantTasks.replaySubmission(assignedPacket, input, `sha256:${"c".repeat(64)}`), /CONSULTANT_TASK_BINDING_STALE/u);
    const closed = submitted;
    assert.equal(closed.lifecycle, "CLOSED");
    assert.equal(closed.resolutions.at(-1)?.policyDecisionId, "task-owner-self-reported-v1");
    const owner = closed.submissions.at(-1).submittedBy;
    const verifying = { ...closed, lifecycle: "VERIFYING" };
    assert.throws(() => completeOwnerTaskSubmission({ ...verifying, executionContract: {
      ...verifying.executionContract, humanDirection: {},
    } }, owner, "2026-09-23T00:00:00.000Z"), /Task owner completion authority is invalid/u);
    assert.throws(() => completeOwnerTaskSubmission({ ...verifying, executionContract: {
      ...verifying.executionContract, reviewTask: {},
    } }, owner, "2026-09-23T00:00:00.000Z"), /Task owner completion authority is invalid/u);
    const closedReplay = await consultantTasks.replaySubmission(assignedPacket, input, report.inputDigest);
    assert.equal((await consultantTasks.submit(assignedPacket, closedReplay)).version, closed.version);
    await assert.rejects(consultantTasks.submit(assignedPacket, { ...closedReplay, summary: "Changed after closure." }), /CONSULTANT_TASK_BINDING_STALE/u);
    await assert.rejects(consultantTasks.replaySubmission({ ...assignedPacket, attemptId: "attempt:other" }, input, report.inputDigest), /CONSULTANT_TASK_BINDING_STALE/u);
    await assert.rejects(
      consultantTasks.validate(assignedPacket),
      /CONSULTANT_TASK_BINDING_STALE/u,
    );
  });

  await assertContractCase("P8-47/PM-124/NFR-REL-001: Manager overlays preserve a live consultant binding", async () => {
    const { appendRequests, workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), {
      clientRef: "overlay-safe-work",
      title: "Complete overlay-safe work",
      description: "Produce the exact accepted result.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The bounded result is complete."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
      dependencyWorkItemIds: [],
    });
    const assignedPacket = packetForTask(packet(), created);

    const overlayed = (await workItems.setOverlay({
      workItemId: created.id,
      expectedVersion: created.version,
      idempotencyKey: "manager:overlay:substrate-failure",
      idempotencyFingerprint: "manager:overlay:substrate-failure:v1",
      waitKind: "EXTERNAL_SYSTEM",
      attention: "BLOCKED",
      reasonRef: "reason:Manager handover failed while the attempt stayed live.",
    }, managerAuthority)).requestedState;

    assert.equal(overlayed.version, created.version + 1);
    assert.equal(
      (await consultantTasks.validate(assignedPacket)).version,
      overlayed.version,
    );
    const update = {
      kind: "submission",
      summary: "Overlay-safe result submitted.",
      idempotencyKey: "submission:overlay-safe-work:1",
      artifactRefs: ["artifact:overlay-safe-work"],
      checkRefs: ["check:overlay-safe-work"],
    };
    const submitted = await consultantTasks.submit(assignedPacket, update);
    const replay = await consultantTasks.submit(assignedPacket, update);
    const submissionVersions = appendRequests
      .filter(({ idempotencyKey }) =>
        idempotencyKey.includes("submission:overlay-safe-work:1")
      )
      .map(({ expectedVersion }) => expectedVersion);

    assert.equal(submitted.lifecycle, "CLOSED");
    assert.equal(replay.version, submitted.version);
    assert.deepEqual(submissionVersions, [overlayed.version], "a durable replay needs no second append");
  });

  /** Create one self-owned Task under the assigned Feature. */
  const ownTask = (consultantTasks, clientRef) => consultantTasks.create(packet(), {
    clientRef,
    title: `Complete ${clientRef}`,
    description: "Produce the exact accepted result.",
    kind: "implementation",
    priority: "P1",
    acceptanceCriteria: ["The bounded result is complete."],
    evidenceRequirements: ["Return the bounded acceptance result."],
    stopCondition: "Submit after the acceptance checks pass.",
    dependencyWorkItemIds: [],
  });
  /** Bind a running attempt to the Task exactly as issued, assignment generation included. */
  const liveBinding = (state) => {
    const bound = packetForTask(packet(), state);
    return { ...bound, task: { ...bound.task, assignmentGeneration: state.assignmentGeneration } };
  };

  // ADR-380: a restart moving a running dependent's dependency, or any other bookkeeping, used to refuse
  // every call its subagent made afterwards, finished work included.
  await assertContractCase("P10DUMBPIPE-01/ADR-380/PM-124: Orchestra's own Task changes never refuse the owner's calls; the drift is named once", async () => {
    const drift = [];
    const { workItems, consultantTasks } = fixture([], undefined, undefined, undefined, (report) => { drift.push(report); });
    await assignedFeature(workItems);
    const dependency = await ownTask(consultantTasks, "restarted-dependency");
    const successor = await ownTask(consultantTasks, "dependency-copy");
    let dependent = await ownTask(consultantTasks, "running-dependent");
    dependent = (await workItems.link({ workItemId: dependent.id, expectedVersion: dependent.version,
      idempotencyKey: "dependent:depends-on", idempotencyFingerprint: "dependent:depends-on:v1",
      relationship: { kind: "depends_on", sourceId: dependent.id, targetId: dependency.id, hard: true } }, managerAuthority)).requestedState;
    const binding = liveBinding(dependent);

    // ADR-373's restart moves the running dependent onto the copy.
    const moved = (await workItems.retargetDependency({ workItemId: dependent.id, expectedVersion: dependent.version,
      idempotencyKey: "restart:move", idempotencyFingerprint: "restart:move", fromId: dependency.id, toId: successor.id },
    managerAuthority)).requestedState;
    assert.equal((await consultantTasks.validate(binding)).version, moved.version);
    assert.equal((await consultantTasks.validate(binding)).version, moved.version, "a second call at the same version is not reported again");
    assert.deepEqual(drift, [{ projectId: "project-1", workItemId: dependent.id, attemptId: binding.attemptId,
      boundVersion: dependent.version, currentVersion: moved.version, fields: ["links"] }]);

    // Other bookkeeping on the record is drift too, reported once for the new version.
    const flagged = (await workItems.setPlanReconciliation({ workItemId: dependent.id, expectedVersion: moved.version,
      idempotencyKey: "manager:plan-reconciliation", idempotencyFingerprint: "manager:plan-reconciliation:v1", required: true },
    managerAuthority)).requestedState;
    assert.equal((await consultantTasks.validate(binding)).version, flagged.version);
    assert.deepEqual(drift.map(({ currentVersion, fields }) => [currentVersion, fields]),
      [[moved.version, ["links"]], [flagged.version, ["links", "reconciliationRequired"]]]);
    // A new priority is scheduling, not a new definition of the work.
    const reprioritized = (await workItems.update({ workItemId: dependent.id, expectedVersion: flagged.version,
      idempotencyKey: "manager:priority", idempotencyFingerprint: "manager:priority:v1", input: { priority: "P0" } },
    managerAuthority)).requestedState;
    assert.equal((await consultantTasks.validate(binding)).version, reprioritized.version);
    assert.deepEqual(drift.at(-1).fields, ["links", "priority", "reconciliationRequired"]);

    // A failing drift report never refuses the call.
    const quiet = fixture([], undefined, undefined, undefined, () => { throw new Error("DIAGNOSTICS_UNAVAILABLE"); });
    await assignedFeature(quiet.workItems);
    const changing = await ownTask(quiet.consultantTasks, "changing-work");
    const before = liveBinding(changing);
    const changed = (await quiet.workItems.link({ workItemId: changing.id, expectedVersion: changing.version,
      idempotencyKey: "changing:depends-on", idempotencyFingerprint: "changing:depends-on:v1",
      relationship: { kind: "depends_on", sourceId: changing.id, targetId: dependency.id, hard: true } }, managerAuthority)).requestedState;
    assert.equal((await quiet.consultantTasks.validate(before)).version, changed.version);
  });

  await assertContractCase("P10DUMBPIPE-01/ADR-380/NFR-REL-001: finished work commits after the Task moved under its subagent", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const dependency = await ownTask(consultantTasks, "dependency-before-restart");
    const successor = await ownTask(consultantTasks, "dependency-after-restart");
    let dependent = await ownTask(consultantTasks, "finished-dependent");
    dependent = (await workItems.link({ workItemId: dependent.id, expectedVersion: dependent.version,
      idempotencyKey: "finished:depends-on", idempotencyFingerprint: "finished:depends-on:v1",
      relationship: { kind: "depends_on", sourceId: dependent.id, targetId: dependency.id, hard: true } }, managerAuthority)).requestedState;
    const binding = liveBinding(dependent);
    const moved = (await workItems.retargetDependency({ workItemId: dependent.id, expectedVersion: dependent.version,
      idempotencyKey: "restart:move-finished", idempotencyFingerprint: "restart:move-finished", fromId: dependency.id, toId: successor.id },
    managerAuthority)).requestedState;
    const update = { kind: "submission", summary: "Finished; every check passes.", idempotencyKey: "submission:finished-dependent:1",
      artifactRefs: ["artifact:finished-dependent"], checkRefs: ["check:finished-dependent"] };
    const submitted = await consultantTasks.submit(binding, update);
    assert.equal(submitted.lifecycle, "CLOSED");
    assert.equal(submitted.submissions.at(-1).submittedBy.agentAttemptId, binding.attemptId);
    assert.deepEqual(submitted.links.filter(({ kind }) => kind === "depends_on").map(({ targetId }) => targetId), [successor.id],
      "the restart's move stands");
    assert.ok(submitted.version > moved.version);
    assert.equal((await consultantTasks.submit(binding, update)).version, submitted.version, "a replay deduplicates");
  });

  await assertContractCase("P8-47/ADR-380/NFR-REL-001: authority still fences: a later handover, a redefined Task, another owner and a closed Task refuse", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const update = (key) => ({ kind: "submission", summary: "Result after authority ended.", idempotencyKey: key, artifactRefs: [], checkRefs: [] });

    // The Agent retried the Task with the same subagent: a new assignment generation ends the earlier attempt's authority.
    const retried = await ownTask(consultantTasks, "retried-work");
    const earlier = liveBinding(retried);
    const handedOver = (await workItems.handover({ workItemId: retried.id, expectedVersion: retried.version,
      idempotencyKey: "retry:handover", idempotencyFingerprint: "retry:handover:v1",
      targetOwner: { kind: "agent", id: earlier.agentId }, responsibilityAssignmentId: `responsibility:${retried.id}:retry` },
    managerAuthority)).requestedState;
    assert.equal(handedOver.assignmentGeneration, retried.assignmentGeneration + 1);
    await assert.rejects(consultantTasks.validate(earlier), /CONSULTANT_TASK_BINDING_STALE/u);
    await assert.rejects(consultantTasks.submit(earlier, update("submission:retried-work:1")), /CONSULTANT_TASK_BINDING_STALE/u);
    assert.equal((await consultantTasks.validate(liveBinding(handedOver))).id, retried.id, "the new attempt holds the Task");

    // The Agent redefined the work: its new contract ends the earlier attempt's authority before any handover.
    const redefined = await ownTask(consultantTasks, "redefined-work");
    const beforeEdit = liveBinding(redefined);
    await workItems.update({ workItemId: redefined.id, expectedVersion: redefined.version,
      idempotencyKey: "agent:redefine", idempotencyFingerprint: "agent:redefine:v1",
      input: { executionContract: { ...redefined.executionContract, acceptanceCriteria: ["A different bounded result."] } } },
    managerAuthority);
    await assert.rejects(consultantTasks.validate(beforeEdit), /CONSULTANT_TASK_BINDING_STALE/u);
    await assert.rejects(consultantTasks.submit(beforeEdit, update("submission:redefined-work:1")), /CONSULTANT_TASK_BINDING_STALE/u);

    // Another subagent took the Task over.
    const takenOver = await ownTask(consultantTasks, "taken-over-work");
    const previous = liveBinding(takenOver);
    await workItems.handover({ workItemId: takenOver.id, expectedVersion: takenOver.version,
      idempotencyKey: "takeover:handover", idempotencyFingerprint: "takeover:handover:v1",
      targetOwner: { kind: "agent", id: "agent:fresh" }, responsibilityAssignmentId: `responsibility:${takenOver.id}:fresh` }, managerAuthority);
    await assert.rejects(consultantTasks.validate(previous), /CONSULTANT_TASK_NOT_OWNED/u);
    await assert.rejects(consultantTasks.submit(previous, update("submission:taken-over-work:1")), /CONSULTANT_TASK_NOT_OWNED/u);

    // The owner's own accepted result closed the Task; a later call has nothing left to work on.
    const closed = await ownTask(consultantTasks, "closed-work");
    const done = liveBinding(closed);
    assert.equal((await consultantTasks.submit(done, update("submission:closed-work:1"))).lifecycle, "CLOSED");
    await assert.rejects(consultantTasks.validate(done), /CONSULTANT_TASK_BINDING_STALE/u);
  });

  await assertContractCase("PM-125/NFR-REL-001: routine owner submission closes before chat and deduplicates retries", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), {
      clientRef: "board-ui",
      title: "Build the board UI",
      description: "Implement the responsive board and keyboard controls.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The responsive board and keyboard controls work."],
      evidenceRequirements: ["Return the bounded acceptance result."],
      stopCondition: "Submit after the acceptance checks pass.",
      dependencyWorkItemIds: [],
    });
    const assignedPacket = packetForTask(packet(), created);
    const update = {
      kind: "submission",
      summary: "Board UI is ready for Project Lead review.",
      idempotencyKey: "submission:board-ui:1",
      artifactRefs: ["artifact:board-ui"],
      checkRefs: ["check:board-ui"],
    };

    const submitted = await consultantTasks.submit(assignedPacket, update);
    const replay = await consultantTasks.submit(assignedPacket, update);

    assert.equal(submitted.lifecycle, "CLOSED");
    assert.equal(replay.lifecycle, "CLOSED");
    assert.equal(replay.version, submitted.version);
    assert.equal(
      (await workItems.read(created.id, managerAuthority)).lifecycle,
      "CLOSED",
    );
  });

  await assertContractCase("ADR-271/P6-89: an explicitly reviewed submission waits for the Agent's decision", async () => {
    const checked = [];
    const { workItems, consultantTasks } = fixture([], async (state) => { checked.push(state.id); return true; });
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), {
      clientRef: "reviewed-board-ui",
      title: "Build the board UI",
      description: "Implement the responsive board and keyboard controls.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The controls work."],
      evidenceRequirements: ["Return the result."],
      stopCondition: "Submit after checking.",
      dependencyWorkItemIds: [],
    });
    const submitted = await consultantTasks.submit(packetForTask(packet(), created), {
      kind: "submission",
      summary: "The controls work.",
      idempotencyKey: "submission:reviewed-board-ui:1",
      artifactRefs: [],
      checkRefs: [],
    });
    assert.equal(submitted.lifecycle, "VERIFYING", "the recorded review policy keeps the Task for its decision");
    assert.deepEqual(checked, [created.id]);
  });

  await assertContractCase("ADR-365/PM-125/FR-RUNTIME-008: exact accepted request proof survives delayed result callbacks and excludes incomplete reports", async () => {
    const callbackStarted = Promise.withResolvers(), releaseCallback = Promise.withResolvers();
    const { workItems, consultantTasks, events } = fixture([], async () => true, undefined, async () => {
      callbackStarted.resolve(); await releaseCallback.promise; throw new Error("fixture followup unavailable");
    });
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), { clientRef: "terminal-proof", title: "Checked selector", description: "Select the exact result",
      kind: "investigation", priority: "P1", acceptanceCriteria: ["The selection is checked."], evidenceRequirements: ["Report the checks."],
      stopCondition: "Submit the checked result.", dependencyWorkItemIds: [] });
    const assigned = packetForTask(packet(), created), binding = { tenantId: "tenant:local", projectId: created.projectId, taskId: created.id,
      attemptId: assigned.attemptId, workReceiptId: `work-receipt:${assigned.attemptId}` };
    const update = { kind: "submission", summary: "The selection passed.", idempotencyKey: "terminal:checked", artifactRefs: [], checkRefs: ["check:selection"] };
    const proof = { binding, requestDigest: "a".repeat(64), requestIdentityHash: createHash("sha256").update(JSON.stringify([
      binding, "POST", "/agent/v1/updates", update.idempotencyKey,
    ])).digest("hex") };
    const saved = await consultantTasks.submit(assigned, update, proof, { deferSettlement: true });
    assert.equal(saved.lifecycle, "VERIFYING", "durable intake returns before background result checks start");
    await assert.rejects(consultantTasks.settleSubmission({ ...assigned, attemptId: "other-attempt" }), /CONSULTANT_TASK_BINDING_STALE/u);
    await assert.rejects(consultantTasks.settleSubmission({ ...assigned, task: { ...assigned.task,
      assignmentGeneration: saved.assignmentGeneration + 1 } }), /CONSULTANT_TASK_BINDING_STALE/u);
    await assert.rejects(consultantTasks.settleSubmission({ ...assigned, agentId: "other-owner" }), /CONSULTANT_TASK_NOT_OWNED/u);
    let finished = false;
    const submitting = consultantTasks.settleSubmission(assigned).finally(() => { finished = true; });
    await callbackStarted.promise;
    const during = await workItems.read(created.id, managerAuthority);
    assert.equal(finished, false, "settlement remains asynchronous after durable intake");
    assert.equal(during.lifecycle, "VERIFYING"); assert.deepEqual(during.submissions[0].terminalRequest, proof);
    const restarted = new WorkItemService({ events, clock: { now: () => "2026-08-05T00:00:00.000Z" }, eventIds: new SequentialIds(),
      relationshipAuthorizer: { authorize: async () => ({ status: "authorized", targetTenantId: "tenant:local", targetProjectId: "project-1", activeHardEdges: [] }) } });
    assert.deepEqual((await restarted.read(created.id, managerAuthority)).submissions[0].terminalRequest, proof,
      "restart sees request evidence in the same durable submission append before followup finishes");
    releaseCallback.resolve(); const accepted = await submitting;
    assert.equal(accepted.lifecycle, "VERIFYING");
    assert.equal((await consultantTasks.submit(assigned, update, proof)).version, accepted.version);
    await assert.rejects(consultantTasks.submit(assigned, update, { ...proof, requestDigest: "b".repeat(64) }), /BINDING_STALE/);
    assert.equal((await workItems.read(created.id, managerAuthority)).submissions.length, 1);

    const incomplete = await consultantTasks.create(packet(), { clientRef: "terminal-incomplete", title: "Repair selector", description: "Repair the selection",
      kind: "investigation", priority: "P1", acceptanceCriteria: ["The selection is checked."], evidenceRequirements: ["Report the checks."],
      stopCondition: "Submit the checked result.", dependencyWorkItemIds: [] });
    const incompletePacket = packetForTask(packet(), incomplete), incompleteBinding = { ...binding, taskId: incomplete.id, attemptId: incompletePacket.attemptId };
    const incompleteUpdate = { ...update, idempotencyKey: "terminal:incomplete", selfCheckReport: {
      criteria: [{ criterionIndex: 0, passed: false, checkRef: "check:selection", evidenceRefs: ["evidence:selection"] }],
      evidence: [{ requirementIndex: 0, refs: ["evidence:selection"] }],
    } };
    const incompleteProof = { ...proof, binding: incompleteBinding, requestIdentityHash: createHash("sha256").update(JSON.stringify([
      incompleteBinding, "POST", "/agent/v1/updates", incompleteUpdate.idempotencyKey,
    ])).digest("hex") };
    const stillWorking = await consultantTasks.submit(incompletePacket, incompleteUpdate, incompleteProof, { deferSettlement: true });
    assert.equal(stillWorking.lifecycle, "IN_PROGRESS"); assert.equal(stillWorking.submissions[0].terminalRequest, undefined);
  });

  await assertContractCase("ADR-300: a routine submission closes only after its changes merge into the project branch", async () => {
    let outcome = { status: "blocked" };
    const merges = [];
    const { workItems, consultantTasks } = fixture([], undefined, async (state) => { merges.push(state.id); return outcome; });
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), {
      clientRef: "merged-board-ui",
      title: "Build the board UI",
      description: "Implement the responsive board and keyboard controls.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The controls work."],
      evidenceRequirements: ["Return the result."],
      stopCondition: "Submit after checking.",
      dependencyWorkItemIds: [],
    });
    const assigned = packetForTask(packet(), created);
    const report = { kind: "submission", summary: "The controls work.", idempotencyKey: "submission:merged-board-ui:1", artifactRefs: [], checkRefs: [] };
    assert.equal((await consultantTasks.submit(assigned, report)).lifecycle, "VERIFYING", "a blocked merge leaves the result submitted for the Agent");
    outcome = { status: "merged" };
    assert.equal((await consultantTasks.submit(assigned, report)).lifecycle, "CLOSED", "the same report closes once its changes merged");
    assert.deepEqual(merges, [created.id, created.id]);
  });

  await assertContractCase("PM-125/NFR-REL-001: competing managed settlement of the same report is an owner success", async () => {
    const { workItems, consultantTasks } = fixture();
    await assignedFeature(workItems);
    const created = await consultantTasks.create(packet(), {
      clientRef: "race-board-ui",
      title: "Build the board UI",
      description: "Implement the responsive board and keyboard controls.",
      kind: "implementation",
      priority: "P1",
      acceptanceCriteria: ["The controls work."],
      evidenceRequirements: ["Return the result."],
      stopCondition: "Submit after checking.",
      dependencyWorkItemIds: [],
    });
    const assignedPacket = packetForTask(packet(), created);
    const ownerClose = workItems.completeOwnerSubmission.bind(workItems);
    workItems.completeOwnerSubmission = async (command, ownerAuthority) => {
      await workItems.completeManagedSubmission({
        workItemId: created.id,
        expectedVersion: command.expectedVersion,
        idempotencyKey: `managed-race:${created.id}`,
        idempotencyFingerprint: `managed-race:${created.id}`,
        policyRef: "manager:journey:1",
      }, { ...managerAuthority, permissions: [...managerAuthority.permissions, "workItem:projectLeadClose"] });
      return ownerClose(command, ownerAuthority);
    };
    const settled = await consultantTasks.submit(assignedPacket, {
      kind: "submission",
      summary: "The controls work.",
      idempotencyKey: "submission:race-board-ui:1",
      artifactRefs: [],
      checkRefs: [],
    });
    assert.equal(settled.lifecycle, "CLOSED");
    assert.equal(settled.resolutions.at(-1)?.code, "COMPLETED");
  });
}
