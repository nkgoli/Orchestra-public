/** Checks required error-envelope fields while preserving additive problem-detail extensions. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates full/minimal fixtures and mutated code, status, URI, retryability, and field-error shapes. */
export async function verifyContract() {
  // P0-08 — error envelope v1 validation tests (baseline 14.5, NFR-SUP-001).
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example relative to this contract module. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));

  const schema = load("../error-envelope/error-envelope.v1.schema.json");
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  const validFull = load("../error-envelope/examples/valid.full.json");
  const validMinimal = load("../error-envelope/examples/valid.minimal.json");

  /** Applies one negative-case mutation to a deep copy so the valid baseline remains reusable. */
  const mutate = (base, fn) => {
    const copy = structuredClone(base);
    fn(copy);
    return copy;
  };

  await assertContractCase("valid.full example validates", () => {
    assert.equal(validate(validFull), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("valid.minimal example validates (only required fields)", () => {
    assert.equal(validate(validMinimal), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("additive unknown extension members are tolerated (RFC 9457)", () => {
    const e = mutate(validMinimal, (x) => (x.someExtension = { any: "thing" }));
    assert.equal(validate(e), true, JSON.stringify(validate.errors, null, 2));
  });

  for (const field of ["type", "title", "status", "code", "correlationId", "retryable"]) {
    await assertContractCase(`missing required field '${field}' is rejected`, () => {
      const e = mutate(validFull, (x) => delete x[field]);
      assert.equal(validate(e), false);
    });
  }

  await assertContractCase("code must be SCREAMING_SNAKE_CASE", () => {
    for (const bad of ["provider_mismatch", "ProviderMismatch", "PROVIDER-MISMATCH", "1CODE", ""]) {
      const e = mutate(validFull, (x) => (x.code = bad));
      assert.equal(validate(e), false, `expected rejection: ${JSON.stringify(bad)}`);
    }
  });

  await assertContractCase("status must be an integer in HTTP range", () => {
    for (const bad of [99, 600, 422.5, "422"]) {
      const e = mutate(validFull, (x) => (x.status = bad));
      assert.equal(validate(e), false, `expected rejection: ${bad}`);
    }
  });

  await assertContractCase("type must be a URI (urn:problem:* and about:blank accepted)", () => {
    for (const ok of ["urn:problem:provider-capability-mismatch", "about:blank", "https://errors.example/x"]) {
      const e = mutate(validMinimal, (x) => (x.type = ok));
      assert.equal(validate(e), true, `expected accept: ${ok}`);
    }
    const bad = mutate(validMinimal, (x) => (x.type = "not a uri with spaces"));
    assert.equal(validate(bad), false);
  });

  await assertContractCase("retryable must be boolean, not a string", () => {
    const e = mutate(validFull, (x) => (x.retryable = "false"));
    assert.equal(validate(e), false);
  });

  await assertContractCase("errors[] items require reason; path is optional", () => {
    const noReason = mutate(validFull, (x) => (x.errors = [{ path: "/a" }]));
    assert.equal(validate(noReason), false);

    const pathless = mutate(validFull, (x) => (x.errors = [{ reason: "invalid" }]));
    assert.equal(validate(pathless), true, JSON.stringify(validate.errors, null, 2));
  });

  await assertContractCase("recommendedAction is accepted (NFR-SUP-001) and optional", () => {
    const withAction = mutate(validMinimal, (x) => (x.recommendedAction = "Retry with a fresh cursor."));
    assert.equal(validate(withAction), true, JSON.stringify(validate.errors, null, 2));
    // absent in minimal example, which already passed above — optionality confirmed.
  });
}
