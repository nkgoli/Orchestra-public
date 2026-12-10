/** Credential-isolated NVIDIA Kimi adapter on the shared provider HTTP proxy. Verification performs a minimal completion; serving accepts only the fixed model and normalizes provider failures. */
import { exactModelPayload, ProviderHttpError, readProviderSecret, startProviderHttpProxy } from "./provider-http-proxy.js";
import process from "node:process";

import { NVIDIA_KIMI_MODEL } from "./native-provider-adapter-launcher.js";

const NVIDIA_CHAT_COMPLETIONS =
  "https://integrate.api.nvidia.com/v1/chat/completions";

export interface NvidiaKimiAdapterOptions {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: Pick<NodeJS.WritableStream, "write">;
  readonly fetchImpl?: typeof fetch;
  readonly endpoint?: string;
  readonly adapterInstanceId?: string;
  readonly parentPid?: number;
}

/**
 * Exact provider adapter used by the signed native materialization broker.
 * Credential bytes arrive only on the one-use stdin pipe and never enter argv,
 * environment, files, service HTTP, diagnostics, or child-process state.
 */
export async function runNvidiaKimiProviderAdapter(
  mode: "verify" | "serve",
  options: NvidiaKimiAdapterOptions = {},
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = options.endpoint ?? NVIDIA_CHAT_COMPLETIONS;
  let apiKey = await readProviderSecret(stdin, key => /^nvapi-[^\s\0]{8,}$/u.test(key), "NVIDIA_API_KEY_INVALID")
    .catch(() => { throw new NvidiaKimiAdapterError("NVIDIA_API_KEY_INVALID"); });
  try {
    if (mode === "verify") {
      await verifyProvider(apiKey, endpoint, fetchImpl);
      return;
    }
    const routeToken = options.adapterInstanceId ??
      process.env["ORCHESTRA_ADAPTER_INSTANCE_ID"];
    if (!routeToken || !/^provider-adapter-[0-9a-f-]{36}$/u.test(routeToken)) {
      throw new NvidiaKimiAdapterError("NVIDIA_ADAPTER_INSTANCE_INVALID");
    }
    const proxy = await startProviderHttpProxy({
      routeToken, fetchImpl, ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
      /** Admit only completion requests for the fixed NVIDIA model before attaching the upstream credential. */
      route: (method, path, body) => {
        if (method !== "POST" || path !== "/v1/chat/completions") throw new ProviderHttpError(404, "PROVIDER_ROUTE_NOT_FOUND");
        const payload = exactModelPayload(body, NVIDIA_KIMI_MODEL, "NVIDIA_REQUEST_INVALID");
        return {
          url: endpoint, method: "POST", body,
          headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json",
            Accept: payload.stream === true ? "text/event-stream" : "application/json" },
          /** Pass successful responses through and translate provider rejection status without exposing its body. */
          mapResponse: async upstream => {
            if (upstream.ok) return upstream;
            const rejected = normalizedProviderRejection(upstream.status);
            throw new ProviderHttpError(rejected.status, rejected.code, rejected.message);
          },
        };
      },
      failure: () => ({ status: 502, code: "NVIDIA_TRANSPORT_FAILURE", message: "The provider request failed before completion." }),
    });
    try {
      stdout.write(JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "nvidia", model: NVIDIA_KIMI_MODEL, port: Number(new URL(proxy.baseUrl).port) }) + "\n");
      await proxy.closed;
    } finally { await proxy.close(); }
  } finally {
    apiKey = "";
  }
}

/** Expose stable provider failure codes without including credentials or raw response bodies. */
export class NvidiaKimiAdapterError extends Error {
  readonly code: string;

  /** Pair a bounded failure code with a generic adapter error message. */
  constructor(code: string) {
    super("NVIDIA Kimi provider adapter failed");
    this.name = "NvidiaKimiAdapterError";
    this.code = code;
  }
}

/** Probe the fixed model with a one-token completion and distinguish authentication, rate-limit, transport and response failures. */
async function verifyProvider(
  apiKey: string,
  endpoint: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: NVIDIA_KIMI_MODEL,
      messages: [{ role: "user", content: "Reply with OK." }],
      max_tokens: 1,
      stream: false,
      temperature: 1,
      reasoning_effort: "low",
    }),
    redirect: "error",
    // Leave time for native cleanup (30 s) and its broker receipt (35 s).
    signal: AbortSignal.timeout(25_000),
  }).catch((error: unknown) => {
    throw new NvidiaKimiAdapterError(error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
      ? "NVIDIA_PROVIDER_TIMEOUT" : "NVIDIA_PROVIDER_UNREACHABLE");
  });
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) {
    throw new NvidiaKimiAdapterError("NVIDIA_AUTHENTICATION_REJECTED");
  }
  if (!response.ok) {
    throw new NvidiaKimiAdapterError(
      response.status === 429
        ? "NVIDIA_RATE_LIMITED"
        : "NVIDIA_PROVIDER_REJECTED",
    );
  }
  const body: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) {
      throw new NvidiaKimiAdapterError("NVIDIA_PROVIDER_TIMEOUT");
    }
    return undefined;
  });
  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as Record<string, unknown>)["choices"])
  ) {
    throw new NvidiaKimiAdapterError("NVIDIA_RESPONSE_INVALID");
  }
}

/** Retain authentication/rate-limit status and map other rejections to a content-free gateway failure. */
function normalizedProviderRejection(status: number): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (status === 401 || status === 403) {
    return {
      status,
      code: "NVIDIA_AUTHENTICATION_REJECTED",
      message: "The configured provider account was not authorized.",
    };
  }
  if (status === 429) {
    return {
      status,
      code: "NVIDIA_RATE_LIMITED",
      message: "The provider temporarily refused more requests.",
    };
  }
  return {
    status: 502,
    code: "NVIDIA_PROVIDER_REJECTED",
    message: "The provider rejected the request.",
  };
}
