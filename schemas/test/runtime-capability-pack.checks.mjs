/** Checks the frozen capability-pack Settings projection excludes launch internals and usable secrets. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates a non-secret pack projection and rejects extra sensitive fields on its pack entry. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../runtime-capability-pack/runtime-capability-pack.v1.schema.json", import.meta.url)), "utf8"));
  const ajv = new Ajv2020({ strict: true, allErrors: true }); addFormats(ajv); const validate = ajv.compile(schema);

  /** Produces a fixed SHA-256-shaped fixture identifier without hashing file contents. */
  const hash = (value) => `sha256:${value.repeat(64)}`;
  const manifest = {
    packId: "reference", generationId: "reference:1", publisherId: "orchestra", serverId: "reference-mcp", name: "Reference", description: "Reference pack", category: "data", purpose: "Qualification", packageVersion: "1.0.0", serverVersion: "1.0.0", sourceKind: "releaseCurated", provenance: "release:1", aggregateDigest: hash("a"), filesDigest: hash("b"), licenseId: "MIT", licenseTextHash: hash("c"), sbomRef: "sbom:1", transport: "stdio", protocolVersion: "mcp-stdio-v1", compatibleAgents: ["codex", "claude"], networkPosture: "none", filesystemPosture: "none", credentialMethod: "none", installationRef: "release:reference", manifestVersion: "runtime-capability-pack.v1",
  };
  const projection = { id: "runtime-capability-packs:installation", tenantId: "local", version: 2, runtimeCapabilitySetGeneration: 1, runtimeProjectionStatus: "ready", sources: [{ sourceRef: "release:reference", packId: "reference", name: "Reference", publisherId: "orchestra", version: "1.0.0", state: "available", reason: "exactSourceAvailable" }], secretProfiles: [], packs: [{ manifest, state: "enabled", revision: 2, installedAt: "2026-08-31T00:00:00.000Z", updatedAt: "2026-08-31T00:01:00.000Z", availableActions: ["disable"] }] };

  await assertContractCase("ADR-122/FR-TOOL-004: exact non-secret Settings projection validates", () => {
    assert.equal(validate(projection), true, JSON.stringify(validate.errors));
  });

  await assertContractCase("ADR-122/NFR-SEC-001: secrets and launch internals are impossible", () => {
    for (const field of ["path", "command", "arguments", "environment", "secret", "token", "credential", "toolOutput", "mcpFrames"]) {
      const value = structuredClone(projection); value.packs[0][field] = "forbidden";
      assert.equal(validate(value), false, field);
    }
  });
}
