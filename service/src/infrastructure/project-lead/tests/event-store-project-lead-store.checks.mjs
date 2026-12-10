/** Project Lead designation persistence and receipt scope using a real SQLite event store. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProjectLeadService,
} from "../../../../dist/application/index.js";
import {
  EventStoreProjectLeadStore,
  SqliteEventStore,
} from "../../../../dist/infrastructure/index.js";
import {
  FakeProjectLeadContextReceipts,
  FakeProjectLeadEligibility,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify designation replay after reopening the database and refusal to recover another project receipt. */
export async function verifyContract() {
  const assignment = {
    logicalAgentId: "agent:lead",
    assignmentId: "assignment:lead",
    assignmentGeneration: 1,
    responsibilityAssignmentId: "responsibility:lead",
    responsibilityGeneration: 1,
    roleVersion: "project-lead@1",
    grantGeneration: 1,
  };
  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "user", id: "user:owner" },
    correlationId: "correlation:lead",
    classification: ["internal"],
    permissions: ["projectLead:staff"],
  };
  const command = {
    assignmentId: assignment.assignmentId,
    expectedAssignmentGeneration: 1,
    expectedResponsibilityGeneration: 1,
    designationReasonRef: "decision:user-designated",
    responsibilityCatalogVersion: "catalog:v1",
    scopeVersion: "scope:v1",
    policyVersion: "policy:v1",
    idempotencyKey: "designate-1",
    idempotencyFingerprint: "fingerprint:designate-1",
    expectedVersion: 0,
    expectedGeneration: 0,
  };

  /** Wire a Lead service to a temporary event store, registered eligibility and a refusing cutover stub. */
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "project-lead-store-"));
    const dbPath = join(root, "orchestra.db");
    const events = new SqliteEventStore({
      dbPath,
      clock: { now: () => "2026-07-26T10:00:00.000Z" },
      idGenerator: { nextId: () => "stored-event-id" },
    });
    let cutoverCalls = 0;
    const store = new EventStoreProjectLeadStore({
      events,
      cutovers: {

        /** Refuse staffing cutover; designation and receipt replay should not invoke this path. */
        async replaceAtStaffingCutover() {
          cutoverCalls += 1;
          throw new Error("cutover test seam");
        },
      },
    });
    const eligibility = new FakeProjectLeadEligibility();
    eligibility.register(assignment);
    const service = new ProjectLeadService({
      store,
      eligibility,
      contextReceipts: new FakeProjectLeadContextReceipts(),
      clock: { now: () => "2026-07-26T10:00:00.000Z" },
      eventIds: { nextId: () => "lead-event-id" },
    });
    return {
      root,
      events,
      store,
      service,

      get cutoverCalls() {
        return cutoverCalls;
      },
    };
  }

  await assertContractCase("PM-101/108: event-store Lead adapter persists and deduplicates after restart", async () => {
    const context = fixture();
    try {
      const first = await context.service.designate(command, authority);
      assert.equal(first.append.status, "appended");
      context.events.close();

      const restartedEvents = new SqliteEventStore({
        dbPath: join(context.root, "orchestra.db"),
      });
      try {
        const restartedStore = new EventStoreProjectLeadStore({
          events: restartedEvents,
          cutovers: {

            /** Refuse staffing cutover; designation and receipt replay should not invoke this path. */
            async replaceAtStaffingCutover() {
              throw new Error("not used");
            },
          },
        });
        const eligibility = new FakeProjectLeadEligibility();
        eligibility.register(assignment);
        const restarted = new ProjectLeadService({
          store: restartedStore,
          eligibility,
          contextReceipts: new FakeProjectLeadContextReceipts(),
          clock: { now: () => "2026-07-26T10:05:00.000Z" },
          eventIds: { nextId: () => "must-not-append" },
        });
        const repeated = await restarted.designate(command, authority);
        assert.equal(repeated.append.status, "deduplicated");
        assert.equal(repeated.recovered, true);
        assert.equal((await restarted.load(authority)).currentGeneration, 1);
      } finally {
        restartedEvents.close();
      }
    } finally {
      try {
        context.events.close();
      } catch {
        // The success path closes before restart.
      }
      rmSync(context.root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  await assertContractCase("NFR-SEC-001: receipt lookup is bound to the exact project aggregate", async () => {
    const context = fixture();
    try {
      await context.service.designate(command, authority);
      assert.deepEqual(
        await context.store.lookupReceipt({
          tenantId: "tenant-1",
          projectId: "project-other",
          idempotencyKey: command.idempotencyKey,
          idempotencyFingerprint: command.idempotencyFingerprint,
        }),
        { status: "idempotencyConflict" },
      );
    } finally {
      context.events.close();
      rmSync(context.root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });
}
