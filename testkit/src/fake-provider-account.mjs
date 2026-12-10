/** Fixed provider-account and authentication observations for tests; no sign-in or credential storage occurs. */

const CODEX_DRIVER = Object.freeze({
  driverId: "codex.subscription",
  providerKind: "openai",
  runtimeKind: "codex-cli",
  displayName: "OpenAI Codex",
  authenticationMethods: ["oauth"],
  nativeDriverId: "codex.subscription",
  loginQualified: true,
  disconnectQualified: true,
});

const CLAUDE_DRIVER = Object.freeze({
  driverId: "claude.subscription",
  providerKind: "anthropic",
  runtimeKind: "claude-code-cli",
  displayName: "Anthropic Claude",
  authenticationMethods: ["oauth"],
  nativeDriverId: "claude.subscription",
  loginQualified: true,
  disconnectQualified: true,
});

const MUSE_DRIVER = Object.freeze({
  driverId: "muse.subscription",
  providerKind: "muse",
  runtimeKind: "muse-code-cli",
  displayName: "Muse Code",
  authenticationMethods: ["oauth"],
  nativeDriverId: "muse.subscription",
  loginQualified: false,
  disconnectQualified: false,
});

/** Build overridable model preferences and signed-out provider profile fixtures. */
export class FakeProviderAccountFactory {
  /** Return default Codex model preferences with shallow caller overrides. */
  modelPreferences(overrides = {}) {
    return { runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-astra"], defaultModelId: "gpt-6-astra", ...overrides };
  }

  /** Return a stable signed-out profile with shallow caller overrides. */
  profile(overrides = {}) {
    return {
      id: "provider-profile:1",
      providerKind: "openai",
      runtimeKind: "codex-cli",
      label: "Work account",
      accountHint: "work",
      authenticationMethod: "oauth",
      driverId: "codex.subscription",
      observedState: "signedOut",
      observedReason: "loginRequired",
      runtimeVersion: "1.2.3",
      occurredAt: "2026-08-30T00:00:00.000Z",
      ...overrides,
    };
  }
}

/** Deterministic fake for the closed, release-owned provider-auth driver port. */
export class FakeProviderAuthDriverRegistry {
  #drivers;
  #observations;

  /** Snapshot the injected driver catalog and per-driver authentication observations. */
  constructor({
    drivers = [CODEX_DRIVER, CLAUDE_DRIVER],
    observations = {
      "codex.subscription": {
        installationState: "installed",
        authenticationState: "signedOut",
        reason: "loginRequired",
        runtimeVersion: "1.2.3",
      },
      "claude.subscription": {
        installationState: "installed",
        authenticationState: "signedOut",
        reason: "loginRequired",
        runtimeVersion: "2.3.4",
      },
    },
  } = {}) {
    this.#drivers = structuredClone(drivers);
    this.#observations = new Map(Object.entries(structuredClone(observations)));
  }

  /** Return detached release-driver descriptors. */
  async listDrivers() {
    return structuredClone(this.#drivers);
  }

  /** Read a detached configured observation or reject an unconfigured driver. */
  async observe(driverId) {
    const observation = this.#observations.get(driverId);
    if (observation === undefined) throw new Error("PROVIDER_AUTH_DRIVER_NOT_FOUND");
    return structuredClone(observation);
  }

  /** Replace one driver observation with a detached fixture. */
  setObservation(driverId, observation) {
    this.#observations.set(driverId, structuredClone(observation));
  }
}

export const fakeProviderAuthDrivers = Object.freeze({
  codex: CODEX_DRIVER,
  claude: CLAUDE_DRIVER,
  muse: MUSE_DRIVER,
});
