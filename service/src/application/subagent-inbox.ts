/**
 * ADR-382: a subagent's inbox for the Agent's decisions that must wait for its turn to end, such as review
 * findings, a retry or a takeover. Each subagent's decisions apply one at a time, in the order the Agent made
 * them, after its queued and running turns ended. The inbox decides nothing: the Agent's decision applies
 * through the same checks and durable commands as if its turn had already ended, and one that cannot apply
 * goes back to the Agent as a receipt.
 */

/** One decision the Agent made while its subagent's turn ran. */
export interface QueuedSubagentDecision {
  readonly projectId: string;
  /** The subagent whose turn the decision waits for. */
  readonly agentId: string;
  readonly workItemId: string;
  /** The journaled Agent command that made the decision; it is queued once. */
  readonly sourceId: string;
}

/** `busy`: another turn of the subagent started before the decision could apply, so it waits again. */
export type SubagentDecisionApplication = "applied" | "busy";

/** How many times a decision waits for its subagent's turns before it goes back to the Agent. */
const DEFAULT_TURN_WAITS = 3;

/** Each subagent's queue of the Agent's waiting decisions; one instance per sidecar. */
export class SubagentInbox<T extends QueuedSubagentDecision = QueuedSubagentDecision> {
  readonly #tails = new Map<string, Promise<void>>();
  readonly #queued = new Set<string>();
  readonly #runs = new Set<Promise<void>>();
  #closed = false;
  #stopWaiting: () => void = () => {};
  readonly #closing = new Promise<void>((resolve) => { this.#stopWaiting = resolve; });

  constructor(private readonly dependencies: {
    /** Settles once the subagent has no queued or running Task turn. */
    readonly idle: (projectId: string, agentId: string) => Promise<void>;
    /** Apply the decision now, with the checks the Agent's call would have made. */
    readonly apply: (decision: T) => Promise<SubagentDecisionApplication>;
    /** The decision could not apply; its receipt goes to the Agent. */
    readonly failed: (decision: T, error: unknown) => Promise<void>;
    readonly turnWaits?: number;
  }) {}

  /** Queue a decision behind the subagent's turns and its earlier decisions; a decision already queued is kept once. */
  queue(decision: T): boolean {
    if (this.#closed || this.#queued.has(decision.sourceId)) return false;
    this.#queued.add(decision.sourceId);
    const key = `${decision.projectId}\0${decision.agentId}`;
    const run: Promise<void> = (this.#tails.get(key) ?? Promise.resolve()).then(async () => {
      try {
        const waits = Math.max(1, this.dependencies.turnWaits ?? DEFAULT_TURN_WAITS);
        for (let wait = 1; ; wait++) {
          await Promise.race([this.dependencies.idle(decision.projectId, decision.agentId), this.#closing]);
          // Shutdown: the decision stays in the command journal, and the project applies it when it runs again.
          if (this.#closed) return;
          if (await this.dependencies.apply(decision) === "applied") return;
          if (wait >= waits) throw new Error("TASK_RETRY_ATTEMPT_STILL_RUNNING");
        }
      } catch (error) {
        await this.dependencies.failed(decision, error).catch(() => undefined);
      } finally {
        this.#queued.delete(decision.sourceId);
      }
    });
    this.#tails.set(key, run);
    this.#runs.add(run);
    void run.finally(() => {
      this.#runs.delete(run);
      if (this.#tails.get(key) === run) this.#tails.delete(key);
    });
    return true;
  }

  /** Stop waiting for turns at shutdown; decisions still waiting are neither applied nor refused. */
  close(): void {
    this.#closed = true;
    this.#stopWaiting();
  }

  /** Whether a decision for one of the project's subagents still waits or applies. */
  busy(projectId: string): boolean {
    return [...this.#tails.keys()].some(key => key.startsWith(`${projectId}\0`));
  }

  /** Every waiting or applying decision, for the service's busy check and its drain on shutdown. */
  pending(): readonly Promise<void>[] {
    return [...this.#runs];
  }
}
