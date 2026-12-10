/** Checks selection sheets, keyboard focus, team-role controls, and native title-bar integration preserve explicit user intent. */

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { ProviderModelPicker, type UnifiedModelGroup } from "../ProviderModelPicker.js";
import { SelectionSheet, ChoiceChips } from "../SelectionSheet.js";
import { ApplicationMenuBar } from "../ApplicationMenuBar.js";
import { WindowChromeContext } from "../window-chrome-context.js";
import { FakeWindowChrome } from "../../../../testkit/ui/fake-window-chrome.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Creates the React mount and declares the act test environment for each interaction case. */
const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
};

/** Unmounts the interaction fixture, removes its container, and restores stubbed globals. */
const scenarioFixture1 = () => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); };

const groups: readonly UnifiedModelGroup[] = [
  { key: "codex-cli:acp-runtime", label: "Codex", choices: [
    { key: "codex-default", label: "Codex — Provider default", disabled: false },
    { key: "codex-astra", label: "Codex — GPT-6 Astra", disabled: false, configuredModel: "gpt-6-astra" },
  ].map((choice) => ({ ...choice, observation: { runtimeKind: "codex-cli", displayName: "ACP · Codex",
    executionBackendId: "acp-runtime", connectionMode: "managedRuntime", state: "available", reason: "authenticated" } })) },
  { key: "github-copilot-cli:acp-runtime", label: "GitHub Copilot", choices: [{ key: "copilot-default", label: "GitHub Copilot — Provider default", disabled: false,
    observation: { runtimeKind: "github-copilot-cli", displayName: "ACP · Copilot", executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime", state: "available", reason: "authenticated" } }] },
  { key: "ollama-local:acp-runtime", label: "Ollama", choices: [{ key: "ollama-unavailable", label: "Ollama — No qualified model", disabled: true,
    observation: { runtimeKind: "ollama-local", displayName: "Ollama", executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime", state: "unavailable", reason: "modelQualificationRequired" } }] },
];

/** Finds a fixture button by its exact accessible label. */
function button(label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}

/** Sets a labeled input through the native setter and dispatches the event React uses to observe the edit. */
function input(label: string, value: string) {

  act(() => {
    const element = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("UI-157/NFR-MNT-001: responsive-selection scenario", async () => {
  await assertUICase("UI-106/157: integrated titlebar waits for controls, preserves menus and keeps modal window actions reachable", async () => {
    const chrome = new FakeWindowChrome();
    const create = vi.fn();
    let controlsPresentAtActivation = false;
    chrome.requestHandler = async (action) => {
      if (action === "activate") {
        controlsPresentAtActivation = container.querySelector('[aria-label="Close window"]') !== null;
        chrome.state = { ...chrome.state, decorated: false };
      }
    };
    await act(async () => {
      root.render(<WindowChromeContext value={chrome}><ApplicationMenuBar actions={{ newProject: create }}>
        <textarea aria-label="Draft" defaultValue="Keep this draft" />
      </ApplicationMenuBar></WindowChromeContext>);
      await import("../WindowChrome.js");
    });
    expect(controlsPresentAtActivation).toBe(true);
    expect(chrome.actions).toEqual(["activate"]);
    chrome.requestHandler = undefined;
    const menus = [...container.querySelectorAll<HTMLButtonElement>('[role="menubar"] > button')];

    expect(menus.map((entry) => entry.textContent)).toEqual(["File", "Edit", "View", "Help"]);

    act(() => menus[0]!.click());
    expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("File");
    expect(chrome.actions).toEqual(["activate"]);

    act(() => menus[0]!.click());
    const drag = container.querySelector(".window-chrome__drag")!;

    act(() => drag.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 })));
    expect(chrome.actions).toEqual(["activate"]);
    await act(async () => drag.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 })));
    expect(chrome.actions.at(-1)).toBe("drag");
    await act(async () => drag.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 2 })));
    expect(button("Restore window")).not.toBeNull();
    await act(async () => button("Restore window").click());
    expect(button("Maximize window")).not.toBeNull();
    await act(async () => button("Minimize window").click());
    expect(chrome.minimized).toBe(true);
    const draft = container.querySelector("textarea")!;

    act(() => menus[3]!.click());
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((entry) => entry.textContent === "Menu keyboard shortcuts")!.click();
      await import("../ApplicationMenuHelp.js");
    });
    const modalControls = container.querySelector('dialog[open] .window-chrome--modal')!;
    expect(modalControls).not.toBeNull();
    await act(async () => modalControls.querySelector<HTMLButtonElement>('[aria-label="Close window"]')!.click());
    expect(chrome.hidden).toBe(true);

    expect(chrome.actions.filter((action) => action === "activate")).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
    expect(draft.value).toBe("Keep this draft");

    act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
    chrome.requestHandler = async () => { throw Object.assign(new Error("canary-secret C:\\private"), { diagnosticId: "diagnostic-00000000-0000-4000-8000-000000000001" }); };
    await act(async () => button("Maximize window").click());
    expect(container.querySelector('.window-chrome [role="status"]')?.textContent).toContain("Window action unavailable");
    expect(container.querySelector('.window-chrome [role="status"]')?.textContent).toContain("Diagnostic ID: diagnostic-");
    expect(container.textContent).not.toContain("canary-secret");
    expect(container.querySelector('[aria-label="Close window"]')).not.toBeNull();
    chrome.requestHandler = undefined;
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === "Use system title bar")!.click());
    expect(chrome.actions.at(-1)).toBe("restore");
    expect(chrome.state.decorated).toBe(true);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-106: an unsupported desktop host leaves its native frame and browser menu intact", async () => {
    const chrome = new FakeWindowChrome();
    chrome.state = { supported: false, development: false, decorated: true, maximized: false };
    await act(async () => root.render(<WindowChromeContext value={chrome}><ApplicationMenuBar>Workspace</ApplicationMenuBar></WindowChromeContext>));
    expect(container.querySelector(".window-chrome")).toBeNull();
    expect(container.querySelectorAll('[role="menubar"] > button')).toHaveLength(4);
    expect(chrome.actions).toEqual([]);
    await act(async () => root.render(<span />));
    chrome.observationHandler = async () => { throw new Error("native observation unavailable"); };
    await act(async () => root.render(<WindowChromeContext value={chrome}><ApplicationMenuBar>Workspace</ApplicationMenuBar></WindowChromeContext>));
    expect(container.querySelector(".window-chrome")).toBeNull();
    expect(chrome.actions).toEqual(["restore"]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10UX-44/NFR-UX-001: menu keyboard navigation, cancellation and disabled actions preserve intent", async () => {
    const create = vi.fn();
    const recents = vi.fn();
    const visibility = vi.fn();

    act(() => root.render(<ApplicationMenuBar actions={{ newProject: create, recentProjects: recents }} onOpenChange={visibility}>
      <textarea aria-label="Draft" defaultValue="Keep this draft" />
    </ApplicationMenuBar>));

    /** Finds a menu button by its displayed text for keyboard-focus assertions. */
    const named = (name: string): HTMLButtonElement => [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === name)!;

    /** Dispatches a cancellable keyboard event at the currently focused element inside React act. */
    const key = (value: string, options: KeyboardEventInit = {}): void => {

      act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...options })));
    };
    const draft = container.querySelector("textarea")!;
    draft.focus();
    key("F10");
    expect(document.activeElement).toBe(named("File"));
    key("ArrowRight"); expect(document.activeElement).toBe(named("Edit"));
    key("Home"); key("ArrowDown");
    expect(document.activeElement).toBe(named("New project"));
    expect(named("Import definition…").disabled).toBe(true);
    key("ArrowDown"); expect(document.activeElement).toBe(named("Recent projects"));
    key("ArrowDown"); expect(document.activeElement).toBe(named("New project"));
    key("End"); expect(document.activeElement).toBe(named("Recent projects"));
    key("ArrowRight");
    expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Edit");
    expect(document.activeElement).toBe(named("Edit"));
    key("ArrowLeft"); key("Escape");
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(named("File"));
    key("Escape"); expect(document.activeElement).toBe(draft);
    key("f", { altKey: true });
    expect(document.activeElement).toBe(named("New project"));

    act(() => named("Recent projects").click());
    expect(recents).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    key("h", { altKey: true });
    expect(document.activeElement).toBe(named("Menu keyboard shortcuts"));
    await act(async () => {
      named("Menu keyboard shortcuts").click();
      await import("../ApplicationMenuHelp.js");
    });
    expect(container.querySelector("dialog")?.open).toBe(true);
    expect(container.querySelector(".application-menu-help")?.textContent).toContain("F10");
    expect(visibility).toHaveBeenLastCalledWith(true);
    key("f", { altKey: true });
    expect(container.querySelector('[role="menu"]')).toBeNull();

    act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(visibility).toHaveBeenLastCalledWith(false);
    expect(document.activeElement).toBe(named("Help"));
    expect(draft.value).toBe("Keep this draft");
    key("h", { altKey: true });
    await act(async () => named("Menu keyboard shortcuts").click());

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close menu keyboard shortcuts"]')!.click());
    expect(container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(named("Help"));

    act(() => named("File").click());

    act(() => draft.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(container.querySelector('[role="menu"]')).toBeNull();

    act(() => root.render(<ApplicationMenuBar disabled actions={{ newProject: create }}><textarea aria-label="Draft" /></ApplicationMenuBar>));
    key("f", { altKey: true });
    expect(named("File").disabled).toBe(true);
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(create).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157/FR-RUNTIME-006: opening, searching and dismissing the model sheet never selects a model", () => {
    const select = vi.fn();

    act(() => root.render(<ProviderModelPicker groups={groups} selectedChoice={groups[0]!.choices[0]!} onSelect={select} />));
    const trigger = button("AI model");
    trigger.focus();

    act(() => trigger.click());
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
    expect(document.activeElement?.getAttribute("title")).toBe("Codex — Provider default");
    input("Search AI models", "no match");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("No models match");
    const cancel = new Event("cancel", { cancelable: true });

    act(() => dialog.dispatchEvent(cancel));
    expect(cancel.defaultPrevented).toBe(true);
    expect(container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(select).not.toHaveBeenCalled();

    act(() => trigger.click());
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(4);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157/FR-RUNTIME-006: provider chips and search filter exact supplied choices and preserve disabled admission", () => {
    const select = vi.fn();

    act(() => root.render(<ProviderModelPicker groups={groups} selectedChoice={groups[0]!.choices[0]!} onSelect={select} />));

    act(() => button("AI model").click());
    const filter = [...container.querySelectorAll<HTMLButtonElement>('.factory-provider-chips button')].find((node) => node.textContent === "GitHub Copilot")!;

    act(() => filter.click());
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(container.querySelector('[role="option"]')?.getAttribute("title")).toBe("GitHub Copilot — Provider default");

    act(() => container.querySelector<HTMLButtonElement>('.factory-provider-chips button')!.click());
    input("Search AI models", "astra");
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);
    input("Search AI models", "");
    const unavailable = container.querySelector<HTMLButtonElement>('button[title="Ollama — No qualified model"]')!;
    expect(unavailable.disabled).toBe(true);

    act(() => unavailable.click());
    expect(select).not.toHaveBeenCalled();

    act(() => container.querySelector<HTMLButtonElement>('button[title="Codex — GPT-6 Astra"]')!.click());
    expect(select).toHaveBeenCalledExactlyOnceWith(groups[0]!.choices[1]);
    expect(container.querySelector("dialog")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10COP-03/UI-157: same display labels use exact route identity and cannot leave another provider's cards behind", () => {
    const select = vi.fn();
    const remote = { ...groups[0]!, key: "codex-cli:remote", choices: [{ ...groups[0]!.choices[0]!, key: "remote-codex-default" }] };

    act(() => root.render(<ProviderModelPicker groups={[...groups, remote]} selectedChoice={groups[0]!.choices[0]!} onSelect={select} />));

    act(() => button("AI model").click());
    const chips = [...container.querySelectorAll<HTMLButtonElement>('.factory-provider-chips button')];
    for (const chip of chips.filter((node) => node.textContent === "Codex")) {

      act(() => chip.click());

      expect(chips.filter((node) => node.getAttribute("aria-pressed") === "true")).toEqual([chip]);
      expect(container.querySelectorAll('.factory-model-picker__group')).toHaveLength(1);
    }
    for (let index = 0; index < 3; index += 1) {

      act(() => chips[0]!.click());
      expect(container.querySelectorAll('[role="option"]')).toHaveLength(5);

      act(() => chips.find((node) => node.textContent === "GitHub Copilot")!.click());

      expect([...container.querySelectorAll('[role="option"]')].map((node) => node.getAttribute("title")))
        .toEqual(["GitHub Copilot — Provider default"]);
    }
    expect(select).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("NFR-UX-001: model keyboard navigation roves focus without selecting or entering disabled choices", () => {
    const select = vi.fn();

    act(() => root.render(<ProviderModelPicker groups={groups} selectedChoice={groups[0]!.choices[0]!} onSelect={select} />));

    act(() => button("AI model").click());
    const list = container.querySelector('[role="listbox"]')!;
    for (const [key, title] of [["ArrowDown", "Codex — GPT-6 Astra"], ["End", "GitHub Copilot — Provider default"], ["ArrowDown", "Codex — Provider default"], ["Home", "Codex — Provider default"]]) {

      act(() => list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
      expect(document.activeElement?.getAttribute("title")).toBe(title);
      expect(container.querySelectorAll('[role="option"][tabindex="0"]')).toHaveLength(1);
    }
    expect(select).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("NFR-UX-001: cancelling a nested selection closes only that sheet and restores its trigger", () => {
    const parentClose = vi.fn(); const select = vi.fn();

    act(() => root.render(<SelectionSheet title="Connect agent" onClose={parentClose}>
      <ProviderModelPicker groups={groups} selectedChoice={groups[0]!.choices[0]!} onSelect={select} />
    </SelectionSheet>));
    const trigger = button("AI model");
    trigger.focus();

    act(() => trigger.click());
    expect(container.querySelectorAll("dialog[open]")).toHaveLength(2);

    act(() => container.querySelectorAll("dialog")[1]!.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true })));
    expect(container.querySelectorAll("dialog[open]")).toHaveLength(1);
    expect(document.activeElement).toBe(trigger);
    expect(parentClose).not.toHaveBeenCalled(); expect(select).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("NFR-UX-001: touch preference chips retain native labels, exclusivity and disabled behavior", () => {
    const change = vi.fn();

    /** Hosts controlled speed chips so selection and disabled-state assertions observe real React state updates. */
    function Choices({ disabled = false }: { disabled?: boolean }) {
      const [value, setValue] = useState("standard");
      return <ChoiceChips label="Speed" accessibleLabel="Agent speed" value={value} disabled={disabled}
        options={[["standard", "Standard"], ["fast", "Fast"]]} onChange={(next) => { setValue(next); change(next); }} />;
    }

    act(() => root.render(<Choices />));
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe("Agent speed");

    act(() => container.querySelector<HTMLInputElement>('input[value="fast"]')!.click());
    expect(container.querySelectorAll("input:checked")).toHaveLength(1);
    expect(container.querySelector<HTMLInputElement>("input:checked")!.value).toBe("fast");
    expect(change).toHaveBeenCalledExactlyOnceWith("fast");

    act(() => root.render(<Choices disabled />));

    act(() => container.querySelector<HTMLInputElement>('input[value="standard"]')!.click());
    expect(change).toHaveBeenCalledTimes(1);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}, 120_000);
