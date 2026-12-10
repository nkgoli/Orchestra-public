// Verifies durable Manager attention, batching, recovery budgets, and wake decisions.
import { managerSelfRecoveryEpisode } from "../../../dist/application/manager-attention-service.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ManagerAttentionService,
  managerCommandReceiptNeedsDecision,
  managerCommandReceiptAttentionBatch,
  managerSubagentUpdateAttentionBatch,
  managerReviewFailureAttentionOwner,
  projectManagerAttention,
  restartRetiredNotices,
} from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run attention persistence, projection, pagination, and decision-routing contracts. */
export async function verifyContract() {
  /** Hash recovery episode identities and idempotency inputs. */
  const digest = (value) =>
    createHash("sha256").update(value, "utf8").digest("hex");

  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: "correlation-attention-1",
    classification: ["internal"],
  };

  /** Wrap an attention or receipt snapshot in a project-feed event. */
  function projectionEvent(type, id, payload) {
    return {
      id: `event:${id}`,
      schema: payload.type,
      tenantId: "tenant-1",
      aggregate: { type, id, sequence: 1 },
      projectFeed: { projectId: "project-1", position: "1" },
      occurredAt: "2026-09-04T10:00:00.000Z",
      recordedAt: "2026-09-04T10:00:00.001Z",
      actor: { kind: "service", id: "orchestra-sidecar" },
      correlationId: "correlation-1",
      classification: ["internal"],
      payload,
    };
  }

  /** Build the service over caller-selected durable events. */
  function fixture(events = new FakeEventStore()) {
    let sequence = 0;
    return new ManagerAttentionService({
      events,
      clock: { now: () => `2026-08-05T10:00:0${sequence}.000Z` },
      eventIds: { nextId: () => `event-${sequence += 1}` },
      digest,
    });
  }

  await assertContractCase("PM-124/FR-RUNTIME-008: reply reconciliation survives restart and exact retries preserve consumption and completed result custody", async () => {
    const events = new FakeEventStore(), writer = fixture(events);
    const replyReconciliation = { rootSourceMessageId: "project-handoff:source", resultMessageId: "completed-result", afterHumanMessageId: "human:latest", afterConversationMessageId: "manager:latest" };
    const input = { sourceId: "reconcile:completed-result", sourceKind: "replyReconciliation", sessionKind: "human", replyReconciliation };
    const pending = await writer.recordPending(input, authority);
    assert.equal(pending.sessionKind, "human");
    assert.deepEqual(pending.replyReconciliation, replyReconciliation);
    const restarted = fixture(events);
    assert.deepEqual(await restarted.read({ ...authority, sourceId: input.sourceId }), pending);
    await restarted.consume(input.sourceId, authority);
    const replay = { ...input, replyReconciliation: { resultMessageId: "completed-result", afterConversationMessageId: "manager:latest", afterHumanMessageId: "human:latest", rootSourceMessageId: "project-handoff:source" } };
    assert.equal((await restarted.recordPending(replay, authority)).status, "consumed");
    assert.equal((await restarted.reconcilePending(replay, authority)).state.status, "consumed");
    for (const key of ["rootSourceMessageId", "resultMessageId", "afterHumanMessageId", "afterConversationMessageId"]) {
      const changed = { ...input, replyReconciliation: { ...replyReconciliation, [key]: "different" } };
      await assert.rejects(restarted.recordPending(changed, authority), /MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT/u);
      await assert.rejects(restarted.reconcilePending(changed, authority), /MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT/u);
    }
    const recreated = await restarted.reconcilePending({ ...input, sourceId: "reconcile:missing" }, authority);
    assert.equal(recreated.outcome, "recreated");
    assert.deepEqual(recreated.state.replyReconciliation, replyReconciliation);
  });

  await assertContractCase("PM-124/NFR-SEC-001: reply reconciliation requires safe exact coordinates and a human-session delivery", async () => {
    const service = fixture(), input = { sourceId: "reconcile:result", sourceKind: "replyReconciliation", sessionKind: "human",
      replyReconciliation: { rootSourceMessageId: "source", resultMessageId: "result" } };
    for (const changed of [{ sessionKind: undefined }, { sessionKind: "project" }, { replyReconciliation: undefined },
      { sourceKind: "humanMessage" }, { replyReconciliation: null }, { replyReconciliation: { ...input.replyReconciliation, resultMessageId: "../path" } },
      { replyReconciliation: { ...input.replyReconciliation, afterHumanMessageId: " " } },
      { replyReconciliation: { ...input.replyReconciliation, afterConversationMessageId: "bad\ncoordinate" } }]) {
      await assert.rejects(service.recordPending({ ...input, ...changed }, authority), /MANAGER_ATTENTION_REPLY_RECONCILIATION_INVALID/u);
      await assert.rejects(service.reconcilePending({ ...input, ...changed }, authority), /MANAGER_ATTENTION_REPLY_RECONCILIATION_INVALID/u);
    }
    assert.equal(await service.read({ ...authority, sourceId: input.sourceId }), undefined, "invalid delivery never persists a wake-up");
  });

  await assertContractCase("ADR-373/447/PM-124/FR-RUNTIME-008: the latest failed review owns newly observed siblings without borrowing original or legacy coverage", async () => {
    const coverage = sourceId => ({ contextReceiptId: `context:${sourceId}`, contextReceiptHash: "a".repeat(64), sources: [
      { sourceId, workItemId: `task:${sourceId}`, workItemVersion: 7, submissionId: `submission:${sourceId}` },
    ] });
    const state = (sourceId, status, shown) => ({ sourceId, status, sourceKind: "managerTurnFailure", managerTurnFailure: {
      attentionSourceId: sourceId, sourceMessageId: "original-result", reasonCode: "PROVIDER_RATE_LIMITED",
      ...(shown === undefined ? {} : { reviewCoverage: shown }),
    } });
    const old = state("failure:first", "consumed", coverage("first-sibling"));
    const latest = state("failure:continuation", "pending", coverage("new-sibling"));
    const pending = { pending: [old, latest, state("failure:legacy", "pending")] };
    assert.equal(managerReviewFailureAttentionOwner(pending, "new-sibling"), "failure:continuation",
      "a continuation's new exact coverage is retained even when the original review never saw this result");
    assert.equal(managerReviewFailureAttentionOwner(pending, "first-sibling"), undefined, "a consumed older failure owns no delivery");
    assert.equal(managerReviewFailureAttentionOwner(pending, "unrelated-new-result"), undefined, "new results remain independent");
    assert.equal(managerReviewFailureAttentionOwner({ pending: [state("legacy", "pending")] }, "first-sibling"), undefined,
      "a shared original source without immutable coverage never implies retry ownership");
  });

  await assertContractCase("ADR-447/PM-124/FR-RUNTIME-008: prepared review coverage survives restart and cannot acknowledge a later submission", async () => {
    const events = new FakeEventStore(), writer = fixture(events);
    const submission = (sourceId, workItemId) => ({ sourceId, sourceKind: "consultantUpdate", consultantUpdate: {
      authorId: "builder", workItemId, kind: "submission", summary: "The result is ready.", artifactRefs: [], checkRefs: [],
      evidenceRefs: [], risks: [], committedAt: "2026-10-27T10:00:00.000Z",
    } });
    const first = submission("first-result", "task:first"), sibling = submission("sibling-result", "task:sibling");
    await writer.recordPending(first, authority);
    await writer.reconcilePending(sibling, authority);
    const coverage = { contextReceiptId: "context:review-1", contextReceiptHash: "a".repeat(64), sources: [
      { sourceId: first.sourceId, workItemId: "task:first", workItemVersion: 7, submissionId: "submission:first" },
      { sourceId: sibling.sourceId, workItemId: "task:sibling", workItemVersion: 9, submissionId: "submission:sibling" },
    ] };
    const recorded = await writer.recordReviewCoverage(first.sourceId, coverage, authority);
    assert.equal(recorded.status, "pending", "preparing delivery never acknowledges the review or closes work");
    assert.deepEqual(recorded.reviewCoverage, coverage);
    assert.equal((await writer.recordReviewCoverage(first.sourceId, structuredClone(coverage), authority)).version, recorded.version,
      "preparing the same exact context is idempotent");
    const restarted = fixture(events);
    const retained = await restarted.read({ ...authority, sourceId: first.sourceId });
    assert.deepEqual(retained.reviewCoverage, coverage, "a committed reply can recover the exact original coverage");
    const newer = submission("sibling-new-result", "task:sibling");
    await restarted.recordPending(newer, authority);
    for (const observed of retained.reviewCoverage.sources) await restarted.consume(observed.sourceId, authority);
    assert.equal((await restarted.recordPending(sibling, authority)).status, "consumed", "late original delivery never reopens an answered notification");
    assert.equal((await restarted.read({ ...authority, sourceId: newer.sourceId })).status, "pending", "a new submission remains decision-bearing");
    const expanded = { ...coverage, contextReceiptId: "context:later", sources: [...coverage.sources,
      { sourceId: newer.sourceId, workItemId: "task:sibling", workItemVersion: 14, submissionId: "submission:later" }] };
    assert.deepEqual((await restarted.recordReviewCoverage(first.sourceId, expanded, authority)).reviewCoverage, coverage,
      "a consumed reply's coverage cannot silently expand on recovery");
    await assert.rejects(() => restarted.recordReviewCoverage(newer.sourceId, { ...coverage, contextReceiptHash: "untrusted" }, authority), /MANAGER_REVIEW_COVERAGE_INVALID/u);
    await assert.rejects(() => restarted.recordReviewCoverage(newer.sourceId, { ...coverage, sources: [coverage.sources[0], coverage.sources[0]] }, authority), /MANAGER_REVIEW_COVERAGE_INVALID/u);
    await assert.rejects(() => restarted.recordReviewCoverage(newer.sourceId, coverage, { ...authority, projectId: "other-project" }), /MANAGER_ATTENTION_NOT_FOUND/u);
    await assert.rejects(() => restarted.recordReviewCoverage(newer.sourceId, coverage, { ...authority, tenantId: "other-tenant" }), /MANAGER_ATTENTION_NOT_FOUND/u);
  });

  await assertContractCase("FR-RUNTIME-008/NFR-PERF-001/NFR-SEC-001: attention and receipt lookups exclude unrelated activity before reading while retaining exact project and tenant scope", async () => {
    const source = new FakeEventStore(), writer = fixture(source);
    await writer.recordPending({ sourceId: "visible-pending", sourceKind: "humanMessage" }, authority);
    await writer.recordPending({ sourceId: "already-delivered", sourceKind: "humanMessage" }, authority);
    await writer.consume("already-delivered", authority);
    const receipt = await writer.recordCommandReceipt({ sourceId: "typed-decision", clientRef: "select-output", action: "outputPromote",
      workItemId: "task:producer", status: "committed", expectedVersion: 0, currentVersion: 1, reason: "Recorded output selection." }, authority);
    await writer.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, authority);
    await writer.recordPending({ sourceId: "foreign-project", sourceKind: "humanMessage" }, { ...authority, projectId: "project-other" });
    await writer.recordPending({ sourceId: "foreign-tenant", sourceKind: "humanMessage" }, { ...authority, tenantId: "tenant-other" });
    const scope = { tenantId: authority.tenantId, projectId: authority.projectId };
    const expected = await writer.pending(scope);
    const noise = Array.from({ length: 128 }, (_, index) => ({
      tenantId: scope.tenantId, projectFeed: { projectId: scope.projectId, position: String(index + 1000) },
      aggregate: { type: "agent-public-activity-observation", id: `noise-${index}` },
      get payload() { assert.fail("activity bodies must never enter attention or receipt readers"); },
    }));
    const reads = [], delivered = [], all = [...source.events, ...noise];
    const reader = fixture({
      async readProjectFeed(request) {
        assert.ok(["manager_attention", "manager_command_receipt"].includes(request.aggregateType), "the store must receive the exact aggregate selection");
        reads.push(request.aggregateType);
        const events = all.filter(event => event.tenantId === request.tenantId && event.projectFeed?.projectId === request.projectId && event.aggregate.type === request.aggregateType);
        delivered.push(...events);
        return { events, ...(events.length ? { nextAfter: events.at(-1).projectFeed.position } : {}) };
      },
    });
    assert.deepEqual(await reader.pending(scope), expected);
    assert.deepEqual(reads.splice(0), ["manager_attention"]);
    assert.deepEqual(await reader.recentCommandReceipts({ ...scope, limit: 1 }), [receipt]);
    assert.deepEqual(reads.splice(0), ["manager_command_receipt"]);
    assert.deepEqual(await reader.pendingCommandReceipts(scope), [receipt]);
    assert.deepEqual(reads.splice(0), ["manager_attention", "manager_command_receipt"]);
    assert.deepEqual((await reader.pending({ ...scope, projectId: "project-other" })).map(value => value.sourceId), ["foreign-project"]);
    assert.deepEqual((await reader.pending({ ...scope, tenantId: "tenant-other" })).map(value => value.sourceId), ["foreign-tenant"]);
    assert.equal(delivered.some(event => event.aggregate.type === "agent-public-activity-observation"), false);
  });

  await assertContractCase("P10DUALAGENT-02/ADR-393: a human decision records the session that acts on it, and a retry without one still matches", async () => {
    const service = fixture();
    const decision = await service.reconcilePending({ sourceId: "decision-1", sourceKind: "humanMessage", sessionKind: "project" }, authority);
    assert.deepEqual([decision.outcome, decision.state.sessionKind], ["recreated", "project"]);
    assert.equal((await service.read({ tenantId: authority.tenantId, projectId: authority.projectId, sourceId: "decision-1" })).sessionKind, "project",
      "the session survives a restart with the record");
    const repeated = await service.reconcilePending({ sourceId: "decision-1", sourceKind: "humanMessage", sessionKind: "project" }, authority);
    assert.deepEqual([repeated.outcome, repeated.state.version], ["existing", decision.state.version], "recording the same decision again changes nothing");
    assert.equal((await service.recordPending({ sourceId: "decision-1", sourceKind: "humanMessage" }, authority)).version, decision.state.version,
      "a retry that names no session matches the recorded decision");
    const message = await service.recordPending({ sourceId: "message-1", sourceKind: "humanMessage" }, authority);
    assert.equal(message.sessionKind, undefined, "a plain message names no session; its kind decides it");
  });

  await assertContractCase("PM-124/125: self-assigned failure attention is durable and bounded without hiding new direction", async () => {
    const events = new FakeEventStore();
    let service = fixture(events);
    const task = { id: "self-task", projectId: authority.projectId, lifecycle: "IN_PROGRESS", assignmentGeneration: 1,
      assignments: [{ active: true, owner: { kind: "agent", id: "lead" } }], executionContract: {}, submissions: [], evidence: [] };
    const project = { id: authority.projectId, team: { manager: { id: "lead", runtimeKind: "openrouter-api", configuredModel: "chosen" }, consultants: [] } };
    const update = { authorId: "lead", workItemId: task.id, kind: "blocked", summary: "Cannot continue", committedAt: "2026-09-17T00:00:00.000Z" };
    const source = await service.recordPending({ sourceId: "failure-1", sourceKind: "consultantUpdate", consultantUpdate: update }, authority);
    const input = { attention: source, project, task, humanSourceId: "human-1", headCommit: "a".repeat(40) };
    const episode = managerSelfRecoveryEpisode(input);
    assert.ok(episode);
    assert.equal(managerSelfRecoveryEpisode({ ...input, task: { ...task, assignmentGeneration: 7 },
      attention: { ...source, sourceId: "new-attempt", consultantUpdate: { ...update, summary: "Same obstacle, different prose" } } }), episode);
    for (const change of [{ humanSourceId: "human-2" }, { headCommit: "b".repeat(40) },
      { task: { ...task, evidence: [{ id: "evidence:new" }] } },
      { project: { ...project, team: { ...project.team, manager: { ...project.team.manager, configuredModel: "changed" } } } }]) {
      assert.notEqual(managerSelfRecoveryEpisode({ ...input, ...change }), episode);
    }
    for (const change of [{ task: { ...task, projectId: "other" } }, { task: { ...task, lifecycle: "CLOSED" } },
      { task: { ...task, executionContract: { humanDirection: {} } } },
      { attention: { ...source, consultantUpdate: { ...update, authorId: "consultant" } } },
      { attention: { ...source, consultantUpdate: { ...update, kind: "question" } } }]) {
      assert.equal(managerSelfRecoveryEpisode({ ...input, ...change }), undefined);
    }
    for (let attempt = 1; attempt <= 5; attempt++) {
      const sourceId = `failure-${attempt}`;
      await service.recordPending({ sourceId, sourceKind: "consultantUpdate", consultantUpdate: update }, authority);
      const state = await service.admitSelfRecovery(sourceId, task.id, digest(episode), authority);
      assert.equal(state.automaticRecovery.delivery, attempt <= 2 ? "wake" : "held");
      assert.equal(state.automaticRecovery.ordinal, attempt);
      assert.deepEqual(await service.admitSelfRecovery(sourceId, task.id, "different-epoch", authority), state,
        "duplicate delivery of the same source never spends or resets a wakeup");
      if (attempt <= 2) await service.consume(sourceId, authority);
      service = fixture(events); // no process-local retry budget
    }
    assert.equal((await service.pending(authority)).length, 3, "held failures remain visible, not falsely consumed");
    const newSource = await service.recordPending({ sourceId: "new-human-failure", sourceKind: "consultantUpdate", consultantUpdate: update }, authority);
    const fresh = managerSelfRecoveryEpisode({ ...input, attention: newSource, humanSourceId: "human-2" });
    assert.equal((await service.admitSelfRecovery(newSource.sourceId, task.id, digest(fresh), authority)).automaticRecovery.delivery, "wake");
    const activation = { ...source, consultantUpdate: undefined, workActivationFailure: { workItemId: task.id, agentId: "lead", reasonCode: "PROVIDER_UNAVAILABLE" } };
    const activationEpisode = managerSelfRecoveryEpisode({ ...input, attention: activation });
    assert.ok(activationEpisode);
    assert.notEqual(managerSelfRecoveryEpisode({ ...input, attention: { ...activation,
      workActivationFailure: { ...activation.workActivationFailure, reasonCode: "AUTHENTICATION_FAILED" } } }), activationEpisode);
  });

  await assertContractCase("P10-06/REQ-112: one retained-event fold supplies every Manager attention input", () => {
    const update = {
      authorId: "agent-c1",
      workItemId: "task-1",
      kind: "question",
      summary: "Need a decision",
      committedAt: "2026-09-04T10:00:00.000Z",
    };
    const pending = {
      attentionId: "attention-1",
      projectId: "project-1",
      sourceId: "receipt-1",
      sourceKind: "commandReceipt",
      status: "pending",
      version: 1,
      recordedAt: "2026-09-04T10:00:00.000Z",
      consultantUpdate: update,
      managerTurnFailure: {
        attentionSourceId: "attention-1",
        sourceMessageId: "message-1",
        reasonCode: "PROVIDER_UNAVAILABLE",
        failedAt: "2026-09-04T10:00:00.000Z",
      },
    };
    const receipt = {
      receiptId: "receipt-1",
      projectId: "project-1",
      sourceId: "message-1",
      clientRef: "client-1",
      action: "start",
      workItemId: "task-1",
      status: "rejected",
      expectedVersion: 1,
      reasonCode: "VERSION_CONFLICT",
      reason: "The Task changed before start.",
      committedAt: "2026-09-04T10:00:01.000Z",
    };
    const result = projectManagerAttention([
      projectionEvent("manager_attention", "attention-1", {
        type: "orchestra.manager-attention.changed.v1",
        snapshot: pending,
      }),
      projectionEvent("manager_command_receipt", "receipt-1", {
        type: "orchestra.manager-command-receipt.recorded.v1",
        receipt,
      }),
    ]);

    assert.deepEqual(result.pending, [pending]);
    assert.deepEqual(result.consultantUpdates, [update]);
    assert.deepEqual(result.commandReceipts, [receipt]);
    assert.deepEqual(result.managerTurnFailures, [pending.managerTurnFailure]);
    assert.deepEqual(result.consultantResponseFailures, []);
    assert.deepEqual(result.workActivationFailures, []);
    const consumed = { ...pending, status: "consumed", version: 2 };
    const restored = projectManagerAttention([
      projectionEvent("manager_attention", "attention-1", { type: "orchestra.manager-attention.changed.v1", snapshot: pending }),
      projectionEvent("manager_attention", "attention-1", { type: "orchestra.manager-attention.changed.v1", snapshot: consumed }),
    ]);
    assert.deepEqual(restored.states, [consumed], "PM-133 internal reconciliation retains consumed delivery truth");
    assert.deepEqual(restored.consultantUpdates, [], "consumed history never returns to the Manager prompt");
  });

  await assertContractCase("PM-124/125: receipt grouping preserves decision, project, human and failure boundaries", () => {
    /** Build a rejected command receipt for batching cases. */
    const receipt = (receiptId, sourceId = "decision:one", projectId = "project-1", decisionAuthority = "manager") => ({
      receiptId, sourceId, projectId, decisionAuthority, clientRef: receiptId, action: "close", workItemId: `task:${receiptId}`,
      status: "rejected", expectedVersion: 2, currentVersion: 3, reasonCode: "VERSION_CONFLICT",
      reason: "The version changed.", committedAt: "2026-09-15T00:00:00.000Z",
    });
    /** Build a pending attention state linked to a command receipt. */
    const state = (sourceId, projectId = "project-1") => ({ attentionId: sourceId, projectId, sourceId,
      sourceKind: "commandReceipt", status: "pending", version: 1, recordedAt: "2026-09-15T00:00:00.000Z" });
    const receipts = [receipt("one"), receipt("two"), receipt("other-decision", "decision:two"),
      receipt("other-project", "decision:one", "project-2"), receipt("human", "decision:one", "project-1", "human")];
    const states = receipts.map(item => state(item.receiptId, item.projectId));
    /** Fold receipts plus optional attention changes into the Manager projection. */
    const fold = extra => projectManagerAttention([
      ...receipts.map(item => projectionEvent("manager_command_receipt", item.receiptId,
        { type: "orchestra.manager-command-receipt.recorded.v1", receipt: item })),
      ...[...states, ...extra].map(item => projectionEvent("manager_attention", item.attentionId,
        { type: "orchestra.manager-attention.changed.v1", snapshot: item })),
    ]);
    assert.deepEqual(managerCommandReceiptAttentionBatch(fold([]), states[0]), { sourceIds: ["one", "two"], failurePending: false });
    assert.equal(managerCommandReceiptAttentionBatch(fold([]), states.at(-1)), undefined);
    const failed = { ...state("failure"), sourceKind: "managerTurnFailure", managerTurnFailure: {
      attentionSourceId: "failure", sourceMessageId: "one", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", failedAt: "2026-09-15T00:00:00.000Z",
    } };
    const restored = fold([{ ...states[0], status: "consumed", version: 2 }, failed]);
    assert.deepEqual(managerCommandReceiptAttentionBatch(restored, states[1]), { sourceIds: ["two"], failurePending: true });
    assert.ok(restored.commandReceipts.some(item => item.receiptId === "one"), "the causative receipt remains available for explicit failure recovery");
    const settled = fold([{ ...states[0], status: "consumed", version: 2 }, { ...states[1], status: "consumed", version: 2 },
      { ...failed, status: "consumed", version: 2 }]);
    assert.deepEqual(managerCommandReceiptAttentionBatch(settled, states[0]), { sourceIds: [], failurePending: false });
    assert.ok(!settled.commandReceipts.some(item => item.receiptId === "one"), "consumed receipt history is internal delivery metadata only");
  });

  await assertContractCase("ADR-395/PM-124: subagents' questions and blockers share one turn; a failed one and the Agent's own keep theirs", () => {
    /** Build a pending update from one author in one project. */
    const update = (sourceId, kind, authorId = "worker.sub-1", projectId = "project-1") => ({ attentionId: sourceId, projectId, sourceId,
      sourceKind: "consultantUpdate", status: "pending", version: 1, recordedAt: "2026-10-12T00:00:00.000Z",
      consultantUpdate: { authorId, workItemId: `task:${sourceId}`, kind, summary: "Needs a decision.", artifactRefs: [], checkRefs: [],
        evidenceRefs: [], risks: [], committedAt: "2026-10-12T00:00:00.000Z" } });
    const states = [update("q1", "question"), update("b1", "blocked", "tester.sub-2"), update("q2", "question"),
      update("own", "blocked", "lead"), update("result", "submission"), update("elsewhere", "question", "worker.sub-1", "project-2")];
    const failure = { attentionId: "failure", projectId: "project-1", sourceId: "failure", sourceKind: "managerTurnFailure",
      status: "pending", version: 1, recordedAt: "2026-10-12T00:00:00.000Z", managerTurnFailure: { attentionSourceId: "failure",
        sourceMessageId: "q2", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", failedAt: "2026-10-12T00:00:00.000Z" } };
    /** Fold the updates plus optional changes into the Agent's attention projection. */
    const fold = extra => projectManagerAttention([...states, ...extra].map(item => projectionEvent("manager_attention", item.attentionId,
      { type: "orchestra.manager-attention.changed.v1", snapshot: item })));
    assert.deepEqual(managerSubagentUpdateAttentionBatch(fold([]), states[0], "lead"), ["q1", "b1", "q2"]);
    // A question whose own turn failed waits for that turn's continuation, which still takes it.
    assert.deepEqual(managerSubagentUpdateAttentionBatch(fold([failure]), states[0], "lead"), ["q1", "b1"]);
    assert.deepEqual(managerSubagentUpdateAttentionBatch(fold([failure]), states[2], "lead"), ["q1", "b1", "q2"]);
    // The Agent's own blocked Task keeps its turn and recovery budget; results are not questions.
    assert.equal(managerSubagentUpdateAttentionBatch(fold([]), states[3], "lead"), undefined);
    assert.equal(managerSubagentUpdateAttentionBatch(fold([]), states[4], "lead"), undefined);
    // One an earlier turn took leaves the batch.
    assert.deepEqual(managerSubagentUpdateAttentionBatch(fold([{ ...states[1], status: "consumed", version: 2 }]), states[0], "lead"),
      ["q1", "q2"]);
  });

  await assertContractCase("PM-125: pending Project Lead attention survives service reconstruction", async () => {
    const events = new FakeEventStore();
    const first = fixture(events);

    const recorded = await first.recordPending(
      { sourceId: "message-consultant-1", sourceKind: "consultantUpdate" },
      authority,
    );
    const repeated = await first.recordPending(
      { sourceId: "message-consultant-1", sourceKind: "consultantUpdate" },
      authority,
    );

    assert.equal(repeated.attentionId, recorded.attentionId);
    assert.equal(events.events.length, 1);
    assert.deepEqual(await fixture(events).pending(authority), [recorded]);
  });

  await assertContractCase("P10RT-07/NFR-REL-003: redelivered failure retains its first timestamp and consumption", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const input = {
      sourceId: "failure-original-turn", sourceKind: "managerTurnFailure",
      managerTurnFailure: {
        attentionSourceId: "failure-original-turn", sourceMessageId: "human-message",
        reasonCode: "PERSISTENT_BACKEND_PROTOCOL_FAILURE", correctionAttemptsUsed: 0,
        sessionKind: "project", answersHuman: true,
        failedAt: "2026-09-05T05:00:00.000Z",
      },
    };
    const first = await service.recordPending(input, authority);
    const exactSource = { ...authority, sourceId: input.sourceId };
    assert.deepEqual(await fixture(events).read(exactSource), first);
    assert.equal(await service.read({ ...exactSource, sourceId: "different-source" }), undefined);
    assert.equal(await service.read({ ...exactSource, projectId: "different-project" }), undefined);
    assert.equal(await service.read({ ...exactSource, tenantId: "different-tenant" }), undefined);
    const replay = { ...input, managerTurnFailure: {
      ...input.managerTurnFailure, failedAt: "2026-09-05T05:01:00.000Z",
    } };
    assert.deepEqual(await fixture(events).recordPending(replay, authority), first);
    assert.equal(events.events.length, 1);
    await service.consume(input.sourceId, authority);
    const consumed = await fixture(events).recordPending(replay, authority);
    assert.equal(consumed.status, "consumed");
    assert.deepEqual(await fixture(events).read(exactSource), consumed);
    assert.equal(consumed.managerTurnFailure.failedAt, input.managerTurnFailure.failedAt);
    assert.equal(events.events.length, 2);
    for (const changed of [
      { reasonCode: "PERSISTENT_BACKEND_CONFIGURATION_INVALID" },
      { sourceMessageId: "different-message" }, { correctionAttemptsUsed: 1 },
      { failureDetail: "Different failure detail" },
      { sessionKind: "human" },
    ]) {
      await assert.rejects(service.recordPending({ ...replay, managerTurnFailure: {
        ...replay.managerTurnFailure, ...changed,
      } }, authority), /MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT/u);
    }
  });

  await assertContractCase("PM-124/PM-127: project handoffs retain human provenance and exact replay across restart", async () => {
    const events = new FakeEventStore(), first = fixture(events);
    const handoff = { sourceId: "handoff:human-message", sourceKind: "projectHandoff",
      projectHandoff: { sourceMessageId: "human-message", summary: "Implement the requested change" } };
    const recorded = await first.recordPending(handoff, authority);
    assert.deepEqual(recorded.projectHandoff, handoff.projectHandoff);
    assert.deepEqual(await fixture(events).pending(authority), [recorded]);
    assert.deepEqual(await fixture(events).recordPending(handoff, authority), recorded);
    assert.equal(events.events.length, 1, "handoff acknowledgement loss cannot create another request");
    await first.consume(handoff.sourceId, authority);
    const replay = await fixture(events).recordPending(handoff, authority);
    assert.equal(replay.status, "consumed");
    assert.deepEqual(await fixture(events).pending(authority), []);
    for (const change of [{ sourceMessageId: "another-human-message" }, { summary: "Different request" }]) {
      await assert.rejects(fixture(events).recordPending({ ...handoff, projectHandoff: { ...handoff.projectHandoff, ...change } }, authority),
        /MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT/u);
    }
    const recovered = await fixture(events).reconcilePending(handoff, authority);
    assert.equal(recovered.outcome, "existing");
    assert.equal(recovered.state.status, "consumed", "startup reconciliation preserves delivery state");
  });

  await assertContractCase("P10RT-07/NFR-REL-003: racing identical failures preserve one durable attention", async () => {
    const events = new FakeEventStore();
    const services = [0, 1].map((index) => new ManagerAttentionService({
      events, clock: { now: () => `2026-09-05T05:00:0${index}.000Z` },
      eventIds: { nextId: () => `race-${index}` }, digest,
    }));
    const results = await Promise.all(services.map((service, index) => service.recordPending({
      sourceId: "failure-race", sourceKind: "managerTurnFailure",
      managerTurnFailure: {
        attentionSourceId: "failure-race", sourceMessageId: "human-message",
        reasonCode: "PERSISTENT_BACKEND_PROTOCOL_FAILURE", correctionAttemptsUsed: 0,
        failedAt: `2026-09-05T05:00:0${index}.000Z`,
      },
    }, authority)));
    assert.deepEqual(results[0], results[1]);
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("PM-125/NFR-REL-001: restart reconciliation preserves an older attention payload shape", async () => {
    const events = new FakeEventStore();
    const first = fixture(events);
    const recorded = await first.recordPending(
      {
        sourceId: "message-consultant-legacy-shape",
        sourceKind: "consultantUpdate",
        consultantUpdate: {
          authorId: "agent-eli",
          workItemId: "task-1",
          kind: "submission",
          summary: "Candidate submitted.",
          committedAt: "2026-08-05T10:00:00.000Z",
        },
      },
      authority,
    );

    const reconciled = await fixture(events).reconcilePending(
      {
        sourceId: "message-consultant-legacy-shape",
        sourceKind: "consultantUpdate",
        consultantUpdate: {
          authorId: "agent-eli",
          workItemId: "task-1",
          kind: "submission",
          summary: "Candidate submitted.",
          artifactRefs: [],
          checkRefs: [],
          evidenceRefs: [],
          risks: [],
          committedAt: "2026-08-05T10:00:00.000Z",
        },
      },
      authority,
    );

    assert.deepEqual(reconciled, { state: recorded, outcome: "existing" });
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("PM-124/NFR-REL-001: restart reconciliation recreates missing attention exactly once", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const input = {
      sourceId: "message-consultant-recreated",
      sourceKind: "consultantUpdate",
      consultantUpdate: {
        authorId: "agent-eli",
        workItemId: "task-1",
        kind: "blocked",
        summary: "A decision is required.",
        committedAt: "2026-08-05T10:00:00.000Z",
      },
    };

    const recreated = await service.reconcilePending(input, authority);
    const repeated = await fixture(events).reconcilePending(input, authority);

    assert.equal(recreated.outcome, "recreated");
    assert.equal(recreated.state.status, "pending");
    assert.deepEqual(repeated, { state: recreated.state, outcome: "existing" });
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("PM-124/NFR-REL-001: restart reconciliation does not reuse a source with changed semantics", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    await service.recordPending(
      { sourceId: "message-kind-conflict", sourceKind: "humanMessage" },
      authority,
    );

    await assert.rejects(
      service.reconcilePending(
        {
          sourceId: "message-kind-conflict",
          sourceKind: "consultantUpdate",
        },
        authority,
      ),
      /MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT/,
    );
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("PM-125: consultant attention preserves typed update metadata without parsing chat prose", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const consultantUpdate = {
      authorId: "agent-eli",
      workItemId: "task-1",
      kind: "blocked",
      summary: "Preview is unavailable.",
      committedAt: "2026-08-05T10:00:00.000Z",
    };
    await service.recordPending(
      {
        sourceId: "message-consultant-typed-1",
        sourceKind: "consultantUpdate",
        consultantUpdate,
      },
      authority,
    );

    assert.deepEqual(
      await fixture(events).recentConsultantUpdates({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [consultantUpdate],
    );
  });

  await assertContractCase("ADR-133: Manager attention preserves a question hint but grants it no other shape", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const consultantUpdate = {
      authorId: "agent-eli",
      workItemId: "task-1",
      kind: "question",
      summary: "Which compatibility boundary applies?",
      suggestedRespondent: "agent-compatibility",
      committedAt: "2026-08-05T10:00:00.000Z",
    };
    await service.recordPending({
      sourceId: "message-question-hint",
      sourceKind: "consultantUpdate",
      consultantUpdate,
    }, authority);
    assert.deepEqual(
      await fixture(events).pendingConsultantUpdates({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
      }),
      [consultantUpdate],
    );
    await assert.rejects(
      service.recordPending({
        sourceId: "message-blocked-hint",
        sourceKind: "consultantUpdate",
        consultantUpdate: { ...consultantUpdate, kind: "blocked" },
      }, authority),
      /MANAGER_ATTENTION_SUGGESTED_RESPONDENT_INVALID/u,
    );
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("P6-82/PM-124: failed consultant response delivery remains typed Project Lead attention", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const consultantResponseFailure = {
      stage: "delivery",
      sourceMessageId: "message-manager-answer-1",
      clientRef: "answer-blocker-1",
      agentId: "agent-eli",
      workItemId: "task-1",
      expectedVersion: 7,
      reasonCode: "MANAGER_CONSULTANT_RESPONSE_OWNER_CHANGED",
    };
    await service.recordPending(
      {
        sourceId: "reconciliation:manager-response:answer-blocker-1",
        sourceKind: "reconciliation",
        consultantResponseFailure,
      },
      authority,
    );

    assert.deepEqual(
      await fixture(events).pendingConsultantResponseFailures({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [consultantResponseFailure],
    );
  });

  await assertContractCase("PM-124: failed Manager turns remain typed facts for the next Project Lead turn", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const managerTurnFailure = {
      attentionSourceId: "manager-turn-failure:message-human-1:abc",
      sourceMessageId: "message-human-1",
      reasonCode: "MANAGER_TURN_DECISION_INVALID_JSON",
      failureDetail: "Unexpected token '}' at position 147",
      correctionAttemptsUsed: 2,
      failedAt: "2026-08-05T10:00:00.000Z",
    };
    await service.recordPending(
      {
        sourceId: managerTurnFailure.attentionSourceId,
        sourceKind: "managerTurnFailure",
        managerTurnFailure,
      },
      authority,
    );

    assert.deepEqual(await fixture(events).pendingManagerTurnFailures({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      limit: 10,
    }), [managerTurnFailure]);
  });

  await assertContractCase("P8-94/PM-124/NFR-REL-001: pending Manager facts page beyond a full project feed", async () => {
    const source = new FakeEventStore();
    const managerTurnFailure = {
      attentionSourceId: "manager-turn-failure:message-after-page:abc",
      sourceMessageId: "message-after-page",
      reasonCode: "MANAGER_TURN_SUBSTRATE_FAILURE",
      failedAt: "2026-08-25T10:00:00.000Z",
    };
    await fixture(source).recordPending(
      {
        sourceId: managerTurnFailure.attentionSourceId,
        sourceKind: "managerTurnFailure",
        managerTurnFailure,
      },
      authority,
    );
    const attentionEvent = source.events[0];
    const firstPage = Array.from({ length: 10_000 }, (_, index) => ({
      ...attentionEvent,
      id: `event-noise-${index + 1}`,
      aggregate: {
        type: "agent-public-activity-observation",
        id: `activity-${index + 1}`,
        sequence: 1,
      },
      projectFeed: {
        projectId: authority.projectId,
        position: String(index + 1),
      },
      payload: {},
    }));
    const calls = [];
    const pagedEvents = {

      /** Page past unrelated activity before returning the pending failure. */
      async readProjectFeed(request) {
        calls.push(request.after);
        if (request.after === undefined) {
          return { events: firstPage, nextAfter: "10000" };
        }
        if (request.after === "10000") {
          return {
            events: [{
              ...attentionEvent,
              projectFeed: {
                projectId: authority.projectId,
                position: "10001",
              },
            }],
            nextAfter: "10001",
          };
        }
        assert.fail(`unexpected project-feed cursor ${request.after}`);
      },
    };

    assert.deepEqual(
      await fixture(pagedEvents).pendingManagerTurnFailures({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [managerTurnFailure],
    );
    assert.deepEqual(calls, [undefined, "10000"]);

    await assert.rejects(
      fixture({

        /** Return a malformed nonterminal page to verify cursor rejection. */
        async readProjectFeed() {
          return { events: firstPage };
        },
      }).pendingManagerTurnFailures({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      /MANAGER_ATTENTION_PROJECT_FEED_CURSOR_INVALID/,
    );
  });

  await assertContractCase("PM-124: failed work activation remains a typed Project Lead recovery fact", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const workActivationFailure = {
      attentionSourceId: "reconciliation:task-1:7",
      workItemId: "task-1",
      workItemVersion: 7,
      agentId: "agent-eli",
      reasonCode:
        "LOCAL_CODING_EXECUTION_TERMINAL_NOTIFICATION_MISSING_AFTER_REPAIR",
      failedAt: "2026-08-05T10:00:00.000Z",
    };
    await service.recordPending(
      {
        sourceId: workActivationFailure.attentionSourceId,
        sourceKind: "reconciliation",
        workActivationFailure,
      },
      authority,
    );

    assert.deepEqual(await fixture(events).pendingWorkActivationFailures({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      limit: 10,
    }), [workActivationFailure]);
  });

  await assertContractCase("ADR-374: a restart retires the tombstone's failures, blockers and questions, and nothing else", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const failure = (workItemId) => ({ attentionSourceId: `reconciliation:${workItemId}:3`, workItemId, workItemVersion: 3, agentId: "agent-eli",
      reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", failedAt: "2026-10-07T10:00:00.000Z" });
    const update = (sourceId, workItemId, kind) => ({ sourceId, sourceKind: "consultantUpdate",
      consultantUpdate: { authorId: "agent-eli", workItemId, kind, summary: `${kind} on ${workItemId}` } });
    await service.recordPending({ sourceId: "reconciliation:stuck:3", sourceKind: "reconciliation", workActivationFailure: failure("stuck") }, authority);
    await service.recordPending({ sourceId: "reconciliation:other:3", sourceKind: "reconciliation", workActivationFailure: failure("other") }, authority);
    await service.recordPending(update("update:blocked", "stuck", "blocked"), authority);
    await service.recordPending(update("update:question", "stuck", "question"), authority);
    await service.recordPending(update("update:progress", "stuck", "progress"), authority);
    await service.recordPending({ sourceId: "message-human-1", sourceKind: "humanMessage" }, authority);
    await service.recordPending(update("update:retired", "stuck", "blocked"), authority);
    await service.consume("update:retired", authority);
    const retired = restartRetiredNotices(projectManagerAttention(events.events), "stuck").map(({ sourceId }) => sourceId).sort();
    assert.deepEqual(retired, ["reconciliation:stuck:3", "update:blocked", "update:question"],
      "the copy's work and other Tasks' notices stay, and a consumed notice is not retired again");
  });

  await assertContractCase("PM-125: only a completed Project Lead turn consumes attention", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    await service.recordPending(
      { sourceId: "message-human-1", sourceKind: "humanMessage" },
      authority,
    );

    const consumed = await service.consume("message-human-1", authority);

    assert.equal(consumed.status, "consumed");
    assert.equal(consumed.version, 2);
    assert.deepEqual(await fixture(events).pending(authority), []);
  });

  await assertContractCase("PM-125: typed Jira command receipts preserve committed and rejected facts", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const committed = await service.recordCommandReceipt(
      {
        sourceId: "message-human-2",
        clientRef: "close-task-1",
        action: "close",
        workItemId: "task-1",
        status: "committed",
        expectedVersion: 4,
        currentVersion: 5,
        reason: "The Task met its closure gate.",
      },
      authority,
    );
    const rejected = await service.recordCommandReceipt(
      {
        sourceId: "message-human-2",
        clientRef: "close-feature-1",
        action: "close",
        workItemId: "feature-1",
        status: "rejected",
        expectedVersion: 2,
        currentVersion: 3,
        currentLifecycle: "IN_PROGRESS",
        reasonCode: "MANAGER_JIRA_ACTION_VERSION_CONFLICT",
        reason: "The Feature appeared eligible for closure.",
      },
      authority,
    );

    assert.deepEqual(
      await fixture(events).recentCommandReceipts({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [committed, rejected],
    );
    const query = { tenantId: authority.tenantId, projectId: authority.projectId, receiptId: committed.receiptId };
    assert.deepEqual(await fixture(events).readCommandReceipt(query), committed);
    assert.equal(await fixture(events).readCommandReceipt({ ...query, projectId: "another-project" }), undefined);
    assert.equal(await fixture(events).readCommandReceipt({ ...query, tenantId: "another-tenant" }), undefined);
    assert.equal(await fixture(events).readCommandReceipt({ ...query, receiptId: "missing-receipt" }), undefined);
  });

  await assertContractCase("P6-52/PM-121/PM-125: provider context includes only unconsumed updates and receipts", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const update = {
      authorId: "agent-eli",
      workItemId: "task-bounded",
      kind: "submission",
      summary: "Candidate submitted.",
      committedAt: "2026-08-05T10:00:00.000Z",
    };
    await service.recordPending(
      {
        sourceId: "message-submission-bounded",
        sourceKind: "consultantUpdate",
        consultantUpdate: update,
      },
      authority,
    );
    assert.deepEqual(
      await service.pendingConsultantUpdates({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [update],
    );
    await service.consume("message-submission-bounded", authority);
    assert.deepEqual(
      await service.pendingConsultantUpdates({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [],
    );

    const receipt = await service.recordCommandReceipt(
      {
        sourceId: "manager-decision-bounded",
        clientRef: "close-bounded-task",
        action: "close",
        workItemId: "task-bounded",
        status: "committed",
        expectedVersion: 4,
        currentVersion: 5,
        reason: "The bounded Task met its closure gate.",
      },
      authority,
    );
    await service.recordPending(
      { sourceId: receipt.receiptId, sourceKind: "commandReceipt" },
      authority,
    );
    assert.deepEqual(
      await service.pendingCommandReceipts({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [receipt],
    );
    await service.consume(receipt.receiptId, authority);
    assert.deepEqual(
      await service.pendingCommandReceipts({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        limit: 10,
      }),
      [],
    );
  });

  await assertContractCase("P6-52/PM-124/ADR-270: close and cancel receipts use final Task state instead of waking unconditionally", () => {

    /** Build a projected flat Task for receipt classification. */
    const item = (overrides) => ({
      id: "task:producer",
      version: 5,
      key: "TASK-1",
      level: "task",
      title: "Producer",
      description: "Produce output.",
      state: "CLOSED",
      attention: "NORMAL",
      assignedTo: { kind: "agent", id: "agent:eli" },
      assignedBy: { kind: "agent", id: "agent:maya" },
      parentId: null,
      iterationId: null,
      dependencyWorkItemIds: [],
      hierarchyStatus: "linked",
      progress: { completed: 1, total: 1, percent: 100 },
      ...overrides,
    });
    const receipt = { action: "close", status: "committed", workItemId: "task:producer" };
    const baseItems = [item({})];
    const dependent = item({ id: "task:verification", key: "TASK-2", title: "Verification", state: "CLAIMED",
      assignedTo: { kind: "agent", id: "agent:verifier" }, dependencyWorkItemIds: ["task:producer"] });

    assert.equal(
      managerCommandReceiptNeedsDecision(receipt, { asOfPosition: "0", truncated: true, items: baseItems }),
      false,
      "a successful close is settled even when the projection is bounded",
    );
    assert.equal(
      managerCommandReceiptNeedsDecision(receipt, { asOfPosition: "1", truncated: false, items: [...baseItems, dependent] }),
      false,
      "dependents of a closed Task start through the recorded completion policy, not a Manager turn",
    );
    assert.equal(
      managerCommandReceiptNeedsDecision(receipt, { asOfPosition: "2", truncated: false, items: [dependent] }),
      false,
      "an old closed Task missing from the working set does not need another model turn",
    );
    assert.equal(managerCommandReceiptNeedsDecision(receipt, { asOfPosition: "3", truncated: true, items: [] }), false);
    assert.equal(managerCommandReceiptNeedsDecision({ ...receipt, status: "rejected" },
      { asOfPosition: "3", truncated: true, items: [] }), true, "a rejected close remains actionable");
    assert.equal(dependent.state, "CLAIMED", "receipt classification never mutates or starts work");

    const cancelledTask = item({ id: "task:cancelled", key: "TASK-3", state: "CANCELLED" });
    const cancelReceipt = { action: "cancel", status: "committed", workItemId: cancelledTask.id };
    assert.equal(
      managerCommandReceiptNeedsDecision(cancelReceipt, { asOfPosition: "4", truncated: false, items: [...baseItems, cancelledTask] }),
      true,
      "an unsettled cancelled Task still needs an explicit Manager decision",
    );
    assert.equal(
      managerCommandReceiptNeedsDecision(cancelReceipt, {
        asOfPosition: "5", truncated: false, items: [...baseItems, { ...cancelledTask, state: "CLOSED" }],
      }),
      false,
      "a later action in the same decision may already have settled the cancellation",
    );
    assert.equal(
      managerCommandReceiptNeedsDecision({ action: "requirementCreate", status: "committed", workItemId: "requirement-set:generated" },
        { asOfPosition: "6", truncated: false, items: baseItems }),
      true,
      "generated Requirement Set coordinates wake the Manager for the next exact action",
    );
    assert.equal(
      managerCommandReceiptNeedsDecision({ action: "requirementPropose", status: "committed", workItemId: "requirement-set:generated" },
        { asOfPosition: "7", truncated: false, items: baseItems }),
      false,
      "a proposed Requirement Set waits for the human review boundary",
    );
    assert.equal(
      managerCommandReceiptNeedsDecision({ action: "planRevise", status: "rejected", workItemId: "plan:generated" },
        { asOfPosition: "8", truncated: false, items: baseItems }),
      true,
      "a rejected structured command is always recoverable after restart",
    );
  });

  await assertContractCase("P10OUTPUTCONT-01/PM-124/127: output selection returns once to the Lead without starting Preview", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const receipt = await service.recordCommandReceipt({
      sourceId: "manager-select-output", clientRef: "select-output", action: "outputPromote",
      workItemId: "task:producer", status: "committed", expectedVersion: 0, currentVersion: 1,
      reason: "Select the accepted output before starting the requested Preview.",
    }, authority);
    const { receiptId: ignoredId, projectId: ignoredProject, committedAt: ignoredAt, ...meaning } = receipt;
    const count = events.events.length;
    assert.deepEqual(await fixture(events).recordCommandReceipt(Object.fromEntries(Object.entries(meaning).reverse()), authority), receipt,
      "PM-125/NFR-REL-001: reordering JSON properties after restart is not a changed command");
    assert.equal(events.events.length, count);
    const preview = { id: "task:preview", level: "task", state: "CLAIMED",
      assignedTo: { kind: "agent", id: "agent:builder" }, dependencyWorkItemIds: ["task:producer"] };
    const jira = { asOfPosition: "1", truncated: false, items: [
      { id: "task:producer", level: "task", state: "CLOSED" }, preview,
    ] };
    assert.equal(managerCommandReceiptNeedsDecision(receipt, jira), true,
      "selecting output must return its result to the Lead for the next explicit action");
    assert.equal(preview.state, "CLAIMED", "the receipt does not authorize automatic Preview execution");
    assert.equal(managerCommandReceiptNeedsDecision({ ...receipt, decisionAuthority: "human" }, jira), false,
      "human-directed output selection remains passive to the Manager");

    const source = { sourceId: receipt.receiptId, sourceKind: "commandReceipt" };
    const query = { tenantId: authority.tenantId, projectId: authority.projectId, limit: 10 };
    const recovered = await service.reconcilePending(source, authority);
    assert.equal(recovered.outcome, "recreated", "upgrade recovers a previously undelivered output receipt");
    assert.deepEqual(await service.pendingCommandReceipts(query), [receipt]);
    await service.recordPending(source, authority);
    assert.deepEqual(await service.pendingCommandReceipts(query), [receipt], "repeated delivery stays singular");
    await service.consume(receipt.receiptId, authority);
    const restarted = fixture(events);
    const settled = await restarted.reconcilePending(source, authority);
    assert.equal(settled.state.status, "consumed", "restart cannot revive the completed continuation");
    assert.deepEqual(await restarted.pendingCommandReceipts(query), []);
  });

  await assertContractCase("NFR-REL-001: attention and receipt idempotency keys cannot change meaning", async () => {
    const service = fixture();
    await service.recordPending(
      { sourceId: "source-1", sourceKind: "humanMessage" },
      authority,
    );
    await assert.rejects(
      service.recordPending(
        { sourceId: "source-1", sourceKind: "consultantUpdate" },
        authority,
      ),
      /MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT/,
    );

    await service.recordCommandReceipt(
      {
        sourceId: "source-2",
        clientRef: "close-1",
        action: "close",
        workItemId: "task-1",
        status: "rejected",
        expectedVersion: 1,
        currentVersion: 2,
        reasonCode: "MANAGER_JIRA_ACTION_VERSION_CONFLICT",
        reason: "The Task appeared eligible for closure.",
      },
      authority,
    );
    await assert.rejects(
      service.recordCommandReceipt(
        {
          sourceId: "source-2",
          clientRef: "close-1",
          action: "close",
          workItemId: "task-1",
          status: "committed",
          expectedVersion: 2,
          currentVersion: 3,
          reason: "A different closure intent must conflict.",
        },
        authority,
      ),
      /MANAGER_COMMAND_RECEIPT_IDEMPOTENCY_CONFLICT/,
    );
  });
}
