/** OAuth metadata/token requests pin validated DNS results and never follow redirects. */
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";

/** Public MCP servers cannot use discovery to reach loopback, private or link-local services. */
export function isPublicMcpAddress(address: string): boolean {
  const value = address.toLowerCase();
  if (isIP(value) === 4) {
    const parts = value.split(".").map(Number), [a, b] = parts as [number, number];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19));
  }
  // Global unicast only; reject mapped IPv4 and every reserved/local IPv6 range.
  return isIP(value) === 6 && /^[23][0-9a-f]{3}:/u.test(value) && !value.startsWith("2001:db8:");
}

/** Fetch-compatible pinned HTTP transport, with bounded OAuth bodies and explicit cancellation. */
export function mcpOAuthFetch(endpoint: string, timeoutMs: number): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const pinned = await destination(endpoint, url, signal);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof URLSearchParams) && !(body instanceof Uint8Array)) throw new Error("MCP_OAUTH_REQUEST_INVALID");
    return await new Promise<Response>((resolve, reject) => {
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
        method: init?.method ?? "GET", headers, signal, family: pinned.family,
        lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family),
      }, incoming => {
        const returned = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined) returned.set(key, Array.isArray(value) ? value.join(", ") : value);
        // The main MCP client separately bounds its long-lived protocol stream.
        const stream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        const status = incoming.statusCode ?? 502;
        resolve(new Response([204, 205, 304].includes(status) ? null : stream, { status, headers: returned }));
      });
      req.once("error", () => reject(new Error("MCP_OAUTH_NETWORK_UNAVAILABLE")));
      req.end(body instanceof URLSearchParams ? body.toString() : body);
    });
  }) as typeof fetch;
}

/** Browser navigation must obey the same public-destination boundary as token/discovery requests. */
export async function validateMcpOAuthAuthorizationUrl(endpoint: string, url: URL, timeoutMs: number): Promise<void> {
  await destination(endpoint, url, AbortSignal.timeout(timeoutMs));
}
async function destination(endpoint: string, url: URL, signal: AbortSignal) {
  const server = new URL(endpoint), local = ["127.0.0.1", "[::1]", "localhost"].includes(server.hostname);
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(local && url.origin === server.origin && url.protocol === "http:"))) throw new Error("MCP_OAUTH_DESTINATION_INVALID");
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  if (signal.aborted) throw new Error("MCP_OAUTH_NETWORK_UNAVAILABLE");
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => { abort = () => reject(new Error("MCP_OAUTH_NETWORK_UNAVAILABLE")); signal.addEventListener("abort", abort, { once: true }); });
  try {
    const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await Promise.race([lookup(hostname, { all: true, verbatim: true }), aborted]).catch(() => { throw new Error("MCP_OAUTH_NETWORK_UNAVAILABLE"); });
    if (!addresses.length || addresses.some(item => !isPublicMcpAddress(item.address) && !(local && url.origin === server.origin && ["127.0.0.1", "::1"].includes(item.address)))) throw new Error("MCP_OAUTH_DESTINATION_INVALID");
    return addresses[0]!;
  } finally { signal.removeEventListener("abort", abort); }
}

/** Metadata/token bodies are small protocol records; bound actual bytes even without Content-Length. */
export function boundedOAuthFetch(transport: typeof fetch): typeof fetch {
  return (async (input, init) => {
    const response = await transport(input, init);
    if (!response.body) return response;
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 1024 * 1024) throw new Error("MCP_OAUTH_METADATA_LIMIT"); chunks.push(value); }
      return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
    } finally { await reader.cancel().catch(() => undefined); }
  }) as typeof fetch;
}
