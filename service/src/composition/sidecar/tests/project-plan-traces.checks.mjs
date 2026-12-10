/**
 * DIAGNOSTICS.md/ADR-311 end to end: the coordinates the app records for a plan decision find its plan and
 * HTTP records in the sidecar log; and Plan mode's blank plan is recorded by the human's first edit.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Run the plan trace journey through the composed sidecar. */
export async function verifyContract() {
  await assertContractCase("DIAGNOSTICS/PM-135: a plan decision's idempotency key and request ID lead to its plan and HTTP records", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-plan-traces-"));
    const diagnostics = new FakeOperationalDiagnostics();
    const runtime = await startSidecar({ dataRoot: root, diagnostics });
    try {
      const headers = { "content-type": "application/json", accept: "application/json", "x-orchestra-session": runtime.sessionToken };
      const post = (path, body) => fetch(`http://127.0.0.1:${runtime.port}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      // The app names projects and decisions with UUIDs.
      const projectId = "7f3c1b1e-2d4a-4c3b-9a55-0c8f2b6d9e11";
      const agent = (id, name, role) => ({ id, name, role, color: "#8f82ff", runtimeKind: "codex-cli" });
      const created = await post("/projects", { project: { id: projectId, name: "SampleGame", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1, team: { manager: agent("agent-maya", "Maya", "Project Manager"),
          consultants: [agent("agent-eli", "Eli", "Software Engineer")] } }, expectedVersion: 1, idempotencyKey: "create-sample-game" });
      assert.equal(created.status, 201, await created.clone().text());

      const start = { expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "game" }, { op: "startAt", stageId: "app-features" }],
        idempotencyKey: "0b6c2f1e-8d9a-4e57-a1c3-5f7e9d2b4a60" };
      const started = await post(`/projects/${projectId}/plan/edits`, start);
      assert.equal(started.status, 202, await started.clone().text());
      // A second start from a view that has not refreshed is refused with the plan's own code.
      const again = { ...start, idempotencyKey: "4e2d9c7b-1a3f-4b6e-8c5d-2f9a7e1b3c80" };
      const refused = await post(`/projects/${projectId}/plan/edits`, again);
      assert.equal(refused.status, 409);
      const envelope = await refused.json();
      assert.equal(envelope.code, "PLAN_VERSION_CONFLICT");
      await new Promise(resolve => setImmediate(resolve));

      // The app's failure record carries the idempotency key as its operation, and the request ID from the response.
      const byOperation = id => diagnostics.records.filter(({ operationId }) => operationId === id)
        .map(({ code, stage, reasonCode, projectId: project }) => [code, stage, reasonCode, project]);
      assert.deepEqual(byOperation(start.idempotencyKey), [
        ["PROJECT_PLAN_DECISION_COMMITTED", "projectPlan:edit:created", undefined, projectId],
        ["PROJECT_PLAN_MESSAGE_DELIVERED", "projectPlan:deliver", undefined, projectId]]);
      assert.deepEqual(byOperation(again.idempotencyKey), [["PROJECT_PLAN_DECISION_REFUSED", "projectPlan:edit", "PLAN_VERSION_CONFLICT", projectId]]);
      const requestId = refused.headers.get("x-request-id");
      assert.ok(requestId);
      assert.deepEqual(diagnostics.records.filter(record => record.requestId === requestId).map(({ code, reasonCode, statusCode }) => [code, reasonCode, statusCode]),
        [["HTTP_HANDLER_FAILED", "PLAN_VERSION_CONFLICT", 409]]);
      // The error envelope quotes the same record the sidecar wrote.
      assert.equal(envelope.diagnosticId, diagnostics.records.find(record => record.requestId === requestId).diagnosticId);

      // Every plan record is one the file sink admits, and none carries plan or message text.
      const planRecords = diagnostics.records.filter(({ code }) => code.startsWith("PROJECT_PLAN_"));
      assert.ok(planRecords.length >= 4);
      for (const { diagnosticId: _id, ...event } of planRecords) {
        const built = buildDiagnosticRecord({ ...event, component: "sidecar", observedAt: "2026-09-29T00:00:00.000Z", diagnosticId: "diagnostic:fixture" });
        assert.equal(built.ok, true, JSON.stringify({ code: event.code, built }));
      }
      const text = JSON.stringify(planRecords);
      for (const content of ["Game playbook", "App features", "SampleGame", "Planning"]) assert.equal(text.includes(content), false, content);
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("UI-171/PM-135: a project without a plan opens on the blank plan, and the human's first edit on it records the plan", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-blank-plan-"));
    const runtime = await startSidecar({ dataRoot: root, diagnostics: new FakeOperationalDiagnostics() });
    try {
      const headers = { "content-type": "application/json", accept: "application/json", "x-orchestra-session": runtime.sessionToken };
      const post = (path, body) => fetch(`http://127.0.0.1:${runtime.port}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      const agent = (id, name, role) => ({ id, name, role, color: "#8f82ff", runtimeKind: "codex-cli" });
      const created = await post("/projects", { project: { id: "blank", name: "Blank", organization: "Local", environment: "Development",
        dataClassification: "local", definitionSchemaVersion: 1, team: { manager: agent("agent-maya", "Maya", "Project Manager"), consultants: [] } },
        expectedVersion: 1, idempotencyKey: "create-blank" });
      assert.equal(created.status, 201, await created.clone().text());
      const plans = async () => {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/client/cockpit?projectId=blank`, { headers });
        assert.equal(response.status, 200);
        const { plan, blankPlan } = (await response.json()).projection.workHierarchy;
        return { plan, blankPlan };
      };
      // Nothing is stored until the human changes it: the blank plan is Phase 0 Planning alone, at version 0.
      const before = await plans();
      assert.equal(before.plan, undefined);
      assert.deepEqual([before.blankPlan.version, before.blankPlan.phases.map(({ id, title, status, nodes }) => [id, title, status, nodes.length])],
        [0, [["phase-0", "Planning", "active", 0]]]);
      // The first edit, made on the blank plan at its version, records the plan with it; the blank plan then gives way.
      const edited = await post("/projects/blank/plan/edits", { expectedVersion: 0,
        ops: [{ op: "addTask", stageId: "phase-0", id: "task-1a2b3c4d", title: "Sketch the idea" }], idempotencyKey: "blank-first-edit" });
      assert.equal(edited.status, 202, await edited.clone().text());
      const after = await plans();
      assert.equal(after.blankPlan, undefined);
      assert.deepEqual([after.plan.version, after.plan.phases.map(({ id, nodes }) => [id, nodes.map(({ title }) => title)])],
        [1, [["phase-0", ["Sketch the idea"]]]]);
    } finally {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
