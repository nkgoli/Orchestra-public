/**
 * ADR-387/UI-176: Code mode's editor over the authorized workspace port. It edits a current file and saves it under the
 * fence of the bytes it opened, keeps line endings and byte-order marks, survives tab switches, offers Reload from disk
 * or Compare versions when the file changed, opens snapshots and unsafe files read-only, and sends Go to definition with the
 * name's place. The Code workspace asks before an edited tab closes and opens files, symbols and lines from Ctrl+P.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { isolateHistory, undo } from "@codemirror/commands";
import { projectWorkspaceFileTab, type WorkspaceTab } from "../../core/workspace-tabs.js";
import type { ProjectWorkspaceSearchResponse } from "../../core/project-workspace-files.js";
import { FakeProjectWorkspaceFiles } from "../../../../testkit/ui/fake-project-workspace-files.js";
import { CodeReviewContext } from "../code-review-context.js";
import { WorkspaceTabPane } from "../WorkspaceTabPane.js";
import ProjectCodeWorkspace from "../ProjectCodeWorkspace.js";
import ProjectCodeBrowser from "../ProjectCodeBrowser.js";
import { useWorkspaceSidebar } from "../use-workspace-sidebar.js";
import { CodeEditorSessions, type CodeDefinitionOutcome, type CodeDefinitionRequest } from "../code-editor-sessions.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
const fixtures = {
  before: [() => {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [async () => {
    await act(async () => root.unmount());
    container.remove();
    environment.IS_REACT_ACT_ENVIRONMENT = false;
  }],
};

const FOLDER = `folder:${"a".repeat(64)}`;
const COMMIT = "b".repeat(40);

/** The SHA-256 the service fences a file's bytes with. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Show tabs in Code mode's pane with one editor store, as the Code workspace does. */
function renderPane(input: {
  readonly files: FakeProjectWorkspaceFiles;
  readonly sessions: CodeEditorSessions;
  readonly tabs: readonly WorkspaceTab[];
  readonly active: WorkspaceTab;
  readonly onDefinition?: (request: CodeDefinitionRequest) => Promise<CodeDefinitionOutcome>;
  readonly onReferences?: (identifier: string) => void;
}): void {
  root.render(<WorkspaceTabPane presentation="code" projectId="project:one" projectName="One" tabs={input.tabs} activeTabId={input.active.id}
    workspaceFiles={input.files} editorSessions={input.sessions} onActivate={() => undefined} onClose={() => undefined} onOpenEvidence={() => undefined}
    {...(input.onDefinition === undefined ? {} : { onCodeDefinition: input.onDefinition })}
    {...(input.onReferences === undefined ? {} : { onCodeReferences: input.onReferences })} />);
}

/** The mounted editor once its chunk, file read and grammar have loaded. */
async function editor(): Promise<EditorView> {
  let view: EditorView | null = null;
  await vi.waitFor(async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    const element = container.querySelector<HTMLElement>(".cm-editor");
    view = element === null ? null : EditorView.findFromDOM(element);
    expect(view).not.toBeNull();
  }, { timeout: 5_000 });
  return view!;
}

/** Let pending reads, saves and renders finish. */
async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await act(async () => { await vi.dynamicImportSettled(); await new Promise((resolve) => setTimeout(resolve, 0)); });
}

/** Press a key in the editor, as CodeMirror's own key handling receives it. */
function press(view: EditorView, key: string, init: KeyboardEventInit = {}): void {
  act(() => { view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
}

/** Click a button by its visible text or accessible name. */
function click(name: string): void {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name);
  if (button === undefined) throw new Error(`No button named ${name}`);
  act(() => button.click());
}

const statusText = (): string => container.querySelector('[aria-label="Editor status"]')?.textContent ?? "";

/** A search reply in the service's shape. */
function searchReply(kind: ProjectWorkspaceSearchResponse["kind"], query: string, results: ProjectWorkspaceSearchResponse["results"],
  workspaceRevision = FOLDER): ProjectWorkspaceSearchResponse {
  return { workspaceRevision, kind, query, results, truncated: false, coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } };
}

/** The Code workspace with its sidebar state, for close, quick open and navigation. */
const harness: { sidebar?: ReturnType<typeof useWorkspaceSidebar> } = {};
function CodeHarness({ projectId, files }: { readonly projectId: string; readonly files: FakeProjectWorkspaceFiles }) {
  const sidebar = useWorkspaceSidebar(projectId, undefined, files);
  harness.sidebar = sidebar;
  return <ProjectCodeWorkspace projectId={projectId} projectName="One" visible files={sidebar.files} workspaceFiles={files} />;
}

/** The Code tree beside the Code workspace, sharing the sidebar's state as the rail does. */
function TreeHarness({ projectId, files }: { readonly projectId: string; readonly files: FakeProjectWorkspaceFiles }) {
  const sidebar = useWorkspaceSidebar(projectId, undefined, files);
  harness.sidebar = sidebar;
  const rail = sidebar.railProps;
  return <>
    <ProjectCodeBrowser projectId={projectId} projectName="One" active client={files} refreshKey={rail.projectFilesRefreshKey}
      expandedDirectories={rail.expandedDirectories} onExpandedDirectoriesChange={rail.onExpandedDirectoriesChange}
      onOpenFile={rail.onOpenProjectFile} fileEdited={rail.projectFileEdited}
      {...(rail.onCreateProjectFile === undefined ? {} : { onCreateFile: rail.onCreateProjectFile })}
      {...(rail.onDeleteProjectFile === undefined ? {} : { onDeleteFile: rail.onDeleteProjectFile })} />
    <ProjectCodeWorkspace projectId={projectId} projectName="One" visible files={sidebar.files} workspaceFiles={files} />
  </>;
}

/** The fake folder's listing, from its current files, as the folder view reads it. */
function folderListing(files: FakeProjectWorkspaceFiles, projectId: string) {
  return async ({ relativePath }: { readonly relativePath: string }) => {
    const prefix = relativePath === "" ? "" : `${relativePath}/`, names = new Map<string, "file" | "directory">();
    for (const path of files.currentFiles.keys()) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...rest] = path.slice(prefix.length).split("/");
      names.set(name!, rest.length > 0 ? "directory" : names.get(name!) ?? "file");
    }
    return { projectId, relativePath, workspaceRevision: FOLDER,
      entries: [...names].sort(([left], [right]) => left < right ? -1 : 1).map(([name, kind]) => ({ name, kind, relativePath: `${prefix}${name}` })) };
  };
}

/** Runs Code mode's editor cases in order. */
export async function verifyProjectCodeEditorContract(): Promise<void> {
  await assertUICase("ADR-387/UI-176: a current file edits and saves under the fence of the bytes it opened, and keeps its text and undo across tab switches", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    files.currentFiles.set("src/app.ts", { content: "const a = 1;\n", language: "typescript" });
    files.currentFiles.set("src/other.ts", { content: "export {};\n", language: "typescript" });
    const app = projectWorkspaceFileTab("src/app.ts", FOLDER), other = projectWorkspaceFileTab("src/other.ts", FOLDER);
    await act(async () => renderPane({ files, sessions, tabs: [app, other], active: app }));
    let view = await editor();
    expect(view.state.doc.toString()).toBe("const a = 1;\n");
    expect(files.currentFileRequests.map(({ relativePath }) => relativePath)).toEqual(["src/app.ts"]);
    expect(statusText()).toMatch(/Ln 1, Col 1.*Spaces: 2.*UTF-8.*LF.*TypeScript/su);
    expect(container.querySelector(".project-code-workspace__mode")?.textContent).toBe("Current files");
    expect(container.querySelector('[aria-label="Unsaved changes"]')).toBeNull();

    act(() => view.dispatch({ changes: { from: 12, insert: " // one" } }));
    expect(sessions.isDirty(app.id)).toBe(true);
    expect(container.querySelectorAll('[aria-label="Unsaved changes"]')).toHaveLength(1);
    expect(statusText()).toContain("Edited");
    press(view, "s", { ctrlKey: true });
    await vi.waitFor(() => expect(files.writeRequests).toHaveLength(1));
    expect(files.writeRequests[0]).toMatchObject({ projectId: "project:one", relativePath: "src/app.ts", content: "const a = 1; // one\n",
      expectedSha256: await sha256("const a = 1;\n") });
    await settle();
    expect(sessions.isDirty(app.id)).toBe(false);
    expect(container.querySelector('[aria-label="Unsaved changes"]')).toBeNull();
    expect(statusText()).toContain("Saved");

    // The next save is fenced by the bytes the last one wrote.
    act(() => view.dispatch({ changes: { from: 0, insert: "// two\n" } }));
    press(view, "s", { ctrlKey: true });
    await vi.waitFor(() => expect(files.writeRequests).toHaveLength(2));
    expect(files.writeRequests[1]?.expectedSha256).toBe(await sha256("const a = 1; // one\n"));
    await settle();

    // Another tab and back: the same text, cursor and undo history, read once.
    act(() => view.dispatch({ changes: { from: 0, insert: "/* three */" }, selection: { anchor: 3 }, annotations: isolateHistory.of("full") }));
    await act(async () => renderPane({ files, sessions, tabs: [app, other], active: other }));
    expect((await editor()).state.doc.toString()).toBe("export {};\n");
    await act(async () => renderPane({ files, sessions, tabs: [app, other], active: app }));
    view = await editor();
    expect(view.state.doc.toString()).toBe("/* three */// two\nconst a = 1; // one\n");
    expect(view.state.selection.main.head).toBe(3);
    expect(sessions.isDirty(app.id)).toBe(true);
    act(() => { undo(view); });
    expect(view.state.doc.toString()).toBe("// two\nconst a = 1; // one\n");
    expect(sessions.isDirty(app.id)).toBe(false);
    expect(files.currentFileRequests.filter(({ relativePath }) => relativePath === "src/app.ts")).toHaveLength(1);
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: CRLF and a byte-order mark are written back as they were read; a refused save says why in plain words", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    files.currentFiles.set("notes.txt", { content: "﻿one\r\ntwo\r\n", editing: { editable: true, lineSeparator: "\r\n", byteOrderMark: true } });
    const tab = projectWorkspaceFileTab("notes.txt", FOLDER);
    await act(async () => renderPane({ files, sessions, tabs: [tab], active: tab }));
    const view = await editor();
    expect(view.state.doc.toString()).toBe("one\ntwo\n");
    expect(statusText()).toMatch(/UTF-8 with BOM.*CRLF/su);
    act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "three\n" } }));
    files.commandFailure = "PROJECT_WORKSPACE_FILE_CREDENTIAL";
    press(view, "s", { ctrlKey: true });
    await vi.waitFor(() => expect(container.querySelector('.project-code-editor__notice[role="alert"]')?.textContent).toContain("looks like it contains a credential"));
    expect(sessions.isDirty(tab.id)).toBe(true);
    click("Dismiss");
    expect(container.querySelector(".project-code-editor__notice")).toBeNull();
    press(view, "s", { ctrlKey: true });
    await vi.waitFor(() => expect(files.writeRequests).toHaveLength(2));
    expect(files.writeRequests[1]?.content).toBe("﻿one\r\ntwo\r\nthree\r\n");
    expect(files.writeRequests[1]?.expectedSha256).toBe(await sha256("﻿one\r\ntwo\r\n"));
    await settle();
    expect(sessions.isDirty(tab.id)).toBe(false);
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: when the file changed on disk, only the reviewed version can be overwritten, and Reload from disk is one undoable change", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    files.currentFiles.set("app.js", { content: "let a;\n", language: "javascript" });
    const tab = projectWorkspaceFileTab("app.js", FOLDER);
    await act(async () => renderPane({ files, sessions, tabs: [tab], active: tab }));
    const view = await editor();
    act(() => view.dispatch({ changes: { from: 0, insert: "// mine\n" } }));
    files.currentFiles.set("app.js", { content: "let agent;\n", language: "javascript" });
    press(view, "s", { ctrlKey: true });
    await vi.waitFor(() => expect(container.querySelector(".project-code-editor__notice.is-warning")?.textContent).toContain("changed on disk"));
    expect(files.currentFiles.get("app.js")?.content).toBe("let agent;\n");
    click("Compare versions");
    await settle();
    expect(container.querySelector('dialog [aria-label="On disk"] mark')?.textContent).toBe("let agent;\n");
    expect(container.querySelector('dialog [aria-label="Your draft"] mark')?.textContent).toBe("// mine\n");
    click("Save my draft");
    await vi.waitFor(() => expect(files.writeRequests).toHaveLength(2));
    expect(files.writeRequests[1]).toMatchObject({ content: "// mine\nlet a;\n", expectedSha256: await sha256("let agent;\n") });
    await settle();
    expect(files.currentFiles.get("app.js")?.content).toBe("// mine\nlet a;\n");
    expect(container.querySelector(".project-code-editor__notice.is-warning")).toBeNull();

    act(() => view.dispatch({ changes: { from: 0, insert: "// again\n" } }));
    files.currentFiles.set("app.js", { content: "let theirs;\n", language: "javascript" });
    press(view, "s", { ctrlKey: true });
    await vi.waitFor(() => expect(container.querySelector(".project-code-editor__notice.is-warning")).not.toBeNull());
    click("Compare versions");
    await settle();
    click("Reload from disk");
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("let theirs;\n"));
    await settle();
    expect(sessions.isDirty(tab.id)).toBe(false);
    expect(container.querySelector(".project-code-editor__notice.is-warning")).toBeNull();
    act(() => { undo(view); });
    expect(view.state.doc.toString()).toBe("// again\n// mine\nlet a;\n");
    expect(sessions.isDirty(tab.id)).toBe(true);
  }, fixtures, 20_000);

  const editedLastLine = "one // edit", appended = "one\nrun();\n";
  for (const [scenario, draft, disk, suggestion] of [
    ["when the draft removed the final newline", editedLastLine, appended, undefined],
    ["when the disk version removed the final newline", appended, editedLastLine, undefined],
    ["with the final newline preserved", editedLastLine + "\n", appended, editedLastLine + "\nrun();\n"],
  ] as const) {
    await assertUICase("UI-176: appending a line " + scenario, async () => {
      const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
      const tab = projectWorkspaceFileTab("notes.txt", FOLDER);
      files.currentFiles.set("notes.txt", { content: "one\n" });
      await act(async () => renderPane({ files, sessions, tabs: [tab], active: tab }));
      const view = await editor();
      act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: draft } }));
      files.currentFiles.set("notes.txt", { content: disk });
      press(view, "s", { ctrlKey: true });
      await settle();
      click("Compare versions");
      await settle();
      click("Combine changes");
      expect(container.querySelector<HTMLTextAreaElement>("dialog textarea")?.value).toBe(suggestion ?? draft);
      expect(container.querySelector("dialog")?.textContent).toContain(suggestion ? "Check the suggested combination" : "Check both versions");
      expect(files.currentFiles.get("notes.txt")?.content).toBe(disk);
      expect(files.writeRequests).toHaveLength(1);
    }, fixtures, 20_000);
  }

  await assertUICase("UI-176: a changed comparison requires review again, keeps the combined draft and never writes a partial file", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    const tab = projectWorkspaceFileTab("notes.txt", FOLDER);
    files.currentFiles.set("notes.txt", { content: "one\ntwo\nthree\n" });
    await act(async () => renderPane({ files, sessions, tabs: [tab], active: tab }));
    const view = await editor();
    act(() => view.dispatch({ changes: { from: 0, to: 3, insert: "mine" } }));
    files.currentFiles.set("notes.txt", { content: "one\ntwo\ntheirs\n" });
    press(view, "s", { ctrlKey: true });
    await settle();
    click("Compare versions");
    await settle();
    click("Combine changes");
    expect(container.querySelector("dialog textarea")?.textContent).toBe("mine\ntwo\ntheirs\n");
    const area = container.querySelector("dialog textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "mine\nmanual\ntheirs\n");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    files.currentFiles.set("notes.txt", { content: "one\ntwo\nnewer\n" });
    click("Save combined draft");
    await settle();
    expect(container.querySelector("dialog [role=alert]")?.textContent).toContain("changed again");
    expect(container.querySelector("dialog textarea")?.textContent).toBe("mine\nmanual\ntheirs\n");
    expect(container.querySelector('dialog [aria-label="On disk"]')?.textContent).toContain("newer");
    expect(files.writeRequests).toHaveLength(1);
    expect(view.state.doc.toString()).toBe("mine\ntwo\nthree\n");
    click("Save combined draft");
    await settle();
    expect(files.writeRequests).toHaveLength(1);
    expect(files.currentFiles.get("notes.txt")?.content).toBe("one\ntwo\nnewer\n");
    click("Check again");
    await settle();
    expect(container.querySelector<HTMLButtonElement>(".code-compare__save")?.disabled).toBe(true);
    click("Combine with latest");
    expect(container.querySelector('dialog [aria-label="Previous combination"]')?.textContent).toBe("mine\nmanual\ntheirs\n");
    expect(container.querySelector("dialog textarea")?.textContent).toBe("mine\ntwo\nnewer\n");
    click("Save combined draft");
    await settle();
    expect(files.writeRequests[1]).toMatchObject({ content: "mine\ntwo\nnewer\n", expectedSha256: await sha256("one\ntwo\nnewer\n") });
    act(() => { undo(view); });
    expect(view.state.doc.toString()).toBe("mine\ntwo\nthree\n");
    files.currentFiles.set("notes.txt", { content: "only partial", editing: { editable: false, reason: "truncated" } });
    press(view, "s", { ctrlKey: true });
    await settle();
    click("Compare versions");
    await settle();
    expect(container.querySelector("dialog")?.textContent).not.toMatch(/Save my draft|Reload from disk/u);
    click("Cancel");
    expect(view.state.doc.toString()).toBe("mine\ntwo\nthree\n");
    expect(files.writeRequests).toHaveLength(3);
  }, fixtures, 20_000);

  await assertUICase("UI-176: comments on saved selections recheck the file before sending and never include its contents", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    const tab = projectWorkspaceFileTab("study.txt", FOLDER);
    const content = "hidden text\nother line\n";
    files.currentFiles.set("study.txt", { content });
    const send = vi.fn(async (_message: string) => true);
    await act(async () => root.render(<CodeReviewContext.Provider value={{ projectId: "project:one", send,
      open: vi.fn(), changes: [], drafts: new Map() }}>
      <WorkspaceTabPane presentation="code" projectId="project:one" projectName="One" tabs={[tab]} activeTabId={tab.id}
        workspaceFiles={files} editorSessions={sessions} onActivate={() => undefined} onClose={() => undefined} onOpenEvidence={() => undefined} />
    </CodeReviewContext.Provider>));
    const view = await editor();
    act(() => view.dispatch({ selection: { anchor: 0, head: content.length } }));
    click("Comment on selection");
    const area = container.querySelector("dialog textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Explain this section");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click("Add note");
    click("Review 1 note");
    files.currentFiles.set("study.txt", { content: "someone else's edit" });
    click("Send review");
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(container.querySelector("dialog")?.textContent).toContain("file version");
    files.currentFiles.set("study.txt", { content });
    click("Send review");
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0][0];
    expect(text).toContain("Explain this section");
    expect(text).toContain("study.txt");
    expect(text).toContain("lines 1–2");
    expect(text).toContain(await sha256(content));
    expect(text).not.toContain("hidden text");
  }, fixtures, 20_000);

  await assertUICase("UI-176: recreating a missing file cannot overwrite a file that returned during comparison", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    const tab = projectWorkspaceFileTab("study.txt", FOLDER);
    files.currentFiles.set("study.txt", { content: "text" });
    await act(async () => renderPane({ files, sessions, tabs: [tab], active: tab }));
    const view = await editor();
    act(() => view.dispatch({ changes: { from: 0, insert: "new " } }));
    files.currentFiles.delete("study.txt");
    press(view, "s", { ctrlKey: true });
    await settle();
    click("Compare versions");
    await settle();
    files.currentFiles.set("study.txt", { content: "restored" });
    click("Recreate file");
    await settle();
    expect(files.currentFiles.get("study.txt")?.content).toBe("restored");
    expect(container.querySelector("dialog [role=alert]")?.textContent).toContain("changed again");
    expect(files.writeRequests).toHaveLength(1);
    files.currentFiles.delete("study.txt");
    click("Check again");
    await settle();
    click("Recreate file");
    await settle();
    expect(files.writeRequests[1]).toMatchObject({ content: "new text", expectedSha256: null });
    expect(sessions.isDirty(tab.id)).toBe(false);
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: Git snapshots, mixed line endings and shortened large files open read-only and say why; Ctrl+S writes nothing", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    files.fileHandler = async ({ relativePath }) => ({ relativePath, content: "const old = true;\n", mediaType: "text/plain", language: "typescript",
      byteLength: 18, truncated: false });
    files.currentFiles.set("mixed.txt", { content: "a\r\nb\n", editing: { editable: false, reason: "lineEndings" } });
    files.currentFiles.set("large.log", { content: "x".repeat(64), editing: { editable: false, reason: "truncated" } });
    const snapshot = projectWorkspaceFileTab("src/old.ts", COMMIT), mixed = projectWorkspaceFileTab("mixed.txt", FOLDER),
      large = projectWorkspaceFileTab("large.log", FOLDER);
    const tabs = [snapshot, mixed, large];
    for (const [tab, reason] of [[snapshot, "Read-only: Git snapshot"], [mixed, "Read-only: mixed line endings"], [large, "Read-only: too large to edit here"]] as const) {
      await act(async () => renderPane({ files, sessions, tabs, active: tab }));
      const view = await editor();
      await vi.waitFor(() => expect(statusText()).toContain(reason));
      expect(view.state.readOnly).toBe(true);
      expect(view.contentDOM.getAttribute("aria-readonly")).toBe("true");
      press(view, "s", { ctrlKey: true });
    }
    expect(files.fileRequests.map(({ workspaceRevision }) => workspaceRevision)).toEqual([COMMIT]);
    expect(container.querySelector(".project-code-workspace__mode")?.textContent).toBe("Current files");
    await act(async () => renderPane({ files, sessions, tabs, active: snapshot }));
    expect(container.querySelector(".project-code-workspace__mode")?.textContent).toBe(`Read-only · ${COMMIT.slice(0, 8)}`);
    await settle();
    expect(files.writeRequests).toHaveLength(0);
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: F12 asks for the definition of the name under the cursor with its line and column, Shift+F12 lists its references", async () => {
    const files = new FakeProjectWorkspaceFiles(), sessions = new CodeEditorSessions();
    files.currentFiles.set("src/total.ts", { content: "const total = sum(1, 2);\n", language: "typescript" });
    const tab = projectWorkspaceFileTab("src/total.ts", FOLDER);
    const onDefinition = vi.fn(async (_request: CodeDefinitionRequest): Promise<CodeDefinitionOutcome> => "none");
    const onReferences = vi.fn();
    await act(async () => renderPane({ files, sessions, tabs: [tab], active: tab, onDefinition, onReferences }));
    const view = await editor();
    act(() => view.dispatch({ selection: { anchor: 16 } }));
    press(view, "F12");
    expect(onDefinition).toHaveBeenCalledWith({ identifier: "sum", line: 1, column: 15, relativePath: "src/total.ts", workspaceRevision: FOLDER });
    await vi.waitFor(() => expect(container.querySelector('.project-code-editor__notice[role="status"]')?.textContent).toBe("No definition found for sum.Dismiss"));
    press(view, "F12", { shiftKey: true });
    expect(onReferences).toHaveBeenCalledWith("sum");
    act(() => view.dispatch({ selection: { anchor: 13 } }));
    onDefinition.mockClear();
    press(view, "F12");
    expect(onDefinition).not.toHaveBeenCalled();
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: an edited tab never closes without a choice: Cancel keeps it, Save writes then closes, Don't save drops the edits", async () => {
    const files = new FakeProjectWorkspaceFiles();
    for (const name of ["a.ts", "b.ts", "c.ts"]) files.currentFiles.set(name, { content: `// ${name}\n`, language: "typescript" });
    await act(async () => root.render(<CodeHarness projectId="project:close" files={files} />));
    const sidebar = () => harness.sidebar!;
    for (const name of ["a.ts", "b.ts", "c.ts"]) {
      act(() => sidebar().files.openProjectFile(name, FOLDER));
      const view = await editor();
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`// ${name}\n`));
      act(() => view.dispatch({ changes: { from: 0, insert: "edited " } }));
    }
    expect(sidebar().files.tabs).toHaveLength(3);
    click("Close c.ts");
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("Save your changes to c.ts before closing?");
    click("Cancel");
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(sidebar().files.tabs).toHaveLength(3);
    click("Close c.ts");
    click("Save");
    await vi.waitFor(() => expect(sidebar().files.tabs).toHaveLength(2));
    expect(files.writeRequests.map(({ relativePath, content }) => [relativePath, content])).toEqual([["c.ts", "edited // c.ts\n"]]);
    click("Close b.ts");
    click("Don’t save");
    expect(sidebar().files.tabs.map(({ title }) => title)).toEqual(["a.ts"]);
    expect(sidebar().files.editorSessions.get(projectWorkspaceFileTab("b.ts", FOLDER).id)).toBeUndefined();
    expect(files.writeRequests).toHaveLength(1);
    // A save the folder refuses keeps the tab and says why.
    files.commandFailure = "PROJECT_WORKSPACE_FILE_BUSY";
    click("Close a.ts");
    click("Save");
    await vi.waitFor(() => expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("Another program is using this file"));
    expect(sidebar().files.tabs).toHaveLength(1);
    click("Cancel");
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: New file creates an empty current file and opens it; Delete asks first, says when edits are lost and closes the file", async () => {
    const files = new FakeProjectWorkspaceFiles();
    files.currentFiles.set("README.md", { content: "# One\n" });
    files.currentFiles.set("src/app.ts", { content: "export const app = 1;\n", language: "typescript" });
    Object.assign(files, { listFolderDirectory: vi.fn(folderListing(files, "project:tree")) });
    await act(async () => root.render(<TreeHarness projectId="project:tree" files={files} />));
    const row = (name: string) => container.querySelector<HTMLElement>(`[role="treeitem"][aria-label="${name}"]`);
    await vi.waitFor(() => expect(row("README.md")).not.toBeNull());
    const sidebar = () => harness.sidebar!;
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="New file name"]')!;

    click("New file");
    expect(document.activeElement).toBe(field());
    act(() => { field().value = "../outside.ts"; });
    click("Create");
    expect(container.querySelector('.project-code-browser__notice[role="alert"]')?.textContent).toBe("That isn’t a file name Code mode can use.");
    act(() => { field().value = "src/util.ts"; });
    click("Create");
    await vi.waitFor(() => expect(sidebar().files.activeTabId).toBe(projectWorkspaceFileTab("src/util.ts", FOLDER).id));
    expect(files.writeRequests.map(({ relativePath, content, expectedSha256 }) => [relativePath, content, expectedSha256])).toEqual([["src/util.ts", "", null]]);
    expect((await editor()).state.doc.toString()).toBe("");
    await vi.waitFor(() => expect(row("util.ts")).not.toBeNull());
    expect(container.querySelector('input[aria-label="New file name"]')).toBeNull();
    click("New file in src");
    expect(field().value).toBe("src/");
    act(() => { field().value = "README.md"; });
    click("Create");
    await vi.waitFor(() => expect(container.querySelector('.project-code-browser__notice[role="alert"]')?.textContent).toBe("A file with that name already exists."));
    click("Cancel");

    // An open, edited file: the question says its edits go too, and the fence is the bytes the editor opened.
    await act(async () => row("app.ts")!.click());
    const view = await editor();
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("export const app = 1;\n"));
    act(() => view.dispatch({ changes: { from: 0, insert: "// edited\n" } }));
    click("Delete app.ts");
    expect(container.querySelector('.project-code-browser__confirm[role="alertdialog"]')?.textContent)
      .toContain("Delete src/app.ts from the project folder? Its unsaved edits are lost too.");
    click("Delete");
    await vi.waitFor(() => expect(files.deleteRequests).toHaveLength(1));
    expect(files.deleteRequests[0]).toMatchObject({ relativePath: "src/app.ts", expectedSha256: await sha256("export const app = 1;\n") });
    await vi.waitFor(() => expect(sidebar().files.tabs.map(({ title }) => title)).toEqual(["util.ts"]));
    expect(sidebar().files.editorSessions.get(projectWorkspaceFileTab("src/app.ts", FOLDER).id)).toBeUndefined();
    expect(files.currentFiles.has("src/app.ts")).toBe(false);
    await vi.waitFor(() => expect(row("app.ts")).toBeNull());

    // A file that is not open is fenced by the bytes on disk; a refusal stays beside the question.
    files.commandFailure = "PROJECT_WORKSPACE_FILE_BUSY";
    // The tree redraws its rows after the delete; the row's own Delete shows once it has.
    await vi.waitFor(() => click("Delete README.md"));
    expect(container.querySelector('.project-code-browser__confirm')?.textContent).not.toContain("unsaved edits");
    click("Delete");
    await vi.waitFor(() => expect(container.querySelector('.project-code-browser__notice[role="alert"]')?.textContent)
      .toBe("Another program is using this file. Close it there and try again."));
    expect(files.currentFiles.has("README.md")).toBe(true);
    click("Delete");
    await vi.waitFor(() => expect(files.currentFiles.has("README.md")).toBe(false));
    expect(files.deleteRequests.at(-1)).toMatchObject({ relativePath: "README.md", expectedSha256: await sha256("# One\n") });
  }, fixtures, 20_000);

  await assertUICase("ADR-387/UI-176: Ctrl+P opens files by name, # finds declarations and : goes to a line; F12 opens one definition or lists several", async () => {
    const files = new FakeProjectWorkspaceFiles();
    files.currentFiles.set("src/main.ts", { content: "import { render } from \"./render\";\nrender();\n", language: "typescript" });
    files.currentFiles.set("src/render.ts", { content: "// render\nexport function render() {}\n", language: "typescript" });
    files.searchHandler = async ({ kind, query, site }) => {
      if (kind === "files") return searchReply(kind, query, [{ kind: "file", relativePath: "src/render.ts", name: "render.ts" }]);
      if (kind === "definitions" && site === undefined) return searchReply(kind, query, [{ kind: "definition", relativePath: "src/render.ts",
        name: "render", line: 2, column: 17, snippet: "export function render() {}", resolution: "syntax" }]);
      if (kind === "definitions" && query === "render") return searchReply(kind, query, [{ kind: "definition", relativePath: "src/render.ts",
        name: "render", line: 2, column: 17, snippet: "export function render() {}", resolution: "semantic" }]);
      return searchReply(kind, query, [
        { kind: "definition", relativePath: "src/a.ts", name: query, line: 1, column: 7, snippet: `const ${query} = 1;`, resolution: "syntax" },
        { kind: "definition", relativePath: "src/b.ts", name: query, line: 3, column: 7, snippet: `const ${query} = 2;`, resolution: "syntax" },
      ]);
    };
    await act(async () => root.render(<CodeHarness projectId="project:quick" files={files} />));
    const sidebar = () => harness.sidebar!;
    act(() => sidebar().files.openProjectFile("src/main.ts", FOLDER));
    let view = await editor();
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain("render();"));

    const input = () => container.querySelector<HTMLInputElement>('[role="dialog"][aria-label="Quick open"] input')!;
    const type = (text: string) => act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input(), text);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = () => act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(input());
    expect([...container.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(["main.tssrc/main.ts"]);
    type("rend");
    await vi.waitFor(() => expect(container.querySelector('[role="option"]')?.textContent).toBe("render.tssrc/render.ts"));
    expect(files.searchRequests.at(-1)).toMatchObject({ kind: "files", query: "rend" });
    enter();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(sidebar().files.activeTabId).toBe(projectWorkspaceFileTab("src/render.ts", FOLDER).id);

    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true, cancelable: true })); });
    type(":2:8");
    expect(container.querySelector('[role="option"]')?.textContent).toBe("Go to line 2, column 8src/render.ts");
    enter();
    view = await editor();
    await vi.waitFor(() => expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from + 7));

    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true, cancelable: true })); });
    type("#rend");
    await vi.waitFor(() => expect(container.querySelector('[role="option"]')?.textContent).toBe("rendersrc/render.ts:2"));
    expect(files.searchRequests.at(-1)).toMatchObject({ kind: "definitions", query: "rend" });
    expect(files.searchRequests.at(-1)?.site).toBeUndefined();
    act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // F12 on main.ts's call opens the one declaration it names.
    act(() => sidebar().files.activate(projectWorkspaceFileTab("src/main.ts", FOLDER).id));
    view = await editor();
    act(() => { view.focus(); view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 2 } }); });
    press(view, "F12");
    await vi.waitFor(() => expect(sidebar().files.activeTabId).toBe(projectWorkspaceFileTab("src/render.ts", FOLDER).id));
    expect(files.searchRequests.at(-1)).toMatchObject({ kind: "definitions", query: "render",
      site: { relativePath: "src/main.ts", line: 2, column: 1 } });
    view = await editor();
    await vi.waitFor(() => expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from + 16));

    // Several declarations list in the search tab, with the site kept.
    act(() => { view.dispatch({ changes: { from: 0, insert: "total;\n" }, selection: { anchor: 1 } }); });
    press(view, "F12");
    await vi.waitFor(() => expect(container.querySelector('[aria-label="Definitions search results"]')).not.toBeNull());
    expect(sidebar().files.activeTabId).toBe("project-code:search");
    await vi.waitFor(() => expect(container.querySelectorAll(".project-code-search__list li")).toHaveLength(2));
    expect(files.searchRequests.at(-1)).toMatchObject({ kind: "definitions", query: "total", site: { relativePath: "src/render.ts", line: 1, column: 1 } });
  }, fixtures, 20_000);
}
