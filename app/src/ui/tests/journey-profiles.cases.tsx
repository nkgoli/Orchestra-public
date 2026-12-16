// Guided and One shot share type-aware checkpoints without loading unrelated design templates.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { JourneyScreen, type JourneyScreenProps } from "../ProjectJourneyViews.js";
import { inferJourneyKind, isJourneyKind, journeyProfile, type JourneyKind } from "../journey-profiles.js";

let container: HTMLDivElement;
let root: Root;
const fixtures = {
  before: [() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }],
  after: [() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); }],
};

function props(): JourneyScreenProps {
  return {
    activity: { projectId: "profile-example", projection: {} as never, paused: false, unavailable: false, resuming: false, manager: undefined },
    kind: "idea", connected: true, working: false, agentName: "Maya",
    steps: journeyProfile("app").stages.map((label, i) => ({ label, mark: i ? "ahead" : "current" })),
    flow: { current: "mindmap", mindmap: { mindMaps: 0 }, design: { designs: 0, screens: 0 },
      plan: { state: "notStarted", phases: 0 }, code: { state: "notStarted" } },
    onAct: vi.fn(async () => false), onKindChange: vi.fn(), onLeave: vi.fn(), onSkip: vi.fn(), onOpenChat: vi.fn(),
  };
}

function button(words: string): HTMLButtonElement {
  const result = Array.from(container.querySelectorAll("button")).find((node) => node.textContent === words);
  if (!result) throw new Error("Missing button " + words);
  return result;
}

function type(text: string): HTMLTextAreaElement {
  const box = container.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return box;
}

/** Check how the brief and explicit project type shape the Guided and One shot workflows. */
export async function verifyJourneyProfiles(): Promise<void> {
  await assertUICase("UI-157: a Guided step accepts a written alternative to the offered choices in place", async () => {
    const input = props();
    const answer = vi.fn().mockResolvedValue(true);
    const activity = { ...input.activity, commands: { answerAgentQuestion: answer }, projection: {
      ...input.activity.projection, agentQuestions: [{ questionId: "q", messageId: "m", askedAt: "2026-12-10T12:00:00Z",
        question: "Which platform?", choices: ["Web", "Desktop"] }],
    } };
    await act(async () => root.render(<JourneyScreen {...input} working activity={activity} />));
    expect(container.textContent).toContain("Which platform?");
    type("Phone");
    await act(async () => button("Send answer").click());
    expect(answer).toHaveBeenCalledExactlyOnceWith({ questionId: "q", answer: { kind: "text", text: "Phone" } });
    expect(input.onOpenChat).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("The first named deliverable wins, with a familiar fallback and no inherited settings", () => {
    for (const [brief, kind] of [
      ["A video game about running a store", "game"], ["A website about games", "website"],
      ["A short video about research", "video"], ["A 3D model of a game piece", "model"],
      ["An interactive 3D snow globe", "model"], ["A 3D platformer", "game"],
      ["Create a turtle in Blender", "model"], ["Create Blender artifacts", "model"],
      ["Use Blender assets in a Three.js game", "game"], ["A website with an animated Blender model", "website"],
      ["Use Blender to make a video", "video"], ["An app with a 3D model and a dashboard", "app"],
      ["Research the adoption of games", "research"], ["An app for a game studio", "app"], ["A neighborhood library", "app"],
    ] as const) {
      expect(inferJourneyKind(brief)).toBe(kind);
      expect(isJourneyKind(kind)).toBe(true);
      expect(journeyProfile(kind).design).toContain("Design");
    }
    for (const input of ["constructor", "__proto__", "Game", [], {}, null]) expect(isJourneyKind(input)).toBe(false);
  }, { before: [], after: [] });

  await assertUICase("Blender can be the deliverable or one part of a game without a tool selection", async () => {
    const input = props();
    act(() => root.render(<JourneyScreen {...input} />));
    type("Create a turtle in Blender.");
    expect(container.querySelector(".journey-path")?.textContent).toContain("3D preview");
    const description = "Make a Three.js game. Create only the turtles in Blender.";
    type(description);
    expect(container.querySelector(".journey-path")?.textContent).toContain("Playtest");
    expect(input.onKindChange).not.toHaveBeenCalled();
    await act(async () => button("Create the mind map").click());
    expect(input.onAct).toHaveBeenCalledExactlyOnceWith({ mode: "guided", projectKind: "game", description });
  }, fixtures);

  await assertUICase("One shot is explicit and uses the selected path for keyboard submission, retaining a refused draft", async () => {
    const input = props();
    act(() => root.render(<JourneyScreen {...input} />));
    const brief = "A video about a game studio";
    const box = type(brief);
    expect(container.querySelector<HTMLInputElement>('[aria-label="Guided"]')?.checked).toBe(true);
    expect(container.querySelector(".journey-path")?.textContent).toContain("Storyboard");
    expect(input.onKindChange).not.toHaveBeenCalled();
    act(() => button("A game").click());
    expect(box.value).toBe(brief);
    expect(input.onKindChange).toHaveBeenCalledWith("game");
    type(brief + " and a bakery");
    expect(container.querySelector(".journey-path")?.textContent).toContain("Playtest");
    act(() => container.querySelector<HTMLInputElement>('[aria-label="One shot"]')!.click());
    expect(button("Start one shot").disabled).toBe(false);
    expect(container.textContent).toContain("required approvals");
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    expect(input.onAct).toHaveBeenCalledExactlyOnceWith({ mode: "oneShot", projectKind: "game", description: brief + " and a bakery" });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(box.value).toBe(brief + " and a bakery");
  }, fixtures);

  await assertUICase("A generated starter needs a brief. A double submit cannot queue the same request twice.", async () => {
    let finish!: (sent: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { finish = resolve; });
    const onAct = vi.fn(() => pending);
    act(() => root.render(<JourneyScreen {...props()} onAct={onAct} />));
    act(() => button("A game").click());
    expect(button("Create the mind map").disabled).toBe(true);
    const box = type("A game where a train changes color");
    act(() => {
      for (let i = 0; i < 2; i++) box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(onAct).toHaveBeenCalledExactlyOnceWith({ mode: "guided", projectKind: "game", description: box.value });
    await act(async () => finish(true));
  }, fixtures);

  await assertUICase("Paused projects can draft but cannot start either workflow", async () => {
    const input = props();
    act(() => root.render(<JourneyScreen {...input} waiting={{ kind: "paused" }} />));
    const box = type("A website for a market");
    expect(button("Create the mind map").disabled).toBe(true);
    act(() => container.querySelector<HTMLInputElement>('[aria-label="One shot"]')!.click());
    expect(button("Start one shot").disabled).toBe(true);
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
    expect(input.onAct).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("Project-specific concepts never fetch a website template, even while work is running", async () => {
    const load = vi.fn(async () => { throw new Error("Unexpected template catalog read"); });
    const cases: readonly [JourneyKind, string, string][] = [
      ["game", "Low poly", "Design the game scene"], ["video", "Tutorial", "Create the storyboard"],
      ["model", "3D print", "Create the concept sheet"], ["research", "Comparison", "Outline the research"],
    ];
    for (const [kind, choice, action] of cases) {
      const input = { ...props(), kind: "look" as const, projectKind: kind, templates: { load } };
      act(() => root.render(<JourneyScreen {...input} />));
      expect(container.querySelector(".journey-screen__templates")).toBeNull();
      act(() => button(choice).click());
      expect(button(action).disabled).toBe(true);
      type("A specific brief");
      await act(async () => button(action).click());
      expect(input.onAct).toHaveBeenCalledExactlyOnceWith({ projectKind: kind, description: expect.stringContaining(choice + "\nA specific brief") });
      act(() => root.render(<JourneyScreen {...input} working />));
      expect(container.textContent).not.toContain("Home screen");
      act(() => root.render(<JourneyScreen {...input} kind="tree" />));
      expect(container.querySelector("h1")?.textContent).toContain(journeyProfile(kind).stages[3].toLowerCase());
    }
    expect(load).not.toHaveBeenCalled();
  }, fixtures);
}
