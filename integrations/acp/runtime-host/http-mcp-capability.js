/** Check the public ACPX session record before admitting a model turn. */
export async function requireHttpMcpSupport(runtime, store, handle, servers) {
  if (!servers.some(server => server.type === "http")) return;
  const record = await store.load(handle.acpxRecordId ?? handle.sessionKey);
  if (record?.agentCapabilities?.mcpCapabilities?.http !== true) {
    await runtime.close({ handle, reason: "MCP_HTTP_NOT_SUPPORTED", discardPersistentState: false });
    throw Object.assign(new Error("MCP_HTTP_NOT_SUPPORTED"), { code: "MCP_HTTP_NOT_SUPPORTED" });
  }
}

/** A native-shell fallback is usable only with its existing owned command tools. */
export async function requireMuseCommandRoute(environment, mcp) {
  if (environment.ORCHESTRA_MUSE_COMMANDS_REQUIRED !== "1") return;
  if (typeof mcp?.requireCommands !== "function") throw new Error("ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE");
  await mcp.requireCommands();
}

/** Keep the authored prompt intact after a fixed, content-free runtime instruction. */
export function museCommandPrompt(text, required) {
  return required ? "Runtime tools: Muse's native shell is unavailable in this host. Run PowerShell commands with mcp__commands__exec_command in the assigned workspace; use mcp__commands__poll_command, mcp__commands__command_log and mcp__commands__kill_command for retained execution. Native file tools remain available.\n\n" + text : text;
}
