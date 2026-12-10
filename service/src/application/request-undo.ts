/** ADR-343/FR-GIT-001: the human's undo of a request, with durable intent before Git changes the project branch and the observed outcome after. */
import type { ActorRef, CommittedDomainEvent, JsonObject } from "../domain/index.js";
import type { EventStorePort, ProjectGitRevertOperation, ProjectGitRevertReceipt } from "../ports/index.js";

/** What one request is now: its title, unfinished Tasks, submitted results and the project branch. */
export interface RequestUndoContext {
  readonly title: string;
  /** Tasks of the request that have not finished; the undo waits until there are none. */
  readonly activeTaskIds: readonly string[];
  readonly candidates: readonly { readonly candidateId: string; readonly commitSha: string }[];
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly targetRef: string;
  readonly targetCommit: string;
}

export interface RequestUndoStatus {
  readonly requestId: string;
  readonly status: "ready" | "undoing" | "undone" | "blocked";
  /** The undo commit on the project branch. */
  readonly commitSha?: string;
  readonly reasonCode?: string;
}

/** One request's undo: the frozen operation and where it stands. */
export interface RequestUndoRecord {
  readonly version: number;
  readonly requestId: string;
  readonly operation: ProjectGitRevertOperation;
  readonly phase: "pending" | "completed" | "blocked";
  readonly reasonCode?: string;
  readonly commitSha?: string;
  readonly revertedCommits?: readonly string[];
  /** The human's message and the plan record have been written. */
  readonly announced?: boolean;
}

/** Ledger event for one request's undo; the Changes projection reads its completed and blocked phases. */
export const REQUEST_UNDO_EVENT_SCHEMA = "orchestra.request-undo.changed.v1";
export const REQUEST_UNDO_AGGREGATE_TYPE = "request_undo";
const FINISHED_REASON = /^(?:PROJECT_GIT|REQUEST_UNDO)_[A-Z0-9_]{1,100}$/u;
// Refusals known to come before any change to the folder; the next undo starts a fresh operation from the branch as it is then.
const BEFORE_EFFECT = new Set([
  "PROJECT_GIT_UNDO_CONFLICT", "PROJECT_GIT_UNDO_NOTHING_MERGED", "PROJECT_GIT_UNDO_FAILED", "PROJECT_GIT_UNDO_TARGET_CHANGED",
  "PROJECT_GIT_UNDO_CONTRACT_CHANGED", "PROJECT_GIT_WORKSPACE_DIRTY", "PROJECT_GIT_WORKSPACE_BUSY", "PROJECT_GIT_WORKSPACE_BRANCH_CHANGED",
  "PROJECT_GIT_WORKSPACE_COMMIT_CHANGED", "PROJECT_GIT_WORKSPACE_OPERATION_IN_PROGRESS", "REQUEST_UNDO_TASKS_ACTIVE",
]);

/** Persist one undo per request and reconcile it with Git custody; concurrent clicks share one operation and an interrupted one keeps its identity. */
export class RequestUndoService {
  private readonly runs = new Map<string, { readonly projectId: string; readonly requestId: string; readonly run: Promise<RequestUndoStatus> }>();
  /** Inject the request's live context, event persistence, Git custody and the announcement to the human's chat, the Agent and the plan. */
  constructor(private readonly dependencies: {
    readonly tenantId: string;
    readonly actor: ActorRef;
    readonly events: EventStorePort;
    readonly now: () => string;
    readonly createId: () => string;
    readonly digest: (input: string) => string;
    readonly context: (projectId: string, requestId: string) => Promise<RequestUndoContext>;
    readonly revert: (operation: ProjectGitRevertOperation, validate: () => Promise<void>) => Promise<ProjectGitRevertReceipt>;
    /** Post the human's message and record the plan decision, waking the Agent when asked; idempotent by the operation. */
    readonly announce: (record: RequestUndoRecord & { readonly commitSha: string }, wake: boolean) => Promise<void>;
  }) {}

  /** One ledger identity per project and request. */
  private key(projectId: string, requestId: string) {
    return "request-undo:" + this.dependencies.digest(JSON.stringify([projectId, requestId]));
  }

  /** Read the latest snapshot and require its version to agree with the event envelope. */
  private async load(key: string): Promise<RequestUndoRecord | undefined> {
    const events = await this.dependencies.events.loadAggregate({
      tenantId: this.dependencies.tenantId, aggregateType: REQUEST_UNDO_AGGREGATE_TYPE, aggregateId: key, limit: 1,
    });
    const event = events.at(-1);
    if (!event) return undefined;
    const state = event.payload["snapshot"] as unknown as RequestUndoRecord;
    if (!state || state.version !== event.aggregate.sequence || !state.operation || !["pending", "completed", "blocked"].includes(state.phase)) {
      throw new Error("REQUEST_UNDO_RECORD_INVALID");
    }
    return state;
  }

  /** Persist a version-fenced intent or outcome; a conflicting writer receives an explicit concurrent-request failure. */
  private async save(key: string, record: RequestUndoRecord): Promise<void> {
    const result = await this.dependencies.events.append({
      expectedVersion: record.version - 1, idempotencyKey: key + ":" + record.version,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify(record)),
      event: {
        id: this.dependencies.createId(), schema: REQUEST_UNDO_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
        aggregateType: REQUEST_UNDO_AGGREGATE_TYPE, aggregateId: key, projectId: record.operation.projectId,
        occurredAt: this.dependencies.now(), actor: this.dependencies.actor,
        correlationId: record.operation.operationId, causationId: record.operation.operationId,
        classification: ["internal"], payload: { type: REQUEST_UNDO_EVENT_SCHEMA, snapshot: record } as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") throw failure("REQUEST_UNDO_CONCURRENT_REQUEST", 409);
  }

  /** Where this request's undo stands, without touching Git. */
  async read(projectId: string, requestId: string): Promise<RequestUndoStatus> {
    const key = this.key(projectId, requestId);
    if (this.runs.has(key)) return { requestId, status: "undoing" };
    const record = await this.load(key);
    return record === undefined ? { requestId, status: "ready" } : status(record);
  }

  /** Requests of the project whose undo is running in this process; their recorded intent is not an interruption. */
  undoing(projectId: string): ReadonlySet<string> {
    return new Set([...this.runs.values()].filter(entry => entry.projectId === projectId).map(entry => entry.requestId));
  }

  /** Undo the request once; a repeat returns the same outcome and concurrent calls share one run. */
  undo(projectId: string, requestId: string): Promise<RequestUndoStatus> {
    const key = this.key(projectId, requestId);
    const existing = this.runs.get(key);
    if (existing) return existing.run;
    const run = this.apply(projectId, requestId, key).finally(() => this.runs.delete(key));
    this.runs.set(key, { projectId, requestId, run });
    return run;
  }

  /** Startup: announce completed undos whose message was not written, without touching Git or waking the Agent; returns how many. */
  async reconcile(projectId: string, events: readonly CommittedDomainEvent[]): Promise<number> {
    const latest = new Map<string, RequestUndoRecord>();
    for (const event of events) {
      if (event.schema !== REQUEST_UNDO_EVENT_SCHEMA || event.aggregate.type !== REQUEST_UNDO_AGGREGATE_TYPE) continue;
      const record = event.payload["snapshot"] as unknown as RequestUndoRecord | undefined;
      if (record?.operation?.projectId === projectId && record.version === event.aggregate.sequence) latest.set(event.aggregate.id, record);
    }
    let announced = 0;
    for (const [key, record] of latest) {
      if (record.phase !== "completed" || record.announced === true || this.runs.has(key) || key !== this.key(projectId, record.requestId)) continue;
      // Re-read so a record another path just announced is not announced twice.
      const current = await this.load(key);
      if (current?.phase !== "completed" || current.announced === true) continue;
      if ((await this.announce(key, current, false)).announced === true) announced += 1;
    }
    return announced;
  }

  /** Persist intent before Git custody runs, keep a pending operation's identity and record the outcome Git observed. */
  private async apply(projectId: string, requestId: string, key: string): Promise<RequestUndoStatus> {
    let record = await this.load(key);
    if (record?.phase === "completed") return status((await this.announce(key, record, true)));
    if (record === undefined || record.phase === "blocked") {
      const context = await this.dependencies.context(projectId, requestId);
      if (context.activeTaskIds.length > 0) throw failure("REQUEST_UNDO_TASKS_ACTIVE", 409);
      if (context.candidates.length === 0) throw failure("REQUEST_UNDO_NOTHING_MERGED", 409);
      record = { version: (record?.version ?? 0) + 1, requestId, phase: "pending", operation: {
        operationId: "request-undo:" + this.dependencies.createId(), projectId,
        repositoryId: context.repositoryId, repositoryGeneration: context.repositoryGeneration,
        candidates: context.candidates.map(({ candidateId, commitSha }) => ({ candidateId, commitSha })),
        targetRef: context.targetRef, expectedTargetCommit: context.targetCommit,
        // One line for the commit message: no control characters, at most 200 characters.
        title: context.title.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 200) || "Untitled request",
        requestedAt: this.dependencies.now(),
      } };
      await this.save(key, record);
    }
    const operation = record.operation;
    // Recheck immediately before Git changes anything: no Task of the request may have started again.
    const validate = async () => {
      const fresh = await this.dependencies.context(projectId, requestId);
      if (fresh.activeTaskIds.length > 0) throw failure("REQUEST_UNDO_TASKS_ACTIVE", 409);
      if (fresh.repositoryId !== operation.repositoryId || fresh.repositoryGeneration !== operation.repositoryGeneration ||
        fresh.targetRef !== operation.targetRef) throw failure("PROJECT_GIT_UNDO_CONTRACT_CHANGED", 409);
    };
    let receipt: ProjectGitRevertReceipt;
    try { receipt = await this.dependencies.revert(operation, validate); }
    catch (error) {
      const raw = error && typeof error === "object" && "orchestraReasonCode" in error ? String(error.orchestraReasonCode)
        : error && typeof error === "object" && "reasonCode" in error ? String(error.reasonCode)
          : error instanceof Error ? error.message : "";
      // Never persist command output, paths or secrets as a reason.
      const reasonCode = FINISHED_REASON.test(raw) ? raw : "PROJECT_GIT_UNDO_UNCERTAIN";
      record = { ...record, version: record.version + 1, phase: BEFORE_EFFECT.has(reasonCode) ? "blocked" : "pending", reasonCode };
      await this.save(key, record);
      return status(record);
    }
    if (receipt.status === "conflict") {
      record = { ...record, version: record.version + 1, phase: "blocked", reasonCode: "PROJECT_GIT_UNDO_TARGET_CHANGED" };
      await this.save(key, record);
      return status(record);
    }
    const { reasonCode: _reasonCode, ...rest } = record;
    record = { ...rest, version: record.version + 1, phase: "completed", commitSha: receipt.commitSha,
      revertedCommits: [...receipt.revertedCommits] };
    await this.save(key, record);
    return status(await this.announce(key, record, true));
  }

  /** Announce a completed undo once; a failed announcement leaves the undo in place for the next call or startup to announce. */
  private async announce(key: string, record: RequestUndoRecord, wake: boolean): Promise<RequestUndoRecord> {
    if (record.announced === true || record.commitSha === undefined) return record;
    try {
      await this.dependencies.announce({ ...record, commitSha: record.commitSha }, wake);
      const announced = { ...record, version: record.version + 1, announced: true };
      await this.save(key, announced);
      return announced;
    } catch { return record; }
  }
}

/** The client-facing status of one recorded undo. */
function status(record: RequestUndoRecord): RequestUndoStatus {
  if (record.phase === "completed") return { requestId: record.requestId, status: "undone", ...(record.commitSha === undefined ? {} : { commitSha: record.commitSha }) };
  return { requestId: record.requestId, status: "blocked",
    reasonCode: record.reasonCode ?? (record.phase === "pending" ? "PROJECT_GIT_UNDO_INTERRUPTED" : "PROJECT_GIT_UNDO_FAILED") };
}

/** A typed refusal carried to the HTTP error envelope. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
