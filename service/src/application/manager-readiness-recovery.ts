/** Observe runtime availability transitions for already-pending Manager attention; readiness alone does not authorize new work. */
import type { ProjectAgentBinding } from "../domain/index.js";
import type { CodingAgentReadinessObservation } from "../ports/index.js";

export type ReadyRuntimeRoute = Pick<CodingAgentReadinessObservation, "runtimeKind" | "executionBackendId">;

// Omitted backend IDs on older teams and observations refer to the local ACP route.
function routeKey({ runtimeKind, executionBackendId = "acp-runtime" }: ReadyRuntimeRoute): string {
  return JSON.stringify([runtimeKind, executionBackendId]);
}

/** Only a known unavailable-to-available transition can wake already-addressed work (PM-124). */
export class ManagerRuntimeReadinessTransitions {
  readonly #available = new Map<string, boolean>();

  constructor(initial: readonly CodingAgentReadinessObservation[]) {
    this.observe(initial);
  }

  /** Match the selected route even when another machine offers the same provider. */
  static matches(routes: readonly ReadyRuntimeRoute[], agent: ProjectAgentBinding): boolean {
    return routes.some(route => route.runtimeKind === agent.runtimeKind &&
      (route.executionBackendId ?? "acp-runtime") === (agent.executionBackendId ?? "acp-runtime"));
  }

  observe(observations: readonly CodingAgentReadinessObservation[]): readonly ReadyRuntimeRoute[] {
    const becameReady: ReadyRuntimeRoute[] = [];
    for (const observation of observations) {
      const { runtimeKind, executionBackendId = "acp-runtime" } = observation;
      const key = routeKey(observation);
      const available = observation.state === "available";
      if (available && this.#available.get(key) === false) becameReady.push({ runtimeKind, executionBackendId });
      this.#available.set(key, available);
    }
    return becameReady;
  }
}
