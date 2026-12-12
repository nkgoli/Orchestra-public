/** Configure Copilot's headless ACP process and HTTP MCP catalog through its startup interface. */

import { blockedMcpServers } from "./acp-adapter-profiles.js";

/** Treat blank optional settings as absent before constructing process arguments. */
function optionalText(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/** Encode an admitted optional setting as one argv element, without shell interpolation. */
function optionalFlag(name, value) {
  const selected = optionalText(value);
  return selected === undefined ? [] : [`${name}=${selected}`];
}

/**
 * Fixed, non-interactive startup contract for GitHub Copilot's ACP server. ADR-410: Copilot keeps its built-in
 * servers and the person's MCP configuration beside Orchestra's catalog, and switches off each server the project
 * blocks (ADR-346), never one of Orchestra's.
 */
export function copilotAdapterArguments(
  environment,
  mcpConfigPath,
  runtimeServerNames = [],
) {
  const analysisOnly = environment.ORCHESTRA_ACP_ANALYSIS_ONLY === "1";
  const helper = environment.ORCHESTRA_ACP_TASK_HELPER === "1";
  const allowedTools = [
    ...new Set(["orchestra", ...runtimeServerNames]),
  ].sort();
  const disabled = blockedMcpServers(environment).filter((name) => !allowedTools.includes(name));
  return [
    "--acp",
    "--stdio",
    "--no-auto-update",
    "--no-ask-user",
    "--no-color",
    // Copilot treats an empty --available-tools as no filter. Its sole allowed name is disabled by --no-ask-user.
    ...(analysisOnly ? ["--disable-builtin-mcps", "--no-custom-instructions", "--available-tools=ask_user",
      "--deny-tool=shell", "--deny-tool=write", "--deny-tool=url"] : helper ?
      ["--disable-builtin-mcps", "--no-custom-instructions", "--deny-tool=shell", "--deny-tool=url",
        environment.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readWrite"
          ? "--available-tools=view,glob,grep,edit,create" : "--available-tools=view,glob,grep"]
      : allowedTools.map((name) => `--allow-tool=${name}`)),
    ...disabled.map((name) => `--disable-mcp-server=${name}`),
    ...(analysisOnly || helper || optionalText(mcpConfigPath) === undefined
      ? []
      : [`--additional-mcp-config=@${mcpConfigPath}`]),
    ...optionalFlag("--model", environment.ORCHESTRA_ACP_MODEL),
    ...optionalFlag(
      "--reasoning-effort",
      environment.ORCHESTRA_ACP_REASONING_EFFORT,
    ),
  ];
}

/**
 * Copilot 1.0.x accepts MCP servers at ACP session creation but does not
 * project those tools into the model session. Its documented startup config
 * does. The file holds only short-lived loopback capabilities, never upstream
 * API keys. Its lifecycle belongs to the supervised runtime host.
 */
export function copilotMcpConfiguration(server, runtimeServers = []) {
  return {
    mcpServers: Object.fromEntries(
      [server, ...runtimeServers].map((entry) => {
        if (entry.type !== "http") throw new Error("MCP_HTTP_REQUIRED");
        return [
          entry.name,
          {
            type: "http",
            url: entry.url,
            tools: ["*"],
            headers: Object.fromEntries(
              entry.headers.map((header) => [header.name, header.value]),
            ),
          },
        ];
      }),
    ),
  };
}
