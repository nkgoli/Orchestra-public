/** Checks project-scoped memory records and separate write/governance command shapes. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates keys and report references while preserving project scope, independent epistemic state, and proposal-only writes. */
export async function verifyContract() {
  // P0-12 — project-scoped memory record + command schema tests (Amendment A3, baseline 10.8).
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example from a module-relative path. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));

  const common = load("../common/common.v1.schema.json");
  const record = load("../memory-record/memory-record.v1.schema.json");
  const writeCmd = load("../memory-record/memory-write-command.v1.schema.json");
  const govCmd = load("../memory-record/memory-governance-command.v1.schema.json");

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(common);
  const vRecord = ajv.compile(record);
  const vWrite = ajv.compile(writeCmd);
  const vGov = ajv.compile(govCmd);

  /** Clones the valid baseline before applying the case-specific mutation. */
  const mutate = (base, fn) => { const c = structuredClone(base); fn(c); return c; };

  const exRecord = load("../memory-record/examples/memory-record.valid.json");
  const exWrite = load("../memory-record/examples/memory-write-command.valid.json");

  await assertContractCase("valid examples validate", () => {
    assert.equal(vRecord(exRecord), true, JSON.stringify(vRecord.errors, null, 2));
    assert.equal(vWrite(exWrite), true, JSON.stringify(vWrite.errors, null, 2));
  });

  await assertContractCase("ADR-151/NFR-COMP-001: memory keys are optional additive discovery metadata", () => {
    assert.equal(vRecord(mutate(exRecord, (value) => { value.agentKey = "interface-constraint"; })), true);
    assert.equal(vWrite(mutate(exWrite, (value) => { value.proposedRecord.agentKey = "interface-constraint"; })), true);
    assert.equal(vRecord(exRecord), true, "frozen records need no migration");
    assert.equal(vWrite(exWrite), true, "existing writers retain their contract");
    assert.equal(vWrite(mutate(exWrite, (value) => { value.proposedRecord.agentKey = "not a stable key"; })), false);
  });

  await assertContractCase("ADR-206/MEM-101/NFR-COMP-001: optional managed report references preserve frozen records", () => {
    const report = { kind: "projectReport", path: "Reports/" + "a".repeat(64) + ".md", title: "Findings", sha256: "a".repeat(64), byteLength: 32 };
    assert.equal(vRecord({ ...exRecord, report }), true, JSON.stringify(vRecord.errors));
    assert.equal(vRecord(exRecord), true, "old records remain valid without a report");
    assert.equal(vRecord({ ...exRecord, report: { ...report, path: "../outside.md" } }), false);
    assert.equal(vRecord({ ...exRecord, report: { ...report, byteLength: -1 } }), false);
  });

  // --- A3 scope guardrail (the reason this feature exists) ---

  await assertContractCase("SCOPE: a memory record MUST bind to a project (MEM-101)", () => {
    const noProject = mutate(exRecord, (x) => delete x.scope.projectId);
    assert.equal(vRecord(noProject), false, "a record without projectId must be rejected");
  });

  await assertContractCase("SCOPE: a write command's proposed record MUST bind to a project", () => {
    const noProject = mutate(exWrite, (x) => delete x.proposedRecord.scope.projectId);
    assert.equal(vWrite(noProject), false);
  });

  // --- governance / epistemic integrity (MEM-103) ---

  await assertContractCase("a write can only PROPOSE — no self-accept", () => {
    for (const state of ["accepted", "validating", "rejected", "tombstoned"]) {
      const bad = mutate(exWrite, (x) => (x.proposedRecord.governance.state = state));
      assert.equal(vWrite(bad), false, `write must reject governance.state=${state}`);
    }
  });

  await assertContractCase("governance and epistemic status are independent enums", () => {
    assert.equal(vRecord(mutate(exRecord, (x) => (x.governance.state = "committed"))), false); // 'committed' is not a governance state
    assert.equal(vRecord(mutate(exRecord, (x) => (x.semantics.epistemicStatus = "true"))), false);
    // a verified-but-not-accepted record is legal (orthogonality)
    const verifiedProposed = mutate(exRecord, (x) => { x.governance.state = "proposed"; delete x.governance.decidedBy; delete x.governance.decisionRef; delete x.governance.decidedAt; x.semantics.epistemicStatus = "verified"; });
    assert.equal(vRecord(verifiedProposed), true, JSON.stringify(vRecord.errors, null, 2));
  });

  await assertContractCase("trust enum enforced (untrusted content is a first-class state)", () => {
    assert.equal(vRecord(mutate(exRecord, (x) => (x.semantics.trust = "safe"))), false);
    for (const t of ["trusted_instruction", "authorized_data", "untrusted_data", "quarantined"]) {
      assert.equal(vRecord(mutate(exRecord, (x) => (x.semantics.trust = t))), true);
    }
  });

  await assertContractCase("record: required top-level fields enforced", () => {
    for (const f of ["id", "version", "scope", "kind", "content", "provenance", "security", "governance", "semantics", "contentHash"]) {
      assert.equal(vRecord(mutate(exRecord, (x) => delete x[f])), false, `missing ${f} must fail`);
    }
  });

  await assertContractCase("record: unknown kind rejected; unknown additive field tolerated", () => {
    assert.equal(vRecord(mutate(exRecord, (x) => (x.kind = "vibe"))), false);
    assert.equal(vRecord(mutate(exRecord, (x) => (x.futureField = 1))), true);
  });

  await assertContractCase("governance command: action enum + required fields", () => {
    const ok = { memoryId: "mem1", expectedVersion: 3, action: "accept", decisionRef: { type: "decision", id: "d1" }, idempotencyKey: "i1" };
    assert.equal(vGov(ok), true, JSON.stringify(vGov.errors, null, 2));
    assert.equal(vGov(mutate(ok, (x) => (x.action = "supersede"))), false); // supersede is a write+edge, not a governance action
    assert.equal(vGov(mutate(ok, (x) => delete x.idempotencyKey)), false);
    assert.equal(vGov(mutate(ok, (x) => delete x.expectedVersion)), false);
  });

  await assertContractCase("commands reject unknown fields (strict ingress)", () => {
    assert.equal(vGov({ memoryId: "m", expectedVersion: 1, action: "accept", decisionRef: { type: "d", id: "1" }, idempotencyKey: "i", forgedActor: { kind: "human", id: "boss" } }), false);
  });
}
