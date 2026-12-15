/** Defines projection-safe runtime readiness and model-discovery observations. Availability, authentication and model qualification are separate from Task execution authority. */
import type { ModelControls } from "@orchestra/schemas/wire";
import type { PlanUsageObservation } from "../domain/index.js";
/** Names the runtime routes whose readiness can be observed by the service. */
export type CodingAgentReadinessKind =
  | "codex-cli"
  | "claude-code-cli"
  | "github-copilot-cli"
  | "gemini-cli"
  | "qwen-code-cli"
  | "muse-code-cli"
  | "grok-build-cli"
  | "openrouter-api" | "custom-api"
  | "nvidia-kimi-api"
  | "ollama-local";

/** Describes a discovered model and its qualification standing for selection. */
export interface CodingAgentReadinessModel {
  readonly id: string;
  readonly label: string;
  readonly controls?: ModelControls;
  readonly availability: "admitted" | "qualificationRequired";
  readonly quality?: "certified" | "experimental";
  readonly contextWindowTokens?: number;
  readonly statusDetail?: string;
  /** Hosting reported by discovery; absent when the provider metadata is unavailable. */
  readonly hosting?: "local" | "cloud";
}

/** Provider-advertised identifiers are observation data, never execution grants. */
export type CodingAgentModelDiscoveryKind = "openrouter-api" | "codex-cli" | "claude-code-cli" | "github-copilot-cli" | "muse-code-cli";

/** Carries provider-advertised model identifiers without claiming execution admission. */
export interface CodingAgentAdvertisedModel {
  readonly id: string;
  readonly label: string;
  readonly controls?: ModelControls;
  readonly description?: string;
}

/** Combines route readiness, installation/authentication reasons and optional model inventory for client presentation. */
export interface CodingAgentReadinessObservation {
  /** Lazy discovery is separate from a checked runtime's admission result. */
  readonly discoveryState?: "notChecked" | "checking" | "checked";
  readonly runtimeKind: CodingAgentReadinessKind;
  /** ACP execution route; legacy omission in saved teams migrates separately. */
  readonly executionBackendId?: string;
  readonly connectionMode?:
    | "managedGateway"
    | "managedRuntime";
  readonly displayName: string;
  readonly state:
    | "available"
    | "notInstalled"
    | "loginRequired"
    | "unavailable";
  readonly reason:
    | "authenticated"
    | "notInstalled"
    | "loginRequired"
    | "statusUnreadable"
    | "acpUnsupported"
    | "backendNotConfigured"
    | "backendUnavailable"
    | "modelQualificationRequired";
  readonly version?: string;
  readonly statusDetail?: string;
  /** Effective model observed from the subscription agent's local configuration. */
  readonly configuredModel?: string;
  /** Service-discovered local inventory. Only admitted entries are selectable. */
  readonly models?: readonly CodingAgentReadinessModel[];
  /** ADR-496: the plan usage windows the agent's own account reported when its sign-in was read. */
  readonly planUsage?: PlanUsageObservation;
}

/** Exposes cached observations and explicit refresh operations without dispatching model work. */
export interface CodingAgentReadinessPort {
  /** Returns currently held readiness observations without waiting for provider probes. */
  snapshot(): readonly CodingAgentReadinessObservation[];
  /** Refreshes readiness through the configured adapters and returns normalized observations. */
  refresh(): Promise<readonly CodingAgentReadinessObservation[]>;
  /** Desktop reconnect rechecks installed providers already in use, without loading idle catalogs. */
  recheckInstalled?(): Promise<void>;
  /** Explicitly recheck one selected route after failure, without probing other providers or model catalogs. */
  refreshKind?(runtimeKind: CodingAgentReadinessKind): Promise<readonly CodingAgentReadinessObservation[]>;
  /** Join startup/recover one selected route without refreshing provider/model catalogs. */
  ensureReady?(runtimeKind: CodingAgentReadinessKind): Promise<void>;
  /** Local startup state, distinct from an authentication rejection. */
  starting?(runtimeKind: CodingAgentReadinessKind): boolean;
  /** A selected Ollama route is passively waiting for its user-run server, without holding foreground admission. */
  waitingForServer?(runtimeKind: CodingAgentReadinessKind): boolean;
  /** True only while an actually requested provider admission or explicit refresh is active. */
  discovering?(): boolean;
  /** A bounded capability handshake only; no prompt, Task, or model selection. */
  refreshModels?(runtimeKind: CodingAgentModelDiscoveryKind): Promise<readonly CodingAgentAdvertisedModel[]>;
  /**
   * Optional push surface for a supervised runtime whose availability changes after
   * the local HTTP service is already ready. The callback carries projection-safe
   * observations only; it grants no execution or recovery authority.
   */
  subscribe?(
    listener: (
      observations: readonly CodingAgentReadinessObservation[],
      /** Present once when an admitted local CLI replaces a previous installation. */
      changedInstallation?: CodingAgentModelDiscoveryKind,
    ) => void | Promise<void>,
  ): () => void;
}
