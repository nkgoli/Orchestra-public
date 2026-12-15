/** FR-RUNTIME-008/NFR-PERF-001: bounded background recovery, independent of UI readiness. */
import type { JsonObject, WorkItemState } from "../../domain/index.js";

/**
 * Classify existing startup evidence for diagnostics only. A Task lifecycle is
 * insufficient proof of an interrupted execution. No result authorizes a retry.
 */
export function startupTaskDiagnostic(state: WorkItemState, activation: JsonObject | undefined,
  latest?: { kind: string; committedAt: string }) {
  if (state.kind === "feature" || state.kind === "epic") return undefined;
  const reconcile = { counter: "awaitingReconciliation", code: "CODING_CLI_AWAITING_RECONCILIATION" } as const;
  if (state.reconciliationRequired || state.waitKind === "RECONCILIATION") return reconcile;
  const update = latest && (typeof activation?.acceptedAt !== "string" || latest.committedAt >= activation.acceptedAt)
    ? latest.kind : undefined;
  if (update === "question" || update === "blocked" || state.attention === "BLOCKED" || state.attention === "NEEDS_INPUT" ||
      ["USER_INPUT", "REVIEW", "APPROVAL"].includes(state.waitKind)) {
    return { counter: "waitingForDecision", code: "CODING_CLI_WAITING_FOR_DECISION" } as const;
  }
  if (update === "submission") return reconcile;
  if (state.waitKind !== "NONE" || activation?.status === "retry" ||
      (activation?.status === "pending" && activation.executionStarted === false)) {
    return { counter: "pendingWork", code: "CODING_CLI_WORK_PENDING" } as const;
  }
  const owner = state.assignments.findLast(item => item.active)?.owner;
  if (activation?.status === "pending" && activation.executionStarted === true && activation.finishedAt === undefined &&
      owner?.kind === "agent" && (owner.agentAttemptId === undefined || activation.executionAttemptId === undefined ||
        activation.executionAttemptId === owner.agentAttemptId)) {
    return { counter: "interruptedWork", code: "CODING_CLI_ATTEMPT_INTERRUPTED" } as const;
  }
  return reconcile;
}

export interface ProjectRecoveryStatus {
  readonly status: "pending" | "recovering" | "ready" | "failed";
  readonly completedSteps: number;
  readonly totalSteps: number;
  readonly reasonCode?: string;
}

interface RecoveryEntry {
  status: ProjectRecoveryStatus;
  readonly settled: Promise<void>;
  readonly resolve: () => void;
}

/** Two background jobs and one reserved selected-project job keep explicit activation independent. */
export class ProjectStartupRecovery {
  readonly #entries = new Map<string, RecoveryEntry>();
  readonly #queue: string[] = [];
  readonly #foregroundQueue: string[] = [];
  readonly #running = new Set<Promise<void>>();
  #foregroundRunning: Promise<void> | undefined;
  #closed = false;

  /** Inject recovery steps, cooperative yielding and bounded status projection without starting work. */
  constructor(
    private readonly dependencies: {
      readonly recover: (
        projectId: string,
        checkpoint: (completedSteps: number) => Promise<void>,
      ) => Promise<void>;
      readonly yield: () => Promise<void>;
      readonly changed: (projectId: string) => void;
      readonly reason: (error: unknown) => string;
    },
  ) {}

  /** Enqueue each project once and begin background recovery unless shutdown has fenced new work. */
  start(projectIds: readonly string[]): void {
    if (this.#closed) return;
    for (const projectId of projectIds) {
      if (this.#entries.has(projectId)) continue;
      this.#register(projectId);
      this.#queue.push(projectId);
    }
    this.#pump();
  }

  /** Expose the latest recovery progress without joining or initiating the job. */
  observe(projectId: string): ProjectRecoveryStatus | undefined {
    return this.#entries.get(projectId)?.status;
  }

  /** Activation gets the reserved lane; an already-running project is joined, never duplicated. */
  async ensure(projectId: string): Promise<void> {
    this.#assertOpen();
    if (this.#entries.get(projectId)?.status.status === "failed")
      this.#entries.delete(projectId);
    if (!this.#entries.has(projectId)) {
      this.#register(projectId);
      this.#foregroundQueue.push(projectId);
    } else {
      const queued = this.#queue.indexOf(projectId);
      if (queued !== -1) {
        this.#queue.splice(queued, 1);
        this.#foregroundQueue.push(projectId);
      }
    }
    this.#pump();
    const entry = this.#entries.get(projectId)!;
    await entry.settled;
    this.#assertOpen();
    if (entry.status.status === "failed")
      throw new Error(entry.status.reasonCode);
  }

  /** Release queued activation waiters and await active jobs before their database dependencies may close. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const projectId of [...this.#queue.splice(0), ...this.#foregroundQueue.splice(0)])
      this.#entries.get(projectId)!.resolve();
    // Active recovery owns database reads/writes until its next checkpoint.
    await Promise.allSettled([...this.#running, ...(this.#foregroundRunning === undefined ? [] : [this.#foregroundRunning])]);
  }

  /** Reject activation or checkpoint continuation after shutdown begins. */
  #assertOpen(): void {
    if (this.#closed) throw new Error("PROJECT_RECOVERY_CANCELLED");
  }

  /** Register one durable project waiter before admitting work to either lane. */
  #register(projectId: string): void {
    let resolve!: () => void;
    const settled = new Promise<void>(done => { resolve = done; });
    this.#entries.set(projectId, { status: { status: "pending", completedSteps: 0, totalSteps: 4 }, settled, resolve });
  }

  /** Refill the selected lane and background budget independently, preserving order within each lane. */
  #pump(): void {
    if (!this.#closed && this.#foregroundRunning === undefined && this.#foregroundQueue.length > 0)
      this.#launch(this.#foregroundQueue.shift()!, true);
    while (!this.#closed && this.#running.size < 2 && this.#queue.length > 0) {
      this.#launch(this.#queue.shift()!, false);
    }
  }

  /** A project belongs to exactly one running lane, including its initial cooperative yield. */
  #launch(projectId: string, foreground: boolean): void {
    const entry = this.#entries.get(projectId)!;
    const run = this.#run(projectId, entry);
    if (foreground) this.#foregroundRunning = run;
    else this.#running.add(run);
    void run.finally(() => {
      if (foreground) { if (this.#foregroundRunning === run) this.#foregroundRunning = undefined; }
      else this.#running.delete(run);
      this.#pump();
    }).catch(() => undefined);
  }

  /** Yield between owned-state recovery steps, publish progress and always release the project waiter with a final disposition. */
  async #run(projectId: string, entry: RecoveryEntry): Promise<void> {
    try {
      await this.dependencies.yield();
      this.#assertOpen();
      entry.status = { ...entry.status, status: "recovering" };
      this.dependencies.changed(projectId);
      await this.dependencies.recover(projectId, async (completedSteps) => {
        this.#assertOpen();
        if (entry.status.completedSteps !== completedSteps) {
          entry.status = { ...entry.status, completedSteps };
          this.dependencies.changed(projectId);
        }
        await this.dependencies.yield();
        this.#assertOpen();
      });
      this.#assertOpen();
      entry.status = { status: "ready", completedSteps: 4, totalSteps: 4 };
    } catch (error) {
      entry.status = {
        ...entry.status,
        status: "failed",
        reasonCode: this.dependencies.reason(error),
      };
    } finally {
      entry.resolve();
      if (!this.#closed) this.dependencies.changed(projectId);
    }
  }
}
