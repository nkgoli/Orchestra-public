/** Provider configuration only. ACP sessions, tools and lifecycle are shared. */
export const OPEN_CODE_PROVIDERS = Object.freeze({
  ollama: Object.freeze({ name: "Ollama", temperature: 0, tokenRequired: false }),
  nvidia: Object.freeze({ name: "NVIDIA Kimi", temperature: 1, maxOutputTokens: 16_384, tokenRequired: true }),
  openrouter: Object.freeze({ name: "OpenRouter", tokenRequired: true }),
  custom: Object.freeze({ name: "Local", tokenRequired: true }),
});

/** Recognize providers admitted to the shared OpenCode harness rather than treating arbitrary endpoints as agent runtimes. */
export function isOpenCodeProvider(provider) {
  return Object.hasOwn(OPEN_CODE_PROVIDERS, provider);
}

/** Reject mixed routes instead of silently selecting the first provider. */
export function selectedOpenCodeProvider(environment, expected) {
  const providers = Object.keys(OPEN_CODE_PROVIDERS).filter(provider => environment[`ORCHESTRA_${provider.toUpperCase()}_BASE_URL`]);
  if (providers.length > 1 || (providers.length === 1 && expected !== undefined && providers[0] !== expected)) {
    throw Object.assign(new Error("ACP_RUNTIME_PROVIDER_BINDING_CHANGED"), { code: "ACP_RUNTIME_PROVIDER_BINDING_CHANGED" });
  }
  return providers[0];
}

/** Preserve provider identities/environment bindings while using one ACP route. */
export function readOpenCodeRoute(environment, provider) {
  if (!isOpenCodeProvider(provider) || selectedOpenCodeProvider(environment, provider) !== provider) {
    throw new Error("ACP_RUNTIME_PROVIDER_BINDING_INVALID");
  }
  const prefix = `ORCHESTRA_${provider.toUpperCase()}`;
  const context = environment[`${prefix}_CONTEXT_TOKENS`];
  const output = environment[`${prefix}_OUTPUT_TOKENS`];
  const imageInput = environment[`${prefix}_IMAGE_INPUT`];
  const reasoningField = environment[`${prefix}_REASONING_FIELD`];
  if (reasoningField !== undefined && reasoningField !== "reasoning_content") {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_REASONING_FIELD_INVALID");
  }
  if (imageInput !== undefined && imageInput !== "0" && imageInput !== "1") {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_IMAGE_CAPABILITY_INVALID");
  }
  const routeToken = environment[`${prefix}_ROUTE_TOKEN`] ?? environment.ORCHESTRA_RUNTIME_PROVIDER_ROUTE_TOKEN;
  return {
    provider, model: environment[`${prefix}_MODEL`], baseUrl: environment[`${prefix}_BASE_URL`],
    contextWindowTokens: context === "" || context === undefined || context === "unknown" ? null : positive(context),
    ...(output === undefined ? {} : { maxOutputTokens: positive(output) }),
    imageInput: imageInput === "1",
    ...(reasoningField === undefined ? {} : { reasoningField }),
    ...(routeToken === undefined ? {} : { routeToken }),
  };
}

/** Parse a positive safe token limit from environment configuration without accepting decimals or leading zeroes. */
function positive(value) {
  const parsed = Number(value);
  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(parsed)) throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_CONTEXT_INVALID");
  return parsed;
}
