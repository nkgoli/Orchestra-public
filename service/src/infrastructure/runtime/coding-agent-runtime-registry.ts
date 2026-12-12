/**
 * Admission for Orchestra's closed set of reviewed installed coding agents.
 *
 * Each route is bound to an exact observed binary, version, and Orchestra-owned
 * invocation profile. Arbitrary executables cannot enter this registry.
 */

import {
  externalRuntimeTargetPreimage,
  type ExternalRuntimeTarget,
} from "../../domain/index.js";
import {
  createClaudeCodeProfile,
  createCodexProfile,
  createGitHubCopilotProfile,
  createMuseCodeProfile,
  type CodingAgentProfile,
} from "./coding-agent-profile.js";

export type CodingAgentRuntimeKind = CodingAgentProfile["runtimeKind"];
export type CodingAgentAuthenticationState =
  | "authenticated"
  | "loginRequired"
  | "unavailable";

export interface ObservedCodingAgentRuntime {
  readonly runtimeKind: CodingAgentRuntimeKind;
  readonly program: string;
  readonly programArguments?: readonly string[];
  readonly installedMuse?: CodingAgentProfile["installedMuse"];
  readonly version: string;
  readonly configurationDigest: string;
  readonly authenticationState: CodingAgentAuthenticationState;
  readonly authenticationReason:
    | "authenticated"
    | "loginRequired"
    | "statusUnreadable"
    | "acpUnsupported";
  readonly configuredModel?: string;
  /** ADR-496: the plan usage windows the agent's own account reported when its sign-in was read. */
  readonly planUsage?: import("../../domain/index.js").PlanUsageObservation;
}

export type RuntimeAdmissionRefusal = {
  readonly admitted: false;
  readonly reason: "loginRequired" | "authenticationStatusUnavailable";
};

export type CodingAgentRuntimeAdmission =
  | {
      readonly runtimeKind: CodingAgentRuntimeKind;
      readonly target: ExternalRuntimeTarget;
      readonly targetKey: string;
      readonly admitted: true;
      readonly profile: CodingAgentProfile;
    }
  | {
      readonly runtimeKind: CodingAgentRuntimeKind;
      readonly target: ExternalRuntimeTarget;
      readonly targetKey: string;
      readonly admitted: false;
      readonly refusal: RuntimeAdmissionRefusal;
    };

/** Select the reviewed agent profile for the observation; API and local-model routes use their own admission catalogs. */
function profileFor(observed: ObservedCodingAgentRuntime): CodingAgentProfile {
  const options = {
    program: observed.program,
    ...(observed.programArguments === undefined
      ? {}
      : { programArguments: observed.programArguments }),
    ...(observed.installedMuse === undefined ? {} : { installedMuse: observed.installedMuse }),
    packageOrBinaryVersion: observed.version,
    configurationDigest: observed.configurationDigest,
    ...(observed.configuredModel === undefined
      ? {}
      : { configuredModel: observed.configuredModel }),
  };
  switch (observed.runtimeKind) {
    case "codex-cli":
      return createCodexProfile(options);
    case "claude-code-cli":
      return createClaudeCodeProfile(options);
    case "github-copilot-cli":
      return createGitHubCopilotProfile(options);
    case "muse-code-cli":
      return createMuseCodeProfile(options);
    case "custom-api":
    case "openrouter-api":
    case "nvidia-kimi-api":
      throw new Error("API providers are admitted by their dedicated registry");
    case "ollama-local":
      throw new Error("Local models are admitted by their dedicated catalog");
  }
}

/** Build the observed runtime identity and refuse execution when its authentication is not confirmed. */
export function admitCodingAgentRuntime(
  observed: ObservedCodingAgentRuntime,
): CodingAgentRuntimeAdmission {
  const profile = profileFor(observed);
  const target = profile.target;
  const targetKey = externalRuntimeTargetPreimage(target);
  const base = { runtimeKind: profile.runtimeKind, target, targetKey } as const;
  if (observed.authenticationState !== "authenticated") {
    return {
      ...base,
      admitted: false,
      refusal: {
        admitted: false,
        reason:
          observed.authenticationState === "loginRequired"
            ? "loginRequired"
            : "authenticationStatusUnavailable",
      },
    };
  }
  return { ...base, admitted: true, profile };
}

/** Evaluate each discovery observation independently without ranking or substituting providers. */
export function admitCodingAgentRuntimes(
  observed: readonly ObservedCodingAgentRuntime[],
): readonly CodingAgentRuntimeAdmission[] {
  return observed.map(admitCodingAgentRuntime);
}

/** Partition admissions into executable profiles and explicit refusals while preserving discovery order. */
export function eligibleRuntimes(
  admissions: readonly CodingAgentRuntimeAdmission[],
): {
  readonly eligible: readonly Extract<
    CodingAgentRuntimeAdmission,
    { readonly admitted: true }
  >[];
  readonly refused: readonly Extract<
    CodingAgentRuntimeAdmission,
    { readonly admitted: false }
  >[];
} {
  const eligible: Extract<
    CodingAgentRuntimeAdmission,
    { readonly admitted: true }
  >[] = [];
  const refused: Extract<
    CodingAgentRuntimeAdmission,
    { readonly admitted: false }
  >[] = [];
  for (const admission of admissions) {
    if (admission.admitted) eligible.push(admission);
    else refused.push(admission);
  }
  return { eligible, refused };
}
