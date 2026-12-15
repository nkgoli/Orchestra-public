import { fetchLegacyHumanCommand } from "./legacy-human-command-fixture.mjs";
// Verifies human-authored direct commands, execution, replies, and crash recovery.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { subagentProfileId } from "../../../../dist/domain/index.js";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { parseAgentMentions, parseHumanChatCommand, parseNewHumanChatCommand } from "../../../../dist/domain/index.js";
import { CollaborationService, compileHumanTaskFollowup, humanTaskFollowupActions, humanTaskRetryAction, humanTaskRetryCapability, parseHumanTaskRetry, taskRetryObservations } from "../../../../dist/application/index.js";
import { parseConsultationTurnResult } from "../../../../dist/infrastructure/runtime/coding-agent-consultation-turn.js";
import { parseManagerTurnDecision } from "../../../../dist/infrastructure/index.js";
import { createTechnicalSampleProject } from "./technical-collaboration-sample.mjs";
import { FakeOperationalDiagnostics, FakeProjectOutputCustody } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { LocalProjectGitWorkspace } from "../../../../dist/infrastructure/runtime/local-project-git-workspace.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "../../../../dist/infrastructure/runtime/hardened-git.js";

// Runs the direct-command contract and its merge, reply, and recovery subcontracts.
export async function verifyContract() {
  await verifyHumanExecutionPauseJourney();
  await verifyOperatorRetryJourney();
  await verifyCandidateMergeJourney();
  await verifyReplyContract();
  await verifyResultReplyRecovery();
  await assertContractCase("PM-134/PM-125/NFR-SEC-001: creator parity, update-then-takeover, same-owner recovery and stale fences", { timeout: 60_000 }, async () => {
    for (const humanCreated of [true, false]) {
      const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-task-parity-"));
      const executions = [], continuations = [], decisions = [];
      let sequence = 0, runtime, db, fixturePorts;
      const until = async (read) => {
        for (let count = 0; count < 1000; count++) {
          const value = await read();
          if (value) return value;
          await new Promise((done) => setTimeout(done, 10));
        }
        throw new Error("Task parity fixture did not reach its expected committed state");
      };
      const contract = { taskAction: "work", artifactPolicy: "evidenceOnly", kind: "investigation",
        acceptanceCriteria: ["Verify the bounded fixture."], evidenceRequirements: ["Return checked evidence."],
        stopCondition: "Submit the checked result and stop." };
      try {
        const executor = ({ agentBridge, agentBridgeEndpoint }) => ({
          managerTurns: {
            // Supplies scripted Manager decisions only for the Manager-authored parity case.
            async decide(input) {
            return input.trigger === "humanMessage" ? decisions.shift() : { kind: "conversation", reply: "Receipt recorded." };
            },
          },
          // Issues a fresh fenced assignment for each activation generation.
          async assign(input) { const fence = ++sequence; return { agentId: input.targetAgentId,
            lineageId: `lineage:${input.workItemId}`, attemptId: `attempt:parity:${fence}`, executorId: "executor:parity", fence }; },
          // Captures same-owner continuation without starting a replacement Task.
          async continue(input) { continuations.push(input); },
          // Opens an authenticated bridge session and leaves the parity Task unsettled.
          async execute(input) {
            const { taskContext: task, assignment } = input;
            const session = await agentBridge.provision({ task,
              resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
                acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs },
              agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });
            const call = async (path, body) => {
              const response = await fetch(new URL(`/agent/v1/${path}`, agentBridgeEndpoint()), {
                method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
              return { status: response.status, body: await response.json() };
            };
            executions.push({ ...input, call, bearerToken: session.bearerToken });
            // Hold the fixture Task open; executor prose is not a submission.
            return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture remains open." };
          },
        });
        runtime = await startSidecar({ dataRoot, onStopRequested: () => {}, workExecutorFactory: async ports => {
          fixturePorts = ports;
          return executor(ports);
        } });
        const { base, headers, projectId } = await createTechnicalSampleProject(runtime);
        assert.equal((await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" })).status, 200);
        db = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
        const events = (type, id) => db.prepare("SELECT actor, payload FROM domain_events WHERE aggregate_type = ? AND (? IS NULL OR aggregate_id = ?) ORDER BY global_seq")
          .all(type, id ?? null, id ?? null).map((row) => ({ actor: JSON.parse(row.actor), ...JSON.parse(row.payload) }));
        const readTask = (id) => events("workItem", id).at(-1)?.state;
        const post = async (key, humanCommand) => {
          const projection = (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
          const response = await fetchLegacyHumanCommand(dataRoot, `${base}/phase3/channels/${projection.selectedChannelId}/messages`, { method: "POST", headers,
            body: JSON.stringify({ projectId, expectedVersion: projection.selectedChannelVersion, content: key,
              idempotencyKey: key, ...(humanCommand === undefined ? {} : { humanCommand }) }) });
          assert.equal(response.status, 202, await response.clone().text());
          return response.json();
        };
        const act = async (action) => {
          decisions.push({ kind: "jiraActions", intent: "Apply the exact fixture decision.", reply: action.clientRef, actions: [action] });
          const posted = await post(action.clientRef);
          const receipt = await until(() => events("manager_command_receipt").map(({ receipt }) => receipt)
            .find((item) => item.clientRef === action.clientRef));
          return { posted, receipt };
        };
        if (humanCreated) {
          await post("human-fixture", { kind: "task", agentIds: ["api"], description: "Investigate the fixture.", task: {
            kind: contract.kind, artifactPolicy: contract.artifactPolicy, acceptanceCriteria: contract.acceptanceCriteria,
            evidenceRequirements: contract.evidenceRequirements, stopCondition: contract.stopCondition } });
        } else {
          decisions.push({ kind: "projectWork", intent: "Assign the fixture.", reply: "Fixture assigned.",
            requirements: { desiredOutcome: "Verify the fixture.", requirements: [{ clientRef: "fixture", text: "Verify the bounded fixture.", priority: "P1", priorityRationale: "Correctness." }], assumptions: [], openQuestions: [] },
            iteration: { title: "Fixture", description: "Bounded parity fixture." }, features: [{ clientRef: "fixture", agentId: "api",
              ...contract, taskAction: undefined, action: "work", title: "Investigate the fixture.", description: "Verify the fixture.", requirementRefs: ["fixture"] }] });
          await post("manager-fixture");
        }
        await until(() => executions.length === 1);
        const id = executions[0].taskContext.workItemId;
        const original = readTask(id), originalHistory = events("workItem", id);
        assert.equal(original.lifecycle, "IN_PROGRESS");
        assert.equal(originalHistory[0].actor.kind, humanCreated ? "user" : "agent");
        const direction = structuredClone(original.executionContract.humanDirection);
        assert.equal(Boolean(direction), humanCreated);
        // Attempt credentials cannot invoke project commands, even for the Lead's own Task.
        const forbidden = await fetch(`${base}/phase10/projects/${projectId}/commands`, {
          headers: { authorization: `Bearer ${executions[0].bearerToken}` } });
        assert.equal(forbidden.status, 404);
        for (const [index, owner] of ["lead", "web", "web"].entries()) {
          const predecessor = executions.at(-1), before = readTask(id);
          const revised = { ...contract, acceptanceCriteria: [`Verify revision ${index}.`] };
          const update = await act({ clientRef: `update-${index}`, action: "update", workItemId: id,
            expectedVersion: before.version, ...revised, kind: undefined, description: `Bounded revision ${index}.`, reason: "Clarify the contract before recovery." });
          assert.equal(update.receipt.status, "committed", JSON.stringify(update.receipt));
          assert.equal((await predecessor.call("task/validate")).status, 409, "contract changes invalidate the old packet before takeover");
          const updated = readTask(id);
          assert.deepEqual(updated.executionContract.humanDirection, direction);
          assert.deepEqual(updated.executionContract.acceptanceCriteria, revised.acceptanceCriteria);
          const handover = { clientRef: `handover-${index}`, action: "handover", workItemId: id,
            expectedVersion: updated.version, agentId: owner, ...revised, reason: "Authorize a fresh bounded attempt." };
          const result = await act(handover);
          assert.equal(result.receipt.status, "committed", JSON.stringify(result.receipt));
          await until(() => executions.length === index + 2);
          const successor = executions.at(-1), current = readTask(id);
          assert.equal(subagentProfileId(successor.assignment.agentId), owner);
          assert.notEqual(successor.assignment.attemptId, predecessor.assignment.attemptId);
          assert.ok(successor.assignment.fence > predecessor.assignment.fence);
          assert.equal(current.assignmentGeneration, before.assignmentGeneration + 1);
          assert.equal(current.assignments.filter(({ active }) => active).length, 1);
          assert.equal(current.parentId, original.parentId);
          assert.equal(current.milestoneId, original.milestoneId);
          assert.deepEqual(current.planTask, original.planTask);
          assert.deepEqual(current.executionContract.humanDirection, direction);
          assert.deepEqual(successor.taskContext.executionContract, current.executionContract);
          assert.equal(successor.taskContext.executionContractAuthor, humanCreated ? "human" : "projectManager");
          assert.equal(successor.taskContext.executionContract.git, undefined, "handover invents no execution grant");
          assert.equal((await successor.call("task/validate")).status, 200);
          for (const kind of ["question", "blocked", "progress", "submission"]) {
            const stale = await predecessor.call("updates", { kind, summary: "Obsolete attempt must not write.",
              idempotencyKey: `stale-${index}-${kind}`, artifactRefs: [], checkRefs: [], evidenceRefs: [] });
            assert.equal(stale.status, 409, JSON.stringify(stale.body));
          }
          assert.equal(readTask(id).version, current.version);
          assert.deepEqual(await post(handover.clientRef), result.posted, "duplicate command replay returns the committed message");
          assert.equal(executions.length, index + 2, "replay never activates duplicate execution");
          assert.equal(readTask(id).version, current.version);
          const mutations = events("workItem", id).filter(({ action }) => ["update", "handover"].includes(action));
          assert.equal(mutations.length, (index + 1) * 2);
          for (const event of mutations) {
            assert.equal(event.actor.kind, "agent"); assert.equal(event.actor.id, "lead");
          }
        }
        assert.deepEqual(events("workItem", id).slice(0, originalHistory.length), originalHistory, "original attribution and audit history are immutable");
        const current = readTask(id);
        for (const action of [
          { clientRef: "stale-version", action: "update", expectedVersion: original.version, title: "Rejected stale edit" },
          { clientRef: "foreign-task", action: "update", expectedVersion: current.version, workItemId: "task:outside-project", title: "Rejected foreign edit" },
          { clientRef: "not-rostered", action: "handover", expectedVersion: current.version, agentId: "outsider", ...contract },
          { clientRef: "invalid-lifecycle", action: "start", expectedVersion: current.version, agentId: "web", dependencyWorkItemIds: [], ...contract },
        ]) {
          const result = await act({ workItemId: id, ...action, reason: "Exercise unchanged authorization gates." });
          assert.equal(result.receipt.status, "rejected", JSON.stringify(result.receipt));
          assert.notEqual(result.receipt.reasonCode, "HUMAN_DIRECTED_WORK_REQUIRES_HUMAN_DECISION");
          assert.equal(readTask(id).version, current.version);
        }
        decisions.push({ kind: "conversation", reply: "Continue the exact current Task.", consultantResponses: [
          { clientRef: "continue-current", agentId: "web", workItemId: id, expectedVersion: current.version }] });
        await post("continue-current");
        await until(() => continuations.length === 1);
        assert.equal(continuations[0].workItemId, id);
        assert.equal(executions.length, 4, "continuation is not a fresh attempt");
        if (humanCreated) {
          // A native delegation can wait on a human-owned Task. Let its initial settlement pass finish
          // before the human submission so only the later completion can wake the dependent.
          const { managerContextBridge: managerBridge, agentBridgeEndpoint, loadProject } = fixturePorts;
          const project = await loadProject(projectId);
          const session = managerBridge.provision({ projectId, projectRevision: project.revision,
            agentId: project.team.manager.id, workspaceRoot: dataRoot, runtimeKind: "codex-cli" });
          try {
            await managerBridge.activate(session.subjectId, { sourceMessageId: "message:cross-request",
              attemptId: "manager:cross-request", contextReceiptId: "receipt:cross-request",
              contextReceiptHash: "a".repeat(64), inputAttachments: [] });
            const delegated = await fetch(new URL("/agent/v1/manager/delegate_work", agentBridgeEndpoint()), {
              method: "POST", headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
              body: JSON.stringify({ requestId: "cross-request", arguments: { title: "Use the human result",
                objective: "Continue the investigation", assignments: [{ ref: "use-result", profileId: "api",
                  title: "Continue from the checked result", instructions: "Use the prior findings.", kind: "investigation",
                  artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Findings applied."],
                  evidenceRequirements: ["Cite the checked result."], taskDependencyWorkItemIds: [id] }] } }) });
            assert.equal(delegated.status, 200, await delegated.clone().text());
            const [dependent] = (await delegated.json()).taskIds;
            await until(async () => (await (await fetch(`${base}/local/service/status`, { headers })).json()).busy === false);
            assert.equal(readTask(dependent).lifecycle, "CLAIMED");
            const submitted = await executions.at(-1).call("updates", { kind: "submission", summary: "Bounded fixture verified.",
              idempotencyKey: "human-result", artifactRefs: [], checkRefs: ["check:bounded"], evidenceRefs: ["evidence:bounded"],
              selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:bounded", evidenceRefs: ["evidence:bounded"] }],
                evidence: [{ requirementIndex: 0, refs: ["evidence:bounded"] }] } });
            assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
            await until(() => executions.some(run => run.workItemId === dependent));
            assert.equal(readTask(id).lifecycle, "CLOSED");
            assert.deepEqual(readTask(id).executionContract.humanDirection, direction);
            assert.equal(readTask(dependent).executionContract.humanDirection, undefined);
          } finally { managerBridge.revoke(session.subjectId); }
        }
      } finally {
        db?.close(); await runtime?.close();
        assert.ok(resolve(dataRoot).startsWith(resolve(tmpdir()) + sep));
        await rm(dataRoot, { recursive: true, force: true });
      }
    }
  });

  await assertContractCase("PM-134/NFR-REL-001: Task follow-up survives termination without replacement work or Manager attention", { timeout: 120_000 }, async () => {
    const worker = fileURLToPath(new URL("./human-followup-kill-worker.mjs", import.meta.url));
    for (const point of ["journal-after", "intent-after", "response-after", "effect-before", "effect-after", "delivery-after", "receipt-after"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-followup-kill-"));
      try {
        const killed = spawnSync(process.execPath, ["--no-warnings", worker, root, "kill", point], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.notEqual(killed.status, 0);
        assert.ok(existsSync(join(root, "killed-at.txt")), `${point}: worker exited before the crash boundary (${killed.error?.code ?? killed.status}): ${killed.stderr}`);
        assert.equal(readFileSync(join(root, "killed-at.txt"), "utf8"), point, `${point}: ${killed.stderr}`);
        const recovered = spawnSync(process.execPath, ["--no-warnings", worker, root, "recover", point], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.equal(recovered.status, 0, `${point}: ${recovered.stderr} ${recovered.stdout}`);
        assert.equal(JSON.parse(recovered.stdout).effects, 1);
      } finally { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep)); await rm(root, { recursive: true, force: true }); }
    }
  });
  await assertContractCase("PM-134/NFR-REL-001: hard termination preserves exact human commands, receipts and completion", { timeout: 120_000 }, async () => {
    const worker = fileURLToPath(new URL("./human-direct-kill-worker.mjs", import.meta.url));
    for (const point of ["message-before", "message-after", "journal-after", "task-created-after", "task-started-after", "receipt-after", "execution-midstream", "submission-after", "closure-after", "ack-after", "decision-journal-after", "decision-intent-after", "decision-task-started-after", "decision-receipt-after"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-human-kill-"));
      try {
        const killed = spawnSync(process.execPath, ["--no-warnings", worker, root, "kill", point], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.notEqual(killed.status, 0, `${point}: worker must be forcibly terminated`);
        assert.ok(existsSync(join(root, "killed-at.txt")), `${point}: worker exited before the crash boundary (${killed.error?.code ?? killed.status}): ${killed.stderr}`);
        assert.equal(readFileSync(join(root, "killed-at.txt"), "utf8"), point, `${point}: exact boundary reached; ${killed.stderr}`);
        const recovered = spawnSync(process.execPath, ["--no-warnings", worker, root, "recover", point], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.equal(recovered.status, 0, `${point}: ${recovered.stderr} ${recovered.stdout}`);
        assert.equal(JSON.parse(recovered.stdout).tasks, 1);
      } finally {
        assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  await assertContractCase("PM-134/UI-169: exact human commands reject forged mention ranges and missing contracts", async () => {
    const content = "/task @API Engineer Build the sample";
    assert.deepEqual(parseAgentMentions([{ agentId: "api", label: "API Engineer", start: 6, end: 19 }], content),
      [{ agentId: "api", label: "API Engineer", start: 6, end: 19 }]);
    assert.throws(() => parseAgentMentions([{ agentId: "api", label: "Frontend Engineer", start: 6, end: 19 }], content));
    for (const value of [
      { kind: "task", agentIds: ["api"], description: "Build" },
      { kind: "question", agentIds: ["api", "web"], description: "Explain" },
      { kind: "debate", agentIds: ["api"], description: "Compare" },
      { kind: "research", agentIds: ["api", "api"], description: "Find" },
      { kind: "question", agentIds: ["api"], description: "Explain", managerId: "lead" },
      { kind: "question", agentIds: ["api"], description: "Explain", taskReference: { workItemId: "task", expectedVersion: 0 } },
      { kind: "question", agentIds: ["api"], description: "Explain", taskReference: { workItemId: "task", expectedVersion: 1, untrusted: true } },
      { kind: "research", agentIds: ["api"], description: "Explain", taskReference: { workItemId: "task", expectedVersion: 1 } },
      { kind: "followup", agentIds: ["api"], description: "Continue" },
    ]) assert.throws(() => parseHumanChatCommand(value));
    // ADR-427: historical payloads remain readable, while new standalone assignments and research are retired.
    const researchOptions = { method: "both", maxMinutes: 90, maxAttempts: 12 };
    for (const command of [
      { kind: "research", agentIds: ["api"], description: "Find", research: researchOptions },
      { kind: "question", agentIds: ["api"], description: "Explain" },
      { kind: "task", agentIds: ["api"], description: "Build", task: { kind: "implementation", artifactPolicy: "evidenceOnly",
        acceptanceCriteria: ["Verify"], evidenceRequirements: ["Checked result"], stopCondition: "Submit and stop" } },
    ]) {
      assert.equal(parseHumanChatCommand(command).kind, command.kind, "historical messages remain readable");
      assert.throws(() => parseNewHumanChatCommand(command), /HUMAN_COMMAND_REMOVED/);
    }
    assert.throws(() => parseHumanChatCommand({ kind: "task", agentIds: ["api"], description: "Build", research: researchOptions }));
    assert.equal(parseHumanChatCommand({ kind: "research", agentIds: ["api", "web"], description: "Find" }).kind, "research", "existing research room messages remain readable");
    for (const kind of ["debate", "discuss"]) {
      const oldCommand = { kind, agentIds: ["api", "web"], description: "Compare" };
      assert.equal(parseHumanChatCommand(oldCommand).kind, kind, "existing messages remain readable");
      assert.throws(() => parseNewHumanChatCommand(oldCommand), /HUMAN_COMMAND_REMOVED/);
    }
    assert.equal(parseNewHumanChatCommand({ kind: "followup", agentIds: ["api"], description: "Continue",
      taskReference: { workItemId: "task", expectedVersion: 1, sourceMessageId: "message" } }).kind, "followup", "Reply remains supported");
  });

  await verifyHumanDirectJourney();
}

// Exercise explicit human recovery through the owning HTTP/journal path, including interruption after durable boundaries.
export async function verifyOperatorRetryJourney() {
  await assertContractCase("P10OPERATOREXECRECOVERY-01/FR-RUNTIME-008/009/PM-124/125: only explicit human recovery admits a failed positive generation and preserves its history", { timeout: 60_000 }, async () => {
    for (const [boundary, ordinaryRetry] of [["completed", false], ["journal-after", false], ["handover-after", false], ["rejection-after", false],
      ["completed", true], ["journal-after", true], ["handover-after", true], ["rejection-after", true]]) {
      const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-operator-retry-"));
      const decisions = [], executions = [], preparations = [];
      const diagnostics = new FakeOperationalDiagnostics();
      const originals = new Map(["append", "appendWithPreconditions"].map(method => [method, SqliteEventStore.prototype[method]]));
      let runtime, db, sequence = 0, bearerToken, projectRevision, armed = false, interrupted = false;
      const until = async read => { for (let count = 0; count < 1000; count++) { const value = await read(); if (value) return value;
        await new Promise(done => setTimeout(done, 10)); } throw new Error(`Operator fixture ${boundary} did not reach its bounded expected state: ${JSON.stringify(diagnostics.records.slice(-12).map(({ code, reasonCode }) => ({ code, reasonCode })))}`); };
      const factory = async ({ agentBridge }) => ({
        managerTurns: { async decide(input) { return input.trigger === "humanMessage" ? decisions.shift() : { kind: "conversation", reply: "Receipt recorded." }; } },
        async assign(input) { const fence = ++sequence; return { agentId: input.targetAgentId, lineageId: `lineage:${input.workItemId}`,
          attemptId: `attempt:operator:${fence}`, executorId: "executor:operator", fence }; },
        async execute(input) {
          executions.push(input);
          if (input.taskContext.assignmentGeneration === 2) throw new Error("SYNTHETIC_OPERATOR_GEN2_FAILURE");
          const session = await agentBridge.provision({ task: input.taskContext, resolved: { objective: "fixture", requirements: [],
            acceptanceCriteria: [], decisionsAndSources: [] }, agentId: input.assignment.agentId,
            attemptId: input.assignment.attemptId, executorId: input.assignment.executorId });
          bearerToken = session.bearerToken;
          return { ...input.assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Retained fixture." };
        },
        async prepareRetry(input) {
          preparations.push(input); assert.equal(input.executionStarted, true); assert.equal(input.workItem.assignmentGeneration, 2);
          if (ordinaryRetry) assert.equal(input.operatorRetry, undefined, "ordinary failed-execution Retry never consumes audited custody repair");
          else { assert.equal(input.operatorRetry.projectRevision, projectRevision); assert.ok(input.operatorRetry.commandId.startsWith("human-command:"));
            await input.operatorRetry.assertCurrent(); }
          if (boundary === "rejection-after") throw new Error("ACP_PROCESS_OWNER_STILL_RUNNING");
        },
      });
      try {
        runtime = await startSidecar({ dataRoot, diagnostics, workExecutorFactory: factory });
        let { base, headers, projectId } = await createTechnicalSampleProject(runtime);
        projectRevision = (await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json()).projectRevision;
        const activate = () => fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
        assert.equal((await activate()).status, 200);
        db = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
        const events = (type, id) => db.prepare("SELECT actor, payload FROM domain_events WHERE aggregate_type = ? AND (? IS NULL OR aggregate_id = ?) ORDER BY global_seq")
          .all(type, id ?? null, id ?? null).map(row => ({ actor: JSON.parse(row.actor), ...JSON.parse(row.payload) }));
        const readTask = id => events("workItem", id).at(-1)?.state;
        const post = async key => { const projection = (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
          const response = await fetch(`${base}/phase3/channels/${projection.selectedChannelId}/messages`, { method: "POST", headers,
            body: JSON.stringify({ projectId, expectedVersion: projection.selectedChannelVersion, content: key, idempotencyKey: key }) });
          assert.equal(response.status, 202, await response.clone().text()); };
        const contract = { action: "work", artifactPolicy: "evidenceOnly", kind: "investigation", acceptanceCriteria: ["Verify fixture."],
          evidenceRequirements: ["Return checked evidence."], stopCondition: "Submit and stop." };
        decisions.push({ kind: "projectWork", intent: "Assign fixture.", reply: "Fixture assigned.",
          requirements: { desiredOutcome: "Verify fixture.", requirements: [{ clientRef: "fixture", text: "Verify fixture.", priority: "P1", priorityRationale: "Correctness." }], assumptions: [], openQuestions: [] },
          iteration: { title: "Fixture", description: "Bounded fixture." }, features: [{ ...contract, clientRef: "fixture", agentId: "api",
            title: "Investigate fixture.", description: "Verify fixture.", requirementRefs: ["fixture"] }] });
        await post("operator-fixture"); await until(() => executions.length === 1);
        const id = executions[0].taskContext.workItemId, first = readTask(id), owner = executions[0].assignment.agentId;
        decisions.push({ kind: "jiraActions", intent: "Retry fixture.", reply: "Retry recorded.", actions: [{ ...contract, action: "handover",
          taskAction: contract.action, clientRef: "gen2", workItemId: id, expectedVersion: first.version, agentId: owner, reason: "Retain the same owner." }] });
        await post("operator-gen2");
        const activation = await until(() => events("manager_hierarchy_command").map(({ snapshot }) => snapshot)
          .find(snapshot => snapshot.command.commandKind === "managedActivation" && snapshot.command.workItemId === id &&
            snapshot.command.assignmentGeneration === 2 && snapshot.result?.status === "failed"));
        assert.equal(activation.status, "completed");
        assert.ok(activation.completedStepIds.includes("execution"), "legacy readers retain the positive execution marker");
        assert.ok(activation.completedStepIds.includes(`execution:${executions.find(value => value.taskContext.assignmentGeneration === 2).assignment.attemptId}`),
          "the failed current-generation activation retains its positive exact-attempt checkpoint");
        const before = readTask(id), history = events("workItem", id), journals = events("manager_hierarchy_command").filter(({ snapshot }) => snapshot.commandId === activation.commandId);
        const policyJournals = events("manager_hierarchy_command").filter(({ snapshot }) => snapshot.command.executionPolicy !== undefined);
        assert.ok(policyJournals.length > 0, "the original Task completion policy is recorded in its authored hierarchy journal");
        const failedAttemptId = executions.find(value => value.taskContext.assignmentGeneration === 2).assignment.attemptId;
        const decision = { kind: ordinaryRetry ? "taskRetry" : "operatorRetry", intent: "Continue retained work without replaying unknown operations.",
          workItemId: id, expectedVersion: before.version, clientRef: "recover",
          ...(ordinaryRetry ? { expectedAgentId: owner, expectedAttemptId: failedAttemptId } : {}) };
        if (ordinaryRetry) {
          assert.deepEqual(parseHumanTaskRetry(decision), decision);
          const observation = taskRetryObservations([activation]).get(`${id}:2`);
          const capability = { workItemId: id, expectedVersion: before.version, agentId: owner, agentAttemptId: failedAttemptId };
          assert.deepEqual(humanTaskRetryCapability(before, observation), capability);
          assert.deepEqual(humanTaskRetryCapability(before, { ...observation, failure: { cause: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE" } }),
            { ...capability, requestTooLarge: true });
          assert.deepEqual(humanTaskRetryCapability(before, taskRetryObservations([{ ...activation,
            completedStepIds: [`execution:${failedAttemptId}`] }]).get(`${id}:2`)), capability,
            "an exact qualified execution checkpoint alone proves entry, as the authoritative observation does");

          for (const patch of [{ lifecycle: "CLOSED" }, { lifecycle: "CANCELLED" }, { waitKind: "EXTERNAL" }, { reconciliationRequired: true },
            { executionContract: { ...before.executionContract, remoteExecution: { destinationId: "remote" } } }]) {
            assert.equal(humanTaskRetryCapability({ ...before, ...patch }, observation), undefined);
          }
          for (const change of [{ expectedAttemptId: "attempt:old" }, { expectedAgentId: "other.sub-owner" }, { expectedVersion: before.version + 1 }]) {
            assert.throws(() => humanTaskRetryAction(before, { ...decision, ...change }, observation), /TASK_RETRY_NOT_CURRENT/);
          }
          assert.equal(humanTaskRetryCapability(before, { ...observation, status: "pending" }), undefined);
          assert.equal(humanTaskRetryCapability(before, { ...observation, executionAttemptId: undefined }), undefined);
          const snapshots = [
            { ...activation, version: 1, result: undefined, completedAt: undefined, completedStepIds: [] },
            { ...activation, version: 2, result: undefined, completedAt: undefined, completedStepIds: [`execution:${failedAttemptId}`] },
            { ...activation, version: 3 },
          ];
          for (const ordered of [snapshots, [...snapshots].reverse()]) {
            assert.deepEqual(humanTaskRetryCapability(before, taskRetryObservations(ordered).get(`${id}:2`)), capability,
              "the latest journal version wins for one activation attempt, independent of feed ordering");
          }
          const newer = { ...activation, version: 1, command: { ...activation.command, attempt: activation.command.attempt + 1 }, result: undefined, completedAt: undefined, completedStepIds: [] };
          for (const ordered of [[activation, newer], [newer, activation]]) {
            assert.equal(humanTaskRetryCapability(before, taskRetryObservations(ordered).get(`${id}:2`)), undefined,
              "a later pending start suppresses an older failed start regardless of journal version or feed order");
          }
          // The cockpit offers Retry only once the failed attempt no longer counts as running, queued or recovering. That can trail
          // the failed activation journal read above, so wait (bounded) for the capability, then compare it exactly.
          const retry = await until(async () => (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json())
            .projection.agentActivity.agents.flatMap(entry => entry.tasks).find(task => task.id === id)?.retry);
          assert.deepEqual(retry, capability);
        }
        assert.throws(() => parseManagerTurnDecision(JSON.stringify(decision)), /INVALID|REJECTED|unsupported|Unexpected/i);
        const send = (key, value = decision, auth = headers) => fetch(`${base}/phase10/projects/${projectId}/commands`, { method: "POST", headers: auth,
          body: JSON.stringify({ projectRevision, idempotencyKey: key, decision: value }) });
        assert.equal((await send("operator", decision, { "content-type": "application/json" })).status, 401);
        assert.equal((await send("operator", decision, { authorization: `Bearer ${bearerToken}`, "content-type": "application/json" })).status, 404);
        assert.equal((await send("stale", { ...decision, expectedVersion: first.version })).status, 409);
        assert.equal((await send("fields", { ...decision, ownerAgentId: "lead" })).status, 400);
        if (ordinaryRetry) {
          assert.equal((await send("old-attempt", { ...decision, expectedAttemptId: "attempt:old" })).status, 409);
          assert.equal((await send("old-owner", { ...decision, expectedAgentId: "other.sub-owner" })).status, 409);
        }
        for (const [method, original] of originals) SqliteEventStore.prototype[method] = async function(request, ...rest) {
          if (interrupted) throw new Error("SYNTHETIC_OPERATOR_STORE_UNAVAILABLE");
          const result = await original.call(this, request, ...rest), payload = request.event.payload;
          if (armed && result.status === "appended" && ((boundary === "journal-after" && payload.snapshot?.command?.commandKind === (ordinaryRetry ? "humanTaskRetry" : "humanOperatorRetry")) ||
              (boundary === "handover-after" && payload.action === "handover" && payload.state?.assignmentGeneration === 3 && request.event.actor.kind === "user") ||
              (boundary === "rejection-after" && payload.receipt?.decisionAuthority === "human" && payload.receipt.clientRef === "recover"))) {
            interrupted = true; throw new Error("SYNTHETIC_OPERATOR_STORE_UNAVAILABLE");
          }
          return result;
        };
        armed = boundary !== "completed";
        const response = await send("operator"), firstResult = await response.json();
        for (const [method, original] of originals) SqliteEventStore.prototype[method] = original;
        if (boundary !== "completed") {
          assert.equal(interrupted, true, boundary); assert.equal(response.status, 500);
          await runtime.close(); runtime = await startSidecar({ dataRoot, diagnostics, workExecutorFactory: factory });
          base = `http://127.0.0.1:${runtime.port}`; headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
          const preparedCount = preparations.length;
          assert.equal((await activate()).status, 200);
          assert.equal(preparations.length, preparedCount, "startup cannot consume the pending human operator command");
          const replay = await send("operator"), replayResult = await replay.json(); assert.equal(replay.status, 202, JSON.stringify(replayResult));
          assert.equal(preparations.length, boundary === "journal-after" ? 1 : preparedCount, "durable committed or rejected action skips repeated custody effects");
          if (boundary === "rejection-after") {
            assert.equal(replayResult.receipts.find(({ clientRef }) => clientRef === "recover").reasonCode, "ACP_PROCESS_OWNER_STILL_RUNNING");
            assert.deepEqual(readTask(id), before); continue;
          }
        } else {
          assert.equal(response.status, 202, JSON.stringify(firstResult)); assert.ok(firstResult.receipts.every(({ status }) => status === "committed"));
          const repeats = await Promise.all([send("operator"), send("operator")]);
          for (const replay of repeats) assert.deepEqual(await replay.json(), firstResult);
        }
        await until(() => executions.some(({ taskContext }) => taskContext.assignmentGeneration === 3));
        const after = readTask(id);
        assert.equal(after.assignmentGeneration, 3); assert.equal(after.version, before.version + 1);
        assert.equal(after.assignments.findLast(({ active }) => active).owner.id, owner);
        assert.deepEqual(after.executionContract, before.executionContract);
        assert.equal(after.executionContract.humanDirection, undefined, "operator recovery preserves the recorded Task policy without making a human-authored replacement");
        assert.equal(events("workItem", id).at(-1).actor.kind, "user");
        assert.deepEqual(events("workItem", id).slice(0, history.length), history);
        assert.deepEqual(events("manager_hierarchy_command").filter(({ snapshot }) => snapshot.commandId === activation.commandId), journals);
        assert.deepEqual(events("manager_hierarchy_command").filter(({ snapshot }) => snapshot.command.executionPolicy !== undefined), policyJournals);
        assert.equal(preparations.length, 1); assert.equal(executions.filter(({ taskContext }) => taskContext.assignmentGeneration === 3).length, 1);
        assert.equal((await send("operator", { ...decision, intent: "Changed intent." })).status, 409);
        assert.equal((await send("different-command")).status, 409);
        if (ordinaryRetry) {
          const cockpit = (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
          assert.equal(cockpit.agentActivity.agents.flatMap(entry => entry.tasks).find(task => task.id === id)?.retry, undefined,
            "the old failed attempt cannot remain retryable after the handover");
        }
      } finally {
        for (const [method, original] of originals) SqliteEventStore.prototype[method] = original;
        db?.close(); await runtime?.close(); assert.ok(resolve(dataRoot).startsWith(resolve(tmpdir()) + sep));
        await rm(dataRoot, { recursive: true, force: true });
      }
    }
  });
}

// Verifies a finished Task's real Git changes merge automatically, with no merge route, and the merge survives restart.
export async function verifyCandidateMergeJourney() {
  await assertContractCase("ADR-300/PM-134/UI-159: a finished Task's real Git changes merge automatically with zero Manager turns and survive restart", { timeout: 60_000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-click-merge-"));
    let runtime, sequence = 0, managerTurns = 0;
    const attempts = new Map(), executions = [], failures = [], gitCommands = [];
    const git = (root, args) => {
      gitCommands.push(args);
      const result = spawnSync("git", hardenedGitArguments(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], "local"),
        { cwd: root, env: hardenedGitEnvironment(process.env), encoding: "utf8", windowsHide: true, timeout: 10_000 });
      assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
    };
    const custody = new LocalProjectGitWorkspace({ stateRoot: join(dataRoot, "git-state"), workspaceRoot: join(dataRoot, "workspaces"),
      now: () => new Date().toISOString(), createId: () => `git-${++sequence}` });
    const observations = [{ runtimeKind: "codex-cli", displayName: "Codex", state: "available", reason: "authenticated" }];
    const codingAgentReadiness = { snapshot: () => observations,
      // Returns the fixture runtime observation without probing a live provider.
      async refresh() { return observations; },
      // Returns the two models used to prove exact configured-model selection.
      async refreshModels() { return [{ id: "gpt-5.6-terra", label: "Terra" }, { id: "gpt-5.6-luna", label: "Luna" }]; } };
    const factory = async ({ agentBridge, agentBridgeEndpoint, loadProject }) => ({
      managerTurns: {
        // Records any forbidden Manager activation during the human merge.
        async decide() { managerTurns++; return { kind: "conversation", reply: "Unexpected Manager turn" }; },
      },
      // Reports whether the exact merge Task already crossed execution start.
      async taskActivationState({ workItemId }) { return executions.some(value => value.workItemId === workItemId) ? "started" : "notStarted"; },
      // Allocates the Git attempt used to produce the source candidate.
      async assign(input) {
        const fence = ++sequence;
        const assignment = { agentId: input.targetAgentId, lineageId: `lineage:${input.workItemId}`, attemptId: `attempt:merge-${fence}`, executorId: "executor:merge-fixture", fence };
        const attempt = await custody.allocate({ projectId: input.projectId, workItemId: input.workItemId, agentId: assignment.agentId,
          attemptId: assignment.attemptId, fence, git: input.managerTask.git });
        attempts.set(assignment.attemptId, attempt); return assignment;
      },
      // Produces or integrates the candidate in its retained Git workspace.
      async execute(input) {
        const { assignment, taskContext: task } = input, attempt = attempts.get(assignment.attemptId);
        executions.push(input);
        try {
          await custody.activateAttempt(attempt, async () => {});
          const contract = task.executionContract, source = contract.git.sourceCandidates?.[0];
          if (source) {
            assert.equal(subagentProfileId(assignment.agentId), "api");
            const owner = (await loadProject(input.projectId)).team.consultants.find(agent => agent.id === "api");
            assert.equal(owner.runtimeKind, "codex-cli"); assert.equal(owner.configuredModel, "gpt-5.6-luna");
            assert.match(task.managerTask.summary, /Merge/u);
            const target = await custody.nativeRepository(input.projectId);
            git(target.root, ["fetch", "--no-tags", attempt.workspace, source.commitSha]);
            git(target.root, ["merge", "--ff-only", "--no-overwrite-ignore", source.commitSha]);
          } else {
            await writeFile(join(attempt.workspace, "counter.txt"), "counter fixture\n");
            git(attempt.workspace, ["add", "counter.txt"]);
            git(attempt.workspace, ["commit", "--quiet", "-m", "Counter fixture"]);
          }
          const session = await agentBridge.provision({ task, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
            acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs },
            agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId },
          { workspaceRoot: attempt.workspace, continuity: { leaseId: assignment.attemptId, attemptVersion: 1,
            assignmentGeneration: task.assignmentGeneration, leaseGeneration: 1, fence: assignment.fence } });
          const evidenceRefs = ["evidence:merge-fixture"], checkRef = "check:merge-fixture";
          const response = await fetch(new URL("/agent/v1/updates", agentBridgeEndpoint()), { method: "POST",
            headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
            body: JSON.stringify({ kind: "submission", summary: source ? "Merged the requested candidate." : "Candidate ready.",
              idempotencyKey: `${assignment.attemptId}:submit`, artifactRefs: [], checkRefs: [checkRef], evidenceRefs,
              selfCheckReport: { criteria: contract.acceptanceCriteria.map((_, criterionIndex) => ({ criterionIndex, passed: true, checkRef, evidenceRefs })),
                evidence: contract.evidenceRequirements.map((_, requirementIndex) => ({ requirementIndex, refs: evidenceRefs })) } }) });
          assert.equal(response.status, 202, await response.text());
          await agentBridge.revoke(assignment.attemptId);
        } catch (error) { failures.push(error); }
        return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture finished" };
      },
    });
    const until = async read => {
      for (let n = 0; n < 1500; n++) { assert.deepEqual(failures, []); const value = await read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.fail("Merge fixture did not reach the expected committed state");
    };
    try {
      runtime = await startSidecar({ dataRoot, projectGit: custody, workExecutorFactory: factory, codingAgentReadiness });
      t.diagnostic("initial sidecar started");
      const setup = await createTechnicalSampleProject(runtime), { projectId } = setup;
      t.diagnostic("sample project created");
      let { base, headers } = setup;
      const accounts = await (await fetch(`${base}/settings/provider-accounts`, { headers })).json();
      const enabled = await fetch(`${base}/settings/provider-accounts/model-preferences`, { method: "POST", headers,
        body: JSON.stringify({ expectedVersion: accounts.version, idempotencyKey: "merge-fixture-models", runtimeKind: "codex-cli",
          enabledModelIds: ["", "gpt-5.6-terra", "gpt-5.6-luna"], defaultModelId: "" }) });
      assert.equal(enabled.status, 200, await enabled.text());
      const member = (id, name, configuredModel) => ({ id, name, role: id === "lead" ? "Product Manager" : "Engineer", color: "#7ea8ee", runtimeKind: "codex-cli", configuredModel });
      const configured = await fetch(`${base}/projects/${projectId}/team`, { method: "PUT", headers,
        body: JSON.stringify({ team: { manager: member("lead", "Lead", "gpt-5.6-terra"),
          consultants: [member("api", "Builder", "gpt-5.6-luna"), member("web", "Other", "gpt-5.6-terra")] },
          expectedProjectRevision: 2, expectedVersion: 3, idempotencyKey: "merge-model-selection" }) });
      assert.equal(configured.status, 200, await configured.text());
      t.diagnostic("team configured");
      const activate = async () => { const result = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" }); assert.equal(result.status, 200, await result.text()); };
      const read = async () => {
        const response = await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers });
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.ok(body.projection, `Missing cockpit projection: ${JSON.stringify(body)}`);
        return body.projection;
      };
      await activate();
      const view = await read();
      const response = await fetchLegacyHumanCommand(dataRoot, `${base}/phase3/channels/${view.selectedChannelId}/messages`, { method: "POST", headers,
        body: JSON.stringify({ projectId, expectedVersion: view.selectedChannelVersion, content: "Build a counter fixture.", idempotencyKey: "merge-source",
          humanCommand: { kind: "task", agentIds: ["api"], description: "Build a counter fixture.", task: { kind: "implementation", artifactPolicy: "workspaceChanges",
            acceptanceCriteria: ["A counter file is committed."], evidenceRequirements: ["Return the checked commit."], stopCondition: "Submit and stop." } } }) });
      assert.equal(response.status, 202, await response.text());
      t.diagnostic("source Task accepted");
      // ADR-300: the finished Task's changes merge before it closes; nobody clicks anything.
      const change = await until(async () => (await read()).gitChanges?.find(item => item.status === "integrated"));
      t.diagnostic("source candidate merged automatically");
      assert.equal(change.mergeReasonCode, undefined);
      assert.equal((await custody.observeCandidateMerge(projectId, change.candidateId)).containsCandidate, true);
      assert.equal(executions.length, 1, "only the source Task executes through the agent runtime; no merge Task exists");
      assert.equal(managerTurns, 0);
      assert.equal(gitCommands.some(args => args[0] === "push"), false);
      const path = `/projects/${projectId}/workspace/candidates/${change.candidateId}/merge`;
      assert.equal((await fetch(base + path, { headers })).status, 404, "the human merge route is gone");
      assert.equal((await fetch(base + path, { method: "POST", headers, body: "{}" })).status, 404);
      await runtime.close();
      runtime = await startSidecar({ dataRoot, projectGit: custody, workExecutorFactory: factory, codingAgentReadiness });
      t.diagnostic("recovery sidecar started");
      base = `http://127.0.0.1:${runtime.port}`; headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
      await activate();
      const restored = (await read()).gitChanges?.find(item => item.candidateId === change.candidateId);
      t.diagnostic("merged state restored");
      assert.equal(restored?.status, "integrated", "the recorded merge survives restart without reading Git");
      assert.equal(executions.length, 1); assert.equal(managerTurns, 0);
      assert.deepEqual(failures, []);
    } finally {
      await runtime?.close();
      assert.ok(resolve(dataRoot).startsWith(resolve(tmpdir()) + sep));
      // Native Git can release its final Windows directory handle just after exit.
      await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

// Verifies compilation and validation of addressed human replies to Task results.
export async function verifyReplyContract() {
  await assertContractCase("PM-134/FR-GIT-001/006/NFR-SEC-001: recipient decisions retain one Task while binding selected publication and push operations", () => {
    const state = { id: "task:one", projectId: "project", version: 12, kind: "implementation", lifecycle: "CLOSED", checks: [{ key: "self-check" }],
      assignments: [{ active: true, owner: { kind: "agent", id: "owner" } }], executionContract: { action: "work", artifactPolicy: "workspaceChanges",
        acceptanceCriteria: ["Complete the requested result."], evidenceRequirements: ["Record the checks."], stopCondition: "Submit the checked result.",
        git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work" } } };
    const envelope = { projectId: "project", projectRevision: 3, sourceMessageId: "message:reply", actorId: "human", agentId: "owner", workItemId: "task:one",
      expectedVersion: 12, instructions: "Merge my submitted result.", sourceReportId: "message:original", artifactRefs: ["artifact:git-candidate:original"],
      candidate: { candidateId: "original", commitSha: "b".repeat(40), branch: "codex/source-comments", accepted: true },
      repository: { repositoryId: "repo", repositoryGeneration: 1, headCommit: "a".repeat(40), integrationRef: "refs/heads/main" }, githubConnected: false };
    const integrate = { action: "integrate", githubPublish: false };
    const compiled = compileHumanTaskFollowup(state, envelope, integrate);
    assert.deepEqual(compiled.actions.map(({ action, workItemId }) => [action, workItemId]), [["reopen", state.id], ["handover", state.id]]);
    assert.equal(compiled.actions[1].agentId, "owner");
    assert.equal(compiled.git.operation, "work", "publication continues the existing Task action");
    assert.deepEqual(compiled.git.sourceCandidates, [{ candidateId: "original", commitSha: "b".repeat(40), workItemVersion: 12 }]);
    assert.equal(compiled.git.targetRef, "refs/heads/main");
    assert.equal(compiled.actions[1].githubOperations, undefined, "merging does not infer remote publication");
    const continueReply = compileHumanTaskFollowup(state, envelope, { action: "continue", githubPublish: false });
    assert.deepEqual(continueReply.git.baseCandidate, { candidateId: "original", workItemVersion: 12 });
    assert.equal(continueReply.git.baseCommit, "b".repeat(40));
    assert.equal(continueReply.humanDirection.followup.instructions, envelope.instructions);
    const publish = compileHumanTaskFollowup(state, { ...envelope, githubConnected: true }, { ...integrate, githubPublish: true });
    assert.deepEqual(publish.actions[1].githubOperations, ["repositoryPublish"]);
    for (const plan of [compiled, continueReply, publish]) assert.equal(parseManagerTurnDecision(JSON.stringify({ kind: "jiraActions", intent: "Apply the exact human reply.", reply: "Continuing this Task.", actions: plan.actions })).actions.length, 2);
    assert.deepEqual(compileHumanTaskFollowup(state, envelope, { action: "answer", githubPublish: false }).actions, []);
    assert.deepEqual(humanTaskFollowupActions(state, { ...envelope, candidate: undefined }), ["answer"]);
    for (const invalid of [ { ...envelope, expectedVersion: 11 }, { ...envelope, agentId: "other" }, { ...envelope, workItemId: "other" }, { ...envelope, projectId: "other" } ])
      assert.throws(() => compileHumanTaskFollowup(state, invalid, integrate));
    assert.equal(compileHumanTaskFollowup(state, { ...envelope, candidate: { ...envelope.candidate, accepted: false } }, integrate).git.operation, "work");
    assert.deepEqual(compileHumanTaskFollowup(state, envelope, { ...integrate, githubPublish: true }).actions[1].githubOperations, ["repositoryPublish"],
      "an explicit native push does not depend on the optional GitHub connector");
    const response = { recommendation: "I will continue this same Task.", findings: [], risks: [], openQuestions: [], taskFollowup: integrate };
    assert.equal(parseConsultationTurnResult(JSON.stringify(response), true).taskFollowup.action, "integrate");
    assert.throws(() => parseConsultationTurnResult(JSON.stringify(response)), /CONSULTATION_RESPONSE_INVALID/u);
    for (const taskFollowup of [undefined, { action: "createTask", githubPublish: false }, { action: "answer", githubPublish: true }, { ...integrate, agentId: "other" }]) {
      assert.throws(() => parseConsultationTurnResult(JSON.stringify({ ...response, taskFollowup }), true));
    }
  });
}

// Verifies result replies remain single-effect across every crash boundary.
export async function verifyResultReplyRecovery() {
  await assertContractCase("PM-134/NFR-REL-001: executable result replies survive every committed decision and handover boundary", { timeout: 120_000 }, async () => {
    const worker = fileURLToPath(new URL("./human-result-reply-kill-worker.mjs", import.meta.url));
    for (const point of ["message-after", "journal-after", "decision-after", "reopen-after", "handover-after", "handover-receipt-after", "journal-completed-after"]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-result-reply-kill-"));
      try {
        const killed = spawnSync(process.execPath, ["--no-warnings", worker, root, "kill", point], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.notEqual(killed.status, 0);
        assert.ok(existsSync(join(root, "killed-at.txt")), `${point}: worker exited before the crash boundary (${killed.error?.code ?? killed.status}): ${killed.stderr}`);
        assert.equal(readFileSync(join(root, "killed-at.txt"), "utf8"), point, `${point}: ${killed.stderr}`);
        const recovered = spawnSync(process.execPath, ["--no-warnings", worker, root, "recover", point], { encoding: "utf8", timeout: 30_000, windowsHide: true });
        assert.equal(recovered.status, 0, `${point}: ${recovered.stderr} ${recovered.stdout}`);
        assert.equal(JSON.parse(recovered.stdout).executions, 2);
      } finally { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep)); await rm(root, { recursive: true, force: true }); }
    }
  });
}

// Drives direct Tasks, questions, follow-ups, and restart through public HTTP routes.
export async function verifyHumanDirectJourney() {
  await assertContractCase("ADR-427/PM-134/UI-169: saved direct Tasks, questions and research still settle and recover without a Manager turn", { timeout: 60_000 }, async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-human-command-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const outputCustody = new FakeProjectOutputCustody();
    const submittedRevision = "a".repeat(64);
    const outputAttempts = new Set();
    const observed = { managerTurns: 0, executions: [], questions: [], continuations: [], invalidSubmissions: [], failures: [], completed: 0 };
    const waits = [];
    const roomOpenings = new Map();

    const waitForRuns = (count) => observed.completed >= count ? Promise.resolve() : new Promise((done, reject) => {
      const timer = setTimeout(() => { for (const gate of roomOpenings.values()) gate.waiters.forEach((done) => done()); reject(new Error(`Expected ${count} runs; completed ${observed.completed}; executions ${observed.executions.length}; failures ${observed.failures.map(String).join("; ")}`)); }, 15_000);
      waits.push({ count, done: () => { clearTimeout(timer); done(); } });
    });
    let runtime;
    let assignmentSequence = 0;
    const followupDecisions = new Map();

    const factory = async ({ agentBridge, agentBridgeEndpoint }) => ({
      outputCustody,
      prepareOutputSubmission: async ({ attemptId }) => outputAttempts.has(attemptId) ? { revision: submittedRevision } : null,
      managerTurns: {
        // Records any forbidden Manager activation during human-owned work.
        async decide() { observed.managerTurns++; return { kind: "conversation", reply: "Unexpected Manager turn." }; },
      },
      consultationExecutor: {
        // Answers direct questions and interprets addressed result follow-ups.
        async consult(input) { observed.questions.push(input); return { recommendation: "The direct answer is 42.", findings: [], risks: [], openQuestions: [],
        ...(input.humanTaskFollowup === undefined ? {} : { taskFollowup: followupDecisions.get(input.humanTaskFollowup.envelope.instructions) ?? { action: "answer", githubPublish: false } }) }; } },

      // Captures a same-owner continuation issued by the human.
      async continue(input) { observed.continuations.push(input); },

      // Issues a fresh fenced attempt for each human-directed activation.
      async assign(input) { const fence = ++assignmentSequence; return { agentId: input.targetAgentId, lineageId: `lineage:${input.workItemId}`,
        attemptId: `attempt:${input.workItemId}:${fence}`, executorId: "executor:human-fixture", fence }; },

      // Exercises bridge authority and typed submission for the exact human Task.
      async execute(input) {
        observed.executions.push(input);
        const { assignment, taskContext } = input;
        const session = await agentBridge.provision({ task: taskContext,
          resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
            acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
          agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });

        const call = async (path, body) => {
          const response = await fetch(new URL(`/agent/v1/${path}`, agentBridgeEndpoint()), {
            method: "POST", headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
            body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
          return { status: response.status, body: await response.json() };
        };
        try {
          const contract = taskContext.executionContract;
          assert.equal(contract.humanDirection.completion, "onValidatedSubmission");
          assert.equal(taskContext.executionContractAuthor, "human");
          const forbidden = await fetch(`http://127.0.0.1:${runtime.port}/phase10/projects/${taskContext.scope.projectId}/commands`, {
            headers: { authorization: `Bearer ${session.bearerToken}` } });
          assert.equal(forbidden.status, 404, "attempt credentials cannot leave the bridge namespace");
          assert.equal((await forbidden.json()).code, "RESOURCE_NOT_FOUND");
          if (taskContext.managerTask.summary === "Wait for human direction." &&
            observed.executions.filter((execution) => execution.taskContext.workItemId === taskContext.workItemId).length === 1) {
            const question = await call("updates", { kind: "question", summary: "@manager Which constraint should I use?", artifactRefs: [], checkRefs: [], evidenceRefs: [], idempotencyKey: `${assignment.attemptId}:question` });
            assert.equal(question.status, 202, JSON.stringify(question.body));
            return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Awaiting the human." };
          }
          let evidenceRefs = ["evidence:fixture"];
          if (contract.deliberation) {
            const room = contract.deliberation;
            const retrying = observed.executions.filter((execution) => execution.taskContext.workItemId === taskContext.workItemId).length > 1;
            if (retrying) {
              const timeline = await call("deliberation/read", { sessionId: room.sessionId });
              assert.equal(timeline.status, 200, JSON.stringify(timeline.body));
              const existing = timeline.body.contributions.filter((item) => item.writtenBy === assignment.agentId);
              assert.equal(existing.length, 2, "the retry can read its committed opening and peer reply");
              evidenceRefs = existing.map((item) => item.recordId);
            } else {
              const opening = await call("deliberation/contributions", { sessionId: room.sessionId, sequence: 1, kind: "fact",
                content: "The sample evidence supports the stated result.", idempotencyKey: `${assignment.attemptId}-opening`,
                ...(room.chatroom.mode === "research" ? { sources: [{ title: "Fixture specification", ref: "evidence:fixture" }] } : {}) });
              assert.equal(opening.status, 201, JSON.stringify(opening.body));
              const gate = roomOpenings.get(room.sessionId) ?? { count: 0, waiters: [] };
              roomOpenings.set(room.sessionId, gate); gate.count++;
              if (gate.count === room.participantAgentIds.length) gate.waiters.forEach((done) => done());
              else await new Promise((done) => gate.waiters.push(done));
              const timeline = await call("deliberation/read", { sessionId: room.sessionId });
              const peer = timeline.body.contributions.find((item) => item.writtenBy !== assignment.agentId);
              const response = await call("deliberation/contributions", { sessionId: room.sessionId, sequence: 2, kind: "counterclaim",
                content: "The conclusion follows within the fixture's stated limits.", idempotencyKey: `${assignment.attemptId}-response`,
                ...(peer === undefined ? {} : { inReplyTo: { recordId: peer.recordId, version: peer.version } }) });
              assert.equal(response.status, 201, JSON.stringify(response.body));
              evidenceRefs = [opening.body.recordId, response.body.recordId];
            }
          }
          // ADR-354: a research run's owner reads its run live and records typed journal steps.
          if (contract.research) {
            assert.equal(taskContext.research?.method, contract.research.method, "the turn carries where its run stands");
            const read = async (query) => {
              const response = await fetch(new URL(`/agent/v1/task/context?${query}`, agentBridgeEndpoint()), {
                headers: { authorization: `Bearer ${session.bearerToken}` }, signal: AbortSignal.timeout(10_000) });
              return { status: response.status, body: await response.json() };
            };
            const started = await read("section=research&part=0");
            assert.equal(started.status, 200, JSON.stringify(started.body));
            assert.equal(started.body.value.run.cursor, 1, "the run started when its Task first ran");
            const brief = await call("research/steps", { step: { kind: "brief", question: "Does the bounded sample hold?",
              successCriteria: ["Cite the fixture specification"] }, idempotencyKey: `${assignment.attemptId}-brief` });
            assert.equal(brief.status, 201, JSON.stringify(brief.body));
            const claim = { kind: "finding", claim: "The sample holds within its stated limits.", standing: "source",
              sources: [{ title: "Fixture specification", ref: "evidence:fixture", locator: "Limits", inspection: "read" }] };
            const lead = await call("research/steps", { step: { ...claim, sources: [{ ...claim.sources[0], inspection: "snippet" }] },
              idempotencyKey: `${assignment.attemptId}-lead` });
            assert.deepEqual([lead.status, lead.body.code], [400, "RESEARCH_SOURCE_NOT_READ"], "a snippet is a lead, not a source");
            const finding = await call("research/steps", { step: claim, idempotencyKey: `${assignment.attemptId}-finding` });
            assert.deepEqual([finding.status, finding.body.step, finding.body.run.status], [201, 3, "running"], JSON.stringify(finding.body));
            const replayed = await call("research/steps", { step: claim, idempotencyKey: `${assignment.attemptId}-finding` });
            assert.deepEqual([replayed.body.status, replayed.body.step], ["alreadyRecorded", 3]);
            const experiment = await call("research/steps", { step: { kind: "attempt", role: "baseline", hypothesis: "Measure it." },
              idempotencyKey: `${assignment.attemptId}-attempt` });
            assert.deepEqual([experiment.status, experiment.body.code], [409, "RESEARCH_METHOD_MISMATCH"]);
            const page = await read("section=research&part=1");
            assert.deepEqual(page.body.value.entries.map(({ kind }) => kind), ["control", "brief", "finding"]);
          }
          if (taskContext.managerTask.summary === "Check the deterministic sample.") {
            outputAttempts.add(assignment.attemptId);
            outputCustody.stage(taskContext.scope.projectId, { revision: submittedRevision, files: ["result.txt"], root: join(dataRoot, "fixture-output") });
          }
          const update = { kind: "submission", summary: "The human's requested result was checked and recorded.",
            idempotencyKey: `${assignment.attemptId}:complete`, artifactRefs: [], checkRefs: ["check:fixture"], evidenceRefs };
          const missing = await call("updates", { ...update, idempotencyKey: `${update.idempotencyKey}:missing` });
          assert.equal(missing.status, 202, JSON.stringify(missing.body));
          assert.equal(missing.body.outcome, "needsWork");
          observed.invalidSubmissions.push(missing.body);
          const report = { criteria: contract.acceptanceCriteria.map((_criterion, criterionIndex) => ({ criterionIndex,
            passed: true, checkRef: "check:fixture", evidenceRefs })),
            evidence: contract.evidenceRequirements.map((_requirement, requirementIndex) => ({ requirementIndex, refs: [...evidenceRefs, "check:fixture"] })) };
          const failedCheck = await call("updates", { ...update, idempotencyKey: `${update.idempotencyKey}:failed`, selfCheckReport: { ...report,
            criteria: report.criteria.map((criterion) => ({ ...criterion, passed: false })) } });
          assert.equal(failedCheck.status, 202, JSON.stringify(failedCheck.body));
          assert.equal(failedCheck.body.outcome, "needsWork", "failed checks are saved but cannot complete human work");
          const unboundEvidence = await call("updates", { ...update, idempotencyKey: `${update.idempotencyKey}:unbound`, selfCheckReport: { ...report,
            evidence: report.evidence.map((evidence) => ({ ...evidence, refs: ["evidence:not-submitted"] })) } });
          assert.equal(unboundEvidence.status, 202);
          assert.equal(unboundEvidence.body.outcome, "needsWork", "unbound evidence remains incomplete");
          const submitted = await call("updates", { ...update, selfCheckReport: report });
          assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
          const duplicate = await call("updates", { ...update, selfCheckReport: report });
          assert.equal(duplicate.status, 202, JSON.stringify(duplicate.body));
          assert.deepEqual(duplicate.body, submitted.body, "lost response does not submit or close again");
        } catch (error) { observed.failures.push(error); for (const gate of roomOpenings.values()) gate.waiters.forEach((done) => done()); }
        finally { agentBridge.revoke(assignment.attemptId); observed.completed++; waits.filter((item) => item.count <= observed.completed).forEach((item) => item.done()); }
        return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
          actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
          contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [], summary: "Checked fixture." };
      },
    });
    try {
      runtime = await startSidecar({ dataRoot, diagnostics, workExecutorFactory: factory });
      const setup = await createTechnicalSampleProject(runtime);
      let { base, headers } = setup;
      const { projectId } = setup;
      const storageKey = createHash("sha256").update(projectId).digest("hex");
      const assertDefaultFolders = async () => {
        for (const folder of ["project-output", "project-inputs", "project-reports"]) {
          assert.ok((await stat(join(dataRoot, folder, storageKey))).isDirectory(),
            `${folder} exists before opening Files or starting an agent`);
        }
      };
      await assertDefaultFolders();

      const read = async () => {
        const response = await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers });
        const body = await response.json();
        const evidence = JSON.stringify({ body, diagnostics: diagnostics.records.slice(-8) });
        assert.equal(response.status, 200, evidence);
        assert.ok(body.projection, `Missing cockpit projection: ${evidence}`);
        return body.projection;
      };
      const activate = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
      assert.equal(activate.status, 200, await activate.text());

      const post = async (humanCommand, key) => {
        const projection = await read();
        const response = await fetchLegacyHumanCommand(dataRoot, `${base}/phase3/channels/${projection.selectedChannelId}/messages`, { method: "POST", headers,
          body: JSON.stringify({ projectId, expectedVersion: projection.selectedChannelVersion, content: humanCommand.description,
            humanCommand, idempotencyKey: key }) });
        assert.equal(response.status, 202, await response.clone().text());
        return response.json();
      };
      const command = { kind: "task", agentIds: ["api"], description: "Check the deterministic sample.", task: {
        kind: "investigation", artifactPolicy: "evidenceOnly", acceptanceCriteria: ["The fixture answers the request."],
        evidenceRequirements: ["Return the fixture evidence."], stopCondition: "Submit the checked answer and stop." } };
      // New direct assignments fail before a journal, Task or runtime is created. The saved fixture below is separate.
      const before = await read();
      const eventCounts = () => {
        const snapshot = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
        try { return snapshot.prepare("SELECT aggregate_type, COUNT(*) AS count FROM domain_events WHERE project_id = ? GROUP BY aggregate_type ORDER BY aggregate_type").all(projectId); }
        finally { snapshot.close(); }
      };
      const storedBefore = eventCounts();
      const refused = await fetch(`${base}/phase3/channels/${before.selectedChannelId}/messages`, { method: "POST", headers,
        body: JSON.stringify({ projectId, expectedVersion: before.selectedChannelVersion, content: command.description,
          humanCommand: command, idempotencyKey: "new-retired-task" }) });
      assert.deepEqual([refused.status, (await refused.json()).code], [400, "HUMAN_COMMAND_REMOVED"]);
      const revision = (await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json()).projectRevision;
      const standalone = await fetch(`${base}/phase10/projects/${projectId}/commands`, { method: "POST", headers,
        body: JSON.stringify({ projectRevision: revision, idempotencyKey: "new-retired-project-work", decision: {
          kind: "projectWork", intent: "Create retired standalone work.", reply: "Direct assignment.",
          requirements: { desiredOutcome: "Check the fixture.", requirements: [{ clientRef: "request", text: "Check the fixture.", priority: "P1", priorityRationale: "Fixture" }], assumptions: [], openQuestions: [] },
          iteration: { title: "Retired direct assignment", description: "Fixture" }, features: [{ clientRef: "fixture", kind: "investigation", agentId: "api", action: "work",
            artifactPolicy: "evidenceOnly", title: "Check the fixture", description: "Check the fixture", requirementRefs: ["request"],
            acceptanceCriteria: ["Check"], evidenceRequirements: ["Evidence"], stopCondition: "Stop" }] } }) });
      assert.deepEqual([standalone.status, (await standalone.json()).code], [400, "HUMAN_COMMAND_REMOVED"]);
      assert.equal(observed.executions.length, 0); assert.equal(observed.managerTurns, 0);
      const afterRefusal = await read();
      assert.deepEqual(afterRefusal.workHierarchy.items, before.workHierarchy.items, "retirement creates no work");
      assert.equal(afterRefusal.selectedChannelVersion, before.selectedChannelVersion, "retirement posts no chat message");
      assert.deepEqual(eventCounts(), storedBefore, "retirement appends no journal, Task, chat or other domain events");
      const posted = await post(command, "direct-task");
      await waitForRuns(1);
      assert.deepEqual(observed.failures, []);
      assert.equal(subagentProfileId(observed.executions[0].assignment.agentId), "api");
      const completed = await read();
      assert.ok(completed.workHierarchy.items.every((item) => item.state === "CLOSED"));
      assert.ok(completed.workHierarchy.items.every((item) => item.assignedBy.kind === "user"));
      assert.equal(completed.committed.find((item) => item.messageId === posted.channel.messages.at(-1).messageId).humanCommandReceipt.status, "committed");
      await post(command, "direct-task");
      assert.equal(observed.executions.length, 1);
      const researchOptions = { method: "sources", maxMinutes: 60, maxAttempts: 20 };
      const researchPosted = await post({ kind: "research", agentIds: ["web"], description: "Research the bounded sample.", research: researchOptions }, "direct-research");
      await waitForRuns(2);
      assert.deepEqual(observed.failures, []);
      // ADR-354: a research run is one Task for one subagent, carrying its run; the journal, card and controls follow it.
      const researched = observed.executions[1].taskContext;
      assert.deepEqual(researched.executionContract.research, { ...researchOptions, objective: "Research the bounded sample." });
      assert.equal(researched.executionContract.deliberation, undefined, "a research run is one Task, not a room");
      assert.equal(researched.executionContract.artifactPolicy, "evidenceOnly");
      assert.equal(subagentProfileId(observed.executions[1].assignment.agentId), "web");
      const researchCard = (await read()).researchRuns?.find((card) => card.workItemId === researched.workItemId);
      assert.deepEqual([researchCard?.status, researchCard?.method, researchCard?.steps, researchCard?.findings, researchCard?.owner?.id],
        ["done", "sources", 3, 1, observed.executions[1].assignment.agentId], JSON.stringify(researchCard));
      assert.equal(researchCard.sourceMessageId, researchPosted.channel.messages.at(-1).messageId);
      assert.deepEqual(researchCard.controls, { pause: false, resume: false, finish: false, stop: false });
      const researchUrl = `${base}/projects/${projectId}/tasks/${encodeURIComponent(researched.workItemId)}/research`;
      const journal = await fetch(researchUrl, { headers });
      assert.equal(journal.status, 200, await journal.clone().text());
      assert.deepEqual((await journal.json()).entries.map(({ kind, by }) => [kind, by]), [["control", "system"], ["brief", "agent"], ["finding", "agent"]]);
      const pauseDone = await fetch(`${researchUrl}/pause`, { method: "POST", headers: { ...headers, "idempotency-key": "pause-done" },
        body: JSON.stringify({ idempotencyKey: "pause-done" }) });
      assert.deepEqual([pauseDone.status, (await pauseDone.json()).code], [409, "RESEARCH_RUN_NOT_ACTIVE"]);
      assert.equal((await fetch(researchUrl)).status, 401, "the journal needs the session");
      await post({ ...command, description: "Wait for human direction." }, "human-control-target");
      await waitForRuns(3);
      assert.deepEqual(observed.failures, []);
      const contextResponse = await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers });
      assert.equal(contextResponse.status, 200);
      const humanContext = await contextResponse.json();
      const target = humanContext.jira.items.find((item) => item.level === "task" && item.state === "IN_PROGRESS");
      const targets = humanContext.followupTargets.find(({ agentId }) => agentId === "api");
      assert.equal(humanContext.followupTargetsComplete, true);
      assert.equal(targets.defaultTaskId, target.id, "one current Task remains unambiguous alongside completed results");
      assert.equal(targets.tasks.find(({ workItemId }) => workItemId === target.id).mode, "continue");
      assert.ok(targets.tasks.some(({ mode }) => mode === "reply"), "finished results remain available for executable replies and answers");

      const sendDecision = async (decision, key, revision = humanContext.projectRevision, replyToMessageId) => {
        const response = await fetch(`${base}/phase10/projects/${projectId}/commands`, { method: "POST", headers,
          body: JSON.stringify({ projectRevision: revision, idempotencyKey: key, decision, replyToMessageId }) });
        return { status: response.status, body: await response.json() };
      };
      const output = humanContext.projectOutputs.submissions.find(({ accepted }) => accepted);
      assert.ok(output, "the submitted result is available to the authenticated human route");
      const selection = { kind: "outputActions", intent: "Use the completed result.", reply: "Result selected.", actions: [
        { clientRef: "select", action: "promoteOutput", workItemId: output.workItemId, submissionId: output.submissionId,
          outputRevision: output.outputRevision, expectedTaskVersion: output.taskVersion, expectedOutputVersion: 0,
          expectedOutputRevision: null, reason: "Use my checked result." }] };
      const selected = await sendDecision(selection, "human-output-selection");
      assert.equal(selected.status, 202, JSON.stringify(selected.body));
      assert.ok(selected.body.receipts.every(({ status }) => status === "committed"), JSON.stringify(selected.body));
      assert.deepEqual(await sendDecision(selection, "human-output-selection"), selected);
      const selectedContext = await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json();
      assert.equal(selectedContext.projectOutputs.current.revision, submittedRevision);
      assert.equal(selectedContext.projectOutputs.current.version, 1);
      assert.equal(observed.managerTurns, 0, "explicit human selection does not ask the Manager for approval");
      const editedDecision = { kind: "jiraActions", intent: "Clarify my Task title.", reply: "Title clarified.", actions: [
        { clientRef: "edit", action: "update", workItemId: target.id, expectedVersion: target.version, title: "Human-controlled investigation", reason: "Clarify the requested outcome." }] };
      const edited = await sendDecision(editedDecision, "human-update");
      assert.equal(edited.status, 202, JSON.stringify(edited.body));
      assert.ok(edited.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(edited.body));
      assert.deepEqual(await sendDecision(editedDecision, "human-update"), edited, "an exact replay returns the same receipt after the version advances");
      const conflict = await sendDecision(editedDecision, "stale-update");
      assert.equal(conflict.status, 202);
      assert.equal(conflict.body.receipts[0].reasonCode, "MANAGER_JIRA_ACTION_VERSION_CONFLICT");
      assert.equal((await sendDecision({ ...editedDecision, reply: "Changed payload" }, "human-update")).status, 409);

      const currentTarget = (await read()).workHierarchy.items.find((item) => item.id === target.id);
      const followup = { kind: "conversation", reply: "Use the narrow fixture constraint.", consultantResponses: [
        { clientRef: "answer", agentId: "api", workItemId: target.id, expectedVersion: currentTarget.version }] };
      const staleFollowup = await sendDecision({ ...followup, consultantResponses: [{ ...followup.consultantResponses[0], expectedVersion: target.version }] }, "stale-followup");
      assert.equal(staleFollowup.body.receipts[0].reasonCode, "MANAGER_CONSULTANT_RESPONSE_VERSION_CONFLICT");
      const wrongOwner = await sendDecision({ ...followup, consultantResponses: [{ ...followup.consultantResponses[0], agentId: "web" }] }, "wrong-owner-followup");
      assert.equal(wrongOwner.body.receipts[0].reasonCode, "MANAGER_CONSULTANT_RESPONSE_OWNER_CHANGED");
      const waitingReport = (await read()).committed.find((entry) => entry.taskUpdate?.workItemId === target.id && entry.taskUpdate.kind === "question");
      assert.ok(waitingReport);
      assert.equal((await sendDecision(followup, "foreign-reply", undefined, "message:foreign")).status, 409);
      let continued, postedReply;
      const postChannel = CollaborationService.prototype.postChannel;
      CollaborationService.prototype.postChannel = async function(command, authority) {
        const result = await postChannel.call(this, command, authority);
        if (command.managerConsultantResponses?.length && authority.actorKind === "human") postedReply = { service: this, command, authority };
        return result;
      };
      try { continued = await sendDecision(followup, "human-answer", undefined, waitingReport.messageId); }
      finally { CollaborationService.prototype.postChannel = postChannel; }
      assert.equal(continued.status, 202, JSON.stringify(continued.body));
      assert.ok(continued.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(continued.body));
      assert.deepEqual(await sendDecision(followup, "human-answer", undefined, waitingReport.messageId), continued, "uncertain follow-up replay keeps the same receipt and delivery");
      assert.equal((await sendDecision(followup, "human-answer", undefined, "message:changed")).status, 409, "replay cannot silently retarget the quoted message");
      const waitingReplies = (await read()).committed.filter((entry) => entry.replyPreview?.messageId === waitingReport.messageId);
      assert.equal(waitingReplies.length, 1, "one direct reply produces one chat message, including after replay");
      const waitingReply = waitingReplies[0];
      assert.deepEqual(waitingReply.addressedAgentIds.map(subagentProfileId), ["api"]);
      assert.equal(waitingReply.humanCommandReceipt.commandKind, "followup");
      assert.equal(observed.managerTurns, 0, "the reply goes directly to its consultant without a Manager turn");
      assert.equal(waitingReply.replyPreview.senderName, waitingReport.author.displayName);
      assert.equal(waitingReply.replyPreview.excerpt, waitingReport.taskUpdate.summary);
      const replyChannel = await postedReply.service.readChannel(postedReply.command.channelId, postedReply.authority);
      assert.equal(replyChannel.messages.filter(message => message.humanDecisionRef === continued.body.commandId).length, 1,
        "a new follow-up persists one message, not just one projected bubble");
      // Reproduce the old intent + delivery pair without altering or deleting its history.
      const { managerConsultantResponses: _responses, ...oldIntent } = postedReply.command;
      await postedReply.service.postChannel({ ...oldIntent, expectedVersion: replyChannel.version,
        idempotencyKey: `${continued.body.commandId}:intent` }, postedReply.authority);
      const legacyReplies = (await read()).committed.filter(entry => entry.replyPreview?.messageId === waitingReport.messageId);
      assert.deepEqual(legacyReplies.map(entry => entry.messageId), [waitingReply.messageId],
        "older duplicate intent is folded into its exact addressed follow-up");
      const requirementContent = { desiredOutcome: "Human-authored scope", functionalRequirements: [{ key: "FR-1", text: "Record explicit scope.", sourceKeys: [], priority: "P1", priorityRationale: "Human request." }],
        nonfunctionalRequirements: [], constraints: [], exclusions: [], priorities: [], assumptions: [], openQuestions: [],
        acceptanceCriteria: [{ key: "AC-1", text: "The scope is recorded.", sourceKeys: [], requirementKeys: ["FR-1"], verifierKind: "human", evidenceSchemaId: "evidence:scope" }],
        risks: [], dependencies: [], sources: [], extension: { kind: "managerAuthored", version: "managerAuthored-v1", categories: [] } };
      const requirement = await sendDecision({ kind: "requirementActions", intent: "Record my requirements.", reply: "Requirements recorded.", actions: [{ clientRef: "scope", action: "create", content: requirementContent }] }, "human-requirements");
      assert.equal(requirement.status, 202, JSON.stringify(requirement.body));
      assert.ok(requirement.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(requirement.body));

      const authored = (await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json()).requirementSets.at(-1);
      assert.equal(authored.versions[0].authoredBy.kind, "user");
      const proposed = await sendDecision({ kind: "requirementActions", intent: "Propose my requirements.", reply: "Review my scope.", actions: [{ clientRef: "propose", action: "propose", requirementSetId: authored.id, expectedVersion: authored.version, versionId: authored.versions[0].id }] }, "human-propose-scope");
      assert.ok(proposed.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(proposed));

      const scopeReview = (await read()).requirementReview;
      assert.ok(scopeReview, "human proposal is reviewable without a Manager turn");
      const acceptScope = await fetch(`${base}/projects/${projectId}/requirement-sets/${encodeURIComponent(authored.id)}/versions/${encodeURIComponent(scopeReview.version.id)}/accept`, {
        method: "POST", headers, body: JSON.stringify({ expectedVersion: scopeReview.aggregateVersion, semanticDiffHash: scopeReview.semanticDiffHash, impactHash: scopeReview.impactHash, actionHash: scopeReview.actionHash, idempotencyKey: "accept-human-scope" }) });
      assert.equal(acceptScope.status, 202, JSON.stringify({ response: await acceptScope.text(), diagnostics: diagnostics.records.filter(({ code }) => code === "HTTP_HANDLER_FAILED").slice(-1) }));

      const acceptedScope = (await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json()).requirementSets.find(({ id }) => id === authored.id);
      assert.ok(acceptedScope.acceptedHead);
      const planProposal = await sendDecision({ kind: "planActions", intent: "Propose my exact plan.", reply: "Review my plan.", actions: [{ clientRef: "plan", action: "propose", requirementSetId: authored.id,
        requirementSetVersionId: acceptedScope.acceptedHead.versionId, expectedRequirementSetVersion: acceptedScope.version, plan: { templateKind: "managerAuthored", templateVersion: "human-plan-v1",
          iterations: [{ clientRef: "iteration", title: "Human planned outcome", description: "Check scope." }], features: [{ clientRef: "feature", iterationRef: "iteration", title: "Checked result", description: "Check the accepted scope.",
            agentId: "api", action: "work", ...command.task, requirementRefs: ["FR-1"], acceptanceCriterionRefs: ["AC-1"] }], assumptions: ["Deterministic fixture"], openQuestions: [], risks: [] } }] }, "human-plan");
      assert.equal(planProposal.status, 202, JSON.stringify(planProposal));
      assert.ok(planProposal.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(planProposal));

      const planReview = (await read()).planReview;
      assert.ok(planReview);
      const acceptPlan = await fetch(`${base}/projects/${projectId}/plans/${encodeURIComponent(planReview.planId)}/versions/${encodeURIComponent(planReview.version.id)}/accept`, { method: "POST", headers,
        body: JSON.stringify({ expectedVersion: planReview.aggregateVersion, contentHash: planReview.contentHash, actionHash: planReview.actionHash, idempotencyKey: "accept-human-plan" }) });
      assert.equal(acceptPlan.status, 202, await acceptPlan.text());

      const acceptedPlan = (await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json()).plans.find(({ id }) => id === planReview.planId);
      const materialized = await sendDecision({ kind: "planActions", intent: "Execute my accepted plan.", reply: "Start the accepted work.", actions: [{ clientRef: "execute", action: "materialize", planId: acceptedPlan.id,
        planVersionId: acceptedPlan.acceptedHead.versionId, expectedVersion: acceptedPlan.version }] }, "human-materialize");
      assert.ok(materialized.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(materialized));
      await waitForRuns(4); assert.deepEqual(observed.failures, []);
      const beforeChild = await read();
      // ADR-267: direct Tasks are flat. A second direct Task is its own top-level Task, never a child.
      assert.equal(beforeChild.workHierarchy.items.find((item) => item.id === target.id).parentId, null);
      const childCommand = { ...command, agentIds: ["web"], description: "Wait for human direction." };
      await post(childCommand, "human-second-direct-task");
      await waitForRuns(5); assert.deepEqual(observed.failures, []);
      const afterChild = await read();
      const added = afterChild.workHierarchy.items.filter(({ id }) => !beforeChild.workHierarchy.items.some((item) => item.id === id));
      assert.deepEqual(added.map(({ level, parentId }) => ({ level, parentId })), [{ level: "task", parentId: null }],
        "a direct Task files no Iteration or Feature");
      await post(childCommand, "human-second-direct-task");
      assert.equal(observed.executions.length, 5, "a replayed direct command retains the same Task");

      const retryTask = async (task, agentId, key) => {
        const response = await sendDecision({ kind: "jiraActions", intent: "Retry my exact Task.", reply: "Task retry recorded.", actions: [{
          clientRef: "retry", action: "handover", workItemId: task.id, expectedVersion: task.version, agentId,
          ...command.task, taskAction: "work", reason: "Continue the same requested outcome." }] }, key);
        assert.ok(response.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(response));
      };
      const secondTask = added[0];
      await retryTask(secondTask, "web", "retry-second-direct-task");
      await waitForRuns(6); assert.deepEqual(observed.failures, []);
      const afterChildRetry = await read();
      assert.equal(afterChildRetry.workHierarchy.items.find(({ id }) => id === secondTask.id).state, "CLOSED");
      await retryTask(afterChildRetry.workHierarchy.items.find(({ id }) => id === target.id), "api", "retry-original-direct-task");
      await waitForRuns(7); assert.deepEqual(observed.failures, []);
      assert.notEqual(observed.executions.at(-1).taskContext.executionContract.humanDirection.sourceMessageId,
        observed.executions[4].taskContext.executionContract.humanDirection.sourceMessageId, "the retry retains its own decision attribution");
      const afterOriginalRetry = await read();
      assert.equal(afterOriginalRetry.workHierarchy.items.find((item) => item.id === target.id).state, "CLOSED",
        "a checked retry settles the original flat Task");
      const memory = await sendDecision({ kind: "conversation", reply: "Record my project note.", memoryWrites: [{ key: "human-fixture", content: "The human selected the bounded fixture." }] }, "human-memory");
      assert.ok(memory.body.receipts.every((receipt) => receipt.status === "committed"), JSON.stringify(memory));
      const finishedTask = completed.workHierarchy.items.find(({ level }) => level === "task");
      const report = completed.committed.find((entry) => entry.taskUpdate?.kind === "submission" && entry.taskUpdate.workItemId === finishedTask.id);
      const finishedReference = { workItemId: finishedTask.id, expectedVersion: finishedTask.version, sourceMessageId: report.messageId };
      const invalidReply = await post({ kind: "question", agentIds: ["web"], description: "Explain this result.", taskReference: finishedReference }, "wrong-owner-result-question");
      assert.equal((await read()).committed.find((entry) => entry.messageId === invalidReply.channel.messages.at(-1).messageId).humanCommandReceipt.reasonCode, "HUMAN_QUESTION_TASK_BINDING_INVALID");
      const invalidReport = await post({ kind: "question", agentIds: ["api"], description: "Explain this result.", taskReference: { ...finishedReference, sourceMessageId: "unrelated-report" } }, "wrong-result-report");
      assert.equal((await read()).committed.find((entry) => entry.messageId === invalidReport.channel.messages.at(-1).messageId).humanCommandReceipt.reasonCode, "HUMAN_QUESTION_TASK_BINDING_INVALID");
      const resultQuestion = { kind: "question", agentIds: ["api"], description: "Why did you choose this approach? Consider a shorter explanation next time.", taskReference: finishedReference };
      await post(resultQuestion, "result-followup");
      await post(resultQuestion, "result-followup");
      assert.equal((await read()).workHierarchy.items.find(({ id }) => id === finishedTask.id).state, "CLOSED", "optional result feedback does not reopen completed work");
      await post({ kind: "question", agentIds: ["web"], description: "What is the sample answer?" }, "direct-question");
      const resultReply = { ...resultQuestion, kind: "followup", description: "Thanks, what does this result mean?" };
      await post(resultReply, "result-answer-only");
      assert.equal((await read()).workHierarchy.items.find(({ id }) => id === finishedTask.id).version, finishedTask.version);
      const instructions = "Recheck the same result with the additional boundary I requested.";
      followupDecisions.set(instructions, { action: "continue", githubPublish: false });
      const taskCount = (await read()).workHierarchy.items.length;
      const resumed = await post({ ...resultReply, description: instructions }, "result-executable-reply");
      try { await waitForRuns(8); } catch (error) { throw new Error(`${error.message}; receipts: ${JSON.stringify((await read()).committed.filter((entry) => entry.humanCommandReceipt).slice(-4))}`); }
      assert.deepEqual(observed.failures, []);
      const successor = observed.executions.at(-1);
      assert.equal(successor.taskContext.workItemId, finishedTask.id, "Reply continues the existing Task");
      assert.equal(subagentProfileId(successor.assignment.agentId), "api");
      assert.notEqual(successor.assignment.attemptId, observed.executions[0].assignment.attemptId);
      assert.ok(successor.assignment.fence > observed.executions[0].assignment.fence);
      assert.equal(successor.taskContext.executionContract.humanDirection.commandKind, "followup");
      assert.equal(successor.taskContext.executionContract.humanDirection.followup.instructions, instructions);
      assert.equal(successor.taskContext.executionContract.humanDirection.followup.sourceMessageId, report.messageId);
      const afterReply = await read();
      assert.equal(afterReply.workHierarchy.items.length, taskCount, "No replacement Task, Feature or Iteration");
      assert.equal(afterReply.workHierarchy.items.find(({ id }) => id === finishedTask.id).state, "CLOSED");
      assert.equal(afterReply.committed.find(({ messageId }) => messageId === resumed.channel.messages.at(-1).messageId).humanCommandReceipt.commandKind, "followup");
      assert.deepEqual(afterReply.committed.find(({ messageId }) => messageId === resumed.channel.messages.at(-1).messageId).replyPreview, {
        messageId: report.messageId, senderName: report.author.displayName, committedAt: report.committedAt, excerpt: report.taskUpdate.summary,
      }, "the sent reply quotes its original sender and report");
      await post({ ...resultReply, description: instructions }, "result-executable-reply");
      const stale = await post({ ...resultReply, description: instructions }, "result-stale-reply");
      assert.equal((await read()).committed.find(({ messageId }) => messageId === stale.channel.messages.at(-1).messageId).humanCommandReceipt.reasonCode, "HUMAN_TASK_FOLLOWUP_BINDING_CHANGED");
      const changedResult = await post({ ...resultReply, taskReference: { ...finishedReference,
        expectedVersion: afterReply.workHierarchy.items.find(({ id }) => id === finishedTask.id).version } }, "result-old-report");
      assert.equal((await read()).committed.find(({ messageId }) => messageId === changedResult.channel.messages.at(-1).messageId).humanCommandReceipt.reasonCode, "HUMAN_TASK_FOLLOWUP_RESULT_CHANGED");
      await runtime.close(); runtime = undefined;
      assert.equal(observed.questions.length, 4);
      assert.equal(subagentProfileId(observed.questions[0].participantId), "api");
      assert.equal(observed.questions[0].humanQuestion.taskContext.workItemId, finishedTask.id);
      assert.equal(Object.hasOwn(observed.questions[0].humanQuestion, "jira"), false,
        "Task-specific questions carry only the exact Task evidence, not a project-wide Jira snapshot");
      assert.equal(observed.questions[0].humanQuestion.taskContext.version, finishedTask.version);
      assert.equal(observed.questions[0].humanQuestion.taskContext.sourceReport.messageId, report.messageId);
      assert.ok(observed.questions[0].humanQuestion.taskContext.submission.selfCheckReport);
      assert.equal(observed.questions[0].specification.bounds.maxTokens, 64_000,
        "human consultations retain a larger but finite usage allowance");
      assert.equal(subagentProfileId(observed.questions[1].participantId), "web");
      assert.ok(observed.questions[1].humanQuestion);
      assert.deepEqual(Object.keys(observed.questions[1].humanQuestion), ["sourceMessageId"],
        "general questions receive provenance but retrieve project context only when needed");
      assert.equal(observed.questions[1].specification.bounds.maxTokens, 64_000);
      assert.equal(observed.managerTurns, 0);
      assert.equal(observed.continuations.length, 1);
      assert.equal(observed.continuations[0].workItemId, target.id);
      assert.equal(subagentProfileId(observed.continuations[0].targetAgentId), "api");
      const db = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
      try {
        const pending = db.prepare("SELECT COUNT(*) AS count FROM domain_events WHERE aggregate_type = 'manager_attention'").get();
        assert.equal(pending.count, 0, "direct work never creates Manager attention");
      } finally { db.close(); }
      runtime = await startSidecar({ dataRoot, diagnostics, workExecutorFactory: factory });
      await assertDefaultFolders();
      base = `http://127.0.0.1:${runtime.port}`; headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
      const paused = await read();
      assert.deepEqual(paused.committed.find((entry) => entry.messageId === waitingReply.messageId).replyPreview, waitingReply.replyPreview,
        "waiting reply source survives a service restart");
      const replyMessage = resumed.channel.messages.at(-1).messageId;
      assert.deepEqual(paused.committed.find((entry) => entry.messageId === replyMessage).replyPreview,
        afterReply.committed.find((entry) => entry.messageId === replyMessage).replyPreview, "completed-result quote survives reload");
      const historyResponse = await fetch(`${base}/client/cockpit/history?projectId=${projectId}&channelId=${encodeURIComponent(report.channelId)}&limit=100`, { headers });
      assert.equal(historyResponse.status, 200);
      const history = await historyResponse.json();
      assert.deepEqual(history.messages.find((entry) => entry.messageId === replyMessage).replyPreview,
        afterReply.committed.find((entry) => entry.messageId === replyMessage).replyPreview, "history retains exact reply source metadata");
      assert.equal(paused.committed.find((entry) => entry.taskUpdate?.summary === "The direct answer is 42.")?.taskUpdate.audience, "human",
        "direct-question replies retain their human recipient after restart");
      assert.ok(paused.committed.filter((entry) => entry.taskUpdate?.kind === "submission").every((entry) => entry.taskUpdate.audience === "human"));
      assert.ok(paused.committed.filter((entry) => ["blocked", "question"].includes(entry.taskUpdate?.kind)).every((entry) => entry.taskUpdate.audience === "human"),
        "typed human authority wins over misleading @manager report prose across restart");
      const denied = await fetch(`${base}/phase3/channels/${paused.selectedChannelId}/messages`, { method: "POST", headers,
        body: JSON.stringify({ projectId, expectedVersion: paused.selectedChannelVersion, content: "Paused command", humanCommand: command, idempotencyKey: "paused-direct" }) });
      assert.equal(denied.status, 409);
      const resume = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
      assert.equal(resume.status, 200, await resume.text());
      await runtime.close(); runtime = undefined;
      assert.equal(observed.executions.length, 8);
      assert.equal(observed.continuations.length, 1);
      assert.equal(observed.questions.length, 4);
      assert.equal(observed.managerTurns, 0, "restart preserves passive FYI semantics");
    } finally {
      await runtime?.close();
      assert.ok(resolve(dataRoot).startsWith(resolve(tmpdir()) + sep));
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
}

/** ADR-383: exercise durable holds through real human HTTP, startup and Manager delivery. */
export async function verifyHumanExecutionPauseJourney() {
  await assertContractCase("UI-120/151/FR-RUNTIME-008: human pause survives restart and resume drains the saved input once", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-human-pause-"));
    let runtime, turns = 0, active;
    const stop = Promise.withResolvers(), sources = [], installedRefreshes = [];
    const factory = async ({ assertExecutionRunning }) => ({
      agentAttemptControls: {
        observeActiveAttempts() { return active === undefined ? [] : [active]; },
        async interrupt() { const receipt = { ...active, state: "interruptRequested" };
          stop.reject(new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_CANCELLED", stage: "execution", effect: "uncertain", recovery: "none", identity: {} }));
          return receipt; },
      },
      managerTurns: {
        async refreshInstalledRuntimes(projectId, agentId) { installedRefreshes.push([projectId, agentId]); },
        async decide(input) {
        await assertExecutionRunning(input.projectId, "lead");
        turns++; sources.push(input.sourceMessageId);
        if (turns === 1) {
          active = { agentId: "lead", agentAttemptId: "attempt:pause-manager", version: 1, state: "running" };
          try { await stop.promise; } finally { active = undefined; }
        }
        return { kind: "conversation", reply: "Saved input resumed." };
      } },
    });
    const until = async read => {
      for (let count = 0; count < 500; count++) {
        const value = await read(); if (value) return value;
        await new Promise(done => setTimeout(done, 10));
      }
      throw new Error("Human execution pause did not reach expected state");
    };
    try {
      runtime = await startSidecar({ dataRoot, workExecutorFactory: factory });
      const setup = await createTechnicalSampleProject(runtime), { projectId } = setup;
      let base = setup.base, headers = setup.headers;
      const path = `/projects/${projectId}/agents/lead/execution-control`;
      const read = async () => (await fetch(base + path, { headers })).json();
      const command = async (action, expectedVersion, idempotencyKey) => {
        const response = await fetch(base + path, { method: "POST", headers, body: JSON.stringify({ action, expectedVersion, idempotencyKey }) });
        assert.equal(response.status, 202, await response.clone().text()); return response.json();
      };
      const activate = async () => {
        const response = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
        assert.equal(response.status, 200, await response.text());
      };
      assert.equal((await command("pause", 0, "pause:held-input")).paused, true);
      await activate();
      assert.deepEqual(installedRefreshes, [[projectId, "lead"]],
        "project startup observes only its selected Manager before chat");
      const view = (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
      const response = await fetch(`${base}/phase3/channels/${view.selectedChannelId}/messages`, { method: "POST", headers,
        body: JSON.stringify({ projectId, expectedVersion: view.selectedChannelVersion, content: "Continue the saved work.", idempotencyKey: "message:held-input" }) });
      assert.equal(response.status, 202, await response.text());
      await until(async () => (await read()).state === "paused");
      assert.equal(turns, 0);
      await runtime.close();
      runtime = await startSidecar({ dataRoot, workExecutorFactory: factory });
      base = `http://127.0.0.1:${runtime.port}`;
      headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
      assert.equal((await read()).paused, true);
      await activate();
      assert.equal(turns, 0, "startup cannot lift a human hold");
      const refreshesBeforeReads = installedRefreshes.length;
      await read(); await read();
      assert.equal(installedRefreshes.length, refreshesBeforeReads, "ordinary status reads cannot poll installations");
      assert.equal((await command("resume", 1, "resume:held-input")).paused, false);
      await until(() => turns === 1);
      assert.deepEqual(installedRefreshes.at(-1), [projectId, "lead"], "human Resume observes only its addressed Agent");
      const refreshesAfterResume = installedRefreshes.length;
      assert.equal((await command("resume", 1, "resume:held-input")).paused, false);
      assert.equal(installedRefreshes.length, refreshesAfterResume, "a replayed Resume cannot repeat discovery");
      await command("pause", 2, "pause:second-hold");
      await until(async () => (await read()).state === "paused");
      assert.equal((await command("resume", 1, "resume:held-input")).paused, true, "historical Resume cannot lift a newer hold");
      assert.equal(turns, 1, "replay does not invoke a second provider turn");
      await command("resume", 3, "resume:cancelled-turn");
      await until(() => turns === 2);
      assert.equal(sources[1], sources[0], "Resume continues the same saved wake-up after native cancellation");
    } finally {
      await runtime?.close();
      assert.ok(resolve(dataRoot).startsWith(resolve(tmpdir()) + sep));
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
}
