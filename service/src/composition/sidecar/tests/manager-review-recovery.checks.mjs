// ADR-373/447: a prepared manual review survives an automatic continuation or explicit Retry without losing delivery custody.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { ManagerAttentionService } from "../../../../dist/application/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/index.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercise the real submission and Manager queues with fake executors and explicit ordering barriers. */
export async function verifyContract() {
  for (const recovery of ["continuation", "explicitRetry"]) {
    await assertContractCase(`ADR-373/447/PM-124/125: ${recovery} retains a failed review's exact result coverage`, { timeout: 30_000 }, async t => {
      const root = await mkdtemp(join(tmpdir(), "orchestra-review-recovery-"));
      const projectId = `review-${recovery}`;
      const signals = new Map();
      let releasing = false;
      const signal = name => {
        if (!signals.has(name)) {
          signals.set(name, Promise.withResolvers());
          if (releasing) signals.get(name).resolve(false);
        }
        return signals.get(name);
      };
      const diagnostics = new FakeOperationalDiagnostics();
      const record = diagnostics.record.bind(diagnostics);
      diagnostics.record = async event => {
        const receipt = await record(event);
        if (event.projectId === projectId && event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") signal("activated").resolve();
        if (event.projectId === projectId && event.code === "MANAGER_TURN_CONTINUATION_SCHEDULED") signal("failed").resolve();
        return receipt;
      };
      const turns = [];
      let context, runtime, store, executions = 0;
      t.after(async () => {
        releasing = true;
        for (const entry of signals.values()) entry.resolve(false);
        store?.close();
        await runtime?.close();
        await rm(root, { recursive: true, force: true });
      });
      runtime = await startSidecar({ dataRoot: root, diagnostics,
        managerTurnContinuationTiming: { now: () => "2026-10-27T12:00:00.000Z", waitUntil: async () => {
          signal("continuation-waiting").resolve();
          const admitted = await signal("continue").promise;
          signal("continuation-wait-ended").resolve();
          return admitted;
        } },
        workExecutorFactory: async input => {
          context = input;
          return {
            managerTurns: { prepare: async () => {}, decide: async turn => {
              turns.push({ sourceMessageId: turn.sourceMessageId, trigger: turn.trigger, overview: JSON.parse(turn.preparedMcpOverview) });
              signal(`turn-${turns.length}`).resolve();
              if (turns.length === 1) throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED",
                stage: "execution", effect: "uncertain", recovery: "none", identity: {} });
              return { kind: "conversation", reply: "The retained result was reviewed without repeating its work." };
            } },
            assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
              attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
            execute: async command => {
              executions += 1;
              const { taskContext: task, assignment } = command;
              await signal("finish-task").promise;
              const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
                executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
                  acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
              const response = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
                headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
                body: JSON.stringify({ kind: "submission", summary: "The part is built.", idempotencyKey: `submit:${task.workItemId}`,
                  artifactRefs: [], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"],
                  selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:build", evidenceRefs: ["evidence:build"] }],
                    evidence: [{ requirementIndex: 0, refs: ["evidence:build"] }] } }) });
              assert.equal(response.status, 202, await response.clone().text());
              await input.agentBridge.revoke(assignment.attemptId);
              return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
                actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
                contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
            },
          };
        },
      });
      const base = `http://127.0.0.1:${runtime.port}`;
      const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
      const agent = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
      const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1,
        idempotencyKey: "create-review-recovery", project: { id: projectId, name: "Review recovery", organization: "Local",
          environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
          team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
      assert.equal(created.status, 201, await created.clone().text());
      const activated = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(activated.status, 200, await activated.clone().text());
      await signal("activated").promise;
      const project = await context.loadProject(projectId);
      const session = context.managerContextBridge.provision({ projectId, projectRevision: project.revision, agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
      await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:review-recovery", attemptId: "manager:review-recovery",
        contextReceiptId: "receipt:review-recovery", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
      const delegated = await fetch(new URL("/agent/v1/manager/delegate_work", context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId: "delegate-review-recovery",
          arguments: { title: "Review-dependent work", objective: "Build two dependent parts", assignments: ["p", "q"].map(ref => ({
            ref, profileId: "worker", title: `Part ${ref}`, instructions: `Build part ${ref}.`, kind: "implementation", artifactPolicy: "workspaceChanges",
            acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"], completion: "managerReview", stopCondition: "Submit the part.",
            ...(ref === "q" ? { dependsOn: ["p"] } : {}) })) } }) });
      const receipt = await delegated.json();
      assert.equal(receipt.status, "committed", JSON.stringify(receipt));
      const [p, q] = receipt.taskIds;
      signal("finish-task").resolve();
      await signal("failed").promise;
      await signal("continuation-waiting").promise;
      assert.equal(turns.length, 1);
      assert.equal(turns[0].trigger, "consultantUpdate");
      assert.deepEqual(turns[0].overview.awaitingReview.find(({ id }) => id === p)?.holdsUp, [q]);
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      const attention = new ManagerAttentionService({ events: store, clock: { now: () => "2026-10-27T12:00:00.000Z" },
        eventIds: { nextId: () => "unused:event" }, digest: value => createHash("sha256").update(value).digest("hex") });
      const original = await attention.read({ tenantId: "local", projectId, sourceId: turns[0].sourceMessageId });
      assert.equal(original.status, "consumed", "the stopped turn's original source is already acknowledged before recovery");
      assert.deepEqual(original.reviewCoverage.sources.map(({ sourceId, workItemId }) => [sourceId, workItemId]), [[original.sourceId, p]]);
      const failures = await attention.pendingManagerTurnFailures({ tenantId: "local", projectId });
      assert.equal(failures.length, 1);
      const recovering = await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers });
      assert.equal(recovering.status, 200, await recovering.clone().text());
      const snapshot = await recovering.json();
      const activity = snapshot.projection.agentActivity.agents.find(entry => entry.agent.id === "lead");
      assert.equal(activity.status, "recovering", "a durably scheduled continuation is recoverable, without an unavailable-runtime card");
      assert.equal(activity.reasonCode, undefined);
      if (recovery === "continuation") signal("continue").resolve(true);
      else {
        signal("continue").resolve(false);
        await signal("continuation-wait-ended").promise;
        const stopped = await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers });
        assert.equal(stopped.status, 200, await stopped.clone().text());
        assert.notEqual((await stopped.json()).projection.agentActivity.agents.find(entry => entry.agent.id === "lead").status,
          "recovering", "a cancelled wait cannot leave an automatic recovery spinner behind");
        const retried = await fetch(`${base}/projects/${projectId}/manager/retry`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
        assert.equal(retried.status, 200, await retried.clone().text());
        assert.equal((await retried.json()).retried, 1, "explicit Retry owns the consumed original wake-up once");
      }
      await signal("turn-2").promise;
      await runtime.close(); runtime = undefined;
      assert.equal(turns.length, 2, "one recovery review runs; no sibling notification replays completed model work");
      assert.equal(executions, 1, "review recovery never reexecutes the completed subagent or starts its unaccepted dependent");
      assert.equal(turns[1].trigger, recovery === "continuation" ? "managerTurnFailure" : "reconciliation");
      assert.equal(turns[1].sourceMessageId, recovery === "continuation" ? failures[0].attentionSourceId : original.sourceId);
      assert.ok(turns[1].overview.awaitingReview.some(({ id }) => id === p));
      const recovered = await attention.read({ tenantId: "local", projectId, sourceId: turns[1].sourceMessageId });
      assert.equal(recovered.status, "consumed");
      assert.deepEqual(recovered.reviewCoverage.sources, original.reviewCoverage.sources,
        "recovery keeps exact source, Task version and submission identity");
      assert.equal((await attention.pendingManagerTurnFailures({ tenantId: "local", projectId })).length, 0);
      assert.equal((await attention.pending({ tenantId: "local", projectId })).filter(x => x.consultantUpdate?.kind === "submission").length, 0);
    });
  }
}
