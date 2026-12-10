/** ADR-354: record one typed research journal step for the current research Task through the attempt-bound bridge. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

import { createHash } from "node:crypto";

/** The fields each kind of step takes; anything else the model sends is left out before the bridge sees it. */
export const RESEARCH_STEP_FIELDS = Object.freeze({
  brief: ["question", "successCriteria", "scope", "freshness"],
  evaluator: ["metric", "direction", "units", "command", "evaluatorVersion", "environment", "attemptMinutes", "constraints", "repeats", "tolerance"],
  attempt: ["role", "hypothesis", "revision", "parent"],
  result: ["attempt", "outcome", "values", "artifacts", "notes"],
  finding: ["claim", "standing", "sources", "limitations", "questions", "basedOn", "confidence"],
  question: ["id", "text", "status", "findings"],
  note: ["noteKind", "text", "basedOn"],
});

/** What to do after the typed refusals an agent can act on. */
const GUIDANCE = Object.freeze({
  RESEARCH_RUN_PAUSED: "The run is paused. Stop this turn; the human resumes or finishes it.",
  RESEARCH_RUN_STOPPED: "The human stopped this run. Stop this turn.",
  RESEARCH_ATTEMPT_LIMIT_REACHED: "The attempt limit is reached and the run is now paused. Stop this turn; everything recorded is saved.",
  RESEARCH_TIME_LIMIT_REACHED: "The time limit is reached and the run is now paused. Stop this turn; everything recorded is saved.",
  RESEARCH_FINISH_REQUESTED: "The human asked you to finish: start no new attempts; submit your current findings with notify_completion.",
  RESEARCH_EVALUATOR_REQUIRED: "Record an evaluator step before the first attempt.",
  RESEARCH_BASELINE_REQUIRED: "Measure a baseline in the current evaluator series before testing candidates.",
  RESEARCH_ATTEMPT_NOT_OPEN: "A result answers an attempt you recorded that has no result yet; check the open attempts with get_current_task_context(section=research).",
  RESEARCH_SOURCE_NOT_READ: "A source statement or contradiction needs a source you actually read (inspection: read). Use standing inference or unresolved for snippets.",
  RESEARCH_RESULT_VALUES_REQUIRED: "A valid result carries its measured values, one per declared repeat.",
  RESEARCH_EVALUATION_ARTIFACT_REQUIRED: "A valid result names the evaluation output it came from in artifacts.",
  RESEARCH_METHOD_MISMATCH: "This run's method records no evaluator or attempt; record findings, questions and notes.",
  RESEARCH_QUESTION_UNKNOWN: "Record the question step before a finding cites its id.",
  RESEARCH_STEP_REFERENCE_UNKNOWN: "References name earlier journal steps by number.",
});

/** Post one step; a step without the agent's own key is keyed by its content, so a retry finds the step it already recorded. */
export async function recordResearchStep(input, options = {}) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const step = researchStep(input);
  const idempotencyKey = typeof input?.key === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(input.key) ? input.key
    : `research-${createHash("sha256").update(`${base}\u0000${token}\u0000${canonicalJson(step)}`, "utf8").digest("hex").slice(0, 40)}`;
  const response = await (options.fetchImpl ?? fetch)(new URL("/agent/v1/research/steps", base), {
    method: "POST",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ step, idempotencyKey }),
    signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
  });
  if (!response.ok) throw new Error(await responseFailure(response));
  return await response.json();
}

/** The step with only the fields its kind takes. */
export function researchStep(input) {
  const fields = RESEARCH_STEP_FIELDS[input?.kind];
  if (fields === undefined) return { kind: input?.kind };
  return Object.fromEntries([["kind", input.kind], ...fields.filter((field) => input[field] !== undefined).map((field) => [field, input[field]])]);
}

/** Return the receipt as MCP text, or a stable refusal code with what to do next. */
export async function researchStepToolResult(input, options = {}) {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await recordResearchStep(input, options)) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const code = /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : "RESEARCH_STEP_FAILED";
    return { isError: true, content: [{ type: "text", text: GUIDANCE[code] === undefined ? code : `${code}: ${GUIDANCE[code]}` }] };
  }
}

/** Sort object keys for a step's identity while keeping array order and leaving out undefined fields. */
function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object") return "null";
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** Read a compact service rejection code or fall back to the bridge HTTP status. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    if (typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) return payload.code;
  } catch {
    // The HTTP status remains a stable code.
  }
  return `AGENT_BRIDGE_HTTP_${response.status}`;
}
