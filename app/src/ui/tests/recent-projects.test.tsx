// Verifies recent-project rendering, selection, creation, and empty states.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { FactoryWorkspaceRail, type FactoryWorkspaceRailProps } from "../FactoryWorkspaceRail.js";
import { DecisionNavigation } from "../decision-navigation.js";
import { ChatActionFlyout } from "../ChatActionFlyout.js";
import type { ConnectionBootstrap } from "../../shell/ports.js";
import { EmptyProjectWorkspace } from "../EmptyProjectWorkspace.js";
import { RecentProjects } from "../RecentProjects.js";
import { assertUICase } from "../../tests/scenario-case.js";
import workspaceStyles from "../orchestra.css?inline";

let container: HTMLDivElement;

let root: Root;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); };

/** Renders the component under the fixture's providers and DOM root. */ function render(overrides: Partial<FactoryWorkspaceRailProps> = {}) {
  const props: FactoryWorkspaceRailProps = {
    projects: [{ id: "alpha", name: "Alpha", attentionCount: 2 }, { id: "beta", name: "Beta", attentionCount: 0 }],
    loadedProjectId: "alpha", screen: "setup", workspaceLaunched: false, manager: undefined,
    onSelectProject: vi.fn(), onCreateProject: vi.fn(), onImportProject: vi.fn(), onShowSetup: vi.fn(),
    onShowSettings: vi.fn(), onSelectChannel: vi.fn(), onRecentsOpenChange: vi.fn(), ...overrides,
  };

  act(() => root.render(<FactoryWorkspaceRail {...props} />));
  return props;
}

/** Finds a rendered button by its accessible label. */ function button(name: string) {
  const result = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
    entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name);
  if (!result) throw new Error(`Missing button: ${name}`);
  return result;
}

/** Opens the scripted session used by this contract case. */ function open() { const trigger = button("Recents"); trigger.focus(); act(() => trigger.click()); return trigger; }

/** Finds a button inside the open Recents sheet by its accessible label or text. */ function sheetButton(name: string) {
  const result = [...(container.querySelector("dialog")?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((entry) =>
    entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name);
  if (!result) throw new Error(`Missing sheet button: ${name}`);
  return result;
}

/** Click and let the archive flow's awaited steps settle. */ async function press(name: string) {
  await act(async () => { sheetButton(name).click(); await Promise.resolve(); });
}

const archiveCounts = { events: 120, tasks: 4, measurements: 9, files: 3, bytes: 4_096 };
const archivePreview = {
  importId: "project-import:1", expiresAt: "2026-10-05T12:15:00.000Z", project: { id: "moving", name: "Moving day" },
  exportedAt: "2026-10-04T09:00:00.000Z", counts: archiveCounts, repository: { branch: "main", commit: "abc1234".padEnd(40, "0") },
  arrival: { checksTurnedOff: ["Unit tests"], githubDisconnected: "octo/game",
    agentsNeedingSetup: [{ name: "Gem", runtimeKind: "gemini-cli", model: "gemini-2.5-pro" }] },
};
/** Archive controls whose every call is recorded; tests replace the ones they script. */ function archiveControls(
  overrides: Partial<import("../../core/project-archive.js").ProjectArchiveControls> = {},
): import("../../core/project-archive.js").ProjectArchiveControls {
  return { readiness: vi.fn(), exportProject: vi.fn(), stageImport: vi.fn(), chooseCodeFolder: vi.fn(), commitImport: vi.fn(),
    discardImport: vi.fn(async () => undefined), ...overrides };
}

it("UI-157/NFR-MNT-001: recent-projects scenario", async () => {
  await assertUICase("P10RECENTS-01/UI-106/140/157/NFR-UX-001: all projects remain reachable inside the scrolling list", () => {
    const projects = Array.from({ length: 14 }, (_, index) => ({ id: `project-${index}`, name: `Project ${index + 1}`, attentionCount: 0 }));
    const props = { projects, loadedProjectId: "project-13", projectSuspended: false, projectResuming: false,
      onSelectProject: vi.fn(), onResumeProject: vi.fn(), onDeleteProject: vi.fn(), onOpenChange: vi.fn() };

    act(() => root.render(<RecentProjects {...props} />));
    open();
    const dialog = container.querySelector("dialog")!;
    const list = dialog.querySelector(".factory-recents__cards")!;
    expect(list.children).toHaveLength(14);

    expect([...list.querySelectorAll(".factory-recents__name")].map((name) => name.textContent)).toEqual(projects.map((project) => project.name));
    expect(document.activeElement).toBe(button("Project 14"));
    expect(list.contains(dialog.querySelector(".factory-selection-sheet__header"))).toBe(false);
    expect(list.contains(dialog.querySelector(".factory-recents__hint"))).toBe(false);
    expect(props.onSelectProject).not.toHaveBeenCalled();
    expect(props.onResumeProject).not.toHaveBeenCalled();

    act(() => button("Delete Project 14").click());
    expect(list.querySelector(".factory-recents__delete-confirmation")).not.toBeNull();
    expect(props.onDeleteProject).not.toHaveBeenCalled();

    act(() => button("Cancel").click());

    act(() => button("Project 14").click());
    expect(props.onSelectProject).toHaveBeenCalledExactlyOnceWith("project-13");
    expect(container.querySelector("dialog")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // "P10UX-38/UI-106/140/155/157/NFR-UX-001: recent-project pills"
  {
    await assertUICase("P10UX-39/UI-155/157: preserves full project names and current state in the compact project list", async () => {
        const name = "A long project name that needs ellipsis in the compact desktop capsule";
        render({ projects: [{ id: "alpha", name, attentionCount: 2 }], projectSuspended: true });
        expect(button("Recents").disabled).toBe(true);
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(button("Recents").disabled).toBe(false);
        open();
        const select = button(`${name} — 2 need attention`);
        expect(select.getAttribute("aria-current")).toBe("true");
        expect(select.querySelector(".factory-recents__name")?.getAttribute("title")).toBe(name);
        expect(select.querySelector(".factory-recents__name")?.textContent).toBe(name);
        expect(select.querySelector(".factory-recents__current")?.textContent).toBe("Paused");
        expect(select.querySelector(".factory-recents__attention")?.textContent).toBe("2 need attention");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UXREF-01/UI-101/105/106/157/159: keeps navigation and project actions without a redundant organization heading", () => {
        const props = render();
        const rail = container.querySelector('[aria-label="Agent team workspace"]')!;
        expect(rail.querySelector("header")).toBeNull();
        expect(rail.firstElementChild?.className).toBe("factory-rail__project-brand");
        expect(rail.querySelector('.factory-rail__project-brand > strong')?.textContent).toBe("Alpha");
        // ADR-409: the views switch in the top bar, not the rail.
        expect(rail.querySelector('[aria-label="Project navigation"]')).toBeNull();

        expect([...container.querySelectorAll(".factory-rail__utility button")].map((item) => item.textContent?.trim()))
          .toEqual(["Import", "Recents", "Settings"]);

        act(() => button("New project").click());
        expect(props.onCreateProject).toHaveBeenCalledOnce();
        expect(container.querySelector(".factory-recents__cards")).toBeNull();
        const trigger = open();
        const dialog = container.querySelector("dialog")!;
        expect(dialog.open).toBe(true);
        expect(dialog.querySelector('[aria-label="New project"]')).toBeNull();
        expect(dialog.querySelector('[aria-label="Import a project"]')).toBeNull();
        expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
        expect(document.activeElement).toBe(button("Alpha — 2 need attention"));
        expect(container.querySelectorAll(".factory-recents__card")).toHaveLength(2);
        expect(button("Alpha — 2 need attention").getAttribute("aria-current")).toBe("true");
        expect(button("Beta").querySelector(".factory-recents__attention")).toBeNull();
        expect(props.onSelectProject).not.toHaveBeenCalled();
        expect(props.onRecentsOpenChange).toHaveBeenLastCalledWith(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-409/UI-159: the rail has no view tabs; it shows the conversations, and Code's files while Code is on show", () => {
        render();
        const rail = container.querySelector('[aria-label="Agent team workspace"]')!;
        const panel = (name: "chat" | "code") => rail.querySelector<HTMLElement>(`.workspace-sidebar-panel--${name}`)!;
        expect(rail.querySelector('[role="tablist"]')).toBeNull();
        expect([panel("chat").hidden, panel("code").hidden]).toEqual([false, true]);
        render({ sidebarTab: "code" });
        expect([panel("chat").hidden, panel("code").hidden]).toEqual([true, false]);
        // The three canvas views keep the conversations beside them.
        render({ sidebarTab: "design" });
        expect([panel("chat").hidden, panel("code").hidden]).toEqual([false, true]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: the minimized rail sizes its icon buttons without shrinking the Recent projects dialog", async () => {
      const bootstrap = { serviceBaseUrl: "http://127.0.0.1:12000", sessionAuthorization: "session" } as ConnectionBootstrap;
      container.className = "factory-workspace";
      await act(async () => root.render(<DecisionNavigation.Provider value={{ bootstrap, open: vi.fn(), target: undefined, clear: vi.fn() }}>
        <FactoryWorkspaceRail railMinimized projects={[{ id: "pond", name: "Lotus Rest", attentionCount: 0 }]} loadedProjectId="pond"
          screen="workspace" workspaceLaunched manager={undefined} projectArchive={archiveControls()}
          onSelectProject={vi.fn()} onCreateProject={vi.fn()} onImportProject={vi.fn()} onDeleteProject={vi.fn()}
          onShowSetup={vi.fn()} onShowSettings={vi.fn()} onSelectChannel={vi.fn()} onRecentsOpenChange={vi.fn()} />
      </DecisionNavigation.Provider>));
      const trigger = open();
      expect(sheetButton("Lotus Rest").getAttribute("aria-current")).toBe("true");
      expect(sheetButton("Needs you")).toBeDefined();
      expect(sheetButton("Import a project file")).toBeDefined();

      // JSDOM has no layout. Match the actual desktop strip selector against the mounted controls.
      const compact = [...workspaceStyles.matchAll(/(\.factory-workspace \.factory-rail\[data-minimized\][^{}]+)\{([^}]+)\}/gu)]
        .filter(([, , style]) => /\bwidth:\s*36px;/u.test(style)).map(([, selector]) => selector.trim()).join(", ");
      expect(trigger.matches(compact)).toBe(true);
      expect(button("Settings").matches(compact)).toBe(true);
      expect([...container.querySelectorAll("dialog button")].filter(control => control.matches(compact))).toEqual([]);

      // Apply the phone rules directly. The File menu can open the sheet even when its rail trigger is hidden.
      const phone = document.createElement("style");
      phone.textContent = workspaceStyles.match(/@media \(max-width: 600px\) \{(\s*\.factory-rail\[data-minimized\] \{[\s\S]*?)\n\}/u)?.[1] ?? "";
      container.append(phone);
      expect(getComputedStyle(trigger).display).toBe("none");
      const dialog = container.querySelector<HTMLDialogElement>("dialog[open]")!;
      for (let node: HTMLElement | null = dialog; node && node !== container; node = node.parentElement) {
        expect(getComputedStyle(node).display).not.toBe("none");
      }
      expect(getComputedStyle(sheetButton("Needs you")).display).not.toBe("none");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-159: the rail docks away to its dock button and back, keeping its panels", () => {
        const onRailMinimizedChange = vi.fn();
        render({ onRailMinimizedChange });
        const rail = container.querySelector<HTMLElement>('[aria-label="Agent team workspace"]')!;
        expect(rail.dataset.minimized).toBeUndefined();
        expect(button("Hide the sidebar").getAttribute("aria-expanded")).toBe("true");
        expect(rail.querySelector('[role="separator"]')).not.toBeNull();
        act(() => button("Hide the sidebar").click());
        expect(onRailMinimizedChange).toHaveBeenCalledExactlyOnceWith(true);
        render({ onRailMinimizedChange, railMinimized: true });
        expect(rail.dataset.minimized).toBe("true");
        expect(button("Show the sidebar").getAttribute("aria-expanded")).toBe("false");
        // Its panels stay mounted; the resize handle goes. ADR-409: the views switch in the top bar.
        expect(rail.querySelectorAll('[role="tab"]')).toHaveLength(0);
        expect(rail.querySelector(".workspace-sidebar-panel--chat")).not.toBeNull();
        expect(rail.querySelector('[role="separator"]')).toBeNull();
        act(() => button("Show the sidebar").click());
        expect(onRailMinimizedChange).toHaveBeenLastCalledWith(false);
        // A rail given no dock has no dock button.
        render();
        expect(container.querySelector(".factory-rail__dock")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UXFIX-01/UI-159: docked, the rail is a strip of the agents' faces and labelled icons, in every view, and its top row keeps its width", async () => {
        const onRailMinimizedChange = vi.fn();
        const onSelectChannel = vi.fn();
        const face = (index: number) => ({ agent: { id: `agent-${index}`, name: `Agent ${index}`, role: "Consultant", color: "#7ea8ee", runtimeKind: "codex-cli" as const },
          responsibility: index === 0 ? "manager" as const : "consultant" as const, status: "idle" as const, activeTaskCount: 0, tasks: [], narrative: [],
          narrativeTruncated: false });
        const projection = (count: number) => ({ projects: [{ id: "alpha", name: "Alpha", attentionCount: 0 }], loadedProjectId: "alpha",
          agentActivity: { asOfPosition: "1", rosterCount: count, activeAgentCount: 0, agents: Array.from({ length: count }, (_, index) => face(index)) } }) as never;
        const manager = { id: "agent-0", name: "Agent 0", role: "Manager", color: "#7ea8ee" };
        render({ projection: projection(3), workspaceLaunched: true, screen: "workspace", manager, railMinimized: true, onRailMinimizedChange, onSelectChannel,
          sidebarTab: "plan", railWidth: 260 });
        await act(async () => { await vi.dynamicImportSettled(); });
        const rail = container.querySelector<HTMLElement>('[aria-label="Agent team workspace"]')!;
        // The top row keeps the rail's shared width; the workspace gives the top bar the same width (orchestra.css).
        expect(rail.style.getPropertyValue("--factory-rail-width")).toBe("260px");
        expect(rail.querySelector(".factory-rail__project-brand > strong")?.textContent).toBe("Alpha");
        // Faces describe themselves on hover and focus, and open their conversation.
        const faces = [...rail.querySelectorAll<HTMLButtonElement>(".factory-rail__agent-select")];
        expect(faces.map((entry) => entry.getAttribute("data-tip"))).toEqual(["Agent 0 · Idle", "Agent 1 · Idle", "Agent 2 · Idle"]);
        expect(faces.every((entry) => !entry.hasAttribute("title"))).toBe(true);
        act(() => faces[1]!.click());
        expect(onSelectChannel).toHaveBeenLastCalledWith({ kind: "agent", agentId: "agent-1" });
        // Each conversation and utility keeps its name for assistive technology and a description beside the strip.
        for (const [name, tip] of [["Project Chat", "Project Chat"], ["Work", "Work: the Tasks and how they stand"],
          ["Team setup", "Team setup: the agents and their models"], ["Import a project", "Import a project file or definition"],
          ["Recents", "Recent projects"], ["Settings", "Settings"]]) {
          expect(button(name!).getAttribute("data-tip")).toBe(tip);
        }
        expect([...rail.querySelectorAll(".factory-rail__channels .factory-rail__label, .factory-rail__utility .factory-rail__label")]
          .map((label) => label.textContent)).toEqual(["Project Chat", "Work", "Team setup", "Import", "Recents", "Settings"]);
        // Code docked shows the same strip; its file tree stays mounted, hidden.
        render({ projection: projection(3), workspaceLaunched: true, screen: "workspace", manager, railMinimized: true, onRailMinimizedChange, onSelectChannel,
          sidebarTab: "code" });
        expect(rail.querySelector<HTMLElement>(".workspace-sidebar-panel--chat")!.hidden).toBe(false);
        expect(rail.querySelector<HTMLElement>(".workspace-sidebar-panel--code")!.hidden).toBe(true);
        // Many agents: six faces, then a count that opens the rail.
        render({ projection: projection(9), workspaceLaunched: true, screen: "workspace", manager, railMinimized: true, onRailMinimizedChange, onSelectChannel });
        expect(rail.querySelectorAll(".factory-rail__agent-select")).toHaveLength(6);
        const more = button("Show all 9 agents");
        expect(more.textContent).toBe("+3");
        expect(more.getAttribute("data-tip")).toBe("3 more agents");
        act(() => more.click());
        expect(onRailMinimizedChange).toHaveBeenLastCalledWith(false);
        // Open, every face shows with its name, and none carries the strip's description.
        render({ projection: projection(9), workspaceLaunched: true, screen: "workspace", manager, onRailMinimizedChange, onSelectChannel });
        expect(rail.querySelectorAll(".factory-rail__agent-select")).toHaveLength(9);
        expect(rail.querySelector(".factory-rail__agents-more")).toBeNull();
        expect(rail.querySelector(".factory-rail__agent-select[data-tip]")).toBeNull();
        // The stylesheet docks the top bar beside the full-width top row, and keeps the strip's icons labelled.
        expect(workspaceStyles).toMatch(/\.factory-rail\[data-minimized\] \+ \.factory-workspace__stage > \.workspace-toolbar \{\s*padding-inline-start: calc\(var\(--factory-rail-width, 224px\) - 52px \+ var\(--workspace-toolbar-gutter, 14px\)\);/u);
        expect(workspaceStyles).toMatch(/\.factory-rail\[data-minimized\] \[data-tip\]::after \{[^}]*content: attr\(data-tip\);/u);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("restores focus and leaves project truth unchanged on Escape, close, or outside click", () => {
        const props = render();
        const trigger = open();

        act(() => container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
        expect(container.querySelector("dialog")).toBeNull();
        expect(document.activeElement).toBe(trigger);
        expect(props.onRecentsOpenChange).toHaveBeenLastCalledWith(false);
        open();

        act(() => button("Close recent projects").click());
        expect(document.activeElement).toBe(trigger);
        open();

        act(() => container.querySelector("dialog")!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 })));
        expect(container.querySelector("dialog")).toBeNull();
        expect(props.onSelectProject).not.toHaveBeenCalled();
        expect(props.onCreateProject).not.toHaveBeenCalled();
        expect(props.onImportProject).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("selects exactly the chosen project and closes the cards", () => {
        const props = render(); open();

        act(() => button("Beta").click());
        expect(props.onSelectProject).toHaveBeenCalledExactlyOnceWith("beta");
        expect(container.querySelector("dialog")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps creation/import reachable in an empty registry", () => {
        const props = render({ projects: [] }); open();
        expect(container.textContent).toContain("No recent projects yet.");

        act(() => button("Close recent projects").click());

        act(() => button("New project").click());
        expect(props.onCreateProject).toHaveBeenCalledOnce();
        expect(container.querySelector("dialog")).toBeNull();

        act(() => button("Import a project").click());
        expect(props.onImportProject).toHaveBeenCalledOnce();
        expect(container.querySelector("dialog")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("resumes only on explicit action, preserves pending disable, and requests exact inline deletion confirmation", async () => {
        const props = render({ projectSuspended: true, onResumeProject: vi.fn(), onDeleteProject: vi.fn().mockResolvedValue(true) });
        open();
        expect(props.onResumeProject).not.toHaveBeenCalled();

        act(() => button("Resume Alpha").click());
        expect(props.onResumeProject).toHaveBeenCalledExactlyOnceWith("alpha");
        expect(container.querySelector("dialog")).toBeNull();
        render({ ...props, projectResuming: true });
        open();
        expect(button("Resuming Alpha").disabled).toBe(true);
        expect(button("Resume Beta").disabled).toBe(true);
        expect(button("Delete Beta").disabled).toBe(true);

        act(() => button("Resuming Alpha").click());
        expect(props.onResumeProject).toHaveBeenCalledOnce();
        render(props);
        const dialog = container.querySelector("dialog");

        act(() => button("Delete Beta").click());
        expect(props.onDeleteProject).not.toHaveBeenCalled();
        expect(container.querySelector("dialog")).toBe(dialog);
        expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(container.querySelectorAll(".factory-recents__card")).toHaveLength(2);
        expect(button("Beta").closest("li")?.textContent).toContain("Delete Beta?");
        expect(document.activeElement).toBe(button("Cancel"));

        act(() => button("Cancel").click());
        expect(container.querySelector("dialog")).toBe(dialog);
        expect(container.textContent).not.toContain("Delete Beta?");
        expect(document.activeElement).toBe(button("Delete Beta"));

        act(() => button("Delete Beta").click());
        await act(async () => button("Delete project").click());
        expect(props.onDeleteProject).toHaveBeenCalledExactlyOnceWith(props.projects![1]);
        expect(props.onSelectProject).not.toHaveBeenCalled();
        expect(container.querySelector("dialog")).toBe(dialog);
        expect(container.textContent).not.toContain("Delete Beta?");
        // Only a new service projection removes a project, never the success receipt alone.
        expect(container.querySelectorAll(".factory-recents__card")).toHaveLength(2);
        render({ ...props, projects: [props.projects![0]!] });
        expect(container.querySelectorAll(".factory-recents__card")).toHaveLength(1);
        expect(container.querySelector("dialog")).toBe(dialog);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10UX-43/MEM-105: keeps pending and failed deletion inline without closing or retargeting", async () => {
        let resolveDelete!: (deleted: boolean) => void;
        const deleteProject = vi.fn(() => new Promise<boolean>((resolve) => { resolveDelete = resolve; }));
        const props = render({ onDeleteProject: deleteProject, onResumeProject: vi.fn() }); open();
        const dialog = container.querySelector("dialog")!;

        act(() => button("Delete Beta").click());

        act(() => { button("Delete project").click(); button("Delete project").click(); });
        expect(deleteProject).toHaveBeenCalledExactlyOnceWith(props.projects![1]);
        for (const name of ["Delete project", "Cancel", "Delete Alpha", "Delete Beta", "Resume Alpha", "Beta", "Close recent projects"]) {
          expect(button(name).disabled, name).toBe(true);
        }
        // P10UX-42 moved these actions outside the native modal's interactive subtree.
        expect(dialog.open).toBe(true);
        for (const name of ["New project", "Import a project"]) {
          expect(dialog.contains(button(name)), name).toBe(false);
        }
        expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Deleting project…");

        act(() => dialog.dispatchEvent(new Event("cancel", { cancelable: true })));

        act(() => dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: -1, clientY: -1 })));
        expect(container.querySelector("dialog")).toBe(dialog);
        await act(async () => resolveDelete(false));
        expect(button("Beta").closest("li")?.textContent).toContain("Stop any active agent work");
        expect(button("Delete project").disabled).toBe(false);
        expect(button("Close recent projects").disabled).toBe(false);
        deleteProject.mockRejectedValueOnce(new Error("private service details"));
        await act(async () => button("Delete project").click());
        expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Orchestra could not delete the project. Try again.");
        expect(container.textContent).not.toContain("private service details");
        expect(container.querySelectorAll(".factory-recents__card")).toHaveLength(2);
        expect(props.onSelectProject).not.toHaveBeenCalled();
        expect(props.onRecentsOpenChange).not.toHaveBeenCalledWith(false);

        act(() => button("Cancel").click());
        expect(container.querySelector("dialog")).toBe(dialog);

        act(() => button("Close recent projects").click());
        expect(container.querySelector("dialog")).toBeNull();
        open();
        expect(container.textContent).not.toContain("Delete Beta?");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("addresses Resume for a noncurrent project without a separate inspection callback", () => {
        const props = render({ onResumeProject: vi.fn(), onDeleteProject: vi.fn() }); open();

        act(() => button("Resume Beta").click());
        expect(props.onResumeProject).toHaveBeenCalledExactlyOnceWith("beta");
        expect(props.onSelectProject).not.toHaveBeenCalled();
        expect(container.querySelector("dialog")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-353/NFR-UX-001: a project with open work says what to finish first; a settled one exports to the picked file", async () => {
        const readiness = vi.fn()
          .mockResolvedValueOnce({ projectId: "beta", ready: false, blockers: [{ code: "PROJECT_ARCHIVE_TASKS_OPEN", count: 2 }, { code: "PROJECT_ARCHIVE_UNCOMMITTED_CHANGES" }] })
          .mockResolvedValueOnce({ projectId: "beta", ready: true, blockers: [] });
        const exportProject = vi.fn(async () => ({ projectId: "beta", bytes: 2_048, counts: archiveCounts, fileLabel: "Beta.orchestra-project",
          repository: { branch: "main", commit: "abc1234".padEnd(40, "0") } }));
        render({ projectArchive: archiveControls({ readiness, exportProject }) }); open();
        expect(container.querySelectorAll(".factory-recents__export")).toHaveLength(2);
        await press("Export Beta");
        expect(readiness).toHaveBeenCalledExactlyOnceWith("beta");
        const card = sheetButton("Beta").closest("li")!;
        expect(card.textContent).toContain("Beta can't be exported yet");
        expect(card.textContent).toContain("2 Tasks are still open. Finish or cancel them first.");
        expect(card.textContent).toContain("changes that aren't committed");
        expect(exportProject).not.toHaveBeenCalled();
        await press("Check again");
        expect(exportProject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "beta", name: "Beta" }));
        expect(card.textContent).toContain("Exported Beta");
        expect(card.textContent).toContain("Saved as Beta.orchestra-project (2.0 KiB): 4 Tasks, 120 history records, 9 usage measurements, 3 files.");
        expect(card.textContent).toContain("The file doesn't hold the code. Push branch main (commit abc1234) to your Git remote, then on the other machine clone it and import this file.");
        await press("Done");
        expect(card.textContent).not.toContain("Exported Beta");
        expect(container.querySelector("dialog")).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-353/NFR-UX-001: an import shows what arrives and what changes, asks for the folder holding the code, then opens the project", async () => {
        let finish!: () => void;
        const commitImport = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
        const stageImport = vi.fn(async () => archivePreview);
        const folder = { selectionId: "workspace-selection:1", label: "game" };
        const chooseCodeFolder = vi.fn(async () => folder);
        const props = render({ projectArchive: archiveControls({ stageImport, chooseCodeFolder, commitImport }) }); open();
        await press("Import a project file");
        const panel = container.querySelector(".factory-recents__head .factory-recents__archive")!;
        expect(panel.textContent).toContain("Import Moving day?");
        expect(panel.textContent).toContain("It brings 4 Tasks, 120 history records, 9 usage measurements, 3 files.");
        expect(panel.textContent).toContain("Checks are turned off: Unit tests.");
        expect(panel.textContent).toContain("GitHub is disconnected from octo/game.");
        expect(panel.textContent).toContain("This agent needs a runtime chosen on this machine: Gem (gemini-cli, gemini-2.5-pro).");
        expect(panel.textContent).toContain("Its code comes from Git, not this file. Clone or pull the repository on this machine so branch main has commit abc1234, then choose that folder.");
        expect(sheetButton("Import").disabled).toBe(true);
        await press("Choose the code folder");
        expect(chooseCodeFolder).toHaveBeenCalledOnce();
        expect(panel.textContent).toContain("Code folder: game");
        expect(commitImport).not.toHaveBeenCalled();
        await press("Import");
        expect(commitImport).toHaveBeenCalledExactlyOnceWith(archivePreview, folder);
        expect(sheetButton("Import").disabled).toBe(true);
        expect(sheetButton("Close recent projects").disabled).toBe(true);
        expect(panel.textContent).toContain("Importing Moving day…");
        await act(async () => { finish(); await Promise.resolve(); });
        expect(container.querySelector("dialog")).toBeNull();
        expect(props.onRecentsOpenChange).toHaveBeenLastCalledWith(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-353: a folder without the code keeps the preview and says what to do; another folder then imports", async () => {
        const commitImport = vi.fn().mockRejectedValueOnce(new Error("PROJECT_GIT_ARCHIVE_COMMIT_MISSING")).mockResolvedValueOnce(undefined);
        const chooseCodeFolder = vi.fn().mockResolvedValueOnce({ selectionId: "workspace-selection:1", label: "old-clone" })
          .mockResolvedValueOnce(undefined).mockResolvedValueOnce({ selectionId: "workspace-selection:2", label: "game" });
        render({ projectArchive: archiveControls({ stageImport: vi.fn(async () => archivePreview), chooseCodeFolder, commitImport }) }); open();
        await press("Import a project file");
        await press("Choose the code folder");
        await press("Import");
        const alert = container.querySelector('.factory-recents__archive [role="alert"]');
        expect(alert?.textContent).toBe("Branch main in that folder doesn't have commit abc1234 yet. Pull the latest changes, then import again.");
        expect(container.textContent).toContain("Import Moving day?");
        expect(container.textContent).toContain("Code folder: old-clone");
        await press("Choose another folder");
        // A cancelled folder dialog keeps the folder chosen before.
        expect(container.textContent).toContain("Code folder: old-clone");
        await press("Choose another folder");
        expect(container.textContent).toContain("Code folder: game");
        expect(container.querySelector('.factory-recents__archive [role="alert"]')).toBeNull();
        await press("Import");
        expect(commitImport).toHaveBeenLastCalledWith(archivePreview, { selectionId: "workspace-selection:2", label: "game" });
        expect(container.querySelector("dialog")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-353: a file already here offers its project; Cancel forgets the preview; a refusal names what went wrong", async () => {
        const known = { ...archivePreview, project: { id: "beta", name: "Beta" }, blocked: "PROJECT_ARCHIVE_PROJECT_KNOWN" as const };
        const stageImport = vi.fn().mockResolvedValueOnce(known).mockResolvedValueOnce(archivePreview)
          .mockRejectedValueOnce(new Error("PROJECT_ARCHIVE_DIGEST_MISMATCH")).mockResolvedValueOnce(undefined);
        const discardImport = vi.fn(async () => undefined);
        const props = render({ projectArchive: archiveControls({ stageImport, discardImport }) }); open();
        await press("Import a project file");
        expect(container.querySelector(".factory-recents__archive")?.textContent).toContain("This project is already on this machine");
        expect(() => sheetButton("Import")).toThrow();
        await press("Open it");
        expect(props.onSelectProject).toHaveBeenCalledExactlyOnceWith("beta");
        expect(discardImport).toHaveBeenCalledExactlyOnceWith("project-import:1");
        open();
        await press("Import a project file");
        await press("Cancel");
        expect(discardImport).toHaveBeenCalledTimes(2);
        expect(container.querySelector(".factory-recents__archive")).toBeNull();
        await press("Import a project file");
        expect(container.querySelector('.factory-recents__archive [role="alert"]')?.textContent).toBe("This file is damaged, or was changed after it was exported.");
        await press("Choose a file");
        expect(container.querySelector(".factory-recents__archive")).toBeNull();
        expect(stageImport).toHaveBeenCalledTimes(4);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders real projected portraits and exact +N overflow with honest absent/empty states", () => {
        const agents = ["Maya", "Noah", "Ella"].map((name, i) => ({ id: `agent-${i}`, name, role: "Developer", color: "#7ea8ee" }));
        render({ projects: [
          { id: "alpha", name: "Alpha", attentionCount: 0, teamPreview: { agents, remainingAgentCount: 2 } },
          { id: "beta", name: "Beta", attentionCount: 0, teamPreview: { agents: [], remainingAgentCount: 0 } },
          { id: "gamma", name: "Gamma", attentionCount: 0 },
        ] }); open();
        expect(container.querySelectorAll(".factory-recents__portrait img")).toHaveLength(3);
        expect(container.querySelector(".factory-recents__team-size")?.textContent).toBe("5 agents");
        expect(sheetButton("Delete Beta").title).toBe("Delete Beta");
        expect(container.querySelector('[aria-label="Maya, Developer"]')).not.toBeNull();
        expect(container.querySelector('[aria-label="2 more agents"]')?.textContent).toBe("+2");
        expect(container.textContent).toContain("Build your team");
        expect(container.textContent).toContain("Team unavailable");
        expect(container.querySelectorAll(".factory-recents__delete")).toHaveLength(3);
        expect(container.querySelectorAll(".factory-recents__resume")).toHaveLength(3);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
  await assertUICase("UI-157: across projects the next decision comes first and only the original request opens", async () => {
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:12000", sessionAuthorization: "session" } as ConnectionBootstrap;
    const projects = Array.from({ length: 12 }, (_, i) => ({ id: "p" + i, name: "Project " + i, attentionCount: 0 }));
    const onOpen = vi.fn();
    const onResumeProject = vi.fn();
    const mock = vi.fn(async (url: URL, init: RequestInit) => {
      expect(init.method ?? "GET").toBe("GET");
      expect(init.cache).toBe("no-store");
      const projectId = url.pathname.split("/")[2];
      if (projectId === "p3") return new Response(null, { status: 503 });
      if (projectId === "p4") return Response.json({ projectId: "p5", paused: false, items: [] });
      return Response.json({ projectId, paused: projectId === "p1", items: projectId === "p1"
        ? [{ kind: "recovery", title: "Restore saved work", id: "task:a" }]
        : projectId === "p11" ? [{ kind: "question", id: "q2", title: "Ready to review?", deadline: new Date(Date.now() + 100_000).toISOString() }] : [] });
    });
    vi.stubGlobal("fetch", mock);
    await act(async () => root.render(<DecisionNavigation.Provider value={{ bootstrap, open: onOpen, target: undefined, clear: vi.fn() }}>
      <FactoryWorkspaceRail projects={projects} loadedProjectId="p0" screen="setup" workspaceLaunched={false} manager={undefined}
        onSelectProject={vi.fn()} onCreateProject={vi.fn()} onImportProject={vi.fn()} onShowSetup={vi.fn()}
        onShowSettings={vi.fn()} onSelectChannel={vi.fn()} onRecentsOpenChange={vi.fn()} onResumeProject={onResumeProject} />
    </DecisionNavigation.Provider>));
    expect(mock).not.toHaveBeenCalled();
    await act(async () => { button("Needs you").click(); await import("../DecisionInbox.js"); });
    const sheet = document.querySelector(".decision-inbox")!;
    expect(mock).toHaveBeenCalledTimes(12);
    expect(sheet.textContent).toContain("Couldn’t check Project 3, Project 4");
    expect(sheet.textContent).toContain("Project paused");
    const choices = sheet.querySelectorAll<HTMLButtonElement>("li button");
    expect(choices).toHaveLength(2);
    expect(choices[0]?.textContent).toContain("Ready to review?");
    act(() => choices[0]!.click());
    const focus = { projectId: "p11", kind: "question", id: "q2" } as const;
    expect(onOpen).toHaveBeenCalledWith(focus);
    expect(onResumeProject).not.toHaveBeenCalled();
    const questions = ["q1", "q2"].map(questionId => ({ questionId, messageId: questionId, question: "Question " + questionId, askedAt: new Date().toISOString() }));
    act(() => root.render(<ChatActionFlyout agents={[]} questions={questions} focusRequest={focus} />));
    expect(container.textContent).toContain("Question q2");
    act(() => root.render(<ChatActionFlyout agents={[]} questions={questions.slice(0, 1)} focusRequest={focus} />));
    expect(container.textContent).toContain("no longer waiting");
    expect(container.textContent).not.toContain("Question q1");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("UI-106/157: project search finds older entries and Enter only opens one result without resuming", async () => {
    const projects = Array.from({ length: 8 }, (_, index) => ({
      id: "project-" + index, name: "Project " + index, organization: "Sample", environment: "Local",
      dataClassification: "internal", definitionSchemaVersion: 1, team: { consultants: [] }, revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    const registry = { id: "projects:local", subjectId: "human", tenantId: "local", version: 2, projects };
    const onSelectProject = vi.fn(), onResumeProject = vi.fn();
    window.localStorage.setItem("orchestra.rail.recentProjectIds", JSON.stringify(["removed", "project-7"]));
    await act(async () => {
      root.render(<EmptyProjectWorkspace registry={registry} onSelectProject={onSelectProject} onResumeProject={onResumeProject}
        onCreateProject={vi.fn()} onImportProject={vi.fn()} onDeleteProject={vi.fn()} />);
    });
    expect([...container.querySelectorAll(".factory-empty-project__open")].map(el => el.textContent))
      .toEqual(["Project 7", "Project 0", "Project 1", "Project 2", "Project 3"]);
    const type = (input: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const key = (input: HTMLInputElement, name: string) => act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    });
    const landing = container.querySelector<HTMLInputElement>('main input[type="search"]')!;
    type(landing, " Project ");
    key(landing, "Enter");
    expect(onSelectProject).not.toHaveBeenCalled();
    type(landing, "pROJECT 6");
    key(landing, "Enter");
    expect(onSelectProject).toHaveBeenCalledExactlyOnceWith("project-6");
    key(landing, "Escape");
    expect(landing.value).toBe("");
    await act(async () => { await vi.dynamicImportSettled(); });
    act(() => button("See all 8 projects").click());
    const sheet = container.querySelector<HTMLInputElement>('dialog input[type="search"]')!;
    type(sheet, "missing");
    expect(container.querySelector("dialog")!.textContent).toContain("No projects match your search.");
    key(sheet, "Escape");
    expect(sheet.value).toBe("");
    type(sheet, "Project 5");
    act(() => sheetButton("Delete Project 5").click());
    expect(sheet.disabled).toBe(true);
    act(() => sheetButton("Cancel").click());
    key(sheet, "Enter");
    expect(onSelectProject).toHaveBeenLastCalledWith("project-5");
    expect(container.querySelector("dialog")).toBeNull();
    expect(onResumeProject).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

}, 120_000);
