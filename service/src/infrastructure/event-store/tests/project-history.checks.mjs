/** ADR-353: one project's history reads as of a fixed point with its receipts and restores exactly, in one transaction, on another store. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { FakeEventStore } from "../../../../../testkit/src/fake-event-store.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const TENANT = "tenant-a";
let sequence = 0;

/** Append one event; `projectId` and `runId` are optional, like the real drafts. */
async function append(store, { type, id, projectId, runId, expectedVersion, payload = {} }) {
  sequence += 1;
  const result = await store.append({
    idempotencyKey: `key-${sequence}`, idempotencyFingerprint: `fingerprint-${sequence}`, expectedVersion,
    event: {
      id: `event-${sequence}`, schema: "orchestra.test.event.v1", tenantId: TENANT, aggregateType: type, aggregateId: id,
      ...(projectId === undefined ? {} : { projectId }), ...(runId === undefined ? {} : { runId }),
      occurredAt: `2026-10-05T00:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
      actor: { kind: "human", id: "local-human" }, correlationId: `correlation-${sequence}`, classification: ["internal"], payload,
    },
  });
  assert.equal(result.status, "appended");
  return result.event;
}

/** Read every page of a project's history. */
async function readAll(store, projectId, limit = 2) {
  const first = await store.readProjectHistory({ tenantId: TENANT, projectId, limit });
  if (first.status !== "page") return first;
  const events = [...first.events];
  let page = first;
  while (page.nextAfter !== undefined && page.events.length === limit) {
    page = await store.readProjectHistory({ tenantId: TENANT, projectId, asOf: first.asOf, after: page.nextAfter, limit });
    assert.equal(page.status, "page");
    events.push(...page.events);
  }
  return { status: "page", asOf: first.asOf, events };
}

/** The stores under test, each with a cleanup. */
function stores(t) {
  return [
    ["SQLite", () => {
      const root = mkdtempSync(join(tmpdir(), "orchestra-history-"));
      const opened = [];
      t.after(() => {
        for (const store of opened) store.close();
        rmSync(root, { recursive: true, force: true });
      });
      let count = 0;
      return () => {
        count += 1;
        const store = new SqliteEventStore({ dbPath: join(root, `store-${count}.db`), clock: { now: () => "2026-10-05T12:00:00.000Z" } });
        opened.push(store);
        return store;
      };
    }],
    ["testkit fake", () => () => new FakeEventStore()],
  ];
}

/** A source project with feed events, a mixed aggregate, a run, an unowned grant and another project's events. */
async function seed(store) {
  await append(store, { type: "registry", id: "local-human", expectedVersion: 0 });
  await append(store, { type: "plan", id: "plan-p", projectId: "project-p", expectedVersion: 0, payload: { step: 1 } });
  await append(store, { type: "plan", id: "plan-q", projectId: "project-q", expectedVersion: 0 });
  await append(store, { type: "workItem", id: "task-1", projectId: "project-p", expectedVersion: 0 });
  await append(store, { type: "activity", id: "tool-1", projectId: "project-p", runId: "task-tools:task-1", expectedVersion: 0 });
  await append(store, { type: "plan", id: "plan-p", projectId: "project-p", expectedVersion: 1, payload: { step: 2 } });
  await append(store, { type: "mixed", id: "mixed-p", projectId: "project-p", expectedVersion: 0 });
  await append(store, { type: "mixed", id: "mixed-p", expectedVersion: 1 });
  await append(store, { type: "activity", id: "tool-2", projectId: "project-p", runId: "task-tools:task-1", expectedVersion: 0 });
  await append(store, { type: "task_token_budget", id: "project-p:task-1", expectedVersion: 0 });
  await append(store, { type: "task_token_budget", id: "project-q:task-9", expectedVersion: 0 });
  await append(store, { type: "check_output", id: "output-1", expectedVersion: 0 });
}

/** Verify snapshot paging, ownership refusals, exact restoration and all-or-nothing import on both stores. */
export async function verifyContract() {
  await assertContractCase("ADR-353: a project's history pages in commit order as of the first page, with receipts", async (t) => {
    for (const [name, factory] of stores(t)) {
      const open = factory();
      const store = open();
      await seed(store);
      const first = await store.readProjectHistory({ tenantId: TENANT, projectId: "project-p", limit: 3 });
      assert.equal(first.status, "page", name);
      await append(store, { type: "plan", id: "plan-p", projectId: "project-p", expectedVersion: 2, payload: { step: 3 } });
      const all = [...first.events];
      let page = first;
      while (page.nextAfter !== undefined && page.events.length === 3) {
        page = await store.readProjectHistory({ tenantId: TENANT, projectId: "project-p", asOf: first.asOf, after: page.nextAfter, limit: 3 });
        all.push(...page.events);
      }
      assert.deepEqual(all.map(({ event }) => [event.aggregate.type, event.aggregate.id, event.aggregate.sequence]), [
        ["plan", "plan-p", 1], ["workItem", "task-1", 1], ["activity", "tool-1", 1], ["plan", "plan-p", 2],
        ["mixed", "mixed-p", 1], ["mixed", "mixed-p", 2], ["activity", "tool-2", 1],
      ], `${name}: feed events and the mixed aggregate's unpositioned event, never later events or another project's`);
      assert.equal(all[5].event.projectFeed, undefined, `${name}: an unpositioned event stays unpositioned`);
      assert.deepEqual(all.map(({ event }) => event.projectFeed?.position), ["1", "2", "3", "4", "5", undefined, "6"]);
      for (const { event, receipts } of all) {
        assert.equal(receipts.length, 1, name);
        const replay = await store.readIdempotencyReceipt({ tenantId: TENANT, aggregateType: event.aggregate.type,
          aggregateId: event.aggregate.id, ...receipts[0] });
        assert.equal(replay.status, "deduplicated", name);
        assert.equal(replay.event.id, event.id);
      }
      const extras = await store.readAggregateHistory({ tenantId: TENANT, projectId: "project-p", asOf: first.asOf,
        aggregates: [{ aggregateType: "check_output", aggregateId: "output-1" }],
        prefixes: [{ aggregateType: "task_token_budget", prefix: "project-p:" }] });
      assert.equal(extras.status, "events", name);
      assert.deepEqual(extras.events.map(({ event }) => event.aggregate.id), ["project-p:task-1", "output-1"], name);
      assert.ok(extras.events.every(({ receipts }) => receipts.length === 1), name);
      await assert.rejects(store.readProjectHistory({ tenantId: TENANT, projectId: "project-p", limit: 0 }), TypeError);
      await assert.rejects(store.readAggregateHistory({ tenantId: TENANT, projectId: "project-p", asOf: first.asOf, aggregates: [],
        prefixes: [{ aggregateType: "task_token_budget", prefix: " " }] }), TypeError);
    }
  });

  await assertContractCase("ADR-353: an aggregate or run that also holds another project's events is refused", async (t) => {
    for (const [name, factory] of stores(t)) {
      const open = factory();
      const aggregateShared = open();
      await append(aggregateShared, { type: "channel", id: "shared", projectId: "project-p", expectedVersion: 0 });
      await append(aggregateShared, { type: "channel", id: "shared", projectId: "project-q", expectedVersion: 1 });
      assert.deepEqual(await aggregateShared.readProjectHistory({ tenantId: TENANT, projectId: "project-p", limit: 10 }),
        { status: "shared", reason: "aggregate" }, name);
      const runShared = open();
      await append(runShared, { type: "activity", id: "a", projectId: "project-p", runId: "run-1", expectedVersion: 0 });
      await append(runShared, { type: "activity", id: "b", projectId: "project-q", runId: "run-1", expectedVersion: 0 });
      assert.deepEqual(await runShared.readProjectHistory({ tenantId: TENANT, projectId: "project-p", limit: 10 }),
        { status: "shared", reason: "run" }, name);
      const page = await runShared.readProjectHistory({ tenantId: TENANT, projectId: "project-z", limit: 10 });
      assert.deepEqual(await runShared.readAggregateHistory({ tenantId: TENANT, projectId: "project-z", asOf: page.asOf,
        aggregates: [{ aggregateType: "activity", aggregateId: "a" }] }), { status: "shared", reason: "aggregate" }, name);
    }
  });

  await assertContractCase("ADR-353: a restored history keeps sequences, positions and receipts, and continues where it left off", async (t) => {
    for (const [name, factory] of stores(t)) {
      const open = factory();
      const source = open();
      await seed(source);
      const history = await readAll(source, "project-p");
      const extras = await source.readAggregateHistory({ tenantId: TENANT, projectId: "project-p", asOf: history.asOf, aggregates: [],
        prefixes: [{ aggregateType: "task_token_budget", prefix: "project-p:" }] });
      const events = [...history.events, ...extras.events];
      const target = open();
      await append(target, { type: "registry", id: "someone-else", expectedVersion: 0 });
      await append(target, { type: "plan", id: "plan-other", projectId: "project-other", expectedVersion: 0 });
      const registryEntry = {
        idempotencyKey: "archive-import:digest", idempotencyFingerprint: "archive-import", expectedVersion: 1,
        event: { id: "registry-import", schema: "orchestra.test.event.v1", tenantId: TENANT, aggregateType: "registry", aggregateId: "someone-else",
          occurredAt: "2026-10-05T12:00:00.000Z", actor: { kind: "human", id: "local-human" }, correlationId: "import",
          classification: ["internal"], payload: { imported: "project-p" } },
      };
      const arrival = { ...registryEntry, idempotencyKey: "arrival", expectedVersion: 2,
        event: { ...registryEntry.event, id: "arrival-event", aggregateType: "plan", aggregateId: "plan-p", projectId: "project-p", payload: { arrival: true } } };
      const result = await target.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events, then: [registryEntry, arrival] });
      assert.equal(result.status, "imported", `${name}: ${JSON.stringify(result)}`);
      assert.equal(result.events, events.length);
      assert.deepEqual(result.appended.map(({ id }) => id), ["registry-import", "arrival-event"]);
      assert.equal(result.appended[1].projectFeed.position, "7", `${name}: arrival changes follow the restored feed`);
      assert.equal(result.appended[1].aggregate.sequence, 3);
      const feed = await target.readProjectFeed({ tenantId: TENANT, projectId: "project-p", limit: 100 });
      assert.deepEqual(feed.events.map(({ id, projectFeed }) => [id, projectFeed.position]),
        [...history.events.filter(({ event }) => event.projectFeed !== undefined).map(({ event }) => [event.id, event.projectFeed.position]),
          ["arrival-event", "7"]], name);
      for (const { event, receipts } of events) {
        const stored = (await target.loadAggregate({ tenantId: TENANT, aggregateType: event.aggregate.type, aggregateId: event.aggregate.id }))
          .find(({ aggregate }) => aggregate.sequence === event.aggregate.sequence);
        assert.deepEqual({ ...stored, recordedAt: event.recordedAt }, event, `${name}: ${event.id} restored exactly`);
        assert.equal(stored.recordedAt, event.recordedAt, `${name}: the original recorded time stays`);
        const replay = await target.readIdempotencyReceipt({ tenantId: TENANT, aggregateType: event.aggregate.type, aggregateId: event.aggregate.id, ...receipts[0] });
        assert.equal(replay.status, "deduplicated", `${name}: a replayed command finds its committed outcome`);
      }
      const run = await target.readRunFeed({ tenantId: TENANT, runId: "task-tools:task-1", limit: 10 });
      assert.deepEqual(run.events.map(({ runFeed }) => runFeed.position), ["1", "2"]);
      const next = await append(target, { type: "activity", id: "tool-3", projectId: "project-p", runId: "task-tools:task-1", expectedVersion: 0 });
      assert.equal(next.projectFeed.position, "8");
      assert.equal(next.runFeed.position, "3");
      const mixed = await append(target, { type: "mixed", id: "mixed-p", projectId: "project-p", expectedVersion: 2 });
      assert.equal(mixed.aggregate.sequence, 3, `${name}: restored aggregates continue their sequence`);
      if (name === "SQLite") {
        const claimed = await target.claim({ tenantId: TENANT, consumerId: "c", limit: 100, now: "2026-10-05T12:00:00.000Z", leaseDurationMs: 1000 });
        assert.ok(claimed.every(({ event }) => !events.some((archived) => archived.event.id === event.id)),
          "restored events are already delivered, so nothing runs again");
        assert.ok(claimed.some(({ event }) => event.id === "arrival-event"), "arrival changes are delivered like any append");
      }
      assert.deepEqual(await target.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events, then: [] }),
        { status: "present", reason: "project" }, name);
    }
  });

  await assertContractCase("ADR-353: an import that breaks an invariant or meets existing records commits nothing", async (t) => {
    for (const [name, factory] of stores(t)) {
      const open = factory();
      const source = open();
      await seed(source);
      const { events } = await readAll(source, "project-p", 100);
      const altered = (index, change) => events.map((archived, at) => at === index ? change(structuredClone(archived)) : archived);
      for (const [label, history, reason] of [
        ["tenant", altered(0, (a) => ({ ...a, event: { ...a.event, tenantId: "tenant-b" } })), "tenant"],
        ["project", altered(1, (a) => ({ ...a, event: { ...a.event, projectFeed: { projectId: "project-q", position: "2" } } })), "project"],
        ["sequence gap", altered(3, (a) => ({ ...a, event: { ...a.event, aggregate: { ...a.event.aggregate, sequence: 3 } } })), "sequence"],
        ["position gap", altered(1, (a) => ({ ...a, event: { ...a.event, projectFeed: { projectId: "project-p", position: "9" } } })), "position"],
        ["run gap", altered(6, (a) => ({ ...a, event: { ...a.event, runFeed: { runId: "task-tools:task-1", position: "5" } } })), "run"],
        ["receipt", altered(1, (a) => ({ ...a, receipts: events[0].receipts })), "receipt"],
      ]) {
        const target = open();
        assert.deepEqual(await target.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events: history, then: [] }),
          { status: "invalid", reason }, `${name}: ${label}`);
        assert.equal((await target.readProjectFeed({ tenantId: TENANT, projectId: "project-p", limit: 10 })).events.length, 0);
      }
      // A copy of the history for another project; each kept original collides with what is already here.
      const variant = ({ ids = true, aggregates = true, receipts = true, runs = true }) => events.map(({ event, receipts: kept }) => {
        const copy = structuredClone(event);
        if (ids) copy.id = `${copy.id}-n`;
        if (aggregates) copy.aggregate = { ...copy.aggregate, id: `${copy.aggregate.id}-n` };
        if (copy.projectFeed !== undefined) copy.projectFeed = { ...copy.projectFeed, projectId: "project-n" };
        if (runs && copy.runFeed !== undefined) copy.runFeed = { ...copy.runFeed, runId: `${copy.runFeed.runId}-n` };
        return { event: copy, receipts: kept.map((receipt) => receipts ? { ...receipt, idempotencyKey: `${receipt.idempotencyKey}-n` } : receipt) };
      });
      const occupied = open();
      assert.equal((await occupied.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events, then: [] })).status, "imported");
      assert.equal((await occupied.importProjectHistory({ tenantId: TENANT, projectId: "project-n", events: variant({}), then: [] })).status,
        "imported", `${name}: a fully distinct history imports beside the first`);
      for (const [label, history, reason] of [
        ["event", variant({ ids: false }), "event"],
        ["aggregate", variant({ aggregates: false }), "aggregate"],
        ["receipt", variant({ receipts: false }), "receipt"],
        ["run", variant({ runs: false }), "run"],
      ]) {
        const target = open();
        assert.equal((await target.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events, then: [] })).status, "imported");
        assert.deepEqual(await target.importProjectHistory({ tenantId: TENANT, projectId: "project-n", events: history, then: [] }),
          { status: "present", reason }, `${name}: ${label}`);
        assert.equal((await target.readProjectFeed({ tenantId: TENANT, projectId: "project-n", limit: 10 })).events.length, 0, `${name}: ${label}`);
      }
      const target = open();
      const conflicting = { idempotencyKey: "late", idempotencyFingerprint: "late", expectedVersion: 5,
        event: { id: "late", schema: "s", tenantId: TENANT, aggregateType: "registry", aggregateId: "r", occurredAt: "2026-10-05T00:00:00.000Z",
          actor: { kind: "human", id: "h" }, correlationId: "c", classification: ["internal"], payload: {} } };
      const result = await target.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events, then: [conflicting] });
      assert.deepEqual(result, { status: "appendConflict", index: 0, result: { status: "versionConflict", expectedVersion: 5, actualVersion: 0 } }, name);
      assert.equal((await target.readProjectFeed({ tenantId: TENANT, projectId: "project-p", limit: 10 })).events.length, 0,
        `${name}: a failed follow-up append leaves no restored history`);
      assert.deepEqual(await target.loadAggregate({ tenantId: TENANT, aggregateType: "plan", aggregateId: "plan-p" }), []);
      assert.equal((await target.importProjectHistory({ tenantId: TENANT, projectId: "project-p", events, then: [] })).status, "imported",
        `${name}: nothing of the failed import remains to block a retry`);
    }
  });
}
