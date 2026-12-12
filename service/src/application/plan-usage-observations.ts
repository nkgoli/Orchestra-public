/**
 * ADR-496: the latest plan usage each agent's own account reported, held in memory for its card. A restart starts empty
 * and the next report fills it again. Orchestra shows these numbers; it never limits, schedules or switches work by them.
 */
import { isPlanUsageReport, mergePlanUsage, type PlanUsageObservation, type PlanUsageReport } from "../domain/index.js";

export class PlanUsageObservations {
  readonly #clock: { now(): string };
  readonly #observations = new Map<string, PlanUsageObservation>();

  constructor(clock: { now(): string }) {
    this.#clock = clock;
  }

  /**
   * Keep a report for the agent: each window it names replaces the one before. `replace` starts from this report alone,
   * for an agent that always reports every window together. A report that does not meet the contract is ignored.
   */
  record(runtimeKind: string, report: PlanUsageReport, options: { readonly replace?: boolean } = {}): void {
    if (!isPlanUsageReport(report)) return;
    this.#observations.set(runtimeKind,
      mergePlanUsage(this.#observations.get(runtimeKind), report, this.#clock.now(), options.replace === true));
  }

  /** The agent's latest windows, or undefined before any report. */
  read(runtimeKind: string): PlanUsageObservation | undefined {
    const observation = this.#observations.get(runtimeKind);
    return observation === undefined ? undefined : structuredClone(observation);
  }
}
