/** Route account recovery to the provider card. No credential entry or automatic retries in the workspace. */
import { createContext, useContext } from "react";

export const OpenProviderSettings = createContext<((agentId?: string) => void) | undefined>(undefined);

/** Only explicit authentication failures require the user to sign in. */
export function requiresSignIn(reason?: string): boolean {
  return reason === "PROJECT_RUNTIME_NOT_AUTHENTICATED" || reason === "AUTHENTICATION_REQUIRED" ||
    reason === "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED";
}

/** An absent agent ID selects the current project's Manager. */
export function ProviderSignInButton({ agentId }: { readonly agentId?: string | undefined }) {
  const open = useContext(OpenProviderSettings);
  return open ? <button type="button" onClick={() => open(agentId)}>Open sign-in settings</button> : null;
}
