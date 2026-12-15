/** NFR-SEC-001: project tool approval is explicit, versioned, local to a tenant and project, and revocable. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectToolApproval } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const service = (events, purpose) => new ProjectToolApproval({ events, purpose, now: () => "2026-12-11T11:00:00.000Z", nextId: randomUUID });
const enable = { enabled: true, expectedVersion: 0, idempotencyKey: "first" };
const disable = { enabled: false, expectedVersion: 1, idempotencyKey: "second" };
const conflict = error => error.statusCode === 409 && error.orchestraReasonCode === "PROJECT_TOOL_APPROVAL_CHANGED";

/** Verify a real SQLite restart, including cross-scope key reuse, and exercise invalid state against the shared fake. */
export async function verifyContract() {
  await assertContractCase("NFR-SEC-001: tool consent persists and retired grants stay retired on delayed replay", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-tool-approval-"));
    const dbPath = join(root, "events.db");
    let events = new SqliteEventStore({ dbPath });
    t.after(async () => { events.close(); await rm(root, { recursive: true, force: true }); });
    const approval = service(events);
    const initial = { enabled: false, version: 0 };
    const on = { enabled: true, version: 1 };
    assert.deepEqual(await approval.read("local", "A"), initial);
    assert.deepEqual(await approval.set("local", "A", "human", enable), on);
    assert.deepEqual(await approval.read("local", "B"), initial);
    assert.deepEqual(await approval.read("other", "A"), initial);
    assert.deepEqual(await approval.set("local", "B", "human", enable), on);
    assert.deepEqual(await approval.set("other", "A", "human", enable), on);
    const takeover = service(events, "managerTakeover");
    assert.deepEqual(await takeover.read("local", "A"), initial, "tool approval never authorizes Manager takeover");
    assert.deepEqual(await takeover.set("local", "A", "human", enable), on, "same key, independent grant");
    assert.deepEqual(await takeover.read("local", "B"), initial);
    assert.deepEqual(await takeover.read("other", "A"), initial);
    assert.deepEqual((await events.readProjectFeed({ tenantId: "local", projectId: "A", limit: 1 })).events, []);
    events.close();
    events = new SqliteEventStore({ dbPath });
    const restarted = service(events);
    assert.deepEqual(await restarted.read("local", "A"), on);
    assert.deepEqual(await restarted.set("local", "A", "human", enable), on);
    await assert.rejects(restarted.set("local", "A", "other", enable), conflict);
    await assert.rejects(restarted.set("local", "A", "human", { ...disable, idempotencyKey: "first" }), conflict);
    const off = { enabled: false, version: 2 };
    assert.deepEqual(await restarted.set("local", "A", "human", disable), off);
    assert.deepEqual(await restarted.set("local", "A", "human", enable), off, "old replay must return the current revocation");
    assert.deepEqual(await restarted.read("local", "B"), on);
    assert.deepEqual(await restarted.read("other", "A"), on);
    const saved = service(events, "managerTakeover");
    assert.deepEqual(await saved.read("local", "A"), on, "separate consent survives restart and tool revocation");
    assert.deepEqual(await saved.set("local", "A", "human", disable), off);
    assert.deepEqual(await saved.set("local", "A", "human", enable), off);
    await assert.rejects(saved.set("local", "A", "human", { ...enable, idempotencyKey: "stale" }), /PROJECT_MANAGER_TAKEOVER_CHANGED/u);
  });

  await assertContractCase("NFR-SEC-001: only one of two concurrent commands can commit at a version", async () => {
    const events = new FakeEventStore();
    const outcomes = await Promise.allSettled([enable, { ...disable, expectedVersion: 0 }].map(command =>
      service(events).set("tenant", "project", "human", command)));
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    assert.ok(conflict(outcomes.find(result => result.status === "rejected").reason));
    assert.equal(events.events.length, 1);
    assert.deepEqual(events.events[0].actor, { kind: "human", id: "human" });
    assert.equal(events.events[0].projectFeed, undefined);
  });

  await assertContractCase("NFR-SEC-001: malformed records and copied tool grants cannot authorize Manager takeover", async () => {
    const events = new FakeEventStore();
    await service(events, "managerTakeover").set("local", "A", "human", enable);
    const [grant] = events.events;
    for (const patch of [{ schema: "orchestra.project-tool-approval.v1" }, { actor: { kind: "agent", id: "lead" } },
      { payload: { enabled: "true" } }, { aggregate: { ...grant.aggregate, type: "project_tool_approval" } }, { payload: null }]) {
      const reader = service({ loadAggregate: async () => [{ ...grant, ...patch }] }, "managerTakeover");
      assert.equal((await reader.read("local", "A")).enabled, false);
    }
  });

  await assertContractCase("NFR-SEC-001: malformed state never enables consent or rolls back to an older grant", async () => {
    const events = new FakeEventStore();
    const approval = service(events);
    for (const patch of [{ enabled: "true" }, { expectedVersion: -1 }, { expectedVersion: 0.5 }, { idempotencyKey: " " }])
      await assert.rejects(approval.set("tenant", "project", "human", { ...enable, ...patch }), /PROJECT_TOOL_APPROVAL_INVALID/u);
    assert.equal(events.events.length, 0);
    await approval.set("tenant", "project", "human", enable);
    const [record] = events.events;
    for (const patch of [{ payload: null }, { payload: { enabled: "true" } }, { payload: { enabled: true, other: true } },
      { tenantId: "other" }, { aggregate: { ...record.aggregate, id: "other" } }, { schema: "unsupported" },
      { actor: { kind: "agent", id: "human" } }, { projectFeed: { projectId: "project", position: "1" } }]) {
      const stored = { ...record, ...patch };
      const reader = service({ async loadAggregate(query) { assert.equal(query.limit, 1); return [stored]; } });
      assert.equal((await reader.read("tenant", "project")).enabled, false);
    }
  });
}
