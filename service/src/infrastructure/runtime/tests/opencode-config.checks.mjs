/**
 * File: service/src/infrastructure/runtime/tests/opencode-config.checks.mjs
 * Purpose: Verifies shared OpenCode provider configuration for the tests area.
 */

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createOpenCodeConfig, configureIsolatedOpenCode } from "../../../../../integrations/acp/runtime-host/open-code-config.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { OPEN_CODE_PROVIDERS, readOpenCodeRoute, selectedOpenCodeProvider } from "../../../../../integrations/acp/runtime-host/open-code-providers.js";
import { providerRetryOwner } from "../../../../../integrations/acp/runtime-host/provider-request-retry.js";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("ADR-237/FR-RUNTIME-001/002/005/008: provider modules feed one exact ACP configuration and retry owner", () => {
    const token = "provider-adapter-00000000-0000-4000-8000-000000000001";
    let permissions;
    for (const provider of Object.keys(OPEN_CODE_PROVIDERS)) {
      const prefix = `ORCHESTRA_${provider.toUpperCase()}`;
      const environment = { [`${prefix}_MODEL`]: "exact-model", [`${prefix}_BASE_URL`]: "http://127.0.0.1:5555/v1",
        [`${prefix}_CONTEXT_TOKENS`]: "", [`${prefix}_ROUTE_TOKEN`]: token };
      assert.equal(selectedOpenCodeProvider(environment, provider), provider);
      const route = readOpenCodeRoute(environment, provider);
      assert.equal(route.contextWindowTokens, null);
      assert.equal(route.imageInput, false);
      const config = createOpenCodeConfig(route);
      assert.equal(config.model, `${provider}/exact-model`);
      assert.equal(config.agents.title.model, config.model);
      assert.deepEqual(config.policies, [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: provider, effect: "allow" }]);
      // ADR-261: an unknown context window compacts against the 250K working limit.
      assert.equal(config.providers[provider].models["exact-model"].limit.context, 250_000);
      assert.equal(permissionEffect(config, "execute"), "deny", "Code Mode cannot bypass Orchestra's tool boundaries");
      // ADR-460: native execution allows receipt delivery after the configured tool deadline; catalog discovery is unchanged.
      assert.deepEqual(config.mcp.timeout, { catalog: 120_000, execution: 130_000 });
      assert.deepEqual(config.providers[provider].models["exact-model"].capabilities,
        { tools: true, input: ["text"], output: ["text"] });
      assert.equal(config.providers[provider].settings.apiKey, token);
      if (permissions === undefined) permissions = config.permissions;
      else assert.deepEqual(config.permissions, permissions);
      assert.equal(providerRetryOwner(provider, "POST"), "opencode");
      assert.equal(providerRetryOwner(provider, "GET"), "orchestra");
      assert.throws(() => createOpenCodeConfig({ ...route, model: undefined }), /MODEL_INVALID/);
      assert.throws(() => createOpenCodeConfig({ ...route, routeToken: "bad" }), /ROUTE_TOKEN_INVALID/);
      assert.throws(() => createOpenCodeConfig({ ...route, baseUrl: "https://outside.example/v1" }), /ENDPOINT_INVALID/);
      assert.throws(() => createOpenCodeConfig({ ...route, maxOutputTokens: 0 }), /CONTEXT_INVALID/);
      assert.throws(() => readOpenCodeRoute({ ...environment, [`${prefix}_CONTEXT_TOKENS`]: "bad" }, provider), /CONTEXT_INVALID/);
      assert.throws(() => selectedOpenCodeProvider(environment, "codex"), /BINDING_CHANGED/);
    }
    // Reflection's selected ID is opaque; only explicit service metadata admits its history field.
    const reflectionEnvironment = { ORCHESTRA_CUSTOM_MODEL: `custom-${"a".repeat(48)}`,
      ORCHESTRA_CUSTOM_BASE_URL: "http://127.0.0.1:5555/v1", ORCHESTRA_CUSTOM_CONTEXT_TOKENS: "1048576",
      ORCHESTRA_CUSTOM_OUTPUT_TOKENS: "131072", ORCHESTRA_CUSTOM_ROUTE_TOKEN: token,
      ORCHESTRA_CUSTOM_REASONING_FIELD: "reasoning_content" };
    const reflectionRoute = readOpenCodeRoute(reflectionEnvironment, "custom");
    const reflection = createOpenCodeConfig(reflectionRoute);
    const reflectionModel = reflection.providers.custom.models[reflectionRoute.model];
    assert.deepEqual(reflectionModel.compatibility, { reasoningField: "reasoning_content" });
    assert.deepEqual(reflectionModel.limit, { context: 1048576, output: 131072 });
    assert.deepEqual(reflectionModel.capabilities, { tools: true, input: ["text"], output: ["text"] });
    assert.equal(reflectionModel.body, undefined, "Reflection keeps its own sampling defaults");
    assert.equal(reflectionModel.variants, undefined, "efforts are not invented without catalog metadata");
    assert.equal(reflection.providers.custom.settings.apiKey, token);
    assert.equal(reflectionRoute.model, reflectionEnvironment.ORCHESTRA_CUSTOM_MODEL, "the proxy-bound model ID is unchanged");
    assert.throws(() => readOpenCodeRoute({ ...reflectionEnvironment, ORCHESTRA_CUSTOM_REASONING_FIELD: "other-field" }, "custom"), /REASONING_FIELD_INVALID/);
    assert.throws(() => createOpenCodeConfig({ ...reflectionRoute, reasoningField: "other-field" }), /REASONING_FIELD_INVALID/);
    assert.throws(() => selectedOpenCodeProvider({ ORCHESTRA_CUSTOM_BASE_URL: "http://127.0.0.1:1/v1",
      ORCHESTRA_OPENROUTER_BASE_URL: "http://127.0.0.1:2/v1" }), /BINDING_CHANGED/);
    assert.throws(() => createOpenCodeConfig({ provider: "unknown" }), /PROVIDER_INVALID/);
    assert.equal(providerRetryOwner("codex", "POST"), "orchestra");
    assert.throws(() => createOpenCodeConfig({provider: "llamacpp"}), /PROVIDER_INVALID/);
  });
  await assertContractCase("P10ACPMEDIA-01/FR-RUNTIME-003/008: provider-observed vision configures image input without changing text-only routes", () => {
    const environment = { ORCHESTRA_OLLAMA_MODEL: "glm-5.3-flash:cloud",
      ORCHESTRA_OLLAMA_BASE_URL: "http://127.0.0.1:11434/v1",
      ORCHESTRA_OLLAMA_CONTEXT_TOKENS: "", ORCHESTRA_OLLAMA_IMAGE_INPUT: "1" };
    const route = readOpenCodeRoute(environment, "ollama");
    assert.equal(route.imageInput, true);
    const model = createOpenCodeConfig(route).providers.ollama.models["glm-5.3-flash:cloud"];
    assert.deepEqual(model.capabilities, { tools: true, input: ["text", "image"], output: ["text"] });
    assert.throws(() => readOpenCodeRoute({ ...environment, ORCHESTRA_OLLAMA_IMAGE_INPUT: "yes" }, "ollama"),
      /IMAGE_CAPABILITY_INVALID/u);
  });
  await assertContractCase("FR-RUNTIME-004/009: OpenCode explicitly discovers only supplied managed skills with ambient discovery disabled", () => {
    const cwd = resolve("managed-task"), skills = [resolve(cwd, ".agents/skills/windows-mcp")];
    const environment = { OPENCODE_CONFIG_CONTENT: JSON.stringify(createOpenCodeConfig({ provider: "ollama",
      model: "fixture", baseUrl: "http://127.0.0.1:8080/v1", contextWindowTokens: null })),
      ORCHESTRA_ACP_SKILL_PATHS: JSON.stringify(skills) };
    configureIsolatedOpenCode(environment, cwd);
    assert.deepEqual(JSON.parse(environment.OPENCODE_CONFIG_CONTENT).skills, skills);
    assert.equal(environment.OPENCODE_DISABLE_PROJECT_CONFIG, "true");
    assert.equal(environment.OPENCODE_DISABLE_EXTERNAL_SKILLS, "true");
    // ADR-410: Exa web search is switched on for providers other than OpenCode's own; it needs no key.
    assert.equal(environment.OPENCODE_ENABLE_EXA, "1");
  });
  await assertContractCase("ADR-400/FR-RUNTIME-008: OpenCode reads the adopted standing instructions beside the workspace rules", () => {
    const cwd = resolve("managed-task"), adopted = resolve("host-state", "system-instructions.md");
    const config = () => JSON.stringify(createOpenCodeConfig({ provider: "ollama", model: "fixture", baseUrl: "http://127.0.0.1:8080/v1", contextWindowTokens: null }));
    const environment = { OPENCODE_CONFIG_CONTENT: config(), ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE: adopted };
    configureIsolatedOpenCode(environment, cwd);
    assert.deepEqual(JSON.parse(environment.OPENCODE_CONFIG_CONTENT).instructions, [resolve(cwd, "AGENTS.md"), adopted]);
    const none = { OPENCODE_CONFIG_CONTENT: config() };
    configureIsolatedOpenCode(none, cwd);
    assert.deepEqual(JSON.parse(none.OPENCODE_CONFIG_CONTENT).instructions, [resolve(cwd, "AGENTS.md")], "nothing adopted, the workspace rules alone");
  });
  await assertContractCase("P10OLLAMACLOUD-01/FR-RUNTIME-006/007: cloud source selectors remain exact through OpenCode", () => {
    for (const model of ["kimi-k2.6:cloud", "gpt-oss:120b:cloud", "gpt-oss:120b-cloud"]) {
      const config = createOpenCodeConfig({ provider: "ollama", model, baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: null });
      assert.equal(config.model, `ollama/${model}`);
      assert.equal(config.agents.title.model, config.model);
      assert.deepEqual(Object.keys(config.providers.ollama.models), [model]);
      assert.equal(config.providers.ollama.settings.baseURL, "http://127.0.0.1:11434/v1");
    }
  });
  await assertContractCase("FR-RUNTIME-005/008: local model runtime proxies retain strict loopback routing and exact disposable authority", () => {
    const routeToken = "provider-adapter-00000000-0000-4000-8000-000000000001";
    const input = { model: "fixture", baseUrl: "http://127.0.0.1:8080/v1", contextWindowTokens: 32_768, routeToken };
    for (const provider of ["ollama"]) {
      const create = input => createOpenCodeConfig({ ...input, provider });
      const config = create(input);
      assert.equal(Object.values(config.providers)[0].settings.apiKey, routeToken);
      assert.throws(() => create({ ...input, routeToken: "foreign-authority" }), /ROUTE_TOKEN_INVALID/);
      assert.throws(() => create({ ...input, baseUrl: "https://example.com/v1" }), /ENDPOINT_INVALID/);
    }
  });
  await assertContractCase("P10RETIRELLAMA-01/FR-RUNTIME-002/005/008: user-run servers use the Local OpenCode route without server provisioning", () => {
    const output = resolve("local-output");
    const config = createOpenCodeConfig({ provider: "custom", routeToken: "provider-adapter-00000000-0000-4000-8000-000000000001",
      model: "qwen3-coder-30b-a3b-q4_k_m.gguf",
      baseUrl: "http://127.0.0.1:8080/v1",
      contextWindowTokens: 32_768,
      additionalWritableDirectories: [output],
    });

    assert.equal(config.model, "custom/qwen3-coder-30b-a3b-q4_k_m.gguf");
    assert.equal(
      config.providers.custom.settings.baseURL,
      "http://127.0.0.1:8080/v1",
    );
    assert.deepEqual(
      config.providers.custom.models["qwen3-coder-30b-a3b-q4_k_m.gguf"].limit,
      { context: 32_768, output: 8_192 },
    );
    // ADR-410: OpenCode reads and searches the web with its own tools first.
    assert.equal(permissionEffect(config, "webfetch"), "allow");
    assert.equal(permissionEffect(config, "websearch"), "allow");
    assert.equal(permissionEffect(config, "external_directory", "*"), "deny");
    assert.equal(
      permissionEffect(config, "external_directory", resolve(output, "*")),
      "allow",
    );
    assert.equal("tools" in config, false);
    assert.equal("agent" in config, false);
  });

  await assertContractCase("ADR-136/FR-RUNTIME-001: NVIDIA uses only the disposable loopback route credential", () => {
    const routeToken = "provider-adapter-00000000-0000-4000-8000-000000000001";
    const config = createOpenCodeConfig({ provider: "nvidia",
      model: "moonshotai/kimi-k3",
      baseUrl: "http://127.0.0.1:5544/v1",
      contextWindowTokens: 1_048_576,
      routeToken,
    });

    assert.equal(config.model, "nvidia/moonshotai/kimi-k3");
    assert.equal(config.providers.nvidia.settings.baseURL, "http://127.0.0.1:5544/v1");
    assert.equal(config.providers.nvidia.settings.apiKey, routeToken);
    assert.equal(config.providers.nvidia.models["moonshotai/kimi-k3"].body.temperature, 1);
    assert.equal(config.providers.nvidia.models["moonshotai/kimi-k3"].limit.output, 16_384);
    assert.equal(JSON.stringify(config).includes("nvapi-"), false);
    assert.throws(() => createOpenCodeConfig({ provider: "nvidia",
      model: "moonshotai/kimi-k3",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      contextWindowTokens: 32_768,
      routeToken,
    }), /ACP_RUNTIME_LOCAL_PROVIDER_ENDPOINT_INVALID/u);
  });
}

/** Read the final exact V2 permission rule for the selected action and resource. */
function permissionEffect(config, action, resource = "*") {
  return config.permissions.filter(rule => rule.action === action && rule.resource === resource).at(-1)?.effect;
}
