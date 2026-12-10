/** Loads same-project work-item heads to validate relationship endpoints and supply the complete hard-edge graph for cycle detection. */
import type { WorkItemState } from "../domain/index.js";
import type { EventStorePort } from "../ports/index.js";
import type { RelationshipAuthorizerPort } from "./work-item-service.js";

const PROJECT_FEED_LIMIT = 10_000;

/**
 * Authorizes Work Item relationships from committed same-project state.
 *
 * The caller's command authority is checked separately by WorkItemService. This
 * adapter establishes the relationship-specific facts: both endpoints exist in
 * the requested tenant/project and the complete active hard-edge graph is
 * available to the domain cycle check. An incomplete or malformed feed fails
 * closed.
 */
export class EventStoreWorkItemRelationshipAuthorizer
  implements RelationshipAuthorizerPort
{
  readonly #events: EventStorePort;

  /** Uses committed project feeds as the relationship evidence source. */
  constructor(events: EventStorePort) {
    this.#events = events;
  }

  /** Loads current endpoints and hard edges, denying malformed scope or stalled pagination before the domain cycle check. */
  async authorize(
    input: Parameters<RelationshipAuthorizerPort["authorize"]>[0],
  ): ReturnType<RelationshipAuthorizerPort["authorize"]> {
    const latest = new Map<string, WorkItemState>();
    let after: string | undefined;
    while (true) {
      const page = await this.#events.readProjectFeed({
        tenantId: input.tenantId,
        projectId: input.projectId,
        aggregateType: "workItem",
        ...(after === undefined ? {} : { after }),
        limit: PROJECT_FEED_LIMIT,
      });
      for (const event of page.events) {
        if (
          event.aggregate.type !== "workItem" ||
          event.payload["type"] !== "orchestra.work-item.transitioned.v1"
        ) {
          continue;
        }
        const state = event.payload["state"];
        if (
          typeof state !== "object" ||
          state === null ||
          Array.isArray(state)
        ) {
          return { status: "denied" };
        }
        const workItem = state as unknown as WorkItemState;
        if (
          workItem.id !== event.aggregate.id ||
          workItem.tenantId !== input.tenantId ||
          workItem.projectId !== input.projectId
        ) {
          return { status: "denied" };
        }
        latest.set(workItem.id, workItem);
      }
      if (page.events.length < PROJECT_FEED_LIMIT) break;
      if (page.nextAfter === undefined || page.nextAfter === after) {
        return { status: "denied" };
      }
      after = page.nextAfter;
    }

    const source = latest.get(input.sourceId);
    const target = latest.get(input.targetId);
    if (source === undefined || target === undefined) {
      return { status: "denied" };
    }

    const activeHardEdges = [...latest.values()].flatMap((workItem) =>
      workItem.links
        .filter(
          (link) =>
            link.hard &&
            (link.kind === "depends_on" || link.kind === "parent_child"),
        )
        .map(({ sourceId, targetId }) => ({ sourceId, targetId })),
    );
    return {
      status: "authorized",
      targetTenantId: target.tenantId,
      targetProjectId: target.projectId,
      activeHardEdges,
    };
  }
}
