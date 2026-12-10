/** Observe runtime availability transitions for already-pending Manager attention; readiness alone does not authorize new work. */
import type {
  CodingAgentReadinessKind,
  CodingAgentReadinessObservation,
} from "../ports/index.js";

/**
 * Detects explicit subscription-agent readiness edges for Project Lead recovery.
 *
 * Pending attention remains durable in ManagerAttentionService. This in-process
 * detector supplies only the mechanical unavailable -> available edge that may
 * wake that already-addressed attention. It does not infer work, retry a model
 * turn on a timer, or manufacture a Project Lead decision (PM-124, ADR-078).
 */
export class ManagerRuntimeReadinessTransitions {
  readonly #available = new Map<CodingAgentReadinessKind, boolean>();

  /** Seed the baseline so an initially ready runtime does not produce a recovery event. */
  constructor(initial: readonly CodingAgentReadinessObservation[]) {
    this.#record(initial);
  }

  /** Return only known unavailable-to-available transitions, then retain the latest observations. */
  observe(
    observations: readonly CodingAgentReadinessObservation[],
  ): readonly CodingAgentReadinessKind[] {
    const becameReady: CodingAgentReadinessKind[] = [];
    for (const observation of observations) {
      const available = observation.state === "available";
      if (
        available &&
        this.#available.get(observation.runtimeKind) === false
      ) {
        becameReady.push(observation.runtimeKind);
      }
      this.#available.set(observation.runtimeKind, available);
    }
    return becameReady;
  }

  /** Capture initial availability by runtime kind without emitting an edge. */
  #record(observations: readonly CodingAgentReadinessObservation[]): void {
    for (const observation of observations) {
      this.#available.set(
        observation.runtimeKind,
        observation.state === "available",
      );
    }
  }
}
