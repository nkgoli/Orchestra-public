/** Repository-scoped GitHub tools use the owned authenticated HTTP endpoint. */
export function runtimeGitHubServers({ baseUrl, token, environment = process.env }) {
  if (!environment.ORCHESTRA_AGENT_BRIDGE_URL || !environment.ORCHESTRA_AGENT_BRIDGE_TOKEN || environment.ORCHESTRA_AGENT_BRIDGE_ROLE === "reader") return [];
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port || !token) throw new Error("MCP_BRIDGE_INVALID");
  return [{ type: "http", name: "github", url: new URL("/github", base).href, headers: [{ name: "Authorization", value: "Bearer " + token }] }];
}
