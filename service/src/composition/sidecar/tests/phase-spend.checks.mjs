// ADR-352/PM-107/UI-157: measured usage reaches the Usage dashboard's phase and profile views and a phase review's spend line and forecast.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCockpitProjection } from "@orchestra/schemas/wire";
import { parseUsageDashboard } from "@orchestra/schemas/wire/usage";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { FakeOperationalDiagnostics, FakeProjectPlanFactory } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify the composed path from the Agent's measured turns to the dashboard and the phase review. */
export async function verifyContract() {
  /** Exercise the real submission and projection routes with only the model and project work replaced. */
  async function phaseFixture(t, recordedTurns, onOpeningTurn) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-phase-spend-"));
    let context;
    let available = true, publishReadiness;
    const snapshot = () => [{ runtimeKind: "codex-cli", displayName: "Codex", version: "fixture",
      state: available ? "available" : "unavailable", reason: available ? "authenticated" : "backendUnavailable" }];
    const setAvailable = value => { available = value; publishReadiness(snapshot()); };
    const readiness = { snapshot, refresh: async () => snapshot(),
      subscribe(listener) { publishReadiness = listener; return () => { publishReadiness = undefined; }; } };
    const runtime = await startSidecar({ dataRoot: root, diagnostics: new FakeOperationalDiagnostics(),
      ...(recordedTurns ? { codingAgentReadiness: readiness } : {}), workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {},
          ...(recordedTurns ? { observeReadiness: () => ({ state: available ? "ready" : "starting", observedAt: "2026-10-20T12:00:00.000Z" }) } : {}),
          decide: async ({ sourceMessageId, trigger }) => {
            recordedTurns?.push({ sourceMessageId, trigger });
            if (onOpeningTurn && recordedTurns.length === 1) {
              await activate(sourceMessageId);
              await onOpeningTurn(tool);
            }
            return { kind: "conversation", reply: "Planned." };
          } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
          executorId: "fixture", fence: 1 }),
        execute: async ({ assignment }) => ({ ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture." }),
      };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id === "lead" ? "Lead" : "Builder", role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-spend",
      project: { id: "spend", name: "Spend", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("builder")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal((await fetch(`${base}/projects/spend/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } })).status, 200);
    const project = await context.loadProject("spend");
    const session = context.managerContextBridge.provision({ projectId: "spend", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    const activate = sourceMessageId => context.managerContextBridge.activate(session.subjectId, { sourceMessageId, attemptId: "manager:plan",
      contextReceiptId: "receipt:plan", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    if (!onOpeningTurn) await activate("message:plan");
    const tool = async (name, args) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: `request:${name}:${JSON.stringify(args).length}`, arguments: args }) });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const load = async () => {
      const response = await fetch(`${base}/client/cockpit?projectId=spend`, { headers });
      assert.equal(response.status, 200);
      return parseCockpitProjection((await response.json()).projection);
    };
    const plan = async () => (await load()).workHierarchy.plan;
    let turn = 0;
    /** One of the Agent's measured model requests, as its runtime reports it. */
    const agentTurn = (totalTokens, costUsd) => context.captureUsage({ provider: "codex", model: "gpt-6", turnId: `turn-${++turn}`,
      binding: { tenantId: "local", projectId: "spend", taskId: "manager:lead", attemptId: "manager:plan", workReceiptId: "receipt:plan" },
      raw: { inputTokens: totalTokens - 100, outputTokens: 100, cacheReadTokens: 0, costUsd, costProvenance: "providerReported" } });

    return { tool, load, plan, agentTurn, headers, base, setAvailable };
  }

  await assertContractCase("PM-125: the submitting project turn receives the automatic decision directly", { timeout: 30000 }, async t => {
    const wakes = [];
    const plans = new FakeProjectPlanFactory();
    const result = Promise.withResolvers();
    const { load, headers, base } = await phaseFixture(t, wakes, async tool => {
      try {
        const draft = await tool("plan_edit", { expectedVersion: 0, ops: plans.gamePlanOps() });
        result.resolve(await tool("submit_stage", { expectedVersion: draft.plan.version, ...plans.stageSubmission() }));
      } catch (error) { result.reject(error); }
    });
    const state = await load();
    const response = await fetch(`${base}/phase3/channels/${state.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId: "spend", expectedVersion: state.selectedChannelVersion, content: "Build a private game.",
        journeyMode: "oneShot", journeyKind: "game", idempotencyKey: "inline-plan" }) });
    assert.equal(response.status, 202, await response.text());
    assert.equal((await result.promise).plan.activeStageId, "mechanics");
    for (let i = 0; wakes.length < 2 && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(wakes.length, 2, JSON.stringify(wakes));
    assert.match(wakes[1].sourceMessageId, /^one-shot-idle:/u, "only the idle fallback should follow the opening turn");
  });

  // A submitted command without its matching live turn still needs the normal decision wake.
  for (const hold of ["none", "pause", "unavailable"]) await assertContractCase(
    "PM-125: a quiet One shot phase gets one project wake and no invented work, hold " + hold, { timeout: 30000 }, async t => {
    const wakes = [];
    const { tool, load, plan, headers, base, setAvailable } = await phaseFixture(t, wakes);
    const state = await load();
    const response = await fetch(`${base}/phase3/channels/${state.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId: "spend", expectedVersion: state.selectedChannelVersion, content: "Build a private game.",
        journeyMode: "oneShot", idempotencyKey: "quiet-plan" }) });
    assert.equal(response.status, 202, await response.text());
    const plans = new FakeProjectPlanFactory();
    await tool("plan_edit", { expectedVersion: 0, ops: plans.gamePlanOps() });
    const accepted = await tool("submit_stage", { expectedVersion: (await plan()).version, ...plans.stageSubmission() });
    assert.equal(accepted.plan.activeStageId, "mechanics");
    const idle = () => wakes.filter(wake => wake.sourceMessageId.startsWith("one-shot-idle:"));
    if (hold !== "none") {
      // Let the initial message and the Phase 0 decision run. Resuming a pending
      // message would mask the absence of an idle check after a hold.
      for (let i = 0; wakes.length < 2 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(wakes.length, 2, JSON.stringify(wakes));
      const control = async (action, expectedVersion) => {
        const response = await fetch(base + "/projects/spend/agents/lead/execution-control", { method: "POST", headers,
          body: JSON.stringify({ action, expectedVersion, idempotencyKey: action + "-quiet" }) });
        assert.equal(response.status, 202, await response.text());
      };
      if (hold === "pause") await control("pause", 0);
      else setAvailable(false);
      await new Promise(resolve => setTimeout(resolve, 2500));
      assert.equal(idle().length, 0, "a hold blocks the scheduled check");
      if (hold === "pause") await control("resume", 1);
      else setAvailable(true);
    }
    for (let i = 0; !idle().length && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(idle().length, 1, JSON.stringify(wakes));
    assert.equal(idle()[0].trigger, "reconciliation");
    await new Promise(resolve => setTimeout(resolve, 2500));
    assert.equal(idle().length, 1, "a reply without progress cannot perpetually restart the Manager");
    assert.equal((await plan()).version, accepted.plan.version);
  });

  await assertContractCase("PM-104/UI-157: the saved mode controls submission and an existing review continues on a switch to One shot", { timeout: 30000 }, async t => {
    const { tool, load, plan, headers, base } = await phaseFixture(t);
    const plans = new FakeProjectPlanFactory();
    const post = async (content, journeyMode) => {
      const state = await load();
      const response = await fetch(`${base}/phase3/channels/${state.selectedChannelId}/messages`, { method: "POST", headers,
        body: JSON.stringify({ projectId: "spend", expectedVersion: state.selectedChannelVersion, content, journeyMode,
          idempotencyKey: "mode-" + state.selectedChannelVersion }) });
      assert.equal(response.status, 202, await response.text());
    };
    await post("Build a private game. Wait for my approval at the end of App features.", "oneShot");
    const ops = plans.gamePlanOps().filter(op => op.owner !== "you")
      .map(op => op.id === "features" ? { ...op, gate: "human", approvalBasis: "userRequestedStop" } : op);
    await tool("plan_edit", { expectedVersion: 0, ops });
    const submit = async stageId => {
      const before = await plan();
      const criteria = before.phases.find(phase => phase.id === stageId).doneWhen.map(criterion => ({ criterion, met: true, note: "" }));
      return tool("submit_stage", { expectedVersion: before.version, ...plans.stageSubmission({ stageId, criteria }) });
    };
    const planning = await submit("phase-0");
    assert.equal(planning.action, "stageApproved", JSON.stringify(planning).slice(0, 450));
    assert.equal(planning.plan.activeStageId, "mechanics");
    assert.equal((await plan()).review, undefined);
    await post("Wait for my review.", "guided");
    await submit("mechanics");
    const waiting = await load();
    assert.equal(waiting.workHierarchy.plan.review.stageId, "mechanics");
    assert.equal(waiting.humanWaitDefaults?.some(entry => entry.kind === "review") ?? false, false);
    await post("Continue and keep the pond calm.", "oneShot");
    // The human message does not wait for the background decision.
    let next = await plan();
    for (let i = 0; next.review && i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      next = await plan();
    }
    assert.equal(next.review, undefined);
    assert.equal(next.phases.find(stage => stage.id === "features").status, "active");
    await submit("features");
    const required = await load();
    assert.equal(required.workHierarchy.plan.review.stageId, "features");
    assert.equal(required.humanWaitDefaults?.some(entry => entry.kind === "review") ?? false, false);
  });

  await assertContractCase("ADR-352/PM-107/UI-157: the Agent's measured turns reach the phase and profile views and the phase review's spend and forecast", { timeout: 30000 }, async t => {
    const { tool, plan, agentTurn, headers, base } = await phaseFixture(t);
    // Phase 0: the Agent drafts a plan whose next phases plan tasks, measures one turn and submits it; the human approves.
    const plans = new FakeProjectPlanFactory();
    await tool("plan_edit", { expectedVersion: 0, ops: plans.gamePlanOps([
      { op: "addTask", stageId: "features", id: "inventory", title: "Inventory screen", owner: "team" },
      { op: "addTask", stageId: "features", id: "saves", title: "Save slots", owner: "agent" },
      { op: "addTask", stageId: "features", id: "playtest", title: "Play the slice", owner: "you" },
    ]) });
    agentTurn(500, "0.050000");
    await tool("submit_stage", { expectedVersion: (await plan()).version, ...plans.stageSubmission() });
    const planning = await plan();
    assert.deepEqual(planning.review.spend.next, { stageId: "mechanics", plannedTasks: 1, status: "noHistory" },
      "approving Phase 0 has no forecast yet: planning says little about building");
    const approved = await fetch(`${base}/projects/spend/plan/stages/phase-0/decision`, { method: "POST", headers,
      body: JSON.stringify({ expectedVersion: planning.version, approvalId: planning.review.approvalId, decision: "approve", idempotencyKey: "approve-0" }) });
    assert.equal(approved.status, 202, await approved.clone().text());

    // Play mechanics: two measured turns, then its review shows what it spent and forecasts App features.
    agentTurn(1_000, "0.100000");
    agentTurn(2_000, "0.200000");
    await tool("submit_stage", { expectedVersion: (await plan()).version, ...plans.stageSubmission({ stageId: "mechanics",
      summary: "The prototypes are ready to play.", criteria: [{ criterion: "You have played the prototypes and chosen one", met: true, note: "" }] }) });
    const review = (await plan()).review;
    assert.equal(review.stageId, "mechanics");
    assert.deepEqual(review.spend.phase, { requestCount: 2, totalTokens: 3_000, costUsd: "0.300000", costProvenance: "providerReported", taskCount: 0 });
    assert.deepEqual(review.spend.next, { stageId: "features", plannedTasks: 2, status: "forecast", confidence: "low",
      tokens: { expected: 6_000 }, costUsd: { expected: "0.600000" }, perTask: { tokens: 3_000, costUsd: "0.300000" }, costProvenance: "providerReported",
      basis: { stageIds: ["mechanics"], plannedTasks: 1, totalTokens: 3_000, costUsd: "0.300000" } },
      "the human's own tasks are left out of both the basis and the forecast");

    // The Usage dashboard splits the same spend by phase and by profile.
    const response = await fetch(`${base}/projects/spend/usage-dashboard?range=all`, { headers });
    assert.equal(response.status, 200);
    const dashboard = parseUsageDashboard(await response.json());
    assert.deepEqual(dashboard.phases.map(({ kind, stageId, number, title, status, requestCount, totalTokens, agentRequestCount }) =>
      [kind, stageId, number, title, status, requestCount, totalTokens, agentRequestCount]),
    [["phase", "phase-0", 0, "Planning", "done", 1, 500, 1], ["phase", "mechanics", 1, "Play mechanics", "inReview", 2, 3_000, 2]]);
    assert.deepEqual(dashboard.profiles.map(({ kind, requestCount, totalTokens, models }) => [kind, requestCount, totalTokens, models]),
      [["agent", 3, 3_500, ["gpt-6"]]], "a profile whose subagents spent nothing is left out");
    assert.equal((await fetch(`${base}/projects/spend/usage-dashboard?range=all`)).status, 401);
  });
}
