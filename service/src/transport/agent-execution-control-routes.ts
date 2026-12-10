/** ADR-383/UI-120: the authenticated human can hold and resume an Agent or subagent, including before a turn exists. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { parseAgentExecutionCommand, type AgentExecutionControl } from "@orchestra/schemas/wire/agent-execution-control";
import { identifier, object } from "@orchestra/schemas/wire/semantics";

export function registerAgentExecutionControlRoutes(server: FastifyInstance, deps: {
  readonly authorize: (input: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string; readonly agentId: string }) => Promise<boolean>;
  readonly read: (projectId: string, agentId: string) => Promise<AgentExecutionControl>;
  readonly change: (input: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string; readonly agentId: string;
    readonly command: ReturnType<typeof parseAgentExecutionCommand>; readonly correlationId: string }) => Promise<AgentExecutionControl>;
}): void {
  const scope = async (request: FastifyRequest) => {
    const params = object(request.params, "AGENT_EXECUTION_COMMAND_INVALID"), projectId = identifier(params["projectId"]), agentId = identifier(params["agentId"]);
    const input = { tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId, projectId, agentId };
    if (!await deps.authorize(input)) throw Object.assign(new Error("AGENT_EXECUTION_NOT_FOUND"), { statusCode: 404 });
    return input;
  };
  server.get("/projects/:projectId/agents/:agentId/execution-control", async request => {
    const input = await scope(request);
    return deps.read(input.projectId, input.agentId);
  });
  server.post("/projects/:projectId/agents/:agentId/execution-control", async (request, reply) => {
    const input = await scope(request);
    let command: ReturnType<typeof parseAgentExecutionCommand>;
    try { command = parseAgentExecutionCommand(request.body); }
    catch { throw Object.assign(new Error("AGENT_EXECUTION_COMMAND_INVALID"), { statusCode: 400 }); }
    return reply.code(202).send(await deps.change({ ...input, command, correlationId: request.id }));
  });
}
