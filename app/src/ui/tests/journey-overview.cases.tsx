/** Exercise the project progress canvas with the same task and decision signals as Chat. */
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { AgentActivityTask, AgentLiveStreamEntry } from "../../core/agent-activity.js";
import type { permissionTool } from "../tool-permission-activity.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { PhaseReviewAccess } from "../phase-review-access.js";
import { OpenAssetReview } from "../CanvasModePanes.js";
import { ChatActionFlyout } from "../ChatActionFlyout.js";
import { JourneyOverview } from "../JourneyOverview.js";
import { changeModeWords } from "../journey-requests.js";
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

function project(revision = 2, execution: AgentActivityTask["execution"] = "running", overrides: Partial<ProjectJourneyInput> = {}): ProjectJourneyInput {
  const flow = {
    current: "design", mindmap: { mindMaps: 1, latest: { title: "Game idea", name: "idea" } },
    design: { designs: 1, screens: 1, latest: { title: "First scene", name: "moon" } },
    plan: { state: "notStarted", phases: 0 }, code: { state: "notStarted" },
  };
  const task: AgentActivityTask = { id: "t", key: "TASK-1", state: "IN_PROGRESS", attention: "NORMAL", title: "Draw the moon", execution };
  return {
    projectId: "p", manager: { id: "m", name: "Maya", role: "Manager", color: "#444", runtimeKind: "codex-cli" },
    projection: {
      projects: [{ id: "p", name: "Gravity" }],
      workHierarchy: { flow, items: [], designs: [{ name: "older", revision: 9 }, { name: "moon", revision }] },
      agentActivity: { asOfPosition: "1", rosterCount: 1, activeAgentCount: 1, agents: [{ agent: { id: "a", name: "Pixel", role: "Artist", color: "#abc" },
        status: execution === "running" ? "working" : "assigned", responsibility: "consultant", activeTaskCount: 1,
        tasks: [task], narrative: [], narrativeTruncated: false }] },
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
  await assertUICase("UI-157: project scenes follow type and local choices, with device Off taking precedence", async () => {
    const { render, props } = mount(project());
    const scene = () => container.querySelector("canvas")?.dataset.scene;
    const choose = async (value: string) => act(async () => {
      const field = container.querySelector<HTMLSelectElement>('select[aria-label="Project animation"]')!;
      field.value = value;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const globalChoice = async (value: string) => act(async () => {
      localStorage.setItem("orchestra.journeyMotion.v1", value);
      window.dispatchEvent(new StorageEvent("storage"));
    });
    try {
      await render({});
      expect(scene()).toBe("courier");
      const cards = container.querySelector<HTMLOListElement>(".journey-overview__stages")!;
      expect(cards.dataset.kind).toBe("game");
      expect(cards.dataset.motion).toBe("true");
      expect(cards.querySelectorAll('.journey-stage__scene[aria-hidden="true"]')).toHaveLength(4);
      expect(cards.querySelector('[aria-current="step"]')).toBe(button("Art direction"));
      expect(button("Art direction").textContent).toContain("Saved · v2");
      expect(button("Build plan").disabled).toBe(true);
      for (const kind of ["app", "research", "model", "website", undefined] as const) {
        await render({ projectKind: kind });
        expect(scene()).toBe("brain");
      }
      await render({ projectKind: "video" });
      expect(scene()).toBe("cinema");
      expect(cards.dataset.kind).toBe("video");
      await click("Final cut");
      expect(props.onOpen).toHaveBeenCalledWith("work");
      await choose("courier");
      await render({ input: project(2, "running", { projectId: "other" }) });
      expect(scene()).toBe("cinema");
      await render({ input: project() });
      expect(scene()).toBe("courier");
      await globalChoice("off");
      expect(scene()).toBeUndefined();
      await globalChoice("brain");
      expect(scene()).toBe("courier");
      await choose("inherit");
      expect(scene()).toBe("brain");
      await choose("auto");
      expect(scene()).toBe("cinema");
      await choose("off");
      expect(scene()).toBeUndefined();
      expect(container.querySelector(".journey-overview__stages")?.getAttribute("data-motion")).toBe("false");
      expect(button("Storyboard").disabled).toBe(false);
      await choose("inherit");
      expect(localStorage.getItem("orchestra.journeyMotion.v1.project.p")).toBeNull();
      expect(props.onMode).not.toHaveBeenCalled();
      expect(props.onFeedback).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem("orchestra.journeyMotion.v1");
      localStorage.removeItem("orchestra.journeyMotion.v1.project.p");
    }
  }, fixtures);

  await assertUICase("PM-125: animation follows the current tool and ignores stale observations", async () => {
    const input = project();
    const { render } = mount(input);
    const at = "2026-12-10T12:00:00Z";
    const agent = input.projection.agentActivity!.agents[0]!;
    const task: AgentActivityTask = { id: "t", key: "TASK-1", state: "IN_PROGRESS", title: "Draw the moon", attention: "NORMAL" };
    const turn = { ...task, execution: "running", executionAgentId: agent.agent.id,
      control: { agentId: agent.agent.id, agentAttemptId: "attempt-1", version: 1 } } as const;
    const reading = { ...turn, currentActivity: { label: "Reading project files", occurredAt: at } };
    const show = (row: Parameters<typeof permissionTool>[0], occurredAt = at) => render({ input: { ...input, projection: {
      ...input.projection, agentActivity: {
        asOfPosition: "1", rosterCount: 1, activeAgentCount: 1,
        agents: [{ ...agent, status: row.execution === "running" ? "working" : "assigned", tasks: [row] }],
        teamActivity: { projectId: input.projectId, truncated: false, entries: [{ activityId: "read-1", agentId: agent.agent.id,
          agentName: agent.agent.name, kind: "tool", label: "Reading project files", status: "working", occurredAt }] },
      },
    } } });
    const canvas = () => container.querySelector("canvas");
    await show(reading);
    const current = canvas();
    expect(current?.dataset.motion).toBe("tools");
    const dialogue = container.querySelector('.journey-dialogue[data-speaking="true"] [role="status"]')!;
    expect(dialogue.querySelector("strong")?.textContent).toContain("Pixel");
    expect(dialogue.querySelector("h1")?.textContent).toBe(task.title);
    expect(dialogue.querySelector("p")?.textContent).toBe("Reading project files");
    await show(reading, "2026-12-10T11:00:00Z");
    expect(canvas()).toBe(current);
    expect(canvas()?.dataset.motion).toBe("active");
    const owner = "a.sub-aaaaaaaaaaaa";
    await show({ ...reading, executionAgentId: owner, control: { ...turn.control, agentId: owner } });
    expect(canvas()?.dataset.motion).toBe("active");
    await show({ ...turn, permissionTool: "Command" });
    expect(canvas()?.dataset.motion).toBe("rest");
    expect(container.textContent).toContain("Waiting for approval");
    await show({ ...task, wait: { kind: "USER_INPUT", reason: "Choose a color" } });
    expect(canvas()?.dataset.motion).toBe("rest");
    const inactive: AgentActivityTask[] = [
      { ...turn, executionPhase: "starting" }, { ...task, execution: "running", executionPhase: "recovering" },
      { ...task, executionPhase: "paused" }, { ...task, executionPhase: "profilePaused" }, { ...task, execution: "queued" },
      { ...task, attention: "BLOCKED" }, task,
    ];
    for (const row of inactive) {
      await show(row);
      expect(canvas()).toBeNull();
    }
    await render({ input: project(2, "running", { resuming: true }) });
    expect(canvas()).toBeNull();
  }, fixtures);

  await assertUICase("PM-125: only a live Manager turn can animate its tool history", async () => {
    const input = project();
    const { render } = mount(input);
    const observedAt = "2026-12-10T12:00:00Z";
    const tool: AgentLiveStreamEntry = { streamId: "read", source: "runtime", kind: "toolActivity",
      committedAt: "2026-12-10T12:00:01Z", body: "Reading project files", status: "working" };
    const show = (entry: AgentLiveStreamEntry, state: "responding" | "ready" | "failed" = "responding") =>
      render({ busy: state !== "ready", input: { ...input, projection: {
        ...input.projection, managerCommunication: { state, observedAt,
          ...(state === "failed" ? { retryAt: "2026-12-10T12:01:00Z" } : {}) },
        agentActivity: { asOfPosition: "1", rosterCount: 1, activeAgentCount: state === "ready" ? 0 : 1,
          agents: [{ agent: input.manager!, responsibility: "manager", status: state === "failed" ? "recovering" : state,
            activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false, liveStream: [entry], liveStreamTruncated: false }] },
      } } });
    const canvas = () => container.querySelector("canvas");
    const progress = "I’ll map the pond and design the gameplay scene before I submit the plan.";
    await render({ progress });
    await show({ ...tool, committedAt: "2026-12-10T11:59:59Z" });
    expect(canvas()?.dataset.motion).toBe("active");
    const dialogue = container.querySelector('.journey-dialogue[data-speaking="true"] [role="status"]')!;
    expect(dialogue.querySelector("strong")?.textContent).toContain("Maya");
    expect(dialogue.querySelector("h1")?.textContent).toBe(progress);
    expect(dialogue.querySelector("p")).toBeNull();
    expect(container.textContent?.split(progress)).toHaveLength(2);
    await show(tool);
    expect(canvas()?.dataset.motion).toBe("tools");
    await render({ projectKind: "video" });
    expect(container.querySelector(".journey-dialogue [role=status]")).toBe(dialogue);
    await show({ ...tool, status: "succeeded", toolGroupId: tool.streamId,
      toolGroup: { summary: "Two tools", toolCount: 2, failedCount: 0, runningCount: 1 } });
    expect(canvas()?.dataset.motion).toBe("tools");
    await show({ ...tool, status: "succeeded" });
    expect(canvas()?.dataset.motion).toBe("active");
    await show(tool, "ready");
    expect(canvas()).toBeNull();
    await show(tool, "failed");
    expect(canvas()).toBeNull();
  }, fixtures);

  await assertUICase("PM-125: motion and task states follow execution rather than assignment", async () => {
    const { props, render } = mount(project(2, "queued"));
    await render({});
    expect(container.querySelector("h1")?.textContent).toBe("Waiting to start");
    expect(container.querySelector(".journey-overview__stages")?.getAttribute("data-motion")).toBe("false");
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

  await assertUICase("UI-157: the Manager receives a mode request only after explicit confirmation", async () => {
    const { props, render } = mount(project());
    await render({});
    const sheet = () => container.querySelector<HTMLDialogElement>("dialog.journey-mode-confirm[open]");
    await click("One shot");
    expect(sheet()).toBeNull();
    button("Guided").focus();
    await click("Guided");
    expect(button("One shot").getAttribute("aria-pressed")).toBe("true");
    expect(sheet()?.textContent).toContain("safe checkpoint");
    expect(sheet()?.querySelector('[role="note"]')).toBeNull();
    expect(sheet()?.textContent).toContain("Project Chat");
    expect(sheet()?.querySelector("details p")?.textContent).toBe(changeModeWords("guided"));
    expect(document.activeElement).toBe(button("Cancel"));
    await click("Cancel");
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(button("Guided"));

    await click("Guided");
    await act(async () => { sheet()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(sheet()).toBeNull();
    await click("Guided");
    await render({ input: project(2, "running", { unavailable: true }) });
    await render({ input: project() });
    expect(sheet()).toBeNull();
    await click("Guided");
    await render({ input: project(2, "running", { projectId: "other" }) });
    expect(sheet()).toBeNull();
    await click("Guided");
    await render({ mode: "guided" });
    expect(sheet()).toBeNull();
    await click("One shot");
    expect(sheet()?.textContent).toContain("Publishing and spending still require your approval");
    expect(sheet()?.querySelector('[role="note"]')?.textContent).toContain("approve an overdue phase immediately");
    expect(sheet()?.querySelector("details p")?.textContent).toBe(changeModeWords("oneShot"));
    expect(props.onMode).not.toHaveBeenCalled();
    await click("Switch to One shot");
    expect(sheet()).toBeNull();
    expect(props.onMode).toHaveBeenCalledExactlyOnceWith("oneShot");
    expect(button("Guided").getAttribute("aria-pressed")).toBe("true");
  }, fixtures);

  await assertUICase("UI-157: Guided opens an upcoming step, while older projects have no assumed choice", async () => {
    const { props, render } = mount(project());
    await render({});
    await click("Art direction");
    await click("Watch me work");
    await click("Artifacts");
    expect(button("Build plan").disabled).toBe(true);
    await click("Guided");
    await click("Switch to Guided");
    expect(props.onMode).toHaveBeenCalledWith("guided");
    await render({ mode: "guided" });
    await click("Build plan");
    expect(vi.mocked(props.onOpen).mock.calls).toEqual([["design"], ["chat"], ["assets"], ["plan"]]);
    await render({ mode: undefined });
    expect(container.querySelector('[aria-pressed="true"]')).toBeNull();
    expect(button("Design").disabled).toBe(false);
    await click("One shot");
    expect(props.onMode).toHaveBeenCalledTimes(1);
    await click("Switch to One shot");
    expect(props.onMode).toHaveBeenLastCalledWith("oneShot");
    await render({ mode: "oneShot", projectKind: undefined });
    expect(button("Design").disabled).toBe(false);
    expect(container.textContent).not.toContain("Art direction");
  }, fixtures);

  await assertUICase("UI-159/UI-170: Progress and Chat play the submitted game without answering the review", async () => {
    const input = project();
    const review = { stageId: "pond", approvalId: "approval:current", submittedAt: "2026-12-10T12:00:00Z",
      summary: "Try the pond", artifacts: ["README.md", "index.html", "Designs/pond"], criteria: [] };
    const plan = { review, phases: [{ id: "pond", title: "Playtest", number: 1, nodes: [{ workItemId: "fish" }] }] };
    const { props } = mount({ ...input, projection: { ...input.projection,
      workHierarchy: { ...input.projection.workHierarchy, plan } } as never });
    const openPreview = vi.fn(), decide = vi.fn(), open = vi.fn();
    const client = { review: vi.fn().mockResolvedValue({ state: "ready" }), observe: vi.fn(), start: vi.fn() };
    const file = (workItemId: string, submissionId: string) => ({
      output: { workItemId, submissionId, outputRevision: "a".repeat(64) }, title: workItemId,
      files: ["pond.mp4", "poster.png"], summary: "", fileCount: 2,
    });
    const access = { client: client as never, openPreview, game: true, projectId: "p", openFile: vi.fn(),
      deliveries: [file("fish", "old"), file("unrelated", "other"), file("fish", "latest")] };
    const render = (chat: boolean) => act(async () => root.render(
      <PhaseReviewAccess.Provider value={access}><OpenAssetReview.Provider value={open}>
        {chat ? <ChatActionFlyout agents={[]} plan={plan as never} onPlanDecision={decide} /> : <JourneyOverview {...props} />}
      </OpenAssetReview.Provider></PhaseReviewAccess.Provider>));
    for (const chat of [false, true]) {
      await render(chat);
      expect(client.review).not.toHaveBeenCalled();
      await click("Play game");
      expect(client.review).toHaveBeenCalledWith("p", "approval:current");
      expect(openPreview).toHaveBeenCalledTimes(1);
      expect(client.start).not.toHaveBeenCalled();
      expect(client.observe).not.toHaveBeenCalled();
      await click("Watch video");
      expect(open).toHaveBeenCalledWith({ ...file("fish", "latest").output, path: "pond.mp4" });
      await click("View image");
      expect(open).toHaveBeenLastCalledWith({ ...file("fish", "latest").output, path: "poster.png" });
      expect(container.querySelectorAll(".phase-media__file")).toHaveLength(2);
      client.review.mockRejectedValueOnce(new Error("expired"));
      await click("Play game");
      expect(container.textContent).toContain("The build couldn’t open");
      expect(openPreview).toHaveBeenCalledTimes(1);
      expect(decide).not.toHaveBeenCalled();
      expect(props.onFeedback).not.toHaveBeenCalled();
      client.review.mockClear();
      openPreview.mockClear();
    }
    review.artifacts = ["https://example.org/index.html", "../index.html", "output/missing.mp4"];
    await render(true);
    expect(container.querySelector(".phase-results__play")).toBeNull();
    expect(container.querySelector(".phase-media__file")).toBeNull();
    expect(container.textContent).toContain("Some media isn’t available");
  }, fixtures);

  await assertUICase("UI-157: questions lead to Chat, never an implicit decision", async () => {
    const input = project();
    const { props, render } = mount({ ...input, projection: {
      ...input.projection,
      agentQuestions: [{ questionId: "q", question: "Which moon?", messageId: "one", askedAt: "2026-12-10T12:00:00Z" }],
      humanWaitDefaults: [{ kind: "question", id: "other", decidesAt: "2026-12-10T12:30:00Z" }],
    } as never });
    await render({});
    expect(container.querySelector("canvas")?.dataset.motion).toBe("rest");
    expect(container.textContent).toContain("Which moon?");
    expect(container.textContent).not.toContain("Continues without an answer");
    const request = { ...props.input, projection: {
      ...props.input.projection, humanWaitDefaults: [{ kind: "question" as const, id: "q", decidesAt: "2026-12-10T12:30:00Z" }],
    } };
    await render({ input: request });
    expect(container.textContent).toContain("Continues without an answer");
    await click("Review in Chat");
    for (const state of [{ paused: true }, { resuming: true }, { unavailable: true }]) {
      await render({ input: { ...request, ...state } });
      expect(container.textContent).not.toContain("Continues without an answer");
      expect(container.querySelector("canvas")).toBeNull();
    }
    expect(props.onOpen).toHaveBeenCalledWith("chat");
    expect(props.onFeedback).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: feedback keeps the revision being reviewed and survives an unconfirmed send", async () => {
    const { props, render } = mount(project());
    const input = props.input;
    const readActivity = vi.fn(() => input.projection.agentActivity);
    await render({ busy: true, input: { ...input, projection: { ...input.projection,
      get agentActivity() { return readActivity()!; },
    } } });
    expect(readActivity).toHaveBeenCalled();
    vi.mocked(props.onFeedback).mockResolvedValueOnce(false);
    await click("Give feedback");
    readActivity.mockClear();
    const field = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Make it gold.");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(readActivity).not.toHaveBeenCalled();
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
