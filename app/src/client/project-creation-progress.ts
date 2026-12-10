/** Observe an already-issued project creation command with serial bounded reads; cancelling the observer never cancels or retries the creation itself. */
import type { ProjectCreationProgress } from "../core/project-creation-progress.js";

/** One bounded read at a time. Stopping observation never cancels/retries creation. */
export function watchProjectCreationProgress(
  read: (signal: AbortSignal) => Promise<ProjectCreationProgress | null>,
  observe: (progress: ProjectCreationProgress | null) => void,
  signal?: AbortSignal,
): () => void {
  let stopped = false;
  let next: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  /** Release the next poll, in-flight deadline and abort listener when observation ends. */
  const stop = (): void => {
    stopped = true;
    clearTimeout(next);
    clearTimeout(deadline);
    pending?.abort();
    signal?.removeEventListener("abort", stop);
  };
  /** Bound one observation to five seconds and schedule the next only after it settles, stopping on terminal progress. */
  const poll = async (): Promise<void> => {
    pending = new AbortController();
    deadline = setTimeout(() => pending?.abort(), 5_000);
    let progress: ProjectCreationProgress | null = null;
    try { progress = await read(pending.signal); } catch { /* Observation loss is shown without changing the command result. */ }
    clearTimeout(deadline);
    if (stopped) return;
    observe(progress);
    if (progress?.stage === "complete" || progress?.stage === "failed") return;
    next = setTimeout(() => { void poll(); }, 750);
  };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  else next = setTimeout(() => { void poll(); }, 0);
  return stop;
}
