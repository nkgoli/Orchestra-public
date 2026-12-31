// Verifies the project dashboard projection assembled by the sidecar.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProjectReliability } from "@orchestra/schemas/wire/project-reliability";
import { CANDIDATE_MERGE_AGGREGATE_TYPE, CANDIDATE_MERGE_EVENT_SCHEMA, PROJECT_CHECK_RUN_AGGREGATE_TYPE,
  PROJECT_CHECK_RUN_EVENT_SCHEMA, REQUEST_UNDO_AGGREGATE_TYPE, REQUEST_UNDO_EVENT_SCHEMA } from "../../../../dist/application/index.js";
import { createReliabilityReader, projectReliability, reliabilityLedger } from "../../../../dist/composition/sidecar/project-reliability.js";
import { createWorkItem } from "../../../../dist/domain/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/index.js";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import {
  projectDashboardProjection,
} from "../../../../dist/composition/sidecar/project-registry-projection.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("NFR-PERF-001/UI-140: dashboard cards refresh from current work without opening another project's chat", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-dashboard-scope-"));
    let runtime, store;
    try {
      runtime = await startSidecar({ dataRoot: root });
      const base = `http://127.0.0.1:${runtime.port}`;
      const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
      const other = { id: "second-project", name: "Second project", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1 };
      const created = await fetch(`${base}/projects`, { method: "POST", headers,
        body: JSON.stringify({ project: other, expectedVersion: 1, idempotencyKey: "create-second-project" }) });
      assert.equal(created.status, 201);
      const card = async () => {
        const response = await fetch(`${base}/client/cockpit?projectId=welcome&views=`, { headers });
        assert.equal(response.status, 200);
        return (await response.json()).projection.dashboard.cards.find(item => item.projectId === other.id);
      };
      assert.equal((await card()).openWorkItemCount, 0);
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      const append = async (aggregateType, aggregateId, schema, payload) => {
        const event = { id: `event:${aggregateId}`, schema, tenantId: "local", projectId: other.id,
          aggregateType, aggregateId, occurredAt: "2026-12-06T09:00:00.000Z", actor: { kind: "service", id: "fixture" },
          correlationId: "dashboard-fixture", classification: ["internal"], payload };
        assert.equal((await store.append({ event, expectedVersion: 0, idempotencyKey: event.id, idempotencyFingerprint: event.id })).status, "appended");
      };
      // This cannot be replayed as a channel. Reading the other project's chat would fail this cockpit.
      await append("work_item_channel", "unread-channel", "orchestra.channel.delta.v2", {});
      const state = createWorkItem({ id: "dashboard-task", key: "TASK-1", tenantId: "local", workspaceId: "workspace", projectId: other.id,
        titleRef: "title:Dashboard task", descriptionRef: "description:A task", kind: "implementation", priority: "P1",
        readyPolicyVersionId: "ready", donePolicyVersionId: "done", classification: ["internal"],
        aclSnapshotId: "acl", retentionPolicyId: "retention", originRef: "fixture" }).state;
      const schema = "orchestra.work-item.transitioned.v1";
      await append("workItem", state.id, schema, { type: schema, action: "create", previousVersion: 0, state });
      assert.equal((await card()).openWorkItemCount, 1);
    } finally {
      store?.close();
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("Reliability includes archived changes, repeated attempts and later undo without chat or checkout reads", async () => {
    const projectId = "proj", tenantId = "local";
    const at = minutes => new Date(Date.UTC(2026, 1, 1, 8, minutes)).toISOString();
    const ledger = [];
    function append(type, id, schema, payload, minute = 0) {
      ledger.push({ tenantId, aggregate: { type, id, sequence: 1 }, schema, recordedAt: at(minute), payload,
        actor: { id: "owner", agentAttemptId: "attempt" }, projectFeed: { projectId, position: String(ledger.length + 1) } });
    }
    append("project_workspace", projectId, "orchestra.projectWorkspace.bound.v1", {
      summary: { projectId, repositoryId: "repo", repositoryGeneration: 1 },
    });
    const task = (id, candidateId, start = 0, end = 10) => ({ state: { id, key: id, titleRef: "title:" + id, tenantId, projectId,
      kind: "implementation", lifecycle: "CLOSED", assignments: [{ assignedAt: at(start) }, { assignedAt: at(start + 1) }],
      resolutions: [{ code: "COMPLETED", resolvedAt: at(end) }],
      submissions: candidateId ? [{ artifactRefs: ["artifact:git-candidate:" + candidateId] }] : [] } });
    const request = { requestId: "request", title: "One feature" };
    const a = { ...task("a", "first"), request }, b = { ...task("b", undefined, 3, 16), request };
    const c = task("c", "second");
    const d = task("d");
    d.state.assignments = [];
    const other = task("other", "first");
    other.state.projectId = "different";
    const commitSha = "a".repeat(40);
    function seal(candidateId, workItemId) {
      append("project_git_candidate", candidateId, "orchestra.projectGit.candidateSealed.v1", { candidate: {
        projectId, candidateId, workItemId, commitSha, repositoryId: "repo", repositoryGeneration: 1,
        agentId: "owner", attemptId: "attempt", sealedAt: at(1), git: { operation: "work" },
      } });
    }
    const check = (candidateId, minute, passed) => append(PROJECT_CHECK_RUN_AGGREGATE_TYPE, candidateId,
      PROJECT_CHECK_RUN_EVENT_SCHEMA, { snapshot: { projectId, candidateId, phase: "completed", passed,
        checks: [{ name: "unreported private label", status: passed ? "passed" : "failed" }] } }, minute);
    const merge = (candidateId, minute, phase) => append(CANDIDATE_MERGE_AGGREGATE_TYPE, candidateId,
      CANDIDATE_MERGE_EVENT_SCHEMA, { snapshot: { operation: { projectId, candidateId, commitSha },
        phase, reasonCode: "PROJECT_GIT_MERGE_CONFLICT" } }, minute);
    seal("first", "a"); seal("second", "c");
    // The same candidate retries more than one page of attempts. Only its last result is in the snapshot.
    for (let i = 0; i < 262; i++) check("first", 2, false);
    merge("first", 3, "blocked");
    check("second", 4, false);
    check("first", 5, true);
    merge("first", 8, "completed");
    const store = { async readProjectFeed({ aggregateType, after, limit }) {
      assert.ok([PROJECT_CHECK_RUN_AGGREGATE_TYPE, CANDIDATE_MERGE_AGGREGATE_TYPE].includes(aggregateType));
      const events = ledger.filter(e => e.aggregate.type === aggregateType && +e.projectFeed.position > +after).slice(0, limit);
      return { events, nextAfter: events.at(-1)?.projectFeed.position };
    } };
    const heads = () => ({ nextAfter: String(ledger.length), events: [...new Map(ledger.map(e => [
      e.aggregate.type + e.aggregate.id, e,
    ])).values()] });
    const snapshot = heads();
    check("first", 20, false); // A later change cannot leak through the frozen cursor.
    const before = await reliabilityLedger(store, tenantId, projectId, snapshot);
    ledger.pop();
    const read = (facts, offset = 0, extra = []) =>
      projectReliability(tenantId, projectId, [a, b, c, d, other, ...extra], facts, at(50))(offset);
    const result = parseProjectReliability(read(before), projectId, 0);
    assert.deepEqual(result.causes, { checks: 2, conflict: 1, timeout: 0, blocked: 0 });
    assert.equal(result.tasks, 4);
    assert.equal(result.affected, 2);
    assert.equal(result.recovered, 1);
    assert.equal(result.completed, 2);
    assert.deepEqual(result.features[0], { title: request.title, tasks: 2, completedAt: at(16), elapsedMs: 960000 });
    assert.equal(result.features[1].elapsedMs, null);
    assert.deepEqual(result.weeks.map(week => week.features), [0, 0, 0, 2]);
    assert.equal(result.weeks[3].medianMs, 960000);
    assert.equal(JSON.stringify(result).includes("unreported"), false);
    assert.throws(() => parseProjectReliability(result, "different", 0));
    assert.throws(() => parseProjectReliability({ ...result, recovered: 5 }, projectId, 0));
    const old = Array.from({ length: 620 }, (_, i) => task("archived" + i, undefined, -50000, -49999));
    const page = parseProjectReliability(read(before, 620, old), projectId, 620);
    assert.equal(page.tasks, 624);
    assert.equal(page.features.length, 2);
    assert.deepEqual(page.weeks, result.weeks);
    let folds = 0;
    const cached = createReliabilityReader(store, tenantId, () => { folds++; return [a, b, c, d, ...old]; });
    const [one, two] = await Promise.all([0, 10].map(offset => cached(projectId, heads(), at(50), offset)));
    assert.equal(folds, 1);
    assert.equal(one.offset, 0);
    assert.equal(two.offset, 10);
    assert.equal(one.recovered, 1);
    assert.equal(read(before, 0, [task("unsealed", "missing")]).completed, 2);
    append(REQUEST_UNDO_AGGREGATE_TYPE, "undo", REQUEST_UNDO_EVENT_SCHEMA, { snapshot: { phase: "completed",
      commitSha, operation: { projectId, candidates: [{ candidateId: "first" }] } } }, 22);
    const undone = read(await reliabilityLedger(store, tenantId, projectId, heads()));
    assert.equal((await cached(projectId, heads(), at(50), 0)).recovered, 0);
    assert.equal(folds, 2);
    assert.equal(undone.affected, 2);
    assert.equal(undone.recovered, 0);
    assert.equal(undone.reverted, 1);
    assert.equal(undone.completed, 1);
    assert.equal(undone.weeks[3].medianMs, null);
  });

  await assertContractCase("Reliability reads archived Task state after restart under the local registered project only", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-reliability-"));
    let runtime, store;
    try {
      const projectId = "welcome";
      runtime = await startSidecar({ dataRoot: root });
      const request = (id, query = "") => fetch("http://127.0.0.1:" + runtime.port + "/projects/" + id + "/reliability" + query,
        { headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal((await request("missing")).status, 404);
      assert.equal((await request(projectId, "?offset=-1")).status, 400);
      assert.equal((await request(projectId, "?query=all")).status, 400);
      const read = async () => {
        const response = await request(projectId);
        assert.equal(response.status, 200);
        return parseProjectReliability(await response.json(), projectId, 0);
      };
      const empty = await read();
      assert.equal(empty.affected, 0);
      store = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      const schema = "orchestra.work-item.transitioned.v1";
      const state = createWorkItem({ id: "archived", key: "TASK-1", tenantId: "local", workspaceId: "workspace", projectId,
        titleRef: "title:Archived result", descriptionRef: "description:Private text", kind: "implementation", priority: "P1",
        readyPolicyVersionId: "ready", donePolicyVersionId: "done", classification: ["internal"],
        aclSnapshotId: "acl", retentionPolicyId: "retention", originRef: "fixture" }).state;
      const closed = { ...state, lifecycle: "CLOSED", assignments: [{ assignedAt: "2026-01-01T00:00:00.000Z" }],
        resolutions: [{ code: "COMPLETED", resolvedAt: "2026-01-02T00:00:00.000Z" }] };
      const event = { id: "event:archived", schema, tenantId: "local", projectId,
        aggregateType: "workItem", aggregateId: state.id, occurredAt: "2026-01-02T00:00:00.000Z",
        actor: { kind: "service", id: "fixture" }, correlationId: "reliability", classification: ["internal"],
        payload: { type: schema, action: "close", previousVersion: 0, state: closed } };
      assert.equal((await store.append({ event, expectedVersion: 0, idempotencyKey: event.id, idempotencyFingerprint: event.id })).status, "appended");
      store.close();
      store = undefined;
      const first = await read();
      assert.equal(first.tasks, empty.tasks + 1);
      assert.equal(first.features[0].elapsedMs, 86400000);
      assert.equal(JSON.stringify(first).includes("Private text"), false);
      await runtime.close();
      runtime = await startSidecar({ dataRoot: root });
      assert.deepEqual((await read()).features, first.features);
    } finally {
      store?.close();
      await runtime?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  // Builds a registry project used by dashboard ordering cases.
  function project(id, name) {
    return {
      id,
      name,
      organization: "Orchestra",
      environment: "Development",
      dataClassification: "internal",
    };
  }

  // Builds a Jira item with only the fields consumed by the projection.
  function item(overrides) {
    return {
      id: overrides.id,
      version: overrides.version ?? 1,
      title: overrides.title ?? overrides.id,
      level: overrides.level ?? "task",
      state: overrides.state ?? "IN_PROGRESS",
      waitKind: overrides.waitKind ?? "NONE",
      attention: overrides.attention ?? "NORMAL",
      ...(overrides.request === undefined ? {} : { request: overrides.request }),
    };
  }

  // Wraps work items in a stable Jira snapshot.
  function jira(items) {
    return { asOfPosition: "10", truncated: false, items };
  }

  await assertContractCase("UI-140/141 projects every authorized project and server-orders typed attention", () => {
    const result = projectDashboardProjection([
      {
        project: project("project-a", "Alpha"),
        activeRunCount: 2,
        jira: jira([
          item({ id: "task-risk", attention: "AT_RISK", title: "Risk review",
            request: { requestId: "cmd:delivery", title: "Delivery" } }),
          item({ id: "task-input", attention: "NEEDS_INPUT", title: "Choose scope" }),
          item({ id: "task-closed", state: "CLOSED", attention: "BLOCKED" }),
        ]),
      },
      {
        project: project("project-b", "Beta"),
        activeRunCount: 0,
        jira: jira([
          item({ id: "task-blocked", attention: "BLOCKED", title: "Restore worker" }),
          item({ id: "task-approval", waitKind: "APPROVAL", title: "Approve release" }),
        ]),
      },
    ]);

    assert.deepEqual(result.cards.map((card) => ({
      projectId: card.projectId,
      phase: card.phase,
      activeRunCount: card.activeRunCount,
      openWorkItemCount: card.openWorkItemCount,
      attentionCount: card.attentionCount,
      budgetState: card.budgetState,
    })), [
      {
        projectId: "project-a",
        phase: "Delivery",
        activeRunCount: 2,
        openWorkItemCount: 2,
        attentionCount: 2,
        budgetState: "Unavailable",
      },
      {
        projectId: "project-b",
        phase: "No active request",
        activeRunCount: 0,
        openWorkItemCount: 2,
        attentionCount: 2,
        budgetState: "Unavailable",
      },
    ]);
    assert.deepEqual(
      result.queue.map((entry) => ({
        subject: entry.subject,
        groupingKey: entry.groupingKey,
        severity: entry.severity,
        order: entry.order,
        actionable: entry.actionable,
        route: entry.route,
      })),
      [
        {
          subject: "Choose scope",
          groupingKey: "Needs input",
          severity: "warning",
          order: 0,
          actionable: false,
          route: "/project/project-a/item/task-input",
        },
        {
          subject: "Approve release",
          groupingKey: "Approval required",
          severity: "warning",
          order: 1,
          actionable: false,
          route: "/project/project-b/item/task-approval",
        },
        {
          subject: "Restore worker",
          groupingKey: "Blocked",
          severity: "urgent",
          order: 2,
          actionable: false,
          route: "/project/project-b/item/task-blocked",
        },
        {
          subject: "Risk review",
          groupingKey: "Degraded",
          severity: "warning",
          order: 3,
          actionable: false,
          route: "/project/project-a/item/task-risk",
        },
      ],
    );
    assert.equal(result.totalAttentionCount, 4);
  });

  await assertContractCase("UI-104 never turns a Jira approval wait into approval authority", () => {
    const result = projectDashboardProjection([{
      project: project("project-a", "Alpha"),
      activeRunCount: 0,
      jira: jira([
        item({ id: "approval-wait", waitKind: "APPROVAL", attention: "ESCALATED" }),
      ]),
    }]);

    assert.equal(result.queue[0].category, "approval");
    assert.equal(result.queue[0].actionable, false);
    assert.equal(result.queue[0].scope.projectId, "project-a");
  });

  await assertContractCase("ADR-013/UI-104 joins only a real pending approval with its exact decision coordinate", () => {
    const actionHash = `sha256:${"a".repeat(64)}`;
    const requirementActionHash = `sha256:${"d".repeat(64)}`;
    const result = projectDashboardProjection([{
      project: project("project-a", "Alpha"),
      activeRunCount: 0,
      jira: jira([]),
      approvals: [{
        aggregateId: "approval:requirement:1234",
        tenantId: "local",
        projectId: "project-a",
        version: 1,
        status: "PENDING",
        actionHash,
        parkedAction: {
          kind: "acceptRequirementSet",
          requirementSetId: "requirements-1",
          versionId: "requirements-v1",
          expectedVersion: 2,
          semanticDiffHash: `sha256:${"b".repeat(64)}`,
          impactHash: `sha256:${"c".repeat(64)}`,
          actionHash: requirementActionHash,
          subject: "Review Requirement Set version requirements-v1",
          requestedAction: "Accept Requirement Set version requirements-v1",
          evidenceCoordinate: "requirement-review:requirements-1:requirements-v1",
        },
        resourceVersion: 2,
        requesterId: "agent:manager",
        riskClass: "medium",
        policyDecisionRef: "policy:human-requirement-review:v1",
        requestedAt: "2026-08-30T00:00:00.000Z",
        expiresAt: "2026-09-06T00:00:00.000Z",
        timeoutOutcome: "pause",
      }],
    }]);

    assert.equal(result.queue.length, 1);
    assert.equal(result.queue[0].actionable, true);
    assert.equal(result.queue[0].attentionId, "approval:requirement:1234");
    assert.equal(result.queue[0].generation, 1);
    assert.equal(result.queue[0].approval.approvalId, "approval:requirement:1234");
    assert.equal(result.queue[0].approval.actionHash, actionHash);
    assert.equal(result.queue[0].route, "/project/project-a/section/workItems");
  });
}
