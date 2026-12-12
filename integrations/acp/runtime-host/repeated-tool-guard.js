/** Count identical reads only while the observed result stays the same. */
import { createHash } from "node:crypto";

const READ_CATEGORIES = new Set(["read", "search", "fetch"]);
const MAX_PENDING = 256;
export const MAX_REPEATED_READS = 6;

export class RepeatedToolGuard {
  #limit;
  #pending = new Map();
  #completed = new Set();
  #lastFingerprint;
  #count = 0;

  /** ADR-327: the person sets how many identical reads come before the warning (six by default). */
  constructor(limit = MAX_REPEATED_READS) {
    this.#limit = Number.isSafeInteger(limit) && limit >= 2 ? limit : MAX_REPEATED_READS;
  }

  /** The identical reads that end the loop. */
  get limit() {
    return this.#limit;
  }

  /** Observe one ACP lifecycle event; return true only at the first repeated-call limit. */
  observe(event) {
    if (event?.type !== "tool_call" || typeof event.toolCallId !== "string") return false;
    const terminal = ["completed", "failed", "error"].includes(event.status);
    if (!terminal) {
      this.#completed.delete(event.toolCallId);
      if (!this.#pending.has(event.toolCallId)) {
        if (this.#pending.size >= MAX_PENDING) this.#pending.delete(this.#pending.keys().next().value);
      }
      const prior = this.#pending.get(event.toolCallId);
      this.#pending.set(event.toolCallId, observation(event, prior));
      return false;
    }
    if (this.#completed.has(event.toolCallId)) return false;
    if (this.#completed.size >= MAX_PENDING) this.#completed.delete(this.#completed.values().next().value);
    this.#completed.add(event.toolCallId);
    const pending = this.#pending.get(event.toolCallId);
    this.#pending.delete(event.toolCallId);
    const { category, tool, input, result, uncertain } = observation(event, pending);
    if (!READ_CATEGORIES.has(category) || event.status !== "completed" || !input || uncertain) {
      this.#lastFingerprint = undefined;
      this.#count = 0;
      return false;
    }
    // A provider that never reports output retains the existing input-only
    // bound. A transition to or from visible output always breaks the streak.
    const identity = JSON.stringify([category, tool, input, result]);
    this.#count = this.#lastFingerprint === identity ? this.#count + 1 : 1;
    this.#lastFingerprint = identity;
    return this.#count === this.#limit;
  }
}

/** ACP can send arguments, results and terminal status on different frames.
 * Keep only digests in memory. No input, output or digest enters diagnostics. */
function observation(event, prior) {
  const current = categoryOf(event);
  const category = current && current !== "other" ? current : prior?.category ?? current;
  // Do not walk large command outputs or file edits. The adapter sometimes
  // supplies the read classification only after its initial argument frame.
  if (category && category !== "other" && !READ_CATEGORIES.has(category)) return { category };
  const tool = event.toolName ?? event.rawInput?.tool;
  const hasOutput = event.rawOutput != null || event.content?.length > 0;
  if (prior?.uncertain) return prior;
  try {
    return {
      category,
      tool: tool !== undefined ? digest(tool) : prior?.tool ?? digest(event.title ?? ""),
      input: hasArguments(event.rawInput) ? digest(event.rawInput) : prior?.input,
      result: hasOutput ? digest([prior?.result, event.rawOutput, event.content]) : prior?.result,
    };
  } catch {
    // Uncomparable output is not evidence of a loop and must never abort a turn.
    return { uncertain: true };
  }
}

/** Object member order does not change a JSON value. Array order does. */
function digest(value) {
  const json = JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}

/**
 * ADR-262: Orchestra's read-only MCP tools. Adapters report MCP calls as `other`,
 * so identical repeated calls would otherwise reset the streak. Names arrive
 * bare or server-prefixed (`mcp__orchestra__get_work`, `orchestra_get_work`).
 */
const ORCHESTRA_READ_TOOLS = /(?:^|[._/-]|__)(?:get_work|list_work|get_project_context|read_project_context|get_current_task_context|get_related_work|read_trace|investigate_failure|report_read|design_guide|engineering_guide|corpus_search|corpus_fetch|corpus_verify_repository_reference|collaboration_inbox)$/iu;

/** Some ACP adapters classify built-in read tools as `other`; use their exact tool identity. */
function categoryOf(event) {
  if (READ_CATEGORIES.has(event.kind)) return event.kind;
  const identity = event.toolName ?? event.rawInput?.tool ?? event.title;
  if (typeof identity !== "string") return event.kind;
  return /^(?:tool\.)?(?:read|read_file|glob|grep|search|fetch|webfetch|web_fetch)$/iu.test(identity) ||
    ORCHESTRA_READ_TOOLS.test(identity)
    ? "read" : event.kind;
}

/** Empty lifecycle placeholders are not enough evidence that two reads used the same arguments. */
function hasArguments(value) {
  return value !== null && value !== undefined &&
    (typeof value !== "object" || Object.keys(value).length > 0);
}
