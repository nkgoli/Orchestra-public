/** ADR-237: normalize provider configuration before entering shared ACP supervision. */
export const OPEN_CODE_AGENTS = ["ollama", "nvidia", "openrouter", "custom"] as const;
export type OpenCodeProvider = typeof OPEN_CODE_AGENTS[number];
export interface OpenCodeModelRoute {
  readonly modelId: string;
  readonly baseUrl: string;
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens?: number;
  /** Exact model compatibility metadata; never a credential or provider selection. */
  readonly reasoningField?: "reasoning_content";
  readonly routeToken?: string;
  /** Provider-observed support for image input; unknown routes remain text-only. */
  readonly imageInput?: boolean;
}
export interface OpenCodeRouteOptions {
  readonly agent: string;
  readonly configuredModel?: string;
  readonly ollama?: OpenCodeModelRoute;
  readonly nvidiaKimi?: OpenCodeModelRoute;
  readonly openRouter?: OpenCodeModelRoute;
  readonly customModel?: OpenCodeModelRoute;
}

/** Recognize the provider identities supported by the shared OpenCode ACP route. */
export function isOpenCodeAgent(agent: string): agent is OpenCodeProvider {
  return (OPEN_CODE_AGENTS as readonly string[]).includes(agent);
}

/** Require one matching provider/model route and a valid loopback v1 endpoint before constructing ACP configuration. */
export function resolveOpenCodeRoute(options: OpenCodeRouteOptions): (OpenCodeModelRoute & { readonly provider: OpenCodeProvider }) | undefined {
  const routes = { ollama: options.ollama, nvidia: options.nvidiaKimi,
    openrouter: options.openRouter, custom: options.customModel };
  const supplied = OPEN_CODE_AGENTS.filter(provider => routes[provider] !== undefined);
  if (supplied.length > 1) throw new Error("model routes are mutually exclusive");
  if (!isOpenCodeAgent(options.agent)) {
    if (supplied.length > 0) throw new Error("OpenCode requires one exact local model route");
    return undefined;
  }
  const provider = options.agent, route = routes[provider];
  if (route === undefined || supplied[0] !== provider) throw new Error("OpenCode requires one exact local model route");
  if (typeof route.modelId !== "string" || !/^[A-Za-z0-9~][A-Za-z0-9._:/~-]{0,127}$/u.test(route.modelId)) throw new Error("OpenCode model is invalid");
  if (options.configuredModel !== undefined && options.configuredModel !== route.modelId) throw new Error("configured model differs from the OpenCode route");
  let url: URL;
  try { url = new URL(route.baseUrl); } catch { throw new Error("OpenCode endpoint is invalid"); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password ||
      !/^\/v1\/?$/u.test(url.pathname) || url.search || url.hash) throw new Error("OpenCode endpoint must be loopback OpenAI v1");
  if (route.contextWindowTokens !== null && (!Number.isSafeInteger(route.contextWindowTokens) || route.contextWindowTokens < 1)) throw new Error("OpenCode context window is invalid");
  if (route.maxOutputTokens !== undefined && (!Number.isSafeInteger(route.maxOutputTokens) || route.maxOutputTokens < 1)) throw new Error("OpenCode output limit is invalid");
  if (route.reasoningField !== undefined && route.reasoningField !== "reasoning_content") throw new Error("OpenCode reasoning field is invalid");
  if (route.imageInput !== undefined && typeof route.imageInput !== "boolean") throw new Error("OpenCode image capability is invalid");
  const tokenRequired = provider === "nvidia" || provider === "openrouter" || provider === "custom";
  if ((tokenRequired || route.routeToken !== undefined) && !/^provider-adapter-[0-9a-f-]{36}$/u.test(route.routeToken ?? "")) throw new Error("OpenCode provider adapter token is invalid");
  return { ...route, provider };
}

/** Reject environment bindings that select multiple providers or differ from the expected route. */
export function selectedOpenCodeProvider(environment: Readonly<Record<string, string | undefined>>, expected: string): OpenCodeProvider | undefined {
  const providers = OPEN_CODE_AGENTS.filter(provider => environment[`ORCHESTRA_${provider.toUpperCase()}_BASE_URL`]);
  if (providers.length > 1 || (providers.length === 1 && providers[0] !== expected)) throw new Error("ACP_RUNTIME_PROVIDER_BINDING_CHANGED");
  return providers[0];
}
