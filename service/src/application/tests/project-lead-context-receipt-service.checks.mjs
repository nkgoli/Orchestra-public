// Verifies signed Project Lead context receipts and exact turn admission.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ProjectLeadContextReceiptService,
} from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run receipt preparation, replay, tamper, and invalidation contracts. */
export async function verifyContract() {

  const digest = (value) =>
    createHash("sha256").update(value, "utf8").digest("hex");

  const turn = {
    bindingGeneration: 3,
    logicalAgentId: "agent:lead",
    assignmentId: "assignment:lead",
    assignmentGeneration: 4,
    responsibilityAssignmentId: "responsibility:lead",
    responsibilityGeneration: 5,
    grantGeneration: 6,
    attemptId: "attempt:lead:1",
  };

  const query = {
    tenantId: "tenant-1",
    projectId: "project-1",
    runId: "run-1",
    workItemId: "project-room",
    logicalAgentId: turn.logicalAgentId,
    attemptId: turn.attemptId,
    turnId: "turn-1",
    purpose: "projectLead.objectiveDiscovery",
    destination: "anthropic",
    operation: "messages.create",
    runFeedPosition: "42",
    assignmentVersion: turn.assignmentGeneration,
    responsibilityVersion: turn.responsibilityGeneration,
    grantVersion: turn.grantGeneration,
    membershipVersion: 7,
    policyVersion: "policy-1",
    destinationCapabilityVersion: "anthropic-capability-1",
    compilerVersion: "compiler-1",
    rankingVersion: "ranker-1",
    rendererVersion: "renderer-1",
    tokenCounterVersion: "counter-1",
    adapterVersion: "adapter-1",
    invalidationPosition: "8",
    currentInvalidationPosition: "8",
    maxResults: 4,
    maxTokens: 100,
    createdAt: "2026-07-26T10:00:00.000Z",
  };

  const candidates = [
    {
      tenantId: "tenant-1",
      projectId: "project-1",
      recordId: "message-1",
      version: 1,
      content: "Build a collaborative AI factory.",
      contentHash: digest("Build a collaborative AI factory."),
      provenanceRef: "channel:project-room:message-1",
      classification: "internal",
      epistemicState: "verified",
      freshness: "current",
    },
  ];

  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "agent", id: turn.logicalAgentId },
    correlationId: "correlation-1",
    classification: ["internal"],
    permissions: ["projectLead:dispatch"],
  };

  /** Build a deterministic signer, verifier, and invalidation cursor around an event store. */
  function fixture(events = new FakeEventStore()) {
    let eventSequence = 0;
    let invalidationPosition = "8";
    const signer = {
      algorithm: "Ed25519",
      issuer: "orchestra-test",
      keyId: "context-key-1",
      sign: (preimage) => `sig:${digest(preimage)}`,
    };
    const service = new ProjectLeadContextReceiptService({
      events,
      clock: { now: () => "2026-07-26T10:00:00.000Z" },
      eventIds: { nextId: () => `event-${eventSequence += 1}` },
      digest,
      signer,
      verifier: {
        verify: ({ preimage, signature }) =>
          signature === `sig:${digest(preimage)}`,
      },
      authorize: () => ({
        allowed: true,
        reason: "AUTHORIZED",
        mayRevealExistence: true,
      }),
      score: () => 1,
      countTokens: () => 12,
      render: (canonical) => `provider:${canonical}`,
      currentInvalidationPosition: async () => invalidationPosition,
    });
    return {
      events,
      service,
      invalidate: (position) => {
        invalidationPosition = position;
      },
    };
  }

  await assertContractCase("PM-102/ADR-043: Lead receipt commits exact binding before admission", async () => {
    const { events, service } = fixture();
    const prepared = await service.prepare(
      {
        query,
        candidates,
        turn,
        idempotencyKey: "prepare-1",
      },
      authority,
    );

    assert.equal(prepared.recovered, false);
    assert.equal(prepared.compiled.renderedPayload.startsWith("provider:"), true);
    assert.deepEqual(prepared.compiled.receipt.projectLeadBinding, {
      bindingGeneration: turn.bindingGeneration,
      assignmentId: turn.assignmentId,
      assignmentGeneration: turn.assignmentGeneration,
      responsibilityAssignmentId: turn.responsibilityAssignmentId,
      responsibilityGeneration: turn.responsibilityGeneration,
      grantGeneration: turn.grantGeneration,
    });
    assert.equal(events.events.length, 1);
    assert.equal(
      events.events[0].payload.renderedPayload,
      undefined,
      "provider-rendered bytes must not be stored in the event log",
    );
    assert.equal(
      await service.validate({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        turn: prepared.turn,
      }),
      true,
    );
  });

  await assertContractCase("PM-108/NFR-REL-001: exact retry recovers one committed receipt", async () => {
    const { events, service } = fixture();
    const command = {
      query,
      candidates,
      turn,
      idempotencyKey: "prepare-retry",
    };
    const first = await service.prepare(command, authority);
    const repeated = await service.prepare(command, authority);

    assert.equal(first.recovered, false);
    assert.equal(repeated.recovered, true);
    assert.equal(repeated.turn.contextReceiptId, first.turn.contextReceiptId);
    assert.equal(repeated.turn.contextReceiptHash, first.turn.contextReceiptHash);
    assert.equal(
      repeated.compiled.renderedPayload,
      first.compiled.renderedPayload,
    );
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("ADR-043/NFR-SEC-001: changed same-key context conflicts", async () => {
    const { service } = fixture();
    const command = {
      query,
      candidates,
      turn,
      idempotencyKey: "prepare-conflict",
    };
    await service.prepare(command, authority);

    await assert.rejects(
      service.prepare(
        {
          ...command,
          candidates: [
            {
              ...candidates[0],
              content: "Changed objective",
              contentHash: digest("Changed objective"),
            },
          ],
        },
        authority,
      ),
      /idempotency conflict/,
    );
  });

  await assertContractCase("PM-108/ADR-053: replacement coordinates cannot reuse predecessor receipt", async () => {
    const { service } = fixture();
    const prepared = await service.prepare(
      {
        query,
        candidates,
        turn,
        idempotencyKey: "prepare-generation",
      },
      authority,
    );

    for (const changed of [
      { bindingGeneration: turn.bindingGeneration + 1 },
      { assignmentId: "assignment:replacement" },
      { assignmentGeneration: turn.assignmentGeneration + 1 },
      { responsibilityAssignmentId: "responsibility:replacement" },
      {
        responsibilityGeneration:
          turn.responsibilityGeneration + 1,
      },
      { grantGeneration: turn.grantGeneration + 1 },
      { logicalAgentId: "agent:replacement" },
      { attemptId: "attempt:replacement" },
    ]) {
      assert.equal(
        await service.validate({
          tenantId: authority.tenantId,
          projectId: authority.projectId,
          turn: { ...prepared.turn, ...changed },
        }),
        false,
      );
    }
  });

  await assertContractCase("ADR-043: invalidation and scope changes fail closed", async () => {
    const { service, invalidate } = fixture();
    const prepared = await service.prepare(
      {
        query,
        candidates,
        turn,
        idempotencyKey: "prepare-invalidation",
      },
      authority,
    );

    invalidate("9");
    assert.equal(
      await service.validate({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        turn: prepared.turn,
      }),
      false,
    );
    assert.equal(
      await service.validate({
        tenantId: authority.tenantId,
        projectId: "project-other",
        turn: prepared.turn,
      }),
      false,
    );
  });

  await assertContractCase("ADR-043: a tampered committed signature is never admitted", async () => {
    const baseEvents = new FakeEventStore();
    const first = fixture(baseEvents);
    const prepared = await first.service.prepare(
      {
        query,
        candidates,
        turn,
        idempotencyKey: "prepare-signature",
      },
      authority,
    );
    const tamperingEvents = {
      append: (request) => baseEvents.append(request),
      readIdempotencyReceipt: (request) =>
        baseEvents.readIdempotencyReceipt(request),
      readProjectFeed: (request) => baseEvents.readProjectFeed(request),
      readRunFeed: (request) => baseEvents.readRunFeed(request),

      /** Return the committed receipt with a deliberately corrupted signature. */
      async loadAggregate(request) {
        const loaded = await baseEvents.loadAggregate(request);
        return loaded.map((event) => ({
          ...event,
          payload: {
            ...event.payload,
            receipt: {
              ...event.payload.receipt,
              signature: "tampered",
            },
          },
        }));
      },
    };
    const restarted = fixture(tamperingEvents);

    assert.equal(
      await restarted.service.validate({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        turn: prepared.turn,
      }),
      false,
    );
  });

  await assertContractCase("ADR-043: unhashed or caller-injected Lead binding data fails before append", async () => {
    const { events, service } = fixture();
    await assert.rejects(
      service.prepare(
        {
          query: {
            ...query,
            projectLeadBinding: {
              bindingGeneration: 99,
              assignmentId: "caller-controlled",
              assignmentGeneration: 99,
              responsibilityAssignmentId: "caller-controlled",
              responsibilityGeneration: 99,
              grantGeneration: 99,
            },
          },
          candidates,
          turn,
          idempotencyKey: "prepare-caller-binding",
        },
        authority,
      ),
      /forbidden/,
    );
    await assert.rejects(
      service.prepare(
        {
          query,
          candidates: [
            {
              ...candidates[0],
              content: "tampered",
            },
          ],
          turn,
          idempotencyKey: "prepare-tampered",
        },
        authority,
      ),
      /content hash mismatch/,
    );
    assert.equal(events.events.length, 0);
  });
}
