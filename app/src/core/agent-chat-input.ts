/** Select only the visible Agent's conversation control; a Task control retains its separate execution authority. */
export function agentChatInputTarget(agentId: string | undefined, control: {
  readonly agentId?: string;
  readonly agentAttemptId: string;
  readonly version: 1;
  readonly workItemId?: string;
} | undefined): { readonly agentId: string; readonly agentAttemptId: string; readonly version: 1 } | undefined {
  if (agentId === undefined || control === undefined || control.workItemId !== undefined ||
      (control.agentId !== undefined && control.agentId !== agentId)) return undefined;
  // Older projections omit agentId for the Agent's own turn. A Task is still excluded by its explicit workItemId.
  return { agentId, agentAttemptId: control.agentAttemptId, version: control.version };
}
