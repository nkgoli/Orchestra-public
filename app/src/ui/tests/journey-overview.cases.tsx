/** Exercise the project progress canvas with the same task and decision signals as Chat. */
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { AgentActivityTask, AgentLiveStreamEntry } from "../../core/agent-activity.js";
import type { permissionTool } from "../tool-permission-activity.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { PhaseReviewAccess } from "../phase-review-access.js";
import { OpenAssetReview } from "../CanvasModePanes.js";
import { waitsOnHuman } from "../CanvasChat.js";
import { ChatActionFlyout } from "../ChatActionFlyout.js";
import { OpenProviderSettings } from "../ProviderSignIn.js";
import { JourneyOverview } from "../JourneyOverview.js";
import { ProjectRegistryClient } from "../../client/project-registry.js";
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

function mount(input: ProjectJourneyInput, openProvider?: (agentId?: string) => void) {
  const props: Props = {
    input, mode: "oneShot", projectKind: "game", progress: undefined, busy: false,
    switching: false, error: undefined, onMode: vi.fn(), onOpen: vi.fn(), onPause: vi.fn(),
    onFeedback: vi.fn().mockResolvedValue(true),
  };
  const render = async (changes: Partial<Props>) => {
    Object.assign(props, changes);
    await act(async () => root.render(<OpenProviderSettings.Provider value={openProvider}><JourneyOverview {...props} /></OpenProviderSettings.Provider>));
  };
  return { props, render };
}

function pulseMoving() {
  return container.querySelector<HTMLElement>(".journey-overview__pulse")?.dataset.motion;
}

function writeReply(text: string) {
  const field = container.querySelector<HTMLTextAreaElement>(".journey-answer textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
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
      expect(pulseMoving()).toBe("true");
      expect(cards.querySelectorAll('.journey-stage__scene[aria-hidden="true"]')).toHaveLength(4);
      expect(cards.querySelector('[aria-current="step"]')).toBe(button("Art direction"));
      expect(button("Art direction").textContent).toContain("Saved · v2");
      expect(button("Build plan").disabled).toBe(true);
      for (const kind of ["app", "research", "website", undefined] as const) {
        await render({ projectKind: kind });
        expect(scene()).toBe("brain");
      }
      await render({ projectKind: "model" });
      expect(scene()).toBe("summit");
      await render({ projectKind: "video" });
      expect(scene()).toBe("cinema");
      expect(cards.dataset.kind).toBe("video");
      await click("Final cut");
      expect(props.onOpen).toHaveBeenCalledWith("work");
      await choose("summit");
      expect(scene()).toBe("summit");
      await render({ input: project(2, "running", { projectId: "other" }) });
      expect(scene()).toBe("cinema");
      await render({ input: project() });
      expect(scene()).toBe("summit");
      await choose("courier");
      await globalChoice("off");
      expect(pulseMoving()).toBe("false");
      expect(scene()).toBeUndefined();
      await globalChoice("brain");
      expect(scene()).toBe("courier");
      await choose("inherit");
      expect(scene()).toBe("brain");
      await choose("auto");
      expect(scene()).toBe("cinema");
      await choose("off");
      expect(pulseMoving()).toBe("false");
      expect(scene()).toBeUndefined();
      expect(container.querySelector(".journey-overview__stages")?.getAttribute("data-motion")).toBe("false");
      expect(button("Storyboard").disabled).toBe(false);
      await choose("inherit");
      expect(pulseMoving()).toBe("true");
      expect(localStorage.getItem("orchestra.journeyMotion.v1.project.p")).toBeNull();
      expect(props.onMode).not.toHaveBeenCalled();
      expect(props.onFeedback).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem("orchestra.journeyMotion.v1");
      localStorage.removeItem("orchestra.journeyMotion.v1.project.p");
    }
  }, fixtures);

  await assertUICase("UI-157: Progress follows build phases past twelve, keeping the original phases and their Tasks accessible", async () => {
    const base = project();
    const onOpenTask = vi.fn();
    const item = { id: "t", assignedTo: { kind: "agent", id: "a" }, state: "IN_PROGRESS" };
    const input = (count: number, active: number, projectId = "p"): ProjectJourneyInput => {
      const phases = Array.from({ length: count + 1 }, (_, number) => ({
        number, id: "phase-" + number, title: number ? "Trail " + number : "Planning", goal: "Test trail " + number,
        status: number < active ? "done" : number === active ? "active" : number === active + 1 ? "next" : "later",
        progress: { done: number < active ? 1 : 0, total: 1 }, nodes: [{ key: "map", title: "Check the map",
          ...(number === active ? { workItemId: "t" } : { execution: { state: number < active ? "done" : "notStarted" } }) }],
      }));
      return { ...base, projectId, onOpenTask, onOpenAssets, projection: { ...base.projection, workHierarchy: {
        ...base.projection.workHierarchy, items: [item], asOfPosition: "1", plan: { phases, waitingOnYou: [] },
      } } as never };
    };
    const onOpenAssets = vi.fn();
    const { render } = mount(input(0, 1));
    const rows = () => Array.from(container.querySelectorAll<HTMLButtonElement>(".journey-phase__row"));
    const tracker = () => container.querySelector(".journey-phases");
    await render({});
    expect(tracker()).toBeNull();
    await render({ input: input(13, 2) });
    expect(tracker()?.textContent).toContain("1 of 13 complete");
    expect(rows().map(row => row.querySelector("strong")?.textContent)).toEqual(["Trail 1", "Trail 2", "Trail 3"]);
    expect(rows()[2]?.textContent).toContain("Next");
    await render({ input: input(13, 13) });
    expect(tracker()?.textContent).toContain("12 of 13 complete");
    expect(tracker()?.querySelectorAll(".journey-phases__track [data-state=done]")).toHaveLength(12);
    expect(rows().at(-1)?.textContent).toContain("Phase 13");
    await act(async () => rows().at(-1)!.click());
    expect(tracker()?.textContent).toContain("Test trail 13");
    expect(tracker()?.querySelector(".journey-phase__details small")?.textContent).toBe("Working");
    await click("Check the map");
    expect(onOpenTask).toHaveBeenCalledWith(item);
    await click("View assets");
    expect(onOpenAssets).toHaveBeenCalledWith("phase-13");
    await click("Show all phases");
    expect(rows()).toHaveLength(13);
    expect(rows()[0]?.querySelector("strong")?.textContent).toBe("Trail 1");
    expect(tracker()?.textContent).not.toContain("Phase 0");
    await render({ input: input(13, 14) });
    expect(tracker()?.textContent).toContain("13 of 13 complete");
    expect(tracker()?.querySelector("[aria-current]")).toBeNull();
    await click("Show fewer");
    await render({ input: input(101, 100) });
    expect(rows()).toHaveLength(3);
    expect(tracker()?.querySelector("progress")?.value).toBe(99);
    await click("Show all phases");
    expect(rows()).toHaveLength(101);
    await render({ input: input(7, 6, "other"), mode: "guided" });
    expect(rows()).toHaveLength(3);
    expect(tracker()?.textContent).toContain("5 of 7 complete");
  }, fixtures);

  await assertUICase("UI-157: Progress distinguishes parallel work, automatic reviews and pending manual reviews", async () => {
    const base = project();
    const submittedAt = "2026-10-01T12:00:00Z";
    const reviews = [3, 5].map(number => ({ stageId: "p" + number, approvalId: "approval:" + number,
      summary: "Review " + number, submittedAt, criteria: [], artifacts: [] }));
    const phases = ["done", "active", "done", "inReview", "later", "inReview"].map((status, number) =>
      ({ id: "p" + number, number, status, title: "Step " + number, gate: "human", nodes: [], progress: { done: 0, total: 0 } }));
    const { render } = mount({ ...base, projection: { ...base.projection,
      workHierarchy: { ...base.projection.workHierarchy, plan: { phases, reviews, waitingOnYou: ["First", "Second"] } },
      humanWaitDefaults: [{ kind: "review", id: "approval:3", immediate: true, decidesAt: submittedAt }],
    } as never });
    await render({});
    const tracker = container.querySelector(".journey-phases")!;
    expect(tracker.textContent).toContain("1 of 5 complete");
    expect(tracker.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    expect(tracker.querySelectorAll('[data-current="true"]')).toHaveLength(3);
    expect(Array.from(tracker.querySelectorAll(".journey-phase__status"), row => row.textContent))
      .toEqual(["Active", "Continuing automatically", "Waiting on you"]);
    await click("Show all phases");
    expect(tracker.textContent).toContain("Later");
  }, fixtures);

  await assertUICase("UI-157: jokes rotate without repeats, pause independently and sleep with the window", async () => {
    const { render } = mount(project());
    const joke = () => container.querySelector(".journey-joke span")?.textContent;
    const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render({});
      const first = joke();
      expect(first).toBeTruthy();
      expect(container.querySelector(".journey-overview__activity")?.textContent).toBe("In progress");
      expect(container.querySelector('[role="status"] .journey-joke')).toBeNull();
      advance(6_000);
      await render({ input: project(3) });
      expect(joke()).toBe(first);
      advance(6_000);
      expect(joke()).not.toBe(first);
      const second = joke();
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Pause jokes"]')!.click());
      advance(24_000);
      expect(joke()).toBe(second);
      expect(pulseMoving()).toBe("true");
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="Resume jokes"]')!.click());
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      advance(24_000);
      expect(joke()).toBe(second);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      const seen = new Set([first, second]);
      for (let i = 2; i < 60; i++) {
        advance(12_000);
        expect(joke()).toBeTruthy();
        seen.add(joke());
      }
      expect(seen.size).toBe(60);
      advance(12_000);
      expect(joke()).toBe(first);
      await render({ input: project(3, "running", { paused: true }) });
      expect(joke()).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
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
    expect(container.querySelector(".journey-overview__activity")?.textContent).toBe("Using tools");
    const joke = container.querySelector(".journey-joke span");
    expect(joke?.textContent).toBeTruthy();
    expect(pulseMoving()).toBe("true");
    const dialogue = container.querySelector('.journey-dialogue[data-speaking="true"] [role="status"]')!;
    expect(dialogue.querySelector("strong")?.textContent).toContain("Pixel");
    expect(dialogue.querySelector("h1")?.textContent).toBe(task.title);
    expect(dialogue.querySelector("p")?.textContent).toBe("Reading project files");
    await show(reading, "2026-12-10T11:00:00Z");
    expect(canvas()).toBe(current);
    expect(canvas()?.dataset.motion).toBe("active");
    expect(container.querySelector(".journey-joke span")).toBe(joke);
    const owner = "a.sub-aaaaaaaaaaaa";
    await show({ ...reading, executionAgentId: owner, control: { ...turn.control, agentId: owner } });
    expect(canvas()?.dataset.motion).toBe("active");
    await show({ ...turn, permissionTool: "Command" });
    expect(pulseMoving()).toBe("false");
    expect(canvas()?.dataset.motion).toBe("rest");
    expect(container.textContent).toContain("Waiting for approval");
    expect(container.querySelector(".journey-joke")).toBeNull();
    await show({ ...task, wait: { kind: "USER_INPUT", reason: "Choose a color" } });
    expect(canvas()?.dataset.motion).toBe("rest");
    const providerResetAt = new Date(Date.now() + 30 * 60_000).toISOString();
    await show({ ...task, executionPhase: "recovering", providerResetAt });
    expect(container.querySelector(".journey-overview__activity")?.textContent).toBe("Waiting");
    expect(container.querySelector("h1")?.textContent).toBe("Provider usage limit");
    expect(container.textContent).toContain("Automatic resume scheduled");
    expect(container.querySelector(".journey-overview__reset")?.getAttribute("datetime")).toBe(providerResetAt);
    expect(container.querySelector(".journey-joke, canvas")).toBeNull();
    const inactive: AgentActivityTask[] = [
      { ...turn, executionPhase: "starting" }, { ...task, execution: "running", executionPhase: "recovering" },
      { ...task, executionPhase: "paused" }, { ...task, executionPhase: "profilePaused" }, { ...task, execution: "queued" },
      { ...task, attention: "BLOCKED" }, task,
    ];
    for (const row of inactive) {
      await show(row);
      expect(container.querySelector(".journey-joke")).toBeNull();
      expect(pulseMoving()).toBe("false");
      expect(canvas()).toBeNull();
    }
    await render({ input: project(2, "running", { resuming: true }) });
    expect(canvas()).toBeNull();
  }, fixtures);

  await assertUICase("UI-157: One shot asks before retrying at a usage limit and takes grants to the exact Task", async () => {
    const resetProject = vi.fn().mockResolvedValue(true);
    const decideTaskTakeover = vi.fn().mockResolvedValue(true);
    const onOpenTask = vi.fn();
    const base = project();
    const entry = base.projection.agentActivity!.agents[0]!;
    const item = { ...entry.tasks[0]!, assignedTo: { kind: "agent", id: "a" }, version: 3, agentTakeover: true, recovery: "needsYou" };
    const at = new Date(Date.now() + 90_000).toISOString();
    const scenario = (usageLimit: "task" | "provider", version = 3): ProjectJourneyInput => ({
      ...base, onOpenTask, commands: { ...base.commands, resetProject, decideTaskTakeover },
      projection: { ...base.projection,
        workHierarchy: { ...base.projection.workHierarchy, items: [{ ...item, usageLimit, version, providerResetAt: at }] },
        agentActivity: { ...base.projection.agentActivity, agents: [{ ...entry, status: "attention", tasks: [
          { ...entry.tasks[0], execution: undefined, executionPhase: "needsYou", usageLimit, providerResetAt: at },
        ] }] },
      } as never,
    });
    const openProvider = vi.fn();
    const { render, props } = mount(scenario("provider"), openProvider);
    await render({});
    expect(container.textContent).toContain("Needs your attention");
    expect(container.textContent).toContain("Provider reset");
    expect(container.querySelector(".journey-overview__reset")).toBeNull();
    expect(container.textContent).not.toMatch(/Auto-approval|Automatic resume|Waiting to resume/);
    expect(resetProject).not.toHaveBeenCalled();
    expect(decideTaskTakeover).not.toHaveBeenCalled();
    await click("Retry with Pixel");
    expect(resetProject).toHaveBeenCalledWith({ taskIds: ["t"], providerRetry: { expectedVersion: 3, expectedAgentId: "a" } });
    await render({ input: scenario("provider", 4) });
    await click("Let the Agent take over");
    expect(decideTaskTakeover).toHaveBeenCalledWith({ taskId: "t", decision: "agent", expectedVersion: 4 });
    await render({ input: scenario("task", 5) });
    expect(container.textContent).not.toMatch(/Retry with|Agent take over|Provider reset/);
    await click("Review token usage");
    expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ id: "t", version: 5 }));
    expect(props.onOpen).not.toHaveBeenCalled();
    const login = scenario("provider", 6);
    await render({ input: { ...login, projection: { ...login.projection, workHierarchy: { ...login.projection.workHierarchy,
      items: [{ ...item, signInRequired: true, version: 6 }] } } as never } });
    expect(container.textContent).toContain("Sign-in required");
    expect(container.textContent).not.toMatch(/Retry with|Agent take over|Provider reset/);
    await click("Open sign-in settings");
    expect(openProvider).toHaveBeenCalledWith("a");
    expect(resetProject).toHaveBeenCalledTimes(1);
    await click("Resume after sign-in");
    expect(resetProject).toHaveBeenLastCalledWith({ taskIds: ["t"], providerRetry: { expectedVersion: 6, expectedAgentId: "a" } });
    await render({ input: { ...scenario("provider"), unavailable: true } });
    expect(container.textContent).not.toContain("Retry with");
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
    expect(pulseMoving()).toBe("false");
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
    expect(sheet()?.querySelector('[role="note"]')?.textContent).toContain("Routine phases continue immediately");
    expect(sheet()?.textContent).toContain("give feedback anytime");
    expect(sheet()?.textContent).not.toContain("timer");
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

  await assertUICase("UI-157: only the exact automatic review yields to feedback and other decisions in Progress and Chat", async () => {
    const input = project();
    const submittedAt = "2026-12-10T12:00:00Z";
    const routine = { stageId: "phase-0", approvalId: "approval:0", summary: "Plan ready", criteria: [], artifacts: [], submittedAt };
    const manual = { ...routine, stageId: "release", approvalId: "approval:1", summary: "Check the release" };
    const immediate = { kind: "review" as const, id: routine.approvalId, immediate: true, decidesAt: submittedAt };
    const make = (reviews: typeof routine[], defaults = [immediate]): ProjectJourneyInput => ({
      ...input, projection: { ...input.projection, journeyMode: "oneShot", humanWaitDefaults: defaults,
        workHierarchy: { ...input.projection.workHierarchy, plan: { phases: [], review: routine, reviews, waitingOnYou: reviews.map(r => r.summary) },
          flow: { ...input.projection.workHierarchy?.flow, current: "plan", plan: { state: "inReview", phases: 2 } } },
      } as never,
    });
    const transition = make([routine]);
    const { render, props } = mount(transition);
    await render({});
    expect(waitsOnHuman(transition.projection as never)).toBe(false);
    expect(container.textContent).toContain("Continuing automatically");
    expect(container.textContent).not.toMatch(/Needs your attention|Review this phase|Auto-approval/);
    expect(button("Give feedback").closest(".journey-overview__hero")).not.toBeNull();
    await click("Give feedback");
    expect(container.querySelector(".journey-overview__feedback textarea")).not.toBeNull();
    await click("Cancel");
    expect(props.onOpen).not.toHaveBeenCalled();
    expect(props.onFeedback).not.toHaveBeenCalled();
    await render({ input: { ...transition, projection: { ...transition.projection, agentQuestions: [
      { messageId: "m", askedAt: submittedAt, questionId: "q", question: "Which file?", choices: [] },
    ] } } });
    expect(container.textContent).toContain("Which file?");
    const parallel = make([routine, manual]);
    await render({ input: parallel });
    expect(waitsOnHuman(parallel.projection as never)).toBe(true);
    expect(container.textContent).toContain("Check the release");
    expect(container.textContent).not.toContain("Auto-approval");
    await render({ input: make([routine], [{ ...immediate, id: "stale" }]) });
    expect(container.textContent).toContain("Review this phase");
    await render({ input: make([routine], [{ ...immediate, immediate: false }]) });
    expect(container.textContent).toContain("Auto-approval at");
    const chat = (current: ProjectJourneyInput) => act(() => root.render(
      <ChatActionFlyout agents={[]} plan={current.projection.workHierarchy!.plan} defaults={current.projection.humanWaitDefaults} />));
    chat(transition);
    expect(container.querySelector(".action-flyout")).toBeNull();
    chat(parallel);
    expect(container.textContent).toContain("Check the release");
    expect(container.textContent).not.toContain("Plan ready");
  }, fixtures);

  await assertUICase("UI-157: One shot explains an incomplete phase without changing the review decision", async () => {
    const base = project();
    const phase = { id: "playtest", title: "Playtest", number: 8, nodes: [] };
    const make = (met: boolean[], mode: Props["mode"] = "oneShot", stageId = phase.id): ProjectJourneyInput => {
      const review = { stageId, approvalId: "approval:8", summary: "Inspect the playable build.", artifacts: [],
        submittedAt: "2026-12-14T10:00:00Z", criteria: met.map((passed, i) => ({ criterion: "Check " + i, met: passed, note: "" })) };
      return { ...base, projection: { ...base.projection, journeyMode: mode,
        workHierarchy: { ...base.projection.workHierarchy, plan: { phases: [phase], review, waitingOnYou: [review.summary] } },
      } as never };
    };
    const { props, render } = mount(make([false, true, false, false]));
    const title = () => container.querySelector("h1")?.textContent;
    await render({});
    expect(title()).toBe("Phase 8 has 3 unmet checks");
    expect(container.textContent).toContain("Inspect the playable build.");
    expect(container.textContent).not.toContain("Auto-approval");
    await click("Feedback and approval");
    expect(props.onOpen).toHaveBeenCalledWith("chat");
    expect(props.input.commands.sendMessage).not.toHaveBeenCalled();
    await render({ input: make([true, false]) });
    expect(title()).toBe("Phase 8 has 1 unmet check");
    await render({ input: make([false], "oneShot", "other") });
    expect(title()).toBe("This phase has 1 unmet check");
    await render({ input: make([true]) });
    expect(title()).toBe("Review this phase");
    await render({ input: make([false], "guided"), mode: "guided" });
    expect(title()).toBe("Review this phase");
  }, fixtures);

  await assertUICase("UI-157: an asset hold opens the library without approving a draft or starting a timer", async () => {
    const base = project();
    const input: ProjectJourneyInput = { ...base, projection: { ...base.projection, agentActivity: undefined,
      workHierarchy: { ...base.projection.workHierarchy, plan: { phases: [], waitingOnYou: ["Review assets"], assetApprovalCount: 27 } },
    } as never };
    const { props, render } = mount(input);
    await render({});
    expect(waitsOnHuman(input.projection as never)).toBe(true);
    expect(container.textContent).toContain("Needs your attention");
    expect(container.textContent).toContain("27 drafts are ready for review");
    expect(container.textContent).not.toMatch(/Auto-approval|Review in Chat|Continues without/);
    expect(container.querySelector(".journey-joke")).toBeNull();
    await click("Review assets");
    expect(props.onOpen).toHaveBeenCalledWith("assets");
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
    await render({ input: { ...input, projection: { ...input.projection, agentQuestions: [
      { questionId: "q", messageId: "m", askedAt: "2026-12-10T12:00:00Z", question: "Which scene?", choices: [] },
    ] } } });
    expect(container.textContent).toContain("Which scene?");
    expect(container.textContent).not.toContain("Review assets");
    await render({ input: base });
    expect(container.textContent).not.toContain("Review assets");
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

  await assertUICase("UI-157: a finished One shot opens its latest delivered result and never replays a closed review", async () => {
    const base = project();
    const done = (number: number, artifacts: string[], id = "phase-" + number) => ({ id, number, title: "Phase " + number, status: "done",
      nodes: [{ key: id, workItemId: "task-" + number }], completion: { at: `2026-12-1${number}T10:00:00Z`, by: "agent", artifacts } });
    const make = (phases: object[], code: object = { state: "done" }): ProjectJourneyInput => ({ ...base, projection: { ...base.projection,
      agentActivity: undefined, workHierarchy: { ...base.projection.workHierarchy, plan: { goal: "Skim stones", phases },
        flow: { ...base.projection.workHierarchy?.flow, current: "code", plan: { state: "accepted", phases: phases.length }, code } } } as never });
    const { props } = mount(make([]));
    const client = { review: vi.fn(), observe: vi.fn(), start: vi.fn() };
    const access = { client: client as never, openPreview: vi.fn(), game: true, projectId: "p", openFile: vi.fn(), deliveries: [["task-2", "old"], ["task-1", "other"], ["task-2", "latest"]].map(([workItemId, submissionId]) => ({
      output: { workItemId, submissionId, outputRevision: "a".repeat(64) }, title: "Report", files: ["report.md"], summary: "", fileCount: 1,
    })) };
    const render = (input: ProjectJourneyInput, changes: Partial<Props> = {}, connected = true) => act(async () => root.render(
      <PhaseReviewAccess.Provider value={{ ...access, client: connected ? access.client : undefined } as never}>
        <JourneyOverview {...props} input={input} {...changes} /></PhaseReviewAccess.Provider>));
    const title = () => container.querySelector("h1")?.textContent;
    const result = () => container.querySelector('[aria-label="Finished result"]');

    // A verification phase with only notes must not hide the build from the phase before it.
    const built = [done(1, ["index.html"]), done(2, ["checks passed"])];
    await render(make(built));
    expect(title()).toBe("Your game is ready");
    expect(container.textContent).toContain("Finished");
    expect(container.textContent).not.toContain("Watch me work");
    await click("Play game");
    expect(access.openPreview).toHaveBeenCalledOnce();
    expect(client.review).not.toHaveBeenCalled();
    expect(props.onFeedback).not.toHaveBeenCalled();
    await click("Open Chat");
    expect(props.onOpen).toHaveBeenCalledWith("chat");

    await render(make([done(1, ["Preview: the lake level"])]), { projectKind: "app" });
    expect(title()).toBe("Your app is ready");
    expect(button("Open preview")).toBeTruthy();
    await render(make([done(2, ["output/report.md"])]), { projectKind: "research" });
    // Neither an earlier submission nor another phase's file of the same name makes the link ambiguous.
    await click("output/report.md");
    expect(access.openFile).toHaveBeenCalledWith("report.md", undefined, access.deliveries[2]!.output);

    // Nothing openable keeps the plain status. Unfinished work never claims to be ready.
    await render(make([done(1, ["https://example.org/index.html", "../index.html"])]));
    expect(title()).toBe("Plan complete");
    expect(result()).toBeNull();
    await render(make(built), {}, false);
    expect(result()).toBeNull();
    await render(make(built, { state: "building", phase: { position: 3, of: 3, title: "Levels" } }));
    expect(title()).not.toContain("ready");
    expect(result()).toBeNull();

    // A follow-up Task takes the headline while the finished build stays within reach.
    const followUp = make(built);
    await render({ ...followUp, projection: { ...followUp.projection, agentActivity: base.projection.agentActivity } as never });
    expect(title()).toBe("Draw the moon");
    expect(button("Play game")).toBeTruthy();
    expect(button("Watch me work")).toBeTruthy();
  }, fixtures);

  await assertUICase("UI-157/ADR-373: Progress names a stopped Manager, retries only on a click and leaves scheduled starts alone", async () => {
    const connection = { b: { serviceBaseUrl: "http://127.0.0.1:43123", sessionAuthorization: "test-manager-retry-session",
      contractVersion: "1", serviceVersion: "test", instanceId: "retry-instance" }, sendMessage: vi.fn() };
    const base = project(2, "queued", { commands: connection });
    const make = (communication: object, input = base): ProjectJourneyInput => ({ ...input, communicable: false,
      projection: { ...input.projection, managerCommunication: { observedAt: "2026-12-10T12:00:00Z", ...communication } } as never });
    const failed = { state: "failed", reasonCode: "PROJECT_RUNTIME_UNAVAILABLE" };
    const retry = vi.spyOn(ProjectRegistryClient.prototype, "retryManager");
    try {
      const { render } = mount(make(failed));
      const title = () => container.querySelector("h1")?.textContent;
      await render({});
      expect(title()).toBe("Maya stopped");
      expect(container.textContent).toContain("Needs your attention");
      expect(container.textContent).toContain("PROJECT_RUNTIME_UNAVAILABLE");
      expect(retry).not.toHaveBeenCalled();
      let finish!: (value: { retried: number; status: "failed" }) => void;
      retry.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      await click("Retry Maya");
      await vi.waitFor(() => expect(retry).toHaveBeenCalledExactlyOnceWith("p"));
      expect(button("Retrying…").disabled).toBe(true);
      await act(async () => finish({ retried: 1, status: "failed" }));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("still can’t run");
      retry.mockRejectedValueOnce(new Error("offline"));
      await click("Retry Maya");
      await vi.waitFor(() => expect(container.textContent).toContain("couldn’t be confirmed"));
      expect(retry).toHaveBeenCalledTimes(2);

      await render({ input: make({ ...failed, retryAt: "2026-12-10T12:05:00Z" }) });
      expect(title()).toBe("Maya couldn’t start");
      expect(container.textContent).toContain("Orchestra will try again at");
      expect(container.textContent).not.toContain("Needs your attention");
      // A subagent still at work keeps the headline while the Manager's start is scheduled.
      await render({ input: make({ ...failed, retryAt: "2026-12-10T12:05:00Z" }, project()) });
      expect(title()).toBe("Draw the moon");
      await render({ input: make({ ...failed, reasonCode: "PROVIDER_REQUEST_TOO_LARGE" }) });
      expect(title()).toBe("Model request too large");
      await render({ input: make({ ...failed, reasonCode: "AUTHENTICATION_REQUIRED" }) });
      expect(title()).toBe("Sign-in required");
      expect(container.textContent).not.toContain("Retry Maya");
      await render({ input: { ...make(failed), paused: true } });
      expect(title()).toBe("Project paused");
      expect(container.textContent).not.toContain("Retry Maya");
      await render({ input: make({ state: "ready" }) });
      expect(container.textContent).not.toMatch(/Maya stopped|Retry Maya/);
    } finally { retry.mockRestore(); }
  }, fixtures);

  await assertUICase("UI-157: choose and send on Progress, keep notes through refusals, and stop duplicate sends", async () => {
    const input = project();
    const first = { questionId: "q1", question: "Which moon?", choices: ["Full", "Crescent"], messageId: "one", askedAt: "2026-12-10T12:00:00Z" };
    const answer = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const request = { ...input, commands: { ...input.commands, answerAgentQuestion: answer },
      projection: { ...input.projection, agentQuestions: [first], humanWaitDefaults: [
        { kind: "question" as const, id: first.questionId, decidesAt: "2026-12-10T12:30:00Z" },
      ] } };
    const { render, props } = mount(request);
    await render({});
    expect(container.textContent?.split(first.question)).toHaveLength(2);
    expect(container.textContent).toContain("Continues without an answer");
    expect(container.textContent).not.toContain("Review in Chat");
    expect(button("Send answer").disabled).toBe(true);
    const options = container.querySelectorAll<HTMLButtonElement>(".journey-answer__options button");
    act(() => options[0]!.click());
    act(() => options[1]!.click());
    expect(options[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(options[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(answer).not.toHaveBeenCalled();
    const field = writeReply("  At dusk.  ");
    await render({ input: { ...request, unavailable: true } });
    expect(button("Send answer").disabled).toBe(true);
    expect(button("Skip").disabled).toBe(true);
    expect(container.textContent).not.toContain("Continues without an answer");
    await render({ input: request });
    await click("Send answer");
    expect(answer).toHaveBeenCalledExactlyOnceWith({ questionId: "q1", answer: { kind: "choice", choice: "Crescent", note: "At dusk." } });
    expect(field.value).toBe("  At dusk.  ");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Try again");
    expect(options[1]!.getAttribute("aria-pressed")).toBe("true");
    const send = button("Send answer");
    await act(async () => { send.click(); send.click(); });
    expect(answer).toHaveBeenCalledTimes(2);
    expect(answer.mock.calls[1]).toEqual(answer.mock.calls[0]);
    expect(container.textContent).toContain("Answer sent");
    expect(container.querySelector(".journey-answer button")).toBeNull();
    expect(props.onOpen).not.toHaveBeenCalled();
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
    expect(props.onFeedback).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: a replaced question never inherits a draft or a late answer", async () => {
    const input = project();
    let confirm!: (value: boolean) => void;
    const answer = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { confirm = resolve; })).mockResolvedValue(true);
    const withQuestion = (id: string) => ({ ...input, commands: { ...input.commands, answerAgentQuestion: answer },
      projection: { ...input.projection, agentQuestions: [{ questionId: id, question: "What name?", messageId: id, askedAt: "2026-12-10T12:00:00Z" }] } });
    const { render, props } = mount(withQuestion("one"));
    await render({});
    writeReply("   ");
    expect(button("Send answer").disabled).toBe(true);
    const field = writeReply("  Moonlight  ");
    await click("Send answer");
    expect(answer).toHaveBeenCalledExactlyOnceWith({ questionId: "one", answer: { kind: "text", text: "Moonlight" } });
    expect(field.readOnly).toBe(true);
    expect(button("Skip").disabled).toBe(true);
    await render({ input: { ...withQuestion("two"), paused: true, communicable: false } });
    expect(container.querySelector("textarea")?.value).toBe("");
    await act(async () => confirm(true));
    expect(container.textContent).toContain("What name?");
    expect(button("Send answer").disabled).toBe(true);
    await click("Skip");
    expect(answer).toHaveBeenLastCalledWith({ questionId: "two", answer: { kind: "skip" } });
    expect(props.onOpen).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: a human Task choice uses the current plan version and never answers a question", async () => {
    const input = project();
    const decide = vi.fn().mockResolvedValue(true);
    const task = { taskId: "sky", stageId: "scene", title: "Sky color", doneWhen: "Pick a color.", choices: ["Amber", "Blue"] };
    const { props, render } = mount({ ...input, commands: { ...input.commands, decideProjectPlan: decide }, projection: {
      ...input.projection, workHierarchy: { ...input.projection.workHierarchy, plan: { version: 12, yourTasks: [task] } },
    } as never });
    await render({});
    expect(container.textContent).toContain(task.doneWhen);
    expect(writeReply("  Cooler  ").maxLength).toBe(280);
    expect(button("Submit choice").disabled).toBe(true);
    act(() => container.querySelectorAll<HTMLButtonElement>(".journey-answer__options button")[1]!.click());
    await click("Submit choice");
    expect(decide).toHaveBeenCalledExactlyOnceWith({ kind: "edit", expectedVersion: 12,
      ops: [{ op: "completeTask", taskId: "sky", choice: "Blue", note: "Cooler" }] });
    expect(props.onOpen).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: without an answer command, questions keep the Chat fallback", async () => {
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
