/** ADR-383: scripted execution-control HTTP adapter; no provider, clock or Task policy. */
import type { AgentExecutionControlClientPort } from "../../app/src/client/agent-execution-control.js";
import type { AgentExecutionCommand, AgentExecutionControl } from "@orchestra/schemas/wire/agent-execution-control";
export class FakeAgentExecutionControl implements AgentExecutionControlClientPort {
  readonly commands: AgentExecutionCommand[] = [];
  readonly loads: string[] = [];
  refuseNext = false;
  loseAcknowledgement = false;
  busy = false;
  constructor(public view: AgentExecutionControl) {}
  async load(projectId: string, agentId: string, signal?: AbortSignal): Promise<AgentExecutionControl> {
    signal?.throwIfAborted(); this.loads.push(`${projectId}:${agentId}`); return structuredClone(this.view);
  }
  async change(_projectId: string, _agentId: string, command: AgentExecutionCommand): Promise<AgentExecutionControl> {
    this.commands.push(command);
    if (this.refuseNext || command.expectedVersion !== this.view.version) { this.refuseNext = false; throw new Error("AGENT_EXECUTION_CONTROL_CHANGED"); }
    this.view = { ...this.view, version: this.view.version + 1, paused: command.action === "pause",
      state: command.action === "pause" ? this.busy ? "pausing" : "paused" : "running" };
    if (this.loseAcknowledgement) { this.loseAcknowledgement = false; throw new Error("CONNECTION_LOST"); }
    return structuredClone(this.view);
  }
}
