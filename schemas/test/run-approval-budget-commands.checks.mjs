/** Checks command-specific prerequisites for runs, Attempts, approvals, and budgets. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates hard limits, action-bound approvals, versioned updates, checkpoint/steering references, and strict command ingress. */
export async function verifyContract() {
  // P0-13 — run/approval/budget command schema tests (baseline 9.3, 14.4, FR-ORC-006/007, FR-COST).
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example from a module-relative path. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));
  const dir = "../run-approval-budget-commands";

  const common = load("../common/common.v1.schema.json");
  const runCreate = load(`${dir}/run-create.v1.schema.json`);
  const runControl = load(`${dir}/run-control-command.v1.schema.json`);
  const attempt = load(`${dir}/agent-attempt-command.v1.schema.json`);
  const approval = load(`${dir}/approval-decision.v1.schema.json`);
  const budget = load(`${dir}/budget-command.v1.schema.json`);

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(common);
  const vCreate = ajv.compile(runCreate);
  const vControl = ajv.compile(runControl);
  const vAttempt = ajv.compile(attempt);
  const vApproval = ajv.compile(approval);
  const vBudget = ajv.compile(budget);

  /** Clones the valid baseline before applying the case-specific mutation. */
  const mutate = (base, fn) => { const c = structuredClone(base); fn(c); return c; };

  const exCreate = load(`${dir}/examples/run-create.valid.json`);
  const exApproval = load(`${dir}/examples/approval-decision.valid.json`);

  await assertContractCase("valid examples validate", () => {
    assert.equal(vCreate(exCreate), true, JSON.stringify(vCreate.errors, null, 2));
    assert.equal(vApproval(exApproval), true, JSON.stringify(vApproval.errors, null, 2));
  });

  // --- FR-COST: a run must carry a hard budget bound ---

  await assertContractCase("BUDGET: a run cannot be created without a hard limit (FR-COST, 8.3)", () => {
    assert.equal(vCreate(mutate(exCreate, (x) => delete x.budget)), false);
    assert.equal(vCreate(mutate(exCreate, (x) => delete x.budget.hardLimit)), false);
  });

  await assertContractCase("BUDGET: money is a decimal string, never a float", () => {
    assert.equal(vCreate(mutate(exCreate, (x) => (x.budget.hardLimit.amount = 40.0))), false);
    assert.equal(vCreate(mutate(exCreate, (x) => (x.budget.hardLimit.currency = "usd"))), false);
  });

  await assertContractCase("budget command: update requires expectedVersion; set does not", () => {
    const set = { idempotencyKey: "i1", action: "set", scope: { type: "project", id: "p1" }, hardLimit: { currency: "USD", amount: "100.00" } };
    assert.equal(vBudget(set), true, JSON.stringify(vBudget.errors, null, 2));
    const update = mutate(set, (x) => (x.action = "update"));
    assert.equal(vBudget(update), false); // missing expectedVersion
    assert.equal(vBudget(mutate(update, (x) => (x.expectedVersion = 2))), true);
  });

  // --- approval binding (FR-ORC-007) ---

  await assertContractCase("APPROVAL: decision must bind an actionHash", () => {
    assert.equal(vApproval(mutate(exApproval, (x) => delete x.actionHash)), false);
  });

  await assertContractCase("APPROVAL: decision enum enforced", () => {
    assert.equal(vApproval(mutate(exApproval, (x) => (x.decision = "maybe"))), false);
    for (const d of ["approve", "deny", "request_changes"]) {
      assert.equal(vApproval(mutate(exApproval, (x) => (x.decision = d))), true);
    }
  });

  // --- run/attempt controls (9.3) ---

  await assertContractCase("run control: branch requires a checkpointId", () => {
    const base = { idempotencyKey: "i1", runId: "r1", expectedVersion: 3, action: "pause", reasonRef: { type: "text_blob", id: "t" } };
    assert.equal(vControl(base), true, JSON.stringify(vControl.errors, null, 2));
    const branchNoCheckpoint = mutate(base, (x) => (x.action = "branch"));
    assert.equal(vControl(branchNoCheckpoint), false);
    assert.equal(vControl(mutate(branchNoCheckpoint, (x) => (x.checkpointId = "cp1"))), true);
  });

  await assertContractCase("run control: unknown action rejected", () => {
    const base = { idempotencyKey: "i1", runId: "r1", expectedVersion: 3, action: "terminate", reasonRef: { type: "text_blob", id: "t" } };
    assert.equal(vControl(base), false);
  });

  await assertContractCase("agent attempt: steer requires steerMessageRef", () => {
    const base = { idempotencyKey: "i1", agentAttemptId: "a1", expectedVersion: 2, action: "retry" };
    assert.equal(vAttempt(base), true, JSON.stringify(vAttempt.errors, null, 2));
    const steer = mutate(base, (x) => (x.action = "steer"));
    assert.equal(vAttempt(steer), false);
    assert.equal(vAttempt(mutate(steer, (x) => (x.steerMessageRef = { type: "message", id: "m1" }))), true);
  });

  // --- command discipline ---

  await assertContractCase("all commands require an idempotency key and reject unknown fields", () => {
    assert.equal(vCreate(mutate(exCreate, (x) => delete x.idempotencyKey)), false);
    const forged = mutate(exApproval, (x) => (x.forgedDecider = { kind: "human", id: "boss" }));
    assert.equal(vApproval(forged), false);
  });
}
