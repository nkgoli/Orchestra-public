/** Checks staffing command shapes and keeps suggestions separate from assignment authority. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates non-binding suggestions, server-derived requester identity, versioned commands, scheduling, and approval-only waiver fields. */
export async function verifyContract() {
  // P0-11 — human-only staffing command schema tests (Amendment A4, baseline 6.8, 14.12).
  // The scope-critical assertions here guard A4/A5.3: agents get no staffing authority and
  // a suggestion cannot smuggle an assignee.
  // Run: npm test -w schemas

  const here = dirname(fileURLToPath(import.meta.url));

  /** Reads a schema or example relative to this test module. */
  const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));

  const common = load("../common/common.v1.schema.json");
  const switchRequest = load("../staffing-commands/role-switch-request.v1.schema.json");
  const switchDecision = load("../staffing-commands/role-switch-decision.v1.schema.json");
  const assignmentCmd = load("../staffing-commands/role-assignment-command.v1.schema.json");
  const suggestionCreate = load("../staffing-commands/staffing-suggestion-create.v1.schema.json");
  const suggestionResolve = load("../staffing-commands/staffing-suggestion-resolve.v1.schema.json");

  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  ajv.addSchema(common);
  const vSwitch = ajv.compile(switchRequest);
  const vDecision = ajv.compile(switchDecision);
  const vAssign = ajv.compile(assignmentCmd);
  const vSuggest = ajv.compile(suggestionCreate);
  const vResolve = ajv.compile(suggestionResolve);

  /** Clones the valid baseline before applying a case-specific change. */
  const mutate = (base, fn) => { const c = structuredClone(base); fn(c); return c; };

  const exSwitch = load("../staffing-commands/examples/role-switch-request.valid.json");
  const exSuggest = load("../staffing-commands/examples/staffing-suggestion-create.valid.json");

  await assertContractCase("valid examples validate", () => {
    assert.equal(vSwitch(exSwitch), true, JSON.stringify(vSwitch.errors, null, 2));
    assert.equal(vSuggest(exSuggest), true, JSON.stringify(vSuggest.errors, null, 2));
  });

  // --- A4 scope guardrails (the reason this feature exists) ---

  await assertContractCase("SCOPE: a staffing suggestion cannot carry an assignee (STAFF-102 non-binding)", () => {
    for (const smuggle of [
      { assigneeId: "agi_self" },
      { assignee: { kind: "agent", id: "agi_self" } },
      { fillWith: "agi_self" },
      { autoAssign: true },
    ]) {
      const bad = mutate(exSuggest, (x) => Object.assign(x, smuggle));
      assert.equal(vSuggest(bad), false, `must reject smuggled field: ${JSON.stringify(smuggle)}`);
    }
  });

  await assertContractCase("SCOPE: suggestion accepts only a role KEY + reason + affected item", () => {
    assert.equal(vSuggest(mutate(exSuggest, (x) => delete x.suggestedRoleKey)), false);
    assert.equal(vSuggest(mutate(exSuggest, (x) => delete x.affectedWorkItemId)), false);
  });

  await assertContractCase("SCOPE: role switch request carries no requester identity (server-derived, no AI-origin path)", () => {
    // A requestedBy/trigger field would reopen the AI-origin path removed by A4.3 — reject it.
    assert.equal(vSwitch(mutate(exSwitch, (x) => (x.requestedBy = { kind: "agent", id: "agi_self" }))), false);
    assert.equal(vSwitch(mutate(exSwitch, (x) => (x.trigger = "AGENT_REQUEST"))), false);
  });

  // --- command mechanics ---

  await assertContractCase("every mutating command requires an idempotency key", () => {
    assert.equal(vSwitch(mutate(exSwitch, (x) => delete x.idempotencyKey)), false);
    assert.equal(vSuggest(mutate(exSuggest, (x) => delete x.idempotencyKey)), false);
  });

  await assertContractCase("role switch: SCHEDULED_TIME boundary requires scheduledTime", () => {
    const bad = mutate(exSwitch, (x) => (x.boundary = "SCHEDULED_TIME"));
    assert.equal(vSwitch(bad), false);
    const ok = mutate(exSwitch, (x) => { x.boundary = "SCHEDULED_TIME"; x.scheduledTime = "2026-07-30T12:00:00Z"; });
    assert.equal(vSwitch(ok), true, JSON.stringify(vSwitch.errors, null, 2));
  });

  await assertContractCase("role switch: unknown boundary/responsibility kind rejected", () => {
    assert.equal(vSwitch(mutate(exSwitch, (x) => (x.boundary = "IMMEDIATELY"))), false);
    assert.equal(vSwitch(mutate(exSwitch, (x) => (x.responsibilityChanges[0].kind = "OWNER"))), false);
  });

  await assertContractCase("switch decision: waiver only allowed when approving (STAFF-111)", () => {
    const approveWithWaiver = { idempotencyKey: "i1", roleSwitchId: "rs1", expectedVersion: 2, action: "approve", reasonRef: { type: "text_blob", id: "t" }, waiver: { reasonRef: { type: "text_blob", id: "w" }, policyRef: { type: "policy", id: "p" } } };
    assert.equal(vDecision(approveWithWaiver), true, JSON.stringify(vDecision.errors, null, 2));
    const rejectWithWaiver = mutate(approveWithWaiver, (x) => (x.action = "reject"));
    assert.equal(vDecision(rejectWithWaiver), false, "waiver on reject must be rejected");
  });

  await assertContractCase("switch decision: waiver requires both reason and policy", () => {
    const bad = { idempotencyKey: "i1", roleSwitchId: "rs1", expectedVersion: 2, action: "approve", reasonRef: { type: "text_blob", id: "t" }, waiver: { reasonRef: { type: "text_blob", id: "w" } } };
    assert.equal(vDecision(bad), false);
  });

  await assertContractCase("role assignment: create requires role version + mode; suspend/end require expected version", () => {
    const create = { idempotencyKey: "i1", action: "create", agentInstanceId: "a1", scope: { type: "project", id: "p1" }, reasonRef: { type: "text_blob", id: "r" }, roleDefinitionVersionId: "rdv1", mode: "PRIMARY" };
    assert.equal(vAssign(create), true, JSON.stringify(vAssign.errors, null, 2));
    assert.equal(vAssign(mutate(create, (x) => delete x.mode)), false);

    const end = { idempotencyKey: "i2", action: "end", agentInstanceId: "a1", scope: { type: "project", id: "p1" }, reasonRef: { type: "text_blob", id: "r" }, expectedAssignmentVersion: 4 };
    assert.equal(vAssign(end), true, JSON.stringify(vAssign.errors, null, 2));
    assert.equal(vAssign(mutate(end, (x) => delete x.expectedAssignmentVersion)), false);
  });

  await assertContractCase("suggestion resolve: action enum enforced", () => {
    const ok = { idempotencyKey: "i1", suggestionId: "sg1", action: "dismiss" };
    assert.equal(vResolve(ok), true, JSON.stringify(vResolve.errors, null, 2));
    assert.equal(vResolve(mutate(ok, (x) => (x.action = "auto_assign"))), false);
  });
}
