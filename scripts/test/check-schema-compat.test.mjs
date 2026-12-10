import { test } from "node:test";
import assert from "node:assert/strict";
import { diffSchema } from "../check-schema-compat.mjs";

const kinds = (findings) => findings.map((f) => f.kind).sort();

test("identical schema → no findings", () => {
  const s = { type: "object", required: ["a"], properties: { a: { type: "string" } } };
  assert.deepEqual(diffSchema(s, structuredClone(s)), []);
});

test("ADDITIVE: new optional property is allowed", () => {
  const oldS = { type: "object", properties: { a: { type: "string" } } };
  const newS = { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } };
  assert.deepEqual(diffSchema(oldS, newS), []);
});

test("ADDITIVE: new enum value is allowed", () => {
  const oldS = { enum: ["x", "y"] };
  const newS = { enum: ["x", "y", "z"] };
  assert.deepEqual(diffSchema(oldS, newS), []);
});

test("ADDITIVE: removing a required constraint (loosening) is allowed", () => {
  const oldS = { type: "object", required: ["a", "b"], properties: { a: {}, b: {} } };
  const newS = { type: "object", required: ["a"], properties: { a: {}, b: {} } };
  assert.deepEqual(diffSchema(oldS, newS), []);
});

test("ADDITIVE: widening a type (string → [string, number]) is allowed", () => {
  assert.deepEqual(diffSchema({ type: "string" }, { type: ["string", "number"] }), []);
});

test("BREAKING: adding a required field", () => {
  const oldS = { type: "object", required: ["a"], properties: { a: {}, b: {} } };
  const newS = { type: "object", required: ["a", "b"], properties: { a: {}, b: {} } };
  assert.deepEqual(kinds(diffSchema(oldS, newS)), ["required-field-added"]);
});

test("BREAKING: removing a property", () => {
  const oldS = { type: "object", properties: { a: {}, b: {} } };
  const newS = { type: "object", properties: { a: {} } };
  assert.deepEqual(kinds(diffSchema(oldS, newS)), ["property-removed"]);
});

test("BREAKING: removing an enum value", () => {
  assert.deepEqual(kinds(diffSchema({ enum: ["x", "y", "z"] }, { enum: ["x", "y"] })), ["enum-value-removed"]);
});

test("BREAKING: narrowing a type", () => {
  assert.deepEqual(kinds(diffSchema({ type: ["string", "number"] }, { type: "string" })), ["type-narrowed"]);
});

test("BREAKING: tightening additionalProperties to false", () => {
  const oldS = { type: "object", properties: {} };
  const newS = { type: "object", additionalProperties: false, properties: {} };
  assert.deepEqual(kinds(diffSchema(oldS, newS)), ["additionalProperties-tightened-to-false"]);
});

test("BREAKING: changing a const", () => {
  assert.deepEqual(kinds(diffSchema({ const: "proposed" }, { const: "accepted" })), ["const-changed"]);
});

test("recurses into nested properties, $defs, and items", () => {
  const oldS = {
    type: "object",
    properties: { outer: { type: "object", properties: { inner: { type: "string" } } } },
    $defs: { Ref: { type: "object", properties: { id: { type: "string" } } } },
  };
  const newS = {
    type: "object",
    properties: { outer: { type: "object", properties: {} } }, // removed inner
    $defs: { Ref: { type: "object", properties: {} } }, // removed id
  };
  assert.deepEqual(kinds(diffSchema(oldS, newS)), ["property-removed", "property-removed"]);
});

test("real merged schema is additively compatible with itself (sanity)", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const envelope = JSON.parse(
    readFileSync(join(here, "../../schemas/event-envelope/event-envelope.v1.schema.json"), "utf8"),
  );
  assert.deepEqual(diffSchema(envelope, structuredClone(envelope)), []);
});

test("public schema contracts are enforced without Git history and a selected release tag is honored", async (t) => {
  const { spawnSync, execFileSync } = await import("node:child_process");
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const cwd = await mkdtemp(join(tmpdir(), "orchestra-schema-contract-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../check-schema-compat.mjs", import.meta.url));
  const env = { ...process.env };
  delete env.SCHEMA_FREEZE_TAG;
  const noHistory = spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
  assert.equal(noHistory.status, 1);
  assert.match(noHistory.stderr, /schema-file-removed/u);

  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "--quiet");
  await mkdir(join(cwd, "schemas"));
  const schema = join(cwd, "schemas", "test.schema.json");
  await writeFile(schema, JSON.stringify({ enum: ["a", "b"] }));
  git("add", "schemas/test.schema.json");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Fixture");
  git("tag", "test-baseline");
  const withTag = () => spawnSync(process.execPath, [script], {
    cwd, env: { ...env, SCHEMA_FREEZE_TAG: "test-baseline" }, encoding: "utf8",
  });
  assert.equal(withTag().status, 0);
  await writeFile(schema, JSON.stringify({ enum: ["a"] }));
  const narrowed = withTag();
  assert.equal(narrowed.status, 1);
  assert.match(narrowed.stderr, /enum-value-removed/u);
});
