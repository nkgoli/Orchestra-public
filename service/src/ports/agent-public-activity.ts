/** Feeds public runtime activity without granting lifecycle authority or disclosing private provider events. */
import type { AgentEvent } from "../domain/index.js";

/** Attributes a normalized runtime event to its logical agent for projection. */
export interface AgentPublicActivityObservation {
  readonly logicalAgentId: string;
  readonly event: AgentEvent;
}

/**
 * Records provider-neutral, non-authoritative runtime observations for the
 * public activity projection. Implementations must ignore private/raw events.
 */
export interface AgentPublicActivityObserverPort {
  /** Records eligible public activity while ignoring private or raw runtime events. */
  observe(observation: AgentPublicActivityObservation): Promise<void>;
}
