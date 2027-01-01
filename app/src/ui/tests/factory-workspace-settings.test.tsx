// Verifies workspace settings for project sources, GitHub, models, and agents.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { RemoteWorkerClientPort } from "../../client/remote-workers.js";
import type { ProviderAccountProjection } from "../../core/provider-account.js";
import type { ScopeDescriptor } from "../../core/scope.js";
import type { ConnectionBootstrap, ProjectWorkspaceSelectionOutcome, ProjectWorkspaceSelectionPort } from "../../shell/ports.js";
import { FactoryWorkspaceSettings } from "../FactoryWorkspaceSettings.js";
import { SettingsProjectGitHub } from "../SettingsProjectGitHub.js";
import type { ProjectGitHubClientPort, ProjectGitHubProjection } from "../../core/project-github.js";
import { SettingsProjectGitSource } from "../SettingsProjectGitSource.js";
import type { ProjectGitUpstreamClientPort, ProjectGitWorkspaceProjection } from "../../core/project-git-upstream.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { providerSettingsFixture } from "./provider-settings-fixture.js";
import { verifySettingsLimitsContract } from "./settings-limits.cases.js";
import { verifySettingsProjectChecksContract } from "./settings-project-checks.cases.js";
import { verifySettingsAgentToolsContract } from "./agent-tools.cases.js";
import { verifyPhoneAccessContract } from "./phone-access.cases.js";
import { verifySettingsMcpOAuthContract } from "./settings-mcp-oauth.cases.js";

const scope: ScopeDescriptor = {
  organization: "Acme",
  environment: "Development",
  projectId: "project-1",
  projectName: "Orchestra",
  dataClassification: "internal",
  authorizationGeneration: "auth-1",
};

let bootstrap: ConnectionBootstrap = {
  serviceBaseUrl: "http://127.0.0.1:3010/",
  sessionAuthorization: "settings-test-session-token",
  contractVersion: "1.0.0",
  serviceVersion: "1.0.0",
  instanceId: "settings-test-instance",
};

let container: HTMLDivElement;

let root: Root;

const scenarioFixture0 = () => {
  // Each scenario represents a new connected app session.
  bootstrap = { ...bootstrap };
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

/** Updates an input through the same DOM events as user entry. */ function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("UI-157/NFR-MNT-001: factory-workspace-settings scenario", async () => {
  await verifySettingsMcpOAuthContract();
  await verifySettingsLimitsContract();
  await verifyPhoneAccessContract();
  await verifySettingsProjectChecksContract();
  await verifySettingsAgentToolsContract();
  const motionKey = "orchestra.journeyMotion.v1";
  await assertUICase("UI-157: keyboard search finds settings and bundled versions without asking the service", async () => {
    localStorage.setItem(motionKey, "unrecognized");
    const fetchPort = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchPort);
    await act(async () => root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined}
      onClose={vi.fn()} providerAccountBootstrap={bootstrap} />));
    const search = container.querySelector<HTMLInputElement>(".factory-settings__search input")!;
    const picker = container.querySelector<HTMLSelectElement>(".factory-settings__category-picker")!;
    const current = () => container.querySelector('[role="tab"][aria-selected="true"]');
    const key = (target: Element, key: string, ctrlKey = false) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
    act(() => { key(document.activeElement!, "f", true); });
    expect(document.activeElement).toBe(search);
    await act(async () => setInput(search, "mode   dark"));
    expect([...picker.options].map(option => option.value)).toEqual(["personalization"]);
    await act(async () => setInput(search, "animation courier"));
    expect([...picker.options].map(option => option.value)).toEqual(["personalization"]);
    const motion = () => container.querySelector<HTMLSelectElement>("#factory-settings-motion")!;
    const chooseMotion = (value: string) => act(() => {
      motion().value = value;
      motion().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(motion().labels?.[0]?.textContent).toBe("Project activity animation");
    expect(motion().value).toBe("auto");
    expect([...motion().options].map(option => option.textContent))
      .toEqual(["Automatic", "Neural spark", "Summit lift", "Star courier", "Projection booth", "Off"]);
    chooseMotion("summit");
    expect(localStorage.getItem(motionKey)).toBe("summit");
    chooseMotion("courier");
    expect(localStorage.getItem(motionKey)).toBe("courier");
    const denied = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage denied"); });
    try { chooseMotion("off"); } finally { denied.mockRestore(); }
    expect(localStorage.getItem(motionKey)).toBe("courier");
    await act(async () => setInput(search, "playwright MCP"));
    expect(current()?.textContent).toBe("General");
    expect(container.querySelector("details[open] dt")?.textContent).toBe("Playwright MCP");
    act(() => { key(search, "Enter"); });
    expect(document.activeElement).toBe(current());
    await act(async () => setInput(search, ""));
    expect(picker.value).toBe("general");
    expect(container.querySelector("details[open]")).toBeNull();
    act(() => {
      picker.value = "personalization";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(current()?.textContent).toBe("Personalization");
    expect(motion().value).toBe("off");
    chooseMotion("auto");
    expect(localStorage.getItem(motionKey)).toBe("auto");
    expect(fetchPort).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1, () => localStorage.removeItem(motionKey)] });
  await assertUICase("UI-157: project approval works without a Task, refreshes a stale version and never replays a choice", async () => {
    let grant = { enabled: false, version: 0 };
    const fetchPort = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method !== "POST") return Response.json({ requests: [], autoApprovals: [], projectApproval: grant });
      expect(new URL(String(url)).pathname).toBe("/projects/project-1/tool-permissions/project-approval");
      if (grant.version === 0) {
        grant = { enabled: false, version: 2 };
        return new Response(null, { status: 409 });
      }
      grant = { enabled: !grant.enabled, version: grant.version + 1 };
      return Response.json(grant);
    });
    vi.stubGlobal("fetch", fetchPort);
    const open = (project?: ScopeDescriptor) => <FactoryWorkspaceSettings onChooseImportFile={undefined}
      onClose={vi.fn()} providerAccountBootstrap={bootstrap} {...(project ? { scope: project } : {})} />;
    await act(async () => root.render(open()));
    await act(async () => setInput(container.querySelector<HTMLInputElement>('input[type="search"]')!, "approve for me"));
    expect(container.textContent).toContain("Select a project to manage tool approvals.");
    expect(fetchPort).not.toHaveBeenCalled();
    await act(async () => root.render(open(scope)));
    const toggle = () => container.querySelector<HTMLInputElement>("#project-tool-approval")!;
    const posts = () => fetchPort.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(toggle().checked).toBe(false);
    expect(toggle().labels?.[0]?.textContent).toBe("Approve for me");
    expect(container.textContent).toContain("even after you restart Orchestra");
    expect(posts()).toHaveLength(0);
    await act(async () => toggle().click());
    expect(container.textContent).toContain("Project approval changed elsewhere");
    expect(toggle().checked).toBe(false);
    expect(posts()).toHaveLength(1);
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(true);
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(false);
    expect(posts().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { enabled: true, expectedVersion: 0 }, { enabled: true, expectedVersion: 2 }, { enabled: false, expectedVersion: 3 },
    ]);
    const keys = posts().map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) expect(key).toMatch(/^[a-f0-9-]{36}$/u);
    await act(async () => root.render(open({ ...scope, projectId: "another" })));
    expect(new URL(String(fetchPort.mock.calls.at(-1)?.[0])).pathname).toBe("/projects/another/tool-permissions");
    expect(posts()).toHaveLength(3);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-334/UI-157: searching model requests discovers Limits and its authenticated budget controls", async () => {
    const budget = { version: 0, taskTokenLimit: 10_000_000, defaultTaskTokenLimit: 10_000_000,
      minimumTaskTokenLimit: 10_000, maximumTaskTokenLimit: 10_000_000_000, cacheReadWeight: 0.1,
      executionRequestLimit: 500, defaultExecutionRequestLimit: 500, minimumExecutionRequestLimit: 1,
      maximumExecutionRequestLimit: 10_000, useDefaultExecutionRequestLimit: true };
    const fetchPort = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/settings/token-budget") ? Response.json(budget)
      : Response.json({ version: 0, groups: [], limits: [], file: { name: "limits.json", status: "absent", rejected: [],
        template: '{"executionRequestLimit":500}' } }));
    vi.stubGlobal("fetch", fetchPort);
    await act(async () => { root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={vi.fn()}
      providerAccountBootstrap={bootstrap} />); });
    await act(async () => { setInput(container.querySelector<HTMLInputElement>('input[type="search"]')!, "model requests"); });
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map(tab => tab.textContent)).toEqual(["Token budget", "Limits"]);
    await act(async () => { tabs.find(tab => tab.textContent === "Limits")!.click(); });
    const panel = container.querySelector("#factory-settings-panel-limits")!;
    const budgetReads = () => fetchPort.mock.calls.filter(([url]) => String(url).endsWith("/settings/token-budget")).length;
    const beforeOpening = budgetReads();
    await act(async () => {
      panel.querySelector<HTMLElement>(".settings-limits__budget summary")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(budgetReads()).toBe(beforeOpening + 1);
    expect(panel.textContent).toContain("Model requests per execution");
    const draft = panel.querySelector<HTMLInputElement>('fieldset input[inputmode="numeric"]')!;
    expect(draft.value).toBe("500");
    act(() => panel.querySelector<HTMLInputElement>('input[id$="-requests-default"]')!.click());
    expect(draft.disabled).toBe(false);
    act(() => {
      draft.focus();
      setInput(draft, "700");
      draft.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    const filter = panel.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(document.activeElement).toBe(filter);
    act(() => setInput(filter, "hours"));
    expect(draft.isConnected).toBe(true);
    expect(draft.value).toBe("700");
    for (const [, init] of fetchPort.mock.calls) {
      expect(init!.headers).toMatchObject({ "X-Orchestra-Session": bootstrap.sessionAuthorization });
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("P10LAZYSTART-05/UI-157: opening Agents discovers deferred providers and shows completed rows before the slowest provider", async () => {
    vi.useFakeTimers();
    try {
      const base = providerSettingsFixture();
      let current: ProviderAccountProjection = { ...base, runtimes: base.runtimes!.map(runtime => ({ ...runtime,
        discoveryState: runtime.runtimeKind === "codex-cli" ? "checked" as const : "notChecked" as const,
      })) };
      let finish!: (response: Response) => void;
      const fetchPort = vi.fn<typeof fetch>(async (_url, options) => options?.method === "POST"
        ? new Promise(resolve => { finish = resolve; }) : Response.json(current));
      vi.stubGlobal("fetch", fetchPort);
      const connection = { ...bootstrap };
      const keychain = { beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
      const open = async () => {
        await act(async () => root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={vi.fn()}
          providerAccountBootstrap={connection} keychain={keychain} />));
        await act(async () => button("Agents").click());
      };
      const copilot = () => [...container.querySelectorAll(".factory-settings__provider-card-heading")]
        .find(heading => heading.textContent?.includes("GitHub Copilot"))!;
      await open();
      expect(copilot().textContent).toContain("Checking");
      expect(container.querySelector<HTMLButtonElement>('[data-provider="custom-api"] button')!.disabled).toBe(false);
      expect(fetchPort.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
      current = { ...base, runtimes: base.runtimes!.map(runtime => ({ ...runtime,
        ...(runtime.runtimeKind === "github-copilot-cli" ? { state: "ready" as const, reason: "readyForAgents" as const } : {}),
        discoveryState: runtime.runtimeKind === "ollama-local" ? "checking" as const : "checked" as const,
      })) };
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(copilot().textContent).toContain("Ready for agents");
      expect(container.textContent).toContain("Refreshing provider availability");
      const complete = { ...current, runtimes: current.runtimes!.map(runtime => ({ ...runtime, discoveryState: "checked" as const })) };
      await act(async () => finish(Response.json(complete)));
      expect(container.textContent).not.toContain("Refreshing provider availability");
      await act(async () => root.render(null));
      await open();
      expect(fetchPort.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-157: Agents reuse the session check across navigation and Settings close, until explicit Refresh", async () => {
    const sessionBootstrap = { ...bootstrap };
    let resolveLoad!: (response: Response) => void;
    const fetchPort = vi.fn<typeof fetch>(() => new Promise((resolve) => { resolveLoad = resolve; }));
    vi.stubGlobal("fetch", fetchPort);
    const keychain = { beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
    const open = async (connection = sessionBootstrap) => {
      await act(async () => root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={vi.fn()}
        providerAccountBootstrap={connection} keychain={keychain} />));
      await act(async () => button("Agents").click());
    };
    await open();
    expect(container.textContent).toContain("Loading saved providers");
    await act(async () => root.render(null));
    await open();
    expect(fetchPort).toHaveBeenCalledTimes(1);
    expect(fetchPort.mock.calls[0]![1]?.signal?.aborted).not.toBe(true);
    await act(async () => resolveLoad(Response.json(providerSettingsFixture())));
    expect(container.textContent).toContain("Ollama");
    await act(async () => button("General").click());
    await act(async () => button("Agents").click());
    await act(async () => root.render(null));
    await open();
    expect(container.textContent).not.toContain("Loading saved providers");
    expect(container.textContent).toContain("Ollama");
    expect(fetchPort).toHaveBeenCalledTimes(1);

    const refresh = () => container.querySelector<HTMLButtonElement>(".factory-settings__provider-header button")!;
    act(() => refresh().click());
    expect(refresh().disabled).toBe(true);
    expect(container.textContent).toContain("Ollama");
    expect(container.textContent).not.toContain("Loading saved providers");
    expect((fetchPort.mock.calls[1]![0] as URL).pathname).toBe("/settings/provider-accounts/refresh");
    await act(async () => root.render(null));
    await open();
    expect(container.textContent).toContain("Ollama");
    expect(container.textContent).not.toContain("Loading saved providers");
    expect(fetchPort).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLButtonElement>('[data-provider="custom-api"] button')!.disabled).toBe(false);
    const refreshed = providerSettingsFixture();
    await act(async () => resolveLoad(Response.json({ ...refreshed, runtimes: refreshed.runtimes!.map((runtime) =>
      ({ ...runtime, observedAt: "2026-09-15T06:00:00.000Z" })) })));
    expect(container.textContent).toContain("Checked 2026-09-15T06:00:00.000Z");
    fetchPort.mockRejectedValueOnce(new Error("offline"));
    await act(async () => refresh().click());
    expect(container.textContent).toContain("The last observation is still shown");
    expect(container.textContent).toContain("Ollama");
    await act(async () => root.render(null));
    await open();
    expect(fetchPort).toHaveBeenCalledTimes(3);

    // A different authenticated connection never inherits the prior observation.
    fetchPort.mockResolvedValueOnce(Response.json(providerSettingsFixture()));
    await act(async () => root.render(null));
    await open({ ...bootstrap, instanceId: "new-service-session" });
    expect(fetchPort).toHaveBeenCalledTimes(4);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("FR-GIT-006/UI-168: project GitHub settings load only when opened with an exact project", async () => {
    const connectedSource = sourceWorkspace(scope.projectId, "connected");
    const fetchPort = vi.fn<typeof fetch>(async (url) => Response.json((url as URL).pathname.endsWith("/workspace")
      ? { workspace: { ...connectedSource, upstream: { ...connectedSource.upstream, refsOmitted: 875 } } } : githubDisconnected(scope.projectId)));
    vi.stubGlobal("fetch", fetchPort);
    await act(async () => root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={vi.fn()} providerAccountBootstrap={bootstrap} />));
    expect(fetchPort).not.toHaveBeenCalled();
    await act(async () => button("Project GitHub").click());
    expect(container.textContent).toContain("Select a project to manage its GitHub connection.");
    expect(fetchPort).not.toHaveBeenCalled();
    await act(async () => root.render(<FactoryWorkspaceSettings scope={scope} onChooseImportFile={undefined} onClose={vi.fn()} providerAccountBootstrap={bootstrap} />));
    expect(fetchPort).toHaveBeenCalledTimes(3);

    expect(fetchPort.mock.calls.map(([url]) => (url as URL).pathname)).toEqual(["/projects/project-1/workspace", "/projects/project-1/github", "/projects/project-1/github/cli-account"]);
    expect(container.textContent).toContain("GitHub for Orchestra");
    expect(container.textContent).toContain("separate from GitHub Copilot");
    expect(container.textContent).toContain("GitHub CLI is unavailable");
    expect(button("Connect GitHub").disabled).toBe(true);
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.textContent).toContain("Local Git source for Orchestra");
    expect(container.textContent).toContain("Local source connected");
    expect(container.textContent).toContain("independent of GitHub sign-in");
    expect(container.textContent).toContain("This bounded view omits 875 additional local refs.");
    expect(container.textContent).toContain("Not connected");
    expect(container.textContent).not.toContain("Local source unavailable");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-001/004/006: source folder selection is explicit, cancellation is inert and connection preserves exact scope", async () => {
    const { client, select } = sourceFixture();
    let finishSelection!: (value: ProjectWorkspaceSelectionOutcome) => void;
    select.mockReturnValueOnce(new Promise((resolve) => { finishSelection = resolve; }));
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} onSelectProjectWorkspace={select} />));
    expect(container.textContent).toContain("Source connection missing");
    expect(select).not.toHaveBeenCalled();
    expect(client.connect).not.toHaveBeenCalled();
    await act(async () => { button("Choose source folder").click(); button("Choose source folder").click(); });
    expect(select).toHaveBeenCalledExactlyOnceWith("importFolder");
    expect(button("Choose source folder").disabled).toBe(true);
    await act(async () => finishSelection({ status: "cancelled" }));
    expect(client.connect).not.toHaveBeenCalled();
    expect(button("Choose source folder").disabled).toBe(false);
    expect(document.activeElement).toBe(button("Choose source folder"));
    await act(async () => button("Choose source folder").click());
    expect(client.connect).toHaveBeenCalledExactlyOnceWith(scope.projectId, {
      selectionId: "workspace-selection:source", repositoryId: `repository:${scope.projectId}`, repositoryGeneration: 1,
    }, expect.any(AbortSignal));
    expect(container.textContent).toContain("Local source connected");
    expect(container.textContent).toContain("refs/heads/main");
    expect(container.textContent).toContain("refs/remotes/origin/main");
    expect(container.textContent).toContain("does not contact the remote");
    expect(container.textContent).not.toContain("private-source-label");
    expect(container.textContent).not.toContain("workspace-selection:source");
    expect(document.activeElement).toBe(button("Refresh source status"));
    expect(container.querySelectorAll("input")).toHaveLength(0);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-001/004/NFR-SEC-001: source selection and connection replies cannot cross scope, service, picker or unmount", async () => {
    for (const stage of ["selection", "command"] as const) for (const boundary of ["project", "authorization", "client", "picker", "unmount"] as const) {
      const { client, select } = sourceFixture();
      let finish!: (value: never) => void;
      const wait = new Promise<never>((resolve) => { finish = resolve; });
      if (stage === "selection") select.mockReturnValueOnce(wait);
      else vi.mocked(client.connect).mockReturnValueOnce(wait);
      await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} onSelectProjectWorkspace={select} />));
      await act(async () => button("Choose source folder").click());
      const replacement = sourceFixture();
      const nextScope = boundary === "project" ? { ...scope, projectId: "project-other", projectName: "Other" }
        : boundary === "authorization" ? { ...scope, authorizationGeneration: "auth-other" } : scope;
      await act(async () => root.render(boundary === "unmount" ? null : <SettingsProjectGitSource scope={nextScope}
        client={boundary === "client" ? replacement.client : client} onSelectProjectWorkspace={boundary === "picker" ? replacement.select : select} />));
      await act(async () => finish((stage === "selection" ? sourceSelection() : sourceWorkspace(scope.projectId, "connected")) as never));
      if (boundary === "unmount") expect(container.textContent).toBe("");
      else {
        expect(container.textContent).toContain(`Local Git source for ${nextScope.projectName}`);
        expect(container.textContent).toContain("Source connection missing");
      }
      expect(container.textContent).not.toContain("Local source connected");
      expect(client.connect).toHaveBeenCalledTimes(stage === "selection" ? 0 : 1);
      expect(replacement.client.connect).not.toHaveBeenCalled();
      if (stage === "command") expect(vi.mocked(client.connect).mock.calls[0]![2]?.aborted).toBe(true);

      act(() => root.render(null));
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-001/004: uncertain source commands require explicit status reconciliation and never leak native failure data", async () => {
    const { client, select } = sourceFixture();
    vi.mocked(client.connect).mockRejectedValueOnce(new Error("C:\\private\\source secret-output"));
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} onSelectProjectWorkspace={select} />));
    await act(async () => button("Choose source folder").click());
    expect(container.textContent).toContain("The source connection was not confirmed");
    expect(container.textContent).not.toContain("private");
    expect(button("Choose source folder").disabled).toBe(true);
    expect(document.activeElement).toBe(button("Refresh source status"));
    expect(client.connect).toHaveBeenCalledOnce();
    vi.mocked(client.load).mockResolvedValueOnce(sourceWorkspace(scope.projectId, "connected"));
    await act(async () => button("Refresh source status").click());
    expect(container.textContent).toContain("Local source connected");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(client.connect).toHaveBeenCalledOnce();
    vi.mocked(client.load).mockRejectedValueOnce(new Error("C:\\private\\source"));
    await act(async () => button("Refresh source status").click());
    expect(container.textContent).toContain("The last observation is still shown");
    expect(container.textContent).toContain("Local source connected");
    expect(container.textContent).not.toContain("C:\\private");

    for (const invalid of ["mode", "selection", "native"] as const) {
      const next = sourceFixture();
      if (invalid === "native") next.select.mockRejectedValueOnce(new Error("NATIVE_CAPABILITY_UNAVAILABLE"));
      else next.select.mockResolvedValueOnce(invalid === "mode" ? { ...sourceSelection(), mode: "useFolder" } : { ...sourceSelection(), selectionId: "../not-a-grant" });
      await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={next.client} onSelectProjectWorkspace={next.select} />));
      await act(async () => button("Choose source folder").click());
      expect(next.client.connect).not.toHaveBeenCalled();
      expect(container.textContent).toContain("No source connection command was sent");
      expect(button("Choose source folder").disabled).toBe(invalid === "native");
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-001/004: source status separates unavailable, missing, non-Git and unbound projects without replacement actions", async () => {
    const unavailable = sourceWorkspace(scope.projectId, "unavailable");
    const notApplicable = { ...sourceWorkspace(scope.projectId), sourceKind: "files", upstream: { status: "notApplicable", refs: [], version: 0 } } as const;
    for (const [workspace, expected] of [[unavailable, "Local source unavailable"], [notApplicable, "No imported Git source"], [null, "This project has no Git workspace."]] as const) {
      const { client, select } = sourceFixture(); vi.mocked(client.load).mockResolvedValueOnce(workspace);
      await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} onSelectProjectWorkspace={select} />));
      expect(container.textContent).toContain(expected);

      expect([...container.querySelectorAll("button")].some((candidate) => candidate.textContent === "Choose source folder")).toBe(false);
      expect(select).not.toHaveBeenCalled(); expect(client.connect).not.toHaveBeenCalled();
    }
    const { client } = sourceFixture();
    vi.mocked(client.load).mockResolvedValueOnce({ ...sourceWorkspace(scope.projectId), headUnavailableReason: "PROJECT_GIT_UPSTREAM_NOT_CONNECTED" });
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} />));
    expect(container.textContent).toContain("Current project commit unavailable");
    expect(container.textContent).not.toContain("Last observed project commit:");
    expect(container.textContent).toContain("project branch is the project head shown in Code");
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={sourceFixture().client} />));
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} />));
    expect(button("Choose source folder").disabled).toBe(true);
    expect(container.textContent).toContain("Native folder selection is unavailable");
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} />));
    expect(container.textContent).toContain("Connect to the local service to inspect");
    expect(button("Refresh source status").disabled).toBe(true);
    const invalid = sourceFixture();
    vi.mocked(invalid.client.load).mockResolvedValueOnce({ ...sourceWorkspace(scope.projectId), sourcePath: "C:\\private\\source" } as ProjectGitWorkspaceProjection);
    await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={invalid.client} onSelectProjectWorkspace={invalid.select} />));
    expect(container.textContent).toContain("Local source status could not be loaded");
    expect(container.textContent).not.toContain("C:\\private");
    expect(invalid.select).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-001/004: source observations reject stale journal versions and changed repository identities", async () => {
    for (const changed of ["version", "repository", "baseline"] as const) {
      const { client, select } = sourceFixture();
      const current = { ...sourceWorkspace(scope.projectId, "connected"), upstream: { ...sourceWorkspace(scope.projectId, "connected").upstream, version: 2 } };
      vi.mocked(client.load).mockResolvedValueOnce(current);
      await act(async () => root.render(<SettingsProjectGitSource scope={scope} client={client} onSelectProjectWorkspace={select} />));
      const next = { ...current, ...(changed === "repository" ? { repositoryId: "repository:other" } : {}),
        ...(changed === "baseline" ? { initialCommit: "d".repeat(40) } : {}),
        upstream: { ...current.upstream, ...(changed === "version" ? { version: 1 } : {}), refs: [{ sourceRef: "refs/heads/not-admitted", commitSha: "e".repeat(40) }] } };
      vi.mocked(client.load).mockResolvedValueOnce(next);
      await act(async () => button("Refresh source status").click());
      expect(container.textContent).toContain("The last observation is still shown");
      expect(container.textContent).toContain("refs/heads/main");
      expect(container.textContent).not.toContain("refs/heads/not-admitted");
      expect(client.connect).not.toHaveBeenCalled();
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-006: an unavailable optional adapter does not prevent switching to the saved CLI account", async () => {
    const { client } = githubFixture();
    let finishLoad!: (value: ProjectGitHubProjection) => void;
    vi.mocked(client.load).mockReturnValueOnce(new Promise((resolve) => { finishLoad = resolve; }));
    vi.mocked(client.connect).mockImplementation(async (projectId, input) => ({
      ...githubDisconnected(projectId, input.expectedVersion + 1), status: "connected", repository: input.repository,
      authentication: "githubCli", accountId: "123", accountLogin: "existing-user", operations: ["repositoryRead"],
    }));
    await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={client} />));
    expect(client.cliAccount).not.toHaveBeenCalled();
    await act(async () => finishLoad({ ...githubConnected(scope.projectId), status: "unavailable", operations: [] }));
    expect(client.cliAccount).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("GitHub unavailable");
    expect(button("Reconnect GitHub").disabled).toBe(false);
    await act(async () => button("Reconnect GitHub").click());
    expect(client.connect).toHaveBeenCalledExactlyOnceWith(scope.projectId, expect.objectContaining({
      expectedVersion: 1, authentication: "githubCli", accountId: "123", accountLogin: "existing-user",
    }), expect.any(AbortSignal));
    expect(container.textContent).toContain("Connected using GitHub CLI as existing-user");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-006: existing CLI account is explicit, credential-free and fenced across refresh and project changes", async () => {
    const { client, keychain } = githubFixture();
    vi.mocked(client.connect).mockImplementation(async (projectId, input) => ({
      ...githubDisconnected(projectId, input.expectedVersion + 1), status: "connected", repository: input.repository,
      authentication: "githubCli", accountId: "123", accountLogin: "existing-user", operations: ["repositoryRead"],
    }));
    await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={client} />));
    expect(container.querySelector("select")?.value).toBe("githubCli");
    expect(container.textContent).toContain("Available GitHub CLI account: existing-user");
    expect(container.textContent).toContain("No new token or MCP setup is required");
    expect(client.connect).not.toHaveBeenCalled();

    act(() => setGitHubRepository("Owner", "Repository", false));
    await act(async () => { button("Connect GitHub").click(); button("Connect GitHub").click(); });
    expect(client.connect).toHaveBeenCalledExactlyOnceWith(scope.projectId, {
      expectedVersion: 0, idempotencyKey: expect.stringMatching(/^project-github:connect:/u),
      repository: { owner: "owner", name: "repository" }, authentication: "githubCli", accountId: "123", accountLogin: "existing-user",
    }, expect.any(AbortSignal));
    expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Connected using GitHub CLI as existing-user");

    act(() => button("Disconnect GitHub").click());
    expect(container.textContent).toContain("The GitHub CLI login is not removed");
    await act(async () => button("Confirm disconnect").click());
    expect(client.disconnect).toHaveBeenCalledOnce();
    vi.mocked(client.load).mockImplementation(async (projectId) => githubDisconnected(projectId, 2));

    for (const status of ["loginRequired", "unavailable"] as const) {
      vi.mocked(client.cliAccount).mockResolvedValueOnce({ status });
      await act(async () => button("Refresh GitHub status").click());

      act(() => setGitHubRepository("owner", "repository", false));
      expect(button("Connect GitHub").disabled).toBe(true);
      expect(container.textContent).toContain(status === "loginRequired" ? "Run gh auth login in your terminal" : "Install or enable gh");
      expect(client.connect).toHaveBeenCalledOnce();
    }
    vi.mocked(client.cliAccount).mockResolvedValueOnce({ status: "available", accountId: "456", accountLogin: "other-user" });
    await act(async () => button("Refresh GitHub status").click());
    expect(container.textContent).toContain("Available GitHub CLI account: other-user");
    expect(client.connect).toHaveBeenCalledOnce();

    act(() => setGitHubRepository("owner", "repository", false));
    vi.mocked(client.connect).mockRejectedValueOnce(new Error("account changed"));
    await act(async () => button("Connect GitHub").click());
    expect(client.connect).toHaveBeenLastCalledWith(scope.projectId, expect.objectContaining({ accountId: "456", accountLogin: "other-user" }), expect.any(AbortSignal));
    expect(button("Connect GitHub").disabled).toBe(true);
    expect(container.textContent).toContain("Refresh status before another action");

    for (const boundary of ["project", "authorization", "client", "unmount"] as const) {
      const waiting = githubFixture();
      let finish!: (value: { status: "available"; accountId: string; accountLogin: string }) => void;
      vi.mocked(waiting.client.cliAccount).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={waiting.client} />));
      const replacement = githubFixture();
      const nextScope = boundary === "project" ? { ...scope, projectId: "project-other", projectName: "Other" }
        : boundary === "authorization" ? { ...scope, authorizationGeneration: "auth-new" } : scope;
      await act(async () => root.render(boundary === "unmount" ? null : <SettingsProjectGitHub scope={nextScope} client={boundary === "client" ? replacement.client : waiting.client} />));
      await act(async () => finish({ status: "available", accountId: "789", accountLogin: "late-account" }));
      expect(container.textContent).not.toContain("late-account");
      expect(waiting.client.connect).not.toHaveBeenCalled();

      act(() => root.render(null));
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-006/UI-168: explicit protected entry connects once and disconnect requires exact project confirmation", async () => {
    const { client, keychain } = githubFixture();
    await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={client} keychain={keychain} />));
    expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not connected");

    act(() => { setGitHubRepository("Owner", "Repository"); });
    await act(async () => { button("Connect GitHub").click(); button("Connect GitHub").click(); });
    expect(keychain.beginSecureEntry).toHaveBeenCalledExactlyOnceWith({ provider: "GitHub", connectionLabel: "owner/repository", confirmationId: expect.any(String) });
    expect(client.connect).toHaveBeenCalledExactlyOnceWith(scope.projectId, {
      expectedVersion: 0, idempotencyKey: expect.stringMatching(/^project-github:connect:/u), repository: { owner: "owner", name: "repository" },
      credentialRef: GITHUB_CREDENTIAL, vaultVersion: 1,
    }, expect.any(AbortSignal));
    expect(container.textContent).toContain("Connected");
    expect(container.textContent).toContain("Read repository");
    expect(container.textContent).not.toContain(GITHUB_CREDENTIAL);

    act(() => button("Disconnect GitHub").click());
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Disconnect owner/repository from Orchestra?");
    await act(async () => button("Confirm disconnect").click());
    expect(client.disconnect).toHaveBeenCalledExactlyOnceWith(scope.projectId, { expectedVersion: 1, idempotencyKey: expect.stringMatching(/^project-github:disconnect:/u) }, expect.any(AbortSignal));
    expect(container.textContent).toContain("Not connected");
    expect(keychain.delete).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-006/UI-168: protected-entry and command completions cannot cross a changed project or service", async () => {
    for (const stage of ["entry", "command"] as const) for (const boundary of ["project", "authorization", "unmount"] as const) {
      const { client, keychain } = githubFixture();
      let resolvePending!: (value: never) => void;
      const wait = new Promise<never>((resolve) => { resolvePending = resolve; });
      if (stage === "entry") keychain.beginSecureEntry.mockReturnValueOnce(wait);
      else vi.mocked(client.connect).mockReturnValueOnce(wait);
      await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={client} keychain={keychain} />));

      act(() => setGitHubRepository("owner", "repository"));
      await act(async () => button("Connect GitHub").click());
      const nextScope = boundary === "project"
        ? { ...scope, projectId: "project-other", projectName: "Other project", authorizationGeneration: "auth-other" }
        : { ...scope, authorizationGeneration: "auth-other" };
      await act(async () => root.render(boundary === "unmount" ? null : <SettingsProjectGitHub scope={nextScope} client={client} keychain={keychain} />));
      await act(async () => resolvePending((stage === "entry" ? { credentialRef: GITHUB_CREDENTIAL, vaultVersion: 1 } : githubConnected(scope.projectId)) as never));
      if (boundary === "unmount") expect(container.textContent).toBe("");
      else {
        expect(container.textContent).toContain(`GitHub for ${nextScope.projectName}`);
        expect(container.textContent).toContain("Not connected");
      }
      expect(container.textContent).not.toContain("owner/repository");
      expect(client.connect).toHaveBeenCalledTimes(stage === "entry" ? 0 : 1);

      act(() => root.render(null));
    }
    const { client, keychain } = githubFixture();
    let finishEntry!: (value: { credentialRef: string; vaultVersion: number }) => void;
    keychain.beginSecureEntry.mockReturnValueOnce(new Promise((resolve) => { finishEntry = resolve; }));
    await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={client} keychain={keychain} />));

    act(() => setGitHubRepository("owner", "repository"));
    await act(async () => button("Connect GitHub").click());
    const replacement = githubFixture();
    await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={replacement.client} keychain={replacement.keychain} />));
    await act(async () => finishEntry({ credentialRef: GITHUB_CREDENTIAL, vaultVersion: 1 }));
    expect(client.connect).not.toHaveBeenCalled();
    expect(replacement.client.connect).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Not connected");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("FR-GIT-006/UI-168: cancellation never sends and an unconfirmed command requires status reconciliation", async () => {
    const { client, keychain } = githubFixture();
    keychain.beginSecureEntry.mockRejectedValueOnce(new Error("SECURE_ENTRY_CANCELLED"));
    await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={client} keychain={keychain} />));

    act(() => setGitHubRepository("owner", "repository"));
    await act(async () => button("Connect GitHub").click());
    expect(client.connect).not.toHaveBeenCalled();
    expect(container.textContent).toContain("No GitHub connection command was sent.");
    expect(button("Connect GitHub").disabled).toBe(false);
    vi.mocked(client.connect).mockRejectedValueOnce(new Error("transport outcome unknown"));
    await act(async () => button("Connect GitHub").click());
    expect(container.textContent).toContain("Refresh status before another action");
    expect(button("Connect GitHub").disabled).toBe(true);
    expect(client.connect).toHaveBeenCalledOnce();
    vi.mocked(client.load).mockResolvedValueOnce(githubConnected(scope.projectId));
    await act(async () => button("Refresh GitHub status").click());
    expect(container.textContent).toContain("Connected");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(client.connect).toHaveBeenCalledOnce();
    expect(keychain.delete).not.toHaveBeenCalled();

    for (const outcome of ["unavailable", "invalid-metadata"] as const) {
      const replacement = githubFixture();
      if (outcome === "unavailable") replacement.keychain.beginSecureEntry.mockRejectedValueOnce(new Error("NATIVE_CAPABILITY_UNAVAILABLE"));
      else replacement.keychain.beginSecureEntry.mockResolvedValueOnce({ credentialRef: "not-a-credential-reference", vaultVersion: 1 });
      await act(async () => root.render(<SettingsProjectGitHub scope={scope} client={replacement.client} keychain={replacement.keychain} />));

      act(() => setGitHubRepository("owner", "repository"));
      await act(async () => button("Connect GitHub").click());
      expect(replacement.client.connect).not.toHaveBeenCalled();
      expect(container.textContent).toContain("No GitHub connection command was sent.");
      expect(button("Connect GitHub").disabled).toBe(outcome === "unavailable");
      if (outcome === "unavailable") expect(container.textContent).toContain("Protected credential entry is unavailable in this host.");
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  // "NFR-UX-001 Settings navigation"
  {
    await assertUICase("presents app settings as a searchable, keyboard-complete workspace", async () => {
        const fetchPort = vi.fn(() => new Promise<Response>(() => {}));
        vi.stubGlobal("fetch", fetchPort);
        const onClose = vi.fn();
        const remoteWorkers: RemoteWorkerClientPort = {
          list: vi.fn().mockResolvedValue([]),
          sharingProfiles: vi.fn().mockResolvedValue([]),
          scanNearby: vi.fn().mockResolvedValue({
            localDiscoveryId: "11111111aaaa",
            nearby: [],
          }),
          pairingCode: vi.fn(),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn(),
        };

        await act(async () => {
          root.render(
            <FactoryWorkspaceSettings
              scope={scope}
              onChooseImportFile={undefined}
              onClose={onClose}
              remoteWorkers={remoteWorkers}
              providerAccountBootstrap={bootstrap}
              keychain={{
                beginSecureEntry: vi.fn(),
                rotateSecureEntry: vi.fn(),
                delete: vi.fn(),
                metadata: vi.fn(),
              }}
            />,
          );
          await Promise.resolve();
        });

        const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        expect(container.querySelector(".factory-settings__sidebar")).not.toBeNull();
        expect(container.querySelector(".factory-settings__content")).not.toBeNull();
        const dialog = container.querySelector<HTMLDialogElement>("dialog.factory-settings-sheet")!;
        expect(dialog.open).toBe(true);
        // WCAG 2.5.3: Back to app takes its name from its words; its Esc hint is a shortcut, not part of the name.
        expect(document.activeElement?.classList.contains("factory-settings__back")).toBe(true);
        expect([document.activeElement?.getAttribute("aria-label"), document.activeElement?.getAttribute("aria-keyshortcuts")]).toEqual([null, "Escape"]);
        expect(container.querySelector("#factory-settings-appearance-title")?.tagName).toBe("H3");
        const navigation = container.querySelector('[role="tablist"]')!;

        // NFR-UX-001: a tab list holds only tabs. Each group's heading shows, kept out of the accessibility tree, and each of
        // its tabs carries it as its description.
        expect(navigation.querySelector('[role="group"]')).toBeNull();
        expect([...navigation.querySelectorAll(".factory-settings__tab-group")].map((group) => [group.textContent, group.getAttribute("aria-hidden")]))
          .toEqual([["Personal", "true"], ["Agents & tools", "true"], ["Project", "true"], ["Application", "true"]]);
        for (const tab of tabs) expect(document.getElementById(tab.getAttribute("aria-describedby")!)?.classList.contains("factory-settings__tab-group")).toBe(true);
        expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("vertical");
        // P10SETTINGSDESIGN-01: device choices, agents and their limits, the current project, then the application.
        expect(tabs.map(({ textContent }) => textContent)).toEqual([
          "Personalization",
          "Agents",
          "MCP",
          "Token budget",
          "Limits",
          "Remote machines",
          "Own tools",
          "Tool approvals",
          "Checks",
          "Project GitHub",
          "Phone access",
          "General",
          "Data & support",
        ]);
        expect(tabs.map(({ tabIndex }) => tabIndex)).toEqual([0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]);

        const personalizationPanel = container.querySelector<HTMLElement>(
          "#factory-settings-panel-personalization",
        )!;
        expect(personalizationPanel).not.toBeNull();
        // P10SETTINGSDESIGN-01: the system preview pairs the two palettes it can select.
        expect([...personalizationPanel.querySelectorAll(".factory-settings__theme-card")].map((card) =>
          [...card.querySelectorAll("[data-preview-theme]")].map((preview) => preview.getAttribute("data-preview-theme"))))
          .toEqual([["graphite"], ["paper"], ["dark"], ["graphite", "dark"]]);
        expect(personalizationPanel.querySelector<HTMLInputElement>('input[name="orchestra-appearance"]:checked')?.value).toBe("graphite");
        expect(container.querySelector("#factory-settings-panel-remote-machines")).toBeNull();
        expect(fetchPort).not.toHaveBeenCalled();

        const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
        const contentPane = container.querySelector<HTMLElement>(".factory-settings__content")!;
        contentPane.scrollTop = 180;
        await act(async () => {
          setInput(search, "remote");
          await Promise.resolve();
        });
        expect([...container.querySelectorAll('[role="tab"]')].map(({ textContent }) => textContent)).toEqual([
          "Remote machines",
        ]);
        expect(container.querySelector("#factory-settings-panel-personalization")).toBeNull();
        expect(container.querySelector("#factory-settings-panel-remote-machines")).not.toBeNull();
        expect(contentPane.scrollTop).toBe(0);

        await act(async () => {
          setInput(search, "no matching setting");
          await Promise.resolve();
        });
        expect(container.textContent).toContain("No categories found");

        await act(async () => {
          setInput(search, "");
          await Promise.resolve();
        });
        const restoredTabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        expect(restoredTabs).toHaveLength(13);
        expect(container.querySelector("#factory-settings-panel-personalization")).toBeNull();
        expect(container.querySelector("#factory-settings-panel-agents")).toBeNull();
        expect(container.querySelector("#factory-settings-panel-remote-machines")).not.toBeNull();
        expect(container.querySelector("#factory-settings-panel-data-support")).toBeNull();

        restoredTabs[0]!.focus();
        await act(async () => {
          restoredTabs[0]!.dispatchEvent(new KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
          }));
          await Promise.resolve();
        });
        expect(document.activeElement).toBe(restoredTabs[1]);
        expect(restoredTabs[1]!.getAttribute("aria-selected")).toBe("true");
        const agentsPanel = container.querySelector<HTMLElement>(
          "#factory-settings-panel-agents",
        );
        expect(agentsPanel).not.toBeNull();
        expect(agentsPanel?.textContent).not.toContain("Local Model Lab");
        expect(agentsPanel?.textContent).not.toContain("Runtime Capability Packs");
        expect(agentsPanel?.textContent).not.toContain("Install exact generation");
        expect(agentsPanel?.querySelector('input[type="file"]')).toBeNull();
        expect(container.querySelector("#factory-settings-panel-remote-machines")).toBeNull();
        expect(fetchPort).toHaveBeenCalledTimes(1);

        act(() => restoredTabs[5]!.click());
        const remotePanel = container.querySelector<HTMLElement>(
          "#factory-settings-panel-remote-machines",
        );
        expect(remotePanel).not.toBeNull();
        expect(remotePanel?.textContent).toContain("Connected computers");

        act(() => {
          restoredTabs[5]!.dispatchEvent(new KeyboardEvent("keydown", {
            key: "End",
            bubbles: true,
          }));
        });
        expect(document.activeElement).toBe(restoredTabs.at(-1));
        const dataPanel = container.querySelector<HTMLElement>(
          "#factory-settings-panel-data-support",
        );
        expect(dataPanel).not.toBeNull();
        expect(dataPanel?.textContent).toContain("Backups");

        act(() => {
          restoredTabs.at(-1)!.dispatchEvent(new KeyboardEvent("keydown", {
            key: "ArrowRight",
            bubbles: true,
          }));
        });
        expect(document.activeElement).toBe(restoredTabs[0]);
        expect(container.querySelector("#factory-settings-panel-personalization")).not.toBeNull();
        expect(container.querySelector("#factory-settings-panel-data-support")).toBeNull();

        act(() => {
          dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("remains reachable without a selected project", () => {

        act(() => {
          root.render(
            <FactoryWorkspaceSettings
              onChooseImportFile={undefined}
              onClose={vi.fn()}
            />,
          );
        });

        const dataTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find(({ textContent }) => textContent === "Data & support")!;

        act(() => dataTab.click());
        expect(container.textContent).toContain(
          "Select a project to manage its backups, definition, or deletion.",
        );
        expect(container.textContent).toContain("Support bundles");
        expect(container.textContent).toContain("Export requires a connected service and desktop save support.");
        expect(container.querySelector(".factory-settings__support form")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UISETTINGS-01/NFR-UX-001/002: category search claims Escape before modal dismissal and restores focus", async () => {
      const opener = document.createElement("button");
      opener.textContent = "Open settings";
      document.body.prepend(opener);
      opener.focus();
      const onClose = vi.fn();
      try {

        act(() => root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={onClose} />));
        const dialog = container.querySelector<HTMLDialogElement>("dialog")!;
        const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
        const back = container.querySelector<HTMLButtonElement>(".factory-settings__back")!;
        const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
        // JSDOM has no layout; only these visibly rendered controls receive fixture rects.
        for (const element of [back, search, ...radios]) {
          const rect = new DOMRect(0, 0, 30, 30);
          vi.spyOn(element, "getClientRects").mockReturnValue({
            0: rect, length: 1, item: () => rect, [Symbol.iterator]: () => [rect][Symbol.iterator](),
          });
        }
        const selectedTheme = radios.find((radio) => radio.checked)!;
        const forwardTab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });

        act(() => { selectedTheme.focus(); selectedTheme.dispatchEvent(forwardTab); });
        expect(forwardTab.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(back);
        const backwardTab = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });

        act(() => back.dispatchEvent(backwardTab));
        expect(backwardTab.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(selectedTheme);

        expect(radios.filter((radio) => radio.checked)).toEqual([selectedTheme]);
        expect(onClose).not.toHaveBeenCalled();
        expect(search.closest("label")?.textContent).toContain("Search categories");
        await act(async () => { search.focus(); setInput(search, "no category matches"); });
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });

        act(() => search.dispatchEvent(escape));
        expect(escape.defaultPrevented).toBe(true);
        expect(search.value).toBe("");
        expect(document.activeElement).toBe(search);
        expect(dialog.open).toBe(true);
        expect(onClose).not.toHaveBeenCalled();

        await act(async () => { setInput(search, "no category matches"); });
        const clear = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Clear search")!;

        act(() => { clear.focus(); clear.click(); });
        expect(search.value).toBe("");
        expect(document.activeElement).toBe(search);
        expect(onClose).not.toHaveBeenCalled();

        const emptyEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });

        act(() => search.dispatchEvent(emptyEscape));
        expect(emptyEscape.defaultPrevented).toBe(false);

        act(() => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
        expect(onClose).toHaveBeenCalledExactlyOnceWith();

        act(() => root.render(null));
        expect(document.activeElement).toBe(opener);
      } finally { opener.remove(); }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);

/** Builds the source-workspace selection used by project setup. */ function sourceWorkspace(projectId: string, status: "missing" | "connected" | "unavailable" = "missing"): ProjectGitWorkspaceProjection {
  return { projectId, repositoryId: `repository:${projectId}`, repositoryGeneration: 1, version: 1, mode: "managed", sourceKind: "git",
    integrationRef: `refs/heads/orchestra/${"a".repeat(64)}`, initialCommit: "a".repeat(40), headCommit: "a".repeat(40),
    upstream: { status, version: 0, refs: status === "connected" ? [
      { sourceRef: "refs/heads/main", commitSha: "b".repeat(40) },
      { sourceRef: "refs/remotes/origin/main", commitSha: "c".repeat(40) },
    ] : [] } };
}

/** Builds the selected source-folder state used by project setup. */ function sourceSelection(): Extract<ProjectWorkspaceSelectionOutcome, { status: "selected" }> {
  return { status: "selected", selectionId: "workspace-selection:source", label: "private-source-label", mode: "importFolder" };
}

/** Builds a project-source fixture for local folder switching. */ function sourceFixture() {
  const client: ProjectGitUpstreamClientPort = {
    load: vi.fn(async (projectId) => sourceWorkspace(projectId)),
    connect: vi.fn(async (projectId, input) => ({ ...sourceWorkspace(projectId, "connected"), repositoryId: input.repositoryId, repositoryGeneration: input.repositoryGeneration })),
  };
  const select = vi.fn<ProjectWorkspaceSelectionPort["select"]>(async () => sourceSelection());
  return { client, select };
}

const GITHUB_CREDENTIAL = "12345678-1234-4234-8234-123456789abc";

/** Builds a disconnected GitHub projection. */ function githubDisconnected(projectId: string, version = 0): ProjectGitHubProjection {
  return { projectId, version, status: "disconnected", operations: [] };
}

/** Builds a connected GitHub projection. */ function githubConnected(projectId: string): ProjectGitHubProjection {
  return { projectId, version: 1, status: "connected", repository: { owner: "owner", name: "repository" }, credentialRef: GITHUB_CREDENTIAL, vaultVersion: 1, operations: ["repositoryRead"] };
}

/** Builds the GitHub client responses used by settings tests. */ function githubFixture() {
  const client: ProjectGitHubClientPort = {
    load: vi.fn(async (projectId) => githubDisconnected(projectId)),
    cliAccount: vi.fn(async () => ({ status: "available" as const, accountId: "123", accountLogin: "existing-user" })),
    connect: vi.fn(async (projectId, input) => ({ ...githubConnected(projectId), version: input.expectedVersion + 1, repository: input.repository })),
    disconnect: vi.fn(async (projectId, input) => githubDisconnected(projectId, input.expectedVersion + 1)),
  };
  const keychain = { beginSecureEntry: vi.fn(async () => ({ credentialRef: GITHUB_CREDENTIAL, vaultVersion: 1 })), rotateSecureEntry: vi.fn(), delete: vi.fn(), metadata: vi.fn() };
  return { client, keychain };
}

/** Finds a rendered button by its accessible label. */ function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === text);
  expect(found, text).toBeDefined();
  return found!;
}

/** Updates the repository field through user-facing events. */ function setGitHubRepository(owner: string, name: string, legacy = true): void {
  // Existing protected-entry cases explicitly exercise the legacy opt-in path.
  const authentication = container.querySelector<HTMLSelectElement>("select");
  if (authentication !== null && legacy) { authentication.value = "token"; authentication.dispatchEvent(new Event("change", { bubbles: true })); }
  const inputs = [...container.querySelectorAll<HTMLInputElement>("input")];

  setInput(inputs.find((input) => input.closest("label")?.textContent === "GitHub owner")!, owner);

  setInput(inputs.find((input) => input.closest("label")?.textContent === "Repository name")!, name);
}
