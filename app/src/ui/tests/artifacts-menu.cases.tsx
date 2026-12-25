/**
 * Checks ADR-407: the menu bar's Artifacts menu, with the flow's artifacts once each at their latest version under the steps
 * that make them, each opening where its step draws it, and the catalog's other types with their counts read when it opens;
 * a type's list in a dialog with its search, media kind and pages (ADR-316 step 2); an opened artifact read as Markdown,
 * text, files or an image; and the client that reads them. Run by the workspace tab pane scenario (P10TEST-01).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ProjectArtifactEntry } from "@orchestra/schemas/wire/artifacts";
import { ApplicationMenuBar } from "../ApplicationMenuBar.js";
import { useArtifactsMenu, type ArtifactOpeners } from "../ArtifactsMenu.js";
import ProjectArtifactList, { type ArtifactFolder } from "../ProjectArtifactList.js";
import { createProjectWorkspaceFilesClient } from "../../client/project-workspace-files.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { FakeProjectWorkspaceFiles } from "../../../../testkit/ui/fake-project-workspace-files.js";
import { browserTab, linkedDocumentTab } from "../../core/workspace-tabs.js";
import { useWorkspaceTabs } from "../use-workspace-tabs.js";
import { WorkspaceTabPane } from "../WorkspaceTabPane.js";

let container: HTMLDivElement;
let root: Root;

const fixtures = {
  before: [() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); }],
};

/** Lets the reads and the lazily loaded views settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) await act(async () => { await Promise.resolve(); });
}

/** One catalog entry, as the service lists it. */
function entry(id: string, type: ProjectArtifactEntry["type"], title: string, extra: Partial<ProjectArtifactEntry> = {}): ProjectArtifactEntry {
  return { id, type, title, version: 1, savedBy: "agent", savedAt: "2026-10-06T10:00:00.000Z", cite: `Artifacts/${id}`, ...extra };
}

const hex = (digit: string) => digit.repeat(64);
const brief = entry(`input:${hex("a")}`, "input", "brief.md", { mediaType: "text/markdown", byteLength: 40, savedBy: "human", summary: "What the app is for" });
const home = entry(`input:${hex("b")}`, "input", "home.png", { mediaType: "image/png", byteLength: 4, savedBy: "human" });
const archive = entry(`input:${hex("c")}`, "input", "assets.zip", { mediaType: "application/zip", byteLength: 900, savedBy: "human" });
const ideas = entry("diagram:ideas", "design", "Product ideas", { mediaType: "application/json", version: 3 });
const emberfall = entry("design:emberfall", "design", "Emberfall screens", { mediaType: "application/json", version: 2, summary: "Title and HUD" });
const market = entry("report:memory:market", "research", "Rental market research", { mediaType: "text/markdown", version: 2 });
const landing = entry("deliverable:task-7", "deliverable", "Landing page", { version: 2, files: 2, workItemId: "task-7" });

/** A catalog of every kind, with what each reads as. */
function catalog(): FakeProjectWorkspaceFiles {
  const client = new FakeProjectWorkspaceFiles();
  client.artifacts = [landing, market, emberfall, ideas, archive, home, brief];
  const png = { kind: "media" as const, relativePath: home.id, mediaType: "image/png" as const, bytes: new Uint8Array([137, 80, 78, 71]), byteLength: 4, truncated: false as const };
  client.artifactReads = new Map<string, never>([
    [brief.id, { artifact: brief, content: "# Brief\n\nA **rental** app." }],
    [home.id, png],
    [archive.id, { artifact: archive, note: "A application/zip file of 900 bytes." }],
    [market.id, { artifact: market, content: `Renters want **pets** allowed.\n\n${"More findings. ".repeat(80)}The end.`, truncated: true }],
    [landing.id, { artifact: landing, files: ["guide.md", "cover.png"] }],
    [`${landing.id}#guide.md`, { artifact: landing, path: "guide.md", content: "## Guide", mediaType: "text/markdown" }],
    [`${landing.id}#cover.png`, { ...png, relativePath: "cover.png" }],
  ] as never);
  return client;
}

type Work = NonNullable<ProjectCockpitProjection["workHierarchy"]>;

/** The work view's artifacts, newest first: a flowchart, a mind map and an architecture diagram, two designs, and the plan. */
function work(): Work {
  const saved = { savedAt: "2026-10-14T10:00:00.000Z", savedBy: "agent" as const };
  return {
    asOfPosition: "7", truncated: false, items: [],
    diagrams: [
      { name: "checkout", kind: "flowchart", title: "Checkout flow", revision: 2, ...saved },
      { name: "ideas", kind: "mindmap", title: "Product ideas", revision: 3, ...saved },
      { name: "system", kind: "architecture", title: "System overview", revision: 1, ...saved },
    ],
    designs: [{ name: "emberfall", title: "Emberfall screens", screens: 6, revision: 2, ...saved }, { name: "settings", title: "Settings", screens: 1, revision: 1, ...saved }],
    plan: { version: 4 } as Work["plan"],
    flow: { current: "plan", mindmap: { mindMaps: 1 }, design: { designs: 2, screens: 7 }, plan: { state: "draft", phases: 4 }, code: { state: "notStarted" } },
  } as Work;
}

/** Where the flow's artifacts open, recorded; the plan's phases were left on the Board layout. */
const openers = () => ({ startPlan: vi.fn(), openDesign: vi.fn(), phases: vi.fn(() => "board" as const) }) satisfies ArtifactOpeners;

/** Chat-style opens use the same scoped readers and panel tabs as the cockpit. */
function ReportLinks({ client, projectId = "project:one", web }: { readonly client: FakeProjectWorkspaceFiles; readonly projectId?: string; readonly web?: (href: string) => void }) {
  const tabs = useWorkspaceTabs(projectId);
  const openWeb = web === undefined ? undefined : (href: string) => { web(href); tabs.open(browserTab(href)); };
  const artifacts = useArtifactsMenu(projectId, undefined, client, undefined, openWeb, (target) => tabs.open(linkedDocumentTab(target)));
  return <ApplicationMenuBar extra={artifacts}>
    <button onClick={() => artifacts.openArtifact?.({ id: market.id })}>Open report</button>
    <button onClick={() => artifacts.openArtifact?.({ id: landing.id })}>Watch delivery</button>
    <button onClick={() => artifacts.openArtifact?.({ id: landing.id, path: "guide.md" })}>Open delivered file</button>
    <button onClick={() => artifacts.openSavedFile?.(SAVED_REPORT)}>Open saved file</button>
    {tabs.activeTabId !== undefined && <WorkspaceTabPane projectId={projectId} tabs={tabs.tabs} activeTabId={tabs.activeTabId}
      workspaceFiles={client} onActivate={tabs.activate} onClose={tabs.close} onOpenEvidence={() => undefined} documentLinks={{
        ...(openWeb === undefined ? {} : { onOpenLink: openWeb }),
        ...(artifacts.openArtifact === undefined ? {} : { onOpenArtifact: artifacts.openArtifact }),
        ...(artifacts.openSavedFile === undefined ? {} : { onOpenSavedFile: artifacts.openSavedFile }),
      }} />}
  </ApplicationMenuBar>;
}
const SAVED_REPORT = "C:/Users/test/.orchestra/workspaces/autonomous/aaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb/local-01234567-89ab-4cde-8fab-0123456789ab/evidence/example-report/REPORT.md";
const savedReport = { relativePath: "evidence/example-report/REPORT.md", content: "# Saved Task report\n\nThe **two examples** are here.",
  mediaType: "text/markdown", language: "markdown", byteLength: new TextEncoder().encode("# Saved Task report\n\nThe **two examples** are here.").byteLength, truncated: false };

/** The menu bar with one project's Artifacts menu, as the workspace composes it. */
function MenuBar({ view, client, open, onOpenChange }: {
  readonly view: Work | undefined;
  readonly client?: FakeProjectWorkspaceFiles;
  readonly open?: ArtifactOpeners;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const artifacts = useArtifactsMenu("project:one", view, client, open);
  return <ApplicationMenuBar extra={artifacts} {...(onOpenChange === undefined ? {} : { onOpenChange })}><p>Workspace</p></ApplicationMenuBar>;
}

const menubar = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menubar"] > button')];
const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
const items = () => [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
/** An item's name: its label where it has one, else its words. */
const name = (item: HTMLElement) => item.getAttribute("aria-label") ?? item.textContent;
/** Each group the open menu lists, with its items' names. */
const groups = () => [...menu()!.querySelectorAll<HTMLElement>('[role="group"]')]
  .map((group) => [group.getAttribute("aria-label"), [...group.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(name)]);

/** Opens the Artifacts menu from the menu bar and lets its counts settle. */
async function openMenu(): Promise<void> {
  await act(async () => menubar().find(({ textContent }) => textContent === "Artifacts")!.click());
  await settle();
}

/** Chooses the open menu's item with this name. */
async function choose(label: string): Promise<void> {
  await act(async () => items().find((item) => name(item) === label)!.click());
  await settle();
}

/** The list dialog and the preview, which open on the document's body. */
const list = () => document.querySelector<HTMLDialogElement>("dialog.project-artifacts");
const preview = () => document.querySelector<HTMLDialogElement>("dialog.project-artifacts__preview");
/** The titles the list shows, in order. */
const titles = () => [...list()!.querySelectorAll(".project-artifacts__title")].map(({ textContent }) => textContent);

/** Clicks the button in a scope whose text is exactly the given label. */
async function click(label: string, scope: ParentNode): Promise<void> {
  await act(async () => { [...scope.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!.click(); });
  await settle();
}

/** Opens the listed artifact with this title. */
async function open(title: string): Promise<void> {
  await act(async () => { [...list()!.querySelectorAll<HTMLButtonElement>(".project-artifacts__entry")].find((button) =>
    button.querySelector(".project-artifacts__title")?.textContent === title)!.click(); });
  await settle();
}

const INPUTS: ArtifactFolder = { type: "input", label: "Inputs", holds: "Files you sent in the conversation" };
const RESEARCH: ArtifactFolder = { type: "research", label: "Research", holds: "Research and discussion reports" };
const ASSETS: ArtifactFolder = { type: "asset", label: "Assets", holds: "Media the product uses" };
const DELIVERABLES: ArtifactFolder = { type: "deliverable", label: "Deliverables", holds: "Finished work the Tasks delivered" };

/** Runs the Artifacts menu's and lists' cases in order. */
export async function verifyArtifactsMenuContract(): Promise<void> {
  await assertUICase("P10REPORTPANE-01/UI-120/173: saved reports and delivered files open in the panel on click", async () => {
    const client = catalog(), web = vi.fn();
    const full = { ...market, title: "Full report", sha256: hex("e") };
    client.artifactReads = new Map([...client.artifactReads, [market.id, { artifact: market, content: `# Comment drafts\n\n[Full report](Reports/${hex("e")}.md)` }],
      [`report-file:${hex("e")}`, { artifact: full, content: "# Full report\n\n[Target thread](https://example.com/thread)" }]]);
    await act(async () => root.render(<ReportLinks client={client} web={web} />));
    expect(client.artifactReadRequests).toHaveLength(0);
    expect(client.artifactListRequests).toHaveLength(0);
    await click("Open report", container); await act(async () => { await vi.dynamicImportSettled(); }); await settle();
    const preview = () => container.querySelector<HTMLElement>("aside.workspace-tabs .workspace-document")!;
    expect(preview().textContent).toContain("Comment drafts");
    expect(document.querySelector("dialog.project-artifacts__preview")).toBeNull();
    expect(client.artifactReadRequests.map(({ id }) => id)).toEqual([market.id]);
    await vi.waitFor(() => {
      const link = [...preview().querySelectorAll<HTMLButtonElement>("button.conversation-markdown__link")]
        .find(({ textContent }) => textContent === "Full report");
      expect(link).toBeDefined();
      expect(link?.disabled).toBe(false);
    }, { timeout: 5_000 });
    await click("Full report", preview()); await settle();
    expect(preview().textContent).toContain("Target thread");
    expect(client.artifactReadRequests.map(({ id }) => id)).toEqual([market.id, `report-file:${hex("e")}`]);
    expect(client.artifactListRequests).toHaveLength(0);
    await vi.waitFor(() => {
      const link = [...preview().querySelectorAll<HTMLButtonElement>("button.conversation-markdown__link")]
        .find(({ textContent }) => textContent === "Target thread");
      expect(link).toBeDefined();
      expect(link?.disabled).toBe(false);
    }, { timeout: 5_000 });
    await click("Target thread", preview());
    expect(web).toHaveBeenCalledWith("https://example.com/thread");
    expect(preview()).toBeNull();
    await click("Open delivered file", container);
    await settle();
    expect(preview().textContent).toContain("Guide");
    expect(client.artifactReadRequests.at(-1)).toMatchObject({ projectId: "project:one", id: landing.id, path: "guide.md" });
    await click("All files", preview());
    await settle();
    expect(client.artifactReadRequests.at(-1)).toMatchObject({ id: landing.id });
    expect(preview().querySelector(".project-artifacts__files")?.textContent).toContain("guide.md");
    await click("guide.md", preview());
    expect(container.querySelectorAll('[role="tab"][title="guide.md"]')).toHaveLength(1);
  }, fixtures);
  await assertUICase("UI-120/173: packed HTML stays inert and does not mount a megabyte in a single wrapped line", async () => {
    const client = catalog(), path = "snow-globe.html";
    const content = '<!doctype html>\n<img src="data:image/png;base64,' + "A".repeat(1_037_432);
    client.artifactReads = new Map([...client.artifactReads,
      [landing.id, { artifact: landing, files: [path] }],
      [`${landing.id}#${path}`, { artifact: landing, path, content, mediaType: "text/html", truncated: true }],
    ]);
    await act(async () => root.render(<ProjectArtifactList projectId="project:one" client={client} folder={DELIVERABLES} onClose={vi.fn()} />));
    await settle();
    await open("Landing page");
    await click(path, preview()!);
    const dialog = preview()!;
    expect(dialog.querySelector("img, iframe, script")).toBeNull();
    expect(dialog.textContent).toContain("Only the beginning is shown.");
    expect(dialog.textContent!.length).toBeLessThan(5000);
    expect(dialog.querySelector("pre")?.textContent).toContain("<!doctype html>");
    await click("Next", dialog);
    expect(dialog.querySelector("pre")?.textContent).toBe("A".repeat(4096));
    await click("Previous", dialog);
    expect(dialog.querySelector("pre")?.textContent).toContain("<!doctype html>");
    await click("All files", dialog);
    expect(dialog.querySelector("pre")).toBeNull();
    expect(client.artifactReadRequests.filter((request) => request.path === path)).toHaveLength(1);
  }, fixtures);
  await assertUICase("UI-120/173: saved reports page at line and character limits without parsing partial links", async () => {
    const client = catalog();
    const lines = "[Link](https://example.com)\r\n".repeat(400);
    const body = ("x".repeat(2999) + "\n").repeat(8);
    const content = lines + body + "End of file";
    client.linkedFiles.set(`project:one\0${SAVED_REPORT}`, { ...savedReport, content, byteLength: content.length });
    await act(async () => root.render(<ReportLinks client={client} />));
    await click("Open saved file", container); await act(async () => { await vi.dynamicImportSettled(); }); await settle();
    const pane = container.querySelector<HTMLElement>("aside.workspace-tabs .workspace-document")!;
    expect(pane.querySelector(".conversation-markdown__link")).toBeNull();
    expect(pane.querySelector("pre")?.textContent).toBe(lines);
    await click("Next", pane);
    expect(pane.querySelector("pre")?.textContent).toBe(body);
    await click("Next", pane);
    expect(pane.querySelector("pre")?.textContent).toBe("End of file");
    expect(client.linkedFileRequests).toHaveLength(1);
  }, fixtures);
  await assertUICase("UI-160/173: an exact single MP4 opens from the chat link without an extra file picker", async () => {
    const create = vi.fn(() => "blob:single-video"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    const client = catalog(), path = "How it works.MP4";
    client.artifactReads = new Map([...client.artifactReads,
      [landing.id, { artifact: { ...landing, files: 1 }, files: [path] }],
      [`${landing.id}#${path}`, { kind: "media", relativePath: path, mediaType: "video/mp4", bytes: new Uint8Array([1, 2, 3]), byteLength: 3, truncated: false }],
    ]);
    await act(async () => root.render(<ReportLinks client={client} />));
    expect(client.artifactMediaRequests).toHaveLength(0);
    await click("Watch delivery", container);
    await act(async () => { await vi.dynamicImportSettled(); });
    await settle();
    const preview = container.querySelector<HTMLElement>("aside.workspace-tabs .workspace-document")!;
    expect(preview.querySelector(".project-artifacts__files")).toBeNull();
    expect(preview.querySelector("h2")?.textContent).toBe(path);
    expect(client.artifactReadRequests).toHaveLength(1);
    expect(client.artifactMediaRequests).toHaveLength(1);
    expect(client.artifactMediaRequests[0]).toMatchObject({ projectId: "project:one", id: landing.id, path });
    const video = preview.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:single-video");
    expect(video.controls).toBe(true);
    expect(video.autoplay).toBe(false);
  }, fixtures);
  await assertUICase("UI-160/173: a video bundle opens the player alongside its complete file list", async () => {
    const create = vi.fn(() => "blob:video-bundle"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    const client = catalog(), path = "videos/example/video.mp4", story = "videos/example/storyboard.json";
    const files = ["videos/example/captions.vtt", story, path];
    const artifact = { ...landing, files: files.length };
    client.artifactReads = new Map([...client.artifactReads,
      [landing.id, { artifact, files }],
      [`${landing.id}#${story}`, { artifact, path: story, content: "Scene titles", mediaType: "application/json" }],
      [`${landing.id}#${path}`, { kind: "media", relativePath: path, mediaType: "video/mp4", bytes: new Uint8Array([1, 2, 3]), byteLength: 3, truncated: false }],
    ]);
    await act(async () => root.render(<ReportLinks client={client} />));
    await click("Watch delivery", container);
    await act(async () => { await vi.dynamicImportSettled(); });
    await settle();
    const preview = () => container.querySelector<HTMLElement>("aside.workspace-tabs .workspace-document")!;
    expect(preview().querySelector("video")?.getAttribute("src")).toBe("blob:video-bundle");
    const disclosure = preview().querySelector("summary")!;
    expect(disclosure.textContent).toBe("All files");
    act(() => disclosure.click());
    expect([...preview().querySelectorAll(".project-artifacts__files button")].map(button => button.textContent)).toEqual(files);
    await click(story, preview());
    expect(preview().textContent).toContain("Scene titles");
    expect(client.artifactMediaRequests).toHaveLength(1);
    expect(revoke).toHaveBeenCalledWith("blob:video-bundle");
  }, fixtures);
  await assertUICase("UI-160/173: a truncated delivery with one visible MP4 still offers the file picker", async () => {
    const client = catalog(), path = "video.mp4";
    client.artifactReads = new Map([...client.artifactReads,
      [landing.id, { artifact: landing, files: [path], filesOmitted: 1 }],
    ]);
    await act(async () => root.render(<ReportLinks client={client} />));
    await click("Watch delivery", container);
    await act(async () => { await vi.dynamicImportSettled(); });
    await settle();
    expect(container.querySelector(".project-artifacts__files")?.textContent).toContain(path);
    expect(client.artifactMediaRequests).toHaveLength(0);
  }, fixtures);
  await assertUICase("UI-160/173: a selected delivered video plays only from a revocable blob in the right panel", async () => {
    const create = vi.fn((_blob: Blob) => "blob:submitted-mp4"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    const client = catalog(), path = "videos/clip/video.mp4";
    client.artifactReads = new Map([...client.artifactReads,
      [landing.id, { artifact: landing, files: [path, "videos/clip/captions.vtt"] }],
      [`${landing.id}#${path}`, { kind: "media", relativePath: path, mediaType: "video/mp4", bytes: new Uint8Array([1, 2, 3]), byteLength: 3, truncated: false }],
    ]);
    await act(async () => root.render(<ReportLinks client={client} />));
    await click("Open delivered file", container);
    await settle();
    const preview = () => container.querySelector<HTMLElement>("aside.workspace-tabs .workspace-document")!;
    await click("All files", preview());
    await settle();
    expect(client.artifactMediaRequests).toHaveLength(0);
    await click(path, preview());
    await act(async () => { await vi.dynamicImportSettled(); });
    await settle();
    expect(client.artifactMediaRequests).toHaveLength(1);
    expect(client.artifactMediaRequests[0]).toMatchObject({ projectId: "project:one", id: landing.id, path });
    const video = preview().querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:submitted-mp4");
    expect(video.getAttribute("aria-label")).toBe(path);
    expect(video.controls).toBe(true);
    expect(video.autoplay).toBe(false);
    expect(video.preload).toBe("metadata");
    expect(create.mock.calls[0]?.[0]).toMatchObject({ type: "video/mp4", size: 3 });
    await click("All files", preview());
    await settle();
    expect(video.hasAttribute("src")).toBe(false);
    expect(pause).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith("blob:submitted-mp4");
    await click(path, preview());
    await settle();
    await act(async () => { preview().querySelector("video")!.dispatchEvent(new Event("error")); });
    expect(preview().querySelector('[role="alert"]')?.textContent).toContain("unsupported codec");
    expect(revoke).toHaveBeenCalledTimes(2);
  }, fixtures);
  await assertUICase("P10REPORTLINKS-01/UI-121/173: failed saved-file reads retry and project changes retire pending content", async () => {
    const client = catalog();
    client.linkedFileHandler = async () => { throw new Error("unavailable"); };
    await act(async () => root.render(<ReportLinks client={client} />));
    expect(client.linkedFileRequests).toHaveLength(0);
    await click("Open saved file", container); await act(async () => { await vi.dynamicImportSettled(); }); await settle();
    const preview = () => container.querySelector<HTMLElement>("aside.workspace-tabs .workspace-document")!;
    expect(preview().querySelector('[role="alert"]')?.textContent).toContain("Couldn’t open this file");
    delete client.linkedFileHandler;
    client.linkedFiles.set(`project:one\0${SAVED_REPORT}`, savedReport);
    await click("Retry", preview());
    expect(preview().querySelector("strong")?.textContent).toBe("two examples");
    expect(client.linkedFileRequests.map(({ projectId, reference }) => [projectId, reference])).toEqual([
      ["project:one", SAVED_REPORT], ["project:one", SAVED_REPORT],
    ]);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close REPORT.md"]')!.click());
    let finish: ((value: typeof savedReport) => void) | undefined;
    client.linkedFileHandler = () => new Promise(resolve => { finish = resolve; });
    await click("Open saved file", container);
    const oldSignal = client.linkedFileRequests.at(-1)!.signal;
    await act(async () => root.render(<ReportLinks client={client} projectId="project:two" />));
    expect(oldSignal.aborted).toBe(true);
    expect(preview()).toBeNull();
    await act(async () => finish!({ ...savedReport, content: "Must not enter the next project" }));
    expect(document.body.textContent).not.toContain("Must not enter the next project");
  }, fixtures);
  await assertUICase("ADR-407/UI-173: the menu bar's Artifacts menu lists the flow's artifacts once each, at their latest version, under the steps that make them, and each opens where its step draws it", async () => {
    const client = catalog();
    const go = openers();
    await act(async () => root.render(<MenuBar view={work()} client={client} open={go} />));
    // Artifacts sits after View, and nothing is read before it opens.
    expect(menubar().map(({ textContent }) => textContent)).toEqual(["File", "Edit", "View", "Artifacts", "Help"]);
    expect(client.artifactListRequests).toEqual([]);
    // Alt+A opens it; the catalog's other types that hold something follow the flow's artifacts, with their counts.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", altKey: true })); });
    await settle();
    expect(menu()?.getAttribute("aria-label")).toBe("Artifacts");
    expect(groups()).toEqual([
      ["Mind map", ["Product ideas"]],
      ["Design", ["Emberfall screens, 6 screens", "Settings, 1 screen"]],
      ["Plan", ["Plan, Draft · 4 phases", "Checkout flow, Flowchart", "System overview, Architecture"]],
      ["Other artifacts", ["Inputs, 3 artifacts", "Research, 1 artifact", "Deliverables, 1 artifact"]],
    ]);
    expect(menu()?.querySelector('[role="separator"]')).not.toBeNull();
    expect(client.artifactListRequests.map(({ type }) => type)).toEqual([undefined]);
    // The keyboard starts on the first artifact, and the menu names no revisions.
    expect(name(document.activeElement as HTMLElement)).toBe("Product ideas");
    expect(menu()?.textContent).not.toMatch(/revision|version/iu);
    // A mind map opens the Mind map step with it chosen, and the menu closes.
    await choose("Product ideas");
    expect(go.startPlan).toHaveBeenLastCalledWith("mindmap", { kind: "mindmap", name: "ideas" });
    expect(menu()).toBeNull();
    // A design opens Design mode on it, the plan its phases in the layout they were left in, and a diagram its own tab.
    await openMenu();
    await choose("Emberfall screens, 6 screens");
    expect(go.openDesign).toHaveBeenCalledWith("emberfall");
    await openMenu();
    await choose("Plan, Draft · 4 phases");
    expect(go.startPlan).toHaveBeenLastCalledWith("board");
    await openMenu();
    await choose("System overview, Architecture");
    expect(go.startPlan).toHaveBeenLastCalledWith("architecture", { kind: "architecture", name: "system" });
    // Each opening reads the counts again.
    expect(client.artifactListRequests.map(({ type }) => type)).toEqual([undefined, undefined, undefined, undefined]);
  }, fixtures);

  await assertUICase("ADR-407: without the Agent the flow's artifacts are unavailable; counts that cannot be read say so and Try again reads them; a project with nothing says so", async () => {
    const client = catalog();
    client.failingArtifacts.add("list:all");
    await act(async () => root.render(<MenuBar view={work()} client={client} />));
    await openMenu();
    // The flow's artifacts still show, unavailable as the rail's steps are; only Try again can be chosen.
    expect(groups().map(([label]) => label)).toEqual(["Mind map", "Design", "Plan"]);
    expect(items().filter(({ disabled }) => !disabled).map(name)).toEqual(["Try again"]);
    expect(menu()?.textContent).toContain("Couldn’t load the other artifacts");
    client.failingArtifacts.delete("list:all");
    await choose("Try again");
    expect(menu()).not.toBeNull();
    expect(groups().at(-1)).toEqual(["Other artifacts", ["Inputs, 3 artifacts", "Research, 1 artifact", "Deliverables, 1 artifact"]]);
    // A project with nothing yet says so.
    await act(async () => root.render(<span />));
    await act(async () => root.render(<MenuBar view={{ asOfPosition: "1", truncated: false, items: [] } as Work} client={new FakeProjectWorkspaceFiles()} open={openers()} />));
    await openMenu();
    expect(items().map((item) => [name(item), item.disabled])).toEqual([["No artifacts yet", true]]);
    // Where the catalog cannot be read, the menu lists the flow's artifacts alone.
    await act(async () => root.render(<span />));
    await act(async () => root.render(<MenuBar view={work()} open={openers()} />));
    await openMenu();
    expect(groups().map(([label]) => label)).toEqual(["Mind map", "Design", "Plan"]);
    expect(menu()?.querySelector('[role="separator"]')).toBeNull();
  }, fixtures);

  await assertUICase("ADR-407/UI-173: a type chosen from the menu opens its list in a dialog that counts as open, so the native views step aside and no menu opens behind it", async () => {
    const client = catalog();
    const onOpenChange = vi.fn();
    await act(async () => root.render(<MenuBar view={work()} client={client} open={openers()} onOpenChange={onOpenChange} />));
    await openMenu();
    await choose("Inputs, 3 artifacts");
    expect(menu()).toBeNull();
    expect(list()?.getAttribute("aria-label")).toBe("Inputs");
    expect(list()?.querySelector("header p")?.textContent).toBe("Files you sent in the conversation");
    expect(container.contains(list())).toBe(false);
    expect(titles()).toEqual(["assets.zip", "home.png", "brief.md"]);
    expect(client.artifactListRequests.at(-1)).toMatchObject({ type: "input" });
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", altKey: true })); });
    expect(menu()).toBeNull();
    await act(async () => list()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(list()).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  }, fixtures);

  await assertUICase("ADR-407/ADR-316 step 2/UI-173: a type's list shows each artifact once with who saved it, when and its version; search and a media kind narrow it on the service's side, and More reads the next page", async () => {
    const client = catalog();
    client.artifactPage = 2;
    await act(async () => root.render(<ProjectArtifactList projectId="project:one" client={client} folder={INPUTS} onClose={vi.fn()} />));
    await settle();
    expect(list()?.querySelector("h2")?.textContent).toBe("Inputs");
    expect(titles()).toEqual(["assets.zip", "home.png"]);
    expect(list()!.querySelector(".project-artifacts__meta")?.textContent).toMatch(/^You · .+ · version 1$/u);
    await click("More…", list()!);
    expect(titles()).toEqual(["assets.zip", "home.png", "brief.md"]);
    expect(client.artifactListRequests.at(-1)).toMatchObject({ type: "input", after: home.id });
    expect(list()!.querySelector(".project-artifacts__summary")?.textContent).toBe("What the app is for");
    expect([...list()!.querySelectorAll("button")].some(({ textContent }) => textContent === "More…")).toBe(false);
    const search = list()!.querySelector<HTMLInputElement>('input[aria-label="Search inputs"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, " brief ");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    expect(client.artifactListRequests.at(-1)).toMatchObject({ type: "input", text: "brief" });
    expect(client.artifactListRequests.at(-1)?.after).toBeUndefined();
    expect(titles()).toEqual(["brief.md"]);
    const kind = list()!.querySelector<HTMLSelectElement>('select[aria-label="Kind of inputs"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(kind, "image");
      kind.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(client.artifactListRequests.at(-1)).toMatchObject({ type: "input", text: "brief", media: "image" });
    expect(list()?.textContent).toContain("No inputs match.");
    // A deliverable says how many files it holds; a type with nothing says so.
    await act(async () => root.render(<ProjectArtifactList key="deliverables" projectId="project:one" client={client} folder={DELIVERABLES} onClose={vi.fn()} />));
    await settle();
    expect(list()!.querySelector(".project-artifacts__meta")?.textContent).toMatch(/^Agent · .+ · version 2 · 2 files$/u);
    await act(async () => root.render(<ProjectArtifactList key="assets" projectId="project:one" client={client} folder={ASSETS} onClose={vi.fn()} />));
    await settle();
    expect(list()?.textContent).toContain("No assets yet.");
    // A list that cannot be read says so, and Retry reads it again.
    client.failingArtifacts.add("list:research");
    await act(async () => root.render(<ProjectArtifactList key="research" projectId="project:one" client={client} folder={RESEARCH} onClose={vi.fn()} />));
    await settle();
    expect(list()?.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t load Research. Retry");
    client.failingArtifacts.delete("list:research");
    await click("Retry", list()!);
    expect(titles()).toEqual(["Rental market research"]);
  }, fixtures);

  await assertUICase("ADR-316 step 2/UI-173/UI-123: an artifact opens above its list as Markdown, text, an image, a note or a deliverable's files, and closing it returns to the list", async () => {
    vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:artifact"; static revokeObjectURL = vi.fn(); });
    // The media view and the Markdown parser load lazily; loading them first lets a preview settle within the test's turns.
    await Promise.all([import("../WorkspaceMediaView.js"), import("react-markdown"), import("remark-gfm")]);
    const client = catalog();
    const onClose = vi.fn();
    await act(async () => root.render(<ProjectArtifactList projectId="project:one" client={client} folder={INPUTS} onClose={onClose} />));
    await settle();
    // A Markdown Input reads as Markdown, in a dialog above the list.
    await open("brief.md");
    expect(preview()?.querySelector("h2")?.textContent).toBe("brief.md");
    expect(preview()?.querySelector("strong")?.textContent).toBe("rental");
    expect(client.artifactReadRequests.at(-1)).toMatchObject({ projectId: "project:one", id: brief.id });
    // Escape closes the preview alone; the list stays.
    await act(async () => { preview()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(preview()).toBeNull();
    expect(list()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // An image previews as itself, read as media, never as text.
    await open("home.png");
    expect(client.artifactMediaRequests.at(-1)).toMatchObject({ id: home.id });
    expect(preview()?.querySelector("img")?.getAttribute("src")).toBe("blob:artifact");
    expect(preview()?.querySelector("img")?.getAttribute("alt")).toBe("home.png");
    await act(async () => preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await open("assets.zip");
    expect(preview()?.textContent).toContain("This file can’t be previewed here.");
    expect(preview()?.textContent).not.toContain("900 bytes");
    await act(async () => preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    // A read that fails says so, and Retry reads it again.
    client.failingArtifacts.add(brief.id);
    await open("brief.md");
    expect(preview()?.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t open this artifact. Retry");
    client.failingArtifacts.delete(brief.id);
    await click("Retry", preview()!);
    expect(preview()?.querySelector("strong")?.textContent).toBe("rental");
    // A report reads as Markdown, whole, with no Read more, and says when only its beginning is shown.
    await act(async () => root.render(<ProjectArtifactList key="research" projectId="project:one" client={client} folder={RESEARCH} onClose={onClose} />));
    await settle();
    await open("Rental market research");
    expect(preview()?.querySelector("strong")?.textContent).toBe("pets");
    expect(preview()?.textContent).toContain("The end.");
    expect(preview()?.textContent).not.toContain("Read more");
    expect(preview()?.textContent).toContain("Only the beginning is shown.");
    // Large reports stay inert and every character remains accessible across page boundaries.
    await act(async () => preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    const longReport = `**Long**\n${"x".repeat(4095)}🐕${"x".repeat(21_000)}\nThe very end.`;
    client.artifactReads = new Map([...client.artifactReads, [market.id, { artifact: market, content: longReport }]]);
    await open("Rental market research");
    const pages = [preview()!.querySelector("pre")!.textContent!];
    expect(pages[0]).toBe(`**Long**\n${"x".repeat(4095)}`);
    for (let page = 2; page <= 7; page++) {
      await click("Next", preview()!);
      pages.push(preview()!.querySelector("pre")!.textContent!);
    }
    expect(pages.join("")).toBe(longReport);
    expect(preview()?.querySelector("strong")).toBeNull();
    expect(preview()?.textContent).not.toContain("Content shortened");
    // A deliverable opens on its files; one opens in place, as Markdown or as an image, and All files goes back.
    await act(async () => root.render(<ProjectArtifactList key="deliverables" projectId="project:one" client={client} folder={DELIVERABLES} onClose={onClose} />));
    await settle();
    await open("Landing page");
    expect([...preview()!.querySelectorAll(".project-artifacts__files button")].map(({ textContent }) => textContent)).toEqual(["guide.md", "cover.png"]);
    await click("guide.md", preview()!);
    expect(client.artifactReadRequests.at(-1)).toMatchObject({ id: landing.id, path: "guide.md" });
    expect(preview()?.querySelector("h2")?.textContent).toBe("guide.md");
    expect(preview()?.querySelector("h2 + p")?.textContent).toBe("Landing page");
    // Markdown headings draw one level below the dialog's own heading.
    expect(preview()?.querySelector("h3")?.textContent).toBe("Guide");
    await click("All files", preview()!);
    await click("cover.png", preview()!);
    expect(client.artifactMediaRequests.at(-1)).toMatchObject({ id: landing.id, path: "cover.png" });
    expect(preview()?.querySelector("img")?.getAttribute("alt")).toBe("cover.png");
    // Escape on the list closes it.
    await act(async () => preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await act(async () => { list()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(onClose).toHaveBeenCalledOnce();
  }, fixtures);

  await assertUICase("ADR-316 step 2/UI-173/UI-123: the client reads the artifact routes with the session and checks every page, read and preview it gets", async () => {
    const requests: { readonly url: URL; readonly init: RequestInit | undefined }[] = [];
    let reply: () => Response = () => new Response(null, { status: 404 });
    const files = createProjectWorkspaceFilesClient({ serviceBaseUrl: "http://127.0.0.1:47231/", sessionAuthorization: "x".repeat(48), contractVersion: "1",
      serviceVersion: "test", instanceId: "instance:one" }, vi.fn<typeof fetch>(async (input, init) => { requests.push({ url: new URL(String(input)), init }); return reply(); }));
    const signal = new AbortController().signal;
    const page = { artifacts: [home, brief], counts: { input: 2, design: 0, research: 0, asset: 0, deliverable: 0, evidence: 0 } };
    reply = () => Response.json(page);
    expect(await files.listArtifacts!({ projectId: "project:one", type: "input", text: "brief", media: "document", after: archive.id, signal })).toEqual(page);
    expect(requests.at(-1)!.url.pathname).toBe("/projects/project%3Aone/artifacts");
    expect(Object.fromEntries(requests.at(-1)!.url.searchParams)).toEqual({ type: "input", text: "brief", media: "document", after: archive.id });
    expect(new Headers(requests.at(-1)!.init?.headers).get("X-Orchestra-Session")).toBe("x".repeat(48));
    // A page of another type than asked for, or one the wire refuses, is not drawn.
    await expect(files.listArtifacts!({ projectId: "project:one", type: "design", signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    reply = () => Response.json({ ...page, artifacts: [brief, brief] });
    await expect(files.listArtifacts!({ projectId: "project:one", signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    // A read must be of the artifact asked for, and one file's read names its path.
    reply = () => Response.json({ artifact: landing, path: "docs/guide.md", content: "# Guide", mediaType: "text/markdown" });
    expect((await files.readArtifact!({ projectId: "project:one", id: landing.id, path: "docs/guide.md", signal })).content).toBe("# Guide");
    expect(requests.at(-1)!.url.pathname).toBe("/projects/project%3Aone/artifacts/read");
    expect(Object.fromEntries(requests.at(-1)!.url.searchParams)).toEqual({ id: landing.id, path: "docs/guide.md" });
    await expect(files.readArtifact!({ projectId: "project:one", id: brief.id, signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    // MP4s come from explicit deliverable paths only. Inputs and other file types cannot supply video.
    const video = { projectId: "project:one", id: landing.id, path: "videos/clip/video.mp4", signal };
    reply = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "video/mp4" } });
    expect((await files.readArtifactMedia!(video)).mediaType).toBe("video/mp4");
    expect(new Headers(requests.at(-1)!.init?.headers).get("Accept")).toBe("video/mp4");
    await expect(files.readArtifactMedia!({ projectId: "project:one", id: home.id, signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    await expect(files.readArtifactMedia!({ ...video, path: "cover.png" })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    // Other previews take only image or PDF bytes, of the type the service names.
    reply = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
    await expect(files.readArtifactMedia!(video)).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    const media = await files.readArtifactMedia!({ projectId: "project:one", id: home.id, signal });
    expect([media.mediaType, media.byteLength, media.relativePath]).toEqual(["image/png", 4, home.id]);
    expect(requests.at(-1)!.url.pathname).toBe("/projects/project%3Aone/artifacts/media");
    for (const refused of [() => new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
      () => new Response("<h1>x</h1>", { headers: { "Content-Type": "text/html" } }), () => new Response(new Uint8Array(), { headers: { "Content-Type": "image/png" } })]) {
      reply = refused;
      await expect(files.readArtifactMedia!({ projectId: "project:one", id: home.id, signal })).rejects.toThrow("PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
  }, fixtures);
}
