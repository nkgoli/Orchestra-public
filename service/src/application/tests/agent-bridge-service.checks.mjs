// Verifies agent bridge capabilities, Task binding, updates, refresh, and revocation.
import assert from "node:assert/strict";
import { AgentBridgeService } from "../../../dist/application/index.js";
import { PROJECT_RUNTIME_KINDS } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run session authority, idempotency, provider, and child-Task contracts. */
export async function verifyContract() {
  await assertContractCase("FR-TOOL-001/ADR-246: revocation closes the exact MCP session once", async () => {
    const closed = []; const bridge = bridgeFixture({ onSessionRevoked: (id, attemptId) => closed.push([id, attemptId]) });
    const packet = taskPacket(); const session = await bridge.provision(packet);
    await bridge.revoke(packet.attemptId); await bridge.revoke(packet.attemptId);
    // ADR-482: the hook also names the attempt, so the attempt's own Previews stop with it.
    assert.deepEqual(closed, [[session.subjectId, packet.attemptId]]);
  });
  await assertContractCase("ADR-207/PM-125: a committed report repairs a lost activity receipt without re-execution", async () => {
    const report = { kind: "submission", summary: "Observed result", idempotencyKey: "saved-report", artifactRefs: [], checkRefs: [] };
    let appends = 0, fail = true;
    const packet = taskPacket();
    const bridge = bridgeFixture({ committedSubmission: async actual => { assert.equal(actual.attemptId, packet.attemptId); return report; },
      updates: { append: async () => { if (fail) { fail = false; throw new Error("temporary delivery failure"); } appends++; return { eventRef: "saved-event" }; } } });
    const session = await bridge.provision(packet);
    await assert.rejects(bridge.update(session.subjectId, report), /temporary delivery/);
    assert.equal(bridge.latestUpdate(packet.attemptId), null);
    assert.equal((await bridge.reconcileSubmission(packet.attemptId)).kind, "submission");
    await bridge.reconcileSubmission(packet.attemptId);
    assert.equal(appends, 1, "same notification key is not delivered twice");
    await bridge.revoke(packet.attemptId);
    assert.equal(await bridge.reconcileSubmission(packet.attemptId), null);
  });

  await assertContractCase("P10TERMINALDELIVERY-01/PM-125: submission preparation is shared and finishes before report repair", async () => {
    const packet = taskPacket();
    const report = { kind: "submission", summary: "Ready", idempotencyKey: "terminal:slow", artifactRefs: [], checkRefs: [] };
    let finish, saved, preparations = 0, reads = 0;
    const gate = new Promise(resolve => { finish = resolve; });
    const bridge = bridgeFixture({ committedSubmission: async () => { reads++; return saved ?? null; } });
    const session = await bridge.provision(packet);
    const operation = async () => { preparations++; await gate; saved = report; return bridge.update(session.subjectId, report); };
    const pending = bridge.deliverSubmission(session.subjectId, report.idempotencyKey, "exact-bytes", operation);
    const replay = bridge.deliverSubmission(session.subjectId, report.idempotencyKey, "exact-bytes", operation);
    let reconciled = false;
    const reconciliation = bridge.reconcileSubmission(packet.attemptId).then(value => { reconciled = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(preparations, 1);
    assert.equal(reads, 0, "do not read a misleading empty ledger while the original submission runs");
    assert.equal(reconciled, false);
    await assert.rejects(bridge.refresh(packet), /AGENT_BRIDGE_ATTEMPT_REFRESH_INVALID/u);
    await assert.rejects(bridge.deliverSubmission(session.subjectId, report.idempotencyKey, "changed-bytes", operation), /AGENT_BRIDGE_IDEMPOTENCY_CONFLICT/u);
    finish();
    assert.deepEqual(await replay, await pending);
    assert.equal((await reconciliation).kind, "submission");
    assert.equal(preparations, 1);
    await bridge.refresh(packet);

    let fail, secondStarted = false;
    const failed = bridge.deliverSubmission(session.subjectId, "report:failed", "first", () => new Promise((_, reject) => { fail = reject; }));
    const caught = assert.rejects(failed, /PREPARATION_FAILED/u);
    const next = bridge.deliverSubmission(session.subjectId, "report:next", "second", async () => {
      secondStarted = true; return bridge.update(session.subjectId, { ...report, idempotencyKey: "report:next" });
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(secondStarted, false, "distinct reports must not prepare overlapping Git/output effects");
    fail(new Error("PREPARATION_FAILED"));
    await caught; await next;
    assert.equal(secondStarted, true, "a failed preparation releases the next report");
    await bridge.revoke(packet.attemptId);
    await assert.rejects(bridge.deliverSubmission(session.subjectId, "revoked", "x", operation), /AGENT_BRIDGE_SESSION_NOT_FOUND/u);

    const stopping = bridgeFixture({ committedSubmission: async () => assert.fail("revoked reconciliation must not read/replay a report") });
    const stoppingSession = await stopping.provision(packet);
    let unblock;
    const original = stopping.deliverSubmission(stoppingSession.subjectId, "held", "held", () => new Promise(resolve => { unblock = resolve; }));
    await new Promise(resolve => setImmediate(resolve));
    const queued = stopping.deliverSubmission(stoppingSession.subjectId, "queued", "queued", async () => assert.fail("revoked queued submission cannot run"));
    const rejected = assert.rejects(queued, /AGENT_BRIDGE_SESSION_NOT_FOUND/u);
    const waiting = stopping.reconcileSubmission(packet.attemptId);
    await stopping.revoke(packet.attemptId);
    assert.equal(await waiting, null, "shutdown/revocation releases reconciliation even while original native preparation winds down");
    await rejected;
    unblock({ eventRef: "already-running", attemptId: packet.attemptId, workItemId: packet.task.workItemId, kind: "submission" });
    await original;
  });

  await assertContractCase("P10SUBMISSIONACK-01/PM-125: durable delivery ends reporting while settlement is still pending", async () => {
    const packet = taskPacket();
    const report = { kind: "submission", summary: "Saved result", idempotencyKey: "terminal:committed", artifactRefs: [], checkRefs: [] };
    let committed, failFollowup, appends = 0;
    const followup = new Promise((_, reject) => { failFollowup = reject; });
    const bridge = bridgeFixture({ committedSubmission: async () => report, updates: {
      async append(_input, onCommitted) {
        appends++;
        committed = onCommitted;
        await followup;
        return { eventRef: "unreachable" };
      },
    } });
    const session = await bridge.provision(packet);
    const first = bridge.update(session.subjectId, report);
    const pendingReplay = bridge.update(session.subjectId, structuredClone(report));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(appends, 1);
    assert.equal(bridge.latestUpdate(packet.attemptId), null, "a pending write is not completion evidence");
    await assert.rejects(bridge.update(session.subjectId, { ...report, summary: "Changed report" }), /AGENT_BRIDGE_IDEMPOTENCY_CONFLICT/u);
    committed({ eventRef: "event:durable" });
    const receipt = await first;
    assert.deepEqual(receipt, { eventRef: "event:durable", workItemId: packet.task.workItemId, attemptId: packet.attemptId, kind: "submission" });
    assert.deepEqual(await pendingReplay, receipt);
    assert.equal(bridge.latestUpdate(packet.attemptId).kind, "submission");
    assert.deepEqual(await bridge.update(session.subjectId, report), receipt, "ACK replay does not wait for settlement");
    assert.equal((await bridge.reconcileSubmission(packet.attemptId)).kind, "submission");
    assert.equal(appends, 1, "reconciliation does not repeat publication");
    await bridge.refresh({ ...packet, task: { ...packet.task, workItemVersion: packet.task.workItemVersion + 1 } });
    assert.equal(bridge.latestUpdate(packet.attemptId), null, "acknowledged delivery no longer blocks a refresh");
    committed({ eventRef: "event:later" });
    failFollowup(new Error("CONSULTANT_TASK_BINDING_STALE"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.latestUpdate(packet.attemptId), null, "late settlement cannot restore an old observation after refresh");
    assert.deepEqual(await bridge.update(session.subjectId, report), receipt, "later bookkeeping cannot revoke or replace a receipt");
    await assert.rejects(bridge.update(session.subjectId, { ...report, summary: "Changed report" }), /AGENT_BRIDGE_IDEMPOTENCY_CONFLICT/u);
    await bridge.revoke(packet.attemptId);
    assert.equal(await bridge.reconcileSubmission(packet.attemptId), null);
    await assert.rejects(bridge.update(session.subjectId, report), /AGENT_BRIDGE_SESSION_NOT_FOUND/u);
  });

  await assertContractCase("FR-GIT-001/PM-125/ADR-166: captured execution authority rejects revocation, same-attempt reprovision and packet refresh", async () => {
    const bridge = bridgeFixture(); const packet = taskPacket();
    const session = await bridge.provision(packet);
    const captured = bridge.captureExecutionSession(session.subjectId);
    captured.assertCurrent();
    captured.packet.task.workItemId = "mutated-copy";
    assert.equal(bridge.executionTask(session.subjectId).task.workItemId, packet.task.workItemId);
    await bridge.refresh(packet);
    assert.throws(captured.assertCurrent);
    const refreshed = bridge.captureExecutionSession(session.subjectId);
    refreshed.assertCurrent();
    await bridge.revoke(packet.attemptId);
    assert.throws(refreshed.assertCurrent);
    await bridge.provision(packet);
    assert.throws(refreshed.assertCurrent);
    bridge.captureExecutionSession(session.subjectId).assertCurrent();
    const feature = await bridge.provision({ ...featurePacket(), attemptId: "feature:attempt" });
    assert.throws(() => bridge.captureExecutionSession(feature.subjectId), /CHILD_TASK_REQUIRED/);
  });

  /** Build a bridge with deterministic capability and update adapters. */
  function bridgeFixture(overrides = {}) {
    return new AgentBridgeService({
      tenantId: "tenant:local",
      contextReceipts: contextReceiptFixture(),
      capabilities: {
        issue: () => ({ bearerToken: "token", tokenDigest: "digest" }),
        matches: (candidate, expected) =>
          candidate === "token" && expected === "digest",
      },
      updates: {

        /** Return a durable update receipt without external side effects. */
        async append() {
          return { eventRef: "event:1" };
        },
      },
      ...overrides,
    });
  }

  /** Prepare a stable context receipt from the exact Task version. */
  function contextReceiptFixture() {
    return {

      /** Bind receipt identity to the assigned work item and version. */
      async prepare(packet) {
        return {
          receiptId: `receipt:${packet.task.workItemId}:${packet.task.workItemVersion}`,
          receiptHash: "a".repeat(64),
        };
      },
    };
  }

  /** Build the canonical consultant Task packet used across bridge cases. */
  function taskPacket() {
    return {
      runtimeKind: "codex-cli",
      configuredModel: "gpt-5.6-terra",
      task: {
        workItemId: "work-item:html",
        workItemKey: "BUILD-1",
        lifecycle: "IN_PROGRESS",
        workItemVersion: 4,
        outcomeRef: "description:Create a small accessible HTML page.",
        scope: {
          tenantId: "tenant:local",
          projectId: "welcome",
          journeyId: "journey:html",
          planVersionId: "plan:html:v1",
          taskId: "task:html",
        workKind: "implementation",
        },
        requirementRefs: ["requirements:html:v1#REQ-001"],
        acceptanceCriteriaRefs: ["requirements:html:v1#AC-REQ-001"],
        dependencyWorkItemIds: [],
        decisionAndSourceRefs: ["ADR-059"],
        expectedArtifactKinds: ["result"],
        requiredCheckKeys: ["acceptance"],
        executionContract: {
          action: "verifyPreview",
          artifactPolicy: "projectOutput",
          previewOperationBudget: 3,
          acceptanceCriteria: ["The page opens in a browser."],
          evidenceRequirements: ["Record semantic browser evidence."],
          stopCondition: "Submit after the required evidence is recorded.",
        },
        constraints: ["authority:work-item-ledger"],
        escalationRef: "projectLead:journey:html",
      },
      resolved: {
        objective: "Create a small accessible HTML page.",
        requirements: ["Use semantic HTML."],
        acceptanceCriteria: ["The page opens in a browser."],
        decisionsAndSources: ["ADR-059"],
      },
      agentId: "agent:developer",
      attemptId: "attempt:developer:1",
      executorId: "executor:codex-cli",
    };
  }

  /** Convert the Task packet into a Feature packet that requires child binding. */
  function featurePacket() {
    const packet = taskPacket();
    return {
      ...packet,
      task: {
        ...packet.task,
        constraints: [
          ...packet.task.constraints,
          "work-item-kind:feature",
        ],
        managerTask: {
          assignedByAgentId: "agent:manager",
          action: "verifyPreview",
          summary: "Verify the live board.",
          acceptanceCriteria: ["The board passes semantic interaction checks."],
        },
      },
    };
  }

  /** Build the committed child Task state accepted by a Feature session. */
  function childTaskState() {
    return {
      id: "task:board-ui",
      key: "TASK-BOARD-UI",
      tenantId: "tenant:local",
      workspaceId: "workspace:welcome",
      projectId: "welcome",
      milestoneId: "iteration:welcome",
      parentId: "work-item:html",
      titleRef: "title:Build the board UI",
      descriptionRef: "description:Implement the responsive board.",
      kind: "implementation",
      priority: "P1",
      readyPolicyVersionId: "ready:consultant-task-v1",
      donePolicyVersionId: "done:consultant-task-v1",
      classification: ["internal"],
      aclSnapshotId: "acl:1",
      retentionPolicyId: "retention:1",
      version: 4,
      lifecycle: "IN_PROGRESS",
      waitKind: "none",
      attention: "none",
      originRef: "consultant:attempt:developer:1:board-ui",
      planTask: {
        planVersionId: "plan:html:v1",
        planVersionOrdinal: 1,
        planVersionHash: "sha256:plan",
        taskKey: "FEATURE-1",
        taskId: "feature:1",
        taskHash: "sha256:feature",
        templateVersion: "manager-authored-hierarchy-v2",
        requirementSetId: "requirements:html",
        requirementSetVersionId: "requirements:html:v1",
        requirementSetOrdinal: 1,
        requirementSetContentHash: "sha256:requirements",
        requirementKeys: ["REQ-001"],
        acceptanceCriterionKeys: ["AC-REQ-001"],
      },
      executionContract: {
        action: "work",
        acceptanceCriteria: ["The responsive board works."],
        evidenceRequirements: ["Return the board acceptance evidence."],
        stopCondition: "Submit after the board checks pass.",
      },
      assignmentGeneration: 1,
      assignments: [{
        generation: 1,
        owner: { kind: "agent", id: "agent:developer" },
        assignedBy: { kind: "agent", id: "agent:developer" },
        assignedAt: "2026-08-05T00:00:00.000Z",
        active: true,
        responsibilityAssignmentId: "responsibility:task:board-ui",
      }],
      checks: [],
      evidence: [],
      invalidations: [],
      links: [],
      resolutionGeneration: 0,
      resolutions: [],
      reopens: [],
      reconciliationRequired: false,
    };
  }
  await assertContractCase("P4-69/FR-EXT-004: attempt capability is bounded and revocation removes every resolution path", async () => {
    const appended = [];
    let ordinal = 0;
    const bridge = new AgentBridgeService({
      tenantId: "tenant:local",
      contextReceipts: contextReceiptFixture(),
      capabilities: {

        /** Issue a fresh bearer capability for each provisioned session. */
        issue() {
          ordinal += 1;
          return {
            bearerToken: `token-${ordinal}`,
            tokenDigest: `digest-${ordinal}`,
          };
        },

        /** Compare the public token with its deterministic fixture digest. */
        matches(candidate, expected) {
          return candidate === expected.replace("digest", "token");
        },
      },
      updates: {

        /** Capture the persisted update command for assertions. */
        async append(input) {
          appended.push(structuredClone(input));
          return { eventRef: `event:${appended.length}` };
        },
      },
    });
    const packet = taskPacket();
    const session = await bridge.provision(packet, {
      workspaceRoot: "C:\\project\\attempt-1",
    });

    assert.deepEqual(bridge.authenticate("token-1"), {
      tenantId: "tenant:local",
      subjectId: session.subjectId,
    });
    assert.equal(bridge.authenticate("wrong"), null);
    assert.deepEqual(bridge.task(session.subjectId), packet);
    assert.deepEqual(bridge.contextSession(session.subjectId), {
      workspaceRoot: "C:\\project\\attempt-1",
      packet,
      contextReceipt: {
        receiptId: `receipt:${packet.task.workItemId}:${packet.task.workItemVersion}`,
        receiptHash: "a".repeat(64),
      },
    });
    assert.equal(
      bridge.workspaceRoot(session.subjectId),
      "C:\\project\\attempt-1",
    );

    const update = {
      kind: "progress",
      summary: "Created the initial HTML and started the accessibility check.",
      idempotencyKey: "progress-1",
      artifactRefs: [],
      checkRefs: [],
    };
    const first = await bridge.update(session.subjectId, update);
    const replay = await bridge.update(session.subjectId, update);
    assert.deepEqual(replay, first);
    assert.deepEqual(bridge.latestUpdate(packet.attemptId), {
      ...update,
      task: packet.task,
    });
    assert.equal(appended.length, 1);
    assert.equal(appended[0].packet.task.lifecycle, "IN_PROGRESS");
    const concurrent = {
      ...update,
      summary: "The accessibility check is running.",
      idempotencyKey: "progress-2",
    };
    const [concurrentFirst, concurrentReplay] = await Promise.all([
      bridge.update(session.subjectId, concurrent),
      bridge.update(session.subjectId, concurrent),
    ]);
    assert.deepEqual(concurrentReplay, concurrentFirst);
    assert.deepEqual(bridge.latestUpdate(packet.attemptId), {
      ...concurrent,
      task: packet.task,
    });
    assert.equal(appended.length, 2);
    await assert.rejects(
      bridge.update(session.subjectId, {
        ...concurrent,
        summary: "Changed content under the same key.",
      }),
      /AGENT_BRIDGE_IDEMPOTENCY_CONFLICT/u,
    );

    await bridge.revoke(packet.attemptId);
    assert.equal(bridge.latestUpdate(packet.attemptId), null);
    assert.equal(bridge.authenticate("token-1"), null);
    assert.equal(bridge.task(session.subjectId), null);
    assert.equal(bridge.workspaceRoot(session.subjectId), null);
    assert.throws(
      () => bridge.contextSession(session.subjectId),
      /AGENT_BRIDGE_SESSION_NOT_FOUND/u,
    );
    await assert.rejects(
      bridge.update(session.subjectId, {
        ...update,
        idempotencyKey: "progress-3",
      }),
      /AGENT_BRIDGE_SESSION_NOT_FOUND/u,
    );

    const replacement = await bridge.provision(packet, {
      workspaceRoot: "C:\\project\\attempt-1-replacement",
    });
    assert.equal(bridge.authenticate("token-1"), null);
    assert.deepEqual(bridge.authenticate("token-2"), {
      tenantId: "tenant:local",
      subjectId: replacement.subjectId,
    });
    assert.equal(bridge.latestUpdate(packet.attemptId), null);
    assert.equal(
      bridge.workspaceRoot(replacement.subjectId),
      "C:\\project\\attempt-1-replacement",
    );
  });

  await assertContractCase("P4-69: bridge refuses completion-like or over-broad updates", async () => {
    const bridge = bridgeFixture();
    const session = await bridge.provision(taskPacket());
    await assert.rejects(
      bridge.update(session.subjectId, {
        kind: "done",
        summary: "I declare this complete.",
        idempotencyKey: "done-1",
        artifactRefs: [],
        checkRefs: [],
      }),
      /AGENT_BRIDGE_UPDATE_INVALID/u,
    );
    await assert.rejects(
      bridge.update(session.subjectId, {
        kind: "submission",
        summary: "",
        idempotencyKey: "submit-1",
        artifactRefs: [],
        checkRefs: [],
      }),
      /AGENT_BRIDGE_UPDATE_INVALID/u,
    );
  });

  await assertContractCase("ADR-133: suggestedRespondent is question-only and participates in idempotency", async () => {
    const bridge = bridgeFixture();
    const packet = taskPacket();
    const session = await bridge.provision(packet);
    const question = {
      kind: "question",
      summary: "Which compatibility boundary applies?",
      idempotencyKey: "question-with-hint",
      artifactRefs: [],
      checkRefs: [],
      suggestedRespondent: "agent:compatibility",
    };
    await bridge.update(session.subjectId, question);
    assert.equal(
      bridge.latestUpdate(packet.attemptId).suggestedRespondent,
      "agent:compatibility",
    );
    await assert.rejects(
      bridge.update(session.subjectId, {
        ...question,
        suggestedRespondent: "agent:other",
      }),
      /AGENT_BRIDGE_IDEMPOTENCY_CONFLICT/u,
    );
    await assert.rejects(
      bridge.update(session.subjectId, {
        ...question,
        kind: "blocked",
        idempotencyKey: "blocked-with-hint",
      }),
      /AGENT_BRIDGE_UPDATE_INVALID/u,
    );
  });

  await assertContractCase("FR-RUNTIME-003/004/007: every selectable provider preserves exact attribution through Task bridge provisioning and refresh", async () => {
    const models = {
      "openrouter-api": "~deepseek/deepseek-pro-latest",
      "nvidia-kimi-api": "moonshotai/kimi-k3",
      "ollama-local": "deepseek-v4.1-flash:cloud",
      "claude-code-cli": "sonnet[1m]",
    };
    for (const runtimeKind of PROJECT_RUNTIME_KINDS) {
      const bridge = bridgeFixture();
      const packet = {
        ...taskPacket(),
        runtimeKind,
        configuredModel: models[runtimeKind] ?? "selected-model",
        executorId: `executor:acp-runtime:${runtimeKind}`,
      };

      const session = await bridge.provision(packet, {
        workspaceRoot: "C:\\project\\provider-attempt",
        continuity: {
          attemptVersion: 1,
          assignmentGeneration: 7,
          leaseId: "lease:provider-1",
          leaseGeneration: 7,
          fence: 7,
        },
      });

      assert.deepEqual(bridge.task(session.subjectId), packet);
      assert.equal(
        bridge.workspaceRoot(session.subjectId),
        "C:\\project\\provider-attempt",
      );
      assert.deepEqual(bridge.workingSetSession(session.subjectId), {
        packet,
        workspaceRoot: "C:\\project\\provider-attempt",
        continuity: {
          attemptVersion: 1,
          assignmentGeneration: 7,
          leaseId: "lease:provider-1",
          leaseGeneration: 7,
          fence: 7,
        },
        contextReceipt: {
          receiptId: `receipt:${packet.task.workItemId}:${packet.task.workItemVersion}`,
          receiptHash: "a".repeat(64),
        },
      });
      await assert.doesNotReject(bridge.refresh(packet));
      assert.deepEqual(bridge.task(session.subjectId), packet);
      for (const invalid of [
        { runtimeKind: "unknown-provider" },
        { runtimeKind: undefined },
        { configuredModel: undefined },
        { configuredModel: "" },
        { configuredModel: "a".repeat(129) },
        { configuredModel: "model with spaces" },
      ]) {
        await assert.rejects(bridge.refresh({ ...packet, ...invalid }), /AGENT_BRIDGE_ATTEMPT_REFRESH_INVALID/u);
        await assert.rejects(bridgeFixture().provision({ ...packet, ...invalid }), /AGENT_BRIDGE_PACKET_INVALID/u);
      }
      assert.deepEqual(bridge.task(session.subjectId), packet, "rejected refresh preserves the saved selection");
    }
  });

  await assertContractCase("PM-125: a consultant-created child Task becomes the session update target", async () => {
    const appended = [];
    const bridge = new AgentBridgeService({
      tenantId: "tenant:local",
      contextReceipts: contextReceiptFixture(),
      capabilities: {
        issue: () => ({ bearerToken: "token", tokenDigest: "digest" }),
        matches: (candidate, expected) =>
          candidate === "token" && expected === "digest",
      },
      updates: {

        /** Capture child-Task updates after binding. */
        async append(input) {
          appended.push(structuredClone(input));
          return { eventRef: "event:task-update" };
        },
      },
    });
    const feature = featurePacket();
    const session = await bridge.provision(feature);
    await assert.rejects(
      bridge.update(session.subjectId, {
        kind: "progress",
        summary: "Starting work directly on the Feature.",
        idempotencyKey: "feature-progress-1",
        artifactRefs: [],
        checkRefs: [],
      }),
      /AGENT_BRIDGE_CHILD_TASK_REQUIRED/u,
    );
    assert.throws(
      () => bridge.executionTask(session.subjectId),
      /AGENT_BRIDGE_CHILD_TASK_REQUIRED/u,
    );
    const bound = bridge.bindTask(session.subjectId, childTaskState());
    assert.equal(bound.task.workItemId, "task:board-ui");
    assert.equal(bound.task.workItemKey, "TASK-BOARD-UI");
    assert.equal(bound.task.scope.taskId, "task:board-ui");
    assert.equal(bound.task.scope.workKind, "implementation");
    assert.equal(bound.resolved.objective, "Implement the responsive board.");
    assert.ok(bound.task.constraints.includes("work-item-scope:task"));
    assert.ok(bound.task.constraints.includes("work-item-kind:implementation"));
    assert.equal(bound.task.managerTask.action, "verifyPreview");
    assert.deepEqual(bound.task.executionContract, {
      action: "work",
      acceptanceCriteria: ["The responsive board works."],
      evidenceRequirements: ["Return the board acceptance evidence."],
      stopCondition: "Submit after the board checks pass.",
    });
    assert.equal(bound.task.executionContractAuthor, "consultant");
    assert.equal(
      bridge.executionTask(session.subjectId).task.workItemId,
      "task:board-ui",
    );

    const receipt = await bridge.update(session.subjectId, {
      kind: "progress",
      summary: "The responsive board is implemented.",
      idempotencyKey: "task-progress-1",
      artifactRefs: [],
      checkRefs: [],
    });
    assert.equal(receipt.workItemId, "task:board-ui");
    assert.equal(appended[0].packet.task.workItemId, "task:board-ui");
    assert.equal(
      bridge.latestUpdate(feature.attemptId).task.workItemId,
      "task:board-ui",
    );

    await bridge.refresh(feature);
    assert.equal(bridge.latestUpdate(feature.attemptId), null);
    assert.deepEqual(bridge.authenticate("token"), {
      tenantId: "tenant:local",
      subjectId: session.subjectId,
    });
    assert.throws(
      () => bridge.executionTask(session.subjectId),
      /AGENT_BRIDGE_CHILD_TASK_REQUIRED/u,
      "the same capability can return only to its canonical parent Feature",
    );
    await assert.rejects(
      bridge.refresh({ ...feature, agentId: "agent:other" }),
      /AGENT_BRIDGE_ATTEMPT_REFRESH_INVALID/u,
    );

    await assert.rejects(

      async () => bridge.bindTask(session.subjectId, {
        ...childTaskState(),
        parentId: "feature:other",
      }),
      /AGENT_BRIDGE_TASK_BINDING_INVALID/u,
    );
  });
}
