/** Render service-owned MCP configuration through HTTP; secret entry remains in the native vault. */
import { useSettingsRead } from "./useSettingsRead.js";
import { useCallback, useEffect, useRef, useState } from "react";
import "./settings-mcp.css";
import { SettingsMcpProviders } from "./SettingsMcpProviders.js";
import type { McpConnectionClientPort, McpOAuthFlow } from "../client/mcp-connections.js";
import type { McpConfiguration, McpCredentialReference, McpConnection, McpOAuthAuthentication } from "../core/mcp-connection.js";
import type { KeychainPort, ShellPorts } from "../shell/ports.js";

function countLabel(count: number, kind: string) {
  return `${count} ${kind}${count === 1 ? "" : "s"}`;
}

/** Keep form state local while treating returned service configuration as the source of truth. */
export function SettingsMcpConnections({ client, keychain, mcpBrowser }: { client: McpConnectionClientPort; keychain?: KeychainPort; mcpBrowser?: ShellPorts["mcpBrowser"] }) {
  const [configuration, setConfiguration] = useState<McpConfiguration>();
  const [editing, setEditing] = useState<McpConnection | "new">();
  const [url, setUrl] = useState("");
  const [credential, setCredential] = useState<McpCredentialReference>();
  const [mode, setMode] = useState<"none" | "apiKey" | "oauth">("none");
  const [authentication, setAuthentication] = useState<McpOAuthAuthentication>();
  const [flow, setFlow] = useState<McpOAuthFlow>();
  const [clientId, setClientId] = useState("");
  const [browserError, setBrowserError] = useState<string>();
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [status, setStatus] = useState<string>();
  const [feedbackId, setFeedbackId] = useState<string>();
  const [confirmRemoval, setConfirmRemoval] = useState<McpConnection>();
  const removalTrigger = useRef<HTMLButtonElement | null>(null);
  const keepServer = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirmRemoval) keepServer.current?.focus();
  }, [confirmRemoval]);
  const cancelRemoval = () => {
    setConfirmRemoval(undefined);
    removalTrigger.current?.focus();
  };
  const endpoint = useRef<HTMLInputElement>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const addServer = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editing) endpoint.current?.focus();
  }, [editing]);
  useEffect(() => {
    if (!editing && !busy && editTrigger.current) {
      (editTrigger.current.isConnected ? editTrigger.current : addServer.current)?.focus();
      editTrigger.current = null;
    }
  }, [editing, busy]);
  const pending = useRef(false);
  const opened = useRef<string | undefined>(undefined);
  const unpublished = useRef<{ key: McpCredentialReference; possiblySaved: boolean } | undefined>(undefined);
  const mounted = useRef(true);
  /** Browser launch failure must be visible without cancelling consent or stopping its status polling. */
  const openSignIn = useCallback(async (authorizationUrl: string) => {
    if (!mcpBrowser) return;
    try {
      await mcpBrowser.openAuthorization(authorizationUrl);
      if (mounted.current) setBrowserError(undefined);
    } catch {
      if (mounted.current) setBrowserError("The browser could not be opened. Choose Open sign-in again to retry.");
    }
  }, [mcpBrowser]);
  /** Delete only a draft key known not to have reached a committed or ambiguous save. */
  const discardNewCredential = async () => {
    const candidate = unpublished.current;
    if (!candidate || candidate.possiblySaved) return;
    await keychain?.delete({ credentialRef: candidate.key.credentialRef, expectedVaultVersion: candidate.key.vaultVersion,
      connectionLabel: "MCP server", confirmationId: crypto.randomUUID() });
    if (unpublished.current === candidate) unpublished.current = undefined;
    setCredential(current => current?.credentialRef === candidate.key.credentialRef ? undefined : current);
  };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; void discardNewCredential().catch(() => undefined); }; }, [keychain]);
  const readError = useSettingsRead(client, (source, signal) => source.load(signal),
    setConfiguration, "MCP connections could not be loaded.");

  useEffect(() => {
    if (!flow || !["preparing", "waiting"].includes(flow.status) || !client.oauthStatus) return;
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await client.oauthStatus!(flow.flowId, abort.signal); if (abort.signal.aborted) return;
        setFlow(next);
        if (next.status !== "preparing" && next.status !== "waiting") { setFeedbackId(undefined); setStatus(undefined); setError(undefined); }
        if (next.status === "connected") { setBrowserError(undefined); setAuthentication({ type: "oauth", account: next.account }); }
        else if (next.status === "waiting" || next.status === "preparing") {
          if (next.authorizationUrl && mcpBrowser && opened.current !== next.flowId) { opened.current = next.flowId; await openSignIn(next.authorizationUrl); }
          timer = setTimeout(() => void poll(), 1500);
        }
        else if (next.status === "cancelled") setStatus("Sign-in cancelled. Choose Sign in when you are ready.");
        else setError(mcpFailureText(new Error(next.code ?? (next.status === "expired" ? "MCP_OAUTH_EXPIRED" : "MCP_OAUTH_SIGN_IN_FAILED"))));
      } catch (failure) { if (!abort.signal.aborted) {
        if (failure instanceof Error && failure.message === "MCP_OAUTH_FLOW_NOT_FOUND") { setFlow({ ...flow, status: "signInRequired" }); setFeedbackId(undefined); setError("Sign-in was interrupted. Choose Sign in to try again."); }
        else timer = setTimeout(() => void poll(), 3000);
      } }
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [client, flow?.flowId, flow?.status, mcpBrowser, openSignIn]);
  /** Serialize user actions and refresh stale service state after a failed mutation. */
  const perform = async (operation: () => Promise<void>, target?: string) => {
    if (pending.current) return;
    setConfirmRemoval(undefined);
    pending.current = true; setFeedbackId(target); setBusy(true); setError(undefined); setStatus(undefined);
    try { await operation(); } catch (failure) {
      setStatus(undefined); setError(mcpFailureText(failure));
      // A concurrent settings edit must be reflected before another mutation.
      await client.load().then(setConfiguration).catch(() => undefined);
    } finally { pending.current = false; setBusy(false); if (!mounted.current) await discardNewCredential().catch(() => undefined); }
  };
  /** Populate the draft from a selected connection without changing persisted settings. */
  const edit = (connection: McpConnection | "new", trigger: HTMLButtonElement) => {
    setConfirmRemoval(undefined);
    editTrigger.current = trigger;
    setError(undefined); setStatus(undefined); setFeedbackId(undefined);
    setEditing(connection); setUrl(connection === "new" ? "" : connection.url);
    setCredential(connection === "new" ? undefined : connection.credential);
    setAuthentication(connection === "new" ? undefined : connection.authentication);
    setMode(connection !== "new" && connection.authentication ? "oauth" : connection !== "new" && connection.credential ? "apiKey" : "none"); setFlow(undefined); setClientId(""); setBrowserError(undefined);
  };
  const serverFeedbackId = configuration?.connections.find(server => server.id === feedbackId)?.id;
  const feedback = error ? <p role="alert">{error}</p> : status ? <p role="status">{status}</p> : null;
  return <section className="factory-settings__providers settings-mcp" aria-label="MCP connections">
    <header className="factory-settings__provider-header">
      <div>
        <h3>Your servers</h3>
        <p>Connect a Streamable HTTP server without restarting. Agents load skills and server guidance as needed.</p>
      </div>
      {configuration && !editing && <button ref={addServer} className="factory-settings__provider-primary" type="button" disabled={busy} onClick={event => edit("new", event.currentTarget)}>Add MCP</button>}
    </header>
    {!serverFeedbackId && feedbackId !== "providers" && !editing && feedback}
    {!configuration && (readError ?? <p role="status">Loading connections…</p>)}
    {configuration && <>
      {editing && <form className="factory-settings__provider-form settings-card" onSubmit={event => { event.preventDefault(); void perform(async () => {
        // An ambiguous response may already have committed. Never delete that key on cancel.
        if (mode !== "apiKey") await discardNewCredential();
        if (unpublished.current && mode === "apiKey") unpublished.current.possiblySaved = true;
        setConfiguration(await client.save({ expectedVersion: configuration.version, url, enabled: editing === "new" ? true : editing.enabled,
          ...(editing === "new" ? {} : { id: editing.id }), ...(mode === "apiKey" && credential ? { credential } : {}), ...(mode === "oauth" && authentication ? { authentication } : {}) }));
        unpublished.current = undefined;
        setEditing(undefined); setCredential(undefined);
        if (editing !== "new") setFeedbackId(editing.id);
        setStatus(editing !== "new" && !editing.enabled ? "Connection saved. This server is still disabled." : "Connection saved. Available to agents immediately.");
      }); }}>
        <h4>{editing === "new" ? "Add a server" : `Edit ${editing.discovery.name}`}</h4>
        <div><span>Quick setup</span><button type="button" disabled={busy || (flow?.status === "waiting" || flow?.status === "preparing")} onClick={() => { setUrl("https://mcp.supabase.com/mcp"); setMode("oauth"); setAuthentication(undefined); setFlow(undefined); }}>Supabase</button>{" "}
          <button type="button" disabled={busy || (flow?.status === "waiting" || flow?.status === "preparing")} onClick={() => { setUrl("https://mcp.render.com/mcp"); setMode("oauth"); setAuthentication(undefined); setFlow(undefined); }}>Render</button></div>
        <label>MCP endpoint URL<input ref={endpoint} type="url" required maxLength={2048} value={url} disabled={busy || (flow?.status === "waiting" || flow?.status === "preparing")}
          placeholder="https://example.com/mcp" autoComplete="off" onChange={event => { setUrl(event.target.value); setAuthentication(undefined); setFlow(undefined); }} /></label>
        {url.startsWith("https://mcp.supabase.com/") && <small>Include project_ref and features in the endpoint URL to scope Supabase access to your project.</small>}
        <label>Authentication<select value={mode} disabled={busy || (flow?.status === "waiting" || flow?.status === "preparing")} onChange={event => setMode(event.target.value as typeof mode)}>
          <option value="none">No authentication</option><option value="apiKey">API key</option><option value="oauth">OAuth — sign in with browser</option>
        </select></label>
        {mode === "oauth" && <div className="settings-mcp__oauth">
          <label>Registered OAuth client ID (when required)<input value={clientId} maxLength={2048} disabled={busy || (flow?.status === "waiting" || flow?.status === "preparing")} onChange={event => setClientId(event.target.value)} autoComplete="off" /></label>
          <small>{url.startsWith("https://mcp.render.com/") ? "Render requires a client ID registered for Orchestra. Use your registered client ID, or choose API key authentication." : "Leave empty when the server supports automatic client registration."}</small>
          {authentication && !["preparing", "waiting"].includes(flow?.status ?? "") && <button type="button" disabled={busy} onClick={() => { setAuthentication(undefined); setFlow(undefined); setStatus("Sign in again, then save the connection. Active calls will finish with their current sign-in."); }}>Reset sign-in</button>}
          {flow?.redirectUrl && <p>Callback URL: <code>{flow.redirectUrl}</code></p>}
          <button type="button" disabled={busy || !url.trim() || !client.startOAuth || (flow?.status === "waiting" || flow?.status === "preparing")} onClick={() => void perform(async () => {
            const account = authentication?.account ?? flow?.account;
            const next = await client.startOAuth!({ url, expectedVersion: configuration.version, ...(clientId.trim() ? { clientId: clientId.trim() } : {}), ...(account ? { account } : {}) });
            setFlow(next);
            if (next.status === "connected") setAuthentication({ type: "oauth", account: next.account });
            else if (next.status === "failed") throw new Error(next.code ?? "MCP_OAUTH_SIGN_IN_FAILED");
            else if (next.authorizationUrl && mcpBrowser) { opened.current = next.flowId; await openSignIn(next.authorizationUrl); }
          })}>{authentication ? "Sign in again" : "Sign in"}</button>
          {(flow?.status === "waiting" || flow?.status === "preparing") && <><p role="status">{flow.status === "preparing" ? "Preparing browser sign-in…" : "Waiting for browser sign-in. You can keep using Orchestra."}</p>
            {browserError && <p role="alert">{browserError}</p>}
            {flow.authorizationUrl && (mcpBrowser ? <button type="button" onClick={() => void openSignIn(flow.authorizationUrl!)}>Open sign-in again</button> : <a href={flow.authorizationUrl} target="_blank" rel="noopener noreferrer">Open sign-in</a>)}
            <button type="button" onClick={() => void perform(async () => { await client.cancelOAuth?.(flow.flowId); setFlow(undefined); })}>Cancel sign-in</button></>}
          {authentication && <p role="status">{flow?.status === "connected" ? "Signed in. Choose Discover and save to finish. Tokens stay in secure storage." : "OAuth account saved. Sign in to check or renew authorization."}</p>}
        </div>}
        {mode === "apiKey" && <div><span>API key</span>{" "}
          <button type="button" disabled={busy || !keychain} onClick={() => void perform(async () => {
            if (!keychain) return;
            // Create a new vault entry: rotating an active project's key changes its snapshot.
            await discardNewCredential();
            const next = await keychain.beginSecureEntry({ provider: "custom", connectionLabel: "MCP server", confirmationId: crypto.randomUUID() });
            unpublished.current = { key: next, possiblySaved: false }; setCredential(next);
          })}>{credential ? "Replace API key" : "Add API key"}</button>
          {credential && <button type="button" disabled={busy} onClick={() => void perform(async () => { await discardNewCredential(); setCredential(undefined); })}>Remove API key</button>}
          <small>{credential ? "Key saved securely." : "Leave empty if the server does not require a key."}</small>
        </div>}
        {!serverFeedbackId && feedbackId !== "providers" && feedback}
        <button type="submit" disabled={busy || !url.trim() || mode === "oauth" && (!authentication || (flow?.status === "waiting" || flow?.status === "preparing"))}>{busy ? "Connecting…" : "Discover and save"}</button>
        <button type="button" disabled={busy} onClick={() => void perform(async () => { if ((flow?.status === "waiting" || flow?.status === "preparing")) await client.cancelOAuth?.(flow.flowId); await discardNewCredential(); setEditing(undefined); setCredential(undefined); setFlow(undefined); })}>Cancel</button>
      </form>}
      {configuration.connections.length > 0 ? <ul className="factory-settings__provider-profiles settings-mcp__servers" aria-label="MCP connections">
        {configuration.connections.map(connection => {
          const { id, discovery, enabled } = connection;
          return <li key={id}>
            <div className="settings-mcp__identity">
              <h4>{discovery.name}</h4>
              <span className="settings-mcp__state">
                {enabled ? "Enabled" : "Disabled"}
                <button type="button" className="settings-switch-button" role="switch" aria-checked={enabled}
                  aria-label={`Enable ${discovery.name}`} disabled={busy || !!editing} onClick={() => void perform(async () => {
                    setConfiguration(await client.change(id, enabled ? "disable" : "enable", configuration.version));
                  }, id)} />
              </span>
            </div>
            <p className="settings-mcp__endpoint">{connection.url}</p>
            <small className="settings-mcp__facts">
              {connection.authentication ? "OAuth account" : connection.credential ? "API key" : "No authentication"}
              {" · "}<span>{countLabel(discovery.tools, "tool")}</span> · <span>{countLabel(discovery.resources, "resource")}</span> · <span>{countLabel(discovery.prompts, "prompt")}</span>
              {" · "}Version {discovery.version}
            </small>
            {id === serverFeedbackId && feedback}
            <div className="settings-mcp__actions" role="group" aria-label={`Manage ${discovery.name}`}>
              <button type="button" disabled={busy || !!editing} onClick={event => edit(connection, event.currentTarget)}>Edit</button>
              <button type="button" disabled={busy} onClick={() => void perform(async () => {
                setStatus("Testing connection…");
                const result = await client.test(id);
                setStatus(`${result.name} connected. ${countLabel(result.tools, "tool")} available.`);
              }, id)}>Test connection</button>
              {connection.authentication && client.signOutOAuth && <button type="button" disabled={busy} onClick={() => void perform(async () => {
                await client.signOutOAuth!(id, configuration.version);
                setStatus("Signed out. Edit this connection to sign in again.");
              }, id)}>Sign out</button>}
              <button ref={confirmRemoval === connection ? removalTrigger : undefined} className="settings-mcp__remove" type="button"
                disabled={busy || !!editing} aria-expanded={confirmRemoval === connection}
                onClick={() => setConfirmRemoval(confirmRemoval === connection ? undefined : connection)}>Delete</button>
            </div>
            {confirmRemoval === connection && <div className="settings-mcp__confirm" role="group"
              aria-label={`Delete ${discovery.name}?`} onKeyDown={event => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                cancelRemoval();
              }}>
              <p>Delete <strong>{discovery.name}</strong>? Active calls can finish. Agents will lose access to this connection.</p>
              <button type="button" ref={keepServer} onClick={cancelRemoval}>Cancel</button>
              <button type="button" className="settings-mcp__confirm-delete" onClick={() => void perform(async () => {
                setConfiguration(await client.change(id, "delete", configuration.version));
                setStatus("Connection removed. Active calls can finish. New calls cannot use this connection.");
                editTrigger.current = addServer.current;
              }, id)}>Delete connection</button>
            </div>}
          </li>;
        })}
      </ul> : !editing && <p className="settings-empty">No additional MCP connections. Choose Add MCP to connect a server.</p>}
      <SettingsMcpProviders configuration={configuration} busy={busy} feedback={feedbackId === "providers" ? feedback : null}
        onBundledChange={(id, action) => void perform(async () => {
          setConfiguration(await client.change(id, action, configuration.version));
          setStatus(action === "hideWindow" ? "Browsers agents open from now on run hidden."
            : action === "showWindow" ? "Browsers agents open from now on show their windows."
            : "Changes apply when projects next start or resume.");
        }, "providers")}
        onSelectProvider={client.setComponentProvider && ((componentId, connectionId) => void perform(async () => {
          setConfiguration(await client.setComponentProvider!(componentId, connectionId, configuration.version));
          setStatus(connectionId === null ? "Built-in provider restored." : "Component provider saved.");
        }, "providers"))} />
    </>}
  </section>;
}
/** Map bounded service error codes to actionable text without exposing raw upstream errors. */
function mcpFailureText(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  const messages: Record<string, string> = {
    MCP_CONNECTION_EXISTS: "This endpoint is already connected. Edit its existing connection.",
    MCP_AUTHENTICATION_FAILED: "The server requires authentication. Choose OAuth or check its API key.",
    MCP_ENDPOINT_NOT_FOUND: "The MCP endpoint was not found. Enter the server’s full MCP URL.",
    MCP_URL_INVALID: "Enter an HTTP or HTTPS endpoint without credentials or a fragment. Project and feature query parameters are supported.",
    MCP_OAUTH_SIGN_IN_REQUIRED: "Sign in again to reconnect this MCP account.",
    MCP_OAUTH_CLIENT_REGISTRATION_REQUIRED: "This server requires a registered OAuth client ID. Enter the client ID registered for Orchestra, or use an API key.",
    MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE: "OAuth secure storage is unavailable. Use the rebuilt desktop app and service.",
    MCP_OAUTH_EXPIRED: "Browser sign-in expired. Choose Sign in to try again.",
    MCP_OAUTH_SIGN_IN_FAILED: "Browser sign-in did not complete. Try again or check the registered client ID.",
    MCP_OAUTH_CONNECTION_UNAVAILABLE: "The sign-in service is temporarily unavailable. Try again; your saved account is preserved.",
    MCP_OAUTH_ACCOUNT_INVALID: "The saved OAuth account could not be opened. Reset sign-in and connect again.",
    MCP_COMPONENT_PROVIDER_UNAVAILABLE: "This provider is unavailable. Choose an enabled connection that offers tools.",
    MCP_COMPONENT_UNKNOWN: "This version of the service does not recognize the component.",
    MCP_CONFIGURATION_CHANGED: "MCP settings changed elsewhere. The list has been refreshed; retry your change.",
    MCP_BUNDLED_WINDOW_UNSUPPORTED: "This server has no browser windows to show.",
    MCP_CREDENTIAL_UNAVAILABLE: "The saved API key is unavailable. Add the key again.",
    MCP_REQUEST_TIMEOUT: "The MCP server did not respond in time.",
  };
  return messages[code] ?? "The MCP connection failed. Check that the server is running and supports Streamable HTTP.";
}
