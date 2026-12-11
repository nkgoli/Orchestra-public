// Verifies ADR-491's one Import…: it asks for a project file or a definition, and falls back to the definition review.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { ProjectArchiveControls } from "../../core/project-archive.js";
import { useProjectImport } from "../ProjectImportChooser.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: Root;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
};

const scenarioFixture1 = () => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); };

const archivePreview = {
  importId: "project-import:1", expiresAt: "2026-12-10T12:15:00.000Z", project: { id: "moving", name: "Moving day" },
  exportedAt: "2026-12-09T09:00:00.000Z", counts: { events: 120, tasks: 4, measurements: 9, files: 3, bytes: 4_096 },
  repository: { branch: "main", commit: "abc1234".padEnd(40, "0") },
  arrival: { checksTurnedOff: [], agentsNeedingSetup: [] },
};

/** Archive controls whose every call is recorded; tests replace the ones they script. */
function archiveControls(overrides: Partial<ProjectArchiveControls> = {}): ProjectArchiveControls {
  return { readiness: vi.fn(), exportProject: vi.fn(), stageImport: vi.fn(), chooseCodeFolder: vi.fn(), commitImport: vi.fn(),
    discardImport: vi.fn(async () => undefined), ...overrides };
}

/** An entry point that owns the chooser, as the File menu, the rail and the opening screen do. */
function Entry({ projectArchive, openDefinition, onOpenProject }: {
  readonly projectArchive: ProjectArchiveControls | undefined;
  readonly openDefinition: () => void;
  readonly onOpenProject: (projectId: string) => void;
}) {
  const projectImport = useProjectImport({ projectArchive, openDefinition, onOpenProject, knownProject: (projectId) => projectId === "beta" });
  return <>
    <button type="button" className="entry" onClick={projectImport.open}>Import…</button>
    {projectImport.chooser}
  </>;
}

function render(projectArchive: ProjectArchiveControls | undefined) {
  const props = { projectArchive, openDefinition: vi.fn(), onOpenProject: vi.fn() };
  act(() => root.render(<Entry {...props} />));
  return props;
}

const sheet = () => container.querySelector("dialog");

/** A choice by its accessible name, which is its label alone; its description is separate. */
function choice(name: string): HTMLButtonElement {
  const found = [...(sheet()?.querySelectorAll<HTMLButtonElement>(".factory-import-chooser__choice") ?? [])]
    .find((entry) => document.getElementById(entry.getAttribute("aria-labelledby") ?? "")?.textContent === name);
  if (found === undefined) throw new Error(`Missing choice: ${name}`);
  return found;
}

function sheetButton(name: string): HTMLButtonElement {
  const found = [...(sheet()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
    .find((entry) => entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name);
  if (found === undefined) throw new Error(`Missing sheet button: ${name}`);
  return found;
}

/** Click and let the archive flow's awaited steps settle. */
async function press(target: HTMLButtonElement) {
  await act(async () => { target.click(); await Promise.resolve(); });
}

const openImport = () => act(() => container.querySelector<HTMLButtonElement>(".entry")!.click());

it("UI-157/NFR-MNT-001: project-import-chooser scenario", async () => {
  await assertUICase("ADR-491: without native project-file dialogs, Import… opens the definition review itself", () => {
    const props = render(undefined);
    openImport();
    expect(props.openDefinition).toHaveBeenCalledOnce();
    expect(sheet()).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-491/ADR-353/UI-157: Import… asks which; Definition… opens the review and Project file… imports in the same sheet", async () => {
    let finish!: () => void;
    const commitImport = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const folder = { selectionId: "workspace-selection:1", label: "game" };
    const controls = archiveControls({ stageImport: vi.fn(async () => archivePreview), chooseCodeFolder: vi.fn(async () => folder), commitImport });
    const props = render(controls);
    openImport();
    expect(sheet()?.open).toBe(true);
    expect(sheet()?.querySelector("h2")?.textContent).toBe("Import a project");
    // Each choice says what it brings and how the project opens.
    const help = (name: string) => document.getElementById(choice(name).getAttribute("aria-describedby") ?? "")?.textContent;
    expect(help("Project file…")).toBe(
      "A whole project exported from Orchestra, with its chat, Tasks and plan. Its code comes from your Git clone. It opens paused.");
    expect(help("Definition…")).toBe("A project's name and settings, without history. It opens ready, like a new project.");
    expect(document.activeElement).toBe(choice("Project file…"));

    await press(choice("Definition…"));
    expect(sheet()).toBeNull();
    expect(props.openDefinition).toHaveBeenCalledOnce();
    expect(controls.stageImport).not.toHaveBeenCalled();

    openImport();
    await press(choice("Project file…"));
    expect(controls.stageImport).toHaveBeenCalledOnce();
    expect(sheet()?.textContent).toContain("Import Moving day?");
    expect(() => choice("Definition…")).toThrow();
    // Cancel forgets the staged preview and goes back to the choices.
    await press(sheetButton("Cancel"));
    expect(controls.discardImport).toHaveBeenCalledExactlyOnceWith("project-import:1");
    expect(choice("Definition…")).toBeDefined();

    await press(choice("Project file…"));
    await press(sheetButton("Choose the code folder"));
    expect(sheet()?.textContent).toContain("Code folder: game");
    await press(sheetButton("Import"));
    expect(commitImport).toHaveBeenCalledExactlyOnceWith(archivePreview, folder);
    // While the project arrives, the sheet stays.
    expect(sheetButton("Close import").disabled).toBe(true);
    await act(async () => { finish(); await Promise.resolve(); });
    expect(sheet()).toBeNull();
    expect(props.openDefinition).toHaveBeenCalledOnce();
    expect(props.onOpenProject).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-491/ADR-353: a file already here opens its project, and closing discards a staged preview", async () => {
    const known = { ...archivePreview, project: { id: "beta", name: "Beta" }, blocked: "PROJECT_ARCHIVE_PROJECT_KNOWN" as const };
    const stageImport = vi.fn().mockResolvedValueOnce(known).mockResolvedValueOnce(archivePreview);
    const controls = archiveControls({ stageImport });
    const props = render(controls);
    openImport();
    await press(choice("Project file…"));
    expect(sheet()?.textContent).toContain("This project is already on this machine");
    await press(sheetButton("Open it"));
    expect(props.onOpenProject).toHaveBeenCalledExactlyOnceWith("beta");
    expect(sheet()).toBeNull();
    expect(controls.discardImport).toHaveBeenCalledOnce();

    openImport();
    await press(choice("Project file…"));
    expect(sheet()?.textContent).toContain("Import Moving day?");
    await press(sheetButton("Close import"));
    expect(sheet()).toBeNull();
    expect(controls.discardImport).toHaveBeenCalledTimes(2);
    expect(controls.commitImport).not.toHaveBeenCalled();
    expect(props.openDefinition).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
});
