import assert from "node:assert/strict";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EVENT_STORE_SCHEMA } from "../../service/dist/infrastructure/event-store/append.js";
import { createWorkItem } from "../../service/dist/domain/index.js";
import { projectRoomChannelId } from "../../service/dist/composition/sidecar/project-room.js";
import { benchmark } from "../benchmark-activation.mjs";

const project = "private-project";
const baseline = resolve(import.meta.dirname, "../../service/dist");

test("invalid bounds fail before opening storage or loading a service", async () => {
  for (const options of [{ rounds: 0 }, { rounds: 21 }, { position: 0 }, { position: 1.5 }]) {
    await assert.rejects(benchmark({ project, database: "missing", baseline: "missing", ...options }),
      { benchmarkCode: "INVALID_ARGUMENTS" });
  }
});

test("activation uses pinned, local heads with no writes, even across pages and newer channel checkpoints", async t => {
  const database = join(tmpdir(), "orchestra-activation-" + randomUUID() + ".db");
  const db = new DatabaseSync(database);
  t.after(() => unlink(database));
  const at = "2026-01-01T00:00:00.000Z";
  let sequence = 0, position;
  try {
    db.exec(EVENT_STORE_SCHEMA + "BEGIN");
    const insert = db.prepare(`INSERT INTO domain_events
      (id, global_seq, tenant_id, aggregate_type, aggregate_id, aggregate_sequence, project_id, project_position, schema,
       occurred_at, recorded_at, actor, correlation_id, classification, payload)
      VALUES (?, ?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, '{}', 'test', '[]', ?)`);
    function event(kind, id, version, payload, projectId = project) {
      insert.run("e" + ++sequence, sequence, kind, id, version, projectId, sequence, payload.type, at, at, JSON.stringify(payload));
    }
    const command = (id, version, status, projectId) => event("manager_hierarchy_command", id, version,
      { type: "orchestra.manager-hierarchy-command.changed.v1", snapshot: { commandId: id, projectId: projectId ?? project,
        status, acceptedAt: at, completedStepIds: ["work-item:" + id], command: { tenantId: "local",
          managerId: "private-manager", sourceMessageId: id, decision: { title: "private-command" }, attachments: [],
          executionPolicy: "orchestra-owner-submission-v1", projectId: projectId ?? project }, version } }, projectId);
    const channelId = projectRoomChannelId("local", project);
    const checkpoint = version => event("work_item_channel", channelId, version, {
      type: "orchestra.channel.checkpoint.v2",
      checkpoint: { tenantId: "local", projectId: project, workItemId: "project-room", channelId,
        legalHold: false, version, members: ["local-user"], aclGeneration: 1,
        messages: Array.from({ length: version }, (_, index) => ({ messageId: "m" + index, committedAt: at,
          authorId: "local-user", authorKind: "human", aclGeneration: 1, deliveredMemberIds: ["local-user"],
          body: "private-body", contentHash: "private-hash" })) },
    });
    event("project_registry", "projects:local-user", 1, { type: "registry", project: { id: project,
      team: { manager: { id: "private-manager" }, consultants: [] } } }, "registry");
    command("other", 1, "completed", "other-project");
    for (let i = 0; i < 513; i++) command("cmd" + i, 1, "accepted");
    command("cmd0", 2, "completed");
    command("missing", 1, "completed");
    const created = createWorkItem({ tenantId: "local", projectId: project, id: "cmd0", key: "TASK-1",
      workspaceId: "workspace", titleRef: "title:private-title", descriptionRef: "description:private-description",
      kind: "implementation", priority: "P1", readyPolicyVersionId: "ready", donePolicyVersionId: "done",
      classification: ["internal"], aclSnapshotId: "acl", retentionPolicyId: "retention", originRef: "manager-command" });
    event("workItem", "cmd0", 1, created);
    event("workItem", "cmd0", 2, { ...created, action: "close", previousVersion: 1, state: { ...created.state,
      version: 2, lifecycle: "CLOSED", resolutionGeneration: 1, resolutions: [{ generation: 1, code: "COMPLETED",
        summaryRef: "result:private-result", evidenceIds: [], checkVersions: {}, resolvedAt: at, policyDecisionId: "policy",
        proposedBy: { kind: "agent", id: "owner" }, verifiedBy: { kind: "agent", id: "owner" } }] } });
    checkpoint(1);
    event("manager_attention", "notice", 1, { type: "orchestra.manager-attention.changed.v1", snapshot: {
      sourceId: "private-source", sourceKind: "humanMessage", status: "pending" } });
    for (let i = 0; i < 4; i++) event("agent-public-activity-observation", "activity" + i, 1, { type: "activity" });
    position = sequence;
    checkpoint(2);
    command("cmd1", 2, "completed");
    event("manager_attention", "notice", 2, { type: "orchestra.manager-attention.changed.v1", snapshot: {
      sourceId: "private-source", sourceKind: "humanMessage", status: "consumed" } });
    db.exec("COMMIT");
  } finally { db.close(); }
  const before = await readFile(database);
  const report = await benchmark({ project, database, baseline, rounds: 2, position });
  assert.equal(report.asOfPosition, position);
  assert.doesNotMatch(JSON.stringify(report), /private-|other-project|orchestra-activation-/u);
  for (const { steps, totalMs, subsequentHistoryMs } of [report.before, report.current]) {
    assert.equal(totalMs.count, 2);
    assert.equal(steps.projectCommands.results, 514);
    assert.equal(steps.completedCommands.results, 2);
    assert.equal(steps.pendingCommands.results, 512);
    assert.equal(steps.pendingAttention.results, 1);
    assert.equal(steps.settleClosed.closedGroups, 1);
    assert.equal(steps.settleClosed.results, 1);
    assert.equal(steps.settleClosed.excludedGroups, 1);
    assert.equal(steps.settleClosed.itemReads, 0);
    assert.equal(steps.channel.results, 1);
    assert.equal(steps.warmSnapshot.decoded, 0);
    assert.equal(subsequentHistoryMs.results, steps.warmSnapshot.results + 3);
  }
  await assert.rejects(benchmark({ project: "unknown", database, baseline, rounds: 1 }), { benchmarkCode: "PROJECT_NOT_FOUND" });
  assert.deepEqual(await readFile(database), before);
});
