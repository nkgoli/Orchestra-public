/** One batch per owner attempt. Excerpt readers and explicitly recruited project profiles share this fence. */
import { runHelperPlan, type HelperImplementation, type HelperPlan } from "./task-helper-plan.js";
import type { ConsultationExecutorPort } from "../ports/index.js";
import type { SubagentTurnSlots } from "./subagent-turn-slots.js";

type Analyze = NonNullable<ConsultationExecutorPort["analyzeForOwner"]>;
type Finding = { status: "done" } & Awaited<ReturnType<Analyze>> |
  { status: "skipped" | "failed"; reason: string };
interface Batch {
  readonly key: string;
  readonly compare?: string;
  readonly assertOriginalOwner: () => void;
  readonly digest: string;
  readonly receipt: { status: "started"; admitted: number } | { status: "scheduled"; scheduled: number };
  readonly results: Promise<readonly Finding[] | Awaited<ReturnType<typeof runHelperPlan>>>;
}

/** Only an exact live attempt can collect results. Revocation interrupts work and drops the cached answers. */
export class TaskHelpers {
  readonly #batches = new WeakMap<AbortSignal, Batch>();
  constructor(private readonly slots: SubagentTurnSlots, private readonly analyze: Analyze,
    private readonly implementation?: HelperImplementation,
    private readonly assertBudget?: (projectId: string, taskId: string) => Promise<void>) {}

  get supportsProfiles(): boolean { return !!this.implementation; }

  async request(input: Omit<Parameters<Analyze>[0], "position" | "question" | "signal"> & {
    readonly revoked: AbortSignal;
    readonly endpoint?: string;
    readonly key: string;
    readonly start?: { readonly questions: readonly string[]; readonly digest: string; readonly nativeFirst: boolean; readonly plan?: HelperPlan };
    readonly collectSignal: AbortSignal;
  }) {
    input.assertCurrent();
    input.revoked.throwIfAborted();
    let previous = this.#batches.get(input.revoked);
    if (!previous && input.start && !input.start.nativeFirst && this.assertBudget) {
      // Keep a refused batch available after a reset. Completed and running batches remain readable.
      try {
        await this.assertBudget(input.projectId, input.workItemId);
      } catch (error) {
        if (error instanceof Error && /^PROJECT_BUDGET_(?:REACHED|UNAVAILABLE)$/u.test(error.message)) {
          return { status: "refused", reason: error.message };
        }
        throw error;
      }
      input.assertCurrent();
      input.revoked.throwIfAborted();
      input.collectSignal.throwIfAborted();
      // A concurrent caller may have admitted the batch while the budget read was in progress.
      previous = this.#batches.get(input.revoked);
    }
    // A refreshed packet can keep the same session token while changing the work it represents.
    previous?.assertOriginalOwner();
    if (previous && (previous.key !== input.key || (input.start && previous.digest !== input.start.digest))) {
      return { status: "refused", reason: "TASK_HELPER_BATCH_ALREADY_STARTED" };
    }
    if (input.start) {
      if (previous) return previous.receipt;
      // Only the owner can see its runtime's native spawn tools. Remind it before reserving slots or a batch.
      if (input.start.nativeFirst) return { status: "nativeFirst", started: false,
        guidance: "Use native subagents first. For work they cannot start, set nativeFallback to unavailable, atCapacity or unsupported. Never repeat denied, dispatched or uncertain work." };
      if (input.start.plan) {
        if (!this.implementation) return { status: "unavailable", reason: "TASK_HELPER_UNAVAILABLE" };
        const { plan, digest } = input.start;
        // Cache the batch before any asynchronous validation or workspace preparation.
        const results = Promise.resolve().then(() => runHelperPlan(this.slots, this.implementation!, input, plan));
        const receipt = { status: "scheduled" as const, scheduled: plan.jobs.length };
        this.#batches.set(input.revoked, { key: input.key, assertOriginalOwner: input.assertCurrent, digest, receipt, results,
          ...(plan.jobs[0]?.compare ? { compare: plan.jobs[0].compare } : {}) });
        input.revoked.addEventListener("abort", () => this.#batches.delete(input.revoked), { once: true });
        return receipt;
      }
      const { projectId, projectRevision, ownerId, bindingDigest, workItemId, attemptId, timeoutMs, assertCurrent } = input;
      let admitted = 0;
      const deadline = AbortSignal.timeout(timeoutMs);
      const work = input.start.questions.map((question, position): Finding | Promise<Finding> => {
        const job = this.slots.tryHelper(projectId, workItemId, input.endpoint, async shutdown => {
          const signal = AbortSignal.any([input.revoked, deadline, shutdown]);
          signal.throwIfAborted();
          assertCurrent();
          return this.analyze({ projectId, projectRevision, ownerId, bindingDigest, workItemId,
            attemptId, timeoutMs, assertCurrent, signal, position, question });
        });
        if (!job) return { status: "skipped", reason: "TASK_HELPER_NO_SPARE_SLOT" };
        admitted++;
        return job.then((value): Finding => ({ status: "done", ...value }), (error: unknown): Finding => ({
          status: "failed", reason: deadline.aborted ? "TASK_HELPER_TIMEOUT" :
            error instanceof Error && /^(?:TASK_HELPER_[A-Z_]+|PROJECT_BUDGET_(?:REACHED|UNAVAILABLE))$/u.test(error.message) ? error.message : "TASK_HELPER_UNAVAILABLE",
        }));
      });
      if (!admitted) return { status: "skipped", reason: "TASK_HELPER_NO_SPARE_SLOT", admitted };
      this.#batches.set(input.revoked, { key: input.key, assertOriginalOwner: assertCurrent,
        digest: input.start.digest, receipt: { status: "started", admitted }, results: Promise.all(work) });
      input.revoked.addEventListener("abort", () => this.#batches.delete(input.revoked), { once: true });
      return { status: "started", admitted };
    }
    if (!previous) return { status: "unavailable", reason: "TASK_HELPER_BATCH_MISSING" };
    const stop = AbortSignal.any([input.revoked, input.collectSignal, AbortSignal.timeout(input.timeoutMs)]);
    let finish!: () => void;
    const interrupted = new Promise<undefined>(resolve => {
      finish = () => resolve(undefined);
      if (stop.aborted) finish();
      else stop.addEventListener("abort", finish, { once: true });
    });
    try {
      const results = await Promise.race([previous.results, interrupted]);
      previous.assertOriginalOwner();
      input.assertCurrent();
      if (!results) return { status: "pending" };
      if (!previous.compare) return { status: "complete", results };
      const candidates = results as Awaited<ReturnType<typeof runHelperPlan>>;
      const baseline = candidates[0]?.baseline;
      const ready = !!baseline && candidates.every(item =>
        item.status === "done" && item.patch && item.baseline === baseline);
      return { status: "complete", comparison: { criterion: previous.compare,
        status: ready ? "ready" : "inconclusive",
        guidance: ready ? "Compare the evidence, verify independently and apply at most one patch."
          : "Incomplete results or different starting files. Do not apply these patches." },
        results: ready ? candidates : candidates.map(({ patch: _patch, ...item }) => item) };
    } finally { stop.removeEventListener("abort", finish); }
  }
}
