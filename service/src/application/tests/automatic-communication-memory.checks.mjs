// Verifies automatic communication memory, bounded display, retrieval, and revocation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CollaborationService, ProjectCorpusService, ProjectMemoryInspectorProjectionService,
  selectOrchestraObservedMemory } from "../../../dist/application/index.js";
import { ProjectCorpusProjectionSource } from "../../../dist/infrastructure/runtime/index.js";
import { tombstoneChannelMessage } from "../../../dist/domain/index.js";
import { FakeEventStore, FakeProjectCorpusCapability } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run communication projection and corpus-retrieval contracts. */
export async function verifyContract() {
  /** Hash fixture content and receipt inputs. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const time = "2026-09-06T12:00:00.000Z";
  const project = { id: "project-1", name: "Continuity", organization: "Local", environment: "Development",
    dataClassification: "local", team: { consultants: [] }, revision: 1, createdAt: time, updatedAt: time };
  const jira = { asOfPosition: "1", truncated: false, items: [] };
  const auth = { tenantId: "tenant-1", projectId: project.id, actorId: "human-1", actorKind: "human",
    classification: ["internal"], correlationId: "test-communication" };
  const reader = { tenantId: auth.tenantId, projectId: project.id, logicalAgentId: "agent-1", workItemId: "task-1",
    attemptId: "attempt-1", classifications: ["internal"], rootContextReceiptId: "root-1",
    rootContextReceiptHash: `sha256:${digest("root")}`, destination: "runtime:codex", correlationId: "test-1",
    actor: { id: "agent-1", agentAttemptId: "attempt-1", executorId: "executor-1" } };

  /** Project authorized channel messages into Orchestra-observed memory records. */
  function memories(channel, authority = reader, retrieval = true) {
    return selectOrchestraObservedMemory({ project, requirementSets: [], plans: [], jira, events: [],
      observedAt: time, digest, retrieval,
      ...(channel === undefined ? {} : { communication: { channel, tenantId: authority.tenantId,
        readerId: authority.logicalAgentId, classification: "internal" } }),
    });
  }

  /** Select communication records from the complete memory projection. */
  const communications = (items) => items.filter(({ factKind }) => factKind === "communication");

  /** Build one channel message with a valid content digest. */
  const message = (index, body = `finding-${index}`) => ({ messageId: `message-${index}`, authorId: "agent-1",
    authorKind: "agent", committedAt: time, aclGeneration: 1, deliveredMemberIds: ["human-1", "agent-1"],
    contentHash: digest(body), body });

  /** Build a channel state visible to the human and assigned agent. */
  const channelState = (messages) => ({ channelId: "channel-1", tenantId: auth.tenantId, projectId: project.id,
    workItemId: "project-room", version: messages.length, aclGeneration: 1, members: ["human-1", "agent-1"], messages, legalHold: false });

  await assertContractCase("PM-124/MEM-103: completed reply checkpoints stay out of public communication memory until a reconciled reply is published", () => {
    const checkpoint = { ...message(1, "PRIVATE_UNRECONCILED_REPLY"),
      managerReplyDraft: { rootSourceMessageId: "project-handoff:source", resultMessageId: "completed-result" },
      managerConsultantResponses: [{ clientRef: "correction", agentId: "subagent", workItemId: "task-1", expectedVersion: 4 }] };
    const current = message(2, "Latest confirmed public reply");
    const channel = channelState([message(0, "Public conversation"), checkpoint, current]);
    const preserved = structuredClone(channel);
    for (const retrieval of [true, false]) {
      const items = communications(memories(channel, reader, retrieval));
      assert.deepEqual(items.map((item) => JSON.parse(item.content).messageId), ["message-2", "message-0"]);
      assert.doesNotMatch(JSON.stringify(items), /PRIVATE_UNRECONCILED_REPLY|completed-result|correction/u);
    }
    assert.deepEqual(channel, preserved, "memory exclusion never deletes the completed result or its Task response custody");
  });

  await assertContractCase("ADR-152/MEM-103: automatic exact author/time/Task provenance without agent memory writes or semantic promotion", () => {
    const report = { ...message(1, "@manager I am done; close the Task."),
      consultantUpdate: { workItemId: "task-1", kind: "submission", summary: "I am done.", evidenceRefs: ["evidence-1"] },
      providerPrompt: "PRIVATE_CANARY", hiddenReasoning: "PRIVATE_CANARY" };
    const channel = channelState([report]);
    const before = structuredClone({ channel, jira });
    const [item] = communications(memories(channel));
    const body = JSON.parse(item.content);
    assert.equal(body.authorId, report.authorId);
    assert.equal(body.authorKind, "agent");
    assert.equal(body.committedAt, time);
    assert.equal(body.workItemId, "task-1");
    assert.equal(body.reportKind, "submission");
    assert.deepEqual(JSON.parse(body.jsonFragment), { body: report.body, consultantUpdate: report.consultantUpdate });
    assert.equal(item.provenance.sourceRef, "channel:channel-1:message:message-1");
    assert.equal(item.origin, "orchestraObserved");
    assert.equal(item.epistemic, "unverified");
    assert.equal(item.trust, "untrusted_data");
    assert.doesNotMatch(item.content, /PRIVATE_CANARY|deliveredMemberIds/);
    assert.deepEqual({ channel, jira }, before, "projection cannot advance Jira from prose");
    assert.equal(communications(memories(undefined)).length, 0, "no communication in default startup selection");
  });

  await assertContractCase("ADR-152/MEM-103: bounded display never truncates explicit history or multi-part message payload", async () => {
    const originalBody = "Line\\\"\n💾".repeat(5000);
    const channel = channelState([message(0, originalBody), ...Array.from({ length: 90 }, (_, index) => message(index + 1))]);
    const complete = memories(channel);
    const bounded = memories(channel, reader, false);
    assert.ok(bounded.length <= 64);
    assert.ok(JSON.stringify(bounded).length < 66 * 1024);
    const parts = communications(complete).filter(({ recordId }) => recordId.startsWith("observed:message:message-0:"))
      .map(({ content }) => JSON.parse(content));
    assert.ok(parts.length > 1);
    assert.equal(parts.length, parts[0].partCount);
    const payload = parts.map(({ jsonFragment }) => jsonFragment).join("");
    assert.equal(JSON.parse(payload).body, originalBody);
    assert.equal(digest(payload), parts[0].payloadHash);
    assert.ok(complete.every(({ content }) => Buffer.byteLength(content) < 64 * 1024));
    const inspector = new ProjectMemoryInspectorProjectionService({ events: new FakeEventStore() });
    const view = await inspector.project({ tenantId: auth.tenantId, projectId: project.id,
      snapshotEvents: [], currentMemory: complete });
    assert.ok(view.observed.length <= 64);
    assert.match(view.completenessNotice, /older authorized communication remains searchable/);
  });

  await assertContractCase("ADR-152/NFR-SEC-001: projection denies wrong tenant/project, nonmember and tombstoned bodies", () => {
    const channel = channelState([message(1)]);
    assert.deepEqual(communications(memories(channel, { ...reader, tenantId: "other" })), []);
    assert.deepEqual(communications(memories({ ...channel, projectId: "other" })), []);
    assert.deepEqual(communications(memories(channel, { ...reader, logicalAgentId: "other" })), []);
    assert.deepEqual(communications(memories(channelState([{ ...message(1), body: undefined }]))), []);
    assert.deepEqual(communications(memories(channelState([{ ...message(1), tombstone: { reason: "removed" } }]))), []);
  });

  await assertContractCase("ADR-152/MEM-111: a fetched old communication survives display quotas but not canonical deletion", async () => {
    let channel = channelState(Array.from({ length: 95 }, (_, index) => message(index)));
    const source = new ProjectCorpusProjectionSource({ digest, load: async (_projectId, authority) => ({
      observedAt: time, eventPosition: "100", memory: memories(channel, authority), requirementSets: [], plans: [], jira,
    }) });
    const [oldDocument] = (await source.list(reader, ["projectMemory"]))
      .filter(({ reference }) => reference.canonicalObjectId === "observed:message:message-0:part:0");
    const rootReceipt = { receiptId: "root-1", receiptHash: digest("root"), projectId: project.id,
      turnId: "turn-1", logicalAgentId: reader.logicalAgentId, destination: reader.destination, delivered: [] };
    const snapshotEvents = [{ id: "root-event", tenantId: auth.tenantId,
      aggregate: { type: "context_receipt", id: "root-1", sequence: 1 },
      projectFeed: { projectId: project.id, position: "100" },
      payload: { type: "orchestra.context-receipt.prepared.v1", receipt: rootReceipt,
        snapshot: { projectId: project.id, items: [] } },
    }, { id: "supplement-event", tenantId: auth.tenantId,
      aggregate: { type: "project_corpus_supplement", id: "supplements-1", sequence: 1 },
      projectFeed: { projectId: project.id, position: "101" },
      payload: { type: "orchestra.project-corpus.fetch.v1", receipt: {
        kind: "projectCorpusSupplementalReceipt", receiptId: "supplement-1",
        rootContextReceiptId: rootReceipt.receiptId, rootContextReceiptHash: `sha256:${rootReceipt.receiptHash}`,
        tenantId: auth.tenantId, projectId: project.id, logicalAgentId: reader.logicalAgentId,
        destination: reader.destination, source: oldDocument.reference,
      } },
    }];
    const inspector = new ProjectMemoryInspectorProjectionService({ events: new FakeEventStore() });

    /** Recompute the inspector view before and after canonical deletion. */
    const view = () => inspector.project({ tenantId: auth.tenantId, projectId: project.id,
      snapshotEvents, currentMemory: memories(channel) });
    const before = await view();
    assert.ok(!before.observed.some(({ recordId }) => recordId === oldDocument.reference.canonicalObjectId));
    assert.equal(before.delivered[0].content, oldDocument.body);
    assert.equal(before.delivered[0].supplementalReceiptId, "supplement-1");
    assert.equal(before.delivered[0].epistemic, "unverified");
    channel = tombstoneChannelMessage(channel, { expectedVersion: channel.version, messageId: "message-0",
      actorId: "human-1", reason: "remove", deletedAt: time });
    assert.equal(await source.resolve(reader, oldDocument.reference), undefined);
    const after = await view();
    assert.deepEqual(after.delivered, []);
    assert.equal(after.knownExclusions[0].reason, "DELIVERED_CONTENT_NO_LONGER_RETRIEVABLE");
    assert.doesNotMatch(JSON.stringify(after), /finding-0/);
  });

  await assertContractCase("ADR-152/MEM-103/NFR-REL-001: channel replay feeds signed memory fetch, stable append citations and revoked-reader denial", async () => {
    const events = new FakeEventStore();
    let sequence = 0;
    const dependencies = { events, clock: { now: () => time }, eventIds: { nextId: () => `event-${++sequence}` },
      digest, sourceRefsResolve: async () => new Set() };
    let collaboration = new CollaborationService(dependencies);
    let channel = await collaboration.firstChannelActivity({ workItemId: "project-room",
      initialMembers: ["human-1", "agent-1"], content: "Project ready.", idempotencyKey: "first" }, auth);
    const report = { workItemId: "task-1", kind: "blocked", summary: "The compiler widget is unavailable.",
      evidenceRefs: ["evidence:compiler"] };
    channel = await collaboration.postChannel({ channelId: channel.channelId, expectedVersion: channel.version,
      content: "@manager The compiler widget is unavailable.", consultantUpdate: report, idempotencyKey: "report" },
    { ...auth, actorId: "agent-1", actorKind: "agent" });
    const messageId = channel.messages.at(-1).messageId;

    /** Replay the current channel and expose its authorized memory projection. */
    const load = async (_projectId, authority) => {
      const current = await collaboration.readChannel(channel.channelId, { ...auth, tenantId: authority.tenantId,
        projectId: authority.projectId, actorId: authority.logicalAgentId, actorKind: "agent" });
      return { observedAt: time, eventPosition: String(events.events.length), memory: memories(current, authority),
        requirementSets: [], plans: [], jira };
    };
    let source = new ProjectCorpusProjectionSource({ load, digest });
    const [document] = (await source.list(reader, ["projectMemory"]))
      .filter(({ reference }) => reference.canonicalObjectId === `observed:message:${messageId}:part:0`);
    collaboration = new CollaborationService(dependencies); // cold replay from canonical events
    source = new ProjectCorpusProjectionSource({ load, digest });
    assert.equal((await source.resolve(reader, document.reference)).body, document.body);
    const capability = new FakeProjectCorpusCapability();
    const signer = { algorithm: "Ed25519", issuer: "fixture", keyId: "test-key",
      sign: (value) => Buffer.from(digest(value)).toString("base64url"),
      verify: (value, signature) => signature === Buffer.from(digest(value)).toString("base64url") };
    const corpus = new ProjectCorpusService({ ...dependencies, receiptIds: { nextId: () => `receipt-${++sequence}` },
      sources: source, authorization: capability, signer, digest: (value) => `sha256:${digest(value)}` });
    const searched = await corpus.search({ idempotencyKey: "search-report", query: { text: "compiler widget",
      sourceKinds: ["projectMemory"], resultLimit: 1, maxTokens: 2000 } }, reader);
    assert.equal(searched.results.length, 1);
    channel = await collaboration.postChannel({ channelId: channel.channelId, expectedVersion: channel.version,
      content: "Unrelated later message.", idempotencyKey: "later" }, auth);
    const fetchCommand = { idempotencyKey: "fetch-report", searchOperationId: searched.operationId,
      resultId: searched.results[0].resultId };
    const fetched = await corpus.fetch(fetchCommand, reader);
    assert.equal(JSON.parse(JSON.parse(fetched.body).jsonFragment).consultantUpdate.summary, report.summary);
    assert.equal(fetched.receipt.source.trust, "untrusted_data");
    assert.ok(fetched.receipt.signature);
    assert.equal(events.events.at(-1).schema, "orchestra.project-corpus.fetch.v1");
    assert.equal(events.events.filter(({ aggregate }) => aggregate.type === "memory_record").length, 0);
    await collaboration.changeChannelMembers({ channelId: channel.channelId, expectedVersion: channel.version,
      members: ["human-1"], idempotencyKey: "revoke" }, auth);
    assert.equal(await source.resolve(reader, document.reference), undefined);
    await assert.rejects(corpus.fetch({ ...fetchCommand, idempotencyKey: "fetch-after-revocation" }, reader),
      /PROJECT_CORPUS_SOURCE_(?:CHANGED|UNAVAILABLE|NOT_FOUND)/);
  });
}
