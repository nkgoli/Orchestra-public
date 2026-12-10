#!/usr/bin/env node

// NFR-COMP-001: compare schemas against the public contract fixture or an explicit Git freeze tag.
// Detects required-field additions, removed properties/enum values/definitions,
// narrowed types, changed constants, closed additional properties, and removed files.
// This structural check is not a general JSON Schema equivalence proof.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

/** Recognizes schema-object nodes while excluding null and arrays. */
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Is newType an additive widening of (or equal to) oldType?
function typeCompatible(oldType, newType) {
  const o = new Set([].concat(oldType));
  const n = new Set([].concat(newType));
  for (const t of o) if (!n.has(t)) return false; // old accepted a type new no longer does
  return true;
}

// Return an array of breaking-change findings comparing a frozen schema node to its HEAD
// counterpart. `ptr` is a JSON-pointer-ish trail for messages.
export function diffSchema(oldNode, newNode, ptr = "#") {
  const findings = [];
  if (!isObj(oldNode) || !isObj(newNode)) return findings;

  if (oldNode.type !== undefined && newNode.type !== undefined && !typeCompatible(oldNode.type, newNode.type)) {
    findings.push({ ptr, kind: "type-narrowed", from: oldNode.type, to: newNode.type });
  }
  if ("const" in oldNode && oldNode.const !== newNode.const) {
    findings.push({ ptr, kind: "const-changed", from: oldNode.const, to: newNode.const });
  }
  if (Array.isArray(oldNode.enum)) {
    const nset = new Set(Array.isArray(newNode.enum) ? newNode.enum : []);
    for (const v of oldNode.enum) if (!nset.has(v)) findings.push({ ptr: `${ptr}/enum`, kind: "enum-value-removed", value: v });
  }
  {
    const oreq = new Set(Array.isArray(oldNode.required) ? oldNode.required : []);
    for (const r of Array.isArray(newNode.required) ? newNode.required : []) {
      if (!oreq.has(r)) findings.push({ ptr, kind: "required-field-added", field: r });
    }
  }
  {
    const oAP = oldNode.additionalProperties;
    const oOpen = oAP === undefined || oAP === true || isObj(oAP);
    if (oOpen && newNode.additionalProperties === false) {
      findings.push({ ptr, kind: "additionalProperties-tightened-to-false" });
    }
  }
  if (isObj(oldNode.properties)) {
    for (const [k, ov] of Object.entries(oldNode.properties)) {
      const nv = isObj(newNode.properties) ? newNode.properties[k] : undefined;
      if (nv === undefined) findings.push({ ptr: `${ptr}/properties/${k}`, kind: "property-removed" });
      else findings.push(...diffSchema(ov, nv, `${ptr}/properties/${k}`));
    }
  }
  if (isObj(oldNode.$defs)) {
    for (const [k, ov] of Object.entries(oldNode.$defs)) {
      const nv = isObj(newNode.$defs) ? newNode.$defs[k] : undefined;
      if (nv === undefined) findings.push({ ptr: `${ptr}/$defs/${k}`, kind: "def-removed" });
      else findings.push(...diffSchema(ov, nv, `${ptr}/$defs/${k}`));
    }
  }
  if (isObj(oldNode.items) && isObj(newNode.items)) {
    findings.push(...diffSchema(oldNode.items, newNode.items, `${ptr}/items`));
  }
  return findings;
}

/** Reads Git metadata or frozen schema contents as UTF-8 text. */
function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", ...opts });
}

/** A fresh clone or source archive requires no Git history to check its public contracts. */
function frozenSchemas(tag) {
  if (tag === undefined) {
    const snapshot = new URL("./test/fixtures/public-schemas-v1.json.gz", import.meta.url);
    return JSON.parse(gunzipSync(readFileSync(snapshot)).toString("utf8"));
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9.\/_-]*$/u.test(tag)) throw new Error("Invalid schema freeze tag.");
  const ref = `refs/tags/${tag}`;
  const files = git(["ls-tree", "-rz", "--name-only", ref, "--", "schemas"]).split("\0")
    .filter((path) => path.endsWith(".schema.json"));
  if (files.length === 0) throw new Error("The requested freeze tag contains no schemas.");
  return Object.fromEntries(files.map((path) => [path, JSON.parse(git(["show", `${ref}:${path}`]))]));
}

/** Compares the public schemas with the working tree and reports every supported narrowing. */
function main() {
  const tag = process.env.SCHEMA_FREEZE_TAG;
  const label = tag ?? "public schema baseline";
  const repo = resolve(process.cwd());
  const frozen = frozenSchemas(tag);
  const findings = [];
  for (const [path, oldSchema] of Object.entries(frozen)) {
    if (!existsSync(resolve(repo, path))) {
      findings.push({ path, ptr: "#", kind: "schema-file-removed" });
      continue;
    }
    const newSchema = JSON.parse(readFileSync(resolve(repo, path), "utf8"));
    for (const f of diffSchema(oldSchema, newSchema)) findings.push({ path, ...f });
  }

  if (findings.length === 0) {
    console.log(`Additive-compat OK: ${Object.keys(frozen).length} frozen schemas unchanged or additively evolved since ${label}.`);
    return;
  }
  console.error(`Non-additive schema changes since ${label} (NFR-COMP-001 violation):`);
  for (const f of findings) {
    console.error(`  ${f.path} ${f.ptr}: ${f.kind}${f.field ? ` '${f.field}'` : ""}${f.value !== undefined ? ` '${f.value}'` : ""}`);
  }
  console.error("A breaking schema change needs a migration + compatibility test.");
  process.exitCode = 1;
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
