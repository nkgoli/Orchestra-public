/** Discover user-configured OpenAI-compatible endpoints through direct unauthenticated HTTP or a native credential lease. Inventory supplies stable profile-scoped IDs; optional metadata never substitutes a different model. */
import { createHash } from "node:crypto";
import { CUSTOM_ENDPOINT_MODEL_LIMIT, normalizeCustomModelUrl, type CustomEndpointModel } from "../../domain/index.js";
import type { CustomModelDiscoveryPort, CustomModelDiscoveryResult } from "../../ports/index.js";
import type { ProviderAdapterLauncherPort, ProviderAdapterLease } from "./native-provider-adapter-launcher.js";
import { readProviderHttpBody } from "./provider-http-body.js";

/** Own endpoint discovery without installing or starting the user’s model server. */
export class CustomModelDiscovery implements CustomModelDiscoveryPort {
  /** Inject the credential launcher and HTTP client for authenticated discovery and deterministic checks. */
  constructor(private readonly options: { readonly launcher?: ProviderAdapterLauncherPort; readonly fetch?: typeof fetch } = {}) {}

  /**
   * Bound the model inventory, enrich matching entries from optional props, and always release the credential lease. ADR-411:
   * an entry it cannot read or an ID listed twice is left out rather than failing the listing, the first 256 readable models
   * are kept, and the rest are counted.
   */
  async discover(input: Parameters<CustomModelDiscoveryPort["discover"]>[0]): Promise<CustomModelDiscoveryResult> {
    const base = normalizeCustomModelUrl(input.baseUrl);
    let lease: ProviderAdapterLease | undefined;
    try {
      if (input.credential !== undefined) {
        if (this.options.launcher === undefined) throw new Error("CUSTOM_MODEL_CREDENTIAL_BROKER_UNAVAILABLE");
        lease = await this.options.launcher.launch({ provider: "custom", baseUrl: base, modelId: "discovery",
          credential: { ...input.credential, providerProfileId: input.profileId },
          authority: { tenantId: "local", projectId: "provider-settings", runId: "model-discovery", attemptId: input.profileId,
            operationId: "custom-model-discovery", dispatchFence: `profile-${input.credential.profileRevision}` } });
      }
      const route = lease?.baseUrl ?? base;
      /** Read bounded JSON without redirects, authorizing only with the short-lived route token when a lease exists. */
      const read = async (url: string): Promise<unknown> => {
        const response = await (this.options.fetch ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: lease === undefined ? { Accept: "application/json" } : { Accept: "application/json", Authorization: `Bearer ${lease.routeToken}` } });
        if (!response.ok) {
          const code = lease !== undefined && response.status === 401 && await ownedProxyUnauthorized(response)
            ? "CUSTOM_MODEL_PROXY_UNAUTHORIZED" : `CUSTOM_MODEL_HTTP_${response.status}`;
          await response.body?.cancel().catch(() => undefined);
          throw new Error(code);
        }
        return JSON.parse(await readProviderHttpBody(response, 2 * 1024 * 1024));
      };
      const inventory = await read(`${route}/models`);
      // The 2 MiB body bound limits the listing; entries past the kept models are only counted.
      if (!record(inventory) || !Array.isArray(inventory.data)) throw new Error("CUSTOM_MODEL_INVENTORY_INVALID");
      if (inventory.data.length === 0) throw new Error("CUSTOM_MODEL_INVENTORY_EMPTY");
      const entries: unknown[] = inventory.data;
      const api = input.kind === "api";
      // /props is optional llama.cpp metadata for a server the human runs. Its context is usable only for the exact matching single model.
      const props = api ? {} : await read(new URL("../props", `${route}/`).href).catch(() => ({}));
      const seen = new Set<string>();
      const models: CustomEndpointModel[] = [];
      for (const entry of entries) {
        if (!record(entry) || typeof entry.id !== "string" || !entry.id.trim() || entry.id.length > 2048 || /[\x00-\x1f\x7f]/u.test(entry.id) || seen.has(entry.id)) continue;
        seen.add(entry.id);
        if (models.length === CUSTOM_ENDPOINT_MODEL_LIMIT) continue;
        const matchingProps = record(props) && entries.length === 1 && (props.model_alias === entry.id || props.model_path === entry.id);
        const generation = matchingProps && record(props.default_generation_settings) ? props.default_generation_settings : {};
        const meta = record(entry.meta) ? entry.meta : {};
        // ADR-411: the context limits hosted APIs publish (Groq, Mistral, Together, vLLM) after llama.cpp's.
        const context = positive(generation.n_ctx) ?? positive(meta.n_ctx) ?? positive(entry.context_length) ??
          positive(entry.context_window) ?? positive(entry.max_context_length) ?? positive(entry.max_model_len);
        const caps = matchingProps && record(props.chat_template_caps) ? props.chat_template_caps : {};
        const modalities = matchingProps && record(props.modalities) ? props.modalities : {};
        // A local server's IDs are often file paths; an API's IDs are its model names, kept whole.
        const named = typeof entry.name === "string" && entry.name.trim() ? entry.name : api ? entry.id : entry.id.split(/[\\/]/u).pop() ?? entry.id;
        const label = (api ? named : named.replace(/\.gguf$/iu, "")).replace(/[\x00-\x1f\x7f]/gu, " ").trim().slice(0, 128) || (api ? "Model" : "Local model");
        models.push({ id: `custom-${createHash("sha256").update(JSON.stringify([input.profileId, entry.id])).digest("hex").slice(0, 48)}`,
          upstreamId: entry.id, label,
          ...(context === undefined ? {} : { contextWindowTokens: context }),
          ...(typeof caps.supports_tools !== "boolean" ? {} : { tools: caps.supports_tools }),
          ...(typeof caps.supports_reasoning_effort !== "boolean" ? {} : { reasoning: caps.supports_reasoning_effort }),
          ...(typeof modalities.vision !== "boolean" ? {} : { vision: modalities.vision }) });
      }
      if (models.length === 0) throw new Error("CUSTOM_MODEL_INVENTORY_INVALID");
      const omittedModels = entries.length - models.length;
      return { models, ...(omittedModels > 0 ? { omittedModels } : {}) };
    } catch (error) {
      if (error instanceof Error && /^CUSTOM_MODEL_[A-Z0-9_]+$/u.test(error.message)) throw error;
      throw new Error("CUSTOM_MODEL_DISCOVERY_FAILED");
    } finally { await lease?.close(); }
  }
}

/** Read only the bounded owned proxy envelope; unrecognized or malformed bodies retain the numeric HTTP failure. */
async function ownedProxyUnauthorized(response: Response): Promise<boolean> {
  try {
    const body: unknown = JSON.parse(await readProviderHttpBody(response, 4096));
    return record(body) && record(body.error) && body.error.code === "PROVIDER_PROXY_UNAUTHORIZED";
  } catch { return false; }
}

/** Recognize metadata objects without treating arrays or primitives as records. */
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
/** Accept only positive safe integer token capacities reported by the endpoint. */
function positive(value: unknown): number | undefined { return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined; }
