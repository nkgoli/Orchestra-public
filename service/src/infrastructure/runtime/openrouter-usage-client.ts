/** REQ-1/FR-COST-003: read OpenRouter key usage through the native credential-isolated adapter. The parent service receives only normalized account metadata. */
import type {
  ProviderAdapterAuthority,
  ProviderAdapterLauncherPort,
  ProviderCredentialBinding,
} from "./native-provider-adapter-launcher.js";
import { readProviderHttpBody } from "./provider-http-body.js";

export interface OpenRouterUsageSnapshot {
  readonly provider: "openrouter";
  readonly scope: "apiKey";
  readonly status: "available";
  readonly usageUsd: string | null;
  readonly usagePeriod: "daily" | "weekly" | "monthly" | "all";
  readonly limitUsd: string | null;
  readonly remainingUsd: string | null;
  readonly limitReset: "daily" | "weekly" | "monthly" | null;
  readonly source: "openrouter.ai/api/v1/key";
  readonly updatedAt: string;
  readonly detail: string | null;
}

/** Map the dashboard range to OpenRouter's documented key usage fields without changing period semantics. See https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key. */
export function normalizeOpenRouterKeyUsage(
  raw: unknown,
  range: "24h" | "7d" | "30d" | "all",
  updatedAt: string,
): OpenRouterUsageSnapshot {
  const data = object(object(raw)?.["data"]);
  if (data === undefined) throw new Error("OPENROUTER_USAGE_RESPONSE_INVALID");
  const usageField = range === "24h" ? "usage_daily" : range === "7d" ? "usage_weekly" : range === "30d" ? "usage_monthly" : "usage";
  const usage = usd(data[usageField]);
  if (usage === null && data[usageField] !== null && data[usageField] !== undefined) {
    throw new Error("OPENROUTER_USAGE_RESPONSE_INVALID");
  }
  return {
    provider: "openrouter",
    scope: "apiKey",
    status: "available",
    usageUsd: usage,
    usagePeriod: range === "24h" ? "daily" : range === "7d" ? "weekly" : range === "30d" ? "monthly" : "all",
    limitUsd: optionalUsd(data["limit"]),
    remainingUsd: optionalUsd(data["limit_remaining"]),
    limitReset: reset(data["limit_reset"]),
    source: "openrouter.ai/api/v1/key",
    updatedAt,
    detail: null,
  };
}

/** Perform one bounded account read through the child adapter that owns the provider key. */
export class OpenRouterUsageClient {
  readonly #launcher: ProviderAdapterLauncherPort;
  readonly #fetch: typeof fetch;
  readonly #now: () => string;

  constructor(options: {
    readonly launcher: ProviderAdapterLauncherPort;
    readonly fetch?: typeof fetch;
    readonly now?: () => string;
  }) {
    this.#launcher = options.launcher;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  /** Read current-key usage and limits for the selected dashboard period; secret material never enters this process. */
  async read(input: {
    readonly credential: ProviderCredentialBinding;
    readonly authority: ProviderAdapterAuthority;
    readonly range: "24h" | "7d" | "30d" | "all";
  }): Promise<OpenRouterUsageSnapshot> {
    const lease = await this.#launcher.launch({
      provider: "openrouter",
      purpose: "usage",
      modelId: "usage",
      credential: input.credential,
      authority: input.authority,
    });
    try {
      const baseUrl = lease.baseUrl.endsWith("/") ? lease.baseUrl : `${lease.baseUrl}/`;
      const response = await this.#fetch(new URL("key", baseUrl), {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${lease.routeToken}` },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`OPENROUTER_USAGE_HTTP_${response.status}`);
      const value = JSON.parse(await readProviderHttpBody(response, 64 * 1024, "OPENROUTER_USAGE_RESPONSE_TOO_LARGE"));
      return normalizeOpenRouterKeyUsage(value, input.range, this.#now());
    } finally {
      await lease.close().catch(() => undefined);
    }
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function usd(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value.toFixed(6) : null;
}

function optionalUsd(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = usd(value);
  if (result === null) throw new Error("OPENROUTER_USAGE_RESPONSE_INVALID");
  return result;
}

function reset(value: unknown): "daily" | "weekly" | "monthly" | null {
  return value === "daily" || value === "weekly" || value === "monthly" ? value : value === null || value === undefined ? null : (() => { throw new Error("OPENROUTER_USAGE_RESPONSE_INVALID"); })();
}
