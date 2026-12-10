/** ADR-383: durable human Pause/Resume over authenticated loopback HTTP. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { boundedJson, validateLoopbackBase } from "./live-cockpit.js";
import { identifier } from "@orchestra/schemas/wire/semantics";
import { parseAgentExecutionControl, type AgentExecutionCommand, type AgentExecutionControl } from "@orchestra/schemas/wire/agent-execution-control";
import { serviceRequestFailure } from "./service-request-error.js";
export interface AgentExecutionControlClientPort {
  load(projectId: string, agentId: string, signal?: AbortSignal): Promise<AgentExecutionControl>;
  change(projectId: string, agentId: string, command: AgentExecutionCommand, signal?: AbortSignal): Promise<AgentExecutionControl>;
}
export class AgentExecutionControlClient implements AgentExecutionControlClientPort {
  readonly #base: URL;
  readonly #fetch: typeof fetch;
  constructor(private readonly bootstrap: ConnectionBootstrap, fetchPort: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = validateLoopbackBase(bootstrap.serviceBaseUrl); this.#fetch = fetchPort;
    if (bootstrap.sessionAuthorization.length < 16 || /[\r\n]/u.test(bootstrap.sessionAuthorization)) throw new Error("AGENT_EXECUTION_BOOTSTRAP_INVALID");
  }
  load(projectId: string, agentId: string, signal?: AbortSignal): Promise<AgentExecutionControl> { return this.request(projectId, agentId, undefined, signal); }
  change(projectId: string, agentId: string, command: AgentExecutionCommand, signal?: AbortSignal): Promise<AgentExecutionControl> {
    return this.request(projectId, agentId, command, signal);
  }
  private async request(projectId: string, agentId: string, command?: AgentExecutionCommand, signal?: AbortSignal): Promise<AgentExecutionControl> {
    const response = await this.#fetch(new URL(`/projects/${encodeURIComponent(identifier(projectId))}/agents/${encodeURIComponent(identifier(agentId))}/execution-control`, this.#base), {
      method: command === undefined ? "GET" : "POST", headers: { Accept: "application/json", "Content-Type": "application/json", "X-Orchestra-Session": this.bootstrap.sessionAuthorization },
      ...(command === undefined ? {} : { body: JSON.stringify(command) }), cache: "no-store", credentials: "omit", redirect: "error", signal,
    });
    if (!response.ok) throw serviceRequestFailure(response, "AGENT_EXECUTION_CONTROL_REFUSED");
    const result = parseAgentExecutionControl(await boundedJson(response));
    if (result.agentId !== agentId) throw new Error("AGENT_EXECUTION_CONTROL_INVALID");
    return result;
  }
}
