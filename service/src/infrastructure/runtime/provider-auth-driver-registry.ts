/** Project provider authentication observations from qualified native drivers and installed-agent readiness. Credentials remain opaque references; driver qualification controls supported account actions. */
import type {
  CodingAgentReadinessObservation,
  CodingAgentReadinessPort,
  ProviderAuthDriverDescriptor,
  ProviderAuthDriverObservation,
  ProviderAuthDriverPort,
} from "../../ports/index.js";

const DRIVERS: readonly ProviderAuthDriverDescriptor[] = Object.freeze([
  Object.freeze({ driverId: "custom.api", providerKind: "custom", runtimeKind: "custom-api",
    displayName: "OpenAI-compatible", authenticationMethods: Object.freeze(["local", "apiKey"] as const),
    nativeDriverId: "custom.api", loginQualified: true, disconnectQualified: true }),
  Object.freeze({ driverId: "openrouter.api", providerKind: "openrouter", runtimeKind: "openrouter-api",
    displayName: "OpenRouter", authenticationMethods: Object.freeze(["apiKey"] as const),
    nativeDriverId: "openrouter.api", loginQualified: true, disconnectQualified: true }),
  Object.freeze({
    driverId: "codex.subscription",
    providerKind: "openai",
    runtimeKind: "codex-cli",
    displayName: "OpenAI Codex",
    authenticationMethods: Object.freeze(["oauth"] as const),
    nativeDriverId: "codex.subscription",
    // ADR-119 verification 11: expose actions only after an exact installed
    // sign-in/disconnect qualification is recorded for the release candidate.
    loginQualified: false,
    disconnectQualified: false,
  }),
  Object.freeze({
    driverId: "claude.subscription",
    providerKind: "anthropic",
    runtimeKind: "claude-code-cli",
    displayName: "Anthropic Claude",
    authenticationMethods: Object.freeze(["oauth"] as const),
    nativeDriverId: "claude.subscription",
    loginQualified: false,
    disconnectQualified: false,
  }),
  Object.freeze({
    driverId: "muse.subscription",
    providerKind: "muse",
    runtimeKind: "muse-code-cli",
    displayName: "Muse Code",
    authenticationMethods: Object.freeze(["oauth"] as const),
    nativeDriverId: "muse.subscription",
    // Muse owns its local sign-in; native account mutations remain unqualified.
    loginQualified: false,
    disconnectQualified: false,
  }),
  Object.freeze({
    driverId: "nvidia.kimi-api",
    providerKind: "nvidia",
    runtimeKind: "nvidia-kimi-api",
    displayName: "NVIDIA Kimi K3 API",
    authenticationMethods: Object.freeze(["apiKey"] as const),
    nativeDriverId: "nvidia.kimi-api",
    loginQualified: true,
    disconnectQualified: true,
  }),
]);

/** Expose reviewed authentication drivers and translate their observed readiness into account states. */
export class ProviderAuthDriverRegistry implements ProviderAuthDriverPort {
  readonly #readiness: CodingAgentReadinessPort;
  readonly #qualified: ReadonlySet<string>;
  readonly #verifyApiCredential: ((credential: {
    readonly providerProfileId: string;
    readonly credentialRef: string;
    readonly vaultVersion: number;
    readonly profileRevision: number;
  }, driverId?: string) => Promise<ProviderAuthDriverObservation>) | undefined;

  /** Validate qualified driver identities and retain readiness plus optional native API verification. */
  constructor(
    readiness: CodingAgentReadinessPort,
    qualifiedDriverIds: readonly string[] = ["nvidia.kimi-api", "openrouter.api"],
    verifyApiCredential?: (credential: {
      readonly providerProfileId: string;
      readonly credentialRef: string;
      readonly vaultVersion: number;
      readonly profileRevision: number;
    }, driverId?: string) => Promise<ProviderAuthDriverObservation>,
  ) {
    this.#readiness = readiness;
    if (qualifiedDriverIds.some((driverId) =>
      !DRIVERS.some((driver) => driver.driverId === driverId)
    )) throw new Error("PROVIDER_AUTH_QUALIFICATION_INVALID");
    this.#qualified = new Set(qualifiedDriverIds);
    this.#verifyApiCredential = verifyApiCredential;
  }

  /** Return isolated descriptors with login/disconnect qualification applied to the current installation. */
  async listDrivers(): Promise<readonly ProviderAuthDriverDescriptor[]> {
    return structuredClone(DRIVERS.map((driver) => ({
      ...driver,
      loginQualified: driver.driverId === "custom.api" || this.#qualified.has(driver.driverId),
      disconnectQualified: driver.driverId === "custom.api" || this.#qualified.has(driver.driverId),
    })));
  }

  /** Verify supported API credentials or refresh installed-agent readiness, preserving distinct unavailable and signed-out states. */
  async observe(
    driverId: string,
    credential?: {
      readonly providerProfileId: string;
      readonly credentialRef: string;
      readonly vaultVersion: number;
      readonly profileRevision: number;
    },
  ): Promise<ProviderAuthDriverObservation> {
    const driver = DRIVERS.find((candidate) => candidate.driverId === driverId);
    if (driver === undefined) throw new Error("PROVIDER_AUTH_DRIVER_NOT_FOUND");
    if (driverId === "nvidia.kimi-api" || driverId === "openrouter.api") {
      const runtimeVersion = driverId === "openrouter.api" ? "openrouter-api-v1" : "nvidia-openai-compatible-v1";
      if (!this.#qualified.has(driverId)) {
        return {
          installationState: "installed",
          authenticationState: "unavailable",
          reason: "runtimeUnsupported",
          runtimeVersion,
        };
      }
      if (credential === undefined) {
        return {
          installationState: "installed",
          authenticationState: "signedOut",
          reason: "loginRequired",
          runtimeVersion,
        };
      }
      if (this.#verifyApiCredential === undefined) {
        return {
          installationState: "installed",
          authenticationState: "unavailable",
          reason: "backendUnavailable",
          runtimeVersion,
        };
      }
      return this.#verifyApiCredential(credential, driverId);
    }
    const observations = await this.#readiness.refresh().catch(() =>
      this.#readiness.snapshot()
    );
    return boundedObservation(observations.find(
      ({ runtimeKind }) => runtimeKind === driver.runtimeKind,
    ));
  }
}

/** Represent installations without an available authentication-driver surface. */
export class UnavailableProviderAuthDriverRegistry implements ProviderAuthDriverPort {
  /** Advertise no account actions when authentication drivers are unavailable. */
  async listDrivers(): Promise<readonly ProviderAuthDriverDescriptor[]> {
    return [];
  }

  /** Reject observation rather than fabricating readiness without an installed driver. */
  async observe(): Promise<ProviderAuthDriverObservation> {
    throw new Error("PROVIDER_AUTH_DRIVER_NOT_FOUND");
  }
}

/** Translate installed-agent discovery into account readiness without inventing a missing version or successful login. */
function boundedObservation(
  observation: CodingAgentReadinessObservation | undefined,
): ProviderAuthDriverObservation {
  if (observation === undefined || observation.state === "notInstalled") {
    return {
      installationState: "notInstalled",
      authenticationState: "unavailable",
      reason: "notInstalled",
    };
  }
  if (observation.state === "available") {
    return {
      installationState: "installed",
      authenticationState: "ready",
      reason: "authenticated",
      ...(observation.version === undefined
        ? {}
        : { runtimeVersion: observation.version }),
    };
  }
  if (observation.state === "loginRequired") {
    return {
      installationState: "installed",
      authenticationState: "signedOut",
      reason: "loginRequired",
      ...(observation.version === undefined
        ? {}
        : { runtimeVersion: observation.version }),
    };
  }
  return {
    installationState: observation.version === undefined ? "unknown" : "installed",
    authenticationState: "unavailable",
    reason: observation.reason === "statusUnreadable"
      ? "statusUnreadable"
      : observation.reason === "acpUnsupported"
        ? "runtimeUnsupported"
        : "backendUnavailable",
    ...(observation.version === undefined
      ? {}
      : { runtimeVersion: observation.version }),
  };
}
