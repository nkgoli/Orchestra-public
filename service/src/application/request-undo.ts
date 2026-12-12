/**
 * ADR-343/FR-GIT-001: the human's undo of a request, with durable intent before Git changes the project branch and the observed
 * outcome after. ADR-497: the same undo for one Task's results, or for the results a Task sealed after one the human keeps.
 */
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
  /** Read on demand. Match actual reversal paths against other Tasks' reported work. */
  readonly relatedTasks?: (files: ReadonlySet<string>) => readonly { workItemId: string; title: string }[];
}

export interface RequestUndoStatus {
  readonly requestId: string;
  readonly status: "ready" | "undoing" | "undone" | "blocked";
  /** The undo commit on the project branch. */
  readonly commitSha?: string;
  readonly reasonCode?: string;
}

/** ADR-497: where one Task's undo stands; `keepCandidateId` names the result a go-back keeps. */
export interface TaskUndoStatus {
  readonly workItemId: string;
  readonly keepCandidateId?: string;
  readonly status: "ready" | "undoing" | "undone" | "blocked";
  readonly commitSha?: string;
  readonly reasonCode?: string;
}

/** ADR-497: what one undo reverses: a whole request (ADR-343), every result of one Task, or a Task's results after the one it keeps. */
export type UndoScope =
  | { readonly kind: "request"; readonly requestId: string }
  | { readonly kind: "task"; readonly workItemId: string; readonly keepCandidateId?: string };

/** One request's or Task's undo: the frozen operation and where it stands. A Task's record names its Task and no request. */
export interface RequestUndoRecord {
  readonly version: number;
  /** ADR-343: the request a request undo reverses. */
  readonly requestId?: string;
  /** ADR-497: the Task a Task undo reverses. */
  readonly workItemId?: string;
  /** ADR-497: the result a go-back keeps; only the Task's results sealed after it are reversed. */
  readonly keepCandidateId?: string;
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
  "REQUEST_UNDO_NOTHING_MERGED", "TASK_UNDO_RESULT_NOT_FOUND",
]);

/** Persist one undo per request and reconcile it with Git custody; concurrent clicks share one operation and an interrupted one keeps its identity. */
export class RequestUndoService {
  private readonly runs = new Map<string, { readonly projectId: string; readonly scope: UndoScope; readonly run: Promise<RequestUndoRecord>;
    /** The one answer every caller of this run receives, so concurrent clicks share one promise. */
    view?: Promise<RequestUndoStatus | TaskUndoStatus> }>();
  /** Inject the request's live context, event persistence, Git custody and the announcement to the human's chat, the Agent and the plan. */
  constructor(private readonly dependencies: {
    readonly tenantId: string;
    readonly actor: ActorRef;
    readonly events: EventStorePort;
    readonly now: () => string;
    readonly createId: () => string;
    readonly digest: (input: string) => string;
    readonly context: (projectId: string, requestId: string) => Promise<RequestUndoContext>;
    /**
     * ADR-497: one Task's context: its title, whether it is still working, and the results to reverse: all of its merged results
     * not yet reversed, or only those sealed after `keepCandidateId`. Absent, Task undo is unavailable.
     */
    readonly taskContext?: (projectId: string, workItemId: string, keepCandidateId: string | undefined) => Promise<RequestUndoContext>;
    readonly preview?: (operation: ProjectGitRevertOperation) => Promise<readonly string[]>;
    readonly revert: (operation: ProjectGitRevertOperation, validate: () => Promise<void>) => Promise<ProjectGitRevertReceipt>;
    /** Post the human's message and record the plan decision, waking the Agent when asked; idempotent by the operation. */
    readonly announce: (record: RequestUndoRecord & { readonly commitSha: string }, wake: boolean) => Promise<void>;
  }) {}

  /** One ledger identity per project and request; ADR-497: per project, Task and kept result for a Task's undo. */
  private key(projectId: string, scope: UndoScope) {
    return "request-undo:" + this.dependencies.digest(JSON.stringify(scope.kind === "request" ? [projectId, scope.requestId]
      : [projectId, "task", scope.workItemId, scope.keepCandidateId ?? null]));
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
    const key = this.key(projectId, { kind: "request", requestId });
    if (this.runs.has(key)) return { requestId, status: "undoing" };
    const record = await this.load(key);
    return record === undefined ? { requestId, status: "ready" } : requestStatus(requestId, record);
  }

  /** ADR-497: where this Task's undo (or its go-back to `keepCandidateId`) stands, without touching Git. */
  async readTask(projectId: string, workItemId: string, keepCandidateId?: string): Promise<TaskUndoStatus> {
    const scope = taskScope(workItemId, keepCandidateId);
    const key = this.key(projectId, scope);
    const base = { workItemId, ...(keepCandidateId === undefined ? {} : { keepCandidateId }) };
    if (this.runs.has(key)) return { ...base, status: "undoing" };
    const record = await this.load(key);
    return record === undefined ? { ...base, status: "ready" } : taskStatus(base, record);
  }

  /** Requests of the project whose undo is running in this process; their recorded intent is not an interruption. */
  undoing(projectId: string): ReadonlySet<string> {
    return new Set([...this.runs.values()].flatMap(entry => entry.projectId === projectId && entry.scope.kind === "request"
      ? [entry.scope.requestId] : []));
  }

  /** ADR-497: Tasks of the project whose undo or go-back is running in this process. */
  undoingTasks(projectId: string): ReadonlySet<string> {
    return new Set([...this.runs.values()].flatMap(entry => entry.projectId === projectId && entry.scope.kind === "task"
      ? [entry.scope.workItemId] : []));
  }

  /** Undo the request once; a repeat returns the same outcome and concurrent calls share one run. */
  undo(projectId: string, requestId: string): Promise<RequestUndoStatus> {
    return this.start(projectId, { kind: "request", requestId },
      (record) => requestStatus(requestId, record)) as Promise<RequestUndoStatus>;
  }

  /**
   * ADR-497: undo one Task's merged results, or with `keepCandidateId` only those it sealed after that result, once. A repeat
   * returns the same outcome and concurrent calls share one run.
   */
  undoTask(projectId: string, workItemId: string, keepCandidateId?: string, previewKey?: string): Promise<TaskUndoStatus> {
    if (this.dependencies.taskContext === undefined) return Promise.reject(failure("PROJECT_GIT_UNDO_UNAVAILABLE", 503));
    const base = { workItemId, ...(keepCandidateId === undefined ? {} : { keepCandidateId }) };
    return this.start(projectId, taskScope(workItemId, keepCandidateId), (record) => taskStatus(base, record), previewKey) as Promise<TaskUndoStatus>;
  }

  /** One run per scope at a time; every caller of a run receives the same answer promise. */
  private start(projectId: string, scope: UndoScope,
    view: (record: RequestUndoRecord) => RequestUndoStatus | TaskUndoStatus, previewKey?: string): Promise<RequestUndoStatus | TaskUndoStatus> {
    const key = this.key(projectId, scope);
    const existing = this.runs.get(key);
    if (existing) return existing.view ??= existing.run.then(view);
    const run = this.apply(projectId, scope, key, previewKey).finally(() => this.runs.delete(key));
    const entry: { projectId: string; scope: UndoScope; run: Promise<RequestUndoRecord>; view?: Promise<RequestUndoStatus | TaskUndoStatus> } =
      { projectId, scope, run };
    entry.view = run.then(view);
    this.runs.set(key, entry);
    return entry.view;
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
      const scope = recordScope(record);
      if (record.phase !== "completed" || record.announced === true || this.runs.has(key) || scope === undefined ||
        key !== this.key(projectId, scope)) continue;
      // Re-read so a record another path just announced is not announced twice.
      const current = await this.load(key);
      if (current?.phase !== "completed" || current.announced === true) continue;
      if ((await this.announce(key, current, false)).announced === true) announced += 1;
    }
    return announced;
  }

  /** The live context of one scope. */
  private context(projectId: string, scope: UndoScope): Promise<RequestUndoContext> {
    if (scope.kind === "request") return this.dependencies.context(projectId, scope.requestId);
    if (this.dependencies.taskContext === undefined) throw failure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
    return this.dependencies.taskContext(projectId, scope.workItemId, scope.keepCandidateId);
  }

  private operation(projectId: string, scope: UndoScope, context: RequestUndoContext): ProjectGitRevertOperation {
    return {
      operationId: "request-undo:" + this.dependencies.createId(), projectId,
      repositoryId: context.repositoryId, repositoryGeneration: context.repositoryGeneration,
      candidates: context.candidates.map(({ candidateId, commitSha }) => ({ candidateId, commitSha })),
      targetRef: context.targetRef, expectedTargetCommit: context.targetCommit,
      // One line for the commit message: no control characters, at most 200 characters.
      title: context.title.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 200) ||
        (scope.kind === "request" ? "Untitled request" : "Untitled Task"),
      requestedAt: this.dependencies.now(),
    };
  }

  private previewKey(scope: UndoScope, operation: ProjectGitRevertOperation) {
    const { projectId, repositoryId, repositoryGeneration, targetRef, expectedTargetCommit, candidates } = operation;
    return this.dependencies.digest(JSON.stringify([projectId, scope, repositoryId, repositoryGeneration, targetRef, expectedTargetCommit, candidates]));
  }

  async previewTask(projectId: string, workItemId: string, keepCandidateId?: string) {
    if (!this.dependencies.preview) throw failure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
    const scope = taskScope(workItemId, keepCandidateId);
    const record = await this.load(this.key(projectId, scope));
    const context = await this.context(projectId, scope);
    if (context.activeTaskIds.length) throw failure("REQUEST_UNDO_TASKS_ACTIVE", 409);
    if (!context.candidates.length || record?.phase === "completed") throw failure("REQUEST_UNDO_NOTHING_MERGED", 409);
    // An interrupted operation is always reconciled against its original frozen intent.
    const operation = record?.phase === "pending" ? record.operation : this.operation(projectId, scope, context);
    const files = await this.dependencies.preview(operation);
    const tasks = context.relatedTasks?.(new Set(files)) ?? [];
    return { workItemId, ...(keepCandidateId === undefined ? {} : { keepCandidateId }),
      targetCommit: operation.expectedTargetCommit, previewKey: this.previewKey(scope, operation),
      fileCount: files.length, files: files.slice(0, 100), taskCount: tasks.length, tasks: tasks.slice(0, 50) };
  }

  /** Persist intent before Git custody runs, keep a pending operation's identity and record the outcome Git observed. */
  private async apply(projectId: string, scope: UndoScope, key: string, previewKey?: string): Promise<RequestUndoRecord> {
    let record = await this.load(key);
    if (record?.phase === "completed") return await this.announce(key, record, true);
    if (record === undefined || record.phase === "blocked") {
      const context = await this.context(projectId, scope);
      if (context.activeTaskIds.length > 0) throw failure("REQUEST_UNDO_TASKS_ACTIVE", 409);
      if (context.candidates.length === 0) throw failure("REQUEST_UNDO_NOTHING_MERGED", 409);
      record = { version: (record?.version ?? 0) + 1, ...scopeFields(scope), phase: "pending", operation: this.operation(projectId, scope, context) };
      if (previewKey !== undefined && previewKey !== this.previewKey(scope, record.operation)) {
        throw failure("PROJECT_GIT_UNDO_TARGET_CHANGED", 409);
      }
      await this.save(key, record);
    } else if (previewKey !== undefined && previewKey !== this.previewKey(scope, record.operation)) {
      throw failure("PROJECT_GIT_UNDO_TARGET_CHANGED", 409);
    }
    const operation = record.operation;
    // Recheck immediately before Git changes anything: no Task of the request (or the Task itself) may have started again.
    const validate = async () => {
      const fresh = await this.context(projectId, scope);
      if (fresh.activeTaskIds.length > 0) throw failure("REQUEST_UNDO_TASKS_ACTIVE", 409);
      if (fresh.repositoryId !== operation.repositoryId || fresh.repositoryGeneration !== operation.repositoryGeneration ||
        fresh.targetRef !== operation.targetRef) throw failure("PROJECT_GIT_UNDO_CONTRACT_CHANGED", 409);
      // ADR-497: another undo reversed one of these results since the intent was recorded; the next click starts afresh.
      const live = new Set(fresh.candidates.map(({ candidateId }) => candidateId));
      if (operation.candidates.some(({ candidateId }) => !live.has(candidateId))) throw failure("PROJECT_GIT_UNDO_TARGET_CHANGED", 409);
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
      return record;
    }
    if (receipt.status === "conflict") {
      record = { ...record, version: record.version + 1, phase: "blocked", reasonCode: "PROJECT_GIT_UNDO_TARGET_CHANGED" };
      await this.save(key, record);
      return record;
    }
    const { reasonCode: _reasonCode, ...rest } = record;
    record = { ...rest, version: record.version + 1, phase: "completed", commitSha: receipt.commitSha,
      revertedCommits: [...receipt.revertedCommits] };
    await this.save(key, record);
    return await this.announce(key, record, true);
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
function recordStatus(record: RequestUndoRecord): { readonly status: "undone" | "blocked"; readonly commitSha?: string; readonly reasonCode?: string } {
  if (record.phase === "completed") return { status: "undone", ...(record.commitSha === undefined ? {} : { commitSha: record.commitSha }) };
  return { status: "blocked",
    reasonCode: record.reasonCode ?? (record.phase === "pending" ? "PROJECT_GIT_UNDO_INTERRUPTED" : "PROJECT_GIT_UNDO_FAILED") };
}

function requestStatus(requestId: string, record: RequestUndoRecord): RequestUndoStatus {
  return { requestId, ...recordStatus(record) };
}

function taskStatus(base: { readonly workItemId: string; readonly keepCandidateId?: string }, record: RequestUndoRecord): TaskUndoStatus {
  return { ...base, ...recordStatus(record) };
}

/** ADR-497: a Task's scope, with the kept result when there is one. */
function taskScope(workItemId: string, keepCandidateId: string | undefined): UndoScope {
  return { kind: "task", workItemId, ...(keepCandidateId === undefined ? {} : { keepCandidateId }) };
}

/** The record fields that name a scope. */
function scopeFields(scope: UndoScope): Pick<RequestUndoRecord, "requestId" | "workItemId" | "keepCandidateId"> {
  return scope.kind === "request" ? { requestId: scope.requestId }
    : { workItemId: scope.workItemId, ...(scope.keepCandidateId === undefined ? {} : { keepCandidateId: scope.keepCandidateId }) };
}

/** The scope a recorded undo names, or undefined for a record that names neither a request nor a Task. */
export function recordScope(record: Pick<RequestUndoRecord, "requestId" | "workItemId" | "keepCandidateId">): UndoScope | undefined {
  if (typeof record.requestId === "string" && record.workItemId === undefined) return { kind: "request", requestId: record.requestId };
  if (typeof record.workItemId === "string" && record.requestId === undefined) return taskScope(record.workItemId, record.keepCandidateId);
  return undefined;
}

/** A typed refusal carried to the HTTP error envelope. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
