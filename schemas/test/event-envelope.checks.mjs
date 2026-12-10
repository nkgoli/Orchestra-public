/** Checks event-envelope shape, canonical sequence/position spellings, and additive compatibility. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates fixtures and rejects missing coordinates, malformed family names, timestamps, actors, and feed positions. */
export async function verifyContract() {
  // P0-07 — event envelope v1 validation tests (baseline 14.6, NFR-COMP-001).
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads the frozen event schema or its JSON examples relative to this module. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));

  const schema = load("../event-envelope/event-envelope.v1.schema.json");
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  const validFull = load("../event-envelope/examples/valid.full.json");
  const validMinimal = load("../event-envelope/examples/valid.minimal.json");

  // deep-clone helper for mutation-based negative cases
  const mutate = (base, fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return copy;
  };

  await assertContractCase("valid.full example validates", () => {
    assert.equal(validate(validFull), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("valid.minimal example validates (optional fields absent)", () => {
    assert.equal(validate(validMinimal), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("additive unknown fields are tolerated (consumer forward-compat)", () => {
    const evt = mutate(validMinimal, (e) => {
      e.someFutureField = { anything: true };
      e.actor.someFutureActorField = "x";
    });
    assert.equal(validate(evt), true, JSON.stringify(validate.errors, null, 2));
  });

  for (const field of [
    "id",
    "schema",
    "tenantId",
    "aggregate",
    "occurredAt",
    "recordedAt",
    "actor",
    "correlationId",
    "classification",
    "payload",
  ]) {
    await assertContractCase(`missing required field '${field}' is rejected`, () => {
      const evt = mutate(validFull, (e) => delete e[field]);
      assert.equal(validate(evt), false);
    });
  }

  await assertContractCase("aggregate.sequence below 1 is rejected (gap-free sequences start at 1)", () => {
    const evt = mutate(validFull, (e) => (e.aggregate.sequence = 0));
    assert.equal(validate(evt), false);
  });

  await assertContractCase("non-integer aggregate.sequence is rejected", () => {
    const evt = mutate(validFull, (e) => (e.aggregate.sequence = 17.5));
    assert.equal(validate(evt), false);
  });

  await assertContractCase("feed position must be a decimal string — leading zeros rejected", () => {
    const evt = mutate(validFull, (e) => (e.projectFeed.position = "0042"));
    assert.equal(validate(evt), false);
  });

  await assertContractCase("feed position must be a decimal string — non-digits rejected", () => {
    const evt = mutate(validFull, (e) => (e.runFeed.position = "12a"));
    assert.equal(validate(evt), false);
  });

  await assertContractCase("feed position as JSON number is rejected (must be string)", () => {
    const evt = mutate(validFull, (e) => (e.projectFeed.position = 40532));
    assert.equal(validate(evt), false);
  });

  await assertContractCase("schema name must match family.event.vN", () => {
    for (const bad of [
      "WorkItem.EvidenceRecorded.v1",
      "work_item.v1",
      "work_item.evidence_recorded",
      "work_item.evidence_recorded.v",
      "work_item..evidence_recorded.v1",
    ]) {
      const evt = mutate(validFull, (e) => (e.schema = bad));
      assert.equal(validate(evt), false, `expected rejection: ${bad}`);
    }
  });

  await assertContractCase("occurredAt must be RFC 3339 date-time", () => {
    const evt = mutate(validFull, (e) => (e.occurredAt = "23/07/2026 14:31"));
    assert.equal(validate(evt), false);
  });

  await assertContractCase("actor requires kind and id", () => {
    const evt = mutate(validFull, (e) => delete e.actor.kind);
    assert.equal(validate(evt), false);
  });

  await assertContractCase("classification may be empty but not absent", () => {
    const ok = mutate(validFull, (e) => (e.classification = []));
    assert.equal(validate(ok), true);
    const bad = mutate(validFull, (e) => delete e.classification);
    assert.equal(validate(bad), false);
  });
}
