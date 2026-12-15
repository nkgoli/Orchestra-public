/** Provider account settings, authentication state and model discovery projection. Durable profile choices, last successful catalogs and opaque credential references stay separate from current runtime failures. */

import {
  normalizeCustomModelUrl, refreshCustomProviderProfile, localModelEndpointKey, customEndpointLocation,
  type CustomEndpointLocation, type CustomModelEndpoint,
  PROVIDER_ACCOUNT_EVENT_SCHEMA,
  ProviderAccountInvariantError,
  applyProviderAccountTransition,
  attachProviderCredential,
  cancelProviderLogin,
  createProviderProfile,
  disconnectProviderProfile,
  finishProviderVerification,
  markProviderLoginAwaitingHuman,
  providerAccountPayload,
  providerAccountRegistryId,
  providerAccountTransition,
  validateProviderModelCatalogs,
  removeProviderProfile,
  startProviderLogin,
  startProviderVerification,
  type ProviderAccountAction,
  type ProviderAccountRegistryState,
  type ProviderAccountTransition,
  type ProviderAuthenticationMethod,
  type ProviderKind,
  type ProviderProfile,
  type ProviderProfileRemoval,
  type ProviderRuntimeKind,
  type ProviderModelCatalogSnapshot,
  PROVIDER_MODEL_CATALOG,
  LIVE_MODEL_RUNTIME_KINDS,
  usesLiveModelCatalog,
  usesModelShortlist,
  defaultProviderModelPreferences,
  validateProviderModelPreferences,
  providerModelLabel,
  type ProviderModelPreferences,
} from "../domain/index.js";
import type {
  AgentSignInAccount,
  AgentSignInRuntimeKind,
  AppendDomainEventResult,
  CodingAgentReadinessObservation,
  CodingAgentReadinessPort,
  CodingAgentModelDiscoveryKind,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  ProviderAuthDriverDescriptor,
  ProviderAuthDriverObservation,
  ProviderAuthDriverPort,
} from "../ports/index.js";

import type { PlanUsageObservation } from "../domain/index.js";
import type { AgentSignInAccountState, AgentSignInService, AgentSignInStatus } from "./agent-sign-in-service.js";
import { providerModelBenchmark, type ProviderModelBenchmark } from "./provider-model-benchmarks.js";
import { providerModelMetrics, type ProviderModelMetrics } from "./provider-model-metrics.js";
import { projectAdvertisedModels, validateAdvertisedModels, type ProviderModelCatalogObservation } from "./provider-model-catalog.js";
import type { ProviderModelBrowserPort, ProviderModelBrowseQuery, ProviderModelBrowsePage } from "../ports/index.js";

const AUTH_SESSION_TTL_MS = 15 * 60 * 1_000;

export interface ProviderRuntimeProjection {
  readonly discoveryState?: "notChecked" | "checking" | "checked";
  readonly runtimeKind: string;
  readonly displayName: string;
  readonly category: "api" | "acp" | "local";
  readonly state: ProviderLaunchabilityState;
  readonly reason: ProviderLaunchabilityReason;
  readonly observedAt: string;
  readonly runtimeVersion?: string;
  readonly statusDetail?: string;
  readonly models: readonly { readonly id: string; readonly label: string; readonly providerProfileId?: string; readonly statusDetail?: string; readonly hosting?: "local" | "cloud"; readonly enabled: boolean; readonly isDefault: boolean; readonly available?: boolean; readonly benchmark?: ProviderModelBenchmark; readonly metrics?: ProviderModelMetrics }[];
  readonly preferences?: ProviderModelPreferences;
  readonly modelCatalog?: Omit<ProviderModelCatalogObservation, "models">;
  /** ADR-419: the agent's own sign-in, on the agents whose ACP connectors sign in. */
  readonly signIn?: ProviderRuntimeSignInProjection;
  /** ADR-496: Claude Code's separate Anthropic API sign-in, for profiles billed to the API. */
  readonly apiAccount?: ProviderRuntimeApiAccountProjection;
  /** ADR-496: the agent's subscription usage windows as its own account last reported them. */
  readonly planUsage?: PlanUsageObservation;
}

/** ADR-496: where the separate API account stands and what its card may do now. */
export interface ProviderRuntimeApiAccountProjection {
  readonly state: AgentSignInAccountState;
  readonly signIn: ProviderRuntimeSignInProjection;
}

/** ADR-419: where the agent's sign-in stands and what the card may do now; the app renders it as given. */
export interface ProviderRuntimeSignInProjection extends AgentSignInStatus {
  readonly actions: readonly ("signIn" | "cancel" | "signOut")[];
}

const RUNTIME_CATALOG = [
  ["openrouter-api", "OpenRouter", "api"],
  ["codex-cli", "Codex", "acp"],
  ["claude-code-cli", "Claude Code", "acp"],
  ["github-copilot-cli", "GitHub Copilot", "acp"],
  ["muse-code-cli", "Muse Code", "acp"],
  ["ollama-local", "Ollama", "local"],
  ["custom-api", "OpenAI-compatible", "local"],
] as const;

export type ProviderProfileAction =
  | "signIn"
  | "resume"
  | "verify"
  | "reauthenticate"
  | "rotate"
  | "disconnect"
  | "remove"
  | "cancel";

export interface ProviderProfileProjection extends Omit<ProviderProfile, "customEndpoint"> {
  /** ADR-415: a user-added endpoint with where it runs, projected from its base URL and never stored. */
  readonly customEndpoint?: CustomModelEndpoint & { readonly location?: CustomEndpointLocation };
  readonly referenceCount: number;
  readonly availableActions: readonly ProviderProfileAction[];
}

export interface ProviderAccountProjection {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly version: number;
  readonly profiles: readonly ProviderProfileProjection[];
  readonly drivers: readonly ProviderAuthDriverDescriptor[];
  readonly launchability: readonly ProviderLaunchabilityProjection[];
  readonly runtimes: readonly ProviderRuntimeProjection[];
}

export type ProviderLaunchabilityState =
  | "ready"
  | "actionRequired"
  | "notInstalled"
  | "temporarilyUnavailable"
  | "qualificationRequired";

export type ProviderLaunchabilityReason =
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

export interface ProviderLaunchabilityProjection {
  readonly driverId: string;
  readonly providerKind: ProviderKind;
  readonly runtimeKind: ProviderRuntimeKind;
  readonly displayName: string;
  readonly state: ProviderLaunchabilityState;
  readonly reason: ProviderLaunchabilityReason;
  readonly observedAt: string;
  readonly runtimeVersion?: string;
  readonly profileRequired: boolean;
  readonly readyProfileIds: readonly string[];
}

export interface ProviderExecutionCredentialBinding {
  readonly providerProfileId: string;
  readonly credentialRef: string;
  readonly vaultVersion: number;
  readonly profileRevision: number;
}

export interface ProviderAccountAuthority {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly actorId: string;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

export interface ProviderAccountCommand {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}

export interface ProviderProfileCommand extends ProviderAccountCommand {
  readonly providerProfileId: string;
  readonly expectedProfileRevision: number;
}

export interface ProviderAccountServiceDependencies {
  readonly customModels?: import("../ports/index.js").CustomModelDiscoveryPort;
  readonly modelBrowser?: ProviderModelBrowserPort;
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (value: string) => string;
  readonly profileIds: IdGeneratorPort;
  readonly sessionIds: IdGeneratorPort;
  readonly drivers: ProviderAuthDriverPort;
  readonly readiness: CodingAgentReadinessPort;
  readonly referenceCount: (providerProfileId: string) => Promise<number>;
  /** ADR-294: a failed model refresh is recorded by runtime and reason code, never with model output. */
  readonly diagnostics?: import("../ports/index.js").OperationalDiagnosticsPort;
  /** ADR-419: sign-in and sign-out through the agents' own ACP connectors; absent, the cards offer neither. */
  readonly agentSignIn?: AgentSignInService;
  /** ADR-496: the plan usage windows agents' own accounts last reported during their turns. */
  readonly planUsage?: { read(runtimeKind: string): PlanUsageObservation | undefined };
}

export interface ProviderAccountCommandResult {
  readonly append: AppendDomainEventResult;
  readonly registry: ProviderAccountRegistryState;
  readonly profile: ProviderProfile;
}

export interface ProviderAccountRemovalResult {
  readonly append: AppendDomainEventResult;
  readonly registry: ProviderAccountRegistryState;
  readonly removal: ProviderProfileRemoval;
}

/** Report missing subject registries or exact provider profiles. */
export class ProviderAccountNotFoundError extends Error {
  override readonly name = "ProviderAccountNotFoundError";
}

/** Report stale profile/registry versions, referenced-profile restrictions and incompatible replay receipts. */
export class ProviderAccountConflictError extends Error {
  override readonly name = "ProviderAccountConflictError";
}

/** Report unavailable or unqualified provider drivers and invalid custom endpoint bindings. */
export class ProviderAccountDriverError extends Error {
  override readonly name = "ProviderAccountDriverError";
}

/** Persist subject-owned provider profiles and model choices while projecting runtime discovery, authentication and execution failure observations. */
export class ProviderAccountService {
  readonly #deps: ProviderAccountServiceDependencies;
  readonly #modelCatalogs = new Map<string, ProviderModelCatalogObservation>();
  readonly #modelRefreshes = new Map<string, Promise<ProviderModelCatalogObservation>>();
  readonly #launchability = new Map<string, ProviderLaunchabilitySnapshot>();
  readonly #launchabilityRefresh = new Map<
    string,
    Promise<ProviderLaunchabilitySnapshot>
  >();
  readonly #profileObservationUpdates = new Map<string, Map<string, ProviderAuthDriverObservation>>();
  readonly #executionFailures = new Map<string, ProviderExecutionFailure>();
  readonly #executionRechecks = new Map<string, Promise<boolean>>();
  readonly #nativeExecutionProbes = new Map<ProviderRuntimeKind, {
    readonly failure: ProviderExecutionFailure;
    readonly probe: Promise<readonly CodingAgentReadinessObservation[]>;
  }>();
  #readinessPublication = 0;

  /** Keep published readiness current and refresh loaded model lists on an installation change. */
  constructor(dependencies: ProviderAccountServiceDependencies) {
    this.#deps = dependencies;
    dependencies.readiness.subscribe?.((observations, changedInstallation) => {
      this.#readinessPublication += 1;
      // Resume and recovery can replace a CLI outside Settings. Refresh only
      // loaded lists in memory. An explicit Settings refresh joins the same
      // operation and persists its result under the requesting user's authority.
      if (changedInstallation !== undefined) {
        for (const key of this.#modelCatalogs.keys()) {
          if (key.endsWith("\0" + changedInstallation)) void this.#refreshCatalog(key, changedInstallation);
        }
      }
      const observedAt = this.#deps.clock.now();
      // ADR-141: discovery may settle after the first lazy read. Consume only
      // published runtime facts; retain exact profile checks and failure fences.
      for (const [key, cached] of this.#launchability) {
        this.#launchability.set(key, {
          ...cached,
          observations: structuredClone(observations),
          observedAt,
        });
      }
    });
  }

  /** Replay the subject’s provider registry within its tenant, preserving absence before the first profile or preference change. */
  async load(
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
  ): Promise<ProviderAccountRegistryState | undefined> {
    const registryId = providerAccountRegistryId(authority.subjectId);
    const events = await this.#deps.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "provider_account_registry",
      aggregateId: registryId,
    });
    let state: ProviderAccountRegistryState | undefined;
    for (const event of events) {
      state = applyProviderAccountTransition(
        state,
        providerAccountTransition(event.payload),
        { registryId, ...authority },
      );
    }
    if (state?.modelCatalogs !== undefined) this.#restoreModelCatalogs(authority, state.modelCatalogs);
    return state;
  }

  /** Project current settings with optional cache-only readiness/catalog reads for a non-probing UI path. */
  async projection(authority: ProviderAccountAuthority, options?: { readonly cachedOnly: boolean }): Promise<ProviderAccountProjection> {
    return await this.#projection(authority, false, options?.cachedOnly ?? false);
  }

  /** Delegate provider-specific catalog browsing and stamp the returned page with server observation time. */
  async browseModels(query: ProviderModelBrowseQuery): Promise<ProviderModelBrowsePage> {
    if (this.#deps.modelBrowser === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
    return { ...await this.#deps.modelBrowser.browse(query), observedAt: this.#deps.clock.now() };
  }

  /** Refresh live model catalogs and provider availability for an explicit settings refresh. */
  async refreshProjection(
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountProjection> {
    const [state, drivers] = await Promise.all([this.load(authority), this.#deps.drivers.listDrivers()]);
    // Admit providers once, concurrently with catalogs joining the same selected preparation.
    await Promise.all([
      this.#providerAvailability(authority, drivers, state?.profiles ?? [], true),
      ...LIVE_MODEL_RUNTIME_KINDS.map((kind) => this.#modelCatalog(authority, kind, true)),
    ]);
    // ADR-496: read the separate API account again while Claude Code is installed; its state is the agent's own answer.
    const claude = this.#deps.readiness.snapshot().find((entry) => entry.runtimeKind === "claude-code-cli");
    if (claude !== undefined && claude.state !== "notInstalled" && this.#deps.agentSignIn?.supportsAccount("claude-code-cli", "anthropicApi")) {
      await this.#deps.agentSignIn.refreshAccount("claude-code-cli", "anthropicApi").catch(() => undefined);
    }
    await this.#persistSuccessfulModelCatalogs(authority);
    return await this.#projection(authority, false);
  }

  /** Remember only recognized bounded authentication, rate-limit or connection failures for the exact runtime/profile scope. */
  recordExecutionFailure(input: {
    readonly providerProfileId?: string | undefined;
    readonly runtimeKind: ProviderRuntimeKind;
    readonly reasonCode: string;
  }): void {
    const reason = executionFailureReason(input.reasonCode);
    if (reason === undefined) return;
    this.#executionFailures.set(executionFailureKey(input.runtimeKind, input.providerProfileId), {
      reason,
      observedAt: this.#deps.clock.now(),
    });
  }

  /**
   * ADR-419: start the agent's own sign-in through its ACP connector and return while it runs; the person finishes it
   * in their browser. Readiness and models refresh when it ends, before the card's sign-in state changes.
   */
  beginAgentSignIn(runtimeKind: string, authority: ProviderAccountAuthority, account?: string): void {
    const signIn = this.#agentSignIn(runtimeKind, account);
    signIn.begin(runtimeKind as AgentSignInRuntimeKind, () => this.refreshProjection(authority), account as AgentSignInAccount | undefined);
  }

  /** ADR-419: stop the agent's running sign-in; the card's state changes once its connector has stopped. */
  cancelAgentSignIn(runtimeKind: string, account?: string): void {
    this.#agentSignIn(runtimeKind, account).cancel(runtimeKind as AgentSignInRuntimeKind, account as AgentSignInAccount | undefined);
  }

  /** ADR-419: sign the agent out on this computer through its connector's ACP `logout`, then refresh readiness. */
  async signOutAgent(runtimeKind: string, authority: ProviderAccountAuthority, account?: string): Promise<void> {
    await this.#agentSignIn(runtimeKind, account).signOut(runtimeKind as AgentSignInRuntimeKind, () => this.refreshProjection(authority),
      account as AgentSignInAccount | undefined);
  }

  /** ADR-496: `account` names one of the agent's separate accounts; anything else is unavailable. */
  #agentSignIn(runtimeKind: string, account?: string): AgentSignInService {
    const service = this.#deps.agentSignIn;
    if (service === undefined || !service.supports(runtimeKind) ||
        (account !== undefined && !service.supportsAccount(runtimeKind, account))) {
      throw new ProviderAccountDriverError("AGENT_SIGN_IN_UNAVAILABLE");
    }
    return service;
  }

  /** ADR-496: the separate API account's card: Cancel while it signs in, Sign out when signed in, Sign in otherwise. */
  #apiAccountProjection(runtimeKind: string, installed: boolean): ProviderRuntimeApiAccountProjection | undefined {
    const service = this.#deps.agentSignIn;
    if (!installed || service === undefined || !service.supports(runtimeKind) || !service.supportsAccount(runtimeKind, "anthropicApi")) {
      return undefined;
    }
    const status = service.status(runtimeKind, "anthropicApi");
    const state = service.accountState(runtimeKind, "anthropicApi");
    const actions: ProviderRuntimeSignInProjection["actions"] = status.state === "inProgress"
      ? status.operation === "signIn" ? ["cancel"] : []
      : state === "signedIn" ? ["signOut"] : ["signIn"];
    return { state, signIn: { ...status, actions } };
  }

  /** The card's sign-in state and the one action that fits it: Cancel while signing in, Sign in when the agent asks, Sign out when ready. */
  #agentSignInProjection(runtimeKind: string, state: ProviderLaunchabilityState): ProviderRuntimeSignInProjection | undefined {
    const service = this.#deps.agentSignIn;
    if (service === undefined || !service.supports(runtimeKind)) return undefined;
    const status = service.status(runtimeKind);
    const actions: ProviderRuntimeSignInProjection["actions"] = status.state === "inProgress"
      ? status.operation === "signIn" ? ["cancel"] : []
      : state === "actionRequired" ? ["signIn"] : state === "ready" ? ["signOut"] : [];
    return { ...status, actions };
  }

  /** Combine registry actions, driver availability, model preferences and discovery observations without substituting the user’s selected profile. */
  async #projection(
    authority: ProviderAccountAuthority,
    forceRefresh: boolean,
    cachedOnly = false,
  ): Promise<ProviderAccountProjection> {
    const [state, drivers] = await Promise.all([
      this.load(authority),
      this.#deps.drivers.listDrivers(),
    ]);
    const registry = state ?? {
      id: providerAccountRegistryId(authority.subjectId),
      tenantId: authority.tenantId,
      subjectId: authority.subjectId,
      version: 0,
      profiles: [],
      removals: [],
    };
    const profiles = await Promise.all(registry.profiles.map(async (profile) => {
      const referenceCount = await this.#deps.referenceCount(profile.id);
      const driver = drivers.find(({ driverId }) => driverId === profile.driverId);
      const imageSelected = registry.modelPreferences?.some(({ imageProviderProfileId }) => imageProviderProfileId === profile.id) === true;
      // ADR-415: a user-added endpoint says where it runs, by the host rule of ADR-293's turn lock.
      const location = profile.customEndpoint === undefined ? undefined : customEndpointLocation(profile.customEndpoint.baseUrl);
      return {
        ...profile,
        ...(location === undefined ? {} : { customEndpoint: { ...profile.customEndpoint!, location } }),
        referenceCount,
        availableActions: availableActions(profile, driver, referenceCount, imageSelected),
      };
    }));
    const availability = await this.#providerAvailability(
      authority,
      drivers,
      registry.profiles,
      forceRefresh,
      cachedOnly,
    );
    const modelCatalogs = new Map<string, ProviderModelCatalogObservation | undefined>(await Promise.all(
      LIVE_MODEL_RUNTIME_KINDS.map(async (kind) => [kind, cachedOnly
        ? this.#modelCatalogs.get(`${authority.tenantId}\0${authority.subjectId}\0${kind}`)
        : await this.#modelCatalog(authority, kind, false)] as const),
    ));
    return {
      id: registry.id,
      tenantId: registry.tenantId,
      subjectId: registry.subjectId,
      version: registry.version,
      profiles,
      drivers,
      launchability: drivers.map((driver) => launchabilityProjection(
        driver,
        registry.profiles,
        availability,
        this.#executionFailures,
      )),
      runtimes: RUNTIME_CATALOG.map(([runtimeKind, displayName, category]) => {
        const modelCatalog = modelCatalogs.get(runtimeKind);
        const runtime = availability.observations.find((entry) => entry.runtimeKind === runtimeKind);
        const driver = drivers.find((entry) => entry.runtimeKind === runtimeKind);
        const launchability = driver === undefined ? undefined : launchabilityProjection(driver, registry.profiles, availability, this.#executionFailures);
        const failure = category === "local" ? undefined : this.#executionFailures.get(executionFailureKey(runtimeKind));
        const storedPreferences = category === "local" && runtimeKind !== "ollama-local" ? undefined :
          state?.modelPreferences?.find((entry) => entry.runtimeKind === runtimeKind) ?? defaultProviderModelPreferences(runtimeKind);
        // Older OpenRouter records could store a synthetic provider-default ID.
        const preferences = storedPreferences === undefined || !usesModelShortlist(runtimeKind) ? storedPreferences
          : { ...storedPreferences, enabledModelIds: storedPreferences.enabledModelIds.filter((id) => id !== "") };
        const stateValue: ProviderLaunchabilityState = runtime === undefined || runtime.state === "notInstalled" ? "notInstalled"
          : runtime.state === "available" ? "ready" : runtime.state === "loginRequired" ? "actionRequired"
            : runtime.reason === "modelQualificationRequired" || runtime.reason === "acpUnsupported" ? "qualificationRequired" : "temporarilyUnavailable";
        const reason: ProviderLaunchabilityReason = stateValue === "notInstalled" ? "runtimeNotInstalled"
          : stateValue === "ready" ? "readyForAgents" : stateValue === "actionRequired" ? "providerSignInRequired"
            : stateValue === "qualificationRequired" ? "runtimeQualificationRequired" : "runtimeUnavailable";
        const runtimeState = launchability?.state ?? (failure === undefined ? stateValue : failure.reason === "authenticationExpired" ? "actionRequired" : "temporarilyUnavailable");
        const signIn = this.#agentSignInProjection(runtimeKind, runtimeState);
        // ADR-496: offered while discovery finds the program; a driver's launchability does not stand in for an installation.
        const apiAccount = this.#apiAccountProjection(runtimeKind, stateValue !== "notInstalled");
        // ADR-496: Claude reports its plan during turns; Codex answers when its sign-in is read.
        const planUsage = this.#deps.planUsage?.read(runtimeKind) ?? runtime?.planUsage;
        return {
          runtimeKind, displayName, category,
          ...(runtime?.discoveryState === undefined ? {} : { discoveryState: runtime.discoveryState }),
          state: runtimeState,
          ...(signIn === undefined ? {} : { signIn }),
          ...(apiAccount === undefined ? {} : { apiAccount }),
          ...(planUsage === undefined || stateValue === "notInstalled" ? {} : { planUsage: structuredClone(planUsage) }),
          reason: launchability?.reason ?? failure?.reason ?? reason,
          observedAt: launchability?.observedAt ?? failure?.observedAt ?? availability.observedAt,
          ...(runtime?.version === undefined ? {} : { runtimeVersion: runtime.version }),
          ...(runtime?.statusDetail === undefined ? {} : { statusDetail: runtime.statusDetail }),
          ...(preferences === undefined ? {} : { preferences }),
          ...(modelCatalog === undefined ? {} : { modelCatalog: {
            state: modelCatalog.state,
            ...(modelCatalog.observedAt === undefined ? {} : { observedAt: modelCatalog.observedAt }),
            ...(modelCatalog.reasonCode === undefined ? {} : { reasonCode: modelCatalog.reasonCode }),
          } }),
          models: runtimeKind === "custom-api" ? profiles.flatMap(profile => (profile.customEndpoint?.models ?? []).map(model => ({
            // ADR-411: an API account's models carry the account's name; a server's carry its host.
            id: model.id, label: `${model.label.slice(0, 90)} · ${profile.customEndpoint!.kind === "api" ? profile.label : new URL(profile.customEndpoint!.baseUrl).host}`.slice(0, 128), providerProfileId: profile.id, enabled: profile.state === "ready", available: profile.state === "ready", isDefault: false,
            statusDetail: [model.contextWindowTokens === undefined ? "Context limit not reported" : `${model.contextWindowTokens.toLocaleString("en-US")} token context`,
              model.tools === undefined ? "Tool support not reported" : model.tools ? "Tool support reported" : "No tool support reported"].join(" · "),
          }))) : modelCatalog !== undefined && preferences !== undefined
            ? projectAdvertisedModels(modelCatalog, preferences).filter((model) => runtimeKind !== "openrouter-api" || model.id !== "")
            : cachedOnly && preferences !== undefined
            ? preferences.enabledModelIds.map((id) => {
                const discovered = runtime?.models?.find((model) => model.id === id);
                return { id, label: discovered?.label ?? providerModelLabel(id), enabled: true, isDefault: preferences.defaultModelId === id,
                  ...(discovered?.hosting === undefined ? {} : { hosting: discovered.hosting }),
                  ...(discovered?.controls === undefined ? {} : { controls: discovered.controls }) };
              })
            : runtimeKind === "ollama-local" && preferences !== undefined
            ? projectAdvertisedModels({ state: "current", models: (runtime?.models ?? []).map(({ id, label, controls }) => ({ id, label, ...(controls === undefined ? {} : { controls }) })) }, preferences).map((model) => {
                const discovered = runtime?.models?.find(({ id }) => id === model.id);
                return { ...model, ...(discovered?.hosting === undefined ? {} : { hosting: discovered.hosting }), ...(discovered?.statusDetail === undefined ? {} : { statusDetail: discovered.statusDetail }) };
              })
            : preferences === undefined
            ? (runtime?.models ?? []).map((model) => ({ id: model.id, label: model.label, ...(model.controls === undefined ? {} : { controls: model.controls }), ...(model.hosting === undefined ? {} : { hosting: model.hosting }), ...(model.statusDetail === undefined ? {} : { statusDetail: model.statusDetail }), enabled: model.availability === "admitted", isDefault: false }))
            : PROVIDER_MODEL_CATALOG[runtimeKind]!.map((id) => {
                const benchmark = providerModelBenchmark(id);
                const metrics = providerModelMetrics(id);
                return { id, label: providerModelLabel(id),
                  enabled: preferences.enabledModelIds.includes(id), isDefault: preferences.defaultModelId === id,
                  ...(benchmark === undefined ? {} : { benchmark }), ...(metrics === undefined ? {} : { metrics }) };
              })
              .sort((left, right) => Number(right.isDefault) - Number(left.isDefault)),
        };
      }),
    };
  }

  /** Persist validated human model choices, requiring newly selected models to be advertised while preserving eligible prior selections. */
  async setModelPreferences(
    command: ProviderAccountCommand & ProviderModelPreferences,
    authority: ProviderAccountAuthority,
  ): Promise<void> {
    const recovered = await this.#recover(command, authority, ["modelPreferencesChanged"]);
    if (recovered !== undefined) return;
    try {
      validateProviderModelPreferences(command);
      if (usesModelShortlist(command.runtimeKind) && command.enabledModelIds.includes("")) throw new Error("MODEL_REQUIRED");
    } catch {
      throw new ProviderAccountInvariantError("PROVIDER_MODEL_PREFERENCES_INVALID");
    }
    const state = await this.load(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const priorImageModel = state?.modelPreferences?.find(({ runtimeKind }) => runtimeKind === "openrouter-api")?.imageModelId;
    if (command.imageModelId && command.imageModelId !== priorImageModel) {
      const supported = await this.#deps.modelBrowser?.supportsImageOutput?.(command.imageModelId).catch(() => false);
      if (supported !== true) throw new ProviderAccountInvariantError("PROVIDER_IMAGE_MODEL_NOT_ADVERTISED");
    }
    if (command.imageModelId && !state?.profiles.some(({ id, runtimeKind }) =>
      id === command.imageProviderProfileId && runtimeKind === "openrouter-api"))
      throw new ProviderAccountInvariantError("PROVIDER_IMAGE_PROFILE_NOT_FOUND");
    if (usesLiveModelCatalog(command.runtimeKind)) {
      let catalog = await this.#modelCatalog(authority, command.runtimeKind, false);
      const previous = state?.modelPreferences?.find((entry) => entry.runtimeKind === command.runtimeKind) ?? defaultProviderModelPreferences(command.runtimeKind);
      if (command.runtimeKind === "openrouter-api" && command.enabledModelIds.some((id) => !previous.enabledModelIds.includes(id) && !catalog.models.some((model) => model.id === id))) {
        catalog = await this.#modelCatalog(authority, command.runtimeKind, true);
      }
      const advertised = new Set(["", ...catalog.models.map(({ id }) => id)]);
      if (command.runtimeKind === "claude-code-cli" && catalog.state === "failed" && catalog.models.length === 0) {
        for (const id of previous.enabledModelIds) advertised.add(id);
      }
      if (command.enabledModelIds.some((id) => !advertised.has(id) && !previous.enabledModelIds.includes(id)) ||
          (command.defaultModelId !== previous.defaultModelId && !advertised.has(command.defaultModelId))) {
        throw new ProviderAccountInvariantError("PROVIDER_MODEL_NOT_ADVERTISED");
      }
    }
    if (command.runtimeKind === "ollama-local") {
      const advertised = new Set(this.#deps.readiness.snapshot().find(({ runtimeKind }) => runtimeKind === "ollama-local")?.models?.map(({ id }) => id) ?? []);
      const previous = state?.modelPreferences?.find(({ runtimeKind }) => runtimeKind === command.runtimeKind);
      if (command.enabledModelIds.some((id) => !advertised.has(id) && !previous?.enabledModelIds.includes(id)) ||
        (command.defaultModelId !== "" && command.defaultModelId !== previous?.defaultModelId && !advertised.has(command.defaultModelId))) {
        throw new ProviderAccountInvariantError("PROVIDER_MODEL_NOT_ADVERTISED");
      }
    }
    await this.#append(command, authority, state, {
      type: PROVIDER_ACCOUNT_EVENT_SCHEMA, action: "modelPreferencesChanged",
      previousVersion: command.expectedVersion,
      modelPreferences: { runtimeKind: command.runtimeKind, enabledModelIds: [...command.enabledModelIds], defaultModelId: command.defaultModelId,
        ...(command.imageModelId === undefined ? {} : { imageModelId: command.imageModelId }),
        ...(command.imageProviderProfileId === undefined ? {} : { imageProviderProfileId: command.imageProviderProfileId }) },
    });
  }

  /** Check the exact configured model against saved preferences and catalog policy, retaining saved selections while live discovery is cold. */
  async modelSelectionAllowed(
    runtimeKind: string, configuredModel: string | undefined,
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
  ): Promise<boolean> {
    if (runtimeKind === "custom-api") return (await this.load(authority))?.profiles.some(profile => profile.state === "ready" && profile.customEndpoint?.models.some(model => model.id === configuredModel)) === true;
    if (!Object.hasOwn(PROVIDER_MODEL_CATALOG, runtimeKind)) return false;
    const state = await this.load(authority);
    // A saved human selection survives a cold catalog. Discovery is not an
    // execution prerequisite; the selected provider reports actual failures.
    const saved = state?.modelPreferences?.find((entry) => entry.runtimeKind === runtimeKind);
    if (saved?.enabledModelIds.includes(configuredModel ?? "") && usesLiveModelCatalog(runtimeKind) &&
        !this.#modelCatalogs.has(`${authority.tenantId}\0${authority.subjectId}\0${runtimeKind}`)) return true;
    if (saved?.enabledModelIds.includes(configuredModel ?? "") && runtimeKind === "ollama-local" &&
        this.#deps.readiness.snapshot().find((entry) => entry.runtimeKind === runtimeKind)?.models === undefined) return true;
    if (usesModelShortlist(runtimeKind)) {
      const preferences = state?.modelPreferences?.find((entry) => entry.runtimeKind === runtimeKind);
      if (!configuredModel || (preferences !== undefined && !preferences.enabledModelIds.includes(configuredModel))) return false;
      const models = runtimeKind === "openrouter-api" ? (await this.#modelCatalog(authority, runtimeKind, false)).models
        : this.#deps.readiness.snapshot().find((entry) => entry.runtimeKind === runtimeKind)?.models ?? [];
      return models.some(({ id }) => id === configuredModel);
    }
    const preferences = state?.modelPreferences?.find((entry) => entry.runtimeKind === runtimeKind) ?? defaultProviderModelPreferences(runtimeKind);
    if (!preferences.enabledModelIds.includes(configuredModel ?? "")) return false;
    if (!usesLiveModelCatalog(runtimeKind) || !configuredModel) return true;
    const catalog = await this.#modelCatalog(authority, runtimeKind, false);
    return catalog.models.some(({ id }) => id === configuredModel) ||
      (runtimeKind === "claude-code-cli" && catalog.state === "failed" && catalog.models.length === 0);
  }

  /** Coalesce model discovery per subject/runtime; retain prior models with a failed status if a refresh cannot complete. */
  async #modelCatalog(authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">, runtimeKind: CodingAgentModelDiscoveryKind, refresh: boolean): Promise<ProviderModelCatalogObservation> {
    const key = `${authority.tenantId}\0${authority.subjectId}\0${runtimeKind}`;
    const cached = this.#modelCatalogs.get(key);
    if (!refresh && cached !== undefined) return cached;
    return this.#refreshCatalog(key, runtimeKind);
  }

  /** Join any in-flight observation for this subject and provider, retaining the last good list on failure. */
  #refreshCatalog(key: string, runtimeKind: CodingAgentModelDiscoveryKind): Promise<ProviderModelCatalogObservation> {
    const cached = this.#modelCatalogs.get(key);
    const pending = this.#modelRefreshes.get(key);
    if (pending !== undefined) return pending;
    const operation = (async (): Promise<ProviderModelCatalogObservation> => {
      try {
        if (this.#deps.readiness.refreshModels === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
        const models = await this.#deps.readiness.refreshModels(runtimeKind);
        validateAdvertisedModels(models);
        return { state: "current", observedAt: this.#deps.clock.now(), models: structuredClone(models) };
      } catch (error) {
        const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.message) ? error.message : "MODEL_DISCOVERY_FAILED";
        await this.#deps.diagnostics?.record({ severity: "warning", code: "MODEL_DISCOVERY_FAILED", subsystem: "provider",
          stage: `modelDiscovery:${runtimeKind}`, reasonCode, retryable: true, outcome: "degraded" }).catch(() => undefined);
        return { state: "failed", models: cached?.models ?? [],
          ...(cached?.observedAt === undefined ? {} : { observedAt: cached.observedAt }),
          reasonCode: error instanceof Error && error.message === "MODEL_DISCOVERY_UNAVAILABLE" ? "MODEL_DISCOVERY_UNAVAILABLE" : "MODEL_DISCOVERY_FAILED" };
      }
    })().then((catalog) => { this.#modelCatalogs.set(key, catalog); return catalog; })
      .finally(() => this.#modelRefreshes.delete(key));
    this.#modelRefreshes.set(key, operation);
    return operation;
  }

  /** Restore last successful catalogs once so passive reads and restarts retain discovered choices. */
  #restoreModelCatalogs(
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
    catalogs: readonly ProviderModelCatalogSnapshot[],
  ): void {
    for (const snapshot of catalogs) {
      const key = `${authority.tenantId}\0${authority.subjectId}\0${snapshot.runtimeKind}`;
      if (!this.#modelCatalogs.has(key)) {
        this.#modelCatalogs.set(key, {
          state: "current", observedAt: snapshot.observedAt,
          models: snapshot.models.map(({ controls, ...model }) => ({ ...structuredClone(model),
            ...(controls === undefined ? {} : { controls: structuredClone(controls) as NonNullable<import("../ports/index.js").CodingAgentAdvertisedModel["controls"]> }),
          })),
        });
      }
    }
  }

  /** Save each latest successful snapshot, including retained data for providers whose refresh failed, without touching preferences. */
  async #persistSuccessfulModelCatalogs(authority: ProviderAccountAuthority): Promise<void> {
    const catalogs = LIVE_MODEL_RUNTIME_KINDS.flatMap((runtimeKind) => {
      const observation = this.#modelCatalogs.get(`${authority.tenantId}\0${authority.subjectId}\0${runtimeKind}`);
      return observation !== undefined && observation.observedAt !== undefined && observation.models.length > 0
        ? [{ runtimeKind, observedAt: observation.observedAt, models: observation.models.map(({ id, label, description, controls }) => ({
            id, label, ...(description === undefined ? {} : { description }),
            ...(controls === undefined ? {} : { controls: { ...controls } }),
          })) }]
        : [];
    });
    if (catalogs.length === 0) return;
    validateProviderModelCatalogs(catalogs);

    const registryId = providerAccountRegistryId(authority.subjectId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = await this.load(authority);
      const savedByKind = new Map((state?.modelCatalogs ?? []).map((snapshot) => [snapshot.runtimeKind, snapshot]));
      const changed = catalogs.filter((catalog) => !sameCatalog(savedByKind.get(catalog.runtimeKind), catalog));
      if (changed.length === 0) return;

      const transition: ProviderAccountTransition = {
        type: PROVIDER_ACCOUNT_EVENT_SCHEMA,
        action: "modelCatalogsRefreshed",
        previousVersion: state?.version ?? 0,
        catalogs: changed,
      };
      const eventId = this.#deps.eventIds.nextId();
      const fingerprint = this.#deps.digest(JSON.stringify(transition));
      const append = await this.#deps.events.append({
        expectedVersion: state?.version ?? 0,
        idempotencyKey: `provider-model-catalog:${eventId}`,
        idempotencyFingerprint: fingerprint,
        event: {
          id: eventId,
          schema: PROVIDER_ACCOUNT_EVENT_SCHEMA,
          tenantId: authority.tenantId,
          aggregateType: "provider_account_registry",
          aggregateId: registryId,
          occurredAt: this.#deps.clock.now(),
          actor: { kind: "human", id: authority.actorId },
          correlationId: authority.correlationId,
          classification: authority.classification,
          payload: providerAccountPayload(transition),
        },
      });
      if (append.status === "appended" || append.status === "deduplicated") return;
      if (append.status !== "versionConflict" || attempt === 2) {
        throw new ProviderAccountConflictError(append.status);
      }
    }
  }

  /** Read only observed credentials for the selected runtime and profile. A
   * missing driver, offline host or unrelated account never implies sign-in. */
  signInRequired(input: { readonly providerProfileId: string | undefined; readonly runtimeKind: ProviderRuntimeKind },
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">): boolean {
    const failure = this.#executionFailures.get(executionFailureKey(input.runtimeKind, input.providerProfileId));
    if (failure?.reason === "authenticationExpired") return true;
    const cached = this.#launchability.get(`${authority.tenantId}\0${authority.subjectId}`);
    if (!cached) return false;
    if (input.providerProfileId !== undefined) {
      const profile = cached.profileObservations.get(input.providerProfileId);
      return profile?.authenticationState === "signedOut" || profile?.reason === "loginRequired";
    }
    return preferredRuntimeObservation(cached.observations, input.runtimeKind)?.state === "loginRequired";
  }

  /**
   * Internal execution admission for an already human-selected exact profile.
   * It returns a fact only; it never selects, repairs, or substitutes a profile.
   */
  async executionBindingReady(
    input: {
      readonly providerProfileId: string | undefined;
      readonly runtimeKind: ProviderRuntimeKind;
    },
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
    options?: { readonly recheckFailure?: boolean },
  ): Promise<boolean> {
    const [state, drivers] = await Promise.all([
      this.load(authority),
      this.#deps.drivers.listDrivers(),
    ]);
    const runtimeDriver = drivers.find(
      ({ runtimeKind }) => runtimeKind === input.runtimeKind,
    );
    const failureKey = executionFailureKey(input.runtimeKind, input.providerProfileId);
    const failure = this.#executionFailures.get(failureKey);
    if (failure !== undefined) {
      if (options?.recheckFailure !== true) return false;
      const recheckKey = `${authority.tenantId}\0${authority.subjectId}\0${failureKey}`;
      let recheck = this.#executionRechecks.get(recheckKey);
      if (recheck === undefined) {
        recheck = this.#recheckExecutionFailure(input, authority, state, drivers, failure)
          .catch(() => false).finally(() => { this.#executionRechecks.delete(recheckKey); });
        this.#executionRechecks.set(recheckKey, recheck);
      }
      return await recheck;
    }
    const cached = this.#launchability.get(
      `${authority.tenantId}\0${authority.subjectId}`,
    );
    const runtimeObservation = cached === undefined
      ? undefined
      : preferredRuntimeObservation(cached.observations, input.runtimeKind);
    if (runtimeObservation !== undefined && runtimeObservation.state !== "available") {
      return false;
    }
    if (input.providerProfileId === undefined) {
      return runtimeDriver?.loginQualified !== true;
    }
    const profile = state?.profiles.find(({ id }) => id === input.providerProfileId);
    if (
      profile === undefined ||
      profile.runtimeKind !== input.runtimeKind ||
      profile.state !== "ready"
    ) return false;
    const driver = drivers.find(({ driverId }) => driverId === profile.driverId);
    if (driver?.loginQualified !== true) return false;
    const profileObservation = cached?.profileObservations.get(profile.id);
    return profileObservation === undefined ||
      profileObservation.authenticationState === "ready";
  }

  /** A user retry may supersede one observed failure only with fresh facts for the unchanged selected binding. */
  async #recheckExecutionFailure(
    input: { readonly providerProfileId: string | undefined; readonly runtimeKind: ProviderRuntimeKind },
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
    state: ProviderAccountRegistryState | undefined,
    drivers: readonly ProviderAuthDriverDescriptor[],
    failure: ProviderExecutionFailure,
  ): Promise<boolean> {
    const failureKey = executionFailureKey(input.runtimeKind, input.providerProfileId);
    const cacheKey = `${authority.tenantId}\0${authority.subjectId}`;
    if (input.providerProfileId === undefined) {
      const driver = drivers.find(value => value.runtimeKind === input.runtimeKind);
      if (!input.runtimeKind.endsWith("-cli") || driver?.loginQualified === true ||
          this.#deps.readiness.refreshKind === undefined) return false;
      const observations = await this.#refreshFailedNativeRuntime(input.runtimeKind, failure);
      // A remote route of the same kind is not proof that this machine's selected CLI recovered.
      const observation = preferredRuntimeObservation(observations.filter(value =>
        value.executionBackendId === undefined || value.executionBackendId === "acp-runtime"), input.runtimeKind);
      if (observation?.state !== "available" || observation.discoveryState === "notChecked" ||
          observation.discoveryState === "checking") return false;
      const currentDrivers = await this.#deps.drivers.listDrivers();
      if (currentDrivers.find(value => value.runtimeKind === input.runtimeKind)?.loginQualified === true) return false;
      if (this.#executionFailures.get(failureKey) !== failure) return false;
      const cached = this.#launchability.get(cacheKey);
      this.#launchability.set(cacheKey, {
        observations: [...(cached?.observations ?? []).filter(value => value.runtimeKind !== input.runtimeKind),
          ...structuredClone(observations.filter(value => value.runtimeKind === input.runtimeKind))],
        profileObservations: cached?.profileObservations ?? new Map(),
        observedAt: this.#deps.clock.now(),
      });
    } else {
      const profile = state?.profiles.find(value => value.id === input.providerProfileId);
      if (profile === undefined || profile.runtimeKind !== input.runtimeKind || profile.state !== "ready" ||
          profile.runtimeKind === "custom-api") return false; // Stored endpoint state is not a fresh credential probe.
      const driver = drivers.find(value => value.driverId === profile.driverId);
      if (driver?.loginQualified !== true || (profile.authenticationMethod === "apiKey" &&
          (profile.credentialRef === undefined || profile.vaultVersion === undefined))) return false;
      const observation = await this.#observeProfile(driver, profile);
      if (observation.installationState !== "installed" || observation.authenticationState !== "ready") return false;
      let runtimeObservations = this.#deps.readiness.snapshot();
      const cachedRuntime = preferredRuntimeObservation(this.#launchability.get(cacheKey)?.observations ?? [], input.runtimeKind);
      if (cachedRuntime !== undefined && cachedRuntime.state !== "available" &&
          preferredRuntimeObservation(runtimeObservations, input.runtimeKind)?.state !== "available") {
        if (this.#deps.readiness.refreshKind === undefined) return false;
        runtimeObservations = await this.#deps.readiness.refreshKind(input.runtimeKind);
        const ready = preferredRuntimeObservation(runtimeObservations.filter(value => value.executionBackendId === undefined ||
          value.executionBackendId === "acp-runtime"), input.runtimeKind);
        if (ready?.state !== "available" || ready.discoveryState === "notChecked" || ready.discoveryState === "checking") return false;
      }
      const [current, currentDrivers] = await Promise.all([this.load(authority), this.#deps.drivers.listDrivers()]);
      const selected = current?.profiles.find(value => value.id === profile.id);
      if (selected === undefined || selected.state !== "ready" || selected.revision !== profile.revision ||
          selected.runtimeKind !== profile.runtimeKind || selected.driverId !== profile.driverId ||
          selected.authenticationMethod !== profile.authenticationMethod || selected.credentialRef !== profile.credentialRef ||
          selected.vaultVersion !== profile.vaultVersion ||
          currentDrivers.find(value => value.driverId === profile.driverId)?.loginQualified !== true ||
          this.#executionFailures.get(failureKey) !== failure) return false;
      const cached = this.#launchability.get(cacheKey);
      const runtime = runtimeObservations.filter(value => value.runtimeKind === input.runtimeKind);
      this.#launchability.set(cacheKey, {
        observations: [...(cached?.observations ?? []).filter(value => value.runtimeKind !== input.runtimeKind), ...structuredClone(runtime)],
        profileObservations: cached?.profileObservations ?? new Map(),
        observedAt: this.#deps.clock.now(),
      });
      this.#recordProfileObservation(authority, profile.id, observation);
    }
    if (this.#executionFailures.get(failureKey) !== failure) return false;
    this.#executionFailures.delete(failureKey);
    return await this.executionBindingReady(input, authority);
  }

  /** A new failure cannot join a native probe which began for an older failure, even through another subject. */
  async #refreshFailedNativeRuntime(
    runtimeKind: ProviderRuntimeKind,
    failure: ProviderExecutionFailure,
  ): Promise<readonly CodingAgentReadinessObservation[]> {
    const pending = this.#nativeExecutionProbes.get(runtimeKind);
    if (pending !== undefined) {
      if (pending.failure === failure) return await pending.probe;
      await pending.probe.catch(() => undefined);
      if (this.#executionFailures.get(executionFailureKey(runtimeKind)) !== failure) return [];
      return await this.#refreshFailedNativeRuntime(runtimeKind, failure);
    }
    const refreshKind = this.#deps.readiness.refreshKind;
    if (refreshKind === undefined) return [];
    const probe = refreshKind.call(this.#deps.readiness, runtimeKind).finally(() => {
      if (this.#nativeExecutionProbes.get(runtimeKind)?.probe === probe) this.#nativeExecutionProbes.delete(runtimeKind);
    });
    this.#nativeExecutionProbes.set(runtimeKind, { failure, probe });
    return await probe;
  }

  /** Returns only the exact opaque native-vault coordinates already selected by
   * the human. It never returns credential bytes or chooses another profile. */
  async executionCredentialBinding(
    input: {
      readonly providerProfileId: string;
      readonly runtimeKind: ProviderRuntimeKind;
    },
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
  ): Promise<ProviderExecutionCredentialBinding | undefined> {
    const [state, drivers] = await Promise.all([
      this.load(authority),
      this.#deps.drivers.listDrivers(),
    ]);
    const profile = state?.profiles.find(({ id }) => id === input.providerProfileId);
    if (
      profile === undefined ||
      profile.runtimeKind !== input.runtimeKind ||
      profile.authenticationMethod !== "apiKey" ||
      profile.state !== "ready" ||
      profile.credentialRef === undefined ||
      profile.vaultVersion === undefined
    ) return undefined;
    const driver = drivers.find(({ driverId }) => driverId === profile.driverId);
    if (driver?.loginQualified !== true) return undefined;
    return {
      providerProfileId: profile.id,
      credentialRef: profile.credentialRef,
      vaultVersion: profile.vaultVersion,
      profileRevision: profile.revision,
    };
  }

  /**
   * Discover models at the supplied normalized URL, then persist a ready endpoint profile with optional opaque vault coordinates.
   * ADR-411: an API account (`kind: "api"`) carries the name the human gave it and needs its key.
   */
  async connectCustomModel(command: ProviderAccountCommand & {
    readonly url: string; readonly credentialRef?: string; readonly vaultVersion?: number;
    readonly label?: string; readonly kind?: "api";
  }, authority: ProviderAccountAuthority): Promise<ProviderAccountCommandResult> {
    const recovered = await this.#recover(command, authority, ["profileCreated"]);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.load(authority);
    this.#expectedVersion(state, command.expectedVersion);
    if ((command.credentialRef === undefined) !== (command.vaultVersion === undefined)) throw new ProviderAccountDriverError("CUSTOM_MODEL_CREDENTIAL_INVALID");
    if (command.credentialRef !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u.test(command.credentialRef) ||
      !Number.isSafeInteger(command.vaultVersion) || command.vaultVersion! < 1)) throw new ProviderAccountDriverError("CUSTOM_MODEL_CREDENTIAL_INVALID");
    // ADR-411: a name comes only with an API account, which needs its key; a Local server's name follows its models.
    if ((command.kind === undefined) !== (command.label === undefined) ||
      (command.kind !== undefined && (command.kind !== "api" || command.credentialRef === undefined)))
      throw new ProviderAccountDriverError("CUSTOM_MODEL_ACCOUNT_INVALID");
    const label = command.label?.trim();
    if (command.label !== undefined && (!label || label.length > 128 || /[\x00-\x1f\x7f]/u.test(label)))
      throw new ProviderAccountDriverError("CUSTOM_MODEL_ACCOUNT_INVALID");
    const baseUrl = normalizeCustomModelUrl(command.url);
    // ADR-411 / NFR-SEC-001: an API account's key travels only over HTTPS, unless the API runs on this machine or the local network.
    if (command.kind === "api" && new URL(baseUrl).protocol !== "https:" && localModelEndpointKey(baseUrl) === undefined)
      throw new ProviderAccountDriverError("CUSTOM_MODEL_URL_INVALID");
    const id = this.#deps.profileIds.nextId();
    const { models, omittedModels } = await this.#discoverCustom({ baseUrl, profileId: id, ...(command.kind === undefined ? {} : { kind: command.kind }),
      ...(command.credentialRef === undefined ? {} : {
        credential: { credentialRef: command.credentialRef, vaultVersion: command.vaultVersion!, profileRevision: 1 },
      }) });
    const occurredAt = this.#deps.clock.now();
    const next = createProviderProfile(state, { id, providerKind: "custom", runtimeKind: "custom-api", driverId: "custom.api",
      label: label || (models.length === 1 ? models[0]!.label : new URL(baseUrl).host),
      authenticationMethod: command.credentialRef === undefined ? "local" : "apiKey", observedState: "ready", observedReason: "authenticated",
      customEndpoint: { baseUrl, models, observedAt: occurredAt, ...(command.kind === undefined ? {} : { kind: command.kind }),
        ...(omittedModels === undefined ? {} : { omittedModels }) }, occurredAt,
      ...(command.credentialRef === undefined ? {} : { credentialRef: command.credentialRef, vaultVersion: command.vaultVersion! }),
    });
    const result = profileResult(await this.#append(command, authority, state, next));
    this.#launchability.delete(`${authority.tenantId}\0${authority.subjectId}`);
    return result;
  }

  /** Rediscover the exact saved endpoint under registry/profile fences and clear its cached failure only after persistence. */
  async refreshCustomModel(command: ProviderProfileCommand, authority: ProviderAccountAuthority): Promise<ProviderAccountCommandResult> {
    const recovered = await this.#recover(command, authority, ["profileVerified"]);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const profile = requiredProfile(state, command);
    if (profile.customEndpoint === undefined) throw new ProviderAccountDriverError("CUSTOM_MODEL_CONNECTION_REQUIRED");
    if (profile.authenticationMethod === "apiKey" && profile.credentialRef === undefined) throw new ProviderAccountDriverError("CUSTOM_MODEL_CREDENTIAL_INVALID");
    const kind = profile.customEndpoint.kind;
    const { models, omittedModels } = await this.#discoverCustom({ baseUrl: profile.customEndpoint.baseUrl, profileId: profile.id,
      ...(kind === undefined ? {} : { kind }),
      ...(profile.credentialRef === undefined ? {} : { credential: { credentialRef: profile.credentialRef,
        vaultVersion: profile.vaultVersion!, profileRevision: profile.revision } }) });
    const occurredAt = this.#deps.clock.now();
    const result = profileResult(await this.#append(command, authority, state, refreshCustomProviderProfile(state, {
      ...command, endpoint: { baseUrl: profile.customEndpoint.baseUrl, models, observedAt: occurredAt,
        ...(kind === undefined ? {} : { kind }), ...(omittedModels === undefined ? {} : { omittedModels }) }, occurredAt,
    })));
    this.#launchability.delete(`${authority.tenantId}\0${authority.subjectId}`);
    this.#executionFailures.delete(executionFailureKey("custom-api", profile.id));
    return result;
  }

  /** Use the configured custom-endpoint discovery adapter or return an explicit discovery-unavailable error. */
  async #discoverCustom(input: Parameters<import("../ports/index.js").CustomModelDiscoveryPort["discover"]>[0]) {
    if (this.#deps.customModels === undefined) throw new ProviderAccountDriverError("CUSTOM_MODEL_DISCOVERY_UNAVAILABLE");
    return this.#deps.customModels.discover(input);
  }

  /** Return the requested model and endpoint only from a ready exact custom profile, with vault references when authentication is configured. */
  async customModelBinding(profileId: string, modelId: string, authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">) {
    const profile = (await this.load(authority))?.profiles.find(profile => profile.id === profileId);
    const model = profile?.customEndpoint?.models.find(model => model.id === modelId);
    if (profile?.state !== "ready" || profile.runtimeKind !== "custom-api" || model === undefined || profile.customEndpoint === undefined ||
      (profile.authenticationMethod === "apiKey" && profile.credentialRef === undefined)) return undefined;
    return { model, baseUrl: profile.customEndpoint.baseUrl, ...(profile.credentialRef === undefined ? {} : {
      credential: { providerProfileId: profile.id, credentialRef: profile.credentialRef, vaultVersion: profile.vaultVersion!, profileRevision: profile.revision },
    }) };
  }

  /** Create a profile only when provider, runtime and authentication method match the selected driver’s descriptor. */
  async create(
    command: ProviderAccountCommand & {
      readonly providerKind: ProviderKind;
      readonly runtimeKind: ProviderRuntimeKind;
      readonly label: string;
      readonly accountHint?: string;
      readonly authenticationMethod: ProviderAuthenticationMethod;
      readonly driverId: string;
    },
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    if (command.runtimeKind === "custom-api") throw new ProviderAccountDriverError("CUSTOM_MODEL_CONNECTION_REQUIRED");
    const recovered = await this.#recover(command, authority, ["profileCreated"]);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.load(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const driver = await this.#driver(command.driverId);
    if (
      driver.providerKind !== command.providerKind ||
      driver.runtimeKind !== command.runtimeKind ||
      !driver.authenticationMethods.includes(command.authenticationMethod)
    ) {
      throw new ProviderAccountDriverError("PROVIDER_AUTH_DRIVER_MISMATCH");
    }
    const observation = await this.#deps.drivers.observe(driver.driverId);
    const occurredAt = this.#deps.clock.now();
    const next = createProviderProfile(state, {
      id: this.#deps.profileIds.nextId(),
      providerKind: command.providerKind,
      runtimeKind: command.runtimeKind,
      label: command.label,
      ...(command.accountHint === undefined ? {} : { accountHint: command.accountHint }),
      authenticationMethod: command.authenticationMethod,
      driverId: command.driverId,
      ...initialState(observation, driver.loginQualified),
      ...(observation.runtimeVersion === undefined
        ? {}
        : { runtimeVersion: observation.runtimeVersion }),
      occurredAt,
    });
    return profileResult(await this.#append(command, authority, state, next));
  }

  /** Record a bounded login session for a qualified driver; interactive/native login execution is handled outside this method. */
  async beginLogin(
    command: ProviderProfileCommand,
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    const recovered = await this.#recover(command, authority, ["loginStarted"]);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const profile = requiredProfile(state, command);
    const driver = await this.#driver(profile.driverId);
    if (!driver.loginQualified) {
      throw new ProviderAccountDriverError("PROVIDER_AUTH_LOGIN_NOT_QUALIFIED");
    }
    const occurredAt = this.#deps.clock.now();
    const next = startProviderLogin(state, {
      ...command,
      sessionId: this.#deps.sessionIds.nextId(),
      occurredAt,
      expiresAt: new Date(Date.parse(occurredAt) + AUTH_SESSION_TTL_MS).toISOString(),
    });
    return profileResult(await this.#append(command, authority, state, next));
  }

  /** Persist the active login session’s transition to waiting for human interaction. */
  async markAwaitingHuman(
    command: ProviderProfileCommand & { readonly sessionId: string },
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    return await this.#profileMutation(command, authority, ["loginAwaitingHuman"],
      (state) => markProviderLoginAwaitingHuman(state, {
        ...command,
        occurredAt: this.#deps.clock.now(),
      }));
  }

  /** Require current registry/profile revisions and a qualified driver before recording verification start. */
  async startVerification(
    command: ProviderProfileCommand & { readonly sessionId?: string },
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const profile = requiredProfile(state, command);
    const driver = await this.#driver(profile.driverId);
    if (!driver.loginQualified) {
      throw new ProviderAccountDriverError("PROVIDER_AUTH_VERIFICATION_NOT_QUALIFIED");
    }
    return await this.#profileMutation(command, authority, ["verificationStarted"],
      (state) => startProviderVerification(state, {
        ...command,
        occurredAt: this.#deps.clock.now(),
      }));
  }

  /** Observe the exact profile credential binding and persist readiness; successful verification clears only the failure observed before the probe. */
  async completeVerification(
    command: ProviderProfileCommand,
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    const recovered = await this.#recover(command, authority, [
      "profileVerified",
      "profileVerificationFailed",
    ]);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const profile = requiredProfile(state, command);
    const driver = await this.#driver(profile.driverId);
    if (!driver.loginQualified) {
      throw new ProviderAccountDriverError("PROVIDER_AUTH_VERIFICATION_NOT_QUALIFIED");
    }
    const failureKey = executionFailureKey(profile.runtimeKind, profile.id);
    const observedFailure = this.#executionFailures.get(failureKey);
    const observation = await this.#deps.drivers.observe(
      profile.driverId,
      profile.authenticationMethod === "apiKey" &&
          profile.credentialRef !== undefined &&
          profile.vaultVersion !== undefined
        ? {
            providerProfileId: profile.id,
            credentialRef: profile.credentialRef,
            vaultVersion: profile.vaultVersion,
            profileRevision: profile.revision,
          }
        : undefined,
    );
    const result = profileResult(await this.#append(command, authority, state,
      finishProviderVerification(state, {
        ...command,
        ...verificationResult(observation),
        ...(observation.verificationCode === undefined ? {} : { verificationCode: observation.verificationCode }),
        ...(observation.runtimeVersion === undefined
          ? {}
          : { runtimeVersion: observation.runtimeVersion }),
        occurredAt: this.#deps.clock.now(),
      })));
    if (result.profile.state === "ready") {
      if (this.#executionFailures.get(failureKey) === observedFailure) this.#executionFailures.delete(failureKey);
      this.#recordProfileObservation(authority, result.profile.id, observation);
    }
    return result;
  }

  /** Persist cancellation of the exact active login session through the replay-aware profile mutation path. */
  async cancelLogin(
    command: ProviderProfileCommand & { readonly sessionId: string },
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    return await this.#profileMutation(command, authority, ["loginCancelled"],
      (state) => cancelProviderLogin(state, {
        ...command,
        occurredAt: this.#deps.clock.now(),
      }));
  }

  /** Attach native-vault coordinates to the versioned profile; credential bytes never enter this command. */
  async attachCredential(
    command: ProviderProfileCommand & {
      readonly credentialRef: string;
      readonly vaultVersion: number;
    },
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    return await this.#profileMutation(command, authority, ["credentialAttached"],
      (state) => attachProviderCredential(state, {
        ...command,
        occurredAt: this.#deps.clock.now(),
      }));
  }

  /** Require an unreferenced profile and qualified disconnect path; installed-agent profiles must already observe sign-out before recording disconnection. */
  async disconnect(
    command: ProviderProfileCommand,
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountCommandResult> {
    const recovered = await this.#recover(command, authority, ["profileDisconnected"]);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const profile = requiredProfile(state, command);
    if (await this.#deps.referenceCount(profile.id) > 0) {
      throw new ProviderAccountConflictError("PROVIDER_PROFILE_REFERENCED");
    }
    const driver = await this.#driver(profile.driverId);
    if (!driver.disconnectQualified) {
      throw new ProviderAccountDriverError("PROVIDER_AUTH_DISCONNECT_NOT_QUALIFIED");
    }
    if (profile.authenticationMethod === "apiKey") {
      return profileResult(await this.#append(command, authority, state,
        disconnectProviderProfile(state, {
          ...command,
          reason: "revoked",
          occurredAt: this.#deps.clock.now(),
        })));
    }
    const observation = await this.#deps.drivers.observe(profile.driverId);
    if (observation.authenticationState === "ready") {
      throw new ProviderAccountConflictError("PROVIDER_AUTH_STILL_READY");
    }
    return profileResult(await this.#append(command, authority, state,
      disconnectProviderProfile(state, {
        ...command,
        reason: observation.reason === "loginRequired" ? "loginRequired" : "revoked",
        occurredAt: this.#deps.clock.now(),
      })));
  }

  /** Remove an unreferenced profile with a durable removal record, then discard its in-memory execution-failure observation. */
  async remove(
    command: ProviderProfileCommand,
    authority: ProviderAccountAuthority,
  ): Promise<ProviderAccountRemovalResult> {
    const recovered = await this.#recover(command, authority, ["profileRemoved"]);
    if (recovered !== undefined) return removalResult(recovered);
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    const profile = requiredProfile(state, command);
    if (await this.#deps.referenceCount(profile.id) > 0 ||
        state.modelPreferences?.some(({ imageProviderProfileId }) => imageProviderProfileId === profile.id)) {
      throw new ProviderAccountConflictError("PROVIDER_PROFILE_REFERENCED");
    }
    const next = removeProviderProfile(state, {
      ...command,
      occurredAt: this.#deps.clock.now(),
      auditHash: command.idempotencyFingerprint,
    });
    const result = removalResult(await this.#append(command, authority, state, next));
    this.#executionFailures.delete(executionFailureKey(profile.runtimeKind, profile.id));
    return result;
  }

  /** Reuse or coalesce subject readiness refreshes; a newer published runtime snapshot wins over a late probe result. */
  async #providerAvailability(
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
    drivers: readonly ProviderAuthDriverDescriptor[],
    profiles: readonly ProviderProfile[],
    forceRefresh: boolean,
    cachedOnly = false,
  ): Promise<ProviderLaunchabilitySnapshot> {
    const key = `${authority.tenantId}\0${authority.subjectId}`;
    const cached = this.#launchability.get(key);
    if (!forceRefresh && cached !== undefined) return cached;
    if (cachedOnly) return {
      observations: this.#deps.readiness.snapshot(),
      profileObservations: new Map(profiles.map((profile) => [profile.id, {
        installationState: "unknown" as const,
        authenticationState: profile.state === "ready" ? "ready" as const : "unavailable" as const,
        reason: profile.state === "ready" ? "authenticated" as const : "statusUnreadable" as const,
      }])),
      observedAt: this.#deps.clock.now(),
    };
    const inFlight = this.#launchabilityRefresh.get(key);
    if (inFlight !== undefined) return await inFlight;
    const publication = this.#readinessPublication;
    // Explicit verification remains usable while discovery runs. Retain its
    // newer result even if a probe of the old credential finishes afterwards.
    const profileUpdates = new Map<string, ProviderAuthDriverObservation>();
    this.#profileObservationUpdates.set(key, profileUpdates);
    const refresh = this.#refreshProviderAvailability(drivers, profiles)
      .then((snapshot) => {
        // A late refresh return must not overwrite a newer published discovery
        // snapshot. This is a passive read, never another probe or activation.
        const published = publication === this.#readinessPublication ? snapshot : {
          ...snapshot,
          observations: this.#deps.readiness.snapshot(),
          observedAt: this.#deps.clock.now(),
        };
        const current = { ...published, profileObservations: new Map([...published.profileObservations, ...profileUpdates]) };
        this.#launchability.set(key, current);
        return current;
      })
      .finally(() => {
        this.#launchabilityRefresh.delete(key);
        this.#profileObservationUpdates.delete(key);
      });
    this.#launchabilityRefresh.set(key, refresh);
    return await refresh;
  }

  /** Refresh runtime and exact-profile observations, falling back to published readiness and retaining failures that arrived after the probe began. */
  async #refreshProviderAvailability(
    drivers: readonly ProviderAuthDriverDescriptor[],
    profiles: readonly ProviderProfile[],
  ): Promise<ProviderLaunchabilitySnapshot> {
    const observedFailures = new Map(this.#executionFailures);
    const observationsPending = this.#deps.readiness.refresh().catch(() =>
      this.#deps.readiness.snapshot()
    );
    const profileObservations = new Map<string, ProviderAuthDriverObservation>();
    await Promise.all(drivers.filter(({ loginQualified }) => loginQualified).map(

      async (driver) => {
        const exactProfiles = profiles.filter(
          ({ driverId }) => driverId === driver.driverId,
        );
        if (driver.authenticationMethods.includes("apiKey")) {
          await Promise.all(exactProfiles.map(async (profile) => {
            const observation = await this.#observeProfile(driver, profile);
            profileObservations.set(profile.id, observation);
          }));
          return;
        }
        const observation = await safeObserve(this.#deps.drivers, driver.driverId);
        for (const profile of exactProfiles) {
          profileObservations.set(profile.id, observation);
        }
      },
    ));
    const observations = await observationsPending;
    // A probe begun before a new execution failure cannot supersede that failure.
    for (const [key, failure] of observedFailures) {
      if (this.#executionFailures.get(key) === failure) this.#executionFailures.delete(key);
    }
    return {
      observations,
      profileObservations,
      observedAt: this.#deps.clock.now(),
    };
  }

  /** Observe the profile’s exact API credential when present; custom endpoint readiness comes from its stored discovery state. */
  async #observeProfile(
    driver: ProviderAuthDriverDescriptor,
    profile: ProviderProfile,
  ): Promise<ProviderAuthDriverObservation> {
    if (profile.runtimeKind === "custom-api") return {
      installationState: "installed", authenticationState: profile.state === "ready" ? "ready" : "unavailable",
      reason: profile.state === "ready" ? "authenticated" : "statusUnreadable",
    };
    if (
      profile.authenticationMethod !== "apiKey" ||
      profile.credentialRef === undefined ||
      profile.vaultVersion === undefined
    ) return await safeObserve(this.#deps.drivers, driver.driverId);
    return await safeObserve(this.#deps.drivers, driver.driverId, {
      providerProfileId: profile.id,
      credentialRef: profile.credentialRef,
      vaultVersion: profile.vaultVersion,
      profileRevision: profile.revision,
    });
  }

  /** Publish explicit verification and retain it over an older pending discovery. */
  #recordProfileObservation(
    authority: Pick<ProviderAccountAuthority, "tenantId" | "subjectId">,
    providerProfileId: string,
    observation: ProviderAuthDriverObservation,
  ): void {
    const key = `${authority.tenantId}\0${authority.subjectId}`;
    this.#profileObservationUpdates.get(key)?.set(providerProfileId, structuredClone(observation));
    const current = this.#launchability.get(key);
    if (current === undefined) return;
    const profileObservations = new Map(current.profileObservations);
    profileObservations.set(providerProfileId, structuredClone(observation));
    this.#launchability.set(key, {
      ...current,
      profileObservations,
      observedAt: this.#deps.clock.now(),
    });
  }

  /** Recover the permitted action receipt first, otherwise mutate the current registry at the expected version. */
  async #profileMutation(
    command: ProviderAccountCommand,
    authority: ProviderAccountAuthority,
    actions: readonly ProviderAccountAction[],
    mutate: (state: ProviderAccountRegistryState) => ProviderAccountTransition,
  ): Promise<ProviderAccountCommandResult> {
    const recovered = await this.#recover(command, authority, actions);
    if (recovered !== undefined) return profileResult(recovered);
    const state = await this.#required(authority);
    this.#expectedVersion(state, command.expectedVersion);
    return profileResult(await this.#append(command, authority, state, mutate(state)));
  }

  /** Persist a human-authored provider transition and return durable registry state, reloading it when the write deduplicates. */
  async #append(
    command: ProviderAccountCommand,
    authority: ProviderAccountAuthority,
    state: ProviderAccountRegistryState | undefined,
    next: ProviderAccountTransition,
  ): Promise<TransitionResult> {
    const registryId = providerAccountRegistryId(authority.subjectId);
    const append = await this.#deps.events.append({
      expectedVersion: command.expectedVersion,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: PROVIDER_ACCOUNT_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "provider_account_registry",
        aggregateId: registryId,
        occurredAt: this.#deps.clock.now(),
        actor: { kind: "human", id: authority.actorId },
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: providerAccountPayload(next),
      },
    });
    if (append.status !== "appended" && append.status !== "deduplicated") {
      throw new ProviderAccountConflictError(append.status);
    }
    const committed = providerAccountTransition(append.event.payload);
    const registry = append.status === "deduplicated"
      ? await this.#required(authority)
      : applyProviderAccountTransition(state, committed, {
          registryId,
          tenantId: authority.tenantId,
          subjectId: authority.subjectId,
        });
    return { append, registry, transition: committed };
  }

  /** Require both replay fingerprint and expected action kind before reusing a committed provider command. */
  async #recover(
    command: ProviderAccountCommand,
    authority: ProviderAccountAuthority,
    actions: readonly ProviderAccountAction[],
  ): Promise<TransitionResult | undefined> {
    const registryId = providerAccountRegistryId(authority.subjectId);
    const receipt = await this.#deps.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: "provider_account_registry",
      aggregateId: registryId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new ProviderAccountConflictError("idempotency conflict");
    }
    const transition = providerAccountTransition(receipt.event.payload);
    if (!actions.includes(transition.action)) {
      throw new ProviderAccountConflictError("idempotency receipt action conflict");
    }
    return { append: receipt, registry: await this.#required(authority), transition };
  }

  /** Require an existing subject registry for profile mutations. */
  async #required(authority: ProviderAccountAuthority): Promise<ProviderAccountRegistryState> {
    const state = await this.load(authority);
    if (state === undefined) throw new ProviderAccountNotFoundError("provider account registry not found");
    return state;
  }

  /** Resolve the exact installed driver descriptor without choosing a replacement provider. */
  async #driver(driverId: string): Promise<ProviderAuthDriverDescriptor> {

    const driver = (await this.#deps.drivers.listDrivers()).find(
      (candidate) => candidate.driverId === driverId,
    );
    if (driver === undefined) throw new ProviderAccountDriverError("PROVIDER_AUTH_DRIVER_NOT_FOUND");
    return driver;
  }

  /** Fence registry writes, treating an absent registry as version zero. */
  #expectedVersion(state: ProviderAccountRegistryState | undefined, expectedVersion: number): void {
    if (expectedVersion !== (state?.version ?? 0)) {
      throw new ProviderAccountConflictError("provider account registry version conflict");
    }
  }
}

interface TransitionResult {
  readonly append: AppendDomainEventResult;
  readonly registry: ProviderAccountRegistryState;
  readonly transition: ProviderAccountTransition;
}

interface ProviderLaunchabilitySnapshot {
  readonly observations: readonly CodingAgentReadinessObservation[];
  readonly profileObservations: ReadonlyMap<string, ProviderAuthDriverObservation>;
  readonly observedAt: string;
}

interface ProviderExecutionFailure {
  readonly reason:
    | "authenticationExpired"
    | "providerRateLimited"
    | "providerUnavailable";
  readonly observedAt: string;
}

/** Compare only provider-advertised snapshot fields when avoiding duplicate refresh events. */
function sameCatalog(
  saved: ProviderModelCatalogSnapshot | undefined,
  candidate: ProviderModelCatalogSnapshot,
): boolean {
  return saved !== undefined && saved.observedAt === candidate.observedAt &&
    JSON.stringify(saved.models) === JSON.stringify(candidate.models);
}

/** Prioritize observed failures and runtime availability, then derive readiness from qualified exact-profile authentication. */
function launchabilityProjection(
  driver: ProviderAuthDriverDescriptor,
  profiles: readonly ProviderProfile[],
  snapshot: ProviderLaunchabilitySnapshot,
  failures: ReadonlyMap<string, ProviderExecutionFailure>,
): ProviderLaunchabilityProjection {
  const runtime = preferredRuntimeObservation(snapshot.observations, driver.runtimeKind);
  const exactProfiles = profiles.filter(({ driverId }) => driverId === driver.driverId);
  const runtimeFailure = failures.get(executionFailureKey(driver.runtimeKind));
  if (runtimeFailure !== undefined) {
    return providerLaunchability(driver, [], runtimeFailure.observedAt,
      runtimeFailure.reason === "authenticationExpired" ? "actionRequired" : "temporarilyUnavailable",
      runtimeFailure.reason, runtime?.version);
  }
  if (runtime === undefined || runtime.state === "notInstalled") {
    return providerLaunchability(
      driver, [], snapshot.observedAt, "notInstalled", "runtimeNotInstalled", runtime?.version,
    );
  }
  if (runtime.state === "loginRequired") {
    return providerLaunchability(
      driver, [], snapshot.observedAt, "actionRequired", "providerSignInRequired", runtime.version,
    );
  }
  if (runtime.state !== "available") {
    if (
      runtime.reason === "acpUnsupported" ||
      runtime.reason === "modelQualificationRequired"
    ) {
      return providerLaunchability(
        driver,
        [],
        snapshot.observedAt,
        "qualificationRequired",
        "runtimeQualificationRequired",
        runtime.version,
      );
    }
    return providerLaunchability(
      driver, [], snapshot.observedAt, "temporarilyUnavailable", "runtimeUnavailable", runtime.version,
    );
  }
  if (!driver.loginQualified) {
    return providerLaunchability(
      driver, [], snapshot.observedAt, "ready", "readyForAgents", runtime.version,
    );
  }
  const readyProfileIds = exactProfiles.filter((profile) => {
    if (profile.state !== "ready") return false;
    if (failures.has(executionFailureKey(profile.runtimeKind, profile.id))) return false;
    return snapshot.profileObservations.get(profile.id)?.authenticationState === "ready";
  }).map(({ id }) => id);
  if (readyProfileIds.length > 0) {
    return providerLaunchability(
      driver, readyProfileIds, snapshot.observedAt, "ready", "readyForAgents", runtime.version,
    );
  }
  const exactFailure = exactProfiles.map((profile) =>
    failures.get(executionFailureKey(profile.runtimeKind, profile.id))
  ).find((failure) => failure !== undefined);
  if (exactFailure !== undefined) {
    return providerLaunchability(driver, [], exactFailure.observedAt,
      exactFailure.reason === "authenticationExpired" ? "actionRequired" : "temporarilyUnavailable",
      exactFailure.reason, runtime.version);
  }
  if (exactProfiles.length === 0) {
    return providerLaunchability(
      driver,
      [],
      snapshot.observedAt,
      "actionRequired",
      driver.authenticationMethods.includes("apiKey")
        ? "apiKeyRequired"
        : "providerSignInRequired",
      runtime.version,
    );
  }
  return providerLaunchability(
    driver,
    [],
    snapshot.observedAt,
    "actionRequired",
    "profileVerificationRequired",
    runtime.version,
  );
}

/** Build the driver’s readiness projection with copied ready-profile IDs and optional runtime version. */
function providerLaunchability(
  driver: ProviderAuthDriverDescriptor,
  readyProfileIds: readonly string[],
  observedAt: string,
  state: ProviderLaunchabilityState,
  reason: ProviderLaunchabilityReason,
  runtimeVersion: string | undefined,
): ProviderLaunchabilityProjection {
  return {
    driverId: driver.driverId,
    providerKind: driver.providerKind,
    runtimeKind: driver.runtimeKind,
    displayName: driver.displayName,
    state,
    reason,
    observedAt,
    ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
    profileRequired: driver.loginQualified,
    readyProfileIds: [...readyProfileIds],
  };
}

/** Prefer an available observation among entries for the same runtime kind, otherwise retain the first observation. */
function preferredRuntimeObservation(
  observations: readonly CodingAgentReadinessObservation[],
  runtimeKind: ProviderRuntimeKind,
): CodingAgentReadinessObservation | undefined {
  const matches = observations.filter((candidate) => candidate.runtimeKind === runtimeKind);
  return matches.find(({ state }) => state === "available") ?? matches[0];
}

/** Keep profile-specific failures separate from runtime-wide failures. */
function executionFailureKey(runtimeKind: ProviderRuntimeKind, providerProfileId?: string): string {
  return `${runtimeKind}\0${providerProfileId ?? ""}`;
}

/** Map only bounded symbolic failure codes into user-facing authentication, quota or connectivity categories. */
function executionFailureReason(
  reasonCode: string,
): ProviderExecutionFailure["reason"] | undefined {
  if (!/^[A-Z][A-Z0-9_]{0,127}$/u.test(reasonCode)) return undefined;
  if (/(?:AUTHENTICATION|UNAUTHORIZED|LOGIN_REQUIRED|TOKEN_EXPIRED|CREDENTIAL_REJECTED)/u.test(reasonCode)) {
    return "authenticationExpired";
  }
  if (/(?:RATE_LIMIT|RATE_LIMITED|QUOTA_EXHAUSTED)/u.test(reasonCode)) {
    return "providerRateLimited";
  }
  if (/(?:PROVIDER_UNREACHABLE|BACKEND_UNAVAILABLE|CONNECTION_FAILED|NETWORK_UNAVAILABLE)/u.test(reasonCode)) {
    return "providerUnavailable";
  }
  return undefined;
}

/** Convert driver exceptions into an unavailable observation without exposing arbitrary backend error text. */
async function safeObserve(
  drivers: ProviderAuthDriverPort,
  driverId: string,
  credential?: {
    readonly providerProfileId: string;
    readonly credentialRef: string;
    readonly vaultVersion: number;
    readonly profileRevision: number;
  },
): Promise<ProviderAuthDriverObservation> {
  try {
    return await drivers.observe(driverId, credential);
  } catch {
    return {
      installationState: "unknown",
      authenticationState: "unavailable",
      reason: "backendUnavailable",
    };
  }
}

/** Resolve the exact profile and enforce its revision independently of the registry version. */
function requiredProfile(
  state: ProviderAccountRegistryState,
  input: { readonly providerProfileId: string; readonly expectedProfileRevision: number },
): ProviderProfile {
  const profile = state.profiles.find(({ id }) => id === input.providerProfileId);
  if (profile === undefined) throw new ProviderAccountNotFoundError("provider profile not found");
  if (profile.revision !== input.expectedProfileRevision) {
    throw new ProviderAccountConflictError("provider profile revision conflict");
  }
  return profile;
}

/** Require a profile-bearing transition before returning the command result. */
function profileResult(value: TransitionResult): ProviderAccountCommandResult {
  if (value.transition.action === "profileRemoved" || value.transition.action === "modelPreferencesChanged" || value.transition.action === "modelCatalogsRefreshed") {
    throw new ProviderAccountConflictError("provider profile receipt action conflict");
  }
  return { append: value.append, registry: value.registry, profile: value.transition.profile };
}

/** Require the removal action before exposing its durable removal record. */
function removalResult(value: TransitionResult): ProviderAccountRemovalResult {
  if (value.transition.action !== "profileRemoved") {
    throw new ProviderAccountConflictError("provider removal receipt action conflict");
  }
  return { append: value.append, registry: value.registry, removal: value.transition.removal };
}

/** Derive initial profile state without treating an installed agent's ambient sign-in as an exact account binding for an unqualified driver. */
function initialState(
  observation: ProviderAuthDriverObservation,
  authenticationQualified: boolean,
): {
  readonly observedState: "notInstalled" | "signedOut" | "ready" | "runtimeUnsupported";
  readonly observedReason:
    | "notInstalled"
    | "loginRequired"
    | "authenticated"
    | "statusUnreadable"
    | "runtimeUnsupported"
    | "backendUnavailable";
} {
  if (observation.installationState === "notInstalled") {
    return { observedState: "notInstalled", observedReason: "notInstalled" };
  }
  if (observation.authenticationState === "ready" && authenticationQualified) {
    return { observedState: "ready", observedReason: "authenticated" };
  }
  if (observation.authenticationState === "ready") {
    // A process-global sign-in status cannot identify an exact profile before the
    // release-owned authentication tuple is qualified. Do not manufacture an
    // account binding from that ambient fact.
    return { observedState: "signedOut", observedReason: "statusUnreadable" };
  }
  if (observation.authenticationState === "signedOut") {
    return { observedState: "signedOut", observedReason: "loginRequired" };
  }
  return { observedState: "runtimeUnsupported", observedReason: observation.reason };
}

/** Translate a driver authentication observation into the domain verification outcome. */
function verificationResult(observation: ProviderAuthDriverObservation): {
  readonly ready: boolean;
  readonly reason:
    | "authenticated"
    | "notInstalled"
    | "loginRequired"
    | "statusUnreadable"
    | "runtimeUnsupported"
    | "backendUnavailable";
} {
  return observation.authenticationState === "ready"
    ? { ready: true, reason: "authenticated" }
    : { ready: false, reason: observation.reason };
}

/** Project valid settings actions from active login state, driver qualifications, credentials and live profile references. */
function availableActions(
  profile: ProviderProfile,
  driver: ProviderAuthDriverDescriptor | undefined,
  referenceCount: number,
  imageSelected = false,
): readonly ProviderProfileAction[] {
  const actions: ProviderProfileAction[] = [];
  if (profile.activeSession !== undefined) {
    actions.push("cancel");
    if (profile.state === "awaitingHuman") actions.push("resume");
    return actions;
  }
  if (
    driver?.loginQualified === true &&
    profile.authenticationMethod !== "apiKey" &&
    profile.authenticationMethod !== "local" &&
    !["notInstalled", "runtimeUnsupported"].includes(profile.state)
  ) {
    actions.push(profile.state === "ready" ? "reauthenticate" : "signIn");
  }
  if (driver?.loginQualified === true && (profile.state === "ready" ||
    (profile.authenticationMethod === "apiKey" && profile.credentialRef !== undefined && profile.vaultVersion !== undefined))) {
    actions.push("verify");
  }
  if (profile.authenticationMethod === "apiKey" && profile.credentialRef !== undefined) {
    actions.push("rotate");
  }
  if (driver?.disconnectQualified === true && profile.state === "ready" && referenceCount === 0) {
    actions.push("disconnect");
  }
  if (referenceCount === 0 && !imageSelected && profile.state !== "starting") actions.push("remove");
  return actions;
}
