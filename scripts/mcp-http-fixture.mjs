// Owned-tool fixture for opt-in qualification scripts. No external server is launched.
import { startRuntimeMcp } from "../integrations/acp/runtime-host/runtime-http-mcp.js";
/** Temporarily binds bridge environment variables and starts an owned MCP host with an empty external-server catalog. */
export async function startOwnedMcpFixture(runtimeRoot, environment = {}) {
  const keys = new Set(["ORCHESTRA_AGENT_BRIDGE_URL", "ORCHESTRA_AGENT_BRIDGE_TOKEN", "ORCHESTRA_AGENT_BRIDGE_ROLE", "ORCHESTRA_MANAGER_COMMANDS", ...Object.keys(environment)]);
  const prior = new Map([...keys].map(key => [key, process.env[key]]));
  /** Restores every environment entry changed by this fixture. */
  const restore = () => { for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  for (const key of keys) { if (environment[key] === undefined) delete process.env[key]; else process.env[key] = environment[key]; }
  try {
    const host = await startRuntimeMcp({ runtimeRoot, environment, fetchImpl: async () => new Response(JSON.stringify({ version: 0, connections: [] })) });
    return { servers: host.servers, /** Closes the owned MCP host and restores the parent environment even if shutdown fails. */
    async close() { try { await host.close(); } finally { restore(); } } };
  } catch (error) { restore(); throw error; }
}
