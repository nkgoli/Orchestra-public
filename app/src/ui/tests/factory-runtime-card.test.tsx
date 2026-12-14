// Verifies factory runtime cards and accessible model selection behavior.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { AutonomousCodingAgentReadiness } from "../../core/coding-agent-readiness.js";
import type { WorkspaceAgentBinding } from "../../core/project-registry.js";
import type { CustomEndpointLocation, ProviderAccountProjection } from "../../core/provider-account.js";
import { FactoryWorkspaceDialogs } from "../FactoryWorkspaceDialogs.js";
import "../FactoryManagedRuntimeCards.js";
import { openRouterSettingsFixture, providerSettingsFixture } from "./provider-settings-fixture.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
};

/** Finds the model-choice group rendered by the dialog. */ function choiceGroup(label: string) {
  return container.querySelector<HTMLFieldSetElement>(`fieldset[aria-label="${label}"]`)!;
}

/** Reads the currently selected value from the choice group. */ function chosenValue(label: string) {
  return choiceGroup(label).querySelector<HTMLInputElement>('input:checked')!.value;
}

/** Activates one model choice through its rendered control. */ function tapChoice(label: string, value: string) {
  choiceGroup(label).querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();
}

const hosted = (
  runtimeKind: AutonomousCodingAgentReadiness["runtimeKind"],
  displayName: string,
  state: AutonomousCodingAgentReadiness["state"] = "available",
  reason: AutonomousCodingAgentReadiness["reason"] = "authenticated",
): AutonomousCodingAgentReadiness => ({
  runtimeKind,
  executionBackendId: "acp-runtime",
  connectionMode: "managedRuntime",
  displayName,
  state,
  reason,
});

/** Renders the model dialog with deterministic provider data. */ function renderDialog(
  observations: readonly AutonomousCodingAgentReadiness[],
  onConnectManaged = vi.fn(),
  providerAccounts?: ProviderAccountProjection,
  providerAccountStatus: "notConfigured" | "loading" | "ready" | "unavailable" = "notConfigured",
  agentOverrides: Partial<WorkspaceAgentBinding> = {},
) {

  act(() => {
    root.render(
      <FactoryWorkspaceDialogs
        editor={undefined}
        projectEditor={undefined}
        connectingAgent={{
          id: "manager-1",
          name: "M1",
          role: "Project Manager",
          color: "#f18d85",
          ...agentOverrides,
        }}
        autonomousObservations={observations}
        {...(providerAccounts === undefined ? {} : { providerAccounts })}
        providerAccountStatus={providerAccountStatus}
        connectionStatus=""
        onEditorChange={() => undefined}
        onProjectEditorChange={() => undefined}
        onSaveEditor={() => undefined}
        onSaveProject={() => undefined}
        onCloseEditor={() => undefined}
        onCloseProject={() => undefined}
        onCloseConnection={() => undefined}
        onConnectManaged={onConnectManaged}
        onOpenProviderSettings={() => undefined}
      />,
    );
  });
  return { connectManaged: onConnectManaged };
}

const enabledModelAccounts: ProviderAccountProjection = {
  id: "provider-accounts:user:owner", tenantId: "tenant-1", subjectId: "user:owner", version: 1,
  profiles: [], drivers: [], launchability: [],
  runtimes: [
    ["codex-cli", [["gpt-6-astra", "GPT-6 Astra"], ["gpt-5.6-terra", "GPT-5.6 Terra"]]],
    ["claude-code-cli", [["claude-sonnet-4-6", "Claude Sonnet 4.6"]]],
    ["github-copilot-cli", [["gpt-5.4", "GPT-5.4"]]],
    ["gemini-cli", [["gemini-3-pro-preview", "Gemini 3 Pro Preview"]]],
  ].map(([kind, entries]) => {
    const runtimeKind = kind as string;
    const models = [["", "Provider default"], ...entries as string[][]].map(([id, label]) => ({ id: id!, label: label!, enabled: true, isDefault: id === "",
      ...(runtimeKind === "codex-cli" && id === "gpt-5.6-terra" ? { controls: { reasoningEfforts: ["medium", "xhigh"], defaultReasoningEffort: "medium", speeds: ["standard", "fast"] as const } } : {}),
      ...(runtimeKind === "codex-cli" && id === "gpt-6-astra" ? { controls: { reasoningEfforts: ["none", "ultra"], defaultReasoningEffort: "ultra", speeds: ["standard"] as const } } : {}) }));
    return { runtimeKind, category: "acp", displayName: runtimeKind, state: "ready", reason: "readyForAgents",
      observedAt: "2026-09-05T00:00:00.000Z", models,
      preferences: { runtimeKind, enabledModelIds: models.map(({ id }) => id), defaultModelId: "" } };
  }),
};

const qualifiedProviderAccounts: ProviderAccountProjection = {
  id: "provider-accounts:user:owner",
  tenantId: "tenant-1",
  subjectId: "user:owner",
  version: 2,
  drivers: [{
    driverId: "codex.subscription",
    providerKind: "openai",
    runtimeKind: "codex-cli",
    displayName: "OpenAI Codex",
    authenticationMethods: ["oauth"],
    nativeDriverId: "codex.subscription",
    loginQualified: true,
    disconnectQualified: true,
  }],
  launchability: [{
    driverId: "codex.subscription",
    providerKind: "openai",
    runtimeKind: "codex-cli",
    displayName: "OpenAI Codex",
    state: "ready",
    reason: "readyForAgents",
    observedAt: "2026-08-30T00:01:00.000Z",
    profileRequired: true,
    readyProfileIds: ["provider-profile:work", "provider-profile:personal"],
  }],
  profiles: [
    ["provider-profile:work", "Work account", "work@example.test"],
    ["provider-profile:personal", "Personal account", undefined],
  ].map(([id, label, accountHint]) => ({
    id: id!,
    providerKind: "openai",
    runtimeKind: "codex-cli",
    label: label!,
    ...(accountHint === undefined ? {} : { accountHint }),
    authenticationMethod: "oauth" as const,
    driverId: "codex.subscription",
    state: "ready" as const,
    reason: "authenticated",
    credentialPosture: "notApplicable" as const,
    revision: 3,
    createdAt: "2026-08-30T00:00:00.000Z",
    updatedAt: "2026-08-30T00:01:00.000Z",
    referenceCount: 0,
    availableActions: ["verify"] as const,
  })),
};

it("UI-157/NFR-MNT-001: factory-runtime-card scenario", async () => {
  await assertUICase("P10MUSE-10/UI-157: Muse model changes show their announced effort controls without inventing speed", async () => {
    const choices = [
      { id: "muse-wonder-1.0", label: "Muse Wonder", controls: { reasoningEfforts: ["default", "low", "high", "xhigh", "max"] } },
      { id: "muse-spark-1.3", label: "Muse Spark 1.3", controls: { reasoningEfforts: ["default", "low", "high", "xhigh", "max"] } },
      { id: "muse-spark-1.2", label: "Muse Spark 1.2", controls: { reasoningEfforts: ["default", "low", "high", "xhigh"] } },
    ];
    const accounts: ProviderAccountProjection = { ...providerSettingsFixture(), profiles: [], drivers: [], launchability: [],
      runtimes: [{ runtimeKind: "muse-code-cli", category: "acp", displayName: "Muse Code", state: "ready", reason: "readyForAgents",
        observedAt: "2026-10-12T00:00:00.000Z", models: choices.map(model => ({ ...model, enabled: true, isDefault: model.id === "muse-wonder-1.0" })),
        preferences: { runtimeKind: "muse-code-cli", enabledModelIds: choices.map(model => model.id), defaultModelId: "muse-wonder-1.0" } }] };
    const connect = vi.fn();
    renderDialog([hosted("muse-code-cli", "Muse Code")], connect, accounts, "ready", {
      runtimeKind: "muse-code-cli", executionBackendId: "acp-runtime", configuredModel: "muse-wonder-1.0" });
    await act(async () => Promise.resolve());
    expect(choiceGroup("Agent effort").querySelector('input[value="max"]')).not.toBeNull();
    expect(choiceGroup("Agent speed")).toBeNull();
    act(() => tapChoice("Agent effort", "xhigh"));
    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connect).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ runtimeKind: "muse-code-cli" }),
      expect.objectContaining({ configuredModel: "muse-wonder-1.0", configuredReasoningEffort: "xhigh" }));
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')]
        .find(button => button.title.endsWith("Muse Spark 1.2"))!.click();
    });
    expect(choiceGroup("Agent effort").querySelector('input[value="max"]')).toBeNull();
    expect(choiceGroup("Agent effort").querySelector('input[value="xhigh"]')).not.toBeNull();
    expect(chosenValue("Agent effort")).toBe("");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-236/UI-157: identical local models stay bound to their own saved endpoints", async () => {
    const original = openRouterSettingsFixture();
    const accounts: ProviderAccountProjection = { ...original,
      drivers: [{ ...original.drivers[0]!, runtimeKind: "custom-api", providerKind: "custom", driverId: "custom.api" }],
      profiles: ["first", "second"].map(id => ({ ...original.profiles[0]!, id, runtimeKind: "custom-api", providerKind: "custom", driverId: "custom.api" })),
      runtimes: [{ runtimeKind: "custom-api", displayName: "Local", category: "local", state: "ready", reason: "readyForAgents",
        observedAt: "2026-09-18T00:00:00.000Z", models: ["first", "second"].map((id, index) => ({
          id: `custom-${String(index).repeat(48)}`, label: `Model · 127.0.0.1:${8080 + index}`,
          providerProfileId: id, enabled: true, available: true, isDefault: false,
        })) }] };
    const { connectManaged } = renderDialog([hosted("custom-api", "Local")], vi.fn(), accounts, "ready");
    await act(async () => Promise.resolve());
    expect(container.querySelector('fieldset[aria-label="Provider account"]')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    const choices = container.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    expect(choices).toHaveLength(2);
    act(() => choices[1]!.click());
    act(() => container.querySelector<HTMLButtonElement>('.factory-runtime-use-model')!.click());
    expect(connectManaged).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ runtimeKind: "custom-api" }),
      { configuredModel: `custom-${"1".repeat(48)}`, providerProfileId: "second" });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-415/UI-157: each API account is a provider of its own, servers share Local, and every model says where it runs", async () => {
    const model = (letter: string) => `custom-${letter.repeat(48)}`;
    const endpoint = (id: string, label: string, baseUrl: string, location: CustomEndpointLocation, models: readonly (readonly [string, string])[], kind?: "api") => ({
      id, providerKind: "custom", runtimeKind: "custom-api", label, authenticationMethod: kind === "api" ? "apiKey" as const : "local" as const,
      driverId: "custom.api", state: "ready" as const, reason: "authenticated", credentialPosture: "notApplicable" as const, revision: 1,
      referenceCount: 0, availableActions: ["remove" as const], createdAt: "2026-10-15T00:00:00.000Z", updatedAt: "2026-10-15T00:00:00.000Z",
      customEndpoint: { baseUrl, location, observedAt: "2026-10-15T00:00:00.000Z", ...(kind === "api" ? { kind } : {}),
        models: models.map(([modelId, modelLabel]) => ({ id: modelId, upstreamId: modelLabel, label: modelLabel })) },
    });
    const runtimeModel = (id: string, label: string, providerProfileId: string, available = true) =>
      ({ id, label, providerProfileId, available, enabled: true, isDefault: false });
    const accounts: ProviderAccountProjection = { ...providerSettingsFixture(), launchability: [],
      drivers: [{ driverId: "custom.api", providerKind: "custom", runtimeKind: "custom-api", displayName: "OpenAI-compatible",
        authenticationMethods: ["local", "apiKey"], nativeDriverId: "custom.api", loginQualified: true, disconnectQualified: true }],
      profiles: [
        endpoint("profile:groq", "Groq personal", "https://api.groq.com/openai/v1", "remote", [[model("a"), "Llama 4 Scout"], [model("b"), "Qwen 3 32B"]], "api"),
        endpoint("profile:gateway", "Team gateway", "https://gateway.example.test/v1", "remote", [[model("c"), "Gateway model"]], "api"),
        endpoint("profile:bench", "Bench server", "http://127.0.0.1:8080/v1", "thisMachine", [[model("d"), "qwen3:8b"]]),
        endpoint("profile:lab", "Lab box", "http://192.168.1.20:11434/v1", "localNetwork", [[model("e"), "llama3"]]),
      ],
      runtimes: [{ runtimeKind: "custom-api", displayName: "OpenAI-compatible", category: "local", state: "ready", reason: "readyForAgents",
        observedAt: "2026-10-15T00:00:00.000Z", models: [
          runtimeModel(model("a"), "Llama 4 Scout · Groq personal", "profile:groq"), runtimeModel(model("b"), "Qwen 3 32B · Groq personal", "profile:groq"),
          runtimeModel(model("c"), "Gateway model · Team gateway", "profile:gateway", false),
          runtimeModel(model("d"), "qwen3:8b · 127.0.0.1:8080", "profile:bench"), runtimeModel(model("e"), "llama3 · 192.168.1.20:11434", "profile:lab"),
        ] }] };
    const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!;
    const { connectManaged } = renderDialog([hosted("custom-api", "OpenAI-compatible")], vi.fn(), accounts, "ready");
    await act(async () => Promise.resolve());
    act(() => trigger().click());
    const groups = [...container.querySelectorAll<HTMLElement>(".factory-model-picker__group")];
    expect(groups.map(group => group.getAttribute("aria-label"))).toEqual(["Groq personal", "Team gateway", "Local"]);
    expect([...container.querySelectorAll('[aria-label="Filter providers"] button')].map(button => button.textContent))
      .toEqual(["All providers", "Groq personal", "Team gateway", "Local"]);
    const options = (group: HTMLElement) => [...group.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
    const [groq, gateway, local] = groups as [HTMLElement, HTMLElement, HTMLElement];
    expect(options(groq).map(option => option.querySelector("strong")?.textContent)).toEqual(["Llama 4 Scout", "Qwen 3 32B"]);
    expect(options(groq).map(option => option.querySelector(".factory-model-hosting")?.textContent)).toEqual(["Remote", "Remote"]);
    expect(options(groq)[0]!.querySelector(".factory-model-hosting")?.getAttribute("data-place")).toBe("remote");
    expect(options(gateway).map(option => [option.disabled, option.querySelector("strong")?.textContent]))
      .toEqual([[true, "Not ready · test it again in Settings"]]);
    expect(options(local).map(option => option.querySelector("strong")?.textContent)).toEqual(["qwen3:8b · 127.0.0.1:8080", "llama3 · 192.168.1.20:11434"]);
    expect(options(local).map(option => option.querySelector(".factory-model-hosting")?.textContent)).toEqual(["This machine", "Local network"]);
    expect(container.textContent).not.toContain("custom-");
    await act(async () => options(groq)[1]!.click());
    expect(trigger().querySelector("small")?.textContent).toBe("Groq personal · Remote");
    expect(trigger().querySelector("strong")?.textContent).toBe("Qwen 3 32B");
    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connectManaged).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ runtimeKind: "custom-api" }),
      { configuredModel: model("b"), providerProfileId: "profile:groq" });

    // An assignment its account no longer lists stays visible under that account, by what happened to it, and cannot be connected.
    act(() => root.unmount());
    root = createRoot(container);
    renderDialog([hosted("custom-api", "OpenAI-compatible")], vi.fn(), accounts, "ready",
      { runtimeKind: "custom-api", executionBackendId: "acp-runtime", configuredModel: model("z"), providerProfileId: "profile:groq" });
    await act(async () => Promise.resolve());
    expect(trigger().querySelector("small")?.textContent).toBe("Groq personal");
    expect(trigger().querySelector("strong")?.textContent).toBe("No longer listed (current assignment)");
    expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(true);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10OPENROUTER-01/UI-157: search exact model ID, select account, connect and retain selection across discovery loss", async () => {
    const accounts = openRouterSettingsFixture();
    const observation = hosted("openrouter-api", "OpenRouter");
    const { connectManaged } = renderDialog([observation], vi.fn(), accounts, "ready");
    await act(async () => Promise.resolve());
    const connectButton = () => container.querySelector<HTMLButtonElement>('.factory-runtime-use-model')!;
    expect(connectButton().disabled).toBe(true);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    expect(container.querySelectorAll('button[role="option"]')).toHaveLength(2);
    expect(container.textContent).not.toContain("enabled models");
    expect(container.textContent).not.toContain("SWE");
    act(() => {
      const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '~fixture/research:free');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const choices = container.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    expect(choices).toHaveLength(1);
    expect(choices[0]!.disabled).toBe(false);
    expect(choices[0]!.textContent).toContain("~fixture/research:free");
    act(() => choices[0]!.click());
    act(() => tapChoice('Provider account', 'provider-profile:openrouter'));
    expect(connectButton().disabled).toBe(false);
    expect(container.querySelector('fieldset[aria-label="Agent effort"]')).toBeNull();
    expect(connectManaged).not.toHaveBeenCalled();
    act(() => connectButton().click());
    expect(connectManaged).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runtimeKind: 'openrouter-api' }),
      { configuredModel: '~fixture/research:free', providerProfileId: 'provider-profile:openrouter' });
    connectManaged.mockClear();
    renderDialog([observation], connectManaged, { ...accounts, runtimes: accounts.runtimes!.map((runtime) => ({ ...runtime, models: [] })) }, 'ready',
      { runtimeKind: 'openrouter-api', executionBackendId: 'acp-runtime', configuredModel: '~fixture/research:free', providerProfileId: 'provider-profile:openrouter' });
    expect(container.querySelector('button[aria-label="AI model"]')!.textContent).toContain('~fixture/research:free');
    expect(connectButton().disabled).toBe(true);
    expect(connectManaged).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10MODELCHOICE-01/UI-157: unbenchmarked local and cloud models remain exact across refresh", async () => {
    const selected = "gpt-oss:120b-cloud";
    const cloud = { id: selected, label: selected, hosting: "cloud" as const, availability: "admitted" as const, statusDetail: "Context limit not reported; Ollama will enforce its configured limit." };
    const observations = [{ ...hosted("ollama-local", "ACP · Ollama"), models: [cloud, { id: "custom:latest", label: "custom:latest", hosting: "local" as const, availability: "admitted" as const }] }];
    const connect = vi.fn();
    const binding = { runtimeKind: "ollama-local" as const, executionBackendId: "acp-runtime", configuredModel: selected };
    renderDialog(observations, connect, undefined, "ready", binding);
    await act(async () => Promise.resolve());
    expect(container.textContent).toContain(cloud.statusDetail);
    expect(container.querySelector(".factory-model-picker__selection")!.textContent).toContain("Ollama · Cloud");
    expect(container.querySelector<HTMLDetailsElement>(".factory-runtime-card__details details")!.open).toBe(false);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    const options = [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
    expect(options.map(({ disabled }) => disabled)).toEqual([false, false]);
    expect(options.map((option) => option.querySelector(".factory-model-hosting")?.textContent)).toEqual(["Local", "Cloud"]);
    expect(options.some((option) => option.textContent?.includes("Unverified"))).toBe(false);
    expect(options.some((option) => option.querySelector(".factory-model-metric-summary") !== null)).toBe(false);
    act(() => options.find(({ title }) => title.includes(selected))!.click());
    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connect.mock.lastCall![2].configuredModel).toBe(selected);
    connect.mockClear();
    renderDialog([{ ...observations[0]!, models: [observations[0]!.models[1]!] }], connect, undefined, "ready", binding);
    expect(container.querySelector('button[aria-label="AI model"]')!.textContent).toContain(selected);
    expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(true);
    expect(connect).not.toHaveBeenCalled();
    const accounts: ProviderAccountProjection = { ...enabledModelAccounts, runtimes: [{ runtimeKind: "ollama-local", displayName: "Ollama", category: "local", state: "ready", reason: "readyForAgents", observedAt: "2026-09-14T00:00:00.000Z",
      preferences: { runtimeKind: "ollama-local", enabledModelIds: [selected], defaultModelId: selected },
      models: [{ id: selected, label: selected, hosting: "cloud", enabled: true, isDefault: true }, { id: "custom:latest", label: "custom:latest", hosting: "local", enabled: false, isDefault: false }] }] };
    renderDialog(observations, connect, undefined, "loading", binding);
    expect(container.textContent).toContain("Loading saved models");
    expect(container.querySelector('button[aria-label="AI model"]')).toBeNull();
    expect(container.textContent).not.toContain("custom:latest");
    renderDialog(observations, connect, accounts, "ready", binding);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    expect([...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')].filter(({ disabled }) => !disabled).map(({ title }) => title)).toEqual([expect.stringContaining(selected)]);
    act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
    const none = { ...accounts, runtimes: accounts.runtimes!.map((runtime) => ({ ...runtime, preferences: { ...runtime.preferences!, enabledModelIds: [], defaultModelId: "" }, models: runtime.models.map((model) => ({ ...model, enabled: false, isDefault: false })) })) };
    renderDialog(observations, connect, none, "ready", binding);
    expect(container.querySelector('button[aria-label="AI model"]')!.textContent).toContain(selected);
    expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(true);
    expect(connect).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10MODELS-01/FR-RUNTIME-006: new assignments offer native Claude IDs and exclude unavailable saved models", async () => {
    const accounts: ProviderAccountProjection = { ...enabledModelAccounts, runtimes: enabledModelAccounts.runtimes!
      .filter(({ runtimeKind }) => runtimeKind === "claude-code-cli").map((runtime) => ({ ...runtime, models: [
        { id: "claude-fable-5-1[1m]", label: "Fable", enabled: true, isDefault: true, available: true },
        { id: "claude-opus-4-8", label: "Old Opus", enabled: true, isDefault: false, available: false },
      ], preferences: { runtimeKind: "claude-code-cli", enabledModelIds: ["claude-fable-5-1[1m]", "claude-opus-4-8"], defaultModelId: "claude-fable-5-1[1m]" } })) };
    const { connectManaged } = renderDialog([hosted("claude-code-cli", "Claude Code")], vi.fn(), accounts, "ready");
    await act(async () => Promise.resolve());
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    const options = [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
    expect(options).toHaveLength(1);
    expect(options[0]!.title).toContain("Fable");
    expect(container.textContent).not.toContain("Old Opus");
    act(() => options[0]!.click());
    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connectManaged).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runtimeKind: "claude-code-cli" }),
      expect.objectContaining({ configuredModel: "claude-fable-5-1[1m]" }));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10PA-05/FR-RUNTIME-006: available ACP exposes only the human-enabled default, not all installed models or custom IDs", async () => {
    renderDialog([hosted("codex-cli", "ACP · Codex")], vi.fn(), providerSettingsFixture(), "ready");
    await act(async () => Promise.resolve());

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    const options = [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
    expect(options.map(({ title }) => title)).toEqual(["Codex — Provider default"]);
    expect(container.textContent).not.toContain("GPT-6 Astra");
    expect(container.textContent).not.toContain("Custom model");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10COP-03/UI-157/FR-RUNTIME-006: every enabled Copilot model is visible and filtering never leaks another provider", async () => {
    const ids = ["", "auto", "claude-sonnet-5", "claude-haiku-4.5", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex", "gpt-5-mini", "mai-code-1.1-flash",
      "mai-code-1-flash-picker", "grok-4.5", "kimi-k3", "kimi-k2.7-code", "grok-4.6"];
    const accounts: ProviderAccountProjection = { ...enabledModelAccounts,
      runtimes: enabledModelAccounts.runtimes!.map((runtime) => runtime.runtimeKind !== "github-copilot-cli" ? runtime : {
        ...runtime, models: [...ids.map((id) => ({ id, label: id || "Provider default", enabled: true, isDefault: id === "" })),
          { id: "claude-sonnet-4.6", label: "Legacy disabled model", enabled: false, isDefault: false }],
        preferences: { runtimeKind: runtime.runtimeKind, enabledModelIds: ids, defaultModelId: "" },
      }),
    };
    const { connectManaged } = renderDialog([
      hosted("codex-cli", "ACP · Codex"), hosted("github-copilot-cli", "ACP · GitHub Copilot"),
      hosted("nvidia-kimi-api", "ACP · NVIDIA Kimi K3 API", "notInstalled", "notInstalled"),
    ], vi.fn(), accounts, "ready");

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    const chips = [...container.querySelectorAll<HTMLButtonElement>('.factory-provider-chips button')];

    act(() => chips.find((chip) => chip.textContent === "GitHub Copilot")!.click());
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.map(({ title }) => title)).toEqual(ids.map((id) => `GitHub Copilot — ${id || "Provider default"}`));

    expect(options.every((option) => !option.disabled)).toBe(true);
    expect(container.querySelector('.factory-model-picker__list')!.textContent).not.toContain("NVIDIA");
    expect(container.querySelector('.factory-model-picker__list')!.textContent).not.toContain("Legacy disabled model");
    expect(connectManaged).not.toHaveBeenCalled();

    act(() => options.find((option) => option.title === "GitHub Copilot — kimi-k3")!.click());
    expect(connectManaged).not.toHaveBeenCalled();

    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connectManaged).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ runtimeKind: "github-copilot-cli" }), expect.objectContaining({ configuredModel: "kimi-k3" }));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10PA-05/FR-RUNTIME-006: a saved default initializes new selections after settings load without changing existing bindings", async () => {
    const fixture = providerSettingsFixture();
    const codex = fixture.runtimes![1]!;
    const updated: ProviderAccountProjection = { ...fixture, runtimes: [{ ...codex,
      preferences: { runtimeKind: "codex-cli", enabledModelIds: ["gpt-6-astra"], defaultModelId: "gpt-6-astra" },
      models: [{ id: "gpt-6-astra", label: "GPT-6 Astra", enabled: true, isDefault: true }, { id: "", label: "Provider default", enabled: false, isDefault: false }],
    }] };
    const connect = vi.fn();
    renderDialog([hosted("codex-cli", "ACP · Codex")], connect, undefined, "loading");
    renderDialog([hosted("codex-cli", "ACP · Codex")], connect, updated, "ready");
    expect(connect).not.toHaveBeenCalled();

    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connect.mock.lastCall![2].configuredModel).toBe("gpt-6-astra");
    renderDialog([hosted("codex-cli", "ACP · Codex")], connect, updated, "ready", { id: "manager-2", runtimeKind: "codex-cli", executionBackendId: "acp-runtime", configuredModel: "gpt-5.6-terra" });
    // A retained agent's exact explicit model stays visible even though it is disabled for new agents.
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
    expect(container.textContent).toContain("gpt-5.6-terra");
    renderDialog([hosted("codex-cli", "ACP · Codex")], connect, updated, "ready", { id: "manager-3", runtimeKind: "codex-cli", executionBackendId: "acp-runtime" });

    act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
    expect(connect.mock.lastCall![2]).not.toHaveProperty("configuredModel");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  // "FR-RUNTIME-006 ACP-only agent launch routes"
  {
    await assertUICase("P10RT-08 restores the saved choice without connecting or starting an agent", async () => {
        const onConnect = vi.fn();
        for (const enabled of [true, false]) {
          renderDialog([hosted("codex-cli", "ACP · Codex")], onConnect, undefined, "notConfigured", {
            runtimeKind: "codex-cli", configuredModel: "gpt-6-astra", experimentalContextManagement: enabled,
          });
          await act(async () => Promise.resolve());
          expect(chosenValue("Experimental context management")).toBe(enabled ? "experimental" : "off");
        }
        expect(onConnect).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10RT-08 enables context management only for a selected local Astra model", async () => {
        const { connectManaged } = renderDialog([
          { ...hosted("codex-cli", "ACP · Codex"), configuredModel: "gpt-6-astra" },
          hosted("claude-code-cli", "ACP · Claude"),
        ], vi.fn(), {
          ...enabledModelAccounts,
          runtimes: enabledModelAccounts.runtimes!.map(runtime => ({ ...runtime,
            models: runtime.models.map(model => model.id === "gpt-6-astra" ? { ...model, metrics: {
              reasoningIndex: 55, codingIndex: 42, agentIndex: 30, gpqaPercent: 90, contextTokens: 100000,
              outputCharactersPerSecond: 100, apiInputUsdPerMillion: 1, apiOutputUsdPerMillion: 5,
              sourceUrl: "https://example.test/", sourceLabel: "Test", checkedAt: "2026-09-07T00:00:00.000Z",
            } } : model),
          })),
        });
        await act(async () => Promise.resolve());

        const selectModel = async (suffix: string) => {

          act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
          await act(async () => {
            [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')]
              .find((button) => button.title.endsWith(suffix))!.click();
          });
        };
        await selectModel("GPT-6 Astra");
        const control = choiceGroup("Experimental context management");
        expect(control.disabled).toBe(false);
        expect(control.closest<HTMLElement>(".factory-runtime-context-preference")!.hidden).toBe(false);
        const dialog = container.querySelector(".factory-connect-dialog")!;
        expect(dialog.querySelector(":scope > footer .factory-runtime-use-model")?.textContent).toBe("Connect M1");
        expect(dialog.querySelector(".factory-model-metrics-button")?.textContent).toContain("Model metrics");
        expect(dialog.querySelector(".factory-runtime-card__details")).toBeNull();
        expect(choiceGroup("Agent effort").querySelector("legend small")?.textContent).toBe("Default · Ultra");
        expect(chosenValue("Experimental context management")).toBe("off");
        expect(connectManaged).not.toHaveBeenCalled();

        act(() => {
          tapChoice("Experimental context management", "experimental");
        });
        expect(connectManaged).not.toHaveBeenCalled();

        act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
        expect(connectManaged).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
          expect.objectContaining({ configuredModel: "gpt-6-astra", experimentalContextManagement: true }));
        await selectModel("GPT-5.6 Terra");
        expect(control.disabled).toBe(true);
        expect(control.closest<HTMLElement>(".factory-runtime-context-preference")!.hidden).toBe(true);
        expect(dialog.querySelector(".factory-model-metrics-button")).toBeNull();
        expect(chosenValue("Experimental context management")).toBe("off");

        act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
        expect(connectManaged).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
          expect.objectContaining({ experimentalContextManagement: false }));
        await selectModel("Claude Sonnet 4.6");
        expect(choiceGroup("Experimental context management")).toBeNull();

        act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
        expect(connectManaged.mock.lastCall![2]).not.toHaveProperty("experimentalContextManagement");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-496/UI-157: a Claude Code profile chooses its billing; clouds need their names and the API account its sign-in", async () => {
        const accounts = (apiState: "signedIn" | "signedOut"): ProviderAccountProjection => ({ ...enabledModelAccounts,
          runtimes: enabledModelAccounts.runtimes!.map((runtime) => runtime.runtimeKind === "claude-code-cli"
            ? { ...runtime, apiAccount: { state: apiState, signIn: { state: "idle", actions: [apiState === "signedIn" ? "signOut" : "signIn"] } } }
            : runtime) });
        const typeInto = (label: string, value: string) => {
          const input = [...container.querySelectorAll<HTMLLabelElement>(".factory-runtime-billing__fields label")]
            .find((entry) => entry.textContent?.startsWith(label))!.querySelector("input")!;
          act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
        };
        const connect = () => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!;
        const { connectManaged } = renderDialog([hosted("claude-code-cli", "ACP · Claude")], vi.fn(), accounts("signedOut"), "ready",
          { runtimeKind: "claude-code-cli", configuredModel: "claude-sonnet-4-6" });
        await act(async () => Promise.resolve());
        expect(chosenValue("Claude Code billing"), "Claude Code's own sign-in is the default").toBe("subscription");

        act(() => tapChoice("Claude Code billing", "anthropicApi"));
        expect(connect().disabled, "API billing waits for its sign-in").toBe(true);
        expect(container.querySelector(".factory-runtime-billing")!.textContent).toContain("Sign in for API billing in Settings → Agents → Claude Code first.");

        act(() => tapChoice("Claude Code billing", "bedrock"));
        expect(connect().disabled, "Bedrock needs its region").toBe(true);
        typeInto("AWS region", "us-east-1");
        typeInto("AWS profile", "work");
        expect(connect().disabled).toBe(false);
        act(() => connect().click());
        expect(connectManaged.mock.lastCall![2]).toEqual(expect.objectContaining({ billing: { kind: "bedrock", region: "us-east-1", awsProfile: "work" } }));

        act(() => tapChoice("Claude Code billing", "vertex"));
        expect(connect().disabled, "Vertex needs its project").toBe(true);
        typeInto("Google Cloud project ID", "Not A Project");
        expect(connect().disabled).toBe(true);
        typeInto("Google Cloud project ID", "acme-ai-prod");
        act(() => connect().click());
        expect(connectManaged.mock.lastCall![2]).toEqual(expect.objectContaining({ billing: { kind: "vertex", region: "us-east-1", projectId: "acme-ai-prod" } }));
        expect(container.querySelector('input[type="password"]'), "no key is ever typed here").toBeNull();

        renderDialog([hosted("claude-code-cli", "ACP · Claude")], connectManaged, accounts("signedIn"), "ready",
          { runtimeKind: "claude-code-cli", configuredModel: "claude-sonnet-4-6", billing: { kind: "anthropicApi" } });
        await act(async () => Promise.resolve());
        expect(chosenValue("Claude Code billing"), "a saved choice is restored").toBe("anthropicApi");
        act(() => connect().click());
        expect(connectManaged.mock.lastCall![2]).toEqual(expect.objectContaining({ billing: { kind: "anthropicApi" } }));
        act(() => tapChoice("Claude Code billing", "subscription"));
        act(() => connect().click());
        expect(connectManaged.mock.lastCall![2]).toEqual(expect.objectContaining({ billing: { kind: "subscription" } }));

        renderDialog([hosted("codex-cli", "ACP · Codex")], connectManaged, enabledModelAccounts, "ready", { runtimeKind: "codex-cli" });
        await act(async () => Promise.resolve());
        expect(choiceGroup("Claude Code billing"), "only Claude Code bills another account").toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-119 binds a qualified exact provider profile without secret or login controls", async () => {
        const connectManaged = vi.fn();
        renderDialog(
          [hosted("codex-cli", "ACP · Codex")],
          connectManaged,
          qualifiedProviderAccounts,
          "ready",
        );
        await act(async () => Promise.resolve());

        const account = choiceGroup("Provider account");
        const useModel = Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent === "Connect M1",
        )!;
        expect(account).not.toBeNull();
        expect(useModel.disabled).toBe(true);
        expect(container.querySelector('input[type="password"]')).toBeNull();

        act(() => {
          tapChoice("Provider account", "provider-profile:work");
        });
        expect(useModel.disabled).toBe(false);

        act(() => useModel.click());

        expect(connectManaged).toHaveBeenCalledWith(
          expect.objectContaining({ id: "manager-1" }),
          expect.objectContaining({ runtimeKind: "codex-cli" }),
          expect.objectContaining({
            configuredSpeed: "standard",
            providerProfileId: "provider-profile:work",
          }),
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10MODELPREFERENCES-01/UI-157: unsupported saved settings remain visible and require an explicit replacement", async () => {
      const connect = vi.fn();
      const observations = [hosted("codex-cli", "ACP · Codex")];
      const binding = { runtimeKind: "codex-cli" as const, executionBackendId: "acp-runtime",
        configuredModel: "gpt-6-astra", configuredReasoningEffort: "xhigh" as const, configuredSpeed: "fast" as const };
      renderDialog(observations, connect, enabledModelAccounts, "ready", binding);
      expect(chosenValue("Agent effort")).toBe("xhigh");
      expect(container.textContent).toContain("saved; not announced");
      expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(true);
      act(() => { tapChoice("Agent effort", "ultra"); tapChoice("Agent speed", "standard"); });
      renderDialog([...observations], connect, structuredClone(enabledModelAccounts), "ready", binding);
      expect(chosenValue("Agent effort")).toBe("ultra");
      expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(false);
      act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
      expect(connect).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ configuredReasoningEffort: "ultra", configuredSpeed: "standard" }));
      const unknown = { ...enabledModelAccounts, runtimes: enabledModelAccounts.runtimes!.map(runtime => ({ ...runtime,
        models: runtime.models.map(({ controls: _controls, ...model }) => model) })) };
      renderDialog(observations, connect, unknown, "ready", { ...binding, id: "another-agent" });
      expect(chosenValue("Agent effort")).toBe("xhigh");
      expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(false);
      act(() => container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click());
      expect(connect).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ configuredReasoningEffort: "xhigh", configuredSpeed: "fast" }));
      const future = { ...enabledModelAccounts, runtimes: enabledModelAccounts.runtimes!.map(runtime => ({ ...runtime,
        models: runtime.models.map(model => ({ ...model, controls: { reasoningEfforts: ["future"], defaultReasoningEffort: "future" } })) })) };
      renderDialog(observations, connect, future, "ready", { id: "future-agent", runtimeKind: "codex-cli", executionBackendId: "acp-runtime", configuredModel: "gpt-6-astra" });
      expect(container.textContent).toContain("cannot set these reported effort options: future");
      expect(chosenValue("Agent effort")).toBe("");
      expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.disabled).toBe(false);

    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-123 uses one unified AI model picker for every managed ACP agent", async () => {
        const { connectManaged } = renderDialog([
          { ...hosted("codex-cli", "ACP · Codex"), version: "2026.8.1" },
          hosted("claude-code-cli", "ACP · Claude", "unavailable", "backendUnavailable"),
          { ...hosted("github-copilot-cli", "ACP · GitHub Copilot"), version: "1.0.80" },
          { ...hosted("gemini-cli", "ACP · Gemini"), version: "0.40.0" },
          hosted("qwen-code-cli", "ACP · Qwen Code", "unavailable", "acpUnsupported"),
          hosted("grok-build-cli", "ACP · Grok Build", "notInstalled", "notInstalled"),
          hosted("nvidia-kimi-api", "ACP · NVIDIA Kimi K3 API"),
          {
            ...hosted("ollama-local", "ACP · Ollama (Local)"),
            configuredModel: "orchestra-qwen3.8:27b-32k",
            models: [
              ["orchestra-gemma4:26b-a4b-32k", 32_768],
              ["orchestra-gemma4:26b-a4b-64k", 65_536],
              ["orchestra-qwen3.8:27b-32k", 32_768],
              ["orchestra-qwen3.8:27b-64k", 65_536],
              ["orchestra-qwen3.8:27b-128k", 131_072],
            ].map(([id, contextWindowTokens]) => ({
              id: String(id),
              label: String(id),
              availability: "admitted" as const,
              quality: "experimental" as const,
              contextWindowTokens: Number(contextWindowTokens),
              })),
          },
        ], vi.fn(), enabledModelAccounts);
        await act(async () => Promise.resolve());

        expect(container.querySelectorAll(".factory-runtime-card")).toHaveLength(1);
        const model = container.querySelector<HTMLButtonElement>(
          'button[aria-label="AI model"]',
        )!;

        act(() => model.click());
        expect(container.querySelector('select[aria-label="Agent runtime"]')).toBeNull();
        expect(container.querySelector('[aria-label="Agent model"]')).toBeNull();
        expect(container.querySelector('select[aria-label="AI model"]')).toBeNull();

        const modelOptions = () => [
          ...container.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
        ];

        const optionByTitle = (title: string) =>

          modelOptions().find((option) => option.title === title)!;

        const chooseModel = async (title: string) => {
          await act(async () => {
            model.click();
            await Promise.resolve();
          });
          await act(async () => {
            optionByTitle(title).click();
            await Promise.resolve();
          });
        };
        expect(modelOptions().map(({ title }) => title)).toEqual(expect.arrayContaining([
          "Codex \u2014 GPT-5.6 Terra",
          "GitHub Copilot \u2014 GPT-5.4",
          "Ollama (Local) \u2014 orchestra-gemma4:26b-a4b-32k \u2014 32K context \u2014 experimental",
        ]));
        expect(modelOptions().some(({ title }) => /Gemini|Qwen Code|Grok Build|NVIDIA Kimi|llama.cpp/u.test(title))).toBe(false);
        expect(container.querySelector(".factory-model-picker__list")).not.toBeNull();
        expect(container.querySelector<HTMLInputElement>(
          'input[aria-label="Search AI models"]',
        )).not.toBeNull();
        const search = container.querySelector<HTMLInputElement>(
          'input[aria-label="Search AI models"]',
        )!;
        const setSearchValue = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!;
        await act(async () => {
          setSearchValue.call(search, "GPT-5.4");
          search.dispatchEvent(new Event("input", { bubbles: true }));
          await Promise.resolve();
        });
        expect(modelOptions().map(({ title }) => title)).toEqual([
          "GitHub Copilot \u2014 GPT-5.4",
        ]);
        await act(async () => {
          setSearchValue.call(search, "");
          search.dispatchEvent(new Event("input", { bubbles: true }));
          await Promise.resolve();
        });
        expect(container.textContent).not.toContain("Direct");
        expect(container.textContent).not.toContain("Open terminal");

        await act(async () => {
          optionByTitle("Codex \u2014 GPT-5.6 Terra").click();
          await Promise.resolve();
        });
        await act(async () => {
          tapChoice("Agent effort", "xhigh");
          tapChoice("Agent speed", "fast");
          await Promise.resolve();
        });

        act(() =>
          container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click()
        );
        expect(connectManaged).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: "manager-1" }),
          expect.objectContaining({ runtimeKind: "codex-cli" }),
          {
            configuredModel: "gpt-5.6-terra",
            configuredReasoningEffort: "xhigh",
            configuredSpeed: "fast",
            experimentalContextManagement: false,
          },
        );

        await chooseModel("Codex \u2014 GPT-6 Astra");
        expect([...choiceGroup("Agent effort").querySelectorAll<HTMLInputElement>("input")].map(({ value }) => value)).toEqual(["", "none", "ultra"]);
        expect([...choiceGroup("Agent speed").querySelectorAll<HTMLInputElement>("input")].map(({ value }) => value)).toEqual(["standard"]);
        expect(chosenValue("Agent effort")).toBe("");
        expect(chosenValue("Agent speed")).toBe("standard");
        act(() => tapChoice("Agent effort", "ultra"));
        await chooseModel("GitHub Copilot \u2014 GPT-5.4");
        expect([...choiceGroup("Agent effort").querySelectorAll<HTMLInputElement>("input")].map(({ value }) => value)).toEqual([""]);
        expect(container.textContent).toContain("has not announced effort or speed options");

        await chooseModel(
          "Ollama (Local) \u2014 orchestra-qwen3.8:27b-32k \u2014 32K context \u2014 experimental",
        );

        act(() =>
          container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")!.click()
        );
        expect(connectManaged).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: "manager-1" }),
          expect.objectContaining({ runtimeKind: "ollama-local" }),
          { configuredModel: "orchestra-qwen3.8:27b-32k" },
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157: provisional CLI discovery is labelled as checking, not missing", async () => {
        renderDialog([{ ...hosted("codex-cli", "ACP · Codex", "notInstalled", "notInstalled"), startupPending: true }],
          vi.fn(), undefined, "notConfigured", { runtimeKind: "codex-cli", executionBackendId: "acp-runtime", configuredModel: "gpt-5.6-sol" });
        await act(async () => Promise.resolve());
        expect(container.textContent).toContain("Checking installation");
        expect(container.textContent).not.toContain("Not installed");
        act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
        expect(container.textContent).toContain("Checking installed runtime");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157: deferred discovery stays neutral in the runtime card and the disabled model choice", async () => {
        renderDialog([{ ...hosted("codex-cli", "ACP · Codex", "unavailable", "backendUnavailable"), discoveryState: "notChecked" }],
          vi.fn(), undefined, "notConfigured", { runtimeKind: "codex-cli", executionBackendId: "acp-runtime", configuredModel: "gpt-5.6-sol" });
        await act(async () => Promise.resolve());
        expect(container.querySelector(".factory-runtime-card__availability")?.textContent).toBe("Not checked yet");
        act(() => container.querySelector<HTMLButtonElement>('button[aria-label="AI model"]')!.click());
        const option = container.querySelector<HTMLButtonElement>('button[role="option"]')!;
        expect(option.disabled).toBe(true);
        expect(option.textContent).toContain("Not checked yet");
        expect(option.textContent).not.toContain("Unavailable for this runtime");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P8-122 explains how to make an unavailable Copilot runtime selectable", async () => {
        renderDialog([
          hosted(
            "github-copilot-cli",
            "ACP · GitHub Copilot",
            "notInstalled",
            "notInstalled",
          ),
        ]);
        await act(async () => Promise.resolve());

        expect(container.textContent).toContain(
          "Install GitHub Copilot, sign in with copilot login, then restart Orchestra.",
        );
        expect(container.querySelector<HTMLButtonElement>(".factory-runtime-use-model")?.disabled)
          .toBe(true);
        expect(container.textContent).toContain("Manage models in Settings");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
