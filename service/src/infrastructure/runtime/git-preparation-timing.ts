import type { ProjectGitPreparationObserver, ProjectGitPreparationStage } from "../../ports/index.js";

/** A single allocation owns these sequential, non-overlapping measurements, including time waiting for locks. */
export class GitPreparationTiming {
  #current: { stage: ProjectGitPreparationStage; start: number | undefined; counters?: Readonly<Record<string, number>> } | undefined;

  constructor(private readonly now: () => string, private readonly observe: ProjectGitPreparationObserver) {}

  #readTime(): number | undefined {
    try {
      const value = Date.parse(this.now());
      return Number.isFinite(value) ? value : undefined;
    } catch { return undefined; }
  }

  #elapsed(start: number | undefined): number | undefined {
    const end = this.#readTime();
    return start === undefined || end === undefined ? undefined : Math.max(0, end - start);
  }

  start(stage: ProjectGitPreparationStage, counters?: Readonly<Record<string, number>>): void {
    this.end("succeeded");
    this.#current = { stage, start: this.#readTime(), ...(counters === undefined ? {} : { counters }) };
    this.#emit(stage, "started");
  }

  end(outcome: "succeeded" | "failed"): void {
    if (this.#current === undefined) return;
    const { stage, start, counters } = this.#current;
    this.#current = undefined;
    this.#emit(stage, outcome, this.#elapsed(start), counters);
  }

  /** Accumulate interleaved Git extraction and filesystem copy time without a log entry for each batch. */
  static async batch<T>(timing: GitPreparationTiming | undefined, counts: { checkoutIndexMs: number; copyFilesMs: number },
    key: "checkoutIndexMs" | "copyFilesMs", work: () => Promise<T>): Promise<T> {
    if (timing === undefined) return work();
    const start = timing.#readTime();
    try { return await work(); } finally { counts[key] += timing.#elapsed(start) ?? 0; }
  }

  #emit(...args: Parameters<ProjectGitPreparationObserver>): void {
    try { void this.observe(...args)?.catch(() => undefined); } catch { /* Diagnostics never gate checkout. */ }
  }
}

/** Keep each observer bound to its own operation and close the active step on every early return or error. */
export async function withGitPreparationTiming<T>(now: () => string, observe: ProjectGitPreparationObserver | undefined,
  operation: (timing?: GitPreparationTiming) => Promise<T>): Promise<T> {
  if (observe === undefined) return operation();
  const timing = new GitPreparationTiming(now, observe);
  try {
    const result = await operation(timing);
    timing.end("succeeded");
    return result;
  } catch (error) {
    timing.end("failed");
    throw error;
  }
}
