// Verifies output selection, custody reads, optimistic concurrency, and crash recovery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectOutputService, readProjectOutputSelection } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { FakeEventStore, FakeProjectOutputCustody } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const NOW = "2026-09-12T00:00:00.000Z";

/** Hash fixture identities with the same shape as production digests. */
const digest = (value) => createHash("sha256").update(value).digest("hex");

/** Run the output-selection contract against both in-memory and SQLite event stores. */
export async function verifyContract() {
  for (const backend of ["fake", "sqlite"]) await assertContractCase(`ADR-173/PM-134: exact output selection, concurrent writes and lost acknowledgement (${backend})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-output-selection-"));
    let events = backend === "fake" ? new FakeEventStore() : new SqliteEventStore({ dbPath: join(directory, "events.db") });
    const custody = new FakeProjectOutputCustody();
    const tasks = new Map();
    let ordinal = 0, active = true, beforeAppend, afterAppend;
    const eventPort = {
      loadAggregate: (input) => events.loadAggregate(input),
      readIdempotencyReceipt: (input) => events.readIdempotencyReceipt(input),

      // Hooks bracket the atomic append to reproduce authority loss and lost acknowledgements.
      async appendWithPreconditions(...args) {
        await beforeAppend?.();
        const result = await events.appendWithPreconditions(...args);
        await afterAppend?.(result);
        return result;
      },
    };

    /** Recreate the service around shared durable adapters to simulate process restarts. */
    const service = () => new ProjectOutputService({ events: eventPort, custody, clock: { now: () => NOW },
      ids: { nextId: () => `event:${++ordinal}` }, digest,
      readTask: async (tenant, project, id) => tenant === "tenant" && project === "project" ? structuredClone(tasks.get(id)) : undefined });

    /** Seed one closed Task submission and its staged output revision. */
    const seed = async (name) => {
      const revision = name.repeat(64), id = `task:${name}`, submissionId = `submission:${digest(name)}`;
      const task = { id, tenantId: "tenant", projectId: "project", kind: "implementation", version: 1, lifecycle: "CLOSED",
        titleRef: `title:${name}`, classification: ["internal"], reconciliationRequired: false,
        resolutions: [{ code: "COMPLETED" }], submissions: [{ id: submissionId, submittedAt: NOW, submittedBy: { kind: "agent", id: `agent:${name}` },
          artifactRefs: [`artifact:project-output-revision:${name === "a" ? revision.slice(0, 32) : revision}`] }] };
      tasks.set(id, task);
      await events.append({ expectedVersion: 0, idempotencyKey: `seed:${name}`, idempotencyFingerprint: name,
        event: { id: `event:seed:${name}`, schema: "orchestra.workItem.created.v1", tenantId: "tenant", projectId: "project",
          aggregateType: "workItem", aggregateId: id, occurredAt: NOW, actor: { kind: "human", id: "human" },
          correlationId: `seed:${name}`, classification: ["internal"], payload: {} } });
      custody.stage("project", { revision, files: [`${name}.csv`], root: `/private/${revision}` });
      return { clientRef: name, action: "promoteOutput", workItemId: id, submissionId, outputRevision: revision,
        expectedTaskVersion: 1, expectedOutputVersion: 0, expectedOutputRevision: null, reason: `Select result ${name}.` };
    };

    /** Submit a human or Project Lead promotion command with exact idempotency identity. */
    const promote = (command, key = command.clientRef, overrides = {}) => service().promote({ tenantId: "tenant", projectId: "project",
      actor: { kind: "user", id: "human" }, correlationId: key, idempotencyKey: `promote:${key}`, command,
      assertCurrent: () => { if (!active) throw new Error("PROJECT_INACTIVE"); }, ...overrides });
    try {
      const a = await seed("a"), b = await seed("b"), c = await seed("c");
      custody.failNext("revision", "PROJECT_OUTPUT_REVISION_CHANGED");
      const context = await service().context("tenant", "project", [...tasks.keys()]);
      assert.equal(context.submissions.length, 3);
      assert.deepEqual(context.submissions.find(entry => entry.workItemId === a.workItemId).files, ["a.csv"]);
      assert.equal(custody.observations.filter(entry => entry.operation === "revision").length, 0,
        "ADR-224: saved output summaries never verify delivered bytes");
      await assert.rejects(service().read("tenant", "project", a), /PROJECT_OUTPUT_REVISION_CHANGED/u,
        "explicit file access still validates the actual output");
      const recordedRevision = custody.recordedRevision;
      custody.recordedRevision = undefined;
      const legacyContext = await service().context("tenant", "project", [...tasks.keys()]);
      assert.equal(legacyContext.truncated, true, "unresolved legacy short IDs are not guessed");
      assert.equal(legacyContext.submissions.length, 2);
      assert.ok(legacyContext.submissions.every(entry => entry.filesUnavailable && entry.files.length === 0));
      custody.recordedRevision = recordedRevision;
      assert.ok(context.submissions.every(({ accepted }) => accepted));
      assert.deepEqual(context.current, { version: 0, revision: null });
      assert.equal(await readProjectOutputSelection(events, "tenant", "project"), undefined);
      assert.deepEqual((await service().read("tenant", "project", a)).files, ["a.csv"]);
      assert.equal(custody.observations.at(-1).purpose, "files");
      const reads = custody.observations.length;
      await assert.rejects(service().read("tenant", "other", a), /NOT_FOUND/u);
      await assert.rejects(service().read("tenant", "project", { ...a, submissionId: b.submissionId }), /NOT_FOUND/u);
      await assert.rejects(service().read("tenant", "project", { ...a, outputRevision: b.outputRevision }), /NOT_FOUND/u);
      assert.equal(custody.observations.length, reads, "uncommitted/cross-project references never reach custody");
      await assert.rejects(promote(a, "consultant", { actor: { kind: "agent", id: "consultant" }, projectLeadId: "lead" }), /FORBIDDEN/u);
      await assert.rejects(promote(a, "service", { actor: { kind: "service", id: "sidecar" } }), /FORBIDDEN/u);
      await assert.rejects(promote(a, "unknown", { actor: { kind: "unknown", id: "human" } }), /FORBIDDEN/u);

      const duplicates = await Promise.all([promote(a), promote(a)]);
      assert.equal(custody.observations.findLast(entry => entry.operation === "revision").purpose, "snapshot",
        "a promoted workspace baseline must fit the capture budget");
      assert.deepEqual(duplicates[0], duplicates[1]);
      assert.equal(duplicates[0].version, 1);
      assert.equal((await events.loadAggregate({ tenantId: "tenant", aggregateType: "project_output_selection", aggregateId: "project" }))[0].actor.kind, "user", "retain the authenticated desktop human actor");
      assert.equal((await service().head("tenant", "project")).revision, a.outputRevision);
      await assert.rejects(promote({ ...a, reason: "Changed" }), /IDEMPOTENCY_CONFLICT/u);
      await assert.rejects(promote(b, "stale"), /PROMOTION_CONFLICT/u);
      const competing = [b, c].map((command) => ({ ...command, expectedOutputVersion: 1, expectedOutputRevision: a.outputRevision }));
      const race = await Promise.allSettled(competing.map((command) => promote(command)));
      assert.equal(race.filter(({ status }) => status === "fulfilled").length, 1);
      assert.equal(race.filter(({ status }) => status === "rejected").length, 1);
      const selected = await service().head("tenant", "project");
      assert.equal(selected.version, 2);
      assert.equal((await promote(a)).version, 1, "an old acknowledgement is replayed, never reselected");
      assert.deepEqual(await service().head("tenant", "project"), selected);

      const next = { ...a, expectedOutputVersion: 2, expectedOutputRevision: selected.revision };
      beforeAppend = () => { active = false; };
      await assert.rejects(promote(next, "revoked"), /PROJECT_INACTIVE/u);
      beforeAppend = undefined; active = true;
      assert.deepEqual(await service().head("tenant", "project"), selected);
      tasks.get(a.workItemId).reconciliationRequired = true;
      await assert.rejects(promote(next, "reconciliation"), /NOT_ACCEPTED/u);
      tasks.get(a.workItemId).reconciliationRequired = false;
      tasks.get(a.workItemId).lifecycle = "IN_PROGRESS";
      await assert.rejects(promote(next, "reopened"), /NOT_ACCEPTED/u);
      tasks.get(a.workItemId).lifecycle = "CLOSED";

      beforeAppend = async () => {
        beforeAppend = undefined;
        await events.append({ expectedVersion: 1, idempotencyKey: "task-race", idempotencyFingerprint: "task-race",
          event: { id: "event:task-race", schema: "orchestra.workItem.updated.v1", tenantId: "tenant", projectId: "project",
            aggregateType: "workItem", aggregateId: a.workItemId, occurredAt: NOW, actor: { kind: "human", id: "human" },
            correlationId: "task-race", classification: ["internal"], payload: {} } });
        tasks.get(a.workItemId).version = 2;
      };
      await assert.rejects(promote(next, "task-race"), /PROMOTION_CONFLICT/u);
      assert.deepEqual(await service().head("tenant", "project"), selected);

      const durable = { ...next, expectedTaskVersion: 2 };
      afterAppend = () => { afterAppend = undefined; throw new Error("ACK_LOST_AFTER_COMMIT"); };
      await assert.rejects(promote(durable, "crash"), /ACK_LOST/u);
      if (backend === "sqlite") { events.close(); events = new SqliteEventStore({ dbPath: join(directory, "events.db") }); }
      const recovered = await promote(durable, "crash");
      assert.equal(recovered.version, 3);
      assert.deepEqual(await service().head("tenant", "project"), recovered);
      assert.equal((await events.loadAggregate({ tenantId: "tenant", aggregateType: "project_output_selection", aggregateId: "project" })).length, 3);
      const head = { ...b, expectedOutputVersion: 3, expectedOutputRevision: recovered.revision };
      assert.equal((await promote(head, "lead", { actor: { kind: "agent", id: "lead" }, projectLeadId: "lead" })).version, 4);
      assert.equal((await promote({ ...c, expectedOutputVersion: 4, expectedOutputRevision: b.outputRevision }, "human-alias", { actor: { kind: "human", id: "human" } })).version, 5);
    } finally { events.close?.(); await rm(directory, { recursive: true, force: true }); }
  });
}
