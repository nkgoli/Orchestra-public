/** A Task owner can overlap its work with one bounded batch of same-model analyses.
 * No independent assignment, submission, checkout, transfer to a different provider or polling loop. */
import type { ConsultationExecutorPort } from "../ports/index.js";
import type { SubagentTurnSlots } from "./subagent-turn-slots.js";

type Analyze = NonNullable<ConsultationExecutorPort["analyzeForOwner"]>;
type Finding = { status: "done" } & Awaited<ReturnType<Analyze>> |
  { status: "skipped" | "failed"; reason: string };
interface Batch {
  readonly key: string;
  readonly assertOriginalOwner: () => void;
  readonly digest: string;
  readonly admitted: number;
  readonly results: Promise<readonly Finding[]>;
}

/** Only an exact live attempt can collect results. Revocation interrupts work and drops the cached answers. */
export class TaskHelpers {
  readonly #batches = new WeakMap<AbortSignal, Batch>();
  constructor(private readonly slots: SubagentTurnSlots, private readonly analyze: Analyze) {}

  async request(input: Omit<Parameters<Analyze>[0], "position" | "question" | "signal"> & {
    readonly revoked: AbortSignal;
    readonly endpoint?: string;
    readonly key: string;
    readonly start?: { readonly questions: readonly string[]; readonly digest: string };
    readonly collectSignal: AbortSignal;
  }) {
    input.assertCurrent();
    input.revoked.throwIfAborted();
    const previous = this.#batches.get(input.revoked);
    // A refreshed packet can keep the same session token while changing the work it represents.
    previous?.assertOriginalOwner();
    if (previous && (previous.key !== input.key || (input.start && previous.digest !== input.start.digest))) {
      return { status: "refused", reason: "TASK_HELPER_BATCH_ALREADY_STARTED" };
    }
    if (input.start) {
      if (previous) return { status: "started", admitted: previous.admitted };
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
            error instanceof Error && /^TASK_HELPER_[A-Z_]+$/u.test(error.message) ? error.message : "TASK_HELPER_UNAVAILABLE",
        }));
      });
      if (!admitted) return { status: "skipped", reason: "TASK_HELPER_NO_SPARE_SLOT", admitted };
      this.#batches.set(input.revoked, { key: input.key, assertOriginalOwner: assertCurrent,
        digest: input.start.digest, admitted, results: Promise.all(work) });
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
      return results ? { status: "complete", results } : { status: "pending" };
    } finally { stop.removeEventListener("abort", finish); }
  }
}
