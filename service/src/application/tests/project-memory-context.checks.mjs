// Verifies project-memory selection, provenance, delivery receipts, and visualization.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ProjectMemoryInspectorProjectionService,
  bindProjectMemoryCandidates,
  selectOrchestraObservedMemory,
  selectProjectMemory,
  selectRelevantProjectMemory,
} from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run bounded selection, replay, inspection, fetch, and deliberation contracts. */
export async function verifyContract() {
  await assertContractCase("ADR-219/MEM-101/105: relevant knowledge preserves complete current records within a fixed budget", () => {
    /** Build one selectable memory fact with caller-controlled standing or content. */
    const fact = (id, overrides = {}) => ({ recordId: id, version: 1, origin: "agentRecorded", factKind: "memoryRecord",
      title: "Windows desktop support", content: "Desktop capture is available; browser automation uses Playwright.",
      contentHash: "original-content-hash", governance: "accepted", epistemic: "unverified", trust: "untrusted_data",
      classification: "internal", provenance: { sourceKind: "humanEntry", sourceRef: "source", derivedFrom: [] },
      freshness: "2026-09-17T10:00:00.000Z", ...overrides });
    const report = fact("report", { title: "Windows desktop MCP features", report: { relativePath: "Reports/features.md" } });
    const current = fact("versioned", { version: 2, content: "Current desktop capability." });
    const source = [report, current, fact("versioned", { content: "Stale desktop capability." }),
      fact("removed"), fact("removed", { version: 2, governance: "tombstoned" }),
      fact("quarantined", { trust: "quarantined" }), fact("secret", { classification: "secret" }),
      fact("chat", { factKind: "communication" }), fact("oversized", { content: "desktop".repeat(10000) }),
      fact("unrelated", { title: "Budget", content: "Subscription costs." })];
    const selected = selectRelevantProjectMemory(source, "What Windows desktop MCP features are available?");
    assert.deepEqual(selected.memory.map(item => item.recordId), ["report", "versioned"]);
    assert.deepEqual(selected.memory, [report, current]);
    assert.notEqual(selected.memory[0], report, "delivered values cannot mutate the projection");
    assert.equal(selected.memory[0].contentHash, "original-content-hash");
    assert.equal(selected.selection.deliveredBytes, Buffer.byteLength(JSON.stringify(selected.memory)));
    assert.deepEqual(selectRelevantProjectMemory(source, "").memory, []);
    const task = { id: "task:signup", state: "CLOSED", latestResolution: { code: "COMPLETED" }, evidence: [], checks: [] };
    const choice = fact("registration", { title: "Sign-up decision", content: "Submit by email.", agentKey: "decision.signup",
      provenance: { sourceKind: "humanEntry", sourceRef: "signup", derivedFrom: [task.id] } });
    const recent = fact("recent", { agentKey: "decision.desktop", freshness: "2026-11-03" });
    const brief = (notes, source = task) => selectRelevantProjectMemory(notes, "Desktop setup", undefined,
      new Set(), [source], new Set([task.id])).memory;
    assert.deepEqual(brief([recent, choice]), [choice, recent], "linked decisions survive renaming and outrank incidental words");
    assert.deepEqual(brief([recent, choice, { ...choice, version: 2, governance: "tombstoned" }]), [recent]);
    assert.deepEqual(brief([recent, choice], { ...task, state: "CANCELLED" }), [recent]);
    assert.deepEqual(brief([recent, choice], { ...task, evidence: [{ quarantined: true }] }), [recent]);
    const symbol = fact("camera-control", { title: "updatePondCamera", content: "Uses parseHTTPResponse." });
    const ordinary = fact("unrelated", { title: "Correspondence", content: "CameraRoller" });
    assert.deepEqual(selectRelevantProjectMemory([ordinary, symbol], "pond response").memory, [symbol]);
    assert.deepEqual(selectRelevantProjectMemory([symbol], "updatepondcamera").memory, [symbol]);
    const note = fact("geometry", { title: "Pond camera", content: "Use a fixed origin." });
    assert.deepEqual(selectRelevantProjectMemory([note], "updatePondCamera").memory, [note]);
    assert.deepEqual(selectRelevantProjectMemory([note, { ...note, version: 2, governance: "tombstoned" }], "updatePondCamera").memory, []);
    const accented = fact("unicode", { title: "CAFÉ", content: "年度 摘要" });
    const substring = fact("unrelated", { title: "caféteria", content: "年度別" });
    for (const query of ["café 年度", "café 年度 two three four five six seven eight nine ten"]) {
      assert.deepEqual(selectRelevantProjectMemory([substring, accented], query).memory, [accented]);
    }
    const growth = Array.from({ length: 10000 }, (_, i) => fact(`history:${i}`, {
      title: "Earlier decision", content: "Unrelated project history.",
    }));
    assert.deepEqual(selectRelevantProjectMemory([...source, ...growth], "Windows desktop MCP features").memory, [report, current]);
    const ranked = Array.from({ length: 8 }, (_, i) => fact(`fact:${i}`, { freshness: `2026-09-17T10:00:0${i}.000Z` }));
    const capped = selectRelevantProjectMemory(ranked, "desktop");
    assert.deepEqual(capped.memory.map(item => item.recordId), ["fact:7", "fact:6", "fact:5", "fact:4"]);
    assert.ok(capped.selection.deliveredBytes <= 4096);
    const fat = selectRelevantProjectMemory(ranked.map(item => ({ ...item, content: "desktop ".repeat(200) })), "desktop");
    assert.ok(fat.memory.length > 0 && fat.memory.length < 4);
    assert.ok(fat.selection.deliveredBytes <= 4096);
    const utf8 = selectRelevantProjectMemory([fact("large", { content: "界".repeat(2000) }),
      fact("small", { content: "界".repeat(200) }), fact("quote", { content: '"desktop"\n' })], "desktop");
    assert.deepEqual(utf8.memory.map(item => item.recordId), ["quote", "small"]);
    assert.equal(utf8.selection.deliveredBytes, Buffer.byteLength(JSON.stringify(utf8.memory), "utf8"));
  });

  /** Build the canonical accepted memory snapshot. */
  const memory = (overrides = {}) => ({
    recordId: "memory-1",
    projectId: "project-1",
    version: 2,
    governance: "accepted",
    epistemic: "verified",
    trust: "authorized_data",
    provenance: {
      sourceKind: "humanEntry",
      sourceRef: "message-1",
      derivedFrom: [],
    },
    contentHash: "hash-memory-1",
    content: "Use the exact release checklist.",
    admittedBy: "human-1",
    ...overrides,
  });

  /** Wrap a projection snapshot in a positioned project-feed event. */
  const event = ({
    id,
    aggregateType,
    aggregateId,
    projectId = "project-1",
    position,
    payload,
    occurredAt = "2026-08-30T10:00:00.000Z",
  }) => ({
    id,
    schema: "test.v1",
    tenantId: "local",
    aggregate: { type: aggregateType, id: aggregateId, sequence: 1 },
    projectFeed: { projectId, position: String(position) },
    occurredAt,
    actor: { kind: "service", id: "service:test" },
    correlationId: "correlation-1",
    classification: ["internal"],
    payload,
  });

  await assertContractCase("ADR-151/MEM-103: retrieval sees authorized memories beyond display quotas and retains stable keys", () => {
    const events = Array.from({ length: 150 }, (_, index) => event({ id: `event:${index}`,
      aggregateType: "memory_record", aggregateId: `memory:${String(index).padStart(3, "0")}`, position: index + 1,
      payload: { snapshot: memory({ recordId: `memory:${String(index).padStart(3, "0")}`, agentKey: `finding-${index}`, content: "Known finding." }) } }));
    assert.equal(selectProjectMemory(events, "project-1").length, 128);
    const retrieved = selectProjectMemory(events, "project-1", true);
    assert.equal(retrieved.length, 150);
    assert.equal(retrieved.at(-1).agentKey, "finding-149");
    assert.equal(retrieved.at(-1).title, "finding-149");
    const removed = event({ id: "removed", aggregateType: "memory_record", aggregateId: "memory:149", position: 151,
      payload: { snapshot: memory({ recordId: "memory:149", version: 3, governance: "tombstoned", content: undefined }) } });
    assert.equal(selectProjectMemory([...events, removed], "project-1", true).length, 149);
    assert.deepEqual(selectProjectMemory(events, "other-project", true), []);
  });

  await assertContractCase("ADR-042/043: normal-turn selection admits only retrievable project-local heads", () => {
    const accepted = event({
      id: "memory-event-1",
      aggregateType: "memory_record",
      aggregateId: "memory-1",
      position: 1,
      payload: { snapshot: memory() },
    });
    const proposed = event({
      id: "memory-event-2",
      aggregateType: "memory_record",
      aggregateId: "memory-2",
      position: 2,
      payload: { snapshot: memory({ recordId: "memory-2", governance: "proposed" }) },
    });
    const otherProject = event({
      id: "memory-event-3",
      aggregateType: "memory_record",
      aggregateId: "memory-other",
      projectId: "project-2",
      position: 3,
      payload: {
        snapshot: memory({ recordId: "memory-other", projectId: "project-2" }),
      },
    });
    const unverified = event({
      id: "memory-event-4",
      aggregateType: "memory_record",
      aggregateId: "memory-4",
      position: 4,
      payload: {
        snapshot: memory({ recordId: "memory-4", epistemic: "unverified" }),
      },
    });
    const quarantined = event({
      id: "memory-event-5",
      aggregateType: "memory_record",
      aggregateId: "memory-5",
      position: 5,
      payload: {
        snapshot: memory({ recordId: "memory-5", trust: "quarantined" }),
      },
    });

    const selected = selectProjectMemory(
      [accepted, proposed, otherProject, unverified, quarantined],
      "project-1",
    );
    assert.deepEqual(
      selected.map(({ recordId, epistemic }) => ({ recordId, epistemic })),
      [
        { recordId: "memory-1", epistemic: "verified" },
        { recordId: "memory-4", epistemic: "unverified" },
      ],
    );
    const candidates = bindProjectMemoryCandidates({
      tenantId: "local",
      projectId: "project-1",
      memory: selected,
    });
    assert.equal(candidates[0].itemKind, "projectMemory");
    assert.equal(candidates[0].epistemicState, "verified");
    assert.equal(candidates[0].projectId, "project-1");
    assert.equal(candidates[1].epistemicState, "unverified");
    assert.equal(selected[0].origin, "humanRecorded");
    assert.equal(selected[0].factKind, "memoryRecord");
  });

  await assertContractCase("MEM-101: memory timestamps preserve feed order, legacy aliases and absent history", () => {
    const item = id => ({ id, key: id, level: "task", version: 4, title: id, state: "IN_PROGRESS",
      checks: [], submissions: [], dependencyWorkItemIds: [], progress: { completed: 0, total: 1 }, waitReason: null });
    const events = [["workItem", "one", "first"], ["workItem", "one", "last"],
      ["work_item", "one", "ignored"], ["work_item", "two", "legacy"], ["other", "three", "unrelated"]]
      .map(([aggregateType, aggregateId, occurredAt], position) =>
        event({ id: String(position), aggregateType, aggregateId, position, occurredAt, payload: {} }));
    const observed = selectOrchestraObservedMemory({ project: { id: "project-1", team: { consultants: [] } },
      requirementSets: [], plans: [], jira: { items: ["one", "two", "three"].map(item) }, events, observedAt: "fallback",
      digest: content => createHash("sha256").update(content).digest("hex") });
    assert.deepEqual(Object.fromEntries(observed.filter(item => item.factKind === "jira").map(item => [item.title, item.freshness])),
      { "one one": "last", "two two": "legacy", "three three": "fallback" });
  });

  await assertContractCase("ADR-125: Orchestra projects exact project continuity without an agent write", async () => {
    const observed = selectOrchestraObservedMemory({
      project: {
        id: "project-1",
        name: "Recovery sample",
        organization: "Local",
        environment: "Development",
        dataClassification: "local",
        definitionSchemaVersion: 1,
        definition: {
          schemaVersion: 1,
          projectName: "Recovery sample",
          agents: [],
          workflows: [],
          policyRefs: [],
          providerRefs: [],
          channels: [],
        },
        team: { consultants: [] },
        revision: 1,
        createdAt: "2026-09-01T12:00:00.000Z",
        updatedAt: "2026-09-01T12:00:00.000Z",
      },
      requirementSets: [],
      plans: [],
      jira: { asOfPosition: "1", truncated: false, items: [] },
      events: [],
      observedAt: "2026-09-01T12:00:00.000Z",
      digest: (content) => createHash("sha256").update(content, "utf8").digest("hex"),
    });
    assert.equal(observed.length, 1);
    assert.equal(observed[0].origin, "orchestraObserved");
    assert.equal(observed[0].factKind, "project");
    assert.match(observed[0].content, /Project: Recovery sample/u);
    assert.equal(observed[0].writtenBy, undefined);

    const receiptEvent = event({
      id: "receipt-observed-1",
      aggregateType: "context_receipt",
      aggregateId: "receipt-observed-1",
      position: 2,
      payload: {
        type: "orchestra.context-receipt.prepared.v1",
        snapshot: {
          projectId: "project-1",
          items: [{
            recordId: observed[0].recordId,
            version: observed[0].version,
            contentHash: observed[0].contentHash,
            provenanceRef: observed[0].provenance.sourceRef,
            classification: "internal",
            epistemicState: "verified",
            freshness: observed[0].freshness,
            itemKind: "projectMemory",
          }],
        },
        receipt: {
          projectId: "project-1",
          turnId: "manager-turn-observed-1",
          logicalAgentId: "agent-manager",
          destination: "codex-cli",
          delivered: [{
            recordId: observed[0].recordId,
            version: observed[0].version,
            contentHash: observed[0].contentHash,
            tokenCount: 12,
            inclusionReason: "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD",
            itemKind: "projectMemory",
          }],
          visibleExclusions: [],
        },
      },
    });
    const service = new ProjectMemoryInspectorProjectionService({
      events: {
        loadAggregate: async () => {
          throw new Error("Orchestra-observed continuity must resolve from current canonical projection");
        },
      },
    });
    const projected = await service.project({
      tenantId: "local",
      projectId: "project-1",
      snapshotEvents: [receiptEvent],
      currentMemory: observed,
    });
    assert.equal(projected.observed.length, 1);
    assert.deepEqual(projected.current, []);
    assert.equal(projected.delivered[0].origin, "orchestraObserved");
    assert.equal(projected.delivered[0].content, observed[0].content);
    assert.deepEqual(projected.delivered[0].availableActions, []);
  });

  await assertContractCase("ADR-043/044: inspector reconstructs exact signed delivery and never resurrects a tombstone", async () => {
    const acceptedMemory = memory();
    const acceptedEvent = event({
      id: "memory-event-1",
      aggregateType: "memory_record",
      aggregateId: "memory-1",
      position: 1,
      payload: { snapshot: acceptedMemory },
    });
    const receiptEvent = event({
      id: "receipt-event-1",
      aggregateType: "context_receipt",
      aggregateId: "receipt-1",
      position: 2,
      payload: {
        type: "orchestra.context-receipt.prepared.v1",
        snapshot: {
          projectId: "project-1",
          items: [{
            recordId: "memory-1",
            version: 2,
            contentHash: "hash-memory-1",
            provenanceRef: "message-1",
            classification: "internal",
            epistemicState: "verified",
            freshness: "2026-08-30T10:00:00.000Z",
            itemKind: "projectMemory",
          }],
        },
        receipt: {
          projectId: "project-1",
          turnId: "manager-turn-1",
          logicalAgentId: "agent-manager",
          destination: "codex-cli",
          delivered: [{
            recordId: "memory-1",
            version: 2,
            contentHash: "hash-memory-1",
            tokenCount: 8,
            inclusionReason: "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD",
            itemKind: "projectMemory",
          }],
          visibleExclusions: [],
        },
      },
    });
    let history = [acceptedEvent];
    const service = new ProjectMemoryInspectorProjectionService({
      events: { loadAggregate: async () => history },
    });

    const projected = await service.project({
      tenantId: "local",
      projectId: "project-1",
      snapshotEvents: [acceptedEvent, receiptEvent],
    });
    assert.equal(projected.turnId, "manager-turn-1");
    assert.equal(projected.hasDeliveredTurn, true);
    assert.equal(projected.current[0].recordId, "memory-1");
    assert.equal(projected.delivered[0].content, acceptedMemory.content);
    assert.equal(
      projected.delivered[0].inclusionReason,
      "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD",
    );
    assert.ok(projected.delivered[0].availableActions.includes("tombstone"));

    history = [acceptedEvent, event({
      id: "memory-event-2",
      aggregateType: "memory_record",
      aggregateId: "memory-1",
      position: 3,
      payload: {
        snapshot: memory({
          version: 3,
          governance: "tombstoned",
          content: undefined,
          tombstone: {
            actor: "human-1",
            reason: "obsolete",
            tombstonedAt: "2026-08-30T11:00:00.000Z",
          },
        }),
      },
    })];
    const afterTombstone = await service.project({
      tenantId: "local",
      projectId: "project-1",
      snapshotEvents: [receiptEvent],
    });
    assert.deepEqual(afterTombstone.delivered, []);
    assert.deepEqual(afterTombstone.knownExclusions, [{
      recordId: "memory-1",
      reason: "DELIVERED_CONTENT_NO_LONGER_RETRIEVABLE",
    }]);
    assert.doesNotMatch(JSON.stringify(afterTombstone), /release checklist/u);

    history = [...history, event({
      id: "memory-event-3",
      aggregateType: "memory_record",
      aggregateId: "memory-1",
      position: 4,
      payload: {
        snapshot: memory({
          version: 4,
          content: "A newly restored and re-admitted value.",
          contentHash: "hash-restored-memory-1",
          restoredFromGeneration: 2,
        }),
      },
    })];
    const afterReadmission = await service.project({
      tenantId: "local",
      projectId: "project-1",
      snapshotEvents: [receiptEvent],
    });
    assert.deepEqual(afterReadmission.delivered, []);
    assert.doesNotMatch(JSON.stringify(afterReadmission), /release checklist/u);
  });

  await assertContractCase("ADR-336: a Task receipt that delivered a record whose stored hash never matched its text shows that delivery", async () => {
    const sha256 = (content) => createHash("sha256").update(content, "utf8").digest("hex");
    // The stored hash "hash-memory-1" was never the hash of this text; the Task receipt names the text it delivered.
    const saved = memory();
    const memoryEvent = event({ id: "memory:mismatch", aggregateType: "memory_record", aggregateId: saved.recordId,
      position: 1, payload: { snapshot: saved } });
    /** Commit one Task receipt that delivered memory-1 under the given hash. */
    const taskReceipt = (contentHash) => event({ id: `receipt:${contentHash}`, aggregateType: "context_receipt",
      aggregateId: "task-receipt:1", position: 2, payload: {
        type: "orchestra.agent-task-context-receipt.prepared.v1",
        snapshot: { projectId: "project-1", items: [{ recordId: saved.recordId, version: saved.version, contentHash,
          provenanceRef: "message-1", classification: "internal", epistemicState: "verified",
          freshness: "2026-08-30T10:00:00.000Z", itemKind: "projectMemory" }] },
        receipt: { projectId: "project-1", turnId: "task-dispatch:attempt:1:1", logicalAgentId: "builder.sub-1a2b",
          destination: "codex-cli", delivered: [{ recordId: saved.recordId, version: saved.version, contentHash,
            tokenCount: 8, inclusionReason: "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD", itemKind: "projectMemory" }],
          visibleExclusions: [] } } });
    const events = { loadAggregate: async () => [memoryEvent] };
    /** Render the inspector for one receipt, with or without the digest the receipt used. */
    const project = (receipt, digest) => new ProjectMemoryInspectorProjectionService({ events,
      ...(digest === undefined ? {} : { digest }) }).project({ tenantId: "local", projectId: "project-1",
      snapshotEvents: [memoryEvent, receipt] });

    const shown = await project(taskReceipt(sha256(saved.content)), sha256);
    assert.equal(shown.delivered.length, 1);
    assert.equal(shown.delivered[0].content, saved.content);
    assert.equal(shown.delivered[0].contentHash, sha256(saved.content));
    assert.deepEqual(shown.knownExclusions, []);
    // Without the digest, as before this fix, the same delivery read as no longer retrievable.
    assert.equal((await project(taskReceipt(sha256(saved.content)))).knownExclusions[0].reason,
      "DELIVERED_CONTENT_NO_LONGER_RETRIEVABLE");
    // A receipt naming other text still never shows this record.
    const other = await project(taskReceipt(sha256("Different text.")), sha256);
    assert.deepEqual(other.delivered, []);
    assert.equal(other.knownExclusions[0].reason, "DELIVERED_CONTENT_NO_LONGER_RETRIEVABLE");
  });

  await assertContractCase("ADR-124: memory visualization shows current agent memory before any turn delivery", async () => {
    const agentMemory = memory({
      epistemic: "unverified",
      trust: "untrusted_data",
      admittedBy: undefined,
      writtenBy: "agent:manager",
      provenance: {
        sourceKind: "derived",
        sourceRef: "receipt:root",
        attemptId: "attempt:manager:1",
        contextManifestId: "receipt:root",
        derivedFrom: ["message:1"],
      },
    });
    const memoryEvent = event({
      id: "memory-agent-event-1",
      aggregateType: "memory_record",
      aggregateId: "memory-1",
      position: 1,
      payload: { transition: "agentWritten", snapshot: agentMemory },
    });
    const service = new ProjectMemoryInspectorProjectionService({
      events: { loadAggregate: async () => [memoryEvent] },
    });
    const projected = await service.project({
      tenantId: "local",
      projectId: "project-1",
      snapshotEvents: [memoryEvent],
    });
    assert.equal(projected.hasDeliveredTurn, false);
    assert.deepEqual(projected.delivered, []);
    assert.equal(projected.current[0].content, agentMemory.content);
    assert.equal(projected.current[0].writtenBy, "agent:manager");
    assert.equal(projected.current[0].origin, "agentRecorded");
    assert.equal(projected.current[0].attemptId, "attempt:manager:1");
  });

  await assertContractCase("ADR-151/MEM-111: fetched memory appears only under its exact root receipt and remains tombstone-safe", async () => {
    const hash = "a".repeat(64);
    const saved = memory({ contentHash: hash, writtenBy: "consultant:1" });
    const memoryEvent = event({ id: "memory:evt", aggregateType: "memory_record", aggregateId: saved.recordId,
      position: 1, payload: { snapshot: saved } });
    const root = event({ id: "root:evt", aggregateType: "context_receipt", aggregateId: "root:1", position: 2,
      payload: { type: "orchestra.context-receipt.prepared.v1", snapshot: { projectId: "project-1", items: [] },
        receipt: { receiptId: "root:1", receiptHash: "b".repeat(64), projectId: "project-1", turnId: "message:1",
          logicalAgentId: "lead:1", destination: "runtime:codex", delivered: [], visibleExclusions: [] } } });
    const supplement = event({ id: "fetch:evt", aggregateType: "project_corpus_supplement", aggregateId: "supplements:1", position: 3,
      payload: { type: "orchestra.project-corpus.fetch.v1", receipt: { kind: "projectCorpusSupplementalReceipt",
        receiptId: "fetch:1", rootContextReceiptId: "root:1", rootContextReceiptHash: `sha256:${"b".repeat(64)}`, tenantId: "local",
        projectId: "project-1", logicalAgentId: "lead:1", destination: "runtime:codex:model:1", source: {
          sourceId: "source:1", sourceKind: "projectMemory", canonicalObjectId: "memory-1", sourceVersion: "2",
          contentHash: `sha256:${hash}`, artifactRef: "memory:1", provenanceRef: "message:original", classification: "internal",
          locality: "project:project-1", sourceCreatedAt: "2026-09-01T00:00:00.000Z", observedAt: "2026-09-01T00:00:01.000Z",
          adapterVersion: "memory:v1", parserVersion: "text:v1", standing: "current",
          locator: { kind: "aggregate", aggregateType: "memory_record", aggregateId: "memory-1", aggregateVersion: 2, eventPosition: "1" },
        } } } });
    let history = [memoryEvent];
    const service = new ProjectMemoryInspectorProjectionService({ events: { loadAggregate: async () => history } });

    /** Render the inspector from an explicit snapshot event set. */
    const project = (events) => service.project({ tenantId: "local", projectId: "project-1", snapshotEvents: events });
    assert.deepEqual((await project([memoryEvent, root])).delivered, []);
    for (const field of ["rootContextReceiptId", "rootContextReceiptHash", "logicalAgentId", "projectId", "tenantId"]) {
      const wrong = structuredClone(supplement);
      wrong.payload.receipt[field] = "wrong";
      assert.deepEqual((await project([memoryEvent, root, wrong])).delivered, [], field);
    }

    const delivered = (await project([memoryEvent, root, supplement])).delivered;
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].content, saved.content);
    assert.equal(delivered[0].writtenBy, "consultant:1");
    assert.equal(delivered[0].inclusionReason, "PROJECT_MEMORY_FETCHED_ON_DEMAND");
    assert.equal(delivered[0].supplementalReceiptId, "fetch:1");
    history = [memoryEvent, event({ id: "removed:evt", aggregateType: "memory_record", aggregateId: saved.recordId,
      position: 4, payload: { snapshot: memory({ version: 3, governance: "tombstoned", content: undefined }) } })];
    const removed = await project([root, supplement]);
    assert.deepEqual(removed.delivered, []);
    assert.equal(removed.knownExclusions[0].reason, "DELIVERED_CONTENT_NO_LONGER_RETRIEVABLE");
    assert.doesNotMatch(JSON.stringify(removed), /release checklist/);
  });

  await assertContractCase("ADR-134: memory visualization separates and orders shared deliberation", async () => {

    /** Build one typed deliberation memory for ordering assertions. */
    const contribution = (recordId, writtenBy, sequence) => memory({
      recordId,
      epistemic: "unverified",
      trust: "untrusted_data",
      admittedBy: undefined,
      writtenBy,
      content: `${writtenBy} contribution ${sequence}`,
      contentHash: `${recordId}-hash`,
      deliberation: {
        sessionId: "design-review",
        kind: sequence === 1 ? "question" : "counterclaim",
        sequence,
        ...(sequence === 1
          ? {}
          : { inReplyTo: { recordId: "deliberation:first", version: 1 } }),
      },
    });
    const events = [
      event({
        id: "memory-deliberation-2",
        aggregateType: "memory_record",
        aggregateId: "deliberation:second",
        position: 1,
        payload: { transition: "agentWritten", snapshot: contribution("deliberation:second", "agent:b", 2) },
      }),
      event({
        id: "memory-deliberation-1",
        aggregateType: "memory_record",
        aggregateId: "deliberation:first",
        position: 2,
        payload: { transition: "agentWritten", snapshot: contribution("deliberation:first", "agent:a", 1) },
      }),
    ];
    const service = new ProjectMemoryInspectorProjectionService({
      events: { loadAggregate: async () => [] },
    });
    const projected = await service.project({
      tenantId: "local",
      projectId: "project-1",
      snapshotEvents: events,
    });
    assert.deepEqual(projected.current, []);
    assert.deepEqual(
      projected.deliberation.map(({ writtenBy, deliberation }) => ({ writtenBy, deliberation })),
      [
        { writtenBy: "agent:a", deliberation: { sessionId: "design-review", kind: "question", sequence: 1 } },
        {
          writtenBy: "agent:b",
          deliberation: {
            sessionId: "design-review",
            kind: "counterclaim",
            sequence: 2,
            inReplyTo: { recordId: "deliberation:first", version: 1 },
          },
        },
      ],
    );
  });
}
