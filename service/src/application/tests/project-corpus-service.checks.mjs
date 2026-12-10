// Verifies project-corpus search grants, source isolation, signed fetches, and citations.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectCorpusService } from "../../../dist/application/index.js";
import { FakeEventStore, FakeProjectCorpusCapability } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run corpus authorization and durable receipt contracts with in-memory adapters. */
export async function verifyContract() {
  /** Produce the canonical content hash format used by corpus references. */
  const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
  const body = "Accepted alpha research fact with exact provenance.";
  const reference = {
    sourceId: "corpus-source:memory1", sourceKind: "projectMemory", canonicalObjectId: "memory:1",
    sourceVersion: "1", contentHash: digest(body), artifactRef: "memory:1", provenanceRef: "chat:1",
    classification: "internal", locality: "project:p1",
    locator: { kind: "aggregate", aggregateType: "memory_record", aggregateId: "memory:1", aggregateVersion: 1, eventPosition: "7" },
    sourceCreatedAt: "2026-08-31T00:00:00.000Z", observedAt: "2026-08-31T00:01:00.000Z",
    adapterVersion: "fixture:v1", parserVersion: "text:v1", standing: "current",
    trust: "untrusted_data",
  };
  const authority = {
    tenantId: "tenant:1", projectId: "p1", workItemId: "task:1", logicalAgentId: "agent:1",
    attemptId: "attempt:1", classifications: ["internal"], rootContextReceiptId: "receipt:root",
    rootContextReceiptHash: digest("root"), destination: "runtime:codex:model", correlationId: "journey:1",
    actor: { id: "agent:1", agentAttemptId: "attempt:1", executorId: "executor:1" },
  };

  /** Build a corpus service with one authorized project-memory source. */
  function harness() {
    const events = new FakeEventStore();
    const capability = new FakeProjectCorpusCapability().add({ reference, body });
    let event = 0;
    let receipt = 0;
    const service = new ProjectCorpusService({
      events, clock: { now: () => "2026-08-31T00:02:00.000Z" },
      eventIds: { nextId: () => `event:${++event}` }, receiptIds: { nextId: () => `receipt:${++receipt}` },
      sources: capability, authorization: capability,
      signer: {
        algorithm: "Ed25519", issuer: "fixture", keyId: "key:1",
        sign: (value) => Buffer.from(digest(value)).toString("base64url"),
        verify: (value, signature) => signature === Buffer.from(digest(value)).toString("base64url"),
      },
      digest,
    });
    return { service, events, capability };
  }

  await assertContractCase("ADR-121: exact search grant is durable and query text is not persisted", async () => {
    const { service, events } = harness();
    const command = { idempotencyKey: "search:1", query: { text: "alpha research", resultLimit: 10, maxTokens: 100 } };
    const first = await service.search(command, authority);
    const retry = await service.search(command, authority);
    assert.deepEqual(retry, first);
    assert.equal(first.results.length, 1);
    assert.equal(events.events.length, 1);
    assert.equal(JSON.stringify(events.events).includes("alpha research"), false);
    assert.deepEqual(first.unavailableLanes, ["embedding", "symbol"]);
  });

  await assertContractCase("ADR-230/MEM-101: broad retrieval preserves memory and reports repository failure across replay", async () => {
    const { service, capability, events } = harness();
    capability.unavailableSources = [{ sourceKind: "repository", reasonCode: "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" }];
    const command = { idempotencyKey: "partial:1", query: { text: "alpha", resultLimit: 10, maxTokens: 100 } };
    const partial = await service.search(command, authority);
    assert.equal(partial.results[0].source.sourceKind, "projectMemory");
    assert.deepEqual(partial.unavailableSources, capability.unavailableSources);
    assert.deepEqual(await service.search(command, authority), partial);
    assert.equal(events.events.length, 1);
    const fetched = await service.fetch({ idempotencyKey: "partial:fetch", searchOperationId: partial.operationId,
      resultId: partial.results[0].resultId }, authority);
    assert.equal(fetched.body, body);
    await assert.rejects(service.search({ ...command, idempotencyKey: "repository:only",
      query: { ...command.query, sourceKinds: ["repository"] } }, authority), /PROJECT_CORPUS_REPOSITORY_UNAVAILABLE/);
    const memory = await service.search({ ...command, idempotencyKey: "memory:only",
      query: { ...command.query, sourceKinds: ["projectMemory"] } }, authority);
    assert.equal(memory.unavailableSources, undefined);
    capability.collect = async () => { throw new Error("PROJECT_CORPUS_SOURCE_COLLISION"); };
    await assert.rejects(service.search({ ...command, idempotencyKey: "collision" }, authority), /PROJECT_CORPUS_SOURCE_COLLISION/);
    capability.collect = async () => { throw new Error("private path and Git stderr"); };
    await assert.rejects(service.search({ ...command, idempotencyKey: "private-error" }, authority),
      (error) => error.message === "PROJECT_CORPUS_SOURCE_UNAVAILABLE");
  });

  await assertContractCase("ADR-124/MEM-101: memory search loads only the requested project-memory source", async () => {
    const { service, capability } = harness();
    capability.add({
      reference: {
        ...reference,
        sourceId: "corpus-source:repository1",
        sourceKind: "repository",
        canonicalObjectId: "repository:1",
        sourceVersion: "a".repeat(40),
        locator: {
          kind: "repository",
          revision: "a".repeat(40),
          blobHash: "b".repeat(40),
          relativePath: "src/example.ts",
          startLine: 1,
          endLine: 1,
        },
      },
      body: "alpha repository result that must not enter memory search",
    });

    const result = await service.search({
      idempotencyKey: "search:memory-only",
      query: { text: "alpha", resultLimit: 10, maxTokens: 100, sourceKinds: ["projectMemory"] },
    }, authority);

    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].source.sourceKind, "projectMemory");
    assert.equal(result.results[0].source.trust, "untrusted_data");
    assert.deepEqual(capability.observations[0].sourceKinds, ["projectMemory"]);
  });

  await assertContractCase("ADR-121: body is returned only with a committed signed supplemental receipt", async () => {
    const { service, events } = harness();
    const search = await service.search({ idempotencyKey: "search:2", query: { text: "alpha", resultLimit: 1, maxTokens: 100 } }, authority);
    const fetched = await service.fetch({ idempotencyKey: "fetch:1", searchOperationId: search.operationId, resultId: search.results[0].resultId }, authority);
    assert.equal(fetched.body, body);
    assert.equal(fetched.source.trust, "untrusted_data");
    assert.equal(fetched.receipt.source.trust, "untrusted_data");
    assert.equal(fetched.receipt.sequence, 1);
    assert.match(fetched.receipt.signature, /^[A-Za-z0-9_-]+$/u);
    assert.equal(events.events.length, 2);
    assert.equal(events.events[1].schema, "orchestra.project-corpus.fetch.v1");
    assert.equal(JSON.stringify(events.events).includes(body), false);
  });

  await assertContractCase("ADR-121/NFR-SEC-001: authorization happens before ranking and denial reveals no result", async () => {
    const { service, capability } = harness();
    capability.deny(reference.sourceId);
    const result = await service.search({ idempotencyKey: "search:denied", query: { text: "alpha", resultLimit: 10, maxTokens: 100 } }, authority);
    assert.deepEqual(result.results, []);
    assert.equal(capability.observations[0].operation, "list");
    assert.equal(capability.observations[1].operation, "authorize");
  });

  await assertContractCase("ADR-121/NFR-SEC-001: a search grant cannot cross Task attempts", async () => {
    const { service } = harness();
    const search = await service.search({ idempotencyKey: "search:attempt", query: { text: "alpha", resultLimit: 1, maxTokens: 100 } }, authority);
    await assert.rejects(service.fetch({
      idempotencyKey: "fetch:other-attempt", searchOperationId: search.operationId,
      resultId: search.results[0].resultId,
    }, { ...authority, attemptId: "attempt:2", actor: { ...authority.actor, agentAttemptId: "attempt:2" } }), /PROJECT_CORPUS_AUTHORITY_CHANGED/u);
  });

  await assertContractCase("ADR-121/NFR-SEC-001: tampered committed supplemental receipt is rejected on retry", async () => {
    const { service, events } = harness();
    const search = await service.search({ idempotencyKey: "search:tamper", query: { text: "alpha", resultLimit: 1, maxTokens: 100 } }, authority);
    const command = { idempotencyKey: "fetch:tamper", searchOperationId: search.operationId, resultId: search.results[0].resultId };
    await service.fetch(command, authority);
    const original = events.readIdempotencyReceipt.bind(events);
    events.readIdempotencyReceipt = async (request) => {
      const result = await original(request);
      if (result.status === "deduplicated") result.event.payload.receipt.signature = "tampered";
      return result;
    };
    await assert.rejects(service.fetch(command, authority), /PROJECT_CORPUS_RECEIPT_INVALID/u);
  });

  await assertContractCase("ADR-121: a Serena-selected location is verified into a fetchable canonical citation", async () => {
    const { service, capability, events } = harness();
    const candidate = {
      kind: "repository", revision: "a".repeat(40), blobHash: "b".repeat(40),
      relativePath: "src/exact.ts", startLine: 2, endLine: 4, symbol: "exactSymbol",
    };
    const selectedBody = "export function exactSymbol() { return true; }";
    capability.add({
      reference: {
        sourceId: "corpus-source:serena1", sourceKind: "serenaReference",
        canonicalObjectId: "repository:exact", sourceVersion: candidate.revision,
        contentHash: digest(selectedBody), artifactRef: `repository-blob:${candidate.blobHash}`,
        provenanceRef: "serena-candidate:exact", classification: "internal", locality: "project:p1",
        locator: candidate, sourceCreatedAt: "2026-08-31T00:00:00.000Z",
        observedAt: "2026-08-31T00:01:00.000Z", adapterVersion: "serena-canonical-verifier:v1",
        parserVersion: "utf8-source:v1", standing: "current",
      },
      body: selectedBody,
      bodyHash: digest(selectedBody),
      symbols: ["exactSymbol"],
    });
    const verified = await service.verifyRepositoryReference({ idempotencyKey: "serena:1", candidate }, authority);
    assert.equal(verified.results[0].source.sourceKind, "serenaReference");
    assert.equal(verified.results[0].symbolMatched, true);
    assert.equal(JSON.stringify(events.events).includes(selectedBody), false);
    const fetched = await service.fetch({
      idempotencyKey: "serena:fetch:1",
      searchOperationId: verified.operationId,
      resultId: verified.results[0].resultId,
    }, authority);
    assert.equal(fetched.body, selectedBody);
    assert.equal(fetched.receipt.source.locator.symbol, "exactSymbol");
  });

  await assertContractCase("P10SOURCELOOKUP-01/FR-TOOL-001: pinned path discovery keeps complete immutable citations and exact replay", async () => {
    const { service, capability, events } = harness();
    const candidate = { kind: "repository", revision: "a".repeat(40), relativePath: "src/pinned.ts", startLine: 1, endLine: 2 };
    const locator = { ...candidate, blobHash: "b".repeat(40) };
    const selectedBody = "export const pinned = true;\n";
    capability.add({ reference: {
      sourceId: "corpus-source:pinned", sourceKind: "serenaReference", canonicalObjectId: "repository:pinned",
      sourceVersion: candidate.revision, contentHash: digest(selectedBody), artifactRef: `repository-blob:${locator.blobHash}`,
      provenanceRef: "repository-candidate:pinned", classification: "internal", locality: "project:p1", locator,
      sourceCreatedAt: "2026-08-31T00:00:00.000Z", observedAt: "2026-08-31T00:01:00.000Z",
      adapterVersion: "fixture:v1", parserVersion: "utf8-source:v1", standing: "current",
    }, body: selectedBody, bodyHash: digest(selectedBody), symbols: [] });
    const command = { idempotencyKey: "pinned:1", candidate };
    const verified = await service.verifyRepositoryReference(command, authority);
    assert.equal(verified.results[0].source.locator.blobHash, locator.blobHash,
      "omitted request metadata is discovered before the immutable result is persisted");
    assert.equal(verified.results[0].source.sourceVersion, candidate.revision);
    assert.deepEqual(await service.verifyRepositoryReference(command, authority), verified);
    assert.equal(events.events.length, 1);
    assert.equal(JSON.stringify(events.events).includes(selectedBody), false, "source content is not stored in the search receipt");
    const fetched = await service.fetch({ idempotencyKey: "pinned:fetch", searchOperationId: verified.operationId,
      resultId: verified.results[0].resultId }, authority);
    assert.equal(fetched.body, selectedBody);
    assert.equal(fetched.receipt.source.locator.blobHash, locator.blobHash);
    await assert.rejects(service.verifyRepositoryReference({ ...command, candidate: locator }, authority),
      /PROJECT_CORPUS_IDEMPOTENCY_CONFLICT/u, "a changed request cannot reuse an earlier request key");
    await assert.rejects(service.verifyRepositoryReference({ idempotencyKey: "pinned:wrong",
      candidate: { ...candidate, blobHash: "c".repeat(40) } }, authority), /PROJECT_CORPUS_SERENA_REFERENCE_INVALID/u);
    for (const revision of ["HEAD", ":0", "a".repeat(41), "a".repeat(63)]) {
      await assert.rejects(service.verifyRepositoryReference({ idempotencyKey: "pinned:invalid",
        candidate: { ...candidate, revision } }, authority), /PROJECT_CORPUS_COMMAND_INVALID/u);
    }
  });

}
