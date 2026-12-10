/** ADR-236/240: user-owned endpoint policy, shared HTTP lifecycle, native key custody. */
import { randomUUID } from "node:crypto";
import { normalizeCustomModelUrl } from "../../domain/index.js";
import { readProviderHttpBody } from "./provider-http-body.js";
import { customModelRejection } from "./custom-model-rejection.js";
import { exactModelPayload, ProviderHttpError, readProviderSecret, startProviderHttpProxy } from "./provider-http-proxy.js";

export interface CustomModelAdapterOptions {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly upstreamModelId?: string;
  readonly apiKey?: string;
  readonly routeToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly parentPid?: number;
}

/** Expose bounded metadata reads and exact-model inference through the shared proxy; translate only the selected local model ID to its upstream ID. */
export async function startCustomModelAdapter(options: CustomModelAdapterOptions) {
  const base = normalizeCustomModelUrl(options.baseUrl);
  const routeToken = options.routeToken ?? "provider-adapter-" + randomUUID();
  if (!/^provider-adapter-[0-9a-f-]{36}$/u.test(routeToken)) throw new Error("CUSTOM_MODEL_ROUTE_TOKEN_INVALID");
  const apiKey = options.apiKey;
  if (apiKey !== undefined && (!apiKey || apiKey.length > 4096 || /[\s\x00-\x1f\x7f]/u.test(apiKey))) throw new Error("CUSTOM_MODEL_KEY_INVALID");
  return startProviderHttpProxy({
    routeToken, ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
    /** Allow only discovery metadata and, when an upstream model is bound, chat completions. */
    route: (method, path, content) => {
      const metadata = method === "GET" && (path === "/v1/models" || path === "/props");
      const inference = method === "POST" && path === "/v1/chat/completions" && options.upstreamModelId !== undefined;
      if (!metadata && !inference) throw new ProviderHttpError(404, "CUSTOM_MODEL_ROUTE_NOT_FOUND");
      const body = inference ? JSON.stringify({
        ...exactModelPayload(content, options.modelId, "CUSTOM_MODEL_SELECTION_CHANGED", "CUSTOM_MODEL_REQUEST_INVALID"), model: options.upstreamModelId,
      }) : undefined;
      return {
        url: path === "/props" ? new URL("../props", base + "/").href : base + "/" + (metadata ? "models" : "chat/completions"),
        method: metadata ? "GET" : "POST", timeoutMs: metadata ? 10_000 : 24 * 60 * 60 * 1000,
        headers: { ...(apiKey === undefined ? {} : { Authorization: "Bearer " + apiKey }), "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body }),
        /** Bound discovery payloads while allowing successful inference responses to stream. */
        mapResponse: async upstream => {
          if (!upstream.ok) {
            const rejection = await customModelRejection(upstream);
            // ADR-444: only Beam's exact structured missing-history rejection permits a fresh conversation on an explicit retry.
            const code = inference && options.upstreamModelId === "Beam-1.0-501B-A23B" && rejection?.reasoningHistoryInvalid === true
              ? "CUSTOM_MODEL_REASONING_HISTORY_INVALID" : "CUSTOM_MODEL_HTTP_" + upstream.status;
            const detail = rejection?.message;
            const message = detail === undefined ? code : `${code}: ${detail}`;
            if (upstream.status === 400) return Response.json({ error: { code, message } }, { status: 400,
              headers: { "x-orchestra-provider-retryable": detail === undefined && upstream.headers.get("x-should-retry") !== "false" ? "true" : "false" } });
            throw new ProviderHttpError(upstream.status, code, message);
          }
          if (!metadata) return upstream;
          return new Response(await readProviderHttpBody(upstream, 2 * 1024 * 1024), { headers: { "content-type": "application/json" } });
        },
      };
    },
    failure: () => ({ status: 502, code: "CUSTOM_MODEL_UNREACHABLE", message: "CUSTOM_MODEL_UNREACHABLE" }),
  });
}

/** Receive the native lease's required key over stdin, publish the loopback lease and retain the proxy until closed. */
export async function runCustomModelAdapter(_mode: "verify" | "serve", options: {
  readonly baseUrl?: string; readonly modelId?: string; readonly upstreamModelId?: string; readonly parentPid?: number;
}): Promise<void> {
  const routeToken = process.env["ORCHESTRA_ADAPTER_INSTANCE_ID"];
  if (routeToken === undefined) throw new Error("CUSTOM_MODEL_ROUTE_TOKEN_INVALID");
  let apiKey = await readProviderSecret(process.stdin, key => !!key && !/[\s\x00-\x1f\x7f]/u.test(key), "CUSTOM_MODEL_KEY_INVALID");
  try {
    const proxy = await startCustomModelAdapter({
      baseUrl: options.baseUrl ?? "", modelId: options.modelId ?? "discovery", routeToken,
      ...(options.upstreamModelId === undefined ? {} : { upstreamModelId: options.upstreamModelId }),
      ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
      ...(apiKey ? { apiKey } : {}),
    });
    try {
      process.stdout.write(JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "custom", model: options.modelId ?? "discovery", port: Number(new URL(proxy.baseUrl).port) }) + "\n");
      await proxy.closed;
    } finally { await proxy.close(); }
  } finally { apiKey = ""; }
}
