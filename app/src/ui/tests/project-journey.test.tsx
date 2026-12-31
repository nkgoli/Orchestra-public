// Verifies ADR-492's guided journey: where it stands on the flow, the words each step sends, its record, and its screens. ADR-494: the
// look's feel, screens designed side by side, a step that settles once every agent is done, and pictures in a step of their own.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import ReliabilityDashboard from "../ReliabilityDashboard.js";
import type { OverviewProps } from "../ProjectOverview.js";
import { TaskUsageClient } from "../../client/task-usage.js";
import { setDeviceSkill } from "../verification-skills.js";
import type { WorkFlow } from "../flow-steps.js";
import {
  beginJourney, featureTreeWords, homeScreenWords, journeyPath, journeyRequestMade, journeyScreen, journeyStage, journeyView, mindMapWords,
  ONE_STEP, otherScreensWords, picturesWords, readJourney, writeJourney,
} from "../project-journey.js";
import { useProjectJourney, type ProjectJourneyInput } from "../use-project-journey.js";
import { MAP_CODE_EDIT } from "../PlanWelcome.js";
import { assertUICase } from "../../tests/scenario-case.js";
import journeyStyles from "../project-journey.css?raw";
import { verifyJourneyMotionPlayback } from "./journey-motion-playback.cases.js";
import { verifyJourneyOverview } from "./journey-overview.cases.js";
import { verifyJourneyProfiles } from "./journey-profiles.cases.js";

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
  return <>{journey.openProgress && <button onClick={journey.openProgress}>Project progress</button>}{journey.bar}{journey.screen}{journey.launch}
    {journey.start !== undefined && <button type="button" onClick={journey.start}>Step by step</button>}</>;
}

/** Mirror the sidebar changing view in the same React update that opens or leaves Progress. */
function RoutedJourney(input: ProjectJourneyInput) {
  const [view, setView] = useState(input.view);
  return <Harness {...input} view={view} go={next => { input.go(next); setView(next); }} />;
}

function setup(flow: WorkFlow, change: Partial<ProjectJourneyInput> & { readonly designs?: ProjectJourneyInput["designs"];
  readonly plan?: unknown; readonly codeOrigin?: "existingFolder"; readonly communication?: unknown; readonly revision?: number;
  readonly subagent?: string } = {}) {
  const { revision = 2, subagent, ...rest } = change;
  const input: ProjectJourneyInput = {
    projectId: "p1",
    projection: { workHierarchy: { asOfPosition: "1", truncated: false, items: [], flow,
      designs: flow.design.latest === undefined ? [] : [{ name: flow.design.latest.name, title: flow.design.latest.title, revision }],
      ...(change.plan === undefined ? {} : { plan: change.plan }) },
      ...(change.codeOrigin === undefined ? {} : { codeOrigin: change.codeOrigin }),
      // A subagent in the given status, as the projection lists the team's activity.
      ...(subagent === undefined ? {} : { agentActivity: { asOfPosition: "1", rosterCount: 2, activeAgentCount: 1, agents: [
        { agent: { id: "plot-twist" }, responsibility: "consultant", status: subagent, activeTaskCount: 1, tasks: [] }] } }),
      ...(change.communication === undefined ? {} : { managerCommunication: change.communication }) } as never,
    manager, view: "map", go: vi.fn(), openDesign: vi.fn(), openChat: vi.fn(),
    commands: { sendMessage: vi.fn().mockResolvedValue(true), decideProjectPlan: vi.fn().mockResolvedValue(true) },
    designs: { templates: vi.fn().mockResolvedValue({ templates: [template] }), templateImage: vi.fn().mockResolvedValue(new Blob()) },
    communicable: true, paused: false, resuming: false, unavailable: false, onResume: vi.fn(), onConnect: vi.fn(),
    ...rest,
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

/** Simulate clipboard or drag transfers in the DOM test environment. */
function briefTransfer(type: "paste" | "drop", data: object): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", { value: data });
  return event;
}

function briefFile(file: File) {
  return { attachmentId: "attachment:" + file.name, versionId: "v1", safeName: file.name, detectedMediaType: file.type || "application/pdf",
    byteLength: file.size, contentDigest: `sha256:${"a".repeat(64)}` } as const;
}

it("UI-157/NFR-MNT-001: project-journey scenario", async () => {
  await verifyJourneyMotionPlayback();
  await verifyJourneyOverview();
  await verifyJourneyProfiles();

  await assertUICase("PM-125: Reliability reads one Task at a time, isolates failed panels and rejects mismatched usage", async () => {
    const item = { level: "task", state: "CLOSED", version: 4, key: "T1", id: "t1", title: "Build", detail: "summary",
      submissions: [], evidence: [], checks: [] };
    const items = [item, { ...item, id: "t2", key: "T2", title: "Verify" }];
    const props = { connection: { serviceBaseUrl: "http://127.0.0.1:1", sessionAuthorization: "fixture" },
      projection: { loadedProjectId: "p1", workHierarchy: { items } } } as unknown as OverviewProps;
    const history = vi.spyOn(TaskUsageClient.prototype, "loadReliability").mockImplementation(async (projectId, offset) => ({
      projectId, offset, tasks: 650, completed: 11, affected: 12, recovered: 9, reverted: 1,
      causes: { checks: 8, timeout: 3, conflict: 2, blocked: 1 },
      weeks: [1, 3, 2, 5].map((features, n) => ({ features, start: new Date(Date.UTC(2026, 8, n * 7 + 1)).toISOString(),
        medianMs: [3600000, 2500000, 1250000, 980000][n]! })),
      features: Array.from({ length: offset ? 1 : 10 }, (_, n) => ({
        title: offset ? "Early delivery" : "Feature " + (11 - n), completedAt: "2026-09-22T10:00:00.000Z",
        tasks: 2, elapsedMs: n ? null : 3600000,
      })),
    }));
    const usage = vi.spyOn(TaskUsageClient.prototype, "loadTask").mockImplementation(async (_project, id) =>
      ({ taskId: id, projectId: id === "t1" ? "p1" : "different", totals: { weightedTokens: 234, measurements: 1,
        inputTokens: 110, outputTokens: 124, cacheReadTokens: 0, cacheWriteTokens: 0 }, attempts: [] }) as never);
    const timing = vi.spyOn(TaskUsageClient.prototype, "loadExecution").mockRejectedValueOnce(new Error("timing unavailable"))
      .mockResolvedValue({ taskId: "t2", projectId: "p1", observedMs: 3700, partial: true, helpers: [],
        turns: { count: 1, modelMs: 500, outputMs: 200, reasoningMs: 300, toolWaitMs: 100, permissionWaitMs: 400,
          providerWaitMs: 1800, quietMs: 2700, timeouts: { model: 1, tool: 0, compaction: 0 } } });
    const details = vi.spyOn(TaskUsageClient.prototype, "loadTaskDetail").mockImplementation(async (_project, id) =>
      ({ item: { ...items.find(row => row.id === id), detail: undefined } }) as never);
    try {
      await act(async () => { root.render(<ReliabilityDashboard {...props} />); });
      expect(container.textContent).toContain("234");
      expect(container.textContent).toContain("650");
      expect(container.textContent).toContain("9 of 12 Tasks recovered");
      expect(container.textContent).toContain("75%");
      expect(container.querySelectorAll(".reliability-trend li")).toHaveLength(4);
      expect(container.querySelectorAll(".reliability-deliveries li")).toHaveLength(10);
      await act(async () => button("Older features").click());
      expect(history.mock.calls.map(call => call[1])).toEqual([0, 10]);
      expect(container.textContent).toContain("Early delivery");
      expect(container.textContent).toContain("Some measurements could not be loaded");
      expect(details.mock.calls.map(call => call[1])).toEqual(["t1"]);
      const select = container.querySelector("select")!;
      await act(async () => { select.value = "t2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(details.mock.calls.map(call => call[1])).toEqual(["t1", "t2"]);
      expect(usage.mock.calls[0]![2]?.aborted).toBe(true);
      expect(container.textContent).not.toContain("234");
      expect(container.textContent).toContain("3.7 s");
      expect(container.textContent).toContain("Only partial timing");
      expect(container.textContent).toContain("Longest measured wait · Provider · 1.8 s");
      expect(container.textContent).toContain("Confirmed timeouts · Model 1");
      expect(container.querySelector('meter[aria-label="Unclassified"]')?.getAttribute("value")).toBe("900");
      expect(container.querySelector('meter[aria-label="Reasoning"]')?.getAttribute("value")).toBe("300");
      expect(container.textContent).toContain("The model stopped responding");
      const reload = async (waits: Record<string, number>) => {
        timing.mockResolvedValueOnce({ taskId: "t2", projectId: "p1", observedMs: 5000, partial: false, helpers: [],
          turns: { count: 1, modelMs: 0, toolWaitMs: 0, permissionWaitMs: 0, quietMs: 5000, ...waits } });
        await act(async () => button("Refresh").click());
      };
      await reload({ providerWaitMs: 4000, measuredProviderTurns: 1 });
      expect(container.textContent).toContain("Check the connection and provider status");
      expect(container.textContent).not.toContain("stopped responding");
      await reload({ permissionWaitMs: 4000, quietMs: 1000, firstActivityMs: 250, firstActivityTurns: 1 });
      expect(container.textContent).toContain("Check pending approvals");
      expect(container.textContent).toContain("Provider response time was unavailable");
      expect(container.querySelector('meter[aria-label="Unclassified"]')?.getAttribute("value")).toBe("750");
      await reload({ firstActivityMs: 0, firstActivityTurns: 1, toolWaitMs: 4200, quietMs: 800 });
      expect(container.querySelector('meter[aria-label="Tools open"]')?.getAttribute("value")).toBe("4200");
      expect(container.textContent).toContain("The wait for tools is unknown");
      expect(container.textContent).not.toContain("Longest measured wait");
      expect(container.textContent).not.toContain("stopped responding");
      timing.mockResolvedValueOnce({ taskId: "t2", projectId: "p1", observedMs: 5000, partial: false, helpers: [],
        agentMs: 5000, overlapMs: 0,
        turns: { count: 1, modelMs: 0, toolWaitMs: 4200, permissionWaitMs: 0, quietMs: 800, providerWaitMs: 400,
          toolActivity: { profiledTurns: 1, trackedCalls: 2, toolOpenMs: 4200, foregroundMs: 3200, backgroundMs: 1000,
            parallelMs: 0, unresolvedMs: 0, peakTools: 1, unfinished: 0, oldestOpenMs: 0, backgroundCalls: 1, groups: [] } } });
      await act(async () => button("Refresh").click());
      expect(container.textContent).toContain("Elapsed agent time5 s");
      expect(container.textContent).toContain("Estimated foreground wait3.2 s");
      expect(container.textContent).toContain("Review long foreground calls");
      expect(container.textContent).not.toContain("Longest measured wait");
      expect(container.textContent).not.toContain("No finish recorded");
      expect(container.textContent).not.toContain("Calls by tool");
      expect(container.textContent).not.toContain("The wait for tools is unknown");
      history.mockRejectedValueOnce(new Error("history unavailable"));
      await reload({ providerWaitMs: 2000 });
      expect(container.textContent).toContain("Project history is unavailable");
      expect(container.textContent).toContain("Longest measured wait · Provider · 2 s");
    } finally { history.mockRestore(); usage.mockRestore(); timing.mockRestore(); details.mockRestore(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: only an explicit action copies a saved verification skill into a new project", async () => {
    beginJourney("p1");
    setDeviceSkill("v1/browser+deterministic", true);
    const sendMessage = vi.fn().mockResolvedValue(true);
    await render(setup(flowOf(), { commands: { sendMessage } }));
    const box = container.querySelector("textarea")!;
    type(box, "An app for comparing layouts");
    expect(box.value).toBe("An app for comparing layouts");
    act(() => button("Add to brief").click());
    expect(box.value).toContain("An app for comparing layouts\n\nExercise the main interaction");
    expect(button("In brief").disabled).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157/UI-163: Guided sends only the brief files kept after selection, paste and removal", async () => {
    beginJourney("p1");
    const uploadAttachment = vi.fn(async (file: File) => briefFile(file));
    const sendMessage = vi.fn().mockResolvedValue(true);
    const input = setup(flowOf(), { commands: { sendMessage, uploadAttachment } });
    await render(input);
    const box = container.querySelector("textarea")!;
    type(box, "A game about a walk");
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(picker.multiple).toBe(true);
    const open = vi.spyOn(picker, "click");
    act(() => button("Add files").click());
    expect(open).toHaveBeenCalledOnce();
    const outline = new File(["outline"], "outline.pdf", { type: "application/pdf" });
    const extra = new File(["extra"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(picker, "files", { value: [outline, extra] });
    await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(document.activeElement).toBe(box);
    expect(button("Remove outline.pdf")).toBeTruthy();
    act(() => button("Remove notes.txt").click());
    const designDoc = new File(["brief"], "game.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    const paste = briefTransfer("paste", { items: [{ kind: "file", getAsFile: () => designDoc }] });
    await act(async () => { box.dispatchEvent(paste); });
    expect(paste.defaultPrevented).toBe(true);
    expect(uploadAttachment).toHaveBeenLastCalledWith(designDoc);
    const textPaste = briefTransfer("paste", { types: ["text/plain"], items: [{ kind: "string" }] });
    act(() => { box.dispatchEvent(textPaste); });
    expect(textPaste.defaultPrevented).toBe(false);
    expect(uploadAttachment).toHaveBeenCalledTimes(3);
    expect(box.value).toBe("A game about a walk");
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => button("Create the mind map").click());
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(mindMapWords("A game about a walk"), ["attachment:outline.pdf", "attachment:game.docx"],
      { journeyMode: "guided", journeyKind: "game" });
    expect(JSON.stringify(readJourney("p1"))).not.toContain("game.docx");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157/UI-163: One shot waits for a dropped brief and retries the same file without another upload", async () => {
    beginJourney("p1");
    const file = new File(["design"], "walk.md", { type: "text/plain" });
    let finish!: (value: ReturnType<typeof briefFile>) => void;
    const uploadAttachment = vi.fn(() => new Promise<ReturnType<typeof briefFile>>(resolve => { finish = resolve; }));
    const sendMessage = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const input = setup(flowOf(), { commands: { sendMessage, uploadAttachment } });
    await render(input);
    act(() => button("A game").click());
    const box = container.querySelector("textarea")!;
    const drop = briefTransfer("drop", { files: [file] });
    act(() => { box.dispatchEvent(drop); });
    expect(drop.defaultPrevented).toBe(true);
    expect(button("Add files").disabled).toBe(true);
    act(() => container.querySelector<HTMLInputElement>('[aria-label="One shot"]')!.click());
    const enter = () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    act(() => { enter(); });
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => finish(briefFile(file)));
    await act(async () => { enter(); });
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Use the attached files as the brief for this game project\./),
      ["attachment:walk.md"], { journeyMode: "oneShot", journeyKind: "game" });
    expect(button("Remove walk.md")).toBeTruthy();
    await act(async () => button("Start one shot").click());
    expect(sendMessage.mock.calls[1]).toEqual(sendMessage.mock.calls[0]);
    expect(uploadAttachment).toHaveBeenCalledOnce();
    expect(readJourney("p1")?.mode).toBe("oneShot");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-163: the brief respects project attachment limits and keeps unsent files scoped to the current project", async () => {
    beginJourney("p1");
    const uploadAttachment = vi.fn(async (file: File) => file.name === "refused.pdf" ? undefined : briefFile(file));
    const input = setup(flowOf(), { commands: { sendMessage: vi.fn().mockResolvedValue(true), uploadAttachment } });
    const scoped = { ...input, projection: { ...input.projection, attachmentsPerMessage: 1 } };
    await render(scoped);
    const paste = (...names: string[]) => act(async () => {
      container.querySelector("textarea")!.dispatchEvent(briefTransfer("paste", { files: names.map(name => new File(["pdf"], name)) }));
    });
    await paste("a.pdf", "b.pdf");
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("up to 1");
    await paste("refused.pdf");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("refused");
    expect(button("Create the mind map").disabled).toBe(true);
    const unnamed = new File(["%PDF-1.7"], "", { type: "application/pdf" });
    await act(async () => { container.querySelector("textarea")!.dispatchEvent(briefTransfer("paste", { files: [unnamed] })); });
    act(() => button("Remove pasted-file-1.pdf").click());
    await paste("private.pdf");
    expect(button("Remove private.pdf")).toBeTruthy();
    await render({ ...scoped, view: "chat" });
    await render(scoped);
    expect(button("Remove private.pdf")).toBeTruthy();
    beginJourney("p2");
    await render({ ...scoped, projectId: "p2" });
    expect(container.textContent).not.toContain("private.pdf");
    expect(button("Create the mind map").disabled).toBe(true);
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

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
    // ADR-494: pictures asked for once the screens are ready are in the making until their request settles.
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 4 }), { skipped: [], screensDone: true, requested: { step: "pictures", before: 6 } }))
      .toBe("addingPictures");
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 1 }), { skipped: ["design"], requested: { step: "pictures", before: 2 } }))
      .toBe("addingPictures");
    expect(journeyStage(flowOf({ mindMaps: 1, designs: 1, screens: 1 }), { skipped: ["screens"], requested: { step: "pictures", before: 2 } }))
      .toBe("addingPictures");
    expect(journeyView("addingPictures")).toBe("design");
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
    // ADR-494: the theme is the Agent's to pick, to the feel the human gave, so the step never stops to ask.
    expect(homeScreenWords({ kind: "template", id: "shop", name: "Shop" }, flowOf({ mindMaps: 1 })))
      .toBe(`Design the Home screen first, starting from the Shop template (shop) for the features in Diagrams/cozy-farm. Pick its theme yourself. ${ONE_STEP}`);
    expect(homeScreenWords({ kind: "fresh" }, flowOf(), "A bakery site."))
      .toBe(`A bakery site.\n\nDesign the Home screen first, as a new design with a look of its own. Pick its theme yourself. ${ONE_STEP}`);
    expect(homeScreenWords({ kind: "fresh" }, flowOf(), undefined, { mood: "calm", mode: "dark" }))
      .toBe(`Design the Home screen first, as a new design with a look of its own. Pick its theme yourself: a calm, dark one. ${ONE_STEP}`);
    expect(homeScreenWords({ kind: "fresh" }, flowOf(), undefined, { mode: "light" })).toContain("Pick its theme yourself: a light one.");
    // ADR-494: the other screens side by side, one design Task each, and their pictures in a step of their own.
    expect(otherScreensWords(flowOf({ mindMaps: 1, designs: 1, screens: 1 })))
      .toBe("Design the other screens of Designs/cozy-farm-ui in the Home screen's look for the features in Diagrams/cozy-farm, side by side: "
        + `one design Task per screen. Leave pictures as slots for later. ${ONE_STEP}`);
    expect(picturesWords(flowOf({ mindMaps: 1, designs: 1, screens: 4 })))
      .toBe(`Fill the picture slots in Designs/cozy-farm-ui with pictures made for this project: one design Task per screen that has them. ${ONE_STEP}`);
    expect(featureTreeWords(flowOf({ mindMaps: 1, designs: 1, screens: 3 }))).toBe("Plan the build as a feature tree: phases for its features, each "
      + "with the tasks that build it from Diagrams/cozy-farm and the screens in Designs/cozy-farm-ui. Submit Phase 0 for my approval, then stop: I'll start the build.");
    expect(featureTreeWords(flowOf(), "A todo app.")).toMatch(/^A todo app\.\n\nPlan the build as a feature tree: phases for its features, each with the tasks that build it\. /u);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/UI-106: the journey's place is a per-project local cache that reads back only what it wrote", () => {
    beginJourney("p1", { land: true });
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [], land: true });
    writeJourney("p1", { status: "active", skipped: ["design"], requested: { step: "home", before: 2, settled: true }, screensDone: true });
    expect(readJourney("p1")).toEqual({ status: "active", skipped: ["design"], requested: { step: "home", before: 2, settled: true }, screensDone: true });
    writeJourney("p1", { status: "active", skipped: [], requested: { step: "pictures", before: 7 }, screensDone: true, picturesDone: true });
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [], requested: { step: "pictures", before: 7 }, screensDone: true, picturesDone: true });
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
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(mindMapWords("A game where a cozy farm grows with the seasons."), [], { journeyMode: "guided", journeyKind: "game" });
    expect(readJourney("p1")?.requested).toEqual({ step: "mindmap", before: 0 });
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Mapping your idea");
    // Sending a brief is not evidence that a worker has started.
    expect(container.querySelector("canvas")).toBeNull();
    await render({ ...input, projection: { ...input.projection, managerCommunication: { state: "responding" } as never } });
    const runner = container.querySelector('canvas[data-scene="courier"]')!;
    expect(runner.getAttribute("aria-hidden")).toBe("true");
    expect(runner.getAttribute("data-motion")).toBe("active");
    expect(container.querySelector(".journey-screen__quote")?.textContent).toContain("A game where a cozy farm grows with the seasons.");
    expect(container.querySelector(".journey-screen__progress")?.textContent).toContain("Maya");
    await render({ ...input, projection: { ...input.projection, managerCommunication: { state: "responding" },
      agentActivity: { agents: [{ agent: { id: "pixel", name: "Pixel" }, responsibility: "consultant", status: "assigned",
        tasks: [{ id: "garden", state: "IN_PROGRESS", attention: "NORMAL", execution: "running", title: "Map the garden" }] }] },
    } as never });
    expect(container.querySelector(".journey-screen__progress")?.textContent).toBe("Pixel · Map the garden");
    act(() => button("Open the chat").click());
    expect(input.openChat).toHaveBeenCalledOnce();
    // The mind map arrives and the Agent's turn has ended: the request settles and the bar offers the look.
    await render({ ...setup(flowOf({ mindMaps: 1 })), go: input.go });
    expect(readJourney("p1")?.requested).toBeUndefined();
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Your mind map is ready.");
    act(() => button("Choose art direction").click());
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
    // ADR-494: the feel is asked here, the Agent's own pick first; each row is one radio group.
    const feel = container.querySelector(".journey-screen__feel")!;
    expect([...feel.querySelectorAll("legend")].map((legend) => legend.textContent)).toEqual(["Feel", "Light or dark"]);
    const chip = (label: string) => [...feel.querySelectorAll<HTMLLabelElement>("label")].find((entry) => entry.textContent === label)!.querySelector("input")!;
    expect(chip("Maya’s pick").checked).toBe(true);
    expect(chip("Either").checked).toBe(true);
    expect(new Set([...feel.querySelectorAll<HTMLInputElement>("input")].map((entry) => entry.name)).size).toBe(2);
    act(() => chip("Calm").click());
    act(() => chip("Dark").click());
    expect([chip("Calm").checked, chip("Maya’s pick").checked, chip("Dark").checked]).toEqual([true, false, true]);
    await act(async () => { button("Design the Home screen from Shop").click(); await Promise.resolve(); });
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(homeScreenWords({ kind: "template", id: "shop", name: "Shop" }, flowOf({ mindMaps: 1 }),
      undefined, { mood: "calm", mode: "dark" }));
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
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Maya is designing the other screens side by side.");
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

  await assertUICase("ADR-494: a step settles once every agent is done, and the pictures come in a step of their own", async () => {
    beginJourney("p1");
    writeJourney("p1", { status: "active", skipped: [], requested: { step: "screens", before: 2 } });
    const flow = flowOf({ mindMaps: 1, designs: 1, screens: 4 });
    // The Agent's turn has ended and the design has new revisions, but a subagent still designs a screen: the step is still in the making.
    const working = setup(flow, { view: "design", revision: 5, subagent: "working" });
    await render(working);
    expect(readJourney("p1")?.requested).toEqual({ step: "screens", before: 2 });
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Maya is designing the other screens side by side. · Subagents are on it");
    // One waiting for its turn is still at work; one that needs attention is not working on the step.
    await render(setup(flow, { view: "design", revision: 5, subagent: "assigned" }));
    expect(readJourney("p1")?.requested).toEqual({ step: "screens", before: 2 });
    const done = { ...setup(flow, { view: "design", revision: 5, subagent: "attention" }), go: working.go };
    await render(done);
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [], screensDone: true });
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Your screens are ready.");
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Add their pictures, or grow the feature tree");
    await act(async () => { button("Add the pictures").click(); await Promise.resolve(); });
    expect(done.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(picturesWords(flow));
    expect(readJourney("p1")?.requested).toEqual({ step: "pictures", before: 5 });
    await render(done);
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Maya is adding the pictures.");
    act(() => button("Go on to the feature tree").click());
    expect(done.go).toHaveBeenLastCalledWith("plan");
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [], screensDone: true, picturesDone: true });
    // Once asked for, the pictures are not offered again; the feature tree is next.
    await render(done);
    expect(container.querySelector(".journey-bar")?.textContent).toContain("Grow the feature tree: phases, each with the tasks that build it.");
    expect(() => button("Add the pictures")).toThrow("Missing button: Add the pictures");
    // A pictures request settles like the screens: its revisions changed and nobody works on it.
    writeJourney("p1", { status: "active", skipped: [], screensDone: true, requested: { step: "pictures", before: 5 } });
    await render(setup(flow, { view: "design", revision: 9 }));
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [], screensDone: true, picturesDone: true });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-492/ADR-311: the feature tree is asked for, then Start building is the human's own approval and the build begins", async () => {
    beginJourney("p1");
    const input = setup(flowOf({ mindMaps: 1, designs: 1, screens: 3 }), { view: "plan" });
    writeJourney("p1", { status: "active", skipped: [], screensDone: true });
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Grow the feature tree");
    // The three-phase illustration is static until the human makes a request.
    expect(container.querySelectorAll(".journey-picture--tree .journey-picture__leaf")).toHaveLength(6);
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.textContent).toContain("Maya turns your mind map and screens into phases");
    await act(async () => { button("Create the feature tree").click(); await Promise.resolve(); });
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(featureTreeWords(flowOf({ mindMaps: 1, designs: 1, screens: 3 })), [], { journeyMode: "guided" });
    await render(input);
    expect(container.querySelector(".journey-screen h1")?.textContent).toBe("Growing your feature tree");
    expect(container.querySelector(".journey-picture--tree")).toBeNull();
    await render({ ...input, projection: { ...input.projection, managerCommunication: { state: "responding" } as never } });
    expect(container.querySelector('canvas[data-scene="brain"][data-motion="active"]')).not.toBeNull();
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
    expect(bare.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(featureTreeWords(flowOf(), "A todo app."), [], { journeyMode: "guided" });
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: One shot posts one scoped brief, watches work and switches checkpoints without replaying or approving", async () => {
    beginJourney("p1");
    const input = setup(flowOf(), { onProjectChat: vi.fn() });
    await render(input);
    const brief = "Make a game about climbing a mountain. Use Blender for the climber and Three.js for motion.";
    type(container.querySelector("textarea")!, brief);
    act(() => container.querySelector<HTMLInputElement>('input[aria-label="One shot"]')!.click());
    const send = vi.mocked(input.commands.sendMessage);
    send.mockResolvedValueOnce(false);
    await act(async () => button("Start one shot").click());
    expect(readJourney("p1")?.mode).toBeUndefined();
    expect(container.querySelector("textarea")!.value).toContain("mountain");
    await act(async () => { button("Start one shot").click(); button("Start one shot").click(); });
    await render(input);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[2]).toEqual({ journeyMode: "oneShot", journeyKind: "game" });
    const words = send.mock.calls[1]![0];
    expect(words.startsWith(brief)).toBe(true);
    for (const phrase of ["mountain", "mind map", "gameplay", "Phase 0", "Play through", "private", "without asking for routine reviews", "without explicit approval"]) expect(words).toContain(phrase);
    expect(readJourney("p1")).toMatchObject({ mode: "oneShot", projectKind: "game" });
    const saved = { ...setup(flowOf({ mindMaps: 1, designs: 1, screens: 1 })), commands: input.commands, onProjectChat: input.onProjectChat };
    await render(saved);
    expect(send).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".journey-overview")).not.toBeNull();
    act(() => button("Watch me work").click());
    expect(saved.go).toHaveBeenCalledWith("chat");
    expect(input.onProjectChat).toHaveBeenCalledOnce();
    await render({ ...saved, view: "chat" });
    act(() => button("Project progress").click());
    expect(saved.go).toHaveBeenLastCalledWith("map");
    await render(saved);
    act(() => button("Project progress").click());
    await render(saved);
    send.mockResolvedValueOnce(false);
    await act(async () => button("Guided").click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(readJourney("p1")?.mode).toBe("oneShot");
    await act(async () => button("Cancel").click());
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => button("Guided").click());
    await act(async () => button("Switch to Guided").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t save");
    expect(readJourney("p1")?.mode).toBe("oneShot");
    await act(async () => button("Guided").click());
    expect(send).toHaveBeenCalledTimes(3);
    const confirm = button("Switch to Guided");
    await act(async () => { confirm.click(); confirm.click(); });
    expect(send).toHaveBeenCalledTimes(4);
    expect(readJourney("p1")).toMatchObject({ mode: "guided", projectKind: "game" });
    expect(send.mock.calls.at(-1)?.[0]).not.toContain("mountain");
    expect(send.mock.calls.at(-1)?.[2]).toEqual({ journeyMode: "guided", journeyKind: "game" });
    await act(async () => button("One shot").click());
    expect(send).toHaveBeenCalledTimes(4);
    expect(readJourney("p1")?.mode).toBe("guided");
    await act(async () => button("Switch to One shot").click());
    expect(send).toHaveBeenCalledTimes(5);
    expect(readJourney("p1")?.mode).toBe("oneShot");
    expect(input.commands.decideProjectPlan).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: checking Chat preserves unsent feedback, its revision and its delivery state only for this grant", async () => {
    const flow: WorkFlow = { ...flowOf({ mindMaps: 1, designs: 1, screens: 1 }), current: "design" };
    writeJourney("p1", { status: "active", mode: "oneShot", projectKind: "game", skipped: [] });
    const input = setup(flow);
    const send = vi.mocked(input.commands.sendMessage).mockResolvedValueOnce(false);
    const show = async (revision: number, authorizationGeneration = "original") => {
      const scope = { authorizationGeneration } as NonNullable<ProjectJourneyInput["projection"]["scope"]>;
      await act(async () => root.render(<RoutedJourney {...input} projection={{ ...setup(flow, { revision }).projection, scope }} />));
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    const note = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Feedback for the Manager"]');
    await show(2);
    await act(async () => button("Project progress").click());
    await act(async () => { await vi.dynamicImportSettled(); });
    act(() => button("Give feedback").click());
    type(note()!, "Keep the original layout");
    await act(async () => button("Send feedback").click());
    expect(container.textContent).toContain("Delivery unconfirmed");
    act(() => button("Watch me work").click());
    expect(note()).toBeNull();
    await show(3);
    act(() => button("Project progress").click());
    expect(note()?.value).toBe("Keep the original layout");
    expect(container.textContent).toContain("Delivery unconfirmed");
    expect(container.textContent).toContain("still refers to the original version");
    expect(send).toHaveBeenCalledOnce();
    let accept!: (confirmed: boolean) => void;
    send.mockReturnValueOnce(new Promise<boolean>(resolve => { accept = resolve; }));
    await act(async () => button("Send feedback").click());
    act(() => button("Watch me work").click());
    act(() => button("Project progress").click());
    expect(note()?.readOnly).toBe(true);
    expect(note()?.value).toBe("Keep the original layout");
    await act(async () => accept(true));
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(send.mock.calls[1]![0]).toContain("Designs/cozy-farm-ui · revision 2");
    expect(note()).toBeNull();
    act(() => button("Give feedback").click());
    expect(note()?.value).toBe("");
    type(note()!, "Cancel me");
    act(() => button("Cancel").click());
    act(() => button("Give feedback").click());
    expect(note()?.value).toBe("");
    type(note()!, "Private review");
    await show(3, "replacement");
    expect(note()).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain("Private review");
    expect(send).toHaveBeenCalledTimes(2);
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: One shot returns from review Chat when work resumes, without replaying the brief or the decision", async () => {
    const review = { stageId: "pond", approvalId: "approval:pond", summary: "Try the pond", artifacts: [], criteria: [] };
    const input = setup(flowOf({ plan: "accepted", phases: 2, code: "inReview" }), {
      plan: { version: 3, review, phases: [], waitingOnYou: ["pond"] }, onProjectChat: vi.fn(), closeChat: vi.fn(),
    });
    const saved = { ...input, projection: { ...input.projection, journeyMode: "oneShot" as const, journeyKind: "game" as const } };
    const show = async (next: ProjectJourneyInput) => {
      await act(async () => { root.render(<RoutedJourney {...next} />); });
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    const building = (position: number) => {
      const flow: WorkFlow = { ...flowOf({ plan: "accepted", phases: 2 }), current: "code",
        code: { state: "building", phase: { position, of: 2, title: "Pond" } } };
      return { ...saved, projection: { ...saved.projection, workHierarchy: setup(flow).projection.workHierarchy! } };
    };
    await show(saved);
    act(() => button("Project progress").click());
    await show(saved);
    act(() => button("Feedback and approval").click());
    expect(input.onProjectChat).toHaveBeenCalledOnce();
    expect(input.go).toHaveBeenLastCalledWith("chat");
    vi.mocked(input.go).mockClear();
    // An unchanged review, including after refused feedback, stays in Chat.
    await show(saved);
    expect(input.go).not.toHaveBeenCalled();
    // Another round on Phase 1, then a new phase after the original plan finished.
    await show(building(1));
    expect(input.go).toHaveBeenCalledExactlyOnceWith("map");
    expect(button("One shot").getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Phase 1 of 2");
    act(() => button("Watch me work").click());
    vi.mocked(input.go).mockClear();
    await show(building(1));
    // An automatic checkpoint while watching work must not send the user back to Progress.
    await show({ ...saved, projection: { ...saved.projection, humanWaitDefaults: [
      { kind: "review", id: review.approvalId, immediate: true, decidesAt: "2026-12-10T12:00:00Z" },
    ] } });
    await show(building(1));
    expect(input.go).not.toHaveBeenCalled();
    const finished = setup(flowOf({ plan: "accepted", phases: 1, code: "done" }));
    await show({ ...saved, projection: { ...saved.projection, workHierarchy: finished.projection.workHierarchy! } });
    expect(input.go).not.toHaveBeenCalled();
    await show(building(2));
    expect(input.go).toHaveBeenCalledExactlyOnceWith("map");
    expect(container.textContent).toContain("Phase 2 of 2");
    expect(readJourney("p1")).toMatchObject({ mode: "oneShot", projectKind: "game" });
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
    expect(input.commands.decideProjectPlan).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: a One shot return waits for pending decisions and respects drafts, navigation, project and mode changes", async () => {
    const go = vi.fn();
    const review = setup(flowOf({ plan: "accepted", code: "inReview" }), { view: "chat", go });
    const build = setup(flowOf({ plan: "accepted", code: "building" }), { view: "chat", go });
    writeJourney("p1", { mode: "oneShot", status: "active", skipped: [] });
    await render(review);
    await render({ ...build, canReturnToProgress: () => false });
    await render(build);
    expect(go).not.toHaveBeenCalled();
    await render(review);
    await render({ ...review, view: "design" });
    await render(build);
    expect(go).not.toHaveBeenCalled();
    await render(review);
    await render({ ...build, projectId: "other" });
    await render(build);
    expect(go).not.toHaveBeenCalled();
    await render(review);
    await render({ ...build, projection: { ...build.projection, journeyMode: "guided" } });
    await render(build);
    expect(readJourney("p1")?.mode).toBe("guided");
    expect(go).not.toHaveBeenCalled();
    await render({ ...review, projection: { ...review.projection, journeyMode: "oneShot" } });
    await render({ ...build, unavailable: true });
    await render({ ...build, projection: { ...build.projection, agentQuestions: [{ questionId: "choice" }] as never } });
    expect(go).not.toHaveBeenCalled();
    await render(build);
    expect(go).toHaveBeenCalledExactlyOnceWith("map");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: restore saved mode and medium without replaying a brief, and steer feedback only to the active Manager", async () => {
    const input = setup(flowOf({ mindMaps: 1 }), { view: "map" });
    const saved = { ...input, projection: { ...input.projection, journeyMode: "oneShot" as const, journeyKind: "video" as const,
      agentActivity: { agents: [{ agent: manager, responsibility: "manager", tasks: [], status: "responding",
        control: { agentAttemptId: "turn-5", agentId: manager.id, version: 1 } }] } as never } };
    await render(saved);
    expect(readJourney("p1")).toMatchObject({ mode: "oneShot", projectKind: "video" });
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
    act(() => button("Project progress").click());
    await render(saved);
    expect(container.textContent).toContain("Storyboard");
    act(() => button("Give feedback").click());
    type(container.querySelector("textarea")!, "Use fewer cuts.");
    await act(async () => button("Send feedback").click());
    expect(input.commands.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Use fewer cuts."), [],
      { agentInput: { mode: "steer", agentId: manager.id, agentAttemptId: "turn-5", expectedVersion: 1 } });
    expect(input.commands.decideProjectPlan).not.toHaveBeenCalled();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: game direction and asset refinement use the saved game, without loading site templates", async () => {
    writeJourney("p1", { status: "active", skipped: [], mode: "guided", projectKind: "game" });
    const input = setup(flowOf({ mindMaps: 1 }), { view: "design" });
    await render(input);
    expect(input.designs?.templates).not.toHaveBeenCalled();
    type(container.querySelector("textarea")!, "Ink on paper");
    await act(async () => button("Design the game scene").click());
    const sent = vi.mocked(input.commands.sendMessage).mock.calls[0]![0];
    expect(sent).toContain("Ink on paper");
    expect(sent).toContain("Diagrams/cozy-farm");
    expect(sent).toContain(ONE_STEP);
    const arrived = setup(flowOf({ mindMaps: 1, designs: 1, screens: 1 }), { view: "design" });
    await render(arrived);
    await act(async () => button("Add game assets").click());
    expect(vi.mocked(arrived.commands.sendMessage).mock.calls[0]![0]).toContain("Designs/cozy-farm-ui");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: importing existing code opens chat, with the guide still available on request", async () => {
    beginJourney("p1", { land: true });
    const input = setup(flowOf(), { codeOrigin: "existingFolder", view: "chat" });
    await render(input);
    expect(input.go).toHaveBeenCalledExactlyOnceWith("chat");
    expect(input.commands.sendMessage).not.toHaveBeenCalled();
    expect(input.commands.decideProjectPlan).not.toHaveBeenCalled();
    await act(async () => button("Step by step").click());
    expect(input.go).toHaveBeenLastCalledWith("map");
    expect(readJourney("p1")).toEqual({ status: "active", skipped: [] });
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

  await assertUICase("ADR-492/NFR-UX-001: the remaining CSS motion stops under reduced motion", () => {
    const css = journeyStyles;
    const at = css.indexOf("@media (prefers-reduced-motion: reduce)");
    const rules = (text: string, property: RegExp) => [...text.replace(/\/\*[^]*?\*\//gu, "").matchAll(/([^{}]+)\{([^}]*)\}/gu)]
      .filter((rule) => property.test(rule[2])).flatMap((rule) => rule[1].split(",").map((selector) => selector.trim()));
    const stopped = new Set(rules(css.slice(css.indexOf("{", at) + 1), /animation: none/u));
    const looping = rules(css.slice(0, at), /\binfinite\b/u);
    expect(looping).toEqual([".journey-screen__spinner"]);
    for (const selector of looping) expect(stopped.has(selector), selector).toBe(true);
    expect(css.slice(at)).toContain(".journey-launch__burst { display: none; }");
  }, { before: [], after: [] });
});
