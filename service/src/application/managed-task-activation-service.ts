/** Durable admission retries for the exact managed Task assignment. The journal owns the retry budget and records executor entry so restart cannot replay uncertain agent effects. */
import { ADJUSTABLE_LIMITS, DEFAULT_ADJUSTABLE_LIMITS, type AdjustableLimitsPort, type JsonObject } from "../domain/index.js";
import { executionFailureOf, executionFailureReason, preservesRetryAllowance, type ExecutionFailure } from "../ports/index.js";
import type { ManagerHierarchyCommandAuthority, ManagerHierarchyCommandJournalService } from "./manager-hierarchy-command-journal-service.js";

/** The wait before each retry; ADR-327: the human sets how many attempts a start gets (three by default), up to one per wait plus the first. */
const RETRY_DELAYS_MS = [1000, 5000, 15_000, 30_000, 60_000] as const;
/** Journals of attempts beyond a lowered limit stay readable. */
const MAX_START_ATTEMPTS = ADJUSTABLE_LIMITS.taskStartAttempts.maximum;
const TRANSIENT_START_ERRORS = new Set([
  "PROJECT_GIT_OPERATION_BUSY", "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
  "PROJECT_EXECUTION_BACKEND_UNAVAILABLE", "CODING_AGENT_RUNTIME_UNAVAILABLE",
]);

export interface ManagedTaskActivationInput {
  readonly workItemId: string;
  readonly assignmentGeneration: number;
  readonly binding: JsonObject;
  readonly sourceMessageId: string;
  readonly authority: ManagerHierarchyCommandAuthority;
  readonly isCurrent: () => Promise<boolean>;
  /** Checkpoint immediately before calling the executor, after workspace assignment. */
  readonly activate: (beforeExecution: (attemptId?: string) => Promise<void>) => Promise<void>;
}

export type ManagedTaskActivationResult =
  | { readonly status: "completed" | "inactive" | "recoveryRequired" }
  | { readonly status: "failed"; readonly reasonCode: string; readonly failure?: ExecutionFailure };

/** ADR-202: bounded, durable retries of an authorized start, never a replay of agent effects. */
export class ManagedTaskActivationService {
  readonly #runs = new Map<string, Promise<ManagedTaskActivationResult>>();
  /** Inject the journal, deterministic command digest, clock and shutdown-aware durable-deadline wait. */
  constructor(private readonly dependencies: {
    readonly journal: ManagerHierarchyCommandJournalService;
    readonly now: () => string;
    readonly digest: (value: string) => string;
    /** False cancels a wait on shutdown; its persisted deadline remains available on restart. */
    readonly waitUntil: (deadline: string) => Promise<boolean>;
    /** The human-set limits; a change applies to the next attempt. */
    readonly limits?: AdjustableLimitsPort;
  }) {}

  /** Attempts one start gets, the first included. */
  #maximumAttempts(): number {
    return Math.min((this.dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS).value("taskStartAttempts"), RETRY_DELAYS_MS.length + 1);
  }

  /** Coalesce concurrent starts for the same tenant/project/Task assignment within this service instance. */
  run(input: ManagedTaskActivationInput): Promise<ManagedTaskActivationResult> {
    const key = this.#key(input.authority.tenantId, input.authority.projectId, input.workItemId, input.assignmentGeneration);
    const existing = this.#runs.get(key);
    if (existing) return existing;
    const run = this.#run(input);
    this.#runs.set(key, run);
    void run.finally(() => { if (this.#runs.get(key) === run) this.#runs.delete(key); }).catch(() => undefined);
    return run;
  }

  /** Read the latest persisted activation attempt without equating executor invocation with provider progress or Task completion. */
  async observation(tenantId: string, projectId: string, workItemId: string, assignmentGeneration: number): Promise<JsonObject | undefined> {
    const key = this.#key(tenantId, projectId, workItemId, assignmentGeneration);
    for (let attempt = MAX_START_ATTEMPTS; attempt > 0; attempt--) {
      const state = await this.dependencies.journal.load(tenantId, `${key}:${attempt}`);
      if (!state || state.projectId !== projectId) continue;
      return { attempt, maximumAttempts: Math.max(attempt, this.#maximumAttempts()),
        executionStarted: state.completedStepIds.some(isExecutionCheckpoint),
        ...((id) => id === undefined ? {} : { executionAttemptId: id.slice("execution:".length) })(state.completedStepIds.find(step => step.startsWith("execution:"))),
        executionMeaning: "Executor invoked; provider activity and workspace facts are reported separately.",
        acceptedAt: state.acceptedAt,
        ...(state.completedAt === undefined ? {} : { finishedAt: state.completedAt }),
        ...(state.result ?? { status: "pending" }) };
    }
    return undefined;
  }

  /** Resume journaled outcomes and waits, recheck current authority, and retry only known not-started failures owned by this activation budget. */
  async #run(input: ManagedTaskActivationInput): Promise<ManagedTaskActivationResult> {
    const { journal } = this.dependencies;
    const key = this.#key(input.authority.tenantId, input.authority.projectId, input.workItemId, input.assignmentGeneration);
    for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt++) {
      if (!await input.isCurrent()) return { status: "inactive" };
      const commandId = `${key}:${attempt}`;
      const command: JsonObject = { commandKind: "managedActivation", policy: "orchestra-start-retry-v1",
        workItemId: input.workItemId, assignmentGeneration: input.assignmentGeneration, attempt, binding: input.binding };
      const entry = await journal.accept({ commandId, sourceMessageId: input.sourceMessageId,
        commandFingerprint: this.dependencies.digest(JSON.stringify(command)), command }, input.authority);
      if (entry.result) {
        if (entry.result.status === "retry") {
          if (!await this.dependencies.waitUntil(String(entry.result.retryAt))) return { status: "inactive" };
          continue;
        }
        return entry.result.status === "completed" ? { status: "completed" }
          : { status: "failed", reasonCode: String(entry.result.reasonCode),
            ...(entry.result.failure === undefined ? {} : { failure: entry.result.failure as unknown as ExecutionFailure }) };
      }
      // The journal is independent of the private session packet. Its absence can
      // never turn a possibly executed operation into a fresh automatic dispatch.
      if (entry.completedStepIds.some(isExecutionCheckpoint)) return { status: "recoveryRequired" };
      let executing = false;
      let executionAttemptId: string | undefined;
      try {
        if (!await input.isCurrent()) return { status: "inactive" };
        await input.activate(async (attemptId) => {
          if (!await input.isCurrent()) throw new Error("MANAGED_ACTIVATION_INACTIVE");
          if (executing) {
            if (attemptId !== executionAttemptId) throw new Error("MANAGED_ACTIVATION_ATTEMPT_CHANGED");
            return;
          }
          // Persist the execution boundary before invoking the executor; a crash after this write requires reconciliation.
          // Attempt identity and entry share one append, retaining legacy unbound checkpoints.
          if (attemptId === undefined) await journal.recordStep(commandId, "execution", input.authority);
          else await journal.recordExecution(commandId, attemptId, input.authority);
          executionAttemptId = attemptId;
          executing = true;
        });
        await journal.complete(commandId, input.authority, { status: "completed" });
        return { status: "completed" };
      } catch (error) {
        if (!await input.isCurrent()) return { status: "inactive" };
        const reasonCode = activationReasonCode(error);
        if (reasonCode === "AGENT_EXECUTION_PAUSED") return { status: "inactive" };
        // Another exact worker owns the positive checkpoint. A losing claim must
        // neither execute nor overwrite that worker's durable outcome.
        if (reasonCode === "MANAGER_HIERARCHY_COMMAND_EXECUTION_BINDING_CONFLICT") return { status: "recoveryRequired" };
        const existingFailure = executionFailureOf(error);
        const preDispatchPersistenceFailure = existingFailure?.cause === "TASK_RECOVERY_PRELAUNCH_PERSISTENCE_FAILED" &&
          existingFailure.stage === "admission" && existingFailure.effect === "notStarted" && existingFailure.recovery === "retryTask" &&
          existingFailure.identity.taskId === input.workItemId && executionAttemptId !== undefined &&
          existingFailure.identity.attemptId === executionAttemptId && existingFailure.identity.sessionId === undefined &&
          Object.keys(existingFailure.identity).every(key => key === "taskId" || key === "attemptId") &&
          existingFailure.budget === undefined;
        const activationBudget = { owner: "activation" as const, attemptsUsed: attempt, maximumAttempts: Math.max(attempt, this.#maximumAttempts()) };
        const outcome: ExecutionFailure = preDispatchPersistenceFailure ? { ...existingFailure!, budget: activationBudget } : existingFailure ?? { version: 1, cause: reasonCode,
          stage: executing ? "execution" : "admission", effect: executing ? "uncertain" : "notStarted",
          recovery: executing ? "reconcile" : TRANSIENT_START_ERRORS.has(reasonCode) ? "retryTask" : "none",
          identity: { taskId: input.workItemId }, budget: activationBudget };
        // Keep the journal's attempt number for ordering and replay protection. A sign-in or request-size stop
        // spends no start allowance. Earlier transient starts and other layers' budgets stand.
        const failure = preservesRetryAllowance(outcome.cause) && outcome.budget?.owner === "activation"
          ? { ...outcome, budget: { ...outcome.budget, attemptsUsed: Math.min(outcome.budget.attemptsUsed, attempt - 1) } }
          : outcome;
        const delay = attempt < this.#maximumAttempts() ? RETRY_DELAYS_MS[attempt - 1] : undefined;
        // A lower layer’s budget or an uncertain effect cannot consume another automatic start retry here.
        const retryHere = !preservesRetryAllowance(failure.cause) && failure.effect === "notStarted" && failure.recovery === "retryTask" && failure.budget?.owner === "activation" &&
          failure.budget.attemptsUsed < failure.budget.maximumAttempts;
        const savedFailure = JSON.parse(JSON.stringify(failure)) as JsonObject;
        if ((!executing || preDispatchPersistenceFailure) && delay !== undefined && retryHere) {
          const retryAt = new Date(Date.parse(this.dependencies.now()) + delay).toISOString();
          await journal.complete(commandId, input.authority, { status: "retry", reasonCode, retryAt, failure: savedFailure });
          if (!await this.dependencies.waitUntil(retryAt)) return { status: "inactive" };
        } else {
          await journal.complete(commandId, input.authority, { status: "failed", reasonCode, failure: savedFailure });
          return { status: "failed", reasonCode, failure };
        }
      }
    }
    throw new Error("MANAGED_ACTIVATION_RETRY_LIMIT");
  }

  /** Derive the durable activation identity from scope and assignment generation, independent of a transient session packet. */
  #key(tenantId: string, projectId: string, workItemId: string, generation: number): string {
    return `managed-activation:${this.dependencies.digest(JSON.stringify([tenantId, projectId, workItemId, generation]))}`;
  }
}

/** Existing positive checkpoints retain their meaning; newer entries also bind the delivered attempt. */
function isExecutionCheckpoint(step: string): boolean {
  return step === "execution" || step.startsWith("execution:");
}

/** Prefer typed execution causes, otherwise accept only bounded symbolic error fields for the persisted failure reason. */
function activationReasonCode(error: unknown): string {
  const failure = executionFailureOf(error);
  if (failure !== undefined) return executionFailureReason(failure);
  if (typeof error === "object" && error !== null) {
    for (const field of ["reasonCode", "code", "message"]) {
      const value = (error as Record<string, unknown>)[field];
      if (typeof value === "string" && /^[A-Z][A-Z0-9_]{0,96}$/u.test(value)) return value;
    }
  }
  return "MANAGED_TASK_ACTIVATION_FAILED";
}
