/** Provider Settings projections: account state, runtime launchability and model evidence. Credentials are represented only by vault coordinates, and model evidence does not choose an agent. */
import type { ModelControls } from "@orchestra/schemas/wire";
export type ProviderAuthenticationMethod =
  "oauth" | "deviceCode" | "apiKey" | "local";

/** ADR-415: where a user-added endpoint runs, as the service projects it. */
export type CustomEndpointLocation = "thisMachine" | "localNetwork" | "remote";
/** ADR-415: the words for where an endpoint runs. */
export const CUSTOM_ENDPOINT_LOCATION_LABELS: Readonly<Record<CustomEndpointLocation, string>> = {
  thisMachine: "This machine",
  localNetwork: "Local network",
  remote: "Remote",
};

/** UI-157: owner-retired entries stay out of provider management and new selections. */
export function isVisibleProviderRuntime(runtimeKind: string): boolean {
  return ![
    "gemini-cli",
    "qwen-code-cli",
    "grok-build-cli",
    "nvidia-kimi-api",
  ].includes(runtimeKind);
}

export const PROVIDER_VERIFICATION_MESSAGES = {
  PROVIDER_VERIFIED: "API key test passed.",
  PROVIDER_API_KEY_INVALID:
    "The saved key has an invalid format. Paste the complete key exactly as supplied by the provider.",
  PROVIDER_AUTHENTICATION_REJECTED:
    "The provider rejected authentication. Check the key and its access permissions.",
  PROVIDER_RATE_LIMITED:
    "The provider rate-limited the test. Wait, then test again with the saved key.",
  PROVIDER_REQUEST_TIMEOUT:
    "The provider did not finish the test in time. You can test again with the saved key.",
  PROVIDER_UNREACHABLE:
    "The provider could not be reached. Check your connection and test again.",
  PROVIDER_REQUEST_REJECTED:
    "The provider rejected the test request. This does not establish that the key is invalid.",
  PROVIDER_RESPONSE_INVALID:
    "The provider returned an unexpected response to the test.",
  NATIVE_CREDENTIAL_BROKER_TIMEOUT:
    "The local credential broker timed out while waiting for the test result.",
  NATIVE_CREDENTIAL_ADAPTER_TIMEOUT:
    "The local provider adapter reached its test time limit.",
  PROVIDER_VERIFICATION_UNAVAILABLE:
    "The test could not complete because the provider runtime was unavailable. You can retry with the saved key.",
} as const;
export type ProviderVerificationCode =
  keyof typeof PROVIDER_VERIFICATION_MESSAGES;
export type ProviderProfileState =
  | "notInstalled"
  | "signedOut"
  | "starting"
  | "awaitingHuman"
  | "verifying"
  | "ready"
  | "expired"
  | "cancelled"
  | "rejected"
  | "revoked"
  | "vaultUnavailable"
  | "runtimeUnsupported"
  | "verificationFailed";
export type ProviderProfileAction =
  | "signIn"
  | "resume"
  | "verify"
  | "reauthenticate"
  | "rotate"
  | "disconnect"
  | "remove"
  | "cancel";

/** Advertise the runtime authentication driver and which lifecycle operations have been qualified. */
export interface ProviderAuthDriver {
  readonly driverId: string;
  readonly providerKind: string;
  readonly runtimeKind: string;
  readonly displayName: string;
  readonly authenticationMethods: readonly ProviderAuthenticationMethod[];
  readonly nativeDriverId: string;
  readonly loginQualified: boolean;
  readonly disconnectQualified: boolean;
}

/** An active authentication flow with explicit state and expiry, separate from the durable profile. */
export interface ProviderAuthSession {
  readonly id: string;
  readonly state: "starting" | "awaitingHuman" | "verifying";
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** A saved provider identity with verification state, allowed actions and optional custom endpoint discovery. */
export interface ProviderProfile {
  readonly customEndpoint?: {
    readonly baseUrl: string;
    readonly observedAt: string;
    /** ADR-411: `api` for an account added from Add provider account; absent or `local` for a server added under Local. */
    readonly kind?: "local" | "api";
    /** ADR-411: models the API lists that are not shown. */
    readonly omittedModels?: number;
    /** ADR-415: where the endpoint runs, projected by the service from its base URL. */
    readonly location?: CustomEndpointLocation;
    readonly models: readonly {
      readonly id: string;
      readonly upstreamId: string;
      readonly label: string;
    readonly controls?: ModelControls;
      readonly contextWindowTokens?: number;
      readonly tools?: boolean;
      readonly vision?: boolean;
      readonly reasoning?: boolean;
    }[];
  };
  readonly id: string;
  readonly providerKind: string;
  readonly runtimeKind: string;
  readonly label: string;
  readonly accountHint?: string;
  readonly authenticationMethod: ProviderAuthenticationMethod;
  readonly driverId: string;
  readonly state: ProviderProfileState;
  readonly reason: string;
  readonly verificationCode?: ProviderVerificationCode;
  readonly runtimeVersion?: string;
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly credentialPosture:
    "notApplicable" | "current" | "rotationDue" | "expired" | "unknown";
  readonly lastVerifiedAt?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activeSession?: ProviderAuthSession;
  readonly referenceCount: number;
  readonly availableActions: readonly ProviderProfileAction[];
}

/** Versioned account aggregate plus service observations used by Settings and model selection. */
export interface ProviderAccountProjection {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly version: number;
  readonly profiles: readonly ProviderProfile[];
  readonly drivers: readonly ProviderAuthDriver[];
  readonly launchability: readonly ProviderLaunchability[];
  readonly runtimes?: readonly ProviderRuntime[];
}

/** Human-selected enabled models and default choice for one runtime. */
export interface ProviderModelPreferences {
  readonly runtimeKind: string;
  readonly enabledModelIds: readonly string[];
  readonly defaultModelId: string;
  readonly imageModelId?: string;
  readonly imageProviderProfileId?: string;
}

/** Observed runtime readiness and model catalog, retaining saved choices even when discovery is unavailable. */
export interface ProviderRuntime {
  readonly discoveryState?: "notChecked" | "checking" | "checked";
  readonly runtimeKind: string;
  readonly displayName: string;
  readonly category: "api" | "acp" | "local";
  readonly state: ProviderLaunchability["state"];
  readonly reason: ProviderLaunchability["reason"];
  readonly observedAt: string;
  readonly runtimeVersion?: string;
  readonly statusDetail?: string;
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly controls?: ModelControls;
    readonly providerProfileId?: string;
    readonly statusDetail?: string;
    readonly hosting?: "local" | "cloud";
    readonly available?: boolean;
    readonly enabled: boolean;
    readonly isDefault: boolean;
    readonly benchmark?: ProviderModelBenchmark;
    readonly metrics?: ProviderModelMetrics;
  }[];
  readonly modelCatalog?: {
    readonly state: "current" | "failed";
    readonly observedAt?: string;
    readonly reasonCode?:
      "MODEL_DISCOVERY_UNAVAILABLE" | "MODEL_DISCOVERY_FAILED";
  };
  readonly preferences?: ProviderModelPreferences;
  /** ADR-419: Codex and Claude Code sign in and out through their own ACP connectors; the service names the action. */
  readonly signIn?: AgentSignIn;
  /** ADR-496: Claude Code's separate Anthropic API sign-in, for profiles billed to the API. */
  readonly apiAccount?: AgentApiAccount;
  /** ADR-496: the agent's plan usage windows as its own account last reported them. */
  readonly planUsage?: PlanUsage;
}

/** ADR-496: where the separate API account stands, as Claude Code last answered, and its one action now. */
export interface AgentApiAccount {
  readonly state: "signedIn" | "signedOut" | "unknown";
  readonly signIn: AgentSignIn;
}

/** ADR-496: the windows a subscription plan reports. */
export const PLAN_USAGE_WINDOW_KINDS = ["fiveHour", "weekly", "weeklyOpus", "weeklySonnet", "extraUsage", "other"] as const;
export type PlanUsageWindowKind = typeof PLAN_USAGE_WINDOW_KINDS[number];

export interface PlanUsageWindow {
  readonly kind: PlanUsageWindowKind;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
  readonly state?: "allowed" | "warning" | "limited";
  readonly minutes?: number;
}

/** ADR-496: the latest windows the agent reported, and whether paid extra usage is in use. */
export interface PlanUsage {
  readonly observedAt: string;
  readonly windows: readonly PlanUsageWindow[];
  readonly extraUsageInUse?: boolean;
}

/** ADR-496: each window's name on the card. */
export function planUsageWindowLabel(window: PlanUsageWindow): string {
  switch (window.kind) {
    case "fiveHour": return "5-hour window";
    case "weekly": return "Weekly";
    case "weeklyOpus": return "Weekly, Opus";
    case "weeklySonnet": return "Weekly, Sonnet";
    case "extraUsage": return "Extra usage";
    case "other": {
      const minutes = window.minutes;
      if (minutes === undefined) return "Usage window";
      if (minutes % 1_440 === 0) return `${minutes / 1_440}-day window`;
      if (minutes % 60 === 0) return `${minutes / 60}-hour window`;
      return `${minutes}-minute window`;
    }
  }
}

/** ADR-419: why an agent's sign-in or sign-out did not finish. No address, code or connector output is carried. */
export const AGENT_SIGN_IN_FAILURE_CODES = [
  "AGENT_NOT_INSTALLED",
  "AGENT_SIGN_IN_UNAVAILABLE",
  "AGENT_SIGN_IN_FAILED",
  "AGENT_SIGN_IN_CANCELLED",
  "AGENT_SIGN_IN_EXPIRED",
  "AGENT_SIGN_OUT_UNAVAILABLE",
  "AGENT_SIGN_OUT_FAILED",
  "AGENT_CONNECTOR_FAILED",
  "AGENT_CONNECTOR_TIMEOUT",
] as const;
export type AgentSignInFailureCode = typeof AGENT_SIGN_IN_FAILURE_CODES[number];

/** ADR-419: where an agent's sign-in stands and the one action its card offers now. */
export interface AgentSignIn {
  readonly state: "idle" | "inProgress" | "failed";
  readonly operation?: "signIn" | "signOut";
  readonly reasonCode?: AgentSignInFailureCode;
  readonly actions: readonly ("signIn" | "cancel" | "signOut")[];
}

/** ADR-419: what the card says about a failed sign-in or sign-out, by its code. */
export const AGENT_SIGN_IN_FAILURE_MESSAGES: Readonly<Record<AgentSignInFailureCode, string>> = {
  AGENT_NOT_INSTALLED: "The program isn't installed on this computer. Install it, then refresh.",
  AGENT_SIGN_IN_UNAVAILABLE: "This version can't sign in from Orchestra. Sign in with the program itself, then refresh.",
  AGENT_SIGN_IN_FAILED: "Sign-in didn't finish. Try again.",
  AGENT_SIGN_IN_CANCELLED: "Sign-in was cancelled.",
  AGENT_SIGN_IN_EXPIRED: "Sign-in timed out after 15 minutes. Try again.",
  AGENT_SIGN_OUT_UNAVAILABLE: "This version can't sign out from Orchestra. Sign out with the program itself, then refresh.",
  AGENT_SIGN_OUT_FAILED: "Sign-out didn't finish. Try again.",
  AGENT_CONNECTOR_FAILED: "The agent's connector didn't start. Repair agent tools in Settings, then try again.",
  AGENT_CONNECTOR_TIMEOUT: "The agent's connector didn't answer in time. Try again.",
};

/** Projected reference evidence only; never selection or qualification authority. */
export interface ProviderModelBenchmark {
  readonly variant: "verified" | "pro";
  readonly scorePercent: number;
  readonly sourceLabel: string;
  readonly sourceUrl: string;
  readonly methodology: string;
  readonly checkedAt: string;
}

/** Attributed comparison metrics with explicit nulls for unavailable evidence. */
export interface ProviderModelMetrics {
  readonly reasoningIndex: number | null;
  readonly codingIndex: number | null;
  readonly agentIndex: number | null;
  readonly gpqaPercent: number | null;
  readonly contextTokens: number | null;
  readonly outputCharactersPerSecond: number | null;
  readonly apiInputUsdPerMillion: number | null;
  readonly apiOutputUsdPerMillion: number | null;
  readonly sourceUrl: string;
  readonly sourceLabel: string;
  readonly checkedAt: string;
}

/** Service-observed reasons a runtime can or cannot launch, including which saved profiles are ready. */
export interface ProviderLaunchability {
  readonly driverId: string;
  readonly providerKind: string;
  readonly runtimeKind: string;
  readonly displayName: string;
  readonly state:
    | "ready"
    | "actionRequired"
    | "notInstalled"
    | "temporarilyUnavailable"
    | "qualificationRequired";
  readonly reason:
    | "readyForAgents"
    | "providerSignInRequired"
    | "apiKeyRequired"
    | "profileVerificationRequired"
    | "runtimeNotInstalled"
    | "runtimeUnavailable"
    | "runtimeQualificationRequired"
    | "authenticationExpired"
    | "providerRateLimited"
    | "providerUnavailable";
  readonly observedAt: string;
  readonly runtimeVersion?: string;
  readonly profileRequired: boolean;
  readonly readyProfileIds: readonly string[];
}
