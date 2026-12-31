/** Interpret measured owner turns the same way in Work and Reliability. No action runs automatically. */
import type { TaskExecutionView } from "@orchestra/schemas/wire/task-execution";

const suggestions = {
  "Tools": "Check Task activity for the longest tool calls and their results.",
  "Permissions": "Check pending approvals and review Tool approvals in Settings for repeated requests.",
  "Provider": "The longest wait was for provider responses. Check the connection and provider status before retrying.",
  "First activity": "Check the agent’s startup and first response in Task activity. This interval can include time inside the provider.",
};

/** Split observations within quiet time exactly once. Only explicit timeouts justify stall guidance. */
export function timingInsights(turns: TaskExecutionView["turns"]) {
  const unknown = turns && turns.quietMs - (turns.providerWaitMs ?? 0) - (turns.firstActivityMs ?? 0);
  const waits = [["Tools", turns?.toolWaitMs], ["Permissions", turns?.permissionWaitMs],
    ["Provider", turns?.providerWaitMs], ["First activity", turns?.firstActivityMs]] as const;
  const largest = waits.filter(([, ms]) => ms !== undefined && ms > 0).sort((a, b) => b[1]! - a[1]!)[0];
  const guidance: string[] = [];
  const timeout = turns?.timeouts;
  if (timeout?.model) guidance.push("The model stopped responding. Check its last action and saved work before resuming the Task.");
  if (timeout?.tool) guidance.push("A tool timed out. Check whether it finished or changed files before running it again.");
  if (timeout?.compaction) guidance.push("Context compaction timed out. Check the most recent checkpoint before continuing in a fresh session.");
  if (!guidance.length && largest) guidance.push(suggestions[largest[0]]);
  const coverage: string[] = [];
  if (turns) {
    if (turns.providerWaitMs === undefined) coverage.push("Provider response time was unavailable.");
    else if (turns.measuredProviderTurns) coverage.push(`Provider timing covered ${turns.measuredProviderTurns} of ${turns.count} turns.`);
    if (turns.firstActivityTurns) coverage.push(`First activity was measured on ${turns.firstActivityTurns} of ${turns.count} turns.`);
  }
  return { waits, unknown, largest, guidance, coverage: coverage.join(" ") };
}
