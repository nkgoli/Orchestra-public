/** Local-session read of the MCP server names in the agents' own settings. The port owns which files are read and what may leave them. */
import type { FastifyInstance } from "fastify";
import type { OwnMcpServersPort } from "../ports/index.js";

/** Register the read. Only the desktop's local session may see which servers this computer has; other credentials get 403. */
export function registerOwnMcpServerRoutes(server: FastifyInstance, ownServers: OwnMcpServersPort): void {
  server.get("/runtime/own-mcp-servers", async (request) => {
    if (request.orchestraAuth.method !== "localSession") {
      const code = "OWN_MCP_SERVERS_AUTHORITY_REQUIRED";
      throw Object.assign(new Error(code), { orchestraReasonCode: code, statusCode: 403 });
    }
    return ownServers.list();
  });
}
