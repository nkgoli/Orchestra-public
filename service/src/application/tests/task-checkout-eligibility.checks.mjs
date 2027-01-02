/** Pure retained-checkout eligibility contracts: current lifecycle and exact typed references own preservation. */
import assert from "node:assert/strict";
import { candidateTaskCheckouts, pendingTaskCheckoutReferences } from "../../../dist/application/task-checkout-eligibility.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const cutoffISO = "2026-10-23T12:00:00.000Z";
const older = "2026-10-22T12:00:00.000Z";
const task = (id, extra = {}) => ({ id, projectId: "p", lifecycle: "CLOSED", resolutionGeneration: 1,
  resolutions: [{ generation: 1, resolvedAt: older }], links: [], ...extra });
const group = (workspaceId, workItemIds, sharedCheckoutIds = []) => ({ workspaceId, workItemIds, sharedCheckoutIds });
const source = (sourceId, sourceKind, values = {}) => ({ sourceId, attentionId: `attention:${sourceId}`, projectId: "p",
  sourceKind, status: "pending", version: 1, recordedAt: older, ...values });
const request = (ids, values = {}) => ({ sourceMessageId: "native-request-message", completedWorkItemIds: ids,
  cancelledWorkItemIds: [], otherWorkItemIds: [], ...values });
const select = values => candidateTaskCheckouts({ checkouts: [], tasks: [], attention: [], cutoffISO, ...values });
const names = values => select(values).map(({ workspaceId }) => workspaceId);

/** Freeze every fixture field so a policy cannot silently edit Task or custody state. */
function freeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export async function verifyContract() {
  await assertContractCase("FR-GIT-001/NFR-REL-001: every real shared member must be closed at its current terminal generation and old enough", () => {
    const good = group("old", ["task:a", "task:b", "shared-checkout\0old-request"], ["old-request"]);
    const input = freeze({ checkouts: [good, group("unknown", ["task:missing"]), group("alias-only", ["shared-checkout\0orphan"]),
      group("recent", ["task:c"]), group("mixed", ["task:a", "task:c"])],
    tasks: [task("task:a"), task("task:b", { resolutionGeneration: 2, resolutions: [
      { generation: 1, resolvedAt: "2026-10-24T00:00:00Z" }, { generation: 2, resolvedAt: cutoffISO }] }),
    task("task:c", { resolutions: [{ generation: 1, resolvedAt: "2026-10-24T00:00:00Z" }] })] });
    assert.deepEqual(select(input), [good]);
    assert.equal(select(input)[0], good, "the policy returns original immutable groups, never edited custody");
    for (const lifecycle of ["READY", "CLAIMED", "IN_PROGRESS", "VERIFYING", "RESOLVED", "CANCELLED"]) {
      assert.deepEqual(names({ checkouts: [group("mixed", ["task:a", "task:other"])],
        tasks: [task("task:a"), task("task:other", { lifecycle })] }), [], lifecycle);
    }
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: missing, invalid, future and stale-generation terminal timestamps retain custody", () => {
    for (const extra of [
      { resolutions: [] }, { resolutions: [{ generation: 1 }] },
      { resolutions: [{ generation: 1, resolvedAt: "not a timestamp" }] },
      { resolutions: [{ generation: 1, resolvedAt: "2100-01-01T00:00:00Z" }] },
      { resolutionGeneration: 2 },
      { resolutionGeneration: undefined, resolutions: [{ resolvedAt: older }] },
    ]) assert.deepEqual(names({ checkouts: [group("old", ["task:a"])], tasks: [task("task:a", extra)] }), []);
    assert.deepEqual(names({ checkouts: [group("old", ["task:a"])], tasks: [task("task:a")], cutoffISO: "unknown" }), []);
    assert.deepEqual(names({ checkouts: [group("old", ["task:a"])], tasks: [task("task:a")], protectAll: true }), []);
    assert.deepEqual(names({ checkouts: [group("old", ["task:a"])], tasks: [task("task:a"), task("task:a", { lifecycle: "IN_PROGRESS" })] }), []);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: a queued Task protects its shared checkout before native allocation exists", () => {
    const old = task("task:old", { executionContract: { git: { sharedCheckout: "request:old" } } });
    const queued = task("task:queued", { lifecycle: "READY", executionContract: { git: { sharedCheckout: "request:old" } } });
    const checkouts = [group("old", [old.id], ["request:old"]), group("unrelated", ["task:other"])];
    assert.deepEqual(names({ checkouts, tasks: [old, queued, task("task:other")] }), ["unrelated"]);
    assert.deepEqual(names({ checkouts: [group("old", [old.id])], tasks: [old, queued] }), [], "member contract labels provide a second exact protection");
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: split feature leases retire together only after the last review, recovery and retention fence clears", () => {
    const key = "feature-" + "a".repeat(32);
    const contract = { executionContract: { git: { sharedCheckout: key } } };
    const checkouts = [group("original", ["task:old"], [key]), group("fallback", ["task:recent"]), group("other", ["task:other"])];
    const tasks = [task("task:old", contract), task("task:other"), task("task:recent", contract)];
    const member = extra => [...tasks.slice(0, 2), task("task:recent", { ...contract, ...extra })];
    assert.deepEqual(names({ checkouts, tasks }), ["original", "fallback", "other"]);
    for (const pending of [{ lifecycle: "VERIFYING" }, { reconciliationRequired: true },
      { resolutions: [{ generation: 1, resolvedAt: "2026-10-24T00:00:00Z" }] }]) {
      assert.deepEqual(names({ checkouts, tasks: member(pending) }), ["other"]);
      assert.deepEqual(names({ checkouts: checkouts.filter(group => group.workspaceId !== "fallback"),
        tasks: member(pending) }), ["other"], "Task contract protects an older lease before allocation");
    }
    assert.deepEqual(names({ checkouts, tasks, protectedWorkItemIds: ["task:recent"] }), ["other"]);
    assert.deepEqual(names({ checkouts, tasks, attention: [source("merge", "agentMerge",
      { agentMerge: { workItemId: "task:old" } })] }), ["other"], "pending integration keeps feature files");
    assert.deepEqual(names({ checkouts: [...checkouts, group("unknown", ["task:missing"], [key])], tasks }),
      ["other"], "an unresolved alias retains the feature");
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: nonclosed hard or soft dependencies and review subjects protect their saved source checkouts", () => {
    const live = task("task:live", { lifecycle: "IN_PROGRESS", links: [
      { kind: "depends_on", sourceId: "task:live", targetId: "task:a", hard: true },
      { kind: "depends_on", sourceId: "task:live", targetId: "task:b", hard: false },
      { kind: "blocks", sourceId: "task:c", targetId: "task:live", hard: false },
    ], executionContract: { reviewTask: { kind: "focusedRecheck", reviewWorkItemId: "task:d", fixWorkItemId: "task:e" } } });
    const ids = ["a", "b", "c", "d", "e", "other"];
    assert.deepEqual(names({ checkouts: ids.map(id => group(id, [`task:${id}`])),
      tasks: [live, ...ids.map(id => task(`task:${id}`))] }), ["other"]);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: explicit Git candidate dependencies use native owner metadata and unknown ownership retains every group", () => {
    const live = task("task:live", { lifecycle: "READY", executionContract: { git: {
      baseCandidate: { candidateId: "candidate:a" }, sourceCandidates: [{ candidateId: "candidate:b" }] } } });
    const input = { checkouts: [group("a", ["task:a"]), group("b", ["task:b"]), group("other", ["task:other"])],
      tasks: [live, task("task:a"), task("task:b"), task("task:other")],
      candidates: [{ candidateId: "candidate:a", workItemId: "task:a" }, { candidateId: "candidate:b", workItemId: "task:b" }] };
    assert.deepEqual(names(input), ["other"]);
    assert.deepEqual(names({ ...input, candidates: input.candidates.slice(0, 1) }), []);
    assert.deepEqual(names({ ...input, candidates: [...input.candidates, { candidateId: "candidate:b", workItemId: "task:other" }] }), []);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: every typed pending notification retains its exact Task and merge sources", () => {
    const ids = ["completed", "cancelled", "other-result", "finished", "update", "response", "activation", "recovery", "merge", "merge-source", "merge-candidate", "safe"];
    const attention = [
      source("join", "requestSettled", { requestSettlement: request(["task:completed"], { cancelledWorkItemIds: ["task:cancelled"], otherWorkItemIds: ["task:other-result"] }) }),
      source("settled", "taskSettled", { taskSettlement: { sourceMessageId: "request", finishedWorkItemIds: ["task:finished"] } }),
      source("update", "consultantUpdate", { consultantUpdate: { workItemId: "task:update", kind: "submission" } }),
      source("response", "reconciliation", { consultantResponseFailure: { workItemId: "task:response" } }),
      source("activation", "reconciliation", { workActivationFailure: { workItemId: "task:activation" } }),
      source("recovery", "reconciliation", { automaticRecovery: { workItemId: "task:recovery" } }),
      source("merge", "agentMerge", { agentMerge: { workItemId: "task:merge", sourceWorkItemIds: ["task:merge-source"], sources: [{ candidateId: "candidate:merge" }] } }),
    ];
    assert.deepEqual(names({ checkouts: ids.map(id => group(id, [`task:${id}`])), tasks: ids.map(id => task(`task:${id}`)), attention,
      candidates: [{ candidateId: "candidate:merge", workItemId: "task:merge-candidate" }] }), ["safe"]);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: a pending failed turn and steering parent retain consumed request-review ancestors", () => {
    const attention = [
      source("review", "requestSettled", { status: "consumed", requestSettlement: request(["task:old"]) }),
      source("steering-parent", "taskSettled", { status: "consumed", taskSettlement: { sourceMessageId: "native-command", finishedWorkItemIds: ["task:parent"] } }),
      source("failure", "managerTurnFailure", { parentTurnSourceId: "steering-parent", managerTurnFailure: {
        sourceMessageId: "review", attentionSourceId: "failure" } }),
    ];
    const input = { checkouts: [group("old", ["task:old"]), group("parent", ["task:parent"]), group("safe", ["task:safe"])],
      tasks: [task("task:old"), task("task:parent"), task("task:safe")], attention };
    assert.deepEqual(names(input), ["safe"]);
    assert.deepEqual(names({ ...input, attention: attention.slice(1) }), [], "missing failed-source ancestry is not evidence that its checkout is unused");
    assert.deepEqual(names({ ...input, attention: [source("unknown", "requestSettled", { requestSettlement: request([], { requestId: "unknown-request" }) })] }), []);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: cyclic known source ancestry terminates and exact shared request IDs never short-circuit protection", () => {
    const tasks = [task("task:a"), task("task:b"), task("task:safe")];
    const checkouts = [group("a", ["task:a"], ["request:a"]), group("b", ["task:b"], ["request:b"]), group("safe", ["task:safe"])];
    const attention = [
      source("a", "managerTurnFailure", { automaticRecovery: { workItemId: "task:a" }, managerTurnFailure: { sourceMessageId: "b", attentionSourceId: "a" } }),
      source("b", "managerTurnFailure", { status: "consumed", automaticRecovery: { workItemId: "task:b" }, managerTurnFailure: { sourceMessageId: "a", attentionSourceId: "b" } }),
    ];
    assert.deepEqual(names({ checkouts, tasks, attention }), ["safe"]);
    assert.deepEqual(names({ checkouts, tasks, attention: [source("self", "managerTurnFailure", {
      managerTurnFailure: { sourceMessageId: "self", attentionSourceId: "self" } })] }), [], "an unscoped failure cycle proves no custody");
    assert.deepEqual(names({ checkouts, tasks, attention: [source("join", "requestSettled", { requestSettlement: request([], { requestId: "request:a", sourceMessageId: "request:b" }) })] }), ["safe"]);
    assert.deepEqual(names({ checkouts, tasks, attention: [], protectedWorkItemIds: ["task:a", "task:b"] }), ["safe"]);
    assert.deepEqual(names({ checkouts, tasks, attention: [], protectedWorkItemIds: ["task:unknown"] }), []);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: a pending fix protects its original request and ambiguous duplicate physical groups stay retained", () => {
    const checkouts = [group("old", ["task:old"]), group("fix", ["task:fix"]), group("safe", ["task:safe"])];
    const tasks = [task("task:old"), task("task:fix"), task("task:safe")];
    const attention = [source("original", "requestSettled", { status: "consumed", requestSettlement: request(["task:old"], { requestId: "original-request" }) }),
      source("fix", "requestSettled", { requestSettlement: request(["task:fix"], { fixOf: "original-request" }) })];
    assert.deepEqual(names({ checkouts, tasks, attention }), ["safe"]);
    assert.deepEqual(names({ checkouts, tasks, attention: attention.slice(1) }), []);
    assert.deepEqual(names({ checkouts: [...checkouts, group("safe", ["task:old"])], tasks, attention }), []);
  });
  await verifyConcurrentCheckoutEligibilityContract();
}

/** Background storage selection remains available while unrelated live work and human conversation continue. */
export async function verifyConcurrentCheckoutEligibilityContract() {
  const journal = (command, extra = {}) => ({ status: "accepted", completedStepIds: [], command, ...extra });
  const input = freeze({ checkouts: [group("old", ["task:old"]), group("active", ["task:active"], ["request:active"])],
    tasks: [task("task:old"), task("task:active", { lifecycle: "IN_PROGRESS", executionContract: { git: { sharedCheckout: "request:active" } } })] });

  await assertContractCase("FR-GIT-001/NFR-PERF-001: active work and ordinary chat or its failed-turn ancestry retain exact source custody without blocking unrelated cleanup", () => {
    for (const sourceKind of ["humanMessage", "projectHandoff"]) {
      const plain = source("chat", sourceKind);
      assert.deepEqual(names({ ...input, attention: [plain] }), ["old"], sourceKind);
      assert.deepEqual(names({ ...input, attention: [{ ...plain, status: "consumed" },
        source("failed-chat", "managerTurnFailure", { managerTurnFailure: { sourceMessageId: "chat", attentionSourceId: "failed-chat" } })] }), ["old"]);
    }
    assert.deepEqual(names({ ...input, attention: [source("missing", "managerTurnFailure", {
      managerTurnFailure: { sourceMessageId: "unknown", attentionSourceId: "missing" } })] }), [], "unresolved typed ancestry still keeps custody");
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: pending command receipts and consumed failed-turn ancestors retain exact Task custody through immutable project-scoped provenance", () => {
    const checkouts = [group("held", ["task:held"]), group("safe", ["task:safe"])], tasks = [task("task:held"), task("task:safe")];
    const notice = source("receipt:held", "commandReceipt");
    const receipt = (action, workItemId = "task:held", extra = {}) => ({ receiptId: notice.sourceId, projectId: "p", action, workItemId, ...extra });
    for (const action of ["createTask", "update", "assign", "start", "handover", "block", "clearBlock", "requestTakeover", "link",
      "requestChanges", "reopen", "cancel", "close", "consultantResponse", "outputPromote"]) {
      assert.deepEqual(names({ checkouts, tasks, attention: [notice], receipts: [receipt(action)] }), ["safe"], action);
      assert.deepEqual(names({ checkouts, tasks, attention: [{ ...notice, status: "consumed" }, source("failure", "managerTurnFailure", {
        managerTurnFailure: { sourceMessageId: notice.sourceId, attentionSourceId: "failure" } })], receipts: [receipt(action)] }), ["safe"], `${action} ancestor`);
    }
    for (const action of ["requirementCreate", "requirementRevise", "requirementPropose", "requirementWithdraw", "planPropose", "planRevise",
      "planMaterialize", "consultationStart", "planningStudioStart", "humanDecision", "humanQuestion", "memoryWrite"]) {
      assert.deepEqual(names({ checkouts, tasks, attention: [notice], receipts: [receipt(action, "not-a-Task")] }), ["held", "safe"], action);
      assert.deepEqual(names({ checkouts, tasks, attention: [notice], receipts: [receipt(action)] }), ["safe"], `${action} exact Task target`);
    }
    for (const receipts of [undefined, [], [receipt("requestChanges", "task:held", { projectId: "another-project" })],
      [receipt("requestChanges", "task:held", { receiptId: "unrelated-receipt" })], [receipt("requestChanges"), receipt("requestChanges")],
      [receipt("requestChanges"), receipt("memoryWrite", "not-a-Task")], [receipt("requestChanges", "task:missing")]]) {
      assert.deepEqual(names({ checkouts, tasks, attention: [notice], ...(receipts === undefined ? {} : { receipts }) }), [], "missing, mismatched or ambiguous receipt retains custody");
    }
    assert.deepEqual(names({ checkouts, tasks, attention: [], receipts: [receipt("requestChanges")] }), ["held", "safe"], "unreferenced historical receipts do not retain storage forever");
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: pending retries, shared assignments, dependencies, candidates and partly materialized Tasks protect only their exact physical groups", () => {
    const ids = ["retry", "shared", "dependency", "candidate", "created", "active", "safe"];
    const checkouts = ids.map(id => group(id, [`task:${id}`], id === "shared" ? ["request:shared"] : []));
    const tasks = ids.map(id => task(`task:${id}`, id === "active" ? { lifecycle: "IN_PROGRESS" } : {}));
    const records = freeze([
      journal({ commandKind: "managerMcp", command: "retry_work", arguments: { workItemId: "task:retry" } }),
      journal({ decision: { kind: "projectWork", features: [{ git: { sharedCheckout: "request:shared",
        baseCandidate: { candidateId: "candidate:held" } }, dependencyWorkItemIds: ["task:dependency"] }] } }, { completedStepIds: ["work-item:task:created"] }),
      journal({ commandKind: "managedActivation", workItemId: "task:active", binding: { ownerId: "subagent" } }),
    ]);
    const protection = pendingTaskCheckoutReferences(records);
    assert.equal(protection.protectAll, false);
    assert.deepEqual(names({ checkouts, tasks, ...protection,
      candidates: [{ candidateId: "candidate:held", workItemId: "task:candidate" }] }), ["safe"]);
    assert.deepEqual(names({ checkouts, tasks, ...protection }), [], "missing candidate ownership is not proof of unused custody");
    assert.deepEqual(names({ checkouts, tasks, ...pendingTaskCheckoutReferences(records.map(record => ({ ...record, status: "completed" }))) }),
      ["retry", "shared", "dependency", "candidate", "created", "safe"], "finished journals alone do not retain checkout storage forever");
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: recorded human retry/follow-up and replacement commands retain the saved Task while a fix retains its exact request", () => {
    const ids = ["retry", "followup", "replacement", "link", "original", "response", "plan-source", "safe"];
    const checkouts = ids.map(id => group(id, [`task:${id}`])), tasks = ids.map(id => task(`task:${id}`));
    const records = freeze([
      journal({ commandKind: "humanTaskRetry", decision: { kind: "taskRetry", workItemId: "task:retry" } }),
      journal({ commandKind: "humanOperatorRetry", decision: { kind: "operatorRetry", workItemId: "task:retry" },
        operatorAction: { action: "link", workItemId: "task:retry", targetWorkItemId: "task:link" } }),
      journal({ commandKind: "humanTaskReply", envelope: { workItemId: "task:followup" } }),
      journal({ commandKind: "humanProjectDecision", decision: { kind: "jiraActions", actions: [{ workItemId: "task:link" }] } }),
      journal({ commandKind: "humanProjectDecision", decision: { kind: "conversation", consultantResponses: [{ workItemId: "task:response" }] } }),
      journal({ commandKind: "acceptedPlanMaterialization", planVersion: { content: { features: [{
        reviewTask: { subjectWorkItemId: "task:plan-source" } }] } } }),
      journal({ commandKind: "managerMcp", command: "delegate_work", arguments: {
        replaces: { workItemId: "task:replacement" }, fixes: "request:original", assignments: [] } }),
    ]);
    const protection = pendingTaskCheckoutReferences(records, [{ requestId: "request:original", workItemIds: ["task:original"] }]);
    assert.equal(protection.protectAll, false);
    assert.deepEqual(names({ checkouts, tasks, ...protection }), ["safe"]);
    assert.equal(pendingTaskCheckoutReferences(records).protectAll, true, "an unresolved authored fix request stays conservative");
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: known non-Task commands and authored prose provide no checkout targets; malformed or unknown mutation bindings retain custody", () => {
    const records = freeze([
      journal({ commandKind: "managerMcp", command: "ask_human", arguments: { question: "task:old" } }),
      journal({ commandKind: "managerMcp", command: "design_write", arguments: { data: { workItemId: "task:unknown" } } }),
      journal({ commandKind: "managerMcp", command: "plan_edit", arguments: { operations: [{ taskId: "planning-task" }] } }),
      journal({ commandKind: "humanTaskTakeoverAnswer", content: '{"workItemId":"task:old"}' }),
      journal({ commandKind: "humanProjectDecision", decision: { kind: "conversation", reply: '{"workItemId":"task:old"}' } }),
      journal({ commandKind: "acceptedPlanMaterialization", planVersion: { content: { tasks: [{ taskId: "planned", description: "task:old" }] } } }),
    ]);
    const protection = pendingTaskCheckoutReferences(records);
    assert.deepEqual(protection, { protectedWorkItemIds: [], protectedSharedCheckoutIds: [], protectedCandidateIds: [], protectAll: false });
    assert.deepEqual(names({ ...input, ...protection }), ["old"]);
    for (const command of [
      { commandKind: "unknownMutation" }, { commandKind: "managerMcp", command: "unknown", arguments: {} },
      { commandKind: "managerMcp", command: "retry_work", arguments: {} },
      { commandKind: "managerMcp", command: "retry_work", arguments: { workItemId: ["task:old"] } },
      { commandKind: "managedActivation" }, { commandKind: "humanTaskReply", envelope: {} },
      { commandKind: "humanTaskRetry", decision: { kind: "taskRetry" } },
      { commandKind: "managerMcp", command: "delegate_work", arguments: { assignments: [{ git: { sourceCandidates: [null] } }] } },
    ]) assert.equal(pendingTaskCheckoutReferences([journal(command)]).protectAll, true);
  });
}
