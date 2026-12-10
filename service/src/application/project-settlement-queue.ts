/**
 * ADR-382: Orchestra's own queue for the work that follows an agent's call, such as settling a submitted
 * result, starting the Tasks that waited for it, a request's join and the Agent's notice. A project's jobs
 * run one at a time in the order they were queued; no agent's call waits for them.
 */
export class ProjectSettlementQueue {
  readonly #tails = new Map<string, Promise<void>>();
  /** Joinable jobs that have not started yet, by project and join key. */
  readonly #waiting = new Map<string, Promise<void>>();
  readonly #jobs = new Set<Promise<void>>();

  /** `failed` hears a job that threw; a job reports its expected outcomes itself, and the next job runs either way. */
  constructor(private readonly options: { readonly failed?: (projectId: string, error: unknown) => void } = {}) {}

  /**
   * Queue a job behind the project's earlier jobs; the promise settles once it ran. A job queued under `joins` while another
   * job under the same key has not started yet joins that one: it reads the current state when it runs, so one run covers both.
   */
  queue(projectId: string, job: () => Promise<void>, joins?: string): Promise<void> {
    const joinKey = joins === undefined ? undefined : `${projectId}\0${joins}`;
    const waiting = joinKey === undefined ? undefined : this.#waiting.get(joinKey);
    if (waiting !== undefined) return waiting;
    const run: Promise<void> = (this.#tails.get(projectId) ?? Promise.resolve()).then(async () => {
      // Once a joinable job starts, a later one queues behind it: it may have to see what this one changes.
      if (joinKey !== undefined && this.#waiting.get(joinKey) === run) this.#waiting.delete(joinKey);
      try {
        await job();
      } catch (error) {
        this.options.failed?.(projectId, error);
      }
    });
    if (joinKey !== undefined) this.#waiting.set(joinKey, run);
    this.#tails.set(projectId, run);
    this.#jobs.add(run);
    void run.finally(() => {
      this.#jobs.delete(run);
      if (this.#tails.get(projectId) === run) this.#tails.delete(projectId);
    });
    return run;
  }

  /** Whether the project has a queued or running job. */
  busy(projectId: string): boolean {
    return this.#tails.has(projectId);
  }

  /** Every queued or running job, for the service's busy check and its drain on shutdown. */
  pending(): readonly Promise<void>[] {
    return [...this.#jobs];
  }
}
