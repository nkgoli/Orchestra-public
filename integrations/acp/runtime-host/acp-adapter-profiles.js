/**
 * ADR-254/256/257: per-adapter behavior that Orchestra adds on the ACP stdio
 * stream between ACPX and a pinned adapter. Each profile states, in one place,
 * its MCP scope and where its token usage comes from. ADR-330 also
 * pins native read-only policies and preserves compaction lifecycle through
 * ACPX's event parser; unrelated traffic passes through byte for byte.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { claudePromptUsage, codexUsageIncrement, copilotPromptUsage, hasTokens } from "./adapter-usage.js";
import { createMuseUsageStream } from "./muse-usage-stream.js";
import { OPEN_CODE_PROVIDERS } from "./open-code-providers.js";
import { runtimeLimits } from "./runtime-limits.js";
import { mcpNativeDeadlineMs } from "./mcp-deadline.js";

/** Methods whose params create or re-create an adapter session. */
const SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
/**
 * ADR-342: Claude loads the person's own settings as well as the project's and local ones, as it does in a
 * terminal, so their MCP servers, plugins and connectors come with it. ACPX would leave the person's out.
 */
const CLAUDE_SETTING_SOURCES = Object.freeze(["user", "project", "local"]);

/** ADR-346: an MCP server name as Claude and Codex spell it in tool names. */
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,128}$/u;
/** ADR-346: at most this many blocked servers reach an adapter. */
const BLOCKED_MCP_SERVERS_LIMIT = 64;

/**
 * ADR-346: the agent's own MCP servers the project blocks, from the runtime host's environment. The host has
 * already left out Orchestra's own servers. Anything malformed blocks nothing rather than everything.
 */
export function blockedMcpServers(environment = process.env) {
  try {
    const value = JSON.parse(environment.ORCHESTRA_ACP_BLOCKED_MCP_SERVERS ?? "[]");
    return Array.isArray(value) ? [...new Set(value.filter((name) => typeof name === "string" && MCP_SERVER_NAME.test(name)))]
      .slice(0, BLOCKED_MCP_SERVERS_LIMIT) : [];
  } catch {
    return [];
  }
}

/**
 * ADR-400: the runtimes whose sessions take standing instructions in their system channel: Claude's appended system prompt,
 * Codex's developer instructions and OpenCode's instruction files. Copilot and Muse keep them in the prompt.
 */
const SYSTEM_CHANNEL_AGENTS = new Set(["claude", "codex", ...Object.keys(OPEN_CODE_PROVIDERS)]);
/** ADR-400: the largest standing block a host adopts. */
const SYSTEM_INSTRUCTIONS_BYTES = 64 * 1024;

/**
 * ADR-400: adopt the service's standing instructions once, into a host-private copy the adapter shims read, and return their
 * SHA-256 for the host's health report. A file that is unreadable, empty or too large, or a runtime without a system channel,
 * adopts nothing, so the service keeps the instructions in its prompts.
 */
export async function adoptSystemInstructions({ agent, stateDir, environment = process.env }) {
  const source = environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
  delete environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
  if (typeof source !== "string" || !path.isAbsolute(source) || !SYSTEM_CHANNEL_AGENTS.has(agent)) return undefined;
  try {
    const text = await readFile(source, "utf8");
    if (text.trim().length === 0 || Buffer.byteLength(text, "utf8") > SYSTEM_INSTRUCTIONS_BYTES) return undefined;
    const copy = path.join(stateDir, "system-instructions.md");
    await writeFile(copy, text, { encoding: "utf8", mode: 0o600 });
    environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE = copy;
    return createHash("sha256").update(text, "utf8").digest("hex");
  } catch {
    delete environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
    return undefined;
  }
}

let adopted;
/** ADR-400: the standing instructions the host adopted, read once per copy; undefined when it adopted none. */
export function adoptedSystemInstructions(environment = process.env) {
  const file = environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
  if (typeof file !== "string" || file.length === 0) return undefined;
  if (adopted?.file !== file) {
    try { adopted = { file, text: readFileSync(file, "utf8") }; } catch { return undefined; }
  }
  return adopted.text.trim().length === 0 ? undefined : adopted.text;
}

/** Add Claude's settings and read-only options to one outbound session line; unrelated or unparsable lines pass through verbatim. */
export function withClaudeSessionOptions(line, environment = process.env) {
  const message = parse(line);
  if (message === undefined || !SESSION_METHODS.has(message.method)) return line;
  const params = isRecord(message.params) ? message.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  // ADR-400: the adopted standing instructions join Claude's own system prompt. Its per-session sections (working folder,
  // memory, Git status) move to the first message, so the system prompt stays the same from one Task to the next.
  const standing = adoptedSystemInstructions(environment);
  const claudeCode = isRecord(meta.claudeCode) ? meta.claudeCode : {};
  const options = isRecord(claudeCode.options) ? claudeCode.options : {};
  const readOnly = environment.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readOnly";
  const analysisOnly = environment.ORCHESTRA_ACP_ANALYSIS_ONLY === "1";
  const helper = environment.ORCHESTRA_ACP_TASK_HELPER === "1";
  // ADR-346: a rule naming only the server removes all of its tools, from the session and its subagents.
  const blocked = blockedMcpServers(environment).map((name) => `mcp__${name}`);
  const disallowedTools = [...new Set([...(Array.isArray(options.disallowedTools) ? options.disallowedTools : []),
    ...(readOnly ? ["Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "PowerShell"] : []), ...blocked])];
  return JSON.stringify({
    ...message,
    params: {
      ...params,
      ...(analysisOnly || helper ? { mcpServers: [] } : {}),
      _meta: {
        ...meta,
        ...(standing === undefined ? {} : { systemPrompt: { append: standing, excludeDynamicSections: true } }),
        claudeCode: {
          ...claudeCode,
          options: {
            ...options,
            // The catalog passed through ACP joins Claude's own MCP servers (ADR-342).
            settingSources: analysisOnly || helper ? [] : [...CLAUDE_SETTING_SOURCES],
            ...(analysisOnly || helper ? {
              tools: analysisOnly ? [] : ["Read", "Glob", "Grep", ...(readOnly ? [] : ["Edit", "Write"])],
              mcpServers: {}, strictMcpConfig: true, plugins: [], allowDangerouslySkipPermissions: false,
            } : {}),
            // Claude's remote MCP requests otherwise stop at 60 seconds, before the service's tool deadline.
            env: { ...(isRecord(options.env) ? options.env : {}), MCP_TOOL_TIMEOUT: String(mcpNativeDeadlineMs(runtimeLimits(environment).toolCallMs)) },
            // Read-only sessions lose the editing and shell tools. Subagents draw their tools from the
            // session's, so they stay read-only too and Claude may still run them (ADR-342).
            ...(readOnly ? { allowDangerouslySkipPermissions: false } : {}),
            ...(readOnly || blocked.length > 0 ? { disallowedTools } : {}),
          },
        },
      },
    },
  });
}

/**
 * The profile table. `environment` is merged into the adapter process
 * environment; `stream()` returns the per-process line hooks.
 */
export const ACP_ADAPTER_PROFILES = Object.freeze({
  opencode: Object.freeze({
    // OpenCode V2 speaks the same compaction extension as the other native adapters.
    // Its provider proxy already records every model response, including internal retries.
    mcpScope: "adapterDefined",
    usageSource: "providerProxy",
    environment: Object.freeze({}),
    stream: () => usageStream({ toAdapter: (line) => line, adapterCounts: false }),
  }),
  muse: Object.freeze({
    mcpScope: "adapterDefined",
    usageSource: "sessionCumulative",
    environment: Object.freeze({}),
    stream: () => {
      const stream = createMuseUsageStream();
      return process.env.ORCHESTRA_ACP_TASK_HELPER === "1"
        ? { ...stream, toAdapter: line => stream.toAdapter(helperCapabilities(line, parse(line))) }
        : stream;
    },
  }),
  claude: Object.freeze({
    mcpScope: "adapterDefined",
    usageSource: "promptResult",
    environment: Object.freeze({}),
    stream: () => usageStream({
      toAdapter: withClaudeSessionOptions,
      // Claude reports the whole turn, its Task subagents included, in its prompt result.
      promptUsage: (_sessionId, result) => claudePromptUsage(result),
      // ADR-496: a Claude plan's usage windows ride on its usage updates; the host passes them to the service.
      planUsage: claudePlanUsageReport,
    }),
  }),
  codex: Object.freeze({
    mcpScope: "adapterDefined",
    usageSource: "appServerTotals",
    environment: Object.freeze({}),
    stream: ({ usageFile } = {}) => {
      const baselines = new Map();
      /**
       * Report usage since the last read across every thread of this adapter's app-server: the session's own
       * thread and the subagent threads Codex spawns (ADR-256). The app-server shim keeps each thread's totals.
       */
      const increment = () => {
        const threads = readCodexThreads(usageFile);
        if (threads === undefined) return undefined;
        let usage;
        for (const [threadId, tokenUsage] of Object.entries(threads)) {
          const next = codexUsageIncrement(baselines.get(threadId), tokenUsage);
          baselines.set(threadId, next.baseline);
          usage = addUsage(usage, next.usage);
        }
        return usage;
      };
      return usageStream({
        toAdapter: (line) => line,
        typedSessionFailures: true,
        // Every model request raises a usage_update; attach its increment so a
        // budget can act mid-turn, then settle any remainder at the turn's end.
        requestUsage: increment,
        promptUsage: increment,
      });
    },
  }),
  copilot: Object.freeze({
    // ADR-410: its built-in servers and the person's MCP configuration join the catalog in its startup file.
    mcpScope: "adapterDefined",
    usageSource: "promptResult",
    environment: Object.freeze({}),
    stream: () => usageStream({
      toAdapter: (line) => line,
      // ADR-384: Copilot's prompt result is the turn's one measurement. Counts in its own usage_update would be
      // counted again, and it is not asked for the Claude/Codex compaction extension.
      promptUsage: (_sessionId, result) => copilotPromptUsage(result),
      adapterCounts: false,
      compaction: false,
    }),
  }),
});

/** ADR-384: an adapter entry that is a JavaScript file runs under Node; any other is a native executable. */
const JAVASCRIPT_ENTRY = /\.[cm]?js$/iu;

/**
 * ADR-384: how the shim starts its adapter. A JavaScript adapter runs under this Node; a native one (Copilot)
 * starts directly with the arguments the host gave, as it would without the shim.
 */
export function adapterProcess(adapterEntry, adapterArguments, nodeExecutable = process.execPath) {
  return JAVASCRIPT_ENTRY.test(adapterEntry)
    ? { command: nodeExecutable, args: [adapterEntry, ...adapterArguments] }
    : { command: adapterEntry, args: [...adapterArguments] };
}

/**
 * ADR-384: the command line the host gives ACPX for one admitted adapter. A shim is a Node script, so it runs
 * under Node whether or not its adapter does; the shim then starts the adapter (`adapterProcess`).
 */
export function adapterCommandLine({ adapter, nodeExecutable, shimEntry, adapterEntry, adapterArguments }) {
  return [
    ...(adapter.launchWithNode || adapter.shim !== undefined ? [nodeExecutable] : []),
    ...(adapter.shim === undefined ? [] : [shimEntry, adapter.shim]),
    adapterEntry,
    ...adapterArguments,
  ];
}

/**
 * ADR-256: write the launcher codex-acp starts as `codex` (CODEX_PATH). It runs the app-server stand-in beside this
 * module with this Node; the stand-in runs the installed Codex (ADR-416). The turn host and the sign-in entry (ADR-419)
 * both start Codex through it.
 */
export async function writeCodexLauncher(directory, hostDirectory) {
  const shim = path.join(hostDirectory, "codex-app-server-usage.js");
  const windows = process.platform === "win32";
  const launcher = path.join(directory, windows ? "codex-app-server.cmd" : "codex-app-server.sh");
  await writeFile(launcher, windows
    ? `@"${process.execPath}" "${shim}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${shim}" "$@"\n`, { encoding: "utf8", mode: 0o700 });
  return launcher;
}

/** Codex app-server methods whose `config` carries the session's MCP servers. */
const CODEX_THREAD_METHODS = new Set(["thread/start", "thread/resume", "thread/fork"]);
/** ADR-417: the id prefix of the Codex stand-in's own `config/read` requests; codex-acp numbers its requests. */
const CODEX_CONFIG_READ_ID = "orchestra:config/read:";
/**
 * ADR-262: an Orchestra MCP call may first wait for a starting bundled server (ADR-254) or for desktop
 * control (ADR-255), and codex-acp passes only a URL and headers, so Codex would apply its own shorter
 * default. The tool retains the person's configured allowance; this outer transport waits a little longer
 * so a timeout or uncertain-effect receipt reaches the model before the native client closes the call.
 */
const codexToolTimeoutSeconds = () => Math.ceil(mcpNativeDeadlineMs(runtimeLimits().toolCallMs) / 1000);

/** Give every MCP server in one Codex app-server thread request a tool-call timeout; other lines pass through verbatim. */
export function withCodexMcpToolTimeouts(line) {
  const message = parse(line);
  if (message === undefined || !CODEX_THREAD_METHODS.has(message.method) || !isRecord(message.params) ||
      !isRecord(message.params.config) || !isRecord(message.params.config.mcp_servers)) return line;
  const servers = message.params.config.mcp_servers;
  return JSON.stringify({
    ...message,
    params: {
      ...message.params,
      config: {
        ...message.params.config,
        mcp_servers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [name,
          isRecord(server) && server.tool_timeout_sec === undefined ? { ...server, tool_timeout_sec: codexToolTimeoutSeconds() } : server])),
      },
    },
  });
}

/**
 * ADR-346: switch the project's blocked servers off for one Codex thread request. Only names Codex's own configuration
 * has belong here: Codex refuses to start a thread that disables a server it does not know. Orchestra's own servers in
 * the request are never touched. Other lines pass through verbatim.
 */
export function withCodexBlockedMcpServers(line, present) {
  if (present.length === 0) return line;
  const message = parse(line);
  if (message === undefined || !CODEX_THREAD_METHODS.has(message.method) || !isRecord(message.params)) return line;
  const config = isRecord(message.params.config) ? message.params.config : {};
  const servers = isRecord(config.mcp_servers) ? config.mcp_servers : {};
  const disabled = present.filter((name) => !Object.hasOwn(servers, name));
  if (disabled.length === 0) return line;
  return JSON.stringify({ ...message, params: { ...message.params, config: { ...config,
    mcp_servers: { ...servers, ...Object.fromEntries(disabled.map((name) => [name, { enabled: false }])) } } } });
}

/**
 * ADR-346: the Codex app-server side of blocking. Before a thread request that blocks servers goes on, Codex's own
 * server says which servers the thread's folder configures: ADR-417 sends `config/read` for that folder with `send`, on
 * the same connection, and keeps the answer for the folder. An error, a malformed answer or no answer within
 * `timeoutMs` names none, so nothing is blocked. The question and its answer never reach the client. Should Codex still
 * refuse a thread over a disabled server, the thread starts again as it would have without the block, so a block never
 * stops a Task; its calls then show on the Task.
 */
export function codexServerBlocks({ blocked, send, timeoutMs = 15_000, analysisOnly = false }) {
  const unblocked = new Map();
  const folders = new Map();
  const questions = new Map();
  let asked = 0;
  const configured = (cwd) => {
    const key = cwd ?? "";
    if (!folders.has(key)) {
      folders.set(key, new Promise((resolve) => {
        const id = `${CODEX_CONFIG_READ_ID}${++asked}`;
        const unavailable = () => resolve(analysisOnly ? undefined : new Set());
        const timer = setTimeout(() => { questions.delete(id); unavailable(); }, timeoutMs);
        questions.set(id, (answer) => {
          clearTimeout(timer);
          const config = answer.result?.config;
          if (analysisOnly && (!isRecord(config) || (config.mcp_servers != null && !isRecord(config.mcp_servers)))) unavailable();
          else resolve(codexConfiguredServers(answer));
        });
        try { send(JSON.stringify({ jsonrpc: "2.0", id, method: "config/read", params: cwd === undefined ? {} : { cwd } })); }
        catch { questions.delete(id); clearTimeout(timer); unavailable(); }
      }));
    }
    return folders.get(key);
  };
  return {
    /** Rewrite one client line for the app-server, remembering the thread request as it was. */
    async toAppServer(line) {
      if (!analysisOnly && blocked.length === 0) return line;
      const message = parse(line);
      if (message === undefined || !CODEX_THREAD_METHODS.has(message.method) || message.id === undefined || !isRecord(message.params)) return line;
      const servers = await configured(typeof message.params.cwd === "string" ? message.params.cwd : undefined);
      // A helper never retries with personal servers enabled, even if Codex refuses the override.
      if (analysisOnly) {
        if (servers === undefined) throw new Error("ACP_RUNTIME_ANALYSIS_MCP_UNAVAILABLE");
        return withCodexBlockedMcpServers(line, [...servers]);
      }
      const rewritten = withCodexBlockedMcpServers(line, blocked.filter((name) => servers.has(name)));
      if (rewritten !== line) unblocked.set(JSON.stringify(message.id), line);
      return rewritten;
    },
    /**
     * Read one app-server line: `forward` goes on to the client and `resend` back to the app-server. Neither means the
     * line answered the stand-in's own question, even one that came too late. A refusal of a blocked thread request is
     * answered by sending the request again without the block.
     */
    fromAppServer(line) {
      if (asked > 0 && line.includes(CODEX_CONFIG_READ_ID)) {
        const message = parse(line);
        if (message !== undefined && message.method === undefined && typeof message.id === "string" && message.id.startsWith(CODEX_CONFIG_READ_ID)) {
          questions.get(message.id)?.(message);
          questions.delete(message.id);
          return {};
        }
      }
      if (unblocked.size === 0) return { forward: line };
      const message = parse(line);
      const key = message?.id === undefined || message.method !== undefined ? undefined : JSON.stringify(message.id);
      if (key === undefined || !unblocked.has(key)) return { forward: line };
      const original = unblocked.get(key);
      unblocked.delete(key);
      const refused = isRecord(message.error) && typeof message.error.message === "string" && message.error.message.includes("mcp_servers");
      return refused ? { resend: original } : { forward: line };
    },
  };
}

/** ADR-417: the servers one `config/read` answer configures, each with a command or a URL; anything else names none. */
function codexConfiguredServers(answer) {
  const config = isRecord(answer.result) && isRecord(answer.result.config) ? answer.result.config : {};
  const servers = isRecord(config.mcp_servers) ? config.mcp_servers : {};
  return new Set(Object.entries(servers).filter(([, server]) => isRecord(server) &&
    (typeof server.command === "string" || typeof server.url === "string")).map(([name]) => name));
}

/** ADR-400: give one Codex thread request the adopted standing instructions as developer instructions; other lines pass through verbatim. */
export function withCodexDeveloperInstructions(line, environment = process.env) {
  const message = parse(line);
  if (message === undefined || !CODEX_THREAD_METHODS.has(message.method) || !isRecord(message.params)) return line;
  const standing = adoptedSystemInstructions(environment);
  if (standing === undefined) return line;
  const own = typeof message.params.developerInstructions === "string" && message.params.developerInstructions.trim().length > 0
    ? message.params.developerInstructions : undefined;
  return JSON.stringify({ ...message, params: { ...message.params,
    developerInstructions: own === undefined ? standing : `${own}\n\n${standing}` } });
}

/** The adapter's mode named read-only actually uses workspaceWrite. Pin native
 * thread and turn policies to Orchestra's access instead of trusting the label. */
export function withCodexWorkspaceAccess(line, environment = process.env) {
  const helper = environment.ORCHESTRA_ACP_TASK_HELPER === "1";
  if (helper && environment.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readWrite") {
    const message = parse(line);
    if (!message || !isRecord(message.params)) return line;
    if (CODEX_THREAD_METHODS.has(message.method)) {
      const config = { ...(isRecord(message.params.config) ? message.params.config : {}),
        sandbox_mode: "workspace-write", sandbox_workspace_write: { network_access: false, writable_roots: [],
          exclude_tmpdir_env_var: true, exclude_slash_tmp: true }, mcp_servers: {}, web_search: "disabled",
        features: { apps: false, plugins: false, hooks: false, multi_agent: false, computer_use: false, code_mode: false } };
      return JSON.stringify({ ...message, params: { ...message.params, sandbox: "workspace-write", config,
        approvalPolicy: "on-request", approvalsReviewer: "user" } });
    }
    if (["turn/start", "thread/settings/update"].includes(message.method)) return JSON.stringify({ ...message,
      params: { ...message.params, approvalPolicy: "on-request", approvalsReviewer: "user",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false,
          excludeTmpdirEnvVar: true, excludeSlashTmp: true } } });
    return line;
  }
  if (environment.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readWrite" && environment.ORCHESTRA_ACP_COMMAND_PERMISSIONS === "1") {
    const message = parse(line);
    // Keep the adapter's permission policy and sandbox. Send its on-request decisions to the desktop.
    if (message?.method === "turn/start" && message.params?.approvalPolicy === "on-request" &&
        message.params.approvalsReviewer === "auto_review") {
      return JSON.stringify({ ...message, params: { ...message.params, approvalsReviewer: "user" } });
    }
  }
  if (environment.ORCHESTRA_ACP_WORKSPACE_ACCESS !== "readOnly") return line;
  const message = parse(line);
  if (!message || !isRecord(message.params)) return line;
  if (CODEX_THREAD_METHODS.has(message.method)) {
    const config = { ...(isRecord(message.params.config) ? message.params.config : {}), sandbox_mode: "read-only" };
    if (helper) {
      config.mcp_servers = {};
      config.web_search = "disabled";
      config.features = { apps: false, plugins: false, hooks: false, multi_agent: false, computer_use: false, code_mode: false };
    }
    if (environment.ORCHESTRA_ACP_ANALYSIS_ONLY === "1") {
      config.mcp_servers = {};
      config.web_search = "disabled";
      config.features = { ...(isRecord(config.features) ? config.features : {}), apps: false, plugins: false,
        hooks: false, shell_tool: false, shell_snapshot: false, unified_exec: false, multi_agent: false,
        computer_use: false, code_mode: false, skill_mcp_dependency_install: false };
    }
    return JSON.stringify({ ...message, params: { ...message.params, sandbox: "read-only", config } });
  }
  if (["turn/start", "thread/settings/update"].includes(message.method)) return JSON.stringify({ ...message,
    params: { ...message.params, sandboxPolicy: { type: "readOnly" } } });
  return line;
}

/** Ask adapters for their native compaction lifecycle. ACPX 0.13.1
 * does not expose the extension, so normalize it to ordinary tool updates. */
export function withCompactionCapability(line) {
  const message = parse(line);
  if (message?.method !== "initialize" || !isRecord(message.params)) return line;
  const capabilities = isRecord(message.params.clientCapabilities) ? message.params.clientCapabilities : {};
  return JSON.stringify({ ...message, params: { ...message.params, clientCapabilities: { ...capabilities,
    session: { ...(isRecord(capabilities.session) ? capabilities.session : {}), compaction: {} } } } });
}

function withCompactionUpdate(line) {
  const message = parse(line), update = message?.method === "session/update" ? message.params?.update : undefined;
  if (update?.sessionUpdate === "compaction_summary_chunk") return JSON.stringify({ ...message, params: { ...message.params,
    update: { sessionUpdate: "agent_thought_chunk", content: update.content } } });
  if (update?.sessionUpdate !== "compaction_update" || typeof update.compactionId !== "string" ||
      !["in_progress", "completed", "failed", "cancelled"].includes(update.status)) return line;
  const status = update.status === "in_progress" ? "in_progress" : update.status === "completed" ? "completed" : "failed";
  return JSON.stringify({ ...message, params: { ...message.params, update: {
    sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
    toolCallId: `orchestra-compaction:${update.compactionId}`, kind: "other", title: "Compact conversation", status,
    rawInput: { orchestraRuntimePhase: "compaction", compactionStatus: update.status },
    ...(Array.isArray(update.summary) ? { content: update.summary.map(content => ({ type: "content", content })) } : {}),
    ...(typeof update.error === "string" ? { content: [{ type: "content", content: { type: "text", text: update.error } }] } : {}),
    ...(isRecord(update._meta) ? { _meta: update._meta } : {}),
  } } });
}

/**
 * ADR-257: the declared contract of every admitted adapter. The host refuses an
 * agent without one, and every shimmed adapter's profile must match it, so a new
 * adapter cannot ship without stating its MCP scope and where its usage comes from.
 *
 * mcpScope:
 * - `acpCatalogOnly`: only the servers Orchestra passes through ACP; the adapter's
 *   own user, project and plugin MCP configuration is fenced off.
 * - `startupConfigOnly`: only the catalog Orchestra writes to the adapter's
 *   startup configuration; built-in servers are disabled.
 * - `adapterDefined`: the adapter receives Orchestra's catalog and also uses the
 *   servers, connectors and plugins its own configuration names (ADR-342 for
 *   Codex and Claude; ADR-410 for Copilot, whose catalog comes in its startup
 *   file, and OpenCode, whose own servers the host merges into its configuration).
 *
 * usageSource:
 * - `promptResult`: the turn's usage in the `session/prompt` result (shimmed).
 * - `appServerTotals`: running totals observed on the Codex app-server (shimmed).
 * - `sessionCumulative`: native session totals observed during a turn, with its
 *   prompt result settling only the unreported remainder (shimmed).
 * - `providerProxy`: counts read from provider responses by the OpenCode proxy.
 */
export const ACP_ADAPTER_CONTRACTS = Object.freeze({
  codex: Object.freeze({ mcpScope: "adapterDefined", usageSource: "appServerTotals", shim: "codex" }),
  claude: Object.freeze({ mcpScope: "adapterDefined", usageSource: "promptResult", shim: "claude" }),
  copilot: Object.freeze({ mcpScope: "adapterDefined", usageSource: "promptResult", shim: "copilot" }),
  muse: Object.freeze({ mcpScope: "adapterDefined", usageSource: "sessionCumulative", shim: "muse" }),
  ...Object.fromEntries(Object.keys(OPEN_CODE_PROVIDERS).map((provider) =>
    [provider, Object.freeze({ mcpScope: "adapterDefined", usageSource: "providerProxy", shim: "opencode" })])),
});

/**
 * Check a host adapter table against the declared contracts: the same agents,
 * and a matching profile for every shimmed adapter. Returns the violations.
 */
export function adapterContractViolations(adapters) {
  const violations = [];
  for (const agent of new Set([...Object.keys(adapters), ...Object.keys(ACP_ADAPTER_CONTRACTS)])) {
    const contract = ACP_ADAPTER_CONTRACTS[agent];
    const adapter = adapters[agent];
    if (contract === undefined) { violations.push(`${agent}: no declared contract`); continue; }
    if (adapter === undefined) { violations.push(`${agent}: declared but not admitted`); continue; }
    if ((adapter.shim ?? undefined) !== contract.shim) violations.push(`${agent}: shim ${adapter.shim} does not match ${contract.shim}`);
    if (contract.shim !== undefined) {
      const profile = ACP_ADAPTER_PROFILES[contract.shim];
      if (profile === undefined) violations.push(`${agent}: no profile ${contract.shim}`);
      else if (profile.mcpScope !== contract.mcpScope || profile.usageSource !== contract.usageSource) {
        violations.push(`${agent}: profile ${contract.shim} does not match its contract`);
      }
    }
  }
  return violations;
}

/**
 * Shared line hooks: remember each session's last context-window report, attach
 * per-request usage to `usage_update` notifications, and emit a turn's final
 * usage as a `usage_update` immediately before its `session/prompt` result.
 * `adapterCounts: false` removes counts the adapter put in its own `usage_update`
 * (`_meta.usage`, where ACPX reads them), so only this profile's count remains;
 * `compaction: false` leaves out the native compaction extension (ADR-330).
 */
function usageStream({ toAdapter, requestUsage, promptUsage, planUsage, adapterCounts = true, compaction = true, typedSessionFailures = false }) {
  const prompts = new Map();
  const context = new Map();
  let planUsageReports = 0;
  return {
    /** Rewrite a client-to-adapter line and remember prompt request IDs. */
    toAdapter(line) {
      if (typedSessionFailures) line = withCodexTypedSessionFailures(line);
      const message = parse(line);
      if (process.env.ORCHESTRA_ACP_TASK_HELPER === "1") line = helperCapabilities(line, message);
      if (message?.method === "session/prompt" && message.id !== undefined && isRecord(message.params)) {
        prompts.set(JSON.stringify(message.id), message.params.sessionId);
      }
      return compaction ? withCompactionCapability(toAdapter(line)) : toAdapter(line);
    },
    /** Return the adapter-to-client lines to forward for one adapter line. */
    fromAdapter(line) {
      if (compaction) line = withCompactionUpdate(line);
      const message = parse(line);
      if (message === undefined) return [line];
      const update = message.method === "session/update" && isRecord(message.params) && isRecord(message.params.update)
        ? message.params.update : undefined;
      if (update?.sessionUpdate === "usage_update") {
        const sessionId = message.params.sessionId;
        if (typeof update.used === "number" && typeof update.size === "number") context.set(sessionId, { used: update.used, size: update.size });
        const meta = isRecord(update._meta) ? update._meta : {};
        const { usage: adapterUsage, ...ownMeta } = meta;
        const dropped = !adapterCounts && adapterUsage !== undefined;
        const usage = requestUsage?.(sessionId);
        // ADR-496: ACPX keeps only a usage update's counts, so the plan's windows travel as a private status line after it.
        const plan = planUsage?.(meta);
        const planLines = plan === undefined ? [] : [planUsageLine(sessionId, plan, ++planUsageReports)];
        if (!hasTokens(usage) && !dropped) return [line, ...planLines];
        return [JSON.stringify({ ...message, params: { ...message.params, update: { ...update,
          _meta: { ...(dropped ? ownMeta : meta), ...(hasTokens(usage) ? { usage } : {}) } } } }), ...planLines];
      }
      const key = message.id === undefined ? undefined : JSON.stringify(message.id);
      if (key !== undefined && prompts.has(key) && message.method === undefined) {
        const sessionId = prompts.get(key);
        prompts.delete(key);
        // The pinned Codex adapter scopes this terminal metadata to this exact prompt's native turn.
        // ACPX otherwise discards it and treats end_turn as successful ordinary prose.
        const air = message.result?._meta?.jetbrains?.air;
        const failure = air?.version === 1 ? air.sessionFailure : undefined;
        if (typedSessionFailures && isRecord(failure) && failure.severity === "error" && typeof failure.title === "string") {
          return [JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603,
            message: failure.title.slice(0, 4000), data: { code: "CODEX_TYPED_SESSION_FAILURE" } } })];
        }
        const usage = promptUsage?.(sessionId, message.result);
        if (hasTokens(usage)) {
          // `size: 0` marks "no context-window report"; Orchestra ignores it for context pressure.
          const window = context.get(sessionId) ?? { used: 0, size: 0 };
          return [JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
            update: { sessionUpdate: "usage_update", used: window.used, size: window.size, _meta: { usage } } } }), line];
        }
      }
      return [line];
    },
  };
}

/** ADR-496: Claude's plan windows by the names Orchestra shows; a week that includes extra usage is still the week. */
const CLAUDE_PLAN_WINDOWS = Object.freeze({
  five_hour: "fiveHour",
  seven_day: "weekly",
  seven_day_overage_included: "weekly",
  seven_day_opus: "weeklyOpus",
  seven_day_sonnet: "weeklySonnet",
  overage: "extraUsage",
});
const CLAUDE_PLAN_STATES = Object.freeze({ allowed: "allowed", allowed_warning: "warning", rejected: "limited" });

/**
 * ADR-496: the plan usage Claude Code put on a usage update (`_claude/rateLimit`, sent only on a Claude plan), reduced to
 * the window it names, how much of it is used, when it resets and whether extra usage is in use. Nothing else is kept.
 */
export function claudePlanUsageReport(meta) {
  const info = isRecord(meta) ? meta["_claude/rateLimit"] : undefined;
  if (!isRecord(info)) return undefined;
  const kind = Object.hasOwn(CLAUDE_PLAN_WINDOWS, info.rateLimitType) ? CLAUDE_PLAN_WINDOWS[info.rateLimitType] : undefined;
  const state = Object.hasOwn(CLAUDE_PLAN_STATES, info.status) ? CLAUDE_PLAN_STATES[info.status] : undefined;
  const usedPercent = planPercent(info.utilization);
  const resetsAt = epochIso(info.resetsAt);
  const extra = [info.isUsingOverage, info.overageInUse].filter((value) => typeof value === "boolean");
  const windows = kind === undefined || (usedPercent === undefined && state === undefined) ? [] : [{
    kind,
    ...(usedPercent === undefined ? {} : { usedPercent }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(state === undefined ? {} : { state }),
  }];
  if (windows.length === 0 && extra.length === 0) return undefined;
  return { windows, ...(extra.length === 0 ? {} : { extraUsageInUse: extra.includes(true) }) };
}

/** A used share as a whole percent: a fraction up to 1, or a percent up to 100. */
function planPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return undefined;
  return Math.min(100, Math.round(value <= 1 ? value * 100 : value));
}

/** Seconds or milliseconds since 1970 as an ISO time. */
function epochIso(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value < 1e12 ? value * 1_000 : value);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() < 10_000 ? date.toISOString() : undefined;
}

/** A finished private tool-shaped line carrying one plan report; the host turns it into a status and forwards nothing else. */
function planUsageLine(sessionId, report, sequence) {
  return JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
    sessionUpdate: "tool_call", toolCallId: `orchestra-plan-usage:${sequence}`, kind: "other", title: "Plan usage", status: "completed",
    rawInput: { orchestraRuntimePhase: "planUsage", planUsage: report } } } });
}

/** Helpers use the adapter's native file tools. The isolated client refuses direct filesystem writes and terminals. */
function helperCapabilities(line, message) {
  if (message?.method !== "initialize" || !isRecord(message.params?.clientCapabilities)) return line;
  const caps = message.params.clientCapabilities;
  caps.terminal = false;
  if (isRecord(caps.fs)) caps.fs.writeTextFile = false;
  return JSON.stringify(message);
}

/** Negotiate only the pinned Codex adapter's supported typed-failure extension, preserving other capabilities. */
function withCodexTypedSessionFailures(line) {
  const message = parse(line);
  if (message?.method !== "initialize" || !isRecord(message.params)) return line;
  const capabilities = isRecord(message.params.clientCapabilities) ? message.params.clientCapabilities : {};
  const meta = isRecord(capabilities._meta) ? capabilities._meta : {};
  const jetbrains = isRecord(meta.jetbrains) ? meta.jetbrains : {};
  const air = isRecord(jetbrains.air) ? jetbrains.air : {};
  return JSON.stringify({ ...message, params: { ...message.params, clientCapabilities: { ...capabilities, _meta: { ...meta,
    jetbrains: { ...jetbrains, air: { ...air, version: 1,
      capabilities: [...new Set([...(Array.isArray(air.capabilities) ? air.capabilities : []), "sessionFailure"])] } } } } } });
}

/** Read every thread's latest totals written by this adapter's app-server shim; absent or unreadable means unknown. */
function readCodexThreads(usageFile) {
  if (typeof usageFile !== "string" || usageFile.length === 0) return undefined;
  try {
    const threads = JSON.parse(readFileSync(usageFile, "utf8"))?.threads;
    return isRecord(threads) ? Object.fromEntries(Object.entries(threads).filter(([, value]) => isRecord(value))) : undefined;
  } catch {
    return undefined;
  }
}

/** Add two usage increments field by field; an absent increment adds nothing. */
function addUsage(left, right) {
  if (right === undefined) return left;
  if (left === undefined) return right;
  return Object.fromEntries([...new Set([...Object.keys(left), ...Object.keys(right)])]
    .map((field) => [field, (left[field] ?? 0) + (right[field] ?? 0)]));
}

/** Parse one JSON-RPC line; non-JSON output is not ours to interpret. */
function parse(line) {
  try {
    const value = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Require a plain object. */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
