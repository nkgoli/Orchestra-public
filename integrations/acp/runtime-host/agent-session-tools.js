/**
 * ADR-391/393: the Agent's read commands and the tools its human session may call. The MCP server advertises from these
 * lists and the runtime host admits from them, so a tool the human session sees is a tool it can run.
 */

/** Orchestra commands that only read project facts. The service keeps the same list (MANAGER_MCP_READ_COMMANDS), and a check holds them equal. */
export const AGENT_READ_COMMANDS = Object.freeze([
  "get_project_context", "list_work", "read_project_context", "get_work", "plan_read", "get_playbook",
  "diagram_list", "diagram_read", "design_list", "design_read",
  // ADR-484: the design theme catalog; ADR-485: the design templates.
  "design_themes", "design_templates", "review_assets",
]);

/** The human session reads project facts and forwards the human's intent; every other tool belongs to project coordination. */
export const HUMAN_SESSION_TOOL_NAMES = Object.freeze([
  ...AGENT_READ_COMMANDS,
  "read_trace", "investigate_failure", "engineering_guide", "design_guide", "design_screenshot", "design_target", "artifact_list", "artifact_read",
  "corpus_search", "corpus_fetch", "corpus_verify_repository_reference", "memory_search", "memory_fetch", "report_read",
  "forward_to_project",
  "mcp_connections", "mcp_tools",
]);
