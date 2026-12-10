/** UI-facing readiness observations supplied by the service. Runtime availability, model qualification and selected execution routing remain separate facts. */
import type { ModelControls } from "@orchestra/schemas/wire";
/** A discovered model with explicit admission status and optional hosting, context and quality metadata. */
export interface AutonomousCodingAgentModel {
  readonly id: string;
  readonly label: string;
  readonly controls?: ModelControls;
  readonly availability: "admitted" | "qualificationRequired";
  readonly quality?: "certified" | "experimental";
  readonly contextWindowTokens?: number;
  readonly statusDetail?: string;
  readonly hosting?: "local" | "cloud";
}

/** Availability of one configured runtime and its model catalog, including a bounded reason for an unavailable route. */
export interface AutonomousCodingAgentReadiness {
  readonly runtimeKind:
    | "codex-cli"
    | "claude-code-cli"
    | "github-copilot-cli"
    | "gemini-cli"
    | "qwen-code-cli"
    | "muse-code-cli"
    | "grok-build-cli"
    | "openrouter-api"
    | "custom-api"
    | "nvidia-kimi-api"
    | "ollama-local";
  /** ACP execution route; legacy omission in a saved team migrates separately. */
  readonly executionBackendId?: string;
  readonly connectionMode?: "managedGateway" | "managedRuntime";
  readonly displayName: string;
  readonly state:
    "available" | "notInstalled" | "loginRequired" | "unavailable";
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
  /** Provider-scoped discovery progress, independent of the last observed admission state. */
  readonly discoveryState?: "notChecked" | "checking" | "checked";
  /** Legacy services report only that discovery is in progress for the whole installation. */
  readonly startupPending?: boolean;
  /** Effective model observed by the authenticated local service. */
  readonly configuredModel?: string;
  readonly models?: readonly AutonomousCodingAgentModel[];
}

/** Observe or refresh service-owned readiness, optionally subscribing to subsequent changes. */
export interface AutonomousCodingAgentReadinessPort {
  subscribe?(
    listener: (observations: readonly AutonomousCodingAgentReadiness[]) => void,
  ): () => void;
  observe(): Promise<readonly AutonomousCodingAgentReadiness[]>;
  refresh(): Promise<readonly AutonomousCodingAgentReadiness[]>;
}
