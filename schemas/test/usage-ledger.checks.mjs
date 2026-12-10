/** Checks usage observations preserve channel, attribution, provenance, and decimal-string quantities. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates operation/admission examples, unpriced entries, adjustment amounts, and additive record fields. */
export async function verifyContract() {
  // P1-10 — usage ledger entry schema tests (baseline 18.1-18.2, ADR-012, FR-COST-002/003).
  // Additive post-freeze schema: new file only; the compat gate proves no frozen schema moved.
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example from a module-relative path. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));

  const schema = load("../usage-ledger/usage-ledger-entry.v1.schema.json");
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  /** Clones the valid baseline before applying the case-specific mutation. */
  const mutate = (base, fn) => { const c = structuredClone(base); fn(c); return c; };

  const exOperation = load("../usage-ledger/examples/valid.operation.json");
  const exAdmission = load("../usage-ledger/examples/valid.admission.json");

  await assertContractCase("operation and admission examples validate", () => {
    assert.equal(validate(exOperation), true, JSON.stringify(validate.errors, null, 2));
    assert.equal(validate(exAdmission), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("CHANNELS: channel is required and closed (18.1 — never collapsed)", () => {
    assert.equal(validate(mutate(exOperation, (x) => delete x.channel)), false);
    assert.equal(validate(mutate(exOperation, (x) => (x.channel = "combined"))), false);
    for (const c of ["admission", "operation", "billing"]) {
      assert.equal(validate(mutate(exOperation, (x) => (x.channel = c))), true);
    }
  });

  await assertContractCase("source and confidence labels are required and closed (18.2)", () => {
    assert.equal(validate(mutate(exOperation, (x) => delete x.source)), false);
    assert.equal(validate(mutate(exOperation, (x) => delete x.confidence)), false);
    assert.equal(validate(mutate(exOperation, (x) => (x.source = "guessed"))), false);
    assert.equal(validate(mutate(exOperation, (x) => (x.confidence = "certain"))), false);
  });

  await assertContractCase("DECIMAL STRINGS: quantity and amount.value are never floats (14.1)", () => {
    assert.equal(validate(mutate(exOperation, (x) => (x.quantity = 512))), false);
    assert.equal(validate(mutate(exOperation, (x) => (x.amount.value = 0.0128))), false);
    assert.equal(validate(mutate(exOperation, (x) => (x.quantity = "not-a-number"))), false);
    // negative allowed (adjustment corrections)
    assert.equal(validate(mutate(exOperation, (x) => { x.quantity = "-512"; x.source = "adjustment"; })), true);
  });

  await assertContractCase("attribution requires tenantId (tenancy from day one)", () => {
    assert.equal(validate(mutate(exOperation, (x) => delete x.attribution.tenantId)), false);
  });

  await assertContractCase("provider requires the exact-surface identity keys (connectionId/surface/model)", () => {
    for (const f of ["connectionId", "surface", "model"]) {
      assert.equal(validate(mutate(exOperation, (x) => delete x.provider[f])), false, `missing provider.${f}`);
    }
  });

  await assertContractCase("unit is open (unknown units tolerated); amount/priceVersionId optional (unpriced ≠ invalid, but never implied free)", () => {
    assert.equal(validate(mutate(exOperation, (x) => (x.unit = "some_future_unit"))), true);
    const unpriced = mutate(exOperation, (x) => { delete x.amount; delete x.priceVersionId; });
    assert.equal(validate(unpriced), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("timestamps are RFC 3339; unknown additive fields tolerated", () => {
    assert.equal(validate(mutate(exOperation, (x) => (x.measuredAt = "yesterday"))), false);
    assert.equal(validate(mutate(exOperation, (x) => (x.futureField = 1))), true);
  });
}
