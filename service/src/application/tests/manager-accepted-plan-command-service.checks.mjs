/** Manager command contracts for materializing an already human-accepted Plan head. */

import assert from "node:assert/strict";
import {
  ManagerAcceptedPlanCommandService,
} from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact accepted-head, version and eligible-owner binding before Jira persistence. */
export async function verifyContract() {
  const authority = {
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    aclSnapshotId: "acl-1",
    retentionPolicyId: "retention-1",
    actor: { kind: "agent", id: "manager-1" },
    correlationId: "correlation-1",
    classification: ["internal"],
    permissions: ["workItem:write", "workItem:assign"],
  };

  const planVersion = {
    id: "plan-version-1",
    ordinal: 1,
    contentHash: `sha256:${"1".repeat(64)}`,
    requirementSetBinding: {
      tenantId: "tenant-1",
      projectId: "project-1",
      requirementSetId: "requirements-1",
      requirementSetVersionId: "requirements-version-1",
      requirementSetOrdinal: 1,
      requirementSetContentHash: `sha256:${"2".repeat(64)}`,
    },
    content: {
      objectiveRef: "message:user-objective",
      templateKind: "managerAuthored",
      templateVersion: "managerAuthored-v1",
      milestones: [],
      features: [{ featureId: "feature-1", assignedAgentId: "agent-1" }],
      tasks: [],
      assumptions: [],
      openQuestions: [],
    },
    authoredBy: { kind: "agent", id: "manager-1" },
    contextReceiptId: "receipt-1",
    policyVersion: "manager-plan-command-v1",
    proposedAt: "2026-08-13T00:00:00.000Z",
  };

  /** Create a selected Plan state and record accepted-Plan persistence calls. */
  function fixture(overrides = {}) {
    const calls = [];
    const state = {
      id: "plan-1",
      tenantId: "tenant-1",
      projectId: "project-1",
      version: 2,
      versions: [planVersion],
      acceptedHead: {
        versionId: planVersion.id,
        contentHash: planVersion.contentHash,
      },
      ...overrides,
    };
    const service = new ManagerAcceptedPlanCommandService({
      plans: { /** Return the case-selected Plan aggregate state. */
      async load() { return state; } },
      jira: {

        /** Capture exact Plan materialization input without creating Jira work. */
        async persistAcceptedPlan(input) {
          calls.push(structuredClone(input));
          return { featureIds: [], activations: [] };
        },
      },
    });
    return { calls, service };
  }

  const input = {
    projectId: "project-1",
    sourceMessageId: "message-accept-plan",
    managerId: "manager-1",
    reply: "The accepted plan is materialized.",
    actions: [{
      clientRef: "materialize-plan",
      action: "materialize",
      planId: "plan-1",
      planVersionId: "plan-version-1",
      expectedVersion: 2,
    }],
    eligibleAgentIds: new Set(["agent-1"]),
    authority,
  };

  await assertContractCase("PM-105/REQ-105: materialization binds the exact human-accepted Plan head", async () => {
    const context = fixture();
    await context.service.apply(input);
    assert.equal(context.calls.length, 1);
    assert.equal(context.calls[0].planId, "plan-1");
    assert.deepEqual(context.calls[0].planVersion, planVersion);
    assert.deepEqual(context.calls[0].authority, authority);
  });

  await assertContractCase("PM-105/REQ-106: stale, unaccepted, or ineligible Plan materialization is refused", async () => {
    await assert.rejects(
      fixture().service.apply({ ...input, actions: [{ ...input.actions[0], expectedVersion: 1 }] }),
      /MANAGER_ACCEPTED_PLAN_BINDING_INVALID/u,
    );
    await assert.rejects(
      fixture({ acceptedHead: undefined }).service.apply(input),
      /MANAGER_ACCEPTED_PLAN_BINDING_INVALID/u,
    );
    await assert.rejects(
      fixture().service.apply({ ...input, eligibleAgentIds: new Set(["agent-other"]) }),
      /MANAGER_ACCEPTED_PLAN_OWNER_INVALID/u,
    );
  });
}
