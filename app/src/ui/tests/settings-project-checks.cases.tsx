/** ADR-344/P10CHECKS-01: the Checks panel edits the project's check list against its versioned record; refusals keep the person's edits. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ProjectChecksView, ProjectCheckSettingsView } from "@orchestra/schemas/wire/checks";
import type { ScopeDescriptor } from "../../core/scope.js";
import { FactoryWorkspaceSettings } from "../FactoryWorkspaceSettings.js";
import { SettingsProjectChecks } from "../SettingsProjectChecks.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const scope: ScopeDescriptor = { organization: "Acme", environment: "Development", projectId: "project-1", projectName: "Orchestra",
  dataClassification: "internal", authorizationGeneration: "auth-1" };

/** Creates an isolated Checks panel mount. */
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

const LIMITS = { commands: 8, name: 60, command: 2000, timeoutMinutes: { minimum: 1, maximum: 120, default: 10 } };

/** A saved check list at one record version. */
const view = (version: number, settings: Partial<ProjectCheckSettingsView> = {}): ProjectChecksView => ({ version, limits: LIMITS,
  settings: { commands: [], holdMerge: false, timeoutMinutes: 10, ...settings } });

/** Let pending loads and saves settle. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

/** Type into a controlled input the way a person does. */
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  });
};

/** The button whose text or accessible name matches. */
const button = (name: string) => [...container.querySelectorAll("button")]
  .find((candidate) => candidate.textContent === name || candidate.getAttribute("aria-label") === name);

/** Click a button by its text or accessible name. */
const click = async (name: string) => {
  const target = button(name);
  expect(target, name).toBeDefined();
  await act(async () => { target!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
};

/** Resolve the control through its visible label, independently of other checkboxes in the panel. */
function checkbox(name: string): HTMLInputElement {
  const control = [...container.querySelectorAll("label")].find(label => label.textContent === name)?.control;
  expect(control, name).toBeInstanceOf(HTMLInputElement);
  expect(control?.getAttribute("type"), name).toBe("checkbox");
  return control as HTMLInputElement;
}

/** The Name and Command inputs of each row, in order. */
const rows = () => [...container.querySelectorAll<HTMLLIElement>(".settings-checks__row")].map((row) => {
  const [name, command] = [...row.querySelectorAll<HTMLInputElement>('input[type="text"]')];
  return { name: name!, command: command! };
});

/** Exercise the Checks panel inside the existing factory-workspace-settings scenario. */
export async function verifySettingsProjectChecksContract(): Promise<void> {
  await assertUICase("P10CHECKS-01/ADR-344/UI-157: the Checks panel adds, orders and saves the project's checks under the record version", async () => {
    const client = { load: vi.fn(async () => view(1)),
      save: vi.fn(async (_projectId: string, _version: number, settings: ProjectCheckSettingsView) => view(2, settings)) };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();
    expect(client.load).toHaveBeenCalledWith("project-1", expect.any(AbortSignal));
    expect([...container.querySelectorAll("legend")].map(legend => legend.textContent)).toContain("Checks for Orchestra");
    expect(container.textContent).toContain("No checks yet. Results merge as soon as they are finished.");
    expect(container.textContent).toContain("Results merge as before; a failure only shows on the result's Changes card.");
    expect(button("Save")!.disabled, "nothing changed").toBe(true);
    expect(container.textContent, "a view without suggestions lists none").not.toContain("Suggested checks");

    await click("Add a check");
    await type(rows()[0]!.name, "Tests");
    await type(rows()[0]!.command, "npm test");
    await click("Add a check");
    expect(container.textContent, "an empty row asks for its name and command").toContain("Give each check its own name and a command.");
    expect(button("Save")!.disabled).toBe(true);
    await type(rows()[1]!.name, "Lint");
    await type(rows()[1]!.command, "  npm run lint  ");
    const parallel = () => container.querySelector<HTMLInputElement>(".settings-checks__parallel input")!;
    await act(async () => { parallel().click(); });
    expect(parallel().checked).toBe(true);
    await click("Move Lint up");
    expect(parallel().checked).toBe(false);
    expect(rows().map(({ name }) => name.value), "checks run in the order shown").toEqual(["Lint", "Tests"]);
    expect(button("Move Lint up")!.disabled).toBe(true);
    await act(async () => { checkbox("Hold the merge when a check fails").click(); });
    await act(async () => { parallel().click(); });
    expect(container.textContent).toContain("A result whose checks fail does not merge.");
    await type(container.querySelector<HTMLInputElement>("#checks-timeout")!, "20");
    await click("Save");
    expect(client.save).toHaveBeenCalledWith("project-1", 1, { commands: [{ name: "Lint", command: "npm run lint" },
      { name: "Tests", command: "npm test", parallelWithPrevious: true }], holdMerge: true, timeoutMinutes: 20 });
    expect(parallel().checked).toBe(true);
    expect(container.textContent).toContain("Saved. The checks run on results submitted from now on.");
    expect(button("Save")!.disabled, "the saved list is the form").toBe(true);

    await click("Remove Tests");
    await click("Remove Lint");
    await click("Save");
    expect(client.save).toHaveBeenLastCalledWith("project-1", 2, { commands: [], holdMerge: true, timeoutMinutes: 20 });
    expect(container.textContent).toContain("Saved. Results now merge without checks.");
  }, { before: [mount], after: [unmount] });

  await assertUICase("UI-157: only an explicit complete file scope survives a save and editing the command disables reuse", async () => {
    const command = { name: "Dock", command: "node --check dock.js" };
    const client = { load: vi.fn(async () => view(1, { commands: [command] })),
      save: vi.fn(async (_projectId: string, version: number, settings: ProjectCheckSettingsView) => view(version + 1, settings)) };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();
    const reuse = () => checkbox("Reuse a passing result for unchanged files");
    expect(reuse().checked).toBe(false);
    await act(async () => { reuse().click(); });
    expect(button("Save")!.disabled).toBe(true);
    await type(container.querySelector<HTMLInputElement>(".settings-checks__scope input[type=text]")!, "Pier");
    const inputs = container.querySelector<HTMLTextAreaElement>(".settings-checks__scope textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(inputs, "dock.js\n dock.test.js \n");
      inputs.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save");
    expect(client.save.mock.calls[0]![2].commands).toEqual([{ ...command, fileScope: { feature: "Pier", inputs: ["dock.js", "dock.test.js"] } }]);
    expect(reuse().checked).toBe(true);
    expect(button("Save")!.disabled).toBe(true);
    await type(rows()[0]!.command, "npm test");
    expect(reuse().checked).toBe(false);
    await click("Save");
    expect(client.save.mock.calls[1]![2].commands).toEqual([{ name: "Dock", command: "npm test" }]);
  }, { before: [mount], after: [unmount] });

  await assertUICase("UI-157: standards default on without dirtying old records and retain individual choices while disabled", async () => {
    const commands = [{ name: "Tests", command: "npm test" }];
    const client = { load: vi.fn(async () => view(4, { commands, holdMerge: true })),
      save: vi.fn(async (_projectId: string, version: number, settings: ProjectCheckSettingsView) => view(version + 1, settings)) };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();

    const master = checkbox("Use engineering standards");
    const options = ["Documentation", "Observability", "Regression tests", "Auto-format", "Self-review"].map(checkbox);
    expect(master.closest("fieldset")?.querySelector("legend")?.textContent).toBe("Engineering standards");
    for (const input of [master, ...options]) {
      expect(input.checked).toBe(true);
      expect(input.disabled).toBe(false);
      expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
    }
    expect(button("Save")!.disabled).toBe(true);
    await act(async () => { master.click(); });
    await act(async () => { master.click(); });
    expect(button("Save")!.disabled, "returning to the implicit defaults is not a change").toBe(true);

    await act(async () => { checkbox("Auto-format").click(); });
    await act(async () => { master.click(); });
    expect(options.every(input => input.disabled)).toBe(true);
    expect(checkbox("Hold the merge when a check fails").disabled).toBe(false);
    await click("Save");
    const engineering = { enabled: false, documentation: true, observability: true, regressionTests: true, autoFormat: false, selfReview: true };
    expect(client.save).toHaveBeenCalledWith("project-1", 4, { commands, holdMerge: true, timeoutMinutes: 10, engineering });
    expect(button("Save")!.parentElement?.querySelector('[role="status"]')?.textContent).toBe("Engineering standards saved.");
    expect(button("Save")!.disabled).toBe(true);

    await act(async () => { master.click(); });
    expect(options.every(input => !input.disabled)).toBe(true);
    expect(options.map(input => input.checked)).toEqual([true, true, true, false, true]);
    await type(container.querySelector<HTMLInputElement>("#checks-timeout")!, "15");
    await click("Save");
    expect(client.save).toHaveBeenLastCalledWith("project-1", 5,
      { commands, holdMerge: true, timeoutMinutes: 15, engineering: { ...engineering, enabled: true } });
    expect(button("Save")!.disabled).toBe(true);
  }, { before: [mount], after: [unmount] });

  await assertUICase("UI-157: a late save cannot overwrite another project's standards or draft", async () => {
    let finish!: (value: ProjectChecksView) => void;
    const pending = new Promise<ProjectChecksView>(resolve => { finish = resolve; });
    const engineering = { enabled: true, documentation: false, observability: true, regressionTests: false, autoFormat: true, selfReview: true };
    const client = {
      load: vi.fn(async (id: string) => id === scope.projectId ? view(2) : view(9, { engineering })),
      save: vi.fn(async (_projectId: string, version: number, settings: ProjectCheckSettingsView) => view(version + 1, settings))
        .mockReturnValueOnce(pending),
    };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();
    await act(async () => { checkbox("Observability").click(); });
    await click("Save");
    expect(checkbox("Use engineering standards").disabled).toBe(true);
    const nextScope = { ...scope, projectId: "project-2", projectName: "Second" };
    await act(async () => { root.render(<SettingsProjectChecks scope={nextScope} client={client} />); });
    await settle();
    expect(checkbox("Documentation").checked).toBe(false);
    expect(checkbox("Observability").checked).toBe(true);
    expect(button("Save")!.disabled).toBe(true);
    await act(async () => { checkbox("Self-review").click(); });
    await act(async () => { finish(view(3, client.save.mock.calls[0]![2])); });
    expect(checkbox("Self-review").checked).toBe(false);
    expect(container.textContent).not.toContain("Engineering standards saved.");
    await click("Save");
    expect(client.save).toHaveBeenLastCalledWith("project-2", 9, { commands: [], holdMerge: false, timeoutMinutes: 10,
      engineering: { ...engineering, selfReview: false } });
  }, { before: [mount], after: [unmount] });

  await assertUICase("UI-175: prerequisites survive rename and reorder, removal restores sequential execution", async () => {
    const commands = ["Build", "Audit", "Preview"].map(name => ({ name, command: "npm run " + name.toLowerCase() }));
    const client = { load: vi.fn(async () => view(1, { commands })),
      save: vi.fn(async (_projectId: string, version: number, settings: ProjectCheckSettingsView) => view(version + 1, settings)) };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();
    await click("Choose prerequisites");
    const required = () => [...container.querySelectorAll<HTMLInputElement>('[aria-label="Start Preview"] input')];
    expect(required().map(input => input.checked)).toEqual([true, true]);
    await act(async () => { required()[1]!.click(); });
    await type(rows()[0]!.name, "Build app");
    await click("Move Build app down");
    expect(required().map(input => input.checked)).toEqual([false, true]);
    expect(button("Move Preview up")!.disabled).toBe(true);
    await click("Save");
    expect(client.save.mock.calls.at(-1)?.[2].commands[2]?.after).toEqual(["Build app"]);
    await act(async () => { required()[1]!.click(); });
    expect(container.textContent).toContain("No prerequisites. Starts immediately.");
    await act(async () => { required()[1]!.click(); });
    await click("Remove Build app");
    await click("Save");
    expect(client.save.mock.calls.at(-1)?.[2].commands[1]).toEqual(commands[2]);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-480/UI-175: a suggested check joins the list as a row only when the person adds it, and saves like any other", async () => {
    const presets = [
      { id: "design-tokens", name: "Design tokens", command: "npx --yes stylelint@18.1.0 \"**/*.css\" --config design-tokens/stylelint.json",
        description: "Stylelint runs the rules a design's token file comes with." },
      { id: "playwright-tests", name: "Playwright tests", command: "npx --no-install playwright test", description: "The project's own Playwright tests." },
    ];
    const client = { load: vi.fn(async () => ({ ...view(1), presets })),
      save: vi.fn(async (_projectId: string, _version: number, settings: ProjectCheckSettingsView) => ({ ...view(2, settings), presets })) };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();
    expect(container.textContent).toContain("Suggested checks");
    expect(container.textContent).toContain("Stylelint runs the rules a design's token file comes with.");
    expect(container.querySelector(".settings-checks__preset-command")?.textContent).toBe(presets[0]!.command);
    expect(rows(), "a suggestion is not a check until the person adds it").toHaveLength(0);
    expect(button("Save")!.disabled).toBe(true);
    const filter = container.querySelector<HTMLInputElement>('input[aria-label="Filter suggested checks"]')!;
    await type(filter, "STYLELINT  design");
    expect(button("Add Playwright tests")).toBeUndefined();
    expect(button("Save")!.disabled, "filtering does not change the saved settings").toBe(true);
    await click("Add Design tokens");
    await type(filter, "no matching suggestion");
    expect(container.textContent).toContain("No matches");
    await act(async () => { filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(filter.value).toBe("");
    expect(rows().map(({ name, command }) => [name.value, command.value])).toEqual([["Design tokens", presets[0]!.command]]);
    expect(button("Design tokens added")!.disabled, "a suggestion already in the list is not added twice").toBe(true);
    expect(button("Add Playwright tests")!.disabled).toBe(false);
    await type(rows()[0]!.command, presets[0]!.command + " --quiet");
    await click("Save");
    expect(client.save).toHaveBeenCalledWith("project-1", 1, { commands: [{ name: "Design tokens", command: presets[0]!.command + " --quiet" }],
      holdMerge: false, timeoutMinutes: 10 });
  }, { before: [mount], after: [unmount] });

  await assertUICase("P10CHECKS-01/ADR-344: repeated names and out-of-range stops block Save; a refusal keeps the edits and a stale version reloads", async () => {
    let loaded = view(1, { commands: [{ name: "Tests", command: "npm test" }] });
    const client = { load: vi.fn(async () => loaded), save: vi.fn<(...args: unknown[]) => Promise<ProjectChecksView>>() };
    await act(async () => { root.render(<SettingsProjectChecks scope={scope} client={client} />); });
    await settle();
    await click("Add a check");
    await type(rows()[1]!.name, " tests ");
    await type(rows()[1]!.command, "npm run test:unit");
    expect(container.textContent).toContain("Give each check its own name and a command.");
    expect(button("Save")!.disabled, "names differ only in case and spaces").toBe(true);
    await type(rows()[1]!.name, "Unit tests");
    const timeout = container.querySelector<HTMLInputElement>("#checks-timeout")!;
    for (const value of ["0", "121", "1.5", "ten"]) {
      await type(timeout, value);
      expect(timeout.getAttribute("aria-invalid")).toBe("true");
      expect(container.textContent).toContain("Enter a whole number from 1 to 120.");
      expect(button("Save")!.disabled, value).toBe(true);
    }
    await type(timeout, "15");
    expect(button("Save")!.disabled).toBe(false);

    client.save.mockRejectedValueOnce(new Error("PROJECT_CHECKS_COMMAND_INVALID"));
    await click("Save");
    expect(container.textContent).toContain("Give every check a command of up to 2,000 characters.");
    expect(rows().map(({ name }) => name.value), "a refusal keeps the form as typed").toEqual(["Tests", "Unit tests"]);

    loaded = view(2, { commands: [{ name: "Build", command: "npm run build" }] });
    client.save.mockRejectedValueOnce(new Error("PROJECT_CHECKS_CHANGED"));
    await click("Save");
    expect(container.textContent).toContain("The checks changed elsewhere. They were reloaded, so check them and save again.");
    expect(rows().map(({ name }) => name.value), "the newer list replaces the form").toEqual(["Build"]);

    client.save.mockRejectedValueOnce(new Error("private failure text"));
    await type(rows()[0]!.command, "npm run build -- --strict");
    await click("Save");
    expect(container.textContent).toContain("The checks could not be saved.");
    expect(container.textContent).not.toContain("private failure text");
  }, { before: [mount], after: [unmount] });

  await assertUICase("P10CHECKS-01/ADR-344/UI-157: Settings finds Checks by search and loads the current project's list only with a project", async () => {
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json(view(0)));
    vi.stubGlobal("fetch", fetchPort);
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:3010/", sessionAuthorization: "checks-test-session-token",
      contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "checks-test-instance" };
    await act(async () => { root.render(<FactoryWorkspaceSettings onChooseImportFile={undefined} onClose={vi.fn()} providerAccountBootstrap={bootstrap} />); });
    await act(async () => {
      const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "lint");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((candidate) => candidate.textContent === "Checks");
    expect(tab, "searching lint finds Checks").toBeDefined();
    await type(container.querySelector<HTMLInputElement>('input[type="search"]')!, "engineering standards");
    expect(button("Checks"), "searching for engineering standards finds Checks").toBeDefined();
    await act(async () => { tab!.click(); });
    expect(container.textContent).toContain("Select a project to set its checks.");
    expect(fetchPort).not.toHaveBeenCalled();
    await act(async () => { root.render(<FactoryWorkspaceSettings scope={scope} onChooseImportFile={undefined} onClose={vi.fn()}
      providerAccountBootstrap={bootstrap} />); });
    await settle();
    const calls = fetchPort.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/projects/project-1/checks");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]!.headers).toMatchObject({ "X-Orchestra-Session": bootstrap.sessionAuthorization });
    expect(container.querySelector("#factory-settings-panel-checks")?.textContent).toContain("Checks for Orchestra");
  }, { before: [mount], after: [unmount] });
}
