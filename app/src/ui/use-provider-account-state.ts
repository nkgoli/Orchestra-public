/** Read the saved provider accounts while an agent connection is being chosen or an agent on a user-added endpoint needs its model named; the projection is the service's, loaded with its client on demand. */
import { useEffect, useState } from "react";
import type { ProviderAccountProjection } from "../core/provider-account.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

export interface ProviderAccountState {
  readonly status: "notConfigured" | "loading" | "ready" | "unavailable";
  readonly projection?: ProviderAccountProjection;
}

/**
 * The provider account projection for the agent being connected, or why it is not available. ADR-415: it is also read while
 * `naming` holds, when the team has an agent on a user-added endpoint whose model it names.
 */
export function useProviderAccountState(providerAccountBootstrap: ConnectionBootstrap | undefined, connectingAgentId: string | undefined,
  naming = false): ProviderAccountState {
  const [providerAccountState, setProviderAccountState] = useState<ProviderAccountState>(
    { status: providerAccountBootstrap === undefined ? "notConfigured" : "loading" });

  useEffect(() => {
    if (providerAccountBootstrap === undefined) {
      setProviderAccountState({ status: "notConfigured" });
      return undefined;
    }
    if (connectingAgentId === undefined && !naming) return undefined;
    let active = true;
    void import("../client/provider-accounts.js")
      .then(({ settingsProviderAccountClient }) => {
        const client = settingsProviderAccountClient(providerAccountBootstrap);
        if (active) setProviderAccountState(client.cachedProjection === undefined
          ? { status: "loading" } : { status: "ready", projection: client.cachedProjection });
        return client.loadCached();
      })
      .then(
        (projection) => {
          if (active) setProviderAccountState({ status: "ready", projection });
        },
        () => {
          if (active) setProviderAccountState({ status: "unavailable" });
        },
      );
    return () => {
      active = false;
    };
  }, [connectingAgentId, providerAccountBootstrap, naming]);

  return providerAccountState;
}
