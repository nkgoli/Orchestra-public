/** UI-120/165: current work in the message box, run inside the existing workspace-chat scenario. */
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { AgentActivityProjection, AgentActivityTask } from "../../core/agent-activity.js";
import { ChatAgentWork } from "../ChatAgentWork.js";

/** Every row follows the service's execution and current-attempt projection, never retained output. */
export async function verifyChatAgentWorkContract(): Promise<void> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onSelectAgent = vi.fn();
  const task = (id: string, extra: Partial<AgentActivityTask> = {}): AgentActivityTask => ({
    id, key: `TASK-${id}`, title: `Deliver ${id}`, state: "IN_PROGRESS", attention: "NORMAL", ...extra,
  });
  const projection: AgentActivityProjection = {
    asOfPosition: "40", rosterCount: 3, activeAgentCount: 3,
    agents: [
      { agent: { id: "manager", name: "Manager", role: "Manager", color: "#112233" }, responsibility: "manager",
        status: "responding", activeTaskCount: 0, tasks: [], narrative: [], narrativeTruncated: false },
      { agent: { id: "ninja", name: "Noodle Ninja", role: "Developer", color: "#554433" }, responsibility: "consultant",
        status: "working", activeTaskCount: 3, narrative: [], narrativeTruncated: false,
        liveStream: [{ streamId: "old", source: "runtime", committedAt: "2026-10-04T12:00:00Z",
          kind: "publicCommentary", body: "Previous attempt is running forever", workItemId: "art" }],
        tasks: [task("art", { execution: "running", control: { agentId: "ninja.sub-123", agentAttemptId: "attempt-current", version: 1 },
          currentActivity: { label: "Checking image sizes", occurredAt: "2026-10-05T06:00:00Z" } }),
          task("sound", { execution: "queued", currentActivity: { label: "Stale queued output", occurredAt: "2026-10-04T06:00:00Z" } }),
          task("layout", { attention: "BLOCKED" })] },
      { agent: { id: "beep", name: "BeepBoopster", role: "Tester", color: "#345678" }, responsibility: "consultant",
        status: "checking", activeTaskCount: 1, tasks: [task("tests", { execution: "running" })], narrative: [], narrativeTruncated: false },
    ],
  };
  const strip = () => container.querySelector<HTMLButtonElement>(".chat-agent-work__strip")!;
  const rows = () => [...container.querySelectorAll(".chat-agent-work__row")];
  const spotlight = () => container.querySelector(".chat-agent-work__spotlight")?.textContent;
  const dots = () => [...container.querySelectorAll(".chat-agent-work__owner")]
    .map((owner) => [...owner.querySelectorAll(".chat-agent-work__dot")].map((dot) => dot.getAttribute("data-tone")));
  const announcements = () => [...container.querySelectorAll('[role="status"][aria-live="polite"]')].map((region) => region.textContent);
  const open = () => act(() => strip().click());
  const remount = (element: ReactElement) => { act(() => root.render(<></>)); act(() => root.render(element)); };
  try {
    act(() => root.render(<ChatAgentWork projection={projection} onSelectAgent={onSelectAgent} />));
    // P10COMPOSER-01: one line: each subagent's face with a dot per Task, and the first blocked Task in words; the list starts closed.
    expect(rows()).toHaveLength(0);
    expect(strip().getAttribute("aria-expanded")).toBe("false");
    expect(dots()).toEqual([["working", "waiting", "blocked"], ["working"]]);
    expect(spotlight()).toBe("Noodle NinjaAssigned · BlockedDeliver layout");
    expect(container.querySelector(".chat-agent-work__owner")?.getAttribute("title"))
      .toBe("Noodle Ninja\nWorking — Deliver art\nQueued — Deliver sound\nAssigned · Blocked — Deliver layout");
    // Each Task's state is announced once, whether or not the list is open, and never its step.
    expect(announcements()).toEqual(["Noodle Ninja: Deliver art — Working", "Noodle Ninja: Deliver sound — Queued",
      "Noodle Ninja: Deliver layout — Assigned · Blocked", "BeepBoopster: Deliver tests — Working"]);
    expect(container.textContent).not.toContain("Previous attempt");
    open();
    expect(strip().getAttribute("aria-expanded")).toBe("true");
    expect(strip().getAttribute("aria-controls")).toBe(container.querySelector(".chat-agent-work__panel")?.id);
    expect(rows()).toHaveLength(4);
    expect(container.querySelector(".chat-agent-work__counts")?.textContent?.trim()).toBe("2 owners · 4 Tasks");
    expect(rows().map(row => row.querySelector(".chat-agent-work__task")?.textContent))
      .toEqual(["Deliver art", "Deliver sound", "Deliver layout", "Deliver tests"]);
    expect(rows()[0]?.textContent).toContain("Noodle NinjaWorkingDeliver artChecking image sizes");
    expect(rows()[1]?.textContent).toContain("Queued");
    expect(rows()[2]?.textContent).toContain("Assigned · Blocked");
    expect(rows()[3]?.textContent).toContain("BeepBoopsterWorkingDeliver tests");
    expect(container.querySelectorAll(".chat-agent-work__panel .chat-progress__spinner")).toHaveLength(2);
    expect(container.textContent).not.toContain("Previous attempt");
    expect(container.textContent).not.toContain("Stale queued output");
    expect(announcements()).toHaveLength(4);
    expect(announcements().join(" ")).not.toContain("Checking image sizes");
    act(() => rows()[0]?.querySelector<HTMLButtonElement>(".chat-agent-work__details button")?.click());
    expect(onSelectAgent).toHaveBeenCalledWith("ninja");
    expect(rows()[0]?.querySelector("time")?.dateTime).toBe("2026-10-05T06:00:00Z");
    // Escape, the close button and a press outside close the list; Escape returns to the strip. A press inside keeps it.
    act(() => rows()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(rows()).toHaveLength(0);
    expect(document.activeElement).toBe(strip());
    open();
    act(() => container.querySelector<HTMLButtonElement>(".chat-agent-work__close")!.click());
    expect(rows()).toHaveLength(0);
    open();
    act(() => rows()[0]!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(rows()).toHaveLength(4);
    act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(rows()).toHaveLength(0);
    open();
    // A fresh attempt without a current observation immediately clears the old step.
    const restarted = { ...projection, agents: [projection.agents[0]!, { ...projection.agents[1]!, tasks: [task("art", { execution: "running" })] }] };
    act(() => root.render(<ChatAgentWork projection={restarted} onSelectAgent={onSelectAgent} />));
    expect(container.textContent).not.toContain("Checking image sizes");
    expect(spotlight()).toBe("Noodle NinjaWorkingDeliver art");
    // P10TASKSTATUS-01: the panel and strip advance together when the service replaces an old blocker-report step.
    const progress = (label: string): AgentActivityProjection => ({ ...restarted, agents: [restarted.agents[0]!, {
      ...restarted.agents[1]!, tasks: [task("art", { execution: "running", currentActivity: { label, occurredAt: "2026-11-12T12:00:25Z" } })],
    }] });
    act(() => root.render(<ChatAgentWork projection={progress("Reporting a blocker to the Agent")} />));
    expect(spotlight()).toContain("WorkingReporting a blocker to the Agent");
    expect(rows()[0]?.querySelector(".chat-agent-work__step")?.textContent).toBe("Reporting a blocker to the Agent");
    act(() => root.render(<ChatAgentWork projection={progress("Read project files")} />));
    expect(spotlight()).toBe("Noodle NinjaWorkingRead project files");
    expect(rows()[0]?.querySelector(".chat-agent-work__step")?.textContent).toBe("Read project files");
    expect(container.textContent).not.toContain("Reporting a blocker");
    // With no Tasks left there is no line, and the next work starts as one line again.
    act(() => root.render(<ChatAgentWork projection={{ ...projection, agents: [] }} />));
    expect(container.querySelector(".chat-agent-work")).toBeNull();
    act(() => root.render(<ChatAgentWork projection={restarted} />));
    expect(rows()).toHaveLength(0);

    // ADR-356: the human hands a subagent's Task to the Agent where the service offers it, from the row's details.
    let answer: (recorded: boolean) => void = () => undefined;
    const handOver = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const offered = vi.fn((taskId: string) => taskId === "layout" ? handOver : undefined);
    remount(<ChatAgentWork projection={projection} agentTakeover={offered} />);
    open();
    const takeoverButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".chat-agent-work__details button")]
      .filter((button) => button.textContent === "Let the Agent take over" || button.textContent === "Handing over…");
    expect(takeoverButtons()).toHaveLength(1);
    const layout = rows()[2]!;
    expect(layout.querySelector(".chat-agent-work__details")?.textContent).toContain("Let the Agent take over");
    await act(async () => takeoverButtons()[0]!.click());
    expect(handOver).toHaveBeenCalledTimes(1);
    expect(takeoverButtons()[0]?.textContent).toBe("Handing over…");
    expect(takeoverButtons()[0]?.disabled).toBe(true);
    await act(async () => answer(false));
    expect(layout.querySelector('[role="alert"]')?.textContent).toBe("It could not be handed over. Try again.");
    expect(takeoverButtons()[0]?.disabled).toBe(false);
    await act(async () => takeoverButtons()[0]!.click());
    await act(async () => answer(true));
    expect(handOver).toHaveBeenCalledTimes(2);
    expect(layout.querySelector('[role="alert"]')).toBeNull();
    // Without the service's offer, or without the command, there is no button.
    act(() => root.render(<ChatAgentWork projection={projection} agentTakeover={() => undefined} />));
    expect(takeoverButtons()).toHaveLength(0);
    act(() => root.render(<ChatAgentWork projection={projection} />));
    expect(takeoverButtons()).toHaveLength(0);

    // ADR-373: Reset and retry, confirmed once, restarts the stuck work; each Task still working restarts on its own from its details.
    let resetAnswer: (recorded: boolean) => void = () => undefined;
    const onReset = vi.fn(() => new Promise<boolean>((resolve) => { resetAnswer = resolve; }));
    const reviewing = { ...projection, agents: [projection.agents[0]!, { ...projection.agents[1]!,
      tasks: [...projection.agents[1]!.tasks, task("done", { state: "VERIFYING" })] }] };
    remount(<ChatAgentWork projection={reviewing} onReset={onReset} />);
    open();
    const headerButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".chat-agent-work__panel header button")];
    expect(headerButtons().map((button) => button.textContent)).toEqual(["Reset and retry", "×"]);
    act(() => headerButtons()[0]!.click());
    expect(onReset).not.toHaveBeenCalled();
    expect(container.querySelector(".chat-agent-work__panel header .chat-agent-work__reset")?.textContent)
      .toBe("Stop what is stuck and start it again with fresh subagents?Reset and retryCancel");
    act(() => headerButtons()[1]!.click());
    expect(headerButtons().map((button) => button.textContent), "Cancel changes nothing").toEqual(["Reset and retry", "×"]);
    act(() => headerButtons()[0]!.click());
    await act(async () => headerButtons()[0]!.click());
    expect(onReset).toHaveBeenCalledWith({});
    expect(headerButtons()[0]?.textContent).toBe("Resetting…");
    await act(async () => resetAnswer(true));
    expect(container.querySelector(".chat-agent-work__panel header [role=\"status\"]")?.textContent)
      .toBe("Done. The Agent carries on from a note in the chat.");
    const restartButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".chat-agent-work__details .chat-agent-work__reset-button")];
    expect(restartButtons().map((button) => button.textContent), "a result waiting for review is finished work")
      .toEqual(Array(3).fill("Restart with a new subagent"));
    act(() => restartButtons()[0]!.click());
    await act(async () => rows()[0]!.querySelector<HTMLButtonElement>(".chat-agent-work__reset button")!.click());
    expect(onReset).toHaveBeenLastCalledWith({ taskIds: ["art"] });
    await act(async () => resetAnswer(false));
    expect(rows()[0]?.querySelector('[role="alert"]')?.textContent).toBe("It could not be reset. Try again.");
    remount(<ChatAgentWork projection={projection} />);
    open();
    expect(container.textContent).not.toContain("Reset and retry");

    // P10AGENTWORK-01: a stopped Task says why: its owner's unanswered blocker or question, or the Tasks it starts after.
    const stopped: AgentActivityProjection = { ...projection, agents: [projection.agents[0]!, { ...projection.agents[1]!, tasks: [
      task("access", { title: "Enforce live candidate access",
        report: { kind: "blocked", summary: "The staging account is locked; I need a new key.", reportedAt: "2026-10-06T19:02:00Z" } }),
      task("comparables", { title: "Pick comparables",
        report: { kind: "question", summary: "Which comparables count as pure?", reportedAt: "2026-10-06T19:05:00Z" } }),
      task("review", { title: "Review corrected candidate flow", state: "READY", waitingFor: [
        { id: "select", title: "Correct pure comparable selection", state: "IN_PROGRESS", ownerName: "SassySocks" },
        { id: "data", title: "Load sample data", state: "RESOLVED" }] }),
      task("sound", { execution: "queued" }),
    ] }] };
    remount(<ChatAgentWork projection={stopped} onSelectAgent={onSelectAgent} />);
    expect(spotlight()).toBe("Noodle NinjaBlockedWaiting for the Agent · The staging account is locked; I need a new key.");
    expect(dots()).toEqual([["blocked", "asked", "waiting", "waiting"]]);
    expect(container.querySelectorAll(".chat-progress__spinner")).toHaveLength(0);
    expect(announcements()[0]).toBe("Noodle Ninja: Enforce live candidate access — Blocked");
    open();
    const stoppedRows = rows();
    expect(stoppedRows.map((row) => [row.querySelector(".chat-agent-work__status")?.textContent,
      row.querySelector(".chat-agent-work__step")?.textContent])).toEqual([
      ["Blocked", "Waiting for the Agent · The staging account is locked; I need a new key."],
      ["Asked the Agent", "Waiting for the Agent's answer · Which comparables count as pure?"],
      ["Waiting", "Starts after “Correct pure comparable selection” · SassySocks, in progress and 1 more"],
      ["Queued", "Waiting for a free subagent slot"],
    ]);
    expect(stoppedRows.map((row) => row.querySelector(".chat-agent-work__status")?.getAttribute("data-tone")))
      .toEqual(["blocked", "asked", "waiting", "waiting"]);
    const blockedDetails = stoppedRows[0]!.querySelector(".chat-agent-work__details")!;
    expect(blockedDetails.querySelector("time")?.dateTime).toBe("2026-10-06T19:02:00Z");
    expect(blockedDetails.textContent).toContain("The Agent decides what happens next");
    expect([...stoppedRows[2]!.querySelectorAll(".chat-agent-work__prerequisites li")].map((item) => item.textContent)).toEqual([
      "“Correct pure comparable selection” · SassySocks, in progress", "“Load sample data” · waiting for the Agent's review"]);
    expect(stoppedRows[2]?.textContent).not.toContain("not running yet");
    expect(stoppedRows[2]?.textContent).not.toContain("orchestra.");
    // A question is named when nothing is blocked; an Agent-recorded block that agrees with the report reads once.
    act(() => root.render(<ChatAgentWork projection={{ ...stopped, agents: [projection.agents[0]!, { ...projection.agents[1]!,
      tasks: stopped.agents[1]!.tasks.slice(1) }] }} />));
    expect(spotlight()).toBe("Noodle NinjaAsked the AgentWaiting for the Agent's answer · Which comparables count as pure?");
    act(() => root.render(<ChatAgentWork projection={{ ...stopped, agents: [projection.agents[0]!, { ...projection.agents[1]!, tasks: [
      task("access", { attention: "BLOCKED", report: { kind: "blocked", summary: "Locked.", reportedAt: "2026-10-06T19:02:00Z" } })] }] }} />));
    expect(rows()[0]?.querySelector(".chat-agent-work__status")?.textContent).toBe("Blocked");
    // A wait recorded on the Task says what it waits for and why; an Agent's takeover request waits for the human's approval.
    act(() => root.render(<ChatAgentWork projection={{ ...stopped, agents: [projection.agents[0]!, { ...projection.agents[1]!, tasks: [
      task("vendor", { attention: "BLOCKED", wait: { kind: "EXTERNAL_SYSTEM", reason: "The staging API is down." } }),
      task("rescue", { attention: "NEEDS_INPUT", wait: { kind: "APPROVAL", reason: "Every subagent model failed it." } })] }] }} />));
    const waitRows = rows();
    expect(waitRows.map((row) => [row.querySelector(".chat-agent-work__status")?.textContent,
      row.querySelector(".chat-agent-work__step")?.textContent, row.getAttribute("data-tone")])).toEqual([
      ["Blocked", "Waiting for an outside service · The staging API is down.", "blocked"],
      ["Needs input", "Waiting for your approval · Every subagent model failed it.", "blocked"],
    ]);
    expect(waitRows[0]?.querySelector(".chat-agent-work__details p")?.textContent).toBe("Deliver vendor");
    expect(waitRows[0]?.querySelector(".chat-agent-work__details")?.textContent).toContain("The staging API is down.Waiting for an outside service.");
    expect(waitRows[0]?.textContent).not.toContain("not running yet");

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:30Z"));
      const since = "2026-12-10T12:00:00Z";
      const clocked = (tasks: AgentActivityTask[]) => ({ ...projection, agents: [
        { ...projection.agents[1]!, status: "working" as const, tasks, activeTaskCount: tasks.length },
      ] });
      const timed = clocked([
        task("model", { execution: "queued", executionPhase: "localModel", timing: { basis: "queue", since } }),
        task("prepare", { executionPhase: "preparing", timing: { basis: "admission", since } }),
        task("repair", { executionPhase: "recovering", execution: "running" }),
        task("review", { state: "VERIFYING", executionPhase: "managerReview", timing: { basis: "state", since } }),
        task("check", { state: "VERIFYING" }),
        task("hold", { executionPhase: "profilePaused" }),
      ]);
      remount(<ChatAgentWork projection={timed} />);
      const age = () => strip().querySelector(".chat-agent-work__age")?.textContent;
      expect(spotlight()).toContain("Local model busy");
      expect(age()).toBe("30s in queue");
      open();
      const activityRows = rows();
      expect(activityRows[1]?.textContent).toContain("Slot held 30s");
      expect(activityRows[1]?.textContent).toContain("Orchestra is preparing");
      expect(activityRows[2]?.textContent).toContain("Recovering");
      expect(activityRows[2]?.querySelector(".chat-progress__spinner")).toBeNull();
      expect(activityRows[3]?.textContent).toContain("The Agent needs to accept");
      expect(activityRows[4]?.textContent).toContain("Waiting for the submission checks");
      expect(activityRows[4]?.textContent).not.toContain("The Agent needs");
      expect(activityRows[5]?.textContent).toContain("Resume the profile");
      const speech = announcements();
      act(() => vi.advanceTimersByTime(35_000));
      expect(age()).toBe("1m 5s in queue");
      expect(announcements()).toEqual(speech);
      act(() => root.render(<ChatAgentWork projection={clocked([task("model", { execution: "running",
        currentActivity: { label: "Reading files", occurredAt: "2026-12-10T12:01:00Z" },
        timing: { basis: "activity", since: "2026-12-10T12:01:00Z" } })])} />));
      expect(age()).toBe("Last activity 5s ago");
      expect(container.textContent).not.toContain("Local model busy");
      const limits = clocked([task("window", { executionPhase: "recovering", providerResetAt: "2026-12-10T12:03:05Z" })]);
      const limited = { ...limits.agents[0]!, agent: { ...limits.agents[0]!.agent, runtimeKind: "claude-code-cli" as const } };
      act(() => root.render(<ChatAgentWork projection={{ ...limits, agents: [limited] }} onReset={vi.fn()} agentTakeover={() => vi.fn()} />));
      expect(spotlight()).toContain("Claude Code usage limit");
      expect(age()).toBe("2m left");
      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.textContent).toContain("Automatic resume scheduled");
      expect(container.querySelector(".chat-progress__spinner, .chat-agent-work__reset-button")).toBeNull();
      expect(container.textContent).not.toContain("Let the Agent take over");
      const decision = clocked([task("blocked", { executionPhase: "needsYou", usageLimit: "provider", providerResetAt: "2026-12-10T12:03:05Z" })]);
      act(() => root.render(<ChatAgentWork projection={decision} onReset={vi.fn()} agentTakeover={() => vi.fn()} />));
      expect(spotlight()).toContain("Provider usage limit");
      expect(age()).toBeUndefined();
      expect(container.textContent).not.toMatch(/Reset and retry|Restart with|Automatic resume/);
      act(() => root.render(<ChatAgentWork projection={clocked([])} />));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }

    // Many subagents or Tasks: the line keeps five faces and six dots each, and the list names every Task.
    const crowd: AgentActivityProjection = { ...projection, agents: [projection.agents[0]!, ...Array.from({ length: 6 }, (_, index) => ({
      ...projection.agents[2]!, agent: { ...projection.agents[2]!.agent, id: `beep-${index}`, name: `Beep ${index}` },
      tasks: Array.from({ length: index === 0 ? 8 : 1 }, (_, number) => task(`${index}-${number}`, { execution: "queued" })) }))] };
    remount(<ChatAgentWork projection={crowd} />);
    expect(container.querySelectorAll(".chat-agent-work__owner")).toHaveLength(5);
    expect(dots()[0]).toHaveLength(6);
    expect([...container.querySelectorAll(".chat-agent-work__more")].map((more) => more.textContent)).toEqual(["+2", "+1"]);
    open();
    expect(rows()).toHaveLength(13);
  } finally { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); }
}
