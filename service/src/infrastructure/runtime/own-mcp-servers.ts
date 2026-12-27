/**
 * Lists the MCP servers in each agent's own user settings, so first start can show what is already on this computer.
 *
 * Reads happen only when asked for and cover user-level files, never project folders. Only server names leave this
 * module: the files also hold commands, addresses and secrets. Agents still load their own servers themselves.
 */
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import type { OwnMcpServer, OwnMcpServerAgent, OwnMcpServerInventory, OwnMcpServersPort } from "../../ports/index.js";
import { openCodeOwnConfigDirectory } from "./managed-acp-runtime-host.js";

/** Claude Code keeps session history beside its servers, so its file can be large. Protects memory, not a preference. */
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
const MAX_SERVERS_PER_AGENT = 64;
const MAX_NAME_LENGTH = 128;

type Environment = Readonly<Record<string, string | undefined>>;

/** Read user-level MCP server names for Claude Code, Codex, GitHub Copilot and OpenCode. */
export class LocalOwnMcpServers implements OwnMcpServersPort {
  readonly #environment: Environment;

  /** Keep the environment that names the home and settings folders; nothing is read until `list`. */
  constructor(environment: Environment) {
    this.#environment = environment;
  }

  /** Read every agent's settings independently: a missing file means no servers, a broken one is reported as unreadable. */
  async list(): Promise<OwnMcpServerInventory> {
    const servers: OwnMcpServer[] = [];
    const unreadable: OwnMcpServerAgent[] = [];
    const observed = await Promise.all(settingsFiles(this.#environment).map(async ({ agent, files, read }) => {
      // Later files replace earlier entries, as OpenCode merges its own.
      const names = new Map<string, boolean>();
      let failed = false;
      for (const file of files) {
        try {
          const text = await readSettings(file);
          if (text !== undefined) for (const [name, enabled] of read(text)) names.set(name, enabled);
        } catch { failed = true; }
      }
      return { agent, failed, names: [...names].filter(([name, enabled]) => enabled && displayable(name)).map(([name]) => name) };
    }));
    for (const { agent, failed, names } of observed) {
      if (failed) unreadable.push(agent);
      servers.push(...names.slice(0, MAX_SERVERS_PER_AGENT).map((name) => ({ agent, name })));
    }
    return { servers, unreadable };
  }
}

/** Resolve each agent's documented user settings, honoring the variable that moves its folder. */
function settingsFiles(environment: Environment): readonly {
  readonly agent: OwnMcpServerAgent;
  readonly files: readonly string[];
  readonly read: (text: string) => Iterable<readonly [string, boolean]>;
}[] {
  const folder = (name: string): string | undefined => {
    const value = environment[name]?.trim();
    return value !== undefined && isAbsolute(value) ? value : undefined;
  };
  const home = folder("USERPROFILE") ?? folder("HOME");
  const within = (base: string | undefined, ...names: string[]) => base === undefined ? [] : names.map((name) => join(base, name));
  const inHome = (name: string) => home === undefined ? undefined : join(home, name);
  return [
    { agent: "claude-code-cli", files: within(folder("CLAUDE_CONFIG_DIR") ?? home, ".claude.json"),
      read: (text) => entries(parseSettings(text)["mcpServers"]) },
    { agent: "codex-cli", files: within(folder("CODEX_HOME") ?? inHome(".codex"), "config.toml"), read: codexServers },
    { agent: "github-copilot-cli", files: within(folder("COPILOT_HOME") ?? inHome(".copilot"), "mcp-config.json"),
      read: (text) => entries(parseSettings(text)["mcpServers"]) },
    { agent: "opencode", files: within(openCodeOwnConfigDirectory(environment), "config.json", "opencode.json", "opencode.jsonc"),
      read: openCodeServers },
  ];
}

/** Read one bounded settings file; undefined when it does not exist, an error when it cannot be used. */
async function readSettings(file: string): Promise<string | undefined> {
  let handle;
  try { handle = await open(file, "r"); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size > MAX_SETTINGS_BYTES) throw new Error("OWN_MCP_SETTINGS_TOO_LARGE");
    return (await handle.readFile("utf8")).replace(/^\uFEFF/u, "");
  } finally { await handle.close(); }
}

/** Server names with their enabled state; an entry can be switched off with either spelling. */
function entries(value: unknown): readonly (readonly [string, boolean])[] {
  return isRecord(value) ? Object.entries(value).flatMap(([name, server]) => isRecord(server)
    ? [[name, server["enabled"] !== false && server["disabled"] !== true] as const] : []) : [];
}

/** OpenCode groups servers under `mcp.servers`; its earlier format lists them directly under `mcp`. */
function openCodeServers(text: string): readonly (readonly [string, boolean])[] {
  const mcp = parseSettings(text)["mcp"];
  if (!isRecord(mcp)) return [];
  const { servers, timeout: _timeout, ...direct } = mcp;
  return [...entries(direct), ...entries(servers)];
}

/**
 * Read `[mcp_servers.<name>]` table headers and their `enabled` key from Codex's config.toml. This is deliberately not a
 * TOML parser: names are for display only, and Codex reads its own file when it runs. Sub-tables such as
 * `[mcp_servers.<name>.env]` name the same server and never change whether it is enabled.
 */
function codexServers(text: string): Iterable<readonly [string, boolean]> {
  const servers = new Map<string, boolean>();
  let current: string | undefined;
  let multiline: string | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    // Text inside a multi-line string can look like a header.
    if (multiline !== undefined) {
      if (line.includes(multiline)) multiline = undefined;
      continue;
    }
    const opening = /^[^#]*?=\s*("""|''')/u.exec(line);
    if (opening !== null) {
      if (!line.slice(opening[0].length).includes(opening[1]!)) multiline = opening[1];
      continue;
    }
    if (line.startsWith("[")) {
      const header = /^\[\s*mcp_servers\s*\.\s*(?:"([^"\\]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(\.[^\]]*)?\]/u.exec(line);
      const name = header?.[1] ?? header?.[2] ?? header?.[3];
      if (name !== undefined && !servers.has(name)) servers.set(name, true);
      current = header?.[4] === undefined ? name : undefined;
    } else if (current !== undefined && /^enabled\s*=\s*false\b/u.test(line)) servers.set(current, false);
  }
  return servers;
}

/** Parse JSON that may carry comments and trailing commas; strings are kept whole. */
function parseSettings(text: string): Record<string, unknown> {
  if (text.trim() === "") return {};
  let value: unknown;
  try { value = JSON.parse(text); }
  catch {
    const withoutComments = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (part) => part.startsWith("\"") ? part : "");
    value = JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/gu, (part) => part === "," ? "" : part));
  }
  if (!isRecord(value)) throw new Error("OWN_MCP_SETTINGS_INVALID");
  return value;
}

/** A name short enough to show, without control characters. */
function displayable(name: string): boolean {
  return name.trim() !== "" && name.length <= MAX_NAME_LENGTH && !/\p{C}/u.test(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
