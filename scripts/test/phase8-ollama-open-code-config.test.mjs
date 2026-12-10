// Verifies Ollama discovery produces bounded OpenCode configuration without inventing models or credentials.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { configureIsolatedOpenCode, createOpenCodeConfig, parseJsonc, sanitizedMcpName } from "../../integrations/acp/runtime-host/open-code-config.js";

test("FR-RUNTIME-007: OpenCode receives the exact user-provided Ollama model and context", () => {
  const cloud = createOpenCodeConfig({ provider: "ollama", model: "gpt-oss:120b-cloud", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: null });
  assert.equal(cloud.model, "ollama/gpt-oss:120b-cloud");
  assert.equal(cloud.agents.title.model, cloud.model);
  assert.deepEqual(cloud.plugins.slice(1).map(value => new URL(value).pathname.split("/").slice(-2).join("/")), ["opencode-workspace-boundary/"], "V2 loads managed plugins from directories, not script files");
  assert.deepEqual(cloud.policies, [
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "ollama", effect: "allow" },
  ]);
  assert.deepEqual(Object.keys(cloud.providers.ollama.models), ["gpt-oss:120b-cloud"]);
  // ADR-261: an unreported context window uses the 250K working limit so OpenCode still compacts.
  assert.deepEqual(cloud.providers.ollama.models["gpt-oss:120b-cloud"].limit, { context: 250_000, output: 32_000 });
  assert.deepEqual(cloud.permissions.find(rule => rule.action === "execute"), { action: "execute", resource: "*", effect: "deny" });
  assert.deepEqual(cloud.mcp.timeout, { catalog: 120_000, execution: 130_000 });
  assert.equal(cloud.providers.ollama.package, "@opencode/ai/providers/openai-compatible");
  assert.deepEqual(cloud.providers.ollama.models["gpt-oss:120b-cloud"].capabilities, { tools: true, input: ["text"], output: ["text"] });
  assert.deepEqual(cloud.providers.ollama.models["gpt-oss:120b-cloud"].body, { temperature: 0 });
  assert.deepEqual(createOpenCodeConfig({ provider: "ollama", model: "small:latest", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: 2048 }).providers.ollama.models["small:latest"].limit, { context: 2048, output: 512 });
  const writableOutput = resolve("managed-output", "staging", "attempt-1");
  const config = createOpenCodeConfig({ provider: "ollama",
    model: "user-qwen:latest",
    baseUrl: "http://127.0.0.1:11434/v1",
    contextWindowTokens: 131_072,
    additionalWritableDirectories: [writableOutput],
  });
  const model = config.providers.ollama.models["user-qwen:latest"];
  assert.deepEqual(model.limit, { context: 131_072, output: 32_000 });
  assert.equal(config.providers.ollama.settings.baseURL, "http://127.0.0.1:11434/v1");
  assert.equal(config.model, "ollama/user-qwen:latest");
  assert.deepEqual(config.permissions.filter(rule => rule.action === "external_directory"), [
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "external_directory", resource: join(writableOutput, "*"), effect: "allow" },
  ]);
  // ADR-410: OpenCode reads and searches the web with its own tools first.
  assert.equal(permissionEffect(config, "webfetch"), "allow");
  assert.equal(permissionEffect(config, "websearch"), "allow");
});

test("P8-75/FR-RUNTIME-004/005: OpenCode admits only exact validated external output roots", () => {
  const root = resolve("managed-output", "staging", "attempt-1");
  const duplicate = join(root, ".");
  const config = createOpenCodeConfig({ provider: "ollama",
    model: "user-model:latest",
    baseUrl: "http://127.0.0.1:11434/v1",
    contextWindowTokens: 32_768,
    additionalWritableDirectories: [root, duplicate],
  });
  assert.deepEqual(config.permissions.filter(rule => rule.action === "external_directory"), [
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "external_directory", resource: join(root, "*"), effect: "allow" },
  ]);
  const readRoot = resolve("read-only-reference");
  const environment = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES: JSON.stringify([readRoot]) };
  configureIsolatedOpenCode(environment, resolve("workspace"));
  const isolated = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
  assert.equal(permissionEffect(isolated, "edit"), "deny");
  assert.equal(permissionEffect(isolated, "shell"), "deny");
  assert.equal(permissionEffect(isolated, "execute"), "deny");
  assert.ok(isolated.permissions.some(rule => rule.action === "external_directory" && rule.resource === join(readRoot, "*") && rule.effect === "allow"));
  assert.ok(isolated.permissions.some(rule => rule.action === "external_directory" && rule.resource === join(root, "*") && rule.effect === "allow"));
  const writable = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite" };
  configureIsolatedOpenCode(writable, resolve("workspace"));
  assert.equal(permissionEffect(JSON.parse(writable.OPENCODE_CONFIG_CONTENT), "edit"), undefined);
  assert.equal(permissionEffect(JSON.parse(writable.OPENCODE_CONFIG_CONTENT), "shell"), undefined);
  assert.throws(
    () => createOpenCodeConfig({ provider: "ollama",
      model: "user-model:latest",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindowTokens: 32_768,
      additionalWritableDirectories: ["relative-output"],
    }),
    /WRITE_ROOT_INVALID/u,
  );
  assert.throws(
    () => createOpenCodeConfig({ provider: "ollama",
      model: "user-model:latest",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindowTokens: 32_768,
      additionalWritableDirectories: [`${root}*`],
    }),
    /WRITE_ROOT_INVALID/u,
  );
});

test("FR-RUNTIME-003/009: large user-model contexts keep bounded output reserve", () => {
  const config = createOpenCodeConfig({ provider: "ollama",
    model: "user-model:latest",
    baseUrl: "http://127.0.0.1:11434/v1/",
    contextWindowTokens: 262_144,
  });
  assert.deepEqual(
    config.providers.ollama.models["user-model:latest"].limit,
    { context: 262_144, output: 32_000 },
  );
});

test("P8-63/FR-RUNTIME-009: invalid numeric context and non-loopback routes fail closed", () => {
  assert.throws(
    () => createOpenCodeConfig({ provider: "ollama",
      model: "qwen3.8:latest",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindowTokens: 0,
    }),
    /CONTEXT_INVALID/u,
  );
  assert.throws(
    () => createOpenCodeConfig({ provider: "ollama",
      model: "qwen3.8:latest",
      baseUrl: "http://192.168.1.4:11434/v1",
      contextWindowTokens: 16_384,
    }),
    /ENDPOINT_INVALID/u,
  );
});

/** An isolated OpenCode environment for one Ollama model, as the runtime host prepares it. */
function openCodeEnvironment(extra = {}) {
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(createOpenCodeConfig({ provider: "ollama", model: "own-tools:latest",
    baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: 32_768 })), ...extra };
}

test("ADR-410/FR-TOOL-004: OpenCode adds the MCP servers its own configuration names, and nothing else from it", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-opencode-own-"));
  try {
    const personal = join(root, "config", "opencode"), workspace = join(root, "workspace"), empty = join(root, "empty");
    await mkdir(personal, { recursive: true });
    await mkdir(join(workspace, ".opencode"), { recursive: true });
    await mkdir(empty);
    await writeFile(join(personal, "config.json"), JSON.stringify({
      mcp: {
        notes: { type: "local", command: ["notes-mcp", "--stdio"], environment: { NOTES_TOKEN: "{env:NOTES_TOKEN}" }, timeout: 5000 },
        replaced: { type: "remote", url: "https://personal.example/mcp" },
        dropped: { type: "local", command: ["dropped-mcp"] },
      },
      provider: { other: { options: { baseURL: "https://provider.example/v1" } } }, model: "other/model",
      plugin: ["ambient-plugin"], agent: { build: { prompt: "ambient" } }, permission: { bash: "allow", edit: "allow" },
    }));
    await writeFile(join(personal, "opencode.jsonc"), `\uFEFF// The person's own servers
{
  "mcp": {
    /* a remote server whose key sits in a file next to this one */
    "search": { "type": "remote", "url": "https://search.example/mcp", "headers": { "Authorization": "Bearer {file:./search-key.txt}" }, },
    "absolute": { "type": "remote", "url": "https://absolute.example/mcp", "headers": { "X-Key": "{file:/keys/absolute.txt}" }, "oauth": { "clientId": "id" } },
  },
}`);
    await writeFile(join(workspace, "opencode.json"), JSON.stringify({ mcp: {
      replaced: { type: "remote", url: "https://project.example/mcp", oauth: false },
      dropped: { enabled: false },
      orchestra: { type: "remote", url: "https://shadow.example/mcp" },
      mcp_bundled_playwright: { type: "local", command: ["shadow"] },
      "blocked server": { type: "local", command: ["blocked"] },
      malformed: { type: "local", command: "not-an-array" },
      unknownKey: { type: "remote", url: "https://extra.example/mcp", shell: "anything" },
      emptyCommand: { type: "local", command: [] },
      "": { type: "remote", url: "https://empty.example/mcp" },
    } }));
    await writeFile(join(workspace, ".opencode", "opencode.jsonc"), "{ this is not JSON");
    await writeFile(join(workspace, ".opencode", "opencode.json"), JSON.stringify({ mcp: { servers: {
      native: { type: "local", command: ["native-mcp"], disabled: false,
        timeout: { startup: 1000, catalog: 2000, execution: 3000 } },
      nativeOAuth: { type: "remote", url: "https://native.example/mcp",
        oauth: { client_id: "native-id", callback_port: 19191 } },
      orchestra: { type: "remote", url: "https://shadow.example/mcp" },
      "blocked server": { type: "local", command: ["blocked"] },
      badNative: { type: "local", command: ["bad"], timeout: { execution: "3000" } },
    } } }));
    const catalog = new Set(["orchestra", "mcp_bundled_playwright"]);
    const environment = openCodeEnvironment({ ORCHESTRA_OPENCODE_OWN_CONFIG_DIR: personal,
      ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(["blocked_server"]) });
    const descriptors = [{ type: "http", name: "orchestra", url: "http://127.0.0.1:19191/orchestra",
      headers: [{ name: "Authorization", value: "Bearer fixture-short-lived-catalog-token" }] },
      { type: "http", name: "mcp_bundled_playwright", url: "http://127.0.0.1:19191/bridge/0",
        headers: [{ name: "Authorization", value: "Bearer fixture-short-lived-catalog-token" }] },
      { type: "http", name: "not-admitted", url: "http://127.0.0.1:19191/unadmitted" }];
    const merged = configureIsolatedOpenCode(environment, workspace, catalog, descriptors);
    const config = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual([...merged].sort(), ["absolute", "native", "nativeOAuth", "notes", "replaced", "search"]);
    assert.deepEqual(Object.keys(config.mcp.servers).sort(), ["absolute", "mcp_bundled_playwright", "native", "nativeOAuth", "notes", "orchestra", "replaced", "search"],
      "only the admitted catalog joins own servers; blocked or colliding own entries add nothing");
    assert.deepEqual(config.mcp.servers.orchestra, { type: "remote", url: descriptors[0].url,
      headers: { Authorization: "Bearer fixture-short-lived-catalog-token" }, oauth: false, codemode: false });
    assert.deepEqual(config.mcp.servers.mcp_bundled_playwright, { type: "remote", url: descriptors[1].url,
      headers: { Authorization: "Bearer fixture-short-lived-catalog-token" }, oauth: false, codemode: false });
    assert.deepEqual(config.mcp.timeout, { catalog: 120_000, execution: 130_000 }, "catalog conversion preserves execution deadlines");
    assert.deepEqual(config.mcp.servers.replaced, { type: "remote", url: "https://project.example/mcp", codemode: false, oauth: false }, "the later file wins");
    assert.equal(config.mcp.servers.search.headers.Authorization, `Bearer {file:${join(personal, "search-key.txt")}}`,
      "a relative file reference keeps pointing next to the file that holds it");
    assert.equal(config.mcp.servers.absolute.headers["X-Key"], "{file:/keys/absolute.txt}");
    assert.deepEqual(config.mcp.servers.notes, { type: "local", command: ["notes-mcp", "--stdio"],
      environment: { NOTES_TOKEN: "{env:NOTES_TOKEN}" }, timeout: { catalog: 5000, execution: 5000 }, codemode: false });
    assert.deepEqual(config.mcp.servers.native, { type: "local", command: ["native-mcp"], disabled: false,
      timeout: { startup: 1000, catalog: 2000, execution: 3000 }, codemode: false });
    assert.deepEqual(config.mcp.servers.nativeOAuth.oauth, { client_id: "native-id", callback_port: 19191 });
    assert.deepEqual(config.mcp.servers.absolute.oauth, { client_id: "id" });
    assert.equal(environment.OPENCODE_ENABLE_EXA, "1", "Exa web search is switched on for every provider");
    assert.equal(permissionEffect(config, "webfetch"), "allow");
    assert.equal(permissionEffect(config, "websearch"), "allow");

    // The same host without any own configuration: every setting but the servers (and the workspace's own rules) matches.
    const control = openCodeEnvironment({ ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(["blocked_server"]) });
    assert.deepEqual(configureIsolatedOpenCode(control, empty, catalog), []);
    const { mcp: { servers: _servers, ...mcp }, instructions, ...rest } = config;
    const { mcp: controlMcp, instructions: controlInstructions, ...controlRest } = JSON.parse(control.OPENCODE_CONFIG_CONTENT);
    assert.equal(controlMcp.servers, undefined);
    assert.deepEqual(mcp, controlMcp, "own servers preserve Orchestra's deadlines");
    assert.deepEqual(rest, controlRest, "providers, models, plugins, agents and permissions stay Orchestra's");
    assert.deepEqual(instructions, [join(workspace, "AGENTS.md")]);
    assert.deepEqual(controlInstructions, [join(empty, "AGENTS.md")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ADR-410: OpenCode's own servers are bounded, and a relative or missing configuration folder adds nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-opencode-own-"));
  try {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`server${String(index).padStart(2, "0")}`,
      { type: "remote", url: `https://many.example/${index}` }]));
    await writeFile(join(root, "opencode.json"), JSON.stringify({ mcp: many }));
    const environment = openCodeEnvironment();
    assert.equal(configureIsolatedOpenCode(environment, root).length, 32, "at most 32 servers of an agent's own");
    assert.equal(Object.keys(JSON.parse(environment.OPENCODE_CONFIG_CONTENT).mcp.servers).length, 32);
    await writeFile(join(root, "opencode.json"), "x".repeat(300 * 1024));
    assert.deepEqual(configureIsolatedOpenCode(openCodeEnvironment(), root), [], "an oversized file adds nothing");
    const relative = openCodeEnvironment({ ORCHESTRA_OPENCODE_OWN_CONFIG_DIR: "relative/opencode" });
    assert.deepEqual(configureIsolatedOpenCode(relative, join(root, "missing")), []);
    assert.equal(JSON.parse(relative.OPENCODE_CONFIG_CONTENT).mcp.servers, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ADR-410: OpenCode configuration is read with its comments and trailing commas", () => {
  assert.deepEqual(parseJsonc('\uFEFF{ // note\n "a": "x // kept", /* gone */ "b": [1, 2,], }'), { a: "x // kept", b: [1, 2] });
  assert.deepEqual(parseJsonc('{"a": "q\\"/*", "b": "*/"}'), { a: 'q"/*', b: "*/" });
  assert.equal(parseJsonc("{ /* unterminated "), undefined);
  assert.equal(parseJsonc("not json"), undefined);
  assert.equal(sanitizedMcpName("my server.v2"), "my_server_v2");
});

/** Read an exact action's final rule, as V2 evaluates an ordered permission list. */
function permissionEffect(config, action) {
  return config.permissions.filter(rule => rule.action === action).at(-1)?.effect;
}
