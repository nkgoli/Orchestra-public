/** ADR-381: generated shape checks, plus the relation between human intent and service status. */
import command from './agent-execution-command.v1.validator.mjs';
import control from './agent-execution-control.v1.validator.mjs';
export function parseAgentExecutionCommand(value) {
  if (!command(value)) throw new Error('AGENT_EXECUTION_COMMAND_INVALID');
  return structuredClone(value);
}
export function parseAgentExecutionControl(value) {
  if (!control(value) || (value.state === 'running') === value.paused) throw new Error('AGENT_EXECUTION_CONTROL_INVALID');
  return structuredClone(value);
}
