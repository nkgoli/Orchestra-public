// Verifies every reviewed production surface reaches its declared modules and rejects unreviewed source islands.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  hasRuntimeContent,
  inspectProductionEntryManifest,
  inspectProductionReachability,
  reachableProductionFiles,
} from "../check-production-reachability.mjs";
import {
  PRODUCTION_ENTRY_POINTS,
} from "../production-entry-points.mjs";

test("NFR-MNT-001 reports a production island even when tests could import it", () => {
  const root = new URL("fixtures/reachability/", import.meta.url);
  const entry = fileURLToPath(new URL("entry.ts", root));
  const reachable = reachableProductionFiles([entry]);
  const candidate = fileURLToPath(new URL("island.ts", root));
  assert.deepEqual(inspectProductionReachability([candidate], reachable), [
    "scripts/test/fixtures/reachability/island.ts",
  ]);
});

test("NFR-MNT-001 does not retain runtime code through an erased type-only import", () => {
  const root = new URL("fixtures/reachability/", import.meta.url);
  const entry = fileURLToPath(new URL("type-only-entry.ts", root));
  const reachable = reachableProductionFiles([entry]);
  const candidate = fileURLToPath(new URL("island.ts", root));
  assert.deepEqual(inspectProductionReachability([candidate], reachable), [
    "scripts/test/fixtures/reachability/island.ts",
  ]);
});

test("NFR-MNT-001 excludes a source file that emits no runtime code", () => {
  const root = new URL("fixtures/reachability/", import.meta.url);
  const typesOnly = fileURLToPath(new URL("types-only.ts", root));
  const island = fileURLToPath(new URL("island.ts", root));
  assert.equal(hasRuntimeContent(typesOnly), false);
  assert.equal(hasRuntimeContent(island), true);
});

test("M10-01 manifest names every cross-runtime production surface", () => {
  assert.deepEqual(inspectProductionEntryManifest(PRODUCTION_ENTRY_POINTS), []);
});

test("M10-01 manifest fails closed when a native surface disappears", () => {
  const withoutNativeShell = PRODUCTION_ENTRY_POINTS.filter(
    ({ surface }) => surface !== "nativeShell",
  );
  assert.deepEqual(
    inspectProductionEntryManifest(withoutNativeShell),
    ["missing required surface: nativeShell"],
  );
});

test("M10-01 manifest fails closed on a missing reviewed entry", () => {
  const missing = [{
    path: "missing-entry.ts",
    reason: "deliberately absent fixture",
    kind: "moduleGraph",
    surface: "desktop",
  }, ...PRODUCTION_ENTRY_POINTS.filter(({ surface }) => surface !== "desktop")];
  assert.deepEqual(
    inspectProductionEntryManifest(missing, { exists: () => false }),
    missing.map(({ path, reason }) => `${path}: ${reason}`),
  );
});
