/** Consultant-response settlement contracts over a restartable fake event store. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ConsultantResponseDeliveryService,
} from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify durable delivery status, exact replay, per-recipient identity and explicit supersession. */
export async function verifyContract() {

  /** Hash response settlement fingerprints as UTF-8. */
  const digest = (value) =>
    createHash("sha256").update(value, "utf8").digest("hex");

  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: "correlation-manager-response-1",
    classification: ["internal"],
  };

  const response = {
    clientRef: "answer-c1-blocker",
    agentId: "agent-c1",
    workItemId: "task-1",
    expectedVersion: 4,
  };

  /** Create a delivery service over a new or retained fake event store. */
  function fixture(events = new FakeEventStore()) {
    let sequence = 0;
    return new ConsultantResponseDeliveryService({
      events,
      clock: { now: () => `2026-08-13T10:00:0${sequence}.000Z` },
      eventIds: { nextId: () => `event-${sequence += 1}` },
      digest,
    });
  }

  await assertContractCase("P6-82/PM-124: consultant response settlement survives service reconstruction", async () => {
    const events = new FakeEventStore();
    const delivered = await fixture(events).settle(
      {
        sourceMessageId: "message-manager-1",
        response,
        status: "delivered",
      },
      authority,
    );

    assert.deepEqual(
      await fixture(events).read(
        "message-manager-1",
        response.clientRef,
        authority,
      ),
      delivered,
    );
  });

  await assertContractCase("P6-82/PM-123: exact redelivery is idempotent and conflicting reuse fails closed", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const first = await service.settle(
      {
        sourceMessageId: "message-manager-2",
        response,
        status: "failed",
        reasonCode: "MANAGER_CONSULTANT_RESPONSE_OWNER_CHANGED",
      },
      authority,
    );
    const repeated = await service.settle(
      {
        sourceMessageId: "message-manager-2",
        response,
        status: "failed",
        reasonCode: "MANAGER_CONSULTANT_RESPONSE_OWNER_CHANGED",
      },
      authority,
    );

    assert.deepEqual(repeated, first);
    assert.equal(events.events.length, 1);
    await assert.rejects(
      service.settle(
        {
          sourceMessageId: "message-manager-2",
          response: { ...response, workItemId: "task-other" },
          status: "failed",
          reasonCode: "MANAGER_CONSULTANT_RESPONSE_OWNER_CHANGED",
        },
        authority,
      ),
      /CONSULTANT_RESPONSE_DELIVERY_IDEMPOTENCY_CONFLICT/u,
    );
  });

  await assertContractCase("P6-82/PM-124: one Manager message settles multiple addressed consultants independently", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const second = {
      clientRef: "answer-c2-blocker",
      agentId: "agent-c2",
      workItemId: "task-2",
      expectedVersion: 6,
    };

    await service.settle(
      {
        sourceMessageId: "message-manager-multi",
        response,
        status: "delivered",
      },
      authority,
    );
    await service.settle(
      {
        sourceMessageId: "message-manager-multi",
        response: second,
        status: "failed",
        reasonCode: "MANAGER_CONSULTANT_RESPONSE_VERSION_CONFLICT",
      },
      authority,
    );

    assert.equal(events.events.length, 2);
    assert.equal(
      (await service.read(
        "message-manager-multi",
        response.clientRef,
        authority,
      )).status,
      "delivered",
    );
    assert.equal(
      (await service.read(
        "message-manager-multi",
        second.clientRef,
        authority,
      )).status,
      "failed",
    );
  });

  await assertContractCase("P8-77/PM-123/124: an obsolete response records a durable non-failure settlement", async () => {
    const events = new FakeEventStore();
    const service = fixture(events);
    const superseded = await service.settle(
      {
        sourceMessageId: "message-manager-obsolete",
        response,
        status: "superseded",
        reasonCode: "MANAGER_CONSULTANT_RESPONSE_WORK_ITEM_SETTLED",
      },
      authority,
    );

    assert.equal(superseded.status, "superseded");
    assert.equal(
      superseded.reasonCode,
      "MANAGER_CONSULTANT_RESPONSE_WORK_ITEM_SETTLED",
    );
    assert.deepEqual(
      await fixture(events).read(
        "message-manager-obsolete",
        response.clientRef,
        authority,
      ),
      superseded,
    );
    await assert.rejects(
      service.settle(
        {
          sourceMessageId: "message-manager-invalid-obsolete",
          response,
          status: "superseded",
        },
        authority,
      ),
      /CONSULTANT_RESPONSE_DELIVERY_SETTLEMENT_INVALID/u,
    );
  });
}
