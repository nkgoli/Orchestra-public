/** Count identical reads only while the observed result stays the same. */
import { createHash } from "node:crypto";

const READ_CATEGORIES = new Set(["read", "search", "fetch"]);
const MAX_PENDING = 256;
export const MAX_REPEATED_READS = 6;

export class RepeatedToolGuard {
  #limit;
  #pending = new Map();
  #completed = new Set();
  #permissionWaits = new Set();
  #recentPolls = [];
  #stopped = false;
  #lastFingerprint;
  #count = 0;
  #recentReads = new Set();
  #observedReads = 0;
  #repeatedReads = 0;

  /** Aggregate confirmed identical request/result pairs within this turn.
   * The bounded history stays local and never changes cancellation decisions. */
  get readCounts() {
    return { observedReads: this.#observedReads, repeatedReads: this.#repeatedReads };
  }

  /** ADR-327: the person sets how many identical reads come before the warning (six by default). */
  constructor(limit = MAX_REPEATED_READS) {
    this.#limit = Number.isSafeInteger(limit) && limit >= 2 ? limit : MAX_REPEATED_READS;
  }

  /** The identical reads that end the loop. */
  get limit() {
    return this.#limit;
  }

  /** A private approval wait suspends loop detection, including for unrelated polling. */
  permission(id, waiting) {
    if (waiting) this.#permissionWaits.add(id);
    else this.#permissionWaits.delete(id);
    this.#reset();
  }

  #reset() {
    this.#lastFingerprint = undefined;
    this.#count = 0;
    this.#recentPolls.length = 0;
  }

  /** Observe one ACP lifecycle event; return true only at the first repeated-call limit. */
  observe(event) {
    if (this.#stopped || event?.type !== "tool_call" || typeof event.toolCallId !== "string") return false;
    const terminal = ["completed", "failed", "error", "cancelled"].includes(event.status);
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
    const { category, tool, input, result, uncertain, poll } = observation(event, pending);
    const identity = JSON.stringify([category, tool, input, result]);
    if (READ_CATEGORIES.has(category) && event.status === "completed" && input && result && !uncertain) {
      this.#observedReads++;
      if (this.#recentReads.delete(identity)) this.#repeatedReads++;
      if (this.#recentReads.size >= MAX_PENDING) this.#recentReads.delete(this.#recentReads.values().next().value);
      this.#recentReads.add(identity);
    }
    // Never cancel a running tool because the model is polling alongside it.
    if (this.#pending.size || this.#permissionWaits.size) {
      this.#reset();
      return false;
    }
    if (!READ_CATEGORIES.has(category) || event.status !== "completed" || !input || uncertain) {
      this.#reset();
      return false;
    }
    // A provider that never reports output retains the existing input-only
    // bound. A transition to or from visible output always breaks the streak.
    this.#count = this.#lastFingerprint === identity ? this.#count + 1 : 1;
    this.#lastFingerprint = identity;
    if (this.#count === this.#limit) {
      this.#stopped = true;
      return true;
    }
    if (!poll || !result) {
      this.#recentPolls.length = 0;
      return false;
    }

    // A Manager can alternate between two or three status reads indefinitely.
    // Require the configured number of complete rounds with identical *results*
    // per distinct request. Changing state, including A→B→A on one read, is progress.
    const history = this.#recentPolls;
    history.push({ request: tool + input, identity });
    if (history.length > 3 * this.#limit) history.shift();
    for (const width of [2, 3]) {
      const start = history.length - width * this.#limit;
      if (start < 0) continue;
      const round = history.slice(-width);
      if (new Set(round.map(entry => entry.request)).size !== width) continue;
      if (history.slice(start, -width).every((entry, i) => entry.identity === round[i % width].identity)) {
        this.#stopped = true;
        return true;
      }
    }
    return false;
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
  const name = tool ?? event.title;
  const hasOutput = event.rawOutput != null || event.content?.length > 0;
  if (prior?.uncertain) return prior;
  try {
    return {
      category,
      tool: tool !== undefined ? digest(tool) : prior?.tool ?? digest(event.title ?? ""),
      poll: (typeof name === "string" && STATUS_POLLS.test(name)) || prior?.poll,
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

const STATUS_POLLS = /(?:^|[._/-])(?:get_work|list_work|get_project_context|read_project_context|get_current_task_context|get_related_work|collaboration_inbox)$/iu;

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
