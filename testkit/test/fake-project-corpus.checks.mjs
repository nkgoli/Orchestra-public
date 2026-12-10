/** Contract case for project-scoped corpus listings and explicit source denial. */

import assert from "node:assert/strict";
import { FakeProjectCorpusCapability } from "../src/fake-project-corpus.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks copied results, project and source-kind filtering, and a separately denied authorization request. */
export async function verifyContract() {
  await assertContractCase("ADR-121: corpus fake is project-isolated, deny-capable, and clone-safe", async () => {
    const fake = new FakeProjectCorpusCapability().add({
      reference: { sourceId: "corpus-source:1", sourceKind: "projectMemory", sourceVersion: "1", contentHash: "sha256:a", locality: "project:p1", classification: "internal" },
      body: "canonical body",
    });
    const authority = { projectId: "p1", classifications: ["internal"] };
    const listed = await fake.list(authority);
    listed[0].body = "mutated";
    assert.equal((await fake.list(authority))[0].body, "canonical body");
    assert.equal((await fake.list({ ...authority, projectId: "p2" })).length, 0);
    assert.equal((await fake.list(authority, ["repository"])).length, 0);
    assert.deepEqual(fake.observations.at(-1).sourceKinds, ["repository"]);
    fake.deny("corpus-source:1");
    assert.equal(await fake.authorize(authority, listed[0].reference), false);
  });
}
