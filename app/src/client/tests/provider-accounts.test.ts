/** Checks provider metadata, cache ordering, model catalogs and preferences through the authenticated service client; no provider is contacted. */

import { it, expect, vi } from "vitest";
import { ProviderAccountClient } from "../provider-accounts.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "s".repeat(48),
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

const projection = {
  runtimes: [{ runtimeKind: "ollama-local", displayName: "Ollama", category: "local", state: "ready", reason: "readyForAgents", observedAt: "2026-09-14T00:00:00.000Z", statusDetail: "Connected to Ollama.", models: [{ id: "gpt-oss:120b-cloud", label: "gpt-oss:120b-cloud", hosting: "cloud", enabled: true, isDefault: false, statusDetail: "Context limit not reported." }] }],
  id: "provider-accounts:local-user",
  tenantId: "local",
  subjectId: "local-user",
  version: 1,
  profiles: [{
    id: "provider-profile:1",
    providerKind: "openai",
    runtimeKind: "codex-cli",
    label: "Work Codex",
    authenticationMethod: "oauth",
    driverId: "codex.subscription",
    state: "signedOut",
    reason: "loginRequired",
    credentialPosture: "notApplicable",
    revision: 1,
    createdAt: "2026-08-30T00:00:00.000Z",
    updatedAt: "2026-08-30T00:00:00.000Z",
    referenceCount: 0,
    availableActions: ["signIn", "remove"],
  }],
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
    state: "actionRequired",
    reason: "providerSignInRequired",
    observedAt: "2026-08-30T00:00:00.000Z",
    runtimeVersion: "1.2.3",
    profileRequired: true,
    readyProfileIds: [],
  }],
};

it("UI-157/NFR-MNT-001: provider-accounts scenario", async () => {
  await assertUICase("UI-157: the live action is a separate authenticated request, never a retry or a read", async () => {
    const snapshot = { runtimeKind: "codex-cli", runtimeVersion: "1.2.3", version: 1,
      confirmationId: "one-time", models: [{ modelId: "fixture", testable: true }] };
    const fetchPort = vi.fn(async (_url: URL | RequestInfo, _options?: RequestInit) => Response.json(snapshot));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    expect(await client.providerCapabilities("codex-cli")).toEqual(snapshot);
    expect(fetchPort.mock.calls[0]![1]?.method).toBe("GET");
    expect(fetchPort.mock.calls[0]![1]?.body).toBeUndefined();
    const command = { runtimeKind: "codex-cli", modelId: "fixture", confirmationId: "one-time", acceptLiveUsage: true } as const;
    fetchPort.mockRejectedValueOnce(new Error("connection lost"));
    await expect(client.testProviderCapabilities(command)).rejects.toThrow("connection lost");
    expect(fetchPort).toHaveBeenCalledTimes(2);
    expect(fetchPort.mock.calls[1]![1]?.method).toBe("POST");
    expect(new Headers(fetchPort.mock.calls[1]![1]?.headers).get("X-Orchestra-Session")).toBe(bootstrap.sessionAuthorization);
    expect(JSON.parse(String(fetchPort.mock.calls[1]![1]?.body))).toEqual(command);
    await expect(client.providerCapabilities("muse-code-cli")).rejects.toThrow("INVALID_PROVIDER_MEASUREMENT");
  }, { before: [], after: [] });
  await assertUICase("P10MODELPREFERENCES-01/UI-157: model controls cross the authenticated projection intact", async () => {
    const controls = { reasoningEfforts: ["none", "ultra"], defaultReasoningEffort: "ultra", speeds: ["standard", "fast"] };
    const body = { ...projection, runtimes: [{ ...projection.runtimes[0]!, models: [{ ...projection.runtimes[0]!.models[0]!, controls }] }] };
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json(body));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    expect((await client.load()).runtimes![0]!.models[0]!.controls).toEqual(controls);
    for (const invalid of [{ ...controls, secret: "canary" }, { speeds: ["turbo"] }, { reasoningEfforts: ["low", "low"] }]) {
      fetchPort.mockImplementationOnce(async () => Response.json({ ...body, runtimes: [{ ...body.runtimes[0]!,
        models: [{ ...body.runtimes[0]!.models[0]!, controls: invalid }] }] }));
      await expect(client.load()).rejects.toThrow();
    }
  }, { before: [], after: [] });
  await assertUICase("ADR-236/UI-157: custom endpoint metadata and opaque credential coordinates cross only loopback HTTP", async () => {
    const endpoint = { baseUrl: "http://127.0.0.1:8080/v1", observedAt: "2026-09-18T00:00:00.000Z",
      models: [{ id: `custom-${"a".repeat(48)}`, upstreamId: "C:\\models\\served.gguf", label: "Served", contextWindowTokens: 196608, tools: true }] };
    const saved = { ...projection, profiles: [{ ...projection.profiles[0]!, providerKind: "custom", runtimeKind: "custom-api", driverId: "custom.api", customEndpoint: endpoint }],
      runtimes: [{ ...projection.runtimes[0]!, runtimeKind: "custom-api", displayName: "Local",
        models: [{ id: endpoint.models[0]!.id, label: "Served", enabled: true, isDefault: false, providerProfileId: projection.profiles[0]!.id }] }] };
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json(saved));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    const connected = await client.connectCustomModel({ expectedVersion: 0, url: "http://127.0.0.1:8080", credentialRef: "credential:opaque", vaultVersion: 2 });
    expect(connected.profiles[0]!.customEndpoint).toEqual(endpoint);
    expect(connected.runtimes![0]!.models[0]!.providerProfileId).toBe(projection.profiles[0]!.id);
    expect(String(fetchPort.mock.calls[0]![0])).toBe("http://127.0.0.1:49152/settings/provider-accounts/custom");
    expect(JSON.parse(fetchPort.mock.calls[0]![1]!.body as string)).toMatchObject({ url: "http://127.0.0.1:8080", credentialRef: "credential:opaque", vaultVersion: 2 });
    await client.refreshCustomModel(connected.profiles[0]!, connected.version);
    expect(String(fetchPort.mock.calls[1]![0])).toContain("/custom/refresh");
    fetchPort.mockImplementationOnce(async () => Response.json({ code: "CUSTOM_MODEL_HTTP_401" }, { status: 503 }));
    await expect(client.connectCustomModel({ expectedVersion: 1, url: "http://127.0.0.1:8080" })).rejects.toThrow("CUSTOM_MODEL_HTTP_401");
    fetchPort.mockImplementationOnce(async () => Response.json({ code: "private-provider-body" }, { status: 503 }));
    await expect(client.connectCustomModel({ expectedVersion: 1, url: "http://127.0.0.1:8080" })).rejects.toThrow("PROVIDER_ACCOUNT_REQUEST_REFUSED");
    fetchPort.mockImplementationOnce(async () => Response.json({ ...saved, runtimes: [{ ...saved.runtimes[0],
      models: Array.from({ length: 512 }, (_, index) => ({ ...saved.runtimes[0]!.models[0], id: `custom-${index.toString(16).padStart(48, "0")}` })) }] }));
    expect((await client.load()).runtimes![0]!.models).toHaveLength(512);
  }, { before: [], after: [] });
  await assertUICase("ADR-411/UI-157: an API account carries its name and kind, and its endpoint its kind and left-out models", async () => {
    const endpoint = { baseUrl: "https://api.groq.com/openai/v1", observedAt: "2026-10-15T00:00:00.000Z", kind: "api", omittedModels: 3,
      models: [{ id: `custom-${"b".repeat(48)}`, upstreamId: "llama-3.3-70b-versatile", label: "llama-3.3-70b-versatile", contextWindowTokens: 131072 }] };
    const saved = { ...projection, profiles: [{ ...projection.profiles[0]!, providerKind: "custom", runtimeKind: "custom-api", driverId: "custom.api",
      label: "Groq personal", customEndpoint: endpoint }] };
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json(saved));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    const connected = await client.connectCustomModel({ expectedVersion: 0, url: "https://api.groq.com/openai/v1", credentialRef: "credential:opaque",
      vaultVersion: 1, label: "Groq personal", kind: "api" });
    expect(connected.profiles[0]!.customEndpoint).toEqual(endpoint);
    expect(JSON.parse(fetchPort.mock.calls[0]![1]!.body as string)).toMatchObject({ label: "Groq personal", kind: "api" });
    for (const invalid of [{ kind: "remote" }, { omittedModels: 0 }, { omittedModels: 2.5 }, { secret: "canary" }]) {
      fetchPort.mockImplementationOnce(async () => Response.json({ ...saved, profiles: [{ ...saved.profiles[0]!, customEndpoint: { ...endpoint, ...invalid } }] }));
      await expect(client.load()).rejects.toThrow();
    }
  }, { before: [], after: [] });
  await assertUICase("ADR-415/UI-157: an endpoint carries where the service says it runs, and only one of its three places", async () => {
    const endpoint = { baseUrl: "https://api.groq.com/openai/v1", observedAt: "2026-10-15T00:00:00.000Z", kind: "api",
      models: [{ id: `custom-${"b".repeat(48)}`, upstreamId: "llama-3.3-70b-versatile", label: "llama-3.3-70b-versatile" }] };
    const withLocation = (location: unknown) => ({ ...projection, profiles: [{ ...projection.profiles[0]!, providerKind: "custom", runtimeKind: "custom-api",
      driverId: "custom.api", label: "Groq personal", customEndpoint: { ...endpoint, location } }] });
    for (const location of ["thisMachine", "localNetwork", "remote"]) {
      const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json(withLocation(location))));
      expect((await client.load()).profiles[0]!.customEndpoint?.location).toBe(location);
    }
    for (const location of ["local", "cloud", "", 1, null]) {
      const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json(withLocation(location))));
      await expect(client.load()).rejects.toThrow();
    }
  }, { before: [], after: [] });
  await assertUICase("ADR-419/UI-157: Codex and Claude Code carry a closed sign-in state, and its three requests carry no body fields", async () => {
    const codex = { ...projection.runtimes[0]!, runtimeKind: "codex-cli", displayName: "Codex", category: "acp",
      models: [{ id: "gpt-5.5", label: "GPT-5.5", enabled: true, isDefault: true }], state: "actionRequired", reason: "providerSignInRequired" };
    const withSignIn = (signIn: unknown, runtimeKind = "codex-cli") => ({ ...projection, runtimes: [{ ...codex, runtimeKind, signIn,
      preferences: { runtimeKind, enabledModelIds: ["gpt-5.5"], defaultModelId: "gpt-5.5" } }] });
    for (const signIn of [
      { state: "idle", actions: ["signIn"] },
      { state: "inProgress", operation: "signIn", actions: ["cancel"] },
      { state: "inProgress", operation: "signOut", actions: [] },
      { state: "failed", reasonCode: "AGENT_SIGN_IN_EXPIRED", actions: ["signIn"] },
    ]) {
      const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json(withSignIn(signIn))));
      expect((await client.load()).runtimes![0]!.signIn).toEqual(signIn);
    }
    for (const [signIn, runtimeKind] of [
      [{ state: "idle", actions: ["signIn"] }, "muse-code-cli"],
      [{ state: "running", actions: [] }, "codex-cli"],
      [{ state: "inProgress", actions: ["cancel"] }, "codex-cli"],
      [{ state: "idle", operation: "signIn", actions: [] }, "codex-cli"],
      [{ state: "failed", actions: ["signIn"] }, "codex-cli"],
      [{ state: "idle", reasonCode: "AGENT_SIGN_IN_FAILED", actions: [] }, "codex-cli"],
      [{ state: "failed", reasonCode: "connector said no", actions: [] }, "codex-cli"],
      [{ state: "idle", actions: ["signIn", "signIn"] }, "codex-cli"],
      [{ state: "idle", actions: ["login"] }, "codex-cli"],
      [{ state: "idle", actions: [], url: "https://auth.example/device" }, "codex-cli"],
    ] as const) {
      const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json(withSignIn(signIn, runtimeKind))));
      await expect(client.load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
    }
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json(withSignIn({ state: "inProgress", operation: "signIn", actions: ["cancel"] })));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    await client.beginAgentSignIn("codex-cli");
    await client.cancelAgentSignIn("claude-code-cli");
    await client.signOutAgent("codex-cli");
    expect(fetchPort.mock.calls.map(([url, init]) => [String(url), init!.method, init!.body])).toEqual([
      ["http://127.0.0.1:49152/settings/provider-accounts/agents/codex-cli/sign-in", "POST", "{}"],
      ["http://127.0.0.1:49152/settings/provider-accounts/agents/claude-code-cli/sign-in", "DELETE", "{}"],
      ["http://127.0.0.1:49152/settings/provider-accounts/agents/codex-cli/sign-out", "POST", "{}"],
    ]);
  }, { before: [], after: [] });
  await assertUICase("ADR-496/UI-157: Claude Code's API account and plan windows are closed shapes; the account rides in the body by name", async () => {
    const claude = { ...projection.runtimes[0]!, runtimeKind: "claude-code-cli", displayName: "Claude Code", category: "acp",
      models: [{ id: "opus", label: "Opus", enabled: true, isDefault: true }], state: "ready", reason: "readyForAgents",
      preferences: { runtimeKind: "claude-code-cli", enabledModelIds: ["opus"], defaultModelId: "opus" },
      signIn: { state: "idle", actions: ["signOut"] } };
    const card = (extra: Record<string, unknown>, runtimeKind = "claude-code-cli") =>
      ({ ...projection, runtimes: [{ ...claude, runtimeKind, ...extra,
        preferences: { runtimeKind, enabledModelIds: ["opus"], defaultModelId: "opus" } }] });
    const planUsage = { observedAt: "2026-12-11T10:00:00.000Z", extraUsageInUse: true, windows: [
      { kind: "fiveHour", usedPercent: 82, resetsAt: "2026-12-11T15:00:00.000Z", state: "warning" },
      { kind: "other", usedPercent: 4, minutes: 60 }, { kind: "weeklyOpus", state: "limited" }] };
    const apiAccount = { state: "signedOut", signIn: { state: "idle", actions: ["signIn"] } };
    const loaded = (await new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json(card({ planUsage, apiAccount })))).load()).runtimes![0]!;
    expect(loaded.planUsage).toEqual(planUsage);
    expect(loaded.apiAccount).toEqual(apiAccount);
    for (const [extra, runtimeKind] of [
      [{ apiAccount }, "codex-cli"],
      [{ apiAccount: { state: "maybe", signIn: { state: "idle", actions: [] } } }, "claude-code-cli"],
      [{ apiAccount: { state: "signedIn", signIn: { state: "idle", actions: [] }, key: "sk-ant-x" } }, "claude-code-cli"],
      [{ planUsage: { ...planUsage, windows: [{ kind: "monthly", usedPercent: 1 }] } }, "claude-code-cli"],
      [{ planUsage: { ...planUsage, windows: [{ kind: "weekly", usedPercent: 140 }] } }, "claude-code-cli"],
      [{ planUsage: { ...planUsage, windows: [{ kind: "weekly" }] } }, "claude-code-cli"],
      [{ planUsage: { ...planUsage, windows: [{ kind: "weekly", usedPercent: 1, account: "someone@example.com" }] } }, "claude-code-cli"],
      [{ planUsage: { windows: [] } }, "claude-code-cli"],
    ] as const) {
      const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json(card(extra, runtimeKind))));
      await expect(client.load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
    }
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json(card({ apiAccount })));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    await client.beginAgentSignIn("claude-code-cli", "anthropicApi");
    await client.cancelAgentSignIn("claude-code-cli", "anthropicApi");
    await client.signOutAgent("claude-code-cli", "anthropicApi");
    expect(fetchPort.mock.calls.map(([url, init]) => [String(url), init!.method, init!.body])).toEqual([
      ["http://127.0.0.1:49152/settings/provider-accounts/agents/claude-code-cli/sign-in", "POST", '{"account":"anthropicApi"}'],
      ["http://127.0.0.1:49152/settings/provider-accounts/agents/claude-code-cli/sign-in", "DELETE", '{"account":"anthropicApi"}'],
      ["http://127.0.0.1:49152/settings/provider-accounts/agents/claude-code-cli/sign-out", "POST", '{"account":"anthropicApi"}'],
    ]);
  }, { before: [], after: [] });
  await assertUICase("UI-157/NFR-SEC-001: accepts closed key-test results and refuses arbitrary provider output", async () => {
    for (const code of ["PROVIDER_REQUEST_TIMEOUT", "PROVIDER_VERIFIED", "secret-provider-output", "__proto__"]) {
      const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json({ ...projection,
        profiles: [{ ...projection.profiles[0]!, verificationCode: code }] })));
      if (code.startsWith("PROVIDER_")) expect((await client.load()).profiles[0]?.verificationCode).toBe(code);
      else await expect(client.load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
    }
  }, { before: [], after: [] });
  await assertUICase("UI-157: cached observations coalesce, retain failures until Refresh and update after account changes", async () => {
    let resolveLoad!: (response: Response) => void;
    const fetchPort = vi.fn<typeof fetch>(() => new Promise((resolve) => { resolveLoad = resolve; }));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    const first = client.loadCached();
    expect(client.loadCached()).toBe(first);
    resolveLoad(Response.json(projection));
    await first;
    expect(await client.loadCached()).toEqual(projection);
    expect(fetchPort).toHaveBeenCalledTimes(1);
    expect((fetchPort.mock.calls[0]![0] as URL).pathname).toBe("/settings/provider-accounts/saved");

    const updated = { ...projection, version: 2, profiles: [{ ...projection.profiles[0]!, label: "Updated account" }] };
    fetchPort.mockResolvedValueOnce(Response.json(updated));
    await client.create({ expectedVersion: 1, providerKind: "openai", runtimeKind: "codex-cli", label: "New account",
      accountHint: null, authenticationMethod: "oauth", driverId: "codex.subscription" });
    expect(await client.loadCached()).toEqual(updated);
    fetchPort.mockRejectedValueOnce(new Error("offline"));
    await expect(client.refresh()).rejects.toThrow("offline");
    expect(client.cachedProjection).toEqual(updated);
    expect(fetchPort).toHaveBeenCalledTimes(3);

    const failedFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("offline"));
    const failed = new ProviderAccountClient(bootstrap, failedFetch);
    await expect(failed.loadCached()).rejects.toThrow("offline");
    await expect(failed.loadCached()).rejects.toThrow("offline");
    expect(failedFetch).toHaveBeenCalledTimes(1);
    let resolveRefresh!: (response: Response) => void;
    failedFetch.mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    const refreshing = failed.refresh();
    expect(failed.refresh()).toBe(refreshing);
    resolveRefresh(Response.json(projection));
    await refreshing;
    expect(await failed.loadCached()).toEqual(projection);
    expect(failedFetch).toHaveBeenCalledTimes(2);
  }, { before: [], after: [] });
  await assertUICase("UI-157: a delayed saved read cannot replace an explicit Settings refresh", async () => {
    let resolveSaved!: (response: Response) => void;
    const fetchPort = vi.fn<typeof fetch>(() => new Promise((resolve) => { resolveSaved = resolve; }));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    const saved = client.loadCached();
    const updated = { ...projection, runtimes: [] };
    fetchPort.mockResolvedValueOnce(Response.json(updated));
    await client.refresh();
    resolveSaved(Response.json(projection));
    expect(await saved).toEqual(updated);
    expect(await client.loadCached()).toEqual(updated);
    expect(fetchPort).toHaveBeenCalledTimes(2);

    // A cold saved read also stays independent of an already-running refresh.
    let finishRefresh!: (response: Response) => void;
    const coldFetch = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }))
      .mockResolvedValueOnce(Response.json(projection));
    const cold = new ProviderAccountClient(bootstrap, coldFetch);
    const refreshing = cold.refresh();
    let shown: unknown;
    const initial = cold.loadCached().then(value => { shown = value; });
    for (let step = 0; step < 12; step += 1) await Promise.resolve();
    expect(shown).toEqual(projection);
    expect((coldFetch.mock.calls[1]![0] as URL).pathname).toBe("/settings/provider-accounts/saved");
    finishRefresh(Response.json(updated));
    await Promise.all([initial, refreshing]);
    expect(cold.cachedProjection).toEqual(updated);
  }, { before: [], after: [] });
  await assertUICase("P10LAZYSTART-05/UI-157: discover deferred providers once and protect final results from refresh polling", async () => {
    const pending = { ...projection, runtimes: projection.runtimes.map(runtime => ({ ...runtime, discoveryState: "notChecked" })) };
    const complete = { ...projection, runtimes: projection.runtimes.map(runtime => ({ ...runtime, discoveryState: "checked" })) };
    let finish!: (response: Response) => void;
    let finishPoll!: (response: Response) => void;
    const fetchPort = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(pending))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishPoll = resolve; }));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    await client.loadCached();
    const discovery = client.discoverRemaining();
    await Promise.resolve();
    expect(client.refreshing).toBe(true);
    let savedDuringRefresh: unknown;
    void client.loadCached().then(value => { savedDuringRefresh = value; });
    await Promise.resolve();
    expect(savedDuringRefresh).toEqual(pending);
    const rejoined = client.discoverRemaining();
    const poll = client.load();
    finish(Response.json(complete));
    expect(await discovery).toEqual(complete);
    expect(await rejoined).toEqual(complete);
    finishPoll(Response.json(pending));
    expect(await poll).toEqual(complete);
    expect(await client.discoverRemaining()).toEqual(complete);
    expect(fetchPort).toHaveBeenCalledTimes(3);
    expect(client.refreshing).toBe(false);

    const failedFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(pending)).mockRejectedValueOnce(new Error("offline"));
    const failed = new ProviderAccountClient(bootstrap, failedFetch);
    await expect(failed.discoverRemaining()).rejects.toThrow("offline");
    await expect(failed.discoverRemaining()).resolves.toEqual(pending);
    expect(failedFetch).toHaveBeenCalledTimes(2);
    failedFetch.mockResolvedValueOnce(Response.json(complete));
    await expect(failed.refresh()).resolves.toEqual(complete);
  }, { before: [], after: [] });
  await assertUICase("UI-157/FR-RUNTIME-006: model browsing sends bounded read filters and validates page metadata", async () => {
    const page = { models: [{ id: "~maker/exact:free", label: "Exact model", inputUsdPerMillion: 0, outputUsdPerMillion: 2.5, capabilities: ["tools"] }],
      totalCount: 45, nextOffset: 20, observedAt: "2026-09-14T00:00:00.000Z" };
    const fetchPort = vi.fn(async () => Response.json(page));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    const query = { sort: "pricing-low-to-high", capability: "all", query: "~maker/exact", offset: 0 } as const;
    const controller = new AbortController();
    expect(await client.browseModels(query, controller.signal)).toEqual(page);
    const [url, request] = fetchPort.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(url.pathname).toBe("/settings/provider-accounts/openrouter/models");
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...query, offset: "0" });
    expect(request).toEqual(expect.objectContaining({ method: "GET", signal: controller.signal, credentials: "omit", redirect: "error" }));
    expect(request.headers).toHaveProperty("X-Orchestra-Session", bootstrap.sessionAuthorization);
    expect(request.body).toBeUndefined();
    fetchPort.mockImplementationOnce(async () => Response.json({ code: "OPENROUTER_MODEL_DISCOVERY_HTTP_429" }, { status: 503 }));
    await expect(client.browseModels(query)).rejects.toThrow("OPENROUTER_MODEL_DISCOVERY_HTTP_429");
    for (const invalid of [{ ...page, models: Array(21).fill(page.models[0]) }, { ...page, totalCount: 5000 },
      { ...page, nextOffset: 45 }, { ...page, models: [page.models[0], page.models[0]] },
      ...[{ inputUsdPerMillion: -1 }, { intelligenceIndex: "unknown" }, { capabilities: ["certified"] }, { contextWindowTokens: 1.5 }]
        .map((bad) => ({ ...page, models: [{ ...page.models[0], ...bad }] }))]) {
      fetchPort.mockImplementationOnce(async () => Response.json(invalid));
      await expect(client.browseModels(query)).rejects.toThrow("PROVIDER_MODEL_PAGE_INVALID");
    }
    fetchPort.mockImplementationOnce(async () => new Response(" ".repeat(129 * 1024)));
    await expect(client.browseModels(query)).rejects.toThrow("PROVIDER_MODEL_PAGE_INVALID");
  }, { before: [], after: [] });
  await assertUICase("FR-RUNTIME-002/UI-157: OpenRouter exposes the full catalogue without enablement or host controls", async () => {
    const models = Array.from({ length: 300 }, (_, i) => ({ id: `~maker/model-${i}:free`, label: `Model ${i}`, enabled: true, isDefault: false, available: true }));
    const runtime = { runtimeKind: "openrouter-api", displayName: "OpenRouter", category: "api", state: "actionRequired", reason: "apiKeyRequired",
      observedAt: "2026-09-14T19:00:00.000Z", models };
    const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json({ ...projection, runtimes: [runtime] })));
    const result = (await client.refresh()).runtimes![0]!;
    expect(result.models).toEqual(models);
    expect(result.preferences).toBeUndefined();
    expect(result).not.toHaveProperty("host");
    for (const runtimeKind of ["openrouter-api", "ollama-local"]) {
      const preferences = { runtimeKind, enabledModelIds: models.map(({ id }) => id), defaultModelId: "" };
      const projected = { ...runtime, runtimeKind, category: runtimeKind === "ollama-local" ? "local" : "api", preferences };
      const fetchPort = vi.fn(async () => Response.json({ ...projection, runtimes: [projected] }));
      const selectedClient = new ProviderAccountClient(bootstrap, fetchPort);
      expect((await selectedClient.load()).runtimes![0]!.preferences).toEqual(preferences);
      projected.preferences.enabledModelIds = [];
      projected.models = models.map((model) => ({ ...model, enabled: false }));
      expect((await selectedClient.load()).runtimes![0]!.preferences!.enabledModelIds).toEqual([]);
      projected.models[0]!.enabled = true;
      await expect(selectedClient.load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
    }
  }, { before: [], after: [] });
  await assertUICase("P10MODELS-01/UI-157: global refresh accepts bounded native IDs and catalog evidence", async () => {
    const catalog = { state: "current", observedAt: "2026-09-14T19:00:00.000Z" };
    const runtime = { runtimeKind: "claude-code-cli", displayName: "Claude Code", category: "acp", state: "ready", reason: "readyForAgents",
      observedAt: catalog.observedAt, modelCatalog: catalog,
      models: [{ id: "claude-fable-5-1[1m]", label: "Fable", enabled: true, isDefault: true, available: true }],
      preferences: { runtimeKind: "claude-code-cli", enabledModelIds: ["claude-fable-5-1[1m]"], defaultModelId: "claude-fable-5-1[1m]" } };
    const fetchPort = vi.fn(async () => Response.json({ ...projection, runtimes: [runtime] }));
    const client = new ProviderAccountClient(bootstrap, fetchPort);
    expect((await client.refresh()).runtimes![0]!.modelCatalog).toEqual(catalog);
    expect(JSON.parse((fetchPort.mock.calls[0] as unknown as [unknown, RequestInit])[1].body as string)).toEqual({});
    for (const bad of [{ state: "current" }, { state: "failed", reasonCode: "raw output" }, { ...catalog, unknown: true }]) {
      const broken = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json({ ...projection, runtimes: [{ ...runtime, modelCatalog: bad }] })));
      await expect(broken.load()).rejects.toThrow();
    }
  }, { before: [], after: [] });
  {
    await assertUICase("P10UX-31/UI-157: additive metric metadata validates values, units, URLs and unknown fields", async () => {
        const benchmark = { variant: "verified", scorePercent: 85.2, sourceLabel: "LLM Stats · self-reported",
          sourceUrl: "https://llm-stats.com/benchmarks/swe-bench-verified", methodology: "Provider-reported", checkedAt: "2026-09-07T00:00:00.000Z" };
        const metrics = { reasoningIndex: 58.66, codingIndex: 49.03, agentIndex: null, gpqaPercent: 96, contextTokens: 1050000,
          outputCharactersPerSecond: 113.7, apiInputUsdPerMillion: 10, apiOutputUsdPerMillion: 50,
          sourceUrl: "https://llm-stats.com/", sourceLabel: "LLM Stats", checkedAt: "2026-09-07T00:00:00.000Z" };
        const model = { id: "test-model", label: "Test model", enabled: true, isDefault: true, benchmark, metrics };
        const runtime = { runtimeKind: "codex-cli", displayName: "Codex", category: "acp", state: "ready", reason: "readyForAgents", observedAt: "2026-09-07T00:00:00.000Z",
          models: [model], preferences: { runtimeKind: "codex-cli", enabledModelIds: ["test-model"], defaultModelId: "test-model" } };

        /** Builds a client response with one candidate model so each metric or hosting mutation is validated independently. */
        const clientFor = (entry: unknown) => new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json({ ...projection, runtimes: [{ ...runtime, models: [entry] }] })));
        expect((await clientFor(model).load()).runtimes![0]!.models[0]!.metrics).toEqual(metrics);
        for (const hosting of ["local", "cloud", undefined]) {
          expect((await clientFor({ ...model, hosting }).load()).runtimes![0]!.models[0]!.hosting).toBe(hosting);
        }
        for (const hosting of ["remote", null, true]) {
          await expect(clientFor({ ...model, hosting }).load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
        }
        for (const broken of [{ ...benchmark, scorePercent: 100.1 }, { ...benchmark, scorePercent: -1 }, { ...benchmark, variant: "gpqa" },
          { ...benchmark, sourceUrl: "javascript:alert(1)" }, { ...benchmark, sourceUrl: "https://user:password@llm-stats.com/" }, { ...benchmark, providerOutput: "forbidden" }]) {
          await expect(clientFor({ ...model, benchmark: broken }).load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
        }
        for (const broken of [{ ...metrics, gpqaPercent: 101 }, { ...metrics, codingIndex: "NaN" }, { ...metrics, contextTokens: 1.5 },
          { ...metrics, outputCharactersPerSecond: -1 }, { ...metrics, apiInputUsdPerMillion: -1 }, { ...metrics, sourceUrl: "http://llm-stats.com/" },
          { ...metrics, rawResponse: "forbidden" }]) {
          await expect(clientFor({ ...model, metrics: broken }).load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
        }
        const { metrics: _metrics, benchmark: _benchmark, ...oldModel } = model;
        expect((await clientFor(oldModel).load()).runtimes![0]!.models[0]).toEqual(oldModel);
      }, { before: [], after: [] });

    await assertUICase("P10PA-05 submits an authenticated, versioned model preference command", async () => {
        const fetchPort = vi.fn(async () => Response.json(projection));
        const client = new ProviderAccountClient(bootstrap, fetchPort);
        await client.setModelPreferences({ expectedVersion: 3, runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-astra"], defaultModelId: "gpt-6-astra" });
        const [url, request] = fetchPort.mock.calls[0]! as unknown as [URL, RequestInit];
        expect(url.pathname).toBe("/settings/provider-accounts/model-preferences");
        expect(JSON.parse(request.body as string)).toEqual(expect.objectContaining({ expectedVersion: 3, defaultModelId: "gpt-6-astra", idempotencyKey: expect.stringContaining("model-preferences") }));
        expect(request.headers).toHaveProperty("X-Orchestra-Session", bootstrap.sessionAuthorization);
      }, { before: [], after: [] });

    await assertUICase("P10PA-05 validates model preference truth and rejects extra provider fields", async () => {
        const runtime = { runtimeKind: "codex-cli", displayName: "Codex", category: "acp", state: "ready", reason: "readyForAgents", observedAt: "2026-09-05T00:00:00.000Z",
          models: [{ id: "", label: "Provider default", enabled: true, isDefault: true }, { id: "gpt-6-astra", label: "GPT-6 Astra", enabled: false, isDefault: false }],
          preferences: { runtimeKind: "codex-cli", enabledModelIds: [""], defaultModelId: "" } };
        const validClient = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json({ ...projection, runtimes: [runtime] })));
        expect((await validClient.load()).runtimes?.[0]?.models[1]?.enabled).toBe(false);
        for (const invalid of [
          { ...runtime, token: "forbidden" },
          { ...runtime, preferences: { ...runtime.preferences, defaultModelId: "gpt-6-astra" } },
          { ...runtime, models: runtime.models.map((model) => ({ ...model, enabled: true })) },
          { ...runtime, models: [{ ...runtime.models[0], providerOutput: "forbidden" }] },
        ]) {
          const client = new ProviderAccountClient(bootstrap, vi.fn(async () => Response.json({ ...projection, runtimes: [invalid] })));
          await expect(client.load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
        }
      }, { before: [], after: [] });

    await assertUICase("reads only authenticated loopback metadata", async () => {
        const fetchPort = vi.fn(async () => Response.json(projection));
        const client = new ProviderAccountClient(bootstrap, fetchPort);
        const result = await client.load();

        expect(result.profiles[0]?.label).toBe("Work Codex");
        expect(fetchPort).toHaveBeenCalledWith(
          new URL("http://127.0.0.1:49152/settings/provider-accounts/saved"),
          expect.objectContaining({
            method: "GET",
            credentials: "omit",
            redirect: "error",
            headers: expect.objectContaining({ "X-Orchestra-Session": "s".repeat(48) }),
          }),
        );
      }, { before: [], after: [] });

    await assertUICase("rejects secret or provider-output fields in a projection", async () => {
        const compromised = structuredClone(projection) as typeof projection & {
          profiles: Array<(typeof projection.profiles)[number] & { token?: string }>;
        };
        compromised.profiles[0]!.token = "must-not-cross";
        const client = new ProviderAccountClient(
          bootstrap,
          vi.fn(async () => Response.json(compromised)),
        );
        await expect(client.load()).rejects.toThrow("PROVIDER_ACCOUNT_RESPONSE_INVALID");
      }, { before: [], after: [] });

    await assertUICase("performs an explicit provider refresh without sending provider details", async () => {
        const fetchPort = vi.fn(async () => Response.json(projection));
        const client = new ProviderAccountClient(bootstrap, fetchPort);

        await client.refresh();

        expect(fetchPort).toHaveBeenCalledWith(
          new URL("http://127.0.0.1:49152/settings/provider-accounts/refresh"),
          expect.objectContaining({ method: "POST", body: "{}" }),
        );
      }, { before: [], after: [] });
  }
}, 120_000);
