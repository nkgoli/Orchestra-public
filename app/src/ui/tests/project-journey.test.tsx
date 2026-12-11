// Verifies ADR-492's guided journey: where it stands on the flow, the words each step sends, its record, and its screens.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { WorkFlow } from "../flow-steps.js";
import {
  beginJourney, featureTreeWords, homeScreenWords, journeyPath, journeyRequestMade, journeyScreen, journeyStage, journeyView, mindMapWords,
  ONE_STEP, otherScreensWords, readJourney, writeJourney,
} from "../project-journey.js";
import { useProjectJourney, type ProjectJourneyInput } from "../use-project-journey.js";
import { MAP_CODE_EDIT } from "../PlanWelcome.js";
import { assertUICase } from "../../tests/scenario-case.js";
import journeyStyles from "../project-journey.css?raw";

let container: HTMLDivElement;
let root: Root;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
};
const scenarioFixture1 = () => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); window.localStorage.clear(); };

/** A flow with nothing made yet, changed as a case needs. */
function flowOf(change: Partial<{ mindMaps: number; designs: number; screens: number; plan: WorkFlow["plan"]["state"]; phases: number;
  code: WorkFlow["code"]["state"] }> = {}): WorkFlow {
  const mindMaps = change.mindMaps ?? 0, designs = change.designs ?? 0;
  return {
    current: "mindmap",
    mindmap: { mindMaps, ...(mindMaps > 0 ? { latest: { name: "cozy-farm", title: "Cozy farm" } } : {}) },
    design: { designs, screens: change.screens ?? 0, ...(designs > 0 ? { latest: { name: "cozy-farm-ui", title: "Cozy farm UI" } } : {}) },
    plan: { state: change.plan ?? "notStarted", phases: change.phases ?? 0 },
    code: { state: change.code ?? "notStarted" },
  };
}

const manager = { id: "agent-1", name: "Maya", role: "Manager", color: "#7ea8ee", runtimeKind: "codex-cli" as const };
const template = { id: "shop", name: "Shop", summary: "A shop front with a basket.", fits: ["store"], device: "desktop" as const, theme: "light",
  themeName: "Light", screens: [{ id: "home", title: "Home" }] };

/** Renders the journey's screen, bar and launch card for the supplied projection, as the workspace does. */
function Harness(input: ProjectJourneyInput) {
  const journey = useProjectJourney(input);
  return <>{journey.bar}{journey.screen}{journey.launch}
    {journey.start !== undefined && <button type="button" onClick={journey.start}>Step by step</button>}</>;
}

function setup(flow: WorkFlow, change: Partial<ProjectJourneyInput> & { readonly designs?: ProjectJourneyInput["designs"];
  readonly plan?: unknown; readonly codeOrigin?: "existingFolder"; readonly communication?: unknown } = {}) {
  const input: ProjectJourneyInput = {
    projectId: "p1",
    projection: { workHierarchy: { asOfPosition: "1", truncated: false, items: [], flow,
      designs: flow.design.latest === undefined ? [] : [{ name: flow.design.latest.name, title: flow.design.latest.title, revision: 2 }],
      ...(change.plan === undefined ? {} : { plan: change.plan }) },
      ...(change.codeOrigin === undefined ? {} : { codeOrigin: change.codeOrigin }),
      ...(change.communication === undefined ? {} : { managerCommunication: change.communication }) } as never,
    manager, view: "map", go: vi.fn(), openDesign: vi.fn(), openChat: vi.fn(),
    commands: { sendMessage: vi.fn().mockResolvedValue(true), decideProjectPlan: vi.fn().mockResolvedValue(true) },
    designs: { templates: vi.fn().mockResolvedValue({ templates: [template] }), templateImage: vi.fn().mockResolvedValue(new Blob()) },
    communicable: true, paused: false, resuming: false, unavailable: false, onResume: vi.fn(), onConnect: vi.fn(),
    ...change,
  };
  return input;
}

async function render(input: ProjectJourneyInput) {
  await act(async () => { root.render(<Harness {...input} />); await vi.dynamicImportSettled(); });
  await act(async () => { await vi.dynamicImportSettled(); });
}

function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === name || entry.getAttribute("aria-label") === name);
  if (found === undefined) throw new Error(`Missing button: ${name}`);
  return found;
}

function type(field: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("UI-157/NFR-MNT-001: project-journey scenario", async () => {
  await assertUICase("ADR-492: the journey stands at the first step without work the human has not skipped", () => {
    const none = { skipped: [] as const };
    expect(journeyStage(flowOf(), none)).toBe("idea");
    expect(journeyStage(flowOf(), { skipped: [], requested: { step: "mindmap", before: 0 } })).toBe("mapping");
    // A mind map being finished stays in the making until its request settles.
    expect(journeyStage(flowOf({ mindMaps: 1 }), { skipped: [], requested: { step: "mindmap", before: 0 } })).toBe("mapping");
    expect(journeyStage(flowOf({ mindMaps: 1 }), none)).toBe("look");
    expect(journeyStage(flowOf(), { skipped: ["mindmap"] })).toBe("look");
    expect(journeyStage(flowOf({ mindMaps: 1 }), { skipped: [], requested: { step: "home", before: 0 } })).toBe("designingHome");
    // A template brings several screens at once: the Home screen asks about the rest once its request settles.
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 4 }), { skipped: [], requested: { step: "home", before: 0 } })).toBe("designingHome");
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 4 }), { skipped: [], requested: { step: "home", before: 0, settled: true } })).toBe("home");
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 4 }), { skipped: [], requested: { step: "screens", before: 3 } })).toBe("designingScreens");
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 4 }), { skipped: [], screensDone: true })).toBe("tree");
    // A design made without the guide: one screen asks about the rest, more go on.
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 1 }), none)).toBe("home");
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 5 }), none)).toBe("tree");
    expect(journeyStage(flowOf({ mindMaps: 1 }), { skipped: ["design"] })).toBe("tree");
    expect(journeyStage(flowOf({ mindMaps: 1 }), { skipped: ["design"], requested: { step: "tree", before: 0 } })).toBe("growing");
    expect(journeyStage(flowOf({ plan: "draft" }), none)).toBe("growing");
    expect(journeyStage(flowOf({ plan: "inReview" }), none)).toBe("review");
    expect(journeyStage(flowOf({ plan: "accepted" }), none)).toBe("running");
    expect(journeyStage(flowOf({ plan: "accepted", code: "building" }), none)).toBe("running");
    expect(["idea", "look", "review", "running"].map((stage) => journeyView(stage as never))).toEqual(["map", "design", "plan", "chat"]);
    // Step screens take a step view only while that step has no work.
    expect(journeyScreen("map", flowOf(), "idea")).toBe("idea");
    expect(journeyScreen("map", flowOf({ mindMaps: 1 }), "look")).toBeUndefined();
    expect(journeyScreen("design", flowOf({ mindMaps: 1 }), "look")).toBe("look");
    expect(journeyScreen("plan", flowOf({ mindMaps: 1 }), "tree")).toBe("tree");
    expect(journeyScreen("chat", flowOf(), "idea")).toBeUndefined();
    expect(journeyPath(flowOf({ mindMaps: 1 }), { skipped: [] }, "look").map(({ label, mark }) => `${label}:${mark}`))
      .toEqual(["Mind map:done", "Look:current", "Screens:ahead", "Feature tree:ahead", "Build:ahead"]);
    expect(journeyPath(flowOf(), { skipped: ["mindmap", "design"] }, "tree").map(({ mark }) => mark))
      .toEqual(["skipped", "skipped", "skipped", "current", "ahead"]);
    // A request settles once its work changed and the Agent's turn ended; the tree, once a plan exists.
    expect(journeyRequestMade({ step: "mindmap", before: 0 }, flowOf({ mindMaps: 1 }), 1, true)).toBe(false);
    expect(journeyRequestMade({ step: "mindmap", before: 0 }, flowOf({ mindMaps: 1 }), 1, false)).toBe(true);
    expect(journeyRequestMade({ step: "screens", before: 4 }, flowOf(), 4, false)).toBe(false);
    expect(journeyRequestMade({ step: "tree", before: 0 }, flowOf({ plan: "draft" }), 0, true)).toBe(true);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492: each step's words ask for that step alone and name what the earlier steps made", () => {
    expect(mindMapWords("  A cozy farming game.  ")).toBe(`A cozy farming game.\n\nMind map this project: its people, its features and its constraints. ${ONE_STEP}`);
    expect(homeScreenWords({ kind: "template", id: "shop", name: "Shop" }, flowOf({ mindMaps: 1 })))
      .toBe(`Design the Home screen first, starting from the Shop template (shop) for the features in Diagrams/cozy-farm. ${ONE_STEP}`);
    expect(homeScreenWords({ kind: "fresh" }, flowOf(), "A bakery site."))
      .toBe(`A bakery site.\n\nDesign the Home screen first, as a new design with a look of its own. ${ONE_STEP}`);
    expect(otherScreensWords(flowOf({ mindMaps: 1, designs: 1, screens: 1 })))
      .toBe(`Design the other screens of Designs/cozy-farm-ui in the Home screen's look for the features in Diagrams/cozy-farm. ${ONE_STEP}`);
    expect(featureTreeWords(flowOf({ mindMaps: 1, designs: 1, screens: 3 }))).toBe("Plan the build as a feature tree: phases for its features, each "
      + "with the tasks that build it from Diagrams/cozy-farm and the screens in Designs/cozy-farm-ui. Submit Phase 0 for my approval, then stop: I'll start the build.");
    expect(featureTreeWords(flowOf(), "A todo app.")).toMatch(/^A todo app\.\n\nPlan the build as a feature tree: phases for its features, each with the tasks that build it\. /u);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/UI-106: the journey's place is a per-project local cache that reads back only what it wrote", () => {
    beginJourney("p1", { land: true });
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [], land: true });
    writeJourney("p1", { status: "active", skipped: ["design"], requested: { step: "home", before: 2, settled: true }, screensDone: true });
    expect(readJourney("p1")).toEqual({ status: "active", skipped: ["design"], requested: { step: "home", before: 2, settled: true }, screensDone: true });
    window.localStorage.setItem("orchestra.projectJourney.v1", JSON.stringify({ p1: { status: "odd" }, p2: { status: "left", skipped: ["x", "tree"],
      requested: { step: "home", before: -1 } } }));
    expect(readJourney("p1")).toBeUndefined();
    expect(readJourney("p2")).toEqual({ status: "left", skipped: ["tree"] });
    window.localStorage.setItem("orchestra.projectJourney.v1", "not json");
    expect(readJourney("p2")).toBeUndefined();
    // The newest forty journeys are kept.
    window.localStorage.clear();
    for (let index = 0; index < 45; index += 1) beginJourney(`project-${index}`);
    expect(readJourney("project-0")).toBeUndefined();
    expect(readJourney("project-44")?.status).toBe("active");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/UI-101: a new project lands on its first step, which sends the human's words only when they click", async () => {
    beginJourney("p1", { land: true });
    const input = setup(flowOf());
    await render(input);
    expect(input.go).toHaveBeenCalledExactlyOnceWith("map");
    expect(readJourney("p1")?.land).toBeUndefined();
    const screen = container.querySelector<HTMLElement>(".journey-screen")!;
    expect(screen.querySelector("h1")?.textContent).toBe("What are we building?");
    expect([...screen.querySelectorAll(".journey-path li")].map((step) => step.getAttribute("data-mark"))).toEqual(["current", "ahead", "ahead", "ahead", "ahead"]);
    expect(button("Create the mind map").disabled).toBe(true);
    // A kind of project starts the sentence; the human finishes it.
    act(() => button("A game").click());
    const box = screen.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(box.value).toBe("A game where ");
    type(box, "A game where a cozy farm grows with the seasons.");
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
    await act(async () => { button("Create the mind map").click(); await Promise.resolve(); });
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(mindMapWords("A game where a cozy farm grows with the seasons."));
    expect(readJourney("p1")?.requested).toEqual({ step: "mindmap", before: 0 });
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Mapping your idea");
    // While the Agent works the picture keeps moving: work travels out along each branch, which writes its note and sprouts a twig.
    const map = container.querySelector(".journey-picture--map")!;
    expect(map.getAttribute("aria-hidden")).toBe("true");
    expect(map.querySelectorAll(".journey-picture__spark animateMotion")).toHaveLength(6);
    expect(map.querySelectorAll(".journey-picture__ink, .journey-picture__twig, .journey-picture__bud")).toHaveLength(18);
    expect(container.querySelector(".journey-screen__quote")?.textContent).toContain("A game where a cozy farm grows with the seasons.");
    expect(container.querySelector(".journey-screen__progress")?.textContent).toContain("Maya");
    act(() => button("Open the chat").click());
    expect(input.openChat).toHaveBeenCalledOnce();
    // The mind map arrives and the Agent's turn has ended: the request settles and the bar offers the look.
    await render({ ...setup(flowOf({ mindMaps: 1 })), go: input.go });
    expect(readJourney("p1")?.requested).toBeUndefined();
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Your mind map is ready.");
    act(() => button("Design the screens").click());
    expect(input.go).toHaveBeenLastCalledWith("design");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/ADR-491: Skip moves on without a word; an Agent without a model is connected first; a paused import waits for Resume", async () => {
    beginJourney("p1");
    const unconnected = setup(flowOf(), { manager: { ...manager, runtimeKind: undefined } as never });
    await render(unconnected);
    act(() => button("Connect Maya").click());
    expect(unconnected.onConnect).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Maya needs a model first.");
    act(() => button("Skip the mind map").click());
    expect(unconnected.go).toHaveBeenLastCalledWith("design");
    expect(readJourney("p1")?.skipped).toEqual(["mindmap"]);
    expect(unconnected.commands.sendMessage).not.toHaveBeenCalled();
    // A paused project: its words wait for Resume, and Skip still moves on.
    const paused = setup(flowOf(), { paused: true });
    writeJourney("p1", { status: "active", skipped: [] });
    await render(paused);
    type(container.querySelector<HTMLTextAreaElement>(".journey-screen textarea")!, "A bakery website.");
    expect(button("Create the mind map").disabled).toBe(true);
    act(() => button("Resume project").click());
    expect(paused.onResume).toHaveBeenCalledOnce();
    // Leave the guide: the journey turns off here, and Project Chat's welcome can start it again.
    act(() => button("Leave the guide").click());
    expect(readJourney("p1")?.status).toBe("left");
    expect(paused.go).toHaveBeenLastCalledWith("chat");
    await render(paused);
    expect(container.querySelector(".journey-screen")).toBeNull();
    act(() => button("Step by step").click());
    expect(readJourney("p1")?.status).toBe("active");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/ADR-485: the look starts from a ready-made design or a brand-new one, and the Home screen comes first", async () => {
    beginJourney("p1");
    const input = setup(flowOf({ mindMaps: 1 }), { view: "design" });
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Give it a look");
    expect(container.textContent).toContain("Brand new");
    expect(container.textContent).toContain("Maya creates a look of its own for your idea.");
    act(() => container.querySelector<HTMLInputElement>('input[value="shop"]')!.click());
    await act(async () => { button("Design the Home screen from Shop").click(); await Promise.resolve(); });
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(homeScreenWords({ kind: "template", id: "shop", name: "Shop" }, flowOf({ mindMaps: 1 })));
    expect(readJourney("p1")?.requested).toEqual({ step: "home", before: 0 });
    // The design arrives: Design mode opens it; once the Agent's turn ends the bar asks about the other screens.
    const arrived = { ...setup(flowOf({ mindMaps: 1, designs: 1, screens: 4 }), { view: "design" }), openDesign: input.openDesign, go: input.go };
    await render(arrived);
    expect(input.openDesign).toHaveBeenCalledExactlyOnceWith("cozy-farm-ui");
    expect(readJourney("p1")?.requested).toEqual({ step: "home", before: 0, settled: true });
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Your Home screen is ready.");
    await act(async () => { button("Design the other screens").click(); await Promise.resolve(); });
    expect(arrived.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(otherScreensWords(flowOf({ mindMaps: 1, designs: 1, screens: 4 })));
    expect(readJourney("p1")?.requested).toEqual({ step: "screens", before: 2 });
    await render(arrived);
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Maya is designing the other screens.");
    act(() => button("Go on to the feature tree").click());
    expect(input.go).toHaveBeenLastCalledWith("plan");
    // Skip design from the look moves straight to the feature tree.
    writeJourney("p1", { status: "active", skipped: [] });
    const fresh = setup(flowOf({ mindMaps: 1 }), { view: "design" });
    await render(fresh);
    act(() => button("Skip design").click());
    expect(fresh.go).toHaveBeenLastCalledWith("plan");
    expect(readJourney("p1")?.skipped).toEqual(["design"]);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/ADR-311: the feature tree is asked for, then Start building is the human's own approval and the build begins", async () => {
    beginJourney("p1");
    const input = setup(flowOf({ mindMaps: 1, designs: 1, screens: 3 }), { view: "plan" });
    writeJourney("p1", { status: "active", skipped: [], screensDone: true });
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Grow the feature tree");
    // Before anything is asked for the tree stands still; it moves only while the Agent grows it.
    expect(container.querySelector(".journey-picture--tree")?.classList.contains("journey-picture--growing")).toBe(false);
    expect(container.querySelector(".journey-picture__spark, .journey-picture__plan")).toBeNull();
    expect(container.textContent).toContain("Maya turns your mind map and screens into phases");
    await act(async () => { button("Create the feature tree").click(); await Promise.resolve(); });
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(featureTreeWords(flowOf({ mindMaps: 1, designs: 1, screens: 3 })));
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Growing your feature tree");
    expect(container.querySelectorAll(".journey-picture--growing .journey-picture__spark animateMotion")).toHaveLength(3);
    expect(container.querySelectorAll(".journey-picture--growing .journey-picture__plan")).toHaveLength(6);
    const plan = { version: 3, review: { stageId: "phase-0", approvalId: "approval:plan:1" } };
    const review = { ...setup(flowOf({ mindMaps: 1, designs: 1, screens: 3, plan: "inReview", phases: 4 }), { view: "plan", plan }), go: input.go };
    await render(review);
    expect(readJourney("p1")?.requested).toBeUndefined();
    expect(container.querySelector(".journey-bar")?.textContent).toContain("4 phases. Look it over, then start the build.");
    await act(async () => { button("Start building").click(); await Promise.resolve(); await vi.dynamicImportSettled(); });
    expect(review.commands.decideProjectPlan).toHaveBeenCalledExactlyOnceWith({ kind: "stage", expectedVersion: 3, stageId: "phase-0",
      approvalId: "approval:plan:1", decision: "approve" });
    expect(readJourney("p1")?.status).toBe("done");
    await render(review);
    const launch = container.querySelector<HTMLDialogElement>("dialog.journey-launch")!;
    expect(launch.querySelector("h2")?.textContent).toBe("Your project is running");
    expect([...launch.querySelectorAll(".journey-launch__summary div")].map((row) => row.textContent))
      .toEqual(["Mind map1 mind map", "Design3 screens", "Feature tree4 phases"]);
    act(() => button("Watch it build").click());
    expect(input.go).toHaveBeenLastCalledWith("chat");
    // With nothing made before it, the tree asks what the project should do.
    writeJourney("p1", { status: "active", skipped: ["mindmap", "design"] });
    const bare = setup(flowOf(), { view: "plan" });
    await render(bare);
    expect(button("Create the feature tree").disabled).toBe(true);
    type(container.querySelector<HTMLTextAreaElement>(".journey-screen textarea")!, "A todo app.");
    await act(async () => { button("Create the feature tree").click(); await Promise.resolve(); });
    expect(bare.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(featureTreeWords(flowOf(), "A todo app."));
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/ADR-355: a folder with code can map its code first, which moves the journey to the feature tree", async () => {
    beginJourney("p1");
    const input = setup(flowOf(), { codeOrigin: "existingFolder" });
    await render(input);
    expect(container.textContent).toContain("This folder already has code.");
    await act(async () => { button("Map this code").click(); await vi.dynamicImportSettled(); await Promise.resolve(); });
    expect(input.commands.decideProjectPlan).toHaveBeenCalledExactlyOnceWith({ kind: "edit", expectedVersion: 0, ops: MAP_CODE_EDIT });
    expect(readJourney("p1")).toEqual({ status: "active", skipped: ["mindmap", "design"], requested: { step: "tree", before: 0 } });
    expect(input.go).toHaveBeenLastCalledWith("plan");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/NFR-UX-001: every looping part stops under reduced motion, which also hides the travelling dots", () => {
    const css = journeyStyles;
    const at = css.indexOf("@media (prefers-reduced-motion: reduce)");
    const rules = (text: string, property: RegExp) => [...text.replace(/\/\*[^]*?\*\//gu, "").matchAll(/([^{}]+)\{([^}]*)\}/gu)]
      .filter((rule) => property.test(rule[2])).flatMap((rule) => rule[1].split(",").map((selector) => selector.trim()));
    const stopped = new Set(rules(css.slice(css.indexOf("{", at) + 1), /animation: none/u));
    const looping = rules(css.slice(0, at), /\binfinite\b/u);
    expect(looping.length).toBeGreaterThan(10);
    // A part is stopped by its own selector or its last class; a modifier of the picture itself is stopped with the picture.
    for (const selector of looping) {
      const last = selector.split(/\s+/u).at(-1)!;
      expect(stopped.has(selector) || stopped.has(last) || (/^\.journey-picture--[a-z]+$/u.test(selector) && stopped.has(".journey-picture")),
        selector).toBe(true);
    }
    expect(css.slice(at)).toContain(".journey-picture__spark, .journey-picture__halo, .journey-picture__cursor { display: none; }");
  }, { before: [], after: [] });
});
