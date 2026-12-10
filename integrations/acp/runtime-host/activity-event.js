/** Tool activity crosses the status pipe; provider file bodies stay in the runtime. */
import { nativeShellTimeout } from "./shell-command-deadline.js";

/**
 * `catalog` returns the names of the MCP servers Orchestra gave this session. ADR-346: an MCP call to any other
 * server is the agent's own, from its own configuration, connectors or plugins. ADR-410: `ownServers` names the servers
 * OpenCode's own configuration added; OpenCode calls their tools `<server>_<tool>`, reported as `mcp__<server>__<tool>`.
 */
export function projectRuntimeActivityEvent(event, titles = new Map(), openCode = false, shellTimeouts = new Map(), catalog = undefined, ownServers = [], permissionReason) {
  if (event?.type !== "tool_call") return event;
  // Preserve protocol identity before dropping inputs. Never infer a name from arguments.
  const identity = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u;
  const server = event.rawInput?.server;
  const tool = event.rawInput?.tool;
  let title = event.title;
  const catalogNames = openCode && ownServers.length > 0 && catalog !== undefined ? catalog() : [];
  const ownTool = openCode && ownServers.length > 0
    ? openCodeOwnToolTitle(event.toolName, ownServers, catalogNames) ?? openCodeOwnToolTitle(event.title, ownServers, catalogNames) : undefined;
  if (typeof server === "string" && identity.test(server) &&
      typeof tool === "string" && identity.test(tool)) {
    title = `mcp__${server}__${tool}`;
  } else if (ownTool !== undefined) {
    title = ownTool;
  } else if (typeof event.toolName === "string" && identity.test(event.toolName)) {
    title = /^(?:mcp[_.]|orchestra_)/u.test(event.toolName) ? event.toolName : `tool.${event.toolName}`;
  }
  // A call's later updates may drop its title, so its failure is read against the title it started with.
  const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
  if (id !== undefined && typeof title === "string" && title !== "tool call" && !titles.has(id)) titles.set(id, title);
  const observedTimeout = nativeShellTimeout(event, openCode);
  if (id !== undefined && observedTimeout !== undefined && !shellTimeouts.has(id)) shellTimeouts.set(id, observedTimeout);
  const executionTimeoutMs = id === undefined ? observedTimeout : shellTimeouts.get(id);
  const mcpServer = typeof title === "string" ? mcpServerOf(title) : undefined;
  const toolSource = mcpServer === undefined || catalog === undefined ? undefined : catalog().has(mcpServer) ? "orchestra" : "agent";
  const failed = event.status === "failed" || event.status === "error";
  const failure = failed ? permissionReason ?? toolFailureReason(event, id === undefined ? title : titles.get(id) ?? title) : undefined;
  if (id !== undefined && (failed || event.status === "completed")) { titles.delete(id); shellTimeouts.delete(id); }
  return {
    type: event.type,
    toolCallId: event.toolCallId,
    status: event.status,
    kind: event.kind,
    title: typeof title === "string" ? title.slice(0, 4096) : undefined,
    ...(toolSource === undefined ? {} : { toolSource }),
    ...(failure === undefined ? {} : { failure }),
    ...(executionTimeoutMs === undefined ? {} : { executionTimeoutMs }),
  };
}

/**
 * ADR-410: an OpenCode tool name `<server>_<tool>` for one of the servers its own configuration added, as
 * `mcp__<server>__<tool>` with the server as OpenCode spells it. The longest matching server wins, and Orchestra's
 * catalog servers take part, so a call to one of them is never reported as the agent's own. Undefined otherwise.
 */
function openCodeOwnToolTitle(title, ownServers, catalogServers) {
  if (typeof title !== "string") return undefined;
  let match, own = false;
  for (const [names, isOwn] of [[catalogServers, false], [ownServers, true]]) {
    for (const name of names) {
      const server = name.replace(/[^a-zA-Z0-9_-]/gu, "_");
      if (title.length > server.length + 1 && title.startsWith(`${server}_`) && server.length > (match?.length ?? 0)) {
        match = server;
        own = isOwn;
      }
    }
  }
  const tool = own ? title.slice(match.length + 1) : undefined;
  return tool !== undefined && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u.test(tool) && match.length <= 128 ? `mcp__${match}__${tool}` : undefined;
}

/** ADR-346: the MCP server a tool identity names, in Claude's mcp__server__tool or Codex's mcp.server.tool form. */
export function mcpServerOf(identity) {
  const match = /^mcp__([A-Za-z0-9_-]{1,128}?)__([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(identity)
    ?? /^mcp\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(identity);
  // Codex's synthetic server-start failure is not a call.
  return match === null || match[2] === "startup" ? undefined : match[1];
}

const SAFE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const ORCHESTRA_TOOL = /^(?:mcp__orchestra__|mcp\.orchestra\.|orchestra_)[A-Za-z0-9_]{1,64}$/u;
// The MCP SDK's refusal of arguments that do not match a tool's schema, before the tool runs.
const REFUSED_ARGUMENTS = /Input validation error: Invalid arguments for tool [A-Za-z0-9_.-]{1,128}: ([^]*)$/u;
const UNAVAILABLE_TOOL = /MCP error -32602: Tool [A-Za-z0-9_.-]{1,128} (not found|disabled)/u;
const FIELD_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u;

/**
 * Why a failed tool call failed, when its result says so in a form Orchestra knows: arguments the
 * MCP SDK refused, with the problem as a code and, for Orchestra's own tools, which argument; a
 * tool that is not available; or an Orchestra tool's own reason code. Only codes, an argument's
 * name and a count leave the runtime, never a value or the result itself (DIAGNOSTICS.md).
 */
export function toolFailureReason(event, title) {
  const orchestra = typeof title === "string" && ORCHESTRA_TOOL.test(title);
  for (const text of resultTexts(event)) {
    const refused = REFUSED_ARGUMENTS.exec(text);
    if (refused !== null) return refusedArguments(refused[1], orchestra);
    const unavailable = UNAVAILABLE_TOOL.exec(text);
    if (unavailable !== null) return { reasonCode: unavailable[1] === "disabled" ? "TOOL_DISABLED" : "TOOL_NOT_FOUND" };
    const code = orchestra ? orchestraReasonCode(text) : undefined;
    if (code !== undefined) return { reasonCode: code };
  }
  return undefined;
}

/** The strings of a result where adapters put a tool's error, its raw output and its content, within a fixed budget. */
export function resultTexts(event) {
  const texts = [];
  let budget = 16_384;
  const visit = (value, depth) => {
    if (budget <= 0 || depth > 5) return;
    if (typeof value === "string") {
      const text = value.slice(0, budget);
      budget -= text.length;
      texts.push(text);
    } else if (Array.isArray(value)) {
      for (const item of value.slice(0, 16)) visit(item, depth + 1);
    } else if (value !== null && typeof value === "object") {
      for (const item of Object.values(value).slice(0, 16)) visit(item, depth + 1);
    }
  };
  visit(event.rawOutput, 0);
  visit(event.content, 0);
  return texts;
}

/** The first refused argument's problem as a code, where it is for Orchestra's tools, and how many problems there are. */
function refusedArguments(detail, orchestra) {
  const lines = detail.split("\n").map((line) => line.trim()).filter((line) => line !== "").slice(0, 999);
  const first = lines[0] ?? "";
  const at = / at ([A-Za-z0-9_.[\]]{1,256})$/u.exec(first);
  const field = orchestra && at !== null ? fieldName(at[1]) : undefined;
  return { reasonCode: argumentProblem(at === null ? first : first.slice(0, at.index)), ...(field === undefined ? {} : { field }),
    issues: Math.max(1, lines.length) };
}

/** A schema path as its argument's name, such as diagram.nodes.id for diagram.nodes[3].id; undefined for anything else. */
function fieldName(path) {
  const segments = path.replace(/\[\d{1,9}\]/gu, "").split(".");
  return segments.length <= 6 && segments.every((segment) => FIELD_SEGMENT.test(segment)) ? segments.join(".") : undefined;
}

/** The problem in a Zod issue's message, as a closed code. */
function argumentProblem(message) {
  if (/^Invalid input: expected [a-z]+, received undefined$/u.test(message)) return "TOOL_ARGUMENT_MISSING";
  if (/^Invalid input: expected [a-z]+, received [a-z]+$/u.test(message)) return "TOOL_ARGUMENT_WRONG_TYPE";
  if (/^(?:Invalid option:|Invalid input: expected )/u.test(message)) return "TOOL_ARGUMENT_NOT_ALLOWED";
  if (message.startsWith("Too big:")) return "TOOL_ARGUMENT_TOO_BIG";
  if (message.startsWith("Too small:")) return "TOOL_ARGUMENT_TOO_SMALL";
  if (message.startsWith("Unrecognized key")) return "TOOL_ARGUMENT_UNKNOWN_FIELD";
  if (/^Invalid (?:string|number):/u.test(message) || (/^Invalid [A-Za-z0-9 ]{2,40}$/u.test(message) && message !== "Invalid input")) {
    return "TOOL_ARGUMENT_BAD_FORMAT";
  }
  return "TOOL_ARGUMENTS_INVALID";
}

/** An Orchestra tool's own reason: a leading code, or the code in its JSON result; an unknown outcome says so. */
function orchestraReasonCode(text) {
  const trimmed = text.trim();
  const leading = /^([A-Z][A-Z0-9_]{2,63}):\s/u.exec(trimmed);
  if (leading !== null) return leading[1];
  if (!trimmed.startsWith("{")) return undefined;
  let result;
  try { result = JSON.parse(trimmed); } catch { return undefined; }
  if (result === null || typeof result !== "object") return undefined;
  for (const key of ["code", "reasonCode"]) {
    const value = result[key];
    if (typeof value !== "string") continue;
    if (SAFE_CODE.test(value)) return value;
    // A transport error's name, such as TimeoutError, becomes TIMEOUT_ERROR.
    if (/^[A-Z][A-Za-z]{2,40}Error$/u.test(value)) return value.replace(/([a-z])([A-Z])/gu, "$1_$2").toUpperCase();
  }
  return result.status === "unknown" ? "TOOL_OUTCOME_UNKNOWN" : undefined;
}
