/** ADR-346/P10TOOLCALLS-01: a Task's calls to the agents' own tools and the project's Own tools panel render what the service authored. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { TaskAgentToolCallsView } from "@orchestra/schemas/wire/agent-tools";
import type { ScopeDescriptor } from "../../core/scope.js";
import type { TaskUsageClientPort } from "../../core/task-usage-port.js";
import { FactoryWorkspaceSettings } from "../FactoryWorkspaceSettings.js";
import { SettingsAgentTools } from "../SettingsAgentTools.js";
import { TaskAgentToolCallsPanel } from "../TaskAgentToolCallsPanel.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { FakeProjectAgentTools } from "../../../../testkit/ui/fake-project-agent-tools.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const scope: ScopeDescriptor = { organization: "Acme", environment: "Development", projectId: "project-1", projectName: "Orchestra",
  dataClassification: "internal", authorizationGeneration: "auth-1" };

/** Creates an isolated mount. */
const mount = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Waits for React unmount cleanup before removing the fixture. */
const unmount = async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
};

/** Let pending loads and saves settle. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

/** The button whose text matches. */
const button = (name: string) => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

/** Click a button by its text. */
const click = async (name: string) => {
  expect(button(name), name).toBeDefined();
  await act(async () => { button(name)!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
};

/** Type into a controlled input the way a person does. */
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  });
};

/** A usage client whose only tool-call answer is scripted. */
const usageClient = (loadAgentToolCalls: TaskUsageClientPort["loadAgentToolCalls"]): TaskUsageClientPort => ({
  loadTask: vi.fn(), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn(),
  ...(loadAgentToolCalls === undefined ? {} : { loadAgentToolCalls }),
});

/** Exercise the Task panel inside the usage-dashboard-view scenario. */
export async function verifyTaskAgentToolCallsPanel(): Promise<void> {
  await assertUICase("P10TOOLCALLS-01/ADR-346/UI-159: a Task lists its calls to the agent's own servers with counts, outcomes and blocks", async () => {
    const view: TaskAgentToolCallsView = { workItemId: "task-1", truncated: true, calls: [
      { server: "claude_ai_Gmail", tool: "search_threads", calls: 1, failed: 0, lastAt: "2026-10-03T12:05:00.000Z", lastOutcome: "running", blocked: false },
      { server: "github", tool: "create_issue", calls: 3, failed: 1, lastAt: "2026-10-03T12:03:00.000Z", lastOutcome: "failed",
        lastReasonCode: "TOOL_NOT_FOUND", blocked: true },
    ] };
    const load = vi.fn(async () => view);
    await act(async () => { root.render(<TaskAgentToolCallsPanel projectId="project-1" taskId="task-1" client={usageClient(load)} />); });
    await settle();
    expect(load).toHaveBeenCalledWith("project-1", "task-1", expect.any(AbortSignal));
    expect(container.querySelector("h3")?.textContent).toBe("The agent's own tools");
    const rows = [...container.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    expect(rows).toEqual([
      ["claude_ai_Gmail", "search_threads", "1", "running"],
      ["githubBlocked", "create_issue", "3 (1 failed)", "failed (TOOL_NOT_FOUND)"],
    ]);
    expect(container.querySelector('tr[data-outcome="failed"] time')?.getAttribute("dateTime")).toBe("2026-10-03T12:03:00.000Z");
    expect(container.textContent).toContain("Showing the most recent calls; this Task made more.");
    expect(container.textContent).toContain("Blocked servers are switched off for agents that start after the block.");
    await click("Refresh");
    expect(load).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(container.textContent).includes("arguments")).toBe(false);
  }, { before: [mount], after: [unmount] });

  await assertUICase("P10TOOLCALLS-01/ADR-346: no own-tool calls and a failed load are explicit", async () => {
    await act(async () => { root.render(<TaskAgentToolCallsPanel projectId="project-1" taskId="task-1"
      client={usageClient(async () => ({ workItemId: "task-1", truncated: false, calls: [] }))} />); });
    await settle();
    expect(container.textContent).toContain("No calls to the agent's own tools.");
    expect(container.querySelector("table")).toBeNull();
    await act(async () => { root.render(<TaskAgentToolCallsPanel projectId="project-1" taskId="task-2"
      client={usageClient(async () => { throw new Error("TASK_USAGE_REFUSED"); })} />); });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Tool calls could not be loaded.");
  }, { before: [mount], after: [unmount] });
}

/** Exercise the Own tools panel inside the factory-workspace-settings scenario. */
export async function verifySettingsAgentToolsContract(): Promise<void> {
  const seen = () => new FakeProjectAgentTools({ version: 1, blocked: [], limits: { blocked: 64, name: 128 }, servers: [
    { name: "github", firstSeenAt: "2026-10-01T09:00:00.000Z", blocked: false },
    { name: "claude_ai_Gmail", firstSeenAt: "2026-10-02T09:00:00.000Z", blocked: false },
  ] });

  await assertUICase("P10TOOLCALLS-01/ADR-346/UI-157: Own tools lists the servers the project's agents used and saves blocks under the record version", async () => {
    const client = seen();
    await act(async () => { root.render(<SettingsAgentTools scope={scope} client={client} />); });
    await settle();
    expect(client.loads).toEqual(["project-1"]);
    expect(container.querySelector("legend")?.textContent).toBe("Own tools in Orchestra");
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>('.settings-agent-tools__list input[type="checkbox"]')];
    expect(boxes().map((box) => [box.closest("label")?.textContent, box.checked])).toEqual([["github", true], ["claude_ai_Gmail", true]]);
    expect(button("Save")!.disabled, "nothing changed").toBe(true);
    await act(async () => { boxes()[0]!.click(); });
    expect(container.querySelector(".settings-agent-tools__list li small")?.textContent).toMatch(/^Blocked · first used /u);
    const name = container.querySelector<HTMLInputElement>("#agent-tools-name")!;
    await type(name, "orchestra");
    expect(container.textContent).toContain("Orchestra's own server cannot be blocked.");
    expect(button("Block")!.disabled).toBe(true);
    await type(name, "bad name");
    expect(container.textContent).toContain("Server names use letters, digits, - and _ only, up to 128 characters.");
    await type(name, "notion");
    await click("Block");
    expect(name.value).toBe("");
    expect(boxes().map((box) => [box.closest("label")?.textContent, box.checked])).toEqual([["github", false], ["claude_ai_Gmail", true], ["notion", false]]);
    expect(container.textContent).toContain("not used yet");
    await click("Save");
    expect(client.saves).toEqual([{ projectId: "project-1", expectedVersion: 1, blocked: ["github", "notion"] }]);
    expect(container.textContent).toContain("Saved. Agents that start from now on go without the blocked servers.");
    expect(button("Save")!.disabled, "the saved list is the form").toBe(true);
    await act(async () => { boxes()[0]!.click(); });
    await act(async () => { boxes()[2]!.click(); });
    await click("Save");
    expect(client.saves.at(-1)).toEqual({ projectId: "project-1", expectedVersion: 2, blocked: [] });
    expect(container.textContent).toContain("Saved. Agents use every server their own settings name.");
  }, { before: [mount], after: [unmount] });

  await assertUICase("P10TOOLCALLS-01/ADR-346: a refusal keeps the choices and a stale version reloads the newer list", async () => {
    const client = seen();
    await act(async () => { root.render(<SettingsAgentTools scope={scope} client={client} />); });
    await settle();
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>('.settings-agent-tools__list input[type="checkbox"]')];
    await act(async () => { boxes()[1]!.click(); });
    client.refuseNext = "AGENT_TOOLS_TOO_MANY";
    await click("Save");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("A project can block at most 64 servers.");
    expect(boxes()[1]!.checked, "a refusal keeps the form as chosen").toBe(false);
    client.view = { ...client.view, version: 5, blocked: ["github"], servers: client.view.servers.map((server) => ({ ...server, blocked: server.name === "github" })) };
    await click("Save");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("The list changed elsewhere. It was reloaded, so check it and save again.");
    expect(boxes().map((box) => box.checked), "the newer list replaces the form").toEqual([false, true]);
    client.refuseNext = "private failure text";
    await act(async () => { boxes()[1]!.click(); });
    await click("Save");
    expect(container.textContent).toContain("The list could not be saved.");
    expect(container.textContent).not.toContain("private failure text");
  }, { before: [mount], after: [unmount] });

  await assertUICase("P10TOOLCALLS-01/ADR-346/UI-157: Settings finds Own tools by search and loads the project's list only with a project", async () => {
    const fetchPort = vi.fn<typeof fetch>(async (url) => Response.json(new URL(String(url)).pathname.endsWith("/agent-tools")
      ? { version: 0, blocked: [], servers: [], limits: { blocked: 64, name: 128 } } : {}));
    vi.stubGlobal("fetch", fetchPort);
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:3010/", sessionAuthorization: "own-tools-session-token",
      contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "own-tools-instance" };
    await act(async () => { root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={vi.fn()} providerAccountBootstrap={bootstrap} />); });
    await act(async () => {
      const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "connectors");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((candidate) => candidate.textContent === "Own tools");
    expect(tab, "searching connectors finds Own tools").toBeDefined();
    await act(async () => { tab!.click(); });
    expect(container.textContent).toContain("Select a project to choose which of the agents' own tools it allows.");
    expect(fetchPort.mock.calls.some(([url]) => String(url).includes("/agent-tools"))).toBe(false);
    await act(async () => { root.render(<FactoryWorkspaceSettings scope={scope} onChooseImportFile={undefined} onClose={vi.fn()}
      providerAccountBootstrap={bootstrap} />); });
    await settle();
    const calls = fetchPort.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/projects/project-1/agent-tools");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]!.headers).toMatchObject({ "X-Orchestra-Session": bootstrap.sessionAuthorization });
    expect(container.querySelector("#factory-settings-panel-own-tools")?.textContent).toContain("No agent has called a server of its own in this project yet.");
    expect(container.querySelector(".factory-settings__page-group")?.textContent, "P10SETTINGSDESIGN-01").toBe("Project · Orchestra");
  }, { before: [mount], after: [unmount] });
}
