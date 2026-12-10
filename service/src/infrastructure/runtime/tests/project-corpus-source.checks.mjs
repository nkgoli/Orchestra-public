/** Checks canonical projection citations preserve project scope, provenance, and current memory standing. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectCorpusProjectionSource } from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies exact reference resolution, observed continuity, selective loading, and standing changes after search. */
export async function verifyContract() {

  /** Hashes fixture bodies into the canonical content-reference format. */
  const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

  await assertContractCase("ADR-121: production source adapter emits exact project-local canonical memory citation", async () => {
    let projectionLoad = 0;
    const source = new ProjectCorpusProjectionSource({
      digest,
      load: async (projectId, authority, sourceKinds) => {
        assert.equal(authority.logicalAgentId, "agent:1");
        assert.deepEqual(sourceKinds, ["projectMemory"], "memory lookup must not request broad Git/output context");
        return ({
        observedAt: `2026-08-31T00:01:0${projectionLoad}.000Z`,
        eventPosition: String(12 + projectionLoad++),
        memory: [{
          recordId: "memory:1", version: 2, contentHash: digest("accepted body"), content: "accepted body",
          origin: "agentRecorded", factKind: "memoryRecord", title: "memory:1",
          provenance: { sourceKind: "humanEntry", sourceRef: "chat:1", derivedFrom: [] },
          governance: "accepted", epistemic: "unverified", trust: "untrusted_data", classification: "internal",
          freshness: "2026-08-31T00:00:00.000Z",
        }],
        requirementSets: [], plans: [], jira: { asOfPosition: "12", truncated: false, items: [] },
        projectId,
      }); },
    });
    const authority = { tenantId: "tenant:1", projectId: "project:1", workItemId: "task:1", logicalAgentId: "agent:1", attemptId: "attempt:1", classifications: ["internal"] };
    const documents = await source.list(authority, ["projectMemory"]);
    assert.equal(documents.length, 1);
    assert.equal(documents[0].reference.locality, "project:project:1");
    assert.equal(documents[0].reference.contentHash, digest("accepted body"));
    assert.equal(documents[0].reference.trust, "untrusted_data");
    const resolved = await source.resolve(authority, documents[0].reference);
    assert.equal(resolved.body, "accepted body");
    assert.deepEqual(resolved.reference, documents[0].reference);
    assert.equal(resolved.reference.trust, "untrusted_data");
    assert.equal(await source.resolve({ ...authority, projectId: "project:2" }, documents[0].reference), undefined);
  });

  await assertContractCase("ADR-125: canonical memory search and fetch include Orchestra-observed continuity", async () => {
    const source = new ProjectCorpusProjectionSource({
      digest,
      load: async () => ({
        observedAt: "2026-09-01T12:01:00.000Z",
        eventPosition: "8",
        memory: [{
          recordId: "observed:project:project:1",
          version: 1,
          origin: "orchestraObserved",
          factKind: "project",
          title: "Project Recovery sample",
          contentHash: digest("Project: Recovery sample"),
          content: "Project: Recovery sample",
          provenance: {
            sourceKind: "derived",
            sourceRef: "project-registry:project:1:1",
            derivedFrom: ["project-registry:project:1:1"],
          },
          governance: "accepted",
          epistemic: "verified",
          trust: "authorized_data",
          classification: "internal",
          freshness: "2026-09-01T12:00:00.000Z",
        }],
        requirementSets: [],
        plans: [],
        jira: { asOfPosition: "8", truncated: false, items: [] },
      }),
    });
    const authority = {
      tenantId: "tenant:1",
      projectId: "project:1",
      workItemId: "task:1",
      logicalAgentId: "agent:1",
      attemptId: "attempt:1",
      classifications: ["internal"],
    };

    const [document] = await source.list(authority, ["projectMemory"]);
    assert.equal(document.reference.locator.aggregateType, "project_observed_memory");
    assert.equal(document.reference.provenanceRef, "project-registry:project:1:1");
    assert.equal((await source.resolve(authority, document.reference)).body, "Project: Recovery sample");
  });

  await assertContractCase("ADR-124/MEM-101: projection source skips its loader when no requested kind is canonical", async () => {
    let loads = 0;
    const source = new ProjectCorpusProjectionSource({
      digest,
      load: async () => {
        loads += 1;
        throw new Error("canonical projection must not load for a repository-only search");
      },
    });

    const documents = await source.list({ projectId: "project:1" }, ["repository"]);

    assert.deepEqual(documents, []);
    assert.equal(loads, 0);
  });

  await assertContractCase("ADR-121/FR-MEM-007: citation preservation does not hide current standing drift", async () => {
    let epistemic = "verified";
    const source = new ProjectCorpusProjectionSource({
      digest,
      load: async () => ({
        observedAt: "2026-08-31T00:01:00.000Z",
        eventPosition: "12",
        memory: [{
          recordId: "memory:standing", version: 1, contentHash: digest("same body"), content: "same body",
          origin: "humanRecorded", factKind: "memoryRecord", title: "memory:standing",
          provenance: { sourceKind: "humanEntry", sourceRef: "chat:1", derivedFrom: [] },
          governance: "accepted", epistemic, trust: "authorized_data", classification: "internal",
          freshness: "2026-08-31T00:00:00.000Z",
        }],
        requirementSets: [], plans: [], jira: { asOfPosition: "12", truncated: false, items: [] },
      }),
    });
    const authority = { projectId: "project:1" };
    const [searched] = await source.list(authority, ["projectMemory"]);
    epistemic = "disputed";

    const resolved = await source.resolve(authority, searched.reference);

    assert.equal(resolved.reference.standing, "disputed");
    assert.notDeepEqual(resolved.reference, searched.reference);
  });
}
