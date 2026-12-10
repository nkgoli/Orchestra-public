/** Recognize the pinned adapter startup record narrowly enough to distinguish it from user work when evaluating empty-session recovery. */
const MAX_STARTUP_SERVER_NAMES = 8;

/**
 * FR-RUNTIME-006/NFR-REL-003: recognize only the pinned Codex ACP startup
 * notification serialized by ACPX, never ordinary tool or conversation history.
 * The caller supplies the current host's actual registered MCP descriptor names.
 * This predicate does not authorize replacement without the other readiness fences.
 */
export function hasOnlySyntheticMcpStartupHistory(
  messages,
  trustedServerNames,
) {
  if (
    !Array.isArray(messages) ||
    messages.length !== 1 ||
    !validTrustedServerNames(trustedServerNames)
  )
    return false;
  const message = messages[0];
  if (!hasOnlyKeys(message, ["Agent"])) return false;
  const agent = message.Agent;
  if (
    !hasOnlyKeys(agent, ["content", "tool_results"]) ||
    !Array.isArray(agent.content) ||
    agent.content.length !== 1 ||
    !hasOnlyKeys(agent.content[0], ["ToolUse"])
  )
    return false;
  const tool = agent.content[0].ToolUse;
  if (
    !hasOnlyKeys(tool, [
      "id",
      "name",
      "raw_input",
      "input",
      "is_input_complete",
      "thought_signature",
    ]) ||
    !hasOnlyKeys(tool.input, []) ||
    tool.raw_input !== "{}" ||
    tool.is_input_complete !== true ||
    tool.thought_signature !== null ||
    !trustedServerNames.some(
      (server) =>
        tool.id === `mcp_startup.${encodeURIComponent(server)}` &&
        tool.name === `mcp__${server}__startup`,
    )
  )
    return false;
  if (!hasOnlyKeys(agent.tool_results, [tool.id])) return false;
  const result = agent.tool_results[tool.id];
  // The pinned adapter supplies nested content, not rawOutput. ACPX retains only
  // this empty default result; no provider error text is inspected or admitted.
  return (
    hasOnlyKeys(result, ["tool_use_id", "tool_name", "is_error", "content"]) &&
    result.tool_use_id === tool.id &&
    result.tool_name === tool.name &&
    result.is_error === true &&
    hasOnlyKeys(result.content, ["Text"]) &&
    result.content.Text === ""
  );
}

/** Accept a small, nonempty, duplicate-free list of actual registered server names. */
function validTrustedServerNames(names) {
  return (
    Array.isArray(names) &&
    names.length > 0 &&
    names.length <= MAX_STARTUP_SERVER_NAMES &&
    new Set(names).size === names.length &&
    names.every(
      (name) => typeof name === "string" && /^[\x21-\x7e]{1,128}$/u.test(name),
    )
  );
}

/** Require the exact serialized record shape so extra history or payload fields disqualify recovery. */
function hasOnlyKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
