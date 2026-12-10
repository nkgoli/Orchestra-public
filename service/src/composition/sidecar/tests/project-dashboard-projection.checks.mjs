// Verifies the project dashboard projection assembled by the sidecar.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
