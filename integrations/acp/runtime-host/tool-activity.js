/** Split open-tool time at turn end. Only the timing observer uses these hints.
 * Never authorize, cancel, or retry a tool based on an inferred background job. */
const groups = new Set(["browser", "blender", "build", "verification", "shell", "files", "orchestra", "mcp", "other"]);
const text = value => typeof value === "string" ? value.slice(0, 512) : "";

/** Classify inside the host. Only a fixed label and a background flag can leave this function. */
export function toolTimingHint(event) {
  const input = event?.rawInput;
  const args = input?.connectionId !== undefined ? input : input?.arguments ?? input;
  const name = text(input?.tool ?? event?.toolName ?? event?.title ?? event?.name ?? event?._meta?.claudeCode?.toolName);
  const bridge = /(?:^|[_.])mcp_call$/iu.test(name);
  const server = text(bridge ? args?.connectionId : input?.server);
  const tool = bridge ? text(args?.name) : name;
  const command = args?.cmd ?? args?.command;
  const shell = text(Array.isArray(command) ? command.slice(0, 8).map(text).join(" ") : command) || name;
  const background = args?.run_in_background === true || args?.background === true;
  if (/^(?:bundled:|mcp_bundled_)(?:playwright|chrome[-_]devtools)$/u.test(server) ||
      /^(?:browser_|(?:mcp[_.]+)?mcp_bundled_(?:playwright|chrome_devtools)[_.]|design_screenshot$)/iu.test(tool))
    return { group: "browser" };
  if (/^(?:bundled:3d-creation|mcp_bundled_3d_creation)$/u.test(server) ||
      /^(?:scene_|blender_|(?:mcp[_.]+)?mcp_bundled_3d_creation[_.])/iu.test(tool)) return { group: "blender" };
  if (bridge) return { group: "mcp" };
  if (server === "orchestra" || /^(?:mcp[_.]+orchestra[_.]|orchestra_)/u.test(tool)) return { group: "orchestra" };
  if (server && server !== "commands") return { group: "mcp" };
  if (["execute", "shell"].includes(event?.kind) || server === "commands" ||
      /^(?:tool\.)?(?:mcp__commands__[a-z_]+|bash|terminal|shell|exec_command|command execution|python|node|powershell|npm|pwsh)\b/iu.test(name)) {
    if (/\b(?:pytest|vitest|jest|clippy|test|check|verify|lint|typecheck)(?=[^\w.-]|$)|\bnode --test\b/iu.test(shell))
      return { group: "verification", background };
    if (/\b(?:build|compile|tsc|msbuild|cmake|make)(?=[^\w.-]|$)/iu.test(shell)) return { group: "build", background };
    return { group: "shell", background };
  }
  if (["read", "edit", "delete", "move", "search"].includes(event?.kind)) return { group: "files" };
  return { group: /^(?:mcp[_.])/u.test(name) ? "mcp" : "other" };
}

const specificity = name => name === "other" ? 0 : ["shell", "mcp", "orchestra"].includes(name) ? 1 : 2;
// Keep the legacy clocks and omit detail on overflow.
const MAX_CHANGES = 16_384;
const MIN_CONCURRENT_COMMAND_MS = 15_000;

/** Track the union of foreground, background and unknown intervals. A long
 * command is inferred to run in the background only when two other tools
 * have started and completed in sequence during it, not just a parallel fan-out. */
export class ToolActivity {
  #open = new Map();
  #hints = new Map();
  #events = [];
  #latestStart = -1;
  #pairStart = -1;
  #peak = 0;
  #overflow = false;

  /** The private frame typically arrives just before its public start. */
  hint(id, hint) {
    if (!groups.has(hint?.group) || this.#overflow) return;
    const call = this.#open.get(id);
    if (call) {
      // A progress event can carry a generic title after a detailed start.
      if (specificity(hint.group) > specificity(call.name)) call.name = hint.group;
      if (hint.background === true) call.explicit = true;
    } else if (this.#hints.size < 1024) {
      const prior = this.#hints.get(id);
      const group = prior && specificity(prior.group) >= specificity(hint.group) ? prior.group : hint.group;
      this.#hints.set(id, { group, background: prior?.background === true || hint.background === true });
    }
  }

  /** Only admitted transitions reach this observer. The turn clock owns de-duplication. */
  observe(event, at, permission, start) {
    if (this.#overflow || this.#events.length >= MAX_CHANGES) {
      this.#overflow = true;
      return;
    }
    const id = event.toolCallId;
    if (permission) {
      this.#events.push({ at, permission: start ? 1 : -1 });
      return;
    }
    if (start) {
      const hint = this.#hints.get(id) ?? toolTimingHint(event);
      this.#hints.delete(id);
      const call = { name: hint.group, start: at, explicit: !!hint.background, prior: this.#latestStart };
      this.#open.set(id, call);
      this.#peak = Math.max(this.#peak, this.#open.size);
      this.#events.push({ at, call, change: 1 });
    } else {
      const call = this.#open.get(id);
      if (!call) return;
      this.#open.delete(id);
      call.end = at;
      call.failed = event.status !== "completed";
      call.pair = this.#pairStart;
      this.#latestStart = Math.max(this.#latestStart, call.start);
      this.#pairStart = Math.max(this.#pairStart, call.prior);
      this.#events.push({ at, call, change: -1 });
    }
  }

  /** Return only numeric counters and closed labels. Permissions take
   * precedence. An open-at-end call is never treated as completed. */
  finish(end, toolOpenMs, trackedCalls) {
    if (this.#overflow) return undefined;
    const summary = { toolOpenMs, foregroundMs: 0, backgroundMs: 0, unresolvedMs: 0, parallelMs: 0,
      unfinished: 0, oldestOpenMs: 0, peakTools: this.#peak, backgroundCalls: 0, trackedCalls };
    const byGroup = new Map();
    let last = 0, permissions = 0, foreground = 0, unresolved = 0, active = 0;
    const charge = at => {
      const ms = at - last;
      last = at;
      if (permissions || !active) return;
      if (active > 1) summary.parallelMs += ms;
      if (foreground) summary.foregroundMs += ms;
      else if (unresolved) summary.unresolvedMs += ms;
      else summary.backgroundMs += ms;
    };
    for (const { at, permission, call, change } of this.#events) {
      charge(at);
      if (permission) { permissions += permission; continue; }
      if (change > 0) {
        const { name } = call;
        const group = byGroup.get(name) ?? { name, calls: 0, activeMs: 0, longestMs: 0, failed: 0, unfinished: 0, backgroundCalls: 0 };
        byGroup.set(name, group);
        const ms = (call.end ?? end) - call.start;
        call.background = call.explicit || (name === "shell" && ms >= MIN_CONCURRENT_COMMAND_MS &&
          (call.pair ?? this.#pairStart) > call.start);
        group.calls++;
        group.activeMs += ms;
        group.longestMs = Math.max(group.longestMs, ms);
        if (call.failed) group.failed++;
        if (call.background) { group.backgroundCalls++; summary.backgroundCalls++; }
        if (call.end === undefined) {
          group.unfinished++;
          summary.unfinished++;
          summary.oldestOpenMs = Math.max(summary.oldestOpenMs, ms);
        }
      }
      active += change;
      if (!call.background) {
        if (call.end === undefined) unresolved += change;
        else foreground += change;
      }
    }
    charge(end);
    if (summary.foregroundMs + summary.backgroundMs + summary.unresolvedMs !== toolOpenMs) return undefined;
    return { ...summary, groups: [...byGroup.values()] };
  }
}
