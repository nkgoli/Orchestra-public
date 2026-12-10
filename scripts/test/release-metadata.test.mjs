// Verifies release metadata derives a consistent version and channel from the admitted tag without mutable fallbacks.
import assert from "node:assert/strict";
import test from "node:test";

import {
  generateProvenance,
  generateSpdxSbom,
  serializeReleaseMetadata,
} from "../release-metadata.mjs";

const sourceCommit = "b".repeat(40);
const generatedAt = "2026-08-29T12:00:00.000Z";
const npmLock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { name: "orchestra" },
    "node_modules/example": { name: "example", version: "1.2.3", license: "MIT" },
  },
});
const cargoLock = `
[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "${"a".repeat(64)}"
`;

test("P10-02 emits a deterministic SPDX 2.3 inventory from both locked ecosystems", () => {
  const input = { sourceCommit, generatedAt, npmLock, cargoLock };
  const first = generateSpdxSbom(input);
  const second = generateSpdxSbom(input);
  assert.equal(serializeReleaseMetadata(first), serializeReleaseMetadata(second));
  assert.equal(first.spdxVersion, "SPDX-2.3");
  assert.deepEqual(first.packages.map(({ name }) => name), ["serde", "example"]);
  assert.equal(first.packages[0].checksums[0].checksumValue, "a".repeat(64));
  assert.equal(first.packages[1].licenseDeclared, "MIT");
});

test("P10-02 provenance binds exact source, builder, invocation, and final digests", () => {
  const provenance = generateProvenance({
    sourceCommit,
    generatedAt,
    builderId: "github:release-windows",
    invocationId: "run:123-attempt:1",
    channel: "stable",
    releaseOrdinal: 11,
    artifacts: [
      { role: "installer-msix-store", digest: "d".repeat(64) },
      { role: "installer-msix-direct", digest: "c".repeat(64) },
    ],
  });
  assert.equal(provenance.predicate.buildDefinition.resolvedDependencies[0].uri, "git+https://github.com/nkgoli/Orchestra-public");
  assert.equal(provenance.predicateType, "https://slsa.dev/provenance/v1");
  assert.equal(
    provenance.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit,
    sourceCommit,
  );
  assert.deepEqual(provenance.subject.map(({ name }) => name), ["installer-msix-direct", "installer-msix-store"]);
});

test("P10-02 metadata refuses ambient or ambiguous release identity", () => {
  assert.throws(
    () => generateSpdxSbom({ sourceCommit: "main", generatedAt, npmLock, cargoLock }),
    /sourceCommit/,
  );
  assert.throws(
    () => generateProvenance({
      sourceCommit,
      generatedAt,
      builderId: "builder with spaces",
      invocationId: "run:1",
      channel: "stable",
      releaseOrdinal: 1,
      artifacts: [{ role: "app", digest: "a".repeat(64) }],
    }),
    /builderId/,
  );
  assert.throws(
    () => generateProvenance({
      sourceCommit,
      generatedAt,
      builderId: "builder:1",
      invocationId: "run:1",
      channel: "stable",
      releaseOrdinal: 1,
      artifacts: [
        { role: "app", digest: "a".repeat(64) },
        { role: "app", digest: "b".repeat(64) },
      ],
    }),
    /duplicate artifact role/,
  );
});
