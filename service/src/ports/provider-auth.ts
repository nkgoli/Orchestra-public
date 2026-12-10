/** Defines closed authentication-driver observations. Native driver and credential references cross this boundary; raw commands and secrets do not. */
import type {
  ProviderAuthenticationMethod,
  ProviderKind,
  ProviderRuntimeKind,
  ProviderVerificationCode,
} from "../domain/index.js";

/** Describes an admitted native authentication driver and the lifecycle operations qualified for it. */
export interface ProviderAuthDriverDescriptor {
  readonly driverId: string;
  readonly providerKind: ProviderKind;
  readonly runtimeKind: ProviderRuntimeKind;
  readonly displayName: string;
  readonly authenticationMethods: readonly ProviderAuthenticationMethod[];
  /** Opaque identifier understood only by the native release-owned registry. */
  readonly nativeDriverId: string;
  readonly loginQualified: boolean;
  readonly disconnectQualified: boolean;
}

/** Separates installation and authentication state so unavailable status is not mistaken for a rejected login. */
export interface ProviderAuthDriverObservation {
  readonly verificationCode?: ProviderVerificationCode;
  readonly installationState: "installed" | "notInstalled" | "unknown";
  readonly authenticationState: "ready" | "signedOut" | "unavailable";
  readonly reason:
    | "authenticated"
    | "notInstalled"
    | "loginRequired"
    | "statusUnreadable"
    | "runtimeUnsupported"
    | "backendUnavailable";
  readonly runtimeVersion?: string;
}

/** Closed registry with no command, path, argument, URL, credential, or provider-output surface. */
export interface ProviderAuthDriverPort {
  /** Lists the closed set of registered authentication drivers. */
  listDrivers(): Promise<readonly ProviderAuthDriverDescriptor[]>;
  /** Checks one registered driver, optionally using versioned credential custody, and returns only normalized readiness facts. */
  observe(
    driverId: string,
    credential?: {
      readonly providerProfileId: string;
      readonly credentialRef: string;
      readonly vaultVersion: number;
      readonly profileRevision: number;
    },
  ): Promise<ProviderAuthDriverObservation>;
}
