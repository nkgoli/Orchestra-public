/** Connect user-run model endpoints and optional native-vault credentials; discovery and profile persistence remain service operations. */

import { useEffect, useRef, useState } from "react";
import type { ProviderAccountClientPort } from "../client/provider-accounts.js";
import { CUSTOM_ENDPOINT_LOCATION_LABELS, type CustomEndpointLocation, type ProviderAccountProjection, type ProviderProfile } from "../core/provider-account.js";
import type { KeychainPort } from "../shell/ports.js";

interface CustomEndpointCardProps {
  readonly client: ProviderAccountClientPort;
  readonly keychain: KeychainPort;
  readonly projection: ProviderAccountProjection;
  readonly busy: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly onChange: (projection: ProviderAccountProjection) => void;
}

/** Run one explicit endpoint action under the parent busy state and translate failures with the card's own guidance. */
function useEndpointActions({ busy, onBusy }: Pick<CustomEndpointCardProps, "busy" | "onBusy">, explain: (error: unknown) => string) {
  const [failure, setFailure] = useState<string>();
  const [operation, setOperation] = useState<string>();
  const perform = async (name: string, action: () => Promise<void>) => {
    if (busy) return;
    onBusy(true); setOperation(name); setFailure(undefined);
    try { await action(); }
    catch (error) { setFailure(explain(error)); }
    finally { onBusy(false); setOperation(undefined); }
  };
  return { failure, operation, perform };
}

/** UI-157 / ADR-236: discover user-run models; keys stay in the native vault. */
export function SettingsLocalAgents({ client, keychain, projection, busy, onBusy, onChange }: CustomEndpointCardProps) {
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState("");
  const [credential, setCredential] = useState<{ credentialRef: string; vaultVersion: number }>();
  const { failure, operation, perform } = useEndpointActions({ busy, onBusy }, localModelFailure);
  // ADR-411: API accounts have their own card; Local lists the servers the human runs.
  const profiles = projection.profiles.filter(profile => profile.runtimeKind === "custom-api" && profile.customEndpoint?.kind !== "api");
  /** Delete the unbound draft credential at its expected vault version before clearing the local reference. */
  const clearCredential = async () => {
    if (credential === undefined) return;
    await keychain.delete({ credentialRef: credential.credentialRef, expectedVaultVersion: credential.vaultVersion,
      connectionLabel: "Local model", confirmationId: crypto.randomUUID() });
    setCredential(undefined);
  };
  return <article className="factory-settings__provider-card" data-provider="custom-api">
    <details className="factory-settings__provider-row">
      <summary className="factory-settings__provider-card-heading">
        <h4>Local</h4><span className="factory-settings__provider-chevron" aria-hidden="true">›</span>
      </summary>
      <div className="factory-settings__provider-details">
        <p>Connect a running model server. Orchestra discovers its models; you manage the server.</p>
        {!adding && <button type="button" disabled={busy} onClick={() => setAdding(true)}>Add agent</button>}
        {adding && <form className="factory-settings__provider-form" onSubmit={event => {
          event.preventDefault();
          void perform("connect", async () => {
            onChange(await client.connectCustomModel({ expectedVersion: projection.version, url: url.trim(), ...credential }));
            setCredential(undefined); setUrl(""); setAdding(false);
          });
        }}>
          <label>Server URL
            <input type="url" value={url} maxLength={2048} required placeholder="http://127.0.0.1:8080"
              autoComplete="off" disabled={busy} onChange={event => setUrl(event.target.value)} />
          </label>
          <div>
            <span>API key (optional)</span>{" "}
            <button type="button" disabled={busy} onClick={() => void perform("key", async () => {
              if (credential === undefined) setCredential(await keychain.beginSecureEntry({
                provider: "custom", connectionLabel: "Local model", confirmationId: crypto.randomUUID(),
              }));
              else setCredential({ ...credential, ...await keychain.rotateSecureEntry({
                credentialRef: credential.credentialRef, expectedVaultVersion: credential.vaultVersion,
                provider: "custom", connectionLabel: "Local model", confirmationId: crypto.randomUUID(),
              }) });
            })}>{credential === undefined ? "Add API key" : "Replace API key"}</button>
            {credential !== undefined && <button type="button" disabled={busy}
              onClick={() => void perform("key", clearCredential)}>Remove API key</button>}
            <small>{credential === undefined ? "Leave empty if the server does not require a key." : "Key saved securely."}</small>
          </div>
          <button type="submit" disabled={busy || !url.trim()}>{operation === "connect" ? "Discovering models…" : "Discover and add"}</button>
          <button type="button" disabled={busy} onClick={() => void perform("cancel", async () => {
            await clearCredential(); setAdding(false); setUrl("");
          })}>Cancel</button>
        </form>}
        {failure && <p role="alert">{failure}</p>}
        {operation && <p role="status">{operation === "refresh" ? "Refreshing models…" : operation === "connect" ? "Discovering models…" : "Updating connection…"}</p>}
        <CustomEndpointProfiles listLabel="Local agents" profiles={profiles} client={client} keychain={keychain}
          projection={projection} busy={busy} perform={perform} onChange={onChange} />
      </div>
    </details>
  </article>;
}

/**
 * ADR-411/415: each OpenAI-compatible API added from Add provider account is a provider of its own, under the name the human
 * gave it and saying where it runs. The account just added opens, marked New.
 */
export function SettingsApiAccounts({ newProfileId, ...props }: CustomEndpointCardProps & { readonly newProfileId?: string }) {
  const profiles = props.projection.profiles.filter(profile => profile.runtimeKind === "custom-api" && profile.customEndpoint?.kind === "api");
  return <>{profiles.map(profile => <ApiAccountCard key={profile.id} {...props} profile={profile} isNew={profile.id === newProfileId} />)}</>;
}

/** One API account's card: status and where it runs at a glance; its models, Test again, Replace key and Remove inside. */
function ApiAccountCard({ profile, isNew, client, keychain, projection, busy, onBusy, onChange }: CustomEndpointCardProps & {
  readonly profile: ProviderProfile;
  readonly isNew: boolean;
}) {
  const { failure, operation, perform } = useEndpointActions({ busy, onBusy }, apiAccountFailure);
  const [tested, setTested] = useState<string>();
  const card = useRef<HTMLElement>(null);
  useEffect(() => { if (isNew) card.current?.scrollIntoView?.({ block: "nearest" }); }, [isNew]);
  const endpoint = profile.customEndpoint!;
  const host = endpointHost(endpoint.baseUrl);
  const ready = profile.state === "ready";
  return <article ref={card} className="factory-settings__provider-card" data-provider="custom-api-account" data-profile={profile.id}
    data-new={isNew ? "true" : undefined}>
    <details className="factory-settings__provider-row" open={isNew || undefined}>
      <summary className="factory-settings__provider-card-heading">
        <span className="factory-settings__provider-title">
          <h4>{profile.label}</h4>
          <small>{["OpenAI-compatible API", endpoint.location === undefined ? undefined : CUSTOM_ENDPOINT_LOCATION_LABELS[endpoint.location],
            modelCount(endpoint.models.length)].filter(part => part !== undefined).join(" · ")}</small>
        </span>
        <span className="factory-settings__provider-badges">
          {isNew && <em className="factory-settings__provider-new">New</em>}
          <strong data-state={ready ? "ready" : "actionRequired"}>{ready ? "Ready for agents" : "Needs attention"}</strong>
        </span>
        <span className="factory-settings__provider-chevron" aria-hidden="true">›</span>
      </summary>
      <div className="factory-settings__provider-details">
        <EndpointPlace baseUrl={endpoint.baseUrl} {...(endpoint.location === undefined ? {} : { location: endpoint.location })} />
        <EndpointModels profile={profile} />
        {failure && <p role="alert">{failure}</p>}
        {operation !== undefined && <p role="status">{operation === "refresh" ? `Testing ${host}: checking the key and listing its models…`
          : operation === "key" ? "Replacing the key…" : "Updating account…"}</p>}
        {operation === undefined && failure === undefined && tested !== undefined && <p role="status">{tested}</p>}
        <div className="factory-settings__endpoint-actions">
          <button type="button" disabled={busy} onClick={() => void perform("refresh", async () => {
            setTested(undefined);
            const next = await client.refreshCustomModel(profile, projection.version);
            onChange(next);
            setTested(testedSummary(next.profiles.find(({ id }) => id === profile.id)));
          })}>Test again</button>
          {profile.authenticationMethod === "apiKey" && <button type="button" disabled={busy} onClick={() => void perform("key", async () => {
            setTested(undefined);
            await replaceEndpointKey(client, keychain, projection, profile, onChange);
          })}>Replace key</button>}
          <button type="button" disabled={busy || !profile.availableActions.includes("remove")}
            onClick={() => void perform("remove", () => removeEndpoint(client, keychain, projection, profile, onChange))}>Remove</button>
        </div>
      </div>
    </details>
  </article>;
}

/** ADR-415: where an endpoint runs, its address, and what that means for its Tasks (ADR-293). */
function EndpointPlace({ baseUrl, location }: { readonly baseUrl: string; readonly location?: CustomEndpointLocation }) {
  return <div className="factory-settings__endpoint-place">
    {location !== undefined && <span className="factory-endpoint-location" data-location={location}>{CUSTOM_ENDPOINT_LOCATION_LABELS[location]}</span>}
    <code>{baseUrl}</code>
    {location !== undefined && <small>{location === "remote" ? "Tasks on it run side by side."
      : `Runs on ${location === "thisMachine" ? "this machine" : "your local network"}, so Tasks on it take turns by default.`}</small>}
  </div>;
}

/** The models an endpoint listed, with what it reported about each, and how many it listed beyond those kept. */
function EndpointModels({ profile }: { readonly profile: ProviderProfile }) {
  const endpoint = profile.customEndpoint!;
  return <>
    <ul className="factory-settings__endpoint-models" aria-label={`${profile.label} models`}>
      {endpoint.models.map(model => <li key={model.id}>
        <strong>{model.label}</strong>
        {model.contextWindowTokens !== undefined && <small> · {model.contextWindowTokens.toLocaleString()} token context</small>}
        {model.tools !== undefined && <small> · {model.tools ? "Tools supported" : "Tools not reported as supported"}</small>}
      </li>)}
    </ul>
    {endpoint.omittedModels !== undefined && <p>
      {endpoint.omittedModels.toLocaleString()} more listed {endpoint.omittedModels === 1 ? "model is" : "models are"} not shown.
    </p>}
  </>;
}

/** Saved endpoints with their discovered models and the explicit refresh, key and removal actions. */
function CustomEndpointProfiles({ listLabel, profiles, client, keychain, projection, busy, perform, onChange }: {
  readonly listLabel: string;
  readonly profiles: readonly ProviderProfile[];
  readonly client: ProviderAccountClientPort;
  readonly keychain: KeychainPort;
  readonly projection: ProviderAccountProjection;
  readonly busy: boolean;
  readonly perform: (name: string, action: () => Promise<void>) => Promise<void>;
  readonly onChange: (projection: ProviderAccountProjection) => void;
}) {
  if (profiles.length === 0) return null;
  return <ul className="factory-settings__provider-profiles" aria-label={listLabel}>
    {profiles.map(profile => <li key={profile.id}>
      <h4>{profile.label}</h4>
      <EndpointPlace baseUrl={profile.customEndpoint!.baseUrl}
        {...(profile.customEndpoint?.location === undefined ? {} : { location: profile.customEndpoint.location })} />
      <p>{profile.state === "ready" ? "Saved connection" : profile.state}</p>
      <EndpointModels profile={profile} />
      <div>
        <button type="button" disabled={busy} onClick={() => void perform("refresh", async () => {
          onChange(await client.refreshCustomModel(profile, projection.version));
        })}>Refresh models</button>
        {profile.authenticationMethod === "apiKey" && <button type="button" disabled={busy}
          onClick={() => void perform("key", () => replaceEndpointKey(client, keychain, projection, profile, onChange))}>Replace API key</button>}
        <button type="button" disabled={busy || !profile.availableActions.includes("remove")}
          onClick={() => void perform("remove", () => removeEndpoint(client, keychain, projection, profile, onChange))}>Remove</button>
      </div>
    </li>)}
  </ul>;
}

/** Enter a new key for a saved endpoint in the native prompt, attach its vault reference, then list the endpoint's models with it. */
async function replaceEndpointKey(client: ProviderAccountClientPort, keychain: KeychainPort, projection: ProviderAccountProjection,
  profile: ProviderProfile, onChange: (projection: ProviderAccountProjection) => void): Promise<void> {
  const receipt = profile.credentialRef === undefined
    ? await keychain.beginSecureEntry({ provider: "custom", connectionLabel: profile.label, confirmationId: crypto.randomUUID() })
    : { credentialRef: profile.credentialRef, ...await keychain.rotateSecureEntry({
      credentialRef: profile.credentialRef, expectedVaultVersion: profile.vaultVersion!,
      provider: "custom", connectionLabel: profile.label, confirmationId: crypto.randomUUID(),
    }) };
  const next = await client.attachCredential(profile, projection.version, receipt.credentialRef, receipt.vaultVersion);
  onChange(next);
  onChange(await client.refreshCustomModel(next.profiles.find(({ id }) => id === profile.id)!, next.version));
}

/** Delete a saved endpoint's key from the native vault at its expected version, then remove the endpoint. */
async function removeEndpoint(client: ProviderAccountClientPort, keychain: KeychainPort, projection: ProviderAccountProjection,
  profile: ProviderProfile, onChange: (projection: ProviderAccountProjection) => void): Promise<void> {
  if (profile.credentialRef !== undefined) await keychain.delete({ credentialRef: profile.credentialRef,
    expectedVaultVersion: profile.vaultVersion!, connectionLabel: profile.label, confirmationId: crypto.randomUUID() });
  onChange(await client.remove(profile, projection.version));
}

/** The host an endpoint's base URL names, for saying what Orchestra reaches; the URL itself when it does not parse. */
export function endpointHost(baseUrl: string): string {
  try { return new URL(baseUrl).host || baseUrl; } catch { return baseUrl; }
}

/** "1 model", "42 models". */
export function modelCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "model" : "models"}`;
}

/** What a passing test found, from the account the service returned. */
function testedSummary(profile: ProviderProfile | undefined): string | undefined {
  return profile?.customEndpoint === undefined ? undefined
    : `Tested just now: key accepted, ${modelCount(profile.customEndpoint.models.length)}.`;
}

/** Map known discovery/access failures to corrective guidance without displaying arbitrary exception content. */
function localModelFailure(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "CUSTOM_MODEL_PROXY_UNAUTHORIZED") return "Orchestra's local provider connection was refused. Try again using the saved key.";
  if (code === "CUSTOM_MODEL_KEY_INVALID") return "The saved API key is empty or invalid. Replace it, then try again.";
  if (code === "CUSTOM_MODEL_URL_INVALID") return "Enter a valid HTTP or HTTPS server URL without a key in the URL.";
  if (code === "CUSTOM_MODEL_HTTP_401" || code === "CUSTOM_MODEL_HTTP_403") return "The server rejected access. Add or replace its API key, then retry.";
  if (code === "CUSTOM_MODEL_INVENTORY_EMPTY") return "The server has no models loaded. Load a model on the server, then retry.";
  if (code === "CUSTOM_MODEL_CREDENTIAL_BROKER_UNAVAILABLE") return "Secure key access is unavailable. Restart Orchestra and retry.";
  return "The connection could not be updated. Check the server URL, server availability and optional API key, then retry.";
}

/** ADR-411: the same mapping for an OpenAI-compatible API account, in the API's terms. */
export function apiAccountFailure(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "CUSTOM_MODEL_PROXY_UNAUTHORIZED") return "Orchestra's local provider connection was refused. Try again using the saved key.";
  if (code === "CUSTOM_MODEL_KEY_INVALID") return "The saved API key is empty or invalid. Replace it, then try again.";
  if (code === "CUSTOM_MODEL_URL_INVALID") return "Enter the API's base URL, starting with https:// and without a key in it.";
  if (code === "CUSTOM_MODEL_HTTP_401") return "The API refused authentication. Check that the saved key is allowed to list models, then try again or replace it.";
  if (code === "CUSTOM_MODEL_HTTP_403") return "The API refused access to its model list. Check your account, organization permissions and billing access, then try again.";
  if (code === "CUSTOM_MODEL_HTTP_404") return "The API has no model list at this base URL. Check the URL; it usually ends in /v1.";
  if (code === "CUSTOM_MODEL_HTTP_429") return "The API is limiting requests. Wait a moment, then try again.";
  if (code === "CUSTOM_MODEL_INVENTORY_EMPTY" || code === "CUSTOM_MODEL_INVENTORY_INVALID") return "The API listed no models Orchestra can use. Check the base URL.";
  if (code === "CUSTOM_MODEL_CREDENTIAL_BROKER_UNAVAILABLE") return "Secure key access is unavailable. Restart Orchestra and try again.";
  return "Orchestra couldn't list the API's models. Check the base URL and your connection, then try again.";
}
