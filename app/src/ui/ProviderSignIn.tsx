/** Route account recovery to the provider card. No credential entry or automatic retries in the workspace. */
import { createContext, useContext } from "react";
import type { WorkspaceAgentBinding } from "../core/project-registry.js";

export const OpenProviderSettings = createContext<((agentId?: string) => void) | undefined>(undefined);

/** Only explicit authentication failures require the user to sign in. */
export function requiresSignIn(reason?: string): boolean {
  return reason === "PROJECT_RUNTIME_NOT_AUTHENTICATED" || reason === "AUTHENTICATION_REQUIRED" ||
    reason === "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED";
}

/** Only a sign-in handled by this desktop can automatically reconnect the Manager. */
export function managerSignInHint(manager: WorkspaceAgentBinding | undefined): string {
  const name = manager?.name ?? "the Manager";
  const billing = manager?.billing?.kind;
  if ((manager?.runtimeKind === "codex-cli" || manager?.runtimeKind === "claude-code-cli") &&
      (manager.executionBackendId ?? "acp-runtime") === "acp-runtime" && !manager.providerProfileId &&
      (billing === undefined || billing === "subscription" || billing === "anthropicApi" && manager.runtimeKind === "claude-code-cli")) {
    return `Sign in under Settings → Agents. ${name} will continue automatically once connected.`;
  }
  return `Reconnect the account for ${name} under Settings → Agents, then retry in All agents.`;
}

/** An absent agent ID selects the current project's Manager. */
export function ProviderSignInButton({ agentId }: { readonly agentId?: string | undefined }) {
  const open = useContext(OpenProviderSettings);
  return open ? <button type="button" onClick={() => open(agentId)}>Open sign-in settings</button> : null;
}
