/** Manage explicit provider account actions and model preferences using service versions and native-only credential entry. */

import { memo, useEffect, useId, useRef, useState } from "react";
import type { WorkspaceAgentBinding } from "../core/project-registry.js";

import type { ProviderAccountClientPort } from "../client/provider-accounts.js";
import { ServiceRequestError } from "../client/service-request-error.js";
import { rebaseModelDraft, sameModelPreferences } from "../core/provider-model-draft.js";
import type {
  ProviderAccountProjection,
  ProviderLaunchability,
  ProviderProfile,
  ProviderRuntime,
  ProviderModelPreferences,
} from "../core/provider-account.js";
import type { KeychainPort } from "../shell/ports.js";
import { AgentSignInControls } from "./AgentSignInControls.js";
import { AgentApiAccount, PlanUsageMeters } from "./AgentPlanUsage.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { ChoiceChips } from "./SelectionSheet.js";
import { ModelBenchmarkBadge, ModelBenchmarkNote } from "./ModelBenchmarkBadge.js";
import { ModelMetricsButton } from "./ModelMetrics.js";
import { ProviderCapabilities } from "./ProviderCapabilities.js";
import { OpenRouterModelBrowser } from "./OpenRouterModelBrowser.js";
import { apiAccountFailure, endpointHost, SettingsApiAccounts, SettingsLocalAgents } from "./SettingsLocalAgents.js";
import { ApiAccountSteps, type ApiAccountProgress } from "./ApiAccountSteps.js";
import { isVisibleProviderRuntime, PROVIDER_VERIFICATION_MESSAGES } from "../core/provider-account.js";
import {
  OPENAI_COMPATIBLE_APIS,
  OTHER_OPENAI_COMPATIBLE_API,
  openAiCompatibleApiChoice,
  selectedOpenAiCompatibleApi,
} from "../core/openai-compatible-apis.js";

import "./settings-providers.css";

const ACCOUNT_STATUS: Record<ProviderProfile["state"], string> = {
  ready: "Ready",
  signedOut: "Signed out",
  starting: "Starting sign-in",
  awaitingHuman: "Waiting for sign-in",
  verifying: "Verifying",
  notInstalled: "Not installed",
  expired: "Sign-in expired",
  cancelled: "Cancelled",
  rejected: "Access rejected",
  revoked: "Access revoked",
  vaultUnavailable: "Key storage unavailable",
  runtimeUnsupported: "Unsupported runtime",
  verificationFailed: "Check failed",
};

const AUTH_METHOD: Record<ProviderProfile["authenticationMethod"], string> = {
  apiKey: "API key", deviceCode: "Device code", local: "Local", oauth: "OAuth",
};

export interface SettingsProviderAccountsProps {
  readonly initialProvider?: Pick<WorkspaceAgentBinding, "runtimeKind" | "providerProfileId"> | undefined;
  readonly client: ProviderAccountClientPort;
  readonly keychain: KeychainPort;
}

/** Present cached/provider-refreshed observations and explicit account actions, retaining the last view when refresh fails. */
function SettingsProviderAccountsView({
  initialProvider,
  client,
  keychain,
}: SettingsProviderAccountsProps) {
  const [projection, setProjection] = useState<ProviderAccountProjection | undefined>(() => client.cachedProjection);
  const [loading, setLoading] = useState(() => client.cachedProjection === undefined);
  const providerList = useRef<HTMLDivElement>(null);
  const located = useRef(false);
  // Open the exact account first, then its runtime. Background refreshes must not steal focus.
  useEffect(() => {
    if (!initialProvider || !providerList.current || located.current) return;
    const cards = Array.from(providerList.current.querySelectorAll<HTMLElement>("[data-provider]"));
    const account = initialProvider.providerProfileId;
    const card = (account ? cards.find(row => row.dataset.profile === account) : undefined) ??
      cards.find(row => row.dataset.provider === initialProvider.runtimeKind &&
        !(account && initialProvider.runtimeKind === "custom-api"));
    const details = card?.querySelector("details");
    if (!details) return;
    located.current = true;
    details.open = true;
    // Settings resets each new tab's scroll position in its own effect.
    queueMicrotask(() => {
      if (!details.isConnected) return;
      details.querySelector("summary")?.focus();
      card?.scrollIntoView?.({ block: "start" });
    });
  }, [initialProvider, projection]);
  const accountFormId = useId();
  const [addingAccount, setAddingAccount] = useState(false);
  const [label, setLabel] = useState("");
  const [driverId, setDriverId] = useState("");
  const [busyProfileId, setBusyProfileId] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(() => client.refreshing ?? false);
  const [failure, setFailure] = useState<string>();
  const [formFailure, setFormFailure] = useState<string>();
  const [openRouterExpanded, setOpenRouterExpanded] = useState(false);
  // ADR-411: an OpenAI-compatible API account's base URL, and its key while it is saved but not yet bound to an account.
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState<{ credentialRef: string; vaultVersion: number }>();
  // ADR-415: the steps of the account being added, and the account just added, which opens in the provider list.
  const [apiProgress, setApiProgress] = useState<ApiAccountProgress>();
  const [newApiAccountId, setNewApiAccountId] = useState<string>();
  const drivers = (projection?.drivers ?? []).filter(({ runtimeKind }) => isVisibleProviderRuntime(runtimeKind) && runtimeKind !== "custom-api");
  const profiles = (projection?.profiles ?? []).filter(({ runtimeKind }) => isVisibleProviderRuntime(runtimeKind) && runtimeKind !== "custom-api");
  const apiAccountsAvailable = (projection?.drivers ?? []).some(({ driverId: id }) => id === "custom.api");
  const api = apiAccountsAvailable ? selectedOpenAiCompatibleApi(driverId) : undefined;
  const usesApiKey = api !== undefined || drivers.find((driver) => driver.driverId === driverId)?.authenticationMethods[0] === "apiKey";

  /** Recover a rejected stale version once using saved state, preserving the human's edits. */
  const saveModelPreferences = async (draft: ProviderModelPreferences, baseline: ProviderModelPreferences): Promise<boolean> => {
    if (projection === undefined || busyProfileId !== undefined) return false;
    setBusyProfileId(`models:${draft.runtimeKind}`); setFailure(undefined);
    let current = projection;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const saved = current.runtimes?.find(runtime => runtime.runtimeKind === draft.runtimeKind)?.preferences;
        const rebased = saved === undefined ? undefined : rebaseModelDraft(baseline, draft, saved);
        if (rebased === undefined) {
          setFailure("Saved model choices changed while you were editing. Your selections are kept. Use saved choices to reload them, then make your changes again.");
          return false;
        }
        // Only a fresh service read can confirm an already-saved identical choice.
        if (attempt > 0 && sameModelPreferences(rebased, saved!)) return true;
        try {
          setProjection(await client.setModelPreferences({ ...rebased, expectedVersion: current.version }));
          return true;
        } catch (error) {
          if (!(error instanceof ServiceRequestError) || error.status !== 409) throw error;
          const latest = await client.load();
          setProjection(latest);
          if (attempt > 0 || latest.version <= current.version) throw error;
          current = latest;
        }
      }
      return false;
    } catch {
      setFailure("Model preferences were not saved. Your selections are kept. Try Save models again.");
      return false;
    } finally { setBusyProfileId(undefined); }
  };

  /** Select a provider driver or an OpenAI-compatible API; an API preset fills its documented base URL, Other starts empty. */
  const choose = (choice: string) => {
    setDriverId(choice);
    const selected = selectedOpenAiCompatibleApi(choice);
    setApiBaseUrl(selected === undefined || selected === "other" ? "" : selected.baseUrl);
    setFormFailure(undefined);
  };

  useEffect(() => {
    if (drivers.some((driver) => driver.driverId === driverId) || (apiAccountsAvailable && selectedOpenAiCompatibleApi(driverId) !== undefined)) return;
    choose(drivers[0]?.driverId ?? (apiAccountsAvailable ? openAiCompatibleApiChoice(OPENAI_COMPATIBLE_APIS[0]!.id) : ""));
  }, [projection]);

  useEffect(() => {
    const controller = new AbortController();
    setProjection(client.cachedProjection);
    setLoading(client.cachedProjection === undefined);
    setBusyProfileId(undefined);
    setRefreshing(client.refreshing ?? false);
    setFailure(undefined);
    setFormFailure(undefined);
    // Resume can update Codex while Settings is closed. Paint the cached card
    // immediately, then read the service's saved view without probing providers.
    const recheckSaved = !client.refreshing && client.cachedProjection?.runtimes?.some(
      runtime => runtime.runtimeKind === "codex-cli" && runtime.discoveryState === "checked",
    );
    const observation = recheckSaved ? client.load(controller.signal) : client.loadCached?.() ?? client.load(controller.signal);
    void observation.then(async (next) => {
      if (controller.signal.aborted) return;
      setProjection(next);
      setLoading(false);

      setDriverId((current) => current || next.drivers.find(({ runtimeKind }) => isVisibleProviderRuntime(runtimeKind))?.driverId || "");
      if (client.discoverRemaining && (client.refreshing || next.runtimes?.some(runtime => runtime.discoveryState === "notChecked"))) {
        setRefreshing(true);
        const discovered = await client.discoverRemaining();
        if (!controller.signal.aborted) setProjection(discovered);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailure(client.cachedProjection === undefined
      ? "Provider accounts could not be loaded. Select Refresh to try again."
      : "Provider availability could not be refreshed. The last observation is still shown."); })
      .finally(() => { if (!controller.signal.aborted) { setLoading(false); setRefreshing(false); } });

    return () => controller.abort();
  }, [client]);

  // ADR-419: while an agent's sign-in waits for the browser, its card follows the saved projection until it ends.
  const signingIn = projection?.runtimes?.some(({ signIn }) => signIn?.state === "inProgress") === true;
  useEffect(() => {
    if (!refreshing && !signingIn) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    // Read published results while the wider refresh or a sign-in runs; these GETs never probe providers.
    const observe = async () => {
      try {
        const next = await client.load(controller.signal);
        if (!controller.signal.aborted) setProjection(next);
      } catch { /* The refresh owns failure reporting; a transient read keeps the last view. */ }
      if (!controller.signal.aborted) timer = setTimeout(() => void observe(), 2_000);
    };
    timer = setTimeout(() => void observe(), 2_000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refreshing, signingIn, client]);

  /** Resolve the selected profile in the current projection, show a busy state and adopt the action’s returned projection. */
  const perform = async (
    profileId: string,
    action: (
      current: ProviderAccountProjection,
      profile: ProviderProfile,
    ) => Promise<ProviderAccountProjection>,
  ) => {
    if (projection === undefined || busyProfileId !== undefined) return;
    const profile = projection.profiles.find(({ id }) => id === profileId);
    if (profile === undefined) return;
    setBusyProfileId(profileId);
    setFailure(undefined);
    try {
      setProjection(await action(projection, profile));
    } catch {
      setFailure("The provider action was refused. Refresh the account state and try again.");
    } finally {
      setBusyProfileId(undefined);
    }
  };

  /**
   * ADR-411/415: save the key through the native prompt (once per attempt), then test it: the service lists the API's models
   * with it and saves the named account. Each step shows as it runs. A failed test keeps the saved key for Try again; Cancel
   * deletes it. The added account opens in the provider list.
   */
  const connectApiAccount = async () => {
    if (projection === undefined || busyProfileId !== undefined || api === undefined) return;
    const name = label.trim(), url = apiBaseUrl.trim();
    if (name === "" || url === "") return;
    const host = endpointHost(url);
    setBusyProfileId("new");
    setFormFailure(undefined);
    setNewApiAccountId(undefined);
    try {
      let key = apiKey;
      if (key === undefined) {
        setApiProgress({ name, host, phase: "key" });
        // NFR-SEC-001: the key is typed into the native prompt; only its vault reference reaches the service.
        try {
          key = await keychain.beginSecureEntry({ provider: "custom", connectionLabel: name, confirmationId: crypto.randomUUID() });
        } catch {
          setApiProgress({ name, host, phase: "failed", failedStep: "key", failure: "The API key was not saved, so the account was not added." });
          return;
        }
        setApiKey(key);
      }
      setApiProgress({ name, host, phase: "test" });
      try {
        const next = await client.connectCustomModel({ expectedVersion: projection.version, url, ...key, label: name, kind: "api" });
        const added = next.profiles.find((profile) => profile.runtimeKind === "custom-api" && profile.customEndpoint?.kind === "api" &&
          !projection.profiles.some(({ id }) => id === profile.id));
        const endpoint = added?.customEndpoint;
        setProjection(next);
        setApiProgress({ name, host, phase: "added", ...(endpoint === undefined ? {} : { result: { models: endpoint.models.length,
          ...(endpoint.omittedModels === undefined ? {} : { omittedModels: endpoint.omittedModels }),
          ...(endpoint.location === undefined ? {} : { location: endpoint.location }) } }) });
        setNewApiAccountId(added?.id);
        setApiKey(undefined);
        setLabel("");
        choose(driverId);
      } catch (error) {
        setApiProgress({ name, host, phase: "failed", failedStep: "test", failure: apiAccountFailure(error) });
      }
    } finally {
      setBusyProfileId(undefined);
    }
  };

  /** ADR-411/415: replace the key saved for an account that was not added yet; the first step runs again. */
  const replaceApiKey = async () => {
    if (apiKey === undefined || busyProfileId !== undefined) return;
    const name = label.trim() || "API account", host = endpointHost(apiBaseUrl.trim());
    setBusyProfileId("new");
    setFormFailure(undefined);
    setApiProgress({ name, host, phase: "replacing" });
    try {
      const { vaultVersion } = await keychain.rotateSecureEntry({ credentialRef: apiKey.credentialRef, expectedVaultVersion: apiKey.vaultVersion,
        provider: "custom", connectionLabel: name, confirmationId: crypto.randomUUID() });
      setApiKey({ ...apiKey, vaultVersion });
      setApiProgress({ name, host, phase: "saved" });
    } catch {
      setApiProgress({ name, host, phase: "failed", failedStep: "key", failure: "The API key was not replaced." });
    } finally {
      setBusyProfileId(undefined);
    }
  };
  /** ADR-411: Cancel deletes the key saved for an account that was not added, and clears its steps. */
  const discardApiKey = async () => {
    if (apiKey === undefined || busyProfileId !== undefined) return;
    setBusyProfileId("new");
    setFormFailure(undefined);
    try {
      await keychain.delete({ credentialRef: apiKey.credentialRef, expectedVaultVersion: apiKey.vaultVersion,
        connectionLabel: label.trim() || "API account", confirmationId: crypto.randomUUID() });
      setApiKey(undefined);
      setApiProgress(undefined);
    } catch {
      setApiProgress(undefined);
      setFormFailure("The saved API key could not be removed. Try Cancel again.");
    } finally {
      setBusyProfileId(undefined);
    }
  };

  /** Create the named account first, then attempt native API-key enrollment without deleting the account if setup is cancelled or fails. */
  const createProfile = async () => {
    if (projection === undefined || busyProfileId !== undefined) return;
    if (api !== undefined) return connectApiAccount();
    const driver = drivers.find((candidate) => candidate.driverId === driverId);
    if (driver === undefined || label.trim() === "") return;
    setBusyProfileId("new");
    setFormFailure(undefined);
    try {
      const next = await client.create({
        expectedVersion: projection.version,
        providerKind: driver.providerKind,
        runtimeKind: driver.runtimeKind,
        label: label.trim(),
        accountHint: null,
        authenticationMethod: driver.authenticationMethods[0]!,
        driverId: driver.driverId,
      });
      setProjection(next);
      setLabel("");
      if (driver.authenticationMethods[0] === "apiKey") {
        // NFR-SEC-001: this explicit button opens native entry; no secret field
        // or key bytes cross the renderer. Keep the created account on cancel.
        try {
          const created = next.profiles.filter((profile) =>
            !projection.profiles.some(({ id }) => id === profile.id) &&
            profile.driverId === driver.driverId && profile.label === label.trim()
          );
          if (created.length !== 1) throw new Error("PROVIDER_PROFILE_MISSING");
          setProjection(await enrollApiKey(next, created[0]!));
        } catch {
          setFailure("Account created, but API-key setup was not completed. Use the account actions below to finish setup.");
        }
      }
    } catch {
      setFormFailure("The provider profile could not be created.");
    } finally {
      setBusyProfileId(undefined);
    }
  };

  /** Create or rotate the native secret, attach its opaque vault coordinates and ask the service to verify that profile. */
  const enrollApiKey = async (current: ProviderAccountProjection, profile: ProviderProfile) => {
    const receipt = profile.credentialRef === undefined
      ? await keychain.beginSecureEntry({
          provider: profile.providerKind,
          connectionLabel: profile.label,
          confirmationId: crypto.randomUUID(),
        })
      : {
          credentialRef: profile.credentialRef,
          vaultVersion: await keychain.rotateSecureEntry({
            credentialRef: profile.credentialRef,
            expectedVaultVersion: profile.vaultVersion!,
            provider: profile.providerKind,
            connectionLabel: profile.label,
            confirmationId: crypto.randomUUID(),
          }).then(({ vaultVersion }) => vaultVersion),
        };
    const next = await client.attachCredential(
      profile, current.version, receipt.credentialRef, receipt.vaultVersion,
    );
    setProjection(next);
    return client.completeVerification(exactProfile(next, profile.id), next.version);
  };

  /** Refresh provider/model availability explicitly while preserving the last projection on failure. */
  const refreshProviders = async () => {
    if (refreshing || busyProfileId !== undefined) return;
    setRefreshing(true);
    setFailure(undefined);
    try {
      setProjection(await client.refresh());
    } catch {
      setFailure(projection === undefined ? "Provider availability could not be refreshed. Select Refresh to try again."
        : "Provider availability could not be refreshed. The last observation is still shown.");
    } finally {
      setRefreshing(false);
    }
  };

  const canAddAccount = drivers.length > 0 || apiAccountsAvailable;
  const accountForm = !canAddAccount || !addingAccount ? null : (
    <form id={accountFormId} aria-label="Add provider account" className="factory-settings__provider-form" onSubmit={(event) => { event.preventDefault(); void createProfile(); }}>
      <p className="factory-settings__provider-form-intro">{api !== undefined
        ? "Check the base URL. You’ll enter your key in a secure prompt, then Orchestra will test it and list the models."
        : usesApiKey
        ? "You’ll enter your API key in a separate secure prompt."
        : "Name this account, then sign in through the provider."}</p>
      <label>
        Provider
        {/* ADR-411: a key saved for an account not added yet stays with that API until Try again or Cancel. */}
        <select value={driverId} disabled={busyProfileId !== undefined || apiKey !== undefined} onChange={(event) => {
          choose(event.target.value);
          setApiProgress(undefined);
        }}>
          {drivers.map((driver) => <option key={driver.driverId} value={driver.driverId}>{driver.displayName}</option>)}
          {apiAccountsAvailable && <optgroup label="OpenAI-compatible APIs">
            {OPENAI_COMPATIBLE_APIS.map((preset) => <option key={preset.id} value={openAiCompatibleApiChoice(preset.id)}>{preset.name}</option>)}
            <option value={OTHER_OPENAI_COMPATIBLE_API}>Other OpenAI-compatible API</option>
          </optgroup>}
        </select>
      </label>
      <label>
        Account name
        <input value={label} maxLength={128} disabled={busyProfileId !== undefined}
          placeholder="e.g. Personal account" onChange={(event) => setLabel(event.target.value)} autoComplete="off" />
      </label>
      {api !== undefined && <label>
        API base URL
        <input type="url" value={apiBaseUrl} maxLength={2048} disabled={busyProfileId !== undefined}
          placeholder="https://api.example.com/v1" onChange={(event) => setApiBaseUrl(event.target.value)} autoComplete="off" />
      </label>}
      {formFailure !== undefined && <p className="factory-settings__provider-status" role="alert">{formFailure}</p>}
      <button type="submit" className="factory-settings__provider-primary"
        disabled={projection === undefined || label.trim() === "" || busyProfileId !== undefined || (api !== undefined && apiBaseUrl.trim() === "")}>
        {busyProfileId === "new" ? (api === undefined ? "Connecting…" : apiProgress?.phase === "test" ? "Testing…" : "Waiting for your key…")
          : apiKey !== undefined ? "Try again" : usesApiKey ? "Add account & API key" : "Add account"}
      </button>
      {apiKey !== undefined && <>
        <button type="button" disabled={busyProfileId !== undefined} onClick={() => void replaceApiKey()}>Replace key</button>
        <button type="button" disabled={busyProfileId !== undefined} onClick={() => void discardApiKey()}>Cancel</button>
      </>}
      {apiProgress !== undefined && <ApiAccountSteps progress={apiProgress} />}
    </form>
  );

  return (
    <section className="factory-settings__providers" aria-labelledby="settings-provider-accounts-title">
      <header className="factory-settings__provider-header">
        <h3 id="settings-provider-accounts-title">Available providers</h3>
        <button
          type="button"
          disabled={loading || refreshing || busyProfileId !== undefined}
          aria-busy={refreshing}
          onClick={() => void refreshProviders()}
        >
          <FactoryIcon name="refresh" size={15} />
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      {refreshing && <p className="factory-settings__provider-status" role="status">
        Refreshing provider availability and model lists… Saved settings remain available.
      </p>}
      {failure !== undefined && <p className="factory-settings__provider-status" role="alert">{failure}</p>}
      {projection === undefined && loading ? (
        <p className="factory-settings__provider-status" role="status">Loading saved providers…</p>
      ) : projection === undefined ? null : (
        <>
          <div ref={providerList} className="factory-settings__provider-list" aria-label="Available AI providers">
            <SettingsApiAccounts client={client} keychain={keychain} projection={projection} busy={busyProfileId !== undefined}
              onBusy={busy => setBusyProfileId(busy ? "api-accounts" : undefined)} onChange={setProjection}
              {...(newApiAccountId === undefined ? {} : { newProfileId: newApiAccountId })} />
            <SettingsLocalAgents client={client} keychain={keychain} projection={projection} busy={busyProfileId !== undefined}
              onBusy={busy => setBusyProfileId(busy ? "local" : undefined)} onChange={setProjection} />
            {(projection.runtimes ?? projection.launchability).filter(({ runtimeKind }) => isVisibleProviderRuntime(runtimeKind) && runtimeKind !== "custom-api").map((provider) => (
              <article className="factory-settings__provider-card" key={provider.runtimeKind} data-provider={provider.runtimeKind}>
                <details className="factory-settings__provider-row" onToggle={(event) => {
                  if (provider.runtimeKind === "openrouter-api" && event.target === event.currentTarget) setOpenRouterExpanded(event.currentTarget.open);
                }}>
                  <summary className="factory-settings__provider-card-heading">
                    <h4>{provider.displayName}</h4>
                    <ProviderAvailability provider={provider} refreshing={refreshing} />
                    <span className="factory-settings__provider-chevron" aria-hidden="true">›</span>
                  </summary>
                  <div className="factory-settings__provider-details">
                    {provider.runtimeKind === "ollama-local" && <p>Choose from installed local and cloud models. Cloud models use your existing Ollama sign-in and do not need a local download. Check the models you want available for agents, then save.</p>}
                    {"statusDetail" in provider && provider.statusDetail && <p>{provider.statusDetail}</p>}
                    {("discoveryState" in provider && provider.discoveryState !== undefined && provider.discoveryState !== "checked") || (provider.runtimeKind === "ollama-local" && provider.reason === "readyForAgents") ? null : <p>{provider.runtimeKind === "github-copilot-cli" && provider.reason === "runtimeNotInstalled"
                      ? "Install GitHub Copilot and sign in, then refresh."
                      : provider.runtimeKind === "muse-code-cli" && provider.reason === "runtimeNotInstalled"
                        ? "Install Muse Code and sign in, then refresh."
                        : provider.runtimeKind === "muse-code-cli" && provider.reason === "providerSignInRequired"
                          ? "Finish sign-in in Muse Code, then refresh."
                          : "signIn" in provider && provider.signIn !== undefined && provider.reason === "providerSignInRequired"
                            ? `Sign in to use ${provider.displayName} with agents. The sign-in opens in your browser.`
                            : launchabilityGuidance(provider.reason)}</p>}
                    {"signIn" in provider && provider.signIn !== undefined && (
                      <AgentSignInControls runtime={provider as ProviderRuntime} client={client} busy={busyProfileId !== undefined}
                        onBusy={(busy) => setBusyProfileId(busy ? `sign-in:${provider.runtimeKind}` : undefined)} onChange={setProjection} />
                    )}
                    {"planUsage" in provider && provider.planUsage !== undefined && (
                      <PlanUsageMeters name={provider.displayName} usage={provider.planUsage} />
                    )}
                    {"apiAccount" in provider && provider.apiAccount !== undefined && (
                      <AgentApiAccount runtime={provider as ProviderRuntime} client={client} busy={busyProfileId !== undefined}
                        onBusy={(busy) => setBusyProfileId(busy ? `sign-in:${provider.runtimeKind}:api` : undefined)} onChange={setProjection} />
                    )}
                    {"models" in provider && <ProviderCapabilities runtime={provider as ProviderRuntime} client={client}
                      version={projection.version} disabled={refreshing || busyProfileId !== undefined} />}
                    <details className="factory-settings__provider-connection">
                    <summary>Connection details</summary>
                    {provider.runtimeKind === "ollama-local" && <p>OpenCode via ACP</p>}
                    <div className="factory-settings__provider-facts">
                      {provider.runtimeVersion !== undefined && <span>Runtime {provider.runtimeVersion}</span>}
                      {"profileRequired" in provider && <span>{provider.profileRequired
                        ? `${provider.readyProfileIds.length} ready account${provider.readyProfileIds.length === 1 ? "" : "s"}`
                        : "Provider-owned session"}</span>}
                      {!("discoveryState" in provider && provider.discoveryState !== undefined && provider.discoveryState !== "checked") && <time dateTime={provider.observedAt}>Checked {provider.observedAt}</time>}
                    </div>
                    </details>
                    {provider.runtimeKind === "openrouter-api" && "models" in provider && provider.preferences === undefined && (
                      <OpenRouterModelBrowser client={client} active={openRouterExpanded} refreshKey={provider.observedAt} />
                    )}
                    {"preferences" in provider && provider.preferences !== undefined && (
                      <ProviderModelEditor key={provider.runtimeKind} runtime={provider as ProviderRuntime} client={client} browserActive={openRouterExpanded}
                        profiles={profiles}
                        busy={busyProfileId !== undefined} onSave={saveModelPreferences} onResetDraft={() => setFailure(undefined)} />
                    )}
                    {"category" in provider && provider.category === "local" && provider.preferences === undefined && (
                      <ul className="factory-settings__provider-local-models" aria-label={`${provider.displayName} models`}>
                        {(provider as ProviderRuntime).models.map((model) => <li key={model.id}>
                          <span className="factory-settings__provider-model-name">{model.label}</span>
                          {model.hosting !== undefined && <small className="factory-model-hosting">{model.hosting === "cloud" ? "Cloud" : "Local"}</small>}
                          {provider.runtimeKind !== "ollama-local" && <><ModelBenchmarkBadge /><small>{model.enabled ? "Admitted" : "Qualification required"}</small></>}
                          {model.statusDetail && <small>{model.statusDetail}</small>}
                          {provider.runtimeKind !== "ollama-local" && <ModelMetricsButton label={model.label} />}
                        </li>)}
                      </ul>
                    )}
                  </div>
                </details>
              </article>
            ))}
          </div>

          {(canAddAccount || profiles.length > 0) && (
            <header className="factory-settings__provider-header">
              <h3>Provider accounts</h3>
              {canAddAccount && <button type="button"
                aria-expanded={addingAccount} aria-controls={addingAccount ? accountFormId : undefined}
                disabled={busyProfileId === "new" || apiKey !== undefined}
                onClick={() => setAddingAccount((open) => !open)}>
                <FactoryIcon name={addingAccount ? "minus" : "plus"} size={15} />
                {addingAccount ? "Hide form" : "Add account"}
              </button>}
            </header>
          )}
          {accountForm}
          {canAddAccount && profiles.length === 0 && !addingAccount && (
            <p className="factory-settings__provider-status">Add an API account here or open a provider above to sign in.</p>
          )}
          {profiles.length > 0 && (
            <ul className="factory-settings__provider-profiles" aria-label="Provider profiles">
              {profiles.map((profile) => {
                const driver = projection.drivers.find(({ driverId: id }) => id === profile.driverId);
                const busy = busyProfileId !== undefined;
                return (
                  <li key={profile.id}>
                    <header className="factory-settings__account-heading">
                      <h4>{profile.label}</h4>
                      <span role="status" data-state={profile.state}>{ACCOUNT_STATUS[profile.state]}</span>
                    </header>
                    <p>{driver?.displayName ?? profile.providerKind} · {AUTH_METHOD[profile.authenticationMethod]} · {profile.referenceCount} agent configuration{profile.referenceCount === 1 ? "" : "s"}</p>
                    {profile.authenticationMethod === "apiKey" && profile.verificationCode !== undefined && (
                      <p role="status">{PROVIDER_VERIFICATION_MESSAGES[profile.verificationCode]}</p>
                    )}
                    <details className="factory-settings__provider-connection">
                      <summary>Account details</summary>
                      <p>{profile.state} — {profile.reason}</p>
                      {profile.runtimeVersion !== undefined && <p>Runtime {profile.runtimeVersion}</p>}
                      {profile.verificationCode !== undefined && <code>{profile.verificationCode}</code>}
                    </details>
                    <div role="group" aria-label={`Actions for ${profile.label}`}>
                      {profile.availableActions.includes("verify") && (
                        <button disabled={busy} aria-busy={busyProfileId === profile.id}
                          onClick={() => void perform(profile.id, (current, exact) => completeVerification(client, current, exact))}>
                          {profile.authenticationMethod === "apiKey" ? (busyProfileId === profile.id ? "Testing…" : "Test API key") : "Verify"}
                        </button>
                      )}
                      {profile.authenticationMethod === "apiKey" && (
                        <button disabled={busy} onClick={() => void perform(profile.id, enrollApiKey)}>{profile.credentialRef === undefined ? "Add API key" : "Rotate API key"}</button>
                      )}
                      {profile.availableActions.includes("cancel") && (
                        // ADR-419: a sign-in session saved before the agents signed in through their connectors ends here.
                        <button disabled={busy} onClick={() => void perform(profile.id, (current, exact) => client.cancelLogin(exact, current.version))}>
                          Cancel sign-in
                        </button>
                      )}
                      {profile.availableActions.includes("disconnect") && profile.authenticationMethod === "apiKey" && (
                        <button disabled={busy} onClick={() => void perform(profile.id, async (current, exact) => {
                          if (exact.credentialRef === undefined || exact.vaultVersion === undefined) {
                            throw new Error("PROVIDER_CREDENTIAL_MISSING");
                          }
                          await keychain.delete({
                            credentialRef: exact.credentialRef,
                            expectedVaultVersion: exact.vaultVersion,
                            connectionLabel: exact.label,
                            confirmationId: crypto.randomUUID(),
                          });
                          return client.disconnect(exact, current.version);
                        })}>Disconnect</button>
                      )}
                      {profile.availableActions.includes("remove") && (
                        <button disabled={busy} onClick={() => void perform(profile.id, (current, exact) => client.remove(exact, current.version))}>Remove</button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <details className="factory-settings__provider-optional">
            <summary>Optional benchmarks</summary>
            <p>Benchmark results are informational. Ollama models can be selected and run without a benchmark.</p>
            <ModelBenchmarkNote />
          </details>
        </>
      )}
    </section>
  );
}

/** Maintain a dirty model shortlist/default draft across catalog refreshes and save it only through the supplied service callback. */
function ProviderModelEditor({ runtime, busy, onSave, onResetDraft, client, browserActive, profiles }: {
  readonly runtime: ProviderRuntime;
  readonly busy: boolean;
  readonly client: ProviderAccountClientPort;
  readonly browserActive: boolean;
  readonly profiles: readonly ProviderProfile[];
  readonly onSave: (preferences: ProviderModelPreferences, baseline: ProviderModelPreferences) => Promise<boolean>;
  readonly onResetDraft: () => void;
}) {
  /** Remove explicitly unavailable saved models only after usable discovery, preserving choices during failed refreshes. */
  const cleanPreferences = (preferences: ProviderModelPreferences): ProviderModelPreferences => {
    // A failed refresh cannot establish that a saved model has disappeared.
    if (runtime.modelCatalog?.state === "failed" || (runtime.category === "local" && runtime.state !== "ready")) return preferences;
    const enabledModelIds = preferences.enabledModelIds.filter((id) => !runtime.models.some((model) => model.id === id && model.available === false));
    return { ...preferences, enabledModelIds, defaultModelId: enabledModelIds.includes(preferences.defaultModelId) ? preferences.defaultModelId : "" };
  };
  const [rawDraft, setDraft] = useState(runtime.preferences!);
  const [baseline, setBaseline] = useState(runtime.preferences!);
  const draft = cleanPreferences(rawDraft);
  const [saved, setSaved] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const shortlist = runtime.runtimeKind === "ollama-local" || runtime.runtimeKind === "openrouter-api";
  const [dirty, setDirty] = useState(false);

  const savedPreferences = JSON.stringify(cleanPreferences(runtime.preferences!));
  useEffect(() => { if (!dirty) {
    setDraft(JSON.parse(savedPreferences) as ProviderModelPreferences);
    setBaseline(runtime.preferences!);
  } }, [savedPreferences, dirty]);
  const models: ProviderRuntime["models"] = [...runtime.models,
    ...draft.enabledModelIds.filter((id) => !runtime.models.some((model) => model.id === id))
      .map((id) => ({ id, label: id, available: false, enabled: false, isDefault: false }))];
  const changed = draft.defaultModelId !== runtime.preferences!.defaultModelId ||
    (draft.imageModelId ?? "") !== (runtime.preferences!.imageModelId ?? "") ||
    (draft.imageProviderProfileId ?? "") !== (runtime.preferences!.imageProviderProfileId ?? "") ||
    models.some(({ id }) => draft.enabledModelIds.includes(id) !== runtime.preferences!.enabledModelIds.includes(id));
  const validDefault = shortlist && draft.defaultModelId === "" || models.some((model) => model.id === draft.defaultModelId && model.available !== false && draft.enabledModelIds.includes(model.id));
  const validImage = runtime.runtimeKind !== "openrouter-api" || Boolean(draft.imageModelId) === Boolean(draft.imageProviderProfileId);
  /** Mark the edited preferences unsaved so a refreshed projection does not overwrite the human’s draft. */
  const updateDraft = (next: ProviderModelPreferences) => { setSaved(false); setDirty(true); setDraft(next); };
  /** Add or remove the exact model ID in the local enabled-model shortlist. */
  const toggleModel = (id: string, checked: boolean) => updateDraft({ ...draft,
    enabledModelIds: checked ? [...new Set([...draft.enabledModelIds, id])] : draft.enabledModelIds.filter((enabled) => enabled !== id) });
  /** Submit the current draft and clear its dirty flag only when the save callback reports success. */
  const saveModels = () => void onSave(draft, baseline).then((success) => {
    setSaved(success);
    setSaveFailed(!success);
    if (success) setDirty(false);
  });
  const defaultOptions = [...(shortlist ? [["", "Choose per agent"] as const] : []), ...models.filter(({ id, available }) => draft.enabledModelIds.includes(id) && available !== false).map((model) => [model.id, model.label] as const)];
  return <section className="factory-settings__provider-models" aria-label={`${runtime.displayName} model preferences`}>
    <h5>Models and default</h5>
    {runtime.modelCatalog !== undefined && <>
      {runtime.modelCatalog?.observedAt !== undefined && <p><time dateTime={runtime.modelCatalog.observedAt}>Model list refreshed and saved {runtime.modelCatalog.observedAt}</time></p>}
      {runtime.modelCatalog?.state === "failed" && <p role="alert">{runtime.modelCatalog.reasonCode === "MODEL_DISCOVERY_UNAVAILABLE"
        ? `${runtime.displayName} model discovery is unavailable. Check the installation, then refresh.`
        : `${runtime.displayName}’s model list could not be refreshed. Check the connection and provider sign-in, then try again.`} Saved selections and the last available list are retained.</p>}
      </>}
      {runtime.runtimeKind === "claude-code-cli" && <p>Includes Claude’s published models and installed runtime choices. Your exact selection is used; Claude reports any account or usage restrictions when you run it.</p>}
    <fieldset disabled={busy}>
      <legend>Models available for new {runtime.displayName} selections</legend>
      {shortlist && <div className="factory-settings__provider-selection-actions">
        <span>{draft.enabledModelIds.length} selected</span>
        <button type="button" onClick={() => updateDraft({ ...draft, enabledModelIds: models.filter((model) => model.available !== false || draft.enabledModelIds.includes(model.id)).map(({ id }) => id) })}>Select all</button>
        <button type="button" onClick={() => updateDraft({ ...draft, enabledModelIds: [], defaultModelId: "" })}>Clear selection</button>
        <button type="button" disabled={(!changed && !dirty) || !validDefault || !validImage} onClick={saveModels}>Save models</button>
      </div>}
      {runtime.runtimeKind === "openrouter-api" ? <OpenRouterModelBrowser client={client} active={browserActive} refreshKey={runtime.observedAt}
        selection={{ enabledModelIds: draft.enabledModelIds, defaultModelId: draft.defaultModelId, onToggle: toggleModel }} /> : <div className="factory-settings__provider-model-options">
      {models.filter((model) => model.available !== false).map((model) => <div className="factory-settings__provider-model-bubble" key={model.id}
        data-selected={draft.enabledModelIds.includes(model.id)}>
        <label className="factory-settings__provider-model-option"
        data-selected={draft.enabledModelIds.includes(model.id)}>
        <input type="checkbox" checked={draft.enabledModelIds.includes(model.id)}
          disabled={draft.defaultModelId === model.id} aria-label={model.label}
          onChange={(event) => toggleModel(model.id, event.target.checked)} />
        <span className="factory-settings__provider-model-check" aria-hidden="true">{draft.enabledModelIds.includes(model.id) ? "✓" : "+"}</span>
        <span>{model.label}</span>
        {model.hosting !== undefined && <small className="factory-model-hosting">{model.hosting === "cloud" ? "Cloud" : "Local"}</small>}
        {!shortlist && <ModelBenchmarkBadge {...(model.benchmark === undefined ? {} : { benchmark: model.benchmark })} providerSelected={model.id === "" || model.id === "auto" || model.id === "default"} />}
        {draft.defaultModelId === model.id && <small className="factory-settings__provider-model-default-badge">Default</small>}
      </label>
      {!shortlist && <ModelMetricsButton label={model.label} {...(model.benchmark === undefined ? {} : { benchmark: model.benchmark })}
        {...(model.metrics === undefined ? {} : { metrics: model.metrics })} providerSelected={model.id === "" || model.id === "auto" || model.id === "default"} />}
      </div>)}
      </div>}
      {runtime.runtimeKind === "openrouter-api" ? <label>Default for new selections
        <select aria-label={`Default model for ${runtime.displayName}`} value={draft.defaultModelId} onChange={(event) => updateDraft({ ...draft, defaultModelId: event.target.value })}>
          {defaultOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label> : <ChoiceChips label="Default for new selections" accessibleLabel={`Default model for ${runtime.displayName}`}
        value={draft.defaultModelId} disabled={busy}
        options={defaultOptions}
        onChange={(value) => updateDraft({ ...draft, defaultModelId: value })} />}
      {runtime.runtimeKind === "openrouter-api" && <label>Image generation model
        <input type="text" value={draft.imageModelId ?? ""} maxLength={128}
          placeholder="e.g. google/gemini-3.1-flash-image"
          onChange={(event) => updateDraft({ ...draft, imageModelId: event.target.value.trim() })} />
        <small>Exact OpenRouter image model ID. Leave blank to disable the project agent image tool. The agent model remains separate.</small>
      </label>}
      {runtime.runtimeKind === "openrouter-api" && <label>Image generation account
        <select aria-label="OpenRouter account for image generation" value={draft.imageProviderProfileId ?? ""}
          onChange={(event) => updateDraft({ ...draft, imageProviderProfileId: event.target.value })}>
          <option value="">Choose an account</option>
          {profiles.filter((profile) => profile.runtimeKind === "openrouter-api").map((profile) =>
            <option key={profile.id} value={profile.id}>{profile.label}</option>)}
        </select>
      </label>}
      {!validImage && <p role="alert">Choose both an image model and an OpenRouter account, or clear both to disable image generation.</p>}
      <p>{shortlist ? "Save checked models to make them available for new agent selections. Existing agents keep their assigned models." : "Choose another default before disabling the current one. Enabling a model does not launch an agent."}</p>
      {!validDefault && <p>Choose an available default before saving. Existing agents keep their assigned models.</p>}
      {models.some((model) => model.available === false) && <p>Stale IDs are hidden. Save models to remove them from your saved list.</p>}
      {!shortlist && <button type="button" disabled={!changed || !validDefault} onClick={saveModels}>Save models</button>}
      {saveFailed && <button type="button" onClick={() => {
        setDraft(cleanPreferences(runtime.preferences!)); setBaseline(runtime.preferences!);
        setDirty(false); setSaved(false); setSaveFailed(false); onResetDraft();
      }}>Use saved choices</button>}
      {saved && !changed && <p role="status">Model preferences saved.</p>}
    </fieldset>
  </section>;
}

/** Find the same profile in a returned projection or fail rather than selecting another account. */
function exactProfile(projection: ProviderAccountProjection, profileId: string): ProviderProfile {
  const profile = projection.profiles.find(({ id }) => id === profileId);
  if (profile === undefined) throw new Error("PROVIDER_PROFILE_MISSING");
  return profile;
}


/** Start verification against the current version, then complete it using the returned profile and version. */
async function completeVerification(
  client: ProviderAccountClientPort,
  current: ProviderAccountProjection,
  profile: ProviderProfile,
): Promise<ProviderAccountProjection> {
  const verifying = await client.startVerification(profile, current.version);
  return client.completeVerification(exactProfile(verifying, profile.id), verifying.version);
}

/** A previous check's result must not color a pending check as ready or failed. */
function ProviderAvailability({ provider, refreshing }: { provider: ProviderRuntime | ProviderLaunchability; refreshing: boolean }) {
  const discovery = "discoveryState" in provider ? provider.discoveryState : undefined;
  if (discovery === "checking" || discovery === "notChecked") {
    return <strong data-state="pending">{refreshing || discovery === "checking" ? "Checking…" : "Not checked yet"}</strong>;
  }
  const label = provider.runtimeKind === "ollama-local" && provider.state === "ready" ? "Connected" : launchabilityLabel(provider.state);
  return <strong data-state={provider.state}>{label}</strong>;
}

/** Render the service’s launchability state without promoting it to an active agent session. */
function launchabilityLabel(
  state: ProviderAccountProjection["launchability"][number]["state"],
): string {
  switch (state) {
    case "ready": return "Ready for agents";
    case "actionRequired": return "Action required";
    case "notInstalled": return "Not installed";
    case "temporarilyUnavailable": return "Temporarily unavailable";
    case "qualificationRequired": return "Qualification required";
  }
}

/** Explain the projected provider obstacle while leaving account and model selection to the human. */
function launchabilityGuidance(
  reason: ProviderAccountProjection["launchability"][number]["reason"],
): string {
  switch (reason) {
    case "readyForAgents":
      return "This provider is ready to use in Team setup.";
    case "providerSignInRequired":
      return "Sign in with this provider, then select Refresh.";
    case "apiKeyRequired":
      return "Select Add account below and enter your API key in the secure prompt.";
    case "profileVerificationRequired":
      return "Verify the account below or sign in again.";
    case "runtimeNotInstalled":
      return "Install the required agent tools, then select Refresh.";
    case "runtimeUnavailable":
      return "The installed runtime or managed backend is currently unavailable.";
    case "runtimeQualificationRequired":
      return "This installed runtime or model has not passed the required launch qualification.";
    case "authenticationExpired":
      return "Sign in again or update your API key.";
    case "providerRateLimited":
      return "The provider is rate limited or out of quota. Retry later or update the account.";
    case "providerUnavailable":
      return "The provider or network is temporarily unavailable. Refresh when connectivity returns.";
  }
}

export const SettingsProviderAccounts = memo(SettingsProviderAccountsView);
