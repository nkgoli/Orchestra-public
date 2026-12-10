/** ADR-410: take and give back the desktop through the session's authenticated bridge, so agents that drive it with their own tools take turns. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

/** The host's runtime session; a taken desktop is given up when that host closes. */
const MCP_RUNTIME_SESSION_HEADER = "X-Orchestra-MCP-Runtime-Session";

/** Take (`take`) or give back (`release`) the desktop for this turn or attempt; the service answers whether it holds it. */
export async function desktopControlToolResult(operation, options = {}) {
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    const response = await (options.fetchImpl ?? fetch)(new URL(`/agent/v1/desktop/${operation}`, base), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
        ...(typeof options.runtimeSession === "string" ? { [MCP_RUNTIME_SESSION_HEADER]: options.runtimeSession } : {}) },
      body: "{}", signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    if (!response.ok) throw new Error(await responseFailure(response));
    return { content: [{ type: "text", text: JSON.stringify(await response.json()) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { isError: true, content: [{ type: "text", text: /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : "DESKTOP_CONTROL_TOOL_FAILED" }] };
  }
}

/** The service's stable failure code, or the HTTP status when the body names none. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    if (typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) return payload.code;
  } catch {
    // Stable HTTP status remains sufficient.
  }
  return `DESKTOP_CONTROL_HTTP_${response.status}`;
}
