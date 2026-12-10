/** ADR-346/P10TOOLCALLS-01: the shared parsers for a project's agent tool servers and one Task's calls to them. The generated shape checks are the only DTOs; the client renders what the service authored. */

import projectAgentTools from './project-agent-tools.v1.validator.mjs';
import taskAgentToolCalls from './task-agent-tool-calls.v1.validator.mjs';

/** Validate a project's servers view and return a detached copy. */
export function parseProjectAgentTools(value) {
  if (!projectAgentTools(value) || value.blocked.length > value.limits.blocked || value.servers.length > 512 ||
      new Set(value.servers.map(({ name }) => name)).size !== value.servers.length ||
      value.blocked.some((name) => !value.servers.some((server) => server.name === name && server.blocked))) {
    throw new Error('AGENT_TOOLS_INVALID');
  }
  return structuredClone(value);
}

/** Validate one Task's calls, for the Task asked about, at most 100 server and tool pairs. */
export function parseTaskAgentToolCalls(value, workItemId) {
  if (!taskAgentToolCalls(value) || value.calls.length > 100 || (workItemId !== undefined && value.workItemId !== workItemId) ||
      value.calls.some((call) => call.failed > call.calls)) {
    throw new Error('TASK_AGENT_TOOL_CALLS_INVALID');
  }
  return structuredClone(value);
}
