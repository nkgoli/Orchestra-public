/** Manage provider profiles through authenticated loopback HTTP. Parse service projections, preserve version ordering and send vault references rather than credential values. */
import { parseCapabilities, type CapabilitySnapshot } from "../core/provider-capabilities.js";
import { parseModelControls } from "@orchestra/schemas/wire/runtime";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type {
  ProviderAccountProjection,
  ProviderAuthenticationMethod,
  ProviderProfile,
  ProviderModelPreferences,
  ProviderRuntime,
} from "../core/provider-account.js";
import { serviceRequestFailure } from "./service-request-error.js";
import {
  PLAN_USAGE_WINDOW_KINDS,
  type AgentApiAccount,
  type PlanUsage,
  type PlanUsageWindow,
  AGENT_SIGN_IN_FAILURE_CODES,
  PROVIDER_VERIFICATION_MESSAGES,
  type AgentSignIn,
  type AgentSignInFailureCode,
  type ProviderVerificationCode,
} from "../core/provider-account.js";
import type {
  ProviderModelBrowseQuery,
  ProviderModelBrowsePage,
} from "../core/provider-model-browser.js";
import {
  readProviderModelPage,
  readProviderModelFailure,
  readCustomModelFailure,
} from "./provider-model-browser.js";

/** Settings operations for profile lifecycle, model discovery and preferences, fenced by the observed aggregate version. */
export interface ProviderAccountClientPort {
  providerCapabilities?(runtimeKind: string): Promise<CapabilitySnapshot>;
  testProviderCapabilities?(input: {
    runtimeKind: string; modelId: string; confirmationId: string; acceptLiveUsage: true;
  }): Promise<CapabilitySnapshot>;
  connectCustomModel(input: {
    readonly expectedVersion: number;
    readonly url: string;
    readonly credentialRef?: string;
    readonly vaultVersion?: number;
    /** ADR-411: an API account's name, kept across refreshes. */
    readonly label?: string;
    readonly kind?: "api";
  }): Promise<ProviderAccountProjection>;
  refreshCustomModel(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  readonly cachedProjection?: ProviderAccountProjection | undefined;
  readonly refreshing?: boolean;
  discoverRemaining?(): Promise<ProviderAccountProjection>;
  loadCached?(): Promise<ProviderAccountProjection>;
  browseModels?(
    query: ProviderModelBrowseQuery,
    signal?: AbortSignal,
  ): Promise<ProviderModelBrowsePage>;
  load(signal?: AbortSignal): Promise<ProviderAccountProjection>;
  refresh(): Promise<ProviderAccountProjection>;
  setModelPreferences(
    input: ProviderModelPreferences & { readonly expectedVersion: number },
  ): Promise<ProviderAccountProjection>;
  create(input: {
    readonly expectedVersion: number;
    readonly providerKind: string;
    readonly runtimeKind: string;
    readonly label: string;
    readonly accountHint: string | null;
    readonly authenticationMethod: ProviderAuthenticationMethod;
    readonly driverId: string;
  }): Promise<ProviderAccountProjection>;
  beginLogin(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  markAwaiting(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  startVerification(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  completeVerification(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  cancelLogin(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  attachCredential(
    profile: ProviderProfile,
    expectedVersion: number,
    credentialRef: string,
    vaultVersion: number,
  ): Promise<ProviderAccountProjection>;
  disconnect(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  remove(
    profile: ProviderProfile,
    expectedVersion: number,
  ): Promise<ProviderAccountProjection>;
  /**
   * ADR-419: start Codex's or Claude Code's own sign-in; the person finishes it in the browser on this computer.
   * ADR-496: `account: "anthropicApi"` signs Claude Code in to its separate Anthropic API account instead.
   */
  beginAgentSignIn?(runtimeKind: string, account?: AgentSignInAccount): Promise<ProviderAccountProjection>;
  /** ADR-419: stop a sign-in that is still waiting for the browser. */
  cancelAgentSignIn?(runtimeKind: string, account?: AgentSignInAccount): Promise<ProviderAccountProjection>;
  /** ADR-419: sign the agent out on this computer through its own connector. */
  signOutAgent?(runtimeKind: string, account?: AgentSignInAccount): Promise<ProviderAccountProjection>;
}

/** ADR-496: the separate accounts an agent signs in to beside its usual sign-in. */
export type AgentSignInAccount = "anthropicApi";

// UI-157: Settings can close without discarding the connected session's observation.
// Weak identity keys keep separate service sessions isolated and collectible.
const settingsClients = new WeakMap<
  ConnectionBootstrap,
  ProviderAccountClient
>();
/** Reuse one Settings client per bootstrap identity so navigation preserves observations without mixing service sessions. */
export function settingsProviderAccountClient(
  bootstrap: ConnectionBootstrap,
): ProviderAccountClient {
  let client = settingsClients.get(bootstrap);
  if (client === undefined) {
    client = new ProviderAccountClient(bootstrap);
    settingsClients.set(bootstrap, client);
  }
  return client;
}

/** Keep provider observations cached while routing explicit login, discovery and profile changes through the service. */
export class ProviderAccountClient implements ProviderAccountClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;
  #cachedProjection: ProviderAccountProjection | undefined;
  #initialLoad: Promise<ProviderAccountProjection> | undefined;
  #refreshing: Promise<ProviderAccountProjection> | undefined;
  #requestSequence = 0;
  #publishedSequence = 0;
  #discoveryRequested = false;

  /** Require the authenticated IPv4 loopback service and retain an injectable HTTP transport. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchPort: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    if (
      this.#base.protocol !== "http:" ||
      this.#base.hostname !== "127.0.0.1" ||
      bootstrap.sessionAuthorization.length < 16
    )
      throw new Error("PROVIDER_ACCOUNT_BOOTSTRAP_INVALID");
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Read saved provider state without probing providers, optionally under caller cancellation. */
  load(signal?: AbortSignal) {
    return this.#request(
      "/settings/provider-accounts/saved",
      "GET",
      undefined,
      signal,
    );
  }

  /** Expose the latest accepted projection without issuing a request. */
  get cachedProjection(): ProviderAccountProjection | undefined {
    return this.#cachedProjection;
  }

  /** Keep a reopening Settings view attached to its existing discovery operation. */
  get refreshing(): boolean { return this.#refreshing !== undefined; }

  /** Opening Agents checks deferred providers once per service session; later retries are explicit. */
  async discoverRemaining(): Promise<ProviderAccountProjection> {
    if (this.#refreshing !== undefined) return this.#refreshing;
    const current = await this.loadCached();
    if (this.#discoveryRequested || !current.runtimes?.some(runtime => runtime.discoveryState === "notChecked")) return current;
    return this.refresh();
  }

  // Navigation reuses saved observations. Only explicit Refresh probes providers.
  /** Show saved settings immediately; discovery callers separately join any active refresh. */
  loadCached(): Promise<ProviderAccountProjection> {
    if (this.#cachedProjection !== undefined)
      return Promise.resolve(this.#cachedProjection);
    return (this.#initialLoad ??= this.load());
  }

  /**
   * Refreshes provider readiness and advertised model lists.
   */
  refresh() {
    this.#discoveryRequested = true;
    return (this.#refreshing ??= this.#request(
      "/settings/provider-accounts/refresh",
      "POST",
      {},
    ).finally(() => {
      this.#refreshing = undefined;
    }));
  }

  /** Fetch a filtered OpenRouter catalog page and preserve its typed refusal and cancellation behavior. */
  async browseModels(
    query: ProviderModelBrowseQuery,
    signal?: AbortSignal,
  ): Promise<ProviderModelBrowsePage> {
    const parameters = new URLSearchParams({
      sort: query.sort,
      capability: query.capability,
      query: query.query,
      offset: String(query.offset),
    });
    const response = await this.#fetch(
      new URL(
        `/settings/provider-accounts/openrouter/models?${parameters}`,
        this.#base,
      ),
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Orchestra-Session": this.#session,
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      },
    );
    if (!response.ok)
      throw serviceRequestFailure(
        response,
        await readProviderModelFailure(response),
      );
    return readProviderModelPage(response);
  }

  /** Fetch saved observations only. Polling this route never contacts a provider. */
  providerCapabilities(runtimeKind: string) {
    return this.#capabilities(runtimeKind);
  }

  /** Send the single-use confirmation once. A lost response must only be followed by a read. */
  testProviderCapabilities(input: Parameters<NonNullable<ProviderAccountClientPort["testProviderCapabilities"]>>[0]) {
    return this.#capabilities(input.runtimeKind, input);
  }

  async #capabilities(runtimeKind: string, body?: object) {
    const query = body ? "" : "?" + new URLSearchParams({ runtimeKind });
    const response = await this.#fetch(new URL("/settings/provider-accounts/capabilities" + query, this.#base), {
      method: body ? "POST" : "GET",
      headers: {
        Accept: "application/json", "X-Orchestra-Session": this.#session,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      cache: "no-store", credentials: "omit", redirect: "error",
    });
    if (!response.ok) throw serviceRequestFailure(response, "PROVIDER_ACCOUNT_REQUEST_REFUSED");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 1024 * 1024) throw invalid();
    return parseCapabilities(JSON.parse(new TextDecoder().decode(bytes)), runtimeKind);
  }

  /** Submit the exact enabled and default model choices with version and command identity. */
  setModelPreferences(
    input: ProviderModelPreferences & { readonly expectedVersion: number },
  ) {
    return this.#request(
      "/settings/provider-accounts/model-preferences",
      "POST",
      {
        ...input,
        idempotencyKey: idempotencyKey("model-preferences"),
      },
    );
  }

  /** Create the requested provider profile without choosing an authentication method on behalf of the user. */
  create(input: Parameters<ProviderAccountClientPort["create"]>[0]) {
    return this.#request("/settings/provider-accounts", "POST", {
      ...input,
      idempotencyKey: idempotencyKey("create"),
    });
  }

  /** Submit a user-supplied endpoint and optional vault reference for service-side discovery. */
  connectCustomModel(
    input: Parameters<ProviderAccountClientPort["connectCustomModel"]>[0],
  ) {
    return this.#request("/settings/provider-accounts/custom", "POST", {
      ...input,
      idempotencyKey: idempotencyKey("custom-connect"),
    });
  }

  /** Explicitly rediscover the selected custom endpoint under its profile revision fence. */
  refreshCustomModel(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(profile, expectedVersion, "custom/refresh");
  }

  /** Start authentication for the selected profile using the observed profile and aggregate revisions. */
  beginLogin(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(profile, expectedVersion, "login");
  }

  /** Record that the current authentication session is waiting for the human. */
  markAwaiting(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(profile, expectedVersion, "login/awaiting", {
      sessionId: requiredSession(profile),
    });
  }

  /** Request verification against the current login session, or explicitly without one. */
  startVerification(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(
      profile,
      expectedVersion,
      "verification/start",
      {
        sessionId: profile.activeSession?.id ?? null,
      },
    );
  }

  /** Ask the service to complete verification and return the resulting profile state. */
  completeVerification(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(
      profile,
      expectedVersion,
      "verification/complete",
    );
  }

  /** Cancel the exact active login session instead of inferring one from profile state. */
  cancelLogin(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(profile, expectedVersion, "login/cancel", {
      sessionId: requiredSession(profile),
    });
  }

  /** Attach the vault entry identity and version; raw API keys never enter this request body. */
  attachCredential(
    profile: ProviderProfile,
    expectedVersion: number,
    credentialRef: string,
    vaultVersion: number,
  ) {
    return this.#profileMutation(profile, expectedVersion, "credential", {
      credentialRef,
      vaultVersion,
    });
  }

  /** Request disconnection of the selected profile under the current revision fences. */
  disconnect(profile: ProviderProfile, expectedVersion: number) {
    return this.#profileMutation(profile, expectedVersion, "disconnect");
  }

  /** Delete the selected profile with its explicit identity confirmation and concurrency fences. */
  remove(profile: ProviderProfile, expectedVersion: number) {
    return this.#request(
      `/settings/provider-accounts/${encodeURIComponent(profile.id)}`,
      "DELETE",
      {
        ...fence(profile, expectedVersion, "remove"),
        confirmation: profile.id,
      },
    );
  }

  /** ADR-419: the service starts the agent's connector; nothing but the agent's name (and ADR-496 account) crosses. */
  beginAgentSignIn(runtimeKind: string, account?: AgentSignInAccount) {
    return this.#request(`/settings/provider-accounts/agents/${encodeURIComponent(runtimeKind)}/sign-in`, "POST",
      account === undefined ? {} : { account });
  }

  /** ADR-419: stop a waiting sign-in; the card's state changes once the connector has stopped. */
  cancelAgentSignIn(runtimeKind: string, account?: AgentSignInAccount) {
    return this.#request(`/settings/provider-accounts/agents/${encodeURIComponent(runtimeKind)}/sign-in`, "DELETE",
      account === undefined ? {} : { account });
  }

  /** ADR-419: sign out through the agent's connector and return the refreshed saved projection. */
  signOutAgent(runtimeKind: string, account?: AgentSignInAccount) {
    return this.#request(`/settings/provider-accounts/agents/${encodeURIComponent(runtimeKind)}/sign-out`, "POST",
      account === undefined ? {} : { account });
  }

  /** Share the profile-command envelope while retaining the caller-selected operation and additional fields. */
  #profileMutation(
    profile: ProviderProfile,
    expectedVersion: number,
    operation: string,
    additional: Record<string, unknown> = {},
  ) {
    return this.#request(
      `/settings/provider-accounts/${encodeURIComponent(profile.id)}/${operation}`,
      "POST",
      { ...fence(profile, expectedVersion, operation), ...additional },
    );
  }

  /** Validate the response projection and publish only newer versions, breaking equal-version ties by request order. */
  async #request(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: object,
    signal?: AbortSignal,
  ): Promise<ProviderAccountProjection> {
    const sequence = ++this.#requestSequence;
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!response.ok)
      throw serviceRequestFailure(
        response,
        path.includes("/custom")
          ? await readCustomModelFailure(response)
          : "PROVIDER_ACCOUNT_REQUEST_REFUSED",
      );
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 1024 * 1024) throw invalid();
    try {
      const next = projection(
        JSON.parse(new TextDecoder().decode(bytes)) as unknown,
      );
      // A completed refresh supersedes read-only polls started while it ran.
      const publication = path === "/settings/provider-accounts/refresh" ? ++this.#requestSequence : sequence;
      if (
        this.#cachedProjection === undefined ||
        next.version > this.#cachedProjection.version ||
        (next.version === this.#cachedProjection.version &&
          publication > this.#publishedSequence)
      ) {
        this.#cachedProjection = next;
        this.#publishedSequence = publication;
      }
      return this.#cachedProjection;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "PROVIDER_ACCOUNT_RESPONSE_INVALID"
      )
        throw error;
      throw invalid();
    }
  }
}

/** Bind a new profile command to both aggregate version and profile revision. */
function fence(
  profile: ProviderProfile,
  expectedVersion: number,
  operation: string,
) {
  return {
    expectedVersion,
    expectedProfileRevision: profile.revision,
    idempotencyKey: idempotencyKey(operation),
  };
}

/** Create one operation-labelled identity for a newly issued human command. */
function idempotencyKey(operation: string): string {
  return `provider-account:${operation.replaceAll("/", "-")}:${crypto.randomUUID()}`;
}

/** Reject a session-specific command when the selected profile has no active login session. */
function requiredSession(profile: ProviderProfile): string {
  if (profile.activeSession === undefined) throw invalid();
  return profile.activeSession.id;
}

/** Parse the closed provider-account envelope and its bounded profile, driver and launchability collections. */
function projection(value: unknown): ProviderAccountProjection {
  const item = record(value);
  allowedKeys(
    item,
    [
      "id",
      "tenantId",
      "subjectId",
      "version",
      "profiles",
      "drivers",
      "launchability",
      "runtimes",
    ],
    [
      "id",
      "tenantId",
      "subjectId",
      "version",
      "profiles",
      "drivers",
      "launchability",
    ],
  );
  const profiles = array(item["profiles"], 128).map(profile);
  const drivers = array(item["drivers"], 32).map((entry) => {
    const driver = record(entry);
    exactKeys(driver, [
      "driverId",
      "providerKind",
      "runtimeKind",
      "displayName",
      "authenticationMethods",
      "nativeDriverId",
      "loginQualified",
      "disconnectQualified",
    ]);
    return {
      driverId: identifier(driver["driverId"]),
      providerKind: identifier(driver["providerKind"]),
      runtimeKind: identifier(driver["runtimeKind"]),
      displayName: text(driver["displayName"], 128),
      authenticationMethods: array(driver["authenticationMethods"], 8).map(
        authMethod,
      ),
      nativeDriverId: identifier(driver["nativeDriverId"]),
      loginQualified: boolean(driver["loginQualified"]),
      disconnectQualified: boolean(driver["disconnectQualified"]),
    };
  });
  const launchability = array(item["launchability"], 32).map((entry) => {
    const availability = record(entry);
    allowedKeys(
      availability,
      [
        "driverId",
        "providerKind",
        "runtimeKind",
        "displayName",
        "state",
        "reason",
        "observedAt",
        "runtimeVersion",
        "readyProfileIds",
        "profileRequired",
      ],
      [
        "driverId",
        "providerKind",
        "runtimeKind",
        "displayName",
        "state",
        "reason",
        "observedAt",
        "readyProfileIds",
        "profileRequired",
      ],
    );
    const state = string(availability["state"]);
    if (
      ![
        "ready",
        "actionRequired",
        "notInstalled",
        "temporarilyUnavailable",
        "qualificationRequired",
      ].includes(state)
    )
      throw invalid();
    const reason = string(availability["reason"]);
    if (
      ![
        "readyForAgents",
        "providerSignInRequired",
        "apiKeyRequired",
        "profileVerificationRequired",
        "runtimeNotInstalled",
        "runtimeUnavailable",
        "runtimeQualificationRequired",
        "authenticationExpired",
        "providerRateLimited",
        "providerUnavailable",
      ].includes(reason)
    )
      throw invalid();
    return {
      driverId: identifier(availability["driverId"]),
      providerKind: identifier(availability["providerKind"]),
      runtimeKind: identifier(availability["runtimeKind"]),
      displayName: text(availability["displayName"], 128),
      state:
        state as ProviderAccountProjection["launchability"][number]["state"],
      reason:
        reason as ProviderAccountProjection["launchability"][number]["reason"],
      observedAt: instant(availability["observedAt"]),
      ...(availability["runtimeVersion"] === undefined
        ? {}
        : { runtimeVersion: text(availability["runtimeVersion"], 128) }),
      profileRequired: boolean(availability["profileRequired"]),
      readyProfileIds: array(availability["readyProfileIds"], 128).map(
        identifier,
      ),
    };
  });
  return {
    id: identifier(item["id"]),
    tenantId: identifier(item["tenantId"]),
    subjectId: identifier(item["subjectId"]),
    version: integer(item["version"], 0),
    profiles,
    drivers,
    launchability,
    ...(item["runtimes"] === undefined
      ? {}
      : { runtimes: array(item["runtimes"], 32).map(runtime) }),
  };
}

/** Accept a bounded provider model identity, retaining the explicit empty default-selection value. */
function modelId(value: unknown): string {
  const id = string(value);
  if (id !== "" && !/^[A-Za-z0-9~][A-Za-z0-9._:/~\[\]-]{0,127}$/u.test(id))
    throw invalid();
  return id;
}

/** Validate runtime availability and model choices, including consistency between enabled/default flags and saved preferences. */
function runtime(value: unknown): ProviderRuntime {
  const item = record(value);
  allowedKeys(
    item,
    [
      "runtimeKind",
      "discoveryState",
      "displayName",
      "category",
      "state",
      "reason",
      "observedAt",
      "runtimeVersion",
      "models",
      "preferences",
      "modelCatalog",
      "statusDetail",
      "signIn",
      "apiAccount",
      "planUsage",
    ],
    [
      "runtimeKind",
      "displayName",
      "category",
      "state",
      "reason",
      "observedAt",
      "models",
    ],
  );
  const category = string(item["category"]);
  const discoveryState = item["discoveryState"];
  if (discoveryState !== undefined && discoveryState !== "notChecked" && discoveryState !== "checking" && discoveryState !== "checked") throw invalid();
  const state = string(item["state"]);
  const reason = string(item["reason"]);
  if (
    !["api", "acp", "local"].includes(category) ||
    ![
      "ready",
      "actionRequired",
      "notInstalled",
      "temporarilyUnavailable",
      "qualificationRequired",
    ].includes(state) ||
    ![
      "readyForAgents",
      "providerSignInRequired",
      "apiKeyRequired",
      "profileVerificationRequired",
      "runtimeNotInstalled",
      "runtimeUnavailable",
      "runtimeQualificationRequired",
      "authenticationExpired",
      "providerRateLimited",
      "providerUnavailable",
    ].includes(reason)
  )
    throw invalid();
  const shortlist =
    item["runtimeKind"] === "openrouter-api" ||
    item["runtimeKind"] === "ollama-local";
  // Discovery can retain saved IDs which are temporarily unavailable.
  const models = array(
    item["models"],
    item["runtimeKind"] === "custom-api" ? 128 * 256 : shortlist ? 8192 : 256,
  ).map<ProviderRuntime["models"][number]>((entry) => {
    const model = record(entry);
    allowedKeys(
      model,
      [
        "id",
        "label",
        "available",
        "enabled",
        "isDefault",
        "benchmark",
        "metrics",
        "statusDetail",
        "hosting",
        "providerProfileId",
        "controls",
      ],
      ["id", "label", "enabled", "isDefault"],
    );
    const hosting = model["hosting"];
    if (hosting !== undefined && hosting !== "local" && hosting !== "cloud")
      throw invalid();
    return {
      ...(model["statusDetail"] === undefined
        ? {}
        : { statusDetail: text(model["statusDetail"], 1024) }),
      ...(model["controls"] === undefined ? {} : { controls: parseModelControls(model["controls"]) }),
      id: modelId(model["id"]),
      label: text(model["label"], 128),
      enabled: boolean(model["enabled"]),
      isDefault: boolean(model["isDefault"]),
      ...(model["available"] === undefined
        ? {}
        : { available: boolean(model["available"]) }),
      ...(hosting === undefined ? {} : { hosting }),
      ...(model["providerProfileId"] === undefined
        ? {}
        : { providerProfileId: identifier(model["providerProfileId"]) }),
      ...(model["benchmark"] === undefined
        ? {}
        : { benchmark: modelBenchmark(model["benchmark"]) }),
      ...(model["metrics"] === undefined
        ? {}
        : { metrics: modelMetrics(model["metrics"]) }),
    };
  });
  if (new Set(models.map(({ id }) => id)).size !== models.length)
    throw invalid();
  let preferences: ProviderModelPreferences | undefined;
  if (item["preferences"] !== undefined) {
    const pref = record(item["preferences"]);
    exactKeys(pref, ["runtimeKind", "enabledModelIds", "defaultModelId"]);
    preferences = {
      runtimeKind: identifier(pref["runtimeKind"]),
      enabledModelIds: array(
        pref["enabledModelIds"],
        shortlist ? 4096 : 128,
      ).map(modelId),
      defaultModelId: modelId(pref["defaultModelId"]),
    };
    if (
      (category === "local" && !shortlist) ||
      preferences.runtimeKind !== item["runtimeKind"] ||
      (!(shortlist && preferences.defaultModelId === "") &&
        !preferences.enabledModelIds.includes(preferences.defaultModelId)) ||
      (shortlist && preferences.enabledModelIds.includes("")) ||
      new Set(preferences.enabledModelIds).size !==
        preferences.enabledModelIds.length ||
      preferences.enabledModelIds.some(
        (id) => !models.some((model) => model.id === id),
      ) ||
      models.some(
        (model) =>
          model.enabled !== preferences!.enabledModelIds.includes(model.id) ||
          model.isDefault !== (model.id === preferences!.defaultModelId),
      )
    )
      throw invalid();
  } else if (category !== "local" && item["runtimeKind"] !== "openrouter-api")
    throw invalid();
  return {
    runtimeKind: identifier(item["runtimeKind"]),
    displayName: text(item["displayName"], 128),
    category: category as ProviderRuntime["category"],
    ...(discoveryState === undefined ? {} : { discoveryState }),
    state: state as ProviderRuntime["state"],
    reason: reason as ProviderRuntime["reason"],
    observedAt: instant(item["observedAt"]),
    models,
    ...(item["statusDetail"] === undefined
      ? {}
      : { statusDetail: text(item["statusDetail"], 1024) }),
    ...(item["runtimeVersion"] === undefined
      ? {}
      : { runtimeVersion: text(item["runtimeVersion"], 128) }),
    ...(preferences === undefined ? {} : { preferences }),
    ...(item["modelCatalog"] === undefined
      ? {}
      : { modelCatalog: modelCatalog(item["modelCatalog"]) }),
    ...(item["signIn"] === undefined
      ? {}
      : { signIn: agentSignIn(item["signIn"], item["runtimeKind"]) }),
    ...(item["apiAccount"] === undefined
      ? {}
      : { apiAccount: agentApiAccount(item["apiAccount"], item["runtimeKind"]) }),
    ...(item["planUsage"] === undefined ? {} : { planUsage: planUsage(item["planUsage"]) }),
  };
}

/** ADR-496: only Claude Code carries the separate API account; its state and sign-in come from closed lists. */
function agentApiAccount(value: unknown, runtimeKind: unknown): AgentApiAccount {
  const item = record(value);
  allowedKeys(item, ["state", "signIn"], ["state", "signIn"]);
  const state = item["state"];
  if (runtimeKind !== "claude-code-cli" || (state !== "signedIn" && state !== "signedOut" && state !== "unknown")) throw invalid();
  return { state, signIn: agentSignIn(item["signIn"], runtimeKind) };
}

/** ADR-496: a plan's windows: known kinds, whole percents, reset times and the extra-usage flag only. */
function planUsage(value: unknown): PlanUsage {
  const item = record(value);
  allowedKeys(item, ["observedAt", "windows", "extraUsageInUse"], ["observedAt", "windows"]);
  const extra = item["extraUsageInUse"];
  if (extra !== undefined && typeof extra !== "boolean") throw invalid();
  const windows = array(item["windows"], 12).map((entry): PlanUsageWindow => {
    const window = record(entry);
    allowedKeys(window, ["kind", "usedPercent", "resetsAt", "state", "minutes"], ["kind"]);
    const { kind, usedPercent, state, minutes } = window;
    if (
      !(PLAN_USAGE_WINDOW_KINDS as readonly unknown[]).includes(kind) ||
      (usedPercent !== undefined && (!Number.isInteger(usedPercent) || (usedPercent as number) < 0 || (usedPercent as number) > 100)) ||
      (state !== undefined && state !== "allowed" && state !== "warning" && state !== "limited") ||
      (minutes !== undefined && (!Number.isInteger(minutes) || (minutes as number) <= 0 || (minutes as number) > 89_280)) ||
      (usedPercent === undefined && state === undefined)
    ) throw invalid();
    return {
      kind: kind as PlanUsageWindow["kind"],
      ...(usedPercent === undefined ? {} : { usedPercent: usedPercent as number }),
      ...(window["resetsAt"] === undefined ? {} : { resetsAt: instant(window["resetsAt"]) }),
      ...(state === undefined ? {} : { state }),
      ...(minutes === undefined ? {} : { minutes: minutes as number }),
    };
  });
  return {
    observedAt: instant(item["observedAt"]),
    windows,
    ...(extra === undefined ? {} : { extraUsageInUse: extra }),
  };
}

/** ADR-419: only Codex and Claude Code carry a sign-in; its state, code and actions come from closed lists. */
function agentSignIn(value: unknown, runtimeKind: unknown): AgentSignIn {
  const item = record(value);
  allowedKeys(item, ["state", "operation", "reasonCode", "actions"], ["state", "actions"]);
  const { state, operation, reasonCode } = item;
  const actions = array(item["actions"], 3);
  if (
    (runtimeKind !== "codex-cli" && runtimeKind !== "claude-code-cli") ||
    (state !== "idle" && state !== "inProgress" && state !== "failed") ||
    (operation !== undefined && ((operation !== "signIn" && operation !== "signOut") || state !== "inProgress")) ||
    (state === "inProgress" && operation === undefined) ||
    (state === "failed") !== (reasonCode !== undefined) ||
    (reasonCode !== undefined && !(AGENT_SIGN_IN_FAILURE_CODES as readonly unknown[]).includes(reasonCode)) ||
    actions.some((action) => action !== "signIn" && action !== "cancel" && action !== "signOut") ||
    new Set(actions).size !== actions.length
  )
    throw invalid();
  return {
    state,
    ...(operation === undefined ? {} : { operation }),
    ...(reasonCode === undefined ? {} : { reasonCode: reasonCode as AgentSignInFailureCode }),
    actions: actions as AgentSignIn["actions"],
  };
}

/** Distinguish a timestamped current catalog from the allowed failed-discovery states. */
function modelCatalog(
  value: unknown,
): NonNullable<ProviderRuntime["modelCatalog"]> {
  const item = record(value);
  allowedKeys(item, ["state", "observedAt", "reasonCode"], ["state"]);
  const state = item["state"];
  const reasonCode = item["reasonCode"];
  if (
    (state !== "current" && state !== "failed") ||
    (state === "current" &&
      (reasonCode !== undefined || item["observedAt"] === undefined)) ||
    (state === "failed" &&
      reasonCode !== "MODEL_DISCOVERY_UNAVAILABLE" &&
      reasonCode !== "MODEL_DISCOVERY_FAILED")
  )
    throw invalid();
  return {
    state,
    ...(item["observedAt"] === undefined
      ? {}
      : { observedAt: instant(item["observedAt"]) }),
    ...(reasonCode === undefined
      ? {}
      : {
          reasonCode: reasonCode as
            "MODEL_DISCOVERY_UNAVAILABLE" | "MODEL_DISCOVERY_FAILED",
        }),
  };
}

/** Validate a percentage benchmark and credential-free HTTPS attribution before displaying reference evidence. */
function modelBenchmark(
  value: unknown,
): NonNullable<ProviderRuntime["models"][number]["benchmark"]> {
  const item = record(value);
  exactKeys(item, [
    "variant",
    "scorePercent",
    "sourceLabel",
    "sourceUrl",
    "methodology",
    "checkedAt",
  ]);
  const variant = string(item["variant"]);
  const score = item["scorePercent"];
  const sourceUrl = text(item["sourceUrl"], 1024);
  if (
    (variant !== "verified" && variant !== "pro") ||
    typeof score !== "number" ||
    !Number.isFinite(score) ||
    score < 0 ||
    score > 100
  )
    throw invalid();
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw invalid();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== ""
  )
    throw invalid();
  return {
    variant,
    scorePercent: score,
    sourceUrl,
    sourceLabel: text(item["sourceLabel"], 128),
    methodology: text(item["methodology"], 512),
    checkedAt: instant(item["checkedAt"]),
  };
}

/** Validate optional metrics and HTTPS attribution, preserving unknown numeric values as null. */
function modelMetrics(
  value: unknown,
): NonNullable<ProviderRuntime["models"][number]["metrics"]> {
  const item = record(value);
  exactKeys(item, [
    "reasoningIndex",
    "codingIndex",
    "agentIndex",
    "gpqaPercent",
    "contextTokens",
    "outputCharactersPerSecond",
    "apiInputUsdPerMillion",
    "apiOutputUsdPerMillion",
    "sourceUrl",
    "sourceLabel",
    "checkedAt",
  ]);

  /** Validate one metric against its own range without converting missing evidence to zero. */
  const numeric = (
    key: string,
    minimum: number,
    maximum: number,
  ): number | null => {
    const entry = item[key];
    if (entry === null) return null;
    if (
      typeof entry !== "number" ||
      !Number.isFinite(entry) ||
      entry < minimum ||
      entry > maximum
    )
      throw invalid();
    return entry;
  };
  const sourceUrl = text(item["sourceUrl"], 1024);
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw invalid();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== ""
  )
    throw invalid();
  const contextTokens = numeric("contextTokens", 1, 100_000_000);
  if (contextTokens !== null && !Number.isSafeInteger(contextTokens))
    throw invalid();
  return {
    reasoningIndex: numeric("reasoningIndex", -1000, 1000),
    codingIndex: numeric("codingIndex", -1000, 1000),
    agentIndex: numeric("agentIndex", -1000, 1000),
    gpqaPercent: numeric("gpqaPercent", 0, 100),
    contextTokens,
    outputCharactersPerSecond: numeric(
      "outputCharactersPerSecond",
      0,
      1_000_000,
    ),
    apiInputUsdPerMillion: numeric("apiInputUsdPerMillion", 0, 1_000_000),
    apiOutputUsdPerMillion: numeric("apiOutputUsdPerMillion", 0, 1_000_000),
    sourceUrl,
    sourceLabel: text(item["sourceLabel"], 128),
    checkedAt: instant(item["checkedAt"]),
  };
}

/** Validate profile lifecycle, permitted actions and paired vault reference/version before projecting account state. */
function profile(value: unknown): ProviderProfile {
  const item = record(value);
  allowedKeys(
    item,
    [
      "id",
      "providerKind",
      "runtimeKind",
      "label",
      "accountHint",
      "authenticationMethod",
      "driverId",
      "state",
      "reason",
      "runtimeVersion",
      "credentialRef",
      "vaultVersion",
      "credentialPosture",
      "lastVerifiedAt",
      "revision",
      "createdAt",
      "updatedAt",
      "activeSession",
      "referenceCount",
      "availableActions",
      "verificationCode",
      "customEndpoint",
    ],
    [
      "id",
      "providerKind",
      "runtimeKind",
      "label",
      "authenticationMethod",
      "driverId",
      "state",
      "reason",
      "credentialPosture",
      "revision",
      "createdAt",
      "updatedAt",
      "referenceCount",
      "availableActions",
    ],
  );
  const active = item["activeSession"];
  const verificationCode = item["verificationCode"];
  if (
    verificationCode !== undefined &&
    (typeof verificationCode !== "string" ||
      !Object.hasOwn(PROVIDER_VERIFICATION_MESSAGES, verificationCode))
  )
    throw invalid();
  const authenticationMethod = authMethod(item["authenticationMethod"]);
  const state = string(item["state"]);
  const allowedStates = [
    "notInstalled",
    "signedOut",
    "starting",
    "awaitingHuman",
    "verifying",
    "ready",
    "expired",
    "cancelled",
    "rejected",
    "revoked",
    "vaultUnavailable",
    "runtimeUnsupported",
    "verificationFailed",
  ];
  if (!allowedStates.includes(state)) throw invalid();
  const actions = array(item["availableActions"], 16).map(string);
  const allowedActions = [
    "signIn",
    "resume",
    "verify",
    "reauthenticate",
    "rotate",
    "disconnect",
    "remove",
    "cancel",
  ];
  if (actions.some((action) => !allowedActions.includes(action)))
    throw invalid();
  const credentialRef = optionalIdentifier(item["credentialRef"]);
  const vaultVersion =
    item["vaultVersion"] === undefined
      ? undefined
      : integer(item["vaultVersion"], 1);
  if ((credentialRef === undefined) !== (vaultVersion === undefined))
    throw invalid();
  return {
    id: identifier(item["id"]),
    providerKind: identifier(item["providerKind"]),
    runtimeKind: identifier(item["runtimeKind"]),
    label: text(item["label"], 128),
    ...(item["accountHint"] === undefined
      ? {}
      : { accountHint: text(item["accountHint"], 128) }),
    authenticationMethod,
    driverId: identifier(item["driverId"]),
    state: state as ProviderProfile["state"],
    reason: identifier(item["reason"]),
    ...(verificationCode === undefined
      ? {}
      : { verificationCode: verificationCode as ProviderVerificationCode }),
    ...(item["runtimeVersion"] === undefined
      ? {}
      : { runtimeVersion: text(item["runtimeVersion"], 128) }),
    ...(credentialRef === undefined
      ? {}
      : { credentialRef, vaultVersion: vaultVersion! }),
    credentialPosture: posture(item["credentialPosture"]),
    ...(item["lastVerifiedAt"] === undefined
      ? {}
      : { lastVerifiedAt: instant(item["lastVerifiedAt"]) }),
    revision: integer(item["revision"], 1),
    createdAt: instant(item["createdAt"]),
    updatedAt: instant(item["updatedAt"]),
    ...(active === undefined ? {} : { activeSession: session(active) }),
    referenceCount: integer(item["referenceCount"], 0),
    availableActions: actions as ProviderProfile["availableActions"],
    ...(item["customEndpoint"] === undefined
      ? {}
      : { customEndpoint: customEndpoint(item["customEndpoint"]) }),
  };
}

/** Parse a credential-free HTTP endpoint and bounded discovered model metadata without interpreting model availability. */
function customEndpoint(
  value: unknown,
): NonNullable<ProviderProfile["customEndpoint"]> {
  const endpoint = record(value);
  allowedKeys(endpoint, ["baseUrl", "observedAt", "models", "kind", "omittedModels", "location"], ["baseUrl", "observedAt", "models"]);
  const baseUrl = text(endpoint["baseUrl"], 2048);
  const kind = endpoint["kind"];
  if (kind !== undefined && kind !== "local" && kind !== "api") throw invalid();
  const location = endpoint["location"];
  if (location !== undefined && location !== "thisMachine" && location !== "localNetwork" && location !== "remote") throw invalid();
  const parsed = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw invalid();
  return {
    baseUrl,
    observedAt: instant(endpoint["observedAt"]),
    ...(kind === undefined ? {} : { kind }),
    ...(location === undefined ? {} : { location }),
    ...(endpoint["omittedModels"] === undefined
      ? {}
      : { omittedModels: integer(endpoint["omittedModels"], 1) }),
    models: array(endpoint["models"], 256).map((entry) => {
      const model = record(entry);
      allowedKeys(
        model,
        [
          "id",
          "upstreamId",
          "label",
          "contextWindowTokens",
          "tools",
          "vision",
          "reasoning",
        ],
        ["id", "upstreamId", "label"],
      );
      return {
        id: identifier(model["id"]),
        upstreamId: text(model["upstreamId"], 2048),
        label: text(model["label"], 128),
        ...(model["contextWindowTokens"] === undefined
          ? {}
          : { contextWindowTokens: integer(model["contextWindowTokens"], 1) }),
        ...(model["tools"] === undefined
          ? {}
          : { tools: boolean(model["tools"]) }),
        ...(model["vision"] === undefined
          ? {}
          : { vision: boolean(model["vision"]) }),
        ...(model["reasoning"] === undefined
          ? {}
          : { reasoning: boolean(model["reasoning"]) }),
      };
    }),
  };
}

/** Parse an in-progress login session and its timestamps for authentication UI. */
function session(value: unknown) {
  const item = record(value);
  exactKeys(item, ["id", "state", "createdAt", "expiresAt"]);
  if (
    !["starting", "awaitingHuman", "verifying"].includes(string(item["state"]))
  )
    throw invalid();
  return {
    id: identifier(item["id"]),
    state: item["state"] as "starting" | "awaitingHuman" | "verifying",
    createdAt: instant(item["createdAt"]),
    expiresAt: instant(item["expiresAt"]),
  };
}

/** Accept only the supported authentication method vocabulary. */
function authMethod(value: unknown): ProviderAuthenticationMethod {
  if (
    value !== "oauth" &&
    value !== "deviceCode" &&
    value !== "apiKey" &&
    value !== "local"
  )
    throw invalid();
  return value;
}

/** Validate credential freshness independently of the profile authentication state. */
function posture(value: unknown): ProviderProfile["credentialPosture"] {
  if (
    !["notApplicable", "current", "rotationDue", "expired", "unknown"].includes(
      string(value),
    )
  )
    throw invalid();
  return value as ProviderProfile["credentialPosture"];
}

/** Require an object before reading untrusted provider projection fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalid();
  return value as Record<string, unknown>;
}

/** Enforce the collection-specific projection count limit. */
function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw invalid();
  return value;
}

/** Reject missing or unexpected fields in a fixed projection shape. */
function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, i) => key !== expected[i])
  )
    throw invalid();
}

/** Allow declared optional fields while enforcing the required projection fields. */
function allowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
): void {
  const keys = Object.keys(value);
  if (
    keys.some((key) => !allowed.includes(key)) ||
    required.some((key) => !keys.includes(key))
  ) {
    throw invalid();
  }
}

/** Require wire text without coercing numbers or other values. */
function string(value: unknown): string {
  if (typeof value !== "string") throw invalid();
  return value;
}

/** Require nonempty bounded text without embedded NUL characters. */
function text(value: unknown, maximum: number): string {
  const result = string(value);
  if (result.length === 0 || result.length > maximum || result.includes("\0"))
    throw invalid();
  return result;
}

/** Validate opaque account and runtime coordinates against their bounded wire grammar. */
function identifier(value: unknown): string {
  const result = string(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u.test(result)) throw invalid();
  return result;
}

/** Preserve omission of an optional coordinate while validating present values. */
function optionalIdentifier(value: unknown): string | undefined {
  return value === undefined ? undefined : identifier(value);
}

/** Require a safe integer at or above the field-specific minimum. */
function integer(value: unknown, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum)
    throw invalid();
  return value as number;
}

/** Reject truthy substitutes for explicit projection flags. */
function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalid();
  return value;
}

/** Require a parseable timestamp while preserving its wire representation. */
function instant(value: unknown): string {
  const result = string(value);
  if (Number.isNaN(Date.parse(result))) throw invalid();
  return result;
}

/** Return a stable parser failure without including account or response content. */
function invalid(): Error {
  return new Error("PROVIDER_ACCOUNT_RESPONSE_INVALID");
}
