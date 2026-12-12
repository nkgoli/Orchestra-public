/** Build one isolated OpenCode configuration path for HTTP model providers, using the loopback credential proxy and explicitly admitted workspace roots. */

import { readFileSync } from "node:fs";
import path from "node:path";
import { blockedMcpServers } from "./acp-adapter-profiles.js";
import {
  OPEN_CODE_PROVIDERS,
  isOpenCodeProvider,
} from "./open-code-providers.js";
import { runtimeLimits } from "./runtime-limits.js";
import { mcpNativeDeadlineMs } from "./mcp-deadline.js";

const MIN_CONTEXT_TOKENS = 1;
const MAX_EXTERNAL_WRITABLE_DIRECTORIES = 8;
/** ADR-410: the most own servers, and the largest configuration file, the host takes from OpenCode's own configuration. */
const MAX_OWN_MCP_SERVERS = 32;
const MAX_OWN_CONFIG_BYTES = 256 * 1024;

/**
 * --pure disables our bundled guard too. Exclude ambient code/config instead. ADR-410: the MCP servers OpenCode's own
 * configuration names come back, and so do its web tools. Returns the names of the own servers it added.
 */
export function configureIsolatedOpenCode(environment, cwd, catalogNames = new Set(), catalogServers = []) {
  environment.OPENCODE_PURE = "0";
  environment.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
  environment.OPENCODE_DISABLE_DEFAULT_PLUGINS = "true";
  environment.OPENCODE_DISABLE_EXTERNAL_SKILLS = "true";
  environment.OPENCODE_DISABLE_CLAUDE_CODE = "true";
  const config = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
  if (environment.ORCHESTRA_ACP_ANALYSIS_ONLY === "1" || environment.ORCHESTRA_ACP_TASK_HELPER === "1") {
    // Keep provider routing and its authentication. Do not even read personal/project MCP configuration.
    delete environment.OPENCODE_ENABLE_EXA;
    delete config.mcp.servers;
    config.skills = [];
    config.instructions = [];
    if (environment.ORCHESTRA_ACP_ANALYSIS_ONLY === "1") {
      config.permissions = [{ action: "*", resource: "*", effect: "deny" }];
      for (const provider of Object.values(config.providers)) {
        for (const model of Object.values(provider.models)) model.capabilities.tools = false;
      }
    } else {
      config.permissions = ["websearch", "webfetch", "execute", "shell", "bash", "task"]
        .map(action => ({ action, resource: "*", effect: "deny" }));
    }
    environment.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
    return [];
  }
  // ADR-410: OpenCode offers web search for other providers than its own only when this is on; Exa needs no key.
  environment.OPENCODE_ENABLE_EXA = "1";
  const own = ownMcpServers(environment, cwd, catalogNames);
  // Native ACP additions replace the server after the first tool round, losing direct exposure. Give the exact
  // admitted HTTP catalog through startup configuration instead, keeping its short-lived headers in this process.
  const catalog = Object.fromEntries(catalogServers.filter((server) => server.type === "http" && catalogNames.has(server.name))
    .map(({ name, url, headers = [] }) => [name, { type: "remote", url,
      headers: Object.fromEntries(headers.map(({ name: header, value }) => [header, value])), oauth: false, codemode: false }]));
  if (Object.keys(own).length > 0 || Object.keys(catalog).length > 0)
    config.mcp.servers = { ...own, ...(config.mcp.servers ?? {}), ...catalog };
  if (environment.ORCHESTRA_ACP_WORKSPACE_ACCESS !== "readWrite") {
    config.permissions.push(
      { action: "edit", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
    );
  }
  const readable = JSON.parse(
    environment.ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES ?? "[]",
  );
  // Ordered V2 rules keep the default denial before every exact read/write grant.
  config.permissions.push(...externalDirectoryPermissions(readable).slice(1));
  // ADR-400: the standing instructions the host adopted join OpenCode's system prompt beside the workspace rules.
  const standing = environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
  config.instructions = [path.join(cwd, "AGENTS.md"), ...(typeof standing === "string" && path.isAbsolute(standing) ? [standing] : [])];
  config.skills = JSON.parse(environment.ORCHESTRA_ACP_SKILL_PATHS ?? "[]");
  environment.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  return Object.keys(own);
}

/**
 * ADR-410: the MCP servers OpenCode's own configuration names, the person's and then the project's, a later file's
 * entry replacing an earlier one as in OpenCode. Only well-formed local and remote servers are taken; a blocked server
 * (ADR-346) and a name Orchestra's catalog uses are left out, and a file that cannot be read adds nothing.
 */
function ownMcpServers(environment, cwd, catalogNames) {
  const personal = environment.ORCHESTRA_OPENCODE_OWN_CONFIG_DIR;
  const files = [
    ...(typeof personal === "string" && path.isAbsolute(personal)
      ? ["config.json", "opencode.json", "opencode.jsonc"].map((name) => path.join(personal, name)) : []),
    ...["opencode.json", "opencode.jsonc"].map((name) => path.join(cwd, name)),
    ...["opencode.json", "opencode.jsonc"].map((name) => path.join(cwd, ".opencode", name)),
  ];
  const blocked = new Set(blockedMcpServers(environment));
  // OpenCode names a server's tools by its sanitized name, so a name that spells like a catalog server's is left out too.
  const reserved = new Set([...catalogNames].map(sanitizedMcpName));
  const servers = {};
  for (const file of files) {
    const mcp = readOwnConfig(file)?.mcp;
    if (!isRecord(mcp)) continue;
    // V2 groups entries under servers; read existing V1 files too, without importing other configuration.
    const entries = { ...Object.fromEntries(Object.entries(mcp).filter(([name]) => name !== "servers" && name !== "timeout")),
      ...(isRecord(mcp.servers) ? mcp.servers : {}) };
    for (const [name, value] of Object.entries(entries)) {
      if (name.length === 0 || name.length > 128 || reserved.has(sanitizedMcpName(name)) || blocked.has(name) || blocked.has(sanitizedMcpName(name))) continue;
      if (isRecord(value) && Object.keys(value).length === 1 && (value.enabled === false || value.disabled === true)) { delete servers[name]; continue; }
      const server = ownMcpServer(value);
      if (server !== undefined) servers[name] = anchoredFileReferences(server, path.dirname(file));
    }
  }
  return Object.fromEntries(Object.entries(servers).slice(0, MAX_OWN_MCP_SERVERS));
}

/**
 * OpenCode resolves a relative `{file:}` reference against the file that holds it, and one in Orchestra's configuration
 * against the workspace, so a reference taken from a configuration file is anchored to that file's folder.
 */
function anchoredFileReferences(value, directory) {
  if (typeof value === "string") {
    return value.replace(/\{file:([^}]+)\}/gu, (reference, target) =>
      path.isAbsolute(target) || target.startsWith("~") ? reference : `{file:${path.join(directory, target)}}`);
  }
  if (Array.isArray(value)) return value.map((entry) => anchoredFileReferences(entry, directory));
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, anchoredFileReferences(entry, directory)]))
    : value;
}

/** Read one OpenCode configuration file, with its comments and trailing commas; undefined when absent or unreadable. */
function readOwnConfig(file) {
  try {
    const text = readFileSync(file, "utf8");
    return Buffer.byteLength(text, "utf8") > MAX_OWN_CONFIG_BYTES ? undefined : parseJsonc(text);
  } catch {
    return undefined;
  }
}

/** Parse JSON that may carry comments and trailing commas, as OpenCode reads it; undefined when it is not JSON. */
export function parseJsonc(text) {
  let json = "";
  let inString = false;
  for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      json += character;
      if (character === "\\") json += text[++index] ?? "";
      else if (character === "\"") inString = false;
    } else if (character === "\"") {
      inString = true;
      json += character;
    } else if (character === "/" && text[index + 1] === "/") {
      while (index + 1 < text.length && text[index + 1] !== "\n") index++;
    } else if (character === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) return undefined;
      index = end + 1;
    } else if (character === "}" || character === "]") {
      json = json.replace(/,\s*$/u, "") + character;
    } else {
      json += character;
    }
  }
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** Admit only known local/remote MCP fields, converting supported V1 spelling to V2. */
function ownMcpServer(value) {
  if (!isRecord(value)) return undefined;
  const only = (keys) => Object.keys(value).every((key) => keys.includes(key));
  const strings = (record) => record === undefined || (isRecord(record) && Object.values(record).every((entry) => typeof entry === "string"));
  const timeout = value.timeout === undefined ? undefined : ownMcpTimeout(value.timeout);
  const common = (value.enabled === undefined || typeof value.enabled === "boolean") &&
    (value.disabled === undefined || typeof value.disabled === "boolean") &&
    (value.codemode === undefined || typeof value.codemode === "boolean") &&
    (value.protocol === undefined || ["legacy", "auto", "2026-07-28"].includes(value.protocol)) &&
    (value.timeout === undefined || timeout !== undefined);
  const fields = ["type", "enabled", "disabled", "timeout", "codemode", "protocol"];
  const converted = () => ({
    ...Object.fromEntries(Object.entries(value).filter(([key]) => !["enabled", "timeout", "oauth", "codemode"].includes(key))),
    ...(value.disabled !== undefined ? { disabled: value.disabled } : value.enabled === undefined ? {} : { disabled: !value.enabled }),
    ...(timeout === undefined ? {} : { timeout }),
    // Direct tools preserve the admitted execution path; Code Mode is deliberately disabled.
    codemode: false,
  });
  if (value.type === "local") {
    return only([...fields, "command", "cwd", "environment"]) && common &&
      Array.isArray(value.command) && value.command.length > 0 && value.command.every((part) => typeof part === "string" && part.length > 0) &&
      (value.cwd === undefined || typeof value.cwd === "string") && strings(value.environment) ? converted() : undefined;
  }
  if (value.type === "remote") {
    const oauth = value.oauth === undefined ? undefined : ownMcpOAuth(value.oauth);
    return only([...fields, "url", "headers", "oauth"]) && common &&
      typeof value.url === "string" && value.url.length > 0 && strings(value.headers) &&
      (value.oauth === undefined || oauth !== undefined) ? { ...converted(), ...(oauth === undefined ? {} : { oauth }) } : undefined;
  }
  return undefined;
}

/** Legacy MCP timeout applied to catalog and calls; V2 names each deadline separately. */
function ownMcpTimeout(value) {
  if (Number.isSafeInteger(value) && value > 0) return { catalog: value, execution: value };
  if (!isRecord(value) || !Object.keys(value).every((key) => ["startup", "catalog", "execution"].includes(key)) ||
    !Object.values(value).every((entry) => Number.isSafeInteger(entry) && entry > 0)) return undefined;
  return value;
}

/** Preserve admitted OAuth settings while normalizing old camel-case keys. */
function ownMcpOAuth(value) {
  if (value === false) return false;
  if (!isRecord(value)) return undefined;
  const aliases = { clientId: "client_id", clientSecret: "client_secret", callbackPort: "callback_port", redirectUri: "redirect_uri" };
  const converted = {};
  for (const [key, entry] of Object.entries(value)) {
    const field = aliases[key] ?? key;
    if (field === "callback_port" ? !Number.isSafeInteger(entry) || entry < 1 || entry > 65535 :
      !["client_id", "client_secret", "redirect_uri", "scope", "auth_server_metadata_url"].includes(field) || typeof entry !== "string") return undefined;
    converted[field] = entry;
  }
  return converted;
}

/** OpenCode's spelling of an MCP server name in its tool names: every other character becomes an underscore. */
export function sanitizedMcpName(name) {
  return name.replace(/[^a-zA-Z0-9_-]/gu, "_");
}

/** Require a plain object. */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** All OpenAI-compatible providers use this one ACP configuration path. */
export function createOpenCodeConfig({
  provider,
  model,
  baseUrl,
  contextWindowTokens,
  maxOutputTokens,
  routeToken,
  imageInput = false,
  reasoningField,
  additionalWritableDirectories = [],
}) {
  if (!isOpenCodeProvider(provider))
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_INVALID");
  const descriptor = OPEN_CODE_PROVIDERS[provider];
  if (descriptor.tokenRequired && routeToken === undefined)
    throw new Error("ACP_RUNTIME_PROVIDER_ROUTE_TOKEN_INVALID");
  const config = createLocalOpenAiOpenCodeConfig({
    providerId: provider,
    providerName: descriptor.name,
    model,
    baseUrl,
    contextWindowTokens,
    additionalWritableDirectories,
    ...(routeToken === undefined
      ? {}
      : { apiKey: validatedRuntimeToken(routeToken) }),
    maxOutputTokens:
      maxOutputTokens ?? descriptor.maxOutputTokens ?? runtimeLimits().modelOutputTokens,
    temperature: descriptor.temperature,
    imageInput,
    reasoningField,
  });
  return config;
}

/** Pin both primary and small-model routes to the selected provider, disable ambient sharing and attach the workspace guard. */
function createLocalOpenAiOpenCodeConfig({
  providerId,
  providerName,
  model,
  baseUrl,
  contextWindowTokens,
  additionalWritableDirectories,
  apiKey,
  temperature,
  maxOutputTokens = runtimeLimits().modelOutputTokens,
  minimumContextTokens = MIN_CONTEXT_TOKENS,
  imageInput = false,
  reasoningField,
}) {
  validateProvider(providerId, providerName);
  validateModel(model);
  if (typeof imageInput !== "boolean")
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_IMAGE_CAPABILITY_INVALID");
  if (reasoningField !== undefined && reasoningField !== "reasoning_content")
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_REASONING_FIELD_INVALID");
  const endpoint = validateBaseUrl(baseUrl);
  const contextLimit = contextWindowTokens ?? runtimeLimits().assumedContextWindowTokens;
  validateContextWindow(contextLimit, minimumContextTokens);
  validateContextWindow(maxOutputTokens, 1);
  const externalDirectoryPermission = externalDirectoryPermissions(
    additionalWritableDirectories,
  );
  return {
    $schema: "https://opencode.ai/config.json",
    update: "disable",
    share: "disabled",
    default_agent: "build",
    // ACP /compact retains the current turn's results. Orchestra bounds one
    // compaction/continuation cycle; disable OpenCode's separate overflow loop.
    compaction: { auto: false },
    plugins: [
      "-opencode.provider.*",
      new URL("./opencode-workspace-boundary/", import.meta.url).href,
    ],
    permissions: [
      ...externalDirectoryPermission,
      // ADR-410: OpenCode's own web tools come before Orchestra's bundled browser.
      { action: "webfetch", resource: "*", effect: "allow" },
      { action: "websearch", resource: "*", effect: "allow" },
      // Native tools pass through Orchestra's workspace and shell hooks; Code Mode must not bypass them.
      { action: "execute", resource: "*", effect: "deny" },
    ],
    mcp: { timeout: { catalog: runtimeLimits().toolCallMs, execution: mcpNativeDeadlineMs(runtimeLimits().toolCallMs) } },
    providers: {
      [providerId]: {
        package: "@opencode/ai/providers/openai-compatible",
        name: providerName,
        settings: {
          baseURL: endpoint,
          ...(apiKey === undefined ? {} : { apiKey }),
        },
        models: {
          [model]: {
            name: model,
            ...(reasoningField === undefined ? {} : { compatibility: { reasoningField } }),
            capabilities: {
              tools: true,
              input: imageInput ? ["text", "image"] : ["text"],
              output: ["text"],
            },
            limit: {
              context: contextLimit,
              output: Math.min(maxOutputTokens, Math.floor(contextLimit / 4)),
            },
            ...(temperature === undefined ? {} : { body: { temperature } }),
          },
        },
      },
    },
    model: `${providerId}/${model}`,
    agents: { title: { model: `${providerId}/${model}` } },
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: providerId, effect: "allow" },
    ],
  };
}

/** Accept only the ephemeral proxy route-token shape, never an upstream account key. */
function validatedRuntimeToken(value) {
  if (!/^provider-adapter-[0-9a-f-]{36}$/u.test(value))
    throw new Error("ACP_RUNTIME_PROVIDER_ROUTE_TOKEN_INVALID");
  return value;
}

/** Bound the provider key and display name before using them in configuration. */
function validateProvider(providerId, providerName) {
  if (
    !/^[a-z][a-z0-9-]{0,31}$/u.test(providerId) ||
    typeof providerName !== "string" ||
    providerName.length === 0 ||
    providerName.length > 64
  ) {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_INVALID");
  }
}

/** Deny unlisted external directories and allow only concrete, bounded absolute roots. */
function externalDirectoryPermissions(values) {
  if (
    !Array.isArray(values) ||
    values.length > MAX_EXTERNAL_WRITABLE_DIRECTORIES
  ) {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_WRITE_ROOT_INVALID");
  }
  const directories = [
    ...new Set(
      values.map((value) => {
        if (
          typeof value !== "string" ||
          value.length === 0 ||
          value.length > 4_096 ||
          value.includes("\0") ||
          /[*?]/u.test(value) ||
          !path.isAbsolute(value)
        ) {
          throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_WRITE_ROOT_INVALID");
        }
        return path.resolve(value);
      }),
    ),
  ];
  return [
    { action: "external_directory", resource: "*", effect: "deny" },
    ...directories.map((directory) => ({ action: "external_directory", resource: path.join(directory, "*"), effect: "allow" })),
  ];
}

/** Require a bounded model identity without rewriting provider-owned aliases. */
function validateModel(model) {
  if (
    typeof model !== "string" ||
    !/^[A-Za-z0-9~][A-Za-z0-9._:/~-]{0,127}$/u.test(model)
  ) {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_MODEL_INVALID");
  }
}

/** Require the credential proxy's IPv4 loopback /v1 route with no embedded credentials, query or fragment. */
function validateBaseUrl(value) {
  const baseUrl = new URL(value);
  if (
    baseUrl.protocol !== "http:" ||
    baseUrl.hostname !== "127.0.0.1" ||
    baseUrl.username !== "" ||
    baseUrl.password !== "" ||
    !/^\/v1\/?$/u.test(baseUrl.pathname) ||
    baseUrl.search !== "" ||
    baseUrl.hash !== ""
  ) {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_ENDPOINT_INVALID");
  }
  return baseUrl.toString().replace(/\/$/u, "");
}

/** Validate a safely representable token limit against the caller's minimum. */
function validateContextWindow(value, minimum = MIN_CONTEXT_TOKENS) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_CONTEXT_INVALID");
  }
}
