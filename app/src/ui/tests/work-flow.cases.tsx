// ADR-405: the project's one flow in the app: the rail's steps and where each stands, each empty step's request, and mind maps opening the Mind map step.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { WorkspaceViewTabs, type WorkspaceViewTabsProps } from "../WorkspaceViewTabs.js";
import { FLOW_STEPS, flowStarter, flowStepView, type WorkFlow } from "../flow-steps.js";
import { useWorkspaceSidebar } from "../use-workspace-sidebar.js";
import PlanWorkspace, { type PlanWorkspaceProps } from "../PlanWorkspace.js";
import DesignWorkspace from "../DesignWorkspace.js";
import { blankWorkPlan } from "../../../../testkit/ui/fake-project-plans.js";
import { FakeProjectDesigns } from "../../../../testkit/ui/fake-project-designs.js";
import { assertUICase } from "../../tests/scenario-case.js";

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
const fixtures = { before: [scenarioFixture0], after: [scenarioFixture1] };

/** A project's flow as the service projects it: a new project unless a step says otherwise. */
function flow(overrides: Partial<WorkFlow> = {}): WorkFlow {
  return { current: "mindmap", mindmap: { mindMaps: 0 }, design: { designs: 0, screens: 0 }, plan: { state: "notStarted", phases: 0 },
    code: { state: "notStarted" }, ...overrides };
}

const recipeMap = { name: "recipe-app", title: "Recipe app" };
const recipeDesign = { name: "recipe-screens", title: "Recipe screens" };

/** Lets the lazy views and their reads settle. */
async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => { await vi.dynamicImportSettled(); await Promise.resolve(); });
}

/** Finds a rendered button by its accessible label or text. */
function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
    entry.getAttribute("aria-label") === name || entry.textContent?.trim() === name);
  if (found === undefined) throw new Error(`Missing button: ${name}`);
  return found;
}

/** The sidebar's state from inside a rendered component, as the workspace holds it. */
const harness: { sidebar?: ReturnType<typeof useWorkspaceSidebar> } = {};
function SidebarHarness() {
  harness.sidebar = useWorkspaceSidebar("project-1", undefined, undefined);
  return null;
}

/** UI-171/UI-157/ADR-405: the project's one flow, Mind map › Design › Plan › Code. */
export async function verifyWorkFlowContract(): Promise<void> {
  await assertUICase("ADR-405: each step's line and state come from the projected flow, formatted as given", () => {
    const view = (current: WorkFlow) => FLOW_STEPS.map((step) => { const { text, status } = flowStepView(current, step); return [step, text, status]; });
    // A new project stands on the Mind map step; the build waits for the plan.
    expect(view(flow())).toEqual([["mindmap", "Not started", "current"], ["design", "Not started", "notStarted"],
      ["plan", "Not started", "notStarted"], ["code", "After the plan", "notStarted"]]);
    // Behind the step in hand, a step with work is done.
    expect(view(flow({ current: "design", mindmap: { mindMaps: 2, latest: recipeMap }, design: { designs: 1, screens: 4, latest: recipeDesign } })).slice(0, 2))
      .toEqual([["mindmap", "2 mind maps", "done"], ["design", "1 design · 4 screens", "current"]]);
    // A step the project skipped, such as a report's designs, stays not started.
    expect(view(flow({ current: "plan", mindmap: { mindMaps: 1, latest: recipeMap }, plan: { state: "inReview", phases: 3 } })).slice(0, 3))
      .toEqual([["mindmap", "1 mind map", "done"], ["design", "Not started", "notStarted"], ["plan", "Waiting for your approval", "current"]]);
    expect(flowStepView(flow({ current: "plan", plan: { state: "draft", phases: 0 } }), "plan").text).toBe("Draft");
    expect(flowStepView(flow({ current: "plan", plan: { state: "draft", phases: 1 } }), "plan").text).toBe("Draft · 1 phase");
    // The build: the phase in hand by its place among the build phases, waiting for the human, then done.
    const accepted = { state: "accepted" as const, phases: 3 };
    const phase = { position: 2, of: 3, title: "Core build" };
    expect(view(flow({ current: "code", plan: accepted, code: { state: "building", phase } })).slice(2))
      .toEqual([["plan", "Approved · 3 phases", "done"], ["code", "Building phase 2 of 3", "current"]]);
    expect(flowStepView(flow({ current: "code", plan: accepted, code: { state: "inReview", phase } }), "code").text).toBe("Phase 2 of 3 waits for you");
    expect(flowStepView(flow({ current: "code", plan: accepted, code: { state: "inReview", phase } }), "code", true).text).toBe("Continuing automatically");
    expect(flowStepView(flow({ current: "code", plan: accepted, code: { state: "building" } }), "code").text).toBe("Building");
    expect(flowStepView(flow({ current: "code", plan: accepted, code: { state: "done" } }), "code")).toEqual({ text: "Done", status: "done" });
  }, fixtures);

  await assertUICase("ADR-405: an empty step offers its request, citing the step before it", () => {
    expect(flowStarter(flow(), "mindmap")).toEqual({ label: "Ask the Agent for a mind map",
      words: "Mind map this project: its people, its features and its constraints." });
    expect(flowStarter(flow({ mindmap: { mindMaps: 1, latest: recipeMap } }), "mindmap")).toBeUndefined();
    expect(flowStarter(flow(), "design")).toEqual({ label: "Ask the Agent to design the screens", words: "Design the main screens of this app." });
    expect(flowStarter(flow({ mindmap: { mindMaps: 1, latest: recipeMap } }), "design")?.words)
      .toBe("Design the screens for the features in Diagrams/recipe-app.");
    expect(flowStarter(flow({ design: { designs: 1, screens: 3, latest: recipeDesign } }), "design")).toBeUndefined();
    // The Plan step asks only while no plan is recorded and a design exists.
    expect(flowStarter(flow({ design: { designs: 1, screens: 3, latest: recipeDesign } }), "plan")).toEqual({ label: "Ask the Agent to plan it",
      words: "Plan how to build the screens in Designs/recipe-screens, in phases." });
    expect(flowStarter(flow(), "plan")).toBeUndefined();
    expect(flowStarter(flow({ design: { designs: 1, screens: 3, latest: recipeDesign }, plan: { state: "draft", phases: 2 } }), "plan")).toBeUndefined();
    expect(flowStarter(flow(), "code")).toBeUndefined();
  }, fixtures);

  await assertUICase("ADR-409: the top bar's pills list Chat, then the numbered steps; the step in hand is marked, done steps checked, and each says where it stands", async () => {
    const onOpenMap = vi.fn(), onViewChange = vi.fn();
    const props: WorkspaceViewTabsProps = { view: "chat", onViewChange, onOpenMap, onOpenPlan: vi.fn(), onOpenDesign: vi.fn(), agentReady: true,
      flow: flow({ current: "design", mindmap: { mindMaps: 2, latest: recipeMap }, design: { designs: 1, screens: 4, latest: recipeDesign } }) };
    await act(async () => { root.render(<WorkspaceViewTabs {...props} />); });
    const pills = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Project navigation"] [role="tab"]')];
    const name = (pill: HTMLButtonElement) => container.ownerDocument.getElementById(pill.getAttribute("aria-labelledby") ?? "")?.textContent;
    const said = (pill: HTMLButtonElement) => container.ownerDocument.getElementById(pill.getAttribute("aria-describedby") ?? "")?.textContent ?? null;
    expect(pills().map(name)).toEqual(["Chat", "Mind map", "Design", "Plan", "Code"]);
    expect(pills().map(said)).toEqual([null, "2 mind maps", "1 design · 4 screens", "Not started", "After the plan"]);
    expect(pills().map((pill) => pill.dataset.flow ?? null)).toEqual([null, "done", "current", "notStarted", "notStarted"]);
    expect(pills().map((pill) => pill.getAttribute("aria-current"))).toEqual([null, null, "step", null, null]);
    // Hover and focus show each pill's name and where its step stands.
    expect(pills().map((pill) => pill.dataset.tip)).toEqual(["Chat with the Agent", "Mind map · 2 mind maps", "Design · 1 design · 4 screens",
      "Plan · Not started", "Code · After the plan"]);
    // Each step's number is drawn from its place in the flow; a done step shows a check instead.
    const numbers = pills().map((pill) => pill.querySelector<HTMLElement>(".workspace-view-tabs__number"));
    expect(numbers.map((number) => number?.dataset.number ?? null)).toEqual([null, "1", "2", "3", "4"]);
    expect(numbers[1]!.querySelector("svg.factory-icon")).not.toBeNull();
    expect(numbers[2]!.childElementCount).toBe(0);
    // The plan can start before the artwork arrives. Only the last real screen earns the checkmark.
    const designFlow = (readyScreens: number) => flow({ current: "plan", plan: { state: "draft", phases: 1 },
      design: { designs: 1, screens: 5, readyScreens, latest: recipeDesign } });
    for (const ready of [0, 1, 4]) {
      await act(async () => { root.render(<WorkspaceViewTabs {...props} flow={designFlow(ready)} />); });
      expect(pills()[2]!.dataset.flow).toBe("inProgress");
      expect(said(pills()[2]!)).toBe(`Design in progress · ${ready} of 5 screens ready`);
      expect(numbers[2]!.querySelector("svg")).toBeNull();
      expect(pills()[3]!.getAttribute("aria-current")).toBe("step");
    }
    await act(async () => { root.render(<WorkspaceViewTabs {...props} flow={designFlow(5)} />); });
    expect(pills()[2]!.dataset.flow).toBe("done");
    expect(numbers[2]!.querySelector("svg.factory-icon")).not.toBeNull();
    expect(flowStepView({ ...designFlow(5), current: "design" }, "design").status).toBe("done");
    // ADR-311: what waits on the human in the plan rides on the Plan pill, and its description says so.
    await act(async () => { root.render(<WorkspaceViewTabs {...props} planWaiting={2} />); });
    expect(pills()[3]!.querySelector<HTMLElement>(".workspace-toolbar__badge")?.dataset.count).toBe("2");
    expect(said(pills()[3]!)).toBe("Not started · 2 waiting on you");
    expect(name(pills()[3]!)).toBe("Plan");
    // Mind map opens the flow's first step; the arrow keys and End move along the pills and open them.
    await act(async () => { pills()[1]!.click(); });
    expect(onOpenMap).toHaveBeenCalledTimes(1);
    const key = async (pill: HTMLButtonElement, value: string) => act(async () => {
      pill.focus();
      pill.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));
    });
    await key(pills()[0]!, "ArrowRight");
    expect(onOpenMap).toHaveBeenCalledTimes(2);
    expect(container.ownerDocument.activeElement).toBe(pills()[1]);
    await key(pills()[0]!, "End");
    expect(onViewChange).toHaveBeenLastCalledWith("code");
    await key(pills()[0]!, "ArrowLeft");
    expect(onViewChange).toHaveBeenCalledTimes(2);
    // The view on show is the one the keyboard lands on first.
    expect(pills().map((pill) => pill.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    // Without the projection the pills say nothing about where the steps stand.
    await act(async () => { root.render(<WorkspaceViewTabs {...props} flow={undefined} />); });
    expect(pills().map(said)).toEqual([null, null, null, null, null]);
    // Over team setup, which is no view, none is raised: the first pill that opens takes the Tab key, and without the Agent
    // only Code opens.
    await act(async () => { root.render(<WorkspaceViewTabs {...props} view={undefined} />); });
    expect(pills().map((pill) => [pill.getAttribute("aria-selected"), pill.tabIndex, pill.disabled])).toEqual([["false", 0, false],
      ["false", -1, false], ["false", -1, false], ["false", -1, false], ["false", -1, false]]);
    await act(async () => { pills()[0]!.click(); });
    expect(onViewChange).toHaveBeenLastCalledWith("chat");
    await act(async () => { root.render(<WorkspaceViewTabs {...props} view={undefined} agentReady={false} />); });
    expect(pills().map((pill) => [pill.tabIndex, pill.disabled])).toEqual([[-1, true], [-1, true], [-1, true], [-1, true], [0, false]]);
  }, fixtures);

  await assertUICase("ADR-405: a starter and a mind map open the Mind map step; another diagram opens on its own Plan mode tab", async () => {
    await act(async () => { root.render(<SidebarHarness />); });
    const sidebar = () => harness.sidebar!;
    const place = () => sidebar().plan.places.get("project-1");
    expect([sidebar().mapActive, sidebar().planActive, sidebar().canvasMode]).toEqual([false, false, false]);
    act(() => sidebar().startPlan());
    expect([sidebar().mapActive, sidebar().planActive, sidebar().canvasMode, sidebar().views.view]).toEqual([true, false, true, "map"]);
    expect(sidebar().railProps.sidebarTab).toBe("map");
    // A mind map opened from the Artifacts menu is chosen on the Mind map step; Plan mode keeps its own tab (ADR-407).
    act(() => sidebar().startPlan("mindmap", { kind: "mindmap", name: "ideas" }));
    expect([sidebar().mapActive, place()?.view, place()?.diagram?.mindmap]).toEqual([true, "flow", "ideas"]);
    act(() => sidebar().startPlan("architecture", { kind: "architecture", name: "system" }));
    expect([sidebar().planActive, sidebar().mapActive, place()?.view, place()?.diagram]).toEqual([true, false, "architecture", { mindmap: "ideas", architecture: "system" }]);
    // ADR-407: the Artifacts menu's plan opens the phases in the layout they were left in, Flow before any.
    expect(sidebar().phasesLayout()).toBe("flow");
    sidebar().plan.places.set("project-1", { ...place()!, layout: "board" });
    expect(sidebar().phasesLayout()).toBe("board");
    sidebar().plan.places.set("project-1", { ...place()!, view: "list" });
    expect(sidebar().phasesLayout()).toBe("list");
    // Map this code opens Plan mode on its phases.
    act(() => sidebar().startPlan("flow"));
    expect([sidebar().planActive, place()?.view]).toEqual([true, "flow"]);
    // The Mind map step toggles like the other modes.
    act(() => sidebar().toggleMap());
    expect(sidebar().mapActive).toBe(true);
    act(() => sidebar().toggleMap());
    expect([sidebar().mapActive, sidebar().planActive, sidebar().canvasMode]).toEqual([false, false, false]);
  }, fixtures);

  await assertUICase("ADR-405: the Mind map step draws the mind maps and, with none yet, leaves the request for one in the message box", async () => {
    const onAskAgent = vi.fn(), onHiddenChange = vi.fn(), onClose = vi.fn();
    const props = (overrides: Partial<PlanWorkspaceProps> = {}): PlanWorkspaceProps => ({
      cockpit: { loadedProjectId: "project-1", workHierarchy: { asOfPosition: "1", truncated: false, items: [], blankPlan: blankWorkPlan(), flow: flow() } },
      agents: [], commands: {}, onOpenTab: vi.fn(), onClose, onAskAgent, dock: { hidden: true, onHiddenChange }, step: "map", ...overrides });
    await act(async () => { root.render(<PlanWorkspace {...props()} />); });
    await settle();
    const step = container.querySelector<HTMLElement>("section[aria-label='Mind map']")!;
    expect(step.querySelector("h1.plan-workspace__step")?.textContent).toBe("Mind map");
    expect(step.querySelector("[aria-label='Plan mode']")).toBeNull();
    expect(step.querySelector(".project-diagrams__empty h2")?.textContent).toBe("No mind maps yet");
    expect(step.querySelector(".project-diagrams__empty p")?.textContent)
      .toContain("“Mind map this project: its people, its features and its constraints.”");
    // The request waits in the message box, so the docked chat opens to show it; Orchestra sends nothing.
    await act(async () => { button("Ask the Agent for a mind map").click(); });
    expect(onHiddenChange).toHaveBeenCalledWith(false);
    expect(onAskAgent).toHaveBeenCalledWith("Mind map this project: its people, its features and its constraints.");
    await act(async () => { button("Close the mind map").click(); });
    expect(onClose).toHaveBeenCalledTimes(1);

    // The Plan step, while no plan is recorded and a design exists, asks for a plan that builds the newest design's screens.
    const designed = flow({ current: "design", mindmap: { mindMaps: 1, latest: recipeMap }, design: { designs: 1, screens: 3, latest: recipeDesign } });
    await act(async () => { root.render(<PlanWorkspace {...props({ step: "plan", cockpit: { loadedProjectId: "project-1",
      workHierarchy: { asOfPosition: "1", truncated: false, items: [], blankPlan: blankWorkPlan(), flow: designed } } })} />); });
    await settle();
    const next = () => container.querySelector<HTMLElement>(".plan-workspace__next");
    expect(next()?.textContent).toContain("Plan how to build the screens in Designs/recipe-screens, in phases.");
    expect(container.querySelector("section[aria-label='Plan'] [aria-label='Plan mode'] button[aria-pressed='true']")?.textContent).toBe("Phases");
    await act(async () => { button("Ask the Agent to plan it").click(); });
    expect(onAskAgent).toHaveBeenLastCalledWith("Plan how to build the screens in Designs/recipe-screens, in phases.");
    // Once a plan is recorded the step no longer asks.
    await act(async () => { root.render(<PlanWorkspace {...props({ step: "plan", cockpit: { loadedProjectId: "project-1",
      workHierarchy: { asOfPosition: "1", truncated: false, items: [], plan: { ...blankWorkPlan(), version: 1 },
        flow: { ...designed, current: "plan", plan: { state: "draft", phases: 0 } } } } })} />); });
    await settle();
    expect(next()).toBeNull();
  }, fixtures);

  await assertUICase("ADR-405: with no design yet, Design mode's request names the newest mind map's features", async () => {
    const onAskAgent = vi.fn();
    await act(async () => { root.render(<DesignWorkspace cockpit={{ loadedProjectId: "project-1", workHierarchy: { asOfPosition: "1", truncated: false, items: [],
      flow: flow({ mindmap: { mindMaps: 1, latest: recipeMap } }) } }} commands={{}} designs={new FakeProjectDesigns(new Map())}
      dock={{ hidden: false, onHiddenChange: vi.fn() }} onAskAgent={onAskAgent} />); });
    await settle();
    expect(container.querySelector(".design-workspace__empty p")?.textContent)
      .toBe("Ask the Agent in the conversation, for example: “Design the screens for the features in Diagrams/recipe-app.” Or start one with New design.");
    await act(async () => { button("Ask the Agent to design the screens").click(); });
    expect(onAskAgent).toHaveBeenCalledWith("Design the screens for the features in Diagrams/recipe-app.");
  }, fixtures);
}
