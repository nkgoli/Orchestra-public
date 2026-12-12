// Verifies workspace tabs, terminal processes, observers, and pane lifecycle.
import { verifyArtifactsMenuContract } from "./artifacts-menu.cases.js";
import { verifyCodeEditorStylesContract } from "./code-editor-styles.cases.js";
import { verifyProjectCodeEditorContract } from "./project-code-editor.cases.js";

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { WorkspaceTab } from "../../core/workspace-tabs.js";
import {
  fileTab,
  MEMORY_INSPECTOR_TAB,
  memoryRecordTab,
  projectWorkspaceFileTab,
  WORK_HIERARCHY_TAB,
  workItemTab,
} from "../../core/workspace-tabs.js";
import type { OutputFileContent } from "../../core/workspace-tabs.js";
import { FakeProjectWorkspaceFiles } from "../../../../testkit/ui/fake-project-workspace-files.js";
import { WorkspaceTabPane } from "../WorkspaceTabPane.js";
import { assertUICase } from "../../tests/scenario-case.js";
import WorkspacePdfView from "../WorkspacePdfView.js";
import type { OutputMediaContent } from "../../core/workspace-tabs.js";
import { createProjectWorkspaceFilesClient } from "../../client/project-workspace-files.js";
import { serviceRequestFailure } from "../../client/service-request-error.js";
import { workspaceReadFailure } from "../workspace-read-failure.js";
import { CodeReviewContext } from "../code-review-context.js";
import type { GitChangeReference, GitDiff, ProjectGitChangesPort } from "../../core/project-git-changes.js";
import { GitDiffView, type GitDiffViewProps } from "../GitDiffView.js";
import diffStyles from "../git-diff-view.css?inline";

import { browserTab, newBrowserTab } from "../../core/workspace-tabs.js";
import { useWorkspaceTabs } from "../use-workspace-tabs.js";
import { WorkspaceBrowserStart } from "../WorkspaceBrowserStart.js";
import { WorkspaceBrowserView } from "../WorkspaceBrowserView.js";
import { FakeBrowserTabs } from "../../../../testkit/ui/fake-browser-tabs.js";
import workspaceStyles from "../orchestra.css?inline";

const pdf = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock("pdfjs-dist", () => ({
  getDocument: pdf.getDocument,
  PDFWorker: class {
    // Creates the PDF worker stub used by workspace document previews.
    static create() {
      return {
        // Releases the PDF worker stub without retaining browser resources.
        destroy() {},
      };
    }
  },
}));

let container: HTMLDivElement;

let root: Root;

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

const scenarioFixture0 = () => {
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
};

it("UI-157/NFR-MNT-001: workspace-tab-pane scenario", async () => {
  // ADR-387: the CodeMirror rules the app ships for Code mode's editor match the installed library's.
  await verifyCodeEditorStylesContract();
  await verifyProjectCodeEditorContract();
  await assertUICase("P10CODEFAIL-01/UI-159/160: read reasons are fixed safe text, distinguish stale revisions and omit unknown errors", () => {
    const error = serviceRequestFailure({ headers: new Headers({ "x-request-id": "request:read-1", "x-correlation-id": "correlation:read-1" }) },
      "PROJECT_WORKSPACE_REVISION_UNAVAILABLE");
    expect(workspaceReadFailure(error, "file")).toMatchObject({ stale: true });
    expect(workspaceReadFailure(error, "file").detail).toContain("Request: request:read-1");
    for (const code of ["PROJECT_WORKSPACE_TRANSPORT_FAILED", "PROJECT_WORKSPACE_UNAVAILABLE", "PROJECT_WORKSPACE_TEXT_UNSUPPORTED",
      "PROJECT_WORKSPACE_RESPONSE_TOO_LARGE", "PROJECT_WORKSPACE_DIRECTORY_INVALID", "PROJECT_WORKSPACE_FILE_HIDDEN"]) {
      const failure = workspaceReadFailure(new Error(code), "folder");
      expect(failure.stale).toBe(false);
      expect(failure.detail).toContain(code);
    }
    for (const error of [new Error("PRIVATE_TOKEN_CANARY"), new Error("PROJECT_WORKSPACE_PRIVATE_CANARY"),
      new Error("C:/private/password.txt https://user:secret@example.invalid <script>canary</script>"), { message: "secret" }]) {
      const failure = workspaceReadFailure(error, "file");
      expect(failure.stale).toBe(false);
      expect(failure.detail).toBe("This file could not be loaded. Try again.");
    }
  }, { before: [], after: [] });

  await assertUICase("UI-133/UI-159/MEM-110: Task and Memory tabs share one bounded scroll surface below fixed tab chrome", async () => {
    expect(workspaceStyles).toMatch(
      /\.workspace-tabs__body\s*\{[^}]*flex-direction:\s*column\s*;[^}]*overflow:\s*hidden\s*;/su,
    );
    expect(workspaceStyles).toMatch(
      /\.workspace-tabs__bar\s*\{[^}]*flex:\s*0\s+0\s+auto\s*;/su,
    );
    expect(workspaceStyles).toMatch(
      /\.workspace-tabs__body--governance\s*\{[^}]*overflow-x:\s*hidden\s*;[^}]*overflow-y:\s*auto\s*;[^}]*overscroll-behavior:\s*contain\s*;[^}]*scrollbar-gutter:\s*stable\s*;/su,
    );
    expect(workspaceStyles).toMatch(
      /\.workspace-tabs__body--governance\s*>\s*:is\(\s*\.work-hierarchy,\s*\.work-detail,\s*\.memory-inspector,\s*\.memory-detail\s*\)\s*\{[^}]*min-height:\s*100%\s*;[^}]*flex:\s*0\s+0\s+auto\s*;[^}]*overflow:\s*visible\s*;[^}]*overflow-wrap:\s*anywhere\s*;/su,
    );

    // A Task tab is named by its title; the key stands in only for a missing one.
    expect(workItemTab("task:one", "TASK-ONE", "Write the sign-in page").title).toBe("Write the sign-in page");
    expect(workItemTab("task:one", "TASK-ONE", "  ").title).toBe("TASK-ONE");
    const tabs = [
      WORK_HIERARCHY_TAB,
      workItemTab("task:one", "TASK-ONE"),
      MEMORY_INSPECTOR_TAB,
      memoryRecordTab("memory:one", "Memory one"),
    ];
    for (const tab of tabs) {
      await act(async () => root.render(
        <WorkspaceTabPane
          projectId="project:one"
          tabs={[tab]}
          activeTabId={tab.id}
          onActivate={vi.fn()}
          onClose={vi.fn()}
          onOpenEvidence={vi.fn()}
        />,
      ));
      const body = container.querySelector<HTMLElement>(".workspace-tabs__body")!;
      expect(body.classList.contains("workspace-tabs__body--governance")).toBe(true);
      expect(body.tabIndex).toBe(0);
      expect(body.getAttribute("aria-label")).toBe(`${tab.title} content`);
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("NFR-UX-001/UI-133: the tab list holds only its tabs; Delete closes a tab and its × stays out of the keyboard", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<WorkspaceTabPane projectId="project:one" tabs={[WORK_HIERARCHY_TAB, MEMORY_INSPECTOR_TAB]}
      activeTabId={WORK_HIERARCHY_TAB.id} onActivate={vi.fn()} onClose={onClose} onOpenEvidence={vi.fn()} onNewBrowserTab={vi.fn()} />));
    const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(list.getAttribute("aria-label")).toBe("Open views");
    // A tab's × is for the pointer: hidden from assistive technology and out of the tab order. New browser tab sits beside the list.
    const others = [...list.querySelectorAll<HTMLButtonElement>("button:not([role='tab'])")];
    expect(others.map((button) => [button.getAttribute("aria-label"), button.getAttribute("aria-hidden"), button.tabIndex]))
      .toEqual([[`Close ${WORK_HIERARCHY_TAB.title}`, "true", -1], [`Close ${MEMORY_INSPECTOR_TAB.title}`, "true", -1]]);
    expect(container.querySelector('[aria-label="New browser tab"]')?.closest('[role="tablist"]')).toBeNull();
    const work = list.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(work.getAttribute("aria-keyshortcuts")).toBe("Delete");
    act(() => { work.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })); });
    expect(onClose).toHaveBeenCalledWith(WORK_HIERARCHY_TAB.id);
    act(() => others[1]!.click());
    expect(onClose).toHaveBeenLastCalledWith(MEMORY_INSPECTOR_TAB.id);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CODEFAIL-01/UI-159/160: failed file tabs expose a reason badge and clear it after retry without mislabeling transport failures as stale", async () => {
    const files = new FakeProjectWorkspaceFiles();
    let fail = true;
    files.fileHandler = async ({ relativePath }) => {
      if (fail) throw new Error("PROJECT_WORKSPACE_TRANSPORT_FAILED");
      return { relativePath, content: "recovered", mediaType: "text/plain", language: "text", byteLength: 9, truncated: false };
    };
    const tab = projectWorkspaceFileTab("README.md", "workspace:1");
    const onRevision = vi.fn();
    await act(async () => root.render(<WorkspaceTabPane presentation="code" projectId="project:one"
      tabs={[tab]} activeTabId={tab.id} workspaceFiles={files} onWorkspaceFileRevisionChange={onRevision}
      onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    const button = container.querySelector<HTMLElement>('[role="tab"]')!;
    expect(button.querySelector(".workspace-read-failure")?.textContent).toBe("!");
    expect(button.title).toContain("connection to the project service failed");
    expect(button.getAttribute("aria-description")).toContain("connection");
    expect(container.textContent).not.toContain("Open latest revision");
    fail = false;
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(container.querySelector("pre code")?.textContent).toBe("recovered");
    expect(container.querySelector(".workspace-read-failure")).toBeNull();
    expect(files.fileRequests.at(-1)?.workspaceRevision).toBe("workspace:1");
    expect(files.directoryRequests).toHaveLength(0);
    expect(onRevision).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CODEFAIL-01/UI-160: an obsolete latest-revision lookup cannot reopen or rebind a tab in a different project", async () => {
    const files = new FakeProjectWorkspaceFiles();
    let resolveRoot!: (value: Awaited<ReturnType<typeof files.listDirectory>>) => void;
    files.fileHandler = async ({ relativePath, projectId }) => {
      if (projectId === "project:one") throw new Error("PROJECT_WORKSPACE_REVISION_UNAVAILABLE");
      return { relativePath, content: "other project", mediaType: "text/plain", language: "text", byteLength: 13, truncated: false };
    };
    files.directoryHandler = () => new Promise((resolve) => { resolveRoot = resolve; });
    const tab = projectWorkspaceFileTab("README.md", "workspace:1");
    const onRevision = vi.fn();

    const render = async (projectId: string) => act(async () => root.render(<WorkspaceTabPane presentation="code" projectId={projectId}
      tabs={[tab]} activeTabId={tab.id} workspaceFiles={files} onWorkspaceFileRevisionChange={onRevision}
      onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    await render("project:one");
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(files.directoryRequests).toHaveLength(1);
    expect(files.directoryRequests[0]!.workspaceRevision).toBeUndefined();
    await render("project:two");
    expect(files.directoryRequests[0]!.signal.aborted).toBe(true);
    await act(async () => resolveRoot({ projectId: "project:one", relativePath: "", workspaceRevision: "workspace:2", entries: [] }));
    expect(onRevision).not.toHaveBeenCalled();
    expect(container.querySelector("pre code")?.textContent).toBe("other project");
    expect(container.querySelector(".workspace-read-failure")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  let browserBounds = { x: 20, y: 70, left: 20, top: 70, right: 620, bottom: 470, width: 600, height: 400, toJSON: () => ({}) };
  let browserResize: (() => void) | undefined;
  let frameId = 0;
  const browserFrames = new Map<number, FrameRequestCallback>();

  const browserBefore = () => {
    scenarioFixture0();
    browserBounds = { x: 20, y: 70, left: 20, top: 70, right: 620, bottom: 470, width: 600, height: 400, toJSON: () => ({}) };
    browserFrames.clear();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => browserBounds);
    vi.stubGlobal("ResizeObserver", class {

      /** function Object() { [native code] } */ constructor(callback: () => void) { browserResize = callback; }

      /** Registers the element observed by this browser API fixture. */ observe() {}

      /** Releases the fixture observer and its retained targets. */ disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { browserFrames.set(++frameId, callback); return frameId; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => browserFrames.delete(id));
  };

  const browserAfter = async () => {
    await scenarioFixture1();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    browserFrames.clear();
    browserResize = undefined;
  };

  const renderBrowser = async (browser?: FakeBrowserTabs, active = true, tabId = 'project:one/browser:one', url = "https://example.com/") => {
    await act(async () => root.render(<WorkspaceBrowserView tabId={tabId} url={url} active={active} browser={browser} />));
  };

  const resizeBrowser = async () => {
    await act(async () => {
      browserResize?.();
      const frames = [...browserFrames.values()];
      browserFrames.clear();
      for (const callback of frames) callback(0);
    });
  };

  const browserButton = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

  const retryBrowser = async () => {
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
  };

  const pendingBrowserOperation = () => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  };

  await assertUICase("UI-161: a zero-size browser waits for measurable geometry and never opens twice on resize or rerender", async () => {
    const browser = new FakeBrowserTabs();
    browserBounds = { ...browserBounds, width: 0, height: 0 };
    await renderBrowser(browser);
    expect(browser.openRequests).toHaveLength(0);
    expect(browser.layoutRequests).toHaveLength(0);
    expect(browserButton("Back").disabled).toBe(true);
    await renderBrowser(browser);
    browserBounds = { ...browserBounds, width: 600, height: 400 };
    await resizeBrowser();
    expect(browser.openRequests).toHaveLength(1);
    expect(browser.layoutRequests).toHaveLength(0);
    const nativeId = browser.openRequests[0]!.tabId;
    expect(JSON.parse(nativeId)[0]).toBe("project:one/browser:one");
    await renderBrowser(browser);
    await resizeBrowser();
    expect(browser.openRequests).toHaveLength(1);
    expect(browser.layoutRequests).toHaveLength(0);
    browserBounds = { ...browserBounds, width: 640 };
    await resizeBrowser();
    expect(browser.layoutRequests).toEqual([{ tabId: nativeId, bounds: { x: 20, y: 70, width: 640, height: 400 }, visible: true }]);
    const address = container.querySelector<HTMLInputElement>('[aria-label="Website address"]')!;
    expect(address.value).toBe("https://example.com/");
    expect(address.title).toContain("Requested website address");
    expect(address.title).toContain("history may differ");
    expect(container.querySelector("section")?.firstElementChild?.className).toBe("workspace-browser-toolbar");
    expect(container.textContent).not.toContain("Current address");
    expect(browser.navigations).toEqual([]);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-159/161: the top address bar navigates the same native instance, rejects unsafe input and fences pending navigation", async () => {
    const browser = new FakeBrowserTabs();
    await renderBrowser(browser);
    const nativeId = browser.openRequests[0]!.tabId;

    const enter = async (value: string) => {
      await act(async () => {
        const field = container.querySelector<HTMLInputElement>('[aria-label="Website address"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    };
    for (const value of ["javascript:alert(1)", "http://example.com", "https://user:password@example.com", "not a website"]) {
      await enter(value);
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(browser.navigations).toHaveLength(0);
    }
    const pending = pendingBrowserOperation();
    browser.navigateHandler = () => pending.promise;
    await enter("example.org/next");
    expect(browser.navigations).toEqual([{ tabId: nativeId, url: "https://example.org/next" }]);
    expect(browser.openRequests).toHaveLength(1);
    expect(browserButton("Open website").disabled).toBe(true);
    await enter("https://example.net/overlap");
    expect(browser.navigations).toHaveLength(1);
    await renderBrowser(browser, false);
    await act(async () => pending.resolve());
    expect(browser.layoutRequests.at(-1)?.visible).toBe(false);
    await renderBrowser(browser);
    expect(browser.openRequests).toHaveLength(1);
    browser.navigateHandler = async () => { throw new Error("private native error"); };
    await enter("https://example.org/failure");
    expect(container.textContent).toContain("Browser operation failed");
    expect(container.textContent).not.toContain("private native error");
    browser.navigateHandler = undefined;
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click());
    expect(browser.navigations.at(-1)).toEqual({ tabId: nativeId, url: "https://example.org/failure" });
    expect(browser.openRequests).toHaveLength(1);
    expect(container.querySelector('.workspace-browser__host')?.getAttribute("aria-label")).toContain("https://example.org/failure");
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161: pending open suppresses layout and reconciles hide before later activation", async () => {
    const pending = pendingBrowserOperation();
    const browser = new FakeBrowserTabs();
    browser.openHandler = () => pending.promise;
    await renderBrowser(browser);
    await renderBrowser(browser);
    browserBounds = { ...browserBounds, width: 700 };
    await resizeBrowser();
    await renderBrowser(browser, false);
    expect(browser.openRequests).toHaveLength(1);
    expect(browser.layoutRequests).toHaveLength(0);
    await act(async () => pending.resolve());
    const nativeId = browser.openRequests[0]!.tabId;
    expect(browser.layoutRequests).toEqual([{ tabId: nativeId, bounds: { x: 0, y: 0, width: 1, height: 1 }, visible: false }]);
    expect(container.querySelector("section")?.hidden).toBe(true);
    // Exercise the actual display rules: author flex styles otherwise override
    // the browser's default [hidden] rule and squeeze Work/Memory beside it.
    const style = document.createElement("style");
    const browserRules = [...workspaceStyles.matchAll(/\.workspace-file,\s*\.workspace-browser\s*\{[^}]*\}|\.workspace-browser\[hidden\]\s*\{[^}]*\}/gu)];
    expect(workspaceStyles.length).toBeGreaterThan(0);
    expect(browserRules).toHaveLength(2);
    expect(browserRules[0]![0]).toContain("display: flex");
    style.textContent = browserRules.map(([rule]) => rule).join("\n");
    document.head.appendChild(style);
    try {
      expect(getComputedStyle(container.querySelector("section")!).display).toBe("none");
    } finally { style.remove(); }
    await renderBrowser(browser);
    expect(browser.openRequests).toHaveLength(1);
    expect(browser.layoutRequests.at(-1)).toEqual({ tabId: nativeId, bounds: { x: 20, y: 70, width: 700, height: 400 }, visible: true });
    for (const label of ["Back", "Forward", "Refresh"]) await act(async () => browserButton(label).click());
    expect(browser.backRequests).toEqual([nativeId]);
    expect(browser.forwardRequests).toEqual([nativeId]);
    expect(browser.reloadRequests).toEqual([nativeId]);
    await act(async () => root.render(null));
    expect(browser.closeRequests).toEqual([nativeId]);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161/NFR-REL-003: a pending browser reports a bounded stall without retrying or overlapping its native operation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = pendingBrowserOperation();
    const browser = new FakeBrowserTabs();
    browser.openHandler = () => pending.promise;
    await renderBrowser(browser);
    expect(container.textContent).toContain("Opening isolated browser");
    await act(async () => vi.advanceTimersByTime(29_999));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Browser is not responding");
    expect(container.textContent).toContain("switch or close this tab");
    expect(container.textContent).not.toContain("Retry");
    expect(browserButton("Refresh").disabled).toBe(true);
    await resizeBrowser();
    await renderBrowser(browser, false);
    await renderBrowser(browser);
    expect(browser.openRequests).toHaveLength(1);
    expect(browser.layoutRequests).toHaveLength(0);
    await act(async () => pending.resolve());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(browserButton("Refresh").disabled).toBe(false);

    for (const [label, handler, requests] of [
      ["Back", "backHandler", browser.backRequests],
      ["Forward", "forwardHandler", browser.forwardRequests],
      ["Refresh", "reloadHandler", browser.reloadRequests],
    ] as const) {
      const action = pendingBrowserOperation();
      browser[handler] = () => action.promise;
      await act(async () => browserButton(label).click());
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Browser is not responding");
      expect(requests).toHaveLength(1);
      await act(async () => action.resolve());
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(browserButton(label).disabled).toBe(false);
      expect(requests).toHaveLength(1);
    }
    const layout = pendingBrowserOperation();
    browser.layoutHandler = () => layout.promise;
    browserBounds = { ...browserBounds, width: 730 };
    await resizeBrowser();
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Browser is not responding");
    expect(browser.layoutRequests).toHaveLength(1);
    await act(async () => layout.resolve());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161/NFR-REL-003: stalled and disposed browser generations cannot report into a replacement or bypass explicit failure retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = pendingBrowserOperation();
    const browser = new FakeBrowserTabs();
    browser.openHandler = () => browser.openRequests.length === 1 ? pending.promise : Promise.resolve();
    await renderBrowser(browser);
    const oldId = browser.openRequests[0]!.tabId;
    await act(async () => vi.advanceTimersByTime(30_000));
    await renderBrowser(browser, true, "project:two/browser:one");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => pending.resolve());
    expect(browser.closeRequests).toEqual([oldId]);
    expect(browserButton("Back").disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const failure = pendingBrowserOperation();
    browser.reloadHandler = () => failure.promise;
    await act(async () => browserButton("Refresh").click());
    await act(async () => vi.advanceTimersByTime(30_000));
    await act(async () => failure.reject(new Error("private error must remain hidden")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Browser operation failed");
    expect(container.textContent).not.toContain("private error");
    expect(browser.reloadRequests).toHaveLength(1);
    browser.reloadHandler = undefined;
    await retryBrowser();
    expect(browser.reloadRequests).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const disposed = pendingBrowserOperation();
    browser.openHandler = () => disposed.promise;
    await renderBrowser(browser, true, "project:three/browser:one");
    const disposedId = browser.openRequests.at(-1)!.tabId;
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(container.textContent).toBe("");
    await act(async () => disposed.resolve());
    expect(browser.closeRequests.at(-1)).toBe(disposedId);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161: an obsolete pending mount closes only its own native instance after a replacement opens", async () => {
    const pending = pendingBrowserOperation();
    const browser = new FakeBrowserTabs();
    browser.openHandler = () => browser.openRequests.length === 1 ? pending.promise : Promise.resolve();
    await renderBrowser(browser);
    const oldId = browser.openRequests[0]!.tabId;
    await act(async () => root.render(null));
    expect(browser.closeRequests).toEqual([]);
    await renderBrowser(browser);
    const newId = browser.openRequests[1]!.tabId;
    expect(newId).not.toBe(oldId);
    await act(async () => pending.resolve());
    expect(browser.closeRequests).toEqual([oldId]);

    expect(browser.layoutRequests.filter((request) => request.tabId === oldId)).toEqual([]);
    expect(browserButton("Back").disabled).toBe(false);
    await act(async () => browserButton("Back").click());
    expect(browser.backRequests).toEqual([newId]);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161: browser failures keep the same measurable host and retry only after an explicit click", async () => {
    const browser = new FakeBrowserTabs();
    browser.openHandler = async () => { throw new Error("canary-secret C:\\private https://private.invalid"); };
    await renderBrowser(browser);
    const host = container.querySelector(".workspace-browser__host");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain("canary-secret");
    expect(container.textContent).not.toContain("private.invalid");
    expect(browserButton("Back").disabled).toBe(true);
    await resizeBrowser();
    expect(browser.openRequests).toHaveLength(1);
    browser.openHandler = undefined;
    await retryBrowser();
    expect(browser.openRequests).toHaveLength(2);
    expect(container.querySelector(".workspace-browser__host")).toBe(host);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const nativeId = browser.openRequests[1]!.tabId;
    for (const [label, handler, requests] of [
      ["Back", "backHandler", browser.backRequests],
      ["Forward", "forwardHandler", browser.forwardRequests],
      ["Refresh", "reloadHandler", browser.reloadRequests],
    ] as const) {
      browser[handler] = async () => { throw new Error("secret navigation failure"); };
      await act(async () => browserButton(label).click());
      expect(requests).toEqual([nativeId]);
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.textContent).not.toContain("secret navigation failure");
      expect(container.querySelector(".workspace-browser__host")).toBe(host);
      expect(browser.layoutRequests.at(-1)?.visible).toBe(false);
      browser[handler] = undefined;
      await retryBrowser();
      expect(requests).toEqual([nativeId, nativeId]);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(browser.layoutRequests.at(-1)?.visible).toBe(true);
    }
    expect(browser.openRequests).toHaveLength(2);
    await renderBrowser(undefined);
    expect(container.textContent).toContain("Browser unavailable");
    expect(container.textContent).not.toContain("Retry");
    expect(browserButton("Refresh").disabled).toBe(true);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161: failed layout is bounded and a pending show is hidden or closed after it settles", async () => {
    const browser = new FakeBrowserTabs();
    await renderBrowser(browser);
    const host = container.querySelector(".workspace-browser__host");
    browser.layoutHandler = async () => { throw new Error("layout failure"); };
    browserBounds = { ...browserBounds, width: 710 };
    await resizeBrowser();
    expect(browser.layoutRequests).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await resizeBrowser();
    expect(browser.layoutRequests).toHaveLength(2);
    browser.layoutHandler = undefined;
    await retryBrowser();
    expect(browser.layoutRequests).toHaveLength(3);
    expect(container.querySelector(".workspace-browser__host")).toBe(host);
    const pending = pendingBrowserOperation();
    browser.layoutHandler = (request) => request.visible ? pending.promise : Promise.resolve();
    browserBounds = { ...browserBounds, width: 720 };
    await resizeBrowser();
    await renderBrowser(browser, false);
    expect(browser.layoutRequests).toHaveLength(4);
    await act(async () => pending.resolve());
    expect(browser.layoutRequests).toHaveLength(5);
    expect(browser.layoutRequests.at(-1)?.visible).toBe(false);
    const next = pendingBrowserOperation();
    browser.layoutHandler = () => next.promise;
    await renderBrowser(browser);
    await act(async () => root.render(null));
    expect(browser.closeRequests).toHaveLength(0);
    await act(async () => next.resolve());
    expect(browser.closeRequests).toEqual([browser.openRequests[0]!.tabId]);
  }, { before: [browserBefore], after: [browserAfter] });

  await assertUICase("UI-161: request identity changes fence old failures and old native cleanup", async () => {
    const pending = pendingBrowserOperation();
    const browser = new FakeBrowserTabs();
    browser.openHandler = () => browser.openRequests.length === 1 ? pending.promise : Promise.resolve();
    await renderBrowser(browser);
    await renderBrowser(browser, true, "project:two/browser:one");
    expect(browser.openRequests).toHaveLength(2);
    expect(browser.openRequests[0]!.tabId).not.toBe(browser.openRequests[1]!.tabId);
    await act(async () => pending.reject(new Error("obsolete failure")));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(browserButton("Back").disabled).toBe(false);
    expect(browser.closeRequests).toEqual([]);
    expect(browser.layoutRequests).toEqual([]);
  }, { before: [browserBefore], after: [browserAfter] });
  await assertUICase("UI-159: newly active browser tabs scroll only their tab strip into view", async () => {
    const tab = newBrowserTab(1);
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return (this.classList.contains("workspace-tabs__strip") ? { left: 100, right: 250 }
        : { left: 300, right: 400 }) as DOMRect;
    });
    try {
      await act(async () => root.render(<WorkspaceTabPane projectId="project:one" tabs={[tab]} activeTabId={tab.id}
        onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
      expect(container.querySelector(".workspace-tabs__strip")?.scrollLeft).toBe(150);
      expect(document.activeElement).toBe(container.querySelector("input"));
    } finally { measure.mockRestore(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159: keep evidence navigation only while its Task tab is open", async () => {
    let state!: ReturnType<typeof useWorkspaceTabs>;
    function Probe() { state = useWorkspaceTabs("project:one"); return null; }
    await act(async () => root.render(<Probe />));
    const task = workItemTab("task:one", "TASK-ONE"), file = fileTab("report.md");
    act(() => state.open(task));
    const selection = { submissionId: "one", outputRevision: "a".repeat(64), path: "report.md", source: "citation" } as const;
    state.evidenceNavigation.returnFiles!.set("task:one", selection);
    act(() => state.open(file));
    expect(state.evidenceNavigation.returnFiles).toBeUndefined();
    act(() => state.close(file.id));
    expect(state.evidenceNavigation.returnFiles?.get("task:one")).toBe(selection);
    act(() => state.close(task.id));
    act(() => state.open(task));
    expect(state.evidenceNavigation.returnFiles?.size).toBe(0);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159/161: replacing blank tabs preserves unrelated focus and ignores a closed source", async () => {
    let state!: ReturnType<typeof useWorkspaceTabs>;

    /** Exposes workspace-tab context for focused assertions. */ function Probe() { state = useWorkspaceTabs("project:one"); return null; }
    await act(async () => root.render(<Probe />));

    act(() => state.openNewBrowser());
    const blankId = state.activeTabId!;
    const unrelated = fileTab("report.md"), destination = browserTab("https://example.com/guide");

    act(() => state.open(unrelated));

    act(() => state.replace(blankId, destination));
    expect(state.tabs.map(({ id }) => id)).toEqual([destination.id, unrelated.id]);
    expect(state.activeTabId).toBe(unrelated.id);
    const retained = state.tabs;

    act(() => state.replace(blankId, browserTab("https://example.org/")));
    expect(state.tabs).toBe(retained);
    expect(state.activeTabId).toBe(unrelated.id);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159/161: plus opens a focused blank tab and only submitted valid HTTPS reaches the callback", async () => {
    const first = newBrowserTab(1), second = newBrowserTab(2);
    const onNewBrowserTab = vi.fn(), onOpenBrowser = vi.fn();

    const render = async (activeTabId = first.id) => act(async () => root.render(<WorkspaceTabPane
      projectId="project:one" tabs={[first, second]} activeTabId={activeTabId}
      onNewBrowserTab={onNewBrowserTab} onOpenBrowser={onOpenBrowser}
      onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    await render();

    const blank = () => container.querySelector<HTMLElement>('.workspace-browser-start:not([hidden])')!;
    expect(document.activeElement).toBe(blank().querySelector("input"));
    expect(container.querySelectorAll("iframe")).toHaveLength(0);
    expect(onOpenBrowser).not.toHaveBeenCalled();
    expect(blank().textContent).toContain("available in the Orchestra desktop app");
    const inputIds = [...container.querySelectorAll("input")].map(({ id }) => id);
    expect(new Set(inputIds).size).toBe(2);

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="New browser tab"]')!.click());
    expect(onNewBrowserTab).toHaveBeenCalledOnce();

    const set = (value: string) => act(() => {
      const input = blank().querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    set("https://example.com/draft");
    await render(second.id); expect(blank().querySelector("input")!.value).toBe("");
    await render(first.id); expect(blank().querySelector("input")!.value).toBe("https://example.com/draft");
    expect(blank().querySelector("button")!.disabled).toBe(true);
    const open = vi.fn();
    await act(async () => root.render(<WorkspaceBrowserStart active available onOpen={open} />));
    expect(blank().firstElementChild?.className).toBe("workspace-browser-toolbar");
    expect(blank().querySelector(".workspace-browser-start__empty form")).toBeNull();
    for (const value of ["javascript:alert(1)", "about:blank", "file:///private", "http://example.com", "https://name:password@example.com"]) {
      set(value);

      act(() => blank().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(blank().querySelector('[role="alert"]')).not.toBeNull();
      expect(open).not.toHaveBeenCalled();
    }
    set("example.com/guide");
    expect(open).not.toHaveBeenCalled();

    act(() => blank().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(open).toHaveBeenCalledExactlyOnceWith(browserTab("https://example.com/guide"));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  const breadcrumb = () => container.querySelector<HTMLElement>('nav[aria-label="File path"]');

  const pathLabels = () => [...(breadcrumb()?.querySelectorAll("li bdi") ?? [])].map((part) => part.textContent);

  const files = () => {
    const client = new FakeProjectWorkspaceFiles();
    client.fileHandler = async ({ relativePath }) => ({ relativePath, content: "inert source\n", language: "text",
      mediaType: "text/plain", byteLength: 13, truncated: false });
    return client;
  };

  const diffCoordinate = {
    projectId: "project:one", candidateId: "candidate:one",
    baseCommit: "a".repeat(40), commitSha: "b".repeat(40),
  };

  const diffResult = (patch: string, overrides: Partial<GitDiff> = {}): GitDiff => ({
    candidateId: diffCoordinate.candidateId, baseCommit: diffCoordinate.baseCommit,
    commitSha: diffCoordinate.commitSha, patch, ...overrides,
  });

  const diffClient = (readDiff: ProjectGitChangesPort["readDiff"]): ProjectGitChangesPort => ({
    readDiff, readSummary: vi.fn(async () => { throw new Error("UNEXPECTED_SUMMARY_READ"); }),
  });

  const renderDiff = async (client?: ProjectGitChangesPort, overrides: Partial<GitDiffViewProps> = {}) => {
    await act(async () => root.render(<GitDiffView {...diffCoordinate} client={client} {...overrides} />));
  };

  await assertUICase("P10CHANGES-04/UI-123/159/160: starts with a compact review toolbar and preserves exact inert patch text and revision labels", async () => {
    const patch = "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-previous\r\n+<img src=x onerror=alert(1)>\r\n context\n+last";
    const readDiff = vi.fn(async () => diffResult(patch));
    const client = diffClient(readDiff);
    await renderDiff(client);
    expect(readDiff).toHaveBeenCalledWith(diffCoordinate.projectId, diffCoordinate.candidateId, expect.any(AbortSignal), undefined);
    expect(client.readSummary).not.toHaveBeenCalled();
    expect(container.querySelector("pre code")?.textContent).toBe(patch);
    expect(container.querySelector("pre")?.tabIndex).toBe(0);
    expect(container.querySelector("img,script,iframe,a")).toBeNull();
    expect(container.querySelector(".git-diff-view__line--added")?.textContent).toBe("+<img src=x onerror=alert(1)>\r\n");
    expect(container.querySelector(".git-diff-view__line--removed")?.textContent).toBe("-previous\r\n");
    expect(container.querySelector(".git-diff-view__line--hunk")?.textContent).toBe("@@ -1 +1 @@\n");
    expect(container.querySelector(".git-diff-view")?.firstElementChild?.classList.contains("git-diff-view__legend")).toBe(true);
    expect(container.querySelector(".git-diff-view h2")).toBeNull();
    expect(container.querySelector(".git-diff-view__legend")?.textContent).toContain("+ Added− RemovedRead-onlyUntrusted repository content");
    expect(container.querySelector(`code[title="${diffCoordinate.baseCommit}"]`)?.textContent).toBe("aaaaaaaa");
    expect(container.querySelector(`code[title="${diffCoordinate.commitSha}"]`)?.textContent).toBe("bbbbbbbb");
    expect(container.textContent).toContain("Read-only");
    expect(container.textContent).toContain("Untrusted repository content");
    expect(container.textContent).not.toMatch(/Undo|Integrate/u);

    const path = "src/file.ts";
    const readFileDiff = vi.fn(async () => diffResult("+file only\n", { path }));
    await renderDiff(diffClient(readFileDiff), { path });
    expect(readFileDiff).toHaveBeenCalledWith(diffCoordinate.projectId, diffCoordinate.candidateId, expect.any(AbortSignal), path);
    expect(container.querySelector(".git-diff-view h2")).toBeNull();
    expect(container.querySelector(".git-diff-view__path")?.getAttribute("title")).toBe(path);
    expect(container.querySelector("pre code")?.textContent).toBe("+file only\n");
    await renderDiff(diffClient(async () => diffResult("")));
    expect(container.textContent).toContain("No textual changes in this selection.");
    expect(container.querySelector("pre")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CHANGES-04/UI-160: refuses candidate, base, head and optional file-path mismatches even from an injected adapter", async () => {
    for (const mismatch of [
      { candidateId: "candidate:other" }, { baseCommit: "c".repeat(40) },
      { commitSha: "d".repeat(40) }, { path: "unexpected/file.ts" },
    ]) {
      await renderDiff(diffClient(async () => diffResult("+mismatched content", mismatch)));
      expect(container.querySelector("[role=alert]")?.textContent).toContain("did not match this candidate and revision");
      expect(container.querySelector("pre")).toBeNull();
      expect(container.textContent).not.toContain("mismatched content");
    }
    for (const path of [undefined, "other/file.ts"]) {
      await renderDiff(diffClient(async () => diffResult("+wrong file", { path })), { path: "expected/file.ts" });
      expect(container.querySelector("[role=alert]")?.textContent).toContain("did not match");
      expect(container.querySelector("pre")).toBeNull();
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CHANGES-04/UI-160: shows bounded typed failures without displaying raw errors or a partial oversized patch", async () => {
    for (const code of ["PROJECT_GIT_REVIEW_TOO_LARGE", "PROJECT_GIT_DIFF_LIMIT", "PROJECT_GIT_CHANGES_LIMIT"]) {
      await renderDiff(diffClient(async () => { throw new Error(code); }));
      expect(container.querySelector("[role=alert]")?.textContent).toContain("No partial diff is shown");
      expect(container.querySelector("pre")).toBeNull();
    }
    await renderDiff(diffClient(async () => { throw new Error("PROJECT_GIT_REVIEW_REFUSED"); }));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("no longer have permission");
    const rawMessage = "Untrusted diagnostic text that must stay hidden";
    await renderDiff(diffClient(async () => { throw new Error(rawMessage); }));
    expect(container.querySelector("[role=alert]")?.textContent).toBe("The diff could not be loaded. Try again.");
    expect(container.textContent).not.toContain(rawMessage);
    for (const patch of ["x".repeat(1_048_577), "é".repeat(524_289), "\n".repeat(20_001)]) {
      await renderDiff(diffClient(async () => diffResult(patch)));
      expect(container.querySelector("[role=alert]")?.textContent).toContain("No partial diff is shown");
      expect(container.querySelector("pre")).toBeNull();
    }
    for (const patch of ["x".repeat(1_048_576), "+\n".repeat(20_000)]) {
      await renderDiff(diffClient(async () => diffResult(patch)));
      expect(container.querySelector("pre code")?.textContent).toBe(patch);
      expect(container.querySelector("[role=alert]")).toBeNull();
    }
    await renderDiff();
    expect(container.querySelector("[role=alert]")?.textContent).toContain("unavailable in this session");
    expect(container.querySelector("button,pre")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CHANGES-04/UI-159/160: retries only on an explicit click and retains the same exact diff coordinates", async () => {
    const readDiff = vi.fn<ProjectGitChangesPort["readDiff"]>()
      .mockRejectedValueOnce(new Error("PROJECT_GIT_REVIEW_UNAVAILABLE"))
      .mockResolvedValueOnce(diffResult("+retried\n"));
    await renderDiff(diffClient(readDiff));
    expect(readDiff).toHaveBeenCalledTimes(1);
    expect(container.querySelector("button")?.textContent).toBe("Retry diff");
    const firstSignal = readDiff.mock.calls[0]![2];
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(readDiff).toHaveBeenCalledTimes(2);
    expect(firstSignal.aborted).toBe(true);
    expect(readDiff.mock.calls[1]!.slice(0, 2)).toEqual([diffCoordinate.projectId, diffCoordinate.candidateId]);
    expect(readDiff.mock.calls[1]![2].aborted).toBe(false);
    expect(readDiff.mock.calls[1]![3]).toBeUndefined();
    expect(container.querySelector("pre code")?.textContent).toBe("+retried\n");
    expect(container.querySelector("button")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CHANGES-04/UI-159/160: aborts exact-key changes and ignores late cross-project and unmounted diff responses", async () => {
    const reads: { readonly projectId: string; readonly candidateId: string; readonly signal: AbortSignal; readonly path?: string; readonly resolve: (value: GitDiff) => void }[] = [];
    const client = diffClient((projectId, candidateId, signal, path) => new Promise<GitDiff>((resolve) => {
      reads.push({ projectId, candidateId, signal, path, resolve });
    }));
    await renderDiff(client);
    expect(container.querySelector("[role=status]")?.textContent).toContain("Loading diff");
    await renderDiff(client, { projectId: "project:two" });
    expect(reads).toHaveLength(2);
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(reads[1]!.projectId).toBe("project:two");
    await act(async () => reads[0]!.resolve(diffResult("+stale first project\n")));
    expect(container.querySelector("pre")).toBeNull();
    expect(container.textContent).not.toContain("stale first project");
    await act(async () => reads[1]!.resolve(diffResult("+current project\n")));
    expect(container.querySelector("pre code")?.textContent).toBe("+current project\n");

    let next: GitDiffViewProps = { ...diffCoordinate, projectId: "project:two" };
    for (const change of [{ candidateId: "candidate:two" }, { baseCommit: "c".repeat(40) },
      { commitSha: "d".repeat(40) }, { path: "next/file.ts" }]) {
      const previousRead = reads.at(-1)!;
      const count = reads.length;
      next = { ...next, ...change };
      await renderDiff(client, next);
      expect(reads).toHaveLength(count + 1);
      expect(previousRead.signal.aborted).toBe(true);
      expect(reads.at(-1)!.candidateId).toBe(next.candidateId);
      expect(reads.at(-1)!.path).toBe(next.path);
      expect(container.querySelector("pre")).toBeNull();
      await act(async () => reads.at(-1)!.resolve(diffResult("+new exact candidate\n", {
        candidateId: next.candidateId, baseCommit: next.baseCommit, commitSha: next.commitSha, path: next.path,
      })));
      expect(container.querySelector("pre code")?.textContent).toBe("+new exact candidate\n");
    }

    await renderDiff(client, { ...next, path: "pending/file.ts" });
    const pendingRead = reads.at(-1)!;
    await act(async () => root.unmount());
    expect(pendingRead.signal.aborted).toBe(true);
    await act(async () => pendingRead.resolve(diffResult("+after unmount\n", {
      candidateId: next.candidateId, baseCommit: next.baseCommit, commitSha: next.commitSha, path: "pending/file.ts",
    })));
    expect(container.textContent).toBe("");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159: send one human review across file tabs, preserving sides, the original Task and exact commits", async () => {
    const change: GitChangeReference = { ...diffCoordinate, workItemId: "task:original", attemptId: "attempt:review",
      agentId: "agent:one", sourceMessageId: "message:original", status: "candidateSubmitted", sealedAt: "2026-10-10T01:00:00Z",
      statusRecordedAt: "2026-10-10T01:00:00Z", branch: "changes" };
    const latest = { ...change, commitSha: "c".repeat(40), candidateId: "candidate:latest", sealedAt: "2026-10-11T01:00:00Z" };
    const send = vi.fn(async (_text: string) => true);
    const open = vi.fn();
    const drafts = new Map();
    const client: ProjectGitChangesPort = {
      async readSummary() {
        return { ...diffCoordinate, filesChanged: 2, additions: 2, deletions: 2, binaryFiles: 0,
          files: ["a.txt", "b.txt"].map(path => ({ path, status: "modified", additions: 1, deletions: 1, binary: false })) };
      },
      async readDiff(_project, _candidate, _signal, path) {
        return diffResult("diff --git a/" + path + " b/" + path + "\n--- a/" + path + "\n+++ b/" + path +
          "\n@@ -4,1 +4,1 @@\n-secret old text\n+secret new text\n", { path });
      },
    };
    const show = async (path: string, changes = [change]) => {
      await act(async () => root.render(<CodeReviewContext.Provider value={{ projectId: diffCoordinate.projectId, changes, drafts, send, open }}>
        <GitDiffView key={path} {...diffCoordinate} path={path} client={client} />
      </CodeReviewContext.Provider>));
    };
    const button = (text: string) => {
      const match = Array.from(container.querySelectorAll("button")).find(element => element.textContent === text || element.getAttribute("aria-label") === text);
      if (!match) throw new Error("No button " + text);
      return match;
    };
    const click = async (text: string) => { await act(async () => button(text).click()); };
    const type = (area: HTMLTextAreaElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const comment = async (location: string, text: string) => {
      await click("Add note on " + location);
      type(container.querySelector("textarea")!, text);
      await click("Add note");
    };
    await show("a.txt");
    await comment("a.txt · old line 4", "Keep the fallback");
    await comment("a.txt · new line 4", "Check the defaults");
    await click("Browse files");
    const select = container.querySelector("select")!;
    act(() => { select.value = "b.txt"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(open).toHaveBeenCalledWith(change, "b.txt");
    await show("b.txt");
    await comment("b.txt · new line 4", "More details");
    await click("Review 3 notes");
    type(container.querySelectorAll<HTMLTextAreaElement>("dialog textarea")[2], "Explain the units");
    await show("b.txt", [change, latest]);
    expect(container.querySelector("dialog [role=alert]")?.textContent).toContain("newer submission");
    expect(button("Send review").disabled).toBe(true);
    await click("Send review");
    expect(send).not.toHaveBeenCalled();
    await show("b.txt");
    await click("Send review");
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0][0];
    for (const value of ["task:original", change.baseCommit, change.commitSha, change.candidateId, "old line 4", "new line 4",
      "a.txt", "b.txt", "Keep the fallback", "Check the defaults", "Explain the units"]) expect(text).toContain(value);
    expect(text).not.toMatch(/secret|More details/u);
    await show("a.txt");
    expect(container.textContent).not.toContain("Review 3 notes");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10DIFFVIEW-01/UI-123/159/160: library editor uses actual dual gutters, syntax tokens, full-row colors and local-only context folding", async () => {
    const context = Array.from({ length: 13 }, (_, index) => ` const context${index} = ${index};\n`).join("");
    const patch = `diff --git a/src/file.ts b/src/file.ts\nindex aaaaaaa..bbbbbbb 100644\n--- a/src/file.ts\n+++ b/src/file.ts\n@@ -10,14 +10,14 @@\n-const value = 1;\n+const value = 2;\n${context}`;
    const readDiff = vi.fn(async () => diffResult(patch));
    const client = diffClient(readDiff);
    await renderDiff(client);
    // P10DIFFTEST-01/UI-159/160: await the real cold highlighter and nested grammar
    // imports inside act, so syntax verification cannot race a polling deadline.
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector('.diff.diff-unified')).not.toBeNull();
    expect(container.querySelector('[aria-label="Read-only editor diff"]')?.getAttribute("tabindex")).toBe("0");
    expect(container.querySelectorAll('.diff-gutter-delete')).toHaveLength(2);

    expect([...container.querySelectorAll('.diff-gutter-delete')].map((cell) => cell.textContent)).toEqual(["10", ""]);

    expect([...container.querySelectorAll('.diff-gutter-insert')].map((cell) => cell.textContent)).toEqual(["", "10"]);
    expect(container.querySelector('.diff-code-delete')?.textContent).toBe("const value = 1;");
    expect(container.querySelector('.diff-code-insert')?.textContent).toBe("const value = 2;");
    expect(container.textContent).toContain("Unchanged lines not included in this patch");
    expect(container.textContent).not.toContain("const context6");

    const fold = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.hasAttribute("aria-expanded"))!;
    expect(fold().textContent).toContain("Show 7 unchanged lines");
    await act(async () => fold().click());
    expect(fold().getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("const context6");
    await act(async () => fold().click());
    expect(container.textContent).not.toContain("const context6");
    expect(container.querySelector('.git-diff-view__syntax[style]')).not.toBeNull();
    expect(container.querySelector('.diff-code-insert')?.textContent).toBe("const value = 2;");
    const raw = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === "Raw patch")!;
    await act(async () => raw.click());
    expect(container.querySelector('pre code')?.textContent).toBe(patch);
    expect(container.querySelector('.diff')).toBeNull();
    expect(readDiff).toHaveBeenCalledTimes(1);
    expect(client.readSummary).not.toHaveBeenCalled();
    expect(diffStyles).toMatch(/\.git-diff-view__editor \.diff-code-insert::before\s*\{[^}]*content:\s*"\+"/u);
    expect(diffStyles).toMatch(/\.git-diff-view__editor \.diff-code-delete::before\s*\{[^}]*content:\s*"−"/u);
    expect(diffStyles).toMatch(/--diff-code-insert-background-color:\s*#183125/u);
    expect(diffStyles).toMatch(/--diff-code-delete-background-color:\s*#392326/u);
    expect(diffStyles).toMatch(/\.git-diff-view__editor \.diff-code\s*\{[^}]*white-space:\s*pre/u);
    expect(diffStyles).toMatch(/\.git-diff-view__editor \.diff-gutter\s*\{[^}]*position:\s*sticky/u);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10DIFFVIEW-01/UI-160/FR-GIT-004: handles multi-file additions, deletions, no-newline and inert hostile source without inventing missing lines", async () => {
    const patch = "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+<script>https://user:secret@example.invalid</script>\n\\ No newline at end of file\n"
      + "diff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-previous\n\\ No newline at end of file\n";
    await renderDiff(diffClient(async () => diffResult(patch)));
    expect(container.querySelectorAll('.git-diff-view__file')).toHaveLength(2);
    expect(container.querySelector('.diff-code-insert')?.textContent).toBe("<script>https://user:secret@example.invalid</script>");
    expect(container.querySelector('.diff-code-delete')?.textContent).toBe("previous");

    expect([...container.querySelectorAll('.diff-gutter-insert')].map((cell) => cell.textContent)).toEqual(["", "1"]);

    expect([...container.querySelectorAll('.diff-gutter-delete')].map((cell) => cell.textContent)).toEqual(["1", ""]);
    expect(container.querySelector('script,img,iframe,a,input,textarea')).toBeNull();
    expect(container.textContent).toContain("No newline at end of new revision");
    expect(container.textContent).toContain("No newline at end of old revision");
    expect(container.querySelector('[aria-expanded]')).toBeNull();
    expect(container.textContent).not.toContain("Unchanged lines not included");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10DIFFVIEW-01/UI-160: unsupported, malformed and binary patches retain exact bytes; large source skips highlighting without truncating review", async () => {
    const prefix = "diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n";
    for (const patch of [
      "diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n",
      "diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n",
      `${prefix}@@ -1,2 +1,2 @@\n-old\n+new\n`,
      `${prefix}@@ -9007199254740992 +1 @@\n-old\n+new\n`,
      `${prefix}@@ invalid @@\n-old\n+new\n`,
      `${prefix}@@ -1 +1 @@\n-old\n+new\nunsupported trailing bytes\n`,
    ]) {
      await renderDiff(diffClient(async () => diffResult(patch)));
      expect(container.querySelector('pre code')?.textContent).toBe(patch);
      expect(container.querySelector('.diff')).toBeNull();
      expect(container.textContent).toContain("Raw patch —");
    }
    const largeLine = "x".repeat(200_001);
    await renderDiff(diffClient(async () => diffResult(`${prefix}@@ -1 +1 @@\n-old\n+${largeLine}\n`)));
    expect(container.querySelector('.diff-code-insert')?.textContent).toBe(largeLine);
    expect(container.textContent).toContain("Plain source");
    expect(container.querySelector('.git-diff-view__syntax')).toBeNull();
    await renderDiff(diffClient(async () => diffResult(`${prefix}@@ -1000000000 +1000000000 @@\n-old\n+new\n`)));
    expect(container.querySelector('.diff-gutter-delete')?.textContent).toBe("1000000000");
    expect(container.querySelectorAll('.diff-line')).toHaveLength(2);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10UIBREADCRUMB-01/UI-159/160: shows project-relative segments below retained file tabs without byte counts or navigation actions", async () => {
    const client = files();
    const tab = projectWorkspaceFileTab("app/src/client/project-workspace-files.ts", "workspace:1");
    const onActivate = vi.fn();
    const onClose = vi.fn();
    const onOpenEvidence = vi.fn();
    await act(async () => root.render(<WorkspaceTabPane presentation="code" projectId="project:one" projectName="Orchestra"
      tabs={[tab]} activeTabId={tab.id} workspaceFiles={client}
      onActivate={onActivate} onClose={onClose} onOpenEvidence={onOpenEvidence} />));

    expect(pathLabels()).toEqual(["Orchestra", "app", "src", "client", "project-workspace-files.ts"]);
    expect(breadcrumb()?.querySelector('[aria-current="page"]')?.textContent).toBe("project-workspace-files.ts");
    expect(breadcrumb()?.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
    expect(breadcrumb()?.querySelector("a,button,[role=link],[role=button]")).toBeNull();
    expect(breadcrumb()?.tabIndex).toBe(0);
    expect(container.querySelector('.workspace-file > header')).toBeNull();
    expect(container.textContent).not.toContain("13 bytes");
    expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe("Open files");
    expect(container.querySelector('[role="tab"]')?.textContent).toBe("project-workspace-files.ts");
    expect(container.querySelector('button[aria-label="Close project-workspace-files.ts"]')).not.toBeNull();
    expect(container.querySelector("pre code")?.textContent).toBe("inert source\n");

    act(() => {
      breadcrumb()?.click();
      breadcrumb()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(client.directoryRequests).toHaveLength(0);
    expect(client.fileRequests).toHaveLength(1);
    expect(onActivate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onOpenEvidence).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("retains long paths for horizontal scrolling without taking focus and follows the selected file", async () => {
    const client = files();
    const longPath = `${"long-folder-name-".repeat(12)}/src/${"descriptive-".repeat(12)}file.unknown`;
    const tabs = [projectWorkspaceFileTab(longPath, "workspace:1"), projectWorkspaceFileTab("README.md", "workspace:1")];
    const focus = document.createElement("button");
    container.before(focus);
    focus.focus();
    const scrollWidth = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(1_500);

    const render = async (activeTabId: string, projectName = "An unusually descriptive project name") => {
      await act(async () => root.render(<WorkspaceTabPane presentation="code" projectId="project:one" projectName={projectName}
        tabs={tabs} activeTabId={activeTabId} workspaceFiles={client}
        onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    };
    try {
      await render(tabs[0]!.id);
      expect(pathLabels()).toEqual(["An unusually descriptive project name", ...longPath.split("/")]);
      expect(breadcrumb()?.title).toBe(["An unusually descriptive project name", ...longPath.split("/")].join(" › "));
      expect(breadcrumb()?.scrollLeft).toBe(1_500);
      expect(document.activeElement).toBe(focus);
      expect(scrollWidth).toHaveBeenCalled();
      await render(tabs[1]!.id);
      expect(pathLabels()).toEqual(["An unusually descriptive project name", "README.md"]);
      expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("README.md");
      expect(client.fileRequests).toHaveLength(2);
      await render(tabs[1]!.id, "Renamed project");
      expect(pathLabels()).toEqual(["Renamed project", "README.md"]);
      expect(client.fileRequests).toHaveLength(2);
      expect(document.activeElement).toBe(focus);
    } finally { scrollWidth.mockRestore(); focus.remove(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("renders unknown-language and markup-shaped names only as text, and omits unsafe path breadcrumbs", async () => {
    const client = files();
    const relativePath = "src/<img src=x onerror=alert(1)>.unknown";
    const tab = projectWorkspaceFileTab(relativePath, "workspace:1");
    await act(async () => root.render(<WorkspaceTabPane presentation="code" projectId="project:one" projectName="<script>project</script>"
      tabs={[tab]} activeTabId={tab.id} workspaceFiles={client}
      onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    expect(pathLabels()).toEqual(["<script>project</script>", "src", "<img src=x onerror=alert(1)>.unknown"]);
    expect(breadcrumb()?.querySelector("img,script,iframe,a,button")).toBeNull();
    expect(container.querySelector("pre code")?.textContent).toBe("inert source\n");

    for (const path of ["C:/host/private.ts", "/host/private.ts", "src\\file.ts", "../file.ts", "src/./file.ts", "src//file.ts", "src/\u0000file.ts", "x".repeat(1_025), ""]) {
      // A malformed injected adapter/tab cannot make the breadcrumb disclose a host path.
      const unsafe: WorkspaceTab = { id: `unsafe:${path}`, kind: "file", title: "file.ts", source: "projectWorkspace",
        relativePath: path, workspaceRevision: "workspace:1" };
      await act(async () => root.render(<WorkspaceTabPane presentation="code" projectId="project:one" projectName="Orchestra"
        tabs={[unsafe]} activeTabId={unsafe.id} workspaceFiles={client}
        onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
      expect(breadcrumb()).toBeNull();
      expect(container.querySelector("pre code")?.textContent).toBe("inert source\n");
    }
    expect(client.directoryRequests).toHaveLength(0);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("does not add Code breadcrumbs to contextual files or rejected source reads", async () => {
    const client = files();
    const tab = projectWorkspaceFileTab("src/file.ts", "workspace:1");
    await act(async () => root.render(<WorkspaceTabPane projectId="project:one" projectName="Orchestra"
      tabs={[tab]} activeTabId={tab.id} workspaceFiles={client}
      onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    expect(breadcrumb()).toBeNull();
    expect(container.querySelector(".workspace-file > header span")?.textContent).toBe("src/file.ts");
    client.fileHandler = async () => ({ relativePath: "wrong/file.ts", content: "rejected content", language: "text",
      mediaType: "text/plain", byteLength: 16, truncated: false });
    const rejected = projectWorkspaceFileTab("src/file.ts", "workspace:2");
    await act(async () => root.render(<WorkspaceTabPane presentation="code" projectId="project:one" projectName="Orchestra"
      tabs={[rejected]} activeTabId={rejected.id} workspaceFiles={client}
      onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
    expect(breadcrumb()).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("File unavailable");
    expect(container.textContent).not.toContain("rejected content");
    expect(client.fileRequests.at(-1)).toMatchObject({ projectId: "project:one", relativePath: "src/file.ts", workspaceRevision: "workspace:2" });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-159/160: immutable workspace source gets syntax coloring without activating its contents", async () => {
    const javascript = 'export const total = (values) => values.reduce((sum, value) => sum + value, 0);\nconst canary = "<img src=x onerror=alert(1)><script>alert(2)</script>";\n';
    let content = javascript;
    const revision = "a".repeat(40);
    const fetchPort = vi.fn<typeof fetch>(async () => new Response(content, {
      headers: { "Content-Type": "application/octet-stream" },
    }));
    const workspaceFiles = createProjectWorkspaceFilesClient({
      serviceBaseUrl: "http://127.0.0.1:47231/",
      sessionAuthorization: "x".repeat(48),
      contractVersion: "1",
      serviceVersion: "test",
      instanceId: "instance:one",
    }, fetchPort);
    const outputRead = vi.fn();

    const samples = [
      ["test/total.test.mjs", "javascript", javascript],
      ["runner/src/lib.rs", "rust", 'pub fn main() { let answer: u32 = 42; println!("<img src=x onerror=alert(1)>"); }\n'],
      ["scripts/build.PS1", "powershell", '$answer = 42; Write-Output "<script>alert(2)</script>" # comment\n'],
      ["Cargo.toml", "toml", '[package]\nname = "<img src=x onerror=alert(1)>"\n'],
      ["Cargo.lock", "toml", 'version = 4\n[[package]]\nname = "orchestra"\n'],
      ["src/main.py", "python", 'def main():\n    return "<img src=x onerror=alert(1)>" # comment\n'],
      ["include/main.hpp", "cpp", '#include <string>\nint main() { return 42; }\n'],
      [".github/workflows/build.yml", "yaml", 'project:\n  name: "Orchestra"\n  ready: true\n'],
      ["Dockerfile", "docker", 'FROM node:22\nWORKDIR /app\n'],
      ["scripts/run.sh", "shellscript", '#!/bin/sh\necho "<img src=x onerror=alert(1)>"\n'],
      ["test/total.unknown", "text", javascript],
    ] as const;
    for (const [relativePath, language, source] of samples) {
      content = source;
      const highlighting = language === "text" ? "plain" : "ready";
      const tab = projectWorkspaceFileTab(relativePath, revision);
      await act(async () => root.render(<WorkspaceTabPane
        presentation="code" projectId="project:one" tabs={[tab]} activeTabId={tab.id}
        workspaceFiles={workspaceFiles} outputFiles={{ read: outputRead }}
        onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
      await vi.waitFor(async () => {
        await act(async () => Promise.resolve());
        expect(container.querySelector("pre")?.getAttribute("data-syntax-highlight")).toBe(highlighting);
      }, { timeout: 10_000 });

      expect(container.querySelector("pre")?.getAttribute("data-language")).toBe(language);
      expect(container.querySelector("pre code")?.textContent).toBe(content);
      expect(container.querySelector("img,script,iframe,object,embed")).toBeNull();
      const coloredTokens = container.querySelectorAll<HTMLSpanElement>("pre code span[style*='color']");
      if (highlighting === "ready") {
        expect(coloredTokens.length).toBeGreaterThan(1);

        expect(new Set([...coloredTokens].map((token) => token.style.color)).size).toBeGreaterThan(1);
      } else {
        expect(coloredTokens).toHaveLength(0);
      }
      const request = new URL(String(fetchPort.mock.calls.at(-1)?.[0]));
      expect(request.pathname).toBe("/projects/project%3Aone/workspace/file");
      expect(request.searchParams.get("commit")).toBe(revision);
      expect(request.searchParams.get("path")).toBe(relativePath);
    }
    expect(fetchPort).toHaveBeenCalledTimes(samples.length);
    expect(outputRead).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

  await assertUICase("UI-159/160: Code omits the duplicate file header while contextual previews retain it", async () => {
    const content = "Read-only project source\n";
    const relativePath = "docs/README.txt";
    const files = new FakeProjectWorkspaceFiles();
    files.fileHandler = async () => ({
      relativePath, content, language: "text", mediaType: "text/plain",
      byteLength: content.length, truncated: false,
    });
    const tab = projectWorkspaceFileTab(relativePath, "workspace:1");
    const onClose = vi.fn();
    for (const presentation of ["code", "contextual"] as const) {
      await act(async () => root.render(<WorkspaceTabPane
        presentation={presentation} projectId="project:one" tabs={[tab]} activeTabId={tab.id}
        workspaceFiles={files} onActivate={vi.fn()} onClose={onClose} onOpenEvidence={vi.fn()} />));

      const header = container.querySelector(".workspace-file > header");
      if (presentation === "code") {
        expect(header).toBeNull();
        expect(container.textContent).not.toContain(`${content.length} bytes`);
        expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe("Open files");
        expect(container.querySelector(".project-code-workspace__mode")?.textContent).toBe("Read-only · workspac");
        expect(container.querySelector(".project-code-workspace__mode")?.getAttribute("title")).toBe("Commit: workspace:1");
      } else {
        expect(header?.querySelector("span")?.textContent).toBe(relativePath);
        expect(header?.querySelector("small")?.textContent).toBe(`${content.length} bytes`);
      }
      expect(container.querySelector('[role="tab"]')?.getAttribute("title")).toBe(`${relativePath}\nRevision: workspace:1`);
      expect(container.querySelector('[role="tab"]')?.textContent).toBe("README.txt");
      expect(container.querySelector("pre code")?.textContent).toBe(content);

      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Close README.txt"]')?.click());
      expect(onClose).toHaveBeenLastCalledWith(tab.id);
      expect(files.fileRequests.at(-1)).toMatchObject({ projectId: "project:one", relativePath, workspaceRevision: "workspace:1" });
    }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10WS-01/UI-160: project files never alias output files or display a late or mismatched read", async () => {
    const files = new FakeProjectWorkspaceFiles();
    let complete!: (value: OutputFileContent) => void;
    files.fileHandler = () => new Promise((resolve) => { complete = resolve; });
    const read = vi.fn(async () => ({ relativePath: "README.md", content: "published output", language: "text", mediaType: "text/plain", byteLength: 16, truncated: false }));
    const published = fileTab("README.md");
    const source = projectWorkspaceFileTab("README.md", "workspace:1");

    const render = async (active: WorkspaceTab) => { await act(async () => root.render(<main className="project-code-workspace"><WorkspaceTabPane
      presentation="code" projectId="project:one" tabs={[published, source]} activeTabId={active.id}
      outputFiles={{ read }} workspaceFiles={files}
      onOpenEvidence={vi.fn()} onActivate={vi.fn()} onClose={vi.fn()} /></main>)); };
    await render(published);
    expect(container.querySelector("pre code")?.textContent).toBe("published output");
    await render(source);
    expect(container.textContent).not.toContain("published output");
    expect(container.textContent).toContain("Opening README.md");
    expect(container.querySelector(".project-code-workspace > .workspace-tabs > .workspace-tabs__body > .workspace-tabs__state[role='status']")).not.toBeNull();
    expect(container.querySelector("pre code")).toBeNull();
    expect(files.fileRequests[0]).toMatchObject({ projectId: "project:one", relativePath: "README.md", workspaceRevision: "workspace:1" });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => complete({ relativePath: "wrong.txt", content: "unauthorized result", language: "text", mediaType: "text/plain", byteLength: 19, truncated: false }));
    expect(container.textContent).toContain("File unavailable");
    expect(container.textContent).not.toContain("unauthorized result");
    expect(container.querySelector(".project-code-workspace > .workspace-tabs > .workspace-tabs__body > .workspace-tabs__state[role='alert']")).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    // UI-159/160: retry returns to the same pending canvas without restoring stale content.
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click());
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Opening README.md");
    expect(container.querySelector("pre code")).toBeNull();
    expect(files.fileRequests).toHaveLength(2);
    const pending = files.fileRequests.at(-1)!;
    const oldComplete = complete;
    await render(published);
    expect(pending.signal.aborted).toBe(true);
    await act(async () => oldComplete({ relativePath: "README.md", content: "late file body", language: "text", mediaType: "text/plain", byteLength: 14, truncated: false }));
    expect(container.querySelector("pre code")?.textContent).toBe("published output");
    expect(container.textContent).not.toContain("late file body");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  // "UI-159/160 ADR-075 golden contextual workspace"
  {
    // ADR-407: the menu bar's Artifacts menu and a type's list over the artifact catalog (ADR-316 step 2; UI-159/172/173).
    await verifyArtifactsMenuContract();
    await assertUICase("UI-160/166: image previews use revocable blobs, preserve text isolation and clean up on close", async () => {
      const create = vi.fn((_blob: Blob) => "blob:test-image");
      const revoke = vi.fn();
      vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
      const file: OutputMediaContent = { kind: "media", relativePath: "plot.png", mediaType: "image/png", bytes: new Uint8Array([1, 2, 3]), byteLength: 3, truncated: false };
      const tab: WorkspaceTab = { id: "file:plot.png", kind: "file", title: "plot.png", relativePath: "plot.png", agentAttemptId: "attempt:exact" };
      const read = vi.fn(async (_project: string, _path: string, _signal?: AbortSignal, _attempt?: string) => file);
      await act(async () => root.render(<WorkspaceTabPane projectId="project:one" tabs={[tab]} activeTabId={tab.id} outputFiles={{ read }} onActivate={vi.fn()} onClose={vi.fn()} onOpenEvidence={vi.fn()} />));
      await vi.waitFor(async () => {
        await act(async () => Promise.resolve());
        expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:test-image");
      });
      expect(container.querySelector("pre")).toBeNull();
      expect(container.querySelector("iframe,object,embed")).toBeNull();
      expect(container.querySelector("img")?.alt).toBe("plot.png");
      const selectedBlob = create.mock.calls[0]?.[0];
      expect(selectedBlob?.type).toBe("image/png");
      expect(selectedBlob?.size).toBe(file.byteLength);
      expect(read).toHaveBeenCalledWith("project:one", "plot.png", expect.any(AbortSignal), "attempt:exact", undefined);
      const size = [...container.querySelectorAll("button")].find((button) => button.textContent === "Actual size");

      act(() => size?.click());
      expect(container.querySelector(".workspace-media__viewport--actual")).not.toBeNull();

      act(() => container.querySelector("img")?.dispatchEvent(new Event("error")));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("damaged");
      await act(async () => root.render(null));
      expect(revoke).toHaveBeenCalledWith("blob:test-image");
      expect(read.mock.calls[0]?.[2]?.aborted).toBe(true);
    }, { before: [scenarioFixture0], after: [scenarioFixture1, () => vi.unstubAllGlobals()] });

    await assertUICase("UI-160: PDF pages, text, zoom and cancellation never activate document features", async () => {
      vi.stubGlobal("Worker", class { /** Terminates the scripted process observed by the component. */ terminate() {} });
      vi.stubGlobal("ResizeObserver", class { /** Registers the element observed by this browser API fixture. */ observe() {} /** Releases the fixture observer and its retained targets. */ disconnect() {} });
      const cancel = vi.fn();
      const destroy = vi.fn(async () => undefined);
      const render = vi.fn(() => ({ promise: Promise.resolve(), cancel }));
      const getPage = vi.fn(async () => ({ cleanup: vi.fn(), getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render, getTextContent: async () => ({ items: [{ str: "<script>inert PDF text</script>" }] }) }));
      const doc = { numPages: 2, getPage, loadingTask: { destroy } };
      pdf.getDocument.mockReturnValue({ promise: Promise.resolve(doc), destroy });
      const file: OutputMediaContent = { kind: "media", relativePath: "report.pdf", mediaType: "application/pdf", bytes: new Uint8Array([1, 2, 3]), byteLength: 3, truncated: false };
      await act(async () => root.render(<WorkspacePdfView file={file} />));
      expect(container.textContent).toContain("Page 1 of 2");
      expect(container.textContent).toContain("<script>inert PDF text</script>");
      expect(container.querySelector("script,iframe,object,embed,a,form")).toBeNull();
      expect(pdf.getDocument.mock.calls.at(-1)?.[0]).toMatchObject({ data: file.bytes, enableXfa: false, useWasm: false, disableFontFace: true, stopAtErrors: true });
      expect(pdf.getDocument.mock.calls.at(-1)?.[0].data).not.toBe(file.bytes);
      expect(pdf.getDocument.mock.calls.at(-1)?.[0].url).toBeUndefined();

      const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
      expect(button("Previous").disabled).toBe(true);
      await act(async () => button("Next").click());
      expect(getPage).toHaveBeenLastCalledWith(2);
      expect(button("Next").disabled).toBe(true);
      expect(container.textContent).toContain("Page 2 of 2");
      const before = container.querySelector("canvas")!.width;
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click());
      expect(container.querySelector("canvas")!.width).toBeGreaterThan(before);
      await act(async () => root.render(null));
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1, () => vi.unstubAllGlobals()] });

    await assertUICase("UI-160: damaged or protected PDFs fail locally and slow parsing is cancelled", async () => {
      vi.stubGlobal("Worker", class { /** Terminates the scripted process observed by the component. */ terminate() {} });
      vi.stubGlobal("ResizeObserver", class { /** Registers the element observed by this browser API fixture. */ observe() {} /** Releases the fixture observer and its retained targets. */ disconnect() {} });
      const file: OutputMediaContent = { kind: "media", relativePath: "bad.pdf", mediaType: "application/pdf", bytes: new Uint8Array([1]), byteLength: 1, truncated: false };
      for (const name of ["InvalidPDFException", "PasswordException"]) {
        const destroy = vi.fn(async () => undefined);
        pdf.getDocument.mockImplementation(() => ({ promise: Promise.reject(Object.assign(new Error("not shown"), { name })), destroy }));
        await act(async () => root.render(<WorkspacePdfView key={name} file={file} />));
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(name === "PasswordException" ? "Password-protected" : "damaged");
        expect(container.textContent).not.toContain("not shown");
      }
      vi.useFakeTimers();
      const destroy = vi.fn(async () => undefined);
      pdf.getDocument.mockReturnValue({ promise: new Promise(() => undefined), destroy });
      await act(async () => root.render(<WorkspacePdfView key="slow" file={file} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("timed out");
      expect(destroy).toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1, () => { vi.useRealTimers(); vi.unstubAllGlobals(); }] });
    await assertUICase("opens a cited project file in a closable tab without replacing chat", async () => {
        const tabs: readonly WorkspaceTab[] = [{
          id: "file:src/index.html",
          kind: "file",
          title: "index.html",
          relativePath: "src/index.html",
        }];
        const read = vi.fn(async () => ({
          relativePath: "src/index.html",
          content: "<h1>SprintFlow</h1>",
          mediaType: "text/html",
          language: "html",
          byteLength: 19,
          truncated: false,
        }));
        const onClose = vi.fn();
        await act(async () => {
          root.render(
            <WorkspaceTabPane
              projectId="project:one"
              tabs={tabs}
              activeTabId={tabs[0]!.id}
              outputFiles={{ read }}
              onOpenEvidence={vi.fn()}
              onActivate={vi.fn()}
              onClose={onClose}
            />,
          );
        });
        await vi.waitFor(async () => {
          await act(async () => Promise.resolve());
          expect(
            container.querySelector("pre")?.getAttribute("data-syntax-highlight"),
          ).toBe("ready");
        }, { timeout: 10_000 });

        expect(read).toHaveBeenCalledWith(
          "project:one",
          "src/index.html",
          expect.any(AbortSignal),
          undefined,
          undefined,
        );
        expect(container.textContent).toContain("SprintFlow");
        expect(container.querySelector("pre code h1")).toBeNull();
        expect(container.querySelectorAll("pre code span[style*='color']").length).toBeGreaterThan(1);
        expect(container.querySelector("[role=tab]" )?.getAttribute("aria-selected")).toBe("true");
        const close = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Close index.html"]',
        );

        act(() => close?.click());
        expect(onClose).toHaveBeenCalledWith(tabs[0]!.id);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

    await assertUICase("shows a non-selectable line-number gutter without changing highlighted source", async () => {
        const content = "<main>\n  <h1>Orchestra</h1>\n</main>\n";
        const tabs: readonly WorkspaceTab[] = [{
          id: "file:src/index.html",
          kind: "file",
          title: "index.html",
          relativePath: "src/index.html",
        }];
        const read = vi.fn(async () => ({
          relativePath: "src/index.html",
          content,
          mediaType: "text/html",
          language: "html",
          byteLength: content.length,
          truncated: false,
        }));

        await act(async () => {
          root.render(
            <WorkspaceTabPane
              projectId="project:one"
              tabs={tabs}
              activeTabId={tabs[0]!.id}
              outputFiles={{ read }}
              onOpenEvidence={vi.fn()}
              onActivate={vi.fn()}
              onClose={vi.fn()}
            />,
          );
        });
        await vi.waitFor(async () => {
          await act(async () => Promise.resolve());
          expect(
            container.querySelector("pre")?.getAttribute("data-syntax-highlight"),
          ).toBe("ready");
        }, { timeout: 10_000 });

        const gutter = container.querySelector(".workspace-file__line-numbers");
        expect(gutter?.getAttribute("aria-hidden")).toBe("true");
        expect(gutter?.textContent).toBe("1\n2\n3\n4");
        expect(container.querySelector("pre code")?.textContent).toBe(content);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] }, 20_000);

    await assertUICase("renders one tab strip for file, preview, evidence, diff, and browser views", () => {
        const tabs: readonly WorkspaceTab[] = [
          { id: "file:a", kind: "file", title: "a.ts", relativePath: "a.ts" },
          { id: "preview", kind: "preview", title: "Preview" },
          { id: "evidence:a", kind: "evidence", title: "Evidence", coordinate: "e:1" },
          { id: "diff:a", kind: "diff", title: "Review", coordinate: "d:1" },
          { id: "browser:a", kind: "browser", title: "example.com", url: "https://example.com/" },
        ];

        act(() => root.render(
          <WorkspaceTabPane
            projectId="project:one"
            tabs={tabs}
            activeTabId="diff:a"
            onOpenEvidence={vi.fn()}
            onActivate={vi.fn()}
            onClose={vi.fn()}
          />,
        ));
        expect(container.querySelectorAll('[role="tab"]')).toHaveLength(5);
        expect(container.textContent).toContain("authorized diff view");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps a very large source file scrollable without tokenizing it", async () => {
        const content = "const value = 1;\n".repeat(12_000);
        const tabs: readonly WorkspaceTab[] = [{
          id: "file:large.js",
          kind: "file",
          title: "large.js",
          relativePath: "large.js",
        }];
        const read = vi.fn(async () => ({
          relativePath: "large.js",
          content,
          mediaType: "text/javascript",
          language: "javascript",
          byteLength: content.length,
          truncated: false,
        }));

        await act(async () => {
          root.render(
            <WorkspaceTabPane
              projectId="project:one"
              tabs={tabs}
              activeTabId={tabs[0]!.id}
              outputFiles={{ read }}
              onOpenEvidence={vi.fn()}
              onActivate={vi.fn()}
              onClose={vi.fn()}
            />,
          );
        });
        await act(async () => Promise.resolve());

        expect(container.querySelector("pre")?.getAttribute("data-syntax-highlight")).toBe("plain");
        expect(container.querySelector("pre code")?.textContent).toBe(content);
        expect(container.querySelector("pre code span")).toBeNull();
        const lineNumbers = container.querySelector(
          ".workspace-file__line-numbers",
        )?.textContent?.split("\n");
        expect(lineNumbers).toHaveLength(12_001);
        expect(lineNumbers?.at(-1)).toBe("12001");
        expect(container.textContent).toContain("Syntax coloring is paused for this large file.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
