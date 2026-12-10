/** Persists allowlisted public runtime observations for activity projection. Private reasoning, protocol payloads and raw tool output never become public activity records. */
import {
  type AgentEvent,
  type AgentTaskBinding,
  type AgentToolFailure,
  type JsonObject,
  validateAgentEvent,
} from "../domain/index.js";
import type {
  AgentPublicActivityObservation,
  AgentPublicActivityObserverPort,
  EventStorePort,
} from "../ports/index.js";

export const AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA =
  "orchestra.agent-public-activity.observed.v1";
export const AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE =
  "agent-public-activity-observation";
/** ADR-346: a Task's tool starts and ends share this run feed, so one Task's calls are read without the project's history. */
export const TASK_TOOL_ACTIVITY_RUN_PREFIX = "task-tools:";

/** Supplies atomic event persistence and deterministic payload hashing for observation deduplication. */
export interface AgentPublicActivityServiceDependencies {
  readonly events: EventStorePort;
  readonly digest: (value: string) => string;
  /** Told once of each failed tool call whose runtime said why, for the sidecar's log (DIAGNOSTICS.md). */
  readonly toolFailed?: (failure: AgentPublicToolFailure) => void | Promise<void>;
  /** ADR-346: told of each recorded call to one of the agent's own MCP servers, so the project learns the server. */
  readonly agentToolSeen?: (seen: { readonly tenantId: string; readonly projectId: string; readonly server: string;
    readonly observedAt: string }) => void | Promise<void>;
}

/** A failed tool call's reason, with the agent, its attempt and the tool as it started; never arguments or output. */
export interface AgentPublicToolFailure {
  readonly agentId: string;
  readonly binding: AgentTaskBinding;
  readonly correlationId: string;
  readonly toolName?: string;
  readonly mcpServerName?: string;
  readonly failure: AgentToolFailure;
}

/** Tool calls remembered from their start until they end, so a failure names its tool. */
const STARTED_TOOLS_LIMIT = 512;

/**
 * Commits only explicitly assistant-visible output, explicit public commentary,
 * bounded tool identities and categories, content-free connection status, and terminal
 * runtime observations. Structured
 * protocol JSON, thought chunks, raw tool data, prompts, and usage never enter
 * this projection source.
 */
export class AgentPublicActivityService
  implements AgentPublicActivityObserverPort
{
  readonly #dependencies: AgentPublicActivityServiceDependencies;
  readonly #startedTools = new Map<string, { readonly toolName?: string; readonly mcpServerName?: string }>();

  /** Retains the event store and fingerprint function used for public observations. */
  constructor(dependencies: AgentPublicActivityServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Validates a runtime event, ignores private categories and commits the eligible public payload under its stable event identity. */
  async observe(observation: AgentPublicActivityObservation): Promise<void> {
    const agentId = requiredText(observation.logicalAgentId, "AGENT_ID_INVALID");
    validateAgentEvent(observation.event);
    const payload = publicPayload(agentId, observation.event);
    if (payload === undefined) return;
    const eventId = `public-activity:${observation.event.eventId}`;
    const fingerprint = this.#dependencies.digest(JSON.stringify(payload));
    const result = await this.#dependencies.events.append({
      idempotencyKey: eventId,
      idempotencyFingerprint: fingerprint,
      expectedVersion: 0,
      event: {
        id: eventId,
        schema: AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA,
        tenantId: observation.event.binding.tenantId,
        aggregateType: AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE,
        aggregateId: eventId,
        projectId: observation.event.binding.projectId,
        ...(payload["kind"] === "toolStarted" || payload["kind"] === "toolCompleted"
          ? { runId: TASK_TOOL_ACTIVITY_RUN_PREFIX + observation.event.binding.taskId } : {}),
        occurredAt: observation.event.observedAt,
        actor: {
          kind: "agent",
          id: agentId,
          agentAttemptId: observation.event.binding.attemptId,
          executorId: observation.event.backendId,
        },
        correlationId: observation.event.receipt.correlationId,
        causationId: observation.event.receipt.causationId,
        classification: ["internal"],
        payload,
      },
    });
    if (result.status === "versionConflict") {
      throw new Error("AGENT_PUBLIC_ACTIVITY_VERSION_CONFLICT");
    }
    if (result.status === "idempotencyConflict") {
      throw new Error("AGENT_PUBLIC_ACTIVITY_IDEMPOTENCY_CONFLICT");
    }
    if (result.status !== "appended") return;
    await this.#toolLifecycle(agentId, observation.event);
    const server = payload["mcpServerName"];
    if (payload["toolSource"] === "agent" && typeof server === "string" && this.#dependencies.agentToolSeen !== undefined) {
      await this.#dependencies.agentToolSeen({ tenantId: observation.event.binding.tenantId, projectId: observation.event.binding.projectId,
        server, observedAt: observation.event.observedAt });
    }
  }

  /** Remembers a started tool and tells of a failed one's reason once, with the tool it started as. */
  async #toolLifecycle(agentId: string, event: AgentEvent): Promise<void> {
    if (event.type !== "ToolStarted" && event.type !== "ToolCompleted") return;
    const key = [agentId, event.sessionId, event.inputId, event.toolCallId].join("\0");
    if (event.type === "ToolStarted") {
      if (this.#startedTools.size >= STARTED_TOOLS_LIMIT) this.#startedTools.delete(this.#startedTools.keys().next().value!);
      this.#startedTools.set(key, publicToolIdentity(event.toolName));
      return;
    }
    const started = this.#startedTools.get(key);
    this.#startedTools.delete(key);
    if (event.failure === undefined || this.#dependencies.toolFailed === undefined) return;
    await this.#dependencies.toolFailed({ agentId, binding: event.binding, correlationId: event.receipt.correlationId, failure: event.failure,
      ...(started?.toolName === undefined ? {} : { toolName: started.toolName }),
      ...(started?.mcpServerName === undefined ? {} : { mcpServerName: started.mcpServerName }) });
  }
}

/** Copies only the fields admitted for each public event category, preserving turn and sequence attribution. */
function publicPayload(agentId: string, event: AgentEvent): JsonObject | undefined {
  const common = {
    agentId,
    runtimeEventId: event.eventId,
    runtimeSequence: event.runtimeSequence ?? event.sequence,
    sessionId: event.sessionId,
    observedAt: event.observedAt,
    attemptId: event.binding.attemptId,
    workItemId: event.binding.taskId,
  } satisfies JsonObject;
  switch (event.type) {
    case "AssistantVisibleDelta":
      return {
        ...common,
        kind: "assistantVisibleDelta",
        inputId: event.inputId,
        messageId: event.messageId,
        body: event.text,
      };
    case "PublicCommentaryDelta":
      return {
        ...common,
        kind: "publicCommentary",
        inputId: event.inputId,
        messageId: event.messageId,
        body: event.text,
      };
    case "ToolStarted": {
      const toolCategory = event.toolCategory ?? "other";
      return {
        ...common,
        kind: "toolStarted",
        inputId: event.inputId,
        toolCallId: event.toolCallId,
        toolCategory,
        toolDisplayName: publicToolDisplayName(event.toolName, toolCategory),
        ...publicToolIdentity(event.toolName),
        ...(event.toolSource === undefined ? {} : { toolSource: event.toolSource }),
      };
    }
    case "ProviderConnectionStatus":
      return {
        ...common,
        kind: "connectionStatus",
        inputId: event.inputId,
        connectionStatus: event.status,
        reasonCode: event.reasonCode,
      };
    case "ToolCompleted":
      return {
        ...common,
        kind: "toolCompleted",
        inputId: event.inputId,
        toolCallId: event.toolCallId,
        outcome: event.outcome,
        // Why it failed, when its runtime could tell: codes and an argument's name only.
        ...(event.failure === undefined ? {} : { failure: { ...event.failure } }),
      };
    case "TaskCompleted":
      return { ...common, kind: "turnCompleted", inputId: event.inputId };
    case "TaskFailed":
      return {
        ...common,
        kind: "turnFailed",
        ...(event.inputId === undefined ? {} : { inputId: event.inputId }),
        reasonCode: event.code,
      };
    default:
      return undefined;
  }
}

type PublicToolCategory =
  | "read"
  | "edit"
  | "execute"
  | "search"
  | "fetch"
  | "other";

/** ADR-210: identifiers are presentation metadata, never command text or tool payloads. */
function publicToolIdentity(value: string): { toolName?: string; mcpServerName?: string } {
  const mcp = /^mcp__([A-Za-z0-9_-]{1,128}?)__([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(value)
    ?? /^mcp\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(value)
    ?? /^(orchestra|playwright|serena|semgrep)_([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(value);
  if (mcp !== null && mcp[2] !== "startup") {
    return { toolName: mcp[2]!, mcpServerName: mcp[1]! };
  }
  const native = /^tool\.([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/u.exec(value);
  if (native !== null) return { toolName: native[1]! };
  if (/^(Read|Write|Edit|MultiEdit|Bash|Glob|Grep|WebFetch|WebSearch|TodoWrite|Task|read_file|write_file|edit_file|apply_patch|exec_command|write_stdin|shell_command|shell|read|edit|bash|glob|grep|list|webfetch|websearch|todowrite)$/u.test(value)) {
    return { toolName: value };
  }
  return {};
}

const TOOL_CATEGORY_DISPLAY_NAMES: Readonly<Record<PublicToolCategory, string>> = {
  read: "Project file read",
  edit: "Project file edit",
  execute: "Command execution",
  search: "Project search",
  fetch: "Reference lookup",
  other: "Agent tool",
};

const ORCHESTRA_AGENT_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  jira: ["show"],
  task: [
    "create",
    "show",
    "validate",
    "progress",
    "question",
    "blocked",
    "propose",
    "submit",
  ],
  preview: [
    "publish-static",
    "publish-node",
    "inspect",
    "snapshot",
    "assert",
    "click",
    "report",
    "stop",
  ],
};

const COMMAND_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  npm: ["ci", "install", "test", "run", "exec", "init"],
  pnpm: ["install", "test", "run", "exec", "build", "lint"],
  yarn: ["install", "test", "run", "build", "lint"],
  git: [
    "status",
    "diff",
    "show",
    "log",
    "rev-parse",
    "add",
    "commit",
    "merge",
    "switch",
    "branch",
    "fetch",
    "pull",
    "push",
    "worktree",
    "apply",
  ],
  cargo: ["test", "build", "check", "fmt", "clippy", "run"],
  dotnet: ["test", "build", "run", "restore"],
  go: ["test", "build", "run", "fmt"],
};

const SAFE_COMMAND_NAMES = new Map<string, string>([
  ["node", "node"],
  ["npx", "npx"],
  ["deno", "deno"],
  ["bun", "bun"],
  ["python", "Python"],
  ["python3", "Python"],
  ["pytest", "pytest"],
  ["rg", "rg"],
  ["mkdir", "mkdir"],
  ["ls", "ls"],
  ["cp", "cp"],
  ["powershell", "PowerShell"],
  ["pwsh", "PowerShell"],
  ["cmd", "Command Prompt"],
  ["get-childitem", "Get-ChildItem"],
  ["get-content", "Get-Content"],
  ["set-content", "Set-Content"],
  ["new-item", "New-Item"],
  ["copy-item", "Copy-Item"],
  ["move-item", "Move-Item"],
  ["remove-item", "Remove-Item"],
  ["select-string", "Select-String"],
  ["test-path", "Test-Path"],
  ["resolve-path", "Resolve-Path"],
  ["invoke-webrequest", "Invoke-WebRequest"],
  ["start-process", "Start-Process"],
]);

/**
 * Converts an untrusted provider title into allow-listed presentation text.
 * Arguments, paths, provider-authored prose, and terminal output never cross.
 */
export function publicToolDisplayName(
  rawToolName: string,
  category: PublicToolCategory,
): string {
  const mcpName = publicMcpDisplayName(rawToolName.trim());
  if (mcpName !== undefined) return mcpName;
  const firstLine = rawToolName.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  const bridge = /^orchestra-agent\s+([a-z-]+)(?:\s+([a-z-]+))?/iu.exec(
    firstLine,
  );
  if (bridge !== null) {
    const area = bridge[1]?.toLowerCase() ?? "";
    const action = bridge[2]?.toLowerCase() ?? "";
    if (ORCHESTRA_AGENT_ACTIONS[area]?.includes(action)) {
      return `orchestra-agent ${area} ${action}`;
    }
    return "orchestra-agent";
  }

  const command = /^([a-z][a-z0-9.-]*)(?:\s+([a-z][a-z0-9-]*))?/iu.exec(
    firstLine,
  );
  if (command !== null) {

    const executable = (command[1]?.toLowerCase() ?? "")
      .replace(/\.(?:cmd|exe)$/u, "");
    const action = command[2]?.toLowerCase() ?? "";
    if (COMMAND_ACTIONS[executable]?.includes(action)) {
      return `${executable} ${action}`;
    }
    const safeName = SAFE_COMMAND_NAMES.get(executable);
    if (safeName !== undefined) return safeName;
  }

  return TOOL_CATEGORY_DISPLAY_NAMES[category];
}

/** UI-123: keys are exact admitted identities; values are fixed public copy, never raw names. */
const MCP_OPERATION_DISPLAY_NAMES = new Map<string, string>([
  ["orchestra.publish_progress", "Orchestra · Publish progress"],
  ["orchestra.corpus_search", "Orchestra · Search project corpus"],
  ["orchestra.corpus_fetch", "Orchestra · Fetch project corpus reference"],
  ["orchestra.corpus_verify_repository_reference", "Orchestra · Verify repository reference"],
  ["orchestra.memory_search", "Orchestra · Search project memory"],
  ["orchestra.report_read", "Orchestra · Read project report"],
  ["orchestra.memory_fetch", "Orchestra · Fetch project memory"],
  ["orchestra.memory_write", "Orchestra · Write project memory"],
  ["orchestra.checkpoint_working_set", "Orchestra · Save working-set checkpoint"],
  ["orchestra.notify_completion", "Orchestra · Submit Task completion"],
  ["orchestra.notify_blocked", "Orchestra · Report Task blocker"],
  ["orchestra.notify_question", "Orchestra · Ask Task question"],
  ["orchestra.collaboration_ask", "Orchestra · Ask technical question"],
  ["orchestra.collaboration_answer", "Orchestra · Answer technical question"],
  ["orchestra.collaboration_inbox", "Orchestra · Check technical inbox"],
  ["orchestra.collaboration_acknowledge", "Orchestra · Acknowledge technical answer"],
  ["orchestra.collaboration_escalate", "Orchestra · Escalate technical question"],
  ["orchestra.deliberation_contribute", "Orchestra · Contribute to deliberation"],
  ["orchestra.deliberation_read", "Orchestra · Read deliberation"],
  ["orchestra.record_research_step", "Orchestra · Record research step"],
  ["playwright.browser_navigate", "Playwright · Navigate browser"],
  ["playwright.browser_snapshot", "Playwright · Read browser snapshot"],
  ["playwright.browser_click", "Playwright · Click browser element"],
  ["playwright.browser_evaluate", "Playwright · Evaluate browser script"],
  ["playwright.browser_take_screenshot", "Playwright · Take browser screenshot"],
  ["serena.initial_instructions", "Serena · Read code-inspection instructions"],
  ["serena.find_symbol", "Serena · Find code symbol"],
  ["serena.get_symbols_overview", "Serena · Read code-symbol overview"],
  ["semgrep.semgrep_scan", "Semgrep · Scan code"],
  ["semgrep.semgrep_scan_with_custom_rule", "Semgrep · Scan code with custom rule"],
]);

const PUBLIC_MCP_OPERATION_NAMES = new Set(MCP_OPERATION_DISPLAY_NAMES.values());

/** Summary copy may interpolate only an exact fixed public operation, not a stored title. */
export function isPublicMcpOperationDisplayName(value: string | undefined): value is string {
  return value !== undefined && PUBLIC_MCP_OPERATION_NAMES.has(value);
}

/** P10AGENTWORK-01: the exact admitted `server.operation` behind a fixed public display name, so its copy can be plain. */
export function publicMcpOperationIdentity(displayName: string | undefined): string | undefined {
  if (displayName === undefined) return undefined;
  for (const [identity, name] of MCP_OPERATION_DISPLAY_NAMES) if (name === displayName) return identity;
  return undefined;
}

/** ADR-099/UI-123: recognize exact adapter identities, never arguments or prose. */
function publicMcpDisplayName(identity: string): string | undefined {
  // Packaged Codex ACP emits mcp.server.tool; Claude preserves mcp__server__tool.
  const match = /^mcp\.([a-z0-9_-]+)\.([a-z0-9_.-]+)$/u.exec(identity)
    ?? /^mcp__([a-z0-9_-]+?)__([a-z0-9_.-]+)$/u.exec(identity);
  if (match === null) return undefined;
  const [, server, operation] = match;
  // Codex's synthetic server-start failure is not an observed tools/call.
  if (operation === "startup") return undefined;
  const displayName = MCP_OPERATION_DISPLAY_NAMES.get(`${server}.${operation}`);
  if (displayName !== undefined) return displayName;
  if (server === "playwright") return "Browser";
  if (server === "serena") return "Code Inspection";
  if (server === "semgrep") return "Code Analysis";
  return "MCP tool";
}

/** Requires a bounded nonblank logical agent identity before publishing activity. */
function requiredText(value: string, code: string): string {
  const text = value.trim();
  if (text.length === 0 || text.length > 128 || text.includes("\0")) {
    throw new Error(code);
  }
  return text;
}
