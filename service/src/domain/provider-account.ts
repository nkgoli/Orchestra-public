/** Provider-account state records explicit profiles, bounded login sessions and native credential references; authentication I/O belongs to adapters. */
import type { JsonObject } from "./platform-event.js";
import { validateCustomModelEndpoint, type CustomModelEndpoint } from "./custom-model-endpoint.js";
import { isProviderModelId, LIVE_MODEL_RUNTIME_KINDS, validateProviderModelPreferences, type ProviderModelPreferences } from "./provider-model-preferences.js";

export const PROVIDER_ACCOUNT_EVENT_SCHEMA =
  "orchestra.providerAccount.event.v1";

export const PROVIDER_KINDS = [
  "custom",
  "openai",
  "anthropic",
  "github",
  "google",
  "qwen",
  "muse",
  "xai",
  "openrouter",
  "nvidia",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const PROVIDER_RUNTIME_KINDS = [
  "custom-api",
  "codex-cli",
  "claude-code-cli",
  "github-copilot-cli",
  "gemini-cli",
  "qwen-code-cli",
  "muse-code-cli",
  "grok-build-cli",
  "openrouter-api",
  "nvidia-kimi-api",
] as const;
export type ProviderRuntimeKind = (typeof PROVIDER_RUNTIME_KINDS)[number];

export const PROVIDER_AUTHENTICATION_METHODS = [
  "oauth",
  "deviceCode",
  "apiKey",
  "local",
] as const;
export type ProviderAuthenticationMethod =
  (typeof PROVIDER_AUTHENTICATION_METHODS)[number];

export const PROVIDER_PROFILE_STATES = [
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
] as const;
export type ProviderProfileState = (typeof PROVIDER_PROFILE_STATES)[number];

export const PROVIDER_PROFILE_REASONS = [
  "notInstalled",
  "loginRequired",
  "loginStarting",
  "awaitingHuman",
  "verificationPending",
  "authenticated",
  "expired",
  "cancelled",
  "rejected",
  "revoked",
  "vaultUnavailable",
  "runtimeUnsupported",
  "statusUnreadable",
  "backendUnavailable",
  "verificationFailed",
] as const;
export type ProviderProfileReason = (typeof PROVIDER_PROFILE_REASONS)[number];

export const PROVIDER_VERIFICATION_CODES = [
  "PROVIDER_VERIFIED", "PROVIDER_API_KEY_INVALID", "PROVIDER_AUTHENTICATION_REJECTED",
  "PROVIDER_RATE_LIMITED", "PROVIDER_REQUEST_TIMEOUT", "PROVIDER_UNREACHABLE",
  "PROVIDER_REQUEST_REJECTED", "PROVIDER_RESPONSE_INVALID", "NATIVE_CREDENTIAL_BROKER_TIMEOUT",
  "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT", "PROVIDER_VERIFICATION_UNAVAILABLE",
] as const;
export type ProviderVerificationCode = (typeof PROVIDER_VERIFICATION_CODES)[number];

export type ProviderCredentialPosture =
  | "notApplicable"
  | "current"
  | "rotationDue"
  | "expired"
  | "unknown";

/** One expiring interactive authentication attempt retained while starting, waiting for the human or verifying. */
export interface ProviderAuthSession {
  readonly id: string;
  readonly state: "starting" | "awaitingHuman" | "verifying";
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Versioned provider/runtime selection and observed readiness, with optional endpoint metadata and opaque credential coordinates. */
export interface ProviderProfile {
  readonly customEndpoint?: CustomModelEndpoint;
  readonly id: string;
  readonly providerKind: ProviderKind;
  readonly runtimeKind: ProviderRuntimeKind;
  readonly label: string;
  readonly accountHint?: string;
  readonly authenticationMethod: ProviderAuthenticationMethod;
  readonly driverId: string;
  readonly state: ProviderProfileState;
  readonly reason: ProviderProfileReason;
  readonly verificationCode?: ProviderVerificationCode;
  readonly runtimeVersion?: string;
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly credentialPosture: ProviderCredentialPosture;
  readonly lastVerifiedAt?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activeSession?: ProviderAuthSession;
}

/** Removal evidence retires the exact profile revision and prevents reusing its identity. */
export interface ProviderProfileRemoval {
  readonly providerProfileId: string;
  readonly profileRevision: number;
  readonly removedAt: string;
  readonly auditHash: string;
}

/** One provider-advertised model retained as bounded, non-secret catalog metadata. */
export interface ProviderAdvertisedModel {
  readonly id: string;
  /** Contract-neutral, schema-validated provider metadata; wire DTOs stay at the boundary (ADR-008). */
  readonly controls?: JsonObject;
  readonly label: string;
  readonly description?: string;
}

/** Last successful provider catalog snapshot, separate from user-enabled models and defaults. */
export interface ProviderModelCatalogSnapshot {
  readonly runtimeKind: (typeof LIVE_MODEL_RUNTIME_KINDS)[number];
  readonly observedAt: string;
  readonly models: readonly ProviderAdvertisedModel[];
}

/** Subject-owned account profiles, model preferences and successful discovery snapshots in one versioned event stream. */
export interface ProviderAccountRegistryState {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly version: number;
  readonly profiles: readonly ProviderProfile[];
  readonly removals: readonly ProviderProfileRemoval[];
  readonly modelPreferences?: readonly ProviderModelPreferences[];
  readonly modelCatalogs?: readonly ProviderModelCatalogSnapshot[];
}

export type ProviderAccountAction =
  | "modelPreferencesChanged"
  | "modelCatalogsRefreshed"
  | "profileCreated"
  | "loginStarted"
  | "loginAwaitingHuman"
  | "verificationStarted"
  | "profileVerified"
  | "profileVerificationFailed"
  | "loginCancelled"
  | "credentialAttached"
  | "profileDisconnected"
  | "profileRemoved";

/** Full next profile state and prior registry version for an atomic append. */
export interface ProviderAccountProfileTransition {
  readonly type: typeof PROVIDER_ACCOUNT_EVENT_SCHEMA;
  readonly action: Exclude<ProviderAccountAction, "profileRemoved" | "modelPreferencesChanged" | "modelCatalogsRefreshed">;
  readonly previousVersion: number;
  readonly profile: ProviderProfile;
}

/** Retires a profile through durable removal metadata instead of replacing its authentication state. */
export interface ProviderAccountRemovalTransition {
  readonly type: typeof PROVIDER_ACCOUNT_EVENT_SCHEMA;
  readonly action: "profileRemoved";
  readonly previousVersion: number;
  readonly removal: ProviderProfileRemoval;
}

export type ProviderAccountTransition =
  | ProviderAccountProfileTransition
  | { readonly type: typeof PROVIDER_ACCOUNT_EVENT_SCHEMA;
      readonly action: "modelPreferencesChanged";
      readonly previousVersion: number;
      readonly modelPreferences: ProviderModelPreferences }
  | { readonly type: typeof PROVIDER_ACCOUNT_EVENT_SCHEMA;
      readonly action: "modelCatalogsRefreshed";
      readonly previousVersion: number;
      readonly catalogs: readonly ProviderModelCatalogSnapshot[] }
  | ProviderAccountRemovalTransition;

/** Signals invalid profile configuration, stale revisions or mismatched authentication sessions. */
export class ProviderAccountInvariantError extends Error {
  override readonly name = "ProviderAccountInvariantError";
}

/** Validates an unused profile identity and supplied observation, then creates revision one without performing authentication. */
export function createProviderProfile(
  state: ProviderAccountRegistryState | undefined,
  input: {
    readonly id: string;
    readonly providerKind: ProviderKind;
    readonly runtimeKind: ProviderRuntimeKind;
    readonly label: string;
    readonly accountHint?: string;
    readonly authenticationMethod: ProviderAuthenticationMethod;
    readonly driverId: string;
    readonly observedState: "notInstalled" | "signedOut" | "ready" | "runtimeUnsupported";
    readonly customEndpoint?: CustomModelEndpoint;
    readonly credentialRef?: string;
    readonly vaultVersion?: number;
    readonly observedReason:
      | "notInstalled"
      | "loginRequired"
      | "authenticated"
      | "statusUnreadable"
      | "runtimeUnsupported"
      | "backendUnavailable";
    readonly runtimeVersion?: string;
    readonly occurredAt: string;
  },
): ProviderAccountProfileTransition {
  identifier(input.id);
  if (
    state?.profiles.some(({ id }) => id === input.id) === true ||
    state?.removals.some(({ providerProfileId }) => providerProfileId === input.id) === true
  ) {
    throw new ProviderAccountInvariantError("provider profile id cannot be reused");
  }
  if (state !== undefined && state.profiles.length >= 128) {
    throw new ProviderAccountInvariantError("provider profile limit exceeded");
  }
  enumValue(input.providerKind, PROVIDER_KINDS, "provider kind");
  enumValue(input.runtimeKind, PROVIDER_RUNTIME_KINDS, "runtime kind");
  enumValue(
    input.authenticationMethod,
    PROVIDER_AUTHENTICATION_METHODS,
    "authentication method",
  );
  boundedText(input.label, 128, "profile label");
  optionalText(input.accountHint, 128, "account hint");
  identifier(input.driverId);
  optionalText(input.runtimeVersion, 128, "runtime version");
  const occurredAt = instant(input.occurredAt);
  const profile: ProviderProfile = {
    ...(input.customEndpoint === undefined ? {} : { customEndpoint: input.customEndpoint }),
    ...(input.credentialRef === undefined ? {} : { credentialRef: input.credentialRef, vaultVersion: input.vaultVersion! }),
    id: input.id,
    providerKind: input.providerKind,
    runtimeKind: input.runtimeKind,
    label: input.label.trim(),
    ...(input.accountHint === undefined
      ? {}
      : { accountHint: input.accountHint.trim() }),
    authenticationMethod: input.authenticationMethod,
    driverId: input.driverId,
    state: input.observedState,
    reason: input.observedReason,
    ...(input.runtimeVersion === undefined
      ? {}
      : { runtimeVersion: input.runtimeVersion }),
    credentialPosture:
      input.authenticationMethod === "apiKey" ? (input.credentialRef !== undefined && input.observedState === "ready" ? "current" : "unknown") : "notApplicable",
    ...(input.observedState === "ready" ? { lastVerifiedAt: occurredAt } : {}),
    revision: 1,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  };
  validateProfile(profile);
  return transition(state, "profileCreated", profile);
}

/** Starts one expiring interactive session after checking profile revision, runtime availability and absence of an existing session. */
export function startProviderLogin(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
    readonly sessionId: string;
    readonly occurredAt: string;
    readonly expiresAt: string;
  },
): ProviderAccountProfileTransition {
  const profile = expectedProfile(state, input);
  if (profile.authenticationMethod === "apiKey" || profile.authenticationMethod === "local") {
    throw new ProviderAccountInvariantError("profile does not use interactive login");
  }
  if (profile.activeSession !== undefined) {
    throw new ProviderAccountInvariantError("provider profile already has an active session");
  }
  if (profile.state === "notInstalled" || profile.state === "runtimeUnsupported") {
    throw new ProviderAccountInvariantError("provider runtime is unavailable");
  }
  identifier(input.sessionId);
  const occurredAt = instant(input.occurredAt);
  const expiresAt = instant(input.expiresAt);
  if (Date.parse(expiresAt) <= Date.parse(occurredAt)) {
    throw new ProviderAccountInvariantError("provider auth session expiry is invalid");
  }
  return transition(state, "loginStarted", revise(profile, occurredAt, {
    state: "starting",
    reason: "loginStarting",
    activeSession: {
      id: input.sessionId,
      state: "starting",
      createdAt: occurredAt,
      expiresAt,
    },
  }));
}

/** Advances only the expected unexpired starting session to its human interaction stage. */
export function markProviderLoginAwaitingHuman(
  state: ProviderAccountRegistryState,
  input: SessionMutationInput,
): ProviderAccountProfileTransition {
  const profile = expectedSession(state, input, "starting");
  const occurredAt = nonExpired(profile, input.occurredAt);
  return transition(state, "loginAwaitingHuman", revise(profile, occurredAt, {
    state: "awaitingHuman",
    reason: "awaitingHuman",
    activeSession: {
      ...profile.activeSession!,
      state: "awaitingHuman",
    },
  }));
}

/** Checks the exact interactive session when present and requires credential coordinates for API-key profiles before verification starts. */
export function startProviderVerification(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
    readonly sessionId?: string;
    readonly occurredAt: string;
  },
): ProviderAccountProfileTransition {
  const profile = expectedProfile(state, input);
  let occurredAt: string;
  if (input.sessionId !== undefined) {
    occurredAt = nonExpired(
      expectedSession(state, { ...input, sessionId: input.sessionId }, "awaitingHuman"),
      input.occurredAt,
    );
  } else {
    if (profile.activeSession !== undefined) {
      throw new ProviderAccountInvariantError("provider auth session id is required");
    }
    occurredAt = instant(input.occurredAt);
  }
  if (
    profile.authenticationMethod === "apiKey" &&
    (profile.credentialRef === undefined || profile.vaultVersion === undefined)
  ) {
    throw new ProviderAccountInvariantError("API credential is absent");
  }
  return transition(state, "verificationStarted", revise(profile, occurredAt, {
    state: "verifying",
    reason: "verificationPending",
    verificationCode: undefined,
    ...(profile.activeSession === undefined
      ? {}
      : {
          activeSession: {
            ...profile.activeSession,
            state: "verifying",
          },
        }),
  }));
}

/** Applies the adapter's result only to a verifying profile, clears the session and preserves a distinct failure reason/code. */
export function finishProviderVerification(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
    readonly ready: boolean;
    readonly reason:
      | "authenticated"
      | "notInstalled"
      | "loginRequired"
      | "statusUnreadable"
      | "runtimeUnsupported"
      | "backendUnavailable"
      | "verificationFailed";
    readonly verificationCode?: ProviderVerificationCode;
    readonly runtimeVersion?: string;
    readonly occurredAt: string;
  },
): ProviderAccountProfileTransition {
  const profile = expectedProfile(state, input);
  if (profile.state !== "verifying") {
    throw new ProviderAccountInvariantError("provider profile is not verifying");
  }
  optionalText(input.runtimeVersion, 128, "runtime version");
  const occurredAt = instant(input.occurredAt);
  return transition(
    state,
    input.ready ? "profileVerified" : "profileVerificationFailed",
    revise(profile, occurredAt, {
      state: input.ready ? "ready" : failureState(input.reason),
      reason: input.ready ? "authenticated" : input.reason,
      verificationCode: profile.authenticationMethod !== "apiKey" ? undefined : input.ready
        ? "PROVIDER_VERIFIED" : input.verificationCode === "PROVIDER_VERIFIED" ? "PROVIDER_VERIFICATION_UNAVAILABLE"
          : input.verificationCode ?? "PROVIDER_VERIFICATION_UNAVAILABLE",
      ...(input.runtimeVersion === undefined
        ? {}
        : { runtimeVersion: input.runtimeVersion }),
      ...(input.ready ? { lastVerifiedAt: occurredAt } : {}),
      activeSession: undefined,
    }),
  );
}

/**
 * Refreshes discovered models for the same custom endpoint URL; switching the URL or its kind is not an implicit refresh.
 * ADR-411: an API account keeps the name the human gave it; a server's name follows its models as before.
 */
export function refreshCustomProviderProfile(state: ProviderAccountRegistryState, input: {
  readonly providerProfileId: string; readonly expectedProfileRevision: number;
  readonly endpoint: CustomModelEndpoint; readonly occurredAt: string;
}): ProviderAccountProfileTransition {
  const profile = expectedProfile(state, input);
  if (profile.runtimeKind !== "custom-api") throw new ProviderAccountInvariantError("custom profile required");
  validateCustomModelEndpoint(input.endpoint);
  if (profile.customEndpoint?.baseUrl !== input.endpoint.baseUrl || profile.customEndpoint.kind !== input.endpoint.kind)
    throw new ProviderAccountInvariantError("endpoint changed");
  return transition(state, "profileVerified", revise(profile, input.occurredAt, {
    customEndpoint: input.endpoint, state: "ready", reason: "authenticated", lastVerifiedAt: input.occurredAt,
    label: input.endpoint.kind === "api" ? profile.label
      : input.endpoint.models.length === 1 ? input.endpoint.models[0]!.label : new URL(input.endpoint.baseUrl).host,
  }));
}

/** Clears only the exact current authentication session and records cancellation. */
export function cancelProviderLogin(
  state: ProviderAccountRegistryState,
  input: SessionMutationInput,
): ProviderAccountProfileTransition {
  const profile = expectedSession(state, input);
  return transition(state, "loginCancelled", revise(profile, input.occurredAt, {
    state: "cancelled",
    reason: "cancelled",
    activeSession: undefined,
  }));
}

/** Attaches a versioned vault reference to an API-key profile and starts verification; no secret value is stored here. */
export function attachProviderCredential(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
    readonly credentialRef: string;
    readonly vaultVersion: number;
    readonly occurredAt: string;
  },
): ProviderAccountProfileTransition {
  const profile = expectedProfile(state, input);
  if (profile.authenticationMethod !== "apiKey") {
    throw new ProviderAccountInvariantError("profile does not use an API key");
  }
  identifier(input.credentialRef);
  positiveInteger(input.vaultVersion, "vault version");
  return transition(state, "credentialAttached", revise(profile, input.occurredAt, {
    verificationCode: undefined,
    credentialRef: input.credentialRef,
    vaultVersion: input.vaultVersion,
    credentialPosture: "current",
    state: "verifying",
    reason: "verificationPending",
  }));
}

/** Requires any interactive session to be cancelled first, then clears API-key references and records sign-out or revocation. */
export function disconnectProviderProfile(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
    readonly reason: "loginRequired" | "revoked";
    readonly occurredAt: string;
  },
): ProviderAccountProfileTransition {
  const profile = expectedProfile(state, input);
  if (profile.activeSession !== undefined) {
    throw new ProviderAccountInvariantError("active provider auth session must be cancelled");
  }
  return transition(state, "profileDisconnected", revise(profile, input.occurredAt, {
    state: input.reason === "revoked" ? "revoked" : "signedOut",
    reason: input.reason,
    activeSession: undefined,
    ...(profile.authenticationMethod === "apiKey"
      ? {
          credentialRef: undefined,
          vaultVersion: undefined,
          credentialPosture: "unknown" as const,
        }
      : {}),
  }));
}

/** Produces removal evidence for the exact inactive-session profile revision and validated audit digest. */
export function removeProviderProfile(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
    readonly occurredAt: string;
    readonly auditHash: string;
  },
): ProviderAccountRemovalTransition {
  const profile = expectedProfile(state, input);
  if (profile.activeSession !== undefined) {
    throw new ProviderAccountInvariantError("active provider auth session must be cancelled");
  }
  if (!/^[a-f0-9]{64}$/u.test(input.auditHash)) {
    throw new ProviderAccountInvariantError("provider profile removal audit hash is invalid");
  }
  return {
    type: PROVIDER_ACCOUNT_EVENT_SCHEMA,
    action: "profileRemoved",
    previousVersion: state.version,
    removal: {
      providerProfileId: profile.id,
      profileRevision: profile.revision,
      removedAt: instant(input.occurredAt),
      auditHash: input.auditHash,
    },
  };
}

/** Checks registry identity and continuity, then applies a profile revision, exact removal or runtime-specific model-preference replacement. */
export function applyProviderAccountTransition(
  state: ProviderAccountRegistryState | undefined,
  next: ProviderAccountTransition,
  identity: {
    readonly registryId: string;
    readonly tenantId: string;
    readonly subjectId: string;
  },
): ProviderAccountRegistryState {
  if (
    next.type !== PROVIDER_ACCOUNT_EVENT_SCHEMA ||
    next.previousVersion !== (state?.version ?? 0)
  ) {
    throw new ProviderAccountInvariantError("provider account transition is not contiguous");
  }
  if (
    state !== undefined &&
    (state.id !== identity.registryId ||
      state.tenantId !== identity.tenantId ||
      state.subjectId !== identity.subjectId)
  ) {
    throw new ProviderAccountInvariantError("provider account registry identity changed");
  }
  const profiles = state?.profiles ?? [];
  const removals = state?.removals ?? [];
  const retainedPreferences = state?.modelPreferences === undefined ? {} : { modelPreferences: state.modelPreferences };
  const retainedCatalogs = state?.modelCatalogs === undefined ? {} : { modelCatalogs: state.modelCatalogs };
  if (next.action === "modelPreferencesChanged") {
    validateProviderModelPreferences(next.modelPreferences);
    return {
      ...identity, id: identity.registryId, version: next.previousVersion + 1,
      profiles, removals,
      ...retainedCatalogs,
      modelPreferences: [
        ...(state?.modelPreferences ?? []).filter(({ runtimeKind }) => runtimeKind !== next.modelPreferences.runtimeKind),
        next.modelPreferences,
      ],
    };
  }
  if (next.action === "modelCatalogsRefreshed") {
    validateProviderModelCatalogs(next.catalogs);
    const refreshedKinds = new Set(next.catalogs.map(({ runtimeKind }) => runtimeKind));
    const modelCatalogs = [...(state?.modelCatalogs ?? []).filter(({ runtimeKind }) => !refreshedKinds.has(runtimeKind)), ...next.catalogs]
      .sort((left, right) => LIVE_MODEL_RUNTIME_KINDS.indexOf(left.runtimeKind) - LIVE_MODEL_RUNTIME_KINDS.indexOf(right.runtimeKind));
    return {
      ...identity, id: identity.registryId, version: next.previousVersion + 1,
      profiles, removals, ...retainedPreferences, modelCatalogs,
    };
  }
  if (next.action === "profileRemoved") {
    const profile = profiles.find(({ id }) => id === next.removal.providerProfileId);
    if (profile === undefined || profile.revision !== next.removal.profileRevision) {
      throw new ProviderAccountInvariantError("provider profile removal is stale");
    }
    return {
      ...identity,
      id: identity.registryId,
      version: next.previousVersion + 1,
      profiles: profiles.filter(({ id }) => id !== profile.id),
      removals: [...removals, next.removal],
      ...retainedPreferences,
      ...retainedCatalogs,
    };
  }
  validateProfile(next.profile);
  const index = profiles.findIndex(({ id }) => id === next.profile.id);
  if (next.action === "profileCreated") {
    if (index !== -1 || next.profile.revision !== 1) {
      throw new ProviderAccountInvariantError("provider profile was created twice");
    }
    return {
      ...identity,
      id: identity.registryId,
      version: next.previousVersion + 1,
      profiles: [...profiles, next.profile],
      removals,
      ...retainedPreferences,
      ...retainedCatalogs,
    };
  }
  if (index === -1 || next.profile.revision !== profiles[index]!.revision + 1) {
    throw new ProviderAccountInvariantError("provider profile revision is not contiguous");
  }
  return {
    ...identity,
    id: identity.registryId,
    version: next.previousVersion + 1,
    profiles: profiles.map((profile, candidate) =>
      candidate === index ? next.profile : profile,
    ),
    removals,
    ...retainedPreferences,
    ...retainedCatalogs,
  };
}

/** Serializes event data into JSON-safe storage form, omitting undefined optional fields. */
export function providerAccountPayload(
  value: ProviderAccountTransition,
): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** Checks the stored event envelope and action-specific detail object before replay applies its state rules. */
export function providerAccountTransition(payload: JsonObject): ProviderAccountTransition {
  if (
    payload["type"] !== PROVIDER_ACCOUNT_EVENT_SCHEMA ||
    !(PROVIDER_ACCOUNT_ACTIONS as readonly string[]).includes(String(payload["action"])) ||
    !Number.isSafeInteger(payload["previousVersion"])
  ) {
    throw new ProviderAccountInvariantError("invalid provider account payload");
  }
  const detail = payload["action"] === "modelPreferencesChanged"
    ? payload["modelPreferences"]
    : payload["action"] === "modelCatalogsRefreshed"
    ? { catalogs: payload["catalogs"] }
    : payload["action"] === "profileRemoved"
    ? payload["removal"]
    : payload["profile"];
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) {
    throw new ProviderAccountInvariantError("invalid provider account payload");
  }
  return payload as unknown as ProviderAccountTransition;
}

/** Rejects malformed, duplicate or oversized provider model catalog snapshots before event replay. */
export function validateProviderModelCatalogs(value: readonly ProviderModelCatalogSnapshot[]): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIVE_MODEL_RUNTIME_KINDS.length) {
    throw new ProviderAccountInvariantError("provider model catalogs are invalid");
  }
  const runtimes = new Set<string>();
  for (const snapshot of value as readonly unknown[]) {
    if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
      throw new ProviderAccountInvariantError("provider model catalog is invalid");
    }
    const catalog = snapshot as Record<string, unknown>;
    if (typeof catalog["runtimeKind"] !== "string" ||
        !(LIVE_MODEL_RUNTIME_KINDS as readonly string[]).includes(catalog["runtimeKind"]) ||
        Object.keys(catalog).some((key) => !["runtimeKind", "observedAt", "models"].includes(key)) ||
        runtimes.has(catalog["runtimeKind"]) || !Array.isArray(catalog["models"]) ||
        catalog["models"].length === 0 || catalog["models"].length > 4096) {
      throw new ProviderAccountInvariantError("provider model catalog is invalid");
    }
    runtimes.add(catalog["runtimeKind"]);
    instant(catalog["observedAt"] as string);
    const ids = new Set<string>();
    for (const candidate of catalog["models"] as readonly unknown[]) {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        throw new ProviderAccountInvariantError("provider model entry is invalid");
      }
      const model = candidate as Record<string, unknown>;
      if (Object.keys(model).some((key) => !["id", "label", "description", "controls"].includes(key)) ||
          !isProviderModelId(model["id"]) || model["id"] === "" || ids.has(model["id"]) ||
          typeof model["label"] !== "string" || !model["label"].trim() || model["label"].length > 128 || /[\x00-\x1f\x7f]/u.test(model["label"]) ||
          (model["description"] !== undefined && (typeof model["description"] !== "string" || model["description"].length > 1024 || /[\x00-\x1f\x7f]/u.test(model["description"])))) {
        throw new ProviderAccountInvariantError("provider model entry is invalid");
      }
      if (model["controls"] !== undefined) validateProviderModelControls(model["controls"]);
      ids.add(model["id"]);
    }
  }
}

/** Validate contract-neutral catalog metadata without importing transport DTOs or validators into the domain. */
export function validateProviderModelControls(value: unknown): asserts value is JsonObject {
  const invalid = () => { throw new ProviderAccountInvariantError("provider model controls are invalid"); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const controls = value as Record<string, unknown>;
  const keys = Object.keys(controls);
  if (keys.length === 0 || keys.some(key => !["reasoningEfforts", "defaultReasoningEffort", "speeds"].includes(key))) invalid();
  const choices = (input: unknown, maximum: number, accepts: (item: unknown) => boolean) =>
    Array.isArray(input) && input.length <= maximum && new Set(input).size === input.length && input.every(accepts);
  const effort = (input: unknown) => typeof input === "string" && /^[a-z][a-z0-9_-]{0,31}$/u.test(input);
  if (controls["reasoningEfforts"] !== undefined && !choices(controls["reasoningEfforts"], 16, effort)) invalid();
  if (controls["speeds"] !== undefined && !choices(controls["speeds"], 2, item => item === "standard" || item === "fast")) invalid();
  if (controls["defaultReasoningEffort"] !== undefined && (!effort(controls["defaultReasoningEffort"]) ||
      !Array.isArray(controls["reasoningEfforts"]) || !controls["reasoningEfforts"].includes(controls["defaultReasoningEffort"]))) invalid();
}

/** Derives the stable account-registry key for a validated subject identity. */
export function providerAccountRegistryId(subjectId: string): string {
  identifier(subjectId);
  return `provider-accounts:${subjectId}`;
}

const PROVIDER_ACCOUNT_ACTIONS: readonly ProviderAccountAction[] = [
  "modelPreferencesChanged",
  "modelCatalogsRefreshed",
  "profileCreated",
  "loginStarted",
  "loginAwaitingHuman",
  "verificationStarted",
  "profileVerified",
  "profileVerificationFailed",
  "loginCancelled",
  "credentialAttached",
  "profileDisconnected",
  "profileRemoved",
];

/** Fences an authentication update by both profile revision and the exact active session ID. */
interface SessionMutationInput {
  readonly providerProfileId: string;
  readonly expectedProfileRevision: number;
  readonly sessionId: string;
  readonly occurredAt: string;
}

/** Wraps the validated next profile in a registry-versioned event. */
function transition(
  state: ProviderAccountRegistryState | undefined,
  action: Exclude<ProviderAccountAction, "profileRemoved" | "modelPreferencesChanged" | "modelCatalogsRefreshed">,
  profile: ProviderProfile,
): ProviderAccountProfileTransition {
  return {
    type: PROVIDER_ACCOUNT_EVENT_SCHEMA,
    action,
    previousVersion: state?.version ?? 0,
    profile,
  };
}

/** Increments profile revision, removes explicitly cleared optional fields and validates the resulting state. */
function revise(
  profile: ProviderProfile,
  occurredAt: string,
  change: ProviderProfileChange,
): ProviderProfile {
  const updated = instant(occurredAt);
  const next = {
    ...profile,
    ...change,
    revision: profile.revision + 1,
    updatedAt: updated,
  } as ProviderProfile;
  for (const key of ["activeSession", "credentialRef", "vaultVersion", "verificationCode"] as const) {
    if (change[key] === undefined && Object.prototype.hasOwnProperty.call(change, key)) {
      delete (next as unknown as Record<string, unknown>)[key];
    }
  }
  validateProfile(next);
  return next;
}

/** Patch shape distinguishes an omitted field from an explicit undefined value that clears session or credential metadata. */
type ProviderProfileChange = Partial<
  Omit<ProviderProfile, "activeSession" | "credentialRef" | "vaultVersion" | "verificationCode">
> & {
  readonly verificationCode?: ProviderVerificationCode | undefined;
  readonly activeSession?: ProviderAuthSession | undefined;
  readonly credentialRef?: string | undefined;
  readonly vaultVersion?: number | undefined;
};

/** Resolves the exact profile and rejects a stale expected revision before mutation. */
function expectedProfile(
  state: ProviderAccountRegistryState,
  input: {
    readonly providerProfileId: string;
    readonly expectedProfileRevision: number;
  },
): ProviderProfile {
  identifier(input.providerProfileId);
  positiveInteger(input.expectedProfileRevision, "profile revision");
  const profile = state.profiles.find(({ id }) => id === input.providerProfileId);
  if (profile === undefined) {
    throw new ProviderAccountInvariantError("provider profile not found");
  }
  if (profile.revision !== input.expectedProfileRevision) {
    throw new ProviderAccountInvariantError("provider profile revision conflict");
  }
  return profile;
}

/** Adds session identity and optional phase checks to the profile revision fence. */
function expectedSession(
  state: ProviderAccountRegistryState,
  input: SessionMutationInput,
  requiredState?: ProviderAuthSession["state"],
): ProviderProfile {
  const profile = expectedProfile(state, input);
  identifier(input.sessionId);
  if (
    profile.activeSession?.id !== input.sessionId ||
    (requiredState !== undefined && profile.activeSession.state !== requiredState)
  ) {
    throw new ProviderAccountInvariantError("provider auth session conflict");
  }
  return profile;
}

/** Requires a current session whose expiry is later than the supplied operation time. */
function nonExpired(profile: ProviderProfile, occurredAt: string): string {
  const value = instant(occurredAt);
  if (
    profile.activeSession === undefined ||
    Date.parse(value) >= Date.parse(profile.activeSession.expiresAt)
  ) {
    throw new ProviderAccountInvariantError("provider auth session expired");
  }
  return value;
}

/** Maps supported verification causes to their saved profile state while rejecting reasons that cannot represent failure. */
function failureState(reason: ProviderProfileReason): ProviderProfileState {
  switch (reason) {
    case "notInstalled":
      return "notInstalled";
    case "loginRequired":
      return "signedOut";
    case "runtimeUnsupported":
      return "runtimeUnsupported";
    case "statusUnreadable":
    case "backendUnavailable":
    case "verificationFailed":
      return "verificationFailed";
    default:
      throw new ProviderAccountInvariantError("provider verification reason is invalid");
  }
}

/** Checks provider/runtime vocabulary, custom-endpoint consistency, coupled credential references and stored session fields. */
function validateProfile(profile: ProviderProfile): void {
  if (profile.customEndpoint !== undefined) {
    if (profile.runtimeKind !== "custom-api" || profile.providerKind !== "custom") throw new ProviderAccountInvariantError("custom endpoint runtime mismatch");
    validateCustomModelEndpoint(profile.customEndpoint);
  }
  if (profile.runtimeKind === "custom-api" && profile.customEndpoint === undefined) throw new ProviderAccountInvariantError("custom endpoint missing");
  identifier(profile.id);
  enumValue(profile.providerKind, PROVIDER_KINDS, "provider kind");
  enumValue(profile.runtimeKind, PROVIDER_RUNTIME_KINDS, "runtime kind");
  enumValue(profile.authenticationMethod, PROVIDER_AUTHENTICATION_METHODS, "authentication method");
  enumValue(profile.state, PROVIDER_PROFILE_STATES, "profile state");
  enumValue(profile.reason, PROVIDER_PROFILE_REASONS, "profile reason");
  if (profile.verificationCode !== undefined) enumValue(profile.verificationCode, PROVIDER_VERIFICATION_CODES, "verification code");
  identifier(profile.driverId);
  boundedText(profile.label, 128, "profile label");
  optionalText(profile.accountHint, 128, "account hint");
  optionalText(profile.runtimeVersion, 128, "runtime version");
  positiveInteger(profile.revision, "profile revision");
  instant(profile.createdAt);
  instant(profile.updatedAt);
  if (profile.lastVerifiedAt !== undefined) instant(profile.lastVerifiedAt);
  if ((profile.credentialRef === undefined) !== (profile.vaultVersion === undefined)) {
    throw new ProviderAccountInvariantError("credential reference is incomplete");
  }
  if (profile.credentialRef !== undefined) identifier(profile.credentialRef);
  if (profile.vaultVersion !== undefined) positiveInteger(profile.vaultVersion, "vault version");
  if (profile.activeSession !== undefined) {
    identifier(profile.activeSession.id);
    instant(profile.activeSession.createdAt);
    instant(profile.activeSession.expiresAt);
    if (!["starting", "awaitingHuman", "verifying"].includes(profile.activeSession.state)) {
      throw new ProviderAccountInvariantError("provider auth session state is invalid");
    }
  }
}

/** Restricts profile, driver, session and credential-reference IDs to a bounded portable alphabet. */
function identifier(value: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    throw new ProviderAccountInvariantError("identifier is invalid");
  }
}

/** Validates nonblank bounded labels and hints and rejects NUL. */
function boundedText(value: string, max: number, label: string): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw new ProviderAccountInvariantError(`${label} is invalid`);
  }
}

/** Applies the same label constraints only when optional observation text is present. */
function optionalText(value: string | undefined, max: number, label: string): void {
  if (value !== undefined) boundedText(value, max, label);
}

/** Requires positive safe integer profile and vault revisions. */
function positiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ProviderAccountInvariantError(`${label} is invalid`);
  }
}

/** Accepts bounded parseable timestamps while retaining the supplied format. */
function instant(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 64 ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new ProviderAccountInvariantError("instant is invalid");
  }
  return value;
}

/** Rejects values outside the relevant saved provider-state vocabulary. */
function enumValue<T extends string>(
  value: T,
  allowed: readonly T[],
  label: string,
): void {
  if (!allowed.includes(value)) {
    throw new ProviderAccountInvariantError(`${label} is invalid`);
  }
}
