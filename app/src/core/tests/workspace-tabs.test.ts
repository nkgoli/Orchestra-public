/** Checks tab identity across source, revision, candidate and path changes, plus bounded navigation and directory inputs. */

import { it, expect } from "vitest";
import {
  browserTab,
  gitChangesTab,

  newBrowserTab,
  canvasTab,
  closeWorkspaceTab,
  fileTab,
  projectWorkspaceFileTab,
  focusOrAppendTab,
  outputRelativePath,
  PROJECT_CODE_SEARCH_TAB,
  WORK_HIERARCHY_TAB,
} from "../workspace-tabs.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { gitChangeFixture } from "../../../../testkit/ui/fake-project-git-changes.js";
import { validateGitChangeReferences } from "@orchestra/schemas/wire/records";
import { projectRelativePath, sanitizeExpandedProjectDirectories, validateProjectWorkspaceDirectory } from "../project-workspace-files.js";

it("UI-157/NFR-MNT-001: workspace-tabs scenario", async () => {
  await assertUICase("UI-159/160: project code search has one stable central-pane tab", () => {
    expect(PROJECT_CODE_SEARCH_TAB).toEqual({ id: "project-code:search", kind: "search", title: "Search" });
    expect(focusOrAppendTab([PROJECT_CODE_SEARCH_TAB], PROJECT_CODE_SEARCH_TAB).tabs).toEqual([PROJECT_CODE_SEARCH_TAB]);
  }, { before: [], after: [] });

  await assertUICase("UI-159/160/UI-131: exact Git candidate tabs and typed metadata preserve revision, path case and status authority", () => {
    const change = gitChangeFixture(), full = gitChangesTab(change);
    expect(full).toMatchObject({ kind: "diff", source: "projectGit", candidateId: change.candidateId,
      baseCommit: change.baseCommit, commitSha: change.commitSha });
    expect(gitChangesTab(change).id).toBe(full.id);
    expect(gitChangesTab(change, "src/App.ts").id).not.toBe(gitChangesTab(change, "src/app.ts").id);
    expect(gitChangesTab(change, "src/App.ts").id).not.toBe(full.id);
    expect(gitChangesTab({ ...change, baseCommit: "c".repeat(40) }).id).not.toBe(full.id);
    expect(gitChangesTab({ ...change, candidateId: "candidate:other" }).id).not.toBe(full.id);
    for (const path of ["../secret", "/abs", "C:/private", ".git/config", "src/../file", "src//file", "src\\file"]) {

      expect(() => gitChangesTab(change, path)).toThrow();
    }

    expect(() => validateGitChangeReferences([change])).not.toThrow();

    expect(() => validateGitChangeReferences([change, change])).toThrow();

    expect(() => validateGitChangeReferences(Array.from({ length: 513 }, (_, i) => ({ ...change, sourceMessageId: `message:${i}` })))).toThrow();
    for (const update of [{ status: "done" }, { status: "blocked" }, { status: "integrated", blockedReason: "targetConflict" },
      { commitSha: "HEAD" }, { baseCommit: "a".repeat(64) }, { sourceMessageId: "../other" }, { branch: "../../other" },
      { statusRecordedAt: "invalid" }, { narrative: "Merged!" }]) {

      expect(() => validateGitChangeReferences([{ ...change, ...update }])).toThrow();
    }

    expect(() => validateGitChangeReferences([{ ...change, status: "blocked", blockedReason: "targetConflict" }])).not.toThrow();
  }, { before: [], after: [] });

  await assertUICase("UI-159/161: blank browser tabs have distinct presentation IDs and no remote destination", () => {
    const first = newBrowserTab(1), second = newBrowserTab(2);
    expect(first).toEqual({ id: "browser:new:1", kind: "browser", title: "New tab" });
    expect(second.id).not.toBe(first.id);
    expect(focusOrAppendTab([first], second).tabs).toEqual([first, second]);
    const capped = focusOrAppendTab(Array.from({ length: 24 }, (_, index) => newBrowserTab(index)), newBrowserTab(25));
    expect(capped.tabs).toHaveLength(24);
    expect(capped.tabs[0]!.id).toBe("browser:new:1");
    expect(capped.activeTabId).toBe("browser:new:25");
    expect(closeWorkspaceTab([first, second], second.id, second.id)).toEqual({ tabs: [first], activeTabId: first.id });
    for (const value of ["about:blank", "file:///private", "javascript:alert(1)", "http://example.com", "https://name:password@example.com"]) {

      expect(() => browserTab(value)).toThrow("WORKSPACE_BROWSER_URL_INVALID");
    }
  }, { before: [], after: [] });
  await assertUICase("P10WS-01/UI-160: project files retain exact source, case, revision and directory boundaries", () => {
    const first = projectWorkspaceFileTab("output/src/App.tsx", "workspace:1");
    expect(first).toMatchObject({ source: "projectWorkspace", relativePath: "output/src/App.tsx", workspaceRevision: "workspace:1" });
    expect(first.id).not.toBe(fileTab("output/src/App.tsx").id);
    expect(first.id).not.toBe(projectWorkspaceFileTab("output/src/app.tsx", "workspace:1").id);
    expect(first.id).not.toBe(projectWorkspaceFileTab("output/src/App.tsx", "workspace:2").id);
    const located = projectWorkspaceFileTab("output/src/App.tsx", "workspace:1", { line: 12, column: 4 });
    expect(located).toMatchObject({ id: first.id, location: { line: 12, column: 4 } });
    expect(focusOrAppendTab([first], located).tabs).toEqual([located]);
    // ADR-387: going to the same place again is a new request, so the editor jumps again; a plain reopen changes nothing.
    const again = projectWorkspaceFileTab("output/src/App.tsx", "workspace:1", { line: 12, column: 4 });
    expect(focusOrAppendTab([located], again).tabs[0]).toBe(again);
    const unchanged = [first];
    expect(focusOrAppendTab(unchanged, projectWorkspaceFileTab("output/src/App.tsx", "workspace:1")).tabs).toBe(unchanged);
    // ADR-387: a current-file tab names its file; a later folder snapshot reopens the same tab with its newer read hint.
    const current = projectWorkspaceFileTab("src/App.tsx", `folder:${"a".repeat(64)}`);
    const later = projectWorkspaceFileTab("src/App.tsx", `folder:${"b".repeat(64)}`);
    expect(later.id).toBe(current.id);
    expect(later).toMatchObject({ workspaceRevision: `folder:${"b".repeat(64)}` });
    expect(focusOrAppendTab([current], later).tabs).toEqual([later]);
    expect(projectWorkspaceFileTab("src/App.tsx", "c".repeat(40)).id).not.toBe(current.id);
    expect(projectWorkspaceFileTab("src/app.tsx", `folder:${"a".repeat(64)}`).id).not.toBe(current.id);
    for (const location of [{ line: 0, column: 1 }, { line: 1, column: 0 }, { line: 1.5, column: 2 }]) {
      expect(() => projectWorkspaceFileTab("output/src/App.tsx", "workspace:1", location)).toThrow("PROJECT_WORKSPACE_LOCATION_INVALID");
    }
    for (const path of ["../private", "/root", "C:/private", "src\\private", "src//file", "src/./file", "src/../file", "src/a\0", "a\n.md"]) {

      expect(() => projectRelativePath(path)).toThrow();
    }
    expect(sanitizeExpandedProjectDirectories(["src", "../private", "src", "docs"])).toEqual(["src", "docs"]);
    const expected = { projectId: "project:one", relativePath: "src", workspaceRevision: "workspace:1" };
    const value = { ...expected, entries: [{ name: "App.tsx", relativePath: "src/App.tsx", kind: "file" as const }] };
    expect(validateProjectWorkspaceDirectory(value, expected)).toEqual(value);
    const invalid = [
      { ...value, projectId: "project:other" },
      { ...value, workspaceRevision: "workspace:2" },
      { ...value, entries: [...value.entries, ...value.entries] },
      { ...value, entries: [{ name: "private", relativePath: "private", kind: "file" as const }] },
      { ...value, entries: Array.from({ length: 501 }, (_, i) => ({ name: `${i}.ts`, relativePath: `src/${i}.ts`, kind: "file" as const })) },
      { ...value, entries: [], nextCursor: "next" },
    ];
    for (const candidate of invalid) expect(() => validateProjectWorkspaceDirectory(candidate, expected)).toThrow();
  }, { before: [], after: [] });
  {
    await assertUICase("normalizes an authorized delivered file into a stable tab", () => {
        expect(fileTab("C:\\project\\output\\src\\index.html")).toEqual({
          id: "file:src/index.html",
          kind: "file",
          title: "index.html",
          relativePath: "src/index.html",
        });
        expect(fileTab(
          "C:\\managed\\workspace\\project-output\\current\\README.md",
        )).toEqual({
          id: "file:readme.md",
          kind: "file",
          title: "README.md",
          relativePath: "README.md",
        });
        expect(outputRelativePath("project-output/current/assets/app.js")).toBe(
          "assets/app.js",
        );
        const output = { workItemId: "task:one", submissionId: "submission:one", outputRevision: "a".repeat(64) };
        const saved = fileTab("README.md", undefined, output);
        expect(saved).toMatchObject({ relativePath: "README.md", output });
        expect(saved.id).not.toBe(fileTab("README.md").id);
        expect(saved.id).not.toBe(fileTab("readme.md", undefined, output).id);
        expect(saved.id).not.toBe(fileTab("README.md", undefined, { ...output, outputRevision: "b".repeat(64) }).id);

        expect(() => fileTab("README.md", "attempt:one", output)).toThrow();

        expect(() => outputRelativePath("../secret.txt")).toThrow(
          "WORKSPACE_FILE_REFERENCE_INVALID",
        );
        expect(fileTab("index.html", "attempt:gemma")).toEqual({
          id: "file:attempt:gemma:index.html",
          kind: "file",
          title: "index.html",
          relativePath: "index.html",
          agentAttemptId: "attempt:gemma",
        });
      }, { before: [], after: [] });

    await assertUICase("admits only credential-free HTTPS links to browser tabs", () => {
        expect(browserTab("https://learn.chatgpt.com/use-cases#one")).toEqual({
          id: "browser:https://learn.chatgpt.com/use-cases",
          kind: "browser",
          title: "learn.chatgpt.com",
          url: "https://learn.chatgpt.com/use-cases",
        });

        expect(() => browserTab("http://example.com")).toThrow(
          "WORKSPACE_BROWSER_URL_INVALID",
        );

        expect(() => browserTab("https://user:secret@example.com")).toThrow(
          "WORKSPACE_BROWSER_URL_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("focuses an existing tab and chooses the neighboring tab when closing", () => {
        const first = fileTab("output/index.html");
        const second = browserTab("https://example.com/guide");
        const opened = focusOrAppendTab([first], second);
        expect(opened.tabs).toEqual([first, second]);
        expect(focusOrAppendTab(opened.tabs, first)).toEqual({
          tabs: opened.tabs,
          activeTabId: first.id,
        });
        expect(closeWorkspaceTab(opened.tabs, second.id, second.id)).toEqual({
          tabs: [first],
          activeTabId: first.id,
        });
      }, { before: [], after: [] });

    await assertUICase("UI-150/UI-151: gives each named canvas view a stable closeable tab", () => {
        expect(canvasTab("vision")).toEqual({
          id: "canvas:vision",
          kind: "canvas",
          title: "Vision",
          viewKind: "vision",
        });
        expect(canvasTab("blueprint").id).toBe("canvas:blueprint");
      }, { before: [], after: [] });

    await assertUICase("P8-79/UI-133: gives the authoritative work hierarchy a stable contextual tab", () => {
        expect(WORK_HIERARCHY_TAB).toEqual({
          id: "work:hierarchy",
          kind: "work",
          title: "Work",
        });
      }, { before: [], after: [] });
  }
}, 120_000);
