/** Checks first start with scripted service observations: found, signed-out and missing agents, download pages, return checks and MCP server names. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ProviderAccountClientPort } from "../../client/provider-accounts.js";
import { OwnMcpServersClient, type OwnMcpServerGroup } from "../../client/own-mcp-servers.js";
import { AGENT_DOWNLOADS } from "../../core/agent-downloads.js";
import type { ProviderAccountProjection, ProviderRuntime } from "../../core/provider-account.js";
import type { RuntimeSetupStatus } from "../../shell/ports.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { EmptyProjectWorkspace } from "../EmptyProjectWorkspace.js";
import FirstStartAgents, { type FirstStartAgentsProps } from "../FirstStartAgents.js";
import nativeDownloads from "../../../src-tauri/src/agent_downloads.rs?raw";
import { openRouterSettingsFixture, providerSettingsFixture } from "./provider-settings-fixture.js";

const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "x".repeat(48),
  contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-1" };
let container: HTMLDivElement;
let root: Root;
const fixtures = {
  before: [() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); }],
  after: [async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); }],
};

/** Every agent checked and missing, except the supplied overrides. */
function observed(overrides: Record<string, Partial<ProviderRuntime>> = {}): ProviderAccountProjection {
  return { ...providerSettingsFixture(), runtimes: AGENT_DOWNLOADS.map(({ id, name }) => ({
    runtimeKind: id, displayName: name, category: id === "ollama-local" ? "local" : "acp", models: [], discoveryState: "checked",
    observedAt: "2026-09-05T00:00:00.000Z",
    ...(id === "ollama-local" ? { state: "temporarilyUnavailable", reason: "runtimeUnavailable" } : { state: "notInstalled", reason: "runtimeNotInstalled" }),
    ...overrides[id],
  } as ProviderRuntime)) };
}

const ready = { state: "ready", reason: "readyForAgents" } as const;
const signedOut = { state: "actionRequired", reason: "providerSignInRequired" } as const;

/** Render first start over a scripted client whose checks return the supplied observations in order. */
async function render(checks: readonly (ProviderAccountProjection | Error)[], props: Partial<FirstStartAgentsProps> = {},
  servers: readonly OwnMcpServerGroup[] = [], actions: Partial<ProviderAccountClientPort> = {}) {
  const pending = [...checks];
  const next = async () => {
    const value = pending.length > 1 ? pending.shift()! : pending[0]!;
    if (value instanceof Error) throw value;
    return value;
  };
  const client = { discoverRemaining: vi.fn(next), refresh: vi.fn(next), load: vi.fn(next), ...actions } as unknown as ProviderAccountClientPort;
  const onOpenSettings = vi.fn();
  await act(async () => root.render(<FirstStartAgents bootstrap={bootstrap} settingsOpen={false} onOpenSettings={onOpenSettings}
    client={client} ownServers={{ load: async () => servers }} {...props} />));
  return { client, onOpenSettings };
}

const button = (name: string) => [...container.querySelectorAll("button")]
  .find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name)!;
const list = (name: string) => [...container.querySelectorAll(`ul[aria-label="${name}"] li`)].map((item) => item.textContent);
const heading = () => container.querySelector("h2")!.textContent;

/** Exercise first-start discovery and setup within the app first-run scenario. */
export async function checkFirstStartAgents() {
  await assertUICase("no agent: offers every download page and checks again when the person returns", async () => {
    const open = vi.fn(async () => undefined);
    const { client, onOpenSettings } = await render([observed(), observed({ "claude-code-cli": ready })], { agentDownloads: { open } });
    expect(heading()).toBe("Get an agent to start");
    expect(list("Agents found")).toEqual([]);
    expect(list("Agents to get")).toHaveLength(5);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(client.refresh).not.toHaveBeenCalled(); // ordinary window switching never starts a check
    await act(async () => button("Get Claude Code").click());
    expect(open).toHaveBeenCalledExactlyOnceWith("claude-code-cli");
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(client.refresh).toHaveBeenCalledOnce();
    expect(heading()).toBe("Agents on this computer");
    expect(list("Agents found")).toEqual(["Claude CodeReady"]);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(client.refresh).toHaveBeenCalledOnce();
    await act(async () => button("Use an API key instead").click());
    expect(onOpenSettings).toHaveBeenCalledWith("agents");
  }, fixtures);

  await assertUICase("a browser that doesn't open leaves the address to copy; without the desktop shell the pages are links", async () => {
    await render([observed()], { agentDownloads: { open: async () => { throw new Error("AGENT_DOWNLOAD_BROWSER_UNAVAILABLE"); } } });
    await act(async () => button("Get Codex").click());
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("https://developers.openai.com/codex/cli/");
    await render([observed()], { agentDownloads: undefined });
    expect(container.querySelector<HTMLAnchorElement>('a[aria-label="Get Codex"]')!.href).toBe("https://developers.openai.com/codex/cli/");
  }, fixtures);

  await assertUICase("ADR-419: an installed agent that is signed out signs in here and becomes ready", async () => {
    vi.useFakeTimers();
    const begin = vi.fn(async () => observed({ "codex-cli": { ...signedOut, signIn: { state: "inProgress", operation: "signIn", actions: ["cancel"] } } }));
    await render([observed({ "codex-cli": { ...signedOut, signIn: { state: "idle", actions: ["signIn"] } }, "muse-code-cli": signedOut }),
      observed({ "codex-cli": ready })], {}, [], { beginAgentSignIn: begin });
    expect(heading()).toBe("Finish setting up an agent");
    expect(list("Agents found")[1]).toContain("Sign in with Muse Code itself, then check again.");
    expect(list("Agents to get")).toHaveLength(3);
    await act(async () => button("Sign in").click());
    expect(begin).toHaveBeenCalledExactlyOnceWith("codex-cli");
    expect(container.textContent).toContain("Finish signing in to Codex in your browser");
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(heading()).toBe("Agents on this computer");
    expect(list("Agents found")).toEqual(["CodexReady"]);
  }, fixtures);

  await assertUICase("nothing is called missing while a check runs, and results appear as they are saved", async () => {
    vi.useFakeTimers();
    const unchecked = observed({ "claude-code-cli": { discoveryState: "checking" } });
    let finish!: (value: ProviderAccountProjection) => void;
    await render([unchecked, observed({ "claude-code-cli": ready })], {}, [],
      { discoverRemaining: () => new Promise((resolve) => { finish = resolve; }) });
    expect(heading()).toBe("Looking for agents on this computer…");
    expect(list("Agents to get")).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    expect(list("Agents found")).toEqual(["Claude CodeReady"]);
    await act(async () => finish(observed({ "claude-code-cli": ready })));
    expect(button("Check again").disabled).toBe(false);
  }, fixtures);

  await assertUICase("ADR-329: agents are checked again once first launch has installed the agent tools", async () => {
    let publish!: (status: RuntimeSetupStatus) => void;
    const { client } = await render([observed({ "claude-code-cli": { state: "temporarilyUnavailable", reason: "runtimeUnavailable" } }),
      observed({ "claude-code-cli": ready })], { runtimeDependencies: { observe: vi.fn(), subscribe: (listener) => { publish = listener; return () => undefined; } } });
    await act(async () => publish({ state: "running", stage: "downloading", completedBytes: 1, totalBytes: 2 }));
    expect(list("Agents found")[0]).toContain("Ready to check once the agent tools are installed.");
    expect(client.refresh).not.toHaveBeenCalled();
    await act(async () => publish({ state: "installed" }));
    await act(async () => publish({ state: "installed" }));
    expect(client.refresh).toHaveBeenCalledOnce();
    expect(list("Agents found")).toEqual(["Claude CodeReady"]);
  }, fixtures);

  await assertUICase("Ollama needs a model of its own, and a model account counts as ready", async () => {
    const model = (id: string, hosting: "local" | "cloud") => ({ id, label: id, hosting, enabled: false, isDefault: false });
    await render([observed({ "ollama-local": { ...ready, models: [model("a", "cloud")] } })]);
    expect(list("Agents found")[0]).toContain("Needs a model");
    expect(heading()).toBe("Finish setting up an agent");
    await act(async () => root.render(null));
    // A full check that finds no models at all is not a usable Ollama; a saved empty list is confirmed first.
    const empty = observed({ "ollama-local": { ...ready, models: [] } });
    await render([empty]);
    await act(async () => button("Check again").click());
    expect(heading()).toBe("Finish setting up an agent");
    expect(list("Agents found")[0]).toContain("Needs a model");
    await render([{ ...observed({ "ollama-local": { ...ready, models: [model("a", "cloud"), model("b", "local")] } }),
      profiles: openRouterSettingsFixture().profiles }]);
    expect(list("Agents found")).toEqual(["Ollama1 model on this computerRunning", "Personal OpenRouterModel accountReady"]);
  }, fixtures);

  await assertUICase("a failed check says so, and MCP servers are listed by agent", async () => {
    const { onOpenSettings } = await render([new Error("offline"), observed()], {}, [
      { agentName: "Claude Code", servers: ["github", "sentry"], unreadable: false }, { agentName: "Codex", servers: [], unreadable: true }]);
    expect(heading()).toBe("Orchestra couldn’t check for agents");
    expect(container.querySelector("dl")!.textContent).toBe("Claude Codegithub, sentry");
    expect(container.textContent).toContain("The MCP settings for Codex couldn’t be read.");
    await act(async () => button("Add an MCP server").click());
    expect(onOpenSettings).toHaveBeenCalledWith("mcp");
    await act(async () => button("Check again").click());
    expect(heading()).toBe("Get an agent to start");
  }, fixtures);

  await assertUICase("only the first project shows it, and a project can be created without an agent", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const landing = (version: number) => <EmptyProjectWorkspace registry={{ id: "projects:local", subjectId: "human", tenantId: "local", version, projects: [] }}
      providerAccountBootstrap={{ ...bootstrap }} onSelectProject={vi.fn()} onCreateProject={vi.fn()} onImportProject={vi.fn()} onDeleteProject={vi.fn()} />;
    await act(async () => root.render(landing(1)));
    await vi.waitFor(() => act(async () => { await vi.dynamicImportSettled(); expect(container.querySelector(".first-start-agents")).not.toBeNull(); }));
    expect(button("New project").disabled).toBe(false);
    await act(async () => root.render(landing(2)));
    expect(container.querySelector(".first-start-agents")).toBeNull();
  }, fixtures);

  await assertUICase("NFR-SEC-001: the client keeps only names, and the shell opens the same official pages", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ unreadable: ["opencode"], servers: [
      { agent: "codex-cli", name: "docs", command: "private" }, { agent: "unknown", name: "other" }, { agent: "codex-cli" }] })));
    expect(await new OwnMcpServersClient(bootstrap, request as typeof fetch).load()).toEqual([
      { agentName: "Codex", servers: ["docs"], unreadable: false }, { agentName: "OpenCode", servers: [], unreadable: true }]);
    await expect(new OwnMcpServersClient(bootstrap, (async () => new Response("{}")) as typeof fetch).load()).rejects.toThrow("OWN_MCP_SERVERS_RESPONSE_INVALID");
    const native = nativeDownloads.split("#[cfg(test)]")[0]!;
    const pages = [...native.matchAll(/"([a-z-]+)" => (?:\{\s*)?Ok\(\s*"(https:[^"]+)"/gu)].map(([, id, url]) => [id, url]);
    expect(pages).toEqual(AGENT_DOWNLOADS.map(({ id, url }) => [id, url]));
  }, fixtures);
}
