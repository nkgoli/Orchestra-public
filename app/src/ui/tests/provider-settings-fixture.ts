/** Shared Settings projections with fixed model catalogs and account states; no discovery or credential access occurs. */

import type { ProviderAccountProjection, ProviderRuntime } from "../../core/provider-account.js";

/** UI-157: one connected account and unbenchmarked, discovered OpenRouter models. */
export function openRouterSettingsFixture(): ProviderAccountProjection {
  const observedAt = "2026-09-14T21:00:00.000Z";
  return { ...providerSettingsFixture(), drivers: [{
    driverId: "openrouter.api", providerKind: "openrouter", runtimeKind: "openrouter-api", displayName: "OpenRouter",
    authenticationMethods: ["apiKey"], nativeDriverId: "openrouter.api", loginQualified: true, disconnectQualified: true,
  }], runtimes: [{ runtimeKind: "openrouter-api", displayName: "OpenRouter", category: "api", state: "ready",
    reason: "readyForAgents", observedAt, modelCatalog: { state: "current", observedAt },
    preferences: { runtimeKind: "openrouter-api", enabledModelIds: ["~fixture/research:free", "fixture/code"], defaultModelId: "" }, models: [
      { id: "~fixture/research:free", label: "Research", enabled: true, isDefault: false, available: true },
      { id: "fixture/code", label: "Code", enabled: true, isDefault: false, available: true },
    ] }], profiles: [{ id: "provider-profile:openrouter", providerKind: "openrouter", runtimeKind: "openrouter-api",
      label: "Personal OpenRouter", authenticationMethod: "apiKey", driverId: "openrouter.api", state: "ready",
      reason: "authenticated", credentialPosture: "current", credentialRef: "credential:opaque-openrouter", vaultVersion: 1,
      revision: 3, referenceCount: 0, availableActions: ["verify", "rotate"], createdAt: observedAt, updatedAt: observedAt,
    }] };
}

/** Builds a mixed catalog with provider defaults, a missing CLI, and local/cloud Ollama models. */
export function providerSettingsFixture(): ProviderAccountProjection {
  const observedAt = "2026-09-05T00:00:00.000Z";

  /** Builds a ready CLI runtime with only the provider-default model enabled. */
  const acp = (runtimeKind: string, displayName: string, modelId: string, label: string): ProviderRuntime => ({
    runtimeKind, displayName, category: "acp", state: "ready", reason: "readyForAgents", observedAt,
    models: [{ id: "", label: "Provider default", enabled: true, isDefault: true }, { id: modelId, label, enabled: false, isDefault: false }],
    preferences: { runtimeKind, enabledModelIds: [""], defaultModelId: "" },
  });
  return {
    id: "provider-accounts:user:owner", tenantId: "tenant-1", subjectId: "user:owner", version: 0,
    profiles: [], launchability: [],
    drivers: [{ driverId: "nvidia.kimi-api", providerKind: "nvidia", runtimeKind: "nvidia-kimi-api", displayName: "NVIDIA Kimi K3 API",
      authenticationMethods: ["apiKey"], nativeDriverId: "nvidia.kimi-api", loginQualified: true, disconnectQualified: true }],
    runtimes: [
      { runtimeKind: "nvidia-kimi-api", displayName: "NVIDIA Kimi K3", category: "api", state: "actionRequired", reason: "apiKeyRequired", observedAt,
        models: [{ id: "moonshotai/kimi-k3", label: "Kimi K3", enabled: true, isDefault: true }],
        preferences: { runtimeKind: "nvidia-kimi-api", enabledModelIds: ["moonshotai/kimi-k3"], defaultModelId: "moonshotai/kimi-k3" } },
      acp("codex-cli", "Codex", "gpt-6-astra", "GPT-6 Astra"),
      { ...acp("github-copilot-cli", "GitHub Copilot", "gpt-5.4", "GPT-5.4"), state: "notInstalled", reason: "runtimeNotInstalled" },
      { runtimeKind: "ollama-local", displayName: "Ollama", category: "local", state: "ready", reason: "readyForAgents", observedAt,
        preferences: { runtimeKind: "ollama-local", enabledModelIds: ["orchestra-qwen3.8:27b-32k", "gpt-oss:120b-cloud"], defaultModelId: "" },
        models: [{ id: "orchestra-qwen3.8:27b-32k", label: "Qwen 3.8 27B", hosting: "local", enabled: true, isDefault: false },
          { id: "gpt-oss:120b-cloud", label: "gpt-oss:120b-cloud", hosting: "cloud", enabled: true, isDefault: false }] },
    ],
  };
}
