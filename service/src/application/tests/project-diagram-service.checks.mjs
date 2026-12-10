/** Checks diagram persistence (ADR-315): expected revisions, exact replay of committed commands, removal, the project limit and tenant scope. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectDiagramService } from "../../../dist/application/index.js";
import { PROJECT_DIAGRAM_LIMITS, ProjectDiagramError, latestProjectDiagrams, parseProjectDiagramDocument, projectDiagramAggregateId } from "../../../dist/domain/index.js";
import { FakeEventStore, FakeProjectDiagramFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed diagram rejection. */
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ProjectDiagramError && error.code === code, code);
}

/** Verifies the service over the conformance event store. */
export async function verifyContract() {
  const diagrams = new FakeProjectDiagramFactory();
  const agent = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "agent:lead" },
    correlationId: "correlation:diagram", classification: ["internal"] };
  const human = { ...agent, actor: { kind: "human", id: "human:owner" } };

  /** A service over a fresh store with a minute-stepping clock, listing from the project feed. */
  function fixture(events = new FakeEventStore()) {
    let minute = 0;
    let eventId = 0;
    return {
      events,
      service: new ProjectDiagramService({
        events,
        clock: { now: () => `2026-09-29T10:${String(minute++).padStart(2, "0")}:00.000Z` },
        eventIds: { nextId: () => `event:diagram:${eventId += 1}` },
        digest: (value) => createHash("sha256").update(value).digest("hex"),
        list: async (tenantId, projectId) => latestProjectDiagrams((await events.readProjectFeed({ tenantId, projectId, limit: 1000 })).events, projectId),
      }),
    };
  }
  const document = (value) => parseProjectDiagramDocument(value);

  await assertContractCase("UI-172: the first save creates a diagram; each later save needs its current revision", async () => {
    const { service } = fixture();
    assert.equal(await service.read("tenant-1", "project-1", "bug-report"), undefined);
    const created = await service.save({ name: "bug-report", expectedRevision: 0, document: document(diagrams.bugReportFlow()), idempotencyKey: "save-1" }, agent);
    assert.deepEqual([created.status, created.action, created.state.version, created.state.aggregateId, created.state.savedBy],
      ["appended", "saved", 1, projectDiagramAggregateId("project-1", "bug-report"), { kind: "agent", id: "agent:lead" }]);
    await rejects(service.save({ name: "bug-report", expectedRevision: 0, document: document(diagrams.requestFlow()), idempotencyKey: "save-2" }, agent),
      "DIAGRAM_REVISION_CONFLICT");
    const edited = await service.save({ name: "bug-report", expectedRevision: 1, document: document(diagrams.bugReportFlow({ title: "Bug report, v2" })),
      idempotencyKey: "save-2" }, agent);
    assert.equal(edited.state.version, 2);
    assert.deepEqual(await service.read("tenant-1", "project-1", "bug-report"), edited.state);
    // Earlier revisions stay readable.
    assert.equal((await service.read("tenant-1", "project-1", "bug-report", 1)).document.title, "Bug report flow");
    assert.equal(await service.read("tenant-1", "project-1", "bug-report", 9), undefined);
    await rejects(service.read("tenant-1", "project-1", "bug-report", 0), "DIAGRAM_REVISION_INVALID");
    await service.save({ name: "ideas", expectedRevision: 0, document: document(diagrams.productIdeasMap()), idempotencyKey: "save-3" }, human);
    assert.deepEqual((await service.list("tenant-1", "project-1")).map(({ name }) => name), ["ideas", "bug-report"]);
    assert.deepEqual(await service.list("tenant-1", "project-2"), []);
    assert.equal(await service.read("tenant-2", "project-1", "ideas"), undefined);
  });

  await assertContractCase("UI-172/NFR-REL-001: a retried command returns its committed result, and a reused key with other content conflicts", async () => {
    const { service } = fixture();
    const command = { name: "bug-report", expectedRevision: 0, document: document(diagrams.bugReportFlow()), idempotencyKey: "save-1" };
    const first = await service.save(command, agent);
    await service.save({ ...command, expectedRevision: 1, document: document(diagrams.requestFlow()), idempotencyKey: "save-2" }, agent);
    const replay = await service.save(command, agent);
    assert.equal(replay.status, "deduplicated");
    assert.deepEqual(replay.state, first.state);
    await rejects(service.save({ ...command, document: document(diagrams.productIdeasMap()) }, agent), "DIAGRAM_IDEMPOTENCY_CONFLICT");
  });

  await assertContractCase("UI-172: removal needs the current revision, and a removed diagram is drawn again from revision 0", async () => {
    const { service } = fixture();
    await service.save({ name: "scratch", expectedRevision: 0, document: document(diagrams.requestFlow()), idempotencyKey: "save-1" }, agent);
    await rejects(service.remove({ name: "scratch", expectedRevision: 2, idempotencyKey: "remove-1" }, human), "DIAGRAM_REVISION_CONFLICT");
    await rejects(service.remove({ name: "missing", expectedRevision: 0, idempotencyKey: "remove-0" }, human), "DIAGRAM_NOT_FOUND");
    const removed = await service.remove({ name: "scratch", expectedRevision: 1, idempotencyKey: "remove-1" }, human);
    assert.deepEqual([removed.action, removed.state.version, removed.state.document], ["removed", 2, undefined]);
    assert.equal(await service.read("tenant-1", "project-1", "scratch"), undefined);
    assert.deepEqual(await service.list("tenant-1", "project-1"), []);
    assert.deepEqual((await service.remove({ name: "scratch", expectedRevision: 1, idempotencyKey: "remove-1" }, human)).status, "deduplicated");
    await rejects(service.save({ name: "scratch", expectedRevision: 2, document: document(diagrams.requestFlow()), idempotencyKey: "save-2" }, agent),
      "DIAGRAM_REVISION_CONFLICT");
    const again = await service.save({ name: "scratch", expectedRevision: 0, document: document(diagrams.bugReportFlow()), idempotencyKey: "save-3" }, agent);
    assert.equal(again.state.version, 3);
  });

  await assertContractCase("UI-172: a diagram's history names its saved revisions, newest first, without its removals", async () => {
    const { service } = fixture();
    assert.deepEqual(await service.history("tenant-1", "project-1", "ideas"), []);
    await service.save({ name: "ideas", expectedRevision: 0, document: document(diagrams.productIdeasMap()), idempotencyKey: "save-1" }, agent);
    await service.save({ name: "ideas", expectedRevision: 1, document: document(diagrams.productIdeasMap({ title: "Product ideas, redone" })),
      idempotencyKey: "save-2" }, agent);
    await service.remove({ name: "ideas", expectedRevision: 2, idempotencyKey: "remove-1" }, human);
    await service.save({ name: "ideas", expectedRevision: 0, document: document(diagrams.productIdeasMap({ title: "Product ideas, again" })),
      idempotencyKey: "save-3" }, human);
    // Each saved revision can be opened again.
    assert.deepEqual(await service.history("tenant-1", "project-1", "ideas"), [
      { revision: 4, title: "Product ideas, again", savedAt: "2026-09-29T10:03:00.000Z", savedBy: "human" },
      { revision: 2, title: "Product ideas, redone", savedAt: "2026-09-29T10:01:00.000Z", savedBy: "agent" },
      { revision: 1, title: "Product ideas", savedAt: "2026-09-29T10:00:00.000Z", savedBy: "agent" },
    ]);
    assert.equal((await service.read("tenant-1", "project-1", "ideas", 2)).document.title, "Product ideas, redone");
    assert.deepEqual(await service.history("tenant-2", "project-1", "ideas"), []);
    assert.deepEqual(await service.history("tenant-1", "project-2", "ideas"), []);
  });

  await assertContractCase("UI-172: a project holds at most 50 diagrams; replacing one does not count", async () => {
    const { service } = fixture();
    for (let index = 0; index < PROJECT_DIAGRAM_LIMITS.diagrams; index += 1) {
      await service.save({ name: `d-${index}`, expectedRevision: 0, document: document(diagrams.requestFlow()), idempotencyKey: `save-${index}` }, agent);
    }
    await rejects(service.save({ name: "one-more", expectedRevision: 0, document: document(diagrams.requestFlow()), idempotencyKey: "save-more" }, agent),
      "DIAGRAM_LIMIT_REACHED");
    assert.equal((await service.save({ name: "d-0", expectedRevision: 1, document: document(diagrams.bugReportFlow()), idempotencyKey: "save-again" }, agent))
      .state.version, 2);
    await rejects(service.save({ name: "d-1", expectedRevision: 1, document: document(diagrams.bugReportFlow()), idempotencyKey: "save-x" },
      { ...agent, actor: { kind: "system", id: "orchestra" } }), "DIAGRAM_ACTOR_INVALID");
  });
}
