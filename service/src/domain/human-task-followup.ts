/** PM-134/UI-169: the addressed owner interprets a human reply; prose never becomes a service decision. */
export interface HumanTaskFollowupDecision {
  readonly action: "answer" | "continue" | "integrate";
  /** Only an explicit request for GitHub publication may select this existing grant. */
  readonly githubPublish: boolean;
}

/** Frozen source coordinates carried through reply interpretation and execution. */
export interface HumanTaskFollowupEnvelope {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly sourceMessageId: string;
  readonly actorId: string;
  readonly agentId: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly instructions: string;
  readonly sourceReportId?: string;
  readonly artifactRefs: readonly string[];
  readonly candidate?: { readonly candidateId: string; readonly commitSha: string; readonly branch: string; readonly accepted: boolean };
  readonly repository?: { readonly repositoryId: string; readonly repositoryGeneration: number; readonly headCommit: string; readonly integrationRef: string };
  readonly githubConnected: boolean;
}

export const HUMAN_TASK_FOLLOWUP_DECISION_SCHEMA = {
  type: "object", additionalProperties: false, required: ["action", "githubPublish"],
  properties: { action: { enum: ["answer", "continue", "integrate"] }, githubPublish: { type: "boolean" } },
} as const;

/** Accepts exactly an action and publication flag, rejecting publication on an answer-only response. */
export function parseHumanTaskFollowupDecision(value: unknown): HumanTaskFollowupDecision {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const decision = value as Record<string, unknown>;
  if (Object.keys(decision).length !== 2 || !["answer", "continue", "integrate"].includes(String(decision.action)) ||
    typeof decision.githubPublish !== "boolean" || decision.action === "answer" && decision.githubPublish) invalid();
  return { action: decision.action as HumanTaskFollowupDecision["action"], githubPublish: decision.githubPublish };
}

/** Returns the closed validation failure for malformed follow-up decisions. */
function invalid(): never { throw new Error("HUMAN_TASK_FOLLOWUP_DECISION_INVALID"); }
