/** Work-item relationship authorization contracts over committed project-feed state. */

import assert from "node:assert/strict";
import {
  EventStoreWorkItemRelationshipAuthorizer,
  WorkItemService,
} from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify same-project endpoints, active hard-edge discovery and full pagination while denying missing or cross-project items. */
export async function verifyContract() {
  const authority = {
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    aclSnapshotId: "acl-1",
    retentionPolicyId: "retention-1",
    actor: { kind: "agent", id: "agent:manager" },
    correlationId: "correlation-1",
    classification: ["internal"],
    permissions: ["workItem:write"],
  };

  /** Create a work-item service and relationship authorizer over one fake event store. */
  function fixture() {
    const events = new FakeEventStore();
    let nextEvent = 1;
    const service = new WorkItemService({
      events,
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      eventIds: { nextId: () => `event-${nextEvent++}` },
      relationshipAuthorizer:
        new EventStoreWorkItemRelationshipAuthorizer(events),
    });
    return { events, service };
  }

  /** Commit a fixture Feature under the selected project authority. */
  async function create(service, id, commandAuthority = authority) {
    return service.create(
      {
        idempotencyKey: `create:${id}`,
        idempotencyFingerprint: `fingerprint:create:${id}`,
        expectedVersion: 0,
        input: {
          id,
          key: id.toUpperCase(),
          titleRef: `title:${id}`,
          descriptionRef: `description:${id}`,
          kind: "feature",
          priority: "P1",
          readyPolicyVersionId: "ready-v1",
          donePolicyVersionId: "done-v1",
          originRef: "manager-command:test",
        },
      },
      commandAuthority,
    );
  }

  await assertContractCase("FR-RUNTIME-008/NFR-PERF-001/NFR-SEC-001: relationship authorization reads only scoped work-item events and preserves latest hard-edge authority", async () => {
    const eventFor = (id, position, links = [], tenantId = authority.tenantId, projectId = authority.projectId) => ({
      tenantId, projectFeed: { projectId, position: String(position) }, aggregate: { type: "workItem", id },
      payload: { type: "orchestra.work-item.transitioned.v1", state: { id, tenantId, projectId, links } },
    });
    const records = [eventFor("source", 1), eventFor("target", 129), eventFor("source", 258, [{
      kind: "depends_on", sourceId: "source", targetId: "target", hard: true,
    }]), eventFor("foreign-project", 1, [], authority.tenantId, "project-other"),
      eventFor("foreign-tenant", 1, [], "tenant-other"),
      ...Array.from({ length: 128 }, (_, index) => ({ tenantId: authority.tenantId,
        projectFeed: { projectId: authority.projectId, position: String(index + 2) }, aggregate: { type: "agent-public-activity-observation", id: `activity-${index}` },
        get payload() { assert.fail("unrelated activity must not be read to authorize a relationship"); } }))];
    const reads = [], delivered = [];
    const reader = new EventStoreWorkItemRelationshipAuthorizer({ async readProjectFeed(request) {
      assert.equal(request.aggregateType, "workItem"); reads.push(request);
      const events = records.filter(event => event.tenantId === request.tenantId && event.projectFeed.projectId === request.projectId && event.aggregate.type === request.aggregateType);
      delivered.push(...events);
      return { events, ...(events.length ? { nextAfter: events.at(-1).projectFeed.position } : {}) };
    } });
    const input = { tenantId: authority.tenantId, projectId: authority.projectId, actor: authority.actor, sourceId: "source", targetId: "target" };
    assert.deepEqual(await reader.authorize(input), { status: "authorized", targetTenantId: authority.tenantId, targetProjectId: authority.projectId,
      activeHardEdges: [{ sourceId: "source", targetId: "target" }] });
    assert.deepEqual(await reader.authorize({ ...input, projectId: "project-other" }), { status: "denied" });
    assert.deepEqual(await reader.authorize({ ...input, tenantId: "tenant-other" }), { status: "denied" });
    assert.equal(reads.length, 3); assert.equal(delivered.every(event => event.aggregate.type === "workItem"), true);
  });

  await assertContractCase("same-project endpoints are authorized with the committed hard-edge graph", async () => {
    const { events, service } = fixture();
    await create(service, "feature-1");
    await create(service, "feature-2");
    await create(service, "feature-3");

    const firstLink = await service.link(
      {
        workItemId: "feature-2",
        expectedVersion: 1,
        idempotencyKey: "link:feature-2:feature-1",
        idempotencyFingerprint: "fingerprint:link:feature-2:feature-1",
        relationship: {
          kind: "depends_on",
          sourceId: "feature-2",
          targetId: "feature-1",
          hard: true,
        },
      },
      authority,
    );
    assert.equal(firstLink.append.status, "appended");

    const authorization =
      await new EventStoreWorkItemRelationshipAuthorizer(events).authorize({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        actor: authority.actor,
        sourceId: "feature-3",
        targetId: "feature-2",
      });
    assert.deepEqual(authorization, {
      status: "authorized",
      targetTenantId: authority.tenantId,
      targetProjectId: authority.projectId,
      activeHardEdges: [
        { sourceId: "feature-2", targetId: "feature-1" },
      ],
    });
  });

  await assertContractCase("missing and cross-project endpoints fail closed", async () => {
    const { events, service } = fixture();
    await create(service, "feature-1");
    const authorizer = new EventStoreWorkItemRelationshipAuthorizer(events);

    assert.deepEqual(
      await authorizer.authorize({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        actor: authority.actor,
        sourceId: "feature-1",
        targetId: "not-visible-in-project",
      }),
      { status: "denied" },
    );

    const otherAuthority = { ...authority, projectId: "project-2" };
    await create(
      new WorkItemService({
        events,
        clock: { now: () => "2026-08-05T00:00:00.000Z" },
        eventIds: { nextId: () => "event-other-project" },
        relationshipAuthorizer: authorizer,
      }),
      "feature-other-project",
      otherAuthority,
    );
    assert.deepEqual(
      await authorizer.authorize({
        tenantId: otherAuthority.tenantId,
        projectId: otherAuthority.projectId,
        actor: otherAuthority.actor,
        sourceId: "feature-other-project",
        targetId: "feature-1",
      }),
      { status: "denied" },
    );
  });

  await assertContractCase("P8-101/NFR-REL-001: relationship authorization traverses an exact full project-feed page", async () => {
    const filler = Array.from({ length: 10_000 }, (_, index) => ({
      id: `filler-${index}`,
      aggregate: { type: "unrelated", id: `unrelated-${index}` },
      payload: {},
    }));

    /** Create the minimal committed work-item state used by the paginated-feed case. */
    const workItemEvent = (id, links = []) => ({
      id: `event-${id}`,
      aggregate: { type: "workItem", id },
      payload: {
        type: "orchestra.work-item.transitioned.v1",
        state: {
          id,
          tenantId: authority.tenantId,
          projectId: authority.projectId,
          links,
        },
      },
    });
    const events = {
      /** Return a full filler page before the page containing the relationship endpoints. */
      async readProjectFeed({ after }) {
        return after === undefined
          ? { events: filler, nextAfter: "10000" }
          : {
              events: [
                workItemEvent("feature-source", [{
                  kind: "depends_on",
                  sourceId: "feature-source",
                  targetId: "feature-target",
                  hard: true,
                }]),
                workItemEvent("feature-target"),
              ],
              nextAfter: "10002",
            };
      },
    };
    const authorization =
      await new EventStoreWorkItemRelationshipAuthorizer(events).authorize({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        actor: authority.actor,
        sourceId: "feature-source",
        targetId: "feature-target",
      });
    assert.deepEqual(authorization, {
      status: "authorized",
      targetTenantId: authority.tenantId,
      targetProjectId: authority.projectId,
      activeHardEdges: [{
        sourceId: "feature-source",
        targetId: "feature-target",
      }],
    });
  });
}
