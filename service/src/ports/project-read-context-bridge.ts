/** PM-124/125: consultation evidence access without executable Task authority. */
import type { ProjectAgentBinding } from "../domain/index.js";
import type { AgentBridgeProvisionedSession } from "./agent-bridge.js";

/** Binds consultation reads to the exact project revision, agent, round and signed context identity. */
export interface ProjectReadContextBinding {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly agentId: string;
  readonly runtimeKind: ProjectAgentBinding["runtimeKind"];
  readonly configuredModel?: string;
  readonly consultationId: string;
  readonly contextReceiptId: string;
  readonly round: number;
  readonly contextHash: string;
}

/** Grants and revokes consultation evidence access without creating executable Task authority. */
export interface ProjectReadContextBridgePort {
  /** Provisions an attempt-facing bridge session under the supplied consultation binding. */
  provision(binding: ProjectReadContextBinding): AgentBridgeProvisionedSession;
  /** Revokes the exact provisioned subject when its consultation authority ends. */
  revoke(subjectId: string): void;
}
