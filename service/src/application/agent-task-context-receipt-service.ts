/** Persists signed context evidence for an exact Task dispatch before the bridge discloses its packet. Memory and review digests are checked against their delivered content. */
import {
  canonicalize,
  compileTaskReviewDigests,
  compileContext,
  type ContextCandidate,
  type ContextReceipt,
  type ContextSigner,
  type JsonObject,
  type TaskWorkingSetRehydratedProjection,
  type TaskWorkingSetReference,
} from "../domain/index.js";
import type {
  AgentBridgeTaskPacket,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  OperationalDiagnosticEvent,
} from "../ports/index.js";
import { bindProjectMemoryCandidates } from "./project-memory-context.js";

export const AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA =
  "orchestra.agent-task-context-receipt.prepared.v1";
const AGGREGATE_TYPE = "context_receipt";

/** Injects persistence, stable hashing and signing so receipt preparation has no runtime or transport dependency. */
export interface AgentTaskContextReceiptServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  readonly signer: ContextSigner;
  /** ADR-336: records a warning such as a memory record whose stored hash differs from its text. */
  readonly diagnostic?: (event: OperationalDiagnosticEvent) => unknown;
}

/**
 * Content-minimized ADR-115 audit fact committed with a rehydrated receipt.
 *
 * The delivered working set remains in the exact Task packet and its signed
 * receipt hashes. This projection retains only coordinates needed to prove
 * invalidation and rehydration; semantic labels, summaries, next actions,
 * workspace bodies, prompts, and provider output are deliberately absent.
 */
export interface AgentTaskWorkingSetReceiptAudit {
  readonly schemaVersion: "orchestra.task-working-set-receipt-audit.v1";
  readonly taskId: string;
  readonly taskVersion: number;
  readonly checkpointId: string;
  readonly checkpointSequence: number;
  readonly checkpointManifestSha256: string;
  readonly coveredSourceHash: string;
  readonly workingSetCompilerVersion: string;
  readonly authorizationGeneration: number;
  readonly resourceVersions: readonly TaskWorkingSetReference[];
  readonly authorityDelta: TaskWorkingSetRehydratedProjection["authorityDelta"];
  readonly memberDeltas: readonly {
    readonly memberKind: TaskWorkingSetRehydratedProjection["memberDeltas"][number]["memberKind"];
    readonly memberId: string;
    readonly standing: TaskWorkingSetRehydratedProjection["memberDeltas"][number]["standing"];
    readonly affectedResources: readonly TaskWorkingSetReference[];
  }[];
  readonly changedResourceWarnings: TaskWorkingSetRehydratedProjection["changedResourceWarnings"];
}

/** Reports invalid packet evidence or persistence conflicts without substituting a different context. */
export class AgentTaskContextReceiptServiceError extends Error {
  override readonly name = "AgentTaskContextReceiptServiceError";
}

/** Commits the exact canonical Task packet before an attempt-scoped bridge discloses it. */
export class AgentTaskContextReceiptService {
  readonly #dependencies: AgentTaskContextReceiptServiceDependencies;

  /** Retains the persistence and cryptographic ports used for every prepared dispatch. */
  constructor(dependencies: AgentTaskContextReceiptServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Compiles the packet and bound context, then returns only the matching committed receipt, including on an idempotent replay. */
  async prepare(packet: AgentBridgeTaskPacket): Promise<ContextReceipt> {
    const createdAt = this.#dependencies.clock.now();
    const canonicalPacket = canonicalize(toJsonObject(packet));
    const contentHash = this.#dependencies.digest(canonicalPacket);
    const asOfPosition = packet.task.projectBaseline?.asOfPosition ?? "0";
    const version = packet.task.workItemVersion;
    const taskWorkingSetAudit = packet.task.workingSet === undefined
      ? undefined
      : workingSetAudit(packet);
    const taskWorkingSetAuditHash = taskWorkingSetAudit === undefined
      ? undefined
      : this.#dependencies.digest(canonicalize(toJsonObject(taskWorkingSetAudit)));
    // ADR-336: a memory record whose stored hash differs from its text no longer stops the Task. The
    // receipt records the text actually delivered, with its own hash, and the difference is logged.
    const memoryCandidates = bindProjectMemoryCandidates({
      tenantId: packet.task.scope.tenantId,
      projectId: packet.task.scope.projectId,
      memory: packet.task.projectBaseline?.projectMemory ?? [],
    }).filter(({ recordId }) => recordId !== `observed:jira:${packet.task.workItemId}`).map((candidate) => {
      const delivered = this.#dependencies.digest(candidate.content);
      if (delivered === candidate.contentHash) return candidate;
      try {
        void this.#dependencies.diagnostic?.({ severity: "warning", code: "AGENT_TASK_MEMORY_CONTENT_HASH_MISMATCH", subsystem: "runtime",
          stage: "taskContextReceipt", projectId: packet.task.scope.projectId, workItemId: packet.task.workItemId, attemptId: packet.attemptId });
      } catch { /* A warning never stops the Task. */ }
      return { ...candidate, contentHash: delivered };
    });
    const reviewDigestCandidates = bindTaskReviewDigestCandidates(
      packet,
      this.#dependencies.digest,
    );
    const candidates: ContextCandidate[] = [{
      tenantId: packet.task.scope.tenantId,
      projectId: packet.task.scope.projectId,
      recordId: packet.task.workItemId,
      version,
      content: canonicalPacket,
      contentHash,
      provenanceRef: `task-packet:${packet.task.workItemId}:${version}`,
      classification: "internal",
      epistemicState: "verified" as const,
      freshness: `jira-version:${version}`,
      itemKind: "taskPacket" as const,
    }, ...reviewDigestCandidates, ...memoryCandidates];
    const compiled = compileContext(
      {
        tenantId: packet.task.scope.tenantId,
        projectId: packet.task.scope.projectId,
        runId: packet.task.scope.journeyId,
        workItemId: packet.task.workItemId,
        logicalAgentId: packet.agentId,
        attemptId: packet.attemptId,
        turnId: `task-dispatch:${packet.attemptId}:${version}`,
        purpose: "consultantTaskExecution",
        destination: runtimeDestination(packet),
        operation: "executeTask",
        runFeedPosition: asOfPosition,
        assignmentVersion: 1,
        responsibilityVersion: 1,
        grantVersion: 1,
        membershipVersion: 1,
        policyVersion: "agent-task-context-policy-v1",
        destinationCapabilityVersion: "agent-bridge-v1",
        compilerVersion: "agent-task-context-compiler-v1",
        rankingVersion: "exact-task-packet-v1",
        rendererVersion: "canonical-json-v1",
        tokenCounterVersion: "utf8-byte-ceiling-v2",
        adapterVersion: "agent-bridge-context-v1",
        invalidationPosition: asOfPosition,
        currentInvalidationPosition: asOfPosition,
        maxResults: candidates.length,
        maxTokens: exactCandidateTokens(candidates),
        createdAt,
        ...(packet.task.workingSet === undefined
          ? {}
          : { workingSetBinding: packet.task.workingSet.binding }),
        ...(taskWorkingSetAuditHash === undefined
          ? {}
          : { workingSetAuditHash: taskWorkingSetAuditHash }),
      },
      candidates,
      {
        authorize: (candidate) => ({
          allowed: true,
          reason: candidate.itemKind === "projectMemory"
            ? "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD"
            : candidate.decisionDigest === undefined
              ? "EXACT_ASSIGNED_TASK"
              : "CURRENT_TASK_REVIEW_DIGEST",
          mayRevealExistence: false,
        }),
        score: (candidate) => candidate.decisionDigest !== undefined
          ? 3
          : candidate.itemKind === "taskPacket" ? 2 : 1,
        countTokens: utf8TokenCeiling,
        render: (value) => value,
        digest: this.#dependencies.digest,
        signer: this.#dependencies.signer,
      },
    );
    const idempotencyKey =
      `agent-task-context:${this.#dependencies.digest(compiled.receipt.receiptId).slice(0, 40)}`;
    const fingerprint = this.#dependencies.digest(canonicalize([
      "orchestra-agent-task-context-prepare-v1",
      compiled.receipt.receiptHash,
      packet.task.workItemId,
      version,
    ]));
    /** Look up the exact receipt fingerprint before appending; a conflicting replay must not disclose a new payload. */
    const existing = await this.#dependencies.events.readIdempotencyReceipt({
      tenantId: packet.task.scope.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: compiled.receipt.receiptId,
      idempotencyKey,
      idempotencyFingerprint: fingerprint,
    });
    if (existing.status === "idempotencyConflict") {
      throw new AgentTaskContextReceiptServiceError(
        "AGENT_TASK_CONTEXT_IDEMPOTENCY_CONFLICT",
      );
    }
    if (existing.status === "deduplicated") {
      return readReceipt(existing.event.payload, compiled.receipt);
    }
    const append = await this.#dependencies.events.append({
      idempotencyKey,
      idempotencyFingerprint: fingerprint,
      expectedVersion: 0,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA,
        tenantId: packet.task.scope.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: compiled.receipt.receiptId,
        projectId: packet.task.scope.projectId,
        occurredAt: createdAt,
        actor: {
          kind: "agent",
          id: packet.agentId,
          agentAttemptId: packet.attemptId,
          executorId: packet.executorId,
        },
        correlationId: packet.task.scope.journeyId,
        classification: ["internal"],
        payload: toJsonObject({
          type: AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA,
          snapshot: compiled.snapshot,
          receipt: compiled.receipt,
          protectedAudit: compiled.protectedAudit,
          ...(taskWorkingSetAudit === undefined
            ? {}
            : { workingSetAudit: taskWorkingSetAudit }),
        }),
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new AgentTaskContextReceiptServiceError(
        "AGENT_TASK_CONTEXT_IDEMPOTENCY_CONFLICT",
      );
    }
    if (append.status === "versionConflict") {
      throw new AgentTaskContextReceiptServiceError(
        "AGENT_TASK_CONTEXT_VERSION_CONFLICT",
      );
    }
    return readReceipt(append.event.payload, compiled.receipt);
  }
}

/** Recompiles review findings under this assignment generation and rejects packet digests that differ from the authorized rendering. */
function bindTaskReviewDigestCandidates(
  packet: AgentBridgeTaskPacket,
  digest: (preimage: string) => string,
): ContextCandidate[] {
  const findings = packet.task.projectBaseline?.jira?.reviewFindings ?? [];
  if (findings.length === 0) {
    if ((packet.task.reviewDigests?.length ?? 0) !== 0) {
      throw new AgentTaskContextReceiptServiceError(
        "AGENT_TASK_REVIEW_DIGEST_RENDER_MISMATCH",
      );
    }
    return [];
  }
  if (packet.task.assignmentGeneration === undefined) {
    throw new AgentTaskContextReceiptServiceError(
      "AGENT_TASK_REVIEW_AUTHORIZATION_GENERATION_MISSING",
    );
  }
  const compiled = compileTaskReviewDigests({
    tenantId: packet.task.scope.tenantId,
    projectId: packet.task.scope.projectId,
    recipientAgentId: packet.agentId,
    authorizationGeneration: packet.task.assignmentGeneration,
    findings,
    digest,
  });
  if (
    canonicalize(toJsonObject(packet.task.reviewDigests ?? [])) !==
      canonicalize(toJsonObject(compiled.map(({ delivery }) => delivery)))
  ) {
    throw new AgentTaskContextReceiptServiceError(
      "AGENT_TASK_REVIEW_DIGEST_RENDER_MISMATCH",
    );
  }
  return compiled.map(({ delivery, binding, content, contentHash }) => ({
    tenantId: packet.task.scope.tenantId,
    projectId: packet.task.scope.projectId,
    recordId: delivery.digest.digestId,
    version: delivery.digest.sourceGeneration,
    content,
    contentHash,
    provenanceRef:
      `task-review:${delivery.digest.sourceId}:${delivery.digest.sourceGeneration}`,
    classification: "internal",
    epistemicState: delivery.digest.findings.some(
        ({ lifecycle }) => lifecycle === "stillOpen",
      )
      ? "disputed"
      : "verified",
    freshness: `jira-position:${packet.task.projectBaseline!.jira.asOfPosition}`,
    decisionDigest: binding,
  } satisfies ContextCandidate));
}

/** Conservatively bound provider tokens by UTF-8 bytes; the count is explicit and never presented as an exact provider tokenizer result. */
function exactCandidateTokens(
  candidates: readonly {
    readonly content: string;
    readonly epistemicState: string;
    readonly recordId: string;
    readonly version: number;
    readonly itemKind?: string;
    readonly trust?: string;
  }[],
): number {
  return Math.max(1, candidates.reduce((total, candidate) =>
    total + utf8TokenCeiling(canonicalize({
      content: candidate.content,
      epistemicState: candidate.epistemicState,
      recordId: candidate.recordId,
      version: candidate.version,
      ...(candidate.trust === undefined ? {} : { trust: candidate.trust }),
      ...(candidate.itemKind === undefined ? {} : { itemKind: candidate.itemKind }),
    })), 0));
}

/** Use UTF-8 bytes as a conservative provider-independent budget unit, never as an exact tokenizer result. */
function utf8TokenCeiling(value: string): number {
  return Math.max(1, Buffer.byteLength(value, "utf8"));
}

/** Copies checkpoint and invalidation coordinates while excluding the working set's narrative content. */
function workingSetAudit(
  packet: AgentBridgeTaskPacket,
): AgentTaskWorkingSetReceiptAudit {
  const workingSet = packet.task.workingSet;
  if (workingSet === undefined) {
    throw new AgentTaskContextReceiptServiceError(
      "AGENT_TASK_CONTEXT_WORKING_SET_AUDIT_INVALID",
    );
  }
  const { binding, projection } = workingSet;
  return structuredClone({
    schemaVersion: "orchestra.task-working-set-receipt-audit.v1",
    taskId: binding.taskId,
    taskVersion: binding.taskVersion,
    checkpointId: binding.checkpointId,
    checkpointSequence: binding.checkpointSequence,
    checkpointManifestSha256: binding.checkpointManifestSha256,
    coveredSourceHash: binding.coveredSourceHash,
    workingSetCompilerVersion: binding.workingSetCompilerVersion,
    authorizationGeneration: binding.authorizationGeneration,
    resourceVersions: binding.resourceVersions,
    authorityDelta: projection.authorityDelta,
    memberDeltas: projection.memberDeltas.map((member) => ({
      memberKind: member.memberKind,
      memberId: member.memberId,
      standing: member.standing,
      affectedResources: member.affectedResources,
    })),
    changedResourceWarnings: projection.changedResourceWarnings,
  });
}

/** Binds receipt evidence to the configured runtime and model, or the agent's explicit opaque default. */
function runtimeDestination(packet: AgentBridgeTaskPacket): string {
  return packet.runtimeKind === undefined
    ? "opaque-cli-default"
    : `${packet.runtimeKind}:${packet.configuredModel}`;
}

/** Accepts stored evidence only when its schema and canonical receipt exactly match this preparation. */
function readReceipt(
  payload: JsonObject,
  expected: ContextReceipt,
): ContextReceipt {
  const receipt = payload["receipt"];
  if (
    payload["type"] !== AGENT_TASK_CONTEXT_RECEIPT_EVENT_SCHEMA ||
    typeof receipt !== "object" ||
    receipt === null ||
    Array.isArray(receipt) ||
    canonicalize(receipt) !== canonicalize(expected as unknown as JsonObject)
  ) {
    throw new AgentTaskContextReceiptServiceError(
      "AGENT_TASK_CONTEXT_COMMITTED_PAYLOAD_INVALID",
    );
  }
  return structuredClone(receipt as unknown as ContextReceipt);
}

/** Normalizes packet data to its JSON representation before canonical hashing or event persistence. */
function toJsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
