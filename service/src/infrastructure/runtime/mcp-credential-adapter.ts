/** Native credential materialization for MCP HTTP connections. A short-lived loopback proxy receives the upstream key over stdin and exposes only a route token to the parent service. */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { normalizeMcpUrl, mcpError } from "../../domain/index.js";
import type { McpCredentialPort } from "../../ports/index.js";
import type { ProviderAdapterLauncherPort } from "./native-provider-adapter-launcher.js";

/** Reuse the native signed materialization lease; upstream keys never reach the parent. */
export class NativeMcpCredentialAdapter implements McpCredentialPort {
  /** Retain the signed native adapter launcher used to materialize credential leases. */
  constructor(private readonly launcher: ProviderAdapterLauncherPort) {}
  /** Bind a native proxy lease to the connection revision and request authority, returning only its loopback URL, route token and close operation. */
  async open(connection: Parameters<McpCredentialPort["open"]>[0], context: Parameters<McpCredentialPort["open"]>[1]) {
    const lease = await this.launcher.launch({ provider: "mcp", modelId: "mcp", baseUrl: connection.url,
      credential: { ...connection.credential, providerProfileId: connection.id, profileRevision: context.configurationVersion || 1 },
      authority: { tenantId: "local", projectId: context.projectId ?? "mcp-settings", runId: context.workItemId ?? "mcp-discovery",
        attemptId: context.attemptId ?? connection.id, operationId: context.correlationId, dispatchFence: `mcp-revision-${context.configurationVersion}` } });
    return { url: `${lease.baseUrl}/mcp`, authorization: `Bearer ${lease.routeToken}`, close: () => lease.close() };
  }
}

/** Fixed-audience credential adapter. This forwards HTTP, never launches an external MCP. */
export async function runMcpCredentialAdapter(_mode: "verify" | "serve", options: { baseUrl?: string; parentPid?: number }) {
  const endpoint = normalizeMcpUrl(options.baseUrl ?? "");
  const routeToken = process.env["ORCHESTRA_ADAPTER_INSTANCE_ID"];
  if (!routeToken) throw mcpError("MCP_CREDENTIAL_UNAVAILABLE");
  const chunks: Buffer[] = []; let size = 0;
  let apiKey: string;
  try {
  for await (const value of process.stdin) {
    const chunk = Buffer.from(value); size += chunk.length;
    chunks.push(chunk);
    if (size > 4096) throw mcpError("MCP_CREDENTIAL_INVALID");
  }
  const bytes = Buffer.concat(chunks);
  apiKey = bytes.toString("utf8").trim();
  bytes.fill(0);
  } finally { for (const chunk of chunks) chunk.fill(0); }
  if (!apiKey || apiKey.startsWith('{"type":"orchestra.mcp-oauth-key.v1"') || /[\s\x00-\x1f\x7f]/u.test(apiKey)) throw mcpError("MCP_CREDENTIAL_INVALID");
  const active = new Set<AbortController>();
  const server = createServer((request, response) => {
    /** End a rejected/failed request without replacing headers already sent upstream. */
    const fail = (status: number) => { if (!response.headersSent) response.writeHead(status); response.end(); };
    void (async () => {
      const actual = Buffer.from(request.headers.authorization ?? ""), expected = Buffer.from(`Bearer ${routeToken}`);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected) || request.headers.origin) return fail(401);
      if (request.url === "/shutdown" && request.method === "POST") { fail(204); setImmediate(close); return; }
      if (request.url !== "/v1/mcp" || !["GET", "POST", "DELETE"].includes(request.method ?? "")) return fail(404);
      const body: Buffer[] = []; let length = 0;
      for await (const part of request) {
        length += part.length; if (length > 16 * 1024 * 1024) return fail(413); body.push(Buffer.from(part));
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
      for (const name of ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
        const value = request.headers[name]; if (typeof value === "string") headers[name] = value;
      }
      const controller = new AbortController(); active.add(controller);
      const timer = setTimeout(() => controller.abort(), 125_000);
      response.once("close", () => controller.abort());
      try {
        const upstream = await fetch(endpoint, { method: request.method!, headers, redirect: "error", signal: controller.signal,
          ...(request.method === "POST" ? { body: Buffer.concat(body) } : {}) });
        const returned: Record<string, string> = { "cache-control": "no-store" };
        for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version"]) {
          const value = upstream.headers.get(name); if (value) returned[name] = value;
        }
        response.writeHead(upstream.status, returned);
        if (upstream.body) for await (const chunk of upstream.body) {
          if (response.destroyed) break;
          if (!response.write(chunk)) await new Promise<void>(resolve => {
            /** Resume response streaming after drain or close and remove both temporary listeners. */
            const done = () => { response.off("drain", done); response.off("close", done); resolve(); };
            response.once("drain", done); response.once("close", done);
          });
        }
        response.end();
      } finally { clearTimeout(timer); active.delete(controller); }
    })().catch(() => fail(502));
  });
  let closing = false;
  /** Abort active upstream requests and close listener/connections once, also stopping parent monitoring. */
  const close = () => {
    if (closing) return; closing = true;
    for (const controller of active) controller.abort();
    server.close(); server.closeAllConnections(); clearInterval(parentMonitor);
  };
  const parentMonitor = setInterval(() => { if (options.parentPid !== undefined) {
    try { process.kill(options.parentPid, 0); } catch { close(); }
  } }, 1000); parentMonitor.unref();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw mcpError("MCP_CREDENTIAL_UNAVAILABLE");
  process.stdout.write(`${JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "mcp", model: "mcp", port: address.port })}\n`);
}
