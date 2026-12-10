/** Persist signed Task working-set checkpoints and expose verified audit lineage. Semantic memory stays in the checkpoint; audit projections select identities, revisions and integrity evidence. */
import {
  canonicalize,
  createTaskWorkingSetCheckpoint,
  replayWorkItem,
  validateTaskWorkingSetCheckpoint,
  validateTaskWorkingSetContextBinding,
  type ActorRef,
  type CommittedDomainEvent,
  type ContextReceipt,
  type JsonObject,
  type TaskWorkingSetCheckpoint,
  type TaskWorkingSetContentInspector,
  type TaskWorkingSetIntegrityProvider,
  type TaskWorkingSetPayload,
  type TaskWorkingSetPolicy,
  type TaskWorkingSetReference,
  type WorkItemLifecycle,
  type WorkItemTransition,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";
import {
  AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA,
  type AgentTaskWorkingSetReceiptAudit,
} from "./agent-task-context-receipt-service.js";

export const TASK_WORKING_SET_CHECKPOINT_EVENT_SCHEMA =
  "orchestra.task-working-set-checkpoint.persisted.v1";
const AGGREGATE_TYPE = "task_working_set_checkpoint";

/** Server-observed authority; the model-facing tool cannot supply these fields. */
export interface TaskWorkingSetCheckpointAuthority {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly iterationId: string;
  readonly iterationVersion: number;
  readonly featureId: string;
  readonly featureVersion: number;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly attemptId: string;
  readonly attemptVersion: number;
  readonly assignmentGeneration: number;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly fence: number;
  readonly logicalAgentId: string;
  readonly runtimeProfileId: string;
  readonly runtimeProfileVersion: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: string;
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly classification: string;
  readonly subjectRevisions: readonly TaskWorkingSetReference[];
  readonly actor: ActorRef;
  readonly correlationId: string;
}

/** The model-facing command contains semantic state and append coordinates only. */
export interface CheckpointTaskWorkingSetCommand {
  readonly idempotencyKey: string;
  readonly expectedSequence: number;
  readonly predecessorCheckpointId: string | null;
  readonly payload: TaskWorkingSetPayload;
}

export interface TaskWorkingSetCheckpointServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly checkpointIds: IdGeneratorPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  readonly integrityProvider: TaskWorkingSetIntegrityProvider;
  readonly contextReceiptVerifier: TaskWorkingSetContextReceiptAuditVerifier;
  readonly contentInspector: TaskWorkingSetContentInspector;
  readonly policy: TaskWorkingSetPolicy;
  readonly retentionMs: number;
}

export interface TaskWorkingSetContextReceiptAuditVerifier {
  verify(input: {
    readonly preimage: string;
    readonly algorithm: ContextReceipt["algorithm"];
    readonly issuer: string;
    readonly keyId: string;
    readonly signature: string;
  }): boolean;
}

export interface PersistedTaskWorkingSetCheckpoint {
  readonly checkpoint: TaskWorkingSetCheckpoint;
  readonly recovered: boolean;
}

export interface TaskWorkingSetCheckpointAuditEntry {
  readonly sequence: number;
  readonly checkpointId: string;
  readonly predecessorCheckpointId: string | null;
  readonly checkpointManifestSha256: string;
  readonly taskVersion: number;
  readonly attemptId: string;
  readonly attemptVersion: number;
  readonly assignmentGeneration: number;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly fence: number;
  readonly logicalAgentId: string;
  readonly runtimeProfileId: string;
  readonly runtimeProfileVersion: string;
  readonly modelProfileId: string;
  readonly modelProfileVersion: string;
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly createdAtUnixMs: number;
  readonly retentionExpiresAtUnixMs: number;
  readonly subjectRevisions: readonly TaskWorkingSetReference[];
  readonly sourceCoverage: TaskWorkingSetPayload["compactionCoverage"];
  readonly unresolvedItems: readonly {
    readonly unresolvedItemId: string;
    readonly kind: TaskWorkingSetPayload["unresolvedItems"][number]["kind"];
    readonly subjects: readonly TaskWorkingSetReference[];
    readonly evidence: readonly TaskWorkingSetReference[];
  }[];
  readonly changedResources: TaskWorkingSetPayload["changedResources"];
  readonly integrity: TaskWorkingSetCheckpoint["integrity"];
}

export interface TaskWorkingSetCheckpointAuditIndex {
  readonly taskId: string;
  readonly latestSequence: number;
  readonly truncatedBeforeSequence: number | null;
  readonly entries: readonly TaskWorkingSetCheckpointAuditEntry[];
  readonly rehydrations: readonly TaskWorkingSetRehydrationAuditEntry[];
  readonly taskTransitions: readonly TaskWorkingSetTaskTransitionAuditEntry[];
}

export interface TaskWorkingSetRehydrationAuditEntry {
  readonly eventId: string;
  readonly projectFeedPosition: string;
  readonly receiptId: string;
  readonly receiptHash: string;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly destination: string;
  readonly createdAt: string;
  readonly checkpointId: string;
  readonly checkpointSequence: number;
  readonly checkpointManifestSha256: string;
  readonly coveredSourceHash: string;
  readonly workingSetCompilerVersion: string;
  readonly authorizationGeneration: number;
  readonly resourceVersions: readonly TaskWorkingSetReference[];
  /** False only for receipts committed before the additive audit projection existed. */
  readonly invalidationDetailAvailable: boolean;
  readonly authorityDelta: AgentTaskWorkingSetReceiptAudit["authorityDelta"] | null;
  readonly memberDeltas: AgentTaskWorkingSetReceiptAudit["memberDeltas"] | null;
  readonly changedResourceWarnings:
    | AgentTaskWorkingSetReceiptAudit["changedResourceWarnings"]
    | null;
  readonly integrity: {
    readonly algorithm: ContextReceipt["algorithm"];
    readonly issuer: string;
    readonly keyId: string;
    readonly signature: string;
  };
}

export interface TaskWorkingSetTaskTransitionAuditEntry {
  readonly eventId: string;
  readonly taskVersion: number;
  readonly action: string;
  readonly lifecycle: WorkItemLifecycle;
  readonly occurredAt: string;
  readonly actor: ActorRef;
  readonly assignmentGeneration: number;
  readonly owner: ActorRef | null;
  readonly submission: {
    readonly submissionId: string;
    readonly submittedBy: ActorRef;
    readonly submittedAt: string;
    readonly artifactRefCount: number;
    readonly checkRefCount: number;
    readonly evidenceRefCount: number;
  } | null;
}

/** Report stable checkpoint persistence, authority, integrity and audit-validation failures. */
export class TaskWorkingSetCheckpointServiceError extends Error {
  override readonly name = "TaskWorkingSetCheckpointServiceError";
}

/**
 * Appends immutable Task working sets to the authoritative event log.
 *
 * The aggregate sequence is the checkpoint sequence. Existing idempotency
 * receipts are read before allocating a timestamp or ID, so exact retries
 * return the original signed checkpoint byte-for-byte.
 */
export class TaskWorkingSetCheckpointService {
  readonly #dependencies: TaskWorkingSetCheckpointServiceDependencies;
  readonly #writeTails = new Map<string, {
    readonly expectedSequence: number;
    readonly operation: Promise<unknown>;
  }>();

  /** Require a positive retention interval within policy before accepting checkpoint writes. */
  constructor(dependencies: TaskWorkingSetCheckpointServiceDependencies) {
    if (
      !Number.isSafeInteger(dependencies.retentionMs) ||
      dependencies.retentionMs < 1 ||
      dependencies.retentionMs > dependencies.policy.maxRetentionMs
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_RETENTION_INVALID",
      );
    }
    this.#dependencies = dependencies;
  }

  /** Recover an exact receipt before allocating IDs, or append a signed checkpoint after validating sequence, predecessor and server-observed authority. */
  async checkpoint(
    command: CheckpointTaskWorkingSetCommand,
    authority: TaskWorkingSetCheckpointAuthority,
  ): Promise<PersistedTaskWorkingSetCheckpoint> {
    validateAppendCoordinates(command);
    const queueKey = `${authority.tenantId}\0${authority.taskId}`;
    const previous = this.#writeTails.get(queueKey);
    const operation = (async () => {
      let followsSuccessfulSameSequence = false;
      if (previous !== undefined) {
        try {
          await previous.operation;
          followsSuccessfulSameSequence = previous.expectedSequence === command.expectedSequence;
        } catch {
          // A rejected writer releases the queue but cannot authorize rebasing a later request.
        }
      }
      return this.#checkpoint(command, authority, followsSuccessfulSameSequence);
    })();
    const entry = { expectedSequence: command.expectedSequence, operation };
    this.#writeTails.set(queueKey, entry);
    try {
      return await operation;
    } finally {
      if (this.#writeTails.get(queueKey) === entry) this.#writeTails.delete(queueKey);
    }
  }

  /** Append at the serialized Task tail; a request that entered behind another accepted writer advances to the next sequence instead of surfacing an internal race. */
  async #checkpoint(
    command: CheckpointTaskWorkingSetCommand,
    authority: TaskWorkingSetCheckpointAuthority,
    followsSuccessfulSameSequence: boolean,
  ): Promise<PersistedTaskWorkingSetCheckpoint> {
    const aggregateId = authority.taskId;
    const fingerprint = this.#dependencies.digest(canonicalize([
      "orchestra-task-working-set-checkpoint-command-v1",
      command.expectedSequence,
      command.predecessorCheckpointId,
      command.payload as unknown as JsonObject,
      authorityFingerprint(authority),
    ]));
    const existing = await this.#dependencies.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: fingerprint,
    });
    if (existing.status === "idempotencyConflict") {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT",
      );
    }
    if (existing.status === "deduplicated") {
      return {
        checkpoint: this.#readCommitted(existing.event.payload, authority),
        recovered: true,
      };
    }

    const tail = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId,
      limit: 1,
    });
    const previousEvent = tail.at(-1);
    const actualSequence = previousEvent?.aggregate.sequence ?? 0;
    const previousCheckpoint = previousEvent === undefined
      ? undefined
      : this.#readCommitted(previousEvent.payload, authority, false);
    const clientSequenceIsCurrent = actualSequence + 1 === command.expectedSequence;
    if (!clientSequenceIsCurrent && !followsSuccessfulSameSequence) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_SEQUENCE_CONFLICT",
      );
    }
    if (clientSequenceIsCurrent &&
      (previousCheckpoint?.checkpointId ?? null) !==
        command.predecessorCheckpointId
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_PREDECESSOR_CONFLICT",
      );
    }
    const sequence = clientSequenceIsCurrent ? command.expectedSequence : actualSequence + 1;
    const predecessorCheckpointId = clientSequenceIsCurrent
      ? command.predecessorCheckpointId
      : previousCheckpoint?.checkpointId ?? null;
    const payload = clientSequenceIsCurrent ? command.payload : {
      ...command.payload,
      compactionCoverage: {
        ...command.payload.compactionCoverage,
        throughSequence: sequence - 1,
      },
    };

    const createdAt = this.#dependencies.clock.now();
    const createdAtUnixMs = Date.parse(createdAt);
    if (!Number.isSafeInteger(createdAtUnixMs) || createdAtUnixMs < 1) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_CLOCK_INVALID",
      );
    }
    const checkpoint = createTaskWorkingSetCheckpoint({
      checkpoint: {
        checkpointId: this.#dependencies.checkpointIds.nextId(),
        tenantId: authority.tenantId,
        workspaceId: authority.workspaceId,
        projectId: authority.projectId,
        iterationId: authority.iterationId,
        iterationVersion: authority.iterationVersion,
        featureId: authority.featureId,
        featureVersion: authority.featureVersion,
        taskId: authority.taskId,
        taskVersion: authority.taskVersion,
        attemptId: authority.attemptId,
        attemptVersion: authority.attemptVersion,
        assignmentGeneration: authority.assignmentGeneration,
        leaseId: authority.leaseId,
        leaseGeneration: authority.leaseGeneration,
        fence: authority.fence,
        logicalAgentId: authority.logicalAgentId,
        runtimeProfileId: authority.runtimeProfileId,
        runtimeProfileVersion: authority.runtimeProfileVersion,
        modelProfileId: authority.modelProfileId,
        modelProfileVersion: authority.modelProfileVersion,
        contextReceiptId: authority.contextReceiptId,
        contextReceiptHash: authority.contextReceiptHash,
        sequence,
        predecessorCheckpointId,
        createdAtUnixMs,
        retentionExpiresAtUnixMs:
          createdAtUnixMs + this.#dependencies.retentionMs,
        classification: authority.classification,
        subjectRevisions: authority.subjectRevisions,
        payload,
      },
      policy: this.#dependencies.policy,
      inspector: this.#dependencies.contentInspector,
      integrityProvider: this.#dependencies.integrityProvider,
    });
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: fingerprint,
      expectedVersion: sequence - 1,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: TASK_WORKING_SET_CHECKPOINT_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId,
        projectId: authority.projectId,
        occurredAt: createdAt,
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: [authority.classification],
        payload: toJsonObject({
          type: TASK_WORKING_SET_CHECKPOINT_EVENT_SCHEMA,
          checkpoint,
        }),
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT",
      );
    }
    if (append.status === "versionConflict") {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_SEQUENCE_CONFLICT",
      );
    }
    return {
      checkpoint: this.#readCommitted(append.event.payload, authority),
      recovered: append.status === "deduplicated",
    };
  }

  /** Read and clone the newest checkpoint after checking its event scope, sequence and signed payload. */
  async latest(input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly projectId: string;
  }): Promise<TaskWorkingSetCheckpoint | null> {
    const tail = await this.#dependencies.events.loadAggregate({
      tenantId: input.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: input.taskId,
      limit: 1,
    });
    const event = tail.at(-1);
    if (event === undefined) return null;
    const checkpoint = readCheckpointPayload(event.payload);
    if (
      event.schema !== TASK_WORKING_SET_CHECKPOINT_EVENT_SCHEMA ||
      event.aggregate.sequence !== checkpoint.sequence ||
      event.projectFeed?.projectId !== input.projectId ||
      checkpoint.tenantId !== input.tenantId ||
      checkpoint.projectId !== input.projectId ||
      checkpoint.taskId !== input.taskId
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_COMMITTED_SCOPE_INVALID",
      );
    }
    validateTaskWorkingSetCheckpoint({
      checkpoint,
      policy: this.#dependencies.policy,
      inspector: this.#dependencies.contentInspector,
      integrityProvider: this.#dependencies.integrityProvider,
    });
    return structuredClone(checkpoint);
  }

  /**
   * Verified, content-minimized lineage for an authorized human audit route.
   * Semantic summaries, labels, next actions, prompts, and provider output are
   * deliberately absent; the signed checkpoint remains the durable source.
   */
  async auditIndex(input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<TaskWorkingSetCheckpointAuditIndex> {
    const limit = input.limit ?? 256;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_AUDIT_LIMIT_INVALID",
      );
    }
    const events = await this.#dependencies.events.loadAggregate({
      tenantId: input.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: input.taskId,
      limit,
    });
    const checkpoints = events.map((event) =>
      this.#readAuditedEvent(event, input)
    );
    for (let index = 1; index < checkpoints.length; index += 1) {
      const previous = checkpoints[index - 1]!;
      const current = checkpoints[index]!;
      if (
        current.sequence !== previous.sequence + 1 ||
        current.predecessorCheckpointId !== previous.checkpointId
      ) {
        throw new TaskWorkingSetCheckpointServiceError(
          "TASK_WORKING_SET_COMMITTED_LINEAGE_INVALID",
        );
      }
    }
    const [rehydrations, taskTransitions] = await Promise.all([
      this.#readRehydrationAudit(input),
      this.#readTaskTransitionAudit(input),
    ]);
    return {
      taskId: input.taskId,
      latestSequence: checkpoints.at(-1)?.sequence ?? 0,
      truncatedBeforeSequence:
        checkpoints[0] !== undefined && checkpoints[0].sequence > 1
          ? checkpoints[0].sequence
          : null,
      entries: checkpoints.map(auditEntry),
      rehydrations,
      taskTransitions,
    };
  }

  /** Scan project receipts with forward-only cursors; fail beyond the source bound instead of presenting a silently incomplete audit. */
  async #readRehydrationAudit(input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly projectId: string;
  }): Promise<readonly TaskWorkingSetRehydrationAuditEntry[]> {
    const entries: TaskWorkingSetRehydrationAuditEntry[] = [];
    let after: string | undefined;
    let scanned = 0;
    while (true) {
      const atBound = scanned >= 100_000;
      const limit = atBound ? 1 : Math.min(10_000, 100_000 - scanned);
      const page = await this.#dependencies.events.readProjectFeed({
        tenantId: input.tenantId,
        projectId: input.projectId,
        ...(after === undefined ? {} : { after }),
        limit,
      });
      if (page.events.length > limit) {
        throw new TaskWorkingSetCheckpointServiceError(
          "TASK_WORKING_SET_AUDIT_SOURCE_PAGE_INVALID",
        );
      }
      if (page.events.length === 0) break;
      if (atBound) {
        throw new TaskWorkingSetCheckpointServiceError(
          "TASK_WORKING_SET_AUDIT_SOURCE_SCAN_LIMIT_EXCEEDED",
        );
      }
      if (page.nextAfter === undefined || page.nextAfter === after) {
        throw new TaskWorkingSetCheckpointServiceError(
          "TASK_WORKING_SET_AUDIT_SOURCE_CURSOR_INVALID",
        );
      }
      for (const event of page.events) {
        const entry = readRehydrationAuditEvent(
          event,
          input,
          this.#dependencies.digest,
          this.#dependencies.contextReceiptVerifier,
        );
        if (entry !== null) entries.push(entry);
      }
      scanned += page.events.length;
      after = page.nextAfter;
    }
    return entries;
  }

  /** Validate and replay Task history, then project selected ownership/lifecycle transitions with submission counts only. */
  async #readTaskTransitionAudit(input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly projectId: string;
  }): Promise<readonly TaskWorkingSetTaskTransitionAuditEntry[]> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId: input.tenantId,
      aggregateType: "workItem",
      aggregateId: input.taskId,
    });
    if (events.length === 0) return [];
    const transitions = events.map((event) =>
      readTaskTransition(event, input)
    );
    replayWorkItem(transitions);
    return events.flatMap((event, index) => {
      const transition = transitions[index]!;
      if (!AUDITED_TASK_TRANSITION_ACTIONS.has(transition.action)) return [];
      const owner = transition.state.assignments
        .findLast(({ active }) => active)?.owner ?? null;
      const candidate = transition.action === "submit_candidate"
        ? transition.state.submissions.at(-1)
        : undefined;
      return [{
        eventId: event.id,
        taskVersion: transition.state.version,
        action: transition.action,
        lifecycle: transition.state.lifecycle,
        occurredAt: event.occurredAt,
        actor: structuredClone(event.actor),
        assignmentGeneration: transition.state.assignmentGeneration,
        owner: owner === null ? null : structuredClone(owner),
        submission: candidate === undefined
          ? null
          : {
            submissionId: candidate.id,
            submittedBy: structuredClone(candidate.submittedBy),
            submittedAt: candidate.submittedAt,
            artifactRefCount: candidate.artifactRefs.length,
            checkRefCount: candidate.checkRefs.length,
            evidenceRefCount: candidate.evidenceRefs.length,
          },
      }];
    });
  }

  /** Verify stored checkpoint integrity and Task scope; predecessor reads can omit the current attempt/lease comparison. */
  #readCommitted(
    payload: JsonObject,
    authority: TaskWorkingSetCheckpointAuthority,
    requireCurrentAuthority = true,
  ): TaskWorkingSetCheckpoint {
    const checkpoint = readCheckpointPayload(payload);
    validateTaskWorkingSetCheckpoint({
      checkpoint,
      policy: this.#dependencies.policy,
      inspector: this.#dependencies.contentInspector,
      integrityProvider: this.#dependencies.integrityProvider,
    });
    if (
      checkpoint.tenantId !== authority.tenantId ||
      checkpoint.projectId !== authority.projectId ||
      checkpoint.taskId !== authority.taskId ||
      (requireCurrentAuthority &&
        (checkpoint.taskVersion !== authority.taskVersion ||
          checkpoint.attemptId !== authority.attemptId ||
          checkpoint.attemptVersion !== authority.attemptVersion ||
          checkpoint.assignmentGeneration !== authority.assignmentGeneration ||
          checkpoint.leaseId !== authority.leaseId ||
          checkpoint.leaseGeneration !== authority.leaseGeneration ||
          checkpoint.fence !== authority.fence ||
          checkpoint.contextReceiptId !== authority.contextReceiptId))
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_COMMITTED_AUTHORITY_INVALID",
      );
    }
    return structuredClone(checkpoint);
  }

  /** Require the checkpoint’s project, Task and sequence to agree with its durable event before exposing audit fields. */
  #readAuditedEvent(
    event: CommittedDomainEvent,
    input: {
      readonly tenantId: string;
      readonly taskId: string;
      readonly projectId: string;
    },
  ): TaskWorkingSetCheckpoint {
    const checkpoint = readCheckpointPayload(event.payload);
    if (
      event.schema !== TASK_WORKING_SET_CHECKPOINT_EVENT_SCHEMA ||
      event.aggregate.sequence !== checkpoint.sequence ||
      event.projectFeed?.projectId !== input.projectId ||
      checkpoint.tenantId !== input.tenantId ||
      checkpoint.projectId !== input.projectId ||
      checkpoint.taskId !== input.taskId
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_COMMITTED_SCOPE_INVALID",
      );
    }
    validateTaskWorkingSetCheckpoint({
      checkpoint,
      policy: this.#dependencies.policy,
      inspector: this.#dependencies.contentInspector,
      integrityProvider: this.#dependencies.integrityProvider,
    });
    return checkpoint;
  }
}

/** Copy lineage and evidence coordinates while omitting semantic summaries, labels and next actions. */
function auditEntry(
  checkpoint: TaskWorkingSetCheckpoint,
): TaskWorkingSetCheckpointAuditEntry {
  return structuredClone({
    sequence: checkpoint.sequence,
    checkpointId: checkpoint.checkpointId,
    predecessorCheckpointId: checkpoint.predecessorCheckpointId,
    checkpointManifestSha256: checkpoint.checkpointManifestSha256,
    taskVersion: checkpoint.taskVersion,
    attemptId: checkpoint.attemptId,
    attemptVersion: checkpoint.attemptVersion,
    assignmentGeneration: checkpoint.assignmentGeneration,
    leaseId: checkpoint.leaseId,
    leaseGeneration: checkpoint.leaseGeneration,
    fence: checkpoint.fence,
    logicalAgentId: checkpoint.logicalAgentId,
    runtimeProfileId: checkpoint.runtimeProfileId,
    runtimeProfileVersion: checkpoint.runtimeProfileVersion,
    modelProfileId: checkpoint.modelProfileId,
    modelProfileVersion: checkpoint.modelProfileVersion,
    contextReceiptId: checkpoint.contextReceiptId,
    contextReceiptHash: checkpoint.contextReceiptHash,
    createdAtUnixMs: checkpoint.createdAtUnixMs,
    retentionExpiresAtUnixMs: checkpoint.retentionExpiresAtUnixMs,
    subjectRevisions: checkpoint.subjectRevisions,
    sourceCoverage: checkpoint.payload.compactionCoverage,
    unresolvedItems: checkpoint.payload.unresolvedItems.map((item) => ({
      unresolvedItemId: item.unresolvedItemId,
      kind: item.kind,
      subjects: item.subjects,
      evidence: item.evidence,
    })),
    changedResources: checkpoint.payload.changedResources,
    integrity: checkpoint.integrity,
  });
}

const AUDITED_TASK_TRANSITION_ACTIONS = new Set([
  "claim",
  "assign",
  "start",
  "handover",
  "submit_candidate",
  "request_changes",
  "cancel",
  "verify_resolution",
  "close",
  "project_lead_close",
  "project_lead_settle_cancelled",
  "reopen",
]);

/** Verify context-receipt signatures and audit hashes before selecting this Task’s working-set rehydrations; unsigned detail mismatches fail closed. */
function readRehydrationAuditEvent(
  event: CommittedDomainEvent,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly projectId: string;
  },
  digest: (preimage: string) => string,
  verifier: TaskWorkingSetContextReceiptAuditVerifier,
): TaskWorkingSetRehydrationAuditEntry | null {
  if (event.schema !== AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA) return null;
  const payload = event.payload as {
    readonly type?: unknown;
    readonly receipt?: unknown;
    readonly workingSetAudit?: unknown;
  };
  if (
    payload.type !== AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA ||
    !record(payload.receipt)
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_RECEIPT_EVENT_INVALID",
    );
  }
  const receipt = payload.receipt as unknown as ContextReceipt;
  if (
    event.tenantId !== input.tenantId ||
    event.aggregate.type !== "context_receipt" ||
    event.aggregate.id !== receipt.receiptId ||
    event.aggregate.sequence !== 1 ||
    event.projectFeed?.projectId !== input.projectId ||
    receipt.tenantId !== input.tenantId ||
    receipt.projectId !== input.projectId ||
    receipt.workItemId.length === 0 ||
    receipt.receiptId.length === 0 ||
    receipt.receiptHash.length === 0 ||
    receipt.logicalAgentId.length === 0 ||
    receipt.attemptId.length === 0 ||
    receipt.destination.length === 0 ||
    receipt.createdAt.length === 0 ||
    event.projectFeed.position.length === 0
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_RECEIPT_SCOPE_INVALID",
    );
  }
  const {
    receiptHash,
    algorithm,
    issuer,
    keyId,
    signature,
    ...unsignedReceipt
  } = receipt;
  const receiptPreimage = canonicalize(toJsonObject(unsignedReceipt));
  if (
    algorithm !== "Ed25519" ||
    issuer.length === 0 ||
    keyId.length === 0 ||
    signature.length === 0 ||
    digest(receiptPreimage) !== receiptHash ||
    !verifyContextReceipt(verifier, {
      preimage: receiptPreimage,
      algorithm,
      issuer,
      keyId,
      signature,
    })
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_RECEIPT_INTEGRITY_INVALID",
    );
  }
  const binding = receipt.workingSetBinding;
  if (
    (payload.workingSetAudit === undefined) !==
      (receipt.workingSetAuditHash === undefined)
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_REHYDRATION_INTEGRITY_INVALID",
    );
  }
  if (binding === undefined) {
    if (payload.workingSetAudit !== undefined) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_AUDIT_REHYDRATION_INTEGRITY_INVALID",
      );
    }
    return null;
  }
  validateTaskWorkingSetContextBinding({
    binding,
    projectId: receipt.projectId,
    taskId: receipt.workItemId,
  });
  const audit = payload.workingSetAudit === undefined
    ? null
    : readWorkingSetReceiptAudit(
      payload.workingSetAudit,
      binding,
      receipt.projectId,
    );
  if (
    audit !== null &&
    digest(canonicalize(toJsonObject(audit))) !== receipt.workingSetAuditHash
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_REHYDRATION_INTEGRITY_INVALID",
    );
  }
  if (receipt.workItemId !== input.taskId) return null;
  return {
    eventId: event.id,
    projectFeedPosition: event.projectFeed.position,
    receiptId: receipt.receiptId,
    receiptHash,
    taskId: binding.taskId,
    taskVersion: binding.taskVersion,
    logicalAgentId: receipt.logicalAgentId,
    attemptId: receipt.attemptId,
    destination: receipt.destination,
    createdAt: receipt.createdAt,
    checkpointId: binding.checkpointId,
    checkpointSequence: binding.checkpointSequence,
    checkpointManifestSha256: binding.checkpointManifestSha256,
    coveredSourceHash: binding.coveredSourceHash,
    workingSetCompilerVersion: binding.workingSetCompilerVersion,
    authorizationGeneration: binding.authorizationGeneration,
    resourceVersions: structuredClone(binding.resourceVersions),
    invalidationDetailAvailable: audit !== null,
    authorityDelta: audit === null ? null : structuredClone(audit.authorityDelta),
    memberDeltas: audit === null ? null : structuredClone(audit.memberDeltas),
    changedResourceWarnings: audit === null
      ? null
      : structuredClone(audit.changedResourceWarnings),
    integrity: { algorithm, issuer, keyId, signature },
  };
}

/** Treat verifier exceptions as failed integrity checks rather than accepting an unverifiable receipt. */
function verifyContextReceipt(
  verifier: TaskWorkingSetContextReceiptAuditVerifier,
  input: Parameters<TaskWorkingSetContextReceiptAuditVerifier["verify"]>[0],
): boolean {
  try {
    return verifier.verify(input);
  } catch {
    return false;
  }
}

/** Match audit coordinates to the signed context binding and validate authority flags, member standing and resource warnings. */
function readWorkingSetReceiptAudit(
  value: unknown,
  binding: NonNullable<ContextReceipt["workingSetBinding"]>,
  projectId: string,
): AgentTaskWorkingSetReceiptAudit {
  if (!record(value)) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_REHYDRATION_INVALID",
    );
  }
  const audit = value as unknown as AgentTaskWorkingSetReceiptAudit;
  if (
    audit.schemaVersion !== "orchestra.task-working-set-receipt-audit.v1" ||
    canonicalize(toJsonObject({
      taskId: audit.taskId,
      taskVersion: audit.taskVersion,
      checkpointId: audit.checkpointId,
      checkpointSequence: audit.checkpointSequence,
      checkpointManifestSha256: audit.checkpointManifestSha256,
      coveredSourceHash: audit.coveredSourceHash,
      workingSetCompilerVersion: audit.workingSetCompilerVersion,
      authorizationGeneration: audit.authorizationGeneration,
      resourceVersions: audit.resourceVersions,
    })) !== canonicalize(toJsonObject(binding)) ||
    !record(audit.authorityDelta) ||
    !Array.isArray(audit.memberDeltas) ||
    !Array.isArray(audit.changedResourceWarnings)
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_REHYDRATION_INVALID",
    );
  }
  const delta = audit.authorityDelta;
  if (
    delta.checkpointId !== binding.checkpointId ||
    delta.checkpointSequence !== binding.checkpointSequence ||
    [
      delta.hierarchyChanged,
      delta.taskVersionChanged,
      delta.attemptChanged,
      delta.assignmentChanged,
      delta.leaseChanged,
      delta.fenceChanged,
      delta.contextReceiptChanged,
    ].some((candidate) => typeof candidate !== "boolean")
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_REHYDRATION_INVALID",
    );
  }
  for (const candidate of audit.memberDeltas as readonly unknown[]) {
    if (
      !record(candidate) ||
      !["workUnit", "observation", "verification", "unresolvedItem"]
        .includes(candidate["memberKind"] as string) ||
      typeof candidate["memberId"] !== "string" ||
      candidate["memberId"].length === 0 ||
      !["current", "stale", "contradicted", "superseded", "unavailable"]
        .includes(candidate["standing"] as string) ||
      !Array.isArray(candidate["affectedResources"])
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_AUDIT_REHYDRATION_INVALID",
      );
    }
    validateReferenceList(
      candidate["affectedResources"] as unknown as readonly TaskWorkingSetReference[],
      binding,
      projectId,
    );
  }
  for (const candidate of audit.changedResourceWarnings as readonly unknown[]) {
    if (
      !record(candidate) ||
      !["stale", "unavailable"].includes(candidate["standing"] as string) ||
      !(candidate["currentRevision"] === null ||
        typeof candidate["currentRevision"] === "string")
    ) {
      throw new TaskWorkingSetCheckpointServiceError(
        "TASK_WORKING_SET_AUDIT_REHYDRATION_INVALID",
      );
    }
    validateReferenceList(
      [candidate["reference"] as unknown as TaskWorkingSetReference],
      binding,
      projectId,
    );
  }
  return structuredClone(audit);
}

/** Reuse context-binding validation for resource lists embedded in audit deltas. */
function validateReferenceList(
  references: readonly TaskWorkingSetReference[],
  binding: NonNullable<ContextReceipt["workingSetBinding"]>,
  projectId: string,
): void {
  validateTaskWorkingSetContextBinding({
    binding: {
      ...binding,
      resourceVersions: references,
    },
    projectId,
    taskId: binding.taskId,
  });
}

/** Require a work-item transition envelope and snapshot to describe the requested Task at the same sequence. */
function readTaskTransition(
  event: CommittedDomainEvent,
  input: {
    readonly tenantId: string;
    readonly taskId: string;
    readonly projectId: string;
  },
): WorkItemTransition {
  const payload = event.payload as unknown as WorkItemTransition;
  if (
    event.schema !== "orchestra.work-item.transitioned.v1" ||
    event.tenantId !== input.tenantId ||
    event.aggregate.type !== "workItem" ||
    event.aggregate.id !== input.taskId ||
    event.projectFeed?.projectId !== input.projectId ||
    payload.type !== "orchestra.work-item.transitioned.v1" ||
    !record(payload.state) ||
    payload.state.id !== input.taskId ||
    payload.state.projectId !== input.projectId ||
    payload.state.tenantId !== input.tenantId ||
    payload.state.version !== event.aggregate.sequence
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_AUDIT_TASK_LINEAGE_INVALID",
    );
  }
  return payload;
}

/** Narrow decoded payloads to non-null, non-array objects before reading audit fields. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Require a portable replay key, positive sequence and a predecessor exactly when the sequence is not the first. */
function validateAppendCoordinates(command: CheckpointTaskWorkingSetCommand): void {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(command.idempotencyKey) ||
    !Number.isSafeInteger(command.expectedSequence) ||
    command.expectedSequence < 1 ||
    (command.expectedSequence === 1) !==
      (command.predecessorCheckpointId === null) ||
    (command.predecessorCheckpointId !== null &&
      command.predecessorCheckpointId.trim().length === 0)
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_COMMAND_INVALID",
    );
  }
}

/** Bind replay identity to resource, execution and context coordinates, excluding incidental actor/correlation metadata. */
function authorityFingerprint(
  authority: TaskWorkingSetCheckpointAuthority,
): JsonObject {
  return toJsonObject({
    tenantId: authority.tenantId,
    workspaceId: authority.workspaceId,
    projectId: authority.projectId,
    iterationId: authority.iterationId,
    iterationVersion: authority.iterationVersion,
    featureId: authority.featureId,
    featureVersion: authority.featureVersion,
    taskId: authority.taskId,
    taskVersion: authority.taskVersion,
    attemptId: authority.attemptId,
    attemptVersion: authority.attemptVersion,
    assignmentGeneration: authority.assignmentGeneration,
    leaseId: authority.leaseId,
    leaseGeneration: authority.leaseGeneration,
    fence: authority.fence,
    logicalAgentId: authority.logicalAgentId,
    runtimeProfileId: authority.runtimeProfileId,
    runtimeProfileVersion: authority.runtimeProfileVersion,
    modelProfileId: authority.modelProfileId,
    modelProfileVersion: authority.modelProfileVersion,
    contextReceiptId: authority.contextReceiptId,
    contextReceiptHash: authority.contextReceiptHash,
    classification: authority.classification,
    subjectRevisions: authority.subjectRevisions,
  });
}

/** Require the checkpoint event payload shape and clone it before validation or return. */
function readCheckpointPayload(payload: JsonObject): TaskWorkingSetCheckpoint {
  if (
    payload["type"] !== TASK_WORKING_SET_CHECKPOINT_EVENT_SCHEMA ||
    typeof payload["checkpoint"] !== "object" ||
    payload["checkpoint"] === null ||
    Array.isArray(payload["checkpoint"])
  ) {
    throw new TaskWorkingSetCheckpointServiceError(
      "TASK_WORKING_SET_COMMITTED_PAYLOAD_INVALID",
    );
  }
  return structuredClone(
    payload["checkpoint"] as unknown as TaskWorkingSetCheckpoint,
  );
}

/** Materialize the JSON representation used by event payloads and canonical integrity preimages. */
function toJsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
