/** FR-RUNTIME-003/005/009: native key custody, exact model forwarding, no host routing policy. */
import { exactModelPayload, ProviderHttpError, readProviderSecret, startProviderHttpProxy } from "./provider-http-proxy.js";
import { openRouterModelId } from "./openrouter-model-catalog.js";
import { readProviderHttpBody } from "./provider-http-body.js";

export interface OpenRouterAdapterOptions {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: Pick<NodeJS.WritableStream, "write">;
  readonly fetchImpl?: typeof fetch;
  readonly adapterInstanceId?: string;
  readonly parentPid?: number;
  readonly modelId?: string;
  /** Usage adapters expose only authenticated account metadata, never inference. */
  readonly purpose?: "inference" | "usage" | "image";
}

/** Verify the key without inference or serve exact-model completions through a credential-isolated loopback lease. */
export async function runOpenRouterProviderAdapter(mode: "verify" | "serve", options: OpenRouterAdapterOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const purpose = options.purpose ?? "inference";
  let apiKey = await readProviderSecret(options.stdin ?? process.stdin,
    key => !!key && !/[\s\x00-\x1f\x7f]/u.test(key), "OPENROUTER_API_KEY_INVALID");
  try {
    if (mode === "verify") {
      // Authentication only: no completion, benchmark, or billable probe.
      const response = await fetchImpl("https://openrouter.ai/api/v1/key", {
        headers: { Authorization: `Bearer ${apiKey}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`OPENROUTER_AUTHENTICATION_HTTP_${response.status}`);
      return;
    }
    if (purpose !== "usage" && !openRouterModelId(options.modelId)) throw new Error("OPENROUTER_MODEL_REQUIRED");
    const modelId = purpose === "usage" ? "usage" : options.modelId!;
    const routeToken = options.adapterInstanceId ?? process.env["ORCHESTRA_ADAPTER_INSTANCE_ID"];
    if (!routeToken || !/^provider-adapter-[0-9a-f-]{36}$/u.test(routeToken)) throw new Error("OPENROUTER_ADAPTER_INSTANCE_INVALID");
    const proxy = await startProviderHttpProxy({
      routeToken, fetchImpl, ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
      /** Forward only the exact admitted account or completion route to OpenRouter. */
      route: (method, path, body) => {
        if (purpose === "usage") {
          if (method !== "GET" || (path !== "/v1/key" && path !== "/v1/credits")) {
            throw new ProviderHttpError(404, "PROVIDER_ROUTE_NOT_FOUND");
          }
          return {
            url: `https://openrouter.ai${path === "/v1/key" ? "/api/v1/key" : "/api/v1/credits"}`,
            method: "GET",
            headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
          };
        }
        if (method !== "POST" || path !== (purpose === "image" ? "/v1/images" : "/v1/chat/completions"))
          throw new ProviderHttpError(404, "PROVIDER_ROUTE_NOT_FOUND");
        const payload = purpose === "image" ? exactImagePayload(body, modelId)
          : exactModelPayload(body, modelId, "OPENROUTER_MODEL_MISMATCH", "OPENROUTER_REQUEST_INVALID");
        return {
          url: purpose === "image" ? "https://openrouter.ai/api/v1/images" : "https://openrouter.ai/api/v1/chat/completions",
          method: "POST", body,
          ...(purpose === "image" ? { timeoutMs: 120_000 } : {}),
          headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json",
            Accept: payload.stream === true ? "text/event-stream" : "application/json" },
          /** Preserve successful streams and bounded provider rejection detail while redacting the exact key. */
          mapResponse: async upstream => {
            if (upstream.ok) return upstream;
            // Actual status and bounded provider detail remain user-facing output, never logs.
            const detail = (await readProviderHttpBody(upstream, 64 * 1024, "OPENROUTER_RESPONSE_TOO_LARGE")).replaceAll(apiKey, "[redacted]");
            return new Response(detail || JSON.stringify({ error: { code: upstream.status, message: upstream.statusText } }), {
              status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
            });
          },
        };
      },
      failure: error => ({
        status: 502, code: "OPENROUTER_TRANSPORT_FAILURE",
        message: (error instanceof Error ? error.message : "OpenRouter transport failed").replaceAll(apiKey, "[redacted]"),
      }),
    });
    try {
      (options.stdout ?? process.stdout).write(JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "openrouter", model: modelId, port: Number(new URL(proxy.baseUrl).port) }) + "\n");
      await proxy.closed;
    } finally { await proxy.close(); }
  } finally { apiKey = ""; }
}

/** The image API uses a prompt rather than chat messages; admit only the tool's fixed request shape. */
function exactImagePayload(body: string, modelId: string): { readonly stream: false } {
  let value: unknown;
  try { value = JSON.parse(body); } catch { throw new ProviderHttpError(400, "OPENROUTER_IMAGE_REQUEST_INVALID"); }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ProviderHttpError(400, "OPENROUTER_IMAGE_REQUEST_INVALID");
  const payload = value as Record<string, unknown>;
  const keys = Object.keys(payload).sort().join(",");
  if (payload.model !== modelId || typeof payload.prompt !== "string" || payload.prompt.length < 1 ||
    payload.prompt.length > 4_000 || (keys !== "model,prompt" && keys !== "aspect_ratio,model,prompt") ||
    (payload.aspect_ratio !== undefined && !["1:1", "16:9", "9:16", "4:3", "3:4"].includes(String(payload.aspect_ratio))))
    throw new ProviderHttpError(400, "OPENROUTER_IMAGE_REQUEST_INVALID");
  return { stream: false };
}
