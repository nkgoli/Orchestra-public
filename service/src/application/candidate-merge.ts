/** PM-134/UI-159/FR-GIT-001: direct merge with durable intent and an observed Git outcome. Since ADR-300 finished Task results use it; no human click or agent Task is involved. */
import type { ActorRef, JsonObject } from "../domain/index.js";
import { parseProjectGitMergeConflict, type EventStorePort, type ProjectGitCommitCandidate, type ProjectGitMergeConflict,
  type ProjectGitMergeOperation, type ProjectGitPublishReceipt, type ProjectGitRemoteTracking } from "../ports/index.js";

export interface CandidateMergeContext {
  readonly projectRevision: number;
  readonly candidate: ProjectGitCommitCandidate;
  readonly targetRef: string;
  readonly targetCommit: string;
  readonly targetRepositoryPath?: string;
  readonly remoteTracking?: ProjectGitRemoteTracking;
  readonly containsCandidate: boolean;
  /** An older agent merge still owns its work; do not start a second writer. */
  readonly legacyTaskId?: string;
  readonly legacyMergeActive?: boolean;
}
export interface CandidateMergeStatus {
  readonly candidateId: string;
  readonly targetRef: string;
  readonly targetCommit: string;
  readonly targetRepositoryPath?: string;
  readonly remoteTracking?: ProjectGitRemoteTracking;
  readonly observedAt: string;
  readonly status: "ready" | "queued" | "merging" | "merged" | "unchanged" | "blocked";
  readonly taskId?: string;
  readonly reasonCode?: string;
  /** Keep a safe refusal distinct from an uncertain or already-completed operation during asynchronous checks. */
  readonly beforeApply?: "blocked" | "targetMoved";
  /** The failed operation's observed target; it is not rebound when the current target moves. */
  readonly mergeConflict?: ProjectGitMergeConflict;
}
/** The exact observation for which settlement made its check decision. */
interface CandidateMergeFence {
  readonly commitSha: string;
  readonly targetRef: string;
  readonly targetCommit: string;
  readonly expectedTreeSha?: string;
  /** Record preview conflicts on the same ledger without starting a writer. */
  readonly conflict?: { readonly mergeConflict?: ProjectGitMergeConflict };
}
interface MergeRecord {
  readonly version: number;
  readonly operation: ProjectGitMergeOperation;
  readonly phase: "pending" | "completed" | "blocked";
  readonly reasonCode?: string;
  readonly mergeConflict?: ProjectGitMergeConflict;
}
/** Ledger event for one merge; the Changes projection reads its completed and blocked phases (ADR-298/300). */
export const CANDIDATE_MERGE_EVENT_SCHEMA = "orchestra.candidate-merge.changed.v1";
export const CANDIDATE_MERGE_AGGREGATE_TYPE = "candidate_merge";
const SCHEMA = CANDIDATE_MERGE_EVENT_SCHEMA;
const AGGREGATE = CANDIDATE_MERGE_AGGREGATE_TYPE;
// Only errors known to precede checkout application may start a fresh operation on another click.
const BEFORE_EFFECT = new Set([
  "PROJECT_GIT_MERGE_CONFLICT", "PROJECT_GIT_MERGE_FAILED", "PROJECT_GIT_MERGE_TARGET_CHANGED",
  "PROJECT_GIT_MERGE_TREE_CHANGED",
  "PROJECT_GIT_WORKSPACE_DIRTY", "PROJECT_GIT_WORKSPACE_BUSY", "PROJECT_GIT_WORKSPACE_BRANCH_CHANGED",
  "PROJECT_GIT_WORKSPACE_COMMIT_CHANGED", "PROJECT_GIT_WORKSPACE_OPERATION_IN_PROGRESS",
]);

/** Persist merge intent and reconcile it with observed ancestry; concurrent calls share an operation and uncertain attempts retain their identity. */
export class CandidateMergeService {
  private readonly runs = new Map<string, Promise<CandidateMergeStatus>>();
  /** Inject live repository context, event persistence and the Git adapter that enforces target-commit concurrency. */
  constructor(private readonly dependencies: {
    readonly tenantId: string;
    readonly actor: ActorRef;
    readonly events: EventStorePort;
    readonly now: () => string;
    readonly createId: () => string;
    readonly digest: (input: string) => string;
    readonly context: (projectId: string, candidateId: string) => Promise<CandidateMergeContext>;
    readonly merge: (operation: ProjectGitMergeOperation, validate: () => Promise<void>) => Promise<ProjectGitPublishReceipt>;
  }) {}

  /** Derive one merge ledger identity per project and submitted candidate. */
  private key(projectId: string, candidateId: string) {
    return "candidate-merge:" + this.dependencies.digest(JSON.stringify([projectId, candidateId]));
  }
  /** Read the latest merge snapshot and require its version and phase to agree with the event envelope. */
  private async load(key: string): Promise<MergeRecord | undefined> {
    const events = await this.dependencies.events.loadAggregate({
      tenantId: this.dependencies.tenantId, aggregateType: AGGREGATE, aggregateId: key, limit: 1,
    });
    const event = events.at(-1);
    if (!event) return undefined;
    const state = event.payload["snapshot"] as unknown as MergeRecord;
    if (!state || state.version !== event.aggregate.sequence || !state.operation ||
      !["pending", "completed", "blocked"].includes(state.phase)) throw new Error("PROJECT_GIT_MERGE_RECORD_INVALID");
    const { mergeConflict: _discarded, ...legacy } = state;
    const mergeConflict = operationConflict(state.mergeConflict, state.operation, state.reasonCode);
    return { ...legacy, ...(mergeConflict === undefined ? {} : { mergeConflict }) };
  }
  /** Persist a version-fenced intent/outcome; conflicting writers receive an explicit concurrent-request failure. */
  private async save(key: string, record: MergeRecord): Promise<void> {
    const result = await this.dependencies.events.append({
      expectedVersion: record.version - 1, idempotencyKey: key + ":" + record.version,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify(record)),
      event: {
        id: this.dependencies.createId(), schema: SCHEMA, tenantId: this.dependencies.tenantId,
        aggregateType: AGGREGATE, aggregateId: key, projectId: record.operation.projectId,
        occurredAt: this.dependencies.now(), actor: this.dependencies.actor,
        correlationId: record.operation.operationId, causationId: record.operation.operationId,
        classification: ["internal"], payload: { type: SCHEMA, snapshot: record } as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") {
      throw Object.assign(new Error("PROJECT_GIT_MERGE_CONCURRENT_REQUEST"), { statusCode: 409, orchestraReasonCode: "PROJECT_GIT_MERGE_CONCURRENT_REQUEST" });
    }
  }

  /** Derive status from current ancestry before ledger history, exposing the exact local target and preserving active-writer blocks. */
  async read(projectId: string, candidateId: string): Promise<CandidateMergeStatus> {
    const key = this.key(projectId, candidateId);
    const context = await this.dependencies.context(projectId, candidateId);
    const record = await this.load(key);
    const common = { candidateId, targetRef: context.targetRef, targetCommit: context.targetCommit,
      observedAt: this.dependencies.now(),
      ...(context.targetRepositoryPath === undefined ? {} : { targetRepositoryPath: context.targetRepositoryPath }),
      ...(context.remoteTracking === undefined ? {} : { remoteTracking: context.remoteTracking }) };
    if (context.containsCandidate) return { ...common,
      status: context.candidate.commitSha === context.candidate.baseCommit ? "unchanged" : "merged" };
    if (context.legacyMergeActive) return { ...common, ...(context.legacyTaskId ? { taskId: context.legacyTaskId } : {}), status: "blocked", reasonCode: "MERGE_EXISTING_TASK_ACTIVE" };
    if (this.runs.has(key)) return { ...common, status: "merging" };
    if (record === undefined) return { ...common, status: "ready" };
    return { ...common, ...(record.mergeConflict === undefined ? {} : { mergeConflict: record.mergeConflict }),
      ...(record.phase === "blocked" ? { beforeApply: record.reasonCode === "PROJECT_GIT_MERGE_TARGET_CHANGED" &&
        record.operation.expectedTargetCommit !== context.targetCommit ? "targetMoved" as const : "blocked" as const } : {}),
      status: "blocked", reasonCode: record.reasonCode ??
      (record.phase === "completed" ? "PROJECT_GIT_MERGE_TARGET_CHANGED" : "PROJECT_GIT_MERGE_INTERRUPTED") };
  }

  /** Coalesce concurrent requests and refresh observed status after the merge attempt settles. */
  submit(projectId: string, candidateId: string, fence?: CandidateMergeFence): Promise<CandidateMergeStatus> {
    const key = this.key(projectId, candidateId);
    const existing = this.runs.get(key);
    if (existing) return existing;
    const run = this.apply(projectId, candidateId, key, fence).finally(() => this.runs.delete(key))
      .then(() => this.read(projectId, candidateId));
    this.runs.set(key, run);
    return run;
  }

  /** Persist intent before Git application, reuse pending operation identity and mark completion only after ancestry confirms the candidate is present. */
  private async apply(projectId: string, candidateId: string, key: string, fence?: CandidateMergeFence): Promise<void> {
    const context = await this.dependencies.context(projectId, candidateId);
    if (fence !== undefined && (fence.commitSha !== context.candidate.commitSha || fence.targetRef !== context.targetRef)) {
      throw new Error("PROJECT_GIT_MERGE_CONTRACT_CHANGED");
    }
    let record = await this.load(key);
    if (context.containsCandidate) {
      if (record?.phase === "pending") await this.save(key, { ...record, version: record.version + 1, phase: "completed" });
      // ADR-300: changes that reached the branch another way (a later result of the same
      // checkout, or a Task that merged itself) are recorded once, so their card shows merged.
      else if (record?.phase !== "completed" && context.candidate.commitSha !== context.candidate.baseCommit) {
        await this.save(key, { version: (record?.version ?? 0) + 1, phase: "completed", operation: {
          operationId: "git-merge:" + this.dependencies.createId(), projectId, candidateId,
          repositoryId: context.candidate.repositoryId, repositoryGeneration: context.candidate.repositoryGeneration,
          commitSha: context.candidate.commitSha, targetRef: context.targetRef,
          expectedTargetCommit: context.targetCommit, requestedAt: this.dependencies.now(),
        } });
      }
      return;
    }
    if (context.legacyMergeActive) return;
    if (fence !== undefined && fence.targetCommit !== context.targetCommit) throw new Error("PROJECT_GIT_MERGE_TARGET_CHANGED");
    if (record?.phase === "pending" && fence !== undefined && (record.operation.expectedTargetCommit !== fence.targetCommit ||
        record.operation.expectedTreeSha !== fence.expectedTreeSha || fence.conflict !== undefined)) {
      throw new Error("PROJECT_GIT_MERGE_INTERRUPTED");
    }
    if (record === undefined || record.phase !== "pending") {
      record = { version: (record?.version ?? 0) + 1, phase: "pending", operation: {
        operationId: "git-merge:" + this.dependencies.createId(), projectId, candidateId,
        repositoryId: context.candidate.repositoryId, repositoryGeneration: context.candidate.repositoryGeneration,
        commitSha: context.candidate.commitSha, targetRef: context.targetRef,
        ...(fence?.expectedTreeSha === undefined ? {} : { expectedTreeSha: fence.expectedTreeSha }),
        expectedTargetCommit: context.targetCommit, requestedAt: this.dependencies.now(),
      } };
      if (fence?.conflict !== undefined) {
        const reasonCode = "PROJECT_GIT_MERGE_CONFLICT";
        const mergeConflict = operationConflict(fence.conflict.mergeConflict, record.operation, reasonCode);
        await this.save(key, { ...record, phase: "blocked", reasonCode, ...(mergeConflict === undefined ? {} : { mergeConflict }) });
        return;
      }
      await this.save(key, record);
    }
    const operation = record.operation;
    // Recheck the candidate/repository contract immediately before application; the operation retains its original expected target commit.
    const validate = async () => {
      const fresh = await this.dependencies.context(projectId, candidateId);
      if (operation.projectId !== projectId || operation.candidateId !== candidateId ||
        fresh.candidate.repositoryId !== operation.repositoryId || fresh.candidate.repositoryGeneration !== operation.repositoryGeneration ||
        fresh.candidate.commitSha !== operation.commitSha || fresh.targetRef !== operation.targetRef ||
        fresh.legacyMergeActive) throw new Error("PROJECT_GIT_MERGE_CONTRACT_CHANGED");
      if (fresh.targetCommit !== operation.expectedTargetCommit) throw new Error("PROJECT_GIT_MERGE_TARGET_CHANGED");
    };
    let receipt: ProjectGitPublishReceipt;
    try { receipt = await this.dependencies.merge(operation, validate); }
    catch (error) {
      const raw = error && typeof error === "object" && "reasonCode" in error ? String(error.reasonCode)
        : error instanceof Error ? error.message : "";
      // Do not persist command output, paths or secrets as an error code.
      const reasonCode = /^PROJECT_GIT_[A-Z_]+$/u.test(raw) ? raw : "PROJECT_GIT_MERGE_UNCERTAIN";
      const mergeConflict = operationConflict(error && typeof error === "object" && "mergeConflict" in error
        ? error.mergeConflict : undefined, operation, reasonCode);
      await this.save(key, { ...record, version: record.version + 1,
        phase: BEFORE_EFFECT.has(reasonCode) ? "blocked" : "pending", reasonCode,
        ...(mergeConflict === undefined ? {} : { mergeConflict }) });
      return;
    }
    if (receipt.status === "conflict") {
      await this.save(key, { ...record, version: record.version + 1, phase: "blocked", reasonCode: "PROJECT_GIT_MERGE_TARGET_CHANGED" });
      return;
    }
    const after = await this.dependencies.context(projectId, candidateId);
    if (!after.containsCandidate) {
      await this.save(key, { ...record, version: record.version + 1, phase: "pending", reasonCode: "PROJECT_GIT_MERGE_TARGET_NOT_UPDATED" });
      return;
    }
    // A lost append here leaves the pending intent. A later click first observes ancestry.
    await this.save(key, { version: record.version + 1, operation, phase: "completed" });
  }
}

/** Persist only validated conflict facts for the exact operation, never arbitrary exception data. */
function operationConflict(value: unknown, operation: ProjectGitMergeOperation, reasonCode?: string): ProjectGitMergeConflict | undefined {
  if (reasonCode !== "PROJECT_GIT_MERGE_CONFLICT") return undefined;
  const conflict = parseProjectGitMergeConflict(value);
  return conflict !== undefined && conflict.targetRef === operation.targetRef && conflict.targetCommit === operation.expectedTargetCommit &&
    conflict.candidateCommit === operation.commitSha ? conflict : undefined;
}
