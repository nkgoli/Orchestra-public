/** Stop an identical read/search/fetch cycle across assistant messages, independent of provider tool-call IDs. */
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
      if (hasArguments(event.rawInput) || !this.#pending.has(event.toolCallId)) {
        this.#pending.set(event.toolCallId, {
          identity: fingerprint(event), category: categoryOf(event), inputKnown: hasArguments(event.rawInput),
        });
      }
      return false;
    }
    if (this.#completed.has(event.toolCallId)) return false;
    if (this.#completed.size >= MAX_PENDING) this.#completed.delete(this.#completed.values().next().value);
    this.#completed.add(event.toolCallId);
    const pending = this.#pending.get(event.toolCallId);
    const inputKnown = hasArguments(event.rawInput) || pending?.inputKnown === true;
    const identity = hasArguments(event.rawInput) ? fingerprint(event) : pending?.identity ?? fingerprint(event);
    const category = pending?.category ?? categoryOf(event);
    this.#pending.delete(event.toolCallId);
    if (!READ_CATEGORIES.has(category) || event.status !== "completed" || !inputKnown) {
      this.#lastFingerprint = undefined;
      this.#count = 0;
      return false;
    }
    this.#count = this.#lastFingerprint === identity ? this.#count + 1 : 1;
    this.#lastFingerprint = identity;
    return this.#count === this.#limit;
  }
}

/** Hash arguments in memory so tool input cannot enter operational events. */
function fingerprint(event) {
  return createHash("sha256").update(JSON.stringify([
    categoryOf(event), event.toolName ?? event.rawInput?.tool ?? event.title ?? "", event.rawInput ?? null,
  ])).digest("hex");
}

/**
 * ADR-262: Orchestra's read-only MCP tools. Adapters report MCP calls as `other`,
 * so identical repeated calls would otherwise reset the streak. Names arrive
 * bare or server-prefixed (`mcp__orchestra__get_work`, `orchestra_get_work`).
 */
const ORCHESTRA_READ_TOOLS = /(?:^|[._/-]|__)(?:get_work|list_work|get_project_context|read_project_context|get_current_task_context|get_related_work|read_trace|investigate_failure|report_read|design_guide|corpus_search|corpus_fetch|corpus_verify_repository_reference|collaboration_inbox)$/iu;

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
