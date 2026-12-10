/** Compile and durably bind a Project Lead turn’s authorized context before provider dispatch. Retries recompile payload bytes against committed hashes; receipt integrity and invalidation position remain admission gates. */
import {
  canonicalize,
  compileContext,
  type ActorRef,
  type CompiledContext,
  type ContextCandidate,
  type ContextQuery,
  type ContextReceipt,
  type ContextSigner,
  type JsonObject,
  type MemorySnapshot,
  type ProjectLeadTurnBinding,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  ProjectLeadContextReceiptPort,
} from "../ports/index.js";

export const CONTEXT_RECEIPT_EVENT_SCHEMA =
  "orchestra.context-receipt.prepared.v1";
const AGGREGATE_TYPE = "context_receipt";

type UncommittedProjectLeadTurn = Omit<
  ProjectLeadTurnBinding,
  "contextReceiptId" | "contextReceiptHash"
>;

export interface ContextSignatureVerifier {
  verify(input: {
    readonly algorithm: "Ed25519";
    readonly issuer: string;
    readonly keyId: string;
    readonly preimage: string;
    readonly signature: string;
  }): boolean;
}

export interface ProjectLeadContextReceiptAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly permissions: readonly string[];
}

export interface PrepareProjectLeadContextCommand {
  readonly query: ContextQuery;
  readonly candidates: readonly ContextCandidate[];
  readonly turn: UncommittedProjectLeadTurn;
  readonly idempotencyKey: string;
}

export interface ProjectLeadContextReceiptServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  readonly signer: ContextSigner;
  readonly verifier: ContextSignatureVerifier;
  readonly authorize: (
    candidate: ContextCandidate,
  ) => {
    readonly allowed: boolean;
    readonly reason: string;
    readonly mayRevealExistence: boolean;
  };
  readonly score: (candidate: ContextCandidate) => number;
  readonly countTokens: (canonicalItem: string) => number;
  readonly render: (canonicalContext: string) => string;
  readonly currentInvalidationPosition: (input: {
    readonly tenantId: string;
    readonly projectId: string;
  }) => Promise<string>;
}

export interface PreparedProjectLeadContext {
  readonly compiled: CompiledContext;
  readonly turn: ProjectLeadTurnBinding;
  readonly recovered: boolean;
}

/** Reject unauthorized, inconsistent or unverifiable prepared context and idempotency conflicts. */
export class ProjectLeadContextReceiptError extends Error {
  override readonly name = "ProjectLeadContextReceiptError";
}

/**
 * Commits one signed, purpose-bound context receipt before a Project Lead turn may leave
 * the service boundary. Provider dispatch still owns disclosure acknowledgement; this
 * service deliberately produces only preparedNotDisclosed receipts (ADR-043 §4).
 */
export class ProjectLeadContextReceiptService
  implements ProjectLeadContextReceiptPort
{
  readonly #dependencies: ProjectLeadContextReceiptServiceDependencies;

  /** Bind context compilation policy, signing/verifying, event persistence and the current invalidation boundary. */
  constructor(dependencies: ProjectLeadContextReceiptServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Authorize the exact turn, verify candidate content hashes and persist or recover the identical signed compilation before returning its receipt binding. */
  async prepare(
    command: PrepareProjectLeadContextCommand,
    authority: ProjectLeadContextReceiptAuthority,
  ): Promise<PreparedProjectLeadContext> {
    this.#authorize(command, authority);
    const query = {
      ...command.query,
      projectLeadBinding: {
        bindingGeneration: command.turn.bindingGeneration,
        assignmentId: command.turn.assignmentId,
        assignmentGeneration: command.turn.assignmentGeneration,
        responsibilityAssignmentId:
          command.turn.responsibilityAssignmentId,
        responsibilityGeneration:
          command.turn.responsibilityGeneration,
        grantGeneration: command.turn.grantGeneration,
      },
    } satisfies ContextQuery;
    for (const candidate of command.candidates) {
      if (this.#dependencies.digest(candidate.content) !== candidate.contentHash) {
        throw new ProjectLeadContextReceiptError(
          "context candidate content hash mismatch",
        );
      }
    }
    const compiled = compileContext(query, command.candidates, {
      authorize: this.#dependencies.authorize,
      score: this.#dependencies.score,
      countTokens: this.#dependencies.countTokens,
      render: this.#dependencies.render,
      digest: this.#dependencies.digest,
      signer: this.#dependencies.signer,
    });
    const fingerprint = this.#dependencies.digest(
      canonicalize([
        "orchestra-project-lead-context-prepare-v1",
        query as unknown as JsonObject,
        command.candidates as unknown as readonly JsonObject[],
      ]),
    );
    const existing = await this.#dependencies.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: compiled.receipt.receiptId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: fingerprint,
    });
    if (existing.status === "idempotencyConflict") {
      throw new ProjectLeadContextReceiptError("idempotency conflict");
    }
    if (existing.status === "deduplicated") {
      const stored = readPreparedPayload(existing.event.payload);
      this.#assertSamePrepared(stored, compiled);
      if (!(await this.#integrityValid(stored))) {
        throw new ProjectLeadContextReceiptError(
          "committed context receipt integrity failed",
        );
      }
      return this.#result(stored, compiled, command.turn, true);
    }

    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: fingerprint,
      expectedVersion: 0,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: CONTEXT_RECEIPT_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: compiled.receipt.receiptId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: toJsonObject({
          type: CONTEXT_RECEIPT_EVENT_SCHEMA,
          snapshot: compiled.snapshot,
          receipt: compiled.receipt,
          protectedAudit: compiled.protectedAudit,
        }),
      },
    });
    if (
      append.status === "versionConflict" ||
      append.status === "idempotencyConflict"
    ) {
      throw new ProjectLeadContextReceiptError(append.status);
    }
    const stored = readPreparedPayload(append.event.payload);
    this.#assertSamePrepared(stored, compiled);
    if (!(await this.#integrityValid(stored))) {
      throw new ProjectLeadContextReceiptError(
        "committed context receipt integrity failed",
      );
    }
    return this.#result(
      stored,
      compiled,
      command.turn,
      append.status === "deduplicated",
    );
  }

  /** Require one intact prepared receipt for the exact turn and current invalidation position; read or validation failures refuse admission. */
  async validate(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly turn: ProjectLeadTurnBinding;
  }): Promise<boolean> {
    try {
      const events = await this.#dependencies.events.loadAggregate({
        tenantId: input.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: input.turn.contextReceiptId,
      });
      if (events.length !== 1) return false;
      const event = events[0];
      if (
        event === undefined ||
        event.aggregate.sequence !== 1 ||
        event.projectFeed?.projectId !== input.projectId
      ) {
        return false;
      }
      const prepared = readPreparedPayload(event.payload);
      const receipt = prepared.receipt;
      const binding = receipt.projectLeadBinding;
      if (
        receipt.receiptId !== input.turn.contextReceiptId ||
        receipt.receiptHash !== input.turn.contextReceiptHash ||
        receipt.tenantId !== input.tenantId ||
        receipt.projectId !== input.projectId ||
        receipt.logicalAgentId !== input.turn.logicalAgentId ||
        receipt.attemptId !== input.turn.attemptId ||
        receipt.state !== "preparedNotDisclosed" ||
        binding === undefined ||
        binding.bindingGeneration !== input.turn.bindingGeneration ||
        binding.assignmentId !== input.turn.assignmentId ||
        binding.assignmentGeneration !== input.turn.assignmentGeneration ||
        binding.responsibilityAssignmentId !==
          input.turn.responsibilityAssignmentId ||
        binding.responsibilityGeneration !==
          input.turn.responsibilityGeneration ||
        binding.grantGeneration !== input.turn.grantGeneration
      ) {
        return false;
      }
      if (
        !(await this.#integrityValid(prepared)) ||
        (await this.#dependencies.currentInvalidationPosition({
          tenantId: input.tenantId,
          projectId: input.projectId,
        })) !== receipt.invalidationPosition
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Require dispatch permission and matching tenant, project, agent and generation coordinates; the service supplies the Lead binding itself. */
  #authorize(
    command: PrepareProjectLeadContextCommand,
    authority: ProjectLeadContextReceiptAuthority,
  ): void {
    const query = command.query;
    if (
      authority.actor.kind !== "agent" ||
      authority.actor.id !== command.turn.logicalAgentId ||
      !authority.permissions.includes("projectLead:dispatch") ||
      query.tenantId !== authority.tenantId ||
      query.projectId !== authority.projectId ||
      query.logicalAgentId !== command.turn.logicalAgentId ||
      query.attemptId !== command.turn.attemptId ||
      query.assignmentVersion !== command.turn.assignmentGeneration ||
      query.responsibilityVersion !==
        command.turn.responsibilityGeneration ||
      query.grantVersion !== command.turn.grantGeneration ||
      query.projectLeadBinding !== undefined
    ) {
      throw new ProjectLeadContextReceiptError("forbidden");
    }
  }

  /** Require stored receipt, snapshot and protected audit to match the newly compiled context on idempotent replay. */
  #assertSamePrepared(
    stored: StoredPreparedContext,
    compiled: CompiledContext,
  ): void {
    if (
      stored.receipt.receiptHash !== compiled.receipt.receiptHash ||
      stored.snapshot.manifestHash !== compiled.snapshot.manifestHash ||
      canonicalize(stored.protectedAudit as unknown as JsonObject[]) !==
        canonicalize(compiled.protectedAudit as unknown as JsonObject[])
    ) {
      throw new ProjectLeadContextReceiptError(
        "committed context receipt differs from compilation",
      );
    }
  }

  /** Combine committed metadata with freshly recompiled provider bytes and attach the stored receipt identity to the turn. */
  #result(
    stored: StoredPreparedContext,
    compiled: CompiledContext,
    turn: UncommittedProjectLeadTurn,
    recovered: boolean,
  ): PreparedProjectLeadContext {
    return {
      compiled: {
        ...stored,
        // Provider-rendered bytes are deliberately not persisted in the event log. Exact
        // retries deterministically recompile them and must match the committed hashes.
        canonicalContext: compiled.canonicalContext,
        renderedPayload: compiled.renderedPayload,
      },
      turn: {
        ...turn,
        contextReceiptId: stored.receipt.receiptId,
        contextReceiptHash: stored.receipt.receiptHash,
      },
      recovered,
    };
  }

  /** Recompute unsigned snapshot/receipt digests and verify both signatures through the injected verifier. */
  async #integrityValid(
    prepared: StoredPreparedContext,
  ): Promise<boolean> {
    const {
      manifestHash,
      signature: snapshotSignature,
      algorithm: snapshotAlgorithm,
      issuer: snapshotIssuer,
      keyId: snapshotKeyId,
      ...unsignedSnapshot
    } = prepared.snapshot;
    const snapshotPreimage = canonicalize(
      unsignedSnapshot as unknown as JsonObject,
    );
    if (this.#dependencies.digest(snapshotPreimage) !== manifestHash) {
      return false;
    }
    const {
      receiptHash,
      signature: receiptSignature,
      algorithm: receiptAlgorithm,
      issuer: receiptIssuer,
      keyId: receiptKeyId,
      ...unsignedReceipt
    } = prepared.receipt;
    const receiptPreimage = canonicalize(
      unsignedReceipt as unknown as JsonObject,
    );
    return (
      this.#dependencies.digest(receiptPreimage) === receiptHash &&
      this.#dependencies.verifier.verify({
        algorithm: snapshotAlgorithm,
        issuer: snapshotIssuer,
        keyId: snapshotKeyId,
        preimage: snapshotPreimage,
        signature: snapshotSignature,
      }) &&
      this.#dependencies.verifier.verify({
        algorithm: receiptAlgorithm,
        issuer: receiptIssuer,
        keyId: receiptKeyId,
        preimage: receiptPreimage,
        signature: receiptSignature,
      })
    );
  }
}

interface StoredPreparedContext {
  readonly snapshot: MemorySnapshot;
  readonly receipt: ContextReceipt;
  readonly protectedAudit: CompiledContext["protectedAudit"];
}

/** Check the event discriminator and expected payload envelopes before integrity validation. */
function readPreparedPayload(payload: object): StoredPreparedContext {
  const value = payload as {
    readonly type?: unknown;
    readonly snapshot?: unknown;
    readonly receipt?: unknown;
    readonly protectedAudit?: unknown;
  };
  if (
    value.type !== CONTEXT_RECEIPT_EVENT_SCHEMA ||
    typeof value.snapshot !== "object" ||
    value.snapshot === null ||
    typeof value.receipt !== "object" ||
    value.receipt === null ||
    !Array.isArray(value.protectedAudit)
  ) {
    throw new ProjectLeadContextReceiptError(
      "invalid committed context receipt",
    );
  }
  return {
    snapshot: value.snapshot as MemorySnapshot,
    receipt: value.receipt as ContextReceipt,
    protectedAudit:
      value.protectedAudit as CompiledContext["protectedAudit"],
  };
}

/** Normalize optional prepared-context fields to the JSON event payload. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
