/**
 * ADR-419: Sign in, Cancel and Sign out on the Codex and Claude Code cards. Each runs the agent's own ACP connector in
 * the service; the browser opens on this computer and nothing secret crosses the app. The service names the one
 * action that fits; this view renders it and asks before signing out.
 */
import { useState } from "react";

import type { ProviderAccountClientPort } from "../client/provider-accounts.js";
import { ServiceRequestError } from "../client/service-request-error.js";
import {
  AGENT_SIGN_IN_FAILURE_MESSAGES,
  type ProviderAccountProjection,
  type ProviderRuntime,
} from "../core/provider-account.js";

export interface AgentSignInControlsProps {
  readonly runtime: ProviderRuntime;
  readonly client: ProviderAccountClientPort;
  /** Another provider action is running; the buttons wait for it. */
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly onChange: (projection: ProviderAccountProjection) => void;
}

/** Render the agent's sign-in state and its one action; nothing renders for an agent without connector sign-in. */
export function AgentSignInControls({ runtime, client, busy, onBusy, onChange }: AgentSignInControlsProps) {
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [failure, setFailure] = useState<string>();
  const signIn = runtime.signIn;
  if (signIn === undefined) return null;
  const name = runtime.displayName;

  /** Send one action and adopt the saved projection it returns; a refusal says what happened without codes. */
  const send = async (action: (() => Promise<ProviderAccountProjection>) | undefined) => {
    if (action === undefined || busy) return;
    onBusy(true);
    setFailure(undefined);
    try {
      onChange(await action());
    } catch (error) {
      setFailure(error instanceof ServiceRequestError && error.status === 409
        ? `A sign-in for ${name} is already running.`
        : error instanceof ServiceRequestError && error.status === 503
          ? `This Orchestra service can't sign ${name} in or out. Use ${name} itself, then refresh.`
          : `The request didn't reach ${name}. Refresh and try again.`);
    } finally {
      onBusy(false);
      setConfirmingSignOut(false);
    }
  };
  const begin = client.beginAgentSignIn?.bind(client);
  const cancel = client.cancelAgentSignIn?.bind(client);
  const signOut = client.signOutAgent?.bind(client);

  return (
    <div className="factory-settings__provider-actions" aria-label={`${name} sign-in`}>
      {signIn.state === "inProgress" && signIn.operation === "signIn" && (
        <p className="factory-settings__provider-status" role="status">
          Finish signing in to {name} in your browser. Orchestra waits up to 15 minutes.
        </p>
      )}
      {signIn.state === "inProgress" && signIn.operation === "signOut" && (
        <p className="factory-settings__provider-status" role="status">Signing out of {name}…</p>
      )}
      {signIn.state === "failed" && signIn.reasonCode !== undefined && (
        <p className="factory-settings__provider-status" role="alert">{AGENT_SIGN_IN_FAILURE_MESSAGES[signIn.reasonCode]}</p>
      )}
      {failure !== undefined && <p className="factory-settings__provider-status" role="alert">{failure}</p>}
      {signIn.actions.includes("signIn") && begin !== undefined && (
        <button type="button" className="factory-settings__provider-primary" disabled={busy}
          onClick={() => void send(() => begin(runtime.runtimeKind))}>Sign in</button>
      )}
      {signIn.actions.includes("cancel") && cancel !== undefined && (
        <button type="button" disabled={busy} onClick={() => void send(() => cancel(runtime.runtimeKind))}>Cancel sign-in</button>
      )}
      {signIn.actions.includes("signOut") && signOut !== undefined && (confirmingSignOut ? (
        <>
          <p className="factory-settings__provider-status">
            Sign out of {name} on this computer? Agents that use {name} stop until you sign in again, and {name} is
            signed out outside Orchestra too.
          </p>
          <button type="button" disabled={busy} onClick={() => void send(() => signOut(runtime.runtimeKind))}>Sign out</button>
          <button type="button" disabled={busy} onClick={() => setConfirmingSignOut(false)}>Keep signed in</button>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => setConfirmingSignOut(true)}>Sign out</button>
      ))}
    </div>
  );
}
