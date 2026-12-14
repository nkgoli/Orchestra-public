/** Exercise the project progress canvas with the same task and decision signals as Chat. */
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { JourneyOverview } from "../JourneyOverview.js";
import type { ProjectJourneyInput } from "../use-project-journey.js";

type Props = ComponentProps<typeof JourneyOverview>;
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

function project(revision = 2, execution = "running", overrides: Partial<ProjectJourneyInput> = {}): ProjectJourneyInput {
  const flow = {
    current: "design", mindmap: { mindMaps: 1, latest: { title: "Game idea", name: "idea" } },
    design: { designs: 1, screens: 1, latest: { title: "First scene", name: "moon" } },
    plan: { state: "notStarted", phases: 0 }, code: { state: "notStarted" },
  };
  const task = { id: "t", state: "IN_PROGRESS", attention: "NORMAL", title: "Draw the moon", execution };
  return {
    projectId: "p", manager: { id: "m", name: "Maya", role: "Manager", color: "#444", runtimeKind: "codex-cli" },
    projection: {
      projects: [{ id: "p", name: "Gravity" }],
      workHierarchy: { flow, items: [], designs: [{ name: "older", revision: 9 }, { name: "moon", revision }] },
      agentActivity: { agents: [{ agent: { id: "a", name: "Pixel", role: "Artist", color: "#abc" },
        status: "assigned", responsibility: "consultant", tasks: [task] }] },
    } as never,
    view: "map", go: vi.fn(), openChat: vi.fn(), openDesign: vi.fn(),
    commands: { b: {} as never, sendMessage: vi.fn() }, communicable: true, unavailable: false,
    paused: false, resuming: false, onResume: vi.fn(), onConnect: vi.fn(), ...overrides,
  };
}

function mount(input: ProjectJourneyInput) {
  const props: Props = {
    input, mode: "oneShot", projectKind: "game", progress: undefined, busy: false,
    switching: false, error: undefined, onMode: vi.fn(), onOpen: vi.fn(), onPause: vi.fn(),
    onFeedback: vi.fn().mockResolvedValue(true),
  };
  const render = async (changes: Partial<Props>) => {
    Object.assign(props, changes);
    await act(async () => root.render(<JourneyOverview {...props} />));
  };
  return { props, render };
}

function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.startsWith(label));
  if (!found) throw new Error("Missing control " + label);
  return found;
}

async function click(name: string) {
  await act(async () => button(name).click());
}

/** Check how the progress view reflects active work, pending questions and revision feedback. */
export async function verifyJourneyOverview(): Promise<void> {
  await assertUICase("PM-125: motion and task states follow execution rather than assignment", async () => {
    const { props, render } = mount(project(2, "queued"));
    await render({});
    expect(container.querySelector("h1")?.textContent).toBe("Waiting to start");
    expect(container.querySelector('[data-working="true"]')).toBeNull();
    expect(container.textContent).toContain("Pixel");
    expect(container.textContent).toContain("Queued");
    expect(container.textContent).not.toContain("%");
    await render({ input: project() });
    expect(container.querySelector("h1")?.textContent).toBe("Draw the moon");
    expect(container.querySelector('[data-working="true"]')).not.toBeNull();
    await click("Pause");
    expect(props.onPause).toHaveBeenCalledOnce();
    await render({ input: project(2, "running", { paused: true }) });
    expect(container.querySelector('[data-working="true"]')).toBeNull();
    expect(button("Guided").disabled).toBe(true);
    await click("Resume");
    expect(props.input.onResume).toHaveBeenCalledOnce();
    await render({ input: project(2, "running", { unavailable: true }) });
    expect(container.querySelector("h1")?.textContent).toBe("Reconnecting");
    expect(container.querySelector('[data-working="true"]')).toBeNull();
    await click("Give feedback");
    expect(button("Send feedback").disabled).toBe(true);
    expect(props.onFeedback).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: Guided opens an upcoming step, while older projects have no assumed choice", async () => {
    const { props, render } = mount(project());
    await render({});
    await click("Art direction");
    await click("Watch me work");
    await click("Artifacts");
    expect(button("Build plan").disabled).toBe(true);
    await click("Guided");
    expect(props.onMode).toHaveBeenCalledWith("guided");
    await render({ mode: "guided" });
    await click("Build plan");
    expect(vi.mocked(props.onOpen).mock.calls).toEqual([["design"], ["chat"], ["assets"], ["plan"]]);
    await render({ mode: undefined });
    expect(container.querySelector('[aria-pressed="true"]')).toBeNull();
    expect(button("Design").disabled).toBe(false);
    await click("One shot");
    expect(props.onMode).toHaveBeenLastCalledWith("oneShot");
    await render({ mode: "oneShot", projectKind: undefined });
    expect(button("Design").disabled).toBe(false);
    expect(container.textContent).not.toContain("Art direction");
  }, fixtures);

  await assertUICase("UI-157: questions lead to Chat, never an implicit decision", async () => {
    const input = project();
    const { props, render } = mount({ ...input, projection: {
      ...input.projection,
      agentQuestions: [{ questionId: "q", question: "Which moon?", messageId: "one", askedAt: "2026-12-10T12:00:00Z" }],
      humanWaitDefaults: [{ kind: "question", id: "other", decidesAt: "2026-12-10T12:30:00Z" }],
    } as never });
    await render({});
    expect(container.textContent).toContain("Which moon?");
    expect(container.textContent).not.toContain("Continues without an answer");
    const request = { ...props.input, projection: {
      ...props.input.projection, humanWaitDefaults: [{ kind: "question" as const, id: "q", decidesAt: "2026-12-10T12:30:00Z" }],
    } };
    await render({ input: request });
    expect(container.textContent).toContain("Continues without an answer");
    await click("Review in Chat");
    await render({ input: { ...request, paused: true } });
    expect(container.textContent).not.toContain("Continues without an answer");
    expect(props.onOpen).toHaveBeenCalledWith("chat");
    expect(props.onFeedback).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: feedback keeps the revision being reviewed and survives an unconfirmed send", async () => {
    const { props, render } = mount(project());
    await render({ busy: true });
    vi.mocked(props.onFeedback).mockResolvedValueOnce(false);
    await click("Give feedback");
    const field = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Make it gold.");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render({ input: project(3) });
    expect(container.textContent).toContain("changed while you were writing");
    await click("Send feedback");
    expect(props.onFeedback).toHaveBeenCalledWith("Feedback on Art direction · Designs/moon · revision 2\n\nMake it gold.");
    expect(props.onFeedback).toHaveBeenCalledOnce();
    expect(field.value).toBe("Make it gold.");
    expect(container.textContent).toContain("Delivery unconfirmed");
    expect(container.textContent).not.toContain("Feedback sent");
    await click("Send feedback");
    expect(container.textContent).toContain("Feedback sent to the Manager");
    expect(container.querySelector("textarea")).toBeNull();
    await render({ input: project(3, "running", { projectId: "other" }) });
    expect(container.textContent).not.toContain("Feedback sent");
  }, fixtures);
}
