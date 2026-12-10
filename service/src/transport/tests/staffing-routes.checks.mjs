/** Staffing route contracts backed by production services and a temporary SQLite event store. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StaffingService,
  StaffingSuggestionService,
} from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerStaffingRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify human transition authority, grant cutover, projections, idempotency and bounded agent suggestions through HTTP. */
export async function verifyContract() {
  const TOKEN = "staffing-routes-test-token-with-thirty-two-bytes";

  /** Hash staffing and suggestion command fingerprints for exact-replay checks. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");

  const ASSIGNMENTS = [
    {
      subjectId: "human:alex",
      displayName: "Alex",
      scopeId: "scope-1",
      roleVersion: "role@1",
    },
  ];

  /** Create isolated staffing services, authority and operation captures for one actor kind. */
  async function fixture({ actorKind = "human", coOwners = [] } = {}) {
    const directory = mkdtempSync(join(tmpdir(), "staffing-routes-"));
    const events = new SqliteEventStore({ dbPath: join(directory, "events.db") });
    let sequence = 0;
    const clock = { now: () => "2026-07-25T12:00:00.000Z" };
    const eventIds = { nextId: () => `event-${(sequence += 1)}` };
    const staffingFingerprintPreimages = [];

    const grants = { issued: [], revoked: [] };
    const staffing = new StaffingService({
      events,
      clock,
      eventIds,
      grants: {

        /** Record the successor attempt and return its synthetic role grant. */
        async issueGrants(request) {
          grants.issued.push(request.successorAttemptId);
          return {
            grantIds: [`${request.successorAttemptId}:g1`],
            roleVersion: request.targetRoleVersion,
            issuedAt: clock.now(),
          };
        },
        /** Record the predecessor attempt revoked at cutover. */
        async revokeGrants({ attemptId }) {
          grants.revoked.push(attemptId);
        },
      },
      activation: {

        /** Report every required activation condition as committed for the cutover fixture. */
        async observeAgreement() {
          return {
            committedStaffingState: true,
            contextReceipt: true,
            grants: true,
            attemptLease: true,
            workflowBinding: true,
          };
        },
      },
    });

    const suggestions = new StaffingSuggestionService({
      events,
      clock,
      eventIds,
      digest,
      /** Return the bounded suggestion policy exercised by the HTTP cases. */
      policyFor: async () => ({
        enabled: true,
        maxPerAgentPerWindow: 3,
        maxPerWorkItemPerWindow: 5,
        windowMinutes: 60,
      }),
    });

    const ids = { nextId: () => `request-${(sequence += 1)}` };
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-1",
        subjectId: actorKind === "human" ? "human:alex" : "agent-a",
      }),
      requestIds: ids,
      correlationIds: ids,

      /** Bind staffing routes to production services and the fixture read/authority ports. */
      registerRoutes(instance) {
        registerStaffingRoutes(instance, {
          staffing,
          suggestions,

          /** Hash staffing and suggestion command fingerprints for exact-replay checks. */
          digest(preimage) {
            staffingFingerprintPreimages.push(preimage);
            return digest(preimage);
          },
          readModel: {

            /** Expose the authoritative active assignment used by roster and role previews. */
            async assignments() {
              return ASSIGNMENTS;
            },

            /** Return no pre-existing transition projections. */
            async transitions() {
              return [];
            },

            /** Expose the case-selected owners who would remain after the role change. */
            async coOwners() {
              return coOwners;
            },
          },
          authorizer: {

            /** Build staffing and suggestion authority only for the fixture project. */
            async authorize(input) {
              if (input.projectId !== "project-1") return { status: "denied" };
              return {
                status: "authorized",
                staffing: {
                  tenantId: input.tenantId,
                  projectId: "project-1",
                  actor: { kind: actorKind === "human" ? "user" : "agent", id: input.subjectId },
                  correlationId: "correlation-1",
                  classification: ["internal"],
                },
                suggestion: {
                  tenantId: input.tenantId,
                  projectId: "project-1",
                  actorId: input.subjectId,
                  actorKind,
                  correlationId: "correlation-1",
                  classification: ["internal"],
                },
              };
            },
          },
        });
      },
    });

    return {
      server,
      grants,
      staffingFingerprintPreimages,
      cleanup: async () => {
        await server.close();
        events.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      },
    };
  }

  const auth = { "x-orchestra-session": TOKEN };

  /** Inject an authenticated staffing command with its exact payload. */
  const post = (server, url, payload) =>
    server.inject({ method: "POST", url, headers: auth, payload });

  const proposal = {
    projectId: "project-1",
    transitionId: "stf-1",
    scopeId: "scope-1",
    predecessorAttemptId: "att-pred",
    sourceRoleVersion: "role@1",
    targetRoleVersion: "role@2",
    boundary: "checkpoint",
    idempotencyKey: "propose-1",
  };

  await assertContractCase("NFR-SEC-001: staffing routes reject unauthenticated requests", async () => {
    const context = await fixture();
    try {
      const response = await context.server.inject({
        method: "GET",
        url: "/phase3/staffing/roster?projectId=project-1",
      });
      assert.equal(response.statusCode, 401);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("ADR-022 §3: an inaccessible project is indistinguishable from a missing one", async () => {
    const context = await fixture();
    try {
      const response = await context.server.inject({
        method: "GET",
        url: "/phase3/staffing/roster?projectId=project-other",
        headers: auth,
      });
      // Hide whether an inaccessible project exists.
      assert.equal(response.statusCode, 404);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("STAFF-120: the roster is served from the server projection", async () => {
    const context = await fixture();
    try {
      const response = await context.server.inject({
        method: "GET",
        url: "/phase3/staffing/roster?projectId=project-1",
        headers: auth,
      });
      assert.equal(response.statusCode, 200);
      const [entry] = response.json().entries;
      assert.equal(entry.subjectId, "human:alex");
      assert.equal(entry.assignmentState, "active");
      assert.equal(entry.mayAct, true);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("STAFF-114: an orphaning change is refused by the server, with no delta to render", async () => {
    const context = await fixture({ coOwners: [] });
    try {
      const response = await post(context.server, "/phase3/staffing/role-change/preview", {
        projectId: "project-1",
        scopeId: "scope-1",
        subjectId: "human:alex",
        toRoleVersion: "role@2",
        boundary: "checkpoint",
      });
      assert.equal(response.statusCode, 200);
      const { preview } = response.json();
      assert.equal(preview.permitted, false);
      assert.equal(preview.refusal, "wouldOrphanDuty");
      assert.equal(preview.delta, undefined);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("P3-34: a vacate preview names the remaining owner, not the vacating subject", async () => {
    const context = await fixture({ coOwners: ["human:sam"] });
    try {
      const response = await post(context.server, "/phase3/staffing/role-change/preview", {
        projectId: "project-1",
        scopeId: "scope-1",
        subjectId: "human:alex",
        toRoleVersion: "role@2",
        boundary: "checkpoint",
      });
      const { preview } = response.json();
      assert.equal(preview.permitted, true);
      assert.equal(preview.delta.vacates, true);
      assert.equal(preview.delta.ownerAfter, undefined);
      assert.deepEqual(preview.delta.remainingOwners, ["human:sam"]);
      // The preview derives the prior role from the server-side assignment.
      assert.equal(preview.delta.roleBefore, "role@1");
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("ADR-040 §2: an agent cannot propose a transition", async () => {
    const context = await fixture({ actorKind: "agent" });
    try {
      const response = await post(context.server, "/phase3/staffing/transitions", proposal);
      // Hide the human-only transition surface from agent sessions.
      assert.equal(response.statusCode, 404);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("NFR-REL-001: a staffing idempotency key cannot recover a changed payload", async () => {
    const context = await fixture();
    try {
      const first = await post(
        context.server,
        "/phase3/staffing/transitions",
        proposal,
      );
      assert.equal(first.statusCode, 201, first.body);

      const exactRetry = await post(
        context.server,
        "/phase3/staffing/transitions",
        proposal,
      );
      assert.equal(exactRetry.statusCode, 201, exactRetry.body);

      const mutatedRetry = await post(
        context.server,
        "/phase3/staffing/transitions",
        { ...proposal, targetRoleVersion: "role@3" },
      );
      assert.equal(mutatedRetry.statusCode, 409, mutatedRetry.body);

      const [firstPreimage, exactPreimage, changedPreimage] =
        context.staffingFingerprintPreimages;
      assert.equal(firstPreimage, exactPreimage);
      assert.notEqual(firstPreimage, changedPreimage);
      const bound = JSON.parse(firstPreimage);
      assert.deepEqual(bound.slice(0, 6), [
        "orchestra.staffing-route-command.v1",
        "propose",
        "tenant-1",
        "project-1",
        "user",
        "human:alex",
      ]);
      assert.equal(bound[6].targetRoleVersion, "role@2");
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("ADR-040 §2: the cutover route accepts no predecessor or target role", async () => {
    const context = await fixture();
    try {
      await post(context.server, "/phase3/staffing/transitions", proposal);
      for (const [kind, extra] of [
        ["evaluate", {}],
        ["evaluated", { outcome: "eligible" }],
        ["boundaryReached", {}],
        ["quiesced", {}],
      ]) {
        const step = await post(
          context.server,
          "/phase3/staffing/transitions/stf-1/commands",
          { projectId: "project-1", kind, idempotencyKey: `k-${kind}`, ...extra },
        );
        assert.equal(step.statusCode, 202, `${kind} failed: ${step.body}`);
      }

      // Reject a caller-selected predecessor before cutover.
      const smuggled = await post(context.server, "/phase3/staffing/transitions/stf-1/cutover", {
        projectId: "project-1",
        idempotencyKey: "cut-1",
        predecessorAttemptId: "att-someone-else",
      });
      assert.equal(smuggled.statusCode, 400);

      const cutover = await post(context.server, "/phase3/staffing/transitions/stf-1/cutover", {
        projectId: "project-1",
        idempotencyKey: "cut-1",
      });
      assert.equal(cutover.statusCode, 202);
      // Cutover revokes the proposal-bound predecessor and grants the derived successor.
      assert.deepEqual(context.grants.revoked, ["att-pred"]);
      assert.deepEqual(context.grants.issued, ["stf-1:successor:4"]);
      assert.deepEqual(
        context.staffingFingerprintPreimages.map(
          (preimage) => JSON.parse(preimage)[1],
        ),
        ["propose", "apply", "apply", "apply", "apply", "cutover"],
      );
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("P3-34: cutoverCommitted is not reachable through the generic command route", async () => {
    const context = await fixture();
    try {
      await post(context.server, "/phase3/staffing/transitions", proposal);
      const response = await post(
        context.server,
        "/phase3/staffing/transitions/stf-1/commands",
        {
          projectId: "project-1",
          kind: "cutoverCommitted",
          idempotencyKey: "sneak",
        },
      );
      // Commit remains reachable only through the dedicated cutover path.
      assert.equal(response.statusCode, 400);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("STAFF-102: an agent emits a suggestion; identity is not a body field", async () => {
    const context = await fixture({ actorKind: "agent" });
    try {
      const response = await post(context.server, "/phase3/staffing/suggestions", {
        projectId: "project-1",
        scopeId: "scope-1",
        affectedWorkItemId: "wi-1",
        suggestedRoleVersion: "reviewer@2",
        reason: "Blocked; suggest adding a reviewer.",
        idempotencyKey: "sug-1",
      });
      assert.equal(response.statusCode, 201);
      assert.equal(response.json().suggestion.emittedByAgentId, "agent-a");

      // Reject caller-selected agent attribution.
      const smuggled = await post(context.server, "/phase3/staffing/suggestions", {
        projectId: "project-1",
        scopeId: "scope-1",
        affectedWorkItemId: "wi-2",
        suggestedRoleVersion: "reviewer@2",
        reason: "r",
        idempotencyKey: "sug-2",
        emittedByAgentId: "agent-impersonated",
      });
      assert.equal(smuggled.statusCode, 400);
    } finally {
      await context.cleanup();
    }
  });

  await assertContractCase("ADR-040 §2: an agent cannot Assign its own suggestion", async () => {
    const context = await fixture({ actorKind: "agent" });
    try {
      const created = await post(context.server, "/phase3/staffing/suggestions", {
        projectId: "project-1",
        scopeId: "scope-1",
        affectedWorkItemId: "wi-1",
        suggestedRoleVersion: "reviewer@2",
        reason: "r",
        idempotencyKey: "sug-1",
      });
      const { suggestionId } = created.json().suggestion;
      const response = await post(
        context.server,
        `/phase3/staffing/suggestions/${suggestionId}/assign`,
        { projectId: "project-1", idempotencyKey: "a-1" },
      );
      assert.notEqual(response.statusCode, 202);
    } finally {
      await context.cleanup();
    }
  });
}
