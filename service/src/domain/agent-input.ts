/** Exact human direction for an active Agent turn; content remains in its committed chat message. */
/** Domain intent remains independent of the wire DTO and mirrors its additive fields. */
export interface AgentInputIntent {
  readonly mode: "steer" | "redirect";
  readonly agentId: string;
  readonly agentAttemptId: string;
  readonly expectedVersion: 1;
}

/** Validate additive input metadata without granting turn ownership from prose. */
export function parseAgentInputIntent(value: unknown): AgentInputIntent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid agent input");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).length !== 4 || (input.mode !== "steer" && input.mode !== "redirect") || input.expectedVersion !== 1 ||
      ![input.agentId, input.agentAttemptId].every(id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(id))) {
    throw new Error("invalid agent input");
  }
  return { mode: input.mode as AgentInputIntent["mode"], agentId: input.agentId as string,
    agentAttemptId: input.agentAttemptId as string, expectedVersion: 1 };
}
