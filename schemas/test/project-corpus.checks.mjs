/** Checks durable corpus citation and receipt metadata without storing query or source bodies. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates search/receipt forms, bounded partial-search reasons, and additive memory-key/context citations. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(fileURLToPath(new URL(
    "../project-corpus/project-corpus.v1.schema.json", import.meta.url,
  )), "utf8"));
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  /** Produces a deterministic SHA-256-shaped reference for schema checks without hashing source content. */
  const hash = (value) => `sha256:${value.repeat(64)}`;
  const source = {
    sourceId: "corpus-source:abc", sourceKind: "projectMemory", canonicalObjectId: "memory:1",
    sourceVersion: "1", contentHash: hash("a"), artifactRef: "projectMemory:memory:1",
    provenanceRef: "chat:1", classification: "internal", locality: "project:1",
    locator: { kind: "aggregate", aggregateType: "memory_record", aggregateId: "memory:1", aggregateVersion: 1, eventPosition: "9" },
    sourceCreatedAt: "2026-08-31T00:00:00.000Z", observedAt: "2026-08-31T00:01:00.000Z",
    adapterVersion: "project-feed:v1", parserVersion: "canonical-json:v1", standing: "current",
  };
  const search = {
    kind: "projectCorpusSearch", operationId: "corpus-search:abc", projectId: "project:1",
    workItemId: "task:1", logicalAgentId: "agent:1", attemptId: "attempt:1", queryHash: hash("b"),
    results: [{ resultId: "corpus-result:abc", order: 1, source, bodyHash: hash("a"), tokenCount: 4, matchedTerms: 1, exactPhrase: true, inclusionReason: "exactPhrase" }],
    availableLanes: ["lexical", "metadata"], unavailableLanes: ["embedding", "symbol"],
  };
  const receipt = {
    kind: "projectCorpusSupplementalReceipt", receiptId: "corpus-receipt:abc", sequence: 1,
    rootContextReceiptId: "context-receipt:abc", rootContextReceiptHash: hash("c"),
    tenantId: "tenant:1", projectId: "project:1", workItemId: "task:1",
    logicalAgentId: "agent:1", attemptId: "attempt:1", destination: "runtime:codex:model:abc",
    queryHash: hash("b"), searchOperationId: "corpus-search:abc", resultId: "corpus-result:abc",
    source, bodyHash: hash("a"), tokenCount: 4, authorizationVersion: "work-item:task:1",
    laneVersions: ["project-feed:v1", "lexical:v1", "metadata:v1"],
    deliveredAt: "2026-08-31T00:02:00.000Z", expiresAt: "2026-08-31T01:02:00.000Z",
    manifestHash: hash("d"), issuer: "orchestra-sidecar", keyId: "context-receipt-ed25519",
    algorithm: "Ed25519", signature: "a".repeat(64),
  };

  await assertContractCase("ADR-121/FR-MEM-003: immutable project-only citation metadata validates", () => {
    assert.equal(validate(search), true, JSON.stringify(validate.errors));
    assert.equal(validate(receipt), true, JSON.stringify(validate.errors));
  });

  await assertContractCase("ADR-230/MEM-101: partial search adds only closed unavailable-source metadata", () => {
    const partial = { ...search, unavailableSources: [{ sourceKind: "repository", reasonCode: "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" }] };
    assert.equal(validate(partial), true, JSON.stringify(validate.errors));
    assert.equal(validate(search), true);
    partial.unavailableSources[0].reasonCode = "private Git stderr";
    assert.equal(validate(partial), false);
  });

  await assertContractCase("ADR-121/NFR-PRV-001: durable grants cannot contain query or source bodies", () => {
    for (const forbidden of ["query", "body", "snippet", "prompt", "toolOutput", "credential", "path"]) {
      const value = structuredClone(search);
      value[forbidden] = "secret";
      assert.equal(validate(value), false, forbidden);
    }
  });

  await assertContractCase("ADR-151/NFR-COMP-001: exact context citations and memory keys extend existing grants", () => {
    const extended = structuredClone(search);
    extended.results[0].source.memoryKey = "prior-finding";
    assert.equal(validate(extended), true, JSON.stringify(validate.errors));
    delete extended.results[0].source.memoryKey;
    Object.assign(extended.results[0].source, { sourceKind: "projectContext", canonicalObjectId: "context:jira:part:0",
      sourceVersion: hash("e"), locator: { kind: "document", documentId: "context:jira", versionId: hash("e"), part: "0", section: "jira" } });
    extended.results[0].inclusionReason = "metadata";
    assert.equal(validate(extended), true, JSON.stringify(validate.errors));
    assert.equal(validate(search), true, "prior citation contracts still validate");
  });
}
