// Verifies the Manager MCP tool surface against the composed sidecar runtime.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { subagentProfileId, DEFAULT_ADJUSTABLE_LIMITS } from "../../../../dist/domain/index.js";
import { FakeOperationalDiagnostics, FakeProjectDesignFactory, FakeProjectGitWorkspace, FakeMcpConnections, FakeManagedMcp } from "../../../../../testkit/src/index.mjs";
import { WorkItemService, EventStoreWorkItemRelationshipAuthorizer, CollaborationService, ManagerAttentionService } from "../../../../dist/application/index.js";
import { ManagerSessionPreparationError } from "../../../../dist/ports/index.js";
import { FakeProjectRegistryFactory } from "../../../../../testkit/src/fake-project-registry.mjs";
import { materializeProjectInputs } from "../../../../dist/infrastructure/runtime/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { bundledMcpSettings } from "@orchestra/schemas/wire/mcp";
import { startRuntimeService } from "../../../../../integrations/acp/runtime-host/runtime-service.js";
import { managerRequestIdentity, terminalRequestIdentity } from "../../../../../integrations/acp/runtime-host/terminal-receipt.js";
import { reportRuntimeOperationReceipts } from "../../../../dist/infrastructure/runtime/runtime-service-recovery-receipts.js";
import { ReconnectableAcpRuntimeHostClient } from "../../../../dist/infrastructure/runtime/reconnectable-acp-runtime-host-client.js";

/** Wait for a condition the composed service reaches asynchronously, failing after a bounded number of checks. */
async function until(read, label, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (read()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Exercises dispatch, retry, restart, and exhausted native-manager flows.
export async function verifyContract() {
  for (const failureRecorded of [false, true]) {
  await assertContractCase(`ADR-391/FR-RUNTIME-008: restart forwards an unhandled steered child only through its recorded human parent (failure ${failureRecorded})`, { timeout: 30000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-steered-lineage-")), projectId = "steered-lineage";
    const store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    const factory = new FakeProjectRegistryFactory(), clock = { now: () => "2026-10-11T12:00:00.000Z" };
    let sequence = 0, runtime, activation, parentId, childId, unrelatedId, unconfirmedId, childText, checklistId, projectTurns = 0, reconciliations = 0;
    const checklistText = "Completed setup: webhook and Gmail access. Remaining work: the requested implementation.";
    const eventIds = { nextId: () => `lineage:${++sequence}` }, digest = value => createHash("sha256").update(value).digest("hex");
    const attention = new ManagerAttentionService({ events: store, clock, eventIds, digest });
    const collaboration = new CollaborationService({ events: store, clock, eventIds, digest, sourceRefsResolve: async () => new Set() });
    const recovered = Promise.withResolvers(), failures = [];
    const authority = sourceId => ({ tenantId: "local", projectId, actor: { kind: "service", id: "orchestra-sidecar" }, correlationId: sourceId, classification: ["internal"] });
    const close = async () => { await runtime?.close(); runtime = undefined; };
    t.after(async () => { await close(); store.close(); await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const start = async () => {
      activation = Promise.withResolvers();
      runtime = await startSidecar({ dataRoot, diagnostics: { record: async event => {
        if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activation.resolve();
      } }, workExecutorFactory: async input => ({ managerTurns: { supportsConcurrentSessions: true, prepare: async () => {}, async decide(turn) {
        try {
          assert.ok(turn.conversation.some(message => message.messageId === checklistId && message.content === checklistText),
            "the bounded current conversation preserves the Manager's visible checklist in either session");
          assert.ok(turn.conversation.length <= DEFAULT_ADJUSTABLE_LIMITS.value("agentConversationMessages") + 2,
            "only the bounded recent conversation and the causative human records are carried");
          if (turn.trigger === "replyReconciliation") {
            reconciliations++;
            assert.equal(turn.sessionKind, "human");
            assert.equal(turn.replyReconciliation.draftReply, "The steered project request is complete.");
            assert.ok(turn.conversation.some(message => message.content === "Your steered request survived the stopped turn."),
              "reply-only reconciliation sees the newer visible acknowledgement");
            assert.equal(turn.conversation.some(message => message.content === turn.replyReconciliation.draftReply), false,
              "the completed project's hidden draft is separate data, never visible dialogue or a new human request");
            return { kind: "conversation", reply: "" };
          }
          if (turn.sessionKind === "project") {
            projectTurns++;
            assert.equal(turn.sourceConversationMessageId, childId);
            assert.ok(turn.conversation.some(message => message.messageId === childId && message.content === childText));
            return { kind: "conversation", reply: "The steered project request is complete." };
          }
          assert.ok(turn.conversation.some(message => message.messageId === childId && message.content === childText),
            "the fresh human turn sees its older steered child's ID and words before it can forward them");
          assert.equal(turn.conversation.some(message => message.messageId === unrelatedId), false,
            "an unrelated consumed child outside recent chat must not be pinned");
          assert.deepEqual(JSON.parse(turn.preparedMcpOverview).steeredHumanInputs.messageIds, [childId]);
          const project = await input.loadProject(projectId), bridge = input.managerContextBridge;
          const session = bridge.provision({ projectId, projectRevision: project.revision, agentId: "agent-1", workspaceRoot: dataRoot,
            runtimeKind: "codex-cli", sessionKind: "human" });
          await bridge.activate(session.subjectId, { sourceMessageId: turn.sourceMessageId, attemptId: "new-recovery-attempt:human",
            contextReceiptId: turn.contextReceiptId, contextReceiptHash: turn.contextReceiptHash, inputAttachments: [] });
          const forward = async (requestId, messageId) => {
            const response = await fetch(new URL("/agent/v1/manager/forward_to_project", input.agentBridgeEndpoint()), { method: "POST",
              headers: { authorization: "Bearer " + session.bearerToken, "content-type": "application/json" },
              body: JSON.stringify({ requestId, arguments: { messageId } }) });
            return { status: response.status, body: await response.json() };
          };
          try {
            assert.equal((await forward("unrelated", unrelatedId)).status, 403, "another human turn's child cannot be borrowed");
            assert.equal((await forward("unconfirmed", unconfirmedId)).status, 403, "lineage cannot grant an uncertain native injection");
            const receipt = await forward("unhandled-child", childId);
            assert.equal(receipt.status, 200, JSON.stringify(receipt));
            assert.equal(receipt.body.sourceMessageId, childId);
            recovered.resolve();
            return { kind: "conversation", reply: "Your steered request survived the stopped turn." };
          } finally { bridge.deactivate(session.subjectId, "new-recovery-attempt:human"); bridge.revoke(session.subjectId); }
        } catch (error) { failures.push(error); recovered.reject(error); throw error; }
      } } }) });
    };
    const request = async (path, method = "GET", body, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, status, await response.clone().text()); return response.json();
    };
    await start();
    const registry = (await request("/projects")).registry;
    await request("/projects", "POST", { expectedVersion: registry.version, idempotencyKey: "lineage-project",
      project: factory.project({ id: projectId, team: factory.teamOfSize(1) }) }, 201);
    const channelId = (await request(`/client/cockpit?projectId=${projectId}`)).projection.selectedChannelId;
    await close();
    const humanAuthority = { tenantId: "local", projectId, actorId: "local-user", actorKind: "human", correlationId: "seed", classification: ["internal"] };
    const post = async (content, key, author = humanAuthority) => {
      const channel = await collaboration.readChannel(channelId, author);
      return (await collaboration.postChannel({ channelId, expectedVersion: channel.version, content, idempotencyKey: key }, author)).messages.at(-1).messageId;
    };
    parentId = await post("Original human conversation before the stop.", "parent");
    const otherParent = await post("An unrelated earlier conversation.", "other-parent");
    childText = "Please implement the update I sent while you were working.";
    childId = await post(childText, "child");
    unrelatedId = await post("Another turn's private correction.", "unrelated-child");
    unconfirmedId = await post("A native delivery whose outcome is unknown.", "unconfirmed-child");
    for (const sourceId of [parentId, otherParent]) {
      await attention.recordPending({ sourceId, sourceKind: "humanMessage", agentInput: { agentId: "agent-1", version: 1, state: "queued" } }, authority(sourceId));
      await attention.updateAgentInput({ sourceId, expectedVersion: 1, state: "delivered", delivery: "prompt", idempotencyKey: "prompt" }, authority(sourceId));
    }
    await attention.consume(otherParent, authority(otherParent));
    for (const [sourceId, parent, confirmed] of [[childId, parentId, true], [unrelatedId, otherParent, true], [unconfirmedId, parentId, false]]) {
      await attention.recordPending({ sourceId, sourceKind: "humanMessage",
        agentInput: { agentId: "agent-1", agentAttemptId: "old-human-attempt:human", version: 1, state: "queued" } }, authority(sourceId));
      await attention.updateAgentInput({ sourceId, expectedVersion: 1, state: "dispatching", delivery: "steered", parentTurnSourceId: parent,
        idempotencyKey: "dispatch" }, authority(sourceId));
      if (confirmed) await attention.updateAgentInput({ sourceId, expectedVersion: 2, state: "delivered", delivery: "steered", idempotencyKey: "delivered" }, authority(sourceId));
      await attention.consume(sourceId, authority(sourceId));
    }
    // The model cannot rely on recent chat after a fresh session: this child's causal record must outlive that window.
    for (let index = 0; index < DEFAULT_ADJUSTABLE_LIMITS.value("agentConversationMessages") + 2; index++) {
      const sourceId = await post(`Later archived human message ${index}`, `archived-${index}`);
      await attention.recordPending({ sourceId, sourceKind: "humanMessage", agentInput: { agentId: "agent-1", version: 1, state: "queued" } }, authority(sourceId));
      await attention.updateAgentInput({ sourceId, expectedVersion: 1, state: "delivered", delivery: "prompt", idempotencyKey: "delivered" }, authority(sourceId));
      await attention.consume(sourceId, authority(sourceId));
    }
    checklistId = await post(checklistText, "visible-checklist", { ...humanAuthority, actorId: "agent-1", actorKind: "agent" });
    if (failureRecorded) {
      const failureId = "stopped-human-turn";
      await attention.recordPending({ sourceId: failureId, sourceKind: "managerTurnFailure", managerTurnFailure: { attentionSourceId: failureId,
        sourceMessageId: parentId, reasonCode: "CONFIGURATION_INVALID", sessionKind: "human", answersHuman: true,
        failedAt: clock.now(), executionFailure: { version: 1, cause: "CONFIGURATION_INVALID", stage: "admission", effect: "notStarted", recovery: "none", identity: {} } } }, authority(failureId));
      await attention.consume(parentId, authority(parentId));
    }
    await start(); await request(`/projects/${projectId}/activate`, "POST"); await activation.promise;
    if (failureRecorded) await request(`/projects/${projectId}/manager/retry`, "POST");
    await recovered.promise;
    await close();
    assert.equal(projectTurns, 1);
    assert.equal(reconciliations, 1, "a stale completed reply is reconciled once without repeating its project effects");
    assert.deepEqual(failures, []);
    assert.equal((await attention.read({ tenantId: "local", projectId, sourceId: childId })).agentInput.agentAttemptId, "old-human-attempt:human");
  });
  }
  for (const prewarm of ["ready", "throws", "notReady"]) {
  await assertContractCase(`ADR-391/PM-124/127: independent human/project sessions and retry survive human prewarm ${prewarm}`, { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-dual-agent-"));
    const projectStarted = Promise.withResolvers(), releaseProject = Promise.withResolvers(), secondHumanDone = Promise.withResolvers(), thirdHumanDone = Promise.withResolvers();
    const reconciliationStarted = Promise.withResolvers(), releaseReconciliation = Promise.withResolvers(), reconciled = Promise.withResolvers();
    const activationReady = Promise.withResolvers();
    const deferredReplySources = new Set();
    const diagnostics = new FakeOperationalDiagnostics(), record = diagnostics.record.bind(diagnostics);
    diagnostics.record = async event => {
      const result = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activationReady.resolve();
      if (event.code === "MANAGER_REPLY_RECONCILIATION_QUEUED") deferredReplySources.add(`manager-turn:${event.operationId}`);
      if (event.code === "MANAGER_CONVERSATION_COMMITTED" && event.operationId?.startsWith("manager-turn:reply-reconciliation:") &&
          !deferredReplySources.has(event.operationId)) reconciled.resolve();
      return result;
    };
    let runtime, context, sourceMessageId, projectTurns = 0, humanTurns = 0, outputReads = 0, reconciliationTurns = 0;
    const forwards = [], failures = [], observed = [];
    let stage = "starting";
    t.signal.addEventListener("abort", () => t.diagnostic(JSON.stringify({ stage, projectTurns, humanTurns, outputReads, failures: failures.map(String), diagnostics })));
    t.after(async () => { releaseProject.resolve(); releaseReconciliation.resolve(); await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return { outputFiles: async () => { outputReads++; throw new Error("OUTPUT_MUST_LOAD_ON_DEMAND"); },
        managerTurns: { supportsConcurrentSessions: true,
          // ADR-393: only the human conversation's own failure is isolated from project coordination.
          prepare: async () => { if (prewarm === "throws") throw new ManagerSessionPreparationError("HUMAN_PREWARM_FAILED"); },
          observeReadiness: () => prewarm === "notReady" ? { state: "failed", observedAt: new Date().toISOString(), reasonCode: "HUMAN_PREWARM_FAILED", agents: [] } : undefined,
          decide: async turn => {
          observed.push(turn);
          try {
            if (turn.sessionKind === "project") {
              projectTurns++;
              assert.equal(turn.trigger, "projectHandoff");
              assert.equal(turn.humanSteered, undefined, "ADR-393: a forwarded request is never described as a steer");
              assert.equal(turn.sourceConversationMessageId, sourceMessageId);
              assert.ok(turn.conversation.some(message => message.messageId === sourceMessageId && message.content === "Please implement the feature."));
              assert.notEqual(turn.sourceMessageId, sourceMessageId);
              projectStarted.resolve(); await releaseProject.promise;
              const project = await input.loadProject(turn.projectId), bridge = input.managerContextBridge;
              const session = bridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead",
                workspaceRoot: root, runtimeKind: "codex-cli", sessionKind: "project" });
              await bridge.activate(session.subjectId, { sourceMessageId: turn.sourceMessageId, attemptId: "fixture:project",
                contextReceiptId: turn.contextReceiptId, contextReceiptHash: turn.contextReceiptHash, inputAttachments: [] });
              try {
                const receipt = await fetch(new URL("/agent/v1/manager/read_project_context", input.agentBridgeEndpoint()), { method: "POST",
                  headers: { authorization: "Bearer " + session.bearerToken, "content-type": "application/json" },
                  body: JSON.stringify({ requestId: "receipt", arguments: { section: "receipts", recordId: "forward" } }) });
                assert.equal(receipt.status, 404, "a coordinator cannot reconcile against the human session's same-named receipt");
              } finally { bridge.deactivate(session.subjectId, "fixture:project"); bridge.revoke(session.subjectId); }
              return { kind: "conversation", reply: "The project request was processed." };
            }
            if (turn.trigger === "replyReconciliation") {
              reconciliationTurns++;
              assert.equal(turn.humanSteered, undefined);
              assert.equal(turn.sourceConversationMessageId, undefined, "background prose cannot borrow the old human request's command authority");
              assert.equal(turn.replyReconciliation.draftReply, "The project request was processed.");
              assert.ok(turn.conversation.some(message => message.content === "What is happening?"));
              assert.ok(!turn.conversation.some(message => message.content === "The project request was processed."), "hidden checkpoint is not ordinary dialogue");
              if (reconciliationTurns === 1 && prewarm === "ready") {
                reconciliationStarted.resolve(); await releaseReconciliation.promise;
                return { kind: "conversation", reply: "Obsolete request to complete the portal." };
              }
              if (prewarm === "ready") assert.ok(turn.conversation.some(message => message.content === "The portal is already complete."));
              return { kind: "conversation", reply: "The project request was processed." };
            }
            humanTurns++;
            if (humanTurns === 3 && prewarm === "ready") return { kind: "conversation", reply: "Portal completion recorded." };
            if (humanTurns === (prewarm === "ready" ? 4 : 3)) {
              assert.equal(turn.conversation.filter(message => message.content === "The project request was processed.").length, 1,
                "human follow-up includes the other session's visible result");
              thirdHumanDone.resolve();
              return { kind: "conversation", reply: "Here is what the coordinator meant." };
            }
            const project = await input.loadProject(turn.projectId);
            const bridge = input.managerContextBridge;
            const session = bridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead",
              workspaceRoot: root, runtimeKind: "codex-cli", sessionKind: "human" });
            await bridge.activate(session.subjectId, { sourceMessageId: turn.sourceMessageId, attemptId: "fixture:human",
              contextReceiptId: turn.contextReceiptId, contextReceiptHash: turn.contextReceiptHash, inputAttachments: [] });
            const call = async (name, requestId, args) => {
              const response = await fetch(new URL("/agent/v1/manager/" + name, input.agentBridgeEndpoint()), { method: "POST",
                headers: { authorization: "Bearer " + session.bearerToken, "content-type": "application/json" },
                body: JSON.stringify({ requestId, arguments: args }) });
              return { status: response.status, value: await response.json() };
            };
            try {
              if (humanTurns === 1) {
                sourceMessageId = turn.sourceMessageId;
                const refused = await call("delegate_work", "cannot-write", {});
                assert.equal(refused.status, 403);
                const first = await call("forward_to_project", "forward", { summary: "Implement the requested feature." });
                assert.equal(first.status, 200, JSON.stringify(first));
                assert.equal(first.value.status, "queued"); forwards.push(first.value);
                const repeated = await call("forward_to_project", "forward-again", { summary: "Same requested feature." });
                assert.equal(repeated.status, 200, JSON.stringify(repeated)); forwards.push(repeated.value);
                assert.equal(first.value.sourceId, repeated.value.sourceId, "one human message has one durable handoff");
                return { kind: "conversation", reply: "Your request is queued for project work." };
              }
              const stale = await call("forward_to_project", "old-message", { messageId: sourceMessageId });
              assert.equal(stale.status, 403, "a later turn cannot borrow another human message's authority");
              const current = await call("get_project_context", "status", {});
              assert.equal(current.status, 200, JSON.stringify(current));
              assert.equal(current.value.available.outputs, null, "deferred output evidence is unknown, not empty");
              assert.ok(current.value.deferredSections.includes("outputs"));
              const receipt = await call("read_project_context", "receipt", { section: "receipts", recordId: "forward" });
              assert.equal(receipt.status, 200, "human session can reconcile its own forwarding receipt");
              const overview = JSON.parse(turn.preparedMcpOverview);
              assert.ok(overview.projectActivity, "the human sees the coordinator working");
              // ADR-393: sections read from events alone match the coordinator's; the rest are named as deferred.
              assert.deepEqual(overview.designs?.map(({ cite }) => cite), ["Designs/emberfall"], "a design is never silently missing");
              assert.ok(overview.deferredSections.includes("requirements"));
              // P10DUALAGENT-03: it reads the coordinator's facts, not the coordinator's instructions, in its turn and through its tools.
              for (const view of [overview, current.value]) {
                assert.equal(view.designGuidance, undefined, "the coordinator's design instructions stay with the coordinator");
                assert.match(view.coordination, /Project coordination acts on this by itself/u);
              }
              secondHumanDone.resolve();
              return { kind: "conversation", reply: "Project work is still running; I can answer you now." };
            } finally { bridge.deactivate(session.subjectId, "fixture:human"); bridge.revoke(session.subjectId); }
          } catch (error) { failures.push(error); projectStarted.reject(error); secondHumanDone.reject(error); thirdHumanDone.reject(error); throw error; }
        } }, assign: async command => ({ agentId: command.targetAgentId, lineageId: "lineage", attemptId: "attempt", executorId: "fixture", fence: 1 }),
        execute: async ({ assignment }) => assignment };
    } });
    const base = "http://127.0.0.1:" + runtime.port;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const created = await fetch(base + "/projects", { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "dual-project",
      project: { id: "dual", name: "Dual", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#888888", runtimeKind: "codex-cli" }, consultants: [] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(base + "/projects/dual/activate", { method: "POST", headers, body: "{}" });
    assert.equal(activated.status, 200, await activated.clone().text()); stage = "activation"; await activationReady.promise;
    assert.equal(diagnostics.records.some(event => event.code === "MANAGER_HUMAN_PREPARATION_FAILED"), prewarm !== "ready");
    const cockpit = async () => {
      const response = await fetch(base + "/client/cockpit?projectId=dual", { headers });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).projection;
    };
    const post = async (content, idempotencyKey) => {
      const view = await cockpit();
      const reply = await fetch(base + "/phase3/channels/" + view.selectedChannelId + "/messages", { method: "POST", headers,
        body: JSON.stringify({ projectId: "dual", expectedVersion: view.selectedChannelVersion, content, idempotencyKey }) });
      assert.equal(reply.status, 202, await reply.clone().text());
    };
    const designed = await fetch(base + "/projects/dual/designs/emberfall", { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 0, design: new FakeProjectDesignFactory().gameScreens(), idempotencyKey: "dual-design" }) });
    assert.equal(designed.status, 202, await designed.clone().text());
    stage = "first human"; await post("Please implement the feature.", "first"); stage = "project start"; await projectStarted.promise;
    await post("What is happening?", "second"); stage = "second human"; await secondHumanDone.promise;
    assert.equal(projectTurns, 1); assert.equal(humanTurns, 2); assert.equal(outputReads, 0);
    assert.equal(failures.length, 0); assert.equal(forwards.length, 2);
    releaseProject.resolve();
    if (prewarm === "ready") {
      await reconciliationStarted.promise;
      await post("The portal is already complete.", "portal-complete");
      releaseReconciliation.resolve();
    }
    await reconciled.promise;
    const beforeFollowup = await cockpit();
    assert.ok(!JSON.stringify(beforeFollowup).includes("Obsolete request to complete the portal."), "an input arriving during reconciliation fences its stale answer too");
    const retry = await fetch(base + "/projects/dual/manager/retry", { method: "POST", headers, body: "{}" });
    assert.equal(retry.status, 200, await retry.clone().text());
    assert.equal((await retry.json()).status, "nothingToRetry", "human prewarm cannot reject an activated project's explicit recovery");
    stage = "follow-up"; await post("Why?", "third"); await thirdHumanDone.promise;
    stage = "close"; await runtime.close(); runtime = undefined;
    assert.equal(observed.filter(turn => turn.sessionKind === "project").length, 1);
    assert.equal(reconciliationTurns, prewarm === "ready" ? 2 : 1);
  });
  }

  await assertContractCase("ADR-393/ADR-373/NFR-REL-001: with two sessions a shared runtime failure still blocks activation and schedules its timed retry", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-dual-shared-failure-"));
    const failed = Promise.withResolvers();
    const diagnostics = new FakeOperationalDiagnostics(), record = diagnostics.record.bind(diagnostics);
    diagnostics.record = async event => {
      const result = await record(event);
      if (event.code === "PROJECT_ROSTER_RUNTIME_PREPARATION_FAILED" && event.projectId === "shared") failed.resolve(event);
      return result;
    };
    let runtime, turns = 0;
    t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async () => ({
      managerTurns: { supportsConcurrentSessions: true,
        // A provider both sessions use is unavailable: not the human conversation's own failure.
        prepare: async () => { throw new Error("PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE"); },
        decide: async () => { turns++; return { kind: "conversation", reply: "unexpected" }; } },
      assign: async command => ({ agentId: command.targetAgentId, lineageId: "lineage", attemptId: "attempt", executorId: "fixture", fence: 1 }),
      execute: async ({ assignment }) => assignment }) });
    const base = "http://127.0.0.1:" + runtime.port;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const created = await fetch(base + "/projects", { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "shared-project",
      project: { id: "shared", name: "Shared", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#888888", runtimeKind: "codex-cli" }, consultants: [] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(base + "/projects/shared/activate", { method: "POST", headers, body: "{}" });
    assert.equal(activated.status, 200, await activated.clone().text());
    const failure = await failed.promise;
    assert.equal(failure.reasonCode, "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE");
    const { recoveryWaitMs, bindingsMs, runtimeDiscoveryMs, ...retry } = failure.counters;
    assert.ok([recoveryWaitMs, bindingsMs, runtimeDiscoveryMs].every(ms => ms >= 0));
    assert.deepEqual(retry, { activationAttempt: 1, retryAfterSeconds: 30 }, "ADR-373's timed start retry applies again");
    assert.equal(diagnostics.records.some(event => event.code === "MANAGER_HUMAN_PREPARATION_FAILED"), false, "a shared failure is not a warning");
    assert.equal(diagnostics.records.some(event => event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "shared"), false,
      "the project does not start, so no wake-up runs against the failed runtime");
    const cockpit = await (await fetch(base + "/client/cockpit?projectId=shared", { headers })).json();
    assert.equal(cockpit.projection.managerCommunication.state, "failed");
    assert.equal(typeof cockpit.projection.managerCommunication.retryAt, "string");
    assert.equal(turns, 0);
  });

  await assertContractCase("P10MANAGERMCPJOURNAL-01/PM-124/125/FR-RUNTIME-009: lost Manager delegation replies settle only by exact completed journal proof, including startup", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-journal-")), cwd = await realpath(root);
    let runtime, context, proxy, relay, session, lookupAtConstruction;
    let activationReady = Promise.withResolvers();
    let binding = { tenantId: "local", projectId: "journal-proof", taskId: "manager:lead", attemptId: "manager:1:lead:mcp-v1", workReceiptId: "manager-receipt:1" };
    const executed = [], forwarded = [], failures = [];
    const diagnostics = new FakeOperationalDiagnostics(), record = diagnostics.record.bind(diagnostics);
    diagnostics.record = async event => {
      const result = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === binding.projectId) activationReady.resolve();
      return result;
    };
    t.after(async () => {
      await proxy?.stop(); relay?.closeAllConnections(); if (relay) await new Promise(resolve => relay.close(resolve));
      await runtime?.close(); await rm(root, { recursive: true, force: true });
    });
    const options = { dataRoot: root, diagnostics,
      workExecutorFactory: async input => {
        context = input;
        // Called before ManagerMcp/controller construction: proof lookup cannot depend on their readiness.
        lookupAtConstruction = await input.terminalSubmissions(binding);
        return { managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Fixture complete." }) },
          assign: async command => ({ agentId: command.targetAgentId, lineageId: "lineage:proof", attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
          execute: async command => { executed.push(command.workItemId); return { ...command.assignment, effectiveIsolation: "fake_by_design",
            subjectHash: `sha256:${"1".repeat(64)}`, actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
            contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] }; } };
      } };
    runtime = await startSidecar(options);
    assert.deepEqual(lookupAtConstruction, []);
    const agent = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`http://127.0.0.1:${runtime.port}/projects`, { method: "POST",
      headers: { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "create-proof", project: { id: binding.projectId, name: "Journal proof",
        organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker-a")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activate = async () => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/projects/${binding.projectId}/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(response.status, 200, await response.clone().text()); await activationReady.promise;
      const project = await context.loadProject(binding.projectId);
      binding = { ...binding, attemptId: `manager:${project.revision}:lead:mcp-v1`, workReceiptId: `manager-receipt:${project.revision}` };
      session = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
      await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:journal-proof", attemptId: "manager-turn:distinct",
        contextReceiptId: "receipt:journal-proof", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    };
    await activate();
    const path = "/agent/v1/manager/delegate_work";
    const bytes = Buffer.from(` { "requestId":" delegation:exact ", "arguments":{ "title":"Selector ✓", "objective":"Implement the exact selector",
"assignments":[{"ref":"selector","profileId":"worker-a","title":"Selector","instructions":"Implement the selector.","kind":"implementation",
"artifactPolicy":"evidenceOnly","acceptanceCriteria":["Works"],"evidenceRequirements":["Relevant checks pass"]}] } } `);
    const identity = managerRequestIdentity(path, "POST", bytes, binding), expectedProof = { kind: "managerCommand", binding,
      requestIdentityHash: identity.requestIdentityHash, requestDigest: identity.requestDigest };
    const direct = (body = bytes, supplied = binding) => fetch(new URL(path, context.agentBridgeEndpoint()), { method: "POST", headers: {
      authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json",
      "x-orchestra-manager-binding": Buffer.from(JSON.stringify(supplied)).toString("base64url") }, body });
    const forged = await direct(bytes, { ...binding, workReceiptId: "forged" });
    assert.equal(forged.status, 403); assert.equal((await forged.json()).code, "MANAGER_TOOL_RUNTIME_BINDING_INVALID");
    assert.deepEqual(await context.terminalSubmissions(binding), []);
    relay = createServer(async (request, response) => {
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const received = Buffer.concat(chunks);
        const accepted = await fetch(new URL(request.url, context.agentBridgeEndpoint()), { method: request.method,
          headers: { authorization: request.headers.authorization, "content-type": "application/json",
            "x-orchestra-manager-binding": request.headers["x-orchestra-manager-binding"] }, body: received });
        assert.equal(accepted.status, 200, await accepted.clone().text());
        forwarded.push({ bytes: received, result: await accepted.json() }); response.destroy();
      } catch (error) { failures.push(error); response.destroy(); }
    });
    await new Promise(resolve => relay.listen(0, "127.0.0.1", resolve));
    const relayBase = `http://127.0.0.1:${relay.address().port}`, directory = join(cwd, "runtime-service"), runtimeEntry = join(cwd, "host.mjs");
    await mkdir(directory);
    await writeFile(runtimeEntry, `import {createInterface} from 'node:readline'; createInterface({input:process.stdin}).on('line',line=>{
const q=JSON.parse(line); process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'response',id:q.id,ok:true,
result:{bridgeUrl:process.env.ORCHESTRA_AGENT_BRIDGE_URL,bridgeToken:process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN}})+'\\n');});`);
    const configurationDigest = createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readOnly" })).digest("hex");
    const runtimeToken = "00000000-0000-4000-8000-000000000371";
    proxy = await startRuntimeService({ binding, instanceId: "00000000-0000-4000-8000-000000000372", configurationDigest, token: runtimeToken,
      descriptorPath: join(directory, "connection.json"), executable: process.execPath, runtimeEntry, cwd, environment: { ORCHESTRA_AGENT_BRIDGE_URL: relayBase } });
    const post = (route, body, lease) => fetch(`${proxy.baseUrl}${route}`, { method: "POST", headers: { authorization: `Bearer ${runtimeToken}`,
      "content-type": "application/json", ...(lease ? { "x-orchestra-runtime-lease": lease } : {}) }, body: JSON.stringify(body) });
    const attached = await post("/runtime/v1/attach", { binding, configurationDigest, controllerId: "proof-controller", bridge: { baseUrl: relayBase, token: session.bearerToken } });
    assert.equal(attached.status, 200); const { lease } = await attached.json();
    const discovery = await post("/runtime/v1/request", { method: "models.list", params: {} }, lease), { result: route } = await discovery.json();
    for (let index = 0; index < 3; index++) {
      const lost = await fetch(`${route.bridgeUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${route.bridgeToken}`, "content-type": "application/json" }, body: bytes });
      assert.equal(lost.status, 503); assert.equal((await lost.json()).error.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
    }
    assert.deepEqual(failures, []); assert.equal(forwarded.length, 3);
    for (const received of forwarded) { assert.deepEqual(received.bytes, bytes); assert.deepEqual(received.result, forwarded[0].result); }
    await until(() => executed.length === 1, "one authored Task execution");
    const originals = await Promise.all((await readdir(directory)).filter(name => name.startsWith("operation-")).map(async name => ({ name, bytes: await readFile(join(directory, name)) })));
    assert.equal(originals.length, 3);
    for (const file of originals) assert.deepEqual(JSON.parse(file.bytes), { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...identity });
    assert.equal(await reportRuntimeOperationReceipts(directory), 3, "ADR-388: lost results are counted, not refused");
    assert.deepEqual(await context.terminalSubmissions(binding), [expectedProof]);
    assert.equal(await reportRuntimeOperationReceipts(directory, undefined, context.terminalSubmissions), 0);
    const changedBody = Buffer.from(JSON.stringify({ ...JSON.parse(bytes), arguments: { ...JSON.parse(bytes).arguments, title: "changed" } }));
    const conflict = await direct(changedBody); assert.equal(conflict.status, 409); assert.equal((await conflict.json()).code, "MANAGER_HIERARCHY_COMMAND_IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await context.terminalSubmissions(binding), [expectedProof]);
    await runtime.close(); activationReady = Promise.withResolvers();
    runtime = await startSidecar(options);
    assert.deepEqual(lookupAtConstruction, [expectedProof], "fresh startup reads completed proof before executor/controller readiness");
    assert.equal(await reportRuntimeOperationReceipts(directory, undefined, context.terminalSubmissions), 0);
    await activate();
    const replay = await direct(); assert.equal(replay.status, 200); assert.deepEqual(await replay.json(), forwarded[0].result);
    assert.equal(executed.length, 1, "lost responses and explicit replay create no duplicate Task or dispatch");
    for (const original of originals) assert.deepEqual(await readFile(join(directory, original.name)), original.bytes);
    for (const key of Object.keys(binding)) assert.deepEqual(await context.terminalSubmissions({ ...binding, [key]: "other" }), []);
    context.managerContextBridge.deactivate(session.subjectId, "manager-turn:distinct");
    assert.equal((await direct()).status, 401, "inactive turn no longer authenticates ordinary command access");
  });
  await verifyCreationOutput();
  await verifyManagerRecoveryAuthoringContract();
  await verifyRemainingManagerFlows();
}

/** Exercise the real Settings and Task bridges. The fake supervisor captures the grants without launching a renderer. */
async function verifyCreationOutput() {
  await assertContractCase("FR-TOOL-004: creation servers receive only a local Task Output grant, never a checkout", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-creation-grant-"));
    const mcpConnections = new FakeMcpConnections();
    const managedMcp = new FakeManagedMcp({ revision: 1, enabled: true, url: "http://127.0.0.1:9/mcp", discovery: mcpConnections.discovery });
    const output = join(root, "task-output"), issued = [];
    let context, runtime;
    t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, managedMcp, mcpConnections, workExecutorFactory: async ports => {
      context = ports;
      return {
        managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Fixture complete." }) },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: "lineage:" + command.workItemId,
          attemptId: "attempt:" + command.workItemId, executorId: "fixture", fence: 1 }),
        execute: async command => {
          issued.push(command);
          return { ...command.assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [] };
        },
      };
    } });
    const post = async (url, headers, body, expected = 200) => {
      const response = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(response.status, expected, await response.clone().text());
      return response.json();
    };
    const base = "http://127.0.0.1:" + runtime.port, human = { "x-orchestra-session": runtime.sessionToken };
    const grant = await post(base + "/settings/mcp/bundled:3d-creation/change", { ...human, "idempotency-key": "enable-3d" },
      { action: "enable", expectedVersion: 0, idempotencyKey: "enable-3d" });
    assert.equal(grant.bundledServers.find(server => server.id === "bundled:3d-creation").enabled, true);
    const agent = id => ({ id, name: id, role: "Designer", color: "#888888", runtimeKind: "codex-cli" });
    const project = new FakeProjectRegistryFactory().project({ id: "creation", team: { manager: agent("lead"), consultants: [agent("writer"), agent("reader")] } });
    await post(base + "/projects", human, { project, expectedVersion: 1, idempotencyKey: "create" }, 201);
    assert.equal((await fetch(base + "/projects/creation/activate", { method: "POST", headers: human })).status, 200);
    const registered = await context.loadProject(project.id);
    const manager = context.managerContextBridge.provision({ projectId: project.id, projectRevision: registered.revision,
      agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(manager.subjectId, { sourceMessageId: "message:creation", attemptId: "manager:creation",
      contextReceiptId: "receipt:creation", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const endpoint = path => new URL("/agent/v1/" + path, context.agentBridgeEndpoint());
    const auth = session => ({ authorization: "Bearer " + session.bearerToken, "x-orchestra-mcp-runtime-session": "a".repeat(32) });
    const assignments = ["writer", "reader"].map(profileId => ({ profileId, ref: profileId, title: profileId, kind: "implementation",
      artifactPolicy: profileId === "writer" ? "projectOutput" : "evidenceOnly", instructions: "Check the scene.",
      acceptanceCriteria: ["Checked the scene."], evidenceRequirements: ["Report the checks."] }));
    await post(endpoint("manager/delegate_work"), auth(manager), { requestId: "delegate", arguments: { title: "Scene", objective: "Check the scene", assignments } });
    await until(() => issued.length === assignments.length, "creation Tasks");
    assert.equal(managedMcp.starts.length, 0, "activating a project and enabling 3D never launches a renderer");
    // Both assignments have the image. Only the writer has a local renderer grant.
    const bytes = Buffer.from("synthetic image"), sha256 = createHash("sha256").update(bytes).digest("hex");
    const attachmentId = "attachment:" + "a".repeat(64);
    const inputAttachments = await materializeProjectInputs({ readBytes: async () => bytes }, { projectId: project.id,
      workspace: root, coordinate: { kind: "attachment" }, references: [{ attachmentId, versionId: attachmentId + ":v1",
        detectedMediaType: "image/png", byteLength: bytes.length, safeName: "fish.png", contentDigest: "sha256:" + sha256 }] });
    for (const { taskContext, assignment } of issued) {
      const task = { ...taskContext, inputAttachments };
      const writable = task.executionContract.artifactPolicy === "projectOutput";
      const session = await context.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
        executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
          acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } },
      { workspaceRoot: root, ...(writable ? { creationOutput: async () => output } : {}) });
      try {
        if (writable) {
          const launches = managedMcp.starts.length;
          const catalog = await fetch(endpoint("mcp/live/connections"), { headers: auth(session) });
          assert.equal(catalog.status, 200);
          const component = (await catalog.json()).builtinComponents.find(entry => entry.component === "3d-creation");
          assert.match(component.guidance, /projectOutput.*mcp_tools/);
          assert.doesNotMatch(component.guidance, /scene_update|scene_status|partEdits|review\.png|loft/u);
          assert.equal(managedMcp.starts.length, launches, "reading the catalog never launches creation tools");
          const schema = await fetch(endpoint("mcp/live/bundled:3d-creation/tools?component=3d-creation"), { headers: auth(session) });
          assert.equal(schema.status, 200);
          const { guidance, connectionId, revision } = await schema.json();
          assert.equal(connectionId, component.connectionId);
          assert.equal(revision, 1);
          for (const term of ["scene_get", "scene_preview", "scene_update", "scene_status", "scene_export",
            "include blend", "scene.blend", "Three.js", "offline", "notDispatched", "explicit human approval"]) assert.ok(guidance.includes(term), term);
          assert.match(guidance, /loft.*sections.*sweep.*path.*mesh.*vertices.*triangles.*mirror.*subdivision/u);
          assert.match(guidance, /scene_preview.*"review":true.*review\.png.*front, right and top.*authored.*unverified/u);
          assert.match(guidance, /scene_update.*current revision.*"partEdits".*returned revision.*recheck/u);
          assert.match(guidance, /test one model in the game.*gameplay distance.*before scaling up/u);
          assert.match(guidance, /never switch routes or replay/);
        }
        const result = await post(endpoint("mcp/live/bundled:3d-creation/call"), auth(session), { jsonrpc: "2.0", id: 1, method: "tools/call",
          component: "3d-creation", revision: 1, params: { name: "scene_create", arguments: {} } });
        assert.equal(result.guidance, undefined, "tool call replies do not repeat the creative guide");
        const launch = managedMcp.starts.at(-1);
        assert.equal(launch.context.attemptId, assignment.attemptId);
        assert.equal(launch.context.workspaceRoot, writable ? output : undefined);
        assert.deepEqual(launch.context.sceneInputs, writable ? [{ assetId: attachmentId, revision: 1, format: "png",
          sha256, path: join(root, inputAttachments[0].relativePath) }] : undefined);
        assert.equal(launch.context.videoInputs, undefined);
        assert.equal(launch.showWindow, false);
      } finally { await context.agentBridge.revoke(assignment.attemptId); }
    }
    assert.equal(mcpConnections.calls.filter(call => call.method === "tools/call").length, 2);
  });
}

/** Focused real-route recovery and history-policy authoring contract; registered once by verifyContract. */
export async function verifyManagerRecoveryAuthoringContract() {
  for (const repositoryEnabled of [false, true]) {
  await assertContractCase(`P10GITHISTORYAUTHOR-01/P10REVIEWPREFLIGHT-01/PM-124/125/FR-RUNTIME-008/009: composed history authoring and recovery preserve exact custody (Git ${repositoryEnabled})`, { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-retry-paths-"));
    let runtime, context, store;
    const packets = [], preparations = [], assignments = [];
    let prepareRetryHook, executeHook, executionFailure, repairHook, reservationHook, idleHook, cleanupTerminal = async () => {};
    const repairs = [], repairProofs = new Map(), reservations = [];
    const projectGit = new FakeProjectGitWorkspace({ now: () => clock.now() });
    let gitInventoryUnavailable = false, outputInventoryUnavailable = false;
    const listCandidates = projectGit.listCandidates.bind(projectGit);
    projectGit.listCandidates = async (projectId, selection) => {
      if (gitInventoryUnavailable && selection === undefined) throw new Error("UNRELATED_GIT_CANDIDATES_UNAVAILABLE");
      return listCandidates(projectId, selection);
    };
    const clock = { now: () => "2026-10-05T12:00:00.000Z" };
    const diagnostics = new FakeOperationalDiagnostics();
    const activationReady = Promise.withResolvers();
    const record = diagnostics.record.bind(diagnostics);
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activationReady.resolve();
      return receipt;
    };
    t.after(async () => { await cleanupTerminal(); await runtime?.close(); store?.close(); await rm(root, { recursive: true, force: true }); });
    runtime = await startSidecar({ dataRoot: root, ...(repositoryEnabled ? { projectGit } : {}), diagnostics,
      managedTaskActivationTiming: { now: clock.now, waitUntil: async () => true },
      workExecutorFactory: async input => {
        context = input;
        return {
          outputFiles: async () => {
            if (outputInventoryUnavailable) throw new Error("UNRELATED_PROJECT_OUTPUTS_UNAVAILABLE");
            return [];
          },
          managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Fixture complete." }) },
          whenIdle: async input => { await idleHook?.(input); },
          prepareRetry: async ({ workItem }) => { preparations.push(structuredClone(workItem)); await prepareRetryHook?.(workItem); },
          withTaskRepair: async (input, use) => {
            await input.validate();
            await reservationHook?.(input);
            reservations.push("held");
            try { return await use(); } finally { reservations.push("released"); }
          },
          repairTaskRuntime: async input => {
            await input.validate();
            repairs.push(structuredClone({ ...input, validate: undefined }));
            await repairHook?.(input);
            const proof = { workItemId: input.workItem.id, attemptId: `retained:${input.workItem.id}` };
            repairProofs.set(input.operationId, proof);
            return { attemptId: proof.attemptId };
          },
          readTaskRuntimeRepair: async input => repairProofs.get(input.operationId),
          assign: async command => {
            assignments.push(structuredClone(command));
            return { agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
              attemptId: `attempt:${command.workItemId}:${command.taskContext?.assignmentGeneration ?? packets.length}`, executorId: "fixture", fence: packets.length + 1 };
          },
          execute: async command => {
            packets.push(structuredClone(command));
            try { await executeHook?.(command); } catch (error) { executionFailure = error; throw error; }
            return { ...command.assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
              actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
              contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
          },
        };
      } });
    const projectId = "retry-paths";
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`http://127.0.0.1:${runtime.port}/projects`, { method: "POST", headers,
      body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "create-retry-paths", project: { id: projectId, name: "Retry paths",
        organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker-a"), agent("worker-b")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`http://127.0.0.1:${runtime.port}/projects/${projectId}/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await activationReady.promise;
    const project = await context.loadProject(projectId), bridge = context.managerContextBridge;
    const session = bridge.provision({ projectId, projectRevision: project.revision, agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
    await bridge.activate(session.subjectId, { sourceMessageId: "message:retry-paths", attemptId: "manager:retry-paths",
      contextReceiptId: "receipt:retry-paths", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const call = async (name, requestId, args, expectedStatus = 200) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) });
      assert.equal(response.status, expectedStatus, `${name}: ${await response.clone().text()}`);
      return response.json();
    };
    store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
    let sequence = 0;
    const workItems = new WorkItemService({ events: store, clock,
      eventIds: { nextId: () => `scope-fixture:${++sequence}` }, relationshipAuthorizer: new EventStoreWorkItemRelationshipAuthorizer(store) });
    const readAuthority = { tenantId: "local", projectId, workspaceId: `workspace:${projectId}`, classification: ["internal"],
      aclSnapshotId: "acl:manager-jira", retentionPolicyId: "retention:manager-jira", actor: { kind: "agent", id: "lead" },
      correlationId: "correlation:scope-fixture", permissions: ["workItem:write", "workItem:assign", "workItem:projectLeadClose"] };
    const oldPaths = ["app/src/unit-caps.ts", "app/src/migrations/0052_verified_unit_caps.sql"];
    const newPaths = [oldPaths[0], "app/src/migrations/0060_verified_unit_caps.sql"];

    // P10GITHISTORYAUTHOR-01: actual authenticated authoring, not a fixture-only domain grant.
    const historyAssignment = { ref: "history", profileId: "worker-a", title: "Retain the reviewed source history", kind: "chore",
      instructions: "Prepare the authorized local work result and preserve original references.", artifactPolicy: "workspaceChanges",
      paths: ["app/src/history-policy.ts"], acceptanceCriteria: ["The requested local result is retained."],
      evidenceRequirements: ["Report original and resulting commits."], completion: "managerReview" };
    const authorHistory = (requestId, assignments) => call("delegate_work", requestId,
      { title: "Local history recovery", objective: "Issue the exact authorized history policy", assignments });
    if (!repositoryEnabled) {
      const before = (await store.readProjectFeed({ tenantId: "local", projectId, aggregateType: "workItem", limit: 10_000 })).events;
      const refused = await call("delegate_work", "history:no-git", { title: "Missing Git custody", objective: "Reject unsupported history authority",
        assignments: [{ ...historyAssignment, historyPolicy: "rewrite" }] }, 400);
      assert.equal(refused.code, "MANAGER_TOOL_HISTORY_POLICY_REQUIRES_GIT");
      assert.deepEqual((await store.readProjectFeed({ tenantId: "local", projectId, aggregateType: "workItem", limit: 10_000 })).events, before);
      assert.deepEqual(preparations, []); assert.deepEqual(assignments, []); assert.deepEqual(packets, []);
      return;
    }
    // NFR-PERF-001: unrelated inventories can be unavailable while a Git-backed assignment is saved and activated.
    const rewriteAssignments = [{ ...historyAssignment, historyPolicy: "rewrite" }];
    gitInventoryUnavailable = outputInventoryUnavailable = true;
    let rewrite;
    try {
      rewrite = await authorHistory("history:initial-rewrite", rewriteAssignments);
      assert.equal(rewrite.status, "committed");
      assert.equal(rewrite.executionStatus, "scheduled");
      await until(() => packets.some(packet => packet.workItemId === rewrite.taskIds[0]), "initial rewrite packet");
      assert.deepEqual(await authorHistory("history:initial-rewrite", rewriteAssignments), rewrite);

      // P10MANAGERLATENCY-01: Manager reads remain available when unrelated inventories cannot be read.
      const list = await call("list_work", "fast:list", { scope: "all", requestId: rewrite.requestId });
      assert.deepEqual(list.items.map(item => item.id), rewrite.taskIds);
      const overview = await call("get_project_context", "fast:overview", {});
      assert.ok(overview.work.items.some(item => item.id === rewrite.taskIds[0]));
      assert.ok(overview.deferredSections.includes("outputs"));
      const requirements = await call("read_project_context", "fast:requirements", { section: "requirements" });
      assert.deepEqual(requirements.items, []);
      const failures = await call("read_project_context", "fast:failures", { section: "failures" });
      assert.deepEqual(failures.data.activations, []);

      outputInventoryUnavailable = false;
      const outputs = await call("read_project_context", "fast:outputs", { section: "outputs" });
      assert.deepEqual(outputs.data.files, []);
      outputInventoryUnavailable = true;
      gitInventoryUnavailable = false;
      const repository = await call("read_project_context", "fast:repository", { section: "repository" });
      assert.equal(repository.data.repositoryId, (await projectGit.readProject(projectId)).repositoryId);
    } finally {
      gitInventoryUnavailable = outputInventoryUnavailable = false;
    }
    const rewriteId = rewrite.taskIds[0];
    let rewriteState = await workItems.read(rewriteId, readAuthority);
    const rewritePacket = structuredClone(packets.find(packet => packet.workItemId === rewriteId));
    const initialBinding = await projectGit.readProject(projectId);
    assert.equal(rewriteState.executionContract.git.repositoryId, initialBinding.repositoryId);
    assert.equal(rewriteState.executionContract.git.repositoryGeneration, initialBinding.repositoryGeneration);
    assert.equal(rewriteState.executionContract.git.baseCommit, initialBinding.currentCommit);
    assert.equal(rewriteState.executionContract.git.historyPolicy, "rewrite");
    assert.equal(rewriteState.executionContract.git.targetRef, undefined, "local policy is not publication authority");
    assert.deepEqual(rewritePacket.taskContext.executionContract, rewriteState.executionContract);
    const omission = { workItemId: rewriteId, expectedVersion: rewriteState.version, reason: "Continue with the issued history policy." };
    assert.equal((await call("retry_work", "history:omitted", omission)).status, "recorded");
    await until(() => packets.filter(packet => packet.workItemId === rewriteId).length === 2, "omitted-policy packet");
    assert.equal(packets.filter(packet => packet.workItemId === rewriteId).at(-1).taskContext.executionContract.git.historyPolicy, "rewrite");

    const preserved = await authorHistory("history:initial-preserve", [{ ...historyAssignment, historyPolicy: "preserve" }]);
    const policyId = preserved.taskIds[0];
    await until(() => packets.some(packet => packet.workItemId === policyId), "initial preserve packet");
    const policyBefore = await workItems.read(policyId, readAuthority), oldPolicyPacket = structuredClone(packets.find(packet => packet.workItemId === policyId));
    assert.equal(policyBefore.executionContract.git.historyPolicy, "preserve");
    const policyRequest = { workItemId: policyId, expectedVersion: policyBefore.version, historyPolicy: "rewrite",
      paths: ["app/src/history-policy.ts", "app/src/history-evidence.ts"], reason: "Issue the explicit local history recovery grant." };
    const changedPolicy = await call("retry_work", "history:change", policyRequest);
    assert.equal(changedPolicy.status, "recorded");
    await until(() => packets.filter(packet => packet.workItemId === policyId).length === 2, "amended history packet");
    let policyCurrent = await workItems.read(policyId, readAuthority);
    const expectedPolicy = { ...policyBefore.executionContract, git: { ...policyBefore.executionContract.git,
      historyPolicy: "rewrite", ownedPaths: policyRequest.paths } };
    assert.deepEqual(preparations.at(-1), policyBefore, "preflight checks the old exact packet before amending authority");
    assert.deepEqual(policyCurrent.executionContract, expectedPolicy);
    assert.equal(policyCurrent.assignmentGeneration, policyBefore.assignmentGeneration + 1);
    assert.equal(policyCurrent.assignments.at(-1).owner.id, policyBefore.assignments.at(-1).owner.id);
    assert.deepEqual(packets.filter(packet => packet.workItemId === policyId).at(-1).taskContext.executionContract, expectedPolicy);
    assert.deepEqual(packets.find(packet => packet.workItemId === policyId), oldPolicyPacket, "issued history authority is immutable");
    const policyCounts = { preparations: preparations.length, assignments: assignments.length, packets: packets.length };
    assert.deepEqual(await call("retry_work", "history:change", policyRequest), changedPolicy);
    assert.deepEqual({ preparations: preparations.length, assignments: assignments.length, packets: packets.length }, policyCounts);
    assert.deepEqual(await workItems.read(policyId, readAuthority), policyCurrent, "exact policy replay cannot issue a second grant");

    const queuedRelease = Promise.withResolvers(), queuedEntered = Promise.withResolvers();
    t.after(() => queuedRelease.resolve());
    idleHook = async () => { queuedEntered.resolve(); await queuedRelease.promise; };
    prepareRetryHook = async () => { throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING"); };
    const queuedPolicy = { workItemId: policyId, expectedVersion: policyCurrent.version, historyPolicy: "preserve", reason: "Return to preserved ancestry on the next exact assignment." };
    const queued = await call("retry_work", "history:queued", queuedPolicy);
    assert.equal(queued.status, "queued"); await queuedEntered.promise;
    assert.deepEqual(await workItems.read(policyId, readAuthority), policyCurrent, "queued policy never changes the running assignment");
    assert.deepEqual(await call("retry_work", "history:queued", queuedPolicy), queued);
    prepareRetryHook = undefined; idleHook = undefined; queuedRelease.resolve();
    await until(() => packets.filter(packet => packet.workItemId === policyId).length === 3, "queued history policy packet");
    policyCurrent = await workItems.read(policyId, readAuthority);
    assert.equal(policyCurrent.executionContract.git.historyPolicy, "preserve");
    assert.deepEqual(packets.find(packet => packet.workItemId === policyId), oldPolicyPacket);

    const rejectAuthoredHistory = async (requestId, authoredAssignments, code = "MANAGER_TOOL_HISTORY_POLICY_INVALID") => {
      const counts = { preparations: preparations.length, assignments: assignments.length, packets: packets.length };
      const taskEvents = async () => (await store.readProjectFeed({ tenantId: "local", projectId, aggregateType: "workItem", limit: 10_000 })).events.map(event => event.aggregate);
      const before = await taskEvents();
      const rejected = await call("delegate_work", requestId, { title: "Invalid history recovery", objective: "Reject invalid custody", assignments: authoredAssignments }, 400);
      assert.equal(rejected.code, code, requestId);
      assert.deepEqual({ preparations: preparations.length, assignments: assignments.length, packets: packets.length }, counts, "invalid authoring precedes all runtime effects");
      assert.deepEqual(await taskEvents(), before, "invalid authoring files or mutates no Task");
    };
    for (const [label, extra] of [["enum", { historyPolicy: "any" }], ["object", { historyPolicy: { mode: "rewrite" } }],
      ["readonly", { artifactPolicy: "evidenceOnly", historyPolicy: "rewrite" }], ["action", { action: "publishPreview", historyPolicy: "rewrite" }],
      ["remote", { remoteExecution: { executionBackendId: "remote" }, historyPolicy: "rewrite" }],
      ["publication", { publishToProject: true, historyPolicy: "rewrite" }]]) {
      await rejectAuthoredHistory(`history:invalid:${label}`, [{ ...historyAssignment, ...extra }]);
    }
    await rejectAuthoredHistory("history:invalid:git-object", [{ ...historyAssignment, git: { historyPolicy: "rewrite" } }], "MANAGER_TOOL_ARGUMENTS_INVALID");
    const dependencies = ["left", "right"].map(ref => ({ ...historyAssignment, ref, artifactPolicy: "evidenceOnly", paths: undefined }));
    await rejectAuthoredHistory("history:invalid:multiple-dependencies", [...dependencies,
      { ...historyAssignment, ref: "joined", dependsOn: ["left", "right"], historyPolicy: "rewrite" }]);
    const ordinaryDependencies = await authorHistory("history:ordinary-multiple-dependencies", [...dependencies,
      { ...historyAssignment, ref: "joined", dependsOn: ["left", "right"] }]);
    await until(() => ordinaryDependencies.taskIds.slice(0, 2).every(id => packets.some(packet => packet.workItemId === id)), "ordinary dependency packets");
    const joinedId = ordinaryDependencies.taskIds[2];
    const joined = await workItems.read(joinedId, readAuthority);
    assert.equal(joined.lifecycle, "CLAIMED");
    const joinedCounts = { preparations: preparations.length, assignments: assignments.length, packets: packets.length };
    const joinedPolicy = await call("retry_work", "history:claimed-multiple-dependencies", { workItemId: joinedId, expectedVersion: joined.version,
      reason: "Cannot silently drop a requested history policy.", historyPolicy: "rewrite" }, 400);
    assert.equal(joinedPolicy.code, "MANAGER_TOOL_HISTORY_POLICY_INVALID");
    assert.deepEqual(await workItems.read(joinedId, readAuthority), joined);
    assert.deepEqual({ preparations: preparations.length, assignments: assignments.length, packets: packets.length }, joinedCounts);
    const ordinaryRetry = await call("retry_work", "history:claimed-ordinary", { workItemId: joinedId, expectedVersion: joined.version, reason: "Keep the ordinary dependency contract." }, 409);
    assert.equal(ordinaryRetry.code, "MANAGER_TOOL_TASK_WAITING_ON_DEPENDENCIES", "omitting historyPolicy retains the ordinary dependency wait");
    assert.equal((await workItems.read(joinedId, readAuthority)).executionContract.git.historyPolicy, undefined);

    const rejectRetryPolicy = async (label, extra, code = "MANAGER_TOOL_HISTORY_POLICY_INVALID") => {
      const before = await workItems.read(policyId, readAuthority);
      const counts = { preparations: preparations.length, assignments: assignments.length, packets: packets.length };
      const rejected = await call("retry_work", `history:retry-invalid:${label}`, { workItemId: policyId, expectedVersion: before.version,
        reason: "Refuse the unsupported history-policy shape.", historyPolicy: "rewrite", ...extra }, 400);
      assert.equal(rejected.code, code, label);
      assert.deepEqual(await workItems.read(policyId, readAuthority), before);
      assert.deepEqual({ preparations: preparations.length, assignments: assignments.length, packets: packets.length }, counts, "policy validation must precede preflight");
    };
    await rejectRetryPolicy("enum", { historyPolicy: "any" });
    await rejectRetryPolicy("object", { historyPolicy: { mode: "rewrite" } });
    await rejectRetryPolicy("different-owner", { profileId: "worker-b" }, "MANAGER_TOOL_HISTORY_POLICY_REQUIRES_SAME_OWNER");
    await rejectRetryPolicy("git-object", { git: { historyPolicy: "rewrite" } }, "MANAGER_TOOL_ARGUMENTS_INVALID");
    const originalPolicyContract = structuredClone(policyCurrent.executionContract);
    const { historyPolicy: _policy, ...ordinaryGit } = originalPolicyContract.git;
    for (const [label, changes] of [["non-git", { git: undefined }], ["readonly", { artifactPolicy: "evidenceOnly" }],
      ["action", { action: "publishPreview" }], ["publication", { git: { ...ordinaryGit, targetRef: "refs/heads/main", expectedTargetCommit: ordinaryGit.baseCommit } }],
      ["multiple-sources", { git: { ...ordinaryGit, sourceCandidates: [{ candidateId: "candidate:one", commitSha: "d".repeat(40) },
        { candidateId: "candidate:two", commitSha: "e".repeat(40) }] } }], ["remote", { remoteExecution: { executionBackendId: "remote:scope", workerNodeId: "node:scope", workerPeerId: "peer:scope", runtimeId: "runtime:scope",
        capabilityId: "capability:scope", contextMode: "fullProject", contextModeReasonRef: "reason:scope", readPaths: ["app"], writePaths: ["app"],
        baseRevision: "a".repeat(40), selectionExplanation: "Exact authored placement", policyVersion: "policy:scope" } }]]) {
      const before = await workItems.read(policyId, readAuthority);
      await workItems.update({ workItemId: policyId, expectedVersion: before.version, input: { executionContract: {
        ...originalPolicyContract, git: ordinaryGit, ...changes } }, idempotencyKey: `history:seed:${label}`, idempotencyFingerprint: `history:seed:${label}` }, readAuthority);
      await rejectRetryPolicy(label, {}, label === "non-git" ? "MANAGER_TOOL_HISTORY_POLICY_REQUIRES_GIT" : "MANAGER_TOOL_HISTORY_POLICY_INVALID");
    }
    const afterPolicyNegatives = await workItems.read(policyId, readAuthority);
    await workItems.update({ workItemId: policyId, expectedVersion: afterPolicyNegatives.version, input: { executionContract: originalPolicyContract },
      idempotencyKey: "history:restore-fixture-contract", idempotencyFingerprint: "history:restore-fixture-contract" }, readAuthority);
    assert.deepEqual(packets.find(packet => packet.workItemId === rewriteId), rewritePacket);

    // These are valid retained optional contracts. They are seeded through the domain service;
    // retry itself travels through native MCP, the real composition translator and emitted packet.
    for (const variant of ["upstream-review", "remote-research"]) {
      const delegated = await call("delegate_work", `delegate:${variant}`, { title: "Correct unit limits", objective: "Implement the exact unit limits", assignments: [{ ref: "unit-limit",
        profileId: "worker-a", title: "Unit limits", instructions: "Implement the unit limits.", kind: "implementation", artifactPolicy: "workspaceChanges",
        paths: oldPaths, acceptanceCriteria: ["The exact first condition holds.", "The exact second condition holds."],
        evidenceRequirements: ["Report the relevant checks."], completion: "managerReview" }] });
      const id = delegated.taskIds[0];
      await until(() => packets.some(packet => packet.workItemId === id), "original packet");
      const originalPacket = structuredClone(packets.find(packet => packet.workItemId === id));
      let original = await workItems.read(id, readAuthority);
      assert.ok(original.executionContract.git, "project activation prepares the injected Git binding before native delegation");
      const optional = variant === "upstream-review" ? {
        previewOperationBudget: 7, githubOperations: ["issuesWrite", "pullRequestsWrite"],
        gitUpstreamRefresh: { repositoryId: original.executionContract.git.repositoryId, repositoryGeneration: original.executionContract.git.repositoryGeneration,
          sourceRef: "refs/remotes/origin/main", expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:scope" },
        deliberation: { sessionId: "discussion:scope", topic: "Exact retained investigation", participantAgentIds: ["worker-a", "worker-b"],
          maxContributionsPerParticipant: 2, maxContributionBytes: 512, technicalCollaboration: true },
        reviewTask: { kind: "findingFix", reviewWorkItemId: "review:scope", findings: [{ findingId: "finding:scope", expectedGeneration: 1 }] },
      } : {
        previewOperationBudget: 9, githubOperations: ["issuesWrite"],
        research: { method: "sources", objective: "Retain this exact research run", maxMinutes: 5, maxAttempts: 2 },
        remoteExecution: { executionBackendId: "remote:scope", workerNodeId: "node:scope", workerPeerId: "peer:scope", runtimeId: "runtime:scope",
          capabilityId: "capability:scope", contextMode: "fullProject", contextModeReasonRef: "reason:scope", readPaths: ["app"], writePaths: ["app"],
          baseRevision: "a".repeat(40), selectionExplanation: "Exact authored placement", policyVersion: "policy:scope" },
      };
      await workItems.update({ workItemId: id, expectedVersion: original.version, input: { executionContract: {
        ...original.executionContract, ...optional, git: { ...original.executionContract.git, historyPolicy: "preserve" } } },
        idempotencyKey: `seed:${variant}`, idempotencyFingerprint: `seed:${variant}` }, readAuthority);
      original = await workItems.read(id, readAuthority);
      const request = { workItemId: id, expectedVersion: original.version, reason: "Correct migration filename", paths: newPaths };
      const result = await call("retry_work", `rename:${variant}`, request);
      assert.equal(result.status, "recorded");
      await until(() => packets.filter(packet => packet.workItemId === id).length === 2, "amended packet");
      const current = await workItems.read(id, readAuthority), packet = packets.filter(packet => packet.workItemId === id)[1];
      const expected = { ...original.executionContract, git: { ...original.executionContract.git, ownedPaths: newPaths } };
      assert.deepEqual(preparations.at(-1).executionContract, original.executionContract, "preflight sees the complete old0052 contract");
      assert.deepEqual(current.executionContract, expected, "real applyManagerJiraActions retains every optional contract field");
      assert.deepEqual(packet.taskContext.executionContract, expected, "the next emitted Task packet carries0060 and all retained grants");
      assert.equal(current.assignmentGeneration, original.assignmentGeneration + 1);
      assert.equal(packet.assignment.agentId, original.assignments.at(-1).owner.id);
      assert.equal(current.assignments.at(-1).owner.id, original.assignments.at(-1).owner.id);
      assert.deepEqual(packets.find(value => value.workItemId === id), originalPacket, "the old issued packet is immutable");
      assert.deepEqual(originalPacket.taskContext.executionContract.git.ownedPaths, oldPaths);
      const preparedCount = preparations.length, packetCount = packets.length;
      assert.deepEqual(await call("retry_work", `rename:${variant}`, request), result);
      assert.equal(preparations.length, preparedCount);
      assert.equal(packets.length, packetCount);
      assert.equal((await workItems.read(id, readAuthority)).version, current.version);
    }

    // ADR-369: the authenticated composition holds repair custody, returns typed
    // refusal receipts, and starts no successor execution or Task bookkeeping.
    const repairTarget = (await call("list_work", "list:repair-target", { scope: "all" })).items.find(work => work.state === "IN_PROGRESS");
    assert.ok(repairTarget);
    let beforeRepair = await workItems.read(repairTarget.id, readAuthority);
    const packetCountBeforeRepair = packets.length, assignmentCountBeforeRepair = assignments.length;
    const runtimeArgs = { workItemId: beforeRepair.id, expectedVersion: beforeRepair.version, action: "runtime", reason: "Release only the finished retained runtime." };
    reservationHook = async () => { throw new Error("TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS"); };
    const occupied = await call("repair_work", "repair:occupied", runtimeArgs, 409);
    assert.equal(occupied.code, "TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS");
    assert.equal(repairs.length, 0);
    assert.deepEqual(await call("repair_work", "repair:occupied", runtimeArgs, 409), occupied, "reservation refusal is durably replayed");
    reservationHook = undefined;
    repairHook = async () => { throw new Error("TASK_REPAIR_RUNTIME_BINDING_CHANGED"); };
    const refusedRepair = await call("repair_work", "repair:binding-refused", runtimeArgs, 409);
    assert.equal(refusedRepair.code, "TASK_REPAIR_RUNTIME_BINDING_CHANGED");
    assert.deepEqual(reservations, ["held", "released"]);
    assert.deepEqual(await call("repair_work", "repair:binding-refused", runtimeArgs, 409), refusedRepair);
    assert.equal(repairs.length, 1);
    repairHook = undefined;
    const repairedRuntime = await call("repair_work", "repair:runtime", runtimeArgs);
    assert.equal(repairedRuntime.status, "repaired");
    assert.equal(repairedRuntime.attemptId, `retained:${beforeRepair.id}`);
    assert.deepEqual(await workItems.read(beforeRepair.id, readAuthority), beforeRepair, "repair leaves owner, generation, lifecycle, contract and limits intact");
    assert.deepEqual(await call("repair_work", "repair:runtime", runtimeArgs), repairedRuntime);
    assert.equal(repairs.length, 2, "a repeated native command reuses its existing receipt");
    assert.deepEqual(reservations, ["held", "released", "held", "released"]);
    assert.equal(assignments.length, assignmentCountBeforeRepair);
    assert.equal(packets.length, packetCountBeforeRepair);

    const { historyPolicy: _history, ...sourceGit } = beforeRepair.executionContract.git;
    const missingSelection = { ...beforeRepair.executionContract, git: { ...sourceGit,
      sourceCandidates: [{ candidateId: "git-candidate:unsubmitted", commitSha: "d".repeat(40), workItemVersion: 3 }] } };
    await workItems.update({ workItemId: beforeRepair.id, expectedVersion: beforeRepair.version, input: { executionContract: missingSelection },
      idempotencyKey: "repair:seed-unsubmitted-source", idempotencyFingerprint: "repair:seed-unsubmitted-source" }, readAuthority);
    beforeRepair = await workItems.read(beforeRepair.id, readAuthority);
    const dependencyArgs = { workItemId: beforeRepair.id, expectedVersion: beforeRepair.version, action: "dependencies", reason: "Repair exact saved dependencies." };
    const refusedDependency = await call("repair_work", "repair:unsubmitted-source", dependencyArgs, 409);
    assert.equal(refusedDependency.code, "PROJECT_GIT_CANDIDATE_NOT_SUBMITTED");
    assert.deepEqual(await call("repair_work", "repair:unsubmitted-source", dependencyArgs, 409), refusedDependency, "contract admission refusal is a durable known outcome");
    assert.equal(repairs.length, 2, "unadmitted sources refuse before any runtime is released");
    assert.deepEqual(await workItems.read(beforeRepair.id, readAuthority), beforeRepair);
    assert.equal(assignments.length, assignmentCountBeforeRepair);
    assert.equal(packets.length, packetCountBeforeRepair);

    const review = await call("delegate_work", "delegate:review-custody", { title: "Repair the reviewed result", objective: "Fix the submitted edge case",
      assignments: [{ ref: "review-custody", profileId: "worker-b", title: "Reviewed result", instructions: "Implement the reviewed result.",
        kind: "implementation", artifactPolicy: "workspaceChanges", paths: ["app/src/review-custody.ts"],
        acceptanceCriteria: ["The exact edge case works."], evidenceRequirements: ["Report the relevant checks."], completion: "managerReview" }] });
    const reviewId = review.taskIds[0];
    await until(() => packets.some(packet => packet.workItemId === reviewId), "reviewed Task's first packet");
    let submitted = await workItems.read(reviewId, readAuthority);
    const submissionKey = `submission:${reviewId}:${submitted.version}`;
    await workItems.submitCandidate({ workItemId: reviewId, expectedVersion: submitted.version, idempotencyKey: submissionKey, idempotencyFingerprint: submissionKey,
      submission: { id: submissionKey, summaryRef: "summary:review-done", artifactRefs: ["artifact:review-result"], checkRefs: ["check:review-build"],
        evidenceRefs: ["evidence:review-build"], risks: [] } }, { ...readAuthority, actor: submitted.assignments.findLast(item => item.active).owner });
    submitted = await workItems.read(reviewId, readAuthority);
    assert.equal(submitted.lifecycle, "VERIFYING");
    const assignmentCount = assignments.length, packetCount = packets.length;
    const findings = { workItemId: reviewId, expectedVersion: submitted.version, findings: ["Fix the reported edge case."] };
    prepareRetryHook = async state => {
      assert.deepEqual(state, submitted, "native review preflight receives the complete old VERIFYING Task");
      assert.deepEqual(await workItems.read(reviewId, readAuthority), submitted);
      throw new Error("ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
    };
    const refused = await call("request_changes", "review:uncertain-custody", findings, 409);
    assert.equal(refused.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
    assert.deepEqual(await workItems.read(reviewId, readAuthority), submitted);
    assert.equal(assignments.length, assignmentCount, "custody refusal does not assign a new execution");
    assert.equal(packets.length, packetCount, "custody refusal does not issue a new packet");
    const preparationCount = preparations.length;
    assert.deepEqual(await call("request_changes", "review:uncertain-custody", findings, 409), refused);
    assert.equal(preparations.length, preparationCount, "native replay reuses the persisted refusal");

    let concurrent;
    prepareRetryHook = async state => {
      assert.deepEqual(state, submitted);
      await workItems.update({ workItemId: reviewId, expectedVersion: submitted.version, input: { titleRef: "title:Concurrent authorized update" },
        idempotencyKey: "review:concurrent-update", idempotencyFingerprint: "review:concurrent-update" }, readAuthority);
      concurrent = await workItems.read(reviewId, readAuthority);
    };
    const raced = await call("request_changes", "review:version-race", findings, 400);
    assert.equal(raced.status, "rejected");
    assert.equal(raced.receipts.length, 1, "the rejected findings command prevents its dependent review handover");
    assert.equal(raced.receipts[0].reasonCode, "MANAGER_JIRA_ACTION_VERSION_CONFLICT");
    assert.equal(concurrent.version, submitted.version + 1);
    assert.equal(concurrent.lifecycle, "VERIFYING");
    assert.equal(concurrent.assignmentGeneration, submitted.assignmentGeneration);
    assert.deepEqual(await workItems.read(reviewId, readAuthority), concurrent, "the authorized concurrent edit is preserved without review or handover mutation");
    assert.equal(assignments.length, assignmentCount);
    assert.equal(packets.length, packetCount);

    prepareRetryHook = async state => { assert.deepEqual(state, concurrent); };
    const repaired = await call("request_changes", "review:current-version", { ...findings, expectedVersion: concurrent.version });
    assert.equal(repaired.status, "recorded");
    await until(() => packets.filter(packet => packet.workItemId === reviewId).length === 2, "review repair packet");
    const current = await workItems.read(reviewId, readAuthority);
    assert.equal(current.assignmentGeneration, concurrent.assignmentGeneration + 1);
    assert.equal(current.lifecycle, "IN_PROGRESS");
    assert.equal(assignments.length, assignmentCount + 1);
    assert.deepEqual(packets.at(-1).taskContext.executionContract, current.executionContract);
    assert.deepEqual(current.executionContract.git, concurrent.executionContract.git, "review repair retains the bound checkout and owned paths");
    const finalPreparations = preparations.length;
    assert.deepEqual(await call("request_changes", "review:current-version", { ...findings, expectedVersion: concurrent.version }), repaired);
    assert.equal(preparations.length, finalPreparations, "committed native replay does not quiesce or activate again");
    assert.equal(assignments.length, assignmentCount + 1);
    assert.equal(packets.length, packetCount + 1);

    // ADR-365: actual proxy requests lose all acknowledgements after the authenticated
    // route commits one report. Later correction uses the ledger proof, never report replay.
    const completed = await call("delegate_work", "delegate:lost-terminal", { title: "Select comparable candidates", objective: "Return the bounded selector result",
      assignments: [{ ref: "lost-terminal", profileId: "worker-b", title: "Selector result", instructions: "Return the selected result.",
        kind: "investigation", artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Selection is checked."],
        evidenceRequirements: ["Report the selector checks."], completion: "managerReview" }] });
    const completedId = completed.taskIds[0];
    await until(() => packets.some(packet => packet.workItemId === completedId), "selector packet");
    const issued = packets.find(packet => packet.workItemId === completedId), attempt = issued.assignment.attemptId;
    const binding = { tenantId: "local", projectId, taskId: completedId, attemptId: attempt, workReceiptId: `work-receipt:${attempt}` };
    const provisioned = await context.agentBridge.provision({ task: issued.taskContext, agentId: issued.assignment.agentId,
      attemptId: attempt, executorId: issued.assignment.executorId, resolved: { objective: issued.taskContext.outcomeRef,
        requirements: issued.taskContext.requirementRefs, acceptanceCriteria: issued.taskContext.acceptanceCriteriaRefs, decisionsAndSources: [] } },
    { workspaceRoot: root, runtimeBinding: binding, continuity: { attemptVersion: 1, assignmentGeneration: issued.assignment.fence,
      leaseId: "lease:terminal", leaseGeneration: issued.assignment.fence, fence: issued.assignment.fence } });
    const cwd = await realpath(root), directory = join(cwd, "terminal-runtime", "runtime-service");
    await mkdir(directory, { recursive: true });
    let proxy, relay, reconnect, deliveries = 0, backendStarts = 0;
    cleanupTerminal = async () => {
      await reconnect?.close(); await proxy?.stop(); relay?.closeAllConnections();
      if (relay) await new Promise(resolve => relay.close(resolve));
    };
    relay = createServer(async (request, response) => {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const forwarded = await fetch(new URL(request.url, context.agentBridgeEndpoint()), { method: request.method,
        headers: { authorization: request.headers.authorization, "content-type": "application/json",
          "x-orchestra-terminal-binding": request.headers["x-orchestra-terminal-binding"] }, body: Buffer.concat(chunks) });
      assert.equal(forwarded.status, 202, await forwarded.clone().text());
      await forwarded.arrayBuffer(); deliveries += 1;
      response.destroy(); // All replies are lost after the real Work Item service accepts them.
    });
    await new Promise(resolve => relay.listen(0, "127.0.0.1", resolve));
    const relayBase = `http://127.0.0.1:${relay.address().port}`, runtimeEntry = join(cwd, "terminal-host.mjs");
    await writeFile(runtimeEntry, `import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line', line => { const q=JSON.parse(line);
process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'response',id:q.id,ok:true,
result:{bridgeUrl:process.env.ORCHESTRA_AGENT_BRIDGE_URL,bridgeToken:process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN}})+'\\n'); });`);
    const configurationDigest = createHash("sha256").update(JSON.stringify({ binding, agent: "codex", cwd, workspaceAccess: "readWrite" })).digest("hex");
    const runtimeToken = "00000000-0000-4000-8000-000000000366";
    proxy = await startRuntimeService({ binding, instanceId: "00000000-0000-4000-8000-000000000365", configurationDigest, token: runtimeToken,
      descriptorPath: join(directory, "connection.json"), executable: process.execPath, runtimeEntry, cwd,
      environment: { ORCHESTRA_AGENT_BRIDGE_URL: relayBase } });
    const runtimePost = (path, body, lease) => fetch(`${proxy.baseUrl}${path}`, { method: "POST", headers: {
      authorization: `Bearer ${runtimeToken}`, "content-type": "application/json", ...(lease ? { "x-orchestra-runtime-lease": lease } : {}),
    }, body: JSON.stringify(body) });
    const attached = await runtimePost("/runtime/v1/attach", { binding, configurationDigest, controllerId: "terminal-controller",
      bridge: { baseUrl: relayBase, token: provisioned.bearerToken } });
    assert.equal(attached.status, 200); const { lease } = await attached.json();
    const discovery = await runtimePost("/runtime/v1/request", { method: "models.list", params: {} }, lease);
    const { result: route } = await discovery.json();
    // Whitespace and UTF-8 differ from JSON.stringify(parsed body); preparation also enriches the report.
    const requestBytes = Buffer.from(` { "kind":"submission", "summary":"Selector checked ✓", "idempotencyKey":"terminal:exact",
"artifactRefs":[], "checkRefs":["check:selection"], "evidenceRefs":["evidence:selection"], "selfCheckReport":{
"criteria":[{"criterionIndex":0,"passed":true,"checkRef":"check:selection","evidenceRefs":["evidence:selection"]}],
"evidence":[{"requirementIndex":0,"refs":["evidence:selection"]}]}} `);
    const identity = terminalRequestIdentity("/agent/v1/updates", "POST", requestBytes, binding);
    for (const forged of [{ ...binding, attemptId: "another-retained-attempt" }, { ...binding, taskId: "another-task" }, []]) {
      const refusedHeader = await fetch(new URL("/agent/v1/updates", context.agentBridgeEndpoint()), { method: "POST", headers: {
        authorization: `Bearer ${provisioned.bearerToken}`, "content-type": "application/json",
        "x-orchestra-terminal-binding": Buffer.from(JSON.stringify(forged)).toString("base64url"),
      }, body: requestBytes });
      assert.equal(refusedHeader.status, 400); assert.equal((await refusedHeader.json()).code, "AGENT_BRIDGE_RUNTIME_BINDING_INVALID");
    }
    assert.equal((await workItems.read(completedId, readAuthority)).submissions.length, 0, "a child header cannot select runtime custody");
    for (let delivery = 0; delivery < 3; delivery++) {
      const lost = await fetch(`${route.bridgeUrl}/agent/v1/updates`, { method: "POST", headers: {
        authorization: `Bearer ${route.bridgeToken}`, "content-type": "application/json" }, body: requestBytes });
      assert.equal(lost.status, 503);
      assert.equal((await lost.json()).error.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
    }
    assert.equal(deliveries, 3);
    const acceptedState = await workItems.read(completedId, readAuthority);
    assert.equal(acceptedState.lifecycle, "VERIFYING"); assert.equal(acceptedState.submissions.length, 1);
    assert.deepEqual(acceptedState.submissions[0].terminalRequest, { binding, requestIdentityHash: identity.requestIdentityHash, requestDigest: identity.requestDigest });
    assert.equal(acceptedState.submissions[0].submittedBy.agentAttemptId, attempt);
    const originals = await Promise.all((await readdir(directory)).filter(name => name.startsWith("operation-")).map(async name =>
      ({ name, bytes: await readFile(join(directory, name)) })));
    assert.equal(originals.length, 3);
    assert.ok(originals.every(({ bytes }) => JSON.parse(bytes).state === "dispatching"));
    assert.equal(await reportRuntimeOperationReceipts(directory), 3, "ADR-388: lost results are counted, not refused");
    assert.equal(await reportRuntimeOperationReceipts(directory, undefined, context.terminalSubmissions), 0);
    const pending = await context.terminalSubmissions(binding);
    assert.equal(pending.length, 1, "proof is reconstructed from the real durable submission, independently of proxy replies");
    await proxy.stop(); proxy = undefined;
    // This isolated host uses no native supervisor; supply the stopped receipt from
    // the deterministic custody fixture. Native refusal/rechecks are tested separately.
    await writeFile(join(directory, "connection.json"), JSON.stringify({
      ...JSON.parse(await readFile(join(directory, "connection.json"), "utf8")), stopped: true,
    }));
    prepareRetryHook = async state => {
      assert.deepEqual(state, acceptedState, "correction checks the complete old accepted Task before changing authority");
      assert.equal(await reportRuntimeOperationReceipts(directory, undefined, context.terminalSubmissions), 0);
    };
    executeHook = async command => {
      if (command.workItemId !== completedId) return;
      reconnect = await ReconnectableAcpRuntimeHostClient.connect({ executable: process.execPath, runtimeEntry, agent: "codex", stateDir: cwd,
        cwd, environment: {}, workspaceAccess: "readWrite", binding, serviceDirectory: directory, terminalSubmissions: context.terminalSubmissions,
        quiesceBeforeRestart: async value => assert.equal(value, attempt),
        spawnProcess(_program, args) {
          const bootstrap = JSON.parse(readFileSync(args[1], "utf8"));
          writeFileSync(join(directory, "connection.json"), JSON.stringify({ schemaVersion: "orchestra.acp-runtime-service.v1",
            instanceId: bootstrap.instanceId, configurationDigest: bootstrap.configurationDigest, binding, token: bootstrap.token,
            baseUrl: "http://127.0.0.1:12345" }));
          const child = new EventEmitter(); child.unref = () => {}; return child;
        }, fetchImpl: async (url, options) => {
          const body = JSON.parse(options.body);
          if (url.pathname.endsWith("/attach")) return Response.json({ lease: "corrected", status: { state: "ready", sequence: 0 } });
          if (body.method === "session.start") assert.equal(body.params.requireExisting, true);
          if (body.method === "turn.start") backendStarts += 1;
          if (body.method === "shutdown") await writeFile(join(directory, "connection.json"), JSON.stringify({
            ...JSON.parse(await readFile(join(directory, "connection.json"), "utf8")), stopped: true,
          }));
          return Response.json({ result: { status: "accepted" } });
        } });
      await reconnect.request("session.start", { sessionKey: "retained-selector", cwd, requireExisting: true });
      await reconnect.request("turn.start", { sessionKey: "retained-selector", requestId: command.assignment.attemptId, text: "Bound current correction packet" });
    };
    const correction = await call("request_changes", "review:lost-terminal-proof", { workItemId: completedId, expectedVersion: acceptedState.version,
      findings: ["Add the missing selector edge-case check."] });
    assert.equal(correction.status, "recorded");
    await until(() => { if (executionFailure) throw executionFailure; return backendStarts === 1; }, "corrected retained host prompt");
    const next = await workItems.read(completedId, readAuthority);
    assert.equal(next.assignmentGeneration, acceptedState.assignmentGeneration + 1);
    assert.equal(next.assignments.at(-1).owner.id, acceptedState.assignments.at(-1).owner.id);
    assert.deepEqual(next.submissions, acceptedState.submissions, "old report and its exact request evidence survive the correction");
    const archived = (await readdir(join(cwd, "terminal-runtime"))).find(name => name.startsWith("runtime-service-archive-"));
    assert.ok(archived);
    for (const { name, bytes } of originals) assert.deepEqual(await readFile(join(cwd, "terminal-runtime", archived, name)), bytes);
    // The renewed execution has a new authenticated attempt while its provider history
    // and operation journals keep the old descriptor. Both coordinates remain exact.
    const renewed = packets.filter(packet => packet.workItemId === completedId).at(-1);
    assert.notEqual(renewed.assignment.attemptId, binding.attemptId);
    const renewedSession = await context.agentBridge.provision({ task: renewed.taskContext, agentId: renewed.assignment.agentId,
      attemptId: renewed.assignment.attemptId, executorId: renewed.assignment.executorId, resolved: { objective: renewed.taskContext.outcomeRef,
        requirements: renewed.taskContext.requirementRefs, acceptanceCriteria: renewed.taskContext.acceptanceCriteriaRefs, decisionsAndSources: [] } },
    { workspaceRoot: root, runtimeBinding: binding, continuity: { attemptVersion: 1, assignmentGeneration: renewed.assignment.fence,
      leaseId: "lease:renewed-terminal", leaseGeneration: renewed.assignment.fence, fence: renewed.assignment.fence } });
    const renewedBody = Buffer.from(JSON.stringify({ ...JSON.parse(requestBytes), idempotencyKey: "terminal:renewed", summary: "The correction passed.",
      selfCheckReport: { criteria: renewed.taskContext.executionContract.acceptanceCriteria.map((_value, criterionIndex) =>
        ({ criterionIndex, passed: true, checkRef: "check:selection", evidenceRefs: ["evidence:selection"] })),
        evidence: [{ requirementIndex: 0, refs: ["evidence:selection"] }] } }));
    const renewedResponse = await fetch(new URL("/agent/v1/updates", context.agentBridgeEndpoint()), { method: "POST", headers: {
      authorization: `Bearer ${renewedSession.bearerToken}`, "content-type": "application/json",
      "x-orchestra-terminal-binding": Buffer.from(JSON.stringify(binding)).toString("base64url"),
    }, body: renewedBody });
    assert.equal(renewedResponse.status, 202, await renewedResponse.clone().text());
    const renewedState = await workItems.read(completedId, readAuthority), renewedReport = renewedState.submissions.at(-1);
    assert.equal(renewedState.lifecycle, "VERIFYING"); assert.equal(renewedState.submissions.length, 2);
    assert.equal(renewedReport.submittedBy.agentAttemptId, renewed.assignment.attemptId);
    assert.deepEqual(renewedReport.terminalRequest.binding, binding);
    assert.equal(renewedReport.terminalRequest.requestDigest, createHash("sha256").update(renewedBody).digest("hex"));
    assert.deepEqual(renewedState.submissions[0], acceptedState.submissions[0]);
    const count = preparations.length;
    assert.deepEqual(await call("request_changes", "review:lost-terminal-proof", { workItemId: completedId, expectedVersion: acceptedState.version,
      findings: ["Add the missing selector edge-case check."] }), correction);
    assert.equal(preparations.length, count); assert.equal(backendStarts, 1, "exact command replay starts no second prompt or submission");
  });
  }
}

/** Remaining ordinary native manager flows share the canonical owning module. */
async function verifyRemainingManagerFlows() {
  for (const mode of ["dispatch", "retry", "restart", "exhausted"]) {
  await assertContractCase(`ADR-202/PM-124/125: real loopback MCP ${mode} and owner completion avoid administrative Manager turns`, { timeout: 30000 }, async t => {
    const retryStart = mode !== "dispatch";
    const root = await mkdtemp(join(tmpdir(), "orchestra-manager-mcp-"));
    let runtime, context;
    const configurationReady = Promise.withResolvers();
    let activationReady = Promise.withResolvers();
    const diagnostics = new FakeOperationalDiagnostics();
    const record = diagnostics.record.bind(diagnostics);
    diagnostics.record = async event => {
      const receipt = await record(event);
      if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED" && event.projectId === "native-flow") activationReady.resolve();
      return receipt;
    };
    const turns = [], executed = [], failures = [];
    const assignments = [], waits = [];
    const checkoutReads = [];
    let testTime = "2026-09-15T12:00:00.000Z";
    let resumed = false, resolveSuspended;
    const backoffSaved = new Promise(resolve => { resolveSuspended = resolve; });
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    t.after(async () => { await runtime?.close(); await rm(root, { recursive: true, force: true }); });
    const options = { dataRoot: root, diagnostics,
      managedTaskActivationTiming: { now: () => testTime, waitUntil: async deadline => {
        waits.push(deadline); testTime = deadline;
        if (mode === "retry") {
          const response = await fetch(`http://127.0.0.1:${runtime.port}/client/cockpit?projectId=native-flow`, {
            headers: { "x-orchestra-session": runtime.sessionToken } });
          assert.equal(response.status, 200, await response.clone().text());
          const { projection } = await response.json();
          const worker = projection.agentActivity.agents.find(entry => entry.agent.id === "worker-a");
          assert.equal(worker.status, "recovering", "automatic admission backoff must not look like a failed or idle subagent");
          assert.equal(worker.reasonCode, undefined);
          assert.equal(worker.tasks[0].retry, undefined, "a pending automatic retry cannot offer a competing human retry");
        }
        if (mode === "restart" && !resumed) { resolveSuspended(); return false; }
        return true;
      } },
      workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: {
          // Verifies MCP configuration authority during project activation.
          async prepare(projectId) {
            const project = await input.loadProject(projectId);
            const bridge = input.managerContextBridge;
            const session = bridge.provision({ projectId, projectRevision: project.revision,
              agentId: project.team.manager.id, workspaceRoot: root, runtimeKind: "codex-cli" });
            try {
              const response = await fetch(new URL("/agent/v1/mcp/configuration", input.agentBridgeEndpoint()), {
                headers: { authorization: `Bearer ${session.bearerToken}` },
              });
              assert.equal(response.status, 200, `MCP configuration must be readable before project activation finishes: ${await response.clone().text()}`);
              // Preparation advertises enabled connections only. This project has never opted into video or 3D creation.
              const configuration = await response.json();
              assert.equal(configuration.connections.some(({ id }) => id === "bundled:video-creation"), false);
              assert.equal(configuration.connections.some(({ id }) => id === "bundled:3d-creation"), false);
              assert.deepEqual(configuration, {
                version: 0,
                connections: bundledMcpSettings().filter(server => server.enabled).map((server) => ({
                  id: server.id,
                  name: `mcp_${server.id.replaceAll(/[^A-Za-z0-9_]/gu, "_")}`,
                  path: `/agent/v1/mcp/${encodeURIComponent(server.id)}`,
                  displayName: server.name,
                })),
              });
              assert.equal(bridge.authenticate(session.bearerToken), null, "preparation grants no Manager turn authority");
              await assert.rejects(bridge.authority(session.subjectId), /MANAGER_CONTEXT_AUTHORITY_CHANGED/);
              for (const change of [{ projectRevision: project.revision + 1 }, { agentId: "other-manager" }]) {
                const stale = bridge.provision({ projectId, projectRevision: project.revision,
                  agentId: project.team.manager.id, workspaceRoot: root, ...change });
                try {
                  const denied = await fetch(new URL("/agent/v1/mcp/configuration", input.agentBridgeEndpoint()), {
                    headers: { authorization: `Bearer ${stale.bearerToken}` },
                  });
                  assert.equal(denied.status, 403);
                  assert.equal((await denied.json()).code, "MCP_AUTHORITY_REQUIRED");
                } finally { bridge.revoke(stale.subjectId); }
              }
              configurationReady.resolve();
            } catch (error) {
              configurationReady.reject(error);
              throw error;
            } finally { bridge.revoke(session.subjectId); }
          },
          decide: async turn => { turns.push(turn); if (mode === "exhausted") resolveDone(); return { kind: "conversation", reply: "No administrative review was requested." }; },
        },
        async taskCheckoutObservation({ projectId, workItem }) {
          checkoutReads.push([projectId, workItem.id]);
          return { workspace: { git: "dirty" }, uncommittedChanges: true };
        },
        assign: async command => {
          assignments.push(command.targetAgentId);
          if (mode === "exhausted") throw new Error("ACP_RUNTIME_PROVIDER_UNAVAILABLE");
          if (retryStart && assignments.length <= 2) throw new Error(assignments.length === 1 ? "PROJECT_GIT_OPERATION_BUSY" : "ACP_RUNTIME_PROVIDER_UNAVAILABLE");
          return { agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
            attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 };
        },
        execute: async command => {
          const { taskContext: task, assignment } = command;
          try {
            assert.equal(task.executionContract.designSkill, subagentProfileId(assignment.agentId) === "worker-a" ? "interface-design" : undefined,
              "only the UI builder receives the design skill from its Manager assignment");
            const session = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
              executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
                acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
            const headers = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };
            if (mode === "dispatch" && task.executionContract.designSkill === undefined) {
              const guideUrl = new URL("/agent/v1/designs/skill", input.agentBridgeEndpoint());
              const catalog = await fetch(guideUrl, { method: "POST", headers, body: "{}" });
              assert.equal(catalog.status, 200);
              const { skills } = await catalog.json();
              assert.ok(skills.some(({ id }) => id === "impeccable"));
              const selected = await fetch(guideUrl, { method: "POST", headers, body: JSON.stringify({ skill: "impeccable" }) });
              assert.equal(selected.status, 200);
              const guide = await selected.json();
              assert.equal(guide.id, "impeccable");
              assert.match(guide.instructions, /primary flow/u);
            }
            const unauthorized = await fetch(new URL("/agent/v1/manager/get_project_context", input.agentBridgeEndpoint()), {
              method: "POST", headers, body: JSON.stringify({ requestId: "consultant", arguments: {} }) });
            assert.equal(unauthorized.status, 403);
            for (const [name, args] of [["list_work", {}], ["read_project_context", { section: "team" }],
              ["get_work", { workItemId: task.workItemId, section: "checkout" }]]) {
              const denied = await fetch(new URL(`/agent/v1/manager/${name}`, input.agentBridgeEndpoint()), {
                method: "POST", headers, body: JSON.stringify({ requestId: "consultant-read", arguments: args }) });
              assert.equal(denied.status, 403);
            }
            const submitted = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST", headers,
              body: JSON.stringify({ kind: "submission", summary: "Requested checks passed.", idempotencyKey: `submit:${task.workItemId}`,
                artifactRefs: [], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"],
                selfCheckReport: {
                  criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:browser", evidenceRefs: ["evidence:step-5"] }],
                  evidence: [{ requirementIndex: 0, refs: ["evidence:responsive", "check:browser"] }],
                } }) });
            assert.equal(submitted.status, 202, await submitted.clone().text());
            await input.agentBridge.revoke(assignment.attemptId);
            executed.push(command.workItemId);
          } catch (error) { failures.push(error); }
          if (executed.length === 2 || failures.length) resolveDone();
          return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
            actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
            contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
        },
      };
    } };
    runtime = await startSidecar(options);
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
    const created = await fetch(`http://127.0.0.1:${runtime.port}/projects`, { method: "POST", headers,
      body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-mcp", project: { id: "native-flow", name: "Native flow",
        organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker-a"), agent("worker-b")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const unstarted = await context.loadProject("native-flow");
    const unstartedSession = context.managerContextBridge.provision({ projectId: unstarted.id, projectRevision: unstarted.revision,
      agentId: "lead", workspaceRoot: root });
    const unstartedRead = await fetch(new URL("/agent/v1/mcp/configuration", context.agentBridgeEndpoint()), {
      headers: { authorization: `Bearer ${unstartedSession.bearerToken}` },
    });
    assert.equal(unstartedRead.status, 403, "provisioning a token cannot request project activation");
    assert.equal((await unstartedRead.json()).code, "MCP_AUTHORITY_REQUIRED");
    context.managerContextBridge.revoke(unstartedSession.subjectId);
    const activated = await fetch(`http://127.0.0.1:${runtime.port}/projects/native-flow/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    await configurationReady.promise;
    await activationReady.promise;
    const project = await context.loadProject("native-flow");
    let bridge = context.managerContextBridge;
    assert.equal(bridge.supportsCommands, true);
    let session = bridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
    const turn = { sourceMessageId: "message:mcp", attemptId: "manager:mcp", contextReceiptId: "receipt:mcp", contextReceiptHash: "a".repeat(64), inputAttachments: [] };
    await bridge.activate(session.subjectId, turn);
    const call = (name, requestId, args, auth = { authorization: `Bearer ${session.bearerToken}` }) => fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) });
    assert.equal((await call("get_project_context", "human", {}, headers)).status, 403);
    const overview = await (await call("get_project_context", "overview", {})).json();
    assert.equal(overview.work.total, 0);
    assert.equal(overview.team.agentId, "lead");
    const team = await (await call("read_project_context", "team", { section: "team" })).json();
    assert.equal(team.data.manager.id, "lead");
    // ADR-356: subagents do the work, so a file-changing result waits for the Agent's review. Findings-only results
    // still settle on their owner's submission, which this routine-completion journey relies on.
    const assignment = (ref, agentId, extra = {}) => ({ ref, profileId: agentId, title: ref, instructions: `Complete ${ref}`, kind: "implementation",
      artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"], ...extra });
    const args = { title: "Counter", objective: "Implement the counter", assignments: [
      assignment("build", "worker-a", { instructions: "Build the counter screen and check its main interaction.", designSkill: "interface-design" }),
      assignment("publish", "worker-b", { dependsOn: ["build"] }),
    ] };
    const bad = await call("delegate_work", "invalid", { ...args, assignments: [assignment("bad", "missing-agent")] });
    assert.equal(bad.status, 400, await bad.clone().text());
    if (mode === "exhausted") {
      // ADR-374: with no retries, takeovers or restarts allowed, a Task whose start keeps failing has used every recovery step.
      const limited = await fetch(`http://127.0.0.1:${runtime.port}/settings/limits`, { method: "PUT", headers: { ...headers, "idempotency-key": "no-recovery" },
        body: JSON.stringify({ expectedVersion: 0, idempotencyKey: "no-recovery", values: { taskRetries: 0, taskTakeovers: 0, taskRestarts: 0 } }) });
      assert.equal(limited.status, 200, await limited.clone().text());
    }
    const delegated = await call("delegate_work", "delegate", args);
    assert.equal(delegated.status, 200, await delegated.clone().text());
    const receipt = await delegated.json();
    if (mode === "restart") {
      await backoffSaved;
      await runtime.close();
      resumed = true;
      activationReady = Promise.withResolvers();
      runtime = await startSidecar(options);
      const activationReply = await fetch(`http://127.0.0.1:${runtime.port}/projects/native-flow/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(activationReply.status, 200, await activationReply.clone().text());
      await activationReady.promise;
      bridge = context.managerContextBridge;
      session = bridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
      await bridge.activate(session.subjectId, turn);
    }
    await done;
    if (mode === "exhausted") {
      assert.deepEqual(assignments.map(subagentProfileId), ["worker-a", "worker-a", "worker-a"]);
      assert.equal(executed.length, 0);
      const failed = await call("get_work", "failure-state", { workItemId: receipt.taskIds[0] });
      const { acceptedAt, finishedAt, ...observation } = (await failed.json()).execution;
      assert.ok(Number.isFinite(Date.parse(acceptedAt)));
      assert.ok(Date.parse(finishedAt) >= Date.parse(acceptedAt));
      assert.deepEqual(observation, { attempt: 3, maximumAttempts: 3, executionStarted: false,
        status: "failed", reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
        failure: { version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", stage: "admission", effect: "notStarted", recovery: "retryTask",
          identity: { taskId: receipt.taskIds[0] }, budget: { owner: "activation", attemptsUsed: 3, maximumAttempts: 3 } },
        executionMeaning: "Executor invoked; provider activity and workspace facts are reported separately." });
      // ADR-374: the cockpit flags the failed Task for the human; the waiting one is not flagged.
      const recoveryOf = new Map((await (await fetch(`http://127.0.0.1:${runtime.port}/client/cockpit?projectId=native-flow`, { headers })).json())
        .projection.workHierarchy.items.map(({ id, recovery }) => [id, recovery]));
      assert.deepEqual(receipt.taskIds.map(id => recoveryOf.get(id)), ["needsYou", undefined]);
      await runtime.close();
      runtime = await startSidecar(options);
      const activatedAgain = await fetch(`http://127.0.0.1:${runtime.port}/projects/native-flow/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(activatedAgain.status, 200);
      await runtime.close(); runtime = undefined;
      assert.equal(assignments.length, 3, "Restart does not reset an exhausted budget");
      assert.equal(turns.length, 1, "Only the unresolved failure needs a Manager decision");
      return;
    }
    assert.deepEqual(failures, []);
    assert.equal(executed.length, 2);
    assert.deepEqual(assignments.map(subagentProfileId), retryStart ? ["worker-a", "worker-a", "worker-a", "worker-b"] : ["worker-a", "worker-b"]);
    assert.equal(new Set(waits).size, retryStart ? 2 : 0, "Restart retains the original deadlines rather than resetting backoff");
    // ADR-267: delegation creates flat Tasks only; no Iteration or Feature is filed.
    assert.equal(receipt.iterationId, undefined);
    assert.equal(receipt.featureIds, undefined);
    // ADR-268: the receipt names its request, and list_work filters by it.
    assert.match(receipt.requestId, /^manager-hierarchy-command:/u);
    const byRequest = await (await call("list_work", "by-request", { scope: "all", requestId: receipt.requestId })).json();
    assert.deepEqual(byRequest.items.map(({ id }) => id).sort(), [...receipt.taskIds].sort());
    assert.ok(byRequest.items.every((item) => item.requestId === receipt.requestId));
    const otherRequest = await (await call("list_work", "other-request", { scope: "all", requestId: "manager-hierarchy-command:none" })).json();
    assert.equal(otherRequest.total, 0);
    const cockpit = await fetch(`http://127.0.0.1:${runtime.port}/client/cockpit?projectId=native-flow`, { headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(cockpit.status, 200);
    const cockpitTasks = (await cockpit.json()).projection.workHierarchy.items.filter(({ id }) => receipt.taskIds.includes(id));
    assert.equal(cockpitTasks.length, receipt.taskIds.length);
    assert.ok(cockpitTasks.every(({ request }) => request?.requestId === receipt.requestId && request.title.length > 0),
      "the cockpit groups the delegated Tasks under their request");
    for (const id of receipt.taskIds) {
      const current = (await (await call("get_work", `read:${id}`, { workItemId: id })).json()).work;
      assert.equal(current.state, "CLOSED");
      assert.equal(current.parentId, undefined);
    }
    const repeated = await call("delegate_work", "delegate", args);
    assert.deepEqual(await repeated.json(), receipt);
    if (mode === "dispatch") {
      const work = await (await call("list_work", "closed", { scope: "closed", limit: 1 })).json();
      assert.equal(work.total, receipt.taskIds.length);
      assert.equal(work.items.length, 1);
      const next = await (await call("list_work", "next", { scope: "closed", limit: 1, cursor: work.nextCursor })).json();
      assert.notEqual(next.items[0].id, work.items[0].id);
      const contract = await (await call("get_work", "contract", { workItemId: receipt.taskIds[0], section: "contract" })).json();
      assert.equal(contract.data.artifactPolicy, "evidenceOnly");
      assert.deepEqual(checkoutReads, [], "routine status and contract reads must leave Git idle");
      const checkout = await call("get_work", "checkout", { workItemId: receipt.taskIds[0], section: "checkout" });
      assert.equal(checkout.status, 200);
      assert.equal((await checkout.json()).data.uncommittedChanges, true);
      assert.deepEqual(checkoutReads, [["native-flow", receipt.taskIds[0]]]);
      const saved = await (await call("read_project_context", "receipt", { section: "receipts", recordId: "delegate" })).json();
      assert.equal(saved.data.requestId, "delegate");
      assert.equal(saved.data.status, "committed");
      assert.equal(saved.data.journalStatus, "completed", "durable journal status is distinct from the command result");
      // ADR-375: a closed Task travels as a summary and its thread empty; both load when the human opens
      // them.
      const base = `http://127.0.0.1:${runtime.port}`;
      const lazy = (await (await fetch(`${base}/client/cockpit?projectId=native-flow`, { headers })).json()).projection;
      const closed = lazy.workHierarchy.items.find(({ id }) => id === receipt.taskIds[0]);
      assert.deepEqual([closed.detail, closed.state, closed.description, closed.executionContract, closed.submissions, closed.latestResolution],
        ["summary", "CLOSED", "", null, [], null]);
      for (const history of ["", "workHistory", "agentHistory", "workHistory,agentHistory"]) {
        const response = await fetch(`${base}/client/cockpit?projectId=native-flow&views=&history=${history}`, { headers });
        assert.equal(response.status, 200);
        const { projection } = await response.json();
        assert.deepEqual(projection.loadedViews, history.length === 0 ? [] : history.split(",").sort());
        assert.equal(projection.workHierarchy.closedTaskCount, work.total);
        assert.deepEqual(projection.workHierarchy.items.find(({ id }) => id === closed.id),
          history.includes("workHistory") ? closed : undefined);
        assert.deepEqual(projection.teamConversations?.map(thread => thread.conversationId), lazy.teamConversations?.map(thread => thread.conversationId));
      }
      const detailed = await fetch(`${base}/projects/native-flow/tasks/${receipt.taskIds[0]}`, { headers });
      assert.equal(detailed.status, 200, await detailed.clone().text());
      const { item } = await detailed.json();
      assert.deepEqual([item.detail, item.title, item.executionContract.artifactPolicy, item.submissions.at(-1).summary, item.latestResolution?.code],
        [undefined, closed.title, "evidenceOnly", "Requested checks passed.", "COMPLETED"]);
      for (const [path, auth, status] of [[`/projects/native-flow/tasks/missing-task`, headers, 404], [`/projects/other/tasks/${receipt.taskIds[0]}`, headers, 404],
        [`/projects/native-flow/tasks/${receipt.taskIds[0]}`, {}, 401]]) {
        assert.equal((await fetch(`${base}${path}`, { headers: auth })).status, status, path);
      }
      // A thread that arrives empty reads its newest page without a cursor.
      const page = await (await fetch(`${base}/client/cockpit/history?projectId=native-flow&channelId=${encodeURIComponent(lazy.selectedChannelId)}&limit=200`,
        { headers })).json();
      assert.deepEqual(page.messages.map(({ eventId }) => eventId), lazy.committed.filter(({ kind }) => kind === "message").map(({ eventId }) => eventId));
    }
    bridge.deactivate(session.subjectId, turn.attemptId);
    assert.equal((await call("get_project_context", "stale", {})).status, 401);
    assert.equal((await call("list_work", "stale", {})).status, 401);
    assert.equal((await call("read_project_context", "stale", { section: "team" })).status, 401);
    // ADR-279/292: the request's end wakes the Agent once to report it.
    await until(() => turns.some(({ trigger }) => trigger === "requestSettled"), "the request's join turn");
    await runtime.close(); runtime = undefined;
    // ADR-271: routine completion needs no Manager acceptance. ADR-326: the Agent hears that the build finished while the
    // publish Task still worked (unless the request had already ended when that check-in ran), then once that the request ended.
    const triggers = turns.map(({ trigger }) => trigger);
    assert.ok(triggers.every(trigger => trigger === "taskSettled" || trigger === "requestSettled"),
      `Routine completion must not queue a Manager acceptance turn: ${JSON.stringify(turns.map(turn => ({ trigger: turn.trigger, source: turn.sourceMessageId, conversation: turn.conversation?.slice(0, 2) })))}`);
    assert.equal(triggers.filter(trigger => trigger === "requestSettled").length, 1);
    assert.ok(triggers.filter(trigger => trigger === "taskSettled").length <= 1);
    assert.ok(turns.every(turn => turn.answersHuman === undefined), "ADR-377: a check-in or join never says the human is waiting");
    assert.equal(executed.length, 2);
  });
  }
}
