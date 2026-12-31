// Verifies provider account setup, model discovery, preferences, and credentials UI.
import { bundledMcpSettings } from "@orchestra/schemas/wire/mcp";
import { SettingsMcpConnections } from "../SettingsMcpConnections.js";
import { McpConnectionClient, type McpConnectionClientPort } from "../../client/mcp-connections.js";
import { parseMcpConfiguration } from "../../core/mcp-connection.js";

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { ProviderAccountClientPort } from "../../client/provider-accounts.js";
import type { CustomEndpointLocation, ProviderAccountProjection, ProviderRuntime } from "../../core/provider-account.js";
import { ServiceRequestError } from "../../client/service-request-error.js";
import { rebaseModelDraft } from "../../core/provider-model-draft.js";
import { SettingsProviderAccounts } from "../SettingsProviderAccounts.js";
import { OpenRouterModelBrowser } from "../OpenRouterModelBrowser.js";
import type { ProviderModelBrowsePage } from "../../core/provider-model-browser.js";
import { openRouterSettingsFixture, providerSettingsFixture } from "./provider-settings-fixture.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
};

/** Builds the provider-model client used by settings journeys. */ function modelClient(): ProviderAccountClientPort {
  return { load: vi.fn(async () => providerSettingsFixture()), refresh: vi.fn(), setModelPreferences: vi.fn(), connectCustomModel: vi.fn(), refreshCustomModel: vi.fn(), create: vi.fn(), beginLogin: vi.fn(), markAwaiting: vi.fn(), startVerification: vi.fn(), completeVerification: vi.fn(), cancelLogin: vi.fn(), attachCredential: vi.fn(), disconnect: vi.fn(), remove: vi.fn() };
}

/** Builds API provider setup state for account configuration. */ function apiSetup() {
  const client = modelClient();
  const initial = { ...providerSettingsFixture(), drivers: openRouterSettingsFixture().drivers };
  vi.mocked(client.load).mockResolvedValue(initial);
  const created: ProviderAccountProjection = { ...initial, version: 1, profiles: [{
    id: "provider-profile:new", providerKind: "openrouter", runtimeKind: "openrouter-api", label: "Personal account",
    authenticationMethod: "apiKey", driverId: "openrouter.api", state: "signedOut", reason: "apiKeyRequired",
    credentialPosture: "unknown", revision: 1, referenceCount: 0, availableActions: ["remove"],
    createdAt: "2026-09-05T00:00:00.000Z", updatedAt: "2026-09-05T00:00:00.000Z",
  }] };
  const attached: ProviderAccountProjection = { ...created, version: 2, profiles: [{ ...created.profiles[0]!,
    revision: 2, credentialRef: "credential:opaque-new", vaultVersion: 1, credentialPosture: "current", availableActions: ["verify", "rotate"],
  }] };
  vi.mocked(client.create).mockResolvedValue(created);
  vi.mocked(client.attachCredential).mockResolvedValue(attached);
  vi.mocked(client.completeVerification).mockResolvedValue({ ...attached, version: 3, profiles: [{ ...attached.profiles[0]!, state: "ready", reason: "authenticated" }] });
  const keychain = { beginSecureEntry: vi.fn(async () => ({ credentialRef: "credential:opaque-new", vaultVersion: 1 })),
    rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
  return { client, keychain, created, attached };
}

/** Renders the API setup form with deterministic dependencies. */ async function renderApiSetup(client: ProviderAccountClientPort, keychain: ReturnType<typeof apiSetup>["keychain"]) {
  await act(async () => root.render(<SettingsProviderAccounts client={client} keychain={keychain} />));
  const toggle = container.querySelector<HTMLButtonElement>('.factory-settings__provider-header button[aria-expanded]')!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector(".factory-settings__provider-form")).toBeNull();
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-controls")).toBe(container.querySelector(".factory-settings__provider-form")!.id);
}

/** Enters the provider account name through the rendered input. */ function enterAccountName(value: string) {

  act(() => {
    const input = container.querySelector<HTMLInputElement>(".factory-settings__provider-form input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Renders model preferences for the selected provider account. */ async function renderModels(client: ProviderAccountClientPort) {
  await act(async () => root.render(<SettingsProviderAccounts client={client}
    keychain={{ beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() }} />));
}

/** Builds the cockpit projection consumed by the rendered journey. */ function projection(
  state: string,
  reason: string,
  revision: number,
  activeSession: ReturnType<typeof session> | undefined,
): ProviderAccountProjection {
  return {
    id: "provider-accounts:local-user",
    tenantId: "local",
    subjectId: "local-user",
    version: revision,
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
      state: state === "ready" ? "ready" : "actionRequired",
      reason: state === "ready" ? "readyForAgents" : "providerSignInRequired",
      observedAt: "2026-08-30T00:00:00.000Z",
      runtimeVersion: "1.2.3",
      profileRequired: true,
      readyProfileIds: state === "ready" ? ["provider-profile:1"] : [],
    }],
    profiles: [{
      id: "provider-profile:1",
      providerKind: "openai",
      runtimeKind: "codex-cli",
      label: "Work Codex",
      authenticationMethod: "oauth",
      driverId: "codex.subscription",
      state: state as ProviderAccountProjection["profiles"][number]["state"],
      reason,
      credentialPosture: "notApplicable",
      revision,
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-08-30T00:00:00.000Z",
      ...(activeSession === undefined ? {} : { activeSession }),
      referenceCount: 0,
      availableActions: state === "signedOut" ? ["signIn", "remove"] : [],
    }],
  };
}

/** Builds the settings session used by provider-account requests. */ function session(state: "starting" | "awaitingHuman" | "verifying") {
  return {
    id: "provider-auth-session:1",
    state,
    createdAt: "2026-08-30T00:00:00.000Z",
    expiresAt: "2026-08-30T00:15:00.000Z",
  };
}

/** Build saved Codex choices at an exact registry version for concurrent editing journeys. */
function codexChoices(version: number, enabledModelIds: readonly string[], defaultModelId = ""): ProviderAccountProjection {
  const fixture = providerSettingsFixture();
  const runtime = fixture.runtimes!.find(entry => entry.runtimeKind === "codex-cli")!;
  return { ...fixture, version, runtimes: [{ ...runtime,
    preferences: { runtimeKind: "codex-cli", enabledModelIds, defaultModelId },
    models: [["", "Provider default"], ["gpt-6-astra", "GPT-6 Astra"], ["gpt-6.1-sol", "6.1 Sol"]].map(([id, label]) => ({
      id: id!, label: label!, available: true, enabled: enabledModelIds.includes(id!), isDefault: id === defaultModelId,
    })),
  }] };
}

/** Select the exact Codex editor's save action. */
function saveCodexModels(): HTMLButtonElement {
  return [...container.querySelectorAll<HTMLButtonElement>('article[data-provider="codex-cli"] button')]
    .find(button => button.textContent === "Save models")!;
}

/** Model the actual typed loopback rejection, without reading an error response body. */
function modelSaveFailure(status = 409): ServiceRequestError {
  return new ServiceRequestError("PROVIDER_ACCOUNT_REQUEST_REFUSED", { status, headers: new Headers() });
}

it("UI-157/NFR-MNT-001: settings-provider-accounts scenario", async () => {
  await assertUICase("UI-157: capability checks show stale evidence and require paid usage confirmation", async () => {
    const base = codexChoices(4, ["gpt-6-astra"], "gpt-6-astra");
    const runtime = { ...base.runtimes![0]!, runtimeVersion: "1.2.3" };
    const projection = { ...base, runtimes: [runtime] };
    const snapshot = { runtimeKind: "codex-cli", runtimeVersion: "1.2.3", version: 4, confirmationId: "consent",
      models: [{ modelId: "gpt-6-astra", testable: true, measurement: { runtimeVersion: "1.2.1", stale: true,
        checkedAt: "2026-01-01T00:00:00.000Z", report: { tools: "verified", editing: "unproven", resume: "untested",
          vision: "untested", stoppedAt: "resume", reason: "sessionUnavailable", turnsRequested: 2 } } }] } as const;
    const read = vi.fn().mockResolvedValue(snapshot);
    const post = vi.fn().mockResolvedValue(snapshot);
    const client = { ...modelClient(), load: vi.fn().mockResolvedValue(projection), providerCapabilities: read, testProviderCapabilities: post };
    await renderModels(client);
    expect(read).not.toHaveBeenCalled();
    const panel = container.querySelector<HTMLDetailsElement>(".provider-capabilities")!;
    await act(async () => { panel.open = true; panel.dispatchEvent(new Event("toggle")); });
    expect(read).toHaveBeenCalledWith("codex-cli");
    expect(panel.textContent).toContain("Stale results");
    expect(panel.textContent).toContain("Runtime 1.2.1");
    expect([...panel.querySelectorAll("dd")].map(node => node.textContent)).toEqual(["Verified", "Not verified", "Failed", "Untested"]);
    expect(panel.textContent).toContain("session could not be restored");
    const click = async (label: string) => act(async () => {
      [...panel.querySelectorAll("button")].find(button => button.textContent === label)!.click();
    });
    await click("Retest model");
    expect(panel.textContent).toContain("credits");
    await click("Cancel");
    expect(post).not.toHaveBeenCalled();
    await click("Retest model");
    await click("Run live check");
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ runtimeKind: "codex-cli", modelId: "gpt-6-astra", confirmationId: "consent", acceptLiveUsage: true });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157: reopening Agents picks up the replaced Codex catalog without another provider probe", async () => {
    const original = codexChoices(8, [""]);
    const runtime = { ...original.runtimes![0]!, discoveryState: "checked" as const };
    const cachedProjection = { ...original, runtimes: [runtime] };
    const updated = { ...original, runtimes: [{ ...runtime, models: [...runtime.models,
      { id: "gpt-6.3-astra", label: "6.3 Astra", available: true, enabled: false, isDefault: false }] }] };
    const client = { ...modelClient(), cachedProjection, loadCached: vi.fn().mockResolvedValue(cachedProjection) };
    vi.mocked(client.load).mockResolvedValue(updated);
    await renderModels(client);
    expect(client.load).toHaveBeenCalledTimes(1);
    expect(client.refresh).not.toHaveBeenCalled();
    expect(container.textContent).toContain("6.3 Astra");
    expect(client.setModelPreferences).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10MUSE-03/UI-157: Muse Settings lists only announced models and provider-owned sign-in", async () => {
    const client = modelClient();
    const initial = providerSettingsFixture();
    const runtime = { runtimeKind: "muse-code-cli", displayName: "Muse Code", category: "acp" as const,
      state: "actionRequired" as const, reason: "providerSignInRequired" as const, observedAt: "2026-10-12T00:00:00.000Z",
      preferences: { runtimeKind: "muse-code-cli", enabledModelIds: ["announced-fixture-model"], defaultModelId: "announced-fixture-model" },
      models: [{ id: "announced-fixture-model", label: "Announced Muse model", enabled: true, isDefault: true }] };
    vi.mocked(client.load).mockResolvedValue({ ...initial, profiles: [], drivers: [], launchability: [], runtimes: [runtime] });
    await renderModels(client);
    expect(container.querySelector('[data-provider="muse-code-cli"]')).not.toBeNull();
    expect(container.textContent).toContain("Announced Muse model");
    expect(container.textContent).toContain("Finish sign-in in Muse Code, then refresh.");
    expect(client.beginLogin).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10MODELSAVE-01/UI-157: a stale Save recognizes the exact choices already saved elsewhere", async () => {
    const client = modelClient();
    vi.mocked(client.load).mockResolvedValueOnce(codexChoices(57, [""]))
      .mockResolvedValue(codexChoices(58, ["", "gpt-6.1-sol"]));
    vi.mocked(client.setModelPreferences).mockRejectedValueOnce(modelSaveFailure());
    await renderModels(client);
    act(() => container.querySelector<HTMLInputElement>('input[aria-label="6.1 Sol"]')!.click());
    await act(async () => saveCodexModels().click());
    expect(client.setModelPreferences).toHaveBeenCalledTimes(1);
    expect(client.load).toHaveBeenCalledTimes(2);
    expect(client.refresh).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Model preferences saved.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(saveCodexModels().disabled).toBe(true);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10MODELSAVE-01/UI-157: stale version recovery preserves an external enable and the edited default", async () => {
    const client = modelClient();
    vi.mocked(client.load).mockResolvedValueOnce(codexChoices(0, [""]))
      .mockResolvedValue(codexChoices(1, ["", "gpt-6-astra"]));
    vi.mocked(client.setModelPreferences).mockRejectedValueOnce(modelSaveFailure())
      .mockImplementation(async input => codexChoices(input.expectedVersion + 1, input.enabledModelIds, input.defaultModelId));
    await renderModels(client);
    act(() => container.querySelector<HTMLInputElement>('input[aria-label="6.1 Sol"]')!.click());
    act(() => container.querySelector<HTMLInputElement>('input[type="radio"][value="gpt-6.1-sol"]')!.click());
    await act(async () => saveCodexModels().click());
    expect(client.setModelPreferences).toHaveBeenCalledTimes(2);
    expect(client.setModelPreferences).toHaveBeenLastCalledWith({ runtimeKind: "codex-cli", expectedVersion: 1,
      enabledModelIds: ["", "gpt-6-astra", "gpt-6.1-sol"], defaultModelId: "gpt-6.1-sol" });
    expect(container.querySelector<HTMLInputElement>('input[aria-label="GPT-6 Astra"]')!.checked).toBe(true);
    expect(container.textContent).toContain("Model preferences saved.");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10MODELSAVE-01/UI-157: refresh and a failed POST retain independent saved edits on the next Save", async () => {
    const client = modelClient();
    vi.mocked(client.load).mockResolvedValue(codexChoices(0, [""]));
    vi.mocked(client.refresh).mockResolvedValue(codexChoices(1, ["", "gpt-6-astra"]));
    vi.mocked(client.setModelPreferences).mockRejectedValueOnce(modelSaveFailure(503))
      .mockImplementation(async input => codexChoices(2, input.enabledModelIds, input.defaultModelId));
    await renderModels(client);
    act(() => container.querySelector<HTMLInputElement>('input[aria-label="6.1 Sol"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!.click());
    await act(async () => saveCodexModels().click());
    expect(client.setModelPreferences).toHaveBeenCalledTimes(1);
    expect(client.load).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="6.1 Sol"]')!.checked).toBe(true);
    await act(async () => saveCodexModels().click());
    for (const [input] of vi.mocked(client.setModelPreferences).mock.calls) {
      expect(input.enabledModelIds).toEqual(["", "gpt-6-astra", "gpt-6.1-sol"]);
      expect(input.expectedVersion).toBe(1);
    }
    expect(container.textContent).toContain("Model preferences saved.");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10MODELSAVE-01/UI-157: conflicting defaults preserve the draft until saved choices are explicitly adopted", async () => {
    const client = modelClient();
    const enabled = ["", "gpt-6-astra", "gpt-6.1-sol"];
    vi.mocked(client.load).mockResolvedValueOnce(codexChoices(0, enabled))
      .mockResolvedValue(codexChoices(1, enabled, "gpt-6.1-sol"));
    vi.mocked(client.setModelPreferences).mockRejectedValue(modelSaveFailure());
    await renderModels(client);
    act(() => container.querySelector<HTMLInputElement>('input[type="radio"][value="gpt-6-astra"]')!.click());
    await act(async () => saveCodexModels().click());
    expect(client.setModelPreferences).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLInputElement>('input[type="radio"][value="gpt-6-astra"]')!.checked).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Saved model choices changed");
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Use saved choices")!.click());
    expect(container.querySelector<HTMLInputElement>('input[type="radio"][value="gpt-6.1-sol"]')!.checked).toBe(true);
    expect(saveCodexModels().disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10MODELSAVE-01/UI-157: repeated conflicts stop after one retry and keep the edited selections", async () => {
    const client = modelClient();
    vi.mocked(client.load).mockResolvedValueOnce(codexChoices(0, [""]))
      .mockResolvedValueOnce(codexChoices(1, [""]))
      .mockResolvedValue(codexChoices(2, [""]));
    vi.mocked(client.setModelPreferences).mockRejectedValue(modelSaveFailure());
    await renderModels(client);
    act(() => container.querySelector<HTMLInputElement>('input[aria-label="6.1 Sol"]')!.click());
    await act(async () => saveCodexModels().click());
    expect(client.setModelPreferences).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="6.1 Sol"]')!.checked).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Your selections are kept");
    expect(saveCodexModels().disabled).toBe(false);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10MODELSAVE-01/UI-157: a combined selection cannot disable a concurrent default or mix image accounts", async () => {
    const baseline = { runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-astra"], defaultModelId: "" };
    expect(rebaseModelDraft(baseline, { ...baseline, enabledModelIds: [""] }, { ...baseline, defaultModelId: "gpt-6-astra" })).toBeUndefined();
    const image = { runtimeKind: "openrouter-api", enabledModelIds: ["fixture/chat"], defaultModelId: "",
      imageModelId: "fixture/image", imageProviderProfileId: "profile:one" };
    expect(rebaseModelDraft(image, { ...image, imageModelId: "fixture/image-two" },
      { ...image, imageProviderProfileId: "profile:two" })).toBeUndefined();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157/ADR-246: bundled servers have switches without endpoint editing or deletion", async () => {
    let configuration = { version: 0, connections: [], bundledServers: bundledMcpSettings() };
    const client: McpConnectionClientPort = {
      load: vi.fn(async () => configuration), save: vi.fn(), test: vi.fn(),
      change: vi.fn(async (id, action) => configuration = { ...configuration, version: configuration.version + 1,
        bundledServers: configuration.bundledServers.map(server => server.id === id ? { ...server, enabled: action === "enable" } : server) }),
    };
    await act(async () => root.render(<SettingsMcpConnections client={client} />));
    const list = container.querySelector('[aria-label="Bundled MCP servers"]')!;
    expect(list.querySelectorAll("li")).toHaveLength(10);
    const scene = list.querySelector<HTMLButtonElement>('[aria-label="3D Creation MCP"]')!;
    expect(scene.getAttribute("aria-checked")).toBe("true");
    expect(scene.closest("li")?.textContent).toContain("Blender, Godot, Three.js and FFmpeg");
    expect(scene.closest("li")?.textContent).toContain("Each paid request needs your approval and fal API key");
    expect(list.querySelector('[aria-label="Video Creation MCP"]')?.getAttribute("aria-checked")).toBe("true");
    expect(list.textContent).toContain("The first render downloads the tools it needs");
    expect(list.textContent).toContain("Windows-MCP");
    expect(list.textContent).toContain("Chrome DevTools");
    expect(list.textContent).not.toContain("Delete");
    expect(list.textContent).not.toContain("Edit");
    // P10SETTINGSDESIGN-01: each bundled server has one switch, named for the server.
    const toggle = list.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect([toggle.getAttribute("aria-label"), toggle.getAttribute("aria-checked")]).toEqual(["Windows-MCP", "true"]);
    await act(async () => { list.querySelector("button")!.click(); });
    expect(client.change).toHaveBeenCalledWith("bundled:windows-mcp", "disable", 0);
    expect(list.textContent).toContain("Disabled");
    expect(list.querySelector('button[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
    await act(async () => { scene.click(); });
    expect(client.change).toHaveBeenLastCalledWith("bundled:3d-creation", "disable", 1);
    expect(scene.getAttribute("aria-checked")).toBe("false");
    await act(async () => { scene.click(); });
    expect(client.change).toHaveBeenLastCalledWith("bundled:3d-creation", "enable", 2);
    expect(scene.getAttribute("aria-checked")).toBe("true");
    for (const [name, component] of [["2D Art", "art"], ["Audio", "audio"], ["Studio", "studio"]]) {
      const control = list.querySelector<HTMLButtonElement>('[aria-label="' + name + ' Creation MCP"]')!;
      expect(control.getAttribute("aria-checked")).toBe("true");
      await act(async () => control.click());
      expect(client.change).toHaveBeenLastCalledWith("bundled:" + component + "-creation", "disable", expect.any(Number));
      expect(control.getAttribute("aria-checked")).toBe("false");
    }
    expect(list.querySelector('[aria-label="Video Creation MCP"]')?.getAttribute("aria-checked")).toBe("true");
    expect(client.test).not.toHaveBeenCalled();
    await act(async () => root.render(<div />));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157/ADR-481: the bundled browser shows its windows only when the human turns them on", async () => {
    let configuration = { version: 0, connections: [], bundledServers: bundledMcpSettings() };
    const client: McpConnectionClientPort = {
      load: vi.fn(async () => configuration), save: vi.fn(), test: vi.fn(),
      change: vi.fn(async (id, action) => configuration = { ...configuration, version: configuration.version + 1,
        bundledServers: configuration.bundledServers.map(server => server.id === id ? { ...server, showWindow: action === "showWindow" } : server) }),
    };
    await act(async () => root.render(<SettingsMcpConnections client={client} />));
    const list = container.querySelector('[aria-label="Bundled MCP servers"]')!;
    const windowSwitch = () => [...list.querySelectorAll<HTMLButtonElement>('button[role="switch"][aria-labelledby]')];
    // Only the server whose settings carry showWindow (Playwright) offers it; its browsers start hidden.
    expect(windowSwitch()).toHaveLength(1);
    expect(windowSwitch()[0]!.closest("li")!.querySelector("h4")!.textContent).toBe("Playwright");
    expect(container.ownerDocument.getElementById(windowSwitch()[0]!.getAttribute("aria-labelledby")!)!.textContent).toBe("Show browser windows");
    expect(windowSwitch()[0]!.getAttribute("aria-checked")).toBe("false");
    expect(list.textContent).toContain("Agents' browsers run hidden.");
    await act(async () => { windowSwitch()[0]!.click(); });
    expect(client.change).toHaveBeenCalledWith("bundled:playwright", "showWindow", 0);
    expect(windowSwitch()[0]!.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Browsers agents open from now on show their windows.");
    await act(async () => { windowSwitch()[0]!.click(); });
    expect(client.change).toHaveBeenLastCalledWith("bundled:playwright", "hideWindow", 1);
    expect(windowSwitch()[0]!.getAttribute("aria-checked")).toBe("false");
    await act(async () => root.render(<div />));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157/FR-TOOL-004: choose a component provider, preserve an unavailable selection, and restore the built-in", async () => {
    const discovery = { name: "Team tools", version: "1", observedAt: "2026-09-19T00:00:00.000Z",
      tools: 2, resources: 0, resourceTemplates: 0, prompts: 0, capabilities: { tools: true, resources: false, prompts: false } };
    const provider = { id: "connection:tools", enabled: true, revision: 1, url: "https://team.example.test/mcp", discovery };
    let configuration: import("../../core/mcp-connection.js").McpConfiguration = {
      version: 2, connections: [provider, { ...provider, id: "connection:off", enabled: false },
        { ...provider, id: "connection:empty", discovery: { ...discovery, tools: 0 } }],
      bundledServers: bundledMcpSettings(), componentProviders: {},
    };
    // Route the real HTTP client through a versioned fixture response so the selection and transport agree.
    const fetchImpl = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(new URL(String(url)).pathname).toBe("/settings/mcp/components/desktop/provider");
        expect(body.expectedVersion).toBe(configuration.version);
        expect(body.idempotencyKey).toMatch(/^[a-f0-9-]{36}$/u);
        expect(new Headers(init.headers).get("Idempotency-Key")).toBe(body.idempotencyKey);
        configuration = { ...configuration, version: configuration.version + 1,
          componentProviders: body.connectionId === null ? {} : { desktop: body.connectionId } };
      }
      return Response.json(configuration);
    });
    const client = new McpConnectionClient({
      serviceBaseUrl: "http://127.0.0.1:8000", sessionAuthorization: "human-session-token",
    } as import("../../shell/ports.js").ConnectionBootstrap, fetchImpl);
    const selector = () => container.querySelector<HTMLSelectElement>('select[aria-label="Provider for Desktop control"]')!;
    const choose = async (value: string) => {
      await act(async () => { selector().value = value; selector().dispatchEvent(new Event("change", { bubbles: true })); });
    };
    await act(async () => root.render(<SettingsMcpConnections client={client} />));
    expect(container.querySelectorAll('[aria-label="Component providers"] select')).toHaveLength(11);
    expect(container.querySelector('select[aria-label="Provider for 3D creation"]')).not.toBeNull();
    expect(container.querySelector('select[aria-label="Provider for Project memory"]')).not.toBeNull();
    expect([...selector().options].map(option => option.value)).toEqual(["", provider.id]);
    await choose(provider.id);
    expect(selector().value).toBe(provider.id);
    expect(container.querySelector('button[role="switch"][aria-label="Windows-MCP"]')).toBeNull();
    await act(async () => root.render(<div />));
    configuration = { ...configuration, connections: [], version: configuration.version + 1 };
    await act(async () => root.render(<SettingsMcpConnections client={client} />));
    expect(selector().selectedOptions[0]?.textContent).toContain("Removed server (unavailable)");
    expect(selector().disabled).toBe(false);
    await choose("");
    expect(selector().value).toBe("");
    expect(container.querySelector('button[role="switch"][aria-label="Windows-MCP"]')).not.toBeNull();
    expect(container.textContent).toContain("Built-in provider restored.");
    expect(parseMcpConfiguration({ version: 0, connections: [] }).componentProviders).toBeUndefined();
    expect(() => parseMcpConfiguration({ version: 0, connections: [], componentProviders: { invalid: provider.id } })).toThrow();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157/FR-TOOL-001: MCP settings discover, toggle and delete user-owned endpoints", async () => {
    const discovery = { name: "Fixture MCP", version: "1", observedAt: "2026-09-19T00:00:00.000Z", tools: 2, resources: 0, resourceTemplates: 0, prompts: 0, capabilities: { tools: true, resources: false, prompts: false } };
    let configuration = { version: 0, connections: [] as import("../../core/mcp-connection.js").McpConnection[] };
    const client: McpConnectionClientPort = { load: vi.fn(async () => configuration), save: vi.fn(async input => configuration = { version: 1, connections: [{ ...input, id: "connection:one", revision: 1, discovery }] }), change: vi.fn(async (_id, action) => configuration = { version: configuration.version + 1, connections: action === "delete" ? [] : configuration.connections.map(c => ({ ...c, enabled: action === "enable" })) }), test: vi.fn(async () => discovery) };
    await act(async () => root.render(<SettingsMcpConnections client={client} />));
    const click = async (label: string) => { await act(async () => { [...container.querySelectorAll("button")].find(b => b.textContent === label)!.click(); }); };
    await click("Add MCP");
    const input = container.querySelector("input")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "http://127.0.0.1:8080/mcp"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(client.save).toHaveBeenCalledWith({ expectedVersion: 0, url: "http://127.0.0.1:8080/mcp", enabled: true });
    expect(container.textContent).toContain("Fixture MCP"); expect(container.textContent).toContain("2 tools");
    expect(document.activeElement?.textContent).toBe("Add MCP");
    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Enable Fixture MCP"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(configuration.connections[0]!.enabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const row = toggle.closest("li")!;
    await click("Test connection"); expect(client.test).toHaveBeenCalledWith("connection:one");
    expect(row.querySelector('[role="status"]')?.textContent).toBe("Fixture MCP connected. 2 tools available.");
    vi.mocked(client.test).mockRejectedValueOnce(new Error("MCP_REQUEST_TIMEOUT"));
    await click("Test connection");
    expect(row.querySelector('[role="alert"]')?.textContent).toContain("did not respond in time");
    expect(row.querySelector('[role="status"]')).toBeNull();
    await click("Edit");
    expect(document.activeElement).toBe(container.querySelector('input[type="url"]'));
    await click("Cancel");
    expect(document.activeElement?.textContent).toBe("Edit");
    const changesBeforeDelete = vi.mocked(client.change).mock.calls.length;
    await click("Delete");
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(container.textContent).toContain("Delete Fixture MCP?");
    await click("Cancel");
    expect(document.activeElement?.textContent).toBe("Delete");
    await click("Delete");
    expect(client.change).toHaveBeenCalledTimes(changesBeforeDelete);
    await click("Delete connection");
    expect(client.change).toHaveBeenCalledTimes(changesBeforeDelete + 1);
    expect(container.textContent).toContain("No additional MCP connections");
    expect(container.textContent).toContain("Active calls can finish. New calls cannot use this connection");
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(configuration), { status: 200 }));
    const http = new McpConnectionClient({ serviceBaseUrl: "http://127.0.0.1:8000", sessionAuthorization: "human-session-token" } as import("../../shell/ports.js").ConnectionBootstrap, fetchImpl);
    await http.save({ expectedVersion: configuration.version, url: "http://127.0.0.1:8080/mcp", enabled: true });
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe("error"); expect(new Headers(init.headers).get("X-Orchestra-Session")).toBe("human-session-token");
    expect(init.body).not.toContain("apiKey");
    expect(parseMcpConfiguration(configuration)).toEqual(configuration);
    expect(() => parseMcpConfiguration({ version: 0, connections: [{ id: "broken" }] })).toThrow();
    const key = { credentialRef: "11111111-1111-4111-8111-111111111111", vaultVersion: 1 };
    const keychain: import("../../shell/ports.js").KeychainPort = { beginSecureEntry: vi.fn(async () => key),
      rotateSecureEntry: vi.fn(), metadata: vi.fn(), delete: vi.fn(async () => undefined) };
    await act(async () => root.render(<SettingsMcpConnections client={client} keychain={keychain} />));
    await click("Add MCP"); await act(async () => { const mode = container.querySelector<HTMLSelectElement>("select")!; mode.value = "apiKey"; mode.dispatchEvent(new Event("change", { bubbles: true })); }); await click("Add API key");
    vi.mocked(client.save).mockRejectedValueOnce(new Error("MCP_REQUEST_TIMEOUT"));
    await act(async () => { const field = container.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "http://127.0.0.1:8080/mcp"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(container.textContent).toContain("did not respond in time");
    await click("Cancel"); expect(keychain.delete).not.toHaveBeenCalled(); // Save may have committed.
    await click("Add MCP"); await act(async () => { const mode = container.querySelector<HTMLSelectElement>("select")!; mode.value = "apiKey"; mode.dispatchEvent(new Event("change", { bubbles: true })); }); await click("Add API key"); await click("Cancel");
    expect(keychain.delete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ credentialRef: key.credentialRef, expectedVaultVersion: 1 }));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157/NFR-SUP-001: the MCP client binds the browser fetch receiver", async () => {
    const configuration = { version: 0, connections: [], bundledServers: bundledMcpSettings() };
    const originalFetch = globalThis.fetch;
    const browserFetch = vi.fn(function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(new Response(JSON.stringify(configuration), { status: 200 }));
    });
    vi.stubGlobal("fetch", browserFetch);
    try {
      const client = new McpConnectionClient({
        serviceBaseUrl: "http://127.0.0.1:8000",
        sessionAuthorization: "human-session-token",
      } as import("../../shell/ports.js").ConnectionBootstrap);
      expect(await client.load()).toEqual(configuration);
      expect(browserFetch).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-236/UI-157: Local adds URL-only or native-key connections without a name or model-ID field", async () => {
    const { client, keychain } = apiSetup();
    const initial = providerSettingsFixture();
    vi.mocked(client.load).mockResolvedValue(initial);
    const connected: ProviderAccountProjection = { ...initial, version: 1, profiles: [{
      id: "profile:custom", providerKind: "custom", runtimeKind: "custom-api", label: "Discovered model",
      authenticationMethod: "local", driverId: "custom.api", state: "ready", reason: "authenticated", credentialPosture: "notApplicable",
      revision: 1, referenceCount: 0, availableActions: ["remove"], createdAt: "2026-09-18T00:00:00.000Z", updatedAt: "2026-09-18T00:00:00.000Z",
      customEndpoint: { baseUrl: "http://127.0.0.1:8080/v1", observedAt: "2026-09-18T00:00:00.000Z",
        models: [{ id: `custom-${"a".repeat(48)}`, upstreamId: "model.gguf", label: "Discovered model", contextWindowTokens: 196608, tools: true }] },
    }] };
    vi.mocked(client.connectCustomModel).mockResolvedValue(connected);
    vi.mocked(client.refreshCustomModel).mockRejectedValue(new Error("CUSTOM_MODEL_HTTP_503"));
    await act(async () => root.render(<SettingsProviderAccounts client={client} keychain={keychain} />));
    const local = () => container.querySelector<HTMLElement>('[data-provider="custom-api"]')!;
    const click = async (label: string) => act(async () => {
      [...local().querySelectorAll("button")].find(button => button.textContent === label)!.click();
    });
    expect(client.connectCustomModel).not.toHaveBeenCalled();
    act(() => local().querySelector("summary")!.click());
    await click("Add agent");
    expect(local().querySelectorAll("input")).toHaveLength(1);
    const setUrl = () => act(() => {
      const input = local().querySelector<HTMLInputElement>('input[type="url"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "http://127.0.0.1:8080");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    setUrl();
    await click("Discover and add");
    expect(client.connectCustomModel).toHaveBeenLastCalledWith({ expectedVersion: 0, url: "http://127.0.0.1:8080" });
    expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
    expect(local().textContent).toContain("Discovered model");
    await click("Refresh models");
    expect(local().querySelector('[role="alert"]')).not.toBeNull();
    expect(local().textContent).toContain("Discovered model");
    vi.mocked(client.refreshCustomModel).mockRejectedValueOnce(new Error("CUSTOM_MODEL_PROXY_UNAUTHORIZED"));
    await click("Refresh models");
    expect(local().querySelector('[role="alert"]')?.textContent).toContain("Try again using the saved key");
    vi.mocked(client.refreshCustomModel).mockRejectedValueOnce(new Error("CUSTOM_MODEL_KEY_INVALID"));
    await click("Refresh models");
    expect(local().querySelector('[role="alert"]')?.textContent).toContain("saved API key is empty or invalid");
    await click("Add agent");
    await click("Add API key");
    setUrl();
    await click("Discover and add");
    expect(client.connectCustomModel).toHaveBeenLastCalledWith({ expectedVersion: 1, url: "http://127.0.0.1:8080",
      credentialRef: "credential:opaque-new", vaultVersion: 1 });
    expect(local().querySelector('input[type="password"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-411/P10APIPROVIDERSUX-01/UI-157: Add provider account keeps failure beside retry and retains its saved key", async () => {
    const client = modelClient();
    const customDriver = { driverId: "custom.api", providerKind: "custom", runtimeKind: "custom-api", displayName: "Local",
      authenticationMethods: ["local", "apiKey"] as const, nativeDriverId: "custom.api", loginQualified: true, disconnectQualified: true };
    const initial: ProviderAccountProjection = { ...providerSettingsFixture(), drivers: [...openRouterSettingsFixture().drivers, customDriver] };
    vi.mocked(client.load).mockResolvedValue(initial);
    const endpointProfile = (id: string, label: string, baseUrl: string, kind?: "api") => ({
      id, providerKind: "custom", runtimeKind: "custom-api", label, authenticationMethod: kind === "api" ? "apiKey" as const : "local" as const,
      driverId: "custom.api", state: "ready" as const, reason: "authenticated", credentialPosture: "notApplicable" as const, revision: 1,
      referenceCount: 0, availableActions: ["remove" as const], createdAt: "2026-10-15T00:00:00.000Z", updatedAt: "2026-10-15T00:00:00.000Z",
      ...(kind === "api" ? { credentialRef: "credential:api-draft", vaultVersion: 2 } : {}),
      customEndpoint: { baseUrl, observedAt: "2026-10-15T00:00:00.000Z", ...(kind === "api" ? { kind, omittedModels: 3 } : {}),
        models: [{ id: `custom-${(kind === "api" ? "b" : "a").repeat(48)}`, upstreamId: `${label} model`, label: `${label} model` }] },
    });
    const connected: ProviderAccountProjection = { ...initial, version: 1, profiles: [
      endpointProfile("profile:local", "Bench server", "http://127.0.0.1:8080/v1"),
      endpointProfile("profile:groq", "Groq personal", "https://api.groq.com/openai/v1", "api"),
    ] };
    vi.mocked(client.connectCustomModel).mockRejectedValueOnce(new Error("CUSTOM_MODEL_PROXY_UNAUTHORIZED"))
      .mockRejectedValueOnce(new Error("CUSTOM_MODEL_HTTP_401")).mockRejectedValueOnce(new Error("CUSTOM_MODEL_HTTP_403"))
      .mockRejectedValueOnce(new Error("CUSTOM_MODEL_KEY_INVALID")).mockResolvedValueOnce(connected);
    const keychain = { beginSecureEntry: vi.fn(async () => ({ credentialRef: "credential:api-draft", vaultVersion: 1 })),
      rotateSecureEntry: vi.fn(async () => ({ vaultVersion: 2 })), delete: vi.fn(async () => undefined), metadata: vi.fn() };
    await renderApiSetup(client, keychain);
    const form = () => container.querySelector<HTMLFormElement>(".factory-settings__provider-form")!;
    const select = () => form().querySelector<HTMLSelectElement>("select")!;
    const baseUrl = () => form().querySelector<HTMLInputElement>('input[type="url"]');
    const button = (label: string) => [...form().querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label);
    const choose = (value: string) => act(() => { select().value = value; select().dispatchEvent(new Event("change", { bubbles: true })); });
    const group = select().querySelector('optgroup[label="OpenAI-compatible APIs"]')!;
    expect([...group.querySelectorAll("option")].map(option => option.textContent)).toEqual(expect.arrayContaining(
      ["OpenAI", "Google Gemini", "Groq", "Mistral", "NVIDIA", "Other OpenAI-compatible API"]));
    expect(baseUrl()).toBeNull();
    choose("api:other");
    expect(baseUrl()!.value).toBe("");
    choose("api:groq");
    expect(baseUrl()!.value).toBe("https://api.groq.com/openai/v1");
    enterAccountName("Groq personal");
    expect(button("Add account & API key")!.disabled).toBe(false);
    for (const reason of ["CREDENTIAL_ENTRY_CANCELLED", "INVALID_CREDENTIAL_REQUEST"]) {
      keychain.beginSecureEntry.mockRejectedValueOnce(new Error(reason));
      await act(async () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(form().querySelector('[role="alert"]')?.textContent).toContain("API key was not saved");
      expect(container.querySelector('.factory-settings__providers > [role="alert"]')).toBeNull();
      expect(client.connectCustomModel).not.toHaveBeenCalled();
      expect(keychain.rotateSecureEntry).not.toHaveBeenCalled();
      expect(keychain.delete).not.toHaveBeenCalled();
      expect(button("Add account & API key")!.disabled).toBe(false);
      expect(button("Try again")).toBeUndefined();
      expect(select().disabled).toBe(false);
      expect(baseUrl()!.value).toBe("https://api.groq.com/openai/v1");
    }
    await act(async () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(keychain.beginSecureEntry).toHaveBeenCalledTimes(3);
    expect(keychain.beginSecureEntry).toHaveBeenLastCalledWith({ provider: "custom", connectionLabel: "Groq personal", confirmationId: expect.any(String) });
    expect(client.connectCustomModel).toHaveBeenLastCalledWith({ expectedVersion: initial.version, url: "https://api.groq.com/openai/v1",
      credentialRef: "credential:api-draft", vaultVersion: 1, label: "Groq personal", kind: "api" });
    expect(form().querySelector('[role="alert"]')?.textContent).toContain("local provider connection was refused");
    expect(form().querySelector('[role="alert"]')?.textContent).not.toContain("rejected the key");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(button("Try again")).toBeDefined(); expect(select().disabled).toBe(true);
    const refresh = container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!;
    vi.mocked(client.refresh).mockRejectedValueOnce(new Error("PROVIDER_REFRESH_FAILED"));
    await act(async () => refresh.click());
    expect(container.querySelector('.factory-settings__providers > [role="alert"]')?.textContent).toContain("could not be refreshed");
    expect(form().querySelector('[role="alert"]')?.textContent).toContain("local provider connection was refused");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2);
    vi.mocked(client.refresh).mockResolvedValueOnce(initial);
    await act(async () => refresh.click());
    expect(container.querySelector('.factory-settings__providers > [role="alert"]')).toBeNull();
    expect(form().querySelector('[role="alert"]')?.textContent).toContain("local provider connection was refused");
    for (const [reason, message] of [
      ["CREDENTIAL_ENTRY_CANCELLED", "The API refused authentication"],
      ["INVALID_CREDENTIAL_REQUEST", "account, organization permissions and billing access"],
    ]) {
      const discoveryCount = vi.mocked(client.connectCustomModel).mock.calls.length;
      keychain.rotateSecureEntry.mockRejectedValueOnce(new Error(reason));
      await act(async () => button("Replace key")!.click());
      expect(keychain.rotateSecureEntry).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: "credential:api-draft", expectedVaultVersion: 1, provider: "custom" }));
      expect(form().querySelector('[role="alert"]')?.textContent).toBe("The API key was not replaced.");
      expect(container.querySelector('.factory-settings__providers > [role="alert"]')).toBeNull();
      expect(client.connectCustomModel).toHaveBeenCalledTimes(discoveryCount);
      expect(keychain.delete).not.toHaveBeenCalled();
      expect(button("Try again")!.disabled).toBe(false);
      expect(select().disabled).toBe(true);
      await act(async () => button("Try again")!.click());
      expect(keychain.beginSecureEntry).toHaveBeenCalledTimes(3);
      expect(client.connectCustomModel).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: "credential:api-draft", vaultVersion: 1 }));
      expect(form().querySelector('[role="alert"]')?.textContent).toContain(message);
    }
    await act(async () => button("Try again")!.click());
    expect(form().querySelector('[role="alert"]')?.textContent).toContain("saved API key is empty or invalid");
    await act(async () => button("Replace key")!.click());
    expect(keychain.rotateSecureEntry).toHaveBeenCalledTimes(3);
    expect(keychain.rotateSecureEntry).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: "credential:api-draft", expectedVaultVersion: 1, provider: "custom" }));
    await act(async () => button("Try again")!.click());
    expect(keychain.beginSecureEntry).toHaveBeenCalledTimes(3);
    expect(client.connectCustomModel).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: "credential:api-draft", vaultVersion: 2, kind: "api" }));
    expect(button("Add account & API key")).toBeDefined(); expect(select().disabled).toBe(false);
    expect(form().querySelector('[role="alert"]')).toBeNull();
    expect(baseUrl()!.value).toBe("https://api.groq.com/openai/v1");
    // ADR-415: the steps end done, and the account is a provider card of its own, opened and marked New; servers stay under Local.
    const steps = form().querySelector<HTMLElement>(".factory-settings__api-steps")!;
    expect([...steps.querySelectorAll<HTMLElement>("li")].map(step => step.dataset.state)).toEqual(["done", "done", "done"]);
    expect(steps.querySelector('[data-step="test"]')?.textContent).toContain("Key accepted · 1 model (3 more not shown)");
    const account = container.querySelector<HTMLElement>('[data-provider="custom-api-account"][data-profile="profile:groq"]')!;
    expect(account.dataset.new).toBe("true");
    expect(account.querySelector("details")!.open).toBe(true);
    expect(account.querySelector("h4")?.textContent).toBe("Groq personal");
    expect(account.textContent).toContain("3 more listed models are not shown.");
    expect(account.textContent).not.toContain("Bench server");
    const local = container.querySelector<HTMLElement>('[data-provider="custom-api"]')!;
    expect(local.textContent).toContain("Bench server"); expect(local.textContent).not.toContain("Groq personal");
    // Other takes any base URL; Cancel deletes the key saved for an account that was not added.
    vi.mocked(client.connectCustomModel).mockRejectedValueOnce(new Error("CUSTOM_MODEL_HTTP_404"));
    choose("api:other");
    enterAccountName("Team gateway");
    expect(button("Add account & API key")!.disabled).toBe(true);
    act(() => {
      const input = baseUrl()!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "https://gateway.example.test/v1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(client.connectCustomModel).toHaveBeenLastCalledWith(expect.objectContaining({ url: "https://gateway.example.test/v1", label: "Team gateway", kind: "api" }));
    expect(form().querySelector('[role="alert"]')?.textContent).toContain("no model list at this base URL");
    await act(async () => button("Cancel")!.click());
    expect(keychain.delete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ credentialRef: "credential:api-draft", expectedVaultVersion: 1 }));
    expect(button("Add account & API key")).toBeDefined(); expect(button("Cancel")).toBeUndefined();
    expect(container.querySelector('input[type="password"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-415/P10APIACCOUNTS-02/UI-157/NFR-UX-001: adding an API account shows each step as it runs, names the step that failed and opens the account it added", async () => {
    const client = modelClient();
    const customDriver = { driverId: "custom.api", providerKind: "custom", runtimeKind: "custom-api", displayName: "OpenAI-compatible",
      authenticationMethods: ["local", "apiKey"] as const, nativeDriverId: "custom.api", loginQualified: true, disconnectQualified: true };
    const endpointProfile = (id: string, label: string, baseUrl: string, location: CustomEndpointLocation, models: number, kind?: "api") => ({
      id, providerKind: "custom", runtimeKind: "custom-api", label, authenticationMethod: kind === "api" ? "apiKey" as const : "local" as const,
      driverId: "custom.api", state: "ready" as const, reason: "authenticated", credentialPosture: "notApplicable" as const, revision: 1,
      referenceCount: 0, availableActions: ["remove" as const], createdAt: "2026-10-15T00:00:00.000Z", updatedAt: "2026-10-15T00:00:00.000Z",
      ...(kind === "api" ? { credentialRef: "credential:api-new", vaultVersion: 1 } : {}),
      customEndpoint: { baseUrl, location, observedAt: "2026-10-15T00:00:00.000Z", ...(kind === "api" ? { kind, omittedModels: 3 } : {}),
        models: Array.from({ length: models }, (_, index) => ({ id: `custom-${String.fromCharCode(97 + index).repeat(48)}`,
          upstreamId: `${label} ${index + 1}`, label: `${label} ${index + 1}` })) },
    });
    const servers = [endpointProfile("profile:bench", "Bench server", "http://127.0.0.1:8080/v1", "thisMachine", 1),
      endpointProfile("profile:lab", "Lab box", "http://192.168.1.20:11434/v1", "localNetwork", 1)];
    const initial: ProviderAccountProjection = { ...providerSettingsFixture(), version: 4, profiles: servers,
      drivers: [...openRouterSettingsFixture().drivers, customDriver] };
    const withAccount = (models: number): ProviderAccountProjection => ({ ...initial, version: 5, profiles: [...servers,
      endpointProfile("profile:groq", "Groq personal", "https://api.groq.com/openai/v1", "remote", models, "api")] });
    vi.mocked(client.load).mockResolvedValue(initial);
    type KeyReceipt = { credentialRef: string; vaultVersion: number };
    let saveKey!: (receipt: KeyReceipt) => void, failKey!: (error: Error) => void;
    const keychain = { beginSecureEntry: vi.fn(() => new Promise<KeyReceipt>((resolve, reject) => { saveKey = resolve; failKey = reject; })),
      rotateSecureEntry: vi.fn(), delete: vi.fn(async () => undefined), metadata: vi.fn() };
    let listModels!: (projection: ProviderAccountProjection) => void, failTest!: (error: Error) => void;
    vi.mocked(client.connectCustomModel).mockImplementation(() => new Promise((resolve, reject) => { listModels = resolve; failTest = reject; }));
    const scrollIntoView = Element.prototype.scrollIntoView;
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      await renderApiSetup(client, keychain);
      const form = () => container.querySelector<HTMLFormElement>(".factory-settings__provider-form")!;
      const submit = () => form().querySelector<HTMLButtonElement>('button[type="submit"]')!;
      const button = (label: string) => [...form().querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label);
      const steps = () => form().querySelector<HTMLElement>(".factory-settings__api-steps")!;
      const states = () => [...steps().querySelectorAll<HTMLElement>("li")].map(step => step.dataset.state);
      const step = (id: string) => steps().querySelector<HTMLElement>(`li[data-step="${id}"]`)!;
      const announced = () => steps().querySelector('[role="status"]')?.textContent;
      act(() => {
        const select = form().querySelector<HTMLSelectElement>("select")!;
        select.value = "api:groq";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      enterAccountName("Groq personal");
      expect(form().querySelector(".factory-settings__api-steps")).toBeNull();

      // The native prompt is open: the first step runs and the others wait.
      await act(async () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(steps().getAttribute("aria-label")).toBe("Adding Groq personal");
      expect(states()).toEqual(["active", "waiting", "waiting"]);
      expect(step("key").getAttribute("aria-current")).toBe("step");
      expect(step("key").textContent).toContain("Enter it in the secure prompt. It never passes through this window.");
      expect(step("test").textContent).toContain("Test api.groq.com");
      expect(announced()).toBe("Waiting for your key in the secure prompt.");
      expect(submit().textContent).toBe("Waiting for your key…"); expect(submit().disabled).toBe(true);

      // A closed prompt marks the first step failed; nothing was tested or added.
      await act(async () => failKey(new Error("CREDENTIAL_ENTRY_CANCELLED")));
      expect(states()).toEqual(["failed", "waiting", "waiting"]);
      expect(step("key").querySelector('[role="alert"]')?.textContent).toBe("The API key was not saved, so the account was not added.");
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(client.connectCustomModel).not.toHaveBeenCalled();
      expect(submit().textContent).toBe("Add account & API key"); expect(submit().disabled).toBe(false);

      // The key is saved; the test runs against the API.
      await act(async () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await act(async () => saveKey({ credentialRef: "credential:api-new", vaultVersion: 1 }));
      expect(states()).toEqual(["done", "active", "waiting"]);
      expect(step("key").textContent).toContain("Saved securely.");
      expect(step("test").getAttribute("aria-current")).toBe("step");
      expect(step("test").textContent).toContain("Reaching the API, checking the key and listing its models…");
      expect(announced()).toBe("Testing api.groq.com.");
      expect(submit().textContent).toBe("Testing…");
      expect(client.connectCustomModel).toHaveBeenLastCalledWith({ expectedVersion: 4, url: "https://api.groq.com/openai/v1",
        credentialRef: "credential:api-new", vaultVersion: 1, label: "Groq personal", kind: "api" });

      // A refused key marks the test failed beside Try again, which tests the saved key without asking for it again.
      await act(async () => failTest(new Error("CUSTOM_MODEL_HTTP_401")));
      expect(states()).toEqual(["done", "failed", "waiting"]);
      expect(step("test").querySelector('[role="alert"]')?.textContent).toContain("The API refused authentication");
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(announced()).toBe("Testing api.groq.com failed.");
      expect(button("Try again")).toBeDefined();
      await act(async () => button("Try again")!.click());
      expect(states()).toEqual(["done", "active", "waiting"]);
      expect(keychain.beginSecureEntry).toHaveBeenCalledTimes(2);

      // The test passes: every step is done, with what the test found, and the account opens in the list, marked New.
      expect(scrolled).not.toHaveBeenCalled();
      await act(async () => listModels(withAccount(2)));
      expect(states()).toEqual(["done", "done", "done"]);
      expect(steps().dataset.phase).toBe("added");
      expect(step("test").textContent).toContain("Key accepted · 2 models (3 more not shown) · Remote");
      expect(step("add").textContent).toContain("Ready. Choose one of its models for an agent with Change runtime in Team setup.");
      expect(announced()).toBe("Groq personal added: key accepted, 2 models.");
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
      const account = container.querySelector<HTMLElement>('[data-provider="custom-api-account"][data-profile="profile:groq"]')!;
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
      expect(scrolled.mock.contexts).toContain(account);
      expect(account.dataset.new).toBe("true");
      expect(account.querySelector("details")!.open).toBe(true);
      expect(account.querySelector("summary small")?.textContent).toBe("OpenAI-compatible API · Remote · 2 models");
      expect(account.querySelector(".factory-settings__provider-new")?.textContent).toBe("New");
      expect(account.querySelector('summary strong[data-state="ready"]')?.textContent).toBe("Ready for agents");
      expect(account.querySelector('.factory-endpoint-location[data-location="remote"]')?.textContent).toBe("Remote");
      expect(account.textContent).toContain("Tasks on it run side by side.");
      expect(account.querySelectorAll('ul[aria-label="Groq personal models"] li')).toHaveLength(2);
      expect(account.textContent).toContain("3 more listed models are not shown.");

      // Servers stay under Local, each saying where it runs and that its Tasks take turns (ADR-293).
      const local = container.querySelector<HTMLElement>('[data-provider="custom-api"]')!;
      expect(local.textContent).not.toContain("Groq personal");
      const place = (label: string) => [...local.querySelectorAll<HTMLElement>("li")].find(item => item.querySelector("h4")?.textContent === label)!;
      expect(place("Bench server").querySelector('.factory-endpoint-location[data-location="thisMachine"]')?.textContent).toBe("This machine");
      expect(place("Bench server").textContent).toContain("Runs on this machine, so Tasks on it take turns by default.");
      expect(place("Lab box").querySelector('.factory-endpoint-location[data-location="localNetwork"]')?.textContent).toBe("Local network");
      expect(place("Lab box").textContent).toContain("Runs on your local network, so Tasks on it take turns by default.");

      // Test again says what it is doing, then what it found; a failed test says why in the card.
      const cardButton = (label: string) => [...account.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label)!;
      let retested!: (projection: ProviderAccountProjection) => void;
      vi.mocked(client.refreshCustomModel).mockImplementationOnce(() => new Promise((resolve) => { retested = resolve; }));
      await act(async () => cardButton("Test again").click());
      expect(client.refreshCustomModel).toHaveBeenLastCalledWith(expect.objectContaining({ id: "profile:groq" }), 5);
      expect(account.querySelector('[role="status"]')?.textContent).toBe("Testing api.groq.com: checking the key and listing its models…");
      expect(cardButton("Test again").disabled).toBe(true);
      await act(async () => retested(withAccount(3)));
      expect(account.querySelector('[role="status"]')?.textContent).toBe("Tested just now: key accepted, 3 models.");
      expect(account.querySelector("summary small")?.textContent).toBe("OpenAI-compatible API · Remote · 3 models");
      vi.mocked(client.refreshCustomModel).mockRejectedValueOnce(new Error("CUSTOM_MODEL_HTTP_403"));
      await act(async () => cardButton("Test again").click());
      expect(account.querySelector('[role="alert"]')?.textContent).toContain("The API refused access to its model list.");
      expect(account.querySelector('[role="status"]')).toBeNull();

      // Choosing another provider clears the finished steps.
      act(() => {
        const select = form().querySelector<HTMLSelectElement>("select")!;
        select.value = "api:other";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(form().querySelector(".factory-settings__api-steps")).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = scrollIntoView;
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157: Test API key retries the saved credential and displays timeout or success without key rotation", async () => {
    const { client, keychain, attached } = apiSetup();
    const failed: ProviderAccountProjection = { ...attached, version: 3, profiles: [{ ...attached.profiles[0]!, revision: 3,
      state: "verificationFailed", reason: "backendUnavailable", verificationCode: "PROVIDER_REQUEST_TIMEOUT", availableActions: ["verify", "rotate", "remove"] }] };
    vi.mocked(client.load).mockResolvedValue(failed);
    const checking: ProviderAccountProjection = { ...failed, version: 4, profiles: [{ ...failed.profiles[0]!, revision: 4, state: "verifying" }] };
    vi.mocked(client.startVerification).mockResolvedValue(checking);
    let complete!: (next: ProviderAccountProjection) => void;
    vi.mocked(client.completeVerification).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    await act(async () => root.render(<SettingsProviderAccounts client={client} keychain={keychain} />));
    expect(container.querySelector(".factory-settings__provider-profiles [role=status]")!.textContent).toBe("Check failed");
    expect(container.textContent).toContain("The provider did not finish the test in time");
    const testKey = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Test API key")!;
    await act(async () => testKey.click());
    expect(testKey.disabled).toBe(true);
    expect(testKey.textContent).toBe("Testing…");
    expect(client.startVerification).toHaveBeenCalledExactlyOnceWith(failed.profiles[0], 3);
    expect(client.completeVerification).toHaveBeenCalledExactlyOnceWith(checking.profiles[0], 4);
    await act(async () => complete({ ...checking, version: 5, profiles: [{ ...checking.profiles[0]!, state: "ready", reason: "authenticated", verificationCode: "PROVIDER_VERIFIED" }] }));
    expect(container.textContent).toContain("API key test passed");
    expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
    expect(keychain.rotateSecureEntry).not.toHaveBeenCalled();
    expect(client.attachCredential).not.toHaveBeenCalled();
    expect(container.querySelector('input[type="password"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157: a failed first check stops loading and leaves explicit Refresh usable", async () => {
    const client = modelClient();
    vi.mocked(client.load).mockRejectedValueOnce(new Error("offline"));
    await renderModels(client);
    const refresh = container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!;
    expect(refresh.disabled).toBe(false);
    expect(container.textContent).toContain("Select Refresh to try again");
    expect(container.textContent).not.toContain("Loading saved providers");
    const saved = providerSettingsFixture();
    vi.mocked(client.refresh).mockResolvedValueOnce({ ...saved, runtimes: saved.runtimes!.map(runtime => ({
      ...runtime, discoveryState: "notChecked" as const,
    })) });
    await act(async () => refresh.click());
    const indicator = container.querySelector('article[data-provider="codex-cli"] summary strong')!;
    expect(indicator.getAttribute("data-state")).toBe("pending");
    expect(indicator.textContent).toBe("Not checked yet");
    expect(client.refresh).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Ollama");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10MODELSET-01/UI-157: exact checked IDs and defaults save across OpenRouter pages and Ollama chips", async () => {
    for (const runtimeKind of ["openrouter-api", "ollama-local"]) {
      const client = modelClient();
      const fixture = runtimeKind === "openrouter-api" ? openRouterSettingsFixture() : providerSettingsFixture();
      const runtime = fixture.runtimes!.find((value) => value.runtimeKind === runtimeKind)!;
      let current = { ...fixture, runtimes: [runtime] };
      vi.mocked(client.load).mockImplementation(async () => current);
      client.browseModels = vi.fn(async ({ offset }) => ({ models: runtime.models.slice(offset, offset + 1), totalCount: 2,
        ...(offset === 0 ? { nextOffset: 1 } : {}), observedAt: runtime.observedAt }));
      vi.mocked(client.setModelPreferences).mockImplementation(async ({ expectedVersion, ...preferences }) => {
        current = { ...current, version: expectedVersion + 1, runtimes: [{ ...runtime, preferences,
          models: runtime.models.map((model) => ({ ...model, enabled: preferences.enabledModelIds.includes(model.id), isDefault: preferences.defaultModelId === model.id })) }] };
        return current;
      });
      await act(async () => root.render(<SettingsProviderAccounts key={runtimeKind} client={client} keychain={{ beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() }} />));
      const card = container.querySelector<HTMLElement>(`article[data-provider="${runtimeKind}"]`)!;
      const button = (label: string) => [...card.querySelectorAll<HTMLButtonElement>("button")].find((value) => value.textContent === label)!;
      await act(async () => { const details = card.querySelector<HTMLDetailsElement>("details")!; details.open = true; details.dispatchEvent(new Event("toggle")); });
      act(() => button("Clear selection").click());
      const boxes = () => [...card.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
      act(() => boxes()[0]!.click());
      const exact = runtime.models[0]!.id;
      if (runtimeKind === "openrouter-api") {
        await act(async () => card.querySelector<HTMLButtonElement>('button[aria-label="Load 20 more models"]')!.click());
        expect(boxes().map(({ checked }) => checked)).toEqual([true, false]);
        await act(async () => { const select = card.querySelector<HTMLSelectElement>('.factory-openrouter-browser__controls select')!; select.value = "pricing-low-to-high"; select.dispatchEvent(new Event("change", { bubbles: true })); });
        expect(boxes()[0]!.checked).toBe(true);
        act(() => { const select = card.querySelector<HTMLSelectElement>('select[aria-label="Default model for OpenRouter"]')!; select.value = exact; select.dispatchEvent(new Event("change", { bubbles: true })); });
      } else {
        act(() => card.querySelector<HTMLInputElement>(`input[type="radio"][value="${exact}"]`)!.click());
      }
      expect(client.setModelPreferences).not.toHaveBeenCalled();
      await act(async () => button("Save models").click());
      expect(client.setModelPreferences).toHaveBeenLastCalledWith({ runtimeKind, expectedVersion: 0, enabledModelIds: [exact], defaultModelId: exact });
      expect(card.textContent).toContain("Model preferences saved");
      expect(boxes()[0]!.checked).toBe(true);
      act(() => button("Clear selection").click());
      vi.mocked(client.setModelPreferences).mockRejectedValueOnce(new Error("PROVIDER_ACCOUNT_VERSION_CONFLICT"));
      await act(async () => button("Save models").click());
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("not saved");
      expect(boxes().every(({ checked }) => !checked)).toBe(true);
      await act(async () => button("Save models").click());
      expect(client.setModelPreferences).toHaveBeenLastCalledWith({ runtimeKind, expectedVersion: 1, enabledModelIds: [], defaultModelId: "" });
      await act(async () => root.render(<SettingsProviderAccounts key={`${runtimeKind}-reload`} client={client} keychain={{ beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() }} />));
      expect(container.querySelector('.factory-settings__provider-selection-actions')?.textContent).toContain("0 selected");
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10IMAGEGEN-01/UI-157: an image model and account save separately from the agent default", async () => {
    const client = modelClient();
    const fixture = openRouterSettingsFixture();
    vi.mocked(client.load).mockResolvedValue(fixture);
    vi.mocked(client.setModelPreferences).mockResolvedValue(fixture);
    client.browseModels = vi.fn(async () => ({ models: fixture.runtimes![0]!.models, totalCount: 2,
      observedAt: fixture.runtimes![0]!.observedAt }));
    await renderModels(client);
    const card = container.querySelector<HTMLElement>('article[data-provider="openrouter-api"]')!;
    await act(async () => { const details = card.querySelector<HTMLDetailsElement>("details")!;
      details.open = true; details.dispatchEvent(new Event("toggle")); });
    const model = card.querySelector<HTMLInputElement>('input[placeholder^="e.g. google/"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(model, "google/gemini-3.1-flash-image");
      model.dispatchEvent(new Event("input", { bubbles: true })); });
    const account = card.querySelector<HTMLSelectElement>('select[aria-label="OpenRouter account for image generation"]')!;
    act(() => { account.value = "provider-profile:openrouter"; account.dispatchEvent(new Event("change", { bubbles: true })); });
    const save = [...card.querySelectorAll<HTMLButtonElement>("button")].find(({ textContent }) => textContent === "Save models")!;
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(client.setModelPreferences).toHaveBeenCalledWith(expect.objectContaining({
      imageModelId: "google/gemini-3.1-flash-image", imageProviderProfileId: "provider-profile:openrouter", defaultModelId: "",
    }));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10OPENROUTER-01/UI-157: secure connection and global refresh expose models without enabling or routing controls", async () => {
    const client = modelClient();
    const discovered = openRouterSettingsFixture();
    const empty = { ...discovered, profiles: [], runtimes: discovered.runtimes!.map((runtime) => ({ ...runtime, models: [] })) };
    const created: ProviderAccountProjection = { ...empty, version: 1, profiles: [{ ...discovered.profiles[0]!,
      state: "signedOut", reason: "apiKeyRequired", revision: 1, credentialRef: undefined, vaultVersion: undefined,
    }] };
    const attached = { ...created, version: 2, profiles: [{ ...discovered.profiles[0]!, revision: 2 }] };
    vi.mocked(client.load).mockResolvedValue(empty);
    vi.mocked(client.create).mockResolvedValue(created);
    vi.mocked(client.attachCredential).mockResolvedValue(attached);
    vi.mocked(client.completeVerification).mockResolvedValue({ ...attached, version: 3 });
    vi.mocked(client.refresh).mockResolvedValue({ ...discovered, version: 3 });
    client.browseModels = vi.fn(async () => ({ models: discovered.runtimes![0]!.models, totalCount: 2, observedAt: "2026-09-14T00:00:00.000Z" }));
    const keychain = { beginSecureEntry: vi.fn(async () => ({ credentialRef: "credential:opaque-openrouter", vaultVersion: 1 })),
      rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
    await renderApiSetup(client, keychain);
    expect(container.querySelector('.factory-settings__provider-form select')?.textContent).toContain("OpenRouter");
    expect(client.browseModels).not.toHaveBeenCalled();
    enterAccountName("Personal OpenRouter");
    await act(async () => container.querySelector('.factory-settings__provider-form')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({ providerKind: "openrouter", runtimeKind: "openrouter-api", driverId: "openrouter.api" }));
    expect(keychain.beginSecureEntry).toHaveBeenCalledWith(expect.objectContaining({ provider: "openrouter" }));
    expect(client.attachCredential).toHaveBeenCalledWith(expect.objectContaining({ id: "provider-profile:openrouter" }), 1, "credential:opaque-openrouter", 1);
    expect(client.completeVerification).toHaveBeenCalledOnce();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    const refresh = container.querySelector<HTMLButtonElement>('.factory-settings__provider-header button')!;
    await act(async () => refresh.click());
    expect(client.refresh).toHaveBeenCalledOnce();
    const models = container.querySelector('section[aria-label="OpenRouter models"]')!;
    await act(async () => {
      const disclosure = models.closest<HTMLDetailsElement>("details.factory-settings__provider-row")!;
      disclosure.open = true; disclosure.dispatchEvent(new Event("toggle"));
    });
    expect(models.textContent).toContain("2 of 2 models");
    expect(models.textContent).toContain("~fixture/research:free");
    expect(models.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(container.querySelectorAll('input[type="url"]')).toHaveLength(0);
    expect(client.setModelPreferences).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157/FR-RUNTIME-006: ranked browser pages, detail clicks, filters and stale-response fencing", async () => {
    const client = modelClient();
    const all = Array.from({ length: 45 }, (_, i) => ({ id: `maker/model-${i}`, label: `Model ${i}`, inputUsdPerMillion: 2.5,
      outputUsdPerMillion: 0, intelligenceIndex: 53.4, codingIndex: 81.6, contextWindowTokens: 32768, capabilities: ["tools"] as const }));
    const page = (offset: number): ProviderModelBrowsePage => ({ models: all.slice(offset, offset + 20), totalCount: 45,
      ...(offset + 20 < 45 ? { nextOffset: offset + 20 } : {}), observedAt: "2026-09-14T00:00:00.000Z" });
    client.browseModels = vi.fn(async ({ offset }) => page(offset));
    await act(async () => root.render(<OpenRouterModelBrowser client={client} active refreshKey="one" />));
    const rows = () => container.querySelectorAll<HTMLButtonElement>(".factory-openrouter-browser__row");
    const more = () => container.querySelector<HTMLButtonElement>('button[aria-label="Load 20 more models"]');
    expect(rows()).toHaveLength(20); expect(container.textContent).toContain("20 of 45 models");
    act(() => { rows()[0]!.focus(); rows()[0]!.click(); });
    expect(container.querySelector("dialog")?.textContent).toContain("Coding index81.6");
    expect(container.querySelector("dialog")?.textContent).toContain("$2.50");
    act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(document.activeElement).toBe(rows()[0]);
    await act(async () => more()!.click());
    expect(rows()).toHaveLength(40);
    vi.mocked(client.browseModels).mockRejectedValueOnce(new Error("OPENROUTER_MODEL_DISCOVERY_HTTP_429"));
    await act(async () => more()!.click());
    expect(rows()).toHaveLength(40); expect(container.querySelector('[role="alert"]')?.textContent).toContain("HTTP 429");
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(rows()).toHaveLength(45); expect(more()).toBeNull();
    const selects = container.querySelectorAll("select");
    await act(async () => { selects[0]!.value = "coding-high-to-low"; selects[0]!.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(rows()).toHaveLength(20); expect(rows()[0]!.textContent).toContain("81.6");
    let resolveOld!: (value: ProviderModelBrowsePage) => void;
    vi.mocked(client.browseModels).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    act(() => { selects[1]!.value = "vision"; selects[1]!.dispatchEvent(new Event("change", { bubbles: true })); });
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "exact"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(client.browseModels).toHaveBeenLastCalledWith({ sort: "coding-high-to-low", capability: "vision", query: "exact", offset: 0 }, expect.any(AbortSignal));
    await act(async () => resolveOld({ models: [{ id: "maker/stale", label: "Stale result" }], totalCount: 1, observedAt: page(0).observedAt }));
    expect(container.textContent).not.toContain("Stale result"); expect(rows()).toHaveLength(20);
    expect(client.setModelPreferences).not.toHaveBeenCalled();
    expect(client.create).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10CLAUDECAT-01/UI-157: Claude More models are checkable and save exact IDs", async () => {
    const client = modelClient();
    const models = ["claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6"];
    const observedAt = "2026-09-14T19:00:00.000Z";
    const claude = { runtimeKind: "claude-code-cli", displayName: "Claude Code", category: "acp" as const,
      state: "ready" as const, reason: "readyForAgents" as const, observedAt,
      modelCatalog: { state: "current" as const, observedAt },
      models: models.map((id) => ({ id, label: id, enabled: true, isDefault: id === models[0], available: true })),
      preferences: { runtimeKind: "claude-code-cli", enabledModelIds: models, defaultModelId: models[0]! } };
    const fixture = { ...providerSettingsFixture(), runtimes: [claude] };
    vi.mocked(client.load).mockResolvedValue(fixture);
    await renderModels(client);
    for (const id of models) expect(container.querySelector<HTMLInputElement>(`input[aria-label="${id}"]`)!.checked).toBe(true);
    expect(container.textContent).not.toContain("Unavailable");
    act(() => container.querySelector<HTMLInputElement>('input[type="radio"][value="claude-opus-4-6"]')!.click());
    vi.mocked(client.refresh).mockResolvedValue({ ...fixture, runtimes: [{ ...claude, modelCatalog: { state: "failed", reasonCode: "MODEL_DISCOVERY_FAILED", observedAt } }] });
    await act(async () => container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!.click());
    for (const id of models) expect(container.querySelector<HTMLInputElement>(`input[aria-label="${id}"]`)!.checked).toBe(true);
    vi.mocked(client.setModelPreferences).mockImplementation(async ({ expectedVersion, ...preferences }) => ({ ...fixture,
      version: expectedVersion + 1, runtimes: [{ ...claude, preferences }] }));
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save models")!.click());
    expect(client.setModelPreferences).toHaveBeenCalledWith({ expectedVersion: 0, runtimeKind: "claude-code-cli",
      enabledModelIds: models, defaultModelId: "claude-opus-4-6" });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-496/UI-157: the Claude Code card shows its plan windows and signs its API account in apart from the usual sign-in", async () => {
    const observedAt = "2026-12-11T10:00:00.000Z";
    const claude = { runtimeKind: "claude-code-cli", displayName: "Claude Code", category: "acp" as const,
      state: "ready" as const, reason: "readyForAgents" as const, observedAt,
      modelCatalog: { state: "current" as const, observedAt },
      models: [{ id: "opus", label: "Opus", enabled: true, isDefault: true, available: true }],
      preferences: { runtimeKind: "claude-code-cli", enabledModelIds: ["opus"], defaultModelId: "opus" },
      signIn: { state: "idle" as const, actions: ["signOut" as const] },
      planUsage: { observedAt, extraUsageInUse: true, windows: [
        { kind: "fiveHour" as const, usedPercent: 82, state: "warning" as const, resetsAt: "2026-12-11T15:00:00.000Z" },
        { kind: "weekly" as const, usedPercent: 100, state: "limited" as const }] },
      apiAccount: { state: "signedOut" as const, signIn: { state: "idle" as const, actions: ["signIn" as const] } } };
    const signedOut = { ...providerSettingsFixture(), runtimes: [claude] };
    const waiting = { ...signedOut, runtimes: [{ ...claude, apiAccount: { state: "signedOut" as const,
      signIn: { state: "inProgress" as const, operation: "signIn" as const, actions: ["cancel" as const] } } }] };
    const keychain = { beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
    const client: ProviderAccountClientPort = { ...modelClient(), load: vi.fn(async () => signedOut),
      beginAgentSignIn: vi.fn(async () => waiting), cancelAgentSignIn: vi.fn(async () => signedOut), signOutAgent: vi.fn(async () => signedOut) };
    await act(async () => root.render(<SettingsProviderAccounts client={client} keychain={keychain} />));
    const card = container.querySelector<HTMLElement>('[data-provider="claude-code-cli"]')!;
    const meters = card.querySelector('[aria-label="Claude Code plan usage"]')!;
    expect([...meters.querySelectorAll("meter")].map((meter) => meter.getAttribute("aria-label"))).toEqual(
      ["5-hour window: 82% used", "Weekly: 100% used"]);
    expect(meters.textContent).toContain("Limit reached");
    expect(meters.querySelector('[role="status"]')?.textContent).toContain("Extra usage is in use");
    const account = card.querySelector<HTMLElement>('[aria-label="Anthropic API account"]')!;
    expect(account.textContent).toContain("Not signed in.");
    const button = (scope: ParentNode, label: string) => [...scope.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
    await act(async () => button(account, "Sign in for API billing")!.click());
    expect(client.beginAgentSignIn).toHaveBeenCalledWith("claude-code-cli", "anthropicApi");
    const accountNow = container.querySelector<HTMLElement>('[aria-label="Anthropic API account"]')!;
    expect(accountNow.querySelector('[role="status"]')?.textContent).toContain("Finish signing in to the Anthropic API account in your browser.");
    expect(button(container.querySelector('[aria-label="Claude Code sign-in"]')!, "Sign out"), "the usual sign-in keeps its own action").toBeDefined();
    await act(async () => button(accountNow, "Cancel sign-in")!.click());
    expect(client.cancelAgentSignIn).toHaveBeenCalledWith("claude-code-cli", "anthropicApi");
    expect(container.querySelector('input[type="password"]'), "nothing secret is typed into the app").toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10MODELS-01/UI-157: global refresh preserves model drafts, marks unavailable selections and exposes failures", async () => {
    const client = modelClient();
    const fixture = providerSettingsFixture();
    const observedAt = "2026-09-14T19:00:00.000Z";
    const claude = { runtimeKind: "claude-code-cli", displayName: "Claude Code", category: "acp" as const,
      state: "ready" as const, reason: "readyForAgents" as const, observedAt,
      modelCatalog: { state: "current" as const, observedAt },
      models: [{ id: "opus", label: "Opus", enabled: true, isDefault: true, available: true },
        { id: "claude-fable-5-1[1m]", label: "Fable", enabled: false, isDefault: false, available: true }],
      preferences: { runtimeKind: "claude-code-cli", enabledModelIds: ["opus"], defaultModelId: "opus" } };
    vi.mocked(client.load).mockResolvedValue({ ...fixture, runtimes: [claude] });
    await renderModels(client);
    act(() => container.querySelector<HTMLInputElement>('input[aria-label="Fable"]')!.click());
    let resolveRefresh!: (value: ProviderAccountProjection) => void;
    vi.mocked(client.refresh).mockImplementation(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const refresh = container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!;
    expect(container.textContent).not.toContain("Refresh models");
    act(() => refresh.click());
    expect(refresh.disabled).toBe(true);
    expect(refresh.textContent).toBe("Refreshing…");
    expect(client.refresh).toHaveBeenCalledExactlyOnceWith();
    const updated = { ...fixture, runtimes: [{ ...structuredClone(claude), models: claude.models.map((model) => model.id === "opus" ? { ...model, available: false } : model) }] };
    await act(async () => resolveRefresh(updated));
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Fable"]')!.checked).toBe(true);
    expect(container.querySelector('.factory-settings__provider-model-options')?.textContent).not.toContain("Opus");
    expect(container.textContent).not.toContain("Opus (unavailable)");
    expect(container.textContent).toContain("Stale IDs are hidden");
    expect(container.textContent).toContain(`Model list refreshed and saved ${observedAt}`);
    vi.mocked(client.refresh).mockResolvedValue({ ...updated, runtimes: updated.runtimes.map((runtime) => ({ ...runtime,
      modelCatalog: { state: "failed", reasonCode: "MODEL_DISCOVERY_FAILED", observedAt } })) });
    await act(async () => refresh.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be refreshed");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Fable"]')!.checked).toBe(true);
    expect(client.setModelPreferences).not.toHaveBeenCalled();
    vi.mocked(client.refresh).mockResolvedValue(updated);
    await act(async () => refresh.click());
    const fable = container.querySelector<HTMLInputElement>('input[type="radio"][value="claude-fable-5-1[1m]"]')!;
    act(() => fable.click());
    vi.mocked(client.setModelPreferences).mockImplementation(async ({ expectedVersion, ...preferences }) => ({ ...updated, version: expectedVersion + 1,
      runtimes: [{ ...claude, preferences, models: claude.models.filter(({ id }) => id !== "opus").map((model) => ({ ...model, enabled: true, isDefault: true })) }] }));
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save models")!.click());
    expect(client.setModelPreferences).toHaveBeenCalledWith({ expectedVersion: 0, runtimeKind: "claude-code-cli", enabledModelIds: ["claude-fable-5-1[1m]"], defaultModelId: "claude-fable-5-1[1m]" });
    expect(container.textContent).not.toContain("Opus");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // "ADR-119 Settings provider accounts"
  {
    await assertUICase("P10UX-31/UI-157: bubble metrics disclose independently of enabling, defaults, saves and provider actions", async () => {
        const client = modelClient();
        const fixture = providerSettingsFixture();
        const metrics = { reasoningIndex: 58.66, codingIndex: 49.03, agentIndex: 46.37, gpqaPercent: 96, contextTokens: 1050000,
          outputCharactersPerSecond: 113.7, apiInputUsdPerMillion: 10, apiOutputUsdPerMillion: 50,
          sourceUrl: "https://llm-stats.com/", sourceLabel: "LLM Stats", checkedAt: "2026-09-07T00:00:00.000Z" };
        vi.mocked(client.load).mockResolvedValue({ ...fixture, runtimes: fixture.runtimes!.map((runtime) => ({ ...runtime,
          models: runtime.models.map((model) => model.id === "gpt-6-astra" ? { ...model, metrics } : model) })) });
        await renderModels(client);
        const bubble = container.querySelector('.factory-settings__provider-model-bubble:has(input[aria-label="GPT-6 Astra"])')!;
        expect(bubble.getAttribute("data-selected")).toBe("false");
        const info = bubble.querySelector<HTMLButtonElement>('button[aria-label="Model metrics for GPT-6 Astra"]')!;
        expect(info.closest("label")).toBeNull();

        act(() => info.click());
        expect(container.querySelector("dialog")?.textContent).toContain("Agent index46.4");
        expect(bubble.querySelector<HTMLInputElement>("input")!.checked).toBe(false);

        act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
        expect(container.querySelector("dialog")).toBeNull();
        expect(bubble.getAttribute("data-selected")).toBe("false");
        for (const [method, spy] of Object.entries(client)) if (method !== "load") expect(spy).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-26/UI-155/UI-157: compact rows keep status visible and disclose all controls without provider actions", async () => {
        const cached = providerSettingsFixture();
        const legacy = { ...cached, runtimes: [...cached.runtimes!,
          ...[["gemini-cli", "Gemini CLI"], ["qwen-code-cli", "Qwen Code"], ["grok-build-cli", "Grok Build"]].map(([runtimeKind, displayName]) => ({
            ...cached.runtimes![0]!, runtimeKind: runtimeKind!, displayName: displayName!, state: "ready" as const,
          })),
        ], profiles: [{ ...apiSetup().created.profiles[0]!, providerKind: "nvidia", runtimeKind: "nvidia-kimi-api", driverId: "nvidia.kimi-api", label: "NVIDIA saved account" }] };
        const client = { ...modelClient(), cachedProjection: legacy };
        vi.mocked(client.load).mockResolvedValue(legacy);
        const keychain = { beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
        await act(async () => root.render(<SettingsProviderAccounts client={client} keychain={keychain} />));
        const rows = [...container.querySelectorAll<HTMLDetailsElement>("details.factory-settings__provider-row")];
        expect(rows).toHaveLength(4);

        expect(rows.every((row) => !row.open)).toBe(true);
        expect(container.querySelector("h2")).toBeNull();
        expect(container.querySelector("h3")?.textContent).toBe("Available providers");

        expect(rows.map((row) => row.querySelector("summary h4")?.textContent)).toEqual(["Local", "Codex", "GitHub Copilot", "Ollama"]);
        expect(container.textContent).not.toMatch(/Gemini CLI|Qwen Code|Grok Build|NVIDIA/u);
        expect(container.querySelector(".factory-settings__provider-form")).toBeNull();
        expect(legacy.profiles).toHaveLength(1);

        expect(rows.slice(1).map((row) => row.querySelector("summary strong")?.textContent)).toEqual(["Ready for agents", "Not installed", "Connected"]);
        const codex = rows[1]!;

        act(() => codex.querySelector("summary")!.click());
        expect(codex.open).toBe(true);
        expect(codex.querySelector("details")!.open).toBe(false);
        expect(codex.querySelector("time")?.dateTime).toBe("2026-09-05T00:00:00.000Z");
        expect(codex.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
        expect(codex.querySelector("select")).toBeNull();
        expect(codex.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe("Default model for Codex");
        expect(codex.textContent).toContain("Save models");
        expect(rows[2]!.textContent).toContain("Install GitHub Copilot and sign in, then refresh.");

        act(() => codex.querySelector("summary")!.click());
        expect(codex.open).toBe(false);
        expect(client.load).toHaveBeenCalledOnce();
        for (const [method, spy] of Object.entries(client)) if (method !== "load" && method !== "cachedProjection") expect(spy).not.toHaveBeenCalled();
        for (const spy of Object.values(keychain)) expect(spy).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-24/NFR-SEC-001: explicit account-and-key entry binds only the newly created profile through opaque native receipts", async () => {
        const { client, keychain, created, attached } = apiSetup();
        await renderApiSetup(client, keychain);
        expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
        expect(client.create).not.toHaveBeenCalled();
        const panel = container.querySelector(".factory-settings__providers")!;
        expect(panel.querySelector("article")!.compareDocumentPosition(panel.querySelector("form")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(container.querySelector('input[type="password"]')).toBeNull();
        expect(container.querySelectorAll("form input")).toHaveLength(1);

        enterAccountName("Personal account");
        const toggle = panel.querySelector<HTMLButtonElement>('.factory-settings__provider-header button[aria-expanded]')!;
        act(() => toggle.click());
        expect(panel.querySelector("form")).toBeNull();
        act(() => toggle.click());
        expect(panel.querySelector<HTMLInputElement>("form input")!.value).toBe("Personal account");
        await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
        expect(client.create).toHaveBeenCalledExactlyOnceWith({ expectedVersion: 0, providerKind: "openrouter", runtimeKind: "openrouter-api",
          label: "Personal account", accountHint: null, authenticationMethod: "apiKey", driverId: "openrouter.api" });
        expect(keychain.beginSecureEntry).toHaveBeenCalledExactlyOnceWith({ provider: "openrouter", connectionLabel: "Personal account", confirmationId: expect.any(String) });
        expect(client.attachCredential).toHaveBeenCalledExactlyOnceWith(created.profiles[0], 1, "credential:opaque-new", 1);
        expect(client.completeVerification).toHaveBeenCalledExactlyOnceWith(attached.profiles[0], 2);
        const account = container.querySelector(".factory-settings__provider-profiles li")!;
        expect(account.querySelector('[role="status"]')?.textContent).toBe("Ready");
        expect(account.querySelector('details')!.open).toBe(false);
        expect(account.querySelector("details")!.textContent).toContain("ready — authenticated");
        expect(account.textContent).toContain("OpenRouter · API key");
        expect(account.querySelector('[aria-label="Actions for Personal account"]')).not.toBeNull();
        expect(client.refresh).not.toHaveBeenCalled();
        expect(client.setModelPreferences).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-24/NFR-SEC-001: cancelling native entry preserves the created account and explicit retry never creates a duplicate", async () => {
        const { client, keychain } = apiSetup();
        keychain.beginSecureEntry.mockRejectedValueOnce(new Error("SECURE_ENTRY_CANCELLED"));
        await renderApiSetup(client, keychain);
        enterAccountName("Personal account");
        await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("Account created, but API-key setup was not completed");
        expect(container.querySelector(".factory-settings__provider-profiles")?.textContent).toContain("Personal account");
        expect(client.attachCredential).not.toHaveBeenCalled();
        expect(client.completeVerification).not.toHaveBeenCalled();
        await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Add API key")!.click());
        expect(client.create).toHaveBeenCalledOnce();
        expect(keychain.beginSecureEntry).toHaveBeenCalledTimes(2);
        expect(client.attachCredential).toHaveBeenCalledOnce();
        expect(container.querySelector('[role="alert"]')).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-24/NFR-REL-001: failed verification retains the attached vault reference without claiming readiness", async () => {
        const { client, keychain } = apiSetup();
        vi.mocked(client.completeVerification).mockRejectedValue(new Error("VERIFICATION_UNAVAILABLE"));
        await renderApiSetup(client, keychain);
        enterAccountName("Personal account");
        await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        expect(container.querySelector(".factory-settings__provider-profiles")?.textContent).not.toContain("ready — authenticated");
        expect(container.querySelector(".factory-settings__provider-profiles")?.textContent).toContain("Rotate API key");
        expect(keychain.beginSecureEntry).toHaveBeenCalledOnce();
        expect(keychain.rotateSecureEntry).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-24/NFR-SEC-001: rejected or ambiguous account creation never opens native entry for another profile", async () => {
        const { client, keychain, created } = apiSetup();
        vi.mocked(client.create).mockRejectedValueOnce(new Error("STATE_CONFLICT"));
        await renderApiSetup(client, keychain);
        enterAccountName("Personal account");
        await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be created");
        expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
        vi.mocked(client.create).mockResolvedValueOnce({ ...created, profiles: [...created.profiles, { ...created.profiles[0]!, id: "provider-profile:ambiguous" }] });
        await act(async () => container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.click());
        expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
        expect(client.attachCredential).not.toHaveBeenCalled();
        expect(client.completeVerification).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10OLLAMAUI-01/UI-157: one provider list shows local and cloud inventory without qualification or launch", async () => {
        const client = modelClient();
        await act(async () => root.render(<SettingsProviderAccounts client={client}
          keychain={{ beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() }} />));

        expect(container.querySelector('[role="tablist"]')).toBeNull();
        expect(container.textContent).toContain("GitHub Copilot");
        expect(container.textContent).toContain("Ollama");
        expect(container.textContent).toContain("Codex");
        const ollama = [...container.querySelectorAll("article")].find((card) => card.querySelector("h4")?.textContent === "Ollama")!;
        expect(ollama.textContent).toContain("Connected");
        expect(ollama.textContent).toContain("local and cloud models");
        expect(ollama.textContent).toContain("existing Ollama sign-in");
        expect(ollama.textContent).toContain("do not need a local download");
        expect([...ollama.querySelectorAll(".factory-model-hosting")].map((badge) => badge.textContent)).toEqual(["Local", "Cloud"]);
        expect(ollama.querySelectorAll('.factory-settings__provider-model-bubble input[type="checkbox"]')).toHaveLength(2);
        expect(ollama.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe("Default model for Ollama");
        expect(ollama.textContent).not.toMatch(/Qualification|Admitted|Not verified|ollama-local/);
        const connection = ollama.querySelector<HTMLDetailsElement>(".factory-settings__provider-connection")!;
        expect(connection.open).toBe(false);
        expect(connection.textContent).toContain("OpenCode via ACP");
        expect(container.querySelector<HTMLDetailsElement>(".factory-settings__provider-optional")!.open).toBe(false);

        expect(container.textContent).not.toContain("Open Local Model Lab");

        expect(client.load).toHaveBeenCalledOnce();
        expect(client.refresh).not.toHaveBeenCalled();
        expect(client.setModelPreferences).not.toHaveBeenCalled();
        const fixture = providerSettingsFixture();
        vi.mocked(client.refresh).mockResolvedValue({ ...fixture, runtimes: fixture.runtimes!.map((runtime) => runtime.runtimeKind === "ollama-local"
          ? { ...runtime, models: [], statusDetail: "Connected to Ollama. No local or cloud models were discovered. Add a model in Ollama, then refresh." } : runtime) });
        await act(async () => container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!.click());
        expect(ollama.textContent).toContain("No local or cloud models were discovered");
        expect(ollama.querySelectorAll(".factory-settings__provider-model-bubble")).toHaveLength(0);
        vi.mocked(client.refresh).mockResolvedValue({ ...fixture, runtimes: fixture.runtimes!.map((runtime) => runtime.runtimeKind === "ollama-local"
          ? { ...runtime, models: runtime.models.filter((model) => model.hosting === "cloud"), statusDetail: "Cloud model discovery failed: Ollama HTTP 503. Previously discovered cloud models are retained." } : runtime) });
        await act(async () => container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!.click());
        expect(ollama.querySelectorAll(".factory-settings__provider-model-bubble")).toHaveLength(1);
        expect(ollama.querySelector(".factory-model-hosting")?.textContent).toBe("Cloud");
        expect(ollama.textContent).toContain("Cloud model discovery failed");
        expect(client.setModelPreferences).not.toHaveBeenCalled();
        vi.mocked(client.refresh).mockResolvedValue({ ...fixture, runtimes: fixture.runtimes!.map((runtime) => runtime.runtimeKind === "ollama-local"
          ? { ...runtime, state: "temporarilyUnavailable", reason: "runtimeUnavailable", statusDetail: "Ollama connection failed: ECONNREFUSED" } : runtime) });
        await act(async () => container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!.click());
        expect(ollama.textContent).toContain("ECONNREFUSED");
        expect(ollama.querySelectorAll(".factory-settings__provider-model-bubble")).toHaveLength(2);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10PA-05/STAFF-101: only default is initially enabled; explicit enabling and default selection save exact preferences", async () => {
        const client = modelClient();
        await renderModels(client);
        const card = [...container.querySelectorAll<HTMLElement>("article")].find((entry) => entry.querySelector("h4")?.textContent === "Codex")!;
        const checkboxes = [...card.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
        expect(checkboxes.map(({ checked }) => checked)).toEqual([true, false]);
        expect(checkboxes[0]!.disabled).toBe(true);
        expect([...card.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map(({ value }) => value)).toEqual([""]);

        act(() => checkboxes[1]!.click());
        expect(client.setModelPreferences).not.toHaveBeenCalled();

        act(() => card.querySelector<HTMLInputElement>('input[type="radio"][value="gpt-6-astra"]')!.click());
        expect(checkboxes[0]!.disabled).toBe(false);
        expect(checkboxes[1]!.disabled).toBe(true);
        expect(client.setModelPreferences).not.toHaveBeenCalled();
        const saved = providerSettingsFixture();
        const runtime = saved.runtimes![1]!;
        const preferences = { runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-astra"], defaultModelId: "gpt-6-astra" };
        vi.mocked(client.setModelPreferences).mockResolvedValue({ ...saved, version: 1, runtimes: saved.runtimes!.map((entry) => entry === runtime
          ? { ...entry, preferences, models: entry.models.map((model) => ({ ...model, enabled: true, isDefault: model.id === "gpt-6-astra" })) } : entry) });
        await act(async () => [...card.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save models")!.click());
        expect(client.setModelPreferences).toHaveBeenCalledExactlyOnceWith({ ...preferences, expectedVersion: 0 });
        expect(card.textContent).toContain("Model preferences saved.");
        expect(client.refresh).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10PA-05/NFR-REL-001: a failed model save stays visibly unsaved and never claims success", async () => {
        const client = modelClient();
        vi.mocked(client.setModelPreferences).mockRejectedValue(new Error("STATE_CONFLICT"));
        await renderModels(client);

        const card = container.querySelector('[data-provider="codex-cli"]')!;
        act(() => card.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.click());
        await act(async () => [...card.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save models")!.click());
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("not saved");
        expect(container.textContent).not.toContain("Model preferences saved.");
        expect(client.setModelPreferences).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-141 lists release-owned providers and refreshes only on explicit request", async () => {
        const actionRequired = projection("signedOut", "loginRequired", 1, undefined);
        const ready = projection("ready", "authenticated", 2, undefined);
        const client: ProviderAccountClientPort = {
          load: vi.fn(async () => actionRequired),
          refresh: vi.fn(async () => ready),
          setModelPreferences: vi.fn(), connectCustomModel: vi.fn(), refreshCustomModel: vi.fn(),
          create: vi.fn(),
          beginLogin: vi.fn(),
          markAwaiting: vi.fn(),
          startVerification: vi.fn(),
          completeVerification: vi.fn(),
          cancelLogin: vi.fn(),
          attachCredential: vi.fn(),
          disconnect: vi.fn(),
          remove: vi.fn(),
        };

        await act(async () => {
          root.render(
            <SettingsProviderAccounts
              client={client}
              keychain={{ beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() }}
            />,
          );
          await Promise.resolve();
        });

        expect(container.textContent).toContain("OpenAI Codex");
        expect(container.textContent).toContain("Action required");
        expect(client.refresh).not.toHaveBeenCalled();
        const refresh = [...container.querySelectorAll("button")].find(
          (button) => button.textContent?.includes("Refresh"),
        );
        await act(async () => {
          refresh?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          await Promise.resolve();
        });
        expect(client.refresh).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain("Ready for agents");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-419/UI-157: Codex signs in and out on its card through its connector; saved subscription accounts have no Sign in", async () => {
        const base = providerSettingsFixture();
        const legacy = projection("signedOut", "loginRequired", 1, undefined);
        /** The fixture with Codex's card carrying the given sign-in, and a saved subscription account the service still offers Sign in for. */
        const withSignIn = (signIn: NonNullable<ProviderRuntime["signIn"]>, state: ProviderRuntime["state"] = "actionRequired"): ProviderAccountProjection => ({
          ...base, drivers: [...base.drivers, ...legacy.drivers], profiles: legacy.profiles,
          runtimes: base.runtimes!.map((runtime) => runtime.runtimeKind === "codex-cli"
            ? { ...runtime, state, reason: state === "ready" ? "readyForAgents" : "providerSignInRequired", signIn } : runtime),
        });
        const signedOut = withSignIn({ state: "idle", actions: ["signIn"] });
        const waiting = withSignIn({ state: "inProgress", operation: "signIn", actions: ["cancel"] });
        const signedIn = withSignIn({ state: "idle", actions: ["signOut"] }, "ready");
        const failed = withSignIn({ state: "failed", reasonCode: "AGENT_SIGN_OUT_FAILED", actions: ["signOut"] }, "ready");
        const keychain = { beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
        const client: ProviderAccountClientPort = {
          ...modelClient(),
          load: vi.fn(async () => signedOut),
          beginAgentSignIn: vi.fn(async () => waiting),
          cancelAgentSignIn: vi.fn(async () => signedOut),
          signOutAgent: vi.fn(async () => failed),
        };
        await act(async () => root.render(<SettingsProviderAccounts initialProvider={{ runtimeKind: "codex-cli" }} client={client} keychain={keychain} />));
        const card = () => container.querySelector<HTMLElement>('[data-provider="codex-cli"]')!;
        expect(card().querySelector("details")?.open).toBe(true);
        expect(document.activeElement).toBe(card().querySelector("summary"));
        expect(client.beginAgentSignIn).not.toHaveBeenCalled();
        const button = (scope: ParentNode, label: string) => [...scope.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
        const profiles = container.querySelector(".factory-settings__provider-profiles")!;
        expect(button(profiles, "Sign in"), "a subscription account signs in on its agent's card").toBeUndefined();
        expect(profiles.textContent).not.toMatch(/Resume|Disconnect/u);
        expect(card().textContent).toContain("Sign in to use Codex with agents. The sign-in opens in your browser.");

        await act(async () => button(card(), "Sign in")!.click());
        expect(client.beginAgentSignIn).toHaveBeenCalledWith("codex-cli");
        expect(card().querySelector('[role="status"]')?.textContent).toContain("Finish signing in to Codex in your browser.");
        expect(button(card(), "Sign in")).toBeUndefined();
        await act(async () => button(card(), "Cancel sign-in")!.click());
        expect(client.cancelAgentSignIn).toHaveBeenCalledWith("codex-cli");
        expect(button(card(), "Sign in")).toBeDefined();

        vi.mocked(client.beginAgentSignIn!).mockRejectedValueOnce(new ServiceRequestError("AGENT_SIGN_IN_IN_PROGRESS", { headers: new Headers(), status: 409 }));
        await act(async () => button(card(), "Sign in")!.click());
        expect(card().querySelector('[role="alert"]')?.textContent).toBe("A sign-in for Codex is already running.");

        const signingOut: ProviderAccountClientPort = { ...client, load: vi.fn(async () => signedIn) };
        await act(async () => root.render(<SettingsProviderAccounts client={signingOut} keychain={keychain} />));
        await act(async () => button(card(), "Sign out")!.click());
        expect(signingOut.signOutAgent).not.toHaveBeenCalled();
        expect(card().textContent).toContain("Sign out of Codex on this computer?");
        await act(async () => button(card(), "Keep signed in")!.click());
        expect(card().textContent).not.toContain("Sign out of Codex on this computer?");
        await act(async () => button(card(), "Sign out")!.click());
        await act(async () => button(card(), "Sign out")!.click());
        expect(signingOut.signOutAgent).toHaveBeenCalledWith("codex-cli");
        expect(card().querySelector('[role="alert"]')?.textContent).toBe("Sign-out didn't finish. Try again.");
        expect(container.querySelector('input[type="password"]'), "nothing secret is typed into the app").toBeNull();
        for (const spy of Object.values(keychain)) expect(spy).not.toHaveBeenCalled();
        for (const method of ["beginLogin", "markAwaiting", "startVerification", "completeVerification", "disconnect"] as const) {
          expect(client[method]).not.toHaveBeenCalled();
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("deletes an API key from the native vault before disconnecting its profile", async () => {
        const apiProjection: ProviderAccountProjection = {
          ...projection("ready", "authenticated", 4, undefined),
          drivers: [{
            driverId: "openrouter.api",
            providerKind: "openrouter",
            runtimeKind: "openrouter-api",
            displayName: "OpenRouter API",
            authenticationMethods: ["apiKey"],
            nativeDriverId: "openrouter.api",
            loginQualified: true,
            disconnectQualified: true,
          }],
          profiles: [{
            ...projection("ready", "authenticated", 4, undefined).profiles[0]!,
            providerKind: "openrouter",
            runtimeKind: "openrouter-api",
            label: "OpenRouter",
            authenticationMethod: "apiKey",
            driverId: "openrouter.api",
            credentialRef: "credential:opaque-1",
            vaultVersion: 7,
            credentialPosture: "current",
            availableActions: ["rotate", "disconnect"],
          }],
        };
        const disconnected: ProviderAccountProjection = {
          ...apiProjection,
          version: 5,
          profiles: [{
            ...apiProjection.profiles[0]!,
            state: "revoked",
            reason: "revoked",
            revision: 5,
            credentialRef: undefined,
            vaultVersion: undefined,
            availableActions: ["verify", "remove"],
          }],
        };
        const order: string[] = [];
        const client: ProviderAccountClientPort = {
          load: vi.fn(async () => apiProjection),
          refresh: vi.fn(async () => apiProjection),
          setModelPreferences: vi.fn(), connectCustomModel: vi.fn(), refreshCustomModel: vi.fn(),
          create: vi.fn(),
          beginLogin: vi.fn(),
          markAwaiting: vi.fn(),
          startVerification: vi.fn(),
          completeVerification: vi.fn(),
          cancelLogin: vi.fn(),
          attachCredential: vi.fn(),
          disconnect: vi.fn(async () => {
            order.push("service-disconnect");
            return disconnected;
          }),
          remove: vi.fn(),
        };
        const deleteCredential = vi.fn(async () => { order.push("vault-delete"); });

        await act(async () => {
          root.render(
            <SettingsProviderAccounts
              client={client}
              keychain={{
                beginSecureEntry: vi.fn(),
                rotateSecureEntry: vi.fn(),
                delete: deleteCredential,
                metadata: vi.fn(),
              }}
            />,
          );
          await Promise.resolve();
        });

        const disconnect = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Disconnect",
        );
        await act(async () => {
          disconnect?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(deleteCredential).toHaveBeenCalledWith(expect.objectContaining({
          credentialRef: "credential:opaque-1",
          expectedVaultVersion: 7,
          connectionLabel: "OpenRouter",
        }));
        expect(order).toEqual(["vault-delete", "service-disconnect"]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
