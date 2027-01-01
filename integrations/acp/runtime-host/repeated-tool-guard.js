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
  #fileResults = new Map();
  #imagePaths = new Set();
  #detail = { observedFileReads: 0, repeatedFileReads: 0, observedStatusPolls: 0, repeatedStatusPolls: 0,
    observedImageViews: 0, repeatedImagePaths: 0 };

  /** Aggregate confirmed identical request/result pairs within this turn.
   * The bounded history stays local and never changes cancellation decisions. */
  get readCounts() {
    return { observedReads: this.#observedReads, repeatedReads: this.#repeatedReads, ...this.#detail };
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
      const sample = observation(event, prior);
      this.#pending.set(event.toolCallId, { ...sample, file: fileObservation(event, prior?.file, sample) });
      return false;
    }
    if (this.#completed.has(event.toolCallId)) return false;
    if (this.#completed.size >= MAX_PENDING) this.#completed.delete(this.#completed.values().next().value);
    this.#completed.add(event.toolCallId);
    const pending = this.#pending.get(event.toolCallId);
    this.#pending.delete(event.toolCallId);
    const sample = observation(event, pending);
    const { category, tool, input, result, uncertain, poll } = sample;
    const identity = JSON.stringify([category, tool, input, result]);
    if (READ_CATEGORIES.has(category) && event.status === "completed" && input && result && !uncertain) {
      this.#observedReads++;
      const repeated = this.#recentReads.delete(identity);
      if (repeated) this.#repeatedReads++;
      if (poll) {
        this.#detail.observedStatusPolls++;
        if (repeated) this.#detail.repeatedStatusPolls++;
      }
      if (this.#recentReads.size >= MAX_PENDING) this.#recentReads.delete(this.#recentReads.values().next().value);
      this.#recentReads.add(identity);
    }
    // These measurements never enter the loop guard. A repeated image path may
    // contain a new render. A shell file read is still an execution for guard purposes.
    const file = fileObservation(event, pending?.file, sample);
    if (file?.image && event.status === "completed") {
      this.#detail.observedImageViews++;
      if (this.#imagePaths.delete(file.image)) this.#detail.repeatedImagePaths++;
      if (this.#imagePaths.size >= MAX_PENDING) this.#imagePaths.delete(this.#imagePaths.values().next().value);
      this.#imagePaths.add(file.image);
    } else if (file?.request) {
      const previous = this.#fileResults.get(file.request);
      this.#fileResults.delete(file.request);
      if (event.status === "completed" && file.output) {
        this.#detail.observedFileReads++;
        if (previous === file.output) this.#detail.repeatedFileReads++;
        if (this.#fileResults.size >= MAX_PENDING) this.#fileResults.delete(this.#fileResults.keys().next().value);
        this.#fileResults.set(file.request, file.output);
      }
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

/** Recognize one literal file operand, never infer a read from an arbitrary command
 * containing a filename. This deliberately misses complex pipelines and shell scripts. */
function literalFileCommand(value) {
  if (Array.isArray(value) && value.length <= 12 && value.every(item => typeof item === "string" && item.length <= 4096))
    value = value.join(" ");
  if (typeof value !== "string" || value.length > 4096 || /[\r\n;$&<>\x60(){}*?]/u.test(value)) return false;
  const command = value.trim();
  let body = command.replace(/^(?:[a-z]:[\\/\w.-]*[\\/])?(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:noprofile|noninteractive|nologo))*\s+-(?:command|c)\s+|^(?:\/bin\/)?(?:sh|bash|zsh)\s+-(?:lc|c)\s+/iu, "");
  if (body !== command && /^(['"]).*\1$/u.test(body)) body = body.slice(1, -1);
  const parts = body.split("|");
  if (parts.length > 2 || (parts.length === 2 && !/^\s*Select-Object(?:\s+-(?:Skip|First|Last)\s+\d+)+\s*$/iu.test(parts[1]))) return false;
  const read = parts[0].trim();
  const operand = read.replace(/^Get-Content\s+(?:(?:-Raw|-LiteralPath|-Path|-(?:TotalCount|Tail)\s+\d+)\s+)*/iu, "")
    .replace(/^(?:cat\s+(?:--\s+)?|(?:head|tail)\s+(?:-n\s+\d+\s+)?|sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?\s+)/u, "");
  if (operand === read || operand.startsWith("-")) return false;
  const quoted = /^(['"]).+\1$/u.test(operand);
  const path = quoted ? operand.slice(1, -1) : operand;
  return (quoted || !/\s/u.test(path)) && /^(?:[a-z]:[\\/])?[\w./\\ -]+$/iu.test(path);
}

/** ACPX can pass a Codex read as an exact location and title with no arguments.
 * Only a returned text body establishes a comparable file result. Handle the
 * separate path-only image notification without reading a file from disk. */
function fileObservation(event, prior, sample) {
  try {
    if (sample.uncertain || sample.poll || ["search", "fetch"].includes(sample.category)) return;
    const input = event.rawInput;
    const name = event.toolName ?? event.name ?? input?.tool ?? event.title;
    const path = event.locations?.length === 1 ? event.locations[0]?.path : undefined;
    let request = prior?.request;
    if (typeof path === "string" && path && sample.category === "read" && !input && event.title === "Read file '" + path + "'") {
      request = digest(["location", path]);
    } else if (hasArguments(input)) {
      const args = input.arguments ?? input;
      const file = args.file ?? args.path ?? args.file_path ?? args.filePath;
      if (sample.category === "read" && typeof file === "string" && file && input.server === undefined &&
          (name === "view_image" || (path === file && event.title === "View Image " + file)) &&
          event.content?.some(block => block?.content?.type === "resource_link" && block.content.uri === file)) {
        return { image: digest(file) };
      }
      const command = args.command ?? args.cmd;
      if (sample.category === "read" && typeof file === "string" && file && command === undefined &&
          (name === undefined || /^(?:tool\.)?(?:read|read_file)$/iu.test(name))) {
        request = sample.input;
      } else if ((input.server === undefined || input.server === "commands") &&
          (["execute", "shell", "read"].includes(sample.category) || name === "exec_command") && literalFileCommand(command)) {
        request = digest(["command", input]);
      } else return;
    }
    if (!request) return prior;
    const raw = event.rawOutput;
    if ((raw?.exit_code ?? raw?.exitCode ?? 0) !== 0) return { request };
    const text = typeof raw === "string" ? raw : raw?.formatted_output ?? raw?.stdout ?? raw?.output ?? raw?.text;
    const hasText = (typeof text === "string" && text.length > 0) || event.content?.some(block => {
      const part = block?.content ?? block;
      return part?.type === "text" && typeof part.text === "string" && part.text.length > 0;
    });
    // Use the original digest for native reads. Terminal ids on shell startup
    // are per execution and carry no content, so hash just the result frames.
    const previous = prior?.request === request ? prior.output : undefined;
    return { request, output: hasText ? sample.result ?? digest([previous, raw, event.content]) : previous };
  } catch {
    // Missing or uncomparable metadata cannot affect tool execution or loop detection.
    return undefined;
  }
}
