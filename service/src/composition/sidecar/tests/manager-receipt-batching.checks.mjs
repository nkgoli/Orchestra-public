/**
 * File: service/src/composition/sidecar/tests/manager-receipt-batching.checks.mjs
 * Purpose: Verify durable receipt batching and failure recovery against a restarted sidecar.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventStoreWorkItemRelationshipAuthorizer, ManagerAttentionService, ManagerHierarchyCommandJournalService, WorkItemService,
  managerMergeRepairGuidance } from "../../../../dist/application/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/index.js";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Exercises receipt batching across success, correction, and recovery outcomes.
export async function verifyContract() {
  await assertContractCase("PM-125/134: project activation restores unresolved merge conflicts and redelivers an unanswered repair once", { timeout: 30_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-conflict-receipts-"));
    const projectId = "conflict-receipts";
    let runtime, store;
    t.after(async () => { await runtime?.close(); store?.close(); await rm(root, { recursive: true, force: true }); });
    const turns = [];
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    let activated;
    let repairsDelivered;
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === projectId) activated?.resolve();
      return receipt;
    };
    const options = { dataRoot: root, diagnostics, workExecutorFactory: async () => ({ managerTurns: {
      async decide(input) {
        turns.push(input);
        if (turns.length === 3) repairsDelivered.resolve();
        return { kind: "conversation", reply: "I saw the conflict." };
      },
    } }) };
    runtime = await startSidecar(options);
    const created = await fetch(`http://127.0.0.1:${runtime.port}/projects`, {
      method: "POST", headers: { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" },
      body: JSON.stringify({ project: { id: projectId, name: "Conflict receipts", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#8f82ff", runtimeKind: "codex-cli" }, consultants: [] } },
        expectedVersion: 1, idempotencyKey: "create-conflict-receipts" }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    await runtime.close(); runtime = undefined;

    store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
    let sequence = 0;
    const ports = { clock: { now: () => "2026-10-27T12:00:00.000Z" }, eventIds: { nextId: () => `conflict-event:${++sequence}` } };
    const attention = new ManagerAttentionService({ ...ports, events: store, digest: value => createHash("sha256").update(value).digest("hex") });
    const work = new WorkItemService({ ...ports, events: store, relationshipAuthorizer: new EventStoreWorkItemRelationshipAuthorizer(store) });
    const authority = { tenantId: "local", projectId, workspaceId: `workspace:${projectId}`, actor: { kind: "agent", id: "worker" },
      aclSnapshotId: "acl:manager-jira", retentionPolicyId: "retention:manager-jira", permissions: ["workItem:write"],
      correlationId: "correlation:conflict", classification: ["internal"] };
    const originals = [];
    const targetCommit = "d".repeat(40);
    for (const [index, state] of ["pending", "consumed", "stale"].entries()) {
      const workItemId = `task:conflict-${state}`;
      const command = (step, expectedVersion) => ({ workItemId, expectedVersion,
        idempotencyKey: `${workItemId}:${step}`, idempotencyFingerprint: `${workItemId}:${step}` });
      await work.create({ ...command("create", 0), input: { id: workItemId, key: `TASK-${index + 1}`, titleRef: `Conflict ${state}`,
        descriptionRef: "Fix a part.", kind: "implementation", priority: "P1", readyPolicyVersionId: "ready-policy",
        donePolicyVersionId: "done-policy", originRef: "origin:conflict", planTask: {
          planVersionId: "plan-v1", planVersionOrdinal: 1, planVersionHash: "sha256:plan-v1", taskKey: `TASK-${index + 1}`,
          taskId: workItemId, taskHash: "sha256:task", templateVersion: "manager-authored-hierarchy-v2",
          requirementSetId: "requirements-1", requirementSetVersionId: "requirements-v1", requirementSetOrdinal: 1,
          requirementSetContentHash: "sha256:requirements-v1", requirementKeys: ["REQ-101"], acceptanceCriterionKeys: ["criterion-1"],
        } } }, authority);
      await work.ready(command("ready", 1), authority);
      const claimed = await work.claim({ ...command("claim", 2), responsibilityAssignmentId: `assignment:${state}` }, authority);
      await work.start({ ...command("start", 3), assignmentGeneration: claimed.requestedState.assignmentGeneration }, authority);
      const submitted = await work.submitCandidate({ ...command("submit", 4), submission: { id: `submission:${state}`,
        summaryRef: "summary:done", artifactRefs: [], checkRefs: [], evidenceRefs: [], risks: [] } }, authority);
      const expectedVersion = submitted.requestedState.version - (state === "stale" ? 1 : 0);
      const receipt = await attention.recordCommandReceipt({ sourceId: `managed-lifecycle:${workItemId}:${expectedVersion}`, clientRef: "lifecycle",
        action: "close", workItemId, status: "rejected", expectedVersion, currentVersion: expectedVersion, currentLifecycle: "VERIFYING",
        reasonCode: "TASK_RESULT_MERGE_BLOCKED", reason: managerMergeRepairGuidance({ status: "blocked", candidateId: `candidate:${state}`,
          reasonCode: "PROJECT_GIT_MERGE_CONFLICT",
          targetRef: "refs/heads/main", targetCommit, mergeConflict: { targetRef: "refs/heads/main", targetCommit,
            candidateCommit: "c".repeat(40), conflictingPaths: [`src/${state}.ts`] } }, workItemId) }, authority);
      originals.push(receipt);
      await attention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, authority);
      if (state === "consumed") await attention.consume(receipt.receiptId, authority);
    }
    store.close(); store = undefined;
    for (let restart = 0; restart < 2; restart++) {
      activated = Promise.withResolvers();
      repairsDelivered = Promise.withResolvers();
      runtime = await startSidecar(options);
      const result = await fetch(`http://127.0.0.1:${runtime.port}/projects/${projectId}/activate`, {
        method: "POST", headers: { "x-orchestra-session": runtime.sessionToken },
      });
      assert.equal(result.status, 200, await result.clone().text());
      await activated.promise;
      if (restart === 0) await repairsDelivered.promise;
      await runtime.close(); runtime = undefined;
      assert.equal(turns.length, 3, "deliver one pending original and one follow-up each, with no stale or repeated turns");
    }
    assert.deepEqual(turns.map(({ projectContext }) => projectContext.commandReceipts[0].workItemId).sort(),
      ["task:conflict-consumed", "task:conflict-pending", "task:conflict-pending"]);
    for (const { projectContext } of turns) {
      const receipt = projectContext.commandReceipts[0];
      const state = receipt.workItemId === "task:conflict-consumed" ? "consumed" : "pending";
      assert.ok(receipt.reason.includes(targetCommit));
      assert.ok(receipt.reason.includes(`src/${state}.ts`));
    }
    assert.equal(turns.filter(({ sourceMessageId }) => sourceMessageId === originals[0].receiptId).length, 1);
  });
  for (const mixed of [false, true]) {
    await assertContractCase(`PM-124/125: old successful closes stay silent across restart, actionable rejection ${mixed}`, { timeout: 30_000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), "orchestra-silent-receipts-"));
      let runtime;
      let store;
      t.after(async () => { await runtime?.close(); store?.close(); await rm(root, { recursive: true, force: true }); });
      const turns = [];
      const projectId = "silent-receipts";
      const diagnostics = new FakeOperationalDiagnostics();
      const record = diagnostics.record.bind(diagnostics);
      let activationReleased;
      diagnostics.record = async event => {
        const receipt = await record(event);
        if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === projectId) activationReleased?.resolve();
        return receipt;
      };
      const options = { dataRoot: root, diagnostics, workExecutorFactory: async () => ({ managerTurns: {
        async decide(input) { turns.push(structuredClone(input)); return { kind: "conversation", reply: "The rejected command needs correction." }; },
      } }) };
      runtime = await startSidecar(options);
      const created = await fetch(`http://127.0.0.1:${runtime.port}/projects`, {
        method: "POST", headers: { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" },
        body: JSON.stringify({ project: { id: projectId, name: "Silent receipts", organization: "Local", environment: "Development",
          dataClassification: "local", definitionSchemaVersion: 1,
          team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#8f82ff", runtimeKind: "codex-cli" }, consultants: [] } },
          expectedVersion: 1, idempotencyKey: "create-silent-receipts" }),
      });
      assert.equal(created.status, 201, await created.clone().text());
      await runtime.close(); runtime = undefined;
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      let sequence = 0;
      const attention = new ManagerAttentionService({ events: store, clock: { now: () => "2026-09-15T00:00:00.000Z" },
        eventIds: { nextId: () => `silent-event:${++sequence}` }, digest: value => createHash("sha256").update(value).digest("hex") });
      const authority = { tenantId: "local", projectId, actor: { kind: "service", id: "orchestra-sidecar" },
        correlationId: "correlation:silent", classification: ["internal"] };
      const closed = [];
      // Distinct old decisions cannot be batched into one authored decision. Half
      // already have pending notices from the older build; half were never queued.
      for (let index = 0; index < 16; index++) {
        const receipt = await attention.recordCommandReceipt({ sourceId: `old-decision:${index}`, clientRef: "close",
          action: "close", workItemId: `old-task:${index}`, status: "committed", expectedVersion: 4, currentVersion: 5,
          currentLifecycle: "CLOSED", reason: "The Task completed." }, authority);
        closed.push(receipt);
        if (index % 2 === 0) await attention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, authority);
      }
      let rejection;
      if (mixed) {
        rejection = await attention.recordCommandReceipt({ sourceId: "actionable-decision", clientRef: "close",
          action: "close", workItemId: "current-task", status: "rejected", expectedVersion: 4, currentVersion: 5,
          reasonCode: "VERSION_CONFLICT", reason: "The Task changed." }, authority);
        await attention.recordPending({ sourceId: rejection.receiptId, sourceKind: "commandReceipt" }, authority);
      }
      store.close(); store = undefined;
      for (let restart = 0; restart < 2; restart++) {
        activationReleased = Promise.withResolvers();
        runtime = await startSidecar(options);
        const result = await fetch(`http://127.0.0.1:${runtime.port}/projects/${projectId}/activate`, {
          method: "POST", headers: { "x-orchestra-session": runtime.sessionToken },
        });
        assert.equal(result.status, 200, await result.clone().text());
        await activationReleased.promise;
        await runtime.close(); runtime = undefined;
        assert.equal(turns.length, mixed ? 1 : 0, "successful historical closes never invoke a model; the rejection is delivered once");
      }
      if (mixed) assert.deepEqual(turns[0].projectContext.commandReceipts, [rejection]);
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      const recovered = new ManagerAttentionService({ events: store, clock: { now: () => "2026-09-15T00:00:00.000Z" },
        eventIds: { nextId: () => `unused:${++sequence}` }, digest: value => createHash("sha256").update(value).digest("hex") });
      assert.deepEqual(await recovered.pending({ tenantId: "local", projectId }), []);
      assert.deepEqual((await recovered.recentCommandReceipts({ tenantId: "local", projectId })).slice(0, 16), closed,
        "suppression preserves immutable successful outcomes");
      assert.equal(diagnostics.records.filter(({ code }) => code === "MANAGER_COMPLETED_RECEIPT_ATTENTION_SUPPRESSED").length, 8,
        "only the eight existing legacy notices need consumption, once across restart");
    });
  }
  for (const outcome of ["success", "correction", "providerFailure", "uncertainProviderFailure", "recoveryFailure"]) {
    const providerFailure = outcome === "providerFailure" || outcome === "uncertainProviderFailure";
    await assertContractCase(`PM-124/125: same-decision receipt batch survives restart and ${outcome}`, { timeout: 30_000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), "orchestra-receipt-batch-"));
      let runtime;
      let store;
      t.after(async () => { await runtime?.close(); store?.close(); await rm(root, { recursive: true, force: true }); });
      const turns = [];
      const projectId = "receipt-batch";
      const diagnostics = new FakeOperationalDiagnostics();
      const record = diagnostics.record.bind(diagnostics);
      let activationReleased;
      diagnostics.record = async event => {
        const receipt = await record(event);
        if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === projectId) activationReleased?.resolve();
        return receipt;
      };
      const options = { dataRoot: root, diagnostics, workExecutorFactory: async () => ({
        managerTurns: {
          // Captures the exact receipt batch and injects the selected outcome.
          async decide(input) {
          turns.push(structuredClone(input));
          if (turns.length === 1 && outcome === "correction") throw new Error("MANAGER_TURN_DECISION_INVALID_JSON");
          if (turns.length === 1 && providerFailure) {
            const uncertain = outcome === "uncertainProviderFailure";
            throw new ExecutionFailureError({ version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
              stage: uncertain ? "transport" : "admission", effect: uncertain ? "uncertain" : "notStarted",
              recovery: uncertain ? "reconcile" : "none", identity: { sessionId: "recorded-session" } });
          }
          return { kind: "conversation", reply: "The exact receipts were observed; no new work is authorized." };
          },
        },
      }) };
      runtime = await startSidecar(options);
      const created = await fetch(`http://127.0.0.1:${runtime.port}/projects`, {
        method: "POST", headers: { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" },
        body: JSON.stringify({ project: { id: projectId, name: "Receipt batch", organization: "Local",
          environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
          team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#8f82ff", runtimeKind: "codex-cli" }, consultants: [] } },
          expectedVersion: 1, idempotencyKey: "create-batch-project" }),
      });
      assert.equal(created.status, 201, await created.clone().text());
      await runtime.close(); runtime = undefined;
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      let sequence = 0;
      const attention = new ManagerAttentionService({ events: store, clock: { now: () => "2026-09-15T00:00:00.000Z" },
        eventIds: { nextId: () => `fixture-event:${++sequence}` }, digest: value => createHash("sha256").update(value).digest("hex") });
      const authority = { tenantId: "local", projectId, actor: { kind: "service", id: "orchestra-sidecar" },
        correlationId: "correlation:fixture", classification: ["internal"] };
      const receipts = [];
      for (let index = 0; index < 3; index++) {
        const receipt = await attention.recordCommandReceipt({ sourceId: "decision:fixture", clientRef: `command:${index}`,
          action: "close", workItemId: `task:${index}`, status: "rejected", expectedVersion: index + 1,
          currentVersion: index + 2, reasonCode: "VERSION_CONFLICT", reason: "The exact Task version changed." }, authority);
        receipts.push(receipt);
        await attention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, authority);
      }
      if (outcome === "recoveryFailure") {
        const journal = new ManagerHierarchyCommandJournalService({ events: store,
          clock: { now: () => "2026-09-15T00:00:00.000Z" }, eventIds: { nextId: () => `fixture-event:${++sequence}` },
          digest: value => createHash("sha256").update(value).digest("hex") });
        await journal.accept({ commandId: "broken-plan", sourceMessageId: "message:broken-plan", commandFingerprint: "fixture",
          command: { tenantId: "local", projectId, sourceMessageId: "message:broken-plan", managerId: "lead", attachments: [],
            decision: { kind: "projectWork", intent: "Verify Preview", reply: "Verify Preview", iteration: { title: "Verify", description: "Verify" },
              features: [{ clientRef: "verify", agentId: "lead", kind: "test", action: "verifyPreview", artifactPolicy: "invalid-policy",
                acceptanceCriteria: ["Works"], evidenceRequirements: ["Observation"], stopCondition: "Done" }] } } }, authority);
      }
      store.close(); store = undefined;
      const activate = async () => {
        activationReleased = Promise.withResolvers();
        runtime = await startSidecar(options);
        const result = await fetch(`http://127.0.0.1:${runtime.port}/projects/${projectId}/activate`, {
          method: "POST", headers: { "x-orchestra-session": runtime.sessionToken },
        });
        assert.equal(result.status, 200, await result.clone().text());
        // Activation returns before its asynchronous preparation has released attention. Closing before that boundary
        // correctly cancels activation instead of starting models during shutdown. Join the actual release first, then
        // close drains the admitted Manager queue; no sleeps or timing inference.
        await activationReleased.promise;
        await runtime.close(); runtime = undefined;
      };
      await activate();
      assert.equal(turns.length, outcome === "correction" ? 2 : 1,
        "three receipts require one model turn, plus only the existing addressed correction when applicable");
      for (const turn of turns) {
        assert.deepEqual(turn.projectContext.commandReceipts.filter(receipt => receipt.sourceId !== "broken-plan"), receipts, "all exact receipts reach the deciding Lead, including a failed leader's receipt");
        assert.equal(turn.projectId, projectId);
      }
      if (outcome === "recoveryFailure") {
        assert.deepEqual(turns[0].projectContext.recoveryFailures,
          [{ commandId: "broken-plan", reasonCode: "MANAGER_JIRA_PREVIEW_ARTIFACT_POLICY_INVALID" }]);
        assert.ok(turns[0].projectContext.commandReceipts.some(receipt => receipt.sourceId === "broken-plan" && receipt.status === "rejected"));
      }
      if (outcome === "correction") assert.equal(turns[1].trigger, "managerTurnFailure");
      await activate();
      assert.equal(turns.length, outcome === "correction" ? 2 : 1,
        "restart neither replays consumed siblings nor uses a pending sibling as implicit provider-failure recovery");
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      const recovered = new ManagerAttentionService({ events: store, clock: { now: () => "2026-09-15T00:00:00.000Z" },
        eventIds: { nextId: () => `unused:${++sequence}` }, digest: value => createHash("sha256").update(value).digest("hex") });
      const pending = await recovered.pending({ tenantId: "local", projectId });
      assert.equal(pending.filter(item => item.sourceKind === "commandReceipt").length, providerFailure ? 2 : 0);
      assert.equal(pending.filter(item => item.sourceKind === "managerTurnFailure").length, providerFailure ? 1 : 0, JSON.stringify(pending));
      if (providerFailure) {
        store.close(); store = undefined;
        runtime = await startSidecar(options);
        const retry = await fetch(`http://127.0.0.1:${runtime.port}/projects/${projectId}/manager/retry`, {
          method: "POST", headers: { "x-orchestra-session": runtime.sessionToken },
        });
        assert.equal(retry.status, 200, await retry.clone().text());
        const result = await retry.json();
        // ADR-373: your Retry also continues a turn a lost connection stopped. It is a new turn from current state and
        // receipts that checks what already committed, never a replay of the stopped turn's commands.
        assert.equal(result.retried, 1);
        await runtime.close(); runtime = undefined;
        assert.equal(turns.length, 2, "explicit human retry recovers the original receipt group once");
        assert.deepEqual(turns[1].projectContext.commandReceipts, receipts);
        assert.equal(turns[1].trigger, "reconciliation");
        await activate();
        assert.equal(turns.length, 2, "successful explicit recovery consumes every sibling across restart");
      }
    });
  }
}
