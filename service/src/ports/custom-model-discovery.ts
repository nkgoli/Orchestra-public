/** Separates endpoint model discovery from shared execution. Optional credentials are referenced by profile and vault version rather than embedded as keys. */
import type { CustomEndpointKind, CustomEndpointModel } from "../domain/index.js";

/** Binds a discovered model to its configured endpoint and optional credential custody. */
export interface CustomModelExecutionBinding {
  readonly baseUrl: string;
  readonly model: CustomEndpointModel;
  readonly credential?: { readonly providerProfileId: string; readonly credentialRef: string; readonly vaultVersion: number; readonly profileRevision: number };
}

/** The models an endpoint lists that Orchestra keeps, and how many it left out (ADR-411). */
export interface CustomModelDiscoveryResult {
  readonly models: readonly CustomEndpointModel[];
  readonly omittedModels?: number;
}

/** Discovers models from a user-configured endpoint without provisioning or launching its server. */
export interface CustomModelDiscoveryPort {
  /** Queries the explicit endpoint under the selected profile and returns its discovered model descriptors. */
  discover(input: {
    readonly baseUrl: string;
    readonly profileId: string;
    readonly credential?: { readonly credentialRef: string; readonly vaultVersion: number; readonly profileRevision: number };
    /** ADR-411: an API account names models by their full IDs and has no llama.cpp `/props`. */
    readonly kind?: CustomEndpointKind;
  }): Promise<CustomModelDiscoveryResult>;
}
