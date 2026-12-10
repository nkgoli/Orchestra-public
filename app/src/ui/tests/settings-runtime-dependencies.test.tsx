/** Checks packaged dependency inventory and native installation status remain distinct; ADR-329 adds install, retry, offline-pack and repair choices that start the native setup with no argument. */

import { act } from "react";
import desktopPack from "../../../../integrations/acp/desktop-runtime/desktop-runtime.lock.json";
import codeIntelligencePack from "../../../../integrations/acp/runtime-tools/runtime-tools.lock.json";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type {
  RuntimeDependencyObservation,
  RuntimeDependenciesPort,
  RuntimeSetupStatus,
} from "../../shell/ports.js";
import { SettingsRuntimeDependencies } from "../SettingsRuntimeDependencies.js";
import AgentToolsSetup from "../AgentToolsSetup.js";
import { createRuntimeDependenciesPort } from "../../shell/tauri-bridge.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

const observation: RuntimeDependencyObservation = {
  state: "installed",
  packCount: 3,
  downloadBytes: 300 * 1024 * 1024,
  installedBytes: 2 * 1024 * 1024 * 1024,
  restartRequired: false,
};

/** Creates a mount for dependency inventory and status assertions. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Waits for component cleanup before removing the dependency fixture. */
const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
};

it("UI-157/NFR-MNT-001: settings-runtime-dependencies scenario", async () => {
  {
    await assertUICase("P10UX-27/UI-155/UI-157: keeps notes in tooltips, out of the version list, and expands inventories without re-observing", async () => {
        const runtimeDependencies = { observe: vi.fn().mockResolvedValue(observation) };
        await act(async () => root.render(<SettingsRuntimeDependencies runtimeDependencies={runtimeDependencies} />));
        expect(container.querySelector("h2, h3, h4")).toBeNull();
        // A healthy installation adds no status text.
        expect(container.querySelector(".settings-runtime-dependencies__status, [role=alert]")).toBeNull();
        const rows = [...container.querySelectorAll<HTMLDetailsElement>("details")];
        for (const row of rows) {
          expect(row.open).toBe(false);
          expect(row.querySelector("summary small")).toBeNull();

          act(() => row.querySelector("summary")!.click());
          expect(row.open).toBe(true);
        }
        const node = [...container.querySelectorAll("dt")].find((term) => term.textContent === "Node.js")!.parentElement!;
        expect(node.querySelectorAll("dd")).toHaveLength(1);
        expect(node.querySelector("dd")?.textContent).toBe("22.23.1");
        const chromium = [...container.querySelectorAll("dt")].find((term) => term.textContent === "Chromium")!.parentElement!;
        expect(chromium.textContent).toBe("Chromium159.0.8154.6");
        expect(chromium.title).toBe("revision 1255");
        expect(container.querySelector("summary")?.title).toBe(
          "ACP connectors, protocol libraries, and their pinned Node dependencies. Codex and Claude Code run from your own installs. Installer artifact: agent-core.pack.gz.",
        );
        expect(runtimeDependencies.observe).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("reports installer-owned app-wide dependency state without a download control", async () => {
        const runtimeDependencies: RuntimeDependenciesPort = {
          observe: vi.fn().mockResolvedValue(observation),
        };
        await act(async () => {
          root.render(<SettingsRuntimeDependencies runtimeDependencies={runtimeDependencies} />);
          await Promise.resolve();
        });

        // The page is the component list alone; pip bootstrap is removed after setup.
        const section = container.querySelector<HTMLElement>(".settings-runtime-dependencies")!;
        expect([...section.children].map((child) => child.className)).toEqual(["settings-runtime-dependencies__packs"]);
        expect([...section.querySelectorAll(".settings-runtime-dependencies__pack-copy strong")].map((title) => title.textContent)).toEqual([
          "Agent core", "Browser automation", "Code intelligence", "Desktop control", "Bundled runtime",
        ]);
        expect([...section.querySelectorAll(".settings-runtime-dependencies__pack-meta")].map((meta) => meta.textContent)).toEqual([
          "9 components", "7 components", "7 components", "6 components", "1 component",
        ]);
        expect(section.querySelectorAll(".settings-runtime-dependencies__pack-detail p")).toHaveLength(0);
        expect(container.textContent).not.toMatch(/pack\.gz|pip bootstrap|release v0\.8\.5|MB download/u);
        // ADR-417: the pack carries the ACP connectors; Codex and Claude Code run from the person's own installs.
        expect(container.textContent).not.toContain("Codex CLI");
        expect(container.textContent).toContain("Codex ACP adapter1.13.1");
        expect(container.textContent).toContain("Muse ACP adapter0.12.1");
        expect(container.textContent).toContain("Model Context Protocol SDK1.32.1");
        expect(container.textContent).toContain("Claude Agent SDK0.3.280");
        expect(container.textContent).toContain("Chromium159.0.8154.6");
        expect(container.textContent).toContain("Serena1.7.0");
        expect(container.textContent).toContain("Semgrep1.188.0");
        expect(container.textContent).toContain("Windows-MCP0.8.5");
        const versionInPack = (id: string, component: string) => {
          const group = section.querySelector(`#settings-runtime-dependencies-${id}`)!.closest("details")!;
          const label = [...group.querySelectorAll("dt")].find((term) => term.textContent === component);
          return label?.nextElementSibling?.textContent;
        };
        expect(versionInPack("code-intelligence", "Python")).toBe(codeIntelligencePack.bootstrap.python.version);
        expect(versionInPack("desktop", "Python")).toBe(desktopPack.bootstrap.python.version);
        expect(desktopPack.requirements).toContain(`fastmcp==${versionInPack("desktop", "FastMCP")}`);
        expect(container.textContent).toContain("Node.js22.23.1");
        expect(container.querySelectorAll("details")).toHaveLength(5);

        expect([...container.querySelectorAll("details")].every((item) => !item.open)).toBe(true);
        expect(container.querySelector("button")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the version inventory visible when native installation status is unavailable", () => {

        act(() => {
          root.render(<SettingsRuntimeDependencies />);
        });

        expect(container.textContent).toContain("Codex ACP adapter1.13.1");
        expect(container.textContent).toContain("Playwright MCP0.0.86");
        // ADR-475: the audit server ships in the same browser pack.
        expect(container.textContent).toContain("Chrome DevTools MCP1.14.0");
        expect(container.textContent).toContain("Serena MCP library1.28.1");
        expect(container.textContent).toContain("Semgrep MCP library1.29.0");
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.querySelector(".settings-runtime-dependencies__status")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows a stable unavailable state when native observation fails", async () => {
        const runtimeDependencies: RuntimeDependenciesPort = {
          observe: vi.fn().mockRejectedValue(new Error("unavailable")),
        };
        await act(async () => {
          root.render(<SettingsRuntimeDependencies runtimeDependencies={runtimeDependencies} />);
          await Promise.resolve();
        });

        expect(container.querySelector('[role="status"]')?.textContent).toBe("Installation status unavailable.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-329: a missing installation offers the native setup's choices; without them it only says so", async () => {
        const MB = 1024 * 1024;
        let emit!: (status: RuntimeSetupStatus) => void;
        const observe = vi.fn().mockResolvedValue({ ...observation, state: "notInstalled" });
        const install = vi.fn().mockResolvedValue(undefined);
        const installFromFolder = vi.fn().mockResolvedValue(true);
        const runtimeDependencies: RuntimeDependenciesPort = {
          observe, install, installFromFolder,
          status: vi.fn().mockResolvedValue({ state: "idle" }),
          subscribe: vi.fn((listener: (status: RuntimeSetupStatus) => void) => { emit = listener; return () => undefined; }),
        };
        await act(async () => {
          root.render(<SettingsRuntimeDependencies runtimeDependencies={runtimeDependencies} />);
          await Promise.resolve();
        });
        const alert = () => container.querySelector('[role="alert"]');
        const buttons = () => [...container.querySelectorAll("button")].map((button) => button.textContent);
        expect(alert()?.textContent).toContain("Agent tools aren’t installed yet.");
        expect(buttons()).toEqual(["Install agent tools", "Use downloaded packs…"]);
        await act(async () => [...container.querySelectorAll("button")][0]!.click());
        await act(async () => [...container.querySelectorAll("button")][1]!.click());
        expect(install).toHaveBeenCalledExactlyOnceWith();
        expect(installFromFolder).toHaveBeenCalledExactlyOnceWith();

        act(() => emit({ state: "running", stage: "downloading", completedBytes: 100 * MB, totalBytes: 300 * MB }));
        expect(container.querySelector('[role="status"]')?.textContent).toBe("Installing agent tools… 100 MB of 300 MB");
        expect(alert()).toBeNull();

        act(() => emit({ state: "failed", code: "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED" }));
        expect(alert()?.textContent).toContain("Orchestra couldn’t download them.");
        expect(buttons()).toEqual(["Try again", "Use downloaded packs…"]);
        install.mockRejectedValueOnce("RUNTIME_DEPENDENCY_INSTALL_IN_PROGRESS");
        await act(async () => [...container.querySelectorAll("button")][0]!.click());
        expect(alert()?.textContent).toContain("Installation is already running.");

        observe.mockResolvedValue(observation);
        await act(async () => { emit({ state: "installed" }); await Promise.resolve(); });
        expect(alert()).toBeNull();
        expect(buttons()).toEqual(["Repair agent tools"]);
        await act(async () => [...container.querySelectorAll("button")][0]!.click());
        expect(install).toHaveBeenCalledTimes(3);
        expect(install.mock.calls.every((call) => call.length === 0)).toBe(true);

        // A shell without the native setup still says what is missing, with nothing to press.
        await act(async () => {
          root.render(<SettingsRuntimeDependencies runtimeDependencies={{ observe: vi.fn().mockResolvedValue({ ...observation, state: "notInstalled" }) }} />);
          await Promise.resolve();
        });
        expect(alert()?.textContent).toContain("Agent tools aren’t installed yet.");
        expect(container.querySelector("button")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10TOOLSETUP-01/UI-157: the setup card closes after a missed completion and a later repair without polling installation files", async () => {
      vi.useFakeTimers();
      let nativeStatus: RuntimeSetupStatus = { state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 };
      const call = vi.fn().mockImplementation(async () => nativeStatus);
      let registered!: (stop: () => void) => void;
      let emit!: (next: unknown) => void;
      const unlisten = vi.fn();
      const runtimeDependencies = createRuntimeDependenciesPort(call, (listener) => {
        emit = listener; return new Promise<() => void>((resolve) => { registered = resolve; });
      });
      const card = () => container.querySelector('aside[aria-label="Agent tools"]');
      try {
        await act(async () => root.render(<AgentToolsSetup runtimeDependencies={runtimeDependencies} />));
        expect(card()?.textContent).toContain("Verifying agent tool files…");
        nativeStatus = { state: "installed" };
        await act(async () => { registered(unlisten); await vi.advanceTimersByTimeAsync(0); });
        expect(card()).toBeNull();
        act(() => emit({ state: "failed", code: "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED" }));
        expect(card()?.getAttribute("role")).toBe("alert");
        nativeStatus = { state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 };
        act(() => emit(nativeStatus));
        expect(card()?.getAttribute("role")).toBe("status");
        nativeStatus = { state: "installed" };
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expect(card()).toBeNull();
        expect(call.mock.calls.every(([command]) => command === "runtime_dependencies_status")).toBe(true);
        await act(async () => root.render(<></>));
        expect(unlisten).toHaveBeenCalledOnce();
        const reads = call.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(6_000));
        expect(call).toHaveBeenCalledTimes(reads);
      } finally { vi.useRealTimers(); }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    await assertUICase("P10TOOLSETUP-01/UI-120: an installed observation cannot be overwritten by an older pending installation read", async () => {
      const reads: { resolve: (next: RuntimeDependencyObservation) => void; reject: (error: Error) => void }[] = [];
      let emit!: (next: RuntimeSetupStatus) => void;
      const observe = vi.fn(() => new Promise<RuntimeDependencyObservation>((resolve, reject) => reads.push({ resolve, reject })));
      const runtimeDependencies: RuntimeDependenciesPort = {
        observe, install: vi.fn().mockResolvedValue(undefined),
        status: vi.fn().mockResolvedValue({ state: "idle" }),
        subscribe: (listener) => { emit = listener; return () => undefined; },
      };
      await act(async () => root.render(<SettingsRuntimeDependencies runtimeDependencies={runtimeDependencies} />));
      expect(observe).toHaveBeenCalledOnce();
      act(() => emit({ state: "installed" }));
      expect(observe).toHaveBeenCalledTimes(2);
      await act(async () => reads[1]!.resolve(observation));
      expect(container.querySelector(".settings-runtime-dependencies__status")).toBeNull();
      expect(container.querySelector("button")?.textContent).toBe("Repair agent tools");
      // The earlier read captured installing before completion, but returns after the newer installed snapshot.
      await act(async () => reads[0]!.resolve({ ...observation, state: "installing" }));
      expect(container.querySelector(".settings-runtime-dependencies__status")).toBeNull();
      expect(container.querySelector("button")?.textContent).toBe("Repair agent tools");
      // A later completion observation also supersedes an older failed observation.
      act(() => { emit({ state: "installed" }); emit({ state: "installed" }); });
      await act(async () => reads[3]!.resolve(observation));
      await act(async () => reads[2]!.reject(new Error("old-native-read-failed")));
      expect(container.querySelector(".settings-runtime-dependencies__status, [role='alert']")).toBeNull();
      expect(container.querySelector("button")?.textContent).toBe("Repair agent tools");
      expect(observe).toHaveBeenCalledTimes(4);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    await assertUICase("P10TOOLSETUP-01/UI-120: a newer idle event prevents a delayed initial snapshot from restoring stale setup progress", async () => {
      for (const Component of [AgentToolsSetup, SettingsRuntimeDependencies]) {
        let finish!: (next: RuntimeSetupStatus) => void;
        const runtimeDependencies: RuntimeDependenciesPort = {
          observe: vi.fn().mockResolvedValue(observation),
          subscribe: (listener) => { listener({ state: "idle" }); return () => undefined; },
          status: () => new Promise<RuntimeSetupStatus>((resolve) => { finish = resolve; }),
        };
        await act(async () => root.render(<Component runtimeDependencies={runtimeDependencies} />));
        await act(async () => finish({ state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 }));
        expect(container.querySelector('aside[aria-label="Agent tools"], .settings-runtime-dependencies__status')).toBeNull();
      }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-329/NFR-UX-001: the app's agent tools card shows progress, then the plain reason and choices, and nothing otherwise", async () => {
        const MB = 1024 * 1024;
        let emit!: (status: RuntimeSetupStatus) => void;
        const install = vi.fn().mockRejectedValueOnce("RUNTIME_DEPENDENCY_INSTALL_IN_PROGRESS").mockResolvedValue(undefined);
        const installFromFolder = vi.fn().mockResolvedValue(false);
        const runtimeDependencies: RuntimeDependenciesPort = {
          observe: vi.fn(), install, installFromFolder,
          status: vi.fn().mockResolvedValue({ state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 }),
          subscribe: vi.fn((listener: (status: RuntimeSetupStatus) => void) => { emit = listener; return () => undefined; }),
        };
        await act(async () => { root.render(<AgentToolsSetup runtimeDependencies={runtimeDependencies} />); await Promise.resolve(); });
        const card = () => container.querySelector<HTMLElement>('aside[aria-label="Agent tools"]');
        expect(card()?.getAttribute("role")).toBe("status");
        expect(card()?.textContent).toContain("Getting agent tools ready");
        expect(card()?.textContent).toContain("Verifying agent tool files…");
        expect(card()?.querySelector("progress")?.hasAttribute("value")).toBe(false);

        act(() => emit({ state: "running", stage: "downloading", completedBytes: 312 * MB, totalBytes: 669 * MB }));
        expect(card()?.querySelector<HTMLProgressElement>('progress[aria-label="Agent tools downloaded"]')?.value).toBe(312 * MB);
        expect(card()?.textContent).toContain("312 MB of 669 MB");
        expect(card()?.querySelector("button")).toBeNull();

        act(() => emit({ state: "failed", code: "RUNTIME_DEPENDENCY_INTEGRITY_FAILED" }));
        expect(card()?.getAttribute("role")).toBe("alert");
        expect(card()?.textContent).toContain("A file didn’t match this release, so nothing was installed.");
        const button = (name: string) => [...card()!.querySelectorAll("button")].find((entry) => entry.textContent === name)!;
        await act(async () => button("Try again").click());
        expect(card()?.textContent).toContain("Installation is already running.");
        await act(async () => button("Use downloaded packs…").click());
        await act(async () => button("Try again").click());
        expect(installFromFolder).toHaveBeenCalledExactlyOnceWith();
        expect(install).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(install.mock.calls)).toBe("[[],[]]");

        act(() => emit({ state: "installed" }));
        expect(card()).toBeNull();
        act(() => emit({ state: "idle" }));
        expect(container.innerHTML).toBe("");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
