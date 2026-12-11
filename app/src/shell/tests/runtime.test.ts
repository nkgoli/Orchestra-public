/** Checks lazy shell selection and native folder/title-bar forwarding, including cancellation and unavailable capabilities. */

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { isTauriRuntime, resolveShellPorts } from "../runtime.js";
import type { ShellPorts } from "../ports.js";
import { FactoryWorkspaceDialogs } from "../../ui/FactoryWorkspaceDialogs.js";
import type { ProjectEditor } from "../../ui/FactoryWorkspaceShared.js";
import { createProjectFromEditor } from "../../ui/project-creation.js";
import { assertUICase } from "../../tests/scenario-case.js";

it("UI-157/NFR-MNT-001: runtime scenario", async () => {
  {

    /** Removes runtime markers so a case cannot leak native-shell selection into the next case. */
    const scenarioFixture0 = () => {
        delete window.__TAURI_INTERNALS__;
        delete window.__ORCHESTRA_DEV_BOOTSTRAP__;
      };

    await assertUICase("selects native capability ports from Tauri's runtime marker without a build flag", () => {
        window.__TAURI_INTERNALS__ = {};
        expect(isTauriRuntime()).toBe(true);
        expect(resolveShellPorts().connection.bootstrap).toBeTypeOf("function");
        expect(resolveShellPorts().windowChrome?.request).toBeTypeOf("function");
      }, { before: [], after: [scenarioFixture0] });

    await assertUICase("keeps an ordinary browser on the injected-bootstrap boundary", async () => {
        expect(isTauriRuntime()).toBe(false);
        expect(resolveShellPorts().windowChrome).toBeUndefined();
        const bootstrap = await resolveShellPorts().connection.bootstrap(
          new AbortController().signal,
        );
        expect(bootstrap.serviceBaseUrl).toBe("http://127.0.0.1:1/");
      }, { before: [], after: [scenarioFixture0] });
  }
  await assertUICase("P10MCPOAUTHOPEN-01/UI-157: the production lazy shell opens OAuth through native IPC without loading it early", async () => {
    const openAuthorization = vi.fn().mockResolvedValue(undefined);
    const nativeFactory = vi.fn<() => Partial<ShellPorts>>(() => ({ mcpBrowser: { openAuthorization } }));
    vi.resetModules();
    vi.doMock("../tauri-bridge.js", () => ({ createTauriShell: nativeFactory }));
    window.__TAURI_INTERNALS__ = {};
    try {
      const browser = resolveShellPorts().mcpBrowser;
      expect(browser?.openAuthorization).toBeTypeOf("function");
      expect(nativeFactory).not.toHaveBeenCalled();
      const url = "https://auth.example.test/authorize?state=fixture";
      await browser!.openAuthorization(url);
      expect(openAuthorization).toHaveBeenCalledExactlyOnceWith(url);
      const failure = new Error("MCP_OAUTH_BROWSER_UNAVAILABLE");
      openAuthorization.mockRejectedValueOnce(failure);
      await expect(browser!.openAuthorization(url)).rejects.toBe(failure);
      nativeFactory.mockReturnValueOnce({});
      await expect(browser!.openAuthorization(url)).rejects.toThrow("SHELL_MCP_BROWSER_UNAVAILABLE");
      expect(openAuthorization).toHaveBeenCalledTimes(2);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.doUnmock("../tauri-bridge.js");
      vi.resetModules();
    }
  }, { before: [], after: [] });
  await assertUICase("P10LAZYSTART-04/UI-105: lazy native navigation forwards only the selected ID", async () => {
    const read = vi.fn().mockResolvedValue("project-1"), write = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../tauri-bridge.js", () => ({ createTauriShell: () => ({ projectNavigation: { read, write } }) }));
    window.__TAURI_INTERNALS__ = {};
    try {
      const navigation = resolveShellPorts().projectNavigation!;
      expect(await navigation.read()).toBe("project-1");
      await navigation.write("project-2");
      expect(write).toHaveBeenCalledWith("project-2");
    } finally { delete window.__TAURI_INTERNALS__; vi.doUnmock("../tauri-bridge.js"); vi.resetModules(); }
  }, { before: [], after: [] });
  await assertUICase("ADR-404/UI-175: the lazy desktop shell forwards the design view's calls and screen reports, and says when a shell has no design view", async () => {
    const calls: unknown[] = [];
    const listeners: ((event: { projectId: string; sessionGeneration: number; screen?: string }) => void)[] = [];
    const designView = {
      open: vi.fn(async (request: unknown) => { calls.push(["open", request]); }),
      layout: vi.fn(async (request: unknown) => { calls.push(["layout", request]); }),
      setShellObscured: vi.fn(async (obscured: boolean) => { calls.push(["obscured", obscured]); }),
      close: vi.fn(async (projectId: string) => { calls.push(["close", projectId]); }),
      subscribeScreens: vi.fn((listener: (typeof listeners)[number]) => { listeners.push(listener); return () => { listeners.length = 0; }; }),
    };
    vi.resetModules();
    vi.doMock("../tauri-bridge.js", () => ({ createTauriShell: () => ({ designView }) }));
    window.__TAURI_INTERNALS__ = {};
    try {
      const { resolveShellPorts: resolve } = await import("../runtime.js");
      const port = resolve().designView!;
      const bounds = { x: 1, y: 2, width: 390, height: 700 };
      await port.open({ projectId: "project-1", sessionGeneration: 1, url: `http://127.0.0.1:43210/d/${"t".repeat(43)}/?screen=home`, bounds, zoom: 1 });
      await port.layout({ projectId: "project-1", sessionGeneration: 1, bounds, zoom: 0.5, visible: false });
      await port.setShellObscured(true);
      await port.close("project-1");
      expect(calls.map((call) => (call as unknown[])[0])).toEqual(["open", "layout", "obscured", "close"]);
      const seen: unknown[] = [];
      const stop = port.subscribeScreens((event) => seen.push(event));
      await vi.waitFor(() => expect(listeners).toHaveLength(1));
      listeners[0]!({ projectId: "project-1", sessionGeneration: 1, screen: "cart" });
      stop();
      expect([seen, listeners]).toEqual([[{ projectId: "project-1", sessionGeneration: 1, screen: "cart" }], []]);
      vi.doMock("../tauri-bridge.js", () => ({ createTauriShell: () => ({}) }));
      vi.resetModules();
      const { resolveShellPorts: resolveBare } = await import("../runtime.js");
      await expect(resolveBare().designView!.close("project-1")).rejects.toThrow("SHELL_DESIGN_VIEW_UNAVAILABLE");
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.doUnmock("../tauri-bridge.js");
      vi.resetModules();
    }
  }, { before: [], after: [] });
  await assertUICase("UI-106: the lazy native shell forwards every titlebar operation", async () => {
    const state = { supported: true, development: true, decorated: true, maximized: false };
    const observe = vi.fn().mockResolvedValue(state);
    const request = vi.fn().mockResolvedValue(undefined);
    vi.doMock("../tauri-bridge.js", () => ({ createTauriShell: () => ({ windowChrome: { observe, request } }) }));
    window.__TAURI_INTERNALS__ = {};
    try {
      const chrome = resolveShellPorts().windowChrome!;
      await expect(chrome.observe()).resolves.toEqual(state);
      await chrome.request("activate");
      await chrome.request("toggleMaximize");
      await chrome.request("close");
      expect(request.mock.calls).toEqual([["activate"], ["toggleMaximize"], ["close"]]);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.doUnmock("../tauri-bridge.js");
    }
  }, { before: [], after: [] });
  await assertUICase("FR-GIT-001/UI-106: the lazy desktop proxy forwards workspace selection without inventing a fallback", async () => {
    /** Builds a mode-bound opaque folder-selection receipt for the dialog cases. */
    const selected = { status: "selected", selectionId: "workspace-selection:runtime", label: "Source fixture", mode: "useFolder" } as const;
    const cancelled = { status: "cancelled" } as const;
    const failure = new Error("PROJECT_WORKSPACE_SELECTION_DENIED");
    const select = vi.fn().mockResolvedValueOnce(selected).mockResolvedValueOnce(cancelled).mockRejectedValueOnce(failure);
    const nativeFactory = vi.fn<() => Partial<ShellPorts>>(() => ({ projectWorkspaceSelection: { select } }));
    vi.resetModules();
    vi.doMock("../tauri-bridge.js", () => ({ createTauriShell: nativeFactory }));
    window.__TAURI_INTERNALS__ = {};
    try {
      const selection = resolveShellPorts().projectWorkspaceSelection!;
      expect(selection.select).toBeTypeOf("function");
      expect(nativeFactory).not.toHaveBeenCalled();
      await expect(selection.select("useFolder")).resolves.toBe(selected);
      await expect(selection.select("importFolder")).resolves.toBe(cancelled);
      await expect(selection.select("useFolder")).rejects.toBe(failure);
      expect(select.mock.calls).toEqual([["useFolder"], ["importFolder"], ["useFolder"]]);
      nativeFactory.mockReturnValueOnce({});
      await expect(selection.select("importFolder")).rejects.toThrow("SHELL_PROJECT_WORKSPACE_SELECTION_UNAVAILABLE");
      expect(select).toHaveBeenCalledTimes(3);
    } finally {
      delete window.__TAURI_INTERNALS__;
      vi.doUnmock("../tauri-bridge.js");
      vi.resetModules();
    }
  }, { before: [], after: [] });

  await assertUICase("ADR-328/UI-106: one-click creation shows only its progress or failure, never a name or folder form", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dialogRoot = createRoot(container);
    const onSaveProject = vi.fn();
    let editor: ProjectEditor = { mode: "create", name: "New project 2", definition: "", status: "", pending: true };

    /** Renders the current creation card, feeding edits back into the fixture. */
    const renderDialog = () => dialogRoot.render(createElement(FactoryWorkspaceDialogs, {
      editor: undefined, projectEditor: editor, connectingAgent: undefined,
      autonomousObservations: [], connectionStatus: "",
      onEditorChange: vi.fn(), onProjectEditorChange: (next) => { editor = next; renderDialog(); },
      onSaveEditor: vi.fn(), onSaveProject, onCloseEditor: vi.fn(), onCloseProject: vi.fn(),
      onCloseConnection: vi.fn(), onConnectManaged: vi.fn(),
    }));
    /** The footer's primary action. */
    const retry = () => container.querySelector<HTMLButtonElement>("footer .is-primary")!;
    try {
      act(renderDialog);
      expect(container.querySelector("h2")?.textContent).toBe("New project 2");
      expect(container.querySelector("input, textarea, fieldset")).toBeNull();
      expect(container.querySelector('[aria-label="Project creation progress"]')).not.toBeNull();
      // ADR-328 §1/ADR-491: while it is prepared the card shows only its stages; Try again follows a failure.
      expect(container.querySelector("footer")).toBeNull();
      editor = { ...editor, pending: false, status: "The project could not be created." };
      act(renderDialog);
      expect(container.querySelector('[role="status"]')?.textContent).toBe("The project could not be created.");
      expect(retry().textContent).toBe("Try again");
      expect(retry().disabled).toBe(false);
      act(() => retry().click());
      expect(onSaveProject).toHaveBeenCalledOnce();
      const create = vi.fn().mockResolvedValue(undefined);
      const update = vi.fn();
      await createProjectFromEditor(editor, create, update);
      expect(create).toHaveBeenCalledWith("New project 2", undefined, expect.any(Function));
    } finally {
      act(() => dialogRoot.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  }, { before: [], after: [] });
}, 120_000);
