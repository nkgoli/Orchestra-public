/** Project Lead designation route contracts backed by SQLite and fake assignment eligibility. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectLeadService } from "../../../dist/application/index.js";
import {
  EventStoreProjectLeadStore,
  SqliteEventStore,
} from "../../../dist/infrastructure/index.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerProjectLeadRoutes,
} from "../../../dist/transport/index.js";
import {
  FakeProjectLeadContextReceipts,
  FakeProjectLeadEligibility,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify human staffing authority, exact designation replay, changed-request conflicts and refusal before event append. */
export async function verifyContract() {
  const TOKEN = "project-lead-route-token-with-thirty-two-bytes";
  const assignment = {
    logicalAgentId: "agent:lead",
    assignmentId: "assignment:lead",
    assignmentGeneration: 2,
    responsibilityAssignmentId: "responsibility:lead",
    responsibilityGeneration: 3,
    roleVersion: "project-lead@1",
    grantGeneration: 4,
  };

  /** Create a SQLite-backed Lead service with selectable actor kind and staffing permission. */
  async function fixture({
    actorKind = "human",
    staffPermission = true,
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), "project-lead-routes-"));
    const events = new SqliteEventStore({ dbPath: join(root, "events.db") });
    const eligibility = new FakeProjectLeadEligibility();
    eligibility.register(assignment);
    let sequence = 0;
    const service = new ProjectLeadService({
      store: new EventStoreProjectLeadStore({
        events,
        cutovers: {

          /** Reject replacement because these routes exercise initial designation only. */
          async replaceAtStaffingCutover() {
            throw new Error("replacement not exposed by this route");
          },
        },
      }),
      eligibility,
      contextReceipts: new FakeProjectLeadContextReceipts(),
      clock: { now: () => "2026-07-26T10:10:00.000Z" },
      eventIds: { nextId: () => `lead-event-${++sequence}` },
    });
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-1",
        subjectId: actorKind === "human" ? "user:owner" : "agent:other",
      }),
      requestIds: { nextId: () => `request-${++sequence}` },
      correlationIds: { nextId: () => `correlation-${++sequence}` },

      /** Bind Lead routes to the service, eligible-candidate view and authority fixture. */
      registerRoutes(instance) {
        registerProjectLeadRoutes(instance, {
          service,
          candidates: {

            /** Expose the prepared assignment only in its fixture project. */
            async eligible(input) {
              return input.projectId === "project-1"
                ? [{ assignment, displayName: "Delivery Lead" }]
                : [];
            },
          },
          authorizer: {

            /** Build actor and staffing authority for the selected project, or deny access. */
            async authorize(input) {
              if (input.projectId !== "project-1") {
                return { status: "denied" };
              }
              return {
                status: "authorized",
                authority: {
                  tenantId: input.tenantId,
                  projectId: input.projectId,
                  actor: {
                    kind: actorKind === "human" ? "user" : "agent",
                    id: input.subjectId,
                  },
                  correlationId: "correlation:lead-route",
                  classification: ["internal"],
                  permissions: staffPermission
                    ? ["projectLead:staff"]
                    : [],
                },
                responsibilityCatalogVersion: "catalog:v1",
                scopeVersion: "scope:v1",
                policyVersion: "policy:v1",
              };
            },
          },
          digest: (preimage) =>
            createHash("sha256").update(preimage).digest("hex"),
        });
      },
    });
    return {
      server,
      events,
      eligibility,

      /** Close the server and event store before removing the owned temporary directory. */
      async cleanup() {
        await server.close();
        events.close();
        rmSync(root, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        });
      },
    };
  }

  const headers = { "x-orchestra-session": TOKEN };
  const body = {
    projectId: "project-1",
    assignmentId: assignment.assignmentId,
    assignmentGeneration: assignment.assignmentGeneration,
    responsibilityGeneration: assignment.responsibilityGeneration,
    expectedVersion: 0,
    expectedGeneration: 0,
    idempotencyKey: "designate-lead-1",
  };

  await assertContractCase("PM-101: human selects an eligible assignment and server commits the Lead", async () => {
    const context = await fixture();
    try {
      const before = await context.server.inject({
        method: "GET",
        url: "/phase4/project-lead?projectId=project-1",
        headers,
      });
      assert.equal(before.statusCode, 200);
      assert.deepEqual(before.json(), {
        attention: { status: "needsProjectLead", projectId: "project-1" },
        candidates: [{
          assignmentId: assignment.assignmentId,
          logicalAgentId: assignment.logicalAgentId,
          displayName: "Delivery Lead",
          assignmentGeneration: assignment.assignmentGeneration,
          responsibilityGeneration:
            assignment.responsibilityGeneration,
        }],
      });

      const designated = await context.server.inject({
        method: "POST",
        url: "/phase4/project-lead/designate",
        headers,
        payload: body,
      });
      assert.equal(designated.statusCode, 201, designated.body);
      assert.deepEqual(designated.json(), {
        attention: {
          status: "active",
          projectId: "project-1",
          bindingGeneration: 1,
          logicalAgentId: assignment.logicalAgentId,
        },
        recovered: false,
      });

      const after = await context.server.inject({
        method: "GET",
        url: "/phase4/project-lead?projectId=project-1",
        headers,
      });
      assert.equal(after.statusCode, 200);
      assert.deepEqual(after.json().candidates, []);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("PM-101/NFR-SEC-001: agent, missing auth, and inaccessible project reveal nothing", async () => {
    const human = await fixture();
    const agent = await fixture({ actorKind: "agent" });
    const noPermission = await fixture({ staffPermission: false });
    try {
      assert.equal(
        (
          await human.server.inject({
            method: "GET",
            url: "/phase4/project-lead?projectId=project-1",
          })
        ).statusCode,
        401,
      );
      assert.equal(
        (
          await human.server.inject({
            method: "GET",
            url: "/phase4/project-lead?projectId=project-other",
            headers,
          })
        ).statusCode,
        404,
      );
      assert.equal(
        (
          await agent.server.inject({
            method: "POST",
            url: "/phase4/project-lead/designate",
            headers,
            payload: body,
          })
        ).statusCode,
        404,
      );
      assert.equal(
        (
          await noPermission.server.inject({
            method: "POST",
            url: "/phase4/project-lead/designate",
            headers,
            payload: body,
          })
        ).statusCode,
        404,
      );
    } finally {
      await human.cleanup();
      await agent.cleanup();
      await noPermission.cleanup();
    }
  });

  await assertContractCase("PM-108: exact route retry recovers; changed meaning conflicts", async () => {
    const context = await fixture();
    try {
      const first = await context.server.inject({
        method: "POST",
        url: "/phase4/project-lead/designate",
        headers,
        payload: body,
      });
      assert.equal(first.statusCode, 201);
      context.eligibility.register(assignment, { active: false });
      const repeated = await context.server.inject({
        method: "POST",
        url: "/phase4/project-lead/designate",
        headers,
        payload: body,
      });
      assert.equal(repeated.statusCode, 200, repeated.body);
      assert.equal(repeated.json().recovered, true);

      const changed = await context.server.inject({
        method: "POST",
        url: "/phase4/project-lead/designate",
        headers,
        payload: {
          ...body,
          assignmentGeneration: assignment.assignmentGeneration + 1,
        },
      });
      assert.equal(changed.statusCode, 409, changed.body);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("PM-101: stale or unknown assignment is refused before append", async () => {
    const context = await fixture();
    try {
      const response = await context.server.inject({
        method: "POST",
        url: "/phase4/project-lead/designate",
        headers,
        payload: {
          ...body,
          assignmentId: "assignment:unknown",
        },
      });
      assert.equal(response.statusCode, 409);
      assert.equal(
        (
          await context.events.loadAggregate({
            tenantId: "tenant-1",
            aggregateType: "project_lead_binding",
            aggregateId: "project-1",
          })
        ).length,
        0,
      );
    } finally {
      await context.cleanup();
    }
  });
}
