/** Manager Requirement Set command contracts over recording aggregate ports. */

import assert from "node:assert/strict";
import {
  ManagerRequirementCommandService,
} from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify authored content and source bindings pass unchanged, and accepted-head revisions require an impact assessment. */
export async function verifyContract() {
  const sourceMessageId = "message:user-request";
  const content = {
    desiredOutcome: "Record progressive requirements.",
    functionalRequirements: [{
      key: "FR-1",
      text: "The requirement history is queryable.",
      sourceKeys: ["request"],
      priority: "P1",
      priorityRationale: "This is the requested outcome.",
    }],
    nonfunctionalRequirements: [],
    constraints: [],
    exclusions: [],
    priorities: [],
    assumptions: [],
    openQuestions: [],
    acceptanceCriteria: [{
      key: "AC-1",
      text: "The version is returned in Manager context.",
      sourceKeys: ["request"],
      requirementKeys: ["FR-1"],
      verifierKind: "human",
      evidenceSchemaId: "evidence:requirement-query-v1",
    }],
    risks: [],
    dependencies: [],
    sources: [{
      key: "request",
      kind: "chatMessage",
      ref: sourceMessageId,
      required: true,
    }],
    extension: {
      kind: "managerAuthored",
      version: "managerAuthored-v1",
      categories: [],
    },
  };

  await assertContractCase("REQ-101/102 PM-104: Manager requirement transport generates coordinates without inventing content", async () => {
    const observed = [];
    const service = new ManagerRequirementCommandService({
      requirementSets: {

        /** Capture the exact create command and caller authority. */
        async create(command, authority) {
          observed.push({ command, authority });
          return { append: { status: "appended" }, requestedState: {} };
        },

        /** Guard against an unexpected revision call. */
        async revise() {
          assert.fail("revise was not requested");
        },

        /** Guard against an unexpected proposal call. */
        async propose() {
          assert.fail("propose was not requested");
        },

        /** Guard against an unexpected withdrawal call. */
        async withdraw() {
          assert.fail("withdraw was not requested");
        },
      },
      digest: (value) => `digest:${value.length}`,
      uuid: (scope) => `uuid-${scope.length}`,
    });
    const authority = {
      tenantId: "local",
      projectId: "project-1",
      actor: { kind: "agent", id: "agent-manager" },
      correlationId: "correlation-1",
      classification: ["internal"],
      retentionPolicyId: "retention-1",
      permissions: ["requirementSet:write"],
    };
    await service.apply({
      projectId: "project-1",
      sourceMessageId,
      contextReceiptId: "context-receipt-1",
      actions: [{ clientRef: "create-v1", action: "create", content }],
      committedMessageIds: new Set([sourceMessageId]),
      authority,
    });

    assert.equal(observed.length, 1);
    assert.equal(observed[0].command.content, content);
    assert.equal(observed[0].command.contextReceiptId, "context-receipt-1");
    assert.match(observed[0].command.requirementSetId, /^requirement-set:uuid-/u);
    assert.match(observed[0].command.versionId, /^requirement-version:uuid-/u);
    assert.equal(observed[0].authority, authority);
    assert.deepEqual(authority.permissions, ["requirementSet:write"]);
  });

  await assertContractCase("REQ-101/103: Manager requirement transport rejects an uncommitted chat source", async () => {
    let called = false;
    const service = new ManagerRequirementCommandService({
      requirementSets: {

        /** Record any command that escapes source validation. */
        async create() {
          called = true;
          return { append: { status: "appended" }, requestedState: {} };
        },

        /** Record any revision that escapes source validation. */
        async revise() {
          called = true;
        },

        /** Record any proposal that escapes source validation. */
        async propose() {
          called = true;
        },

        /** Record any withdrawal that escapes source validation. */
        async withdraw() {
          called = true;
        },
      },
      digest: () => "digest",
      uuid: () => "uuid",
    });
    await assert.rejects(
      service.apply({
        projectId: "project-1",
        sourceMessageId,
        contextReceiptId: "context-receipt-1",
        actions: [{
          clientRef: "create-v1",
          action: "create",
          content: {
            ...content,
            sources: [{
              ...content.sources[0],
              ref: "message:not-committed",
            }],
          },
        }],
        committedMessageIds: new Set([sourceMessageId]),
        authority: {
          tenantId: "local",
          projectId: "project-1",
          actor: { kind: "agent", id: "agent-manager" },
          correlationId: "correlation-1",
          classification: ["internal"],
          retentionPolicyId: "retention-1",
          permissions: ["requirementSet:write"],
        },
      }),
      /MANAGER_REQUIREMENT_SOURCE_BINDING_INVALID/u,
    );
    assert.equal(called, false);
  });

  await assertContractCase("REQ-104/105 PM-105: accepted-head revisions require and preserve the Project Lead impact assessment", async () => {
    const revised = [];
    const requirementSets = {

      /** Return an aggregate whose current head is already accepted. */
      async load() {
        return {
          projectId: "project-1",
          acceptedHead: { versionId: "requirement-version:accepted" },
        };
      },

      /** Capture the revision after its impact assessment is validated. */
      async revise(command) {
        revised.push(command);
        return { append: { status: "appended" }, requestedState: {} };
      },

      /** Guard against an unexpected create call. */
      async create() { assert.fail("create was not requested"); },

      /** Guard against an unexpected proposal call. */
      async propose() { assert.fail("propose was not requested"); },

      /** Guard against an unexpected withdrawal call. */
      async withdraw() { assert.fail("withdraw was not requested"); },
    };
    const service = new ManagerRequirementCommandService({
      requirementSets,
      digest: () => "digest",
      uuid: () => "00000000-0000-4000-8000-000000000001",
    });
    const input = {
      projectId: "project-1",
      sourceMessageId,
      contextReceiptId: "context-receipt-2",
      committedMessageIds: new Set([sourceMessageId]),
      authority: {
        tenantId: "local",
        projectId: "project-1",
        actor: { kind: "agent", id: "agent-manager" },
        correlationId: "correlation-2",
        classification: ["internal"],
        retentionPolicyId: "retention-1",
        permissions: ["requirementSet:write"],
      },
    };
    const action = {
      clientRef: "revise-v2",
      action: "revise",
      requirementSetId: "requirement-set:1",
      expectedVersion: 3,
      parentVersionId: "requirement-version:accepted",
      content,
    };
    await assert.rejects(
      service.apply({ ...input, actions: [action] }),
      /MANAGER_REQUIREMENT_IMPACT_ASSESSMENT_REQUIRED/u,
    );
    const impactAssessment = {
      scheduleEffects: ["One delivery cycle is replaced."],
      budgetEffects: [],
      reworkRefs: ["feature:closed"],
      riskRefs: ["risk:compatibility"],
      approvalRefs: ["approval:human-requirement-review"],
      safeBoundaryHolds: ["plan-version:accepted"],
      unknownCategories: [],
    };
    await service.apply({
      ...input,
      actions: [{ ...action, impactAssessment }],
    });
    assert.equal(revised.length, 1);
    assert.deepEqual(revised[0].impactAssessment, impactAssessment);
  });
}
