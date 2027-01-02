/** Defines attempt-bound Task packets and typed consultant updates. Bridge credentials, current authority and committed update observations remain separate contracts. */
import type {
  ManagedWorkTaskContext,
} from "./managed-work.js";
import type { CodingAgentResolvedTaskContext } from "./coding-agent-runtime.js";
import type { ProjectRuntimeKind, ReviewTaskReport } from "../domain/index.js";

/** Enumerates the supported update categories carried by the typed bridge. */
export type AgentTaskUpdateKind =
  | "progress"
  | "blocked"
  | "question"
  | "proposal"
  | "submission";

/** Binds the canonical Task and resolved execution context to one agent, attempt and executor. */
export interface AgentBridgeTaskPacket {
  /** Internal comparison only. Recruited profiles never replace the owner's binding. */
  readonly helperBindingDigest?: string;
  readonly task: ManagedWorkTaskContext;
  readonly resolved: CodingAgentResolvedTaskContext;
  readonly agentId: string;
  readonly attemptId: string;
  readonly executorId: string;
  /** Exact runtime identity bound to this attempt; omitted when the agent's own default is opaque. */
  readonly runtimeKind?: ProjectRuntimeKind;
  readonly configuredModel?: string;
}

/** Contains private bridge subject and bearer custody for the provisioned runtime. */
export interface AgentBridgeProvisionedSession {
  readonly subjectId: string;
  readonly bearerToken: string;
}

/** Captures attempt, assignment and lease generations required for retained-context continuity. */
export interface AgentBridgeRuntimeContinuity {
  readonly attemptVersion: number;
  readonly assignmentGeneration: number;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly fence: number;
}

/** Supplies the service-selected workspace and optional qualified continuity fence. */
export interface AgentBridgeProvisioningContext {
  /** Nudge an already running Task to read its board. Never carry peer content into steering. */
  readonly notifyFeatureBoard?: (noticeId: string) => Promise<boolean>;
  /** Resolve only the writable Task Output under the current lease for local video and 3D creation. */
  readonly creationOutput?: () => Promise<string | null>;
  /** Server-only lease check. Never accept a checkout or scratch path from a tool caller. */
  readonly helperWorkspace?: () => Promise<{ readonly root: string; readonly scratch: string }>;
  readonly workspaceRoot: string;
  /** Server-owned retained provider conversation coordinate; a child header never selects it. */
  readonly runtimeBinding?: import("../domain/index.js").AgentTaskBinding;
  /** Present only when this runtime is qualified for ADR-115 continuity. */
  readonly continuity?: AgentBridgeRuntimeContinuity;
}

/** Owns bridge provisioning, same-attempt refresh and revocation under current Task authority. */
export interface AgentBridgeProvisioningPort {
  /** Read current Task authority before preparing a retained writable workspace. */
  validateTaskAuthority?(input: AgentBridgeTaskPacket): Promise<void>;
  /** Creates a bridge session for the exact packet and optional retained workspace context. */
  provision(
    input: AgentBridgeTaskPacket,
    context?: AgentBridgeProvisioningContext,
  ): Promise<AgentBridgeProvisionedSession>;
  /**
   * Refresh the same live attempt from a canonical Jira packet before a queued
   * provider delta. Implementations must not mint a new capability or change
   * agent/attempt/executor authority.
   */
  refresh?(input: AgentBridgeTaskPacket): Promise<void>;
  /** Reconciles submitted evidence for the addressed attempt and returns any committed update. */
  reconcileSubmission?(attemptId: string): Promise<AgentTaskUpdateObservation | null>;
  /** Reads the latest committed update known for the exact attempt. */
  latestUpdate(attemptId: string): AgentTaskUpdateObservation | null;
  /** Revokes the addressed attempt's bridge access at the end of its authority lifetime. */
  revoke(attemptId: string): Promise<void>;
}

/** Carries an idempotent authored update with explicit evidence and optional typed work or review reports. */
export interface AgentTaskUpdate {
  readonly workReport?: import("../domain/index.js").TaskWorkReport;
  readonly selfCheckReport?: import("../domain/index.js").TaskSelfCheckReport;
  readonly kind: AgentTaskUpdateKind;
  readonly summary: string;
  readonly idempotencyKey: string;
  readonly artifactRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly risks?: readonly string[];
  readonly reviewReport?: ReviewTaskReport;
  /** Question-only routing hint for the Project Lead; never peer delivery authority. */
  readonly suggestedRespondent?: string;
}

/**
 * Server-derived coordinate for the latest committed update. A Feature-scoped
 * runtime may bind itself to a consultant-authored child Task before asking a
 * question, so the original dispatch Work Item is not always the update target.
 */
export interface AgentTaskUpdateObservation extends AgentTaskUpdate {
  readonly task: ManagedWorkTaskContext;
}
