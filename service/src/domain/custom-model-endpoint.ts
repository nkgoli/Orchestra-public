/** ADR-236: saved, non-secret observations of a user-owned inference server. */
export interface CustomEndpointModel {
  readonly id: string;
  readonly upstreamId: string;
  readonly label: string;
  readonly contextWindowTokens?: number;
  readonly tools?: boolean;
  readonly vision?: boolean;
  readonly reasoning?: boolean;
}

/** ADR-411: an endpoint the human added as a named API account (`api`) or as a server they run (`local`, or absent). */
export const CUSTOM_ENDPOINT_KINDS = ["local", "api"] as const;
export type CustomEndpointKind = typeof CUSTOM_ENDPOINT_KINDS[number];
/** ADR-411: the most models one endpoint keeps; an API that lists more keeps its first ones and counts the rest. */
export const CUSTOM_ENDPOINT_MODEL_LIMIT = 256;

/** Retains the normalized endpoint and bounded model inventory observed at a specific time. */
export interface CustomModelEndpoint {
  readonly baseUrl: string;
  readonly models: readonly CustomEndpointModel[];
  readonly observedAt: string;
  /** ADR-411: `api` keeps the account name the human gave across refreshes. */
  readonly kind?: CustomEndpointKind;
  /** ADR-411: listed models discovery left out (over the limit, unreadable or repeated). */
  readonly omittedModels?: number;
}

/** ADR-415: where a user-added endpoint runs. */
export const CUSTOM_ENDPOINT_LOCATIONS = ["thisMachine", "localNetwork", "remote"] as const;
export type CustomEndpointLocation = typeof CUSTOM_ENDPOINT_LOCATIONS[number];

/**
 * ADR-415, the host rule of ADR-293's turn lock: a loopback host is this machine; a `.local` name or a private, link-local or
 * unique-local address is the local network; any other host is remote. Undefined for a URL that is not HTTP(S).
 */
export function customEndpointLocation(baseUrl: string): CustomEndpointLocation | undefined {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  const octets = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(host)?.slice(1).map(Number);
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || octets?.[0] === 127) return "thisMachine";
  const ipv6 = host.includes(":");
  const network = host.endsWith(".local") ||
    (ipv6 && (/^f[cd][0-9a-f]{0,2}:/u.test(host) || host.startsWith("fe80:"))) ||
    (octets !== undefined && (octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) || (octets[0] === 169 && octets[1] === 254)));
  return network ? "localNetwork" : "remote";
}

/** Normalizes HTTP(S) endpoints, defaults a root path to /v1 and rejects embedded credentials, query strings and fragments. */
export function normalizeCustomModelUrl(value: string): string {
  try {
    if (typeof value !== "string" || value.length > 2048 || /[\x00-\x20\x7f]/u.test(value.trim())) throw new Error();
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    url.pathname = url.pathname.replace(/\/+$/u, "") || "/v1";
    return url.toString().replace(/\/$/u, "");
  } catch { throw new Error("CUSTOM_MODEL_URL_INVALID"); }
}

/** Requires canonical URL form, unique stored model IDs and bounded advertised capability metadata. */
export function validateCustomModelEndpoint(value: CustomModelEndpoint): void {
  if (normalizeCustomModelUrl(value.baseUrl) !== value.baseUrl || !Array.isArray(value.models) ||
      value.models.length === 0 || value.models.length > CUSTOM_ENDPOINT_MODEL_LIMIT || typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt)) ||
      (value.kind !== undefined && !(CUSTOM_ENDPOINT_KINDS as readonly string[]).includes(value.kind)) ||
      (value.omittedModels !== undefined && (!Number.isSafeInteger(value.omittedModels) || value.omittedModels < 1))) throw new Error("CUSTOM_MODEL_ENDPOINT_INVALID");
  const ids = new Set<string>();
  for (const model of value.models) {
    if (!/^custom-[a-f0-9]{48}$/u.test(model.id) || ids.has(model.id) ||
        typeof model.upstreamId !== "string" || !model.upstreamId.trim() || model.upstreamId.length > 2048 || /[\x00-\x1f\x7f]/u.test(model.upstreamId) ||
        typeof model.label !== "string" || !model.label.trim() || model.label.length > 128 || /[\x00-\x1f\x7f]/u.test(model.label) ||
        (model.contextWindowTokens !== undefined && (!Number.isSafeInteger(model.contextWindowTokens) || model.contextWindowTokens < 1)) ||
        [model.tools, model.vision, model.reasoning].some(flag => flag !== undefined && typeof flag !== "boolean")) throw new Error("CUSTOM_MODEL_ENDPOINT_INVALID");
    ids.add(model.id);
  }
}
