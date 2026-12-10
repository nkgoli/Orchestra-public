/**
 * NFR-UX-001/P10-08 (P10A11YAUTO-01): the app's views pass axe-core's WCAG 2.2 A/AA and best-practice rules as they draw.
 * The project screen draws Chat, the right panel, the Plan board, Code with a file open and every Settings tab; Design mode,
 * the Mind map and Plan's diagram tabs draw over the testkit's fakes, as their panes do. jsdom has no layout or paint, so
 * contrast, target sizes and focus rings stay with the browser check. Puck's editor keeps the
 * upstream findings named in PUCK_UPSTREAM while Click through is off. Run by the chat scenario (P10TEST-01 scenario budget).
 */
import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { MessageEntry } from "../../core/chat-activity.js";
import type { ScopeDescriptor } from "../../core/scope.js";
import type { WorkspaceAgent } from "../FactoryWorkspaceShared.js";
import { ProjectCockpit, type ProjectCockpitCommands } from "../ProjectCockpit.js";
import { ProjectResumeStore } from "../project-resume-store.js";
import DesignWorkspace from "../DesignWorkspace.js";
import ProjectDiagrams from "../ProjectDiagrams.js";
import { PlanTabs } from "../plan-tabs.js";
import type { ProjectDiagramKind } from "../../core/project-diagrams.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { FakeProjectDesigns, bakeryHtmlView, designSummary, emberfallView, landingView, shopView, storefrontView }
  from "../../../../testkit/ui/fake-project-designs.js";
import { FakeProjectDiagrams, diagramSummary, paymentSequenceView, platformArchitectureView, releaseIdeasView, signInFlowView }
  from "../../../../testkit/ui/fake-project-diagrams.js";
import { parallelWorkPlan } from "../../../../testkit/ui/fake-project-plans.js";
import { FakeProjectWorkspaceFiles, projectWorkspaceDirectoryFixture } from "../../../../testkit/ui/fake-project-workspace-files.js";
import "../create-agent-runtime-connectors.js";
import appPage from "../../../index.html?raw";
import chatPage from "../../../chat.html?raw";

const NOW = "2026-12-09T12:00:00.000Z";

/** WCAG 2.2 A and AA, and axe's best practices. */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa", "best-practice"];
// jsdom lays nothing out and paints nothing: contrast and target sizes need the browser check.
const LAYOUT_RULES = ["color-contrast", "color-contrast-enhanced", "target-size"];

/**
 * Puck's editor, upstream, while Click through is off: each
 * draggable block wrapper is a `role="button"` that holds the wrappers of the blocks inside it, and the Outline's empty zones
 * put a `div` straight in a `ul`. Nothing else is excused, and only inside Puck's own markup.
 */
const PUCK_UPSTREAM: Readonly<Record<string, (node: axe.NodeResult) => boolean>> = {
  "nested-interactive": (node) => /^<div[^>]*data-puck-component/u.test(node.html),
  list: (node) => /class="_LayerTree/u.test(node.html),
};

/** One violation per line: the rule, its impact and where it fired. */
function describe(violations: readonly axe.Result[]): string[] {
  return violations.flatMap(({ id, impact, nodes }) => nodes.map((node) => `${id} (${impact ?? "unknown"}): ${node.target.join(" ")} ${node.failureSummary?.replace(/\s+/gu, " ") ?? ""}`));
}

/** Runs axe over the whole page, portals included, and returns what fails, less the excused upstream findings. */
async function audit(excuse: Readonly<Record<string, (node: axe.NodeResult) => boolean>> = {}): Promise<string[]> {
  const results = await axe.run(document, {
    runOnly: { type: "tag", values: TAGS },
    rules: Object.fromEntries(LAYOUT_RULES.map((rule) => [rule, { enabled: false }])),
    resultTypes: ["violations"],
  });
  return describe(results.violations.map((violation) => ({ ...violation,
    nodes: violation.nodes.filter((node) => excuse[violation.id]?.(node) !== true) })).filter(({ nodes }) => nodes.length > 0));
}

let container: HTMLDivElement;
let root: Root;
let scrollIntoView: Element["scrollIntoView"] | undefined;

const fixtures = {
  before: [() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Puck's editor asks whether the window is wide and measures as it loads; jsdom answers that it is wide and never reports a size.
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media, onchange: null, addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {}, dispatchEvent: () => false }));
    vi.stubGlobal("ResizeObserver", globalThis.ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("DOMMatrixReadOnly", globalThis.DOMMatrixReadOnly ?? class { a = 1; d = 1; multiply() { return this; } });
    scrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    window.localStorage.clear();
    new ProjectResumeStore(window.localStorage).beginPresentation();
    // The app's pages name their language and title (checked below); the test page stands in for them.
    document.documentElement.lang = "en";
    document.title = "Orchestra";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.removeAttribute("lang");
    document.title = "";
    if (scrollIntoView === undefined) delete (Element.prototype as Partial<Element>).scrollIntoView;
    else Element.prototype.scrollIntoView = scrollIntoView;
    vi.unstubAllGlobals();
  }],
};

/** Lets lazy panes, the fakes' reads and the editor's chunks settle. */
async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => { await vi.dynamicImportSettled(); await Promise.resolve(); });
}

/** Presses a button as the human does, then lets the view settle. */
async function press(target: HTMLElement | undefined, name = "button") {
  if (target === undefined) throw new Error(`not found: ${name}`);
  await act(async () => { target.click(); });
  await settle();
}

/** A button anywhere on the page by its text or accessible name. */
function button(name: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name);
}

/** One of the top bar's view pills (ADR-409). */
function viewPill(name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("[aria-label='Project navigation'] [role='tab']")]
    .find((candidate) => candidate.querySelector(".workspace-view-tabs__label")?.textContent === name);
}

// The project screen: the journey scenario's project, its Agent and a subagent, a conversation, and a plan with a phase to review.
const scope: ScopeDescriptor = { organization: "Acme Corp", environment: "Development", projectId: "project-1", projectName: "Project Alpha",
  dataClassification: "internal", authorizationGeneration: "auth-1" };
const agentMessage: MessageEntry = { kind: "message", eventId: "event-agent", channelId: "channel-1", committedAt: NOW, reconcilesProvisionalIds: [],
  messageId: "message-agent", author: { kind: "agent", displayName: "Maya", attribution: { logicalRole: "Project Lead", attemptNumber: 1,
    executor: "Codex", executionLocation: "local" } }, body: "I have split the outcome into **implementation** and review work:\n\n- the page\n- its checks" };
const humanMessage: MessageEntry = { kind: "message", eventId: "event-human", channelId: "channel-1", committedAt: NOW, reconcilesProvisionalIds: [],
  messageId: "message-human", author: { kind: "human", displayName: "You" }, body: "Build the landing page." };
const lead: WorkspaceAgent = { id: "manager-1", name: "Maya", role: "Project Manager", color: "#6656d9" };
const artist: WorkspaceAgent = { id: "artist", name: "Artist", role: "Artist", color: "#efb357" };

function projection(): ProjectCockpitProjection {
  return {
    scope, projects: [{ id: "project-1", name: "Project Alpha", attentionCount: 1 }], registryVersion: 1, projectRevision: 1, loadedProjectId: "project-1",
    channels: [{ id: "channel-1", name: "Project room", kind: "projectRoom", unreadCount: 0, needsDecisionCount: 1 }],
    selectedChannelId: "channel-1", selectedChannelVersion: 3, crossProjectAttentionCount: 1,
    committed: [humanMessage, agentMessage], teamConversations: [], provisional: [], phases: [], now: NOW,
    brief: { projectId: "project-1", asOf: NOW, stale: false, dropped: [], segments: [] },
    intervention: { outcome: { status: "idle" } }, availableInterventions: [], dashboard: { cards: [], queue: [], totalAttentionCount: 1 },
    workspaceTeam: { manager: lead, consultants: [artist] },
    workHierarchy: { asOfPosition: "42", truncated: false, items: [], plan: parallelWorkPlan() },
  };
}

function commands(): ProjectCockpitCommands {
  return { selectProject: vi.fn(), selectChannel: vi.fn(), openSection: vi.fn(), openRoute: vi.fn(), openEvidence: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(true), replaceWorkspaceTeam: vi.fn(async (team) => structuredClone(team)), promote: vi.fn(),
    decideApproval: vi.fn(), intervene: vi.fn(), invokeCanvasAction: vi.fn() };
}

/** Draws the project screen, in the team conversation as a launched project opens, or on its team setup. */
async function renderProject(workspaceFiles?: FakeProjectWorkspaceFiles, screen: "workspace" | "setup" = "workspace") {
  await act(async () => root.render(<ProjectCockpit projection={projection()} commands={commands()}
    initialWorkspacePresentation={{ screen, workspaceLaunched: true, activeChannel: { kind: "team" }, minimizedConversations: {} }}
    {...(workspaceFiles === undefined ? {} : { workspaceFiles })} />));
  await settle();
}

/** Draws Design mode over the fake designs, opening one. */
async function renderDesigns(name: string) {
  const views = [emberfallView(), shopView(), storefrontView(), landingView(), bakeryHtmlView()];
  const client = new FakeProjectDesigns(new Map(views.map((view) => [view.name, view])));
  // Each design opens afresh, in Click through, as a project opens Design mode.
  await act(async () => root.render(<main><DesignWorkspace key={name} cockpit={{ loadedProjectId: "project-1", workHierarchy: { asOfPosition: "1", truncated: false,
    items: [], designs: views.map(designSummary) } }} commands={{}} designs={client} dock={{ hidden: false, onHiddenChange: () => {} }}
    onClose={() => {}} onAskAgent={() => {}} focus={{ name, visit: 1 }} /></main>));
  await settle();
}

/** Draws one of Plan's diagram tabs, or the Mind map, over the fake diagrams. */
async function renderDiagram(kind: ProjectDiagramKind) {
  const views = [releaseIdeasView(), platformArchitectureView(), signInFlowView(), paymentSequenceView()];
  const client = new FakeProjectDiagrams(new Map(views.map((view) => [view.name, view])));
  await act(async () => root.render(<main><ProjectDiagrams kind={kind} diagrams={views.map(diagramSummary)} projectId="project-1" client={client}
    tabs={<PlanTabs view={kind} plan diagrams onView={() => {}} />} onSelect={() => {}} /></main>));
  await settle();
}

/** NFR-UX-001/P10-08: every view the app suite can draw passes axe-core's WCAG 2.2 A/AA and best-practice rules. */
export async function verifyAccessibilityContract(): Promise<void> {
  await assertUICase("NFR-UX-001: the app's pages name their language and title", () => {
    for (const page of [appPage, chatPage]) {
      expect(page).toMatch(/<html lang="en">/u);
      expect(page).toMatch(/<title>[^<]+<\/title>/u);
    }
  }, { before: [], after: [] });

  await assertUICase("NFR-UX-001: the check finds what it is for", async () => {
    // A control: an unnamed button and a picture without words fail here, so the views' clean results below mean something.
    await act(async () => root.render(<main><h1>Control</h1><button type="button" /><img src="data:," /></main>));
    expect((await audit()).map((line) => line.split(" ")[0])).toEqual(expect.arrayContaining(["button-name", "image-alt"]));
  }, fixtures);

  await assertUICase("NFR-UX-001: Chat, the right panel, the menus and every Settings tab", async () => {
    await renderProject();
    expect(document.body.textContent).toContain("Build the landing page.");
    expect(document.body.textContent).toContain("Phase 1: Art is ready for your review");
    expect.soft(await audit()).toEqual([]);
    await press(button("Show right panel"), "Show right panel");
    expect(document.querySelector("[aria-label='Contextual workspace']")).not.toBeNull();
    expect.soft(await audit()).toEqual([]);
    await press(button("Hide right panel"), "Hide right panel");
    const failures: string[] = [];
    const menus = [...document.querySelectorAll<HTMLButtonElement>("[role='menubar'] [aria-haspopup='menu']")];
    expect(menus.map(({ textContent }) => textContent)).toEqual(expect.arrayContaining(["File", "Artifacts", "Help"]));
    for (const menu of menus) {
      await press(menu, menu.textContent ?? "menu");
      expect(document.querySelector("[role='menu']")).not.toBeNull();
      failures.push(...(await audit()).map((line) => `${menu.textContent} menu: ${line}`));
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      await settle();
    }
    await press(button("Settings"), "Settings");
    const tabs = [...document.querySelectorAll<HTMLButtonElement>(".factory-settings-sheet [role='tab']")];
    expect(tabs.length).toBeGreaterThanOrEqual(5);
    for (const tab of tabs) {
      await press(tab, tab.textContent ?? "tab");
      expect(tab.getAttribute("aria-selected")).toBe("true");
      failures.push(...(await audit()).map((line) => `${tab.textContent}: ${line}`));
    }
    expect.soft(failures).toEqual([]);
  }, fixtures, 60_000);

  await assertUICase("NFR-UX-001: the team setup screen", async () => {
    await renderProject(undefined, "setup");
    expect(document.querySelector(".factory-setup")).not.toBeNull();
    expect.soft(await audit()).toEqual([]);
  }, fixtures);

  await assertUICase("NFR-UX-001: the Plan board, a chosen step, and the Mind map and Design steps on the project screen", async () => {
    await renderProject();
    const failures: string[] = [];
    await press(viewPill("Plan"), "Plan");
    expect(document.querySelector(".planning-board")).not.toBeNull();
    failures.push(...(await audit()).map((line) => `Plan: ${line}`));
    await press(document.querySelector<HTMLButtonElement>(".planning-node") ?? undefined, "plan step");
    expect(document.querySelector(".planning-details")).not.toBeNull();
    failures.push(...(await audit()).map((line) => `Plan step: ${line}`));
    for (const view of ["Mind map", "Design"]) {
      await press(viewPill(view), view);
      expect(document.querySelector(`section[aria-label='${view}']`)).not.toBeNull();
      failures.push(...(await audit()).map((line) => `${view}: ${line}`));
    }
    expect.soft(failures).toEqual([]);
  }, fixtures, 30_000);

  await assertUICase("NFR-UX-001: Code with its search and a file open in the editor", async () => {
    const files = new FakeProjectWorkspaceFiles(projectWorkspaceDirectoryFixture("project-1"));
    files.currentFiles.set("src/render.ts", { content: "export function render() {}\nrender();\n", language: "typescript" });
    files.searchHandler = async ({ kind, query }) => ({ workspaceRevision: `folder:${"f".repeat(64)}`, kind, query, truncated: false,
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true }, results: [{ kind: "file", relativePath: "src/render.ts", name: "render.ts" }] });
    await renderProject(files);
    await press(viewPill("Code"), "Code");
    expect(document.querySelector("section[aria-label='Project code']")).not.toBeNull();
    expect.soft(await audit()).toEqual([]);
    const input = document.querySelector<HTMLInputElement>("[aria-label='Search project code']")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "render");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector(".project-code-search__list button")).not.toBeNull());
    expect.soft(await audit()).toEqual([]);
    await press(document.querySelector<HTMLButtonElement>(".project-code-search__list button")!, "search result");
    await vi.waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
    expect.soft(await audit()).toEqual([]);
  }, fixtures, 30_000);

  await assertUICase("NFR-UX-001/UI-175: Design mode in Click through and while editing", async () => {
    const failures: string[] = [];
    const edited: string[] = [];
    for (const name of ["emberfall", "shop", "storefront", "landing", "bakery"]) {
      await renderDesigns(name);
      expect(document.querySelector("section[aria-label='Design'] h1")?.textContent).not.toBe("Designs");
      failures.push(...(await audit()).map((line) => `${name}: ${line}`));
      const clickThrough = button("Click through");
      if (clickThrough?.getAttribute("aria-pressed") !== "true") continue;
      await press(clickThrough, "Click through");
      expect(document.querySelector("[data-puck-component]")).not.toBeNull();
      edited.push(name);
      failures.push(...(await audit(PUCK_UPSTREAM)).map((line) => `${name} (editing): ${line}`));
    }
    // The block designs open in the editor; an HTML design has no block editor (ADR-404).
    expect(edited).toEqual(["emberfall", "shop", "storefront", "landing"]);
    expect.soft(failures).toEqual([]);
  }, fixtures, 60_000);

  await assertUICase("NFR-UX-001/UI-172: the Mind map and Plan's diagram tabs", async () => {
    const failures: string[] = [];
    for (const kind of ["mindmap", "architecture", "flowchart", "sequence"] as const) {
      await renderDiagram(kind);
      expect(document.querySelector(`.diagram-canvas[data-kind='${kind}']`)).not.toBeNull();
      failures.push(...(await audit()).map((line) => `${kind}: ${line}`));
    }
    expect.soft(failures).toEqual([]);
  }, fixtures, 30_000);
}
