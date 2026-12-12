/** ADR-419: sign the person in to, or out of, an agent through the agent's own ACP connector. Only bounded codes cross. */

/** The agents whose connectors sign in: Codex (ACP `authenticate`) and Claude Code (its ACP terminal method). */
export const AGENT_SIGN_IN_RUNTIME_KINDS = ["codex-cli", "claude-code-cli"] as const;
export type AgentSignInRuntimeKind = typeof AGENT_SIGN_IN_RUNTIME_KINDS[number];

/**
 * ADR-496: a separate account an agent signs in to beside its usual sign-in. `anthropicApi` is Claude Code's own
 * Anthropic Console sign-in, kept in a folder of Orchestra's, for profiles billed to the Anthropic API.
 */
export const AGENT_SIGN_IN_ACCOUNTS = ["anthropicApi"] as const;
export type AgentSignInAccount = typeof AGENT_SIGN_IN_ACCOUNTS[number];

/** ADR-496: the agents each separate account belongs to. */
export const AGENT_SIGN_IN_ACCOUNT_RUNTIMES: Readonly<Record<AgentSignInAccount, AgentSignInRuntimeKind>> = {
  anthropicApi: "claude-code-cli",
};

/** Why a sign-in or sign-out did not finish. No address, code, token or connector output is carried. */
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

/** A sign-in or sign-out that did not finish, with its bounded reason. */
export class AgentSignInError extends Error {
  readonly code: AgentSignInFailureCode;

  constructor(code: AgentSignInFailureCode) {
    super(code);
    this.name = "AgentSignInError";
    this.code = code;
  }
}

/** The bounded code an operation failed with: an AgentSignInError's, or any error that carries one of the listed codes. */
export function agentSignInFailureCode(error: unknown, otherwise: AgentSignInFailureCode): AgentSignInFailureCode {
  const code = typeof error === "object" && error !== null ? (error as { readonly code?: unknown }).code : undefined;
  return typeof code === "string" && (AGENT_SIGN_IN_FAILURE_CODES as readonly string[]).includes(code)
    ? code as AgentSignInFailureCode : otherwise;
}

/** Runs the connector's own sign-in and sign-out; the browser opens on the person's computer, never in Orchestra. */
export interface AgentSignInPort {
  /**
   * Run one sign-in. Resolves when the connector reports it finished. Rejects with an AgentSignInError when it fails,
   * or when `signal` aborts: a reason of `"expired"` reports AGENT_SIGN_IN_EXPIRED, anything else a cancelled sign-in.
   */
  signIn(runtimeKind: AgentSignInRuntimeKind, signal: AbortSignal, account?: AgentSignInAccount): Promise<void>;
  /** Sign out through the connector's ACP `logout`; rejects with an AgentSignInError. */
  signOut(runtimeKind: AgentSignInRuntimeKind, account?: AgentSignInAccount): Promise<void>;
  /**
   * ADR-496: whether a separate account is signed in, from the agent's own status command; undefined when the answer
   * cannot be read. An account never signed in on this computer is signed out without running anything.
   */
  accountStatus?(runtimeKind: AgentSignInRuntimeKind, account: AgentSignInAccount): Promise<"signedIn" | "signedOut" | undefined>;
}
