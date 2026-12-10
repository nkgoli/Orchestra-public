/** Execute one bounded consultation on a supplied persistent session. Workspace guidance and response schemas keep consultation separate from Task execution, including human follow-up interpretation. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildAgentRoleInstructions, DEFAULT_ADJUSTABLE_LIMITS, HUMAN_TASK_FOLLOWUP_DECISION_SCHEMA, limitAmount, parseHumanTaskFollowupDecision,
  type AdjustableLimitsPort } from "../../domain/index.js";
import type {
  ConsultationTurnInput,
  ConsultationTurnResult,
  OperationalDiagnosticsPort,
} from "../../ports/index.js";
import {
  CLAUDE_WORKSPACE_POINTER,
  CONSULTATION_TURN_RESULT_SCHEMA,
  CONSULTATION_TURN_RESULT_SCHEMA_JSON,
  resolveCodingAgentTurnWallClockMs,
  type CodingAgentProfile,
} from "./coding-agent-profile.js";
import type { PersistentCodingAgentSession } from "./persistent-coding-agent-session.js";
import { installOrchestraAgentSkills } from "./orchestra-agent-skills.js";

// Only the bound human-reply decision turn receives this additive response field.
const HUMAN_TASK_FOLLOWUP_TURN_RESULT_SCHEMA_JSON = JSON.stringify({
  ...CONSULTATION_TURN_RESULT_SCHEMA,
  required: [...CONSULTATION_TURN_RESULT_SCHEMA.required, "taskFollowup"],
  properties: { ...CONSULTATION_TURN_RESULT_SCHEMA.properties, taskFollowup: HUMAN_TASK_FOLLOWUP_DECISION_SCHEMA },
});

/** Prepare consultation instructions, run the exact typed turn and enforce reported usage bounds before returning its public result. */
export async function executeCodingAgentConsultationTurn(options: {
  readonly profile: CodingAgentProfile;
  readonly workspace: string;
  readonly turn: ConsultationTurnInput;
  readonly parentEnvironment: Readonly<Record<string, string | undefined>>;
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly persistentSession: PersistentCodingAgentSession;
  readonly projectReadsAvailable?: boolean;
  /** ADR-327: the human-set limits; the longest turn bounds a consultation turn too. */
  readonly limits?: AdjustableLimitsPort;
}): Promise<ConsultationTurnResult> {
  const operationId = `consultation-turn:${options.turn.consultationId}:${options.turn.participantId}:${options.turn.round}`;
  const startedAt = Date.now();
  await mkdir(options.workspace, { recursive: true });
  const instructions = buildAgentRoleInstructions({
    projectId: options.turn.projectId,
    agentId: options.turn.participantId,
    displayName: options.turn.participantName,
    responsibility: "consultant",
    consultantMode: "consultation",
  });
  await Promise.all([
    writeFile(join(options.workspace, "AGENTS.md"), [
      instructions,
      "",
      "## Bounded consultation",
      "",
      options.turn.humanTaskFollowup === undefined
        ? "- This workspace is read-only consultation context, not Jira execution authority."
        : "- Interpret the exact human Task reply and return its bounded typed action. The service then applies that decision to the same Task before its executable turn.",
      "- Return only the requested typed response. Do not create tasks or modify project files in this interpretation turn.",
      "",
    ].join("\n"), "utf8"),
    writeFile(join(options.workspace, "CLAUDE.md"), CLAUDE_WORKSPACE_POINTER, "utf8"),
    installOrchestraAgentSkills(options.workspace),
  ]);
  const wallClockMs = resolveCodingAgentTurnWallClockMs(
    options.turn.specification.bounds.maxWallTimeMs,
    limitAmount(options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "turnHours"),
  );
  const prompt = options.profile.buildConsultationPrompt(options.turn);
  await options.diagnostics?.record({
    severity: "info",
    code: "CONSULTATION_TURN_DISPATCHED",
    subsystem: "runtime",
    stage: "consultation",
    projectId: options.turn.projectId,
    operationId,
    outcome: "started",
  }).catch(() => undefined);
  const completion = await options.persistentSession.runTurn({
    prompt: prompt + (options.projectReadsAvailable ? "\nPROJECT EVIDENCE | Use orchestra.investigate_failure with a diagnostic/request/trace ID for a bounded cross-component failure timeline, then orchestra.read_trace if a wider query is needed. Use corpus_search/corpus_fetch or memory_search/memory_fetch for current project evidence, including Task records and the bound repository. Retrieve only records relevant to the exact question; do not read broad project snapshots or dump large result sets. report_read loads referenced Markdown reports. The conversation folder is not the repository or trace store. Missing local files do not establish missing project evidence. Use the exact Task/attempt from the question; label unavailable evidence and prior conclusions honestly. These tools grant reads only; return the requested typed consultation response.\n" : ""),
    clientTurnId: `${options.turn.consultationId}:${options.turn.participantId}:${options.turn.round}`,
    timeoutMs: wallClockMs,
    outputSchemaJson: options.turn.humanTaskFollowup === undefined ? CONSULTATION_TURN_RESULT_SCHEMA_JSON : HUMAN_TASK_FOLLOWUP_TURN_RESULT_SCHEMA_JSON,
  });
  if (completion.finalMessage === null) throw new Error("CONSULTATION_RESPONSE_MISSING");
  const result = parseConsultationTurnResult(completion.finalMessage, options.turn.humanTaskFollowup !== undefined);
  const inputTokens = completion.usage?.inputTokens;
  const outputTokens = completion.usage?.outputTokens;
  const costMinor = completion.usage?.totalCostMicros === undefined
    ? undefined
    : Math.ceil(completion.usage.totalCostMicros / 10_000);
  if (
    (inputTokens ?? 0) + (outputTokens ?? 0) > options.turn.specification.bounds.maxTokens ||
    (costMinor ?? 0) > options.turn.specification.bounds.maxCostMinor
  ) throw new Error("CONSULTATION_USAGE_BOUND_EXCEEDED");
  await options.diagnostics?.record({
    severity: "info",
    code: "CONSULTATION_TURN_COMPLETED",
    subsystem: "runtime",
    stage: "consultation",
    projectId: options.turn.projectId,
    operationId,
    outcome: "succeeded",
    durationMs: Date.now() - startedAt,
    counters: {
      promptBytes: Buffer.byteLength(prompt, "utf8"),
      ...(inputTokens === undefined ? {} : { providerInputTokens: inputTokens }),
      ...(outputTokens === undefined ? {} : { providerOutputTokens: outputTokens }),
      ...(costMinor === undefined ? {} : { providerCostMinor: costMinor }),
    },
  }).catch(() => undefined);
  return {
    ...result,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(costMinor === undefined ? {} : { costMinor }),
  };
}

/** Validate the public response envelope and permit a typed Task-follow-up action only for a bound interpretation turn. */
export function parseConsultationTurnResult(message: string, taskFollowup = false): ConsultationTurnResult {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    throw new Error("CONSULTATION_RESPONSE_INVALID_JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("CONSULTATION_RESPONSE_INVALID");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => !["recommendation", "findings", "risks", "openQuestions", "dissent", ...(taskFollowup ? ["taskFollowup"] : [])].includes(key))) {
    throw new Error("CONSULTATION_RESPONSE_INVALID");
  }
  const result = {
    ...(taskFollowup ? { taskFollowup: parseHumanTaskFollowupDecision(record.taskFollowup) } : {}),
    recommendation: boundedText(record.recommendation, 4_096),
    findings: findings(record.findings),
    risks: findings(record.risks),
    openQuestions: findings(record.openQuestions),
    ...(record.dissent === undefined ? {} : { dissent: dissent(record.dissent) }),
  };
  return result;
}

/** Require bounded, uniquely keyed findings with explicit evidence-reference arrays. */
function findings(value: unknown) {
  if (!Array.isArray(value) || value.length > 32) throw new Error("CONSULTATION_RESPONSE_INVALID");
  const keys = new Set<string>();
  return value.map((candidate) => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new Error("CONSULTATION_RESPONSE_INVALID");
    }
    const record = candidate as Record<string, unknown>;
    if (Object.keys(record).some((key) => !["key", "statement", "evidenceRefs"].includes(key))) {
      throw new Error("CONSULTATION_RESPONSE_INVALID");
    }
    const key = boundedText(record.key, 128);
    if (keys.has(key)) throw new Error("CONSULTATION_RESPONSE_INVALID");
    keys.add(key);
    return {
      key,
      statement: boundedText(record.statement, 4_096),
      evidenceRefs: textArray(record.evidenceRefs, 32, 512),
    };
  });
}

/** Validate the optional public dissent position, rationale and evidence without accepting extra fields. */
function dissent(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("CONSULTATION_RESPONSE_INVALID");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["position", "rationale", "evidenceRefs"].includes(key))) {
    throw new Error("CONSULTATION_RESPONSE_INVALID");
  }
  return {
    position: boundedText(record.position, 4_096),
    rationale: boundedText(record.rationale, 4_096),
    evidenceRefs: textArray(record.evidenceRefs, 32, 512),
  };
}

/** Apply count and text bounds to the response’s evidence references. */
function textArray(value: unknown, limit: number, maximum: number): readonly string[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error("CONSULTATION_RESPONSE_INVALID");
  return value.map((candidate) => boundedText(candidate, maximum));
}

/** Trim public response text and reject missing, oversized or NUL-containing values. */
function boundedText(value: unknown, maximum: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0 || text.length > maximum || text.includes("\0")) {
    throw new Error("CONSULTATION_RESPONSE_INVALID");
  }
  return text;
}
