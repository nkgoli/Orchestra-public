/** Extract explicitly published progress and correlate exact MCP tools eligible for headless approval. Tool identity grants no authority beyond the server-side command checks. */
import { HUMAN_SESSION_TOOL_NAMES } from "./agent-session-tools.js";
import { filePermissionPaths, hasAdditionalPermissions, nativeCommandTool } from "./native-tool-permissions.js";

const SERVER_NAME = "orchestra";
const PLAYWRIGHT_SERVER_NAME = "mcp_bundled_playwright";
// ADR-475: the bundled Chrome DevTools' tools, by exact name, as chrome-devtools-mcp 1.14.0 offers them with Orchestra's flags
// (input automation and heap snapshots off: Playwright drives pages).
const CHROME_DEVTOOLS_SERVER_NAME = "mcp_bundled_chrome_devtools";
const CHROME_DEVTOOLS_TOOL_NAMES = new Set([
  "close_page", "emulate", "evaluate_script", "get_console_message", "get_css_styles", "get_network_request", "lighthouse_audit",
  "list_console_messages", "list_network_requests", "list_pages", "navigate_page", "new_page", "performance_analyze_insight",
  "performance_start_trace", "performance_stop_trace", "resize_page", "screencast_start", "screencast_stop", "select_page",
  "set_logpoints", "take_screenshot", "take_snapshot", "wait_for",
]);
const CREATION_SERVERS = new Set(["mcp_bundled_3d_creation", "mcp_bundled_video_creation", "mcp_bundled_art_creation", "mcp_bundled_audio_creation", "mcp_bundled_studio_creation"]);
/** Only these exact tools may use the managed MCP path instead of native file or command approval. */
const MANAGED_SERVERS = new Map([
  // Renderers may fetch pinned engines. The service rechecks opt-in, Task ownership and the Output
  // binding on dispatch. A paid asset request must never inherit a local render's admission.
  ["mcp_bundled_3d_creation", (tool) => tool === "scene_preview" || tool === "scene_export"],
  ["mcp_bundled_video_creation", (tool) => tool === "video_preview" || tool === "video_export"],
  ["mcp_bundled_art_creation", (tool) => tool === "art_preview" || tool === "art_export"],
  ["mcp_bundled_audio_creation", (tool) => tool === "audio_preview" || tool === "audio_export"],
  ["mcp_bundled_studio_creation", (tool) => /^(?:lesson|document|presentation|dashboard|workflow|cad)_create$/u.test(tool)],
  [PLAYWRIGHT_SERVER_NAME, (tool) => /^browser_[A-Za-z0-9_]+$/u.test(tool)],
  [CHROME_DEVTOOLS_SERVER_NAME, (tool) => CHROME_DEVTOOLS_TOOL_NAMES.has(tool)],
]);
const COMMANDS_SERVER_NAME = "commands";
const COMMANDS_TOOL_NAMES = new Set(["exec_command", "poll_command", "command_log", "kill_command"]);
const PUBLIC_TOOL_NAME = "publish_progress";
// These private reads are available only on the assigned subagent's Task bridge.
const TASK_READ_TOOLS = new Set(["get_current_task_context", "get_related_work"]);
const NON_PUBLIC_TOOL_NAMES = new Set([
  "mcp_connections", "mcp_tools", "mcp_call",
  "get_project_context", "git_inspect", "task_helpers",
  "list_work",
  "read_project_context",
  "get_work",
  "forward_to_project",
  "read_trace",
  "investigate_failure",
  "delegate_work",
  "respond_to_agent",
  "retry_work",
  "repair_work",
  "accept_work",
  "request_changes",
  "stop_work",
  // ADR-373: the break glass that restarts a stuck Task as a fresh copy.
  "restart_work",
  "plan_read",
  "get_playbook",
  "plan_edit",
  "plan_propose",
  "submit_stage",
  "diagram_list",
  "diagram_read",
  "diagram_write",
  "diagram_remove",
  "design_list",
  "design_read",
  "design_guide",
  "engineering_guide",
  "design_write",
  // ADR-389: one screen written against the revision read, by the Agent or a subagent.
  "design_screen_write",
  // ADR-487: exact edits to a screen and the stylesheet, and (ADR-488) pictures for its slots, by the Agent or a subagent.
  "design_screen_edit",
  "design_remove",
  // ADR-484: the theme catalog, and the theme and suggestions the Agent writes on a design.
  "design_themes",
  "design_theme_write",
  // ADR-485: the design templates, and a new design the Agent starts from one.
  "design_templates",
  "review_assets",
  "design_from_template",
  // ADR-366: read-only views of a design for every role, the Agent included.
  "design_screenshot",
  "design_target",
  "ask_human",
  "artifact_list",
  "artifact_read",
  "checkpoint_working_set",
  "corpus_search",
  "corpus_fetch",
  "corpus_verify_repository_reference",
  "memory_search",
  "memory_fetch",
  "memory_write",
  "report_read",
  "refresh_git_upstream",
  "deliberation_contribute",
  "deliberation_read",
  "notify_completion",
  "notify_blocked",
  "notify_question",
]);
/** The conversational session reads project facts and forwards the human's intent (one list with the MCP server, ADR-393). */
const HUMAN_TOOL_NAMES = new Set(HUMAN_SESSION_TOOL_NAMES);
const MAX_PENDING_PUBLIC_TOOL_CALLS = 256;
const CORRELATION_ATTEMPTS = 20;
const CORRELATION_DELAY_MS = 5;

/** Route exact admitted MCP approvals before applying native file/shell access checks.
 * Codex labels MCP approval as execute; authority remains in the MCP server.
 */
export function createAcpPermissionHandler({ publicCommentary, checkWorkspace, workspaceAccess, permissionDiagnostics, toolPermissions, taskHelper = false }) {
  return async (request, context = {}) => {
    const refuse = (code, outcome = "reject_once", permission) => {
      permissionDiagnostics?.refuse(request, code, permission);
      return { outcome };
    };
    if (context.signal?.aborted) return refuse("ACP_PERMISSION_REQUEST_CANCELLED", "cancel");
    const call = request.raw?.toolCall;
    const shellTool = nativeCommandTool(call);
    const verifyWorkspace = async () => {
      const kind = shellTool === undefined ? request.inferredKind : "execute";
      if (["execute", "read", "edit", "delete", "move", "search"].includes(kind)) {
        const tool = kind === "execute" ? "bash" : ["read", "search"].includes(kind) ? "read" : "edit";
        await checkWorkspace(tool, call?.rawInput ?? {});
        for (const path of filePermissionPaths(call)) {
          await checkWorkspace(tool, { path });
        }
      }
    };
    let permission;
    try {
      const muse = publicCommentary?.musePermission?.(request);
      if (muse !== undefined) {
        const admission = await muse;
        if (taskHelper || shellTool !== undefined || hasAdditionalPermissions(call)) {
          return refuse("ACP_PERMISSION_MUSE_SCOPE", "cancel");
        }
        if (admission !== true) return refuse(admission, "cancel");
        if (context.signal?.aborted) return refuse("ACP_PERMISSION_REQUEST_CANCELLED", "cancel");
        return { outcome: "allow_once" };
      }
      // A helper may ask about files in its private copy. No shell, network, MCP or additional permission grant.
      if (taskHelper && (shellTool !== undefined || hasAdditionalPermissions(call) || call?.rawInput?.server !== undefined ||
          !["read", "search", "edit", "move", "delete"].includes(request.inferredKind) ||
          filePermissionPaths(call).length === 0 || (workspaceAccess === "readWrite" && !toolPermissions))) {
        return refuse("ACP_PERMISSION_ROLE_POLICY");
      }
      const mcpDecision = !taskHelper && shellTool === undefined && !hasAdditionalPermissions(call)
        ? await publicCommentary.decidePermission(request, context) : undefined;
      if (context.signal?.aborted) return refuse("ACP_PERMISSION_REQUEST_CANCELLED", "cancel");
      if (mcpDecision?.outcome === "reject_once") return refuse("ACP_PERMISSION_ROLE_POLICY");
      if (mcpDecision !== undefined) return mcpDecision;
      if (toolPermissions !== undefined && hasAdditionalPermissions(call)) return refuse("ACP_PERMISSION_PREVIEW_UNAVAILABLE");
      await verifyWorkspace();
      permission = await toolPermissions?.request(request, context);
      if (permission?.decision === "allow") await verifyWorkspace();
    } catch (error) {
      if (context.signal?.aborted) return refuse("ACP_PERMISSION_REQUEST_CANCELLED", "cancel", permission);
      const code = error?.code;
      if (["EACCES", "EPERM"].includes(code)) return refuse("ACP_PERMISSION_FILESYSTEM_DENIED", "reject_once", permission);
      return refuse(["ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE", "ACP_RUNTIME_WORKSPACE_READ_ONLY"].includes(code)
        ? code : "ACP_PERMISSION_WORKSPACE_CHECK_FAILED", "reject_once", permission);
    }
    if (context.signal?.aborted) return refuse("ACP_PERMISSION_REQUEST_CANCELLED", "cancel", permission);
    if (permission !== undefined) {
      if (permission.decision !== "allow") {
        // ACPX otherwise falls back from reject_once to reject_always.
        const rejectOnce = permission.decision === "deny" && request.raw?.options?.some(option => option.kind === "reject_once");
        return refuse(permission.reasonCode, rejectOnce ? "reject_once" : "cancel", permission);
      }
      if (permission.canApply?.() !== true) return refuse("ACP_PERMISSION_REQUEST_CANCELLED", "cancel", permission);
      permissionDiagnostics?.allowed(permission);
      return { outcome: "allow_once" };
    }
    // Read-only hosts have no interactive approval channel for other native tools.
    // Keep approve-reads for admitted reads and the existing write-host policy.
    if (workspaceAccess === "readOnly" &&
        (!["read", "search"].includes(request.inferredKind) ||
          !request.raw?.options?.some(option => ["allow_once", "allow_always"].includes(option.kind)))) {
      return refuse("ACP_PERMISSION_HEADLESS_POLICY");
    }
    return undefined;
  };
}

/** Use the Task bridge's implicit role without changing the retained execution identity. */
export function createManagedPublicCommentaryController(environment, mcpServers, authority) {
  const role = environment.ORCHESTRA_AGENT_BRIDGE_ROLE ??
    (environment.ORCHESTRA_AGENT_BRIDGE_URL && environment.ORCHESTRA_AGENT_BRIDGE_TOKEN ? "consultant" : undefined);
  const sessionKind = environment.ORCHESTRA_MANAGER_SESSION_KIND;
  const controller = createPublicCommentaryController({ role, sessionKind, mcpServers });
  if (environment.ORCHESTRA_ACP_AGENT === "muse") {
    controller.musePermission = request => museOrchestraPermission(request, role, sessionKind,
      environment.ORCHESTRA_AGENT_BRIDGE_URL && environment.ORCHESTRA_AGENT_BRIDGE_TOKEN &&
      mcpServers?.some(server => server.name === SERVER_NAME) ? authority : undefined);
  }
  return controller;
}

/** Muse ACP 0.12.1 copies the native approval subject into rawInput (src/main.rs:9650-9694).
 * Only an exact, tool-only Orchestra subject can use this path. Titles never establish identity. */
function museOrchestraPermission(request, role, sessionKind, authority) {
  const raw = request.raw;
  const call = raw?.toolCall;
  const input = call?.rawInput;
  const title = optionalText(call?.title);
  const canonical = input?.toolName;
  const claimsOrchestra = value => typeof value === "string" && /^(?:mcp__orchestra__|mcp\.orchestra\.|orchestra_)/u.test(value);
  if (!claimsOrchestra(canonical) && !claimsOrchestra(title) && input?.server !== SERVER_NAME) return undefined;
  const validId = value => typeof value === "string" && value.length <= 512 && value !== "?" && /^\S+$/u.test(value);
  const name = typeof canonical === "string" ? /^mcp__orchestra__([a-z_]+)$/u.exec(canonical)?.[1] : undefined;
  if (!authority || !["manager", "consultant"].includes(role)) return "ACP_PERMISSION_ROLE_POLICY";
  if (!name || !validId(request.sessionId) || raw.sessionId !== request.sessionId || !validId(call.toolCallId))
    return "ACP_PERMISSION_MUSE_IDENTITY";
  if (!isRecord(input) || input.kind !== "tool" || Object.keys(input).some(key => !["kind", "toolName"].includes(key)))
    return "ACP_PERMISSION_MUSE_SUBJECT";
  if (call.title !== undefined && call.title !== canonical) return "ACP_PERMISSION_MUSE_TITLE";
  if (request.inferredKind !== "other" || call.kind !== "other" || call.status !== "pending" ||
      Object.keys(raw).some(key => !["sessionId", "toolCall", "options"].includes(key)) ||
      Object.keys(call).some(key => !["toolCallId", "kind", "status", "title", "rawInput"].includes(key)))
    return "ACP_PERMISSION_MUSE_CONTEXT";
  if (orchestraToolName(undefined, { server: SERVER_NAME, tool: name }, role) !== name ||
      (sessionKind === "human" && !HUMAN_TOOL_NAMES.has(name))) return "ACP_PERMISSION_ROLE_POLICY";

  // ACPX otherwise falls back to a standing grant if a one-time option is absent.
  const options = raw.options;
  if (!Array.isArray(options) || options.some(option => !isRecord(option) || !validId(option.optionId) ||
      !["allow_once", "allow_always", "reject_once", "reject_always"].includes(option.kind)) ||
      new Set(options.map(option => option.optionId)).size !== options.length ||
      options.filter(option => option.kind === "allow_once").length !== 1 ||
      !options.some(option => option.kind === "allow_once" && option.optionId === "allow_once")) return "ACP_PERMISSION_MUSE_OPTIONS";

  const owner = authority.activeTurn(request.sessionId);
  if (!owner) return "ACP_PERMISSION_MUSE_SESSION";
  return authority.hasTool(name).then(available => available !== true ? "ACP_PERMISSION_MUSE_CATALOG"
    : authority.activeTurn(request.sessionId) === owner || "ACP_PERMISSION_MUSE_SESSION");
}

/**
 * Admit only Orchestra's exact progress, continuity, and terminal tools in
 * headless sessions, plus configured browsers for the project Agent and assigned
 * subagents. Only assigned subagents may request local media preview or export.
 * Every workspace, command, network, and unrelated MCP permission returns no
 * decision and continues through the configured fail-closed ACP mode.
 */
export function createPublicCommentaryController({ role, sessionKind, mcpServers = [] } = {}) {
  const humanSession = role === "manager" && sessionKind === "human";
  const pendingToolCalls = new Map();
  // The descriptor array is populated in place if initial discovery was unavailable.
  const commandsEnabled = () => !humanSession && mcpServers.some(({ name }) => name === COMMANDS_SERVER_NAME);
  const managedEnabled = (server) => (role === "consultant" ||
    (!CREATION_SERVERS.has(server) && role === "manager" && !humanSession)) &&
    MANAGED_SERVERS.has(server) && mcpServers.some(({ name }) => name === server);
  /** Recognize an eligible session only while the managed descriptor is present. */
  const managedCall = (value) => {
    if (!isRecord(value) || value.type !== "tool_call" || !optionalText(value.toolCallId) || !isRecord(value.rawInput)) return undefined;
    // Codex sends the command bridge's exact identity on tool_call, then only its ID on approval.
    // Never infer a command grant from shell text or a completion/update event.
    if (value.rawInput.server === COMMANDS_SERVER_NAME && commandsEnabled() && value.kind === "execute" &&
        value.tag === "tool_call" && ["pending", "in_progress"].includes(value.status) &&
        value.name === undefined && !hasAdditionalPermissions(value) && COMMANDS_TOOL_NAMES.has(value.rawInput.tool) &&
        value.title === `mcp.commands.${value.rawInput.tool}`) {
      return { toolCallId: value.toolCallId, server: COMMANDS_SERVER_NAME, toolName: value.rawInput.tool };
    }
    const identity = managedToolIdentity(optionalText(value.title), value.rawInput);
    return identity === undefined || !managedEnabled(identity.server) ? undefined : { toolCallId: value.toolCallId, ...identity };
  };
  return {
    /** Remember an admitted call within its session; only explicit progress becomes public text. */
    observe(value, sessionId) {
      const scopedSessionId = optionalText(sessionId);
      // A command may finish without ever asking. A late approval must not reuse it.
      if (scopedSessionId && value?.type === "tool_call" && optionalText(value.toolCallId) &&
          (value.tag === "tool_call" || ["completed", "failed", "cancelled"].includes(value.status))) {
        const key = trackedCallKey(scopedSessionId, value.toolCallId);
        if (pendingToolCalls.get(key)?.server === COMMANDS_SERVER_NAME) pendingToolCalls.delete(key);
      }
      const tool = normalizeOrchestraToolEvent(value, role) ?? managedCall(value);
      if (!tool) return undefined;
      if (humanSession && !HUMAN_TOOL_NAMES.has(tool.toolName)) return undefined;
      if (scopedSessionId) {
        remember(
          pendingToolCalls,
          trackedCallKey(scopedSessionId, tool.toolCallId),
          { server: tool.server ?? SERVER_NAME, toolName: tool.toolName },
        );
      }
      return tool.commentary;
    },
    /** Allow an admitted MCP tool once, correlating same-session observations when approval omits arguments. */
    async decidePermission(request, context = {}) {
      if (context.signal?.aborted) return undefined;
      const toolCall = isRecord(request?.raw?.toolCall)
        ? request.raw.toolCall
        : undefined;
      if (!toolCall) return undefined;
      const title = optionalText(toolCall.title);
      const rawInput = isRecord(toolCall.rawInput)
        ? toolCall.rawInput
        : undefined;
      // The authenticated command server already owns execution and scope for
      // writable Tasks, including Muse hosts that cannot start native shells.
      if (commandsEnabled() && commandBridgeToolName(toolCall, rawInput)) {
        if (request.sessionId && toolCall.toolCallId) pendingToolCalls.delete(trackedCallKey(request.sessionId, toolCall.toolCallId));
        return { outcome: "allow_once" };
      }
      const orchestraTool = rawInput && orchestraToolName(title, rawInput, role);
      if (orchestraTool) {
        if (humanSession && !HUMAN_TOOL_NAMES.has(orchestraTool)) return { outcome: "reject_once" };
        return { outcome: "allow_once" };
      }
      if (humanSession && (rawInput?.server !== undefined || title && /^(?:mcp\.|mcp_|orchestra_)/u.test(title))) {
        const name = rawInput === undefined ? orchestraToolName(title, {}) : undefined;
        if (name === undefined || !HUMAN_TOOL_NAMES.has(name)) return { outcome: "reject_once" };
      }
      const managed = rawInput ? managedToolIdentity(title, rawInput) : undefined;
      if (managed !== undefined && managedEnabled(managed.server)) {
        return { outcome: "allow_once" };
      }
      const titleOnlyOrchestra = rawInput === undefined ? orchestraToolName(title, {}, role) : undefined;
      const titleOnlyManaged = rawInput === undefined ? managedToolIdentity(title, {}) : undefined;
      const partialIdentity = titleOnlyOrchestra !== undefined ? { server: SERVER_NAME, toolName: titleOnlyOrchestra }
        : titleOnlyManaged !== undefined && managedEnabled(titleOnlyManaged.server) ? titleOnlyManaged : undefined;
      // Correlation fills in omitted identity only. An explicit conflicting or
      // foreign identity cannot borrow a prior call's one-shot admission.
      if (rawInput?.server !== undefined || rawInput?.tool !== undefined ||
          title && /^(?:mcp\.|mcp_|orchestra_)/u.test(title) && partialIdentity === undefined) return undefined;
      const toolCallId = optionalText(toolCall.toolCallId);
      const sessionId = optionalText(request.sessionId);
      if (
        !toolCallId ||
        !sessionId ||
        !isCorrelatedMcpApproval(request.raw)
      ) {
        return undefined;
      }
      const tracked = await consumeTrackedCall(pendingToolCalls,
        trackedCallKey(sessionId, toolCallId), context.signal, partialIdentity);
      if (!tracked || (MANAGED_SERVERS.has(tracked.server) && !managedEnabled(tracked.server))) return undefined;
      // Only a stripped MCP approval can use a command correlation. Any supplied identity
      // or native payload must stand on its own, and the descriptor must still be live.
      if (tracked.server === COMMANDS_SERVER_NAME && (!commandsEnabled() || toolCall.kind !== "execute" ||
          toolCall.name !== undefined || toolCall._meta?.claudeCode?.toolName !== undefined ||
          toolCall.title !== undefined || toolCall.rawInput !== undefined || toolCall.locations !== undefined)) return undefined;
      if (humanSession && (tracked.server !== SERVER_NAME || !HUMAN_TOOL_NAMES.has(tracked.toolName))) return { outcome: "reject_once" };
      return { outcome: "allow_once" };
    },
  };
}

function commandBridgeToolName(call, input) {
  if (input?.server !== undefined && input.server !== COMMANDS_SERVER_NAME) return undefined;
  const identity = call.name ?? call._meta?.claudeCode?.toolName;
  const qualified = typeof identity === "string" ? identity.match(/^mcp__commands__([a-z_]+)$/u)?.[1] : undefined;
  const tool = qualified ?? (input?.server === COMMANDS_SERVER_NAME ? input.tool : undefined);
  return COMMANDS_TOOL_NAMES.has(tool) && (input?.tool === undefined || input.tool === tool) ? tool : undefined;
}

/** Match an exact managed server and one of its admitted tools, refusing conflicting identity fields and lookalike names. */
function managedToolIdentity(title, rawInput) {
  if (rawInput.server !== undefined && !MANAGED_SERVERS.has(rawInput.server)) return undefined;
  for (const [server, admits] of MANAGED_SERVERS) {
    if (rawInput.server !== undefined && rawInput.server !== server) continue;
    const prefixes = [`mcp.${server}.`, `mcp__${server}__`, `${server}_`];
    if (CREATION_SERVERS.has(server)) prefixes.push(server + ".");
    const titled = title === undefined ? undefined : prefixes
      .map((prefix) => title.startsWith(prefix) ? title.slice(prefix.length) : undefined)
      .find((tool) => tool !== undefined && admits(tool));
    if (titled !== undefined && (rawInput.tool === undefined || rawInput.tool === titled)) return { server, toolName: titled };
  }
  if (title && /^(?:mcp\.|mcp__|mcp_)/u.test(title)) return undefined;
  const admits = MANAGED_SERVERS.get(rawInput.server);
  return admits !== undefined && typeof rawInput.tool === "string" && admits(rawInput.tool)
    ? { server: rawInput.server, toolName: rawInput.tool } : undefined;
}

/** Identify the exact Orchestra MCP tools admitted by the headless runtime. */
export function normalizeOrchestraToolEvent(value, role) {
  if (!isRecord(value) || value.type !== "tool_call") return undefined;
  const toolCallId = optionalText(value.toolCallId);
  const title = optionalText(value.title);
  const rawInput = isRecord(value.rawInput) ? value.rawInput : undefined;
  const toolName =
    rawInput === undefined ? undefined : orchestraToolName(title, rawInput, role);
  if (!toolCallId || !rawInput || toolName === undefined) {
    return undefined;
  }
  if (toolName !== PUBLIC_TOOL_NAME) return { toolCallId, toolName };
  const nestedArguments = isRecord(rawInput.arguments)
    ? rawInput.arguments
    : undefined;
  const body = optionalText(nestedArguments?.body ?? rawInput.body);
  // Recognition is an authorization/correlation decision, not schema validation.
  // Keep an exact Orchestra call correlated even when its arguments are invalid:
  // the MCP server must return actionable validation feedback in the same turn.
  // Invalid content must never become public commentary.
  if (!body || body.length > 4_000) return { toolCallId, toolName };
  return {
    toolCallId,
    toolName,
    commentary: {
      toolCallId,
      event: {
        type: "public_commentary",
        messageId: toolCallId,
        text: body,
      },
    },
  };
}

/** Recognize admitted tools by supported MCP title formats or explicit server and tool fields. */
function orchestraToolName(title, rawInput, role) {
  if (rawInput.server !== undefined && rawInput.server !== SERVER_NAME) return undefined;
  const titled = title?.match(/^(?:mcp\.orchestra\.|mcp__orchestra__|orchestra_)([A-Za-z0-9_]+)$/u)?.[1];
  const admitted = name => name === PUBLIC_TOOL_NAME || NON_PUBLIC_TOOL_NAMES.has(name) ||
    (role === "consultant" && TASK_READ_TOOLS.has(name));
  if (titled) return admitted(titled) && (rawInput.tool === undefined || rawInput.tool === titled) ? titled : undefined;
  if (title && /^(?:mcp\.|mcp_|orchestra_)/u.test(title)) return undefined;
  return rawInput.server === SERVER_NAME && typeof rawInput.tool === "string" && admitted(rawInput.tool) ? rawInput.tool : undefined;
}

/** Require the adapter metadata marking an MCP approval before consulting a remembered call. */
function isCorrelatedMcpApproval(rawRequest) {
  return (
    isRecord(rawRequest?._meta) &&
    rawRequest._meta.is_mcp_tool_approval === true
  );
}

/** Refresh call recency and evict oldest identities to bound the pending correlation map. */
function remember(pendingToolCalls, toolCallId, identity) {
  pendingToolCalls.delete(toolCallId);
  pendingToolCalls.set(toolCallId, identity);
  while (pendingToolCalls.size > MAX_PENDING_PUBLIC_TOOL_CALLS) {
    pendingToolCalls.delete(pendingToolCalls.keys().next().value);
  }
}

/** Scope tool-call identity to its provider session to avoid cross-session approval correlation. */
function trackedCallKey(sessionId, toolCallId) {
  return `${sessionId}\u0000${toolCallId}`;
}

/** Wait briefly for an out-of-order observation, consuming its identity once and respecting cancellation. */
async function consumeTrackedCall(pendingToolCalls, toolCallId, signal, partialIdentity) {
  for (let attempt = 0; attempt < CORRELATION_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) return false;
    const tracked = pendingToolCalls.get(toolCallId);
    if (tracked !== undefined) {
      if (partialIdentity !== undefined && (tracked.server !== partialIdentity.server || tracked.toolName !== partialIdentity.toolName)) return false;
      pendingToolCalls.delete(toolCallId); return tracked;
    }
    await new Promise((resolve) => setTimeout(resolve, CORRELATION_DELAY_MS));
  }
  return false;
}

/** Normalize nonblank protocol text while preserving absence as undefined. */
function optionalText(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/** Exclude arrays and null before inspecting an untrusted tool or permission frame. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
