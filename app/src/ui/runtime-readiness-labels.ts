/** Describe a runtime's service-observed readiness in one vocabulary, so Settings → Agents and Team setup use the same words (UI-152/162). */
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { CodingAgentRuntimeKind, WorkspaceAgentBinding } from "../core/project-registry.js";

/** Saved bindings remain identifiable before the provider supplies its display name. */
export const PROVIDER_NAMES: Record<CodingAgentRuntimeKind, string> = {
  "codex-cli": "Codex", "claude-code-cli": "Claude Code", "github-copilot-cli": "GitHub Copilot",
  "muse-code-cli": "Muse Code", "gemini-cli": "Gemini CLI", "qwen-code-cli": "Qwen Code",
  "grok-build-cli": "Grok Build", "openrouter-api": "OpenRouter", "custom-api": "Custom API",
  "nvidia-kimi-api": "NVIDIA Kimi", "ollama-local": "Ollama",
};

/** The service's observation for the agent's exact runtime and execution route; undefined when none was observed. */
export function agentRuntimeReadiness(
  agent: WorkspaceAgentBinding,
  observations: readonly AutonomousCodingAgentReadiness[],
): AutonomousCodingAgentReadiness | undefined {
  if (agent.runtimeKind === undefined) return undefined;
  const backend = agent.executionBackendId ?? "acp-runtime";
  return observations.find((observation) =>
    observation.runtimeKind === agent.runtimeKind && (observation.executionBackendId ?? "acp-runtime") === backend);
}

/** Use the provider's own discovery progress whenever the service supplies it. */
export function runtimeDiscoveryState(observation: AutonomousCodingAgentReadiness): AutonomousCodingAgentReadiness["discoveryState"] {
  return observation.discoveryState ?? (observation.startupPending ? "checking" : undefined);
}

/** An unchecked runtime has no confirmed availability. */
export function runtimeCannotRun(observation: AutonomousCodingAgentReadiness): boolean {
  const discovery = runtimeDiscoveryState(observation);
  return discovery === "checking" || discovery === "notChecked" || observation.state !== "available";
}

/** Translate the projected runtime availability state into its status label. */
export function runtimeReadinessStatus(observation: AutonomousCodingAgentReadiness): string {
  const discovery = runtimeDiscoveryState(observation);
  if (discovery === "checking") return "Checking installation";
  if (discovery === "notChecked") return "Not checked yet";
  switch (observation.state) {
    case "available":
      return observation.runtimeKind === "ollama-local"
          ? "Ready when assigned"
          : "Available";
    case "loginRequired":
      return "Sign-in required";
    case "notInstalled":
      return "Not installed";
    case "unavailable":
      return "Status unavailable";
  }
}

/** Remove the transport prefix from provider display labels, including its legacy encoding form. */
export function runtimeDisplayName(displayName: string): string {
  return displayName
    .replace(/^ACP\s*(?:\u00c2\u00b7|\u00b7)\s*/u, "")
    .trim();
}

/** Prefer the runtime’s supplied status detail, otherwise show the matching readiness reason guidance. */
export function runtimeReadinessReason(observation: AutonomousCodingAgentReadiness): string {
  const discovery = runtimeDiscoveryState(observation);
  if (discovery === "notChecked") return "Checked when this provider is used or Settings is refreshed.";
  if (discovery === "checking") return (observation.discoveryState && observation.statusDetail) || "Orchestra is checking this agent runtime.";
  if (observation.statusDetail) return observation.statusDetail;
  switch (observation.reason) {
    case "authenticated":
      if (observation.runtimeKind === "ollama-local") {
        return "Connected to Ollama. Choose a local or cloud model for this agent.";
      }
      if (observation.runtimeKind === "github-copilot-cli") {
        return "GitHub Copilot is installed. Its sign-in is checked when its first turn starts.";
      }
      return "Orchestra's private ACP runtime reports this agent ready.";
    case "backendNotConfigured":
      return "This build does not include the managed ACP runtime.";
    case "backendUnavailable":
      return "Orchestra could not start its private ACP runtime.";
    case "loginRequired":
      if (observation.runtimeKind === "muse-code-cli") {
        return "Finish sign-in in Muse Code, then refresh readiness.";
      }
      if (observation.runtimeKind === "github-copilot-cli") {
        return "Sign in to GitHub Copilot with copilot login, then refresh readiness.";
      }
      // ADR-419: Codex and Claude Code sign in from their cards through their own connectors.
      if (observation.runtimeKind === "codex-cli") {
        return "Sign in to Codex from its card in Settings → Agents.";
      }
      if (observation.runtimeKind === "claude-code-cli") {
        return "Sign in to Claude Code from its card in Settings → Agents.";
      }
      return "Finish the provider sign-in used by the agent, then refresh readiness.";
    case "notInstalled":
      if (observation.runtimeKind === "muse-code-cli") {
        return "Install Muse Code and sign in, then restart Orchestra.";
      }
      if (observation.runtimeKind === "github-copilot-cli") {
        return "Install GitHub Copilot, sign in with copilot login, then restart Orchestra.";
      }
      return "The ACP agent is unavailable; install its provider, then restart Orchestra.";
    case "statusUnreadable":
      return "Orchestra could not verify the ACP runtime state.";
    case "acpUnsupported":
      return "This installed version of the agent has no ACP server. Update the agent, then restart Orchestra.";
    case "modelQualificationRequired":
      return "The selected model is unavailable. Refresh its provider in Settings > Agents.";
  }
}
