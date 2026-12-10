/** Expose the GitHub tool relay as an MCP server backed by the authenticated attempt bridge. The bridge retains repository authority, credential access and operation receipts. */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  createGitHubRelayHandlers,
  githubRelayReason as reason,
} from "./github-tool-catalog.js";

/** Require an authenticated IPv4 loopback bridge and register the static discovery and per-call relay handlers. */
export function createGitHubMcpServer({ environment = process.env, fetchImpl = fetch } = {}) {
  const base = new URL(
    environment.ORCHESTRA_AGENT_BRIDGE_URL ?? "http://invalid.invalid",
  );
  const token = environment.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (
    base.protocol !== "http:" ||
    base.hostname !== "127.0.0.1" ||
    !base.port ||
    base.username ||
    base.password ||
    !token
  ) {
    throw new Error("GITHUB_BRIDGE_UNAVAILABLE");
  }
  const server = new Server(
    { name: "orchestra-github", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const handlers = createGitHubRelayHandlers({ request, token });
  server.setRequestHandler(ListToolsRequestSchema, handlers.listTools);
  server.setRequestHandler(CallToolRequestSchema, handlers.callTool);

  /** Send one bridge request with its operation identity and enforce time and response-byte limits without retrying uncertain effects. */
  async function request(
    path,
    body,
    key = body?.idempotencyKey,
    timeoutMs = 50_000,
  ) {
    const response = await fetchImpl(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        ...(body === undefined
          ? {}
          : { "Content-Type": "application/json", "Idempotency-Key": key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("GITHUB_OPERATION_OUTCOME_UNKNOWN");
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 600 * 1024) throw new Error("GITHUB_RESULT_LIMIT");
        chunks.push(Buffer.from(part.value));
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok) throw new Error(reason({ message: value?.code }));
    return value;
  }

  return server;
}
