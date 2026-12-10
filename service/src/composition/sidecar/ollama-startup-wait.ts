/** Bounded, passive recovery when the user-run Ollama server starts after Orchestra. */
export interface OllamaStartupWaitOptions {
  readonly now: () => number;
  readonly durationMs: () => number;
  readonly intervalMs: () => number;
  readonly schedule: (run: () => void, milliseconds: number) => () => void;
  readonly probe: (signal: AbortSignal) => Promise<"available" | "unavailable" | "rejected">;
}

/** One startup wait owns its deadline; probes never overlap or extend it and never dispatch model work. */
export class OllamaStartupWait {
  #waiting = false;
  #spent = false;
  #closed = false;
  #generation = 0;
  #deadline = 0;
  #cancelPoll: (() => void) | undefined;
  #cancelDeadline: (() => void) | undefined;
  #probeController: AbortController | undefined;

  constructor(private readonly options: OllamaStartupWaitOptions & {
    readonly refresh: () => Promise<boolean>;
    readonly changed: (waiting: boolean) => void;
  }) {}

  get waiting(): boolean { return this.#waiting; }

  /** Repeated preparation joins this one wait and never resets a spent startup allowance. */
  begin(): boolean {
    if (this.#closed || this.#spent) return this.#waiting;
    this.#spent = true;
    this.#waiting = true;
    const generation = ++this.#generation;
    const duration = this.options.durationMs();
    this.#deadline = this.options.now() + duration;
    this.#cancelDeadline = this.options.schedule(() => this.stop(), duration);
    this.options.changed(true);
    this.#schedule(generation);
    return true;
  }

  /** A successful explicit refresh, expiry or final refusal clears progress and releases both timers. */
  stop(): void {
    ++this.#generation;
    this.#cancelPoll?.(); this.#cancelPoll = undefined;
    this.#cancelDeadline?.(); this.#cancelDeadline = undefined;
    this.#probeController?.abort(); this.#probeController = undefined;
    if (!this.#waiting) return;
    this.#waiting = false;
    this.options.changed(false);
  }

  close(): void { this.#closed = true; this.stop(); }

  #current(generation: number): boolean {
    return !this.#closed && this.#waiting && generation === this.#generation && this.options.now() < this.#deadline;
  }

  #schedule(generation: number): void {
    if (!this.#current(generation)) return;
    this.#cancelPoll = this.options.schedule(() => {
      this.#cancelPoll = undefined;
      void this.#poll(generation);
    }, Math.min(this.options.intervalMs(), this.#deadline - this.options.now()));
  }

  async #poll(generation: number): Promise<void> {
    if (!this.#current(generation)) return;
    let result: "available" | "unavailable" | "rejected";
    const controller = new AbortController();
    this.#probeController = controller;
    try { result = await this.options.probe(controller.signal); }
    catch { result = "unavailable"; }
    finally { if (this.#probeController === controller) this.#probeController = undefined; }
    if (!this.#current(generation)) return;
    if (result === "unavailable") { this.#schedule(generation); return; }
    if (result === "available") {
      // The server is up. Exact runtime/model admission owns any subsequent configuration failure.
      try { await this.options.refresh(); } catch { /* Preserve the refreshed runtime's actual failure. */ }
    }
    if (generation === this.#generation) this.stop();
  }
}
