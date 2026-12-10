/** Checks deterministic bounded ranking over an already-authorized corpus. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rankAuthorizedCorpus } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies stable ranking and result identities without performing authorization or external retrieval. */
export async function verifyContract() {

  /** Hashes corpus bodies and ranking identities into SHA-256 references. */
  const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

  /** Creates a cited project-memory document for deterministic ranking checks. */
  const document = (sourceId, body) => ({
    reference: {
      sourceId, sourceKind: "projectMemory", canonicalObjectId: `memory:${sourceId.at(-1)}`,
      sourceVersion: "1", contentHash: digest(body), artifactRef: `memory:${sourceId.at(-1)}`,
      provenanceRef: `chat:${sourceId.at(-1)}`, classification: "internal", locality: "project:p1",
      locator: { kind: "aggregate", aggregateType: "memory_record", aggregateId: `memory:${sourceId.at(-1)}`, aggregateVersion: 1, eventPosition: "1" },
      sourceCreatedAt: "2026-08-31T00:00:00.000Z", observedAt: "2026-08-31T00:00:01.000Z",
      adapterVersion: "fixture:v1", parserVersion: "text:v1", standing: "current",
    },
    body,
  });

  await assertContractCase("ADR-121/FR-MEM-003: authorized lexical fusion is deterministic and bounded", () => {
    const documents = [document("corpus-source:b", "alpha beta"), document("corpus-source:a", "alpha beta exact")];
    const query = { text: "alpha beta", resultLimit: 2, maxTokens: 100 };
    const first = rankAuthorizedCorpus(documents, query, digest);
    const second = rankAuthorizedCorpus([...documents].reverse(), query, digest);
    assert.deepEqual(first, second);
    assert.deepEqual(first.map(({ source }) => source.sourceId), ["corpus-source:b", "corpus-source:a"]);
    assert.ok(first.every(({ resultId }) => /^corpus-result:[a-f0-9]{48}$/u.test(resultId)));
    assert.ok(first[0].embeddingSimilarity > first[1].embeddingSimilarity);
  });

  await assertContractCase("ADR-121/NFR-SEC-001: closed bounds reject bulk or empty retrieval", () => {
    assert.throws(() => rankAuthorizedCorpus([], { text: "x", resultLimit: 21, maxTokens: 1 }, digest));
    assert.throws(() => rankAuthorizedCorpus([], { text: "!", resultLimit: 1, maxTokens: 1 }, digest));
  });
}
