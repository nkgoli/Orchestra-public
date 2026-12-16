/** Observe runtime availability transitions for already-pending Manager attention; readiness alone does not authorize new work. */
import type { ProjectAgentBinding } from "../domain/index.js";
import { AGENT_SIGN_IN_RUNTIME_KINDS, type AgentSignInAccount, type AgentSignInRuntimeKind, type CodingAgentReadinessObservation } from "../ports/index.js";

export type ReadyRuntimeRoute = Pick<CodingAgentReadinessObservation, "runtimeKind" | "executionBackendId">;

// Omitted backend IDs on older teams and observations refer to the local ACP route.
function routeKey({ runtimeKind, executionBackendId = "acp-runtime" }: ReadyRuntimeRoute): string {
  return JSON.stringify([runtimeKind, executionBackendId]);
}

/** Match confirmed sign-ins to their local account and track ordinary availability changes separately (PM-124). */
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

  /** Remote machines, named profiles and cloud billing use their own accounts. */
  static supportsSignIn(agent: ProjectAgentBinding | undefined): boolean {
    const billing = agent?.billing?.kind ?? "subscription";
    return agent !== undefined && AGENT_SIGN_IN_RUNTIME_KINDS.some(kind => kind === agent.runtimeKind) &&
      (agent.executionBackendId ?? "acp-runtime") === "acp-runtime" && agent.providerProfileId === undefined &&
      (billing === "subscription" || billing === "anthropicApi" && agent.runtimeKind === "claude-code-cli");
  }

  /** A connector sign-in can release holds only for the same provider and billing account. */
  static matchesSignIn(agent: ProjectAgentBinding, runtimeKind: AgentSignInRuntimeKind, account?: AgentSignInAccount): boolean {
    return agent.runtimeKind === runtimeKind && ManagerRuntimeReadinessTransitions.supportsSignIn(agent) &&
      (agent.billing?.kind ?? "subscription") === (account ?? "subscription");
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
