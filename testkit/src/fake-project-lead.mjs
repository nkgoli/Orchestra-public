/** Project Lead fixtures model binding receipts, staffing cutover failures, eligibility, and admitted context identity. */

import { FakeEventStore } from "./fake-event-store.mjs";

/** Wrap the event-store fake with staffing snapshots and lead-command replay receipts. */
export class FakeProjectLeadStore {
  #events;
  #receipts = new Map();
  #staffing = new Map();
  #fault;

  /** Use the supplied event store or an independent in-memory journal. */
  constructor(events = new FakeEventStore()) {
    this.#events = events;
  }

  /** Store a detached transition record for later cutover comparisons. */
  registerStaffing(record) {
    this.#staffing.set(record.transitionId, structuredClone(record));
  }

  /** Arm a named cutover failure boundary, consumed when that boundary is reached. */
  faultOnce(boundary) {
    this.#fault = boundary;
  }

  /** Load the project lead binding aggregate under the requested tenant and project. */
  async load({ tenantId, projectId }) {
    return this.#events.loadAggregate({
      tenantId,
      aggregateType: "project_lead_binding",
      aggregateId: projectId,
    });
  }

  /** Replay only matching tenant/key, fingerprint, and project aggregate identity. */
  async lookupReceipt({
    tenantId,
    projectId,
    idempotencyKey,
    idempotencyFingerprint,
  }) {
    const receipt = this.#receipts.get(
      `${tenantId}\0${idempotencyKey}`,
    );
    if (receipt === undefined) return undefined;
    if (receipt.fingerprint !== idempotencyFingerprint) {
      return { status: "idempotencyConflict" };
    }
    if (
      receipt.event.aggregate.type !== "project_lead_binding" ||
      receipt.event.aggregate.id !== projectId
    ) {
      return { status: "idempotencyConflict" };
    }
    return {
      status: "deduplicated",
      event: structuredClone(receipt.event),
    };
  }

  /** Delegate the event append and remember successful or deduplicated receipts. */
  async append(request) {
    const result = await this.#events.append(request);
    this.#remember(request, result);
    return result;
  }

  /** Check staffing coordinates, append the lead change, and fence the predecessor before an optional lost-acknowledgement failure. */
  async replaceAtStaffingCutover(input) {
    if (this.#fault === "beforeCommit") {
      this.#fault = undefined;
      throw new Error("simulated kill before atomic cutover");
    }
    const current = this.#staffing.get(input.staffing.transitionId);
    if (
      current === undefined ||
      current.version !== input.staffing.expectedVersion ||
      current.predecessorAttemptId !==
        input.staffing.predecessorAttemptId ||
      current.sourceRoleVersion !== input.staffing.sourceRoleVersion ||
      current.targetRoleVersion !== input.staffing.targetRoleVersion
    ) {
      return {
        status: "versionConflict",
        expectedVersion: input.staffing.expectedVersion,
        actualVersion: current?.version ?? 0,
      };
    }
    const result = await this.#events.append(input.leadAppend);
    if (
      result.status === "appended" ||
      result.status === "deduplicated"
    ) {
      this.#staffing.set(input.staffing.transitionId, {
        ...current,
        version: current.version + 1,
        predecessorFenced: true,
        successorAttemptId: input.staffing.successorAttemptId,
        grantGeneration: input.staffing.grantGeneration,
      });
      this.#remember(input.leadAppend, result);
      if (this.#fault === "afterCommitBeforeAck") {
        this.#fault = undefined;
        throw new Error("simulated kill after atomic cutover");
      }
    }
    return result;
  }

  /** Return a detached transition snapshot or undefined. */
  staffing(transitionId) {
    const record = this.#staffing.get(transitionId);
    return record === undefined ? undefined : structuredClone(record);
  }

  /** Expose the underlying fake event store's event history. */
  get events() {
    return this.#events.events;
  }

  /** Retain receipts only for appended or deduplicated lead changes. */
  #remember(request, result) {
    if (
      result.status !== "appended" &&
      result.status !== "deduplicated"
    ) {
      return;
    }
    this.#receipts.set(
      `${request.event.tenantId}\0${request.idempotencyKey}`,
      {
        fingerprint: request.idempotencyFingerprint,
        event: structuredClone(result.event),
      },
    );
  }
}

/** Resolve configured assignment eligibility and generation checks without selecting an agent. */
export class FakeProjectLeadEligibility {
  #assignments = new Map();

  /** Snapshot an assignment and configure its active, responsibility, policy, and current-attempt state. */
  register(assignment, options = {}) {
    this.#assignments.set(assignment.assignmentId, {
      assignment: structuredClone(assignment),
      active: options.active ?? true,
      responsibilityActive:
        options.responsibilityActive ?? true,
      policyDenied: options.policyDenied ?? false,
      currentAttemptId: options.currentAttemptId,
    });
  }

  /** Return the first configured eligibility failure or the generation-matched assignment. */
  async resolve(input) {
    const record = this.#assignments.get(input.assignmentId);
    if (record === undefined) {
      return { status: "ineligible", reason: "NOT_IN_ROSTER" };
    }
    if (!record.active) {
      return { status: "ineligible", reason: "ASSIGNMENT_INACTIVE" };
    }
    if (!record.responsibilityActive) {
      return {
        status: "ineligible",
        reason: "RESPONSIBILITY_INACTIVE",
      };
    }
    if (record.policyDenied) {
      return { status: "ineligible", reason: "POLICY_DENIED" };
    }
    if (
      record.assignment.assignmentGeneration !==
        input.expectedAssignmentGeneration ||
      record.assignment.responsibilityGeneration !==
        input.expectedResponsibilityGeneration
    ) {
      return { status: "ineligible", reason: "GENERATION_CHANGED" };
    }
    return {
      status: "eligible",
      assignment: structuredClone(record.assignment),
      ...(record.currentAttemptId === undefined
        ? {}
        : { currentAttemptId: record.currentAttemptId }),
    };
  }
}

/** Admit exact context/assignment/grant/attempt tuples for subsequent validation. */
export class FakeProjectLeadContextReceipts {
  #valid = new Set();

  /** Mark the full turn receipt tuple valid. */
  admit(turn) {
    this.#valid.add(receiptKey(turn));
  }

  /** Remove the full turn receipt tuple from the admitted set. */
  revoke(turn) {
    this.#valid.delete(receiptKey(turn));
  }

  /** Check exact membership without loading or verifying a signed receipt. */
  async validate({ turn }) {
    return this.#valid.has(receiptKey(turn));
  }
}

/** Join receipt, binding, assignment, responsibility, grant, and attempt coordinates into the admission key. */
function receiptKey(turn) {
  return [
    turn.contextReceiptId,
    turn.contextReceiptHash,
    turn.bindingGeneration,
    turn.logicalAgentId,
    turn.assignmentId,
    turn.assignmentGeneration,
    turn.responsibilityAssignmentId,
    turn.responsibilityGeneration,
    turn.grantGeneration,
    turn.attemptId,
  ].join("\0");
}
