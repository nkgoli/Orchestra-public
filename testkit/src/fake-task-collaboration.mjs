/** Collaboration journal and authority fixtures expose deterministic Task endpoints and injectable append failure. */

import { FakeEventStore } from "./fake-event-store.mjs";

/** Same EventStorePort as the real journal, with deterministic failure injection. */
export class FakeTaskCollaborationJournal extends FakeEventStore {
  aggregateReads = 0;
  feedReads = 0;
  nextAppendFailure;

  /** Consume a one-shot failure before delegating to the shared in-memory event-store contract. */
  async append(request) {
    if (this.nextAppendFailure) {
      const failure = this.nextAppendFailure; this.nextAppendFailure = undefined;
      throw new Error(failure);
    }
    return super.append(request);
  }

  /** Count aggregate reads before delegating to the event-store fake. */
  async loadAggregate(request) { this.aggregateReads++; return super.loadAggregate(request); }

  /** Count project-feed reads before delegating to the event-store fake. */
  async readProjectFeed(request) { this.feedReads++; return super.readProjectFeed(request); }
}

/** PM-131: deterministic active Task endpoints; never starts a runtime. */
export class FakeTaskCollaborationAuthority {
  packets = new Map();
  active = true;
  updates = [];
  bridge = {
    /** Return a detached exact-subject Task packet or fail when absent. */
    executionTask: (subject) => {
      const packet = this.packets.get(subject);
      if (!packet) throw new Error("AGENT_BRIDGE_TASK_NOT_FOUND");
      return structuredClone(packet);
    },
    /** Resolve a peer within the project, retaining the stored packet identity. */
    collaborationPeer: (projectId, agentId) => [...this.packets.values()].find((packet) =>
      packet.agentId === agentId && packet.task.scope.projectId === projectId) ?? null,
    /** Reuse subject/idempotency receipts; record original update objects without comparing replay content. */
    update: async (subject, update) => {
      const existing = this.updates.find((item) => item.subject === subject && item.update.idempotencyKey === update.idempotencyKey);
      if (existing) return existing.receipt;
      const receipt = { eventRef: `attention:${this.updates.length + 1}` };
      this.updates.push({ subject, update, receipt });
      return receipt;
    },
  };
  /** Project supplied Task coordinates without consulting current authority. */
  tasks = { validate: async (packet) => ({ id: packet.task.workItemId,
    projectId: packet.task.scope.projectId, tenantId: packet.task.scope.tenantId,
    lifecycle: packet.task.lifecycle, assignmentGeneration: packet.task.assignmentGeneration,
    executionContract: packet.task.executionContract,
  }) };

  /** Create an in-progress Task packet for the supplied agent and cloned deliberation contract. */
  add(agentId, contract, projectId = "project:1") {
    const packet = { agentId, attemptId: `attempt:${agentId}`, task: {
      workItemId: `task:${agentId}`, workItemVersion: 1, assignmentGeneration: 1,
      lifecycle: "IN_PROGRESS", scope: { tenantId: "tenant:1", projectId },
      executionContract: { deliberation: structuredClone(contract) },
    } };
    this.packets.set(agentId, packet);
    return packet;
  }
}
