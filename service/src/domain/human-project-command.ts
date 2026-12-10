/** PM-134/UI-169: authenticated human command data, never parsed from agent prose. */
import { parseResearchOptions, RESEARCH_RUN_LIMITS, type ResearchSpecification } from "./research-run.js";

export interface AgentMention {
  readonly agentId: string;
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

export type HumanChatCommandKind = "question" | "task" | "followup" | "research" | "debate" | "discuss" | "chatroom";

/** Human-authored executable scope, result policy and completion criteria (ADR-270: always a flat Task). */
export interface HumanTaskOptions {
  readonly kind: "story" | "implementation" | "bug" | "investigation" | "design" | "review" | "test" | "security" | "documentation" | "release" | "incident" | "decision" | "approval" | "chore";
  readonly artifactPolicy: "evidenceOnly" | "workspaceChanges" | "projectOutput";
  readonly acceptanceCriteria: readonly string[];
  readonly evidenceRequirements: readonly string[];
  readonly stopCondition: string;
}

/** Typed command and exact recipients captured from the chat UI; the service supplies authenticated authorship. */
export interface HumanChatCommand {
  readonly kind: HumanChatCommandKind;
  readonly agentIds: readonly string[];
  readonly description: string;
  readonly task?: HumanTaskOptions;
  readonly taskReference?: { readonly workItemId: string; readonly expectedVersion: number; readonly sourceMessageId?: string };
  /** ADR-354: the research run's method and limits the human chose in the composer. */
  readonly research?: Omit<ResearchSpecification, "objective">;
}

/** Service-bound authorship travels with every exact Task attempt and replay. */
export interface HumanTaskDirection {
  readonly actorId: string;
  readonly sourceMessageId: string;
  readonly commandKind: HumanChatCommandKind;
  readonly completion: "onValidatedSubmission";
  /** ADR-183: the exact new human instruction and retained result, not model-authored authority. */
  readonly followup?: {
    readonly instructions: string;
    readonly taskVersion: number;
    readonly sourceMessageId?: string;
    readonly artifactRefs: readonly string[];
  };
}

/** Checks ordered, nonoverlapping text ranges against the displayed mention labels; agent IDs still require roster authorization. */
export function parseAgentMentions(value: unknown, content: string): readonly AgentMention[] {
  if (!Array.isArray(value) || value.length > 32) fail("HUMAN_MENTIONS_INVALID");
  let previousEnd = 0;
  return value.map((entry: unknown) => {
    const record = object(entry, ["agentId", "label", "start", "end"]);
    const agentId = text(record.agentId, 512);
    const label = text(record.label, 256);
    const start = record.start;
    const end = record.end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      Number(start) < previousEnd || Number(end) <= Number(start) || Number(end) > content.length ||
      content.slice(Number(start), Number(end)) !== `@${label}`) fail("HUMAN_MENTIONS_INVALID");
    previousEnd = Number(end);
    return { agentId, label, start: Number(start), end: Number(end) };
  });
}

/** Enforces command-specific recipient counts and requires an exact Task reference for follow-ups. */
export function parseHumanChatCommand(value: unknown): HumanChatCommand {
  const record = object(value, ["kind", "agentIds", "description", "task", "taskReference", "research"]);
  const kind = record.kind;
  if (!["question", "task", "followup", "research", "debate", "discuss", "chatroom"].includes(String(kind))) fail();
  if (!Array.isArray(record.agentIds) || record.agentIds.length < 1 || record.agentIds.length > 16) fail();
  const agentIds = record.agentIds.map((id: unknown) => text(id, 512));
  if (new Set(agentIds).size !== agentIds.length ||
    ((kind === "question" || kind === "task" || kind === "followup") && agentIds.length !== 1) ||
    (["debate", "discuss", "chatroom"].includes(String(kind)) && agentIds.length < 2)) fail("HUMAN_COMMAND_RECIPIENTS_INVALID");
  const description = text(record.description, kind === "task" || kind === "question" || kind === "followup" ? 16_384
    : kind === "research" ? RESEARCH_RUN_LIMITS.objective : 1_024);
  if (kind !== "task" && record.task !== undefined) fail();
  if (kind !== "research" && record.research !== undefined) fail();
  let research: HumanChatCommand["research"];
  if (record.research !== undefined) {
    try { research = parseResearchOptions(record.research); } catch { fail("HUMAN_COMMAND_RESEARCH_OPTIONS_INVALID"); }
  }
  let taskReference: HumanChatCommand["taskReference"];
  if (record.taskReference !== undefined) {
    if (kind !== "question" && kind !== "followup") fail();
    const reference = object(record.taskReference, ["workItemId", "expectedVersion", "sourceMessageId"]);
    if (!Number.isSafeInteger(reference.expectedVersion) || Number(reference.expectedVersion) < 1) fail();
    taskReference = { workItemId: text(reference.workItemId, 512), expectedVersion: Number(reference.expectedVersion),
      ...(reference.sourceMessageId === undefined ? {} : { sourceMessageId: text(reference.sourceMessageId, 512) }) };
  }
  if (kind === "followup" && taskReference === undefined) fail();
  return { kind: kind as HumanChatCommandKind, agentIds, description,
    ...(taskReference === undefined ? {} : { taskReference }),
    ...(kind === "task" ? { task: parseTaskOptions(record.task) } : {}),
    ...(research === undefined ? {} : { research }) };
}

/** ADR-427: only replies bound to existing Tasks remain; old direct commands stay readable through parseHumanChatCommand. */
export function parseNewHumanChatCommand(value: unknown): HumanChatCommand {
  const command = parseHumanChatCommand(value);
  if ((command.kind !== "question" && command.kind !== "followup") || command.taskReference === undefined) fail("HUMAN_COMMAND_REMOVED");
  return command;
}

/** Validates persisted human provenance and bounded follow-up context without deriving authority from the instruction text. */
export function validateHumanTaskDirection(value: unknown): asserts value is HumanTaskDirection {
  const record = object(value, ["actorId", "sourceMessageId", "commandKind", "completion", "followup"]);
  text(record.actorId, 512); text(record.sourceMessageId, 512);
  if (record.completion !== "onValidatedSubmission" ||
    !["question", "task", "followup", "research", "debate", "discuss", "chatroom"].includes(String(record.commandKind))) fail();
  if (record.followup !== undefined) {
    if (record.commandKind !== "followup") fail();
    const followup = object(record.followup, ["instructions", "taskVersion", "sourceMessageId", "artifactRefs"]);
    text(followup.instructions, 16_384);
    if (!Number.isSafeInteger(followup.taskVersion) || Number(followup.taskVersion) < 1) fail();
    if (followup.sourceMessageId !== undefined) text(followup.sourceMessageId, 512);
    if (!Array.isArray(followup.artifactRefs) || followup.artifactRefs.length > 128) fail();
    followup.artifactRefs.forEach((reference: unknown) => text(reference, 512));
  }
}

/** Requires an explicit work kind, artifact policy and bounded criteria. */
function parseTaskOptions(value: unknown): HumanTaskOptions {
  const record = object(value, ["kind", "artifactPolicy", "acceptanceCriteria", "evidenceRequirements", "stopCondition"]);
  if (!["story", "implementation", "bug", "investigation", "design", "review", "test", "security", "documentation", "release", "incident", "decision", "approval", "chore"].includes(String(record.kind)) ||
    !["evidenceOnly", "workspaceChanges", "projectOutput"].includes(String(record.artifactPolicy))) fail();
  return { kind: record.kind as HumanTaskOptions["kind"], artifactPolicy: record.artifactPolicy as HumanTaskOptions["artifactPolicy"],
    acceptanceCriteria: texts(record.acceptanceCriteria), evidenceRequirements: texts(record.evidenceRequirements),
    stopCondition: text(record.stopCondition, 2_048) };
}

/** Rejects unknown fields before the command-specific parser validates required values. */
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) fail();
  return value as Record<string, unknown>;
}

/** Preserves bounded, nonblank human text and rejects NUL. */
function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) fail();
  return value;
}

/** Requires one to 32 acceptance or evidence requirements, each bounded independently. */
function texts(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) fail();
  return value.map((entry: unknown) => text(entry, 2_048));
}

/** Returns the specific mention/recipient error when supplied, otherwise the generic invalid-command reason. */
function fail(code = "HUMAN_COMMAND_INVALID"): never { throw new Error(code); }
