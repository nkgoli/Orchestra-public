// Verifies the active-agent work projection derived from composed runtime state.
import assert from "node:assert/strict";
import {
  activeAgentWorkProjection,
  agentActivityProjection,
} from "../../../../dist/composition/sidecar/project-registry-projection.js";
import { projectTaskOwnerReports } from "../../../../dist/composition/sidecar/project-room.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  const team = {
    manager: {
      id: "agent-manager",
      name: "M1",
      role: "Project Manager",
      color: "#f49a91",
    },
    consultants: [
      {
        id: "agent-c1",
        name: "C1",
        role: "Developer",
        color: "#f1b45f",
      },
      {
        id: "agent-c2",
        name: "C2",
        role: "Quality Engineer",
        color: "#69d4a0",
      },
    ],
  };

  // Builds one Jira work-item projection with stable defaults for status tests.
  function item(overrides) {
    return {
      id: "work-item",
      version: 1,
      key: "TASK-1",
      level: "task",
      title: "Implement the dashboard",
      description: "",
      state: "IN_PROGRESS",
      attention: "NORMAL",
      assignedTo: { kind: "agent", id: "agent-c1" },
      assignedBy: { kind: "agent", id: "agent-manager" },
      parentId: null,
      iterationId: null,
      dependencyWorkItemIds: [],
      hierarchyStatus: "linked",
      progress: { completed: 0, total: 1, percent: 0 },
      request: { requestId: "cmd:dashboard", title: "Dashboard UI" },
      ...overrides,
    };
  }

  await assertContractCase("STAFF-120/UI-151: team status includes the exact runtime selection without profile instructions", () => {
    const manager = { ...team.manager, runtimeKind: "codex-cli", executionBackendId: "acp-runtime",
      configuredModel: "gpt-6-astra", configuredReasoningEffort: "xhigh", configuredSpeed: "fast", experimentalContextManagement: true };
    const codex = { ...team.consultants[0], runtimeKind: "codex-cli", configuredModel: "gpt-6-sol",
      configuredReasoningEffort: "xhigh", experimentalContextManagement: false };
    const custom = { ...team.consultants[1], runtimeKind: "custom-api", configuredModel: "test-model", providerProfileId: "profile-1" };
    const claude = { ...team.consultants[1], id: "agent-c3", name: "C3", runtimeKind: "claude-code-cli",
      billing: { kind: "bedrock", region: "us-east-1", awsProfile: "test" } };
    const observedAt = "2026-11-07T17:00:00.000Z";
    const { agents } = agentActivityProjection({
      manager, consultants: [{ ...codex, roleInstructions: "Private profile instructions", teamRole: "designer" }, custom, claude],
    }, { asOfPosition: "1", items: [] }, { managerCommunication: {
      state: "ready", observedAt, agents: [{ agentId: codex.id, name: codex.name, role: "consultant", state: "ready", observedAt }],
    } });
    assert.deepEqual(agents.map(row => row.agent), [manager, codex, custom, claude]);
    assert.deepEqual(agents.map(row => row.status), ["ready", "ready", "idle", "idle"]);
  });

  await assertContractCase("UI-131/151: recovery becomes running only after an observed attached or active turn", () => {
    const jira = { asOfPosition: "1", truncated: false, items: [item({})] };
    const observation = step => ({ agentId: "agent-c1", workItemId: "work-item", step, observedAt: "2026-09-11T12:00:00.000Z" });
    const project = input => agentActivityProjection(team, jira, input).agents.find(entry => entry.agent.id === "agent-c1");
    const control = { agentId: "agent-c1", agentAttemptId: "attempt", state: "running", version: 1, phase: "recovering" };
    const recovering = project({ recovery: [observation("reconnecting")], activeAttemptControls: [control] });
    assert.equal(recovering.status, "recovering");
    assert.equal(recovering.control, undefined);
    assert.equal(project({ recovery: [observation("blocked")] }).status, "attention");
    const active = project({ recovery: [observation("reconnected")], activeAttemptControls: [{ ...control, phase: "working" }] });
    assert.equal(active.status, "working");
    assert.equal(active.control.agentAttemptId, "attempt");
    const historical = { ...observation("blocked"), reasonCode: "TASK_RECOVERY_PACKET_UNAVAILABLE" };
    for (const state of ["CANCELLED", "CLOSED", "VERIFYING"]) {
      const settled = agentActivityProjection(team, { ...jira, items: [item({ state })] },
        { recovery: [historical] }).agents.find(entry => entry.agent.id === "agent-c1");
      assert.notEqual(settled.status, "attention", "historical recovery cannot override settlement or submission");
      assert.equal(settled.reasonCode, undefined);
    }
    const replaced = agentActivityProjection(team, { ...jira,
      items: [item({ state: "CLOSED" }), item({ id: "replacement", state: "CLAIMED" })] },
      { recovery: [historical] }).agents.find(entry => entry.agent.id === "agent-c1");
    assert.equal(replaced.status, "assigned", "a new Task does not inherit old recovery attention");
    assert.equal(replaced.reasonCode, undefined);
    const capability = { workItemId: "work-item", expectedVersion: 1, agentId: "agent-c1", agentAttemptId: "failed-attempt" };
    const taskRetries = new Map([["work-item", capability]]);
    assert.deepEqual(project({ taskRetries }).tasks[0].retry, capability);
    const oversized = new Map([["work-item", { ...capability, requestTooLarge: true }]]);
    const scoped = project({ taskRetries: oversized }).tasks[0];
    assert.deepEqual(scoped.retry, capability, "display hints cannot become retry authority");
    assert.equal(scoped.requestTooLarge, true);
    assert.equal(project({ taskRetries: oversized, queuedWorkItemIds: ["work-item"] }).tasks[0].requestTooLarge, undefined);
    for (const change of [{ expectedVersion: 2 }, { agentId: "agent-c2" }]) {
      const stale = new Map([["work-item", { ...capability, requestTooLarge: true, ...change }]]);
      assert.equal(project({ taskRetries: stale }).tasks[0].requestTooLarge, undefined);
    }
    const limit = { usageLimit: "provider", providerResetAt: "2026-12-15T02:00:00.000Z" };
    const stopped = project({ taskRetries, usageLimits: new Map([["work-item", limit]]) }).tasks[0];
    assert.equal(stopped.executionPhase, "needsYou");
    assert.equal(stopped.usageLimit, "provider");
    assert.equal(stopped.providerResetAt, limit.providerResetAt);
    assert.equal(stopped.retry, undefined, "a previous retry control must not survive a usage decision");
    const login = project({ taskRetries, usageLimits: new Map([["work-item", { signInRequired: true }]]) }).tasks[0];
    assert.deepEqual([login.executionPhase, login.signInRequired, login.usageLimit, login.retry], ["needsYou", true, undefined, undefined]);
    assert.equal(project({ taskRetries, queuedWorkItemIds: ["work-item"] }).tasks[0].retry, undefined);
    assert.equal(project({ taskRetries, activeAttemptControls: [{ ...control, workItemId: "work-item", phase: "working" }] }).tasks[0].retry, undefined);
    for (const change of [{ expectedVersion: 2 }, { agentId: "agent-c2" }, { workItemId: "replacement" }]) {
      assert.equal(project({ taskRetries: new Map([["work-item", { ...capability, ...change }]]) }).tasks[0].retry, undefined);
    }
    for (const state of ["CLOSED", "CANCELLED", "VERIFYING", "READY"]) {
      const row = agentActivityProjection(team, { ...jira, items: [item({ state })] }, { taskRetries }).agents.find(entry => entry.agent.id === "agent-c1");
      assert.ok(row.tasks.every(task => task.retry === undefined));
    }
  });

  await assertContractCase("UI-151/165: an explicit Ollama startup wait carries its safe label without an unavailable-runtime status", () => {
    const row = agentActivityProjection(team, { asOfPosition: "wait", items: [] }, { managerCommunication: {
      state: "ready", observedAt: "2026-11-07T17:00:00.000Z", agents: [{ agentId: "agent-c1", name: "C1", role: "consultant",
        state: "starting", observedAt: "2026-11-07T17:00:00.000Z", reasonCode: "PROJECT_RUNTIME_OLLAMA_WAITING" }] } }).agents[1];
    assert.equal(row.status, "starting"); assert.equal(row.reasonCode, "PROJECT_RUNTIME_OLLAMA_WAITING");
    assert.equal(row.control, undefined);
  });

  await assertContractCase("UI-120/151/165: current queue custody distinguishes automatic recovery from an actionable failure", () => {
    const current = "agent-c1.sub-000000000002", previous = "agent-c1.sub-000000000001";
    const jira = { asOfPosition: "recovery", items: [item({ assignedTo: { kind: "agent", id: current } })] };
    const failedReadiness = { state: "ready", observedAt: "2026-11-06T18:00:00.000Z", agents: [{
      agentId: "agent-c1", name: "C1", role: "consultant", state: "failed", reasonCode: "PROVIDER_UNAVAILABLE",
      observedAt: "2026-11-06T18:00:00.000Z" }] };
    const blocked = { agentId: current, workItemId: "work-item", step: "blocked", reasonCode: "TASK_RECOVERY_PACKET_UNAVAILABLE",
      observedAt: "2026-11-06T18:00:00.000Z" };
    const project = input => agentActivityProjection(team, jira, { managerCommunication: failedReadiness, ...input }).agents[1];
    assert.equal(project({}).status, "failed", "no queue owns recovery of this unavailable runtime");
    assert.equal(project({ recovery: [blocked] }).status, "attention");
    for (const state of ["starting", "recovering"]) {
      const row = project({ recovery: [blocked], pendingProgress: [{ agentId: current, workItemId: "work-item", state }] });
      assert.equal(row.status, state);
      assert.equal(row.reasonCode, undefined, "an obsolete failure is not an active recovery error");
      assert.equal(row.control, undefined, "queue custody never invents a live turn");
    }
    const queued = project({ recovery: [blocked], queuedWorkItemIds: ["work-item"] });
    assert.equal(queued.status, "assigned", "waiting for an execution slot is an intermittent state");
    assert.equal(queued.reasonCode, undefined);
    for (const stale of [{ agentId: previous, workItemId: "work-item" }, { agentId: current, workItemId: "other-task" }]) {
      assert.equal(project({ pendingProgress: [{ ...stale, state: "recovering" }] }).status, "failed",
        "a replaced owner or different Task cannot promise automatic recovery");
    }
    const staleRecovery = project({ recovery: [{ ...blocked, agentId: previous }], managerCommunication: undefined });
    assert.equal(staleRecovery.status, "assigned");
    assert.equal(staleRecovery.reasonCode, undefined);
    const live = { agentId: current, workItemId: "work-item", agentAttemptId: "current-attempt", version: 1, state: "running", phase: "working" };
    const staleControl = { ...live, agentId: previous, agentAttemptId: "previous-attempt", phase: "recovering" };
    for (const controls of [[live, staleControl], [staleControl, live]]) {
      const row = project({ activeAttemptControls: controls, recovery: [blocked],
        pendingProgress: [{ agentId: current, workItemId: "work-item", state: "recovering" }] });
      assert.equal(row.status, "working");
      assert.equal(row.control.agentAttemptId, "current-attempt");
      assert.equal(row.tasks[0].control.agentAttemptId, "current-attempt");
      assert.equal(row.reasonCode, undefined);
    }
    const manager = input => agentActivityProjection(team, jira, input).agents[0];
    const unavailable = { state: "failed", observedAt: "2026-11-06T18:00:00.000Z", reasonCode: "PROVIDER_UNAVAILABLE" };
    assert.equal(manager({ managerCommunication: unavailable }).status, "failed");
    assert.equal(manager({ managerCommunication: { ...unavailable, retryAt: "2026-11-06T18:01:00.000Z" } }).status, "recovering");
    assert.equal(manager({ managerCommunication: unavailable, pendingProgress: [{ agentId: "agent-manager", state: "recovering" }] }).status, "recovering");
    assert.equal(manager({ managerCommunication: { ...unavailable, state: "responding" },
      pendingProgress: [{ agentId: "agent-manager", state: "recovering" }] }).status, "responding");
  });

  await assertContractCase("UI-151/165: execution reasons and clocks describe one Task and the exact observation being timed", () => {
    const owner = "agent-c1.sub-000000000001";
    const previous = "agent-c1.sub-000000000002";
    const since = "2026-12-10T11:59:11.000Z";
    const stateSince = new Map([["work-item", "2026-12-10T11:00:00.000Z"]]);
    const current = { agentId: owner, workItemId: "work-item" };
    const project = (input, extra = {}) => agentActivityProjection(team, { asOfPosition: "timing", items: [
      item({ assignedTo: { kind: "agent", id: owner }, ...extra })] }, { stateSince, ...input }).agents[1].tasks[0];
    const slot = kind => new Map([["work-item", { kind, since }]]);
    const pendingProgress = [{ ...current, state: "starting" }];
    const taskReports = new Map([["work-item", { authorId: owner, kind: "blocked", summary: "Needs access", reportedAt: since }]]);
    const queued = project({ queuedWorkItemIds: ["work-item"], slotProgress: slot("localModel"), pendingProgress, taskReports });
    assert.equal(queued.executionPhase, "localModel");
    assert.deepEqual(queued.timing, { basis: "queue", since });
    assert.equal(queued.report, undefined);
    const prep = project({ pendingProgress, slotProgress: slot("admitted"), taskReports });
    assert.equal(prep.executionPhase, "preparing");
    assert.deepEqual(prep.timing, { basis: "admission", since });
    assert.equal(prep.execution, undefined);
    assert.equal(prep.report, undefined);
    assert.equal(project({ pendingProgress }).timing, undefined, "lifecycle start is not preparation time");
    const providerResetAt = "2026-12-10T13:00:00.000Z";
    const held = { pendingProgress: [{ ...current, state: "recovering", providerResetAt }],
      slotProgress: slot("admitted"), recoveryNeedsYou: new Set(["work-item"]), taskReports };
    const waiting = project(held);
    assert.equal(waiting.executionPhase, "recovering");
    assert.equal(waiting.providerResetAt, providerResetAt);
    assert.equal(waiting.retry, undefined);
    assert.equal(waiting.timing, undefined);
    assert.equal(waiting.report, undefined);
    assert.equal(project({ ...held, paused: id => id === owner }).providerResetAt, undefined);
    assert.equal(project(held, { assignedTo: { kind: "agent", id: previous } }).providerResetAt, undefined);
    assert.equal(project({ pendingProgress: [{ ...current, agentId: previous, state: "recovering" }] }).executionPhase, undefined);
    assert.equal(project({ paused: id => id === owner }).executionPhase, "paused");
    assert.equal(project({ paused: id => id === "agent-c1" }).executionPhase, "profilePaused");
    const paused = project({ paused: id => id === owner, queuedWorkItemIds: ["work-item"], slotProgress: slot("localModel"),
      recoveryNeedsYou: new Set(["work-item"]), pendingProgress, taskReports });
    assert.equal(paused.executionPhase, "paused");
    assert.equal(paused.execution, undefined);
    assert.equal(paused.timing, undefined, "a pause never borrows earlier queue, report or lifecycle timing");
    assert.equal(project({ recoveryNeedsYou: new Set(["work-item"]) }).executionPhase, "needsYou");
    const running = { ...current, agentAttemptId: "run", state: "running", version: 1, phase: "working" };
    const activity = agentAttemptId => new Map([["work-item", { agentId: owner, agentAttemptId, label: "Checking files", occurredAt: since }]]);
    assert.deepEqual(project({ activeAttemptControls: [running], currentTaskActivities: activity("run") }).timing, { basis: "activity", since });
    assert.equal(project({ activeAttemptControls: [running], currentTaskActivities: activity("old") }).timing, undefined);
    assert.equal(project({ activeAttemptControls: [{ ...running, phase: "recovering" }] }).executionPhase, "recovering");
    assert.equal(project({ activeAttemptControls: [{ ...running, state: "interruptRequested" }] }).executionPhase, "stopping");
    assert.deepEqual(project({ taskReports }).timing, { basis: "report", since });
    assert.equal(project({ taskReports }, { assignedTo: { kind: "agent", id: previous } }).report, undefined);
    const review = project({ managerReviews: new Set(["work-item"]), pendingProgress }, { state: "VERIFYING" });
    assert.equal(review.executionPhase, "managerReview");
    assert.deepEqual(review.timing, { basis: "state", since: stateSince.get("work-item") });
    assert.equal(project({}, { state: "VERIFYING" }).executionPhase, undefined, "verification alone never implies an Agent review");
  });

  await assertContractCase("UI-151: a working sibling takes precedence over a reconnecting or interrupted sibling in either producer order", () => {
    const subagent = suffix => `agent-c1.sub-00000000000${suffix}`;
    const jira = { asOfPosition: "siblings", items: ["1", "2"].map(suffix => item({ id: `task-${suffix}`,
      assignedTo: { kind: "agent", id: subagent(suffix) } })) };
    const live = { agentId: subagent("1"), workItemId: "task-1", agentAttemptId: "live", state: "running", version: 1, phase: "working" };
    for (const sibling of [{ ...live, agentId: subagent("2"), workItemId: "task-2", phase: "recovering" },
      { ...live, agentId: subagent("2"), workItemId: "task-2", state: "interruptRequested" }]) {
      for (const controls of [[live, sibling], [sibling, live]]) {
        const row = agentActivityProjection(team, jira, { activeAttemptControls: controls }).agents[1];
        assert.equal(row.status, "working");
        assert.equal(row.control.agentAttemptId, "live");
      }
    }
  });

  await assertContractCase("PM-126/UI-156: active work contains only rostered agent-declared Tasks", () => {
    const projection = activeAgentWorkProjection(team, {
      asOfPosition: "42",
      truncated: false,
      items: [
        item({ id: "task-ui", key: "TASK-2" }),
        item({
          id: "task-test",
          key: "TASK-1",
          title: "Verify keyboard behavior",
          assignedTo: { kind: "agent", id: "agent-c2" },
          state: "VERIFYING",
        }),
        item({
          id: "task-closed",
          key: "TASK-3",
          state: "CLOSED",
        }),
        item({
          id: "task-unknown-agent",
          key: "TASK-4",
          assignedTo: { kind: "agent", id: "agent-departed" },
        }),
      ],
    });

    assert.equal(projection.asOfPosition, "42");
    assert.equal(projection.activeAgentCount, 2);
    assert.equal(projection.assignmentCount, 2);
    assert.deepEqual(
      projection.assignments.map(({ agent, task }) => ({
        agent: agent.name,
        task: task.title,
        state: task.state,
        request: task.featureTitle,
      })),
      [
        {
          agent: "C1",
          task: "Implement the dashboard",
          state: "IN_PROGRESS",
          request: "Dashboard UI",
        },
        {
          agent: "C2",
          task: "Verify keyboard behavior",
          state: "VERIFYING",
          request: "Dashboard UI",
        },
      ],
    );
  });

  await assertContractCase("ADR-375: past the app's 512 rows, active work and an agent's Tasks are cut rather than the project refused", () => {
    const jira = { asOfPosition: "7", truncated: false, items: Array.from({ length: 600 }, (_, index) =>
      item({ id: `task-${index}`, key: `TASK-${String(index).padStart(4, "0")}` })) };
    const active = activeAgentWorkProjection(team, jira);
    assert.deepEqual([active.assignmentCount, active.assignments.length], [600, 512], "the count stays exact");
    const worker = agentActivityProjection(team, jira).agents.find(entry => entry.agent.id === "agent-c1");
    assert.deepEqual([worker.activeTaskCount, worker.tasks.length, worker.status], [512, 512, "assigned"],
      "the app's count matches the rows it shows");
  });

  await assertContractCase("UI-151/152/162: Agent activity is roster-complete and derived only from typed lifecycle facts", () => {
    const projection = agentActivityProjection(team, {
      asOfPosition: "84",
      truncated: false,
      items: [
        item({ id: "task-ui", key: "TASK-2" }),
        item({
          id: "task-test",
          key: "TASK-1",
          title: "Verify keyboard behavior",
          assignedTo: { kind: "agent", id: "agent-c2" },
          state: "VERIFYING",
        }),
      ],
    }, {
      managerCommunication: {
        state: "responding",
        observedAt: "2026-08-20T21:00:00.000Z",
      },
      managerObservedActivity: {
        stage: "preparingResponse",
        elapsedMs: 1_250,
      },
    });

    assert.equal(projection.asOfPosition, "84");
    assert.equal(projection.rosterCount, 3);
    assert.equal(projection.activeAgentCount, 3);
    assert.deepEqual(
      projection.agents.map(({ agent, responsibility, status, activeTaskCount }) => ({
        agent: agent.name,
        responsibility,
        status,
        activeTaskCount,
      })),
      [
        {
          agent: "M1",
          responsibility: "manager",
          status: "responding",
          activeTaskCount: 0,
        },
        {
          agent: "C1",
          responsibility: "consultant",
          status: "assigned",
          activeTaskCount: 1,
        },
        {
          agent: "C2",
          responsibility: "consultant",
          status: "assigned",
          activeTaskCount: 1,
        },
      ],
    );
    assert.deepEqual(projection.agents[0].observed, {
      stage: "preparingResponse",
      elapsedMs: 1_250,
    });
    assert.equal(projection.agents[1].tasks[0].featureTitle, "Dashboard UI");
  });

  await assertContractCase("UI-151/152: an IN_PROGRESS Task waits as assigned until its exact attempt starts", () => {
    for (const attention of ["BLOCKED", "NEEDS_INPUT", "NORMAL"]) {
      const board = { asOfPosition: "1", truncated: false, items: [item({ attention })] };
      const idle = agentActivityProjection(team, board).agents[1];
      assert.equal(idle.status, "assigned", "Task attention is not agent unavailability");
      assert.equal(idle.tasks[0].attention, attention, "the Task keeps its own attention state");
      for (const phase of [undefined, "working"]) {
        const active = agentActivityProjection(team, board, { activeAttemptControls: [
          { agentId: "agent-c1", agentAttemptId: "attempt:active", version: 1, state: "running", ...(phase ? { phase } : {}) },
        ], recovery: [{ agentId: "agent-c1", workItemId: "work-item", step: "blocked", reasonCode: "TASK_RECOVERY_PACKET_UNAVAILABLE", observedAt: "2026-09-11T12:00:00.000Z" }],
        managerCommunication: { state: "ready", observedAt: "2026-09-11T12:00:00.000Z", agents: [{
          agentId: "agent-c1", name: "C1", role: "consultant", state: "failed", reasonCode: "PERSISTENT_BACKEND_UNAVAILABLE", observedAt: "2026-09-11T12:00:00.000Z",
        }] } }).agents[1];
        assert.equal(active.status, "working", "an executing agent remains working with blocked Tasks");
        assert.equal(active.reasonCode, undefined, "old failures do not label a working agent unavailable");
      }
    }
    const jira = {
      asOfPosition: "84-queued",
      truncated: false,
      items: [item({ id: "task-queued", key: "TASK-QUEUED" })],
    };

    const queued = agentActivityProjection(team, jira, {
      managerCommunication: {
        state: "ready",
        observedAt: "2026-09-02T18:00:00.000Z",
        agents: [{
          agentId: "agent-c1",
          name: "C1",
          role: "consultant",
          state: "ready",
          observedAt: "2026-09-02T18:00:00.000Z",
        }],
      },
    });
    assert.equal(queued.agents[1].status, "assigned");
    assert.equal(queued.agents[1].control, undefined);

    const running = agentActivityProjection(team, jira, {
      activeAttemptControls: [{
        agentId: "agent-c1",
        agentAttemptId: "attempt:queued",
        workItemId: "task-queued",
        version: 1,
        state: "running",
        phase: "working",
      }],
    });
    assert.equal(running.agents[1].status, "working");
    assert.equal(running.agents[1].control.agentAttemptId, "attempt:queued");
    assert.equal(running.agents[1].control.workItemId, "task-queued");
  });

  await assertContractCase("P10DUALAGENT-02/ADR-393: the Agent's row controls its human session while that replies, and the coordinator otherwise", () => {
    const board = { asOfPosition: "1", truncated: false, items: [] };
    const human = { agentId: "agent-manager", agentAttemptId: "manager-turn:aaa:human", version: 1, state: "running" };
    const coordinator = { agentId: "agent-manager", agentAttemptId: "manager-turn:bbb", version: 1, state: "running" };
    const row = controls => agentActivityProjection(team, board, { activeAttemptControls: controls }).agents
      .find(entry => entry.agent.id === "agent-manager").control;
    assert.equal(row([human, coordinator]).agentAttemptId, human.agentAttemptId, "a coordinator turn that starts later does not take the control");
    assert.equal(row([coordinator, human]).agentAttemptId, human.agentAttemptId);
    assert.equal(row([coordinator]).agentAttemptId, coordinator.agentAttemptId, "without a human-session turn the coordinator's work is what the human sees");
  });

  await assertContractCase("P10CHATTARGET-01/ADR-393: Agent conversation controls outrank its profile's Task controls without changing exact Task stops", () => {
    const taskA = { agentId: "agent-manager.sub-000000000001", agentAttemptId: "attempt:rescue-a", workItemId: "task-rescue-a",
      version: 1, state: "running", phase: "working" };
    const taskB = { agentId: "agent-manager.sub-000000000002", agentAttemptId: "attempt:rescue-b", workItemId: "task-rescue-b",
      version: 1, state: "running", phase: "working" };
    const sibling = { agentId: "agent-c1.sub-000000000003", agentAttemptId: "attempt:sibling", workItemId: "task-sibling",
      version: 1, state: "running", phase: "working" };
    const human = { agentId: "agent-manager", agentAttemptId: "manager-turn:aaa:human", version: 1, state: "running" };
    const coordinator = { agentId: "agent-manager", agentAttemptId: "manager-turn:bbb", version: 1, state: "running" };
    const board = { asOfPosition: "1", truncated: false, items: [taskA, taskB, sibling].map(control =>
      item({ id: control.workItemId, key: control.workItemId, assignedTo: { kind: "agent", id: control.agentId } })) };
    const projected = controls => agentActivityProjection(team, board, { activeAttemptControls: controls });
    const managerRow = result => result.agents.find(entry => entry.agent.id === "agent-manager");
    const taskControl = control => ({ agentId: control.agentId, agentAttemptId: control.agentAttemptId, version: control.version });
    const orders = values => values.length === 0 ? [[]] : values.flatMap((value, index) =>
      orders(values.filter((_, at) => at !== index)).map(rest => [value, ...rest]));
    for (const controls of orders([taskA, coordinator, human])) {
      for (const positioned of [[sibling, ...controls, taskB], [taskB, ...controls, sibling]]) {
        const result = projected(positioned);
        const manager = managerRow(result);
        assert.deepEqual(manager.control, taskControl(human), "Task enumeration cannot replace the human conversation target");
        assert.deepEqual(manager.tasks.map(task => [task.id, task.execution, task.control]), [
          [taskA.workItemId, "running", taskControl(taskA)], [taskB.workItemId, "running", taskControl(taskB)],
        ], "every rescue Task retains its own exact child/attempt stop control");
        const other = result.agents.find(entry => entry.agent.id === "agent-c1");
        assert.equal(other.control.agentId, sibling.agentId);
        assert.deepEqual(other.tasks[0].control, taskControl(sibling), "other profiles keep their own stop controls");
      }
    }
    for (const controls of [[coordinator, taskA, taskB], [taskA, taskB, coordinator]]) {
      assert.deepEqual(managerRow(projected(controls)).control, taskControl(coordinator),
        "the coordinator remains the conversation target when no human turn runs");
    }
    for (const controls of [[taskA, taskB], [taskB, taskA]]) {
      const latest = controls.at(-1);
      assert.deepEqual(managerRow(projected(controls)).control, { ...taskControl(latest), workItemId: latest.workItemId },
        "with no conversation the profile keeps the latest real Task control as a fallback");
    }
    const directTask = { ...taskA, agentId: "agent-manager" };
    for (const controls of [[human, directTask], [directTask, human]]) {
      assert.deepEqual(managerRow(projected(controls)).control, taskControl(human),
        "a direct Manager-owned Task is still not a conversation control");
    }
  });

  await assertContractCase("ADR-276: each Task under a profile row reports whether its subagent is running or queued", () => {
    const subagent = suffix => `agent-c1.sub-00000000000${suffix}`;
    const jira = { asOfPosition: "86", truncated: false, items: ["a", "b", "c"].map(suffix =>
      item({ id: `task-${suffix}`, key: `TASK-${suffix.toUpperCase()}`, assignedTo: { kind: "agent", id: subagent(suffix) } }))
      .concat(item({ id: "task-d", key: "TASK-D", state: "CLAIMED", assignedTo: { kind: "agent", id: subagent("d") } })) };
    const control = suffix => ({ agentId: subagent(suffix), agentAttemptId: `attempt-${suffix}`, workItemId: `task-${suffix}`,
      version: 1, state: "running", phase: "working" });
    const projection = agentActivityProjection(team, jira, {
      activeAttemptControls: [control("a"), control("b")],
      queuedWorkItemIds: ["task-c", "task-d"],
    });
    const row = projection.agents.find(entry => entry.agent.id === "agent-c1");
    assert.deepEqual(row.tasks.map(task => [task.id, task.execution]),
      [["task-a", "running"], ["task-b", "running"], ["task-c", "queued"], ["task-d", undefined]],
      "two subagents of one profile both run; only an in-progress Task can be queued");
    // Each running subagent has its own exact stop control.
    assert.deepEqual(row.tasks.map(task => task.control), [
      { agentId: subagent("a"), agentAttemptId: "attempt-a", version: 1 },
      { agentId: subagent("b"), agentAttemptId: "attempt-b", version: 1 }, undefined, undefined]);
    assert.equal(row.control.agentId, subagent("b"), "the row control names its exact subagent, not the profile");
  });

  await assertContractCase("P10AGENTWORK-01/UI-165: a stopped Task says why, from its recorded wait, its owner's unanswered blocker or question and its open prerequisites", () => {
    const sub = (profile, suffix) => `${profile}.sub-00000000000${suffix}`;
    let position = 0;
    const minute = () => `2026-10-06T19:${String(position).padStart(2, "0")}:00.000Z`;
    const update = (authorId, workItemId, kind, summary, extra = {}) => ({ messageId: `m-${++position}`, authorId, authorKind: "agent",
      committedAt: minute(), body: summary, consultantUpdate: { workItemId, kind, summary }, ...extra });
    const answer = (workItemId, author = { authorId: "agent-manager", authorKind: "agent" }) => ({ messageId: `m-${++position}`, ...author,
      committedAt: minute(), body: "Use the staging account.",
      managerConsultantResponses: [{ clientRef: `r-${position}`, agentId: sub("agent-c1", "1"), workItemId, expectedVersion: 3 }] });
    const messages = [
      update(sub("agent-c1", "1"), "access", "progress", "Started on access checks."),
      update(sub("agent-c1", "1"), "access", "blocked", "The staging   account is locked;\nI need a new key. @agent"),
      update(sub("agent-c1", "2"), "answered", "blocked", "No database URL. @agent"),
      answer("answered"),
      update(sub("agent-c2", "3"), "asked", "question", "Which comparables count as pure?"),
      update(sub("agent-c2", "3"), "superseded", "question", "Should I keep the old filter?"),
      update(sub("agent-c2", "3"), "superseded", "progress", "Kept the filter; moving on."),
      update(sub("agent-c1", "1"), "hidden", "blocked", "Gone.", { tombstone: { actorId: "local-user", reason: "removed", deletedAt: "2026-10-06T20:00:00.000Z" } }),
      update(sub("agent-c1", "4"), "long", "blocked", `${"word ".repeat(100)}end`),
      update(sub("agent-c2", "5"), "directed", "question", "Which region?"),
      // The human answers through their own direction; the service posts that answer as theirs.
      answer("directed", { authorId: "local-user", authorKind: "human" }),
    ];
    const reports = projectTaskOwnerReports(messages);
    assert.deepEqual([...reports.keys()].sort(), ["access", "asked", "long"],
      "updates answered by the Agent or the human, superseded and removed ones are not open reports");
    assert.deepEqual(reports.get("access"), { kind: "blocked", summary: "The staging account is locked; I need a new key.",
      reportedAt: "2026-10-06T19:02:00.000Z", authorId: sub("agent-c1", "1") });
    assert.equal(reports.get("asked").kind, "question");
    assert.equal(reports.get("long").summary.length, 320);
    assert.equal(reports.get("long").summary.endsWith("…"), true);

    const items = [
      item({ id: "access", key: "TASK-1", title: "Enforce live candidate access", assignedTo: { kind: "agent", id: sub("agent-c1", "1") } }),
      item({ id: "select", key: "TASK-2", title: "Correct pure comparable selection", assignedTo: { kind: "agent", id: sub("agent-c2", "3") } }),
      item({ id: "review", key: "TASK-3", title: "Review corrected candidate flow", state: "READY",
        assignedTo: { kind: "agent", id: sub("agent-c2", "5") }, dependencyWorkItemIds: ["select", "old", "missing", "access"] }),
      item({ id: "old", key: "TASK-4", title: "Old step", state: "CLOSED" }),
      item({ id: "asked", key: "TASK-5", title: "Pick comparables", assignedTo: { kind: "agent", id: sub("agent-c1", "6") } }),
      item({ id: "queued", key: "TASK-6", title: "Queued work", assignedTo: { kind: "agent", id: sub("agent-c1", "7") },
        dependencyWorkItemIds: ["select"] }),
      // The Agent recorded a wait after its owner's report, and the reason stands in for it.
      item({ id: "long", key: "TASK-7", title: "Long report", assignedTo: { kind: "agent", id: sub("agent-c1", "4") }, attention: "BLOCKED",
        waitKind: "EXTERNAL_SYSTEM", waitReason: "The  staging API\nis down; retry after the vendor fixes it. @agent",
        overlay: { kind: "blocked", reason: "x", startedAt: "2026-10-06T19:10:00.000Z", elapsed: { minutes: 0, asOf: "2026-10-06T19:10:00.000Z" } } }),
      // An older wait does not hide the owner's newer report; a wait without a reason says nothing.
      item({ id: "asked-again", key: "TASK-8", title: "Asked again", assignedTo: { kind: "agent", id: sub("agent-c2", "3") }, attention: "BLOCKED",
        waitKind: "USER_INPUT", waitReason: "Needs the region.",
        overlay: { kind: "blocked", reason: "x", startedAt: "2026-10-06T18:00:00.000Z", elapsed: { minutes: 60, asOf: "2026-10-06T19:00:00.000Z" } } }),
      item({ id: "unexplained", key: "TASK-9", title: "Unexplained", attention: "BLOCKED", waitKind: "REVIEW", waitReason: "  " }),
    ];
    const projection = agentActivityProjection(team, { asOfPosition: "90", truncated: false, items }, {
      taskReports: new Map([...reports, ["queued", { kind: "blocked", summary: "Old.", reportedAt: "2026-10-06T18:00:00.000Z", authorId: sub("agent-c1", "7") }],
        ["asked-again", { kind: "question", summary: "Is eu-west fine?", reportedAt: "2026-10-06T19:05:00.000Z", authorId: sub("agent-c2", "3") }]]),
      activeAttemptControls: [{ agentId: sub("agent-c2", "3"), agentAttemptId: "attempt-select", workItemId: "select", version: 1, state: "running", phase: "working" }],
      queuedWorkItemIds: ["queued"],
    });
    const task = (id) => projection.agents.flatMap((entry) => entry.tasks).find((entry) => entry.id === id);
    assert.deepEqual(task("access").report, { kind: "blocked", summary: "The staging account is locked; I need a new key.",
      reportedAt: "2026-10-06T19:02:00.000Z" }, "the owner's open blocker, without its author or the Agent's address");
    assert.equal(task("access").waitingFor, undefined);
    assert.deepEqual(task("review").waitingFor, [
      { id: "select", title: "Correct pure comparable selection", state: "IN_PROGRESS", ownerName: "C2" },
      { id: "access", title: "Enforce live candidate access", state: "IN_PROGRESS", ownerName: "C1" },
    ], "closed and unknown prerequisites are left out; each open one names its owner");
    assert.equal(task("review").report, undefined);
    assert.equal(task("asked").report, undefined, "a report by another subagent profile is not this owner's");
    for (const id of ["select", "queued"]) {
      assert.deepEqual([task(id).report, task(id).wait, task(id).waitingFor], [undefined, undefined, undefined],
        `${id}: running and queued Tasks show their execution instead`);
    }
    assert.deepEqual([task("long").wait, task("long").report],
      [{ kind: "EXTERNAL_SYSTEM", reason: "The staging API is down; retry after the vendor fixes it." }, undefined],
      "a wait recorded since the report stands in for it, as one line");
    assert.deepEqual([task("asked-again").report?.summary, task("asked-again").wait], ["Is eu-west fine?", undefined],
      "the owner's report since the wait is the newer account");
    assert.deepEqual([task("unexplained").wait, task("unexplained").report], [undefined, undefined]);
    assert.equal(task("access").wait, undefined);
  });

  await assertContractCase("ADR-162/UI-162: optional ordered team activity remains separate from agent history", () => {
    const jira = { asOfPosition: "85", truncated: false, items: [] };
    const baseline = agentActivityProjection(team, jira);
    const teamActivity = { projectId: "project-1", truncated: true, entries: [{
      activityId: "activity-1", agentId: "agent-c1", agentName: "C1", kind: "tool",
      label: "Running commands", status: "working", occurredAt: "2026-09-09T23:00:00.000Z",
    }, {
      activityId: "activity-2", agentId: "agent-manager", agentName: "M1", kind: "task",
      label: "Closed Task · Implement the dashboard", status: "succeeded", occurredAt: "2026-09-09T23:00:01.000Z",
    }] };
    const result = agentActivityProjection(team, jira, { teamActivity });
    assert.equal(baseline.teamActivity, undefined);
    assert.deepEqual(result, { ...baseline, teamActivity });
    assert.deepEqual(result.agents, baseline.agents);
  });

  await assertContractCase("UI-166: active output file names stay attached to the exact running attempt", () => {
    const projection = agentActivityProjection(
      team,
      { asOfPosition: "85", truncated: false, items: [] },
      {
        activeAttemptControls: [{
          agentId: "agent-c1",
          agentAttemptId: "attempt:gemma",
          version: 1,
          state: "running",
          phase: "working",
        }],
        workingOutputByAgent: new Map([["agent-c1", {
          attemptId: "attempt:gemma",
          files: ["index.html", "assets/app.js"],
          fileCount: 2,
        }]]),
      },
    );
    assert.deepEqual(projection.agents[1].workingOutput, {
      agentAttemptId: "attempt:gemma",
      files: ["index.html", "assets/app.js"],
      fileCount: 2,
    });
    assert.deepEqual(projection.agents[1].control, {
      agentId: "agent-c1",
      agentAttemptId: "attempt:gemma",
      version: 1,
    });
    assert.equal(projection.agents[0].workingOutput, undefined);
    const recovering = agentActivityProjection(team,
      { asOfPosition: "85", truncated: false, items: [] }, {
        activeAttemptControls: [{ agentId: "agent-c1", agentAttemptId: "attempt:gemma",
          version: 1, state: "running", phase: "recovering" }],
        workingOutputByAgent: new Map([["agent-c1", { attemptId: "attempt:gemma",
          files: ["index.html"], fileCount: 1 }]]),
      });
    assert.equal(recovering.agents[1].status, "recovering");
    assert.equal(recovering.agents[1].control, undefined);
    assert.equal(recovering.agents[1].workingOutput, undefined,
      "retained files cannot expose an active output link before recovery exposes its matching control");
  });

  await assertContractCase("ADR-091/UI-151/152/153/159/162: live output stays attached to its rostered author", () => {
    const projection = agentActivityProjection(
      team,
      { asOfPosition: "86", truncated: false, items: [] },
      {
        publicNarratives: new Map([
          [
            "agent-c1",
            {
              entries: [
                {
                  narrativeId: "agent-work:task-channel:message-1",
                  committedAt: "2026-08-20T21:02:00.000Z",
                  body: "I verified the interaction and corrected the focus state.",
                  source: "taskChat",
                  workItemId: "task-ui",
                },
              ],
              truncated: false,
            },
          ],
          [
            "not-on-roster",
            {
              entries: [
                {
                  narrativeId: "agent-work:unknown:message-2",
                  committedAt: "2026-08-20T21:03:00.000Z",
                  body: "This must not create an agent row.",
                  source: "projectChat",
                },
              ],
              truncated: false,
            },
          ],
        ]),
        liveStreams: new Map([
          [
            "agent-c1",
            {
              entries: [
                {
                  streamId: "agent-stream:task-channel:message-1",
                  committedAt: "2026-08-20T21:02:00.000Z",
                  kind: "workNote",
                  body: "I verified the interaction and corrected the focus state.",
                  source: "taskChat",
                  workItemId: "task-ui",
                },
                {
                  streamId: "agent-stream:project-room:message-2",
                  committedAt: "2026-08-20T21:03:00.000Z",
                  kind: "modelOutput",
                  body: "The corrected result is ready for review.",
                  source: "projectChat",
                },
                {
                  streamId: "agent-runtime:tool:tool-call-1",
                  committedAt: "2026-08-20T21:04:00.000Z",
                  kind: "toolActivity",
                  body: "Ran commands",
                  source: "runtime",
                  provisional: true,
                  status: "succeeded",
                  toolCategory: "execute",
                  toolDisplayName: "npm test",
                  durationMs: 1_250,
                  toolGroupId: "agent-runtime:tool:tool-call-1",
                  toolGroup: { summary: "2 tool calls · 1 failed", toolCount: 2, failedCount: 1, runningCount: 0 },
                },
                {
                  streamId: "agent-runtime:tool:tool-call-2",
                  committedAt: "2026-08-20T21:04:02.000Z",
                  kind: "toolActivity", body: "Command failed", source: "runtime",
                  provisional: true, status: "failed", toolCategory: "execute", durationMs: 20,
                  toolGroupId: "agent-runtime:tool:tool-call-1",
                },
              ],
              truncated: false,
            },
          ],
        ]),
      },
    );

    assert.deepEqual(projection.agents[1].narrative, [
      {
        narrativeId: "agent-work:task-channel:message-1",
        committedAt: "2026-08-20T21:02:00.000Z",
        body: "I verified the interaction and corrected the focus state.",
        source: "taskChat",
        workItemId: "task-ui",
      },
    ]);
    assert.equal(projection.agents[1].narrativeTruncated, false);
    assert.deepEqual(projection.agents[1].liveStream, [
      {
        streamId: "agent-stream:task-channel:message-1",
        committedAt: "2026-08-20T21:02:00.000Z",
        kind: "workNote",
        body: "I verified the interaction and corrected the focus state.",
        source: "taskChat",
        workItemId: "task-ui",
      },
      {
        streamId: "agent-stream:project-room:message-2",
        committedAt: "2026-08-20T21:03:00.000Z",
        kind: "modelOutput",
        body: "The corrected result is ready for review.",
        source: "projectChat",
      },
      {
        streamId: "agent-runtime:tool:tool-call-1",
        committedAt: "2026-08-20T21:04:00.000Z",
        kind: "toolActivity",
        body: "Ran commands",
        source: "runtime",
        provisional: true,
        status: "succeeded",
        toolCategory: "execute",
        toolDisplayName: "npm test",
        durationMs: 1_250,
        toolGroupId: "agent-runtime:tool:tool-call-1",
        toolGroup: { summary: "2 tool calls · 1 failed", toolCount: 2, failedCount: 1, runningCount: 0 },
      },
      {
        streamId: "agent-runtime:tool:tool-call-2",
        committedAt: "2026-08-20T21:04:02.000Z",
        kind: "toolActivity", body: "Command failed", source: "runtime",
        provisional: true, status: "failed", toolCategory: "execute", durationMs: 20,
        toolGroupId: "agent-runtime:tool:tool-call-1",
      },
    ]);
    assert.equal(projection.agents[1].liveStreamTruncated, false);
    assert.equal(projection.agents.length, 3);
  });

  await assertContractCase("UI-152/162: failures and idle consultants are explicit without claiming activity", () => {
    const projection = agentActivityProjection(team, {
      asOfPosition: "85",
      truncated: false,
      items: [],
    }, {
      managerCommunication: {
        state: "failed",
        observedAt: "2026-08-20T21:01:00.000Z",
        reasonCode: "PERSISTENT_BACKEND_UNAVAILABLE",
      },
    });

    assert.equal(projection.activeAgentCount, 0);
    assert.equal(projection.agents[0].status, "failed");
    assert.equal(
      projection.agents[0].reasonCode,
      "PERSISTENT_BACKEND_UNAVAILABLE",
    );
    assert.deepEqual(
      projection.agents.slice(1).map(({ status }) => status),
      ["idle", "idle"],
    );
  });

  await assertContractCase("P8-62/UI-120/151: active-turn controls remain attached to the exact rostered agent", () => {
    const projection = agentActivityProjection(
      team,
      { asOfPosition: "87", truncated: false, items: [] },
      {
        activeAttemptControls: [
          {
            agentId: "agent-c1",
            agentAttemptId: "attempt:live",
            version: 1,
            state: "running",
          },
          {
            agentId: "not-on-roster",
            agentAttemptId: "attempt:hidden",
            version: 1,
            state: "running",
          },
        ],
      },
    );

    assert.equal(projection.agents[0].control, undefined);
    assert.deepEqual(projection.agents[1].control, {
      agentId: "agent-c1",
      agentAttemptId: "attempt:live",
      version: 1,
    });
    assert.equal(projection.agents[2].control, undefined);
  });

  await assertContractCase("P8-69/FR-RUNTIME-002/UI-152: local-model readiness and first activity remain distinct", () => {
    const localTeam = {
      ...team,
      consultants: [
        {
          ...team.consultants[0],
          runtimeKind: "ollama-local",
          configuredModel: "orchestra-qwen3.8:27b-262k",
        },
        team.consultants[1],
      ],
    };
    const readiness = {
      state: "ready",
      observedAt: "2026-08-23T18:00:00.000Z",
      agents: [
        {
          agentId: "agent-manager",
          name: "M1",
          role: "manager",
          state: "ready",
          observedAt: "2026-08-23T18:00:00.000Z",
        },
        {
          agentId: "agent-c1",
          name: "C1",
          role: "consultant",
          state: "ready",
          observedAt: "2026-08-23T18:00:00.000Z",
        },
      ],
    };
    const jira = { asOfPosition: "88", truncated: false, items: [] };

    const available = agentActivityProjection(localTeam, jira, {
      managerCommunication: readiness,
    });
    assert.equal(available.agents[1].status, "ready");

    const starting = agentActivityProjection(localTeam, jira, {
      managerCommunication: readiness,
      activeAttemptControls: [{
        agentId: "agent-c1",
        agentAttemptId: "attempt:local",
        version: 1,
        state: "running",
        phase: "starting",
      }],
    });
    assert.equal(starting.agents[1].status, "starting");

    const working = agentActivityProjection(localTeam, jira, {
      managerCommunication: readiness,
      activeAttemptControls: [{
        agentId: "agent-c1",
        agentAttemptId: "attempt:local",
        version: 1,
        state: "running",
        phase: "working",
      }],
    });
    assert.equal(working.agents[1].status, "working");
  });
}
