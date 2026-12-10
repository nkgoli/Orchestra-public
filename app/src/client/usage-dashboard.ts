/** REQ-1/FR-COST-003: authenticated, project-scoped usage dashboard read. Strictly parse the service response; the client renders and never derives aggregates. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { UsageDashboardProjection, UsageRange } from "../core/usage-dashboard.js";
import { parseUsageDashboard } from "@orchestra/schemas/wire/usage";
import { serviceRequestFailure } from "./service-request-error.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const RANGES: readonly UsageRange[] = ["24h", "7d", "30d", "all"];

/** Authenticated, read-only client for the provider usage dashboard. */
export class UsageDashboardClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Fetch the dashboard for one project and range, propagating caller cancellation. */
  async load(
    projectId: string,
    range: UsageRange,
    signal?: AbortSignal,
  ): Promise<UsageDashboardProjection> {
    if (!IDENTIFIER.test(projectId)) throw new Error("USAGE_DASHBOARD_PROJECT_INVALID");
    if (!RANGES.includes(range)) throw new Error("USAGE_DASHBOARD_RANGE_INVALID");
    const response = await this.#fetch(
      new URL(
        `/projects/${encodeURIComponent(projectId)}/usage-dashboard?range=${range}`,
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
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (!response.ok) {
      throw serviceRequestFailure(response, "USAGE_DASHBOARD_REFUSED");
    }
    return parseUsageDashboard(await response.json());
  }
}
